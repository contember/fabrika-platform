// The test kit of a contract application: the application booted in-process behind a stand-in for IAM and the
// production proxy decision. A request takes the production path — proxy-core's verify service over the contract's
// endpoint table, a token signed the way IAM signs it, the proxy's header stripping, `X-Fabrika-Endpoint` — into the
// real `boot` and its dispatcher.

import type { IamMembershipBinding } from '@fabrika/auth'
import {
	AGENT_CALLER,
	AGENT_CLIENT_ID,
	type AgentActClaims,
	type AgentGrantScope,
	agentGrantScopeTokens,
	API_KEY_PREFIX,
	buildAccessClaims,
	buildResourceAccessClaims,
	CLIENT_ADDRESS_HEADER,
	type ConsentRule,
	type ContractArtifact,
	contractDigestText,
	contractWorkloads,
	FABRIKA_APP_ORIGIN,
	FABRIKA_CONTRACT_DIGEST,
	FABRIKA_IAM_APP_ID,
	FABRIKA_IAM_ISSUER,
	FABRIKA_LIVE_KEYS,
	FABRIKA_TOKEN_KEYS,
	type IamGrantRpc,
	type IamTerminalRpc,
	isActionAllowed,
	isAgentLabel,
	isNormalizedMailbox,
	type Jwks,
	MAX_ACCESS_TOKEN_BYTES,
	MAX_AGENT_GRANT_ACTIONS,
	MAX_AGENT_GRANT_SCOPE_LENGTH,
	MAX_APPLICATION_TOKEN_BYTES,
	narrowToAgentGrant,
	normalizeEmailIdentity,
	parseAccessClaims,
	parseAgentGrantScope,
	parseAgentScope,
	type PermissionEntry,
	PROXY_TOKEN_HEADER,
	RESOURCE_ACCESS_TOKEN_TYP,
	SESSION_COOKIE,
	signAccessClaims,
	TOKEN_ALG,
	uniquePermissions,
	UNTRUSTED_FORWARD_HEADERS,
	workloadKeyVariable,
} from '@fabrika/auth-core'
import type { Database } from '@fabrika/db'
import { frameworkTablesOf, isScopedDatabase, type LeaseFence } from '@fabrika/db/framework'
import { refuseInProduction } from '@fabrika/db/production'
import { contractLiveTables } from '@fabrika/db/tables'
import { liveTopicsOfTables, testLiveTriggers } from '@fabrika/db/testing-live'
import { MemoryEmailSender } from '@fabrika/email/memory'
import type { FileObjectStore } from '@fabrika/platform'
import { type IamGateway, REQUEST_ID_HEADER, stripFabrikaCookies } from '@fabrika/proxy-core'
import { contractProxyMcp, type ContractProxyTable, contractProxyTable } from '@fabrika/proxy-core/manifest'
import { exportJWK, generateKeyPair, jwtVerify, SignJWT } from 'jose'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { challengeUrl } from '../client/contract'
import type { RpcFetch } from '../client/transport'
import { compileContract } from '../contract/compile'
import type { AnyContract, DimensionOf, SchemaInput } from '../contract/define'
import type { TokenPurpose } from '../contract/token'
import { diskAssets } from '../disk-assets'
import type { RequestExecutionContext } from '../fetch'
import type { FILE_SWEEP_JOB } from '../files/kinds'
import type { FILE_SCAN_JOB, FileScanner } from '../files/scan'
import { boot, type BootOptions, type CompiledContract, type ContractApp } from '../implement/boot'
import { type ChallengeFetch, MINIMAL_CHALLENGE_WORK } from '../implement/challenge'
import { type ConnectFetch, connectVariables, deepFreeze } from '../implement/connect'
import type { SpaAssets } from '../implement/dispatch'
import type { HandlerErrorSink } from '../implement/failures'
import type { ApplicationEnvironment, ContractImplementation } from '../implement/implement'
import type { JwksFetch } from '../implement/issuers'
import { tooWide } from '../implement/live-query'
import { answersJson } from '../implement/receipts'
import { readTokenKeys, SignedTokens } from '../implement/tokens'
import type { WorkloadKindOf, WorkloadTokenSource } from '../implement/workload'
import type { MEMBER_CHANGES_JOB } from '../jobs/job-names'
import type { MailKeyScope } from '../jobs/mail'
import type { JobRunOptions, JobRunResult } from '../jobs/runner'
import { readLiveKeys } from '../live/grant'
import {
	type LabelledTestCaller,
	type LinkTestCaller,
	type PersonTestCaller,
	resolveGrants,
	signedPermissions,
	type TestCaller,
	type TestCallerKind,
	type TestCallerOptions,
	type TestCallerTerminal,
	type TestGrant,
	type TestScope,
	type TestTerminal,
} from './caller'
import { solveChallengeAt } from './challenge'
import { askedBy, KitLivePage, LiveAudit, type LiveKitParts, LiveNames, LivePolls, RecordingLive, type TestLive } from './live'
import {
	credentialCallers,
	type JobCredential,
	type KitJobCaller,
	type KitMembership,
	kitMembership,
	type MintedToken,
	TEST_ENVIRONMENT,
	type TestMembership,
	type TestSignOuts,
} from './membership'
import { endpointProxy } from './proxy'
import { kitIdentifications, type TestIdentification, type TestIdentificationState } from './terminals'

export const TEST_ISSUER = 'https://iam.test'

export { TEST_ENVIRONMENT }
/**
 * The kit's VAPID public key: shaped like an uncompressed P-256 point in unpadded base64url, which is all the
 * subscription row checks. Nothing in the kit sends a push with it.
 */
export const TEST_PUSH_KEY = `B${'A'.repeat(86)}`
const KEY_ID = 'test-key'
const TOKEN_TTL_SECONDS = 300

/** Why the kit's IAM signs no token for a caller, as IAM answers the proxy. */
type MintRefusal = { readonly ok: false; readonly reason: 'disabled' | 'token_too_large' }

export interface TestKitOptions {
	/** The application's own variables, as `deps` receives them. */
	readonly env?: ApplicationEnvironment
	/**
	 * The address the kit's proxy reports for every request, as the platform's proxy reports the visitor's
	 * (`X-Fabrika-Client-Ip`): what `ctx.client.ip` reads and a per-client bucket counts. `192.0.2.1` by default.
	 */
	readonly clientIp?: string
	/**
	 * The application root an SPA mount's `dir` is relative to; the working directory when omitted. A mount whose built
	 * directory exists there is served from it as the deploy serves it: a file by its path, every other path by the
	 * directory's `index.html`. A mount not built is an empty HTML document.
	 */
	readonly root?: string
	/** Serves the SPA mounts in place of their built directories under `root`. */
	readonly assets?: SpaAssets
	/** The connection a `scoped(tables)` database is bound to, as the runtime adapter supplies it to `boot`. */
	readonly database?: Database
	/** The object storage of the stored files, as the runtime adapter supplies it to `boot`. */
	readonly files?: FileObjectStore
	/** The scanner of the scan job of `scan: true` file kinds; without it, the job leaves every such file quarantined. */
	readonly scanner?: FileScanner
	/**
	 * The environment's current VAPID public key, which a recorded push subscription must have been made with
	 * (ADR-0088); `TEST_PUSH_KEY` by default, and none for `null`, as a deployed environment before Control hands one.
	 */
	readonly pushKey?: string | null
	/**
	 * IAM's membership operations in place of the kit's own stand-in: `boot` asks it as the adapter's transport, and the
	 * kit's proxy obtains each delegation grant from it. Without it the kit's IAM answers them under IAM's rules.
	 */
	readonly membership?: IamMembershipBinding
	/**
	 * IAM's identifications at a terminal (ADR-0067), for a contract that declares one. Without it the kit's IAM answers
	 * them under IAM's rules over the identifications `kit.openIdentification` opened.
	 */
	readonly terminals?: IamTerminalRpc
	/**
	 * Each import's owner, by the import's name: its origin and edge key, which the platform writes as the import's
	 * framework variables, and how a request reaches it — usually the owner kit's `fetch`.
	 */
	readonly connect?: Readonly<Record<string, TestConnection>>
	/**
	 * A stand-in for each private service of the contract (ADR-0097), by its name: what answers `ctx.services.<name>.fetch`.
	 * A service without one answers `unavailable`, as a pool that could not start one does.
	 */
	readonly services?: Readonly<Record<string, (request: Request) => Promise<Response>>>
	/** What answers a public procedure's challenge verification in place of the provider: a stand-in for its siteverify. */
	readonly challengeFetch?: ChallengeFetch
	/**
	 * What answers a relay issuer's key set request (`ctx.verify`, ADR-0100) in place of the network: called with the
	 * issuer's `jwks` URL and the request's `init`, whose `redirect` is `'manual'`. Its key sets are this kit's alone.
	 */
	readonly jwksFetch?: JwksFetch
	/**
	 * Where the author's own run shows what a request's 5xx or a job attempt threw, whole: a handler's own error, or a
	 * framework failure (a refused `ctx.sql`, a capability refusal, a `ServerFault`) whose message the log line withholds.
	 * `fabrika app dev` sets it; a test passes one to see why a call failed. Off unless passed.
	 */
	readonly revealHandlerErrors?: HandlerErrorSink
	/**
	 * The stand-in for every job's mail transport; a new `MemoryEmailSender` by default. Pass one with other capabilities
	 * to model another provider: `new MemoryEmailSender({ capabilities: { idempotent: false, confirmation: 'queued' } })`.
	 * `'none'` models an installation without a transport: `ctx.mail.available` is false, and every send fails
	 * `mail_not_configured`.
	 */
	readonly mail?: MemoryEmailSender | 'none'
	/**
	 * The origins the environment lists for the contract's endpoints that admit `origins: 'listed'`, as an operator sets them in
	 * Control; a page on one of them may call such an endpoint with a key. None when omitted.
	 */
	readonly crossOrigins?: readonly string[]
	/**
	 * The environment's `agent-write` mode as Control mirrors it into IAM (ADR-0090 §5): `off` serves an agent's `write`
	 * grant; `refuse`, the default, serves `read` grants only, as IAM does where it holds no mirror.
	 */
	readonly agentWrite?: 'off' | 'refuse'
}

export interface TestAgentGrantOptions {
	/** `read` by default; `write`, or either narrowed to one value of a dimension: `read:project=p-1`. */
	readonly scope?: string
	/** The contract's actions the grant is cut to; the agent then gets no other the person holds. Not cut when omitted. */
	readonly actions?: readonly string[]
	/** The name the agent gives itself, which `ctx.agent.label` reads. */
	readonly label?: string
}

/** An agent's grant the kit's IAM approved for a person: its id, and the resource token the agent presents. */
export interface TestAgentGrant {
	readonly grant: string
	readonly token: string
}

export interface TestConnection {
	readonly origin: string
	readonly key: string
	readonly fetch: ConnectFetch
}

export interface TestKit<C extends AnyContract> {
	/** The origin requests are resolved against, `https://<app>.test`. */
	readonly origin: string
	/** The token audience, `<app>@test`. */
	readonly appId: string
	/** The contract as compiled for `boot`. */
	readonly artifact: ContractArtifact
	/** A new principal of the test IAM holding `grants`, with a fresh credential; only a link holder has no label. */
	testCaller(grants: readonly TestGrant<C>[], options: TestCallerOptions<C> & { readonly kind: 'link' }): LinkTestCaller
	testCaller(grants: readonly TestGrant<C>[], options?: TestCallerOptions<C> & { readonly kind?: 'human' }): PersonTestCaller
	testCaller(grants: readonly TestGrant<C>[], options?: TestCallerOptions<C> & { readonly kind?: LabelledTestCaller['kind'] }): LabelledTestCaller
	testCaller(grants: readonly TestGrant<C>[], options?: TestCallerOptions<C>): TestCaller
	/**
	 * One value of the contract's dimension `dimension`, for a grant's `scope`. Stored in a variable it keeps its
	 * dimension, where an object literal's `type` widens to `string`: `const acme = kit.scope('org', 'acme')`.
	 */
	scope<D extends DimensionOf<C>>(dimension: D, value: string): TestScope<D>
	/** A request as it reaches the proxy, credentials as written: a script, a `px_` key, or another site. */
	readonly fetch: RpcFetch
	/** `fetch` from a page of the application: same-origin, with the session cookie of `caller` when given. */
	browser(caller?: TestCaller): RpcFetch
	/** The test IAM as the proxy calls it: it mints for the credentials `testCaller` issued and serves their key set. */
	readonly iam: IamGateway
	/**
	 * `person` approves an agent's device grant at this environment (ADR-0090): answers the grant's id and the resource
	 * token the agent presents as a bearer, `Authorization: Bearer <token>`. The kit's proxy exchanges it at the kit's IAM
	 * for the person's token, with the person's live permissions narrowed to the scope's value, as IAM does. `scope` is
	 * `read` (the default), `write`, or either narrowed to one value: `read:<dimension>=<value>`. The exchange of a `write`
	 * grant is refused unless the kit's `agentWrite` is `off`. Throws where IAM refuses
	 * the grant: a contract whose groups list no `agent`, a scope it does not read, an undeclared dimension, a caller that
	 * is not a person of this kit.
	 */
	agentGrant(person: PersonTestCaller, options?: TestAgentGrantOptions): Promise<TestAgentGrant>
	/**
	 * The addressee of an invitation the kit's IAM holds open accepts it, as IAM's onboarding does: `person` holds the
	 * invited role in its scope from now on, or, without one, a new person labelled by the invited address does. Answers
	 * that person. Throws, leaving the invitation open, as IAM refuses: an external `person` and a role not declared
	 * external (`not_eligible`), an inviter that can no longer give the role (`not_allowed`). Throws for an invitation
	 * that is not open, and in a kit given its own `membership`.
	 */
	acceptInvitation(invitationId: string, person?: LabelledTestCaller): LabelledTestCaller
	/**
	 * An administrator disables `person`, as in IAM's console: its requests are refused from now on, and the job that
	 * declares `memberChanges` hears of it at its next `runJob(MEMBER_CHANGES_JOB)`. Throws for a caller that is not a
	 * person of this kit, and in a kit given its own `membership`, as the three below do.
	 */
	disable(person: LabelledTestCaller): void
	/** An administrator enables `person` again, with the roles it still holds. */
	enable(person: LabelledTestCaller): void
	/** `person` loses every role and action it holds at the application; it stays signed in, with no access. */
	revokeRoles(person: LabelledTestCaller): void
	/** `person` is erased from IAM: its credential is unknown, and all IAM still says of its id is that it is erased. */
	erase(person: LabelledTestCaller): void
	/**
	 * Opens an identification on `terminal`, as IAM does when the enrolled terminal's browser arrives with no login: its
	 * `id` is what IAM appends to the identification page, `url`. For two minutes `ctx.terminals` inspects it; an
	 * assertion of an enabled internal person of this kit, or a cancellation, ends it. Throws in a contract that declares
	 * no terminal and in a kit given its own `terminals`.
	 */
	openIdentification(terminal?: Pick<TestTerminal, 'id' | 'label'>): TestIdentification
	/** What became of an identification `openIdentification` opened: open, asserted for whom, cancelled, or expired unused. */
	identification(id: string): TestIdentificationState | undefined
	/**
	 * Runs the cron job `name` once, as `fabrika job run <name>` does: under its lease, with the actions IAM signs for
	 * its key, its writes fenced. It first waits for the runs a site's `ctx.kick` sent, so it never races them.
	 * `FILE_SCAN_JOB` runs the scan of `scan: true` file kinds with the kit's `scanner`, `FILE_SWEEP_JOB` the sweep of
	 * unreferenced files, and `MEMBER_CHANGES_JOB` reads whose access changed, and then the job that declares
	 * `memberChanges` when a change waits for it. Needs the application's data layer on Postgres.
	 */
	runJob(
		name: JobName<C> | typeof FILE_SCAN_JOB | typeof FILE_SWEEP_JOB | typeof MEMBER_CHANGES_JOB,
		options?: JobRunOptions,
	): Promise<JobRunResult>
	/**
	 * Waits for the work requests left running (the runs a site's `ctx.kick` sent, a failure's report) and for the
	 * requests and job runs of this kit not yet answered.
	 */
	drain(): Promise<void>
	/**
	 * Runs every job with a wake due now or within `within` ms (0 by default) once, as the Cloudflare object's alarm
	 * runs it: the startup repair first (each job's cron wake at its next fire), then each wake ahead moved to now, then
	 * each due job under its lease, a failed run's retry moved to its backoff. It first waits for the runs a site's
	 * `ctx.kick` sent. Nothing else fires on its own. Handlers keep real time: only the wakes move, never the clock, so
	 * a run again schedules its cron fire from now, and a later call skips a cron fire this kit already ran early. Needs
	 * the application's data layer.
	 */
	runDueJobs(options?: { readonly within?: number }): Promise<readonly DueJobRun[]>
	/**
	 * The stand-in for every job's transport: what reached it (`accepted`, `handoffs`) and its faults (`refuse`,
	 * `unavailable`, `unreachable`, `loseAnswers`, `during`, `heal`). Each message carries the transport key,
	 * `transportMailKey(kit.mailKeyScope, key)`. Under `mail: 'none'` nothing reaches it.
	 */
	readonly mail: MemoryEmailSender
	/** The live connection of the kit (`realtime: true`): a person's page, what is not live, and the audit of what is. */
	readonly live: TestLive
	/**
	 * The faults of the kit's IAM at `ctx.signOuts`: `unreachable()` until `heal()`, or `loseAnswers(count)`. A sign-out it
	 * confirms ends every session of the person this kit signed in so far, and their agents' grants; the next
	 * `testCaller` with the same `id` is their new sign-in. Throws in a kit given its own `membership`.
	 */
	readonly signOuts: TestSignOuts
	/** Whose keys this kit's prefix separates: `mailKeyPrefix(kit.mailKeyScope)` is what a job's key gets in front. */
	readonly mailKeyScope: MailKeyScope
	/**
	 * A token of `purpose`, signed with the key the kit handed the application, as a site's `ctx.tokens.sign` signs it:
	 * what a test sends where an input carries `signedToken('<purpose>')`.
	 */
	signToken<const P extends TokenPurposeName<C>>(purpose: P, claims: TokenClaimsInput<C, P>, options: { readonly days: number }): string
	/**
	 * A solved ALTCHA challenge of `procedure`, a procedure of a client over this kit whose challenge is
	 * `provider: 'altcha'`: what the page sends as `challengeToken`. Each one passes once. The kit issues the cheapest
	 * challenge whatever the contract's `cost`, so solving one takes milliseconds.
	 */
	solveChallenge(procedure: object): Promise<string>
}

/** A job `runDueJobs` ran, and its run's result. */
export interface DueJobRun {
	readonly job: string
	readonly result: JobRunResult
}

/** The names of the contract's cron jobs. */
export type JobName<C> = C extends { readonly surface: { readonly jobs: infer J } } ? keyof J & string : never

type TokensOf<C> = C extends { readonly surface: { readonly tokens: infer T } } ? T : Record<never, never>

/** The token purposes of the contract's kit. */
export type TokenPurposeName<C> = keyof TokensOf<C> & string

/** What a token of purpose `P` carries, as a site passes it to `sign`. */
export type TokenClaimsInput<C, P extends string> = TokensOf<C> extends { readonly [K in P]: TokenPurpose<infer Claims> } ? SchemaInput<Claims>
	: never

/** Each SPA mount from its built directory under `root` when one exists, as the deploy serves it; an empty page otherwise. */
function builtAssets(root: string): SpaAssets {
	const disk = diskAssets(root)
	const empty = () => new Response('<!doctype html><title></title>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } })
	return {
		serve: (mount, request) => (existsSync(resolve(root, mount.dir)) ? disk.serve(mount, request) : Promise.resolve(empty())),
	}
}

function noSignOuts(): never {
	throw new Error('this kit was given its own membership transport, so its IAM signs nobody out')
}

function toRequest(origin: string, input: RequestInfo | URL, init: RequestInit | undefined): Promise<Request> {
	if (!(input instanceof Request)) {
		return withLength(new Request(new URL(input, origin), init), init?.body)
	}
	// Never `new Request(request, …)`: Bun would buffer the body the application must meet as a stream.
	const base = { method: input.method, headers: input.headers, body: input.body, signal: input.signal, redirect: input.redirect }
	return init === undefined ? Promise.resolve(input) : withLength(new Request(input.url, { ...base, ...init }), init.body)
}

/**
 * `request` as a browser sends a body it knows the length of (a string, a form, bytes): with `Content-Length`, which a
 * `bytesPerHour` budget charges. A stream goes without one, as `fetch` sends it chunked, and is charged the body limit.
 */
async function withLength(request: Request, body: BodyInit | null | undefined): Promise<Request> {
	if (body === undefined || body === null || body instanceof ReadableStream || request.headers.has('Content-Length')) {
		return request
	}
	const headers = new Headers(request.headers)
	const bytes = await request.arrayBuffer()
	headers.set('Content-Length', String(bytes.byteLength))
	return new Request(request.url, { method: request.method, headers, body: bytes, signal: request.signal, redirect: request.redirect })
}

/**
 * `request` with `headers`, its body passed on as the stream it is: `new Request(request, { headers })` would have Bun
 * buffer the body, and the application must meet a body as it streams, as it does behind the proxy.
 */
function withHeaders(request: Request, headers: Headers): Request {
	return new Request(request.url, { method: request.method, headers, body: request.body, signal: request.signal, redirect: request.redirect })
}

/** The client every request of a kit comes from, unless `clientIp` names another: TEST-NET-1 (RFC 5737). */
const TEST_CLIENT_IP = '192.0.2.1'

/** Every header only the proxy may assert, deleted before the decision as Caddy and the proxy Worker delete them. */
function stripClientAsserted(headers: Headers): void {
	for (const header of [...headers.keys()]) {
		if (header.toLowerCase().startsWith('x-fabrika-')) {
			headers.delete(header)
		}
	}
	headers.delete(PROXY_TOKEN_HEADER)
	headers.delete(CLIENT_ADDRESS_HEADER)
	headers.delete(REQUEST_ID_HEADER)
	for (const header of UNTRUSTED_FORWARD_HEADERS) {
		headers.delete(header)
	}
}

/**
 * `contractDigest` of `artifact`: the same canonical text, hashed natively. The digest of a large contract in
 * JavaScript costs a test file about as much as everything else its kit does at boot.
 */
export function kitContractDigest(artifact: ContractArtifact): string {
	return `sha256:${createHash('sha256').update(contractDigestText(artifact)).digest('hex')}`
}

/** How long a page of the kit waits for what a request or a job left running. */
const SETTLE_MS = 1_000

const NO_TABLES: Readonly<Record<string, never>> = Object.freeze({})

/** A contract the kit compiled, and the endpoint table its proxy enforces. */
interface KitContract {
	readonly contract: CompiledContract
	readonly table: ContractProxyTable
}

/** Each contract this process compiled, with the tables it was compiled against. */
const compiled = new WeakMap<object, { readonly tables: object; readonly kit: KitContract }>()

/** `app`'s contract compiled and hashed once per process, and its endpoint table built once, however many test files boot it. */
export function compiledOnce(app: ContractImplementation): KitContract {
	const tables = app.database?.tables ?? NO_TABLES
	const cached = compiled.get(app.contract)
	if (cached !== undefined && cached.tables === tables) return cached.kit
	// Frozen through: every later kit of the process boots the same objects, and the digest was taken of them as they are.
	const artifact = deepFreeze(compileContract(app.contract, tables))
	const contract: CompiledContract = Object.freeze({ artifact, digest: kitContractDigest(artifact) })
	const kit: KitContract = deepFreeze({ contract, table: contractProxyTable(artifact, contract.digest) })
	compiled.set(app.contract, { tables, kit })
	return kit
}

/** A kit holding its application's data layer, until a later kit of the same application in this process takes it over. */
interface HeldLayer {
	retire(): void
}

/** The kit that holds each `scoped(tables)` layer this process booted. */
const heldLayers = new WeakMap<object, HeldLayer>()

/**
 * Boots `app` the way its generated entrypoint would, behind the test proxy and IAM. Throws `BootError` like `boot`.
 *
 * One process may run many test files: a later kit of the same application takes its data layer over from the
 * earlier one, which then refuses every request, and boots on the contract this process already compiled.
 */
export function testKit<C extends AnyContract>(app: ContractImplementation<C>, options: TestKitOptions = {}): TestKit<C> {
	return bootTestKit(app, options).kit
}

/** The kit of the endpoint access kit's cases, and its stand-in IAM, which seeds the invitations and links a case names. */
export interface StandInIamKit<C extends AnyContract> {
	readonly kit: TestKit<C>
	readonly standIn: KitMembership
}

/** The kit of the endpoint access kit's cases, with a handle on its stand-in IAM to seed what a case names. */
export function standInIamKit<C extends AnyContract>(
	app: ContractImplementation<C>,
	options: Omit<TestKitOptions, 'membership'> = {},
): StandInIamKit<C> {
	const { kit, standIn } = bootTestKit(app, options)
	if (standIn === null) {
		throw new Error('a kit without its own membership transport stands in for IAM')
	}
	return { kit, standIn }
}

/** The runs a `ctx.kick` started. One a job kicked counts as part of that job's run, which waits for it. */
export interface KickedRuns {
	/** Whether one a request kicked still runs. */
	running(): boolean
	/** Resolves once none a request kicked runs any more. */
	ended(): Promise<void>
	/** Cancels every one, as the process's own stop does; no kick starts a run after it. */
	stop(): void
}

/** A booted kit, and its stand-in IAM unless it was given a membership transport. */
export interface BootedTestKit<C extends AnyContract> {
	readonly kit: TestKit<C>
	readonly standIn: KitMembership | null
	/** The caller `value` is when `testCaller` or `acceptInvitation` of this kit made it; `undefined` for any other value. */
	callerOf(value: unknown): TestCaller | undefined
	/** One run of any job by its name, which waits for no kicked run, unlike `kit.runJob`: only its lease keeps two apart. */
	runScheduledJob(name: string, options?: JobRunOptions): Promise<JobRunResult>
	readonly kicked: KickedRuns
	/** `caller` signs in again where a sign-out ended their session: its cookie works again, for a session with an id of its own. */
	signIn(caller: TestCaller): void
}

/** What only `fabrika app dev`'s kit boots with, never a test's. */
export interface DevBootOptions extends Pick<BootOptions, 'repeatableChallengeToken' | 'live'> {
	/** `FABRIKA_LIVE_KEYS` of the hub in `live`, as a deploy hands them where a hub runs. */
	readonly liveKeys?: string
}

export function bootTestKit<C extends AnyContract>(
	app: ContractImplementation<C>,
	options: TestKitOptions,
	{ liveKeys = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url'), ...dev }: DevBootOptions = {},
): BootedTestKit<C> {
	refuseInProduction('@fabrika/app/testing')
	const name = app.contract.vocabulary.app
	const appId = `${name}@${TEST_ENVIRONMENT}`
	const host = `${name}.test`
	const origin = `https://${host}`
	const { contract: compiledContract, table } = compiledOnce(app)
	const { artifact } = compiledContract
	const signing = generateKeyPair(TOKEN_ALG)
	const jwks: Promise<Jwks> = signing.then(async ({ publicKey }) => {
		const { kty, crv, x, y } = await exportJWK(publicKey)
		if (kty === undefined) {
			throw new Error('the generated signing key exported no key type')
		}
		return { keys: [{ kty, crv, x, y, kid: KEY_ID, alg: TOKEN_ALG, use: 'sig' }] }
	})
	const connectVariablesOf: Record<string, string> = {}
	const connectBindings: Record<string, ConnectFetch> = {}
	for (const [name, connection] of Object.entries(options.connect ?? {})) {
		const variables = connectVariables(name)
		connectVariablesOf[variables.url] = connection.origin
		connectVariablesOf[variables.key] = connection.key
		connectBindings[variables.binding] = connection.fetch
	}
	// The kit stands in for Control too: every workload gets a key, which its stand-in IAM signs the declared actions for.
	const workloadVariables: Record<string, string> = {}
	const workloadsByKey = new Map<string, { readonly kind: WorkloadKindOf; readonly name: string; readonly actions: readonly string[] }>()
	// A job's key and the tokens signed for it are its credential at the stand-in IAM's link operations, as at IAM's.
	const jobCredentials = new Map<string, JobCredential>()
	const jobCallerOf = (name: string): KitJobCaller | undefined => {
		const job = Object.hasOwn(artifact.jobs, name) ? artifact.jobs[name] : undefined
		if (job === undefined) return undefined
		const declared = artifact.declared?.[`job:${name}`]
		return {
			id: `job-${name}`,
			actions: job.actions,
			issues: declared?.issues ?? null,
			finishesSignOuts: declared?.signsOut === 'finish',
			memberChanges: declared?.memberChanges === true,
		}
	}
	for (const workload of contractWorkloads(artifact)) {
		const key = `${API_KEY_PREFIX}test_${crypto.randomUUID().replaceAll('-', '')}`
		workloadVariables[workloadKeyVariable(workload.kind, workload.name)] = key
		workloadsByKey.set(key, workload)
		const job = workload.kind === 'job' ? jobCallerOf(workload.name) : undefined
		if (job !== undefined) jobCredentials.set(key, { job, expiresAt: null })
	}
	const workloadTokens: WorkloadTokenSource = {
		async exchange({ app: audience, key }) {
			const workload = audience === appId ? workloadsByKey.get(key) : undefined
			if (workload === undefined) {
				return { ok: false, reason: 'invalid_key' }
			}
			const now = Math.floor(Date.now() / 1000)
			const claims = buildAccessClaims({
				iss: TEST_ISSUER,
				app: appId,
				subject: `${workload.kind}-${workload.name}`,
				type: workload.kind,
				workload: workload.name,
				label: `${workload.kind}:${workload.name}`,
				permissions: workload.actions.map((action) => ({ action, scope: null, source: 'grant' })),
				issuedAt: now,
				expiresAt: now + TOKEN_TTL_SECONDS,
			})
			const { privateKey } = await signing
			const token = await signAccessClaims(
				claims,
				MAX_ACCESS_TOKEN_BYTES,
				(payload) => new SignJWT({ ...payload }).setProtectedHeader({ alg: TOKEN_ALG, kid: KEY_ID }).sign(privateKey),
			)
			const job = jobCredentials.get(key)?.job
			if (job !== undefined) jobCredentials.set(token, { job, expiresAt: claims.exp })
			return { ok: true, token, expiresAt: claims.exp }
		},
	}
	const byKey = new Map<string, TestCaller>()
	const bySession = new Map<string, TestCaller>()
	/** The session id of a caller who signed in again (`signIn`), in place of the one that ended. */
	const laterSessions = new Map<TestCaller, string>()
	const byToken = new Map<string, MintedToken>()
	/** The agents' grants the kit's IAM approved, by id: whose they are, and their scope, actions and label. */
	const agentGrants = new Map<string, { readonly person: PersonTestCaller; readonly act: AgentActClaims; readonly granted: AgentGrantScope }>()
	const memberships = new Map<TestCaller, readonly TestMembership[]>()
	const directoryCallers = credentialCallers(
		appId,
		byKey,
		byToken,
		() => [...memberships].map(([caller, held]) => ({ caller, memberships: held })),
		jobCredentials,
	)
	// The stand-in answers the member directory from the kit's own callers and the writes under IAM's rules; it also
	// issues the proxy's delegation grants.
	const standIn = options.membership === undefined
		? kitMembership(artifact, directoryCallers, undefined, {
			live: (caller) => [...bySession.values()].includes(caller),
			// As in IAM, an agent's grant rests on the sign-in that approved it, and a key on none.
			end(principalId) {
				for (const [session, caller] of bySession) {
					if (caller.id === principalId) bySession.delete(session)
				}
				for (const [grant, { person }] of agentGrants) {
					if (person.id === principalId) agentGrants.delete(grant)
				}
			},
		})
		: null
	const membership = options.membership ?? standIn?.rpc
	// The kit's IAM opens identifications for a contract that declares a terminal, unless the test brings its own.
	const identifyPath = artifact.terminal?.identify
	const identifications = options.terminals !== undefined || identifyPath === undefined ? null : kitIdentifications({
		issuer: TEST_ISSUER,
		identifyUrl: new URL(identifyPath, origin).href,
		verifies: async (credential) => {
			const { publicKey } = await signing
			return jwtVerify(credential, publicKey, { issuer: TEST_ISSUER, audience: appId }).then(() => true, () => false)
		},
		principals: (id) =>
			[...memberships.keys()].filter((caller) => caller.id === id && standIn?.isErased(caller) !== true)
				.map((caller) => standIn?.isDisabled(caller) === true ? { ...caller, disabled: true } : caller),
	})
	const mail = options.mail === undefined || options.mail === 'none' ? new MemoryEmailSender() : options.mail
	const mailKeyScope: MailKeyScope = Object.freeze({ issuer: TEST_ISSUER, appId })
	// The kit stands in for Control's token key too: one random key, which signs and verifies.
	const tokenKey = `${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}:${
		Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
	}`
	const tokenVariables: Record<string, string> = artifact.tokens === undefined ? {} : { [FABRIKA_TOKEN_KEYS]: tokenKey }
	const kitTokens = new SignedTokens(
		new Map(
			Object.entries(app.contract.surface.tokens ?? {}).map(([purpose, declared]) => [purpose, { claims: declared.claims, maxDays: declared.maxDays }]),
		),
		readTokenKeys({ [FABRIKA_TOKEN_KEYS]: tokenKey }, { ...artifact, tokens: artifact.tokens ?? {} }, []),
	)
	const signToken = (purpose: string, claims: unknown, signOptions: { readonly days: number }): string =>
		kitTokens.context('the test kit', [purpose]).sign(purpose, claims, signOptions)
	const layer = app.database !== null && isScopedDatabase(app.database) ? app.database : null
	if (layer !== null) {
		heldLayers.get(layer)?.retire()
	}
	const recordedLive = new RecordingLive()
	const polls = new LivePolls(name)
	const liveParts: LiveKitParts = {
		hub: recordedLive,
		get keys() {
			const keys = readLiveKeys(liveKeys, compiledContract.digest, [])
			if (artifact.realtime !== true || keys === null) {
				throw new Error('kit.live is for a contract with live queries: defineVocabulary({ realtime: true })')
			}
			return keys
		},
		settle: () => Promise.race([drainBackground(), new Promise<void>((resolve) => setTimeout(resolve, SETTLE_MS))]),
		whole: () => liveTopicsOfTables(contractLiveTables(artifact), [...memberships.keys()].map(({ id }) => id)),
		send: (request) => forward(request),
	}
	const names = new LiveNames(liveParts)
	let audit: LiveAudit | null = null
	const application: ContractApp = boot(app, {
		compiledContract,
		environment: {
			// The deploy writes the approved contract's digest; the kit's contract is the approved one by definition.
			framework: {
				[FABRIKA_IAM_APP_ID]: appId,
				[FABRIKA_IAM_ISSUER]: TEST_ISSUER,
				[FABRIKA_CONTRACT_DIGEST]: compiledContract.digest,
				// The deploy writes the environment's public origin; the kit's is its own.
				[FABRIKA_APP_ORIGIN]: origin,
				...connectVariablesOf,
				...workloadVariables,
				...tokenVariables,
				...(artifact.realtime === true ? { [FABRIKA_LIVE_KEYS]: liveKeys } : {}),
			},
			application: options.env ?? {},
		},
		iam: { getJwks: () => jwks },
		assets: options.assets ?? builtAssets(options.root ?? process.cwd()),
		database: options.database,
		files: options.files,
		...(options.scanner === undefined ? {} : { scanner: options.scanner }),
		...(options.challengeFetch === undefined ? {} : { challengeFetch: options.challengeFetch }),
		...(options.jwksFetch === undefined ? {} : { jwksFetch: options.jwksFetch }),
		challengeWork: MINIMAL_CHALLENGE_WORK,
		// The kit runs on Bun, whose fetch presents a declared client certificate; `env` holds its variables.
		presentsClientCertificates: true,
		...(options.pushKey === null ? {} : { pushKey: options.pushKey ?? TEST_PUSH_KEY }),
		...(artifact.realtime === true
			? {
				live: recordedLive,
				liveReport: (report) => {
					polls.add(report)
					names.report(report)
					// `fabrika app dev` shows the page as deployed; a test is where the author has to hear of it.
					const wide = dev.live === undefined ? tooWide(report) : null
					if (wide !== null) throw wide
				},
			}
			: {}),
		...dev,
		...(options.revealHandlerErrors === undefined ? {} : { revealHandlerErrors: options.revealHandlerErrors }),
		membership,
		terminals: options.terminals ?? identifications?.rpc,
		connectBindings,
		services: (name, _instances, request) => {
			const standIn = options.services === undefined || !Object.hasOwn(options.services, name) ? undefined : options.services[name]
			return standIn === undefined ? Promise.reject(new Error('no stand-in')) : standIn(request)
		},
		workloadTokens,
		mailStandIn: options.mail === 'none' ? 'none' : mail,
		// The kit's proxy sets `X-Fabrika-Client-Ip` from the request it was handed, as the Worker sets it from Cloudflare's.
		clientAddress: 'vouched',
		// The kit serves a relay's rows itself, as the Bun adapter does (ADR-0100).
		servesRelays: true,
	})

	let issued = 0
	let terminals = 0

	function testCaller(grants: readonly TestGrant<C>[], options: TestCallerOptions<C> & { readonly kind: 'link' }): LinkTestCaller
	function testCaller(grants: readonly TestGrant<C>[], options?: TestCallerOptions<C> & { readonly kind?: 'human' }): PersonTestCaller
	function testCaller(
		grants: readonly TestGrant<C>[],
		options?: TestCallerOptions<C> & { readonly kind?: LabelledTestCaller['kind'] },
	): LabelledTestCaller
	function testCaller(grants: readonly TestGrant<C>[], options?: TestCallerOptions<C>): TestCaller
	function testCaller(grants: readonly TestGrant<C>[], callerOptions: TestCallerOptions<C> = {}): TestCaller {
		return issue(grants, callerOptions)
	}

	/** `testCaller` over the contract's names as plain strings, which `acceptInvitation` reads from its stand-in IAM. */
	function issue(grants: readonly TestGrant<AnyContract>[], callerOptions: TestCallerOptions): TestCaller {
		const kind = callerOptions.kind ?? 'human'
		const via = kind === 'human' ? (callerOptions.via ?? 'session') : 'key'
		issued += 1
		const credential = crypto.randomUUID().replaceAll('-', '')
		const consumer = kind === 'app' ? (callerOptions.app ?? '') : null
		if (consumer === '') {
			throw new Error("an app caller names the consuming application: testCaller(grants, { kind: 'app', app: '<id>' })")
		}
		if (callerOptions.link !== undefined && kind !== 'link') {
			throw new Error("only a link holder's key is bound to an object: testCaller(grants, { kind: 'link', link: { mount, chain } })")
		}
		if (callerOptions.email !== undefined && kind !== 'human') {
			throw new Error('only a person has an address: testCaller(grants, { email }) is a human')
		}
		const email = kind === 'human' ? normalizeEmailIdentity(callerOptions.email ?? `${kind}-${issued}@${name}.test`) : null
		if (email !== null && !isNormalizedMailbox(email)) {
			throw new Error(`a test caller's email is an address, not '${email}'`)
		}
		const affiliation = callerOptions.affiliation ?? 'internal'
		if (affiliation === 'external') {
			if (kind !== 'human') {
				throw new Error("only a human is external: testCaller(grants, { affiliation: 'external' })")
			}
			const roles = app.contract.vocabulary.roles
			for (const grant of grants) {
				if (!('role' in grant) || !Object.hasOwn(roles, grant.role) || roles[grant.role]?.external !== true) {
					throw new Error('an external caller holds only roles the contract declares external: { member: { … }, external: true }')
				}
			}
		}
		const disabled = callerOptions.disabled ?? false
		if (disabled && kind === 'link') {
			throw new Error('a link holder is no principal, so no operator disables it: disable a person, a script or a connector')
		}
		if (callerOptions.lastSignInAt !== undefined && kind !== 'human') {
			throw new Error('only a person signs in: testCaller(grants, { lastSignInAt }) is a human')
		}
		const terminal = callerOptions.terminal === undefined ? null : terminalOf(callerOptions.terminal, kind, via)
		const credentials = {
			id: callerOptions.id ?? `${kind}-${issued}`,
			affiliation,
			disabled,
			lastSignInAt: callerOptions.lastSignInAt ?? null,
			perms: Object.freeze(resolveGrants<AnyContract>(app.contract, grants)),
			key: via === 'key' ? `${API_KEY_PREFIX}test_${credential}` : null,
			cookie: via === 'session' ? `${SESSION_COOKIE}=${credential}` : null,
			session: via === 'session' ? crypto.randomUUID() : null,
		}
		const link = callerOptions.link
		const caller: TestCaller = kind === 'link'
			? Object.freeze({
				...credentials,
				kind,
				app: null,
				label: null,
				email: null,
				terminal: null,
				link: link === undefined
					? null
					: Object.freeze({ mount: link.mount, chain: Object.freeze(link.chain.map((scope) => Object.freeze({ ...scope }))) }),
			})
			: Object.freeze({
				...credentials,
				kind,
				app: consumer,
				label: callerOptions.label ?? `${kind}-${issued}@${name}.test`,
				email,
				link: null,
				terminal,
			})
		memberships.set(
			caller,
			grants.flatMap((grant) => ('role' in grant ? [{ role: grant.role, scope: grant.scope ?? null }] : [])),
		)
		if (caller.key !== null) {
			byKey.set(caller.key, caller)
		} else {
			bySession.set(credential, caller)
		}
		return caller
	}

	/** A terminal as IAM enrols it for this application: refused where IAM would mint no terminal session. */
	function terminalOf(terminal: TestTerminal, kind: TestCallerKind, via: 'session' | 'key'): TestCallerTerminal {
		if (kind !== 'human' || via !== 'session') {
			throw new Error("only a person's session is asserted at a terminal: testCaller(grants, { terminal }) signs in through the session")
		}
		if (artifact.terminal === undefined) {
			throw new Error("the contract declares no terminal, so IAM signs no terminal session: terminal: { identify: '/identify' } in the vocabulary")
		}
		const catalog = Object.keys(app.contract.vocabulary.actions)
		const ceiling = terminal.ceiling ?? []
		const unknown = ceiling.find((pattern) => !isActionAllowed(pattern, catalog))
		if (unknown !== undefined) {
			throw new Error(`the terminal's ceiling '${unknown}' names no action of the contract`)
		}
		if (terminal.id === '' || terminal.label === '') {
			throw new Error('a terminal has a non-empty id and label, as IAM enrols one: testCaller(grants, { terminal: { id, label } })')
		}
		terminals += 1
		return Object.freeze({
			id: terminal.id ?? `terminal-${terminals}`,
			label: terminal.label ?? `Terminal ${terminals}`,
			ceiling: Object.freeze([...ceiling]),
			perms: Object.freeze(
				resolveGrants<AnyContract>(app.contract, terminal.grants ?? []).map((entry): PermissionEntry => ({ ...entry, source: 'terminal' })),
			),
		})
	}

	/** An identification on `terminal`, opened by the kit's IAM: refused where IAM would open none for this application. */
	function openIdentification(terminal: Pick<TestTerminal, 'id' | 'label'> = {}): TestIdentification {
		if (artifact.terminal === undefined) {
			throw new Error("the contract declares no terminal, so IAM opens no identification for it: terminal: { identify: '/identify' } in the vocabulary")
		}
		if (identifications === null) {
			throw new Error('this kit was given its own terminals transport, so its IAM opens no identification')
		}
		if (terminal.id === '' || terminal.label === '') {
			throw new Error('a terminal has a non-empty id and label, as IAM enrols one: openIdentification({ id, label })')
		}
		terminals += 1
		return identifications.open({ id: terminal.id ?? `terminal-${terminals}`, label: terminal.label ?? `Terminal ${terminals}` })
	}

	const scope = <D extends DimensionOf<C>>(dimension: D, value: string): TestScope<D> => Object.freeze({ type: dimension, value })

	/**
	 * The caller's token, or why IAM signs none: a disabled principal, or a token above IAM's bound for it. For an agent's
	 * grant (`act`), the person's token with its permissions narrowed to the grant's value and actions and `act`, expiring no later
	 * than `notAfter`, as IAM's `mintFromGrant` signs it.
	 */
	async function mint(
		caller: TestCaller,
		agent?: { readonly act: AgentActClaims; readonly granted: AgentGrantScope; readonly notAfter: number },
	): Promise<{ readonly ok: true; readonly token: string; readonly expiresAt: number } | MintRefusal> {
		if (standIn?.isDisabled(caller) ?? caller.disabled) return { ok: false, reason: 'disabled' }
		const now = Math.floor(Date.now() / 1000)
		// IAM resolves an agent's token from the person's own live permissions, at no terminal (ADR-0090).
		const terminal = agent === undefined ? caller.terminal : null
		const own = uniquePermissions(
			agent === undefined ? (standIn?.permsOf(caller) ?? signedPermissions(caller, caller.perms)) : (standIn?.ownPermsOf(caller) ?? caller.perms),
		)
		const permissions = agent === undefined ? own : narrowToAgentGrant(own, agent.granted, consentRule)
		const claims = buildAccessClaims({
			iss: TEST_ISSUER,
			app: appId,
			subject: caller.id,
			...(caller.kind === 'link' ? {} : { type: caller.kind === 'human' ? 'user' : caller.kind === 'app' ? 'app' : 'service' }),
			...(caller.app === null ? {} : { workload: caller.app }),
			...(caller.link === null ? {} : { link: { mount: caller.link.mount, chain: [...caller.link.chain] } }),
			label: caller.label,
			...(caller.email === null ? {} : { email: caller.email }),
			// As `mintToken` signs a session's token; a person's key and an agent's grant carry no session.
			...(agent !== undefined || typeof caller.session !== 'string' ? {} : { session: true, sessionId: laterSessions.get(caller) ?? caller.session }),
			...(caller.kind === 'human' ? { affiliation: caller.affiliation } : {}),
			...(terminal === null ? {} : { terminal: { id: terminal.id, label: terminal.label } }),
			permissions,
			issuedAt: now,
			expiresAt: Math.min(now + TOKEN_TTL_SECONDS, agent?.notAfter ?? Number.POSITIVE_INFINITY),
			...(agent === undefined ? {} : { act: agent.act }),
		})
		const { privateKey } = await signing
		// IAM bounds a workload's own token as any installation token, and a token the proxy injects at the application's.
		const bound = caller.app === null ? MAX_APPLICATION_TOKEN_BYTES : MAX_ACCESS_TOKEN_BYTES
		const token = await signAccessClaims(
			claims,
			bound,
			(payload) => new SignJWT({ ...payload }).setProtectedHeader({ alg: TOKEN_ALG, kid: KEY_ID }).sign(privateKey),
		)
		if (token.length > bound) return { ok: false, reason: 'token_too_large' }
		// The stand-in's membership operations hold an agent's token to its own entries the person still holds, as IAM does.
		byToken.set(token, {
			caller,
			expiresAt: claims.exp,
			...(agent === undefined ? {} : { agent: { entries: permissions, mode: agent.act.scope.mode } }),
		})
		return { ok: true, token, expiresAt: claims.exp }
	}

	/** What the contract says of consent, as IAM reads it from the reconciled schema (ADR-0109). */
	const consentRule: ConsentRule = { catalog: Object.keys(artifact.actions), explicit: artifact.consentActions ?? [] }

	const admitsAgent = artifact.endpoints.some((row) => row.callers.some((caller) => caller === AGENT_CALLER))

	/** A person's approval of an agent's device grant at this environment, refused where IAM's device start refuses it. */
	async function agentGrant(person: PersonTestCaller, grantOptions: TestAgentGrantOptions = {}): Promise<TestAgentGrant> {
		if (!admitsAgent) {
			throw new Error(
				"no group of the contract lists 'agent', so IAM serves this environment to no agent: app.group({ callers: ['human', 'agent'] }, …)",
			)
		}
		if (person.kind !== 'human' || !memberships.has(person)) {
			throw new Error('an agent acts for a person of this kit: kit.agentGrant(kit.testCaller(grants), …)')
		}
		const requested = grantOptions.scope ?? 'read'
		const scope = parseAgentScope(requested)
		if (scope === null) {
			throw new Error(`'${requested}' is no agent scope (allowed: read, write, or read:<dimension>=<value>)`)
		}
		if (scope.within !== null && !Object.hasOwn(artifact.dimensions, scope.within.type)) {
			throw new Error(`'${scope.within.type}' is not a dimension of the contract, so IAM refuses the scope (invalid_scope)`)
		}
		const actions = grantOptions.actions ?? null
		for (const action of actions ?? []) {
			if (!Object.hasOwn(artifact.actions, action)) {
				throw new Error(`'${action}' is not an action of the contract, so IAM refuses the scope (invalid_scope)`)
			}
		}
		const scopes = agentGrantScopeTokens({ scope, actions })
		const granted = parseAgentGrantScope(scopes)
		if (granted === null || actions?.length === 0) {
			throw new Error(`actions names 1–${MAX_AGENT_GRANT_ACTIONS} different actions, ${MAX_AGENT_GRANT_SCOPE_LENGTH} characters in all with the scope`)
		}
		const label = grantOptions.label
		if (label !== undefined && !isAgentLabel(label)) {
			throw new Error('an agent label holds 1–64 characters, no control character and no surrounding space')
		}
		const grant = crypto.randomUUID()
		agentGrants.set(grant, {
			person,
			act: { sub: AGENT_CLIENT_ID, grant, scope, ...(label === undefined ? {} : { label }) },
			granted,
		})
		const now = Math.floor(Date.now() / 1000)
		const claims = buildResourceAccessClaims({
			iss: TEST_ISSUER,
			app: appId,
			resource: origin,
			subject: person.id,
			label: person.label,
			email: person.email,
			// IAM's resource token of an application resource carries no permissions: the exchange resolves them.
			permissions: [],
			issuedAt: now,
			expiresAt: now + TOKEN_TTL_SECONDS,
			clientId: AGENT_CLIENT_ID,
			scopes,
			grantId: grant,
			tokenId: crypto.randomUUID(),
		})
		const { privateKey } = await signing
		const token = await new SignJWT(claims).setProtectedHeader({ alg: TOKEN_ALG, kid: KEY_ID, typ: RESOURCE_ACCESS_TOKEN_TYP }).sign(privateKey)
		return Object.freeze({ grant, token })
	}

	/** IAM's `mintFromGrant` as the proxy calls it: the resource token, its grant and its person checked again. */
	const grantExchange: IamGrantRpc = {
		async mintFromGrant({ app: audience, resource, token }) {
			const { publicKey } = await signing
			const verified = await jwtVerify(token, publicKey, { issuer: TEST_ISSUER, audience: resource, typ: RESOURCE_ACCESS_TOKEN_TYP }).then(
				({ payload }) => parseAccessClaims(payload),
				() => null,
			)
			const oauth = verified?.oauth
			const held = oauth === undefined ? undefined : agentGrants.get(oauth.grantId)
			if (
				verified === null || oauth === undefined || held === undefined || audience !== appId || resource !== origin
				|| oauth.app !== audience || oauth.clientId !== AGENT_CLIENT_ID || verified.sub !== held.person.id || standIn?.isErased(held.person) === true
			) {
				return { ok: false, reason: 'invalid_grant' }
			}
			// IAM serves a `write` grant only where Control mirrored the environment's `agent-write` as `off` (ADR-0090 §5).
			if (held.act.scope.mode === 'write' && options.agentWrite !== 'off') return { ok: false, reason: 'write_refused' }
			const minted = await mint(held.person, { act: held.act, granted: held.granted, notAfter: verified.exp })
			if (minted.ok) return minted
			return minted.reason === 'token_too_large' ? { ok: false, reason: 'token_too_large' } : { ok: false, reason: 'invalid_grant' }
		},
	}

	/**
	 * The holder of a key the stand-in IAM issued through `ctx.links`, as IAM resolves a link key: the mount's grants on
	 * the link's object, bound to its chain; nothing once the link is revoked.
	 */
	function linkHolderOf(key: string): LinkTestCaller | undefined {
		const link = standIn?.linkOfKey(key)
		const mount = link === undefined ? undefined : artifact.mounts[link.mount]
		const object = link?.chain[0]
		if (link === undefined || mount?.kind !== 'link' || object === undefined) return undefined
		const chain = Object.freeze(link.chain.map((scope) => Object.freeze({ type: scope.type, value: scope.value })))
		return Object.freeze({
			id: link.id,
			affiliation: 'internal',
			disabled: false,
			perms: Object.freeze(
				mount.grants.map((action): PermissionEntry => ({ action, scope: { type: object.type, value: object.value }, source: 'grant' })),
			),
			key,
			cookie: null,
			session: null,
			kind: 'link',
			app: null,
			label: null,
			email: null,
			terminal: null,
			lastSignInAt: null,
			link: Object.freeze({ mount: link.mount, chain }),
		})
	}

	const iam: IamGateway = {
		async mintToken({ app: audience, session }) {
			const caller = session === null || audience !== appId ? undefined : bySession.get(session)
			if (caller === undefined || standIn?.isErased(caller) === true) {
				return { ok: false, reason: session === null ? 'no_session' : 'invalid_session' }
			}
			return mint(caller)
		},
		async mintFromKey({ app: audience, key }) {
			const caller = audience === appId ? (byKey.get(key) ?? linkHolderOf(key)) : undefined
			if (caller === undefined || standIn?.isErased(caller) === true) {
				return { ok: false, reason: 'invalid_key' }
			}
			return mint(caller)
		},
		// The kit issues sessions directly, so no handoff code exists to redeem.
		exchangeAuthCode: () => Promise.resolve({ ok: false, reason: 'invalid_code' }),
		getJwks: () => jwks,
	}

	// The tools of the contract, served at `/mcp` as a proxy serves them (ADR-0109).
	const tools = contractProxyMcp(artifact, true)
	const proxy = endpointProxy({
		table,
		appId,
		host,
		iam,
		issuer: TEST_ISSUER,
		delegations: membership ?? null,
		grants: grantExchange,
		...(options.crossOrigins === undefined ? {} : { crossOrigins: options.crossOrigins }),
		...(tools === undefined ? {} : { mcp: { tools, forward: (_app, request) => application.fetch(request, exec) } }),
	})

	// What requests leave running: a job a site's `ctx.kick` sent, or a failure's report.
	const background = new Set<Promise<void>>()
	const exec: RequestExecutionContext = {
		waitUntil(promise) {
			const tracked = promise.then(() => undefined, () => undefined)
			background.add(tracked)
			void tracked.then(() => background.delete(tracked))
		},
	}

	// What a deploy puts in place for `realtime`, before the kit's first call: without it, no page would hear of a change.
	// Without `realtime` the database gets none, also where an earlier kit of a live application had it.
	const triggers = options.database === undefined
		? null
		: testLiveTriggers(options.database, artifact.realtime === true ? contractLiveTables(artifact) : {})
	triggers?.catch(() => {})
	// The requests, job runs and due-job runs still running: a takeover waits for them, since they read the binding it moves.
	const running = new Set<Promise<void>>()
	let retired = false
	/** Runs `work` as a call of this kit, refused once a later kit of the same application took the data layer over. */
	const call = <T>(work: () => Promise<T>): Promise<T> => {
		if (retired) {
			return Promise.reject(
				new Error(`this test kit of '${name}' was replaced by a later testKit of the same application in this process; use that one`),
			)
		}
		const result = triggers === null ? work() : triggers.then(work)
		const settled = result.then(() => undefined, () => undefined)
		running.add(settled)
		void settled.then(() => running.delete(settled))
		return result
	}
	if (layer !== null) {
		heldLayers.set(layer, {
			retire() {
				if (retired) return
				if (background.size > 0 || running.size > 0) {
					throw new Error(
						`a test kit of '${name}' in this process still runs a request, a job or work its requests left (a kicked job, a report); await them and kit.drain() before its test file ends`,
					)
				}
				retired = true
				application.stopKicks()
				application.release()
			},
		})
	}

	const kitFetch: RpcFetch = (input, init) =>
		call(async () => audit === null ? forward(input, init) : audited(audit, await toRequest(origin, input, init)))
	/** The queries by their path. A page shows the JSON of one, and no file. */
	const queries = new Map(artifact.endpoints.flatMap((row) => row.kind === 'query' ? [[row.path, { id: row.id, shown: answersJson(row) }]] : []))
	const audited = async (by: LiveAudit, request: Request): Promise<Response> => {
		const { pathname } = new URL(request.url)
		const query = queries.get(pathname)
		const reads = request.method === 'GET' || request.method === 'HEAD'
		if (query?.shown !== true && (reads || query !== undefined)) return forward(request)
		if (query === undefined) {
			const { result, missed } = await by.write(pathname, () => forward(request))
			return missed === null ? result : Response.json({ error: { type: 'live_change_untold', message: missed } }, { status: 500 })
		}
		const body = reads ? null : await request.text()
		const answer = await forward(body === null ? request : new Request(request.url, { method: 'POST', headers: request.headers, body }))
		if (answer.status === 200 && request.headers.has('Cookie')) by.shows(askedBy(query.id, request, body))
		return answer
	}
	/** The same for a job. */
	const auditedJob = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
		if (audit === null) return run()
		const { result, missed } = await audit.write(name, run)
		if (missed !== null) throw new Error(missed)
		return result
	}
	const forward: RpcFetch = async (input, init) => {
		const request = await toRequest(origin, input, init)
		if (new URL(request.url).origin !== origin) {
			throw new TypeError(`the test kit serves only ${origin}, not ${new URL(request.url).origin}`)
		}
		const headers = new Headers(request.headers)
		stripClientAsserted(headers)
		headers.set(CLIENT_ADDRESS_HEADER, options.clientIp ?? TEST_CLIENT_IP)
		const outcome = await proxy({ method: request.method, url: request.url, headers: new Headers(headers), body: request.body, signal: request.signal })
		if (outcome.outcome === 'answer') {
			// The proxy's own answer carries its header policy, or the file treatment, as in production.
			return outcome.response
		}
		stripFabrikaCookies(headers)
		if (!outcome.keepsAuthorization) {
			headers.delete('Authorization')
		}
		for (const [header, value] of outcome.asserted) {
			headers.set(header, value)
		}
		const answer = await application.fetch(withHeaders(request, headers), exec)
		const decorated = new Headers(answer.headers)
		outcome.decorate(decorated)
		return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers: decorated })
	}

	function browser(caller?: TestCaller): RpcFetch {
		if (caller !== undefined && caller.cookie === null) {
			throw new Error(`a browser carries a session; pass the ${caller.kind}'s key to createClient instead`)
		}
		return async (input, init) => {
			const request = await toRequest(origin, input, init)
			// Bun's Request does not keep its credentials mode, so `init` is the only reliable reading of it.
			const credentials = init?.credentials ?? (input instanceof Request ? input.credentials : undefined)
			const headers = new Headers(request.headers)
			if (!headers.has('Sec-Fetch-Site')) {
				headers.set('Sec-Fetch-Site', 'same-origin')
			}
			if (!headers.has('Sec-Fetch-Mode')) {
				headers.set('Sec-Fetch-Mode', 'cors')
			}
			if (caller !== undefined && caller.cookie !== null && credentials !== 'omit') {
				const cookies = headers.get('Cookie')
				headers.set('Cookie', cookies === null || cookies === '' ? caller.cookie : `${cookies}; ${caller.cookie}`)
			}
			return kitFetch(withHeaders(request, headers))
		}
	}

	/** The work requests left running; a job run waits for it, and must not wait for itself. */
	const drainBackground = async (): Promise<void> => {
		while (background.size > 0) {
			await Promise.all(background)
		}
	}
	const drain = async (): Promise<void> => {
		while (background.size > 0 || running.size > 0) {
			await Promise.all([...background, ...running])
		}
	}

	const runJob = (name: string, runOptions?: JobRunOptions): Promise<JobRunResult> =>
		call(async () => {
			await drainBackground()
			return auditedJob(`job:${name}`, () => application.jobs.run(name, runOptions))
		})

	// The cron fires `runDueJobs` ran early, as `<key>@<due>`: a run schedules the same fire again from the real now.
	const ranEarly = new Set<string>()
	const runDueJobs = (dueOptions: { readonly within?: number } = {}): Promise<readonly DueJobRun[]> =>
		call(() => auditedJob('the due jobs', () => runDue(dueOptions)))
	const runDue = async (dueOptions: { readonly within?: number }): Promise<readonly DueJobRun[]> => {
		const within = dueOptions.within ?? 0
		if (!Number.isFinite(within) || within < 0) {
			throw new TypeError('runDueJobs({ within }) takes milliseconds, 0 or more')
		}
		const scheduler = application.jobs.scheduler
		if (scheduler === null || app.database === null) {
			throw new Error(
				"runDueJobs runs the jobs over the application's data layer: serve(contract, { database: scoped(tables) }) and testKit(app, { database })",
			)
		}
		await drainBackground()
		await scheduler.repair()
		const { jobs: leases, wakes } = frameworkTablesOf(app.database)
		const now = (await leases.now()).getTime()
		const ahead: string[] = []
		const fires: string[] = []
		for (const job of scheduler.jobs) {
			for (const wake of await wakes.pending(job)) {
				const due = wake.dueAt.getTime()
				const fire = wake.reason === 'cron' ? `${wake.dedupe}@${due}` : null
				if (due > now && due <= now + within && (fire === null || !ranEarly.has(fire))) {
					ahead.push(wake.id)
					if (fire !== null) fires.push(fire)
				}
			}
		}
		if (ahead.length > 0) {
			await wakes.hasten(ahead)
		}
		// Only once the wakes moved: a hasten that failed left them ahead, and the next call moves them again.
		for (const fire of fires) ranEarly.add(fire)
		const taken: { readonly job: string; readonly fence: LeaseFence }[] = []
		for (const job of scheduler.jobs) {
			const { fence, reaped } = await scheduler.take(job)
			if (reaped) await scheduler.crashed(job)
			if (fence !== null) taken.push({ job, fence })
		}
		return await Promise.all(taken.map(async ({ job, fence }) => ({ job, result: await scheduler.run(job, fence) })))
	}

	const acceptInvitation = (invitationId: string, person?: LabelledTestCaller): LabelledTestCaller => {
		if (standIn === null) {
			throw new Error('this kit was given its own membership transport, so its IAM holds no invitation to accept')
		}
		if (person !== undefined && (person.kind !== 'human' || !memberships.has(person))) {
			throw new Error('an invitation is accepted by a person of this kit: kit.testCaller(grants)')
		}
		const accepted = standIn.accept(invitationId, person)
		if (person !== undefined) return person
		const external = app.contract.vocabulary.roles[accepted.role]?.external === true
		const invitee = issue([{ role: accepted.role, scope: accepted.scope }], {
			label: accepted.email,
			email: accepted.email,
			affiliation: external ? 'external' : 'internal',
		})
		if (invitee.kind === 'link') {
			throw new Error('an invitation is accepted by a person')
		}
		return invitee
	}
	const signOuts: TestSignOuts = standIn?.signOuts ?? Object.freeze({ unreachable: noSignOuts, loseAnswers: noSignOuts, heal: noSignOuts })
	/** An administrator's change of one person's access, at the stand-in IAM. */
	const administer = (operation: string, change: (iam: KitMembership, person: LabelledTestCaller) => void) => (person: LabelledTestCaller): void => {
		if (standIn === null) {
			throw new Error(`this kit was given its own membership transport, so its IAM holds no person for kit.${operation}`)
		}
		if (person.kind !== 'human' || !memberships.has(person)) {
			throw new Error(`kit.${operation} takes a person of this kit: kit.testCaller(grants)`)
		}
		change(standIn, person)
	}
	return {
		kit: Object.freeze({
			origin,
			appId,
			artifact,
			testCaller,
			scope,
			fetch: kitFetch,
			browser,
			iam,
			agentGrant,
			runJob,
			drain,
			runDueJobs,
			acceptInvitation,
			disable: administer('disable', (iam, person) => iam.setDisabled(person, true)),
			enable: administer('enable', (iam, person) => iam.setDisabled(person, false)),
			revokeRoles: administer('revokeRoles', (iam, person) => iam.revokeAll(person)),
			erase: administer('erase', (iam, person) => iam.erase(person)),
			openIdentification,
			identification: (id: string) => identifications?.stateOf(id),
			mail,
			live: Object.freeze(Object.assign((person: PersonTestCaller) => new KitLivePage(person, liveParts, names), {
				closed: recordedLive.closed,
				polls: polls.found,
				audit: () => {
					audit ??= new LiveAudit({ ...liveParts, keys: liveParts.keys }, names)
				},
			})),
			signOuts,
			mailKeyScope,
			signToken,
			solveChallenge: (procedure: object) => solveChallengeAt(kitFetch, new URL(challengeUrl(procedure), origin).href),
		}),
		standIn,
		callerOf: (value) => [...memberships.keys()].find((caller) => caller === value),
		runScheduledJob: (name, runOptions) => call(async () => await application.jobs.run(name, runOptions)),
		kicked: { running: () => background.size > 0, ended: drainBackground, stop: () => application.stopKicks() },
		signIn(caller) {
			const credential = caller.cookie?.slice(SESSION_COOKIE.length + 1)
			if (credential === undefined || !memberships.has(caller) || bySession.has(credential)) return
			bySession.set(credential, caller)
			laterSessions.set(caller, crypto.randomUUID())
		},
	}
}
