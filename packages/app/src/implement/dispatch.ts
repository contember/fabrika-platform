// The per-request pipeline of a contract application (ADR-0012 §5): canonical path and endpoint selection, the
// endpoint the proxy applied (ADR-0022 rule 5), the token, the caller kind, the requirement, admission, strict input, the access form, the handler, output
// projection. The caller-kind, requirement and access checks are authorization; the same-origin and content-type
// checks are admission. Neither is the proxy's decision: the proxy has already decided that the request may reach us.
// The anonymous kinds (health, public, webhook, the share SPA) read no token and take their own fixed steps.

import type { IamMembership, MembershipRequestCaller } from '@fabrika/auth'
import {
	AGENT_CALLER,
	answersFile,
	type CapabilitiesRequirement,
	type CompiledEndpointTable,
	type CredentialedEndpoint,
	DECIDED_AT_HEADER,
	DELEGATION_HEADER,
	type EndpointPlan,
	type EndpointRow,
	type ExportDescription,
	FORM_URLENCODED_TYPE,
	type IamTerminalRpc,
	isAttachmentShape,
	isExternalPerson,
	isFileShape,
	isRedirectShape,
	matchAction,
	MCP_VIA,
	parseRelationInside,
	type PermissionEntry,
	permits,
	planEndpoint,
	rawRequestTarget,
	type RedirectShape,
	RELATION_INSIDE_SCOPE_TYPE,
	RELATION_SCOPE_TYPE,
	relaySite,
	sameOriginTarget,
	type SchemaShape,
	type ScopeBinding,
	scopedValues,
	sha256Hex,
	VIA_HEADER,
	type WebhookScheme,
} from '@fabrika/auth-core'
import { DatabaseError } from '@fabrika/db'
import {
	type CapabilityAuthority,
	type CapabilityGrant,
	type ContainerGrant,
	MAX_WITHIN_VALUES,
	type RelationHold,
	type WithinGrant,
} from '@fabrika/db/capability'
import type { DataAccess, DataHandles, FileBinding, FrameworkTables, NotificationAbout, ReadLog } from '@fabrika/db/framework'
import type { DataKind } from '@fabrika/db/tables'
import type { TokenVerifier } from '@fabrika/jwks'
import { uuidv7 } from '@fabrika/platform'
import { applyAnswerCache, INLINE_FILE_TYPES, inlineFileTypes, withResponseHeaders } from '@fabrika/proxy-core/headers'
import { AsyncLocalStorage } from 'node:async_hooks'
import { z } from 'zod/v4'
import { fileFieldsOf } from '../contract/build'
import type { CallerDeclaration } from '../contract/caller'
import {
	bodyDeadlineMs,
	CHALLENGE_FIELD,
	FILE_INPUT_PART,
	FORM_MULTIPART_TYPE,
	PROCEDURE_LIMITS,
	PUSH_INBOX_LIMITS,
	WEBHOOK_BINDING_PARAMETER,
} from '../contract/defaults'
import type { Schema } from '../contract/define'
import {
	BadRequestError,
	ForbiddenError,
	HttpError,
	isStructuralError,
	jsonResponse,
	NotFoundError,
	toErrorResponse,
	UnauthorizedError,
} from '../errors'
import type { RequestExecutionContext } from '../fetch'
import { type FileStateRead, FileWork, type StoredFileKinds, storedFilesHandle } from '../files/kinds'
import { FileDownload, fileResponse, withFileTreatment } from '../files/treatment'
import { ClockWatch } from '../live/clocks'
import type { LiveCaller } from '../live/hub'
import type { LivePort } from '../live/port'
import { LIVE_CONNECTION, LIVE_CONNECTION_HEADER, LIVE_NO_CONNECTION, LIVE_PROTOCOL_PARAM } from '../live/protocol'
import { ONLINE_ROOM } from '../live/room-protocol'
import { roomIdOf } from '../live/rooms'
import { zodSchemaOf } from '../schema/data-schema'
import { abortedBody, readBodyInTime } from './anonymous'
import { approvedInput, approvedOutput, approvedStepSchema } from './approved'
import { attachmentResponse } from './attachment'
import { boundedStream, type Deadline, deadline, handlerSignal, readBoundedBytes } from './bounded'
import { resolveCaller } from './caller'
import {
	type AppCapability,
	CapabilityLimitError,
	type CapabilityMint,
	CapabilityRefusedError,
	type Ref,
	RequestFrame,
	runInRequest,
	type Within,
} from './capability'
import type { ChallengeIssuer, ChallengeVerifier } from './challenge'
import { connectContext, type ImportWire } from './connect'
import { type CertificateVariables, runAsSite, type SiteEgress, siteEgress } from './egress'
import type { FailureReports } from './failures'
import { ServerFault } from './faults'
import { type HeaderPolicy, withHeaderPolicy } from './headers'
import { frameworkErrorResponse, selectedEndpoint, serverError } from './hop'
import type { ContractDatabase } from './implement'
import {
	boundTo,
	boundWebhookApp,
	endpointData,
	Invocation,
	type KickRecorder,
	kickRecorder,
	NO_DECLARATION,
	siteData,
	type SiteDeclaration,
	undeclaredSql,
} from './invocation'
import { askedRoom, renewedConnection } from './live'
import { type LiveEndpoint, LiveQuery } from './live-query'
import { endLive, type LiveReach, type LiveSite, liveSite } from './live-site'
import {
	applicationDirectory,
	createScope,
	type IssuableLink,
	linkIssuing,
	memberDirectory,
	memberManagement,
	type MembershipRequest,
	type ReadDirectory,
} from './membership'
import { multipartBoundary, MultipartError, multipartParts, type MultipartReader } from './multipart'
import { notifier, type Notify, type NotifyRules } from './notify'
import { paramsObject, urlParams } from './params'
import { type AgentGrant, globalHolds } from './principal'
import { project, ProjectionRefusedError } from './project'
import { bucketsOf, DEFAULT_ADMISSION, type InFlightShare, type ProcedureAdmission, requestClient } from './public'
import { pushInboxRequest, type PushSubscriptionAnswer, pushSubscriptionRequest } from './push-subscription'
import { type PushInboxAnswer, pushWorkerResponse } from './push-worker'
import { answersJson, type KeyedRequest, recorded, replayed, requestIdentity, requestKeyOf, validatedOutput, validatedResult } from './receipts'
import {
	answerRelay,
	INTERNAL_STEP_OUTCOME,
	isMaintenanceStepRefusal,
	MAINTENANCE_STEP_OUTCOME,
	type ServedRelay,
	type ServedStep,
	type StepOutcome,
	stepRefusal,
	wireResult,
} from './relay'
import { admitContentType, authorize, type Caller, checkEndpointDecision, mediaType } from './request-checks'
import { servicesContext, type ServiceTransport } from './services'
import { signOutStart } from './sign-outs'
import { serveStatic, type SpaAssets, type StaticEndpoint, type StaticParts } from './statics'
import { type TerminalIdentification, terminalIdentification } from './terminals'
import type { SignedTokens } from './tokens'
import type { AppUrl } from './urls'
import { githubAccounts, signedDeliveryId, verifyDelivery } from './verifiers'
import {
	APP_BINDING_SCOPE,
	type BindableWebhook,
	deliveryKey,
	WEBHOOK_CLAIM_GRACE_MS,
	WEBHOOK_REPLAY_RETENTION_MS,
	webhookBindings,
	type WebhookPrincipal,
	webhookSubject,
} from './webhook'
import type { WorkloadCredential } from './workload'

/** The classes of invocation an object's maintenance barrier admits per mode, counts and drains (ADR-0069 §3). */
export type InvocationKind = 'read' | 'write' | 'webhook' | 'kick' | 'job' | 'framework-job'

/** One admitted invocation, counted until it settles. */
export interface InvocationAdmission {
	/** Aborts when a drain stops the invocation. */
	readonly signal: AbortSignal
	/** Counts `work` the invocation handed on until it settles, past the invocation's own end. */
	track(work: Promise<unknown>): void
	/** Ends the invocation's own count; called once it settled. */
	release(): void
}

/** What a Cloudflare object's barrier puts around each of its events; `null` refuses an invocation. */
export interface InvocationGate {
	admit(kind: InvocationKind): InvocationAdmission | null
}

const invocationGate = new AsyncLocalStorage<InvocationGate>()

/** Runs `work` with `gate` admitting every invocation it starts, the background work it hands on included. */
export function runGated<T>(gate: InvocationGate, work: () => T): T {
	return invocationGate.run(gate, work)
}

/** Admits an invocation of `kind` at the current event's gate; outside an object every invocation is admitted, uncounted. */
export function admitInvocation(kind: InvocationKind): InvocationAdmission | null {
	const gate = invocationGate.getStore()
	if (gate !== undefined) {
		return gate.admit(kind)
	}
	// One per call: workerd refuses an `AbortController` at a module's top level and ties a signal to its request.
	return Object.freeze({ signal: new AbortController().signal, track: () => {}, release: () => {} })
}

/** How long a refused caller waits before it tries again, in seconds. */
const MAINTENANCE_RETRY_AFTER_S = 30
/** How long an answer waits at most for the hub to let go of whoever lost access by it. */
const LIVE_ENDED_MS = 2_000

/** 503 with `Retry-After`, the fixed body of every 503. */
function comeBackIn(seconds: number): Response {
	const response = serverError(503)
	response.headers.set('Retry-After', String(seconds))
	return response
}

/** The answer while maintenance refuses an invocation. */
export function maintenanceRefusal(): Response {
	return comeBackIn(MAINTENANCE_RETRY_AFTER_S)
}

/**
 * A write the object's write fence refused: the invocation was admitted before a restrictive transition (ADR-0069 §3).
 * A `DatabaseError`, so `@fabrika/db` passes it through its normalization of statement and commit failures unchanged;
 * its fixed text names no statement or value. Dispatch answers it as `maintenanceRefusal()`.
 */
export class MaintenanceFenceError extends DatabaseError {
	override name = 'MaintenanceFenceError'

	constructor() {
		super(null)
	}
}

/** The class an endpoint's invocation counts in: a writing endpoint, a webhook, or one that only reads. */
function invocationKind(served: ServedEndpoint): InvocationKind {
	switch (served.kind) {
		case 'webhook':
			return 'webhook'
		case 'procedure':
			return served.site?.kind === 'mutation' && served.readOnly !== true ? 'write' : 'read'
		case 'public':
			return served.site.kind === 'mutation' ? 'write' : 'read'
		case 'push-subscription':
		case 'push-inbox':
			return 'write'
		// A relay's handler touches no storage; each of its steps is admitted as a write of its own.
		case 'relay':
			return 'read'
		default:
			return 'read'
	}
}

export type { SpaAssets } from './statics'

/** What a procedure's context carries beyond its access form, decided once from the artifact. */
export interface Facilities {
	/**
	 * `ctx.members`: management where the action is the dimension's `members.manage`; otherwise the member directory of the
	 * nearest dimension, the endpoint's own or one containing it, that declares members (`endpointDirectory`); for an
	 * `app` endpoint of the application's `members.list`, its own people (`endpointAppDirectory`).
	 */
	readonly members: 'manage' | ReadDirectory | 'application' | null
	/** The link mounts whose dimension and issuing action are the endpoint's. */
	readonly links: readonly IssuableLink[]
}

export const NO_FACILITIES: Facilities = Object.freeze({ members: null, links: Object.freeze([]) })

/** A staged-kit site: its handler reaches data through `ctx.db`, in the invocation's transaction. */
export interface ServedSite {
	/** A query and an export read only, in a `READ ONLY` transaction; a mutation also writes. */
	readonly kind: DataKind
	readonly declaration: SiteDeclaration
}

export type ServedEndpoint =
	| {
		readonly kind: 'procedure'
		readonly row: CredentialedEndpoint
		readonly input: Schema | null
		readonly output: Schema
		readonly handler: (args: { readonly input: Readonly<Record<string, unknown>>; readonly ctx: object; readonly query?: unknown }) => unknown
		readonly facilities: Facilities
		/** An export procedure: its request may only read. */
		readonly readOnly?: true
		/** A group procedure of an RPC mount, whose `ctx.holds` reports its caller's global grants; a link or export procedure has none. */
		readonly group?: true
		/** `ctx.connect`, for an endpoint an import's `usedBy` names. */
		readonly connect?: readonly ImportWire[]
		/** `ctx.services`, the private services a staged-kit site declares (ADR-0097). */
		readonly services?: readonly string[]
		/** A staged-kit site, which gets `ctx.db`; a handler `implement` bound has none. */
		readonly site?: ServedSite
		/** The origins a staged-kit site's `fetch` reaches while its handler runs; absent for a handler `implement` bound. */
		readonly egress?: SiteEgress
		/** Its buckets and time limit; without them (a generated endpoint) no bucket and the request budget. */
		readonly admission?: ProcedureAdmission
		/** A POST's `query`, parsed from the URL beside the body: its schema and its shape. */
		readonly query?: ProcedureQuery
		/** The webhook whose bindings `ctx.webhooks` creates and removes; absent without `binds`. */
		readonly binds?: BindableWebhook
		/** The caller's row read before the handler (`ctx.caller`); absent for a procedure that reads none. */
		readonly caller?: CallerDeclaration
		/** A query whose answer a page may wait for changes of (ADR-0106); absent for any other procedure. */
		readonly live?: LiveEndpoint
	}
	/** What an export's consumer vendors, behind the export's own callers. */
	| { readonly kind: 'description'; readonly row: CredentialedEndpoint; readonly description: ExportDescription }
	| StaticEndpoint
	/** The Web Push service worker (ADR-0088): a fixed script of this release, under the row's own access. */
	| { readonly kind: 'push-worker'; readonly row: CredentialedEndpoint }
	/**
	 * The Web Push subscription row (ADR-0088 §7): the caller's own subscriptions, behind its bucket per caller. `key` is
	 * the environment's current VAPID public key, which a recorded subscription must have been made with; `null` where
	 * the environment holds none, and then nothing is recorded.
	 */
	| { readonly kind: 'push-subscription'; readonly row: CredentialedEndpoint; readonly admission: ProcedureAdmission; readonly key: string | null }
	/** The Web Push inbox row (ADR-0088 §4–§6): the caller's unseen notifications for a subscription, checked as read. */
	| { readonly kind: 'push-inbox'; readonly row: CredentialedEndpoint; readonly admission: ProcedureAdmission }
	/**
	 * The live connection's rows (ADR-0105): its handshake, and its renewal. `caller` is the application's own rule for its
	 * people, which holds for a connection as for a procedure.
	 */
	| { readonly kind: 'live-socket' | 'live-renew' | 'live-join'; readonly row: CredentialedEndpoint; readonly caller?: CallerDeclaration }
	| { readonly kind: 'health'; readonly row: EndpointRow }
	| {
		/** A procedure anyone calls: its handler runs as the endpoint's own workload, holding `actions` only. */
		readonly kind: 'public'
		readonly row: EndpointRow
		readonly input: Schema | null
		readonly output: Schema
		readonly handler: (args: { readonly input: Readonly<Record<string, unknown>>; readonly ctx: object; readonly query?: unknown }) => unknown
		readonly actions: readonly string[]
		readonly query?: ProcedureQuery
		/** The endpoint's key: `ctx.app` mints only what IAM signs for it. */
		readonly credential: WorkloadCredential
		readonly admission: ProcedureAdmission
		readonly site: ServedSite
	}
	/** The framework's own `GET` that issues a public procedure's ALTCHA challenge, behind buckets of its own. */
	| { readonly kind: 'challenge'; readonly row: EndpointRow; readonly issuer: ChallengeIssuer; readonly admission: ProcedureAdmission }
	| {
		readonly kind: 'webhook'
		readonly row: EndpointRow
		readonly webhook: string
		readonly scheme: WebhookScheme
		readonly boundTo: ScopeBinding
		/** How long a delivery's handler runs after the last body byte; its claim's lease outlasts it. */
		readonly timeoutMs: number
		readonly actions: readonly string[]
		readonly input: Schema
		readonly handler: (args: { readonly input: unknown; readonly ctx: object }) => unknown
		/** The webhook's key: its refs carry only what IAM signs for it. */
		readonly credential: WorkloadCredential
		/** A staged-kit webhook's declaration: its delivery runs in one transaction, through `ctx.db`. */
		readonly site?: SiteDeclaration
	}
	/** A relay's row (ADR-0100): one per method, all of a mount sharing its relay. */
	| { readonly kind: 'relay'; readonly row: EndpointRow; readonly relay: ServedRelay }

/** A POST procedure's `http.query`: the schema it is parsed with, and its described shape, which reads the parameters. */
export interface ProcedureQuery {
	readonly schema: Schema
	readonly shape: SchemaShape
}

/** A relation's reveal: a row it reaches reveals its node in `dimension` for `actions`. */
export interface RevealedNode {
	readonly dimension: string
	readonly actions: readonly string[]
}

/** The relations and grants a Ref is held through by a secondary path. */
interface HeldThrough {
	readonly relations: readonly RelationHold[]
	readonly paths: readonly ContainerGrant[]
}

const NONE_THROUGH: HeldThrough = Object.freeze({ relations: Object.freeze([]), paths: Object.freeze([]) })

/** `first` and `second` without a hold twice: the relations a Ref carries. */
function holdsOf(first: readonly RelationHold[], second: readonly RelationHold[]): RelationHold[] {
	const seen = new Set<string>()
	const holds: RelationHold[] = []
	for (const hold of [...first, ...second]) {
		const key = JSON.stringify([hold.relation, hold.inside?.dimension ?? null, hold.inside?.values ?? null])
		if (seen.has(key)) continue
		seen.add(key)
		holds.push(hold)
	}
	return holds
}

/** A secondary path of a dimension's table: the dimension it reaches, and the actions a Ref holds through it. */
export interface HeldPath {
	readonly dimension: string
	readonly actions: readonly string[]
}

export interface RuntimeParts {
	readonly table: CompiledEndpointTable
	readonly endpoints: ReadonlyMap<string, ServedEndpoint>
	/** Endpoint id → `requirementDigest` of its row: what the proxy's `X-Fabrika-Endpoint` must name. */
	readonly digests: ReadonlyMap<string, string>
	readonly verifier: TokenVerifier
	/** The token audience: this application's IAM id in this environment, `<app>@<env>`. */
	readonly audience: string
	/** `proxySecretDigest` of the proxy secret every request must carry; `null` where the hop is a service binding. */
	readonly proxySecretDigest: Uint8Array | null
	readonly policy: HeaderPolicy
	/** What `ctx.notify` may be about and open (ADR-0088 §6). */
	readonly notify: NotifyRules
	readonly database: ContractDatabase | null
	/** Dimensions a table owns, so `in` and `on` must find the object. */
	readonly ownedDimensions: ReadonlySet<string>
	/** Each dimension's containers, nearest first; a grant on one reaches every value inside it. */
	readonly containers: ReadonlyMap<string, readonly string[]>
	/** Each relation of the contract with its dimension: a `~rel` entry holds its action at that dimension's nodes. */
	readonly relations: ReadonlyMap<string, string>
	/** Each relation's reveals: a `~rel` entry of one of their actions also holds it at the ancestor nodes they reveal. */
	readonly reveals: ReadonlyMap<string, readonly RevealedNode[]>
	/** Each dimension's member reveals: a grant of one of their actions at its node also reads under the ancestor they reveal. */
	readonly memberReveals: ReadonlyMap<string, readonly RevealedNode[]>
	/** Each dimension's secondary paths that hold actions for a Ref: a grant of one at the node a path names reaches the object. */
	readonly paths: ReadonlyMap<string, readonly HeldPath[]>
	readonly assets: SpaAssets | null
	/** IAM's membership operations; `boot` refuses a contract that needs them when the adapter supplies none. */
	readonly membership: IamMembership | null
	/** IAM's identification operations, where the contract declares a terminal; `boot` refuses one without them. */
	readonly terminals: IamTerminalRpc | null
	/** The framework's own writes (admission buckets, webhook tables); `boot` refuses a webhook or a bucket without them. */
	readonly framework: FrameworkTables | null
	/** This runtime's capability mint, which `boot` alone holds, and the authority its stores are bound to. */
	readonly mint: CapabilityMint
	readonly capabilities: CapabilityAuthority
	/** The mini-ORM of the bound `scoped(tables)` layer; `boot` refuses a site without one. */
	readonly data: DataAccess | null
	/** The contract's file kinds: file fields, file outputs, `ctx.files.put` and `.open`; `null` when it declares none. */
	readonly fileKinds: StoredFileKinds | null
	/** Where a 5xx goes: the server log, and Operations when the application has a DSN. */
	readonly failures: FailureReports
	/** Kicks a contract job under its own key, in the background (`BoundJobs.kick`); it never rejects. */
	readonly kick: (job: string) => Promise<void>
	/** The contract's actions, sorted: what a caller document lists a pattern grant as. */
	readonly actions: readonly string[]
	/** Those held through a relation only, sorted: a token that carries one as a grant is refused by their endpoints. */
	readonly relationActions: readonly string[]
	/** The connections all public procedures of this instance hold at once, at most. */
	readonly publicShare: InFlightShare
	/** Whether the proxy's `X-Fabrika-Client-Ip` is the visitor's, so `ctx.client.ip` reads it. */
	readonly clientVouched: boolean
	/** The environment's signed tokens: verified in each input and query, signed by `ctx.tokens`. */
	readonly tokens: SignedTokens
	/** `ctx.url`: absolute links to the application's own procedures. */
	readonly url: AppUrl
	/** The environment's public origin (`FABRIKA_APP_ORIGIN`), which a Twilio signature covers; `null` where it has none. */
	readonly origin: string | null
	/** The client certificates' application variables, which `boot` read: what a site's declared origin is presented with. */
	readonly certificates: CertificateVariables
	/** How `ctx.services` reaches the contract's private services; `null` where the contract declares none. */
	readonly services: ServiceTransport | null
	/** The hub of the live connections (ADR-0105); `null` where the runtime has none. */
	readonly live: LiveReach
	/** The contract's relays by mount name: their steps run here wherever their handlers run (ADR-0100). */
	readonly relays: ReadonlyMap<string, ServedRelay>
	/** Whether this runtime answers a relay row itself; on Cloudflare the application's Worker does, never the object. */
	readonly servesRelays: boolean
}

/** What a step's run carries besides its input (`ContractRuntime.runStep`). */
export interface StepRunContext {
	/** The relay request's signal: the step ends with it, or at its own `timeoutMs`. */
	readonly signal: AbortSignal | null
	/** The relay request's id, the step's `ctx.requestId`. */
	readonly requestId: string
	/** The proxy's `X-Request-Id` of the relay request, which a failure's report carries. */
	readonly proxyRequestId: string | null
	/** Keeps a failure's report alive past the answer. */
	readonly exec?: RequestExecutionContext
	/** The most the encoded `{ result }` may hold, checked before the commit: the wire's bound when the answer crosses one. */
	readonly maxOutputBytes?: number
}

/** A step makes no network call: its site declares no egress. */
const NO_EGRESS: SiteEgress = Object.freeze([])

/** The longest idle timeout Bun keeps for one request; it clamps a longer one to this. */
const MAX_IDLE_TIMEOUT_SECONDS = 255

/** The proxy's id of this request (proxy-core's `REQUEST_ID_HEADER`); a delegation grant is bound to it. */
export const REQUEST_ID_HEADER = 'X-Request-Id'
/** A binding id is a UUID; anything else names no binding and reaches no query. */
const BINDING_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

interface Access {
	readonly context: Readonly<Record<string, unknown>>
	readonly input: Readonly<Record<string, unknown>>
	/** Each of several capabilities, which all had to be held to ask: a handler may use only some. */
	readonly several?: readonly unknown[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export class ContractRuntime {
	readonly #parts: RuntimeParts
	readonly #clocks = new ClockWatch()

	constructor(parts: RuntimeParts) {
		this.#parts = parts
	}

	/**
	 * Every answer of a download endpoint, a denial included, carries the file treatment; every other one the policy.
	 * `exec` keeps a failure's report alive past the response, where the runtime would otherwise end it.
	 */
	async fetch(request: Request, exec?: RequestExecutionContext): Promise<Response> {
		const plan = planEndpoint(this.#parts.table, request.method, rawRequestTarget(request.url).pathname)
		const answer = await this.#answer(request, plan, exec)
		const inline = plan.outcome === 'endpoint' ? inlineFileTypes(plan.endpoint.response) : INLINE_FILE_TYPES
		const answered = answer instanceof FileDownload
			? fileResponse(answer, inline)
			: plan.outcome === 'endpoint' && answersFile(plan.endpoint)
			? withFileTreatment(answer, inline)
			: withHeaderPolicy(answer, this.#parts.policy)
		if (plan.outcome !== 'endpoint' || plan.endpoint.cache === undefined) {
			return answered
		}
		const row = plan.endpoint
		return withResponseHeaders(answered, (headers) => applyAnswerCache(headers, row, answered.status))
	}

	async #answer(request: Request, plan: EndpointPlan, exec: RequestExecutionContext | undefined): Promise<Response | FileDownload> {
		let where = 'request'
		let selected = false
		try {
			const candidate = plan.outcome === 'endpoint' ? this.#parts.endpoints.get(plan.endpoint.id) : undefined
			const { served, plan: selection } = selectedEndpoint(request, plan, candidate, this.#parts.proxySecretDigest)
			where = served.row.id
			selected = true
			checkEndpointDecision(served, request, this.#parts.digests)
			// Counted from here, while it authorizes and uploads too, until it settled.
			const admission = admitInvocation(invocationKind(served))
			if (admission === null) {
				return maintenanceRefusal()
			}
			try {
				return await this.#served(served, request, selection, exec)
			} finally {
				admission.release()
			}
		} catch (error) {
			if (error instanceof MaintenanceFenceError || isMaintenanceStepRefusal(error)) {
				// An expected refusal, not a failure: nothing it wrote was kept, and the caller retries.
				return maintenanceRefusal()
			}
			const response = errorResponse(error, where)
			// No failure of the application either: the page asks again, and what keeps this process from its hub is logged there.
			if (response.status >= 500 && !(error instanceof ServerFault && error.reason === 'live_unavailable')) {
				const failure = { endpoint: where, selected, requestId: request.headers.get(REQUEST_ID_HEADER), status: response.status, error }
				const delivery = this.#parts.failures.record(failure)
				exec?.waitUntil(delivery)
			}
			return response
		}
	}

	async #served(
		served: ServedEndpoint,
		request: Request,
		plan: Extract<EndpointPlan, { outcome: 'endpoint' }>,
		exec: RequestExecutionContext | undefined,
	): Promise<Response | FileDownload> {
		switch (served.kind) {
			case 'health':
				return jsonResponse({ status: 'ok' }, 200)
			case 'spa':
			case 'public-spa':
			case 'spa-prefix':
			case 'link-spa':
				return await serveStatic(served, request, this.#staticParts())
			case 'push-worker':
				await this.#authorize(served.row, request)
				return pushWorkerResponse()
			case 'push-subscription':
				return await this.#pushSubscription(served, request, exec)
			case 'push-inbox':
				return await this.#pushInbox(served, request, exec)
			case 'live-socket': {
				const { live, caller } = await this.#liveCaller(served, request, exec)
				return await live.open(request, caller, new URL(request.url).searchParams.get(LIVE_PROTOCOL_PARAM))
			}
			case 'live-renew': {
				const { live, caller } = await this.#liveCaller(served, request, exec)
				const connection = renewedConnection(await readBodyInTime(request, maxBytesOf(served.row)))
				// The same answer for another person's connection and for one that never was: its id is no secret to test here.
				// Under a name that is no id, a page whose handshake failed learns whether its person is still admitted.
				if (!LIVE_CONNECTION.test(connection) || !(await live.renew(connection, caller))) throw new NotFoundError('No such connection of yours')
				return jsonResponse({ ok: true }, 200)
			}
			case 'live-join':
				return await this.#join(served, request, exec)
			case 'procedure':
				return await this.#procedure(served, request, exec)
			case 'public':
				return await this.#public(served, request, exec)
			case 'challenge':
				return await this.#issueChallenge(served, request)
			case 'webhook':
				return await this.#webhook(served, request, plan.params, exec)
			case 'relay':
				return await this.#relay(served, request, exec)
			case 'description':
				await this.#authorize(served.row, request)
				await readInput({ row: served.row, input: null }, request)
				return jsonResponse({ result: served.description }, 200)
		}
	}

	/**
	 * A relay request (ADR-0100), after the proxy secret, the canonical path and the proxy's endpoint: only on a runtime
	 * that serves relays, with the connection's idle timeout lifted to the relay's time, its steps run in process.
	 */
	async #relay(served: Extract<ServedEndpoint, { kind: 'relay' }>, request: Request, exec: RequestExecutionContext | undefined): Promise<Response> {
		if (!this.#parts.servesRelays) {
			throw new ServerFault('relay_elsewhere', `'${served.row.id}' is a relay row, and this runtime does not serve relays`, 503)
		}
		const { relay } = served
		// A second past the relay's time, so the answer to a handler its signal stopped still gets out; Bun caps it at 255 s.
		exec?.idleTimeout?.(Math.min(Math.ceil(relay.timeoutMs / 1_000) + 1, MAX_IDLE_TIMEOUT_SECONDS))
		const proxyRequestId = request.headers.get(REQUEST_ID_HEADER)
		return await answerRelay(
			relay,
			served.row,
			request,
			(step, input, context) => this.runStep(relay.mount, step, input, { ...context, proxyRequestId, ...(exec === undefined ? {} : { exec }) }),
			(step, fault) => {
				const delivery = this.#parts.failures.record({
					endpoint: `${relay.mount}.steps.${step}`,
					selected: true,
					requestId: proxyRequestId,
					status: 500,
					error: fault,
				})
				exec?.waitUntil(delivery)
			},
		)
	}

	/**
	 * One step of the relay `mount` (ADR-0100), in one invocation's transaction, admitted as a write: the input validated
	 * by the step's approved schema, the relay workload's authority asked, the handler run as that workload with no
	 * egress, its output validated, then the commit; a throw rolls back. It never throws: a client error (4xx) keeps its
	 * status, type and message, and every other failure is reported as a request's and answered as the fixed 500.
	 */
	async runStep(mount: string, step: string, input: unknown, context: StepRunContext): Promise<StepOutcome> {
		const where = `${mount}.steps.${step}`
		try {
			const relay = this.#parts.relays.get(mount)
			const served = relay?.steps.get(step)
			if (relay === undefined || served === undefined) {
				throw new NotFoundError(`No relay step '${where}'`)
			}
			const admission = admitInvocation('write')
			if (admission === null) {
				return MAINTENANCE_STEP_OUTCOME
			}
			try {
				return { ok: true, ...await this.#step(relay, served, input, context, where) }
			} finally {
				admission.release()
			}
		} catch (error) {
			// An expected refusal, not a failure: nothing it wrote was kept.
			if (error instanceof MaintenanceFenceError) {
				return MAINTENANCE_STEP_OUTCOME
			}
			const response = errorResponse(error, where)
			if (response.status < 500) {
				return stepRefusal(response.status, await response.json())
			}
			const delivery = this.#parts.failures.record({
				endpoint: where,
				selected: true,
				requestId: context.proxyRequestId,
				status: response.status,
				error,
			})
			context.exec?.waitUntil(delivery)
			return INTERNAL_STEP_OUTCOME
		}
	}

	async #step(
		relay: ServedRelay,
		step: ServedStep,
		input: unknown,
		context: StepRunContext,
		where: string,
	): Promise<{ readonly result: unknown; readonly body: string }> {
		const parsed = strictValue(`'${where}'`, approvedStepSchema(step.approved, 'input', step.input, `'${where}'`), input)
		const authority = await relay.credential.authority()
		if (!authority.ok) {
			throw new ServerFault('workload_unauthorized', `the key of relay '${relay.mount}' gives it no authority: ${authority.reason}`, 503)
		}
		const { perms } = authority
		const frame = new RequestFrame(crypto.randomUUID(), { readOnly: false, endpoint: where })
		const live = liveSite(this.#parts.live, `'${where}'`, () => {})
		const invocation = new Invocation(frame, this.#data(), false, live)
		const subject = publicSubject(relaySite(relay.mount))
		const app = (action: string): AppCapability<string> => {
			if (frame.ended) {
				throw new CapabilityRefusedError('ended', `step ${frame.id} has ended; it mints no capability`)
			}
			if (!relay.actions.includes(action)) {
				throw new CapabilityRefusedError('undeclared_action', `relay '${relay.mount}' does not declare this action`)
			}
			if (!permits([...perms], action)) {
				throw new CapabilityRefusedError('undeclared_action', `the token IAM signed for the key of relay '${relay.mount}' does not carry this action`)
			}
			return this.#parts.mint.publicApp(frame, action, subject)
		}
		const budget = deadline(step.approved.timeoutMs, context.signal ?? undefined)
		const { signal } = budget
		try {
			const answer = await enclosed(invocation, this.#hold(where, context.exec), async () => {
				let result: unknown
				try {
					result = await runInRequest(frame, async () => {
						const handles = invocation.handles('mutation', NO_DECLARATION, subject, { carried: new Set() })
						const ctx = Object.freeze({
							app,
							db: Object.freeze({ app: (action: string) => handles.app(app(action)) }),
							signal,
							requestId: context.requestId,
						})
						return await runAsSite(`'${where}'`, NO_EGRESS, async () => await step.handler({ input: parsed, ctx }))
					})
				} finally {
					frame.end()
				}
				const schema = approvedStepSchema(step.approved, 'output', step.output, `'${where}'`)
				// Serialized here, before the commit, as the answer carries it: a value JSON would change rolls back.
				const wire = survivingOutput(where, schema, validatedResult(`'${where}'`, schema, result))
				if (context.maxOutputBytes !== undefined && new TextEncoder().encode(wire.body).byteLength > context.maxOutputBytes) {
					throw new ServerFault('step_output_too_large', `the output of '${where}' is larger than ${context.maxOutputBytes} bytes`)
				}
				// Synchronous work may have kept the abort timer from firing: the deadline itself decides.
				await invocation.commit(signal, budget.at)
				return wire
			})
			await this.#sent(live, context.exec)
			return answer
		} finally {
			budget.clear()
			await invocation.rollback()
		}
	}

	/** What a static endpoint is served with: the same token check and files as every other endpoint. */
	#staticParts(): StaticParts {
		return { verification: this.#parts, assets: this.#parts.assets }
	}

	/** Token, caller kind, requirement, then admission. */
	async #authorize(row: CredentialedEndpoint, request: Request): Promise<Caller> {
		return await authorize(this.#parts, row, request)
	}

	/**
	 * A staged-kit site runs in one transaction: its statements commit after the handler returned, the output passed
	 * validation and an attachment was encoded, and roll back on a throw, a refused output, a file over its limit or a
	 * cancelled request. So an audited export keeps its log row only when its file goes out. Only after that commit does
	 * `ctx.kick` send its jobs, which the answer neither waits for nor depends on.
	 */
	async #procedure(
		served: Extract<ServedEndpoint, { kind: 'procedure' }>,
		request: Request,
		exec: RequestExecutionContext | undefined,
	): Promise<Response | FileDownload> {
		const caller = await this.#authorize(served.row, request)
		const admission = served.admission ?? DEFAULT_ADMISSION
		await this.#admit(served.row, admission, request, caller.subject)
		const keyed = this.#keyed(served, request, caller)
		const body = await procedureBody(served, request, this.#parts.fileKinds)
		try {
			return await this.#procedureInvocation(served, request, exec, caller, admission, body, keyed)
		} finally {
			// Whatever refuses the request once the body is open, a multipart body's stream and deadline end here.
			await body.multipart?.close()
		}
	}

	async #procedureInvocation(
		served: Extract<ServedEndpoint, { kind: 'procedure' }>,
		request: Request,
		exec: RequestExecutionContext | undefined,
		caller: Caller,
		admission: ProcedureAdmission,
		body: Awaited<ReturnType<typeof procedureBody>>,
		keyed: KeyedRequest | null,
	): Promise<Response | FileDownload> {
		// Signed tokens are verified as the input is parsed; the texts they carry are what the request may redirect to.
		const carried = new Set<string>()
		const fields = this.#parts.tokens.verifyFields(served.row.input, body.multipart === null ? body.input : body.multipart.json, carried)
		const query = this.#verifiedQuery(served.row, served.query, request, carried)
		const frame = new RequestFrame(crypto.randomUUID(), {
			readOnly: served.readOnly === true,
			endpoint: served.row.id,
			standing: (dimension, action) => this.#standing(caller, action, dimension),
		})
		const work = new FileWork(frame, frame.id)
		const site = served.site
		const live = liveSite(this.#parts.live, `'${served.row.id}'`, boundTo(frame, () => false, 'ctx.live'), originOf(request))
		const invocation = site === undefined
			? null
			: new Invocation(frame, this.#data(), site.kind === 'query' || served.readOnly === true, live)
		const page = served.live === undefined
			? null
			: new LiveQuery(`'${served.row.id}'`, this.#parts.live.dimensions, boundTo(frame, () => false, 'ctx.live'))
		const watched = page !== null && answersJson(served.row) && this.#pageWaits(caller, request) ? page : null
		const kicks = kickRecorder(`'${served.row.id}'`, site?.declaration.kicks ?? [])
		let outcome: 'open' | 'committing' = 'open'
		let budget: Deadline | null = null
		try {
			const input = body.multipart === null
				? fields
				: this.#parts.tokens.verifyFields(served.row.input, await this.#fileInput(served, body.multipart, work), carried)
			// The handler's time starts after the last body byte, so a slow upload does not eat it.
			const handlerTime = handlerSignal(request, admission.timeoutMs)
			budget = handlerTime
			const { signal } = handlerTime
			const answer = await enclosedAnswer(invocation, this.#hold(served.row.id, exec), async () => {
				let ran: { readonly replay: Response } | { readonly result: unknown; readonly identity: string | null }
				try {
					ran = await runInRequest(frame, async () => {
						const membership = this.#membershipRequest(served.row, caller, request, frame)
						const binding = this.#parts.fileKinds?.binding(work, watched === null ? undefined : (table) => watched.awaitsScan(table))
						const readCaller = async () =>
							served.caller === undefined ? {} : {
								caller: await resolveCaller(served.caller, this.#callerHandles(served.row, invocation, caller.subject, binding), caller.principal),
							}
						const { access, callerRow } = await admitted(
							served.row,
							() => this.#access(served.row, caller, input, frame, membership),
							readCaller,
							(error, answered) => this.#overruled(served.row.id, request, exec, error, answered),
						)
						for (const capability of access.several ?? []) watched?.held(this.#parts.capabilities.resolve(capability))
						// After every check that refuses the caller, before the handler: a refused caller never reads a receipt.
						const identity = keyed === null ? null : await requestIdentity(input, query, work, `'${served.row.id}'`)
						if (keyed !== null && identity !== null && invocation !== null) {
							const session = await invocation.frameworkSite('a request receipt').session()
							const stored = await keyed.receipts.find(session, keyed.principal, keyed.key)
							if (stored !== null) {
								return { replay: replayed(served.row, approvedOutput(served.row, served.output), stored, identity) }
							}
						}
						const ctx = Object.freeze({
							principal: caller.principal,
							// Only a group that lists `agent` has `ctx.agent`, so its handler tells the person from the person's agent.
							...(served.row.callers.includes(AGENT_CALLER) ? { agent: caller.agent, via: viaOf(request, caller.agent) } : {}),
							...(served.row.session === undefined ? {} : { session: caller.session }),
							requestId: frame.id,
							signal,
							client: requestClient(request, this.#parts.clientVouched),
							url: this.#parts.url,
							...(served.group === true ? { holds: globalHolds(caller.perms, this.#parts.actions) } : {}),
							...access.context,
							...this.#facilities(served.facilities, served.row, membership, access.context['target'], {
								credential: caller.token,
								requestId: request.headers.get(REQUEST_ID_HEADER) ?? frame.id,
							}),
							...this.#terminals(caller.token, request.headers.get(REQUEST_ID_HEADER) ?? frame.id),
							...(served.connect === undefined ? {} : { connect: connectContext(served.connect, frame) }),
							...(served.services === undefined || this.#parts.services === null
								? {}
								: { services: servicesContext(served.services, this.#parts.services, frame, signal) }),
							...(site === undefined || invocation === null
								? {}
								: siteContext(served.row, site, invocation, caller.subject, access.context, binding, watched ?? undefined)),
							// An export's consumer reaches its rows only, never the files of their owners.
							...(site === undefined || invocation === null || served.readOnly === true
								? {}
								: { files: this.#files(served.row.id, invocation, site.kind, work) }),
							...(served.binds === undefined || invocation === null
								? {}
								: { webhooks: this.#webhookBindings(served.row.id, served.binds, invocation, caller.subject) }),
							...this.#signing(`'${served.row.id}'`, site?.declaration.signs ?? []),
							...(site === undefined || invocation === null
								? {}
								: this.#signOuts(served.row, site.declaration, invocation, caller, request.headers.get(REQUEST_ID_HEADER) ?? frame.id)),
							kick: kicks.kick,
							...(site === undefined || invocation === null || site.kind === 'query' || served.readOnly === true
								? {}
								: { notify: this.#notify(`'${served.row.id}'`, invocation), ...live.context }),
							...page?.context,
							...callerRow,
						})
						const args = { input: access.input, ctx, ...(query === undefined ? {} : { query }) }
						const egress = served.egress
						const result = egress === undefined
							? await served.handler(args)
							: await runAsSite(`'${served.row.id}'`, egress, async () => await served.handler(args))
						return { result, identity }
					})
				} finally {
					frame.end()
				}
				// A replay writes nothing: the invocation rolls back, and the files this request staged are released.
				if ('replay' in ran) {
					return ran.replay
				}
				// Before the answer opens a file's stream: a failed write then has nothing to cancel.
				await this.#recordKicks(invocation, kicks)
				const answer = watched !== null
					? new WatchedAnswer(validatedOutput(served.row, approvedOutput(served.row, served.output), ran.result))
					: keyed === null || ran.identity === null || invocation === null
					? await this.#answerOf(served, ran.result, request, work, carried, (run) => invocation === null ? run(undefined) : invocation.read(run))
					: await recorded(
						keyed,
						await invocation.frameworkSite('a request receipt').session(),
						served.row,
						ran.identity,
						validatedOutput(served.row, approvedOutput(served.row, served.output), ran.result),
						Date.now(),
					)
				outcome = 'committing'
				await commitAnswer(invocation, handlerTime, answer)
				return answer
			})
			this.#kickAll(kicks.kicked(), exec)
			await this.#sent(live, exec)
			if (!(answer instanceof WatchedAnswer)) return answer
			return await this.#watchedResponse(answer, served.live, watched, frame, caller, request)
		} catch (error) {
			// A commit refused before its COMMIT is a known rollback, so what the request staged goes now.
			if (refusedCommit(error)) {
				outcome = 'open'
			}
			if (heldActionsRefused(served.row, caller, error)) {
				throw new ForbiddenError('The actions the caller holds do not allow this operation')
			}
			throw error
		} finally {
			budget?.clear()
			await invocation?.rollback()
			// Only a known rollback deletes what the request staged; after a commit that may have happened, the sweep decides.
			if (outcome === 'open') {
				await this.#parts.fileKinds?.release(work)
			}
		}
	}

	/**
	 * Whether a page waits for changes of the answer: a person's, which names its connection, or `-` before it has one. The
	 * agent of a person holds no connection.
	 */
	#pageWaits(caller: Caller, request: Request): boolean {
		const { answers } = this.#parts.live
		if (answers === null || caller.kind !== 'human') return false
		return answers.reports || waitingPage(request)
	}

	/** The answer of a watched query, whose transaction is over, with what its page may be told of. */
	async #watchedResponse(
		{ output }: WatchedAnswer,
		endpoint: LiveEndpoint | undefined,
		query: LiveQuery | null,
		frame: RequestFrame,
		caller: Caller,
		request: Request,
	): Promise<Response> {
		const { answers } = this.#parts.live
		if (answers === null || endpoint === undefined || query === null) return jsonResponse({ result: output }, 200)
		const reader = {
			principal: caller.subject,
			external: isExternalPerson(caller.claims),
			holds: (action: string, dimension: string, value: string) => permits(caller.perms, action, { type: dimension, value }),
			validUntil: caller.claims.exp * 1000,
		}
		const ticket = await answers.ticket(endpoint, query, frame.readOutside, reader)
		return jsonResponse({ result: output, ...(waitingPage(request) ? { live: ticket } : {}) }, 200)
	}

	/**
	 * The request's key, when it carries one (ADR-0078): accepted only on a staged-kit mutation that answers JSON, with
	 * the data layer bound, and that creates no scope (its access form creates the scope at IAM before any receipt could
	 * be read). Anywhere else the key is a 400, so no client believes an unprotected request is protected.
	 */
	#keyed(served: Extract<ServedEndpoint, { kind: 'procedure' }>, request: Request, caller: Caller): KeyedRequest | null {
		const key = requestKeyOf(request)
		if (key === null) {
			return null
		}
		const framework = this.#parts.framework
		const writes = served.site?.kind === 'mutation' && served.readOnly !== true
		const creates = served.row.requirement.kind === 'action' && served.row.requirement.access.form === 'creates'
		if (!writes || creates || framework === null || this.#parts.data === null || !answersJson(served.row)) {
			throw new HttpError(400, 'request_key_not_accepted', `'${served.row.id}' does not answer from a receipt; send it without Idempotency-Key`)
		}
		return { receipts: framework.receipts, principal: caller.subject, key }
	}

	/** A multipart body's input: its JSON part with every file part staged for `work`, parsed strictly as one input. */
	async #fileInput(
		served: { readonly row: EndpointRow; readonly input: Schema | null },
		multipart: MultipartInput,
		work: FileWork,
	): Promise<Readonly<Record<string, unknown>>> {
		const files = await multipart.files(work)
		if (served.input === null) {
			throw new ServerFault('contract_inconsistent', `'${served.row.id}' takes files and declares no input`)
		}
		return strictInput(served.row, approvedInput(served.row, served.input), { ...multipart.json, ...files })
	}

	/**
	 * The output as JSON, projected and validated whole; an attachment's file, whose rows are projected, validated and
	 * encoded one at a time, so a result over a limit stops before it is copied; or the stored file the handler answered.
	 */
	async #answerOf(
		served: Extract<ServedEndpoint, { kind: 'procedure' }>,
		result: unknown,
		request: Request,
		work: FileWork,
		carried: ReadonlySet<string>,
		read: FileStateRead,
	): Promise<Response | FileDownload> {
		const output = served.row.output
		if (output !== null && isFileShape(output)) {
			return await this.#fileKinds(served.row.id).download(work, served.row.id, output.kind, result, read)
		}
		const file = output !== null && isAttachmentShape(output) ? output : null
		if (file !== null) {
			return attachmentResponse(served.row.id, file, served.output, result)
		}
		return outputResponse(served.row, approvedOutput(served.row, served.output), result, request, carried)
	}

	/** A POST's `query`, parsed from the URL, each signed token in it verified; `undefined` without one. */
	#verifiedQuery(
		row: EndpointRow,
		query: ProcedureQuery | undefined,
		request: Request,
		carried: Set<string>,
	): Readonly<Record<string, unknown>> | undefined {
		const read = readQuery(row, query?.schema, query?.shape, request)
		return read === undefined ? undefined : this.#parts.tokens.verifyFields(query?.shape ?? null, read, carried)
	}

	/** `ctx.tokens` of a site that declares `signs`; nothing for one that declares none, whose type has no such member. */
	#signing(site: string, signs: readonly string[]): { readonly tokens?: object } {
		return signs.length === 0 ? {} : { tokens: this.#parts.tokens.context(site, signs) }
	}

	/** `ctx.signOuts` of a mutation that declares `signsOut`, as its caller; nothing for any other, whose type has no such member. */
	#signOuts(
		row: CredentialedEndpoint,
		declaration: SiteDeclaration,
		invocation: Invocation,
		caller: Caller,
		requestId: string,
	): { readonly signOuts?: object } {
		const reach = declaration.signsOut
		if (reach === null || reach === 'finish') {
			return {}
		}
		const iam = this.#parts.membership
		if (iam === null) {
			throw new ServerFault('facility_unbound', `'${row.id}' signs people out, and boot bound no IAM membership transport`)
		}
		return {
			signOuts: signOutStart({
				iam,
				caller: { credential: caller.token, requestId },
				principal: caller.subject,
				reach,
				requests: this.#framework().signOuts,
				...invocation.frameworkSite('ctx.signOuts'),
			}),
		}
	}

	#fileKinds(endpoint: string): StoredFileKinds {
		const kinds = this.#parts.fileKinds
		if (kinds === null) {
			throw new ServerFault('facility_unbound', `'${endpoint}' takes or answers a file, and boot bound no file kinds`)
		}
		return kinds
	}

	/** `ctx.webhooks` of a procedure that declares `binds`: its bindings are written in the invocation's transaction. */
	#webhookBindings(endpoint: string, webhook: BindableWebhook, invocation: Invocation, principal: string): (name: string) => object {
		return webhookBindings({
			site: `'${endpoint}'`,
			webhook,
			tables: () => this.#framework().webhooks,
			authority: this.#parts.capabilities,
			...invocation.frameworkSite('ctx.webhooks'),
			principal,
		})
	}

	/** `ctx.notify` of a writing site: one row of the framework's notifications, in the invocation's transaction (ADR-0088 §6). */
	#notify(site: string, invocation: Invocation): Notify {
		return notifier(this.#parts.notify, { site, tables: () => this.#framework().notifications, ...invocation.frameworkSite('ctx.notify') })
	}

	/** `ctx.files` of a staged-kit site: `put` and `open` of the stored files, bound to the invocation and the request's work. */
	#files(endpoint: string, invocation: Invocation, kind: DataKind, work: FileWork): object {
		return storedFilesHandle(this.#parts.fileKinds, work, {
			where: `'${endpoint}'`,
			check: invocation.fileCheck(),
			writes: kind !== 'query',
			read: (run) => invocation.read(run),
		})
	}

	/** The handles the caller's row is read through: the invocation's, declaring nothing an application handle reaches. */
	#callerHandles(row: EndpointRow, invocation: Invocation | null, principal: string, files: FileBinding | undefined): DataHandles {
		if (invocation === null) {
			throw new ServerFault('facility_unbound', `'${row.id}' reads the caller's row, and its site reaches no data`)
		}
		return invocation.handles('query', NO_DECLARATION, principal, 'declared', files)
	}

	#data(): DataAccess {
		const data = this.#parts.data
		if (data === null) {
			throw new ServerFault('facility_unbound', 'a site reaches data through ctx.db, and boot bound no @fabrika/db layer')
		}
		return data
	}

	/**
	 * The access form failed with `error`, and reading the caller's row ended the request with `answered` instead. A
	 * failure is still logged and reported, or a broken access view would go unseen; a refusal is dropped.
	 */
	#overruled(endpoint: string, request: Request, exec: RequestExecutionContext | undefined, error: unknown, answered: unknown): void {
		if (error instanceof MaintenanceFenceError || errorResponse(error, endpoint).status < 500) return
		const requestId = request.headers.get(REQUEST_ID_HEADER)
		const delivery = this.#parts.failures.record({ endpoint, selected: true, requestId, status: errorResponse(answered, endpoint).status, error })
		exec?.waitUntil(delivery)
	}

	/** Where an invocation of `site` reports a long hold of its transaction: `FailureReports`, its delivery kept alive like a failure's. */
	#hold(site: string, exec: RequestExecutionContext | undefined): Hold {
		return {
			site,
			held: (heldMs) => {
				// The transaction already settled: a report that cannot be made, kept or sent never changes the answer.
				try {
					const delivery = this.#parts.failures.held(site, heldMs).catch(() => undefined)
					exec?.waitUntil(delivery)
				} catch {
					// Dropped, like a delivery that fails.
				}
			},
		}
	}

	/** The caller's authority at IAM for this request, when the endpoint's access form names a dimension and an action. */
	#membershipRequest(row: CredentialedEndpoint, caller: Caller, request: Request, frame: RequestFrame): MembershipRequest | null {
		const iam = this.#parts.membership
		if (iam === null || row.requirement.kind !== 'action' || row.requirement.access.form === 'app') {
			return null
		}
		return {
			iam,
			caller: { credential: caller.token, requestId: request.headers.get(REQUEST_ID_HEADER) ?? frame.id },
			delegation: request.headers.get(DELEGATION_HEADER),
			dimension: row.requirement.access.dimension,
			action: row.requirement.action,
			capabilities: this.#parts.capabilities,
		}
	}

	/** `ctx.terminals`, with the credential IAM takes the request's application from: the caller's, or the workload's. */
	#terminals(credential: string, requestId: string): { readonly terminals?: TerminalIdentification } {
		const rpc = this.#parts.terminals
		return rpc === null ? {} : { terminals: terminalIdentification(rpc, { app: this.#parts.audience, credential, requestId }) }
	}

	/** `ctx.members` and `ctx.links`, for exactly the endpoints the artifact gives them. */
	#facilities(
		facilities: Facilities,
		row: CredentialedEndpoint,
		membership: MembershipRequest | null,
		target: unknown,
		caller: MembershipRequestCaller,
	): Readonly<Record<string, unknown>> {
		if (facilities.members === 'application') {
			return { members: applicationDirectory(this.#parts.membership, caller, row.id) }
		}
		const reads = facilities.members === null || facilities.members === 'manage' || row.requirement.kind !== 'action' ? null : facilities.members
		const directory = reads === null ? {} : { members: memberDirectory(membership, target, { endpoint: row.id, ...reads }) }
		if (facilities.members !== 'manage' && facilities.links.length === 0) {
			return directory
		}
		if (membership === null) {
			throw new ServerFault('facility_unbound', `'${row.id}' manages members or links, and boot bound no IAM membership transport`)
		}
		const members = facilities.members === 'manage' ? { members: memberManagement(membership) } : directory
		const links = facilities.links.length === 0
			? {}
			: { links: linkIssuing(membership, facilities.links, this.#parts.containers.get(membership.dimension) ?? []) }
		return { ...members, ...links }
	}

	async #access(
		row: CredentialedEndpoint,
		caller: Caller,
		input: Readonly<Record<string, unknown>>,
		frame: RequestFrame,
		membership: MembershipRequest | null,
	): Promise<Access> {
		if (row.requirement.kind === 'member') {
			return { context: {}, input }
		}
		if (row.requirement.kind === 'capabilities') {
			return await this.#capabilities(row.requirement, caller, input, frame)
		}
		if (row.requirement.kind === 'anyOf') {
			// `#authorize` ran `satisfies`, which `anyOf` meets only with a global grant of a listed action.
			const [first, ...rest] = row.requirement.actions.filter((action) => caller.perms.some((entry) => permits([entry], action)))
			if (first === undefined) {
				throw new ForbiddenError(`The caller holds none of '${row.id}''s actions as a global grant`)
			}
			return { context: { app: this.#parts.mint.anyOf(frame, [first, ...rest], caller.subject) }, input }
		}
		const { action, access } = row.requirement
		switch (access.form) {
			case 'over':
				return { context: { within: this.#within(caller, action, access.dimension, frame) }, input }
			case 'in': {
				const { value, rest } = takeField(input, access.from)
				return { context: { target: await this.#inRef(caller, action, access.dimension, value, frame) }, input: rest }
			}
			case 'on': {
				if (access.from === null) {
					return await this.#linkTarget(row, caller, action, access.dimension, input, frame)
				}
				const { value, rest } = takeField(input, access.from)
				return { context: { target: await this.#onRef(caller, action, access.dimension, value, frame) }, input: rest }
			}
			case 'creates': {
				if (membership === null) {
					throw new ServerFault('facility_unbound', `'${row.id}' creates a scope, and boot bound no IAM membership transport`)
				}
				const value = await createScope(membership)
				return { context: { created: this.#parts.mint.ref(frame, access.dimension, action, caller.subject, value, new Map()) }, input }
			}
			case 'app': {
				// `#authorize` ran `satisfies`, which the app form meets only with a global grant of the action.
				return { context: { app: this.#parts.mint.app(frame, action, caller.subject) }, input }
			}
		}
	}

	/**
	 * The values of `dimension` in which the caller holds `action`, directly or through a container, and its grants on the
	 * dimensions inside it, so a list returns every row a single-object read admits (S4); all for a global grant.
	 */
	#within(caller: Caller, action: string, dimension: string, frame: RequestFrame): Within<string, string> {
		const direct = scopedValues(caller.perms, action, dimension)
		if (direct === null) {
			return this.#parts.mint.within(frame, dimension, action, caller.subject, 'all')
		}
		const held = this.#heldContainers(caller.perms, action, dimension)
		const inside = this.#heldContained(caller.perms, action, dimension)
		const related = this.#heldRelations(caller.perms, action, [dimension, ...(this.#parts.containers.get(dimension) ?? [])])
		const revealing = this.#heldRevealing(caller.perms, action, [dimension, ...(this.#parts.containers.get(dimension) ?? [])])
		if (direct.length === 0 && held.length === 0 && inside.length === 0 && related.length === 0 && revealing.length === 0) {
			throw new ForbiddenError(`The caller holds '${action}' in no ${dimension}`)
		}
		return this.#parts.mint.within(frame, dimension, action, caller.subject, direct, held, inside, related, revealing)
	}

	/** A scope value the caller acts in: without a grant on it or on a container of it, 403 whether it exists or not. */
	async #inRef(caller: Caller, action: string, dimension: string, value: string, frame: RequestFrame): Promise<Ref<string, string>> {
		const direct = permits(caller.perms, action, { type: dimension, value })
		const dimensions = [dimension, ...(this.#parts.containers.get(dimension) ?? [])]
		const candidates = this.#heldRelations(caller.perms, action, dimensions)
		const revealing = this.#heldRevealing(caller.perms, action, dimensions)
		const through = this.#throughCandidates(caller.perms, action, dimension)
		const none = candidates.length === 0 && revealing.length === 0 && through.relations.length === 0 && through.paths.length === 0
		if (!direct && this.#heldContainers(caller.perms, action, dimension).length === 0 && none) {
			throw new ForbiddenError(`The caller does not hold '${action}' in this ${dimension}`)
		}
		const chain = await this.#chain(dimension, value)
		if (holdsOnChain(caller.perms, action, dimension, value, chain ?? new Map())) {
			if (chain === null) {
				throw new NotFoundError('Not found')
			}
			return this.#parts.mint.ref(frame, dimension, action, caller.subject, value, chain)
		}
		if (chain === null) {
			throw new ForbiddenError(`The caller does not hold '${action}' in this ${dimension}`)
		}
		const related = await this.#relatedOn(caller.subject, this.#atObject(candidates, dimension, chain), action, dimension, value, chain)
		const revealed = await this.#revealedOn(revealing, action, dimension, value, chain)
		const asked = { relations: this.#atObject(through.relations, dimension, chain), paths: through.paths }
		const paths = await this.#heldThrough(caller.subject, asked, action, dimension, value)
		if (related.length === 0 && revealed.length === 0 && paths.relations.length === 0 && paths.paths.length === 0) {
			throw new ForbiddenError(`The caller does not hold '${action}' in this ${dimension}`)
		}
		return this.#parts.mint.ref(frame, dimension, action, caller.subject, value, chain, holdsOf(related, paths.relations), revealed, paths.paths)
	}

	/** An object the caller acts on; one it may not act on is indistinguishable from a missing one. */
	async #onRef(caller: Caller, action: string, dimension: string, value: string, frame: RequestFrame): Promise<Ref<string, string>> {
		const chain = await this.#chain(dimension, value)
		if (chain === null) {
			throw new NotFoundError('Not found')
		}
		if (holdsOnChain(caller.perms, action, dimension, value, chain)) {
			return this.#parts.mint.ref(frame, dimension, action, caller.subject, value, chain)
		}
		const dimensions = [dimension, ...chain.keys()]
		const candidates = this.#atObject(this.#heldRelations(caller.perms, action, dimensions), dimension, chain)
		const related = await this.#relatedOn(caller.subject, candidates, action, dimension, value, chain)
		const revealed = await this.#revealedOn(this.#heldRevealing(caller.perms, action, dimensions), action, dimension, value, chain)
		const through = this.#throughCandidates(caller.perms, action, dimension)
		const asked = { relations: this.#atObject(through.relations, dimension, chain), paths: through.paths }
		const paths = await this.#heldThrough(caller.subject, asked, action, dimension, value)
		if (related.length === 0 && revealed.length === 0 && paths.relations.length === 0 && paths.paths.length === 0) {
			throw new NotFoundError('Not found')
		}
		return this.#parts.mint.ref(frame, dimension, action, caller.subject, value, chain, holdsOf(related, paths.relations), revealed, paths.paths)
	}

	/**
	 * The caller's relations and grants of `action` at the nodes the secondary paths of `dimension`'s table reach, where a
	 * path holds the action for a Ref (`writeThrough`), at the path's dimension or a container of it: what a Ref held
	 * through a path may carry, before the database says which reach the object.
	 */
	#throughCandidates(perms: PermissionEntry[], action: string, dimension: string): HeldThrough {
		const dimensions: string[] = []
		for (const path of this.#parts.paths.get(dimension) ?? []) {
			if (!path.actions.includes(action)) continue
			for (const at of [path.dimension, ...(this.#parts.containers.get(path.dimension) ?? [])]) {
				if (!dimensions.includes(at)) dimensions.push(at)
			}
		}
		if (dimensions.length === 0) {
			return NONE_THROUGH
		}
		const paths = dimensions.flatMap((at) => {
			const values = scopedValues(perms, action, at) ?? []
			return values.length === 0 ? [] : [{ dimension: at, values }]
		})
		return { relations: this.#heldRelations(perms, action, dimensions), paths }
	}

	/**
	 * Of `candidates`, those that reach the object `value` of `dimension` through a path holding `action`, or through a
	 * relation held inside a node, now; such a relation comes back narrowed to the node the database matched. The grants
	 * and the nodes go to the database in batches of at most `MAX_WITHIN_VALUES` values, as one statement binds them; the
	 * relations held anywhere with the first.
	 */
	async #heldThrough(principal: string, candidates: HeldThrough, action: string, dimension: string, value: string): Promise<HeldThrough> {
		const check = this.#parts.database?.holdsThrough
		if (check === undefined || (candidates.relations.length === 0 && candidates.paths.length === 0)) {
			return NONE_THROUGH
		}
		const batches: { relations: RelationHold[]; paths: ContainerGrant[]; size: number }[] = [{ relations: [], paths: [], size: 0 }]
		const add = (values: readonly string[], put: (batch: { relations: RelationHold[]; paths: ContainerGrant[] }, chunk: string[]) => void) => {
			for (let start = 0; start < values.length; start += MAX_WITHIN_VALUES) {
				const chunk = values.slice(start, start + MAX_WITHIN_VALUES)
				let batch = batches[batches.length - 1] ?? { relations: [], paths: [], size: 0 }
				if (batch.size + chunk.length > MAX_WITHIN_VALUES) {
					batch = { relations: [], paths: [], size: 0 }
					batches.push(batch)
				}
				put(batch, chunk)
				batch.size += chunk.length
			}
		}
		for (const hold of candidates.relations) {
			const inside = hold.inside
			if (inside === null) {
				batches[0]?.relations.push(hold)
				continue
			}
			add(inside.values, (batch, chunk) => batch.relations.push({ relation: hold.relation, inside: { dimension: inside.dimension, values: chunk } }))
		}
		for (const grant of candidates.paths) {
			add(grant.values, (batch, chunk) => batch.paths.push({ dimension: grant.dimension, values: chunk }))
		}
		let relations: RelationHold[] = []
		const paths = new Map<string, Set<string>>()
		for (const batch of batches) {
			if (batch.relations.length === 0 && batch.paths.length === 0) continue
			const held = await check(dimension, value, action, principal, batch.relations, batch.paths)
			relations = holdsOf(relations, held.relations)
			for (const grant of held.paths) {
				const values = paths.get(grant.dimension) ?? new Set<string>()
				for (const at of grant.values) values.add(at)
				paths.set(grant.dimension, values)
			}
		}
		return { relations, paths: [...paths].map(([at, values]) => ({ dimension: at, values: [...values] })) }
	}

	/**
	 * What the caller holds of `action` in `dimension`, as a `Within` of it would carry it, without the grants inside it:
	 * the standing an insert that hands out access through a path judges its writer by; empty when it holds none.
	 */
	#standing(caller: Caller, action: string, dimension: string): WithinGrant {
		const dimensions = [dimension, ...(this.#parts.containers.get(dimension) ?? [])]
		const containers = this.#heldContainers(caller.perms, action, dimension)
		const relations = this.#heldRelations(caller.perms, action, dimensions)
		const revealing = this.#heldRevealing(caller.perms, action, dimensions)
		const values = scopedValues(caller.perms, action, dimension) ?? 'all'
		return { kind: 'within', dimension, action, principal: caller.subject, values, containers, contained: [], relations, revealing }
	}

	/**
	 * Of `revealing`, the caller's grants of `action` at nodes of revealing dimensions, those whose row reveals the object
	 * or a container on its chain to its members for `action`, now: what a Ref held through member reveals carries.
	 */
	async #revealedOn(
		revealing: readonly ContainerGrant[],
		action: string,
		dimension: string,
		value: string,
		chain: ReadonlyMap<string, string>,
	): Promise<ContainerGrant[]> {
		const check = this.#parts.database?.revealsToMembers
		if (check === undefined || revealing.length === 0) {
			return []
		}
		const nodeOf = (at: string) => (at === dimension ? value : chain.get(at))
		const held: ContainerGrant[] = []
		for (const grant of revealing) {
			const found = new Set<string>()
			for (const reveal of this.#parts.memberReveals.get(grant.dimension) ?? []) {
				const node = reveal.actions.includes(action) ? nodeOf(reveal.dimension) : undefined
				for (let start = 0; node !== undefined && start < grant.values.length; start += MAX_WITHIN_VALUES) {
					for (const at of await check(grant.dimension, grant.values.slice(start, start + MAX_WITHIN_VALUES), reveal.dimension, node, action)) {
						found.add(at)
					}
				}
			}
			if (found.size > 0) held.push({ dimension: grant.dimension, values: [...found] })
		}
		return held
	}

	/**
	 * The relations through which the caller holds `action` at a node of one of `dimensions`, at the relation's own
	 * dimension or at an ancestor a reveal of `action` names: a `~rel` entry (a global grant of a role with `via`) holds it
	 * anywhere, a `~relin` entry (a scoped grant of one) only inside its node, so only where the relation's dimension and
	 * the reveal's are the node's dimension or lie inside it. The nodes of one relation and dimension are one hold; a
	 * relation held anywhere needs none. An entry of a relation the contract does not declare counts for none.
	 */
	#heldRelations(perms: PermissionEntry[], action: string, dimensions: readonly string[]): RelationHold[] {
		const anywhere: string[] = []
		const inside = new Map<string, { relation: string; dimension: string; values: string[] }>()
		for (const entry of perms) {
			const scope = entry.scope
			if (scope === null || !matchAction(entry.action, action)) continue
			if (scope.type === RELATION_SCOPE_TYPE) {
				if (this.#relationReaches(scope.value, action, dimensions, null) && !anywhere.includes(scope.value)) anywhere.push(scope.value)
				continue
			}
			const held = scope.type === RELATION_INSIDE_SCOPE_TYPE ? parseRelationInside(scope) : null
			if (held === null || !this.#relationReaches(held.relation, action, dimensions, held.dimension)) continue
			const key = JSON.stringify([held.relation, held.dimension])
			const hold = inside.get(key) ?? { relation: held.relation, dimension: held.dimension, values: [] }
			if (!hold.values.includes(held.node)) hold.values.push(held.node)
			inside.set(key, hold)
		}
		const holds: RelationHold[] = anywhere.map((relation) => ({ relation, inside: null }))
		for (const hold of inside.values()) {
			if (!anywhere.includes(hold.relation)) holds.push({ relation: hold.relation, inside: { dimension: hold.dimension, values: hold.values } })
		}
		return holds
	}

	/**
	 * Whether `relation` holds `action` at a node of one of `dimensions`: at its own dimension, or at an ancestor a reveal
	 * of `action` names. Held inside a node of `within`, only where that dimension is `within` or lies inside it.
	 */
	#relationReaches(relation: string, action: string, dimensions: readonly string[], within: string | null): boolean {
		const at = this.#parts.relations.get(relation)
		const lies = (dimension: string) => within === null || dimension === within || (this.#parts.containers.get(dimension) ?? []).includes(within)
		if (at === undefined || !lies(at)) return false
		return dimensions.includes(at) || this.#revealed(relation, action).some((dimension) => dimensions.includes(dimension) && lies(dimension))
	}

	/**
	 * Of `holds`, those that may reach an object of `dimension` whose chain is `chain`: every one held anywhere, and one
	 * held inside nodes only where its dimension is the object's or lies on its chain. Its nodes stay as held: the database
	 * compares the object's column with them (`holdsThrough`), as a `Within` of them would, never this process.
	 */
	#atObject(holds: readonly RelationHold[], dimension: string, chain: ReadonlyMap<string, string>): RelationHold[] {
		return holds.filter((hold) => hold.inside === null || hold.inside.dimension === dimension || chain.has(hold.inside.dimension))
	}

	/** The ancestor dimensions a reveal of `relation` holds `action` at. */
	#revealed(relation: string, action: string): string[] {
		return (this.#parts.reveals.get(relation) ?? []).filter((reveal) => reveal.actions.includes(action)).map((reveal) => reveal.dimension)
	}

	/**
	 * Of `candidates`, the relations a row of which names the caller at the object or at a container on its chain, or
	 * reaches a row that reveals one of them for `action`, now. One held inside a node is judged by the database on the
	 * object's row (`holdsThrough`), which compares its column for the node's dimension too; a dimension no table owns
	 * has no such row, so there it holds nothing.
	 */
	async #relatedOn(
		principal: string,
		candidates: readonly RelationHold[],
		action: string,
		dimension: string,
		value: string,
		chain: ReadonlyMap<string, string>,
	): Promise<RelationHold[]> {
		const relates = this.#parts.database?.relates
		const reveals = this.#parts.database?.reveals
		if (relates === undefined) {
			return []
		}
		const nodeOf = (at: string | undefined) => (at === dimension ? value : at === undefined ? undefined : chain.get(at))
		const related: RelationHold[] = []
		const inside: RelationHold[] = []
		for (const hold of candidates) {
			if (hold.inside !== null) {
				inside.push(hold)
				continue
			}
			const relation = hold.relation
			const node = nodeOf(this.#parts.relations.get(relation))
			if (node !== undefined && (await relates(relation, node, principal))) {
				related.push(hold)
				continue
			}
			if (reveals === undefined) continue
			for (const revealed of this.#revealed(relation, action)) {
				const at = nodeOf(revealed)
				if (at !== undefined && (await reveals(relation, revealed, at, principal, action))) {
					related.push(hold)
					break
				}
			}
		}
		if (inside.length > 0 && this.#parts.ownedDimensions.has(dimension)) {
			related.push(...(await this.#heldThrough(principal, { relations: inside, paths: [] }, action, dimension, value)).relations)
		}
		return related
	}

	/**
	 * Several capabilities, each minted as its single access form mints it, in their declared order, so the first one
	 * refused answers. Each reads its value from the input as the caller sent it; the fields they read are removed after.
	 * `HandlerInput` (`types.ts`) removes the same fields from the handler's input type.
	 */
	async #capabilities(
		requirement: CapabilitiesRequirement,
		caller: Caller,
		input: Readonly<Record<string, unknown>>,
		frame: RequestFrame,
	): Promise<Access> {
		const minted: Record<string, unknown> = {}
		const read = new Set<string>()
		for (const [name, { action, access }] of Object.entries(requirement.capabilities)) {
			if (access.form === 'over') {
				minted[name] = this.#within(caller, action, access.dimension, frame)
				continue
			}
			const { value } = takeField(input, access.from)
			read.add(access.from)
			minted[name] = access.form === 'in'
				? await this.#inRef(caller, action, access.dimension, value, frame)
				: await this.#onRef(caller, action, access.dimension, value, frame)
		}
		const rest = Object.freeze(Object.fromEntries(Object.entries(input).filter(([field]) => !read.has(field))))
		return { context: { capabilities: Object.freeze(minted) }, input: rest, several: Object.values(minted) }
	}

	/**
	 * A link procedure acts on the object its key is bound to. The key's mount must be this endpoint's, and the chain
	 * it was issued for must still be where the object lies: a link for a note moved since stops working.
	 */
	async #linkTarget(
		row: CredentialedEndpoint,
		caller: Caller,
		action: string,
		dimension: string,
		input: Readonly<Record<string, unknown>>,
		frame: RequestFrame,
	): Promise<Access> {
		const link = caller.link
		if (link === null || link.mount !== row.source.name) {
			throw new ForbiddenError(`'${row.id}' admits only a key of the link mount '${row.source.name}'`)
		}
		const [object, ...containers] = link.chain
		if (object === undefined || object.type !== dimension || !permits(caller.perms, action, object)) {
			throw new ForbiddenError(`The link does not grant '${action}' on a ${dimension}`)
		}
		const chain = await this.#chain(dimension, object.value)
		const unchanged = chain !== null && chain.size === containers.length && containers.every((scope) => chain.get(scope.type) === scope.value)
		if (chain === null || !unchanged) {
			throw new NotFoundError('This link no longer reaches its object')
		}
		return { context: { target: this.#parts.mint.ref(frame, dimension, action, caller.subject, object.value, chain) }, input }
	}

	/**
	 * The token verifies for this host and this action, and was not accepted before unless it is the `repeatable` one: a
	 * failure is 400, as a 0.5 form answered, an unreachable provider 503.
	 */
	async #challenge(action: string, verifier: ChallengeVerifier, token: string | null, request: Request, repeatable: string | null): Promise<void> {
		const verdict = token === null ? null : await verifier.verify({ token, hostname: new URL(request.url).hostname, action })
		if (verdict?.outcome === 'unavailable') {
			throw new ServerFault('challenge_unavailable', `the ${verifier.provider} challenge of '${action}' could not be verified`, 503)
		}
		if (verdict?.outcome === 'misconfigured') {
			throw new ServerFault('challenge_misconfigured', `the ${verifier.provider} challenge of '${action}' refused the application's secret`, 503)
		}
		const refused = verdict?.outcome !== 'passed'
			|| (token !== repeatable
				&& !(await this.#framework().admissions.recordChallenge(action, sha256Hex(verdict.replayKey), verdict.recordMs)))
		if (refused) {
			throw new HttpError(400, 'challenge_failed', 'The challenge did not verify; solve it again')
		}
	}

	/**
	 * A public procedure, in the order of ADR-0063's public request: the in-flight share (503), then every bucket in the
	 * order of `bucketsOf` (429), each charged before the body is read and kept whatever follows; the bounded body and the
	 * strict input (413, 400); the workload token, before a challenge spends its token (503); the challenge (400); then
	 * the handler in one transaction, the output and the commit. The handler's time starts after the last body byte.
	 */
	async #public(
		served: Extract<ServedEndpoint, { kind: 'public' }>,
		request: Request,
		exec: RequestExecutionContext | undefined,
	): Promise<Response | FileDownload> {
		admitContentType(served.row, request)
		// A visitor is no principal a receipt could be kept for (ADR-0078).
		if (requestKeyOf(request) !== null) {
			throw new HttpError(
				400,
				'request_key_not_accepted',
				`'${served.row.id}' is public and does not answer from a receipt; send it without Idempotency-Key`,
			)
		}
		const release = this.#parts.publicShare.enter()
		if (release === null) {
			throw new HttpError(503, 'public_share_full', 'Too many anonymous requests at once; try again shortly')
		}
		let multipart: MultipartInput | null = null
		try {
			const { admission } = served
			await this.#admit(served.row, admission, request, null)
			const body = await procedureBody({ row: served.row, input: served.input }, request, this.#parts.fileKinds)
			multipart = body.multipart
			// Signed tokens are verified as the input is parsed, before the workload token and the challenge.
			const carried = new Set<string>()
			const fields = this.#parts.tokens.verifyFields(served.row.input, body.multipart === null ? body.input : body.multipart.json, carried)
			const query = this.#verifiedQuery(served.row, served.query, request, carried)
			const authority = await served.credential.authority()
			if (!authority.ok) {
				throw new ServerFault('workload_unauthorized', `the key of public procedure '${served.row.id}' gives it no authority: ${authority.reason}`, 503)
			}
			if (admission.challenge !== null) {
				const token = fields[CHALLENGE_FIELD]
				await this.#challenge(
					admission.challenge.action,
					admission.challenge.verifier,
					typeof token === 'string' ? token : null,
					request,
					admission.repeatableToken,
				)
			}
			return await this.#publicInvocation(served, request, body, fields, query, carried, authority, exec)
		} finally {
			await multipart?.close()
			release()
		}
	}

	/**
	 * A fresh ALTCHA challenge for this host: within the anonymous share and after the endpoint's buckets, as a public
	 * procedure is admitted. It reads no body and writes nothing but the buckets.
	 */
	async #issueChallenge(served: Extract<ServedEndpoint, { kind: 'challenge' }>, request: Request): Promise<Response> {
		const release = this.#parts.publicShare.enter()
		if (release === null) {
			throw new HttpError(503, 'public_share_full', 'Too many anonymous requests at once; try again shortly')
		}
		try {
			await this.#admit(served.row, served.admission, request, null)
			return jsonResponse(await served.issuer.issue(new URL(request.url).hostname), 200)
		} finally {
			release()
		}
	}

	/**
	 * The Web Push subscription row (ADR-0088 §7): the caller's token, then a terminal's refusal (a shared browser records
	 * no subscription), the caller's bucket, the body, and one transaction of the framework's own table under the token's
	 * subject. A record bound to another principal, or a replacement of an endpoint that was not the caller's, is a 409,
	 * and the transaction rolls back whatever it already removed.
	 */
	async #pushSubscription(
		served: Extract<ServedEndpoint, { kind: 'push-subscription' }>,
		request: Request,
		exec: RequestExecutionContext | undefined,
	): Promise<Response> {
		const caller = await this.#authorize(served.row, request)
		if (caller.principal.kind !== 'user' || caller.principal.terminal !== undefined) {
			throw new ForbiddenError('A terminal is a shared browser, and records no push subscription')
		}
		await this.#admit(served.row, served.admission, request, caller.subject)
		const asked = pushSubscriptionRequest(await readBodyInTime(request, maxBytesOf(served.row)), () => {
			if (served.key === null) {
				throw new ServerFault('push_key_missing', 'the environment holds no VAPID key, so no subscription is recorded', 503)
			}
			return served.key
		})
		const push = this.#framework().push
		const principal = caller.subject
		const frame = new RequestFrame(crypto.randomUUID(), { readOnly: false, endpoint: served.row.id })
		const invocation = new Invocation(frame, this.#data(), false, null)
		const budget = handlerSignal(request, served.admission.timeoutMs)
		try {
			return await enclosedAnswer(invocation, this.#hold(served.row.id, exec), async () => {
				const session = await invocation.frameworkSite('the push subscription').session()
				let endpoint: string
				if (asked.op === 'record') {
					endpoint = asked.subscription.endpoint
					const outcome = await push.record(session, principal, uuidv7(), asked.subscription, asked.replace, Date.now())
					if (outcome === 'taken') {
						throw new HttpError(409, 'push_subscription_taken', 'This subscription is bound to another person; unsubscribe and subscribe again')
					}
					if (outcome === 'not_replaceable') {
						throw new HttpError(409, 'push_replacement_refused', 'The replaced subscription was not yours; subscribe again')
					}
				} else {
					endpoint = asked.endpoint
					if (asked.op === 'remove') {
						await push.remove(session, principal, endpoint)
					}
				}
				const answer: PushSubscriptionAnswer = { status: await push.binding(session, principal, endpoint), endpoint }
				frame.end()
				const response = jsonResponse(answer, 200)
				await commitAnswer(invocation, budget, response)
				return response
			})
		} finally {
			frame.end()
			budget.clear()
			await invocation.rollback()
		}
	}

	/**
	 * Who asks for a live connection or renews one (ADR-0105): the token's person, whom the application's own rule for its
	 * people (`ctx.caller`) admits. Somebody that rule refuses loses every connection they hold, not only this request.
	 */
	async #liveCaller(
		served: Extract<ServedEndpoint, { kind: 'live-socket' | 'live-renew' | 'live-join' }>,
		request: Request,
		exec: RequestExecutionContext | undefined,
	): Promise<{ readonly live: LivePort; readonly caller: LiveCaller; readonly person: Caller }> {
		// Before the application's rule is read: an end it asks for from here on is about this request too.
		const askedAt = this.#decidedAt(request)
		const { hub: live } = this.#parts.live
		if (live === null) {
			throw new ServerFault('live_unavailable', 'this runtime serves no live connection; its pages refresh by the clock', 503)
		}
		const caller = await this.#authorize(served.row, request)
		// Whoever stays connected comes by every half a minute, so nothing that nobody told waits longer.
		this.#inBackground(this.#parts.live.teller?.rest() ?? null, exec)
		if (served.caller !== undefined) {
			try {
				await this.#checkCallerRow(served.row, served.caller, caller, request, exec)
			} catch (error) {
				// A hub that was not told ends them all the same: no renewal of theirs gets past this rule.
				if (error instanceof ForbiddenError) await endLive(live, `'${served.row.id}'`, [{ principal: caller.subject }])
				throw error
			}
		}
		return {
			live,
			person: caller,
			caller: { principal: caller.subject, external: isExternalPerson(caller.claims), askedAt, validUntil: caller.claims.exp * 1000 },
		}
	}

	/**
	 * Lets a page into a room (ADR-0112): the check that an endpoint of the room's action makes on the object, so one the
	 * caller may not see is indistinguishable from a missing one. Who is online takes its action in the whole application,
	 * and is nobody's from outside.
	 */
	async #join(
		served: Extract<ServedEndpoint, { kind: 'live-socket' | 'live-renew' | 'live-join' }>,
		request: Request,
		exec: RequestExecutionContext | undefined,
	): Promise<Response> {
		const { caller: { askedAt, external, validUntil }, person } = await this.#liveCaller(served, request, exec)
		const asked = askedRoom(await readBodyInTime(request, maxBytesOf(served.row)))
		const { answers, rules: { rooms = {}, online } } = this.#parts.live
		const reader = {
			principal: person.subject,
			external,
			holds: (action: string, dimension: string, value: string) => permits(person.perms, action, { type: dimension, value }),
			validUntil,
		}
		let held: CapabilityGrant | null = null
		let expires: Readonly<Record<string, number>> | undefined
		let place: { readonly room: string; readonly name: string | null } = { room: ONLINE_ROOM, name: null }
		if ('online' in asked) {
			if (online === undefined || external || !permits(person.perms, online.action)) throw new NotFoundError('Not found')
		} else {
			const rule = Object.hasOwn(rooms, asked.room) ? rooms[asked.room] : undefined
			const [[name, value] = ['', ''], ...more] = Object.entries(asked.key)
			if (rule === undefined) throw new NotFoundError('Not found')
			if (name !== `${rule.on}Id` || more.length > 0) throw new HttpError(400, 'live_join', `The key of this room is { ${rule.on}Id }`)
			held = await this.#heldOn(served.row, person, rule.action, rule.on, value, request, exec)
			expires = rule.expires
			place = { room: roomIdOf(asked.room, rule.on, value), name: asked.room }
		}
		const ticket = await answers?.admission(held, askedAt, reader, place) ?? null
		if (ticket === null) throw new ServerFault('live_unavailable', 'nobody could say when this access ends, so nobody is let in now', 503)
		return jsonResponse({ ...ticket, ...(expires === undefined ? {} : { expires }) }, 200)
	}

	/** What the caller holds `action` on the object by, decided in a transaction of its own (404 without it). */
	async #heldOn(
		row: CredentialedEndpoint,
		caller: Caller,
		action: string,
		dimension: string,
		value: string,
		request: Request,
		exec: RequestExecutionContext | undefined,
	): Promise<CapabilityGrant> {
		return await this.#reading(
			row,
			request,
			exec,
			(frame, invocation) =>
				runInRequest(frame, async () => {
					const ref = await this.#onRef(caller, action, dimension, value, frame)
					if (this.#parts.data !== null && !await this.#callerHandles(row, invocation, caller.subject, undefined).isThere(ref)) {
						throw new NotFoundError('Not found')
					}
					return this.#parts.capabilities.resolve(ref)
				}),
		)
	}

	/** When the proxy decided a request to a live row, and never later than now; now, for one that does not say. */
	#decidedAt(request: Request): number {
		const now = Date.now()
		const at = Number(request.headers.get(DECIDED_AT_HEADER) ?? now)
		if (!Number.isSafeInteger(at)) return now
		this.#clocks.compare('the proxy', at, now)
		return Math.min(now, at)
	}

	/** The caller's row, read in a transaction of its own; no row, or one the declaration refuses, is its 403. */
	async #checkCallerRow(
		row: CredentialedEndpoint,
		declaration: CallerDeclaration,
		caller: Caller,
		request: Request,
		exec: RequestExecutionContext | undefined,
	): Promise<void> {
		await this.#reading(row, request, exec, async (frame, invocation) => {
			const handles = this.#callerHandles(row, invocation, caller.subject, undefined)
			await runInRequest(frame, () => resolveCaller(declaration, handles, caller.principal))
		})
	}

	/** `work` of one of the framework's own rows, in a transaction that only reads. */
	async #reading<T>(
		row: CredentialedEndpoint,
		request: Request,
		exec: RequestExecutionContext | undefined,
		work: (frame: RequestFrame, invocation: Invocation) => Promise<T>,
	): Promise<T> {
		const frame = new RequestFrame(crypto.randomUUID(), { readOnly: true, endpoint: row.id })
		const invocation = new Invocation(frame, this.#data(), true, null)
		const budget = handlerSignal(request, PROCEDURE_LIMITS.timeoutMs)
		try {
			return await enclosed(invocation, this.#hold(row.id, exec), async () => {
				const result = await work(frame, invocation)
				frame.end()
				await invocation.commit(budget.signal, budget.at)
				return result
			})
		} finally {
			frame.end()
			budget.clear()
			await invocation.rollback()
		}
	}

	/**
	 * The Web Push inbox (ADR-0088 §4–§7): the worker names its subscription, and gets the caller's notifications this
	 * subscription has not read, at most `PUSH_INBOX_LIMITS.rows`, of which only those the caller may read now. A row about an
	 * object takes the `on` check of an endpoint of its action on it (`#onRef`: grants on the object and its containers,
	 * relations, reveals, paths); an application-wide row takes the action as a global grant; an action the contract no
	 * longer declares reads nothing. Every row read counts as read, shown or not, so a row the caller lost is not
	 * read again. `more` counts the caller's other unread rows, unchecked: a count for the worker's summary, never
	 * text. A subscription of another principal is deleted and answered as not the caller's, and so is one the table
	 * does not hold. One transaction under the token's subject.
	 */
	async #pushInbox(
		served: Extract<ServedEndpoint, { kind: 'push-inbox' }>,
		request: Request,
		exec: RequestExecutionContext | undefined,
	): Promise<Response> {
		const caller = await this.#authorize(served.row, request)
		// A terminal is a shared browser (§7): a subscription recorded there in a person's own session must never show
		// that person's text to whoever holds the terminal. The worker closes what it showed and unsubscribes on a 403.
		if (caller.principal.kind !== 'user' || caller.principal.terminal !== undefined) {
			throw new ForbiddenError('A terminal is a shared browser, and reads no notification')
		}
		await this.#admit(served.row, served.admission, request, caller.subject)
		const { endpoint } = pushInboxRequest(await readBodyInTime(request, maxBytesOf(served.row)))
		const framework = this.#framework()
		const principal = caller.subject
		const frame = new RequestFrame(crypto.randomUUID(), { readOnly: false, endpoint: served.row.id })
		const invocation = new Invocation(frame, this.#data(), false, null)
		const budget = handlerSignal(request, served.admission.timeoutMs)
		try {
			return await enclosedAnswer(invocation, this.#hold(served.row.id, exec), async () => {
				const session = await invocation.frameworkSite('the push inbox').session()
				const subscription = await framework.push.inbox(session, principal, endpoint)
				let answer: PushInboxAnswer = { mine: false, notifications: [], more: 0 }
				if (subscription !== null) {
					const now = Date.now()
					const unread = await framework.notifications.unread(session, principal, subscription, now, PUSH_INBOX_LIMITS.rows)
					const shown: PushInboxAnswer['notifications'][number][] = []
					for (const notification of unread) {
						if (await runInRequest(frame, () => this.#mayRead(caller, notification.about, frame))) {
							shown.push({ id: notification.id, title: notification.title, body: notification.body, path: notification.path })
						}
					}
					await framework.notifications.markRead(session, subscription, unread.map((notification) => notification.id))
					answer = { mine: true, notifications: shown, more: await framework.notifications.countUnread(session, principal, subscription, now) }
				}
				frame.end()
				const response = jsonResponse(answer, 200)
				await commitAnswer(invocation, budget, response)
				return response
			})
		} finally {
			frame.end()
			budget.clear()
			await invocation.rollback()
		}
	}

	/**
	 * Whether the caller may read a notification about `about` now: the check an endpoint of its action makes. Any
	 * failure but "not found" fails the whole read, so nothing counts as read and every later push answers 500 until the row
	 * expires. `ctx.notify` keeps that from happening under the contract it ran under: it writes only a declared action
	 * and dimension, and locates a key of a dimension a table owns in the writer's transaction, so a value Postgres cannot
	 * cast fails the writer, not here. A row lives seven days, though, and a later deploy within them that gives a
	 * dimension an owning table (a bare scope value now keyed by a `uuid`) can still make an older row fail here.
	 *
	 * It reads outside the inbox's transaction, on a second connection, on purpose. That transaction may have waited for
	 * the lock on the subscription, and Postgres answers `now()` in it with the time before the wait: an access view that
	 * compares a grant's end with `now()` would still admit one that ended meanwhile.
	 */
	async #mayRead(caller: Caller, about: NotificationAbout, frame: RequestFrame): Promise<boolean> {
		if (!this.#parts.actions.includes(about.action)) {
			return false
		}
		if (about.dimension === null) {
			return permits(caller.perms, about.action)
		}
		try {
			await this.#onRef(caller, about.action, about.dimension, about.value, frame)
			return true
		} catch (error) {
			if (error instanceof NotFoundError) {
				return false
			}
			throw error
		}
	}

	/**
	 * Writes each kick's wake in the invocation's transaction, after the handler and before the commit: a rollback leaves
	 * none, and a crash between the commit and the kick's start leaves the wake to the scheduler. A kick due now is due by
	 * the database's clock, which takes the lease and marks the wakes a run owns.
	 */
	async #recordKicks(invocation: Invocation | null, kicks: KickRecorder): Promise<void> {
		const framework = this.#parts.framework
		if (invocation === null || framework === null || !kicks.recorded()) {
			return
		}
		const transaction = await invocation.frameworkSite('ctx.kick').session()
		for (const wake of kicks.wakes(await framework.wakes.now(transaction))) {
			await framework.wakes.schedule(wake, transaction)
		}
	}

	/**
	 * Sends each job kicked without `at` once, after the commit: in the background, never awaited and never rejecting.
	 * Without an execution context a kick runs detached.
	 */
	#kickAll(jobs: readonly string[], exec: RequestExecutionContext | undefined): void {
		for (const job of new Set(jobs)) this.#inBackground(this.#parts.kick(job), exec)
	}

	/**
	 * Tells the hub of what a site committed. The answer waits for one thing: that whoever lost access by it holds nothing any
	 * more, so that nothing reaches them after the person who took it away saw it done.
	 */
	async #sent(live: LiveSite, exec: RequestExecutionContext | undefined): Promise<void> {
		const telling = live.send()
		if (telling === null) return
		this.#inBackground(telling.told, exec)
		this.#inBackground(telling.after, exec)
		if (telling.ended === null) return
		const { promise: late, resolve } = Promise.withResolvers<void>()
		const timer = setTimeout(resolve, LIVE_ENDED_MS)
		await Promise.race([telling.ended, late])
		clearTimeout(timer)
	}

	/** Work after a commit, which the answer neither waits for nor depends on; it never rejects. */
	#inBackground(work: Promise<void> | null, exec: RequestExecutionContext | undefined): void {
		if (work === null) return
		try {
			exec?.waitUntil(work)
		} catch {
			// The work goes on for as long as the runtime does, and what the site committed stands.
		}
	}

	/**
	 * Takes one from each bucket of the endpoint, in order, before the body is read; a full one is a 429, and a take
	 * stays taken whatever the request does next. `caller` is the principal a `perCaller` bucket counts. A
	 * `bytesPerHour` budget is charged the body's declared length, at most the endpoint's body limit, or that limit when
	 * the body declares none.
	 */
	async #admit(row: EndpointRow, admission: ProcedureAdmission, request: Request, caller: string | null): Promise<void> {
		const endpoint = row.id
		for (const { bucket, limit } of bucketsOf(admission.rate, request, caller)) {
			if (!(await this.#framework().admissions.take(endpoint, bucket, limit))) {
				throw new HttpError(429, 'rate_limited', `'${endpoint}' admits no more calls this minute; try again later`)
			}
		}
		const bytesPerHour = admission.rate.bytesPerHour
		if (bytesPerHour === null) {
			return
		}
		const declared = Number(request.headers.get('Content-Length') ?? '')
		const charged = Math.min(Number.isSafeInteger(declared) && declared > 0 ? declared : maxBytesOf(row), maxBytesOf(row))
		if (charged > 0 && !(await this.#framework().admissions.reserveBytes(endpoint, charged, bytesPerHour))) {
			throw new HttpError(429, 'rate_limited', `'${endpoint}' admits no more bytes this hour; try again later`)
		}
	}

	async #publicInvocation(
		served: Extract<ServedEndpoint, { kind: 'public' }>,
		request: Request,
		body: Awaited<ReturnType<typeof procedureBody>>,
		fields: Readonly<Record<string, unknown>>,
		query: Readonly<Record<string, unknown>> | undefined,
		carried: Set<string>,
		authority: { readonly perms: readonly PermissionEntry[]; readonly token: string },
		exec: RequestExecutionContext | undefined,
	): Promise<Response | FileDownload> {
		const { perms } = authority
		const kicks = kickRecorder(`'${served.row.id}'`, served.site.declaration.kicks)
		const frame = new RequestFrame(crypto.randomUUID(), { readOnly: served.site.kind === 'query', endpoint: served.row.id })
		const live = liveSite(this.#parts.live, `'${served.row.id}'`, boundTo(frame, () => false, 'ctx.live'))
		const work = new FileWork(frame, frame.id)
		const invocation = new Invocation(frame, this.#data(), served.site.kind === 'query', live)
		const subject = publicSubject(served.row.id)
		const app = (action: string): AppCapability<string> => {
			if (frame.ended) {
				throw new CapabilityRefusedError('ended', `request ${frame.id} has ended; it mints no capability`)
			}
			if (!served.actions.includes(action)) {
				throw new CapabilityRefusedError('undeclared_action', `public procedure '${served.row.id}' does not declare this action`)
			}
			if (!permits([...perms], action)) {
				throw new CapabilityRefusedError('undeclared_action', `the token IAM signed for the key of '${served.row.id}' does not carry this action`)
			}
			return this.#parts.mint.publicApp(frame, action, subject)
		}
		let outcome: 'open' | 'committing' = 'open'
		let budget: Deadline | null = null
		try {
			// The file parts come after the challenge, so a refused visitor stores nothing.
			const input = body.multipart === null
				? fields
				: this.#parts.tokens.verifyFields(served.row.input, await this.#fileInput(served, body.multipart, work), carried)
			// The handler's time starts after the last body byte, so a slow upload does not eat it.
			const handlerTime = handlerSignal(request, served.admission.timeoutMs)
			budget = handlerTime
			const { signal } = handlerTime
			const answer = await enclosedAnswer(invocation, this.#hold(served.row.id, exec), async () => {
				let result: unknown
				try {
					result = await runInRequest(frame, async () => {
						const handles = invocation.handles(
							served.site.kind,
							served.site.declaration,
							subject,
							{ carried },
							this.#parts.fileKinds?.binding(work),
						)
						const where = `'${served.row.id}'`
						const ctx = Object.freeze({
							principal: Object.freeze({ kind: 'public', endpoint: served.row.id }),
							requestId: frame.id,
							signal,
							client: requestClient(request, this.#parts.clientVouched),
							url: this.#parts.url,
							app,
							db: Object.freeze({ app: (action: string) => handles.app(app(action)) }),
							...this.#signing(`'${served.row.id}'`, served.site.declaration.signs),
							files: storedFilesHandle(this.#parts.fileKinds, work, {
								where,
								check: boundTo(frame, () => false, 'ctx.files'),
								writes: served.site.kind !== 'query',
								read: (run) => invocation.read(run),
							}),
							...this.#terminals(authority.token, request.headers.get(REQUEST_ID_HEADER) ?? frame.id),
							kick: kicks.kick,
							...(served.site.kind === 'query' ? {} : { notify: this.#notify(where, invocation), ...live.context }),
						})
						const args = { input, ctx, ...(query === undefined ? {} : { query }) }
						return await runAsSite(
							`'${served.row.id}'`,
							siteEgress(served.site.declaration, null, this.#parts.certificates),
							async () => await served.handler(args),
						)
					})
				} finally {
					frame.end()
				}
				await this.#recordKicks(invocation, kicks)
				const output = served.row.output
				const answer = output !== null && isFileShape(output)
					? await this.#fileKinds(served.row.id).download(work, served.row.id, output.kind, result, (run) => invocation.read(run))
					: outputResponse(served.row, approvedOutput(served.row, served.output), result, request, carried)
				outcome = 'committing'
				await commitAnswer(invocation, handlerTime, answer)
				return answer
			})
			this.#kickAll(kicks.kicked(), exec)
			await this.#sent(live, exec)
			return answer
		} catch (error) {
			// A commit refused before its COMMIT is a known rollback, so what the request staged goes now.
			if (refusedCommit(error)) {
				outcome = 'open'
			}
			throw error
		} finally {
			budget?.clear()
			await invocation.rollback()
			if (outcome === 'open') {
				await this.#parts.fileKinds?.release(work)
			}
		}
	}

	/**
	 * A webhook delivery, in order: the binding the path names, the signature over the raw body with that binding's
	 * secret, the account a GitHub payload names, the input, then the delivery key — the hash of the binding, the signed
	 * id and the signed body, so a replay is ignored whatever its unsigned headers say. The handler gets a `Ref` of the bound
	 * value for each declared action, or mints application-wide ones when the webhook is bound to `'app'`, and the
	 * key; it runs at least once: a failed run is forgotten and redelivered.
	 */
	async #webhook(
		served: Extract<ServedEndpoint, { kind: 'webhook' }>,
		request: Request,
		params: Readonly<Record<string, string>>,
		exec: RequestExecutionContext | undefined,
	): Promise<Response> {
		admitContentType(served.row, request)
		const limit = maxBytesOf(served.row)
		const body = await readBodyInTime(request, limit)
		const tables = this.#framework().webhooks
		const bindingId = params[WEBHOOK_BINDING_PARAMETER] ?? ''
		const binding = BINDING_ID.test(bindingId) ? await tables.binding(served.webhook, bindingId) : null
		if (binding === null) {
			throw new NotFoundError('Not found')
		}
		if (served.scheme === 'twilio' && this.#parts.origin === null) {
			throw new ServerFault(
				'webhook_unverifiable',
				`webhook '${served.webhook}' checks Twilio's signature over its public URL, and the environment has no FABRIKA_APP_ORIGIN`,
			)
		}
		const target = rawRequestTarget(request.url)
		const url = this.#parts.origin === null ? null : `${this.#parts.origin}${target.pathname}${target.search}`
		if (!(await verifyDelivery(served.scheme, { headers: request.headers, body, url }, binding.secret, Date.now()))) {
			throw new UnauthorizedError('The delivery signature does not verify with this binding')
		}
		const payload = mediaType(request.headers.get('Content-Type')) === FORM_URLENCODED_TYPE
			? paramsObject(new URLSearchParams(utf8Body(body)), served.row.input)
			: parseJson(body)
		// Slack confirms a new events URL by asking it to echo a challenge, signed like every delivery; no handler runs.
		const challenge = served.scheme === 'slack' ? slackChallenge(payload) : null
		if (challenge !== null) {
			return jsonResponse({ challenge }, 200)
		}
		// Only GitHub names the account in its payload; another provider's binding is its own secret.
		if (served.scheme === 'github-sha256' && !githubAccounts(payload).includes(binding.account)) {
			throw new ForbiddenError('The delivery names another account than its binding accepts')
		}
		const input = strictInput(served.row, approvedInput(served.row, served.input), stripped(served, payload))
		const bound = served.boundTo.kind === 'app' ? APP_BINDING_SCOPE.type : served.boundTo.dimension
		if (binding.scope.type !== bound) {
			throw new ServerFault(
				'webhook_binding_mismatch',
				`binding '${binding.id}' reaches a '${binding.scope.type}', and '${served.webhook}' is bound to '${bound}'`,
			)
		}
		const chain = served.boundTo.kind === 'app' ? new Map<string, string>() : await this.#chain(binding.scope.type, binding.scope.value)
		if (chain === null) {
			throw new NotFoundError('The bound value no longer exists')
		}
		// Asked before the delivery is claimed: a delivery that cannot run is one the provider must redeliver.
		const authority = await served.credential.authority()
		if (!authority.ok) {
			throw new ServerFault('workload_unauthorized', `the key of webhook '${served.webhook}' gives it no authority: ${authority.reason}`, 503)
		}
		const unheld = served.actions.find((action) => !permits([...authority.perms], action))
		if (unheld !== undefined) {
			throw new ServerFault('workload_unauthorized', `the token IAM signed for the key of webhook '${served.webhook}' does not carry '${unheld}'`, 503)
		}
		const key = await deliveryKey(binding.id, body, signedDeliveryId(served.scheme, request.headers))
		const budgetMs = served.timeoutMs
		const now = Date.now()
		const leaseMs = budgetMs + WEBHOOK_CLAIM_GRACE_MS
		const claim = await tables.claimDelivery(binding.id, key, now, leaseMs, now - WEBHOOK_REPLAY_RETENTION_MS)
		if (claim === null) {
			// A copy still holds the claim, and may never commit: answered as received, its event would be lost with it.
			if (!(await tables.deliveryCompleted(binding.id, key))) {
				return comeBackIn(Math.ceil(leaseMs / 1000))
			}
			return jsonResponse({ result: { received: true } }, 200)
		}
		const frame = new RequestFrame(crypto.randomUUID())
		const work = new FileWork(frame, frame.id)
		const site = served.site
		// The claim stays outside the delivery's transaction, and its completion commits inside it, with the work.
		const live = liveSite(this.#parts.live, `webhook '${served.webhook}'`, boundTo(frame, () => false, 'ctx.live'))
		const invocation = site === undefined ? null : new Invocation(frame, this.#data(), false, live)
		const kicks = kickRecorder(`webhook '${served.webhook}'`, site?.kicks ?? [])
		// Only its time ends it: a sender that hangs up sends the event again, and would stop the same work at the same point.
		const budget = deadline(budgetMs)
		const { signal } = budget
		let committing = false
		try {
			await enclosed(invocation, this.#hold(served.row.id, exec), async () => {
				try {
					await runInRequest(frame, async () => {
						const subject = webhookSubject(binding.id)
						const reach = this.#webhookReach(served, frame, subject, binding.scope.value, chain)
						const principal: WebhookPrincipal = Object.freeze({ kind: 'webhook', bindingId: binding.id })
						const delivery = Object.freeze({ key })
						const handles = site === undefined || invocation === null
							? null
							: invocation.handles('mutation', site, subject, 'declared', this.#parts.fileKinds?.binding(work))
						const data = site === undefined || invocation === null || handles === null
							? {}
							: {
								db: siteData(handles, (action) => handles.app(reach.app(action))),
								sql: site.sql === null ? undeclaredSql(served.row.id, 'mutation') : invocation.sql(site.sql),
							}
						const client = requestClient(request, this.#parts.clientVouched)
						const args = {
							input,
							ctx: Object.freeze({
								principal,
								requestId: frame.id,
								signal,
								client,
								url: this.#parts.url,
								...reach.context,
								delivery,
								files: storedFilesHandle(this.#parts.fileKinds, work, {
									where: `webhook '${served.webhook}'`,
									check: boundTo(frame, () => false, 'ctx.files'),
									writes: true,
									read: (run) => invocation === null ? run(undefined) : invocation.read(run),
								}),
								...this.#signing(`webhook '${served.webhook}'`, site?.signs ?? []),
								kick: kicks.kick,
								...(site === undefined || site.services.length === 0 || this.#parts.services === null
									? {}
									: { services: servicesContext(site.services, this.#parts.services, frame, signal) }),
								...(invocation === null ? {} : { notify: this.#notify(`webhook '${served.webhook}'`, invocation), ...live.context }),
								...data,
							}),
						}
						if (site === undefined) {
							await served.handler(args)
						} else {
							await runAsSite(`webhook '${served.webhook}'`, siteEgress(site, null, this.#parts.certificates), async () => await served.handler(args))
						}
					})
				} finally {
					frame.end()
				}
				const using = invocation === null ? undefined : await invocation.frameworkSite('the delivery claim').session()
				if (!(await tables.completeDelivery(claim, using))) {
					throw new ServerFault('webhook_claim_lost', `the claim of a delivery to '${served.webhook}' expired and another copy took it over`)
				}
				await this.#recordKicks(invocation, kicks)
				committing = true
				// Late or abandoned, it still commits: the claim fences a second copy, and a rollback would only repeat the work.
				await invocation?.commit(null)
			})
			this.#kickAll(kicks.kicked(), exec)
			await this.#sent(live, exec)
		} catch (error) {
			await invocation?.rollback()
			// Only a known rollback deletes what the delivery staged; after a commit that may have happened, the sweep decides.
			// A commit refused before its COMMIT is a known rollback too.
			if (!committing || refusedCommit(error)) {
				await this.#parts.fileKinds?.release(work)
			}
			// The provider redelivers a failed delivery; giving the claim back lets the redelivery run at once. The unsigned
			// delivery header is the caller's word, so the log names only the endpoint.
			console.error(`fabrika: ${served.row.id}: delivery_failed; the provider's redelivery runs it again`)
			await tables.releaseDelivery(claim)
			throw error
		} finally {
			budget.clear()
		}
		return jsonResponse({ result: { received: true } }, 200)
	}

	/**
	 * What a delivery's handler acts with: a `Ref` of the bound value for each declared action, or, for a webhook bound to
	 * `'app'`, `ctx.app(<action>)`, which mints a declared action the webhook's token carries; `ctx.db.app` binds its
	 * handles to what `app` mints, and a webhook bound to a dimension refuses both.
	 */
	#webhookReach(
		served: Extract<ServedEndpoint, { kind: 'webhook' }>,
		frame: RequestFrame,
		subject: string,
		value: string,
		chain: ReadonlyMap<string, string>,
	): { readonly context: Readonly<Record<string, unknown>>; readonly app: (action: string) => AppCapability<string> } {
		const boundTo = served.boundTo
		if (boundTo.kind === 'dimension') {
			const refs = Object.freeze(
				Object.fromEntries(served.actions.map((action) => [action, this.#parts.mint.ref(frame, boundTo.dimension, action, subject, value, chain)])),
			)
			const app = boundWebhookApp(served.webhook)
			return { context: { refs, app }, app }
		}
		// The delivery checked once that the token carries every declared action, before it was recorded.
		const app = (action: string): AppCapability<string> => {
			if (frame.ended) {
				throw new CapabilityRefusedError('ended', `delivery ${frame.id} has ended; it mints no capability`)
			}
			if (!served.actions.includes(action)) {
				throw new CapabilityRefusedError('undeclared_action', `webhook '${served.webhook}' does not declare this action`)
			}
			return this.#parts.mint.app(frame, action, subject)
		}
		return { context: { app }, app }
	}

	#framework(): FrameworkTables {
		const framework = this.#parts.framework
		if (framework === null) {
			throw new ServerFault('facility_unbound', 'no data layer serves the framework tables')
		}
		return framework
	}

	/** The object's containers, read now, so a Ref carries where it lies today; `null` for a missing object a table owns. */
	async #chain(dimension: string, value: string): Promise<ReadonlyMap<string, string> | null> {
		const database = this.#parts.database
		if (database === null || !this.#parts.ownedDimensions.has(dimension)) {
			return new Map()
		}
		return await database.locate(dimension, value)
	}

	/** The container values of `dimension` in which the caller holds `action`. */
	#heldContainers(perms: PermissionEntry[], action: string, dimension: string): ContainerGrant[] {
		return (this.#parts.containers.get(dimension) ?? []).flatMap((container) => {
			const values = scopedValues(perms, action, container) ?? []
			return values.length === 0 ? [] : [{ dimension: container, values }]
		})
	}

	/**
	 * The caller's grants of `action` at nodes of a dimension whose rows reveal one of `dimensions` for it to their
	 * members; a grant at a container of such a node is not one at the node.
	 */
	#heldRevealing(perms: PermissionEntry[], action: string, dimensions: readonly string[]): ContainerGrant[] {
		return [...this.#parts.memberReveals].flatMap(([source, revealed]) => {
			const reveals = revealed.some((reveal) => reveal.actions.includes(action) && dimensions.includes(reveal.dimension))
			const values = reveals ? scopedValues(perms, action, source) ?? [] : []
			return values.length === 0 ? [] : [{ dimension: source, values }]
		})
	}

	/** The caller's grants of `action` on every dimension that lies inside `dimension`. */
	#heldContained(perms: PermissionEntry[], action: string, dimension: string): ContainerGrant[] {
		return [...this.#parts.containers].flatMap(([inner, containers]) => {
			const values = containers.includes(dimension) ? scopedValues(perms, action, inner) ?? [] : []
			return values.length === 0 ? [] : [{ dimension: inner, values }]
		})
	}
}

/** `ctx.db` (by the access form) and `ctx.sql` of a staged-kit endpoint: the declared tag, or one that refuses. */
function siteContext(
	row: CredentialedEndpoint,
	site: ServedSite,
	invocation: Invocation,
	principal: string,
	access: Readonly<Record<string, unknown>>,
	files: FileBinding | undefined,
	reads?: ReadLog,
): Readonly<Record<string, unknown>> {
	const form = row.requirement.kind === 'member' ? 'member' : row.requirement.kind === 'capabilities' ? 'capabilities' : row.requirement.access.form
	const db = endpointData(invocation.handles(site.kind, site.declaration, principal, 'declared', files, reads), form, {
		target: access['target'],
		within: access['within'],
		created: access['created'],
		app: access['app'],
	})
	return { db, sql: site.declaration.sql === null ? undeclaredSql(row.id, site.kind) : invocation.sql(site.declaration.sql, reads) }
}

/** Whether the caller holds `action` on the value or on any container of its chain; IAM evaluates each as a flat scope. */
function holdsOnChain(perms: PermissionEntry[], action: string, dimension: string, value: string, chain: ReadonlyMap<string, string>): boolean {
	const scopes: (readonly [string, string])[] = [[dimension, value], ...chain]
	return scopes.some(([type, scope]) => permits(perms, action, { type, value: scope }))
}

/**
 * The output, projected and validated whole: JSON, or a redirect to its validated target. `carried` are the texts the
 * request's verified tokens carry: a URL among them is a target the application signed.
 */
/** `ctx.via`. An older proxy passes a client's own header on, so only an agent's call can have come through a tool. */
function viaOf(request: Request, agent: AgentGrant | null): 'mcp' | 'http' {
	return agent !== null && request.headers.get(VIA_HEADER) === MCP_VIA ? 'mcp' : 'http'
}

function outputResponse(row: EndpointRow, schema: Schema, result: unknown, request: Request, carried: ReadonlySet<string>): Response {
	const output = validatedOutput(row, schema, result)
	if (row.output !== null && isRedirectShape(row.output)) {
		return redirectResponse(row, row.output, output, request, carried)
	}
	return jsonResponse({ result: output }, 200)
}

/** The principal a public procedure's capabilities are granted to: its workload, never a visitor. */
function publicSubject(endpoint: string): string {
	return `public:${endpoint}`
}

/** What one part adds to a multipart body beside its bytes: its delimiter and its headers, at most. */
const MULTIPART_PART_OVERHEAD = PROCEDURE_LIMITS.maxPartHeaderBytes + 128

/**
 * What a failed multipart submission answers: a body that broke the format 400, one that did not arrive in time 408,
 * and otherwise the failure itself, whichever step met the broken stream first.
 */
function multipartFailure(error: unknown, parts: MultipartReader, deadline: AbortSignal, request: Request): unknown {
	if (isStructuralError(error) && error.httpStatus < 500) {
		return error
	}
	if (request.signal.aborted) {
		return abortedBody()
	}
	if (deadline.aborted) {
		return new HttpError(408, 'timeout', 'The submission did not arrive in time')
	}
	const broken = error instanceof MultipartError ? error : parts.failure()
	if (broken?.reason === 'interrupted') {
		return abortedBody()
	}
	if (broken !== null) {
		return new HttpError(400, 'multipart', `The body is not the multipart/form-data the form reads: ${broken.message}`)
	}
	return error
}

/** An anonymous endpoint's body limit: the framework's, because the proxy never sees the body. */
function maxBytesOf(row: EndpointRow): number {
	const limit = row.admission?.maxBytes
	if (limit === null || limit === undefined) {
		throw new ServerFault('contract_inconsistent', `'${row.id}' declares no body limit`)
	}
	return limit
}

function parseJson(body: Uint8Array): unknown {
	try {
		return JSON.parse(utf8Body(body))
	} catch {
		throw new BadRequestError('The body is not JSON')
	}
}

function utf8Body(body: Uint8Array): string {
	try {
		return new TextDecoder('utf-8', { fatal: true }).decode(body)
	} catch {
		throw new BadRequestError('The body is not UTF-8')
	}
}

/** The challenge of Slack's `url_verification` request, which the URL answers as `{ challenge }`; `null` for any other. */
function slackChallenge(payload: unknown): string | null {
	if (!isRecord(payload) || payload['type'] !== 'url_verification') {
		return null
	}
	const challenge = payload['challenge']
	return typeof challenge === 'string' ? challenge : null
}

/** A webhook input keeps only the fields it declares: a provider sends many more, and none reaches the handler. */
function stripped(served: Extract<ServedEndpoint, { kind: 'webhook' }>, payload: unknown): unknown {
	try {
		return project(served.input, payload)
	} catch (error) {
		if (error instanceof ProjectionRefusedError) {
			throw new BadRequestError(`'${served.row.id}': the delivery matches no branch of the declared input`)
		}
		throw error
	}
}

/** `value` parsed with the endpoint's strict input schema; a refusal is a 400 naming each issue. */
function strictInput(row: EndpointRow, schema: Schema, value: unknown): Readonly<Record<string, unknown>> {
	return strictValue(`'${row.id}'`, schema, value)
}

/** `value` parsed with the strict input schema of the site `where` names; a refusal is a 400 naming each issue. */
function strictValue(where: string, schema: Schema, value: unknown): Readonly<Record<string, unknown>> {
	const parsed = z.safeParse(zodSchemaOf(schema), value)
	if (!parsed.success) {
		const issues = parsed.error.issues.map((issue) => ({ path: issue.path.map(String).join('.'), code: issue.code, message: issue.message }))
		const first = issues[0]
		throw new HttpError(400, 'validation', first === undefined ? 'Invalid input' : `${first.path || 'input'}: ${first.message}`, { issues })
	}
	if (!isRecord(parsed.data)) {
		throw new BadRequestError(`${where}: the input is not an object`)
	}
	const unstorable = nulAt(parsed.data, [])
	if (unstorable !== null) {
		const path = unstorable.join('.')
		throw new HttpError(400, 'validation', `${path || 'input'}: a string may not contain U+0000`, {
			issues: [{ path, code: 'invalid_format', message: 'a string may not contain U+0000' }],
		})
	}
	return parsed.data
}

/**
 * The path of the first string, or record key, holding U+0000. Postgres `text` cannot store one, so a value the schema
 * admits would otherwise fail its statement as a 500 after the request was admitted.
 */
function nulAt(value: unknown, path: readonly string[]): readonly string[] | null {
	if (typeof value === 'string') {
		return value.includes('\u0000') ? path : null
	}
	if (Array.isArray(value)) {
		for (const [index, item] of value.entries()) {
			const found = nulAt(item, [...path, String(index)])
			if (found !== null) {
				return found
			}
		}
		return null
	}
	if (isRecord(value)) {
		for (const [key, item] of Object.entries(value)) {
			const found = key.includes('\u0000') ? [...path, key] : nulAt(item, [...path, key])
			if (found !== null) {
				return found
			}
		}
	}
	return null
}

/** The strictly parsed input; a procedure without input takes an empty body or `{}`. */
/**
 * A procedure's input: a GET's from the URL's flat parameters; a POST's from its body, JSON or a native form's
 * urlencoded fields, within the row's body limit and deadline.
 */
async function readInput(
	served: { readonly row: EndpointRow; readonly input: Schema | null },
	request: Request,
): Promise<Readonly<Record<string, unknown>>> {
	let body: unknown = {}
	if (served.row.method === 'GET') {
		body = paramsObject(urlParams(request), served.row.input)
	} else {
		const limit = served.row.admission?.maxBytes ?? null
		const text = limit === null
			? await request.text()
			: new TextDecoder().decode(await readBodyInTime(request, limit))
		if (mediaType(request.headers.get('Content-Type')) === FORM_URLENCODED_TYPE) {
			body = paramsObject(new URLSearchParams(text), served.row.input)
		} else if (text.trim() !== '') {
			try {
				body = JSON.parse(text)
			} catch {
				throw new BadRequestError('The body is not JSON')
			}
		}
	}
	if (served.input === null) {
		if (!isRecord(body) || Object.keys(body).length > 0) {
			throw new BadRequestError(`'${served.row.id}' takes no input; send {} or an empty body`)
		}
		return {}
	}
	return strictInput(served.row, approvedInput(served.row, served.input), body)
}

/**
 * A procedure's body: its input read whole (JSON, urlencoded, or a GET's URL parameters), or a multipart body whose JSON
 * part was read and whose file parts follow. Only a procedure with file fields reads multipart.
 */
async function procedureBody(
	served: { readonly row: EndpointRow; readonly input: Schema | null },
	request: Request,
	kinds: StoredFileKinds | null,
): Promise<
	{ readonly input: Readonly<Record<string, unknown>>; readonly multipart: null } | { readonly input: null; readonly multipart: MultipartInput }
> {
	const fields = fileFieldsOf(served.row.input)
	if (served.row.method === 'POST' && fields.size > 0 && mediaType(request.headers.get('Content-Type')) === FORM_MULTIPART_TYPE) {
		return { input: null, multipart: await openMultipart(served.row, fields, request, kinds) }
	}
	return { input: await readInput(served, request), multipart: null }
}

/** A multipart body being read: its JSON input part, read first, and its file parts, read by `files`. */
interface MultipartInput {
	/** The input part's fields: no file field among them; the challenge reads its token from here. */
	readonly json: Readonly<Record<string, unknown>>
	/** Reads every file part as the body streams, staging each for `work`: the file fields' references by name. */
	files(work: FileWork): Promise<Readonly<Record<string, unknown>>>
	/** Ends the read and the body deadline, whatever happened. */
	close(): Promise<void>
}

/**
 * Opens a procedure's `multipart/form-data` body: its first part is the input as JSON (named `input`, at most the
 * procedure's `maxBytes`), and each later part a file of a file field, under the field's name. The whole body arrives
 * within the deadline its `maxBytes` derives and holds at most `maxBytes` and each part's overhead: a declared length
 * past that is refused unread, and a body without one is cut off once it passes it.
 */
async function openMultipart(
	row: EndpointRow,
	fields: ReturnType<typeof fileFieldsOf>,
	request: Request,
	kinds: StoredFileKinds | null,
): Promise<MultipartInput> {
	const boundary = multipartBoundary(request.headers.get('Content-Type'))
	if (boundary === null) {
		throw new HttpError(400, 'admission', `'${row.id}' takes multipart/form-data with a boundary`)
	}
	const maxBytes = maxBytesOf(row)
	const files = [...fields.values()].reduce((sum, field) => sum + field.max, 0)
	const tooLarge = () => new HttpError(413, 'too_large', `The body is larger than the ${maxBytes} bytes '${row.id}' admits`)
	const bodyBytes = maxBytes + (files + 1) * MULTIPART_PART_OVERHEAD
	const declared = Number(request.headers.get('Content-Length') ?? '')
	if (Number.isFinite(declared) && declared > bodyBytes) {
		throw tooLarge()
	}
	const timer = deadline(bodyDeadlineMs(maxBytes), request.signal)
	const body = boundedStream(request.body ?? new Blob([]).stream(), bodyBytes)
	const parts = multipartParts(body.stream, boundary, { maxHeaderBytes: PROCEDURE_LIMITS.maxPartHeaderBytes })
	const failure = (error: unknown) => (body.exceeded() ? tooLarge() : multipartFailure(error, parts, timer.signal, request))
	const stop = () => {
		parts.cancel().catch(() => {})
	}
	timer.signal.addEventListener('abort', stop, { once: true })
	const close = async () => {
		timer.signal.removeEventListener('abort', stop)
		timer.clear()
		await parts.cancel()
	}
	let json: Readonly<Record<string, unknown>>
	try {
		const first = await parts.next()
		if (first === null || first.name !== FILE_INPUT_PART || first.filename !== null) {
			await first?.body.cancel()
			throw new HttpError(400, 'multipart', `'${row.id}': the first part is the input as JSON, named '${FILE_INPUT_PART}', without a filename`)
		}
		const bytes = await readBoundedBytes(first.body, { maxBytes })
		if (bytes === null) {
			throw tooLarge()
		}
		const parsed = parseJson(bytes)
		if (!isRecord(parsed) || Object.keys(parsed).some((name) => fields.has(name))) {
			throw new HttpError(400, 'multipart', `'${row.id}': the input part is an object, and each file field arrives as a part of its own`)
		}
		json = parsed
	} catch (error) {
		const refused = failure(error)
		await close()
		throw refused
	}
	return {
		json,
		close,
		files: async (work) => {
			if (kinds === null) {
				throw new ServerFault('facility_unbound', `'${row.id}' takes files, and boot bound no file kinds`)
			}
			const values: Record<string, unknown> = {}
			const counts = new Map<string, number>()
			try {
				for (let part = await parts.next(); part !== null; part = await parts.next()) {
					const field = fields.get(part.name)
					const count = counts.get(part.name) ?? 0
					if (field === undefined || count >= field.max || part.filename === null) {
						await part.body.cancel()
						throw new HttpError(
							400,
							'multipart',
							`'${row.id}': a part is no file field of the input, a field carries more files than it admits, or a file has no filename`,
						)
					}
					counts.set(part.name, count + 1)
					const file = await kinds.receive(work, field.kind, part)
					if (file === null) {
						continue
					}
					const taken = values[part.name]
					values[part.name] = field.many ? [...(Array.isArray(taken) ? taken : []), file] : file
				}
			} catch (error) {
				throw failure(error)
			}
			return values
		},
	}
}

/** The site an invocation's long hold is logged under, and where it is reported. */
interface Hold {
	readonly site: string
	readonly held: (heldMs: number) => void
}

/**
 * What the access form hands out (`decide`) and the caller's row (`readCaller`, ADR-0079), whose refusal answers before
 * any of the access form.
 *
 * The access form is decided first, while no transaction is open: each of its reads takes a connection of its own, and a
 * request that kept one and waited for a second would wait for ever once as many of them as the pool has connections ran
 * at once. Its refusal waits until the row was read; where that throws too, `overruled` gets both. The row is read in the
 * invocation's transaction, so the handler reads by the same `now()`. A `creates` form reads no row and asks IAM to create
 * a scope, so there the row comes first.
 */
async function admitted<A, R>(
	row: CredentialedEndpoint,
	decide: () => Promise<A>,
	readCaller: () => Promise<R>,
	overruled: (error: unknown, answered: unknown) => void,
): Promise<{ readonly access: A; readonly callerRow: R }> {
	if (row.requirement.kind === 'action' && row.requirement.access.form === 'creates') {
		const callerRow = await readCaller()
		return { access: await decide(), callerRow }
	}
	const [decided] = await Promise.allSettled([decide()])
	let callerRow: R
	try {
		callerRow = await readCaller()
	} catch (error) {
		if (decided.status === 'rejected') overruled(decided.reason, error)
		throw error
	}
	if (decided.status === 'rejected') throw decided.reason
	return { access: decided.value, callerRow }
}

/** Runs `work` in the invocation's transaction (`Invocation.enclose`), or as is without one. */
function enclosed<T>(invocation: Invocation | null, hold: Hold, work: () => Promise<T>): Promise<T> {
	return invocation === null ? work() : invocation.enclose(work, hold.site, hold.held)
}

/**
 * An answer's work, from the handler to its commit, in the invocation's transaction. Where the transaction encloses
 * the work (SQLite) its COMMIT runs after `commitAnswer`, so a failed one cancels a file's object stream here.
 */
async function enclosedAnswer<A extends Response | FileDownload | WatchedAnswer>(
	invocation: Invocation | null,
	hold: Hold,
	work: () => Promise<A>,
): Promise<A> {
	let answer: A | undefined
	try {
		return await enclosed(invocation, hold, async () => {
			answer = await work()
			return answer
		})
	} catch (error) {
		if (answer instanceof FileDownload) {
			await answer.body.cancel()
		}
		throw error
	}
}

/** The validated output of a query that is watched: what its page may be told of is asked once its transaction is over. */
class WatchedAnswer {
	constructor(readonly output: unknown) {}
}

/** Whether `request` is of a page that waits for changes; what else a program sends is no page. */
function waitingPage(request: Request): boolean {
	return request.headers.get(LIVE_CONNECTION_HEADER) === LIVE_NO_CONNECTION || originOf(request) !== null
}

/** The live connection of the page that sent `request`, as the page says; only that connection ever hears its own name. */
function originOf(request: Request): string | null {
	const connection = request.headers.get(LIVE_CONNECTION_HEADER)
	return connection !== null && LIVE_CONNECTION.test(connection) ? connection : null
}

/** Whether a commit was refused before its COMMIT, a known rollback: by the maintenance fence, or past the request's time. */
function refusedCommit(error: unknown): boolean {
	return error instanceof MaintenanceFenceError || (error instanceof ServerFault && error.reason === 'request_cancelled')
}

/**
 * Commits the invocation of an answer that is ready, within the endpoint's own time: synchronous work may have kept the
 * abort timer from firing, so the deadline itself decides. A file's object stream was opened before the commit, so a
 * failed commit cancels it and nothing of it is sent.
 */
async function commitAnswer(invocation: Invocation | null, budget: Deadline, answer: Response | FileDownload | WatchedAnswer): Promise<void> {
	try {
		await invocation?.commit(budget.signal, budget.at)
	} catch (error) {
		if (answer instanceof FileDownload) {
			await answer.body.cancel()
		}
		throw error
	}
}

/** A POST's `query`: the URL's flat parameters, parsed strictly by the declared schema; `undefined` without one. */
function readQuery(
	row: EndpointRow,
	query: Schema | undefined,
	shape: SchemaShape | undefined,
	request: Request,
): Readonly<Record<string, unknown>> | undefined {
	return query === undefined ? undefined : strictInput(row, query, paramsObject(urlParams(request), shape ?? null))
}

/**
 * A redirect's answer: 303 after a POST, 302 after a GET, to a path of the application's own origin, a URL of an origin
 * the output lists, or an http(s) URL a verified token of this request carries as it is. Any other target fails the
 * invocation, so the procedure is never an open redirect.
 */
function redirectResponse(row: EndpointRow, shape: RedirectShape, output: unknown, request: Request, carried: ReadonlySet<string>): Response {
	const to = isRecord(output) && typeof output['to'] === 'string' ? output['to'] : ''
	const own = sameOriginTarget(new URL(request.url).origin, to) !== null
	let listed = false
	if (!own) {
		try {
			const url = new URL(to)
			listed = (url.protocol === 'https:' && shape.origins.includes(url.origin))
				|| ((url.protocol === 'https:' || url.protocol === 'http:') && carried.has(to))
		} catch {
			listed = false
		}
	}
	if (!own && !listed) {
		throw new ServerFault(
			'redirect_refused',
			`'${row.id}' redirected to a target that is neither its own origin's path, a listed origin's URL nor a URL a verified token carries`,
		)
	}
	// The typed client reads the target and decides whether to navigate; a browser's form or link follows the redirect.
	if (asksForJson(request)) {
		return jsonResponse({ result: { to } }, 200)
	}
	return new Response(null, { status: request.method === 'GET' ? 302 : 303, headers: { Location: to } })
}

/** A request whose `Accept` names JSON and not HTML: the typed client's, never a browser navigation's. */
function asksForJson(request: Request): boolean {
	const accept = (request.headers.get('Accept') ?? '').toLowerCase()
	return accept.includes('application/json') && !accept.includes('text/html')
}

/** Removes the `from` field: the only copy of that id the handler gets is the checked capability. */
function takeField(
	input: Readonly<Record<string, unknown>>,
	field: string,
): { readonly value: string; readonly rest: Readonly<Record<string, unknown>> } {
	const value = input[field]
	if (typeof value !== 'string') {
		throw new BadRequestError(`${field}: a string is required`)
	}
	const rest = Object.fromEntries(Object.entries(input).filter(([name]) => name !== field))
	return { value, rest: Object.freeze(rest) }
}

/** The only body a 5xx carries: what failed stays on the server, because it may quote a credential. */
/**
 * The data layer refusing an action in an `anyOf` endpoint to a caller who holds only some of the listed actions: a
 * holder of more might have been allowed, so it is the caller's 403. Under every listed action no caller could be, so
 * it stays the code's fault (a 500, recorded). Read by name, as `errorResponse` reads `@fabrika/db` errors.
 */
function heldActionsRefused(row: EndpointRow, caller: Caller, error: unknown): boolean {
	if (
		row.requirement?.kind !== 'anyOf' || !(error instanceof Error) || error.name !== 'CapabilityError'
		|| Reflect.get(error, 'reason') !== 'wrong_action'
	) {
		return false
	}
	return row.requirement.actions.some((action) => !caller.perms.some((entry) => permits([entry], action)))
}

/**
 * One envelope, `{ error: { type, message, issues? } }`. A client error keeps its own message and issues; every
 * 5xx and every refused capability answers a fixed message; what made a 5xx reaches only `FailureReports`, as a code.
 */
export function errorResponse(error: unknown, where: string): Response {
	if (isStructuralError(error) && error.httpStatus < 500) {
		return toErrorResponse(error)
	}
	if (error instanceof CapabilityLimitError) {
		console.error(`fabrika: ${where}: capability_limit: the caller holds the action in more scope values than one list may carry`)
		return toErrorResponse(new ForbiddenError(`The caller holds the action in more scope values than one list may carry (${MAX_WITHIN_VALUES})`))
	}
	const name = error instanceof Error ? error.name : ''
	// `@fabrika/db` errors carry no status; they are read by name, never by a cross-package `instanceof`.
	if (name === 'NotFoundError') {
		return toErrorResponse(new NotFoundError('Not found'))
	}
	if (name === 'ConflictError') {
		return toErrorResponse(new HttpError(409, 'conflict', 'The object changed since it was read'))
	}
	// The cursor came from the caller, so a bad one is the caller's 400; every other refusal stays the code's 500.
	if (error instanceof Error && name === 'QueryRefusedError' && Reflect.get(error, 'reason') === 'list_cursor') {
		return toErrorResponse(
			new HttpError(400, 'list_cursor', 'The cursor is not the next cursor of a page of this list; list from the first page again'),
		)
	}
	return frameworkErrorResponse(error)
}

/**
 * A step's validated output as its answer carries it (`wireResult`): the parsed-back result must validate again, so on
 * every runtime the relay gets exactly what the wire delivers, and that still meets the output schema.
 */
function survivingOutput(where: string, schema: Schema, output: unknown): { readonly result: unknown; readonly body: string } {
	const wire = wireResult(output)
	if (wire !== null) {
		try {
			validatedResult(`'${where}'`, schema, wire.result)
			return wire
		} catch (error) {
			if (!(error instanceof ServerFault)) {
				throw error
			}
		}
	}
	throw new ServerFault('step_output_unencodable', `the output of '${where}' does not survive JSON as its answer carries it`)
}
