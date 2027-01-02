import type { SqlDatabase, SqlQueryResult, SqlStatement } from '@fabrika/platform'
import type { SqlDialect } from './audit'
import type { SqlQuery } from './sql'

// An action an application holds through a relation only (ADR-0103) is stored in no grant, policy, key or request. A use
// case names the action before it writes (`relationActionsProblem` in `../contract-rules`). What is here decides for a
// schema reconciled between that check and the write, so every write of a list of actions carries it.

/** A write its own statement refused, by the principal or the schema it found; the message is for whoever asked. */
export abstract class RefusedWriteError extends Error {}

/** A list of actions with one the application now holds through a relation only. Nothing was written. */
export class RelationOnlyActionError extends RefusedWriteError {
	override readonly name = 'RelationOnlyActionError'
	constructor(action: string) {
		super(relationOnlyMessage(action))
	}
}

export const CHANGED_POLICY = 'the policy was created, changed or removed meanwhile; nothing was written'

/** A policy that is not stored as whoever writes it read it. Nothing was written. */
export class ChangedPolicyError extends RefusedWriteError {
	override readonly name = 'ChangedPolicyError'
	constructor() {
		super(CHANGED_POLICY)
	}
}

/** The one sentence of the rule, on every write path. */
export function relationOnlyMessage(action: string): string {
	return `'${action}' is held through a relation only: a role gives it under via, and no grant, policy or key names it`
}

/** The actions one write stores and the application whose schema judges them; a cross-app write and a role have none. */
export interface StoredActions {
	readonly app?: string | null
	readonly permissions?: readonly string[] | null
}

/** The actions of `stored` its application holds through a relation only, as a query; null for a write that lists none. */
function heldAmong({ app, permissions }: StoredActions): SqlQuery | null {
	if (app == null || permissions == null || permissions.length === 0) return null
	const list = JSON.stringify(permissions)
	return {
		sql: `SELECT ra.action FROM app_actions ra WHERE ra.app = ? AND ra.held = 'relation'
			AND replace(CAST(? AS TEXT), '"' || ra.action || '"', '') <> CAST(? AS TEXT)`,
		binds: [app, list, list],
	}
}

/** The condition of a statement that stores the actions: their application holds none of them through a relation only. */
export function ordinaryActionsGuard(stored: StoredActions): SqlQuery {
	const held = heldAmong(stored)
	return held === null ? { sql: '1 = 1', binds: [] } : { sql: `NOT EXISTS (${held.sql})`, binds: held.binds }
}

/**
 * On Postgres, the app's revision row `FOR SHARE`, as an earlier statement of the transaction whose write carries
 * `ordinaryActionsGuard`. A reconcile moves that row before it writes an action: one under way is waited for, and the
 * write then reads its schema; one that comes later waits. SQLite and D1 run one writer at a time. A write that locks a
 * principal's row takes that one first (`GrantRepository.administratorLock`).
 */
export function schemaLock(db: SqlDatabase, dialect: SqlDialect, stored: StoredActions): SqlStatement[] {
	return dialect === 'sqlite' || heldAmong(stored) === null
		? []
		: [db.prepare('SELECT revision FROM app_schema_revisions WHERE app = ? FOR SHARE').bind(stored.app)]
}

/** The error of a write its `ordinaryActionsGuard` refused; null when the schema as it is now holds each action by a grant. */
export async function relationOnlyRefusal(db: SqlDatabase, stored: StoredActions): Promise<RelationOnlyActionError | null> {
	const held = heldAmong(stored)
	if (held === null) return null
	const first = await db.prepare(`${held.sql} ORDER BY ra.action LIMIT 1`).bind(...held.binds).first<{ action: string }>()
	return first === null ? null : new RelationOnlyActionError(first.action)
}

/**
 * What a batch that stores the actions runs before it writes them: the lock, then a NOT NULL violation that rolls the
 * batch back when their application holds one of them through a relation only.
 */
export function ordinaryActionsStatements(db: SqlDatabase, dialect: SqlDialect, stored: StoredActions): SqlStatement[] {
	const held = heldAmong(stored)
	if (held === null) return []
	const refuse = db
		.prepare(`INSERT INTO contract_apps (app, created_at) SELECT ?, NULL WHERE EXISTS (${held.sql})`)
		.bind(`${stored.app}#relation-only-action`, ...held.binds)
	return [...schemaLock(db, dialect, stored), refuse]
}

/** Run a batch that stores `stored` in statements of several repositories. Throws `RelationOnlyActionError` when it was rolled back for one. */
export async function batchOfOrdinaryActions<T>(
	db: SqlDatabase,
	dialect: SqlDialect,
	stored: StoredActions,
	statements: readonly SqlStatement[],
): Promise<SqlQueryResult<T>[]> {
	const leading = ordinaryActionsStatements(db, dialect, stored)
	try {
		return (await db.batch<T>([...leading, ...statements])).slice(leading.length)
	} catch (cause) {
		throw await relationOnlyRefusal(db, stored) ?? cause
	}
}
