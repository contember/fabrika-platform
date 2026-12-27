import { MAX_SIGN_OUTS_PER_HOUR } from '@fabrika/auth-core'
import type { SqlDatabase } from '@fabrika/platform'
import type { AuditEventInput, AuditWriter, SqlChange, SqlGuard } from './audit'
import { endPersonAttemptsChange } from './email-sign-in'
import { endWaitingSignIns, principalLockStatements } from './principals'

const HOUR_SECONDS = 60 * 60

/**
 * The database's clock in unix seconds as a statement runs. Every other time is IAM's own (`unixNow`); this one must not
 * precede the end of the sessions, however long the statements before it waited for a lock.
 */
const DATABASE_NOW = { sqlite: 'unixepoch()', postgres: 'floor(extract(epoch from clock_timestamp()))::bigint' } as const

/** A request of an application that ended a person's sessions (the `app_sign_outs` table). */
export interface AppSignOutRow {
	app: string
	/** The application's own id of the request. */
	request_id: string
	principal_id: string
	/** The person who asked. */
	requested_by: string
	requested_at: number
	confirmed_at: number
	/** 1 when a job finished it, so `requested_by` is the application's word; 0 on the browser session of `requested_by`. */
	by_job: number
}

/** The sign-outs applications asked for (ADR-0104 §6): each ends a person's sessions once. */
export class SignOutRepository {
	constructor(
		protected readonly db: SqlDatabase,
		private readonly writer: AuditWriter,
	) {}

	/** The request `id` of `app`, once it ended the person's sessions. */
	async get(app: string, id: string): Promise<AppSignOutRow | null> {
		return this.db.prepare('SELECT * FROM app_sign_outs WHERE app = ? AND request_id = ?').bind(app, id).first<AppSignOutRow>()
	}

	/**
	 * When the person was first signed out at or after `since`, by a request of any application, for each ends every session
	 * of theirs. Null when none did. The earliest, so the answer stays the same whatever ends their sessions later.
	 */
	async endedSince(principalId: string, since: number): Promise<number | null> {
		const row = await this.db
			.prepare('SELECT MIN(confirmed_at) AS confirmed_at FROM app_sign_outs WHERE principal_id = ? AND confirmed_at >= ?')
			.bind(principalId, since)
			.first<{ confirmed_at: number | null }>()
		return row?.confirmed_at ?? null
	}

	/**
	 * Record `request` and end everything its person is signed in with, in one batch with its audit row. Answers when the
	 * sessions ended, which is never before it: `confirmed_at` is the time of the call and moves on when the batch waited.
	 * Answers null and changes nothing when the request is recorded already, when a job's request finds the person signed
	 * out at or after it was asked (`endedSince`), or when the application signed them out `MAX_SIGN_OUTS_PER_HOUR` times
	 * within the hour other than on their own click.
	 *
	 * Every sign-in is a session row: an application's session, an agent's grant, an agent's approved device sign-in and a
	 * handoff code each resolve through the session they came from, so none outlives it. The one approval that does is of a
	 * command line's device authorization (`device_authorizations`): it is for a key, and keys stay. A sign-in by mail has
	 * no session row until it opens one, so the person's open ones end here too; `emailHash` is their address'
	 * (`emailAddressHash`). Neither has a sign-in that waits for its second factor (`endWaitingSignIns`).
	 */
	async confirm(request: AppSignOutRow, emailHash: string | null, audit: AuditEventInput): Promise<number | null> {
		const { app, request_id, principal_id, requested_by, requested_at, confirmed_at, by_job } = request
		const conditions: SqlChange[] = []
		if (by_job === 1 || requested_by !== principal_id) {
			conditions.push({
				sql: `(SELECT COUNT(*) FROM app_sign_outs s WHERE s.principal_id = ? AND s.confirmed_at > ? AND s.app = ?
					AND (s.by_job = 1 OR s.requested_by <> s.principal_id)) < ?`,
				binds: [principal_id, confirmed_at - HOUR_SECONDS, app, MAX_SIGN_OUTS_PER_HOUR],
			})
		}
		if (by_job === 1) {
			conditions.push({
				sql: 'NOT EXISTS (SELECT 1 FROM app_sign_outs e WHERE e.principal_id = ? AND e.confirmed_at >= ?)',
				binds: [principal_id, requested_at],
			})
		}
		const allowed = conditions.length === 0 ? '1 = 1' : conditions.map(({ sql }) => sql).join(' AND ')
		const recorded = this.writer.changed([{
			sql: `INSERT INTO app_sign_outs (app, request_id, principal_id, requested_by, requested_at, confirmed_at, by_job)
				SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${allowed}
				ON CONFLICT (app, request_id) DO NOTHING RETURNING request_id`,
			binds: [app, request_id, principal_id, requested_by, requested_at, confirmed_at, by_job, ...conditions.flatMap(({ binds }) => binds)],
		}], audit)
		// Only the call that recorded the request ends anything: its audit row exists exactly then.
		const guard: SqlGuard = { sql: 'SELECT 1 FROM audit_events WHERE id = ?', binds: [recorded.recordId] }
		const mails = endPersonAttemptsChange(principal_id, emailHash, guard)
		const later = (time: string) => `${this.writer.dialect === 'postgres' ? 'GREATEST' : 'MAX'}(${time}, ${DATABASE_NOW[this.writer.dialect]})`
		// Two requests for one person wait for each other here, so the second counts the first and sees its time.
		const lock = principalLockStatements(this.db, this.writer.dialect, { sql: '?', binds: [principal_id] })
		const results = await this.db.batch<{ request_id: string; confirmed_at: number }>([
			...lock,
			...recorded.statements,
			endWaitingSignIns(this.db, principal_id, guard),
			this.db.prepare(mails.sql).bind(...mails.binds),
			this.db
				.prepare(`UPDATE sessions SET revoked_at = ${later('CAST(? AS BIGINT)')}
					WHERE principal_id = ? AND revoked_at IS NULL AND EXISTS (${guard.sql})`)
				.bind(confirmed_at, principal_id, ...guard.binds),
			this.db
				.prepare(`UPDATE app_sign_outs SET confirmed_at = ${later('confirmed_at')}
					WHERE app = ? AND request_id = ? AND EXISTS (${guard.sql}) RETURNING confirmed_at`)
				.bind(app, request_id, ...guard.binds),
		])
		return results.at(-1)?.results[0]?.confirmed_at ?? null
	}

	/** Drop requests confirmed before `olderThan` (cron). Returns the number removed. */
	async prune(olderThan: number): Promise<number> {
		const result = await this.db.prepare('DELETE FROM app_sign_outs WHERE confirmed_at < ?').bind(olderThan).run()
		return result.meta.changes ?? 0
	}
}
