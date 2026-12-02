import { type SqlDatabase, type SqlStatement } from '@fabrika/platform'

/**
 * A read as SQL text and its bound values, which a repository runs alone or a batch carries; or a key such a read
 * filters on: a bound `?`, or a scalar subquery that keys the read on the batch's own input.
 */
export interface SqlQuery {
	readonly sql: string
	readonly binds: readonly unknown[]
}

/** `value` as a key: one bound parameter. */
export function boundKey(value: unknown): SqlQuery {
	return { sql: '?', binds: [value] }
}

/** `query` prepared on `db` with its values bound. */
export function queryStatement(db: SqlDatabase, query: SqlQuery): SqlStatement {
	return db.prepare(query.sql).bind(...query.binds)
}

/**
 * Run a statement that always returns exactly one row (an `INSERT/UPDATE … RETURNING`
 * we know matched). `.first<T>()` is typed `T | null`; this narrows it to `T`,
 * throwing if the row is unexpectedly absent (a programming/DB error, not normal flow).
 */
export async function firstRow<T>(statement: SqlStatement): Promise<T> {
	const row = await statement.first<T>()
	if (row === null) {
		throw new Error('expected a row from a RETURNING statement, got none')
	}
	return row
}

/**
 * The current time in unix seconds — the unit every `*_at` column stores. Timestamps are
 * generated HERE, never in SQL: `unixepoch()` is SQLite-only, so a statement carrying it
 * cannot run on Postgres (see @fabrika/platform's `sql.ts`).
 */
export function unixNow(): number {
	return Math.floor(Date.now() / 1000)
}
