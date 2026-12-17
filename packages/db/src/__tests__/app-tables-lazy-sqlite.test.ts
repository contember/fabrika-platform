// `ctx.db.app` lists every table it lists today, and builds a table's handle on its first read only: a handler reads a
// few tables of many. A name it does not list is still absent, the record is still frozen, and an operation the
// capability does not reach is still refused when called.

import { beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { CapabilityError } from '../errors'
import { bindScopedDatabase, type DataAccess, dataAccessOf, type DataHandles, type DataSite } from '../framework'
import type { DataKind } from '../orm-types'
import * as policy from '../policy'
import { defineTables } from '../policy'
import { openSqlite } from '../sqlite'
import { bunSqliteStorage } from '../sqlite-bun'
import { scoped } from '../store'
import type { TypedColumnList } from '../vocabulary-tables'
import { TestAuthority } from './fixtures/authority'

const vocabulary = {
	app: 'desk',
	dimensions: { branch: {} },
	actions: { 'desks.read': 'Read the desks', 'entries.write': 'Write the entries', 'branches.read': 'Read the branches' },
	roles: {},
} as const

interface DB {
	desks: { id: string; label: string }
	entries: { id: string; amount: number }
	branches: { id: string; name: string }
}

const columns: TypedColumnList<DB> = {
	desks: { columns: ['id', 'label'], foreignKeys: [] },
	entries: { columns: ['id', 'amount'], foreignKeys: [] },
	branches: { columns: ['id', 'name'], foreignKeys: [] },
}

const tables = defineTables(vocabulary, columns)({
	desks: { scope: { app: 'the desks' }, actions: { read: 'desks.read' } },
	entries: { scope: { app: 'the entries' }, actions: { read: 'entries.write', insert: 'entries.write' }, insert: ['amount'] },
	branches: { scope: { dimension: 'branch' }, actions: { read: 'branches.read' } },
})

const alice = new TestAuthority('user:alice')
let data: DataAccess

beforeEach(() => {
	const storage = bunSqliteStorage()
	storage.sql.exec('create table desks (id text not null primary key, label text not null)')
	storage.sql.exec('create table entries (id text not null primary key, amount integer not null)')
	storage.sql.exec('create table branches (id text not null primary key, name text not null)')
	storage.sql.exec("insert into desks (id, label) values ('d1', 'one'), ('d2', 'two')")
	const layer = scoped(tables)
	bindScopedDatabase(layer, { database: openSqlite(storage), capabilities: alice })
	data = dataAccessOf(layer)
})

async function invoke<T>(kind: DataKind, work: (handles: DataHandles) => Promise<T>, extra: Partial<DataSite> = {}): Promise<T> {
	const transaction = data.invocation(kind === 'query')
	const site: DataSite = { kind, unscoped: {}, principal: 'user:alice', check: () => undefined, session: () => transaction.session(), ...extra }
	try {
		const result = await work(data.handles(site))
		await transaction.commit()
		return result
	} catch (error) {
		await transaction.rollback()
		throw error
	}
}

function method(handle: object, table: string, name: string): (...args: unknown[]) => Promise<unknown> {
	const rows: unknown = Reflect.get(handle, table)
	const found: unknown = typeof rows === 'object' && rows !== null ? Reflect.get(rows, name) : undefined
	if (typeof found !== 'function') {
		throw new TypeError(`${table}.${name} is not a method of the handle`)
	}
	return (...args: unknown[]) => Promise.resolve(Reflect.apply(found, rows, args))
}

describe('ctx.db.app builds a table handle on its first read', () => {
	test('it lists the application and record tables, and no other name', async () => {
		await invoke('query', async (db) => {
			const app = db.app(alice.app('desks.read'))
			expect(Object.keys(app).sort()).toEqual(['branches', 'desks', 'entries'])
			expect('nope' in app).toBe(false)
			expect(Reflect.get(app, 'nope')).toBeUndefined()
			expect(Reflect.get(app, '__proto__')).toBe(Object.prototype)
		})
	})

	test('a public site lists the application tables alone', async () => {
		await invoke('query', async (db) => {
			expect(Object.keys(db.app(alice.publicApp('desks.read'))).sort()).toEqual(['desks', 'entries'])
		}, { public: true })
	})

	test('a scoped capability lists the application tables alone', async () => {
		await invoke('query', async (db) => {
			expect(Object.keys(db.app(alice.ref('branch', 'branches.read', 'b1'))).sort()).toEqual(['desks', 'entries'])
		})
	})

	test('a table answers the same handle on every read, and reads its rows', async () => {
		await invoke('query', async (db) => {
			const app = db.app(alice.app('desks.read'))
			expect(Reflect.get(app, 'desks')).toBe(Reflect.get(app, 'desks'))
			const page: unknown = await method(app, 'desks', 'list')()
			expect(page).toMatchObject({ items: [{ id: 'd1' }, { id: 'd2' }] })
		})
	})

	test('the record is frozen: no table is added, replaced or redefined', async () => {
		await invoke('query', async (db) => {
			const app = db.app(alice.app('desks.read'))
			expect(Object.isFrozen(app)).toBe(true)
			expect(Reflect.set(app, 'desks', {})).toBe(false)
			expect(Reflect.set(app, 'extra', {})).toBe(false)
			expect(Reflect.defineProperty(app, 'desks', { value: {} })).toBe(false)
			expect(Reflect.deleteProperty(app, 'entries')).toBe(false)
		})
	})

	test('an operation the capability does not reach is refused when called', async () => {
		await invoke('mutation', async (db) => {
			const insert = method(db.app(alice.app('desks.read')), 'entries', 'insert')
			await expect(insert({ amount: 1 })).rejects.toThrow(CapabilityError)
		})
	})

	test('no table context is built before a table is read, and one per table read', async () => {
		// Each request reads a table no earlier one read: a layer may keep a context once built.
		const built = spyOn(policy, 'pathWriters')
		try {
			await invoke('query', async (db) => {
				const app = db.app(alice.app('desks.read'))
				expect(Object.keys(app)).toHaveLength(3)
				expect(built).toHaveBeenCalledTimes(0)
				Reflect.get(app, 'desks')
				expect(built).toHaveBeenCalledTimes(1)
				Reflect.get(app, 'desks')
				expect(built).toHaveBeenCalledTimes(1)
			})
			await invoke('query', async (db) => {
				const scopedApp = db.app(alice.ref('branch', 'branches.read', 'b1'))
				expect(Object.keys(scopedApp)).toHaveLength(2)
				expect(built).toHaveBeenCalledTimes(1)
				Reflect.get(scopedApp, 'entries')
				expect(built).toHaveBeenCalledTimes(2)
			})
		} finally {
			built.mockRestore()
		}
	})

	test('a site is public or not as it was when the record was built', async () => {
		const inherited = { public: false }
		const transaction = data.invocation(true)
		const site: DataSite = { kind: 'query', unscoped: {}, principal: 'user:alice', check: () => undefined, session: () => transaction.session() }
		Object.setPrototypeOf(site, inherited)
		const app = data.handles(site).app(alice.app('desks.read'))
		inherited.public = true
		try {
			expect(await method(app, 'desks', 'all')()).toHaveLength(2)
		} finally {
			await transaction.rollback()
		}
	})

	test('an inherited writable on Object.prototype neither breaks the record nor makes it writable', async () => {
		const prototype: object = Object.prototype
		Object.defineProperty(prototype, 'writable', { value: true, configurable: true })
		try {
			await invoke('query', async (db) => {
				const app = db.app(alice.app('desks.read'))
				expect(Reflect.set(app, 'desks', {})).toBe(false)
				expect(Reflect.get(app, 'desks')).toBe(Reflect.get(app, 'desks'))
			})
		} finally {
			Reflect.deleteProperty(prototype, 'writable')
		}
	})
})
