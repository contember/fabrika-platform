import type { PrincipalType } from '@fabrika/auth-core'
import { ID_SET, idSet, type SqlDatabase, type SqlQueryResult, type SqlStatement, uuidv7 } from '@fabrika/platform'
import { z } from 'zod'
import { type AuditEventInput, AuditWriter, type SqlChange, type SqlDialect } from './audit'
import type { GrantRequestRow } from './grant-requests'
import { ordinaryActionsGuard, ordinaryActionsStatements, RefusedWriteError, relationOnlyRefusal, schemaLock } from './ordinary-actions'
import { boundKey, queryStatement, type SqlQuery, unixNow } from './sql'

/** A grant written for a workload principal: its authority is its declared actions, never a grant. */
export class WorkloadGrantError extends Error {
	override readonly name = 'WorkloadGrantError'
	constructor() {
		super('a workload principal holds no grant')
	}
}

/** A grant an external principal may not hold: its authority is only roles its application declares external. */
export class ExternalGrantError extends RefusedWriteError {
	override readonly name = 'ExternalGrantError'
	constructor() {
		super('an external principal holds only a role its application declares external')
	}
}

/**
 * The condition every grant write carries (ADR-0051): the principal is internal, or the grant names a role of its app
 * declared external. Binds the principal id, the app and the role key; a null app or role key never matches a role, so
 * an inline, cross-app or built-in grant is refused for an external principal.
 *
 * On Postgres the role row is read `FOR SHARE`, and held to the end of the write's transaction. A reconcile deletes and
 * rewrites every role row of the app, so it waits for a grant write already holding the row, and its batch guard then
 * sees the committed grant; a grant write that comes second waits for the reconcile, and the lock's re-check of the
 * latest row version (the old row is gone) makes it write nothing. SQLite and D1 run one writer at a time.
 */
export function eligibleGrantSql(dialect: SqlDialect): string {
	const lock = dialect === 'postgres' ? ' FOR SHARE' : ''
	return `(NOT EXISTS (SELECT 1 FROM principals ep WHERE ep.id = ? AND ep.affiliation = 'external')
	OR EXISTS (SELECT 1 FROM roles er WHERE er.app = ? AND er.role_key = ? AND er.external = 1${lock}))`
}

/**
 * The first statement of every transaction that removes a grant of a principal: it moves the principal's grant revision
 * on and, on Postgres, takes the principal row first, as every writer of a principal's rows starts. An acceptance
 * writes only while its inviter's revision is the one read before its check of the inviter's live permissions
 * (`InviterCheck`), so a removal of any of its grants between the check and the write is seen.
 */
export function grantRemovalStatement(db: SqlDatabase, target: { principalId: string } | { grantId: string }): SqlStatement {
	return 'principalId' in target
		? db.prepare('UPDATE principals SET grant_revision = grant_revision + 1 WHERE id = ?').bind(target.principalId)
		: db.prepare('UPDATE principals SET grant_revision = grant_revision + 1 WHERE id = (SELECT principal_id FROM grants WHERE id = ?)')
			.bind(target.grantId)
}

/** The order in which a transaction that locks the rows of several principals takes them, so two of them never wait for each other. */
export const byPrincipal = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

/** The read behind `GrantRepository.getActiveGrantsForApp`, for the principal `principal` yields at `now`. */
export function activeGrantsQuery(principal: SqlQuery, app: string, includeCrossApp: boolean, now: number): SqlQuery {
	const everywhere = activeGrantsEverywhereQuery(principal, now)
	return {
		sql: `${everywhere.sql} AND ${includeCrossApp ? '(app = ? OR app IS NULL)' : 'app = ?'}`,
		binds: [...everywhere.binds, app],
	}
}

/** `activeGrantsQuery` at every application at once; `grantsAt` picks the rows that count at one. */
export function activeGrantsEverywhereQuery(principal: SqlQuery, now: number): SqlQuery {
	// A workload principal resolves no grant on any path: its authority is its declared actions (ADR-0022).
	return {
		sql: `SELECT * FROM grants
			WHERE principal_id = (${principal.sql})
				AND (expires_at IS NULL OR expires_at > ?)
				AND NOT EXISTS (SELECT 1 FROM workload_principals w WHERE w.principal_id = grants.principal_id)`,
		binds: [...principal.binds, now],
	}
}

/** The rows of `activeGrantsEverywhereQuery` that `activeGrantsQuery` answers at `app`. */
export function grantsAt(rows: readonly GrantRow[], app: string, includeCrossApp: boolean): GrantRow[] {
	return rows.filter((row) => row.app === app || (includeCrossApp && row.app === null))
}

export function eligibleGrantBinds(input: { principalId: string; app?: string | null; roleKey?: string | null }): (string | null)[] {
	return [input.principalId, input.app ?? null, input.roleKey ?? null]
}

/**
 * What authorized a delegated grant change (ADR-0022 rule 6), read BEFORE its check: the administrator's grant revision
 * (`principals.grant_revision`) and the app's schema revision (`AppSchemaRepository.getSchemaRevision`). The change
 * writes only while the administrator is enabled and both are unchanged, so the grants and declarations the check read
 * are the ones in force at the write.
 */
export interface DelegatedAuthority {
	readonly administratorId: string
	readonly app: string
	readonly grantRevision: number
	readonly schemaRevision: number
}

export interface GrantRow {
	id: string
	principal_id: string
	/** Registered app id this grant applies to; NULL = all apps (cross-app). */
	app: string | null
	/** Named role/policy key; XOR `permissions`. Exactly one is non-null. */
	role_key: string | null
	/** Inline action-pattern set (JSON array); XOR `role_key`. Exactly one is non-null. */
	permissions: string | null
	/** Scope dimension; NULL = global (both scope columns rise/fall together). */
	scope_type: string | null
	/** Opaque, app-owned scope value; NULL = global. */
	scope_value: string | null
	/** The grant this row is one value of, shared by every row of a grant of several values; NULL = a grant of one (ADR-0085). */
	scope_set: string | null
	granted_by: string | null
	expires_at: number | null
	created_at: number
}

/** A grant as the console lists it. */
export interface ListedGrantRow extends GrantRow {
	/** The label of `granted_by`; null when nobody is named. */
	granted_by_label: string | null
	/** 1 when `app` has a role row under `role_key`. A built-in role has none. */
	role_declared: 0 | 1
}

/** A grant at an application with its holder (`listGrantsAtApp`). */
export interface AppGrantRow extends GrantRow {
	principal_type: PrincipalType
	principal_label: string
	principal_disabled_at: number | null
}

export interface CreateGrantInput {
	principalId: string
	app?: string | null
	roleKey?: string | null
	permissions?: string[] | null
	scopeType?: string | null
	scopeValue?: string | null
	/** The grant id every row of a grant of several values shares (ADR-0085); null or omitted for a grant of one. */
	scopeSet?: string | null
	grantedBy?: string | null
	expiresAt?: number | null
	/** When the grant was first written; an edit keeps it. Omitted = now. */
	createdAt?: number
}

/** A grant of one or more values of one dimension, or a global one (`scopeType` and `scopeValues` null). */
export interface CreateGrantSetInput extends Omit<CreateGrantInput, 'scopeValue' | 'scopeSet'> {
	scopeValues: readonly string[] | null
}

/** The rows of one grant (ADR-0085) and its principal's grant revision, read by one statement. */
export interface GrantSetRead {
	readonly rows: [GrantRow, ...GrantRow[]]
	readonly grantRevision: number
}

export class GrantRepository {
	constructor(
		protected readonly db: SqlDatabase,
		protected readonly writer: AuditWriter = new AuditWriter(db, 'sqlite'),
	) {}

	/** Active (non-expired) grants for a principal, ALL apps (admin/effective view). */
	async getActiveGrants(principalId: string): Promise<GrantRow[]> {
		const { results } = await this.db
			.prepare(`SELECT * FROM grants
				WHERE principal_id = ? AND (expires_at IS NULL OR expires_at > ?)`)
			.bind(principalId, unixNow())
			.all<GrantRow>()
		return results
	}

	/**
	 * Active grants that apply to the calling `app` — the authz path. A grant counts when its `app`
	 * equals the verified calling app, and a cross-app (NULL) grant counts only when `includeCrossApp`
	 * says so: `resolvePermissionsAt` decides that, and it is true for platform audiences only.
	 */
	async getActiveGrantsForApp(principalId: string, app: string, options: { includeCrossApp: boolean }): Promise<GrantRow[]> {
		const { results } = await queryStatement(this.db, activeGrantsQuery(boundKey(principalId), app, options.includeCrossApp, unixNow()))
			.all<GrantRow>()
		return results
	}

	/** Grants of `roleKey` at `app` held by an external principal. */
	async listExternalHoldersOfRole(app: string, roleKey: string): Promise<GrantRow[]> {
		const { results } = await this.db
			.prepare(`SELECT g.* FROM grants g JOIN principals p ON p.id = g.principal_id
				WHERE g.app = ? AND g.role_key = ? AND p.affiliation = 'external'
				ORDER BY g.id`)
			.bind(app, roleKey)
			.all<GrantRow>()
		return results
	}

	/** Grants of `roleKey` at `app` that are not in a value of `scopeType` — global ones included. */
	async listRoleGrantsOutsideScope(app: string, roleKey: string, scopeType: string): Promise<GrantRow[]> {
		const { results } = await this.db
			.prepare(`SELECT * FROM grants
				WHERE app = ? AND role_key = ? AND (scope_type IS NULL OR scope_type <> ?)
				ORDER BY id`)
			.bind(app, roleKey, scopeType)
			.all<GrantRow>()
		return results
	}

	/** All grants for a principal (admin view, incl. expired). */
	async listGrants(principalId: string): Promise<GrantRow[]> {
		const { results } = await this.db
			.prepare('SELECT * FROM grants WHERE principal_id = ? ORDER BY created_at DESC, id DESC')
			.bind(principalId)
			.all<GrantRow>()
		return results
	}

	/**
	 * All grants for a PAGE of principals, in one statement — the api-keys list used to run one query
	 * per row over an unbounded roster (SEC-22). The page is bounded, so the `IN` list is too. Each row says who granted
	 * it and whether its role is declared, which would otherwise cost a read per author and per application.
	 */
	async listGrantsFor(principalIds: readonly string[]): Promise<ListedGrantRow[]> {
		if (principalIds.length === 0) {
			return []
		}
		const { results } = await this.db
			.prepare(`SELECT g.*, author.label AS granted_by_label,
					CASE WHEN EXISTS (SELECT 1 FROM roles r WHERE r.app = g.app AND r.role_key = g.role_key) THEN 1 ELSE 0 END AS role_declared
				FROM grants g LEFT JOIN principals author ON author.id = g.granted_by
				WHERE g.principal_id IN (${ID_SET}) ORDER BY g.created_at DESC, g.id DESC`)
			.bind(idSet(principalIds))
			.all<ListedGrantRow>()
		return results
	}

	/** The first `limit` grant rows at an application, each with its holder, the rows of one grant together. */
	async listGrantsAtApp(app: string, limit: number): Promise<AppGrantRow[]> {
		const { results } = await this.db
			.prepare(`SELECT g.*, p.type AS principal_type, p.label AS principal_label, p.disabled_at AS principal_disabled_at
				FROM grants g JOIN principals p ON p.id = g.principal_id
				WHERE g.app = ? ORDER BY COALESCE(g.scope_set, g.id), g.id LIMIT ?`)
			.bind(app, limit)
			.all<AppGrantRow>()
		return results
	}

	async getGrantById(id: string): Promise<GrantRow | null> {
		return this.db.prepare('SELECT * FROM grants WHERE id = ?').bind(id).first<GrantRow>()
	}

	/**
	 * Every row of the grant `grantId` belongs to (ADR-0085), whichever of its rows the id names, with the principal's
	 * grant revision read in the same statement, so a removal after this read moves the revision `replaceGrantSet` checks.
	 */
	async getGrantSet(grantId: string): Promise<GrantSetRead | null> {
		const { results } = await this.db
			.prepare(`SELECT g.*, p.grant_revision AS principal_grant_revision
				FROM (SELECT COALESCE(scope_set, id) AS grant_id FROM grants WHERE id = ?) named
				JOIN grants g ON g.id = named.grant_id OR g.scope_set = named.grant_id
				JOIN principals p ON p.id = g.principal_id
				ORDER BY g.scope_value, g.id`)
			.bind(grantId)
			.all<GrantRow & { principal_grant_revision: number }>()
		const rows = results.map(({ principal_grant_revision: _revision, ...row }) => row)
		const [first, ...rest] = rows
		const revision = results[0]?.principal_grant_revision
		return first === undefined || revision === undefined ? null : { rows: [first, ...rest], grantRevision: Number(revision) }
	}

	/**
	 * Create a grant. EITHER `roleKey` (named role/policy) OR `permissions` (an inline
	 * action-pattern set, JSON-encoded here) — the caller MUST supply exactly one; the
	 * DB CHECK rejects both/neither. `scopeType`/`scopeValue` are both-or-neither (both
	 * null = global). The handler validates which is set; this layer just persists it.
	 * `audit` is the change's record, written in the same batch. Throws a `RefusedWriteError`, writing
	 * nothing, for a grant the principal may not hold (ADR-0051) and for actions its application holds through a relation only.
	 */
	async createGrant(input: CreateGrantInput, audit?: (grantId: string) => AuditEventInput): Promise<GrantRow> {
		await this.refuseWorkload(input.principalId)
		const id = uuidv7()
		const [created] = await this.writer.run<GrantRow>([this.grantChange(id, input, '')], audit?.(id), schemaLock(this.db, this.writer.dialect, input))
		if (created === undefined) {
			// The insert carries both conditions, so the only way it writes nothing is a refused grant.
			throw await this.refusal(input) ?? new Error('a grant insert wrote nothing')
		}
		return created
	}

	/**
	 * Create a grant of several values of one dimension: one row per value, sharing `scope_set` (ADR-0085), all written or
	 * none, with ONE record. A duplicate role grant fails the unique index and throws, rolling the batch back. Throws as
	 * `createGrant` does, writing nothing, for a refused grant.
	 */
	async createGrantSet(input: CreateGrantSetInput, audit: (grantId: string) => AuditEventInput): Promise<GrantRow[]> {
		await this.refuseWorkload(input.principalId)
		const id = uuidv7()
		const change = this.writer.changed(this.grantSetChanges(id, input), audit(id))
		await this.db.batch([...schemaLock(this.db, this.writer.dialect, input), ...change.statements])
		const written = await this.getGrantSet(id)
		if (written === null) {
			// Every insert carries the same conditions for each value.
			throw await this.refusal(input) ?? new Error('a grant insert wrote nothing')
		}
		return written.rows
	}

	/**
	 * The INSERTs of a grant's rows with a caller-generated grant id, for a `commit` that also writes its principal and
	 * record, and that names the inline actions, so it writes all of them or none.
	 */
	grantSetStatements(id: string, input: CreateGrantSetInput): SqlStatement[] {
		return this.grantSetChanges(id, input).map((change) => this.db.prepare(change.sql).bind(...change.binds))
	}

	/**
	 * One row per value; the first keeps the grant id, so a grant's id stays what it was through an edit. A grant of one
	 * value, and a global one, is one row without `scope_set`, as every grant before ADR-0085.
	 */
	private grantSetChanges(id: string, input: CreateGrantSetInput, guard?: { sql: string; binds: (string | number)[] }): SqlChange[] {
		const { scopeValues, ...grant } = input
		if (scopeValues === null || scopeValues.length <= 1) {
			return [this.grantChange(id, { ...grant, scopeValue: scopeValues?.[0] ?? null }, '', guard)]
		}
		return scopeValues.map((scopeValue, index) => this.grantChange(index === 0 ? id : uuidv7(), { ...grant, scopeValue, scopeSet: id }, '', guard))
	}

	/**
	 * Replace the rows of the grant `read` names with `input`, keeping its id, in one transaction with ONE record: null
	 * when the principal's grants changed since the read (its grant revision moved). Moves the revision first, because an
	 * edit can remove authority. A duplicate role grant fails the unique index and throws; a refused grant throws a
	 * `RefusedWriteError`; both roll the batch back.
	 */
	async replaceGrantSet(read: GrantSetRead, input: CreateGrantSetInput, audit: AuditEventInput): Promise<GrantRow[] | null> {
		const [first] = read.rows
		await this.refuseWorkload(first.principal_id)
		const id = first.scope_set ?? first.id
		// The revision statement moved it by one, so an unchanged principal reads exactly one more than the read.
		const guard = {
			sql: '(SELECT grant_revision FROM principals WHERE id = ?) = ?',
			binds: [first.principal_id, read.grantRevision + 1],
		}
		const removal = this.db
			.prepare(`DELETE FROM grants WHERE (id = ? OR scope_set = ?) AND ${guard.sql}`)
			.bind(id, id, ...guard.binds)
		const insert = this.writer.changed(this.grantSetChanges(id, input, guard), audit)
		// The old rows are gone and no new one was written: only a refused grant does that, so roll back.
		const rollback = this.db
			.prepare(`INSERT INTO contract_apps (app, created_at) SELECT ?, NULL
				WHERE ${guard.sql} AND NOT EXISTS (SELECT 1 FROM grants WHERE id = ? OR scope_set = ?)`)
			.bind(`grant-set:${id}`, ...guard.binds, id, id)
		const leading = [
			grantRemovalStatement(this.db, { principalId: first.principal_id }),
			removal,
			...schemaLock(this.db, this.writer.dialect, input),
		]
		let results: SqlQueryResult<GrantRow>[]
		try {
			results = await this.db.batch<GrantRow>([...leading, ...insert.statements, rollback])
		} catch (cause) {
			throw await this.refusal({ ...input, principalId: first.principal_id }) ?? cause
		}
		if (insert.rows(results, leading.length).length === 0) return null
		return (await this.getGrantSet(id))?.rows ?? null
	}

	/** Delete every row of the grant `grantId` names (ADR-0085), after its principal's revision, with ONE record. */
	async deleteGrantSet(grantId: string, principalId: string, audit: AuditEventInput): Promise<boolean> {
		const removal = this.writer.changed(
			[{ sql: 'DELETE FROM grants WHERE (id = ? OR scope_set = ?) AND principal_id = ? RETURNING id', binds: [grantId, grantId, principalId] }],
			audit,
		)
		const results = await this.db.batch([grantRemovalStatement(this.db, { principalId }), ...removal.statements])
		return removal.rows(results, 1).length > 0
	}

	/** Whether `principalId` may hold this grant: it is internal, or the role is one its app declares external. */
	async isEligibleGrant(input: { principalId: string; app?: string | null; roleKey?: string | null }): Promise<boolean> {
		return (await this.db.prepare(`SELECT 1 AS eligible WHERE ${eligibleGrantSql('sqlite')}`).bind(...eligibleGrantBinds(input)).first()) !== null
	}

	/** Which condition of `grantChange` refuses `input` as things stand; null when none does. */
	private async refusal(input: Pick<CreateGrantInput, 'principalId' | 'app' | 'roleKey' | 'permissions'>): Promise<RefusedWriteError | null> {
		return await this.isEligibleGrant(input) ? await relationOnlyRefusal(this.db, input) : new ExternalGrantError()
	}

	/** Whether `principalId` is a job's, a webhook's or a connector's principal, which holds no grant. */
	async isWorkloadPrincipal(principalId: string): Promise<boolean> {
		return (await this.db.prepare('SELECT principal_id FROM workload_principals WHERE principal_id = ?').bind(principalId).first()) !== null
	}

	/** A principal is a workload from the batch that creates it, so this check cannot race a later change. */
	private async refuseWorkload(principalId: string): Promise<void> {
		if (await this.isWorkloadPrincipal(principalId)) {
			throw new WorkloadGrantError()
		}
	}

	/**
	 * Create a ROLE grant, or answer null when the principal already holds it. The conflict target is
	 * the one unique index this grant falls under (`idx_grants_uq_scoped` / `idx_grants_uq_global`), so
	 * the statement itself decides on both engines and any other failure still throws. A grant the
	 * principal may not hold writes nothing and throws `ExternalGrantError` (ADR-0051).
	 */
	async createRoleGrantUnlessHeld(
		input: CreateGrantInput & { roleKey: string; permissions?: null },
		audit?: (grantId: string) => AuditEventInput,
	): Promise<GrantRow | null> {
		await this.refuseWorkload(input.principalId)
		const target = input.scopeValue == null
			? `(principal_id, role_key, COALESCE(app, '*')) WHERE role_key IS NOT NULL AND scope_value IS NULL`
			: `(principal_id, role_key, scope_type, scope_value, COALESCE(app, '*')) WHERE role_key IS NOT NULL AND scope_value IS NOT NULL`
		const id = uuidv7()
		const [created] = await this.writer.run<GrantRow>([this.grantChange(id, input, `ON CONFLICT ${target} DO NOTHING`)], audit?.(id))
		if (created === undefined && !(await this.isEligibleGrant(input))) {
			throw new ExternalGrantError()
		}
		return created ?? null
	}

	/**
	 * `createRoleGrantUnlessHeld` of a global role under a delegated `authority`, renewing an expired one in place with the
	 * new expiry: null when the principal holds it unexpired or the authority changed since its check
	 * (`delegatedAuthorityHolds` tells them apart). Throws `ExternalGrantError` for a grant the principal may not hold.
	 */
	async createDelegatedRoleGrant(
		input: { principalId: string; roleKey: string; grantedBy: string; expiresAt?: number | null },
		authority: DelegatedAuthority,
		audit: (grantId: string) => AuditEventInput,
	): Promise<GrantRow | null> {
		await this.refuseWorkload(input.principalId)
		const guard = this.delegatedGuard(authority, 0)
		const now = unixNow()
		// A renewal keeps the expired row's id, so its record names the row it changed.
		const expired = await this.db
			.prepare(`SELECT id FROM grants WHERE principal_id = ? AND role_key = ? AND app = ? AND scope_value IS NULL
				AND expires_at IS NOT NULL AND expires_at <= ?`)
			.bind(input.principalId, input.roleKey, authority.app, now)
			.first<{ id: string }>()
		const id = expired?.id ?? uuidv7()
		const grant = { ...input, app: authority.app }
		const conflict = `ON CONFLICT (principal_id, role_key, COALESCE(app, '*')) WHERE role_key IS NOT NULL AND scope_value IS NULL
			DO UPDATE SET expires_at = excluded.expires_at, granted_by = excluded.granted_by, created_at = excluded.created_at
			WHERE grants.expires_at IS NOT NULL AND grants.expires_at <= ?`
		const insert = this.grantChange(id, grant, conflict, guard)
		const change = this.writer.changed([{ sql: insert.sql, binds: [...insert.binds, now] }], audit(id))
		const locks = [...this.administratorLock(authority), ...this.revisionLock(authority)]
		const [created] = change.rows<GrantRow>(await this.db.batch([...locks, ...change.statements]), locks.length)
		if (created === undefined && !(await this.isEligibleGrant(grant))) {
			throw new ExternalGrantError()
		}
		return created ?? null
	}

	/**
	 * Delete a grant under a delegated `authority`, after its principal's revision (`grantRemovalStatement`); false when
	 * it is gone or the authority changed since its check. A removal of the administrator's own grant moves the revision
	 * the guard reads, so the guard expects it one higher.
	 */
	async deleteDelegatedGrant(grant: Pick<GrantRow, 'id' | 'principal_id'>, authority: DelegatedAuthority, audit: AuditEventInput): Promise<boolean> {
		const guard = this.delegatedGuard(authority, grant.principal_id === authority.administratorId ? 1 : 0)
		const removal = this.writer.changed(
			[{ sql: `DELETE FROM grants WHERE id = ? AND ${guard.sql} RETURNING id`, binds: [grant.id, ...guard.binds] }],
			audit,
		)
		const locks = this.delegatedRemovalLocks(grant.principal_id, authority)
		return removal.rows(await this.db.batch([...locks, ...removal.statements]), locks.length).length > 0
	}

	/**
	 * Turn the global role grant `held` into one of `change.roleKey` under a delegated `authority`, with ONE record: one
	 * UPDATE of the row, so the person holds the old role or the new one at every moment, never neither and never both. It
	 * keeps the grant's id, author and creation, as an edit does (`replaceGrantSet`), and moves the principal's revision,
	 * because it takes a role away. An expired grant of the new role gives way. Null when the grant is no longer as read,
	 * the new role is held unexpired, or the authority changed since its check (`delegatedAuthorityHolds`). Throws
	 * `ExternalGrantError` for a role the principal may not hold.
	 */
	async changeDelegatedRole(
		held: Pick<GrantRow, 'id' | 'principal_id' | 'role_key'>,
		change: { readonly roleKey: string; readonly expiresAt: number | null },
		authority: DelegatedAuthority,
		audit: AuditEventInput,
	): Promise<GrantRow | null> {
		await this.refuseWorkload(held.principal_id)
		const grant = { principalId: held.principal_id, app: authority.app, roleKey: change.roleKey }
		const guard = this.delegatedGuard(authority, held.principal_id === authority.administratorId ? 1 : 0)
		const now = unixNow()
		const asRead = {
			sql: `id = ? AND principal_id = ? AND app = ? AND role_key = ? AND scope_value IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
			binds: [held.id, held.principal_id, authority.app, held.role_key, now],
		}
		// The unique index counts an expired grant of the new role too; it goes only when the change can land.
		const lapsed = this.db
			.prepare(`DELETE FROM grants WHERE principal_id = ? AND app = ? AND role_key = ? AND scope_value IS NULL
				AND expires_at IS NOT NULL AND expires_at <= ?
				AND ${guard.sql} AND EXISTS (SELECT 1 FROM grants WHERE ${asRead.sql})`)
			.bind(held.principal_id, authority.app, change.roleKey, now, ...guard.binds, ...asRead.binds)
		const update = this.writer.changed([{
			sql: `UPDATE grants SET role_key = ?, expires_at = ? WHERE ${asRead.sql}
				AND NOT EXISTS (SELECT 1 FROM grants other WHERE other.principal_id = ? AND other.app = ? AND other.role_key = ? AND other.scope_value IS NULL)
				AND ${eligibleGrantSql(this.writer.dialect)} AND ${guard.sql} RETURNING *`,
			binds: [
				change.roleKey,
				change.expiresAt,
				...asRead.binds,
				held.principal_id,
				authority.app,
				change.roleKey,
				...eligibleGrantBinds(grant),
				...guard.binds,
			],
		}], audit)
		const leading = [...this.delegatedRemovalLocks(held.principal_id, authority), lapsed]
		const [changed] = update.rows<GrantRow>(await this.db.batch([...leading, ...update.statements]), leading.length)
		if (changed === undefined && !(await this.isEligibleGrant(grant))) {
			throw new ExternalGrantError()
		}
		return changed ?? null
	}

	/** The principal rows a delegated removal takes first, the holder's by its revision's increment, then the app's revision. */
	private delegatedRemovalLocks(principalId: string, authority: DelegatedAuthority): SqlStatement[] {
		const removed = grantRemovalStatement(this.db, { principalId })
		const principals = principalId === authority.administratorId
			? [removed]
			: byPrincipal(principalId, authority.administratorId) < 0
			? [removed, ...this.administratorLock(authority)]
			: [...this.administratorLock(authority), removed]
		return [...principals, ...this.revisionLock(authority)]
	}

	/** Whether `authority` still holds: the administrator enabled and both revisions the ones its check read. */
	async delegatedAuthorityHolds(authority: DelegatedAuthority): Promise<boolean> {
		const guard = this.delegatedGuard(authority, 0)
		return (await this.db.prepare(`SELECT 1 AS holds WHERE ${guard.sql}`).bind(...guard.binds).first()) !== null
	}

	/**
	 * On Postgres a delegated change takes the principal rows first, as every writer of a principal's rows starts: the
	 * administrator's `FOR SHARE` (a disable or a grant removal waits, or the change reads the committed one), and a
	 * removed grant's principal by its revision's increment, which takes the administrator's own row when the grant is
	 * theirs, the two in the order `byPrincipal`. Then the app's revision row `FOR SHARE`: a reconcile's increment, its first statement, waits, or the change
	 * reads the new revision. SQLite and D1 run one writer at a time and need no lock.
	 */
	private administratorLock(authority: DelegatedAuthority): SqlStatement[] {
		return this.writer.dialect === 'postgres'
			? [this.db.prepare('SELECT id FROM principals WHERE id = ? FOR SHARE').bind(authority.administratorId)]
			: []
	}

	private revisionLock(authority: DelegatedAuthority): SqlStatement[] {
		return this.writer.dialect === 'postgres'
			? [this.db.prepare('SELECT revision FROM app_schema_revisions WHERE app = ? FOR SHARE').bind(authority.app)]
			: []
	}

	private delegatedGuard(authority: DelegatedAuthority, ownRemoval: 0 | 1): { sql: string; binds: (string | number)[] } {
		return {
			sql: `EXISTS (SELECT 1 FROM principals WHERE id = ? AND disabled_at IS NULL AND grant_revision = ?)
				AND COALESCE((SELECT revision FROM app_schema_revisions WHERE app = ?), 0) = ?`,
			binds: [authority.administratorId, authority.grantRevision + ownRemoval, authority.app, authority.schemaRevision],
		}
	}

	/**
	 * The INSERT of one row, under the conditions no grant is written without: the principal may hold it
	 * (`eligibleGrantSql`), and none of its inline actions is held through a relation only (`ordinaryActionsGuard`).
	 */
	private grantChange(id: string, input: CreateGrantInput, onConflict: string, guard?: { sql: string; binds: (string | number)[] }): SqlChange {
		const ordinary = ordinaryActionsGuard(input)
		return {
			sql: `INSERT INTO grants (id, principal_id, app, role_key, permissions, scope_type, scope_value, scope_set, granted_by, expires_at, created_at)
				SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${eligibleGrantSql(this.writer.dialect)} AND ${ordinary.sql}${
				guard === undefined ? '' : ` AND ${guard.sql}`
			} ${onConflict} RETURNING *`,
			binds: [
				id,
				input.principalId,
				input.app ?? null,
				input.roleKey ?? null,
				input.permissions == null ? null : JSON.stringify(input.permissions),
				input.scopeType ?? null,
				input.scopeValue ?? null,
				input.scopeSet ?? null,
				input.grantedBy ?? null,
				input.expiresAt ?? null,
				input.createdAt ?? unixNow(),
				...eligibleGrantBinds(input),
				...ordinary.binds,
				...(guard?.binds ?? []),
			],
		}
	}

	/**
	 * Write the change an approved grant request asks for (ADR-0083), in one transaction with the approval's claim: the
	 * request moves `pending` → `approved` under `decision.id`, and the change carries a guard on that claim, so of two
	 * approvals one claims and writes, the other writes nothing. `current` is the grant an `update` edits or a `revoke`
	 * removes, as the approver's checks read it; both apply only while the principal's grants are as read. A grant of
	 * several values is written, replaced or removed whole (ADR-0085). `claimed` false: decided or lapsed meanwhile.
	 * `changed` null with `claimed`: the change wrote nothing (a role grant already held, a grant gone or edited since).
	 * A value of a new set the principal already holds the role in fails the unique index, and a refused replacement throws
	 * a `RefusedWriteError`; both roll the approval back and leave the request open.
	 */
	async applyRequest(
		request: GrantRequestRow,
		current: GrantSetRead | null,
		decision: { readonly id: string; readonly by: string; readonly at: number },
		audit: (grantId: string) => AuditEventInput,
	): Promise<{ claimed: boolean; changed: GrantRow | null }> {
		const claim = this.db
			.prepare(`UPDATE grant_requests SET status = 'approved', decision_id = ?, decided_by = ?, decided_at = ?
				WHERE id = ? AND status = 'pending' AND expires_at > ? RETURNING id`)
			.bind(decision.id, decision.by, decision.at, request.id, decision.at)
		const guard = { sql: 'EXISTS (SELECT 1 FROM grant_requests WHERE id = ? AND decision_id = ?)', binds: [request.id, decision.id] }
		const scopeValues = requestScopeValues(request)
		const input: CreateGrantSetInput = {
			principalId: request.principal_id,
			app: request.app,
			roleKey: request.role_key,
			permissions: request.permissions === null ? null : storedActions(request.permissions),
			scopeType: request.scope_type,
			scopeValues,
			grantedBy: decision.by,
			expiresAt: request.grant_expires_at,
		}
		let grantId = request.grant_id ?? uuidv7()
		let changes: SqlChange[]
		const leading: SqlStatement[] = []
		const trailing: SqlStatement[] = []
		if (request.kind === 'create') {
			if (scopeValues !== null && scopeValues.length > 1) {
				changes = this.grantSetChanges(grantId, input, guard)
			} else {
				const single: CreateGrantInput = { ...input, scopeValue: scopeValues?.[0] ?? null }
				let conflict = ''
				const conflictBinds: number[] = []
				if (single.roleKey !== null && single.scopeValue != null) {
					conflict =
						`ON CONFLICT (principal_id, role_key, scope_type, scope_value, COALESCE(app, '*')) WHERE role_key IS NOT NULL AND scope_value IS NOT NULL DO NOTHING`
				} else if (single.roleKey !== null) {
					// As `createDelegatedRoleGrant`: an expired grant of the role is renewed in place, keeping its id.
					const expired = await this.db
						.prepare(`SELECT id FROM grants WHERE principal_id = ? AND role_key = ? AND app = ? AND scope_value IS NULL
							AND expires_at IS NOT NULL AND expires_at <= ?`)
						.bind(request.principal_id, single.roleKey, request.app, decision.at)
						.first<{ id: string }>()
					grantId = expired?.id ?? grantId
					conflict = `ON CONFLICT (principal_id, role_key, COALESCE(app, '*')) WHERE role_key IS NOT NULL AND scope_value IS NULL
						DO UPDATE SET expires_at = excluded.expires_at, granted_by = excluded.granted_by, created_at = excluded.created_at
						WHERE grants.expires_at IS NOT NULL AND grants.expires_at <= ?`
					conflictBinds.push(decision.at)
				}
				const insert = this.grantChange(grantId, single, conflict, guard)
				changes = [{ sql: insert.sql, binds: [...insert.binds, ...conflictBinds] }]
			}
			leading.push(claim)
		} else if (request.kind === 'update') {
			if (current === null) return { claimed: false, changed: null }
			const [first] = current.rows
			grantId = first.scope_set ?? first.id
			// The revision statement moves it by one: an unchanged principal reads one more than the approver's checks read.
			const unchanged = {
				sql: `${guard.sql} AND (SELECT grant_revision FROM principals WHERE id = ?) = ?`,
				binds: [...guard.binds, request.principal_id, current.grantRevision + 1],
			}
			leading.push(
				grantRemovalStatement(this.db, { principalId: request.principal_id }),
				claim,
				this.db
					.prepare(`DELETE FROM grants WHERE (id = ? OR scope_set = ?) AND app = ? AND principal_id = ? AND ${unchanged.sql}`)
					.bind(grantId, grantId, request.app, request.principal_id, ...unchanged.binds),
			)
			if (request.role_key !== null && scopeValues === null) {
				// As `changeDelegatedRole`: an expired grant of the new role, which the unique index counts too, gives way.
				leading.push(
					this.db
						.prepare(`DELETE FROM grants WHERE principal_id = ? AND app = ? AND role_key = ? AND scope_value IS NULL
							AND expires_at IS NOT NULL AND expires_at <= ? AND ${unchanged.sql}`)
						.bind(request.principal_id, request.app, request.role_key, decision.at, ...unchanged.binds),
				)
			}
			changes = this.grantSetChanges(grantId, {
				...input,
				grantedBy: first.granted_by,
				createdAt: Math.min(...current.rows.map((row) => row.created_at)),
			}, unchanged)
			// The old rows are gone and no new one was written: only a refused grant does that, so roll back.
			trailing.push(
				this.db
					.prepare(`INSERT INTO contract_apps (app, created_at) SELECT ?, NULL
						WHERE ${unchanged.sql} AND NOT EXISTS (SELECT 1 FROM grants WHERE id = ? OR scope_set = ?)`)
					.bind(`grant-set:${grantId}`, ...unchanged.binds, grantId, grantId),
			)
		} else {
			if (current === null) return { claimed: false, changed: null }
			leading.push(grantRemovalStatement(this.db, { principalId: request.principal_id }), claim)
			// As the update: only the grant the approver's checks read is taken away, never one edited since.
			changes = [{
				sql: `DELETE FROM grants WHERE (id = ? OR scope_set = ?) AND app = ? AND principal_id = ? AND ${guard.sql}
					AND (SELECT grant_revision FROM principals WHERE id = ?) = ? RETURNING *`,
				binds: [grantId, grantId, request.app, request.principal_id, ...guard.binds, request.principal_id, current.grantRevision + 1],
			}]
		}
		// Rolls the approval back, so the request stays open and its approver is told why. A revocation stores nothing.
		if (request.kind !== 'revoke') leading.push(...ordinaryActionsStatements(this.db, this.writer.dialect, input))
		const claimAt = leading.indexOf(claim)
		const audited = this.writer.changed(changes, audit(grantId))
		// A claim whose change wrote nothing (no record) closes the request `failed` in the same transaction.
		const failed = this.db
			.prepare(`UPDATE grant_requests SET status = 'failed' WHERE id = ? AND decision_id = ?
				AND NOT EXISTS (SELECT 1 FROM audit_events WHERE id = ?)`)
			.bind(request.id, decision.id, audited.recordId)
		let results: SqlQueryResult<GrantRow>[]
		try {
			results = await this.db.batch<GrantRow>([...leading, ...audited.statements, ...trailing, failed])
		} catch (cause) {
			throw request.kind === 'revoke' ? cause : await this.refusal(input) ?? cause
		}
		const claimed = (results[claimAt]?.results.length ?? 0) > 0
		return { claimed, changed: audited.rows(results, leading.length)[0] ?? null }
	}

	/** Delete a grant, after its principal's revision. */
	async deleteGrant(id: string, audit?: AuditEventInput): Promise<boolean> {
		const removal = this.writer.changed([{ sql: 'DELETE FROM grants WHERE id = ? RETURNING id', binds: [id] }], audit)
		const results = await this.db.batch([grantRemovalStatement(this.db, { grantId: id }), ...removal.statements])
		return removal.rows(results, 1).length > 0
	}

	/** Delete all grants for a principal (revocation), after its revision (`grantRemovalStatement`). */
	async deleteGrantsForPrincipal(principalId: string): Promise<void> {
		const removal = this.db.prepare('DELETE FROM grants WHERE principal_id = ?').bind(principalId)
		await this.db.batch([grantRemovalStatement(this.db, { principalId }), removal])
	}

	/**
	 * Every grant of a principal, as a change an audited revocation groups with others. It moves no grant revision, so
	 * the group must disable the principal in the same transaction, which an acceptance sees as surely (`InviterCheck`).
	 */
	deleteGrantsForPrincipalChange(principalId: string): SqlChange {
		return { sql: 'DELETE FROM grants WHERE principal_id = ? RETURNING id', binds: [principalId] }
	}
}

const storedActionsSchema = z.array(z.string())
const storedScopeValuesSchema = z.array(z.string()).min(2)

/** A stored inline action set (a JSON array of patterns), read once where it leaves the row. */
function storedActions(json: string): string[] {
	return storedActionsSchema.parse(JSON.parse(json))
}

/** The values a grant request asks for (ADR-0085): its set, or its one value; null for a global grant. */
export function requestScopeValues(request: Pick<GrantRequestRow, 'scope_value' | 'scope_values'>): string[] | null {
	if (request.scope_values !== null) return storedScopeValuesSchema.parse(JSON.parse(request.scope_values))
	return request.scope_value === null ? null : [request.scope_value]
}
