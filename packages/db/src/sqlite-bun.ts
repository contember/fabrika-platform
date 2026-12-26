// A `bun:sqlite` database shaped like a Durable Object's storage, for the tests and the SQLite test kit. Not a subpath:
// a Worker never loads it.

import { Database, type SQLQueryBindings } from 'bun:sqlite'
import { AsyncLocalStorage } from 'node:async_hooks'
import { MAX_PATTERN_BYTES, type SqliteCursor, type SqliteStorage, type SqliteValue } from './sqlite'

export interface BunSqliteStorage extends SqliteStorage {
	/** Runs `fn` in one transaction of its own, as a Durable Object's `storage.transactionSync` does. */
	transactionSync<T>(fn: () => T): T
}

/**
 * workerd's authorizer refuses these in `sql.exec`: a transaction runs through `transaction` or `transactionSync`. Asked of
 * one statement at a time, since a trigger's own text holds a `begin` and an `end`.
 */
const TRANSACTION_CONTROL = /^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*(?:begin|commit|end|rollback|savepoint|release)\b/i

/** workerd's `SQLITE_LIMIT_COLUMN` and `SQLITE_LIMIT_VARIABLE_NUMBER`, both 100. */
const WORKERD_MAX_COLUMNS = 100

/** What may follow a text's last statement: whitespace, comments and semicolons. */
const NO_STATEMENT = /^(?:\s|;|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*$/

/**
 * Runs each statement of `query` in turn and answers the rows of the last one, as a Durable Object's `sql.exec` does.
 * bun:sqlite's `prepare` compiles only the first statement of a text, and its column count cannot tell a migration from a
 * read (`ALTER TABLE … ADD COLUMN … CHECK (…)` reports one column), so the text is split at the end of each compiled
 * statement. `bindings` belong to a text of one statement. Refuses what workerd's SQLite refuses: more than 100 result
 * columns or parameters in one statement. `check` sees each statement before it runs.
 */
export function execStatements(
	database: Database,
	query: string,
	bindings: readonly SQLQueryBindings[] = [],
	check: (statement: string) => void = () => {},
): Record<string, unknown>[] {
	let text = query
	for (;;) {
		const statement = database.prepare<Record<string, unknown>, SQLQueryBindings[]>(text)
		try {
			if (statement.columnNames.length > WORKERD_MAX_COLUMNS) {
				throw new Error('too many columns in result set: SQLITE_ERROR')
			}
			if (statement.paramsCount > WORKERD_MAX_COLUMNS) {
				throw new Error('too many SQL variables: SQLITE_ERROR')
			}
			// The compiled statement's own text, with no parameter to expand: the rest of `text` follows it verbatim.
			const compiled = statement.toString()
			check(compiled)
			const rest = bindings.length === 0 && text.startsWith(compiled) ? text.slice(compiled.length) : ''
			const rows = statement.all(...bindings)
			if (NO_STATEMENT.test(rest)) {
				return rows
			}
			text = rest
		} finally {
			statement.finalize()
		}
	}
}

function refuseTransactionControl(statement: string): void {
	if (TRANSACTION_CONTROL.test(statement)) {
		throw new Error('sql.exec runs no transaction statement: use storage.transaction() or storage.transactionSync()')
	}
}

/** Patterns are matched here by SQLite's own LIKE and GLOB, which a database under `limitPatterns` no longer has. */
const matcher = new Database(':memory:')

/**
 * Makes LIKE and GLOB of `database` refuse a pattern longer than workerd's limit, with workerd's message; bun:sqlite has
 * no `sqlite3_limit`, and its own limit is 50,000 bytes. The operators call the functions `like` and `glob`, which SQLite
 * lets a connection replace. An INTEGER arrives as a bigint, so a number is a REAL and is matched as one (`5.0`, not `5`).
 * The replaced LIKE reads no index, so only a plan changes.
 */
function limitPatterns(database: Database): void {
	// bun-types does not declare `Database#function` yet. A Bun without it keeps its own limit.
	const define: unknown = Reflect.get(database, 'function')
	if (typeof define !== 'function') return
	const operand = (value: SQLQueryBindings, index: number): string => typeof value === 'number' ? `cast(?${index} as real)` : `?${index}`
	const matches = (operator: 'like' | 'glob', pattern: SQLQueryBindings, text: SQLQueryBindings, ...escape: SQLQueryBindings[]): unknown => {
		if (typeof pattern === 'string' && Buffer.byteLength(pattern) > MAX_PATTERN_BYTES) {
			throw new Error('LIKE or GLOB pattern too complex: SQLITE_ERROR')
		}
		const sql = `select ${operand(text, 2)} ${operator} ${operand(pattern, 1)}${escape.length === 0 ? '' : ' escape ?3'} as matched`
		return matcher.query<{ readonly matched: unknown }, SQLQueryBindings[]>(sql).get(pattern, text, ...escape)?.matched
	}
	const replace = (name: string, match: (...values: SQLQueryBindings[]) => unknown): void => {
		Reflect.apply(define, database, [name, { deterministic: true, safeIntegers: true }, match])
	}
	replace('like', (pattern: SQLQueryBindings, text: SQLQueryBindings) => matches('like', pattern, text))
	replace(
		'like',
		(pattern: SQLQueryBindings, text: SQLQueryBindings, escape: SQLQueryBindings) => matches('like', pattern, text, escape),
	)
	replace('glob', (pattern: SQLQueryBindings, text: SQLQueryBindings) => matches('glob', pattern, text))
}

function bunBinding(value: SqliteValue): SQLQueryBindings {
	return value instanceof ArrayBuffer ? new Uint8Array(value) : value
}

/** A column value as workerd answers it: a BLOB is an `ArrayBuffer`. */
function storageValue(value: unknown): SqliteValue {
	if (value === null || typeof value === 'string' || typeof value === 'number') {
		return value
	}
	if (value instanceof Uint8Array) {
		return value.slice().buffer
	}
	throw new Error('bun:sqlite answered a value a Durable Object never does')
}

function storageRow(row: Record<string, unknown>): Record<string, SqliteValue> {
	return Object.fromEntries(Object.entries(row).map(([name, value]) => [name, storageValue(value)]))
}

/** The transaction a `transaction` callback runs in: its savepoint depth, and the queue its own nested ones wait in. */
interface OpenTransaction {
	readonly depth: number
	queue: Promise<void>
}

/**
 * `database` (a fresh `:memory:` one by default) with foreign keys enforced and LIKE patterns limited, as in a Durable
 * Object. One
 * `transaction` runs at a time; one started inside a callback nests in a savepoint, as workerd nests it, and its
 * siblings wait for each other. A statement outside one runs at once. A text of several statements runs each of them and
 * answers the rows of the last (`execStatements`).
 */
export function bunSqliteStorage(database: Database = new Database(':memory:')): BunSqliteStorage {
	database.run('PRAGMA foreign_keys = ON')
	limitPatterns(database)
	const totalChanges = (): number => database.query<{ readonly changes: number }, []>('select total_changes() as changes').get()?.changes ?? 0
	const root: OpenTransaction = { depth: 0, queue: Promise.resolve() }
	const open = new AsyncLocalStorage<OpenTransaction>()

	function exec(query: string, ...bindings: SqliteValue[]): SqliteCursor {
		const before = totalChanges()
		const rows = execStatements(database, query, bindings.map(bunBinding), refuseTransactionControl).map(storageRow)
		const rowsWritten = totalChanges() - before
		return { toArray: () => rows, rowsWritten }
	}

	return {
		sql: { exec },
		async transaction<T>(closure: () => Promise<T>): Promise<T> {
			const parent = open.getStore() ?? root
			const previous = parent.queue
			const done = Promise.withResolvers<void>()
			parent.queue = previous.then(() => done.promise)
			await previous
			const depth = parent.depth + 1
			const savepoint = `_test_savepoint_${depth}`
			try {
				database.run(depth === 1 ? 'BEGIN' : `SAVEPOINT ${savepoint}`)
				try {
					const result = await open.run({ depth, queue: Promise.resolve() }, closure)
					database.run(depth === 1 ? 'COMMIT' : `RELEASE ${savepoint}`)
					return result
				} catch (error) {
					if (depth === 1 && database.inTransaction) {
						database.run('ROLLBACK')
					} else if (depth > 1) {
						database.run(`ROLLBACK TO ${savepoint}`)
						database.run(`RELEASE ${savepoint}`)
					}
					throw error
				}
			} finally {
				done.resolve()
			}
		},
		transactionSync<T>(fn: () => T): T {
			// Inside an open transaction workerd nests it in a savepoint too.
			const nested = database.inTransaction
			database.run(nested ? 'SAVEPOINT _test_sync_savepoint' : 'BEGIN')
			try {
				const result = fn()
				database.run(nested ? 'RELEASE _test_sync_savepoint' : 'COMMIT')
				return result
			} catch (error) {
				if (nested) {
					database.run('ROLLBACK TO _test_sync_savepoint')
					database.run('RELEASE _test_sync_savepoint')
				} else if (database.inTransaction) {
					database.run('ROLLBACK')
				}
				throw error
			}
		},
	}
}
