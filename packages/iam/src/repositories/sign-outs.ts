import { MAX_SIGN_OUTS_BY_OTHERS_PER_HOUR } from '@fabrika/auth-core'
import type { SqlDatabase } from '@fabrika/platform'
import type { AuditEventInput, AuditWriter } from './audit'
import { principalLockStatements } from './principals'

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
	 * Record `request` and end everything its person is signed in with, in one batch with its audit row. Answers when the
	 * sessions ended, which is never before it: `confirmed_at` is the time of the call and moves on when the batch waited.
	 * Answers null and changes nothing when the request is recorded already, or when others of the application signed the
	 * person out `MAX_SIGN_OUTS_BY_OTHERS_PER_HOUR` times within the hour.
	 *
	 * Every sign-in is a session row: an application's session, an agent's grant, a device authorization and a handoff
	 * code each resolve through the session they came from, so none outlives it.
	 */
	async confirm(request: AppSignOutRow, audit: AuditEventInput): Promise<number | null> {
		const { app, request_id, principal_id, requested_by, requested_at, confirmed_at } = request
		const bounded = requested_by === principal_id ? { sql: '1 = 1', binds: [] } : {
			sql:
				'(SELECT COUNT(*) FROM app_sign_outs s WHERE s.app = ? AND s.principal_id = ? AND s.requested_by <> s.principal_id AND s.confirmed_at > ?) < ?',
			binds: [app, principal_id, confirmed_at - HOUR_SECONDS, MAX_SIGN_OUTS_BY_OTHERS_PER_HOUR],
		}
		const recorded = this.writer.changed([{
			sql: `INSERT INTO app_sign_outs (app, request_id, principal_id, requested_by, requested_at, confirmed_at)
				SELECT ?, ?, ?, ?, ?, ? WHERE ${bounded.sql}
				ON CONFLICT (app, request_id) DO NOTHING RETURNING request_id`,
			binds: [app, request_id, principal_id, requested_by, requested_at, confirmed_at, ...bounded.binds],
		}], audit)
		const later = (time: string) => `${this.writer.dialect === 'postgres' ? 'GREATEST' : 'MAX'}(${time}, ${DATABASE_NOW[this.writer.dialect]})`
		// Two requests for one person wait for each other here, so the second counts the first.
		const lock = principalLockStatements(this.db, this.writer.dialect, { sql: '?', binds: [principal_id] })
		const results = await this.db.batch<{ request_id: string; confirmed_at: number }>([
			...lock,
			...recorded.statements,
			// Only the call that recorded the request ends anything: its audit row exists exactly then.
			this.db
				.prepare(`UPDATE sessions SET revoked_at = ${later('CAST(? AS BIGINT)')}
					WHERE principal_id = ? AND revoked_at IS NULL AND EXISTS (SELECT 1 FROM audit_events WHERE id = ?)`)
				.bind(confirmed_at, principal_id, recorded.recordId),
			this.db
				.prepare(`UPDATE app_sign_outs SET confirmed_at = ${later('confirmed_at')}
					WHERE app = ? AND request_id = ? AND EXISTS (SELECT 1 FROM audit_events WHERE id = ?) RETURNING confirmed_at`)
				.bind(app, request_id, recorded.recordId),
		])
		return results.at(-1)?.results[0]?.confirmed_at ?? null
	}

	/** Drop requests confirmed before `olderThan` (cron). Returns the number removed. */
	async prune(olderThan: number): Promise<number> {
		const result = await this.db.prepare('DELETE FROM app_sign_outs WHERE confirmed_at < ?').bind(olderThan).run()
		return result.meta.changes ?? 0
	}
}
