/**
 * An application signs a person out of the whole installation (ADR-0104 §6): the person themselves, or another of its
 * people for a holder of its `members.signOut`. Ending only the application's session would leave the login at IAM, from
 * which the same device opens a new one without a password.
 *
 * Two callers ask. A procedure passes the token of the person on the browser session that clicked; a job passes its own
 * and finishes a request IAM did not answer then. IAM knows the first person from their credential. For a job it has the
 * application's word that `requestedBy` asked and when. So it checks what that person may do now, bounds how often one
 * application signs a person out that way, ends nothing where the person was signed out since, and the audit row names
 * the job.
 */

import {
	MAX_MEMBERSHIP_SCOPE_PART_LENGTH,
	type MembershipFailure,
	type PermissionEntry,
	permits,
	SIGN_OUT_REQUEST_TTL_SECONDS,
	type SignOutInput,
	type SignOutRefusal,
	type SignOutResult,
} from '@fabrika/auth-core'
import { resolveJobOrMemberCaller, sessionUsable } from './auth'
import { type AppSignOutRow, auditLabelOf, type PrincipalRow, principalStatus } from './db'
import { emailAddressHash } from './email-identity'
import type { Env } from './env'
import { declaredJob, memberCallerOf } from './membership'
import { unixNow } from './repositories/sql'
import { resolveAuthorityAt } from './resolve'
import type { Services } from './services'

type CallerEnv = Pick<Env, 'FABRIKA_IAM_SIGNING_KEYS' | 'FABRIKA_IAM_PROVISIONING_KEY' | 'ENVIRONMENT'>

/** Who carries the request to IAM. `permissions` are the requester's at the application now. */
interface Requester {
	readonly app: string
	readonly principal: PrincipalRow | null
	readonly permissions: PermissionEntry[]
	/** The audit row's `via`: `procedure`, or the job that finished the request. */
	readonly via: string
	readonly job: boolean
}

const PENDING: SignOutResult = { ok: true, state: 'pending' }
const NOT_ALLOWED: MembershipFailure = { ok: false, reason: 'not_allowed' }

const refused = (reason: SignOutRefusal): SignOutResult => ({ ok: true, state: 'refused', reason })
const invalid = (message: string): MembershipFailure => ({ ok: false, reason: 'invalid_request', message })

export async function signOut(services: Services, env: CallerEnv, input: SignOutInput): Promise<SignOutResult> {
	const problem = requestProblem(input)
	if (problem !== null) return invalid(problem)
	const resolved = await requesterOf(services, env, input)
	if (!resolved.ok) return resolved
	const { app, principal, permissions, via, job } = resolved.requester
	const { signOuts, membership, appSchema, principals, sessions } = services.repositories
	const settled = await signOuts.get(app, input.id)
	if (settled !== null) return repeated(settled, input)
	const now = unixNow()
	if (job && now - input.requestedAt > SIGN_OUT_REQUEST_TTL_SECONDS) return refused('expired')
	const self = input.requestedBy === input.principalId
	if (!self) {
		const action = (await appSchema.getAppMembers(app))?.sign_out ?? null
		if (action === null || !permits(permissions, action)) return refused('not_allowed')
	}
	// A person holding no role of the application is nobody it may name, whether or not the account exists. Who asks for
	// themselves is one of its people by any permission there: also by IAM's built-in `admin` or a grant of single actions.
	const known = principal !== null && ((self && permissions.length > 0) || await membership.holdsRole(app, input.principalId))
	const person = known ? await principals.getPrincipalById(input.principalId) : null
	if (!known || person === null) return refused('not_a_member')
	const request: AppSignOutRow = {
		app,
		request_id: input.id,
		principal_id: input.principalId,
		requested_by: principal.id,
		requested_at: Math.min(input.requestedAt, now),
		confirmed_at: now,
		by_job: job ? 1 : 0,
	}
	const confirmedAt = await signOuts.confirm(request, person.email === null ? null : await emailAddressHash(person.email), {
		requestId: input.requestId,
		// The person who asked, not the job that finished it.
		principalId: principal.id,
		principalLabel: auditLabelOf(principal),
		app,
		action: 'iam.session.revoke_all',
		resourceType: 'principal',
		resourceId: input.principalId,
		metadata: {
			requestId: input.id,
			requestedAt: request.requested_at,
			via,
			// As the administration's own record: the unrevoked sessions this request saw.
			revoked: await sessions.countUnrevokedSessions(input.principalId),
		},
	})
	if (confirmedAt !== null) return { ok: true, state: 'confirmed', confirmedAt }
	// The same request ran at the same moment.
	const other = await signOuts.get(app, input.id)
	if (other !== null) return repeated(other, input)
	// Or a job asks late, and what it asks for was done since: another request would only end the sessions opened after it.
	// Only a job's: IAM sees a click itself, so the click is later than whatever ended a session before it.
	const ended = job ? await signOuts.endedSince(input.principalId, request.requested_at) : null
	// Or the application signed this person out too often within the hour.
	return ended === null ? PENDING : { ok: true, state: 'confirmed', confirmedAt: ended }
}

function requestProblem(input: SignOutInput): string | null {
	for (const part of [input.id, input.principalId, input.requestedBy]) {
		if (part === '' || part.length > MAX_MEMBERSHIP_SCOPE_PART_LENGTH) {
			return `a sign-out names its request and its people in 1 to ${MAX_MEMBERSHIP_SCOPE_PART_LENGTH} characters`
		}
	}
	return Number.isSafeInteger(input.requestedAt) && input.requestedAt >= 0 ? null : 'a sign-out names the unix second it was asked at'
}

/** The answer to a request IAM settled: the first call's time, so a late repeat ends no session opened since. */
function repeated(settled: AppSignOutRow, input: SignOutInput): SignOutResult {
	return settled.principal_id === input.principalId && settled.requested_by === input.requestedBy
		? { ok: true, state: 'confirmed', confirmedAt: settled.confirmed_at }
		: invalid('this request was made for another person')
}

/**
 * Who asks. A person asks only in their own name and only on a browser session that is still live at IAM: a key, an
 * agent's grant and a session asserted at a terminal are refused, and so is a token that outlived its session. A job
 * asks only while the application's schema declares that it finishes sign-outs, and for whoever its application names.
 */
async function requesterOf(
	services: Services,
	env: CallerEnv,
	input: SignOutInput,
): Promise<{ ok: true; requester: Requester } | MembershipFailure> {
	const resolution = await resolveJobOrMemberCaller(services, env, input)
	if (!resolution.ok) return { ok: false, reason: resolution.reason }
	const { verifiedApp: app } = resolution
	const { type, ...caller } = resolution.caller
	if (type === 'job') {
		const job = await declaredJob(services, caller.id, app)
		if (!job.ok) return job
		if (!job.declaration.finishesSignOuts) return NOT_ALLOWED
		const principal = await services.repositories.principals.getPrincipalById(input.requestedBy)
		const person = principal?.type === 'user' ? principal : null
		const active = person !== null && principalStatus(person) !== 'disabled'
		const permissions = active ? (await resolveAuthorityAt(services, person, app)).permissions : []
		return { ok: true, requester: { app, principal: person, permissions, via: `job:${job.name}`, job: true } }
	}
	if (caller.session === undefined || caller.id !== input.requestedBy) return NOT_ALLOWED
	const member = await memberCallerOf(
		services,
		input,
		{ ok: true, caller: { ...caller, ...(type === undefined ? {} : { type }) }, verifiedApp: app },
		{ userOnly: true, writes: true },
	)
	if (!member.ok) return member
	if (!await services.repositories.workloads.finishesSignOuts(app)) return NOT_ALLOWED
	const session = await services.repositories.sessions.getActiveSessionById(caller.session)
	if (session === null || session.principal_id !== caller.id || !sessionUsable(session, services.config, unixNow())) {
		return { ok: false, reason: 'invalid_token' }
	}
	const { principal, permissions } = member.caller
	return { ok: true, requester: { app, principal, permissions, via: 'procedure', job: false } }
}
