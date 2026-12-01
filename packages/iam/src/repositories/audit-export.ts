// The export's state in IAM's database (migration 0051): which rows have their place in the export, how far the sink
// holds them, and which process exports.
//
// Order. A row's place (`export_seq`) is given after it committed, by the one process that holds the lease, so a row
// that commits late gets a later place than every row already given one: the export never passes a row it has not
// seen. Ids are no such order: `auth_log`'s identity is taken before a transaction commits, `audit_events`' UUIDv7 by
// the caller's clock.
//
// Fencing. The SQL port has no interactive transaction, so each step is one statement or one atomic batch, and each
// write names the holder: a process whose lease another took writes nothing.

import type { SqlDatabase } from '@fabrika/platform'
import type { AuditEventExportRecord, AuditExportRecord, AuthLogExportRecord } from '../audit-export/record'

export interface AuditExportState {
	/** The configured sink's identity; null: no export. */
	readonly sink: string | null
	/** The highest place given. */
	readonly sequenced: number
	/** The highest place the sink holds. */
	readonly exported: number
}

interface StateRow {
	sink: string | null
	sequenced: number | string
	exported: number | string
}

/** A row without a place, from either table. */
interface Unplaced {
	readonly table: 'auth_log' | 'audit_events'
	readonly id: number | string
	readonly at: number
}

interface UnsequencedRow {
	id: number | string
	created_at: number | string
}

interface AuthLogExportRow {
	id: number | string
	request_id: string
	app: string
	kind: string
	principal_id: string | null
	credential_id: string | null
	decision: string
	reason: string | null
	privileged: number | string
	terminal_id: string | null
	asserted_by: string | null
	client_ip: string | null
	user_agent: string | null
	created_at: number | string
	export_seq: number | string
}

interface AuditEventExportRow {
	id: string
	request_id: string
	principal_id: string | null
	principal_label: string
	credential_id: string | null
	actor_id: string | null
	actor_label: string | null
	app: string
	action: string
	resource_type: string
	resource_id: string | null
	diff: string | null
	metadata: string | null
	client_ip: string | null
	user_agent: string | null
	created_at: number | string
	export_seq: number | string
}

/** Holds the lease and has not been fenced out: the state row names the holder and the sink. */
const HELD = 'id = 1 AND holder = ? AND sink = ?'

export class AuditExportRepository {
	constructor(private readonly db: SqlDatabase) {}

	async state(): Promise<AuditExportState> {
		const row = await this.db.prepare('SELECT sink, sequenced, exported FROM audit_export_state WHERE id = 1').first<StateRow>()
		if (row === null) throw new Error('audit export: the state row is missing (migration 0051)')
		// Postgres answers BIGINT as a string.
		return { sink: row.sink, sequenced: Number(row.sequenced), exported: Number(row.exported) }
	}

	/**
	 * Record the sink this installation exports to, or none. A sink other than the recorded one starts from nothing, so
	 * the new sink receives every row the database still keeps; none lifts the hold on retention (`pruneAuthLog`).
	 */
	async configure(sink: string | null): Promise<void> {
		// Both dialects evaluate every right-hand side against the row as it was.
		await this.db
			.prepare('UPDATE audit_export_state SET exported = CASE WHEN sink = ? THEN exported ELSE 0 END, sink = ? WHERE id = 1')
			.bind(sink, sink)
			.run()
	}

	/** Take or renew the lease for `holder` until `until` (unix seconds); false while another holds it or another sink is configured. */
	async acquire(holder: string, sink: string, now: number, until: number): Promise<boolean> {
		const result = await this.db
			.prepare('UPDATE audit_export_state SET holder = ?, lease_until = ? WHERE id = 1 AND sink = ? AND (holder = ? OR lease_until < ?)')
			.bind(holder, until, sink, holder, now)
			.run()
		return result.meta.changes === 1
	}

	/** Give the lease up, so the next process takes it at once. */
	async release(holder: string): Promise<void> {
		await this.db.prepare('UPDATE audit_export_state SET lease_until = 0 WHERE id = 1 AND holder = ?').bind(holder).run()
	}

	/**
	 * What the sink says it holds becomes the export's position, lower or higher: the sink is the record. Places are
	 * never given again below it, so a sink that holds more than this database knows of loses nothing.
	 */
	async acknowledge(holder: string, sink: string, held: number): Promise<boolean> {
		const result = await this.db
			.prepare(`UPDATE audit_export_state SET exported = ?, sequenced = CASE WHEN sequenced < ? THEN ? ELSE sequenced END WHERE ${HELD}`)
			.bind(held, held, held, holder, sink)
			.run()
		return result.meta.changes === 1
	}

	/**
	 * Give the next places to up to `limit` committed rows that have none, each table's in id order, the two interleaved
	 * by time. One atomic batch: the state's
	 * compare-and-set claims the range, and each row takes its place only while the state still shows this claim.
	 * Answers how many rows were offered; zero when there was nothing to place.
	 */
	async sequence(holder: string, sink: string, limit: number): Promise<number> {
		const { sequenced } = await this.state()
		const [authLog, auditEvents] = await Promise.all([
			this.db.prepare('SELECT id, created_at FROM auth_log WHERE export_seq IS NULL ORDER BY id LIMIT ?').bind(limit).all<UnsequencedRow>(),
			this.db.prepare('SELECT id, created_at FROM audit_events WHERE export_seq IS NULL ORDER BY id LIMIT ?').bind(limit).all<UnsequencedRow>(),
		])
		const rows = [
			...authLog.results.map((row): Unplaced => ({ table: 'auth_log', id: row.id, at: Number(row.created_at) })),
			...auditEvents.results.map((row): Unplaced => ({ table: 'audit_events', id: row.id, at: Number(row.created_at) })),
		]
			.sort((left, right) => left.at - right.at)
			.slice(0, limit)
		if (rows.length === 0) return 0
		const claimed = sequenced + rows.length
		await this.db.batch([
			this.db
				.prepare(`UPDATE audit_export_state SET sequenced = ? WHERE ${HELD} AND sequenced = ?`)
				.bind(claimed, holder, sink, sequenced),
			...rows.map((row, index) =>
				this.db
					.prepare(
						`UPDATE ${row.table} SET export_seq = ? WHERE id = ? AND export_seq IS NULL
							AND EXISTS (SELECT 1 FROM audit_export_state WHERE ${HELD} AND sequenced = ?)`,
					)
					.bind(sequenced + index + 1, row.id, holder, sink, claimed)
			),
		])
		return rows.length
	}

	/** Up to `limit` placed rows after `after`, in their order. */
	async after(after: number, limit: number): Promise<AuditExportRecord[]> {
		const [authLog, auditEvents] = await Promise.all([
			this.db
				.prepare(`SELECT id, request_id, app, kind, principal_id, credential_id, decision, reason, privileged, terminal_id, asserted_by,
					client_ip, user_agent, created_at, export_seq FROM auth_log WHERE export_seq > ? ORDER BY export_seq LIMIT ?`)
				.bind(after, limit)
				.all<AuthLogExportRow>(),
			this.db
				.prepare(`SELECT id, request_id, principal_id, principal_label, credential_id, actor_id, actor_label, app, action, resource_type,
					resource_id, diff, metadata, client_ip, user_agent, created_at, export_seq FROM audit_events WHERE export_seq > ? ORDER BY export_seq LIMIT ?`)
				.bind(after, limit)
				.all<AuditEventExportRow>(),
		])
		return [...authLog.results.map(authLogRecord), ...auditEvents.results.map(auditEventRecord)]
			.sort((left, right) => left.seq - right.seq)
			.slice(0, limit)
	}

	/** The sink holds every place up to `to`; false when another process took the lease meanwhile. */
	async advance(holder: string, sink: string, from: number, to: number): Promise<boolean> {
		const result = await this.db
			.prepare(`UPDATE audit_export_state SET exported = ? WHERE ${HELD} AND exported = ?`)
			.bind(to, holder, sink, from)
			.run()
		return result.meta.changes === 1
	}
}

function authLogRecord(row: AuthLogExportRow): AuthLogExportRecord {
	return {
		seq: Number(row.export_seq),
		source: 'auth_log',
		id: String(row.id),
		requestId: row.request_id,
		app: row.app,
		kind: row.kind,
		principalId: row.principal_id,
		credentialId: row.credential_id,
		decision: row.decision,
		reason: row.reason,
		privileged: Number(row.privileged) === 1,
		terminalId: row.terminal_id,
		assertedBy: row.asserted_by,
		clientIp: row.client_ip,
		userAgent: row.user_agent,
		createdAt: Number(row.created_at),
	}
}

function auditEventRecord(row: AuditEventExportRow): AuditEventExportRecord {
	return {
		seq: Number(row.export_seq),
		source: 'audit_events',
		id: row.id,
		requestId: row.request_id,
		principalId: row.principal_id,
		principalLabel: row.principal_label,
		credentialId: row.credential_id,
		actorId: row.actor_id,
		actorLabel: row.actor_label,
		app: row.app,
		action: row.action,
		resourceType: row.resource_type,
		resourceId: row.resource_id,
		diff: row.diff,
		metadata: row.metadata,
		clientIp: row.client_ip,
		userAgent: row.user_agent,
		createdAt: Number(row.created_at),
	}
}
