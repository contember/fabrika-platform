// Scheduled maintenance — the work behind the Worker's `scheduled` handler, extracted so the
// long-running process runs exactly the same code on exactly the same schedule.
//
// Cloudflare drives it from `triggers.crons` in the Worker config (`0 3 * * *`); Zerops drives it
// from `run.crontab` in `zerops.yaml`, which invokes `node/prune.ts`. That is the mapping the
// portability surface calls "`scheduled` handler → platform cron": no in-process timer, because a
// timer in a horizontally-scaled service fires once per container and its schedule silently resets
// on every redeploy. The operation is idempotent (a DELETE by cutoff), so a duplicate run from an
// overlapping cron is harmless either way.

import { ERASED_ACCESS_RETENTION_SECONDS, SIGN_OUT_RECORD_SECONDS } from '@fabrika/auth-core'
import type { Env, RequestContext } from './env'
import { recordMovedPasskeys } from './passkeys'
import { rewrapSecondFactors } from './second-factor-keys'
import { buildServices } from './services'

const DAY_SECONDS = 24 * 60 * 60

/**
 * Retention for the transient tables. `auth_log` and `audit_events` follow the operator's setting
 * (`Config.retention`, `src/retention.ts`): `auth_log` defaults to 30 days, and `audit_events` are kept unless the
 * operator set a retention.
 */
export const PASSWORD_TRANSIENT_RETENTION_SECONDS = 7 * 24 * 60 * 60 // 7 days
export const INVITATION_RETENTION_SECONDS = 7 * 24 * 60 * 60 // 7 days past expiry
/** An ended attempt still says where a new link goes, so an old mail opened the next day can ask for one. */
export const EMAIL_SIGN_IN_RETENTION_SECONDS = DAY_SECONDS

/**
 * Prune old auth-log rows, audit rows past an operator's retention, password action tokens, login throttles, spent handoff codes and delegation
 * grants, old invitations, dead sessions, the access records of people erased a month ago, ended terminal identifications, settled sign-out requests, unanswered passkey challenges and ended attempts to sign in by mail, clear the copies of requested keys whose secret no longer authenticates, record the passkeys
 * migration 0047 removed, and re-wrap TOTP secrets under the first `FABRIKA_IAM_DATA_KEY`. Registered through `waitUntil`
 * because a Worker scheduled handler that returns before its writes settle is cut off; in a process the supervised promise
 * means a failure is logged rather than fatal.
 */
export function runIamMaintenance(env: Env, ctx: RequestContext, now: number = Date.now()): void {
	const services = buildServices(env)
	const nowSeconds = Math.floor(now / 1000)
	const { authLogDays, auditDays } = services.config.retention
	ctx.waitUntil(
		Promise.all([
			services.repositories.device.prune(nowSeconds),
			services.repositories.oauth.prune(nowSeconds),
			services.repositories.audit.pruneAuthLog(nowSeconds - authLogDays * DAY_SECONDS),
			auditDays === null ? Promise.resolve(0) : services.repositories.audit.pruneAuditEvents(nowSeconds - auditDays * DAY_SECONDS),
			services.repositories.passwords.pruneActionTokens(nowSeconds - PASSWORD_TRANSIENT_RETENTION_SECONDS),
			services.repositories.passwords.pruneLoginThrottles(nowSeconds - PASSWORD_TRANSIENT_RETENTION_SECONDS),
			// Codes live two minutes and are single-use, so this only sweeps ones nobody redeemed.
			services.repositories.handoff.pruneCodes(nowSeconds),
			// Delegation grants live two minutes and are single-use; invitations go a week after they expire.
			services.repositories.membership.prune(nowSeconds, nowSeconds - INVITATION_RETENTION_SECONDS),
			// Sessions at expiry, and a revoked one a token lifetime after its revocation, which the proxy's revocation
			// feed reads until then. `pruneSessions` was once never called, so `sessions` grew for good (SEC-13).
			services.repositories.sessions.pruneSessions(nowSeconds),
			// What is left of an erased person in the record applications ask about; a living person's rows stay.
			services.repositories.accessChanges.pruneErased(nowSeconds - ERASED_ACCESS_RETENTION_SECONDS),
			// Identifications live two minutes and are single-use, like handoff codes.
			services.repositories.terminals.pruneIdentifications(nowSeconds),
			// A settled sign-out request, once it is too old to be asked again.
			services.repositories.signOuts.prune(nowSeconds - SIGN_OUT_RECORD_SECONDS),
			// Passkey challenges live five minutes and are single-use; this sweeps the ones nobody answered.
			services.repositories.passkeys.pruneChallenges(nowSeconds),
			// Attempts to sign in by mail live fifteen minutes and are single-use; each goes a day after it ended.
			services.repositories.emailSignIn.prune(nowSeconds - EMAIL_SIGN_IN_RETENTION_SECONDS),
			// IAM's copy of a requested key whose secret no longer authenticates: expired, or its credential revoked or rotated.
			services.repositories.credentials.clearDeadRequestedKeys(nowSeconds),
			// Passkeys migration 0047 removed: each gets its `iam.passkey.reset` record (reason `rp_moved`), then goes.
			recordMovedPasskeys(services),
			// During a `FABRIKA_IAM_DATA_KEY` rotation: the TOTP secrets not yet wrapped by the first key, and what is left.
			rewrapSecondFactors(services),
		]).then(() => undefined),
	)
}
