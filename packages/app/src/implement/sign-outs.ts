// `ctx.signOuts` (ADR-0104 §6): an application ends a person's sessions in the whole installation, once per request. A
// mutation records the request in its own transaction and asks IAM right away; a job asks again for what IAM did not
// answer. Whose sessions end and who asked are read from the framework's row, so a job cannot name anybody itself, and
// IAM checks both as they stand when it decides.

import { type IamMembership, IamTransportError, type MembershipRequestCaller } from '@fabrika/auth'
import {
	MAX_MEMBERSHIP_SCOPE_PART_LENGTH,
	type MembershipFailure,
	SIGN_OUT_RECORD_SECONDS,
	SIGN_OUT_REFUSALS,
	type SignOutReach,
	type SignOutRefusal,
	type SignOutResult,
} from '@fabrika/auth-core'
import type { Session, SignOutOutcome, SignOutRequest, SignOutRequests, StoredSignOut } from '@fabrika/db/framework'
import { uuidv7 } from '@fabrika/platform'
import { ForbiddenError, NotFoundError } from '../errors'
import { ServerFault } from './faults'
import { membershipRefusal } from './membership'

/** Every session of the person opened before `confirmedAt` is over, in every application and at IAM. */
export interface ConfirmedSignOut {
	readonly requestId: string
	readonly state: 'confirmed'
	/** Unix seconds, by IAM's clock. A request the person made before it may still pass for 30 seconds. */
	readonly confirmedAt: number
}

/** IAM did not do it yet: keep `requestId`, and a job with `signsOut: 'finish'` asks again. */
export interface PendingSignOut {
	readonly requestId: string
	readonly state: 'pending'
}

/** The request is over and ended nothing; asking again answers the same. */
export interface RefusedSignOut {
	readonly requestId: string
	readonly state: 'refused'
	/**
	 * `not_allowed`: whoever asked no longer may. `not_a_member`: the person holds no role of the application. `expired`:
	 * asked over seven days ago. `unknown_request`: this application holds no such request, or it was decided over 30 days ago.
	 */
	readonly reason: SignOutRefusal | 'unknown_request'
}

export type StartedSignOut = ConfirmedSignOut | PendingSignOut
export type FinishedSignOut = StartedSignOut | RefusedSignOut

/** `ctx.signOuts` of a mutation that declares `signsOut: 'self'`. */
export interface SelfSignOut {
	/**
	 * Ends every session of the caller, this one included, and the agents working for them. Their own API keys stay. The
	 * request is recorded in the handler's transaction; IAM gets two seconds to answer, and later is `pending`.
	 */
	start(): Promise<StartedSignOut>
}

/** `ctx.signOuts` of a mutation that declares `signsOut: 'members'`. */
export interface MemberSignOut {
	/**
	 * Ends every session of `member`, who holds a role of this application, and the agents working for them. Their own API
	 * keys stay. Answers 404 for anybody else and 403 when IAM no longer gives the caller `members.signOut`.
	 */
	start(member: { readonly principalId: string }): Promise<StartedSignOut>
}

/** `ctx.signOuts` of a cron job that declares `signsOut: 'finish'`. */
export interface SignOutFinishing {
	/**
	 * Asks IAM again for a request a mutation of this application recorded. A decided request answers what was decided and
	 * ends nothing again, so a late run never signs out a person who signed in since. An outage of IAM is `pending`, never
	 * an error; only a run that starts while IAM signs the job no token fails, as any other run does.
	 */
	finish(requestId: string): Promise<FinishedSignOut>
}

/** How long a mutation waits for IAM before it answers `pending`: the person at the browser waits with it. */
const START_WAIT_MS = 2_000

/** How long a job waits for IAM about one request, so an IAM that never answers does not take the other requests' turn. */
const FINISH_WAIT_MS = 10_000

const UNANSWERED: SignOutResult = { ok: true, state: 'pending' }

/** Logs why a request stays pending: a transport IAM keeps refusing is `pending` to the application like an outage that passes. */
function unanswered(request: SignOutRequest, why: string): SignOutResult {
	console.error(`fabrika: the sign-out '${request.id}' is pending: ${why}`)
	return UNANSWERED
}

/** IAM's answer, or `pending` when it cannot be reached: it may have ended them all the same. */
async function asked(iam: IamMembership, caller: MembershipRequestCaller, request: SignOutRequest): Promise<SignOutResult> {
	try {
		return await iam.signOut(caller, askOf(request))
	} catch (error) {
		// The transport's own error carries no address and no body; another one's text is not ours to print.
		return unanswered(request, error instanceof IamTransportError ? error.message : 'iam unavailable')
	}
}

/** What `answer` says of `request` within `waitMs`, or `pending`. */
async function within(request: SignOutRequest, answer: Promise<SignOutResult>, waitMs: number): Promise<SignOutResult> {
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		return await Promise.race([
			answer,
			new Promise<SignOutResult>((resolve) => {
				timer = setTimeout(() => resolve(unanswered(request, `no answer within ${waitMs} ms`)), waitMs)
			}),
		])
	} finally {
		clearTimeout(timer)
	}
}

const confirmed = (requestId: string, confirmedAt: number): ConfirmedSignOut => Object.freeze({ requestId, state: 'confirmed', confirmedAt })
const pending = (requestId: string): PendingSignOut => Object.freeze({ requestId, state: 'pending' })

/** One mutation's way to sign a person out: the caller's own token, and the invocation its row commits with. */
export interface SignOutStart {
	readonly iam: IamMembership
	readonly caller: MembershipRequestCaller
	/** The caller, who asks. */
	readonly principal: string
	readonly reach: Exclude<SignOutReach, 'finish'>
	readonly requests: SignOutRequests
	/** Refuses once the invocation ended. */
	readonly check: () => void
	/** The invocation's transaction. */
	readonly session: () => Promise<Session>
}

export function signOutStart(start: SignOutStart): SelfSignOut | MemberSignOut {
	return Object.freeze({
		async start(member?: unknown): Promise<StartedSignOut> {
			start.check()
			const principal = start.reach === 'self' ? start.principal : memberOf(member)
			const requestedAt = Math.floor(Date.now() / 1000)
			const request: SignOutRequest = { id: uuidv7(), principal, requestedBy: start.principal, requestedAt }
			await start.requests.record(await start.session(), request, Math.max(0, requestedAt - SIGN_OUT_RECORD_SECONDS))
			const answer = await within(request, asked(start.iam, start.caller, request), START_WAIT_MS)
			start.check()
			// What IAM refused must not wait for the job, also when the handler catches the error and commits.
			const settle = async (outcome: SignOutOutcome): Promise<void> => await start.requests.settle(await start.session(), request.id, outcome)
			if (!answer.ok) {
				await settle({ refused: 'not_allowed' })
				throw membershipRefusal(answer)
			}
			switch (answer.state) {
				case 'confirmed':
					await settle({ confirmedAt: answer.confirmedAt })
					return confirmed(request.id, answer.confirmedAt)
				case 'pending':
					return pending(request.id)
				case 'refused':
					await settle({ refused: answer.reason })
					throw answer.reason === 'not_a_member' ? new NotFoundError('Not found') : new ForbiddenError('The caller may not sign this person out')
			}
		},
	})
}

/** The person a `'members'` mutation names. What is no id of a person at IAM is nobody, also while IAM cannot say so. */
function memberOf(member: unknown): string {
	const principal = typeof member === 'object' && member !== null && 'principalId' in member ? member.principalId : undefined
	if (typeof principal !== 'string' || principal === '' || principal.length > MAX_MEMBERSHIP_SCOPE_PART_LENGTH) {
		throw new NotFoundError('Not found')
	}
	return principal
}

const askOf = (request: SignOutRequest) => ({
	id: request.id,
	principalId: request.principal,
	requestedBy: request.requestedBy,
	requestedAt: request.requestedAt,
})

/** One job attempt's way to finish a request: the job's own token, and the sessions its row is read and settled in. */
export interface SignOutFinish {
	readonly iam: IamMembership
	readonly requests: SignOutRequests
	/** The job's current token and the attempt's id, or `null` while IAM signs none. */
	caller(): Promise<MembershipRequestCaller | null>
	/** Throws once the attempt has ended. It runs synchronously right before IAM is asked, after every await. */
	assertLive(): void
	/** A statement of its own. */
	readonly read: () => Session
	/** A transaction fenced by the attempt's lease. */
	readonly write: <T>(work: (session: Session) => Promise<T>) => Promise<T>
	/** `FINISH_WAIT_MS` unless given. */
	readonly waitMs?: number
}

export function signOutFinish(finish: SignOutFinish): SignOutFinishing {
	return Object.freeze({
		async finish(requestId: string): Promise<FinishedSignOut> {
			finish.assertLive()
			const request = typeof requestId === 'string' && requestId !== '' ? await finish.requests.find(finish.read(), requestId) : null
			if (request === null) {
				return Object.freeze({ requestId, state: 'refused', reason: 'unknown_request' })
			}
			if (request.outcome !== null) {
				return decided(request, request.outcome)
			}
			const ask = async (): Promise<SignOutResult> => {
				const caller = await finish.caller()
				if (caller === null) {
					return UNANSWERED
				}
				finish.assertLive()
				return await asked(finish.iam, caller, request)
			}
			const answer = await within(request, ask(), finish.waitMs ?? FINISH_WAIT_MS)
			if (!answer.ok) {
				throw jobRefusal(answer)
			}
			if (answer.state === 'pending') {
				return pending(request.id)
			}
			const outcome: SignOutOutcome = answer.state === 'confirmed' ? { confirmedAt: answer.confirmedAt } : { refused: answer.reason }
			// Another call may have settled it meanwhile: the kept outcome is the answer, here and on every later call.
			const kept = await finish.write(async (session) => {
				await finish.requests.settle(session, request.id, outcome)
				return await finish.requests.find(session, request.id)
			})
			return decided(request, kept?.outcome ?? outcome)
		},
	})
}

function decided(request: StoredSignOut, outcome: SignOutOutcome): FinishedSignOut {
	if ('confirmedAt' in outcome) {
		return confirmed(request.id, outcome.confirmedAt)
	}
	const reason = SIGN_OUT_REFUSALS.find((known) => known === outcome.refused)
	if (reason === undefined) {
		throw new ServerFault('iam_answer_mismatch', `the sign-out '${request.id}' was refused for a reason this release does not know`)
	}
	return Object.freeze({ requestId: request.id, state: 'refused', reason })
}

/** IAM refused the job itself, not the request: its key was replaced, or IAM's schema does not say yet that it finishes them. */
function jobRefusal(failure: MembershipFailure): Error {
	return failure.reason === 'invalid_token' || failure.reason === 'missing_token'
		? new ServerFault('workload_unauthorized', 'IAM does not accept the token of the job that finishes sign-outs', 503)
		: membershipRefusal(failure)
}
