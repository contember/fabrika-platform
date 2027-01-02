// Approval requests (ADR-0083 §8): a non-person asks, holding the kind's right to ask on its own token; Control stores
// the request inert and exact and answers one console link; a person in the console with the approver's right decides
// it, and an approval executes at once with that person's authority, under the environment's deployment lease.

import type { AuthContext } from '@fabrika/auth'
import {
	type ActionCategory,
	ALL_ENVIRONMENTS,
	APPROVAL_REQUEST_LIST_LIMIT,
	type ApprovalRequestChallengeInput,
	type ApprovalRequestDeliveryDto,
	type ApprovalRequestDescription,
	type ApprovalRequestDto,
	type ApprovalRequestKeyResponse,
	type ApprovalRequestListResponse,
	type ApprovalRequestRawResponse,
	type ApprovalRequestState,
	type ApprovalStepUpChallenge,
	CONTROL_ACTIONS,
	type CreateApprovalRequestResponse,
	type DecideApprovalRequestInput,
	type PolicyCategory,
} from '@fabrika/control-contract'
import type { IamAdministrationScope } from '@fabrika/iam-contract'
import { type DeployLocks, uuidv7, type WaitUntil } from '@fabrika/platform'
import type { JsonValue } from '@fabrika/provider-contract'
import { fail } from '../../api/domain'
import type { ApprovalRequestDecider, ApprovalRequestRow, ControlRepositories } from '../../db'
import { appScope } from '../../iam'
import { jsonValueSchema } from '../../json-value'
import type { LeaseClock } from '../../lease'
import { type ConsoleAdmission, isConsolePerson, requireHumanApprover, requireOtherThanRequester } from '../human'
import { issueStepUpChallenge, type PasskeyStepUpPort, requestStepUpBinding, requireStepUp } from '../step-up'
import { acquireRequestLease, actionOf, categoriesOf, discardRequest, executeApprovedRequest } from './execute'
import { type IamApprover, type IamRequestedKeys, IamUnreachableError } from './iam'
import type {
	RequestAction,
	RequestActionContext,
	RequestApprover,
	RequestCoordinates,
	RequesterAt,
	RequestExecutionContext,
	RequestKind,
	RequestKindContext,
	RequestKindRegistry,
} from './kind'
import { provisionKeyKind } from './kinds/keys'
import type { OperationsApprover } from './operations'
import { PRODUCTION_REQUEST_KINDS } from './production'
import { refusedKindReason } from './refused'
import {
	carriesOut,
	decidersOf,
	holdsAtReach,
	holdsKindAction,
	jsonDigest,
	type JudgedEnvironment,
	judging,
	mayExecute,
	reachOf,
	refusingEnvironment,
	type RequestDeciders,
	requesterOf,
	requestReachOf,
	requestTtlHoursOf,
} from './rules'

export interface ApprovalRequestReadContext {
	readonly repositories: ControlRepositories
	readonly auth: AuthContext
	/** The console's public origin, for the request's link; a request cannot be created without it. */
	readonly consoleOrigin?: string
	/** The kinds served; the production registry when absent. */
	readonly kinds?: RequestKindRegistry
	/** The request the read arrived on: the input as it was sent is shown only to a person in the console. */
	readonly admission?: ConsoleAdmission
	/** IAM as the caller, with their console token: what they administer there, and the change an IAM kind makes. */
	readonly iamApprover?: IamApprover
}

/** Creating and deciding a request act through the registry's context: a kind seals, checks and executes there. */
export interface ApprovalRequestContext extends ApprovalRequestReadContext, RequestActionContext {
	/** The request the call arrived on: a person in the console is told apart from a bearer by it. */
	readonly admission: ConsoleAdmission
	/** Absent where Control holds no deployment lock: deciding is then unavailable. */
	readonly lock?: DeployLocks
	readonly leaseClock?: LeaseClock
	/** The approver's passkey step-up in IAM; absent, a decision that takes one is refused. */
	readonly stepUp?: PasskeyStepUpPort
	/** Operations as the caller, with their console token, for a change of its settings. */
	readonly operationsApprover?: OperationsApprover
	/** Unix seconds; the repositories' own clock in a test. */
	readonly now?: () => number
}

/** How many undecided requests one requester may hold, so the right to ask cannot bury what a person has to decide. */
export const OPEN_REQUESTS_PER_REQUESTER = 100

/** The link a person decides a request at; a parked run keeps `<console>/approvals/<run id>`. */
export function approvalRequestUrl(consoleOrigin: string, id: string): string {
	return `${consoleOrigin}/approvals/requests/${encodeURIComponent(id)}`
}

/** Why an environment's `refuse` keeps a non-person from a change, asked for or made directly (ADR-0083 §3). */
export function refusedToNonPerson(env: string, category: ActionCategory): string {
	return `environment \`${env}\` refuses this to an agent or a key (${category}: refuse): only a person makes the change, in the console`
}

function nowOf(c: ApprovalRequestContext): number {
	return (c.now ?? (() => Math.floor(Date.now() / 1000)))()
}

/** The kinds a Control serves: the context's, or the production registry. */
export function kindsOf(c: ApprovalRequestReadContext): RequestKindRegistry {
	return c.kinds ?? PRODUCTION_REQUEST_KINDS
}

const approvers = new WeakMap<ApprovalRequestReadContext, RequestApprover>()

/** The caller as a decider; IAM is asked what they administer, and what they hold at one application, at most once per call. */
function approverOf(c: ApprovalRequestReadContext): RequestApprover {
	const known = approvers.get(c)
	if (known !== undefined) return known
	let administration: Promise<IamAdministrationScope | null> | undefined
	const standings = new Map<string, ReturnType<RequestApprover['iamStandingAt']>>()
	const approver: RequestApprover = {
		auth: c.auth,
		iamAdministration: () => (administration ??= c.iamApprover?.administration() ?? Promise.resolve(null)),
		iamStandingAt: (app) => {
			const standing = standings.get(app) ?? c.iamApprover?.standingAt(app) ?? Promise.resolve({ permissions: [], grants: [] })
			standings.set(app, standing)
			return standing
		},
	}
	approvers.set(c, approver)
	return approver
}

/**
 * Store a non-person's request for a person's approval (ADR-0083 §8). Refused: a person in the console (409: they act
 * directly), a kind no request may name (400, naming why), a kind this release does not route through a request (400),
 * an input its kind refuses (400), a requester whose own token lacks the kind's right to ask at the coordinates (404, as
 * an absent environment answers), and an action an environment it reaches refuses to a non-person (403). A secret value
 * is sealed under the request's own purpose before the row is written, and its fingerprint answered.
 */
export async function createApprovalRequestUseCase(
	c: ApprovalRequestContext,
	body: { readonly kind: string; readonly input: JsonValue },
): Promise<CreateApprovalRequestResponse> {
	const principal = c.auth.principal
	if (principal === null) fail(403, 'an anonymous caller cannot ask for an approval')
	if (isConsolePerson(c.auth, c.admission)) {
		fail(409, 'a person signed in to the console makes the change directly; an approval request is how an agent or a key asks a person')
	}
	const refused = refusedKindReason(body.kind)
	if (refused !== null) fail(400, `kind \`${body.kind}\` can never be requested: ${refused}`)
	const kind = kindsOf(c).get(body.kind)
	if (kind === undefined) fail(400, `kind \`${body.kind}\` is not requestable yet: this release does not route it through an approval request`)
	const checked = kind.ask(body.input)
	if (!checked.ok) fail(400, `kind \`${body.kind}\`: ${checked.error}`)
	const asked = checked.asked
	const { appId, env } = asked.coordinates
	const requester = requesterOfKind(kind, asked.requesterAt)
	// One who may make the change may ask for it, though a grant to ask alone suffices.
	if (!holdsKindAction(c.auth, requester, asked.coordinates) && !carriesOut(c.auth, requester, asked.coordinates)) {
		// One who holds the action at the application sees it exist; only this input takes it unscoped.
		if (requester.requesterAt === 'global' && holdsKindAction(c.auth, { ...requester, requesterAt: 'app' }, asked.coordinates)) {
			fail(403, `not authorized: this change needs global ${kind.requesterAction}, which the person who approves it must hold too`)
		}
		fail(404, env === ALL_ENVIRONMENTS ? 'app not found' : 'app env not found')
	}
	const reach = await requestReachOf(c.repositories.registry, asked.coordinates, kind)
	if (reach === null) fail(404, env === ALL_ENVIRONMENTS ? 'app not found' : 'app env not found')
	const refuseRefused = (categories: readonly PolicyCategory[], reached: readonly JudgedEnvironment[] = reach): void => {
		const refusing = refusingEnvironment(reached, categories)
		if (refusing === null) return
		if (refusing.appId !== appId) {
			fail(403, 'an environment this reaches refuses it to an agent or a key: only a person makes the change, in the console')
		}
		fail(
			403,
			refusing.env === env || readsReach(c, kind, appId)
				? refusedToNonPerson(refusing.env, refusing.category)
				: `an environment of \`${appId}\` refuses this to an agent or a key: only a person makes the change, in the console`,
		)
	}
	refuseRefused([kind.category])
	if (c.consoleOrigin === undefined) fail(503, 'Control knows no console origin, so a request would have no link a person could open')
	if ((await c.repositories.approvalRequests.countPending(principal.id)) >= OPEN_REQUESTS_PER_REQUESTER) {
		fail(409, `${OPEN_REQUESTS_PER_REQUESTER} requests of yours already wait for a person; ask again once some are decided or expire`)
	}
	const id = uuidv7()
	const held = await asked.hold(c, id, c.auth)
	let row: ApprovalRequestRow
	try {
		const action = held.action
		const beforeJson = await action.captureBefore(c)
		const reached = [...reach, ...(await action.alsoReaches(c.repositories.registry))]
		refuseRefused(action.categories(beforeJson), reached)
		await action.admitBefore(beforeJson, c.auth)
		row = await c.repositories.approvalRequests.create({
			id,
			kind: kind.kind,
			inputJson: action.inputJson,
			inputDigest: jsonDigest(action.inputJson),
			appId,
			env,
			category: kind.category,
			requester: {
				id: principal.id,
				type: principal.type,
				label: principal.label,
				credential: c.auth.oauth === undefined ? 'key' : 'oauth',
				clientId: c.auth.oauth?.clientId ?? null,
				grantId: c.auth.oauth?.grantId ?? null,
				// The verified token names no issuer of the key it was minted from; a later auth context that does fills it.
				issuerId: null,
			},
			beforeJson,
			beforeDigest: jsonDigest(beforeJson),
			ttlSeconds: requestTtlHoursOf(reached) * 3600,
		})
	} catch (cause) {
		await held.release().catch(() => console.warn(`approval request ${id}: kind ${kind.kind} could not release what it sealed`))
		throw cause
	}
	return {
		id: row.id,
		url: approvalRequestUrl(c.consoleOrigin, row.id),
		state: 'pending',
		...(held.fingerprint === undefined ? {} : { fingerprint: held.fingerprint }),
	}
}

/** One request: the requester's own, one the caller approved, or any at coordinates where the caller may decide it. */
export async function getApprovalRequestUseCase(c: ApprovalRequestReadContext, id: string): Promise<ApprovalRequestDto> {
	const row = await c.repositories.approvalRequests.get(id)
	if (row === null || (!isRequester(c.auth, row) && !(await decides(c, row)) && !(await approvedIt(c, row)))) {
		fail(404, 'approval request not found')
	}
	return toApprovalRequestDto(c, row)
}

/**
 * The key an approved request issued, handed to its requester once (ADR-0083 §8): encrypted to the public key it sent,
 * deleted as it is handed out, and then dropped from IAM's copy too. Only the requester reads it (`isRequester`); anyone
 * else is answered as for an absent request. Only an `executed` request hands out its key: one that closed otherwise
 * keeps any key an interrupted execution left until the deadline sweep revokes it. Refused: a request that has not
 * issued its key yet (409), one that issued none (404), and a key fetched already or past its deadline (410).
 */
export async function fetchApprovalRequestKeyUseCase(
	c: ApprovalRequestReadContext & Pick<RequestKindContext, 'iamKeys'> & { readonly background?: WaitUntil },
	id: string,
): Promise<ApprovalRequestKeyResponse> {
	const row = await c.repositories.approvalRequests.get(id)
	if (row === null || !isRequester(c.auth, row)) fail(404, 'approval request not found')
	if (row.state === 'pending' || row.state === 'approved' || row.state === 'executing' || row.state === 'unknown') {
		fail(409, `the request is ${row.state}: no key has been issued for it yet; fetch it once it is executed`)
	}
	if (row.state !== 'executed') fail(404, `the request is ${row.state} and issued no key`)
	const delivery = await c.repositories.approvalRequestDeliveries.get(id)
	if (delivery === null) {
		if (row.kind !== provisionKeyKind.kind) fail(404, 'the request is executed and issued no key')
		fail(410, 'the key was issued, but it has expired or was revoked since; ask for a new one')
	}
	const jwe = await c.repositories.approvalRequestDeliveries.take(id)
	if (jwe === null) {
		fail(
			410,
			delivery.state === 'fetched'
				? 'the key was fetched already; it is handed out once, so ask for a new one if it was lost'
				: 'the key is no longer held: it was not fetched before its deadline, or it expired or was revoked since; ask for a new one',
		)
	}
	// The answer does not wait on IAM: a report that fails is not retried, and IAM's maintenance drops the copy at expiry.
	const reported = reportKeyFetched(c.iamKeys, id)
	if (c.background === undefined) await reported
	else c.background(reported)
	return { jwe }
}

async function reportKeyFetched(keys: IamRequestedKeys | undefined, id: string): Promise<void> {
	if (keys === undefined) return
	try {
		await keys.fetched(id)
	} catch {
		console.warn(`approval request ${id}: Control could not tell IAM the key was fetched; IAM drops its copy when the key expires`)
	}
}

/**
 * Whether the caller is the request's requester: the same principal through the same OAuth client, or through no client
 * for a key. Another agent of the same person reads only what it asked for itself.
 */
function isRequester(auth: AuthContext, row: ApprovalRequestRow): boolean {
	return auth.principal !== null && row.requester_id === auth.principal.id && row.requester_client_id === (auth.oauth?.clientId ?? null)
}

/**
 * The requests waiting for a decision at coordinates where the caller may decide them, newest first. It pages through the
 * pending rows until the page is full, since the newest ones may all be where the caller decides nothing.
 */
export async function listApprovalRequestsUseCase(c: ApprovalRequestReadContext): Promise<ApprovalRequestListResponse> {
	const rows: ApprovalRequestRow[] = []
	let iamUnreachable = false
	let beforeId: string | undefined
	while (rows.length < APPROVAL_REQUEST_LIST_LIMIT) {
		const page = await c.repositories.approvalRequests.listPending(APPROVAL_REQUEST_LIST_LIMIT, beforeId)
		for (const row of page) {
			if (rows.length >= APPROVAL_REQUEST_LIST_LIMIT) break
			try {
				if (await mayDecide(c, row)) rows.push(row)
			} catch (cause) {
				if (!(cause instanceof IamUnreachableError)) throw cause
				iamUnreachable = true
			}
		}
		const last = page.at(-1)
		if (page.length < APPROVAL_REQUEST_LIST_LIMIT || last === undefined) break
		beforeId = last.id
	}
	const items = await Promise.all(rows.map(async (row) => withoutAccessLines(await toApprovalRequestDto(c, row))))
	return iamUnreachable ? { items, iamUnreachable: true } : { items }
}

/** A listed request: the access lines its steps publish are on its own page, since a page of them may be megabytes. */
function withoutAccessLines(request: ApprovalRequestDto): ApprovalRequestDto {
	const { steps } = request.description
	if (steps === undefined) return request
	return { ...request, description: { ...request.description, steps: steps.map(({ access: _, ...step }) => step) } }
}

/** A request as a decision reads it: still pending, the one the page showed, before its deadline. */
interface PendingRequestDecision {
	readonly kind: 'pending'
	readonly approver: { readonly id: string; readonly label: string }
	readonly row: ApprovalRequestRow
	readonly deciders: RequestDeciders
}

/**
 * The checks every decision of a request passes first: a person in the console with the approver's right at its
 * coordinates, on the input digest the page showed, before the deadline. A request already decided answers its state.
 */
async function pendingRequestDecision(
	c: ApprovalRequestContext,
	input: ApprovalRequestChallengeInput,
): Promise<PendingRequestDecision | { readonly kind: 'decided'; readonly row: ApprovalRequestRow }> {
	const approver = requireHumanApprover(c.auth, c.admission)
	const row = await c.repositories.approvalRequests.get(input.id)
	if (row === null || !(await decides(c, row))) fail(404, 'approval request not found')
	if (row.state !== 'pending') {
		if (row.decided_by_id === approver.id && decisionOf(row.state) === input.decision) return { kind: 'decided', row }
		if (row.state === 'expired') fail(410, expiredMessage(row))
		fail(409, `the request is ${row.state}, no longer waiting for a decision; reload it`)
	}
	if (row.input_digest !== input.inputDigest) fail(409, 'the request is not the one the page showed; reload it and decide again')
	if (row.deadline <= nowOf(c)) fail(410, expiredMessage(row))
	return { kind: 'pending', approver, row, deciders: await requestDeciders(c, row) }
}

/**
 * What an approval refuses before it is recorded or a passkey challenge is spent on it: a kind this Control cannot
 * execute, an approver who may not carry it out, and the requester's own person where barred.
 */
async function approvableKind(c: ApprovalRequestContext, pending: PendingRequestDecision): Promise<RequestKind> {
	const { row } = pending
	const kind = kindsOf(c).get(row.kind)
	const action = actionOf(kind, row)
	// What the person saw is what executes: a request this Control cannot describe, it cannot approve either.
	if (kind === undefined || typeof action === 'string') {
		fail(409, 'this Control cannot show what the request does, so it cannot approve it; refuse it or let it expire')
	}
	const refused = await approverRefusal(c, kind, action, row).catch(unavailableIam)
	if (refused !== null) fail(403, refused)
	if (!pending.deciders.requesterMayApprove) requireOtherThanRequester(pending.approver, requesterOf(row), 'request')
	return kind
}

/**
 * A single-use passkey challenge bound to one decision of a request whose deciding takes a step-up (ADR-0050 §5): the
 * same person, right and checks as the decision, so nobody is asked for a passkey for a decision Control refuses.
 */
export async function challengeApprovalRequestUseCase(
	c: ApprovalRequestContext,
	input: ApprovalRequestChallengeInput,
): Promise<ApprovalStepUpChallenge> {
	const pending = await pendingRequestDecision(c, input)
	if (pending.kind === 'decided') fail(409, `the request is ${pending.row.state}, no longer waiting for a decision; reload it`)
	if (pending.deciders.stepUp === 'none') fail(409, 'deciding this request takes no passkey')
	if (input.decision === 'approve') await approvableKind(c, pending)
	return await issueStepUpChallenge(c.stepUp, requestStepUpBinding(pending.row.id, input.decision, pending.row.input_digest))
}

/**
 * Approve or refuse one request: a person in the console with the approver's right at its coordinates, checked now,
 * posting the input digest the page showed. Every decision is one conditional write on `pending` before the deadline, so
 * a second tap or a repeated POST changes nothing. Under `approvers: 2` the first approval is partial and a different
 * person completes it; either may refuse. Under `requesterMayApprove: false` the requester's person may only refuse.
 * Under `stepUp: webauthn` either decision carries a passkey assertion bound to it, which IAM verifies before anything is
 * written (ADR-0050 §5). A completing approval executes at once, under the environment's deployment lease.
 */
export async function decideApprovalRequestUseCase(c: ApprovalRequestContext, input: DecideApprovalRequestInput): Promise<ApprovalRequestDto> {
	const pending = await pendingRequestDecision(c, input)
	if (pending.kind === 'decided') return toApprovalRequestDto(c, pending.row)
	const { approver, row, deciders } = pending
	const binding = requestStepUpBinding(row.id, input.decision, row.input_digest)

	if (input.decision === 'reject') {
		const stepUp = await requireStepUp(c.stepUp, deciders.stepUp, binding, approver, input.stepUp, 'decision')
		const decider = { decisionId: uuidv7(), id: approver.id, label: approver.label, stepUp }
		if (!(await c.repositories.approvalRequests.reject(row.id, decider))) await lostDecision(c, row.id)
		await auditDecision(c, row, 'reject', decider)
		await discardRequest(kindsOf(c).get(row.kind), c, row)
		return toApprovalRequestDto(c, await requireRow(c, row.id))
	}

	const kind = await approvableKind(c, pending)
	if (deciders.approvers === 2 && row.partial_approver_id === approver.id) return toApprovalRequestDto(c, row)
	const stepUp = await requireStepUp(c.stepUp, deciders.stepUp, binding, approver, input.stepUp, 'decision')
	const decider = { decisionId: uuidv7(), id: approver.id, label: approver.label, stepUp }
	if (deciders.approvers === 2 && row.partial_approver_id === null) {
		if (!(await c.repositories.approvalRequests.recordPartialApproval(row.id, decider))) await lostDecision(c, row.id)
		await auditDecision(c, row, 'approve', decider, true)
		return toApprovalRequestDto(c, await requireRow(c, row.id))
	}

	if (c.lock === undefined) fail(503, 'approvals unavailable')
	const lease = await acquireRequestLease(c.lock, c.repositories.registry, row, c.leaseClock)
	if (lease === null) fail(409, 'the environment, or one the request reaches, is deploying; nothing was decided, try again in a moment')
	try {
		if (!(await c.repositories.approvalRequests.approve(row.id, decider, row.partial_approver_id, lease.fence()))) await lostDecision(c, row.id)
		await auditDecision(c, row, 'approve', decider)
		await executeApprovedRequest(executionContext(c), kind, await requireRow(c, row.id), lease)
	} finally {
		await lease.release()
	}
	return toApprovalRequestDto(c, await requireRow(c, row.id))
}

/** The decision a decided state records. */
function decisionOf(state: ApprovalRequestState): 'approve' | 'reject' | null {
	if (state === 'rejected') return 'reject'
	if (state === 'pending' || state === 'expired') return null
	return 'approve'
}

/** A conditional decision changed nothing: past the deadline it is gone (410), else another decision landed first. */
async function lostDecision(c: ApprovalRequestContext, id: string): Promise<never> {
	const latest = await c.repositories.approvalRequests.get(id)
	const now = nowOf(c)
	if (latest !== null && (latest.state === 'expired' || (latest.state === 'pending' && latest.deadline <= now))) fail(410, expiredMessage(latest))
	fail(409, 'another decision landed first, or the request is no longer waiting; reload it')
}

function expiredMessage(row: Pick<ApprovalRequestRow, 'deadline'>): string {
	return `nobody decided this request before its deadline, ${new Date(row.deadline * 1000).toISOString()}, so it expired and changes nothing; `
		+ 'the agent asks again'
}

async function requireRow(c: ApprovalRequestReadContext, id: string): Promise<ApprovalRequestRow> {
	return (await c.repositories.approvalRequests.get(id)) ?? fail(404, 'approval request not found')
}

/** What an approved request executes through: the approver's own authority, from the console. */
function executionContext(c: ApprovalRequestContext): RequestExecutionContext {
	return {
		repositories: c.repositories,
		provider: c.provider,
		auth: c.auth,
		admission: c.admission,
		reservedHosts: c.reservedHosts,
		...(c.vault === undefined ? {} : { vault: c.vault }),
		...(c.catalogChanged === undefined ? {} : { catalogChanged: c.catalogChanged }),
		...(c.namespaceProxyChanged === undefined ? {} : { namespaceProxyChanged: c.namespaceProxyChanged }),
		...(c.iamGrants === undefined ? {} : { iamGrants: c.iamGrants }),
		...(c.iamKeys === undefined ? {} : { iamKeys: c.iamKeys }),
		...(c.iamApprover === undefined ? {} : { iamApprover: c.iamApprover }),
		...(c.operations === undefined ? {} : { operations: c.operations }),
		...(c.operationsApprover === undefined ? {} : { operationsApprover: c.operationsApprover }),
		...(c.iamSchema === undefined ? {} : { iamSchema: c.iamSchema }),
		...(c.maintenance === undefined ? {} : { maintenance: c.maintenance }),
		...(c.deploys === undefined ? {} : { deploys: c.deploys }),
		...(c.grantApproval === undefined ? {} : { grantApproval: c.grantApproval }),
		...(c.commits === undefined ? {} : { commits: c.commits }),
		...(c.queue === undefined ? {} : { queue: c.queue }),
		...(c.mailRelay === undefined ? {} : { mailRelay: c.mailRelay }),
	}
}

/** The right an approver carries a request of `kind` out with, as a refusal names it. */
function carriedOutWith(kind: Pick<RequestKind, 'requesterAction' | 'carriedOutBy'>): string {
	if (kind.carriedOutBy === undefined) return `\`${kind.requesterAction}\` where it acts`
	return kind.carriedOutBy.map((by) => `${by.at === 'global' ? 'global ' : ''}\`${by.action}\``).join(', ')
}

/** Who may ask for, and carry out, a request of `kind` with an input that takes the kind's action at `requesterAt`. */
type KindRequester = Pick<RequestKind, 'requesterAction' | 'requesterAt' | 'approverMayDecide' | 'carriedOutBy'>

function requesterOfKind(kind: RequestKind, requesterAt: RequesterAt | undefined): KindRequester {
	return {
		requesterAction: kind.requesterAction,
		...(requesterAt === undefined ? {} : { requesterAt }),
		...(kind.approverMayDecide === undefined ? {} : { approverMayDecide: kind.approverMayDecide }),
		...(kind.carriedOutBy === undefined ? {} : { carriedOutBy: kind.carriedOutBy }),
	}
}

/**
 * The approver's right at the request's coordinates: its kind's, or `access.approve` for Control's own kinds, at every
 * protected environment a request of `ALL_ENVIRONMENTS` reaches.
 */
async function mayDecide(c: ApprovalRequestReadContext, row: ApprovalRequestRow): Promise<boolean> {
	const coordinates: RequestCoordinates = { appId: row.app_id, env: row.env }
	const kind = kindsOf(c).get(row.kind)
	if (kind?.approverMayDecide !== undefined) return kind.approverMayDecide(approverOf(c), coordinates)
	return holdsAtReach(c.auth, c.repositories.registry, CONTROL_ACTIONS.ACCESS_APPROVE, coordinates)
}

/** False for IAM not answering, so a reader IAM cannot vouch for is shown less; any other failure rethrown. */
function unlessIamUnreachable(cause: unknown): false {
	if (cause instanceof IamUnreachableError) return false
	throw cause
}

/** A 503 for IAM not answering; any other failure rethrown. */
function unavailableIam(cause: unknown): never {
	if (cause instanceof IamUnreachableError) {
		fail(503, 'Control cannot reach IAM to ask whether you administer the application this request acts at; try again in a moment')
	}
	throw cause
}

/** `mayDecide`, where IAM not answering is a 503 rather than a request the caller may not see. */
async function decides(c: ApprovalRequestReadContext, row: ApprovalRequestRow): Promise<boolean> {
	try {
		return await mayDecide(c, row)
	} catch (cause) {
		return unavailableIam(cause)
	}
}

/**
 * Whether the caller approved the request and may still carry out such a change: the end of a deletion tells its approver
 * what is left to do, also where the application has no environment any more to hold `access.approve` at.
 */
async function approvedIt(c: ApprovalRequestReadContext, row: ApprovalRequestRow): Promise<boolean> {
	const me = c.auth.principal?.id
	const kind = kindsOf(c).get(row.kind)
	if (me === undefined || kind === undefined || row.state === 'rejected' || !isConsolePerson(c.auth, c.admission)) return false
	if (row.decided_by_id !== me && row.partial_approver_id !== me) return false
	const action = actionOf(kind, row)
	if (typeof action === 'string') return false
	try {
		return await mayExecute(approverOf(c), requesterOfKind(kind, action.requesterAt), { appId: row.app_id, env: row.env })
	} catch (cause) {
		return unavailableIam(cause)
	}
}

/**
 * Why the caller may not approve the request, or null: an approval executes as the approver, so they hold the action
 * itself where the request acts, as its use case would ask, and what its kind asks of them beyond that.
 */
async function approverRefusal(
	c: ApprovalRequestReadContext,
	kind: RequestKind,
	action: RequestAction,
	row: ApprovalRequestRow,
): Promise<string | null> {
	const requester = requesterOfKind(kind, action.requesterAt)
	const coordinates = { appId: row.app_id, env: row.env }
	if (await mayExecute(approverOf(c), requester, coordinates)) return action.refuseApprover(approverOf(c), row.before_json)
	const missing = kind.carriedOutBy?.filter((by) => !carriesOut(c.auth, { ...requester, carriedOutBy: [by] }, coordinates))
	return `approving carries the change out as you, and you do not hold ${
		carriedOutWith(missing === undefined ? requester : { ...requester, carriedOutBy: missing })
	}; another person decides it`
}

/** `approverRefusal` as the page says it, where IAM not answering is a reason too, never a permission. */
async function saidRefusal(c: ApprovalRequestReadContext, kind: RequestKind, action: RequestAction, row: ApprovalRequestRow): Promise<string | null> {
	try {
		return await approverRefusal(c, kind, action, row)
	} catch (cause) {
		if (cause instanceof IamUnreachableError) return 'Control cannot reach IAM to ask what you administer; try again in a moment'
		throw cause
	}
}

/** Why the person may neither approve nor refuse the request, as the page says it, or null for one who may. */
async function decideRefusal(c: ApprovalRequestReadContext, kind: RequestKind | undefined, row: ApprovalRequestRow): Promise<string | null> {
	try {
		if (await mayDecide(c, row)) return null
	} catch (cause) {
		if (cause instanceof IamUnreachableError) return 'Control cannot reach IAM to ask whether you may; try again in a moment'
		throw cause
	}
	const right = kind?.approverMayDecide === undefined
		? `do not hold ${CONTROL_ACTIONS.ACCESS_APPROVE} at ${
			row.env === ALL_ENVIRONMENTS ? `every protected environment of ${row.app_id}` : `${row.app_id}@${row.env}`
		}`
		: 'are not an administrator in IAM of what it changes'
	return `you ${right}, so another person decides it`
}

async function requestDeciders(c: ApprovalRequestReadContext, row: ApprovalRequestRow): Promise<RequestDeciders> {
	const kind = kindsOf(c).get(row.kind)
	const { registry } = c.repositories
	const reach = (await requestReachOf(registry, { appId: row.app_id, env: row.env }, kind)) ?? []
	const action = actionOf(kind, row)
	const also = typeof action === 'string' ? [] : await action.alsoReaches(registry)
	return decidersOf([...reach, ...also], categoriesOf(kind, row), kind)
}

async function auditDecision(
	c: ApprovalRequestReadContext,
	row: ApprovalRequestRow,
	decision: 'approve' | 'reject',
	decider: ApprovalRequestDecider,
	partial = false,
): Promise<void> {
	await c.auth.audit({
		action: CONTROL_ACTIONS.ACCESS_APPROVE,
		resourceType: 'approval_request',
		resourceId: row.id,
		metadata: {
			appId: row.app_id,
			env: row.env,
			kind: row.kind,
			category: row.category,
			decision,
			...(partial ? { partial: true } : { decisionId: decider.decisionId }),
			...(decider.stepUp === null || decider.stepUp === undefined
				? {}
				: { stepUp: { credentialId: decider.stepUp.credentialId, at: decider.stepUp.at } }),
			inputDigest: row.input_digest,
			requester: {
				id: row.requester_id,
				label: row.requester_label,
				...(row.requester_client_id === null ? {} : { clientId: row.requester_client_id }),
			},
		},
	})
}

/**
 * What the page shows of a request whose kind this Control does not know or cannot read: its name, and its input to a
 * reader who holds the kind's right. The input may hold a value or a fingerprint; an unknown kind names no right.
 */
function undescribed(row: ApprovalRequestRow, full: boolean): ApprovalRequestDescription {
	return {
		summary: [{ text: `A change of kind ${row.kind}, which this Control cannot describe`, agent: false }],
		facts: full ? [{ label: 'Input', value: { text: row.input_json, agent: true } }] : [],
	}
}

/**
 * What the kind says the request does, or null when this Control cannot read the request well enough to say. A reader who
 * may not execute it is told what changes and that more is not shown to them.
 */
function describe(
	c: ApprovalRequestReadContext,
	row: ApprovalRequestRow,
	kind: RequestKind | undefined,
	full: boolean,
	unshown: string | null,
): ApprovalRequestDescription | null {
	let description: ApprovalRequestDescription
	try {
		const action = actionOf(kind, row)
		if (typeof action === 'string') return null
		description = action.describe(row.before_json, full, settledResult(row) ?? null)
	} catch {
		return null
	}
	if (full || kind === undefined) return description
	const hidden = unshown !== null
		? `what it acts on now, its values and any fingerprint: ${unshown}`
		: kind.approverMayDecide === undefined
		? `you do not hold ${
			carriedOutWith(kind)
		}, so what it acts on now, its value and any fingerprint are not shown to you; approving it takes that right`
		: 'what it acts on now is shown only to a person who may decide it'
	return { ...description, facts: [...description.facts, { label: 'Not shown', value: { text: hidden, agent: false } }] }
}

/** Whether the caller may know the application's environments: one who may only ask does not. */
const readsReach = (c: Pick<ApprovalRequestReadContext, 'auth'>, kind: Pick<RequestKind, 'requesterAction'> | undefined, appId: string): boolean =>
	(kind !== undefined && kind.requesterAction !== CONTROL_ACTIONS.ACCESS_REQUEST) || c.auth.can(CONTROL_ACTIONS.DEPLOY_READ, appScope(appId))

/** Which environments a request of `ALL_ENVIRONMENTS` reaches now, and which of them are protected and judge it. */
async function reachFact(c: ApprovalRequestReadContext, row: ApprovalRequestRow): Promise<ApprovalRequestDescription['facts'][number] | null> {
	const reach = await reachOf(c.repositories.registry, { appId: row.app_id, env: row.env })
	if (reach === null) return null
	const names = (envs: readonly { readonly env: string }[]) => envs.map((appEnv) => appEnv.env).join(', ')
	const protectedEnvs = judging(reach)
	const text = reach.length === 0
		? `every environment of ${row.app_id}; it has none yet`
		: `every environment of ${row.app_id}: ${names(reach)}; ${protectedEnvs.length === 0 ? 'none is protected' : `protected: ${names(protectedEnvs)}`}`
	return { label: 'Environments', value: { text, agent: false } }
}

/** The result of an execution that ended; until then the row holds its progress, which only its kind reads. */
function settledResult(row: ApprovalRequestRow): JsonValue | undefined {
	return row.state === 'executed' || row.state === 'failed' ? storedResult(row.result_json) : undefined
}

function storedResult(text: string | null): JsonValue | undefined {
	if (text === null) return undefined
	const parsed = jsonValueSchema.safeParse(JSON.parse(text))
	return parsed.success ? parsed.data : undefined
}

/** What one who may only ask for a change reads of its failure, whose reason may tell what else the installation holds. */
const FAILED_UNSEEN = 'it failed; a person who may carry it out sees why on the request'

export async function toApprovalRequestDto(c: ApprovalRequestReadContext, row: ApprovalRequestRow): Promise<ApprovalRequestDto> {
	const who = await requestDeciders(c, row)
	const kind = kindsOf(c).get(row.kind)
	const action = actionOf(kind, row)
	// A request whose input this Control cannot read takes the kind's strictest scope.
	const requester = kind === undefined || typeof action === 'string' ? kind : requesterOfKind(kind, action.requesterAt)
	const coordinates = { appId: row.app_id, env: row.env }
	// What the request acts on now, a value and a fingerprint are shown to one who may carry it out: the kind's decider, or
	// one who holds its action where this input takes it. A kind with a decider bound what Control read with its own key
	// (IAM), which the requester may not read. The result repeats what was asked and set, so one who may ask for it reads
	// it too.
	const permitted = requester !== undefined && (await mayExecute(approverOf(c), requester, coordinates).catch(unlessIamUnreachable))
	// Why one who holds the actions is still not shown it, where the kind keeps it to those who may approve it.
	const unshown = !permitted || kind?.shownToApprover !== true
		? null
		// An agent approves nothing, and why a person may not would tell it what IAM holds.
		: !isConsolePerson(c.auth, c.admission)
		? 'only a person who may approve it sees it'
		: typeof action === 'string'
		? 'this Control cannot read what it asks for'
		: await saidRefusal(c, kind, action, row)
	const full = permitted && unshown === null
	const result = full || (requester !== undefined && kind?.resultToApprover !== true && holdsKindAction(c.auth, requester, coordinates))
		? settledResult(row)
		: undefined
	const description = describe(c, row, kind, full, unshown)
	const target = description === null || typeof action === 'string' ? null : action.target()
	const reached = row.env === ALL_ENVIRONMENTS && (full || readsReach(c, kind, row.app_id)) ? await reachFact(c, row) : null
	const delivery = row.state === 'executed' ? await deliveryOf(c, row) : null
	const raw = full && typeof action !== 'string' ? action.raw() : null
	const decidesHere = row.state === 'pending' && isConsolePerson(c.auth, c.admission)
	const undecidable = decidesHere ? await decideRefusal(c, kind, row) : null
	const refusal = decidesHere && undecidable === null && kind !== undefined && typeof action !== 'string'
		? await saidRefusal(c, kind, action, row)
		: null
	const rawShown = raw !== null && isConsolePerson(c.auth, c.admission) && (await mayDecide(c, row).catch(unlessIamUnreachable))
	return {
		id: row.id,
		kind: row.kind,
		category: row.category,
		appId: row.app_id,
		env: row.env,
		state: row.state,
		...(c.consoleOrigin === undefined ? {} : { url: approvalRequestUrl(c.consoleOrigin, row.id) }),
		requester: {
			principal: { id: row.requester_id, type: row.requester_type, label: row.requester_label },
			credential: row.requester_credential,
			...(row.requester_client_id === null ? {} : { clientId: row.requester_client_id }),
			...(row.requester_grant_id === null ? {} : { grantId: row.requester_grant_id }),
			...(row.requester_issuer_id === null ? {} : { issuerId: row.requester_issuer_id }),
			personId: requesterOf(row).personId,
		},
		description: reached === null || description === null
			? (description ?? undescribed(row, full))
			: { ...description, facts: [...description.facts, reached] },
		described: description !== null,
		...(undecidable === null ? {} : { decideRefusal: undecidable }),
		...(refusal === null ? {} : { approveRefusal: refusal }),
		...(target === null ? {} : { target }),
		inputDigest: row.input_digest,
		approvers: who.approvers,
		requesterMayApprove: who.requesterMayApprove,
		stepUp: who.stepUp,
		...(row.state === 'pending' && row.partial_approver_id !== null && row.partial_approver_label !== null && row.partial_approved_at !== null
			? { partialApproval: { principalId: row.partial_approver_id, label: row.partial_approver_label, at: row.partial_approved_at } }
			: {}),
		...(row.decided_by_id !== null && row.decided_by_label !== null && row.decided_at !== null
			? { decision: { principalId: row.decided_by_id, label: row.decided_by_label, at: row.decided_at } }
			: {}),
		deadline: row.deadline,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		...(row.operation_id === null ? {} : { operationId: row.operation_id }),
		...(result === undefined ? {} : { result }),
		...(row.error === null
			? {}
			: {
				error: (kind !== undefined && kind.carriedOutBy === undefined && kind.shownToApprover !== true) || full || row.state !== 'failed'
					? row.error
					: FAILED_UNSEEN,
			}),
		...(delivery === null ? {} : { delivery }),
		...(raw === null || !rawShown ? {} : { raw: { label: raw.label, bytes: new TextEncoder().encode(raw.text).length } }),
	}
}

/**
 * The part of a request's input its kind shows as it was sent (a manifest), to a person in the console who may decide
 * the request and carry it out (`mayExecute`); anyone else, and a request whose kind shows none, is answered as for an absent request.
 */
export async function getApprovalRequestRawUseCase(c: ApprovalRequestReadContext, id: string): Promise<ApprovalRequestRawResponse> {
	const row = await c.repositories.approvalRequests.get(id)
	// Only a person in the console decides, so no bearer reads what it could not decide on.
	if (row === null || !isConsolePerson(c.auth, c.admission) || !(await decides(c, row))) fail(404, 'approval request not found')
	const kind = kindsOf(c).get(row.kind)
	const action = actionOf(kind, row)
	if (kind === undefined || typeof action === 'string') fail(404, 'this request shows no input as it was sent')
	const requester = requesterOfKind(kind, action.requesterAt)
	if (!(await mayExecute(approverOf(c), requester, { appId: row.app_id, env: row.env }).catch(unlessIamUnreachable))) {
		fail(404, 'approval request not found')
	}
	const raw = action.raw()
	if (raw === null) fail(404, 'this request shows no input as it was sent')
	return { label: raw.label, text: raw.text }
}

/** Whether the key an executed request issued still waits for its requester; never the key itself. */
async function deliveryOf(c: ApprovalRequestReadContext, row: ApprovalRequestRow): Promise<ApprovalRequestDeliveryDto | null> {
	const delivery = await c.repositories.approvalRequestDeliveries.get(row.id)
	return delivery === null ? null : { state: delivery.state, deadline: delivery.deadline }
}
