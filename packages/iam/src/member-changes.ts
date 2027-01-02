/**
 * What an application's own job learns about its people: whose access ended or came back (ADR-0111). The application
 * asks, on its schedule; IAM pushes nothing, so an outage on either side only delays the answer.
 *
 * Three things bound it. The transport is pinned to the application (`membership-http.ts`, `PropustkaApplication`). The
 * caller is a job of that application whose declaration in the reconciled schema names `memberChanges`. And the answer
 * names only people of the application, by principal id: whoever else exists, IAM does not say.
 */

import {
	MAX_MEMBER_CHANGES_PAGE,
	MAX_MEMBERSHIP_SCOPE_PART_LENGTH,
	MEMBER_CHANGES_OVERLAP_SECONDS,
	type MemberChangesInput,
	type MemberChangesResult,
	type MembershipFailure,
} from '@fabrika/auth-core'
import { resolveJobCaller } from './auth'
import type { Env, RequestContext } from './env'
import { declaredJob } from './membership'
import { unixNow } from './repositories/sql'
import type { Services } from './services'

type CallerEnv = Pick<Env, 'FABRIKA_IAM_SIGNING_KEYS' | 'FABRIKA_IAM_PROVISIONING_KEY' | 'ENVIRONMENT'>

function invalid(message: string): MembershipFailure {
	return { ok: false, reason: 'invalid_request', message }
}

export async function memberChanges(
	services: Services,
	env: CallerEnv,
	_ctx: RequestContext,
	input: MemberChangesInput,
): Promise<MemberChangesResult> {
	const resolution = await resolveJobCaller(services, env, input)
	if (!resolution.ok) return { ok: false, reason: resolution.reason }
	const job = await declaredJob(services, resolution.caller.id, resolution.verifiedApp)
	if (!job.ok) return job
	if (!job.declaration.memberChanges) return { ok: false, reason: 'not_allowed' }
	const limit = input.limit ?? MAX_MEMBER_CHANGES_PAGE
	if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MEMBER_CHANGES_PAGE) {
		return invalid(`a page holds 1 to ${MAX_MEMBER_CHANGES_PAGE} people`)
	}
	if (input.after !== undefined && (input.after === '' || input.after.length > MAX_MEMBERSHIP_SCOPE_PART_LENGTH)) {
		return invalid('after is the next of a previous page')
	}
	// Before the read, so what changes during it is read again next time.
	const now = unixNow()
	const { people, next } = await services.repositories.accessChanges.page({
		app: resolution.verifiedApp,
		since: input.since === null ? null : Math.max(0, input.since - MEMBER_CHANGES_OVERLAP_SECONDS),
		after: input.after ?? null,
		limit,
		now,
	})
	return { ok: true, now, changes: people, next }
}
