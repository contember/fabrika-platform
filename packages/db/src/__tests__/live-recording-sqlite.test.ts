// Every read a handle offers says what it read (ADR-0106): a page is told only of what its query recorded, so a method
// that lost its recording would leave the page stale and fail nothing. The handles are walked, not listed by hand: a method
// this test does not know fails it until somebody says whether it reads.

import { beforeEach, describe, expect, test } from 'bun:test'
import type { CapabilityGrant } from '../capability'
import { bindScopedDatabase, type DataAccess, dataAccessOf, type DataHandles, type DataSite } from '../framework'
import { defineTables } from '../policy'
import { openSqlite } from '../sqlite'
import { bunSqliteStorage } from '../sqlite-bun'
import { scoped } from '../store'
import type { TypedColumnList } from '../vocabulary-tables'
import { TestAuthority } from './fixtures/authority'

const vocabulary = {
	app: 'library',
	dimensions: { branch: {}, shelf: { in: 'branch' } },
	actions: { 'books.read': 'Read the books' },
	roles: {},
} as const

interface DB {
	branches: { id: string; name: string }
	shelves: { id: string; branch_id: string }
	books: { id: string; shelf_id: string; branch_id: string; title: string }
	notices: { id: string; title: string }
	languages: { code: string }
}

const columns: TypedColumnList<DB> = {
	branches: { columns: ['id', 'name'], foreignKeys: [] },
	shelves: { columns: ['id', 'branch_id'], foreignKeys: [{ columns: ['branch_id'], table: 'branches', references: ['id'] }] },
	books: {
		columns: ['id', 'shelf_id', 'branch_id', 'title'],
		foreignKeys: [{ columns: ['shelf_id', 'branch_id'], table: 'shelves', references: ['id', 'branch_id'] }],
	},
	notices: { columns: ['id', 'title'], foreignKeys: [] },
	languages: { columns: ['code'], foreignKeys: [] },
}

const actions = { read: 'books.read' } as const
const tables = defineTables(vocabulary, columns)({
	branches: { scope: { dimension: 'branch' }, actions },
	shelves: { scope: { dimension: 'shelf', in: { dimension: 'branch', column: 'branch_id' } }, actions },
	books: { scope: { child: 'shelves' }, actions },
	notices: { scope: { app: 'what everybody reads' }, actions },
	languages: { scope: { reference: 'the languages a book is in' }, actions },
})

const alice = new TestAuthority('user:alice')
let data: DataAccess
let storage: ReturnType<typeof bunSqliteStorage>

beforeEach(() => {
	storage = bunSqliteStorage()
	for (
		const sql of [
			'create table branches (id text not null primary key, name text not null)',
			'create table shelves (id text not null primary key, branch_id text not null, unique (id, branch_id))',
			'create table books (id text not null primary key, shelf_id text not null, branch_id text not null, title text not null)',
			'create table notices (id text not null primary key, title text not null)',
			'create table languages (code text not null primary key)',
			"insert into branches values ('b1', 'North')",
			"insert into shelves values ('s1', 'b1')",
			"insert into books values ('k1', 's1', 'b1', 'One')",
			"insert into notices values ('n1', 'Closed')",
			"insert into languages values ('cs')",
		]
	) storage.sql.exec(sql)
	const layer = scoped(tables)
	bindScopedDatabase(layer, { database: openSqlite(storage), capabilities: alice })
	data = dataAccessOf(layer)
})

const KEYS: Readonly<Record<string, string>> = { branches: 'b1', shelves: 's1', books: 'k1', notices: 'n1' }
/** What each read takes; `get` of the target itself takes nothing. */
const READS: Readonly<Record<string, (table: string, own: boolean) => readonly unknown[]>> = {
	list: () => [],
	all: () => [],
	count: () => [],
	aggregate: () => [{ count: true }],
	get: (table, own) => own ? [] : [KEYS[table]],
}
/** What a query cannot call, so no page waits for its answer. */
const WRITES = ['getForUpdate', 'claim', 'insert', 'update', 'remove']

interface Method {
	readonly table: string
	readonly name: string
	/** Of the target's own row, which it takes no key of. */
	readonly own: boolean
	readonly call: (...args: readonly unknown[]) => unknown
}

/** The functions of `handle`, each with the table it is of; `own` is the table of the target's own row. */
function methods(handle: object, own: string | null): readonly Method[] {
	const found: Method[] = []
	const add = (on: object, table: string, isOwn: boolean): void => {
		for (const [name, method] of Object.entries(on)) {
			if (typeof method === 'function') found.push({ table, name, own: isOwn, call: (...args) => Reflect.apply(method, on, args) })
		}
	}
	if (own !== null) add(handle, own, true)
	for (const [table, on] of Object.entries(handle)) {
		if (typeof on === 'object' && on !== null) add(on, table, false)
	}
	return found
}

const HANDLES: readonly {
	readonly name: string
	readonly own: string | null
	readonly of: (db: DataHandles) => object | undefined
	/** What the read is of, as the policy names topics by; `null` where no capability bounds it. */
	readonly by: CapabilityGrant['kind'] | null
	readonly reads: readonly string[]
}[] = [
	{
		name: 'ctx.db.target of a branch',
		own: 'branches',
		of: (db) => db.target(alice.ref('branch', 'books.read', 'b1'), 'on'),
		by: 'ref',
		reads: ['branches.get', 'shelves.all', 'shelves.list'],
	},
	{
		name: 'ctx.db.target of a shelf',
		own: 'shelves',
		of: (db) => db.target(alice.ref('shelf', 'books.read', 's1', { branch: 'b1' }), 'in'),
		by: 'ref',
		reads: ['books.all', 'books.get', 'books.list', 'shelves.get'],
	},
	{
		name: 'ctx.db.within',
		own: null,
		of: (db) => db.within(alice.within('branch', 'books.read', ['b1'])),
		by: 'within',
		reads: ['books', 'branches', 'shelves'].flatMap((table) => ['aggregate', 'all', 'count', 'list'].map((name) => `${table}.${name}`)),
	},
	{
		name: 'ctx.db.app',
		own: null,
		of: (db) => db.app(alice.app('books.read')),
		by: 'app',
		reads: [
			...['books', 'branches', 'notices', 'shelves'].flatMap((table) => ['aggregate', 'all', 'count', 'list'].map((name) => `${table}.${name}`)),
			'notices.get',
		],
	},
	{
		name: 'ctx.db.app of a query with a target',
		own: null,
		of: (db) => db.app(alice.ref('branch', 'books.read', 'b1')),
		by: 'ref',
		reads: ['aggregate', 'all', 'count', 'get', 'list'].map((name) => `notices.${name}`),
	},
	{ name: 'ctx.db.reference', own: null, of: (db) => db.reference, by: null, reads: ['all', 'count', 'list'].map((name) => `languages.${name}`) },
	{
		name: 'ctx.db.unscoped',
		own: null,
		of: (db) => db.unscoped,
		by: null,
		reads: ['books', 'notices'].flatMap((table) => ['aggregate', 'all', 'count', 'get', 'list'].map((name) => `${table}.${name}`)),
	},
]

interface Heard {
	readonly read: [table: string, by: CapabilityGrant['kind'] | null][]
	readonly held: CapabilityGrant['kind'][]
}

async function query<T>(work: (db: DataHandles, heard: Heard) => Promise<T>): Promise<T> {
	const transaction = data.invocation(true)
	const heard: Heard = { read: [], held: [] }
	const site: DataSite = {
		kind: 'query',
		unscoped: { books: 'read', notices: 'read' },
		principal: 'user:alice',
		check: () => undefined,
		session: () => transaction.session(),
		reads: {
			held: (grant) => void heard.held.push(grant.kind),
			read: (table, grant) => void heard.read.push([table, grant?.kind ?? null]),
		},
	}
	try {
		return await work(data.handles(site), heard)
	} finally {
		await transaction.rollback()
	}
}

describe('every read says what it read', () => {
	test.each(HANDLES.map((handle) => [handle.name, handle] as const))('%s', async (_name, { own, of, by, reads }) => {
		await query(async (db, heard) => {
			const handle = of(db)
			if (handle === undefined) throw new Error('the site has no such handle')
			// What the site may ask by, whether it reads with it or not: with the capability a page's right to ask ends.
			expect(heard.held).toEqual(by === null ? [] : [by])
			const found: string[] = []
			for (const { table, name, own: target, call } of methods(handle, own)) {
				if (WRITES.includes(name)) continue
				const args = READS[name]
				if (args === undefined) throw new Error(`${table}.${name}: say in this test whether it reads`)
				found.push(`${table}.${name}`)
				heard.read.length = 0
				await call(...args(table, target))
				expect(heard.read, `${table}.${name}`).toEqual([[table, by]])
			}
			expect(found.sort()).toEqual([...reads].sort())
		})
	})

	test('a row that is not there was read too, and what is refused was not', async () => {
		await query(async (db, heard) => {
			const notices = methods(db.app(alice.app('books.read')), null).filter(({ table }) => table === 'notices')
			const call = async (name: string, ...args: readonly unknown[]) => await notices.find((method) => method.name === name)?.call(...args)
			await expect(call('get', 'gone')).rejects.toThrow('not found')
			expect(heard.read).toEqual([['notices', 'app']])
			heard.read.length = 0
			await expect(call('list', { where: [['nope', '=', 1]] })).rejects.toThrow()
			expect(heard.read).toEqual([])
		})
	})

	test('a read the database did not answer was one: whoever catches that shows an answer without it', async () => {
		await query(async (db, heard) => {
			const site = methods(db.app(alice.app('books.read')), null).find(({ table, name }) => table === 'books' && name === 'list')
			storage.sql.exec('drop table books')
			await expect(Promise.resolve(site?.call())).rejects.toThrow('the database')
			expect(heard.read).toEqual([['books', 'app']])
		})
	})
})
