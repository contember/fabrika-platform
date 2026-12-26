// @fabrika/db/sqlite — the data layer's engine over a Cloudflare Durable Object's SQLite (ADR-0065). Worker-safe: no
// Bun import. `sqlite-bun.ts` gives the tests a `bun:sqlite` database of the same shape.

import {
	type BinaryOperationNode,
	type CompiledQuery,
	type DatabaseConnection,
	type DatabaseIntrospector,
	type Dialect,
	type DialectAdapter,
	type Driver,
	Kysely,
	type OperationNode,
	OperatorNode,
	type QueryResult,
	type SelectModifierNode,
	type SelectQueryNode,
	SqliteAdapter,
	SqliteIntrospector,
	SqliteQueryCompiler,
	ValueListNode,
	ValueNode,
} from 'kysely'
import { Database, freezePrototypeChain, type LooseDB, type TransactionRunner } from './database'
import { DatabaseError, QueryRefusedError, type SqliteFailure } from './errors'

/** A value `sql.exec` binds and answers; a Durable Object's `SqlStorageValue`. */
export type SqliteValue = ArrayBuffer | string | number | null

export interface SqliteCursor {
	toArray(): Record<string, SqliteValue>[]
	readonly rowsWritten: number
}

/** What the engine needs of a Durable Object's `ctx.storage`; `DurableObjectStorage` is assignable to it. */
export interface SqliteStorage {
	readonly sql: {
		exec(query: string, ...bindings: SqliteValue[]): SqliteCursor
	}
	/** Commits when `closure` resolves, rolls back when it rejects; the object serves no other event meanwhile. */
	transaction<T>(closure: () => Promise<T>): Promise<T>
	/** Runs `closure` in one transaction of its own, nested in a savepoint inside an open one; rolls back when it throws. */
	transactionSync<T>(closure: () => T): T
}

/** workerd's `SQLITE_LIMIT_LIKE_PATTERN_LENGTH`, in bytes of UTF-8; it bounds GLOB too. */
export const MAX_PATTERN_BYTES = 50

// Captured at load, as the compiler's prototype is frozen at load: a later patch would change what a list binds.
const stringify = JSON.stringify
const test = RegExp.prototype.test
const apply = Reflect.apply
const isFiniteNumber = Number.isFinite
const isSafeNumber = Number.isSafeInteger
const isWholeNumber = Number.isInteger
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/

const MEMBERSHIP_OPERATORS: ReadonlySet<string> = new Set(['in', 'not in'])

const LIKE_OPERATORS: ReadonlyMap<string, string> = new Map([
	['like', 'like'],
	['ilike', 'like'],
	['not like', 'not like'],
	['not ilike', 'not like'],
])

/** The modifiers a Durable Object needs none of: while a transaction is open it serves no other event. */
const LOCK_MODIFIERS: ReadonlySet<string> = new Set(['ForUpdate', 'ForShare', 'ForKeyShare', 'ForNoKeyUpdate', 'NoWait', 'SkipLocked'])

function isLockModifier(modifier: SelectModifierNode): boolean {
	return modifier.modifier !== undefined && LOCK_MODIFIERS.has(modifier.modifier)
}

/**
 * SQLite's forms of what the layer binds and builds. LIKE takes `\` as its escape character only when told, so every
 * pattern gets `escape '\'`, as Postgres has by default; `ilike` is `like`, case-insensitive for ASCII only.
 */
class SqliteCompiler extends SqliteQueryCompiler {
	protected override addParameter(parameter: unknown): void {
		super.addParameter(sqliteParameter(parameter))
	}

	protected override visitBinaryOperation(node: BinaryOperationNode): void {
		const operator = OperatorNode.is(node.operator) ? node.operator.operator : undefined
		const list = operator !== undefined && MEMBERSHIP_OPERATORS.has(operator) ? jsonList(node.rightOperand) : undefined
		if (list !== undefined) {
			// workerd binds at most 100 parameters a statement, and a Within alone carries up to MAX_WITHIN_VALUES. `+value`
			// has no affinity: a bare `value` would not match a TEXT column's '5' to the number 5, as Postgres does.
			this.visitNode(node.leftOperand)
			this.append(` ${operator} (select +value from json_each(`)
			this.appendValue(list)
			this.append('))')
			return
		}
		const pattern = operator === undefined ? undefined : LIKE_OPERATORS.get(operator)
		if (pattern === undefined) {
			super.visitBinaryOperation(node)
			return
		}
		this.visitNode(node.leftOperand)
		this.append(` ${pattern} `)
		this.visitNode(node.rightOperand)
		this.append(" escape '\\'")
	}

	protected override visitSelectQuery(node: SelectQueryNode): void {
		const modifiers = node.endModifiers?.filter((modifier) => !isLockModifier(modifier))
		super.visitSelectQuery({ ...node, endModifiers: modifiers === undefined || modifiers.length === 0 ? undefined : modifiers })
	}
}

/**
 * An `in` list of bound texts, or of bound numbers, as one JSON array text, or undefined when it holds anything else.
 * A number is a finite number, a boolean or a bigint as `sqliteParameter` binds it (0 or 1, a safe integer).
 * Each text is serialized on its own (a string has no `toJSON` to consult). A text with a lone surrogate keeps its own
 * parameter: each driver encodes one its own way, and json_each would not decode it to the same bytes. A list that
 * mixes texts and numbers keeps one parameter a value too.
 */
function jsonList(node: OperationNode): string | undefined {
	if (!ValueListNode.is(node)) {
		return undefined
	}
	const values = node.values
	let kind: 'text' | 'number' | undefined
	let json = '['
	for (let index = 0; index < values.length; index++) {
		const value = values[index]
		if (value === undefined || !ValueNode.is(value) || value.immediate === true) {
			return undefined
		}
		const scalar = jsonScalar(value.value)
		if (scalar === undefined || (kind !== undefined && scalar.kind !== kind)) {
			return undefined
		}
		kind = scalar.kind
		json += (index === 0 ? '' : ',') + scalar.json
	}
	return `${json}]`
}

/** One value of a JSON `in` list, or undefined when it keeps its own parameter. */
function jsonScalar(value: unknown): { readonly kind: 'text' | 'number'; readonly json: string } | undefined {
	if (typeof value === 'string') {
		return apply(test, LONE_SURROGATE, [value]) ? undefined : { kind: 'text', json: stringify(value) }
	}
	if (typeof value === 'number') {
		// JSON text of a whole number past 2^53 reads back as another INTEGER; a bound one compares exactly.
		return isFiniteNumber(value) && (isSafeNumber(value) || !isWholeNumber(value)) ? { kind: 'number', json: stringify(value) } : undefined
	}
	if (typeof value === 'boolean') {
		return { kind: 'number', json: value ? '1' : '0' }
	}
	if (typeof value === 'bigint') {
		const number = Number(value)
		return isSafeNumber(number) ? { kind: 'number', json: stringify(number) } : undefined
	}
	return undefined
}

function sqliteParameter(parameter: unknown): unknown {
	if (parameter instanceof Date) {
		if (Number.isNaN(parameter.getTime())) {
			throw new QueryRefusedError('invalid_value', 'an invalid Date cannot be bound')
		}
		return parameter.toISOString()
	}
	if (typeof parameter === 'boolean') {
		return parameter ? 1 : 0
	}
	if (typeof parameter === 'bigint') {
		const value = Number(parameter)
		if (!Number.isSafeInteger(value)) {
			throw new QueryRefusedError('invalid_value', 'a bigint outside the safe integer range cannot be bound on SQLite')
		}
		return value
	}
	return parameter
}

const sqliteCompiler = new SqliteCompiler()
freezePrototypeChain(sqliteCompiler)

function binding(value: unknown): SqliteValue {
	if (value === null || typeof value === 'string' || typeof value === 'number' || value instanceof ArrayBuffer) {
		return value
	}
	throw new QueryRefusedError('invalid_value', 'a value SQLite cannot bind: string, number, ArrayBuffer or null')
}

/** The SQLSTATE of each constraint failure, by the start of the message workerd and bun:sqlite both give. */
const CONSTRAINT_STATES: readonly (readonly [string, string])[] = Object.freeze([
	['UNIQUE constraint failed', '23505'],
	['FOREIGN KEY constraint failed', '23503'],
	['CHECK constraint failed', '23514'],
	['NOT NULL constraint failed', '23502'],
])

const PATTERN_TOO_LONG = 'LIKE or GLOB pattern too complex'

/** Messages that name at most a table, a column or a declared type. Any other may quote a bound value (`bad JSON path: '…'`). */
const VALUELESS_MESSAGES: readonly RegExp[] = Object.freeze([
	/^(?:UNIQUE|FOREIGN KEY|CHECK|NOT NULL) constraint failed/,
	/^cannot store [A-Z]+ value in [A-Z]+ column /,
	/^no such table: /,
	new RegExp(`^${PATTERN_TOO_LONG}$`),
	/^(?:malformed JSON|datatype mismatch|integer overflow|string or blob too big|too many SQL variables|too many columns in result set|too many terms in compound SELECT|database or disk is full|interrupted|out of memory)$/,
])

/** A trigger's own `RAISE` text, which may hold a row value whatever it starts with; without the extended code nothing tells it apart. */
const TRIGGER_CODES: readonly string[] = Object.freeze(['SQLITE_CONSTRAINT_TRIGGER', 'SQLITE_CONSTRAINT'])

/** What workerd ends a message with: ` at offset 7: SQLITE_ERROR`, or `: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)`. */
const WORKERD_CODE = /(?: at offset \d+)?: (SQLITE_[A-Z_]+)(?: \(extended: (SQLITE_[A-Z_]+)\))?$/
/** The `code` of bun:sqlite's `SQLiteError`. */
const RESULT_CODE = /^SQLITE_[A-Z_]+$/

/** SQLite's code and message out of the driver's error, or undefined when it names no result code. */
function sqliteFailure(error: Error): SqliteFailure | undefined {
	const own: unknown = Reflect.get(error, 'code')
	const driverCode = typeof own === 'string' && RESULT_CODE.test(own) ? own : undefined
	// A driver that names the code writes none into the message, so an ending like it is a trigger's own text.
	const suffix = driverCode === undefined ? WORKERD_CODE.exec(error.message) : null
	const code = driverCode ?? suffix?.[2] ?? suffix?.[1]
	if (code === undefined) {
		return undefined
	}
	const message = suffix === null ? error.message : error.message.slice(0, suffix.index)
	return {
		code,
		message: !TRIGGER_CODES.includes(code) && VALUELESS_MESSAGES.some((known) => known.test(message)) ? message : null,
		...(message === PATTERN_TOO_LONG ? { hint: `a Durable Object takes a LIKE or GLOB pattern of at most ${MAX_PATTERN_BYTES} bytes in UTF-8` } : {}),
	}
}

/** The driver's failure as a `DatabaseError`, which keeps SQLite's message only where it quotes no value. */
function sqliteError(error: unknown): DatabaseError {
	if (error instanceof DatabaseError) {
		return error
	}
	if (!(error instanceof Error)) {
		return new DatabaseError(null)
	}
	const match = CONSTRAINT_STATES.find(([prefix]) => error.message.startsWith(prefix))
	return new DatabaseError(match === undefined ? null : match[1], sqliteFailure(error))
}

/** Postgres's SQLSTATE for a write in a `READ ONLY` transaction, which the backstop answers too. */
const READ_ONLY_TRANSACTION = '25006'

/**
 * A read-only statement's rows, run in a `transactionSync` of its own that holds nothing across an await. A statement
 * that wrote throws, which rolls back what it wrote: the backstop below the layer's refusal of a write node.
 */
function readRows(storage: SqliteStorage, query: string, bindings: SqliteValue[]): Record<string, SqliteValue>[] {
	return storage.transactionSync(() => {
		const cursor = storage.sql.exec(query, ...bindings)
		// workerd counts `rowsWritten` as the cursor is read: only a consumed cursor reports the whole statement.
		const rows = cursor.toArray()
		if (cursor.rowsWritten > 0) {
			throw new DatabaseError(READ_ONLY_TRANSACTION)
		}
		return rows
	})
}

function connectionOf(storage: SqliteStorage, readOnly: boolean): DatabaseConnection {
	return {
		async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
			const bindings = compiled.parameters.map(binding)
			let rows: Record<string, SqliteValue>[]
			try {
				rows = readOnly ? readRows(storage, compiled.sql, bindings) : storage.sql.exec(compiled.sql, ...bindings).toArray()
			} catch (error) {
				throw sqliteError(error)
			}
			// Untyped rows become the caller's row type, as Bun.SQL's `any` rows do on Postgres.
			return { rows: rows as R[] }
		},
		streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
			throw new QueryRefusedError('statement_shape', 'a SQLite database does not stream a query')
		},
	}
}

function refuseKyselyTransaction(): Promise<never> {
	return Promise.reject(new QueryRefusedError('statement_shape', "a SQLite transaction runs through the storage's transaction, never Kysely's"))
}

class SqliteDialect implements Dialect {
	readonly #storage: SqliteStorage
	readonly #readOnly: boolean

	constructor(storage: SqliteStorage, readOnly: boolean) {
		this.#storage = storage
		this.#readOnly = readOnly
	}

	createAdapter(): DialectAdapter {
		return new SqliteAdapter()
	}

	createDriver(): Driver {
		const connection = connectionOf(this.#storage, this.#readOnly)
		return {
			async init() {},
			async acquireConnection() {
				return connection
			},
			beginTransaction: refuseKyselyTransaction,
			commitTransaction: refuseKyselyTransaction,
			rollbackTransaction: refuseKyselyTransaction,
			async releaseConnection() {},
			async destroy() {},
		}
	}

	createQueryCompiler(): SqliteQueryCompiler {
		return sqliteCompiler
	}

	createIntrospector(db: Kysely<LooseDB>): DatabaseIntrospector {
		return new SqliteIntrospector(db)
	}
}

/**
 * The data layer's database over a Durable Object's storage. A read-only transaction opens no storage transaction,
 * which would hold back every other event of the object across the work's awaits: each of its statements runs in one
 * of its own, so two of them may see different committed states, as under Postgres's READ COMMITTED. The idle timeout
 * has no SQLite form.
 */
export function openSqlite(storage: SqliteStorage): Database {
	const kysely = new Kysely<LooseDB>({ dialect: new SqliteDialect(storage, false) })
	const reads = new Kysely<LooseDB>({ dialect: new SqliteDialect(storage, true) })
	const transaction: TransactionRunner = async (options, body) => {
		if (options.readOnly) return body(reads)
		let failure: { readonly error: unknown } | undefined
		try {
			return await storage.transaction(async () => {
				try {
					return await body(kysely)
				} catch (error) {
					failure = { error }
					throw error
				}
			})
		} catch (error) {
			// The body's own error passes through; any other is the COMMIT's, as a deferred foreign key's.
			throw failure !== undefined && failure.error === error ? error : sqliteError(error)
		}
	}
	return Database.fromEngine({ dialect: 'sqlite', kysely, compiler: sqliteCompiler, transaction, reads })
}
// Application modules load after this one: a replaced opener would receive the object's storage.
Object.freeze(openSqlite)
