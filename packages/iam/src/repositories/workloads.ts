import { parseJsonStringArray, type WorkloadKind } from '@fabrika/auth-core'
import { type SqlDatabase, type SqlStatement, uuidv7 } from '@fabrika/platform'
import { auditEventAboutStatement, type AuditEventInput, type SqlChange } from './audit'
import type { CredentialRow } from './credentials'
import type { PrincipalRow } from './principals'
import { unixNow } from './sql'

/** A workload's identity (the `workload_principals` table). */
export interface WorkloadPrincipalRow {
	principal_id: string
	app: string
	kind: WorkloadKind
	name: string
}

/**
 * One workload a schema reconcile declared (the `app_workloads` table). `actions` is a JSON array of exact actions;
 * `issues` the link mount a job may issue links of, or null; `finishes_sign_outs` 1 for a job that finishes sign-outs,
 * `member_changes` 1 for the job that hears of the app's people.
 */
export interface AppWorkloadRow {
	app: string
	kind: WorkloadKind
	name: string
	actions: string
	issues: string | null
	finishes_sign_outs: number
	member_changes: number
}

/** What the app's schema declares for one workload now. */
export interface WorkloadDeclaration {
	actions: string[]
	issues: string | null
	/** The job asks again for the sign-outs IAM did not answer (ADR-0104 §6). */
	finishesSignOuts: boolean
	memberChanges: boolean
}

/** A workload's principal is a `service` row under this external id, which the (type, external_id) index keeps unique. */
function workloadExternalId(app: string, kind: WorkloadKind, name: string): string {
	return `workload:${app}:${kind}:${name}`
}

/**
 * Workload principals and their declared actions (ADR-0022 "Principal kinds"). Issuing a key creates the principal;
 * the schema reconcile declares what it may do (`AppSchemaRepository.reconcileAppSchema` writes `app_workloads`).
 */
export class WorkloadRepository {
	constructor(protected readonly db: SqlDatabase) {}

	/**
	 * Issue one key of a workload in ONE transaction: the principal and its identity on first use, the next number of the
	 * workload's issuance order, the key under it, the revocation of the keys `revokedByIssuance` describes, and `audit` about the
	 * principal. The number comes from a counter the transaction increments, so two issuances of one workload take one
	 * after the other (the counter row's lock on Postgres) and no clock orders them. The principal is addressed by its
	 * external id throughout, and both identity inserts do nothing on a conflict, so two concurrent first issuances end
	 * with one principal that holds both keys' history. Answers the principal's id.
	 */
	async issueKey(
		input: {
			app: string
			kind: WorkloadKind
			name: string
			credentialId: string
			tokenHash: string
			issuedBy: string
			expiresAt: number
			keep: string | null
		},
		audit: AuditEventInput,
	): Promise<string> {
		const externalId = workloadExternalId(input.app, input.kind, input.name)
		const label = `${input.kind}:${input.name}`
		const now = unixNow()
		const principal = { sql: `SELECT id FROM principals WHERE type = 'service' AND external_id = ?`, binds: [externalId] }
		// The kept key's number: NULL when there is no `keep`, or when it is no key of this workload.
		const kept = {
			sql: `SELECT COALESCE(workload_seq, 0) FROM credentials WHERE id = ? AND principal_id = (${principal.sql})`,
			binds: [input.keep ?? '', ...principal.binds],
		}
		const statements: SqlStatement[] = [
			...this.identityStatements(input.app, input.kind, input.name, externalId, label, now),
			this.db.prepare(`UPDATE workload_principals SET key_seq = key_seq + 1 WHERE principal_id = (${principal.sql})`).bind(...principal.binds),
			this.db
				.prepare(`INSERT INTO credentials (id, token_hash, label, principal_id, app, issued_by, expires_at, created_at, workload_seq, workload_parent_seq)
					SELECT ?, ?, p.label, p.id, ?, ?, ?, ?, w.key_seq, (${kept.sql})
					FROM principals p JOIN workload_principals w ON w.principal_id = p.id WHERE p.type = 'service' AND p.external_id = ?`)
				.bind(input.credentialId, input.tokenHash, input.app, input.issuedBy, input.expiresAt, now, ...kept.binds, externalId),
			// Without a known `keep` the comparisons are NULL, and nothing is revoked.
			this.db
				.prepare(`UPDATE credentials SET revoked_at = ? WHERE principal_id = (${principal.sql}) AND revoked_at IS NULL AND id <> ? AND id <> ?
					AND (COALESCE(workload_seq, 0) < (${kept.sql}) OR workload_parent_seq < (${kept.sql}))`)
				.bind(now, ...principal.binds, input.keep ?? '', input.credentialId, ...kept.binds, ...kept.binds),
			auditEventAboutStatement(this.db, audit, principal),
		]
		await this.db.batch(statements)
		const principalId = await this.findPrincipalId(input.app, input.kind, input.name)
		if (principalId === null) throw new Error('a workload principal vanished after its key was issued')
		return principalId
	}

	/**
	 * Revoke the live keys of a workload's principal, as a change an audited revocation records: every one, or with
	 * `through`, only those numbered at most as `through` is. A late call that names the key of a record it dropped then
	 * cannot revoke a key issued for the record created again since. A `through` that is no key of the principal revokes
	 * nothing.
	 */
	revokeKeysChange(principalId: string, through: string | null): SqlChange {
		if (through === null) {
			return { sql: 'UPDATE credentials SET revoked_at = ? WHERE principal_id = ? AND revoked_at IS NULL RETURNING id', binds: [unixNow(), principalId] }
		}
		return {
			sql: `UPDATE credentials SET revoked_at = ? WHERE principal_id = ? AND revoked_at IS NULL
				AND COALESCE(workload_seq, 0) <= (SELECT COALESCE(workload_seq, 0) FROM credentials WHERE id = ? AND principal_id = ?) RETURNING id`,
			binds: [unixNow(), principalId, through, principalId],
		}
	}

	/** The workload's principal, or null when no key was ever issued for it. */
	async findPrincipal(app: string, kind: WorkloadKind, name: string): Promise<PrincipalRow | null> {
		return this.db
			.prepare(`SELECT p.* FROM principals p JOIN workload_principals w ON w.principal_id = p.id
				WHERE w.app = ? AND w.kind = ? AND w.name = ?`)
			.bind(app, kind, name)
			.first<PrincipalRow>()
	}

	private identityStatements(app: string, kind: WorkloadKind, name: string, externalId: string, label: string, now: number): SqlStatement[] {
		return [
			this.db
				.prepare(`INSERT INTO principals (id, type, external_id, email, label, activated_at, created_at)
					VALUES (?, 'service', ?, NULL, ?, ?, ?) ON CONFLICT DO NOTHING`)
				.bind(uuidv7(), externalId, label, now, now),
			this.db
				.prepare(`INSERT INTO workload_principals (principal_id, app, kind, name)
					SELECT id, ?, ?, ? FROM principals WHERE type = 'service' AND external_id = ?
					ON CONFLICT DO NOTHING`)
				.bind(app, kind, name, externalId),
		]
	}

	/** The workload's principal id, or null when no key was ever issued for it. */
	async findPrincipalId(app: string, kind: WorkloadKind, name: string): Promise<string | null> {
		const row = await this.db
			.prepare('SELECT principal_id FROM workload_principals WHERE app = ? AND kind = ? AND name = ?')
			.bind(app, kind, name)
			.first<{ principal_id: string }>()
		return row?.principal_id ?? null
	}

	async getByPrincipal(principalId: string): Promise<WorkloadPrincipalRow | null> {
		return this.db.prepare('SELECT * FROM workload_principals WHERE principal_id = ?').bind(principalId).first<WorkloadPrincipalRow>()
	}

	/** The workload's declaration, or null when the app's schema declares no such workload. */
	async declaration(app: string, kind: WorkloadKind, name: string): Promise<WorkloadDeclaration | null> {
		return declarationOf(
			await this.db.prepare('SELECT * FROM app_workloads WHERE app = ? AND kind = ? AND name = ?').bind(app, kind, name).first<AppWorkloadRow>(),
		)
	}

	/** Whether a job of the app finishes sign-outs, so the app's procedures may start them (ADR-0104 §6). */
	async finishesSignOuts(app: string): Promise<boolean> {
		return (await this.db
			.prepare(`SELECT app FROM app_workloads WHERE app = ? AND kind = 'job' AND finishes_sign_outs = 1 LIMIT 1`)
			.bind(app)
			.first<{ app: string }>()) !== null
	}
}

/** What `WorkloadRepository.declaration` answers from the workload's `app_workloads` row. */
export function declarationOf(row: AppWorkloadRow | null): WorkloadDeclaration | null {
	return row === null ? null : {
		actions: parseJsonStringArray(row.actions),
		issues: row.issues,
		finishesSignOuts: row.finishes_sign_outs === 1,
		memberChanges: row.member_changes === 1,
	}
}

/**
 * Of a workload's keys, the live ones an issuance keeping `keep` revokes (`WorkloadRepository.issueKey`): those numbered
 * below the kept key, and those issued on top of a key numbered below it. Neither is recorded by Control now nor can be
 * later: a recorded key is replaced only by one issued on top of it, under a higher number. A key issued on top of the
 * kept one is a contender another issuer may still record, and stays. Without a kept key of the workload, none.
 */
export function revokedByIssuance(keys: readonly CredentialRow[], keep: string | null): CredentialRow[] {
	const kept = keys.find((row) => row.id === keep) ?? null
	if (kept === null) return []
	const below = kept.workload_seq ?? 0
	return keys.filter((row) =>
		row.revoked_at === null && row.id !== kept.id
		&& ((row.workload_seq ?? 0) < below || (row.workload_parent_seq !== null && row.workload_parent_seq < below))
	)
}
