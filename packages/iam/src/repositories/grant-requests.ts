import { AGENT_WRITE_GATES, type AgentWriteGate, CREDENTIALS_MODES, type CredentialsMode } from '@fabrika/iam-contract'
import { type SqlDatabase, uuidv7 } from '@fabrika/platform'
import { z } from 'zod'
import { type AuditEventInput, AuditWriter } from './audit'
import type { GrantRow } from './grants'
import { ordinaryActionsGuard, relationOnlyRefusal, schemaLock } from './ordinary-actions'

/**
 * What a grant gives, as text two reads of it compare by: its role or its actions, its scope values and their ends. A
 * request keeps it, so an approval changes only the grant the request was made against.
 */
export function grantState(rows: readonly GrantRow[]): string {
	const [first] = rows
	return JSON.stringify({
		roleKey: first?.role_key ?? null,
		permissions: first?.permissions ?? null,
		scopeType: first?.scope_type ?? null,
		// Each value with its own end: the rows of a set may end apart. Sorted here, because a database orders text its own way.
		places: rows
			.map((row) => ({ value: row.scope_value, expiresAt: row.expires_at === null ? null : Number(row.expires_at) }))
			.sort((a, b) => (a.value ?? '') < (b.value ?? '') ? -1 : 1),
	})
}

const storedStateSchema = z.object({ roleKey: z.string().nullable() })

/** The role the grant of a request held when the change was asked for; null for an inline grant and where none is stored. */
export function requestedFromRole(request: Pick<GrantRequestRow, 'grant_state'>): string | null {
	return request.grant_state === null ? null : storedStateSchema.parse(JSON.parse(request.grant_state)).roleKey
}

/**
 * One requested grant change at an application whose console grants wait for approval (ADR-0083). Nothing that resolves
 * permissions reads it; `GrantRepository.applyRequest` writes the change when a person approves it.
 */
export interface GrantRequestRow {
	id: string
	app: string
	kind: 'create' | 'update' | 'revoke'
	principal_id: string
	/** The grant an `update` edits or a `revoke` removes; null for `create`. */
	grant_id: string | null
	role_key: string | null
	/** Inline action-pattern set (JSON array); XOR `role_key`. */
	permissions: string | null
	scope_type: string | null
	/** The first of the requested values, or the only one; null for a global grant. */
	scope_value: string | null
	/** Every requested value (JSON array) when there are several (ADR-0085); read through `requestScopeValues`. */
	scope_values: string | null
	grant_expires_at: number | null
	/** What the grant held when the change was asked for (`grantState`); null for `create` and a request made before migration 0069. */
	grant_state: string | null
	requested_by: string
	requested_at: number
	expires_at: number
	status: 'pending' | 'approved' | 'rejected' | 'failed'
	/** The approval that claimed it, which the change it wrote carries in its guard. */
	decision_id: string | null
	decided_by: string | null
	decided_at: number | null
}

/** A request with the labels of its principal and its requester; null for one IAM no longer knows. */
export interface LabelledGrantRequestRow extends GrantRequestRow {
	principal_label: string | null
	requested_by_label: string | null
}

export interface CreateGrantRequestInput {
	app: string
	kind: GrantRequestRow['kind']
	principalId: string
	grantId: string | null
	/** The rows of that grant as the requester's checks read them, which an approval must still find; null for `create`. */
	against: readonly GrantRow[] | null
	roleKey: string | null
	permissions: string[] | null
	scopeType: string | null
	/** Sorted and distinct; null for a global grant. */
	scopeValues: string[] | null
	grantExpiresAt: number | null
	requestedBy: string
	requestedAt: number
	expiresAt: number
}

/** What Control sets for an application environment: whether its grants wait, and its `credentials` mode when given. */
export interface IamGates {
	readonly required: boolean
	readonly credentials?: CredentialsMode
	readonly agentWrite?: AgentWriteGate
}

/** The gates IAM holds for an application environment, at the protection revision it last took. */
export interface StoredGates {
	readonly required: boolean
	readonly revision: number
	/** Null until Control writes it; read as `person` (`credentials-gate.ts`). */
	readonly credentials: CredentialsMode | null
	/** Null until Control writes it; read as `refuse` (`agent-resource.ts`). */
	readonly agentWrite: AgentWriteGate | null
}

interface GateRow {
	required: number
	revision: number
	credentials: string | null
	agent_write: string | null
	agent_write_revision: number | null
}

/**
 * A stored row read once: a mode this release does not know reads as unknown, which the credentials gate takes as
 * `person` and the agent-write gate as `refuse`.
 */
function storedGates(row: GateRow): StoredGates {
	const credentials = CREDENTIALS_MODES.find((mode) => mode === row.credentials) ?? null
	// A gate written at another revision than the row's is stale: a release without the column moved the revision.
	const agentWrite = row.agent_write_revision === row.revision ? AGENT_WRITE_GATES.find((gate) => gate === row.agent_write) ?? null : null
	return { required: row.required === 1, revision: row.revision, credentials, agentWrite }
}

export class GrantRequestRepository {
	constructor(
		private readonly db: SqlDatabase,
		private readonly writer: AuditWriter = new AuditWriter(db, 'sqlite'),
	) {}

	/** Whether a grant change at `app` waits for approval. */
	async grantsWait(app: string): Promise<boolean> {
		const row = await this.db.prepare('SELECT required FROM app_grant_approvals WHERE app = ?').bind(app).first<{ required: number }>()
		return row?.required === 1
	}

	/**
	 * Set an application environment's gates as of Control's protection `revision`: whether its grant changes wait, its
	 * `credentials` mode and its `agentWrite` gate, each null when not given (ADR-0083 §4, §8, ADR-0090 §5). An older
	 * revision than the stored one changes nothing, so a caller that lost the environment's lease cannot undo its
	 * successor's gate. A write without a mode, an older Control's, clears it, so IAM reads `person` and `refuse` rather
	 * than keep a looser one that Control no longer states. The record is written only when a gate changes.
	 */
	async setGates(app: string, gates: IamGates, revision: number, now: number, audit: AuditEventInput): Promise<StoredGates> {
		const credentials = gates.credentials ?? null
		const agentWrite = gates.agentWrite ?? null
		const current = this.db
			.prepare(`INSERT INTO app_grant_approvals (app, required, revision, updated_at) VALUES (?, 0, ?, ?)
				ON CONFLICT (app) DO UPDATE SET revision = excluded.revision, updated_at = excluded.updated_at
				WHERE app_grant_approvals.revision <= excluded.revision`)
			.bind(app, revision, now)
		const change = this.writer.changed([{
			sql: `UPDATE app_grant_approvals SET required = ?, credentials = ?, agent_write = ?
				WHERE app = ? AND revision = ?
					AND (required <> ? OR COALESCE(credentials, '') <> COALESCE(?, '') OR COALESCE(agent_write, '') <> COALESCE(?, ''))
				RETURNING app`,
			binds: [gates.required ? 1 : 0, credentials, agentWrite, app, revision, gates.required ? 1 : 0, credentials, agentWrite],
		}], audit)
		// The gate as written now holds at this revision, also when no gate changed and nothing is recorded.
		const stamp = this.db.prepare('UPDATE app_grant_approvals SET agent_write_revision = revision WHERE app = ? AND revision = ?').bind(app, revision)
		const read = this.db.prepare(`SELECT required, revision, credentials, agent_write, agent_write_revision FROM app_grant_approvals
			WHERE app = ?`).bind(app)
		const results = await this.db.batch<GateRow>([current, ...change.statements, stamp, read])
		const [stored] = results[results.length - 1]?.results ?? []
		if (stored === undefined) throw new Error('the grant gate row is missing after its upsert')
		return storedGates(stored)
	}

	/** Every application environment's mirrored `credentials` mode; null where Control has not written one yet. */
	async credentialsModes(): Promise<Map<string, CredentialsMode | null>> {
		const { results } = await this.db.prepare('SELECT app, required, revision, credentials, agent_write, agent_write_revision FROM app_grant_approvals')
			.all<
				GateRow & { app: string }
			>()
		return new Map(results.map((row) => [row.app, storedGates(row).credentials]))
	}

	/** An application environment's mirrored `agent-write` gate; `refuse` where Control has not written one (ADR-0090 §5). */
	async agentWriteGate(app: string): Promise<AgentWriteGate> {
		const row = await this.db.prepare(`SELECT required, revision, credentials, agent_write, agent_write_revision FROM app_grant_approvals
			WHERE app = ?`).bind(app).first<
			GateRow
		>()
		return (row === null ? null : storedGates(row).agentWrite) ?? 'refuse'
	}

	/**
	 * Record a requested change. Throws `RelationOnlyActionError` for actions its application now holds through a relation
	 * only; a revocation lists the actions it takes away, so nothing refuses it.
	 */
	async create(input: CreateGrantRequestInput, audit: (requestId: string) => AuditEventInput): Promise<GrantRequestRow> {
		const id = uuidv7()
		const stores = input.kind === 'revoke' ? {} : input
		const ordinary = ordinaryActionsGuard(stores)
		const [created] = await this.writer.run<GrantRequestRow>(
			[{
				sql: `INSERT INTO grant_requests (id, app, kind, principal_id, grant_id, role_key, permissions, scope_type, scope_value,
					scope_values, grant_expires_at, grant_state, requested_by, requested_at, expires_at)
				SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${ordinary.sql} RETURNING *`,
				binds: [
					id,
					input.app,
					input.kind,
					input.principalId,
					input.grantId,
					input.roleKey,
					input.permissions === null ? null : JSON.stringify(input.permissions),
					input.scopeType,
					input.scopeValues?.[0] ?? null,
					input.scopeValues !== null && input.scopeValues.length > 1 ? JSON.stringify(input.scopeValues) : null,
					input.grantExpiresAt,
					input.against === null ? null : grantState(input.against),
					input.requestedBy,
					input.requestedAt,
					input.expiresAt,
					...ordinary.binds,
				],
			}],
			audit(id),
			schemaLock(this.db, this.writer.dialect, stores),
		)
		if (created === undefined) throw await relationOnlyRefusal(this.db, stores) ?? new Error('a grant request insert returned no row')
		return created
	}

	async get(id: string): Promise<GrantRequestRow | null> {
		return await this.db.prepare('SELECT * FROM grant_requests WHERE id = ?').bind(id).first<GrantRequestRow>()
	}

	/** Every request still open at `now`, the oldest first, with the labels of the people it names. */
	async listOpen(now: number): Promise<LabelledGrantRequestRow[]> {
		const { results } = await this.db
			.prepare(`SELECT r.*, holder.label AS principal_label, requester.label AS requested_by_label
				FROM grant_requests r
				LEFT JOIN principals holder ON holder.id = r.principal_id
				LEFT JOIN principals requester ON requester.id = r.requested_by
				WHERE r.status = 'pending' AND r.expires_at > ? ORDER BY r.requested_at, r.id`)
			.bind(now)
			.all<LabelledGrantRequestRow>()
		return results
	}

	/** Reject an open request; null when it was decided or lapsed meanwhile. */
	async reject(id: string, decidedBy: string, now: number, audit: AuditEventInput): Promise<GrantRequestRow | null> {
		const [rejected] = await this.writer.run<GrantRequestRow>([{
			sql: `UPDATE grant_requests SET status = 'rejected', decision_id = ?, decided_by = ?, decided_at = ?
				WHERE id = ? AND status = 'pending' AND expires_at > ? RETURNING *`,
			binds: [uuidv7(), decidedBy, now, id, now],
		}], audit)
		return rejected ?? null
	}
}
