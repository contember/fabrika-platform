// The SQLite engine of the data layer over a bun:sqlite stand-in for a Durable Object's storage: its transactions,
// its forms of LIKE, of the lock modifiers and of bound values, and its constraint errors. workerd itself is not here.

import { Database as BunDatabase } from 'bun:sqlite'
import { beforeEach, describe, expect, test } from 'bun:test'
import {
	BinaryOperationNode,
	FromNode,
	type OperationNode,
	OperatorNode,
	SelectionNode,
	type SelectQueryNode,
	SqliteQueryCompiler,
	TableNode,
	ValueNode,
} from 'kysely'
import {
	type Database,
	type HoldWatch,
	InvocationTransaction,
	runFixedStatement,
	type Session,
	sessionOf,
	TRANSACTION_HELD_LOG_MS,
	TRANSACTION_HELD_REPORT_MS,
} from '../database'
import { DatabaseError, QueryRefusedError } from '../errors'
import type { GuardContext } from '../guard'
import { acknowledgement, column, containsPattern, equals, insertNode, lockNode, scopedWhere } from '../nodes'
import { openSqlite, type SqliteStorage } from '../sqlite'
import { type BunSqliteStorage, bunSqliteStorage } from '../sqlite-bun'

const SCHEMA = `
create table orgs (id text primary key) strict;
create table items (
	id text primary key,
	org text not null references orgs (id),
	title text not null unique check (length(title) <= 20),
	done integer,
	at text,
	n integer
) strict;
insert into orgs (id) values ('o1');
`

let storage: BunSqliteStorage
let statements: string[]
let database: Database
let session: Session

/** The storage, recording every statement the engine sends. */
function recording(inner: BunSqliteStorage): SqliteStorage {
	return {
		sql: {
			exec: (query, ...bindings) => {
				statements.push(query)
				return inner.sql.exec(query, ...bindings)
			},
		},
		transaction: (closure) => inner.transaction(closure),
		transactionSync: (closure) => inner.transactionSync(closure),
	}
}

beforeEach(() => {
	storage = bunSqliteStorage()
	storage.sql.exec(SCHEMA)
	statements = []
	database = openSqlite(recording(storage))
	session = sessionOf({ database })
})

const insertItem = (target: Session, id: string, title: string): Promise<readonly unknown[]> =>
	runFixedStatement(target, "insert into items (id, org, title) values (?, 'o1', ?)", [id, title])

function ids(): string[] {
	return storage.sql.exec('select id from items order by id').toArray().map(({ id }) => String(id))
}

const scope = equals('items', 'org', 'o1')
const selectContext: GuardContext = { root: 'SelectQueryNode', table: 'items', joins: {}, scope }

function selectIds(where: OperationNode): SelectQueryNode {
	return Object.freeze({
		kind: 'SelectQueryNode',
		from: FromNode.create([TableNode.create('items')]),
		selections: [SelectionNode.create(column('items', 'id'))],
		where: scopedWhere(where, scope),
	})
}

async function matching(operator: 'ilike' | 'not ilike', text: string): Promise<string[]> {
	const where = BinaryOperationNode.create(column('items', 'title'), OperatorNode.create(operator), ValueNode.create(containsPattern(text)))
	const rows = await session.run<{ id: string }>(selectIds(where), selectContext)
	return rows.map((row) => row.id).sort()
}

async function failure(work: Promise<unknown>): Promise<unknown> {
	try {
		await work
	} catch (error) {
		return error
	}
	throw new Error('expected the work to fail')
}

describe('transactions', () => {
	test('a transaction that throws after an await rolls back everything it wrote', async () => {
		const error = await failure(session.transaction(async (tx) => {
			await insertItem(tx, 'i1', 'one')
			await Bun.sleep(1)
			await insertItem(tx, 'i2', 'two')
			throw new Error('the handler failed')
		}))
		expect(error).toBeInstanceOf(Error)
		expect(ids()).toEqual([])
	})

	test('a transaction that resolves commits', async () => {
		const answer = await session.transaction(async (tx) => {
			await insertItem(tx, 'i1', 'one')
			await Bun.sleep(1)
			await insertItem(tx, 'i2', 'two')
			return 'done'
		})
		expect(answer).toBe('done')
		expect(ids()).toEqual(['i1', 'i2'])
	})

	test('a nested transaction runs in the outer one', async () => {
		const error = await failure(session.transaction(async (outer) => {
			await outer.transaction(async (inner) => {
				expect(inner).toBe(outer)
				await insertItem(inner, 'i1', 'one')
			})
			expect(ids()).toEqual(['i1'])
			throw new Error('the outer work failed')
		}))
		expect(error).toBeInstanceOf(Error)
		expect(ids()).toEqual([])
	})

	test('two transactions run one after the other', async () => {
		const order: string[] = []
		const first = session.transaction(async (tx) => {
			order.push('first begins')
			await insertItem(tx, 'i1', 'one')
			await Bun.sleep(5)
			order.push('first ends')
		})
		const second = session.transaction(async (tx) => {
			order.push('second begins')
			await insertItem(tx, 'i2', 'two')
		})
		await Promise.all([first, second])
		expect(order).toEqual(['first begins', 'first ends', 'second begins'])
		expect(ids()).toEqual(['i1', 'i2'])
	})
})

describe('like', () => {
	beforeEach(async () => {
		const titles = { percent: 'a%b', any: 'axb', underscore: 'a_b', backslash: 'a\\b', upper: 'ABC' }
		for (const [id, title] of Object.entries(titles)) {
			await insertItem(session, id, title)
		}
	})

	test("the pattern's %, _ and \\ match literally", async () => {
		expect(await matching('ilike', '%')).toEqual(['percent'])
		expect(await matching('ilike', '_')).toEqual(['underscore'])
		expect(await matching('ilike', '\\')).toEqual(['backslash'])
		expect(statements.at(-1)).toContain(" like ? escape '\\'")
	})

	test('ilike is case-insensitive for ASCII, and not ilike its complement', async () => {
		expect(await matching('ilike', 'abc')).toEqual(['upper'])
		expect(await matching('not ilike', 'B')).toEqual([])
		expect(await matching('not ilike', 'x')).toEqual(['backslash', 'percent', 'underscore', 'upper'])
		expect(statements.at(-1)).toContain(" not like ? escape '\\'")
	})
})

describe("workerd's limit of a pattern", () => {
	const refused = async (query: string, ...values: (string | null)[]): Promise<DatabaseError> => {
		const error = await failure(runFixedStatement(session, query, values))
		if (!(error instanceof DatabaseError)) throw new Error('expected a DatabaseError')
		return error
	}

	test('a LIKE pattern of 50 bytes runs, one of 51 fails, and the error says why', async () => {
		await insertItem(session, 'i1', 'one')
		expect(await matching('ilike', 'x'.repeat(48))).toEqual([])
		const error = await failure(matching('ilike', 'x'.repeat(49)))
		expect(error).toBeInstanceOf(DatabaseError)
		expect(error).toMatchObject({
			sqlState: null,
			sqliteCode: 'SQLITE_ERROR',
			sqliteMessage: 'LIKE or GLOB pattern too complex',
			message:
				'the database refused the statement (SQLITE_ERROR: LIKE or GLOB pattern too complex; a Durable Object takes a LIKE or GLOB pattern of at most 50 bytes in UTF-8)',
		})
	})

	test('it counts bytes, holds for every form of the operators, and for a pattern a statement builds', async () => {
		const pattern = 'LIKE or GLOB pattern too complex'
		await runFixedStatement(session, 'select 1 where ? like ?', ['a', 'é'.repeat(25)])
		expect((await refused('select 1 where ? like ?', 'a', 'é'.repeat(26))).sqliteMessage).toBe(pattern)
		expect((await refused("select 1 where ? not like ? escape '\\'", 'a', '%'.repeat(51))).sqliteMessage).toBe(pattern)
		expect((await refused('select 1 where ? glob ?', 'a', '*'.repeat(51))).sqliteMessage).toBe(pattern)
		expect((await refused("select 1 where ? like '%' || ? || '%'", 'a', 'x'.repeat(49))).sqliteMessage).toBe(pattern)
		expect((await refused('select 1 where ? like ?', null, '%'.repeat(51))).sqliteMessage).toBe(pattern)
	})

	test('a shorter pattern matches as SQLite matches it', () => {
		const row = storage.sql.exec(
			"select 'abc' like 'A%' as a, 'a%c' like 'a\\%c' escape '\\' as b, 'abc' like 'a\\%c' escape '\\' as c, null like 'a' as d, 5 like '5' as e, 'abc' glob 'a*' as f, 'abc' glob 'A*' as g",
		).toArray()
		expect(row).toEqual([{ a: 1, b: 1, c: 0, d: null, e: 1, f: 1, g: 0 }])
	})

	test('a number matches as in a database without the limit: a whole REAL, a large integer, either side', () => {
		const native = new BunDatabase(':memory:')
		const values = [
			'5',
			'5.0',
			'-0.5',
			'1e300',
			'9007199254740993',
			'-9223372036854775808',
			"'5.0'",
			"'5'",
			"'5.%'",
			"'9007199254740993'",
			"x'35'",
			'null',
		]
		for (const text of values) {
			for (const pattern of values) {
				for (const operator of ['like', 'not like', 'glob']) {
					const sql = `select ${text} ${operator} ${pattern} as matched`
					expect({ sql, rows: storage.sql.exec(sql).toArray() }).toEqual({ sql, rows: native.query<{ matched: number | null }, []>(sql).all() })
				}
			}
		}
	})
})

describe('locks', () => {
	test('a locked select runs without its lock modifier', async () => {
		await insertItem(session, 'i1', 'one')
		const rows = await session.transaction((tx) =>
			tx.run<{ id: string }>(lockNode('items', 'id', scope, 'update'), { ...selectContext, lock: 'update' })
		)
		expect(rows).toEqual([{ id: 'i1' }])
		const sql = statements.at(-1) ?? ''
		expect(sql).toStartWith('select')
		expect(sql).not.toContain('for update')
		expect(sql).not.toContain('for share')
	})
})

describe('binding', () => {
	const insertContext: GuardContext = { root: 'InsertQueryNode', table: 'items', joins: {}, scope: undefined }
	const insertValues = (values: Record<string, string | number | bigint | boolean | Date>) =>
		session.run(
			insertNode('items', new Map(Object.entries({ id: 'i1', org: 'o1', title: 'one', ...values })), acknowledgement('items', 'id', undefined)),
			insertContext,
		)

	test('a Date binds as ISO text, a boolean as 1 or 0, a safe bigint as a number', async () => {
		const at = new Date('2026-03-04T05:06:07.891Z')
		expect(await insertValues({ at, done: true, n: 9_007_199_254_740_991n })).toEqual([{ id: 'i1' }])
		await session.run(
			insertNode('items', new Map(Object.entries({ id: 'i2', org: 'o1', title: 'two', done: false })), acknowledgement('items', 'id', undefined)),
			insertContext,
		)
		expect(storage.sql.exec('select id, at, done, n from items order by id').toArray()).toEqual([
			{ id: 'i1', at: '2026-03-04T05:06:07.891Z', done: 1, n: 9_007_199_254_740_991 },
			{ id: 'i2', at: null, done: 0, n: null },
		])
	})

	test('an invalid Date and an unsafe bigint are refused before they reach the database', async () => {
		const refused: Record<string, Date | bigint>[] = [{ at: new Date(Number.NaN) }, { n: 9_007_199_254_740_992n }]
		for (const values of refused) {
			const error = await failure(insertValues(values))
			expect(error).toBeInstanceOf(QueryRefusedError)
			expect(error instanceof QueryRefusedError && error.reason).toBe('invalid_value')
		}
		expect(statements).toEqual([])
		expect(ids()).toEqual([])
	})
})

describe('errors', () => {
	const SECRET = 'secret-row-value'

	async function refusal(text: string, parameters: (string | null)[]): Promise<DatabaseError> {
		const error = await failure(runFixedStatement(session, text, parameters))
		if (!(error instanceof DatabaseError)) {
			throw new Error('expected a DatabaseError')
		}
		expect(error.message).not.toContain(SECRET)
		expect(error.sqliteMessage ?? '').not.toContain(SECRET)
		return error
	}

	test('a constraint failure maps to its SQLSTATE, and the error names no row value', async () => {
		await runFixedStatement(session, "insert into items (id, org, title) values (?, 'o1', ?)", [SECRET, SECRET])
		const insert = 'insert into items (id, org, title) values (?, ?, ?)'
		expect((await refusal(insert, [SECRET, 'o1', 'other'])).sqlState).toBe('23505')
		expect((await refusal(insert, ['i2', 'o1', SECRET])).sqlState).toBe('23505')
		expect((await refusal(insert, ['i3', SECRET, 'third'])).sqlState).toBe('23503')
		expect((await refusal(insert, ['i4', 'o1', `${SECRET}-longer-than-twenty`])).sqlState).toBe('23514')
		expect((await refusal(insert, ['i5', 'o1', null])).sqlState).toBe('23502')
	})

	test("any other failure carries no SQLSTATE, only SQLite's code and message", async () => {
		expect(await refusal('select * from missing', [])).toMatchObject({
			sqlState: null,
			sqliteCode: 'SQLITE_ERROR',
			sqliteMessage: 'no such table: missing',
		})
	})

	test('a message that may quote a value is left out, and the code stays', async () => {
		expect(await refusal("select json_extract('{}', ?)", [SECRET])).toMatchObject({ sqliteCode: 'SQLITE_ERROR', sqliteMessage: null })
	})

	test("a trigger's own message is left out, whatever it starts with", async () => {
		const triggered = new BunDatabase(':memory:')
		triggered.run('create table notes (title text)')
		triggered.run("create trigger refuse before insert on notes begin select raise(abort, 'CHECK constraint failed: ' || new.title); end")
		session = sessionOf({ database: openSqlite(bunSqliteStorage(triggered)) })
		// Also one that ends as workerd writes a code.
		for (const title of [SECRET, `${SECRET}: SQLITE_CONSTRAINT_CHECK`]) {
			expect(await refusal('insert into notes (title) values (?)', [title])).toMatchObject({
				sqliteCode: 'SQLITE_CONSTRAINT_TRIGGER',
				sqliteMessage: null,
			})
		}
	})

	test('a COMMIT refused for a deferred foreign key carries the SQLSTATE, code and message', async () => {
		storage.sql.exec('create table notes (id text primary key, item text references items (id) deferrable initially deferred)')
		const refused = await failure(session.transaction((tx) => runFixedStatement(tx, "insert into notes (id, item) values ('n1', 'missing')", [])))
		expect(refused).toBeInstanceOf(DatabaseError)
		expect(refused).toMatchObject({ sqlState: '23503', sqliteCode: 'SQLITE_CONSTRAINT_FOREIGNKEY', sqliteMessage: 'FOREIGN KEY constraint failed' })
	})

	test("the code and message are read from workerd's text, whichever form it has", async () => {
		const thrown = async (message: string): Promise<unknown> => {
			const inner = bunSqliteStorage()
			const failing = openSqlite({
				sql: {
					exec: () => {
						throw new Error(message)
					},
				},
				transaction: (closure) => inner.transaction(closure),
				transactionSync: (closure) => inner.transactionSync(closure),
			})
			return await failure(runFixedStatement(sessionOf({ database: failing }), 'select 1', []))
		}
		const unique = 'UNIQUE constraint failed: items.title'
		expect(await thrown(`${unique}: SQLITE_CONSTRAINT`)).toMatchObject({ sqlState: '23505', sqliteCode: 'SQLITE_CONSTRAINT', sqliteMessage: null })
		expect(await thrown(`${unique}: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)`)).toMatchObject({
			sqlState: '23505',
			sqliteCode: 'SQLITE_CONSTRAINT_UNIQUE',
			sqliteMessage: unique,
		})
		expect(await thrown(`no such column: ${SECRET} at offset 7: SQLITE_ERROR`)).toMatchObject({ sqliteCode: 'SQLITE_ERROR', sqliteMessage: null })
		expect(await thrown('the object was reset')).toMatchObject({
			sqliteCode: null,
			sqliteMessage: null,
			message: 'the database could not run the statement',
		})
	})
})

describe('the engine', () => {
	test("the compiler's prototype chain is frozen", () => {
		expect(Object.isFrozen(SqliteQueryCompiler.prototype)).toBe(true)
		expect(() => {
			Object.defineProperty(SqliteQueryCompiler.prototype, 'compileQuery', { value: () => undefined })
		}).toThrow(TypeError)
	})

	test('sql.exec refuses transaction statements, as workerd does', () => {
		for (
			const text of ['BEGIN', 'begin transaction', 'COMMIT', 'end', 'ROLLBACK', 'SAVEPOINT s', 'RELEASE s', 'select 1; commit', '-- a comment\nbegin']
		) {
			expect(() => bunSqliteStorage().sql.exec(text)).toThrow()
		}
	})

	test('sql.exec runs every statement of a text and answers the rows of the last, as workerd does', () => {
		const fresh = bunSqliteStorage()
		const added = fresh.sql.exec(
			"CREATE TABLE notes (id INTEGER PRIMARY KEY);\nALTER TABLE notes ADD COLUMN state TEXT CHECK (state IN ('draft', 'sent'));\nALTER TABLE notes ADD COLUMN body TEXT; -- the last\n",
		)
		expect(added.toArray()).toEqual([])
		const columns = fresh.sql.exec('SELECT name FROM pragma_table_info(?) ORDER BY cid', 'notes').toArray()
		expect(columns.map((column) => column['name'])).toEqual(['id', 'state', 'body'])
		const inserted = fresh.sql.exec("INSERT INTO notes (id, body) VALUES (1, 'a;b'); /* ; */ SELECT body FROM notes")
		expect(inserted.toArray()).toEqual([{ body: 'a;b' }])
		expect(inserted.rowsWritten).toBe(1)
	})

	test('transactionSync commits what it wrote, or nothing when it throws', () => {
		expect(() =>
			storage.transactionSync(() => {
				storage.sql.exec("insert into items (id, org, title) values ('i1', 'o1', 'one')")
				throw new Error('failed')
			})
		).toThrow('failed')
		expect(ids()).toEqual([])
		storage.transactionSync(() => storage.sql.exec("insert into items (id, org, title) values ('i1', 'o1', 'one')"))
		expect(ids()).toEqual(['i1'])
	})
})

describe("a read of the framework's own beside an invocation's transaction", () => {
	test('runs outside a transaction that is not open, which then opens after it, and inside an open one', async () => {
		const invocation = new InvocationTransaction(database, true)
		const steps: string[] = []
		const gate = Promise.withResolvers<void>()
		const outside = invocation.read(async (using) => {
			expect(using).toBeUndefined()
			await gate.promise
			steps.push('read')
		})
		const opened = invocation.session().then((own) => {
			steps.push('opened')
			return own
		})
		// Started after the transaction was asked for, so it waits for it rather than take a connection beside it.
		const inside = invocation.read((using) => Promise.resolve(using))
		await Bun.sleep(5)
		expect(steps).toEqual([])
		gate.resolve()
		await outside
		expect(await inside).toBe(await opened)
		expect(steps).toEqual(['read', 'opened'])
		await invocation.commit()
		expect(await invocation.read((using) => Promise.resolve(using))).toBeUndefined()
	})

	test('that fails lets the transaction open, and an invocation that ends meanwhile gives its connection back', async () => {
		const failing = new InvocationTransaction(database, true)
		const failed = failing.read(() => Promise.reject(new Error('read failed')))
		const opened = failing.session()
		await expect(failed).rejects.toThrow('read failed')
		await opened
		await failing.rollback()
		expect(failing.released).toBe(true)

		const ending = new InvocationTransaction(database, true)
		const gate = Promise.withResolvers<void>()
		const outside = ending.read(() => gate.promise)
		const late = ending.session()
		const ended = ending.rollback()
		gate.resolve()
		await Promise.all([outside, late, ended])
		expect(ending.released).toBe(true)
	})
})

describe('an invocation encloses its work in the transaction on SQLite', () => {
	const insertItem = (into: Session, id: string) => runFixedStatement(into, "insert into items (id, org, title) values (?1, 'o1', ?1)", [id])
	const ids = () => storage.sql.exec('select id from items order by id').toArray().map((row) => row['id'])

	test('commit() decides, and the COMMIT runs once the work returned', async () => {
		const invocation = new InvocationTransaction(database, false)
		const answer = await invocation.enclose(async () => {
			await insertItem(await invocation.session(), 'a')
			// The handler awaits its own I/O inside the transaction.
			await new Promise((resolve) => setTimeout(resolve, 5))
			await insertItem(await invocation.session(), 'b')
			await invocation.commit()
			return 'answered'
		}, { site: 'test', held: () => {} })
		expect(answer).toBe('answered')
		expect(ids()).toEqual(['a', 'b'])
		expect(invocation.ended).toBe(true)
		expect(invocation.released).toBe(true)
		await invocation.rollback()
		expect(ids()).toEqual(['a', 'b'])
	})

	test('rollback() inside the work discards what it wrote, and the work still answers', async () => {
		const invocation = new InvocationTransaction(database, false)
		const answer = await invocation.enclose(async () => {
			await insertItem(await invocation.session(), 'a')
			await invocation.rollback()
			return 'refused'
		}, { site: 'test', held: () => {} })
		expect(answer).toBe('refused')
		expect(ids()).toEqual([])
	})

	test('work that throws, or returns without committing, keeps nothing', async () => {
		const thrown = new InvocationTransaction(database, false)
		await expect(thrown.enclose(async () => {
			await insertItem(await thrown.session(), 'a')
			throw new Error('handler failed')
		}, { site: 'test', held: () => {} })).rejects.toThrow('handler failed')
		const undecided = new InvocationTransaction(database, false)
		await undecided.enclose(async () => {
			await insertItem(await undecided.session(), 'b')
		}, { site: 'test', held: () => {} })
		expect(ids()).toEqual([])
	})

	test('a failed statement the handler caught makes commit() throw, and nothing commits', async () => {
		const invocation = new InvocationTransaction(database, false)
		await expect(invocation.enclose(async () => {
			const own = await invocation.session()
			await insertItem(own, 'a')
			await insertItem(own, 'a').catch(() => undefined)
			await invocation.commit()
		}, { site: 'test', held: () => {} })).rejects.toThrow(QueryRefusedError)
		expect(ids()).toEqual([])
	})

	test('a DatabaseError the storage throws for a statement or at a commit reaches the caller as thrown, with its class', async () => {
		// What the application object's write fence throws: dispatch answers it by its class, so nothing may rewrap it.
		class StorageRefusal extends DatabaseError {
			override name = 'StorageRefusal'

			constructor() {
				super(null)
			}
		}
		const refusal = new StorageRefusal()
		let refuseCommit = false
		const refusing = openSqlite({
			sql: {
				exec: (query, ...bindings) => {
					if (query.includes("'refused'")) {
						throw refusal
					}
					return storage.sql.exec(query, ...bindings)
				},
			},
			transaction: (closure) =>
				storage.transaction(async () => {
					const result = await closure()
					if (refuseCommit) {
						throw refusal
					}
					return result
				}),
			transactionSync: (closure) => storage.transactionSync(closure),
		})
		await expect(runFixedStatement(sessionOf({ database: refusing }), "select 'refused' as answer", [])).rejects.toBe(refusal)
		refuseCommit = true
		const invocation = new InvocationTransaction(refusing, false)
		await expect(invocation.enclose(async () => {
			await insertItem(await invocation.session(), 'a')
			await invocation.commit()
		}, { site: 'test', held: () => {} })).rejects.toBe(refusal)
		await expect(sessionOf({ database: refusing }).transaction((nested) => insertItem(nested, 'b'))).rejects.toBe(refusal)
		expect(ids()).toEqual([])
	})

	test('a framework transaction inside the work nests in it, and rolls back with it', async () => {
		const invocation = new InvocationTransaction(database, false)
		await invocation.enclose(async () => {
			await sessionOf({ database }).transaction((nested) => insertItem(nested, 'a'))
			await expect(
				sessionOf({ database }).transaction(async (nested) => {
					await insertItem(nested, 'b')
					throw new Error('nested failed')
				}),
			).rejects.toThrow('nested failed')
			expect(ids()).toEqual(['a'])
			await invocation.rollback()
		}, { site: 'test', held: () => {} })
		expect(ids()).toEqual([])
	})

	test('a statement after the work ended is refused', async () => {
		const invocation = new InvocationTransaction(database, false)
		const own = await invocation.enclose(async () => {
			const session = await invocation.session()
			await invocation.commit()
			return session
		}, { site: 'test', held: () => {} })
		await expect(insertItem(own, 'late')).rejects.toThrow(QueryRefusedError)
		await expect(invocation.session()).rejects.toThrow(QueryRefusedError)
	})
})

describe('a writing invocation measures how long it held the object', () => {
	const insertItem = (into: Session, id: string) => runFixedStatement(into, "insert into items (id, org, title) values (?1, 'o1', ?1)", [id])

	interface Watched {
		readonly logged: string[]
		readonly held: number[]
	}

	type Work = (invocation: InvocationTransaction, advance: (ms: number) => void) => Promise<void>

	/** Runs `work` in an enclosure on a clock the work advances, collecting the log lines and the reported holds. */
	async function watched(readOnly: boolean, work: Work): Promise<Watched> {
		let clock = 1_000_000
		const advance = (ms: number) => {
			clock += ms
		}
		const logged: string[] = []
		const held: number[] = []
		const invocation = new InvocationTransaction(database, readOnly, () => clock)
		const original = console.warn
		console.warn = (...args: unknown[]) => void logged.push(args.map(String).join(' '))
		try {
			await invocation.enclose(() => work(invocation, advance), { site: 'api.notes.create', held: (ms) => void held.push(ms) }).catch(() => undefined)
		} finally {
			console.warn = original
		}
		return { logged, held }
	}

	test('a hold over a second logs the site and the ms, and reports nothing below the threshold', async () => {
		const { logged, held } = await watched(false, async (invocation, advance) => {
			await insertItem(await invocation.session(), 'a')
			advance(TRANSACTION_HELD_LOG_MS + 500)
			await invocation.commit()
		})
		expect(logged).toEqual([`fabrika: api.notes.create: held its object's transaction for ${TRANSACTION_HELD_LOG_MS + 500} ms`])
		expect(held).toEqual([])
		expect(ids()).toEqual(['a'])
	})

	test('a hold over the threshold also reports its ms', async () => {
		const { logged, held } = await watched(false, async (invocation, advance) => {
			advance(TRANSACTION_HELD_REPORT_MS + 1)
			await invocation.commit()
		})
		expect(logged).toHaveLength(1)
		expect(held).toEqual([TRANSACTION_HELD_REPORT_MS + 1])
	})

	test('a fast hold logs and reports nothing', async () => {
		const { logged, held } = await watched(false, async (invocation, advance) => {
			advance(TRANSACTION_HELD_LOG_MS)
			await invocation.commit()
		})
		expect({ logged, held }).toEqual({ logged: [], held: [] })
	})

	test('a read-only invocation holds no transaction and is not measured', async () => {
		const { logged, held } = await watched(true, async (invocation, advance) => {
			advance(TRANSACTION_HELD_REPORT_MS * 2)
			await invocation.commit()
		})
		expect({ logged, held }).toEqual({ logged: [], held: [] })
	})

	test('a hold that rolls back is measured too, whether the work decided it or threw', async () => {
		const decided = await watched(false, async (invocation, advance) => {
			await insertItem(await invocation.session(), 'a')
			advance(TRANSACTION_HELD_REPORT_MS + 2)
			await invocation.rollback()
		})
		const thrown = await watched(false, async (invocation, advance) => {
			await insertItem(await invocation.session(), 'b')
			advance(TRANSACTION_HELD_REPORT_MS + 3)
			throw new Error('handler failed')
		})
		expect([decided.held, thrown.held]).toEqual([[TRANSACTION_HELD_REPORT_MS + 2], [TRANSACTION_HELD_REPORT_MS + 3]])
		expect(ids()).toEqual([])
	})

	/** A slow invocation that commits, then one that throws: each keeps its own answer, or its own error, and its rows. */
	async function settlesDespite(watch: HoldWatch): Promise<void> {
		let clock = 0
		const committed = new InvocationTransaction(database, false, () => clock)
		const answer = await committed.enclose(async () => {
			await insertItem(await committed.session(), 'a')
			clock += TRANSACTION_HELD_REPORT_MS + 1
			await committed.commit()
			return 'answered'
		}, watch)
		expect(answer).toBe('answered')
		const handlerError = new Error('handler failed')
		const failed = new InvocationTransaction(database, false, () => clock)
		const outcome = failed.enclose(async () => {
			await insertItem(await failed.session(), 'b')
			clock += TRANSACTION_HELD_REPORT_MS + 1
			throw handlerError
		}, watch)
		await expect(outcome).rejects.toBe(handlerError)
		expect(ids()).toEqual(['a'])
	}

	test('a watch that throws changes neither the answer, the error, nor what committed', async () => {
		const original = console.warn
		console.warn = () => {}
		try {
			await settlesDespite({
				site: 'api.notes.create',
				held: () => {
					throw new Error('report failed')
				},
			})
		} finally {
			console.warn = original
		}
	})

	test('a log line that throws changes nothing either, and the hold is still reported', async () => {
		const held: number[] = []
		const original = console.warn
		console.warn = () => {
			throw new Error('log failed')
		}
		try {
			await settlesDespite({ site: 'api.notes.create', held: (ms) => void held.push(ms) })
		} finally {
			console.warn = original
		}
		expect(held).toEqual([TRANSACTION_HELD_REPORT_MS + 1, TRANSACTION_HELD_REPORT_MS + 1])
	})
})
