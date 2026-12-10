// The mini-ORM on SQLite (ADR-0065), over a bun:sqlite stand-in for a Durable Object's storage: a handler reads and
// writes the values it does on Postgres — timestamps as `Date`, booleans as `true`/`false`, days as `YYYY-MM-DD`, a
// count as a number — a keyset page orders nulls as Postgres does, and `ctx.sql` reads and writes.

import { beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { z } from 'zod/v4'
import { runApplicationStatement } from '../database'
import { QueryRefusedError } from '../errors'
import { bindScopedDatabase, type DataAccess, dataAccessOf, type DataHandles, type DataSite } from '../framework'
import { SQLITE_FRAMEWORK_MIGRATIONS } from '../migrations-sqlite'
import { MAX_ALL_ROWS } from '../orm'
import type { DataKind } from '../orm-types'
import { openSqlite } from '../sqlite'
import { type BunSqliteStorage, bunSqliteStorage } from '../sqlite-bun'
import { scoped } from '../store'
import { TestAuthority } from './fixtures/authority'
import { sqliteMigration, sqliteTables } from './fixtures/sqlite-layer'

const alice = new TestAuthority('user:alice')
const HOLD = { site: 'test', held: () => {} }
let storage: BunSqliteStorage
let data: DataAccess

beforeEach(() => {
	storage = bunSqliteStorage()
	storage.sql.exec(SQLITE_FRAMEWORK_MIGRATIONS.map((file) => file.sql).join('\n'))
	storage.sql.exec(sqliteMigration)
	storage.sql.exec("insert into organizations (id, name) values ('o1', 'One'), ('o2', 'Two')")
	const layer = scoped(sqliteTables)
	bindScopedDatabase(layer, { database: openSqlite(storage), capabilities: alice })
	data = dataAccessOf(layer)
})

/** One invocation of `kind`, committed when `work` resolves and rolled back when it throws. */
async function invoke<T>(kind: DataKind, work: (handles: DataHandles) => Promise<T>): Promise<T> {
	const transaction = data.invocation(kind === 'query')
	const site: DataSite = {
		kind,
		unscoped: {},
		principal: 'user:alice',
		check() {
			if (transaction.ended) {
				throw new QueryRefusedError('ended', 'this invocation has ended')
			}
		},
		session: () => transaction.session(),
	}
	try {
		const result = await work(data.handles(site))
		await transaction.commit()
		return result
	} catch (error) {
		await transaction.rollback()
		throw error
	}
}

/** Calls `path` (`projects.list`, `get`) on an untyped handle, as the framework's typed `ctx.db` does. */
async function call(handle: unknown, path: string, ...args: unknown[]): Promise<unknown> {
	const parts = path.split('.')
	const name = parts.pop() ?? ''
	const target = parts.reduce<unknown>((node, part) => (typeof node === 'object' && node !== null ? Reflect.get(node, part) : undefined), handle)
	const method: unknown = typeof target === 'object' && target !== null ? Reflect.get(target, name) : undefined
	if (typeof method !== 'function') {
		throw new TypeError(`${path} is not a method of the handle`)
	}
	return Reflect.apply(method, target, args)
}

const organization = (action: string, id = 'o1') => alice.ref('organization', action, id)
const project = (action: string, id: string, org = 'o1') => alice.ref('project', action, id, { organization: org })
/** The part of an aggregate's `where` description these tests call. */
interface Condition {
	where(column: string, operator: string, value: unknown): Condition
}

const inOrganizations = (action: string, ids: readonly string[] = ['o1']) => alice.within('organization', action, ids)

function idOf(value: unknown): string {
	const id: unknown = typeof value === 'object' && value !== null ? Reflect.get(value, 'id') : undefined
	if (typeof id !== 'string') {
		throw new TypeError('the acknowledgement carries no id')
	}
	return id
}

function field(value: unknown, name: string): unknown {
	return typeof value === 'object' && value !== null ? Reflect.get(value, name) : undefined
}

function itemsOf(page: unknown): Record<string, unknown>[] {
	const items = field(page, 'items')
	return Array.isArray(items) ? items : []
}

async function insertProject(values: Record<string, unknown>, org = 'o1'): Promise<string> {
	return idOf(
		await invoke('mutation', (db) => call(db.target(organization('projects.write', org), 'in'), 'projects.insert', { name: 'p', ...values })),
	)
}

function stored(sql: string): Record<string, unknown>[] {
	return storage.sql.exec(sql).toArray()
}

describe('a JSON column (declared JSONB)', () => {
	const getSettings = async (id: string): Promise<unknown> =>
		field(await invoke('query', (db) => call(db.target(project('projects.read', id), 'on'), 'get')), 'settings')
	const update = (id: string, version: number, settings: unknown) =>
		invoke('mutation', (db) => call(db.target(project('projects.write', id), 'on'), 'update', { settings }, { expectVersion: version }))

	test('round-trips a JSON value through insert, get, update and list, stored as its text', async () => {
		const settings = { theme: 'dark', limits: [1, 2.5, -3], nested: { on: true, off: false, none: null }, quote: 'it\'s "x"' }
		const id = await insertProject({ settings })
		expect(await getSettings(id)).toEqual(settings)
		expect(stored(`select settings from projects where id = '${id}'`)).toEqual([{ settings: JSON.stringify(settings) }])

		const values: readonly unknown[] = [['a', { b: 1 }], 'plain text', '{"looks":"like json"}', 0, 12.5, false, []]
		for (const [index, value] of values.entries()) {
			await update(id, index + 1, value)
			expect(await getSettings(id)).toEqual(value)
		}
		await update(id, values.length + 1, null)
		expect(await getSettings(id)).toBeNull()
		expect(stored(`select settings from projects where id = '${id}'`)).toEqual([{ settings: null }])
		const [listed] = itemsOf(await invoke('query', (db) => call(db.within(inOrganizations('projects.read')), 'projects.list')))
		expect(listed).toMatchObject({ id, settings: null })
	})

	test("drops an object member that is undefined, as JSON.stringify does, and keeps the value's key order", async () => {
		const id = await insertProject({ settings: { b: 1, gone: undefined, a: 2 } })
		expect(stored(`select settings from projects where id = '${id}'`)).toEqual([{ settings: '{"b":1,"a":2}' }])
	})

	test('refuses a value JSON cannot hold, before anything is written', async () => {
		const cycle: Record<string, unknown> = {}
		cycle['self'] = cycle
		const accessor = Object.defineProperty({}, 'x', { get: () => 1, enumerable: true })
		let deep: unknown = 1
		for (let index = 0; index < 70; index++) deep = [deep]
		const refused: readonly [unknown, string][] = [
			[new Date(0), 'not an instance of a class'],
			[new Map(), 'not an instance of a class'],
			[{ at: new Date(0) }, 'not an instance of a class'],
			[Number.NaN, 'a number is finite'],
			[{ n: Number.POSITIVE_INFINITY }, 'a number is finite'],
			[[1, undefined], 'an array holds no undefined'],
			[10n, 'bigint is not JSON'],
			[{ f: () => 1 }, 'function is not JSON'],
			[{ [Symbol('s')]: 1 }, 'string keys only'],
			[accessor, 'x is an accessor'],
			[cycle, 'never containing itself'],
			[deep, 'nested at most 64 deep'],
			['a\u0000b', 'no NUL character and no lone surrogate'],
			[['\uD800'], 'no NUL character and no lone surrogate'],
			[{ '\uDC00x': 1 }, 'no NUL character and no lone surrogate'],
		]
		for (const [settings, message] of refused) {
			const error = await insertProject({ settings }).then(() => undefined, (rejected: unknown) => rejected)
			expect(error).toBeInstanceOf(QueryRefusedError)
			expect(field(error, 'reason')).toBe('invalid_value')
			expect(String(error)).toContain(`projects.settings takes a JSON value (`)
			expect(String(error)).toContain(message)
		}
		expect(stored('select count(*) as n from projects')).toEqual([{ n: 0 }])
	})

	test('a list neither compares nor orders by it', async () => {
		await insertProject({ settings: { a: 1 } })
		const list = (options: unknown) => invoke('query', (db) => call(db.within(inOrganizations('projects.read')), 'projects.list', options))
		await expect(list({ where: [['settings', '=', '{"a":1}']] })).rejects.toThrow(
			'settings of projects is a JSON column, which the data layer never compares; read a path of it with ctx.sql (->>)',
		)
		await expect(list({ where: [['settings', 'is', null]] })).rejects.toThrow('which the data layer never compares')
		await expect(list({ orderBy: [['settings', 'asc']] })).rejects.toThrow('which the data layer never orders by')
		const conflicting = invoke(
			'mutation',
			(db) =>
				call(db.target(organization('projects.write'), 'in'), 'projects.insert', { name: 'p', settings: { a: 1 } }, {
					onConflict: { columns: ['settings'], do: 'nothing' },
				}),
		)
		await expect(conflicting).rejects.toThrow('onConflict names settings, a JSON column of projects, which the data layer never compares')
	})

	test('a well-formed surrogate pair is written and read back', async () => {
		const id = await insertProject({ settings: { '😀': '😀' } })
		expect(await getSettings(id)).toEqual({ '😀': '😀' })
	})

	test('a number reads back as written, though JSONB has NUMERIC affinity; text that is not JSON is refused on read', async () => {
		const id = await insertProject({ settings: 7 })
		expect(stored(`select typeof(settings) as type from projects where id = '${id}'`)).toEqual([{ type: 'integer' }])
		expect(await getSettings(id)).toBe(7)
		storage.sql.exec(`update projects set settings = 'not json' where id = '${id}'`)
		await expect(getSettings(id)).rejects.toThrow('projects.settings came back as something other than JSON text')
	})
})

describe('a row reads back with the types it has on Postgres', () => {
	test('a timestamp, a boolean and a day round-trip through insert, get, update and list', async () => {
		const id = await insertProject({ archived: true, due_on: '2026-10-12', starts_at: new Date('2026-10-12T08:30:00.123Z'), rank: 3 })
		const read = await invoke('query', (db) => call(db.target(project('projects.read', id), 'on'), 'get'))
		expect(read).toMatchObject({
			id,
			organization_id: 'o1',
			archived: true,
			due_on: '2026-10-12',
			starts_at: new Date('2026-10-12T08:30:00.123Z'),
			rank: 3,
			version: 1,
		})
		expect(field(read, 'created_at')).toBeInstanceOf(Date)

		const saved = await invoke(
			'mutation',
			(db) => call(db.target(project('projects.write', id), 'on'), 'update', { archived: false, due_on: null, starts_at: null }, { expectVersion: 1 }),
		)
		expect(saved).toEqual({ id, version: 2 })
		const [listed] = itemsOf(await invoke('query', (db) => call(db.within(inOrganizations('projects.read')), 'projects.list')))
		expect(listed).toMatchObject({ id, archived: false, due_on: null, starts_at: null, version: 2 })
		expect(stored(`select archived, due_on, starts_at from projects where id = '${id}'`)).toEqual([{ archived: 0, due_on: null, starts_at: null }])
	})

	test('a child row reads its timestamp and boolean back the same way', async () => {
		const id = await insertProject({})
		const parent = project('projects.write', id)
		const event = idOf(
			await invoke('mutation', (db) => call(db.target(parent, 'on'), 'events.insert', { at: '2026-10-12T10:30:00+02:00', urgent: true })),
		)
		const read = await invoke('query', (db) => call(db.target(project('projects.read', id), 'on'), 'events.get', event))
		expect(read).toMatchObject({ id: event, at: new Date('2026-10-12T08:30:00.000Z'), urgent: true, note: null })
	})

	test('a write in another offset stores the same instant as UTC text, and sorts and compares by time', async () => {
		// 10:30+02:00 is 08:30Z, before 09:00Z; as written, its text would sort after it.
		const offset = await insertProject({ name: 'offset', starts_at: '2026-10-12T10:30:00+02:00' })
		const utc = await insertProject({ name: 'utc', starts_at: '2026-10-12T09:00:00Z' })
		expect(stored(`select starts_at from projects where id = '${offset}'`)).toEqual([{ starts_at: '2026-10-12T08:30:00.000Z' }])
		const read = await invoke('query', (db) => call(db.target(project('projects.read', offset), 'on'), 'get'))
		expect(field(read, 'starts_at')).toEqual(new Date('2026-10-12T08:30:00.000Z'))

		const within = inOrganizations('projects.read')
		const ordered = await invoke('query', (db) => call(db.within(within), 'projects.list', { orderBy: [['starts_at', 'asc']] }))
		expect(itemsOf(ordered).map((row) => row['name'])).toEqual(['offset', 'utc'])
		// 10:45+02:00 is 08:45Z: only the offset row is before it.
		const before = await invoke('query', (db) => call(db.within(within), 'projects.list', { where: [['starts_at', '<', '2026-10-12T10:45:00+02:00']] }))
		expect(itemsOf(before).map((row) => row['id'])).toEqual([offset])
		const inList = await invoke(
			'query',
			(db) =>
				call(db.within(within), 'projects.list', { where: [['starts_at', 'in', ['2026-10-12T11:00:00+02:00', new Date('2026-10-12T08:30:00Z')]]] }),
		)
		expect(itemsOf(inList).map((row) => row['id']).sort()).toEqual([offset, utc].sort())
	})

	test('a timestamp write or comparison is refused for text that is not ISO 8601 with an offset, before anything is sent', async () => {
		await expect(insertProject({ starts_at: '2026-10-12 08:30:00' })).rejects.toThrow('takes a Date or ISO 8601 text with Z or an offset')
		await expect(insertProject({ starts_at: new Date('9999-12-31T23:00:00-02:00') })).rejects.toThrow('outside the years 0000-9999 UTC')
		await expect(invoke('query', (db) => call(db.within(inOrganizations('projects.read')), 'projects.list', { where: [['starts_at', '>', 'now']] })))
			.rejects.toThrow('takes a Date or ISO 8601 text with Z or an offset')
		expect(stored('select count(*) as n from projects')).toEqual([{ n: 0 }])
	})

	test('a stored value outside the column type form is refused, not answered as text or a number', async () => {
		const id = await insertProject({})
		storage.sql.exec(`update projects set starts_at = '2026-10-12 08:30:00' where id = '${id}'`)
		await expect(invoke('query', (db) => call(db.target(project('projects.read', id), 'on'), 'get'))).rejects.toThrow(
			'projects.starts_at came back as something other than UTC ISO text',
		)
		storage.sql.exec(`update projects set starts_at = null, archived = 2 where id = '${id}'`)
		await expect(invoke('query', (db) => call(db.target(project('projects.read', id), 'on'), 'get'))).rejects.toThrow(
			'projects.archived came back as something other than 0 or 1',
		)
	})

	test('a boolean and a day filter as on Postgres', async () => {
		const archived = await insertProject({ archived: true, due_on: '2026-10-01' })
		const open = await insertProject({ archived: false, due_on: '2026-10-20' })
		const within = inOrganizations('projects.read')
		const ids = async (where: unknown) =>
			itemsOf(await invoke('query', (db) => call(db.within(within), 'projects.list', { where }))).map((row) => row['id'])
		expect(await ids([['archived', '=', true]])).toEqual([archived])
		expect(await ids([['archived', '=', false]])).toEqual([open])
		expect(await ids([['due_on', '>=', '2026-10-12']])).toEqual([open])
	})

	test('a null test filters list and count as on Postgres, a timestamp column included', async () => {
		const unset = await insertProject({ rank: null })
		const set = await insertProject({ rank: 2, starts_at: '2026-10-12T08:30:00Z' })
		const within = inOrganizations('projects.read')
		const ids = async (where: unknown) =>
			itemsOf(await invoke('query', (db) => call(db.within(within), 'projects.list', { where }))).map((row) => row['id'])
		expect(await ids([['rank', 'is', null]])).toEqual([unset])
		expect(await ids([['rank', 'is not', null]])).toEqual([set])
		expect(await ids([['starts_at', 'is', null]])).toEqual([unset])
		expect(await ids([['starts_at', 'is not', null], ['rank', '=', 2]])).toEqual([set])
		expect(await invoke('query', (db) => call(db.within(within), 'projects.count', { where: [['starts_at', 'is', null]] }))).toBe(1)
		await expect(invoke('query', (db) => call(db.within(within), 'projects.list', { where: [['rank', 'is', 2]] }))).rejects.toThrow(
			'is takes null only',
		)
	})

	test('count is a number, and an aggregate answers count and an integer sum as text, as Postgres does', async () => {
		await insertProject({ archived: true, rank: 2, starts_at: '2026-10-12T08:00:00Z' })
		await insertProject({ archived: true, rank: 5, starts_at: '2026-10-12T09:00:00Z' })
		await insertProject({ archived: false, rank: null })
		const within = inOrganizations('projects.read')
		expect(await invoke('query', (db) => call(db.within(within), 'projects.count'))).toBe(3)
		expect(await invoke('query', (db) => call(db.within(within), 'projects.count', { where: [['archived', '=', true]] }))).toBe(2)
		const groups = await invoke(
			'query',
			(db) =>
				call(db.within(within), 'projects.aggregate', { groupBy: ['archived'], count: true, sum: ['rank'], min: ['starts_at'], max: ['starts_at'] }),
		)
		const sorted = Array.isArray(groups) ? [...groups].sort((a, b) => Number(field(a, 'archived')) - Number(field(b, 'archived'))) : []
		expect(sorted).toEqual([
			{ archived: false, count: '1', sum_rank: null, min_starts_at: null, max_starts_at: null },
			{
				archived: true,
				count: '2',
				sum_rank: '7',
				min_starts_at: new Date('2026-10-12T08:00:00.000Z'),
				max_starts_at: new Date('2026-10-12T09:00:00.000Z'),
			},
		])
		const empty = await invoke('query', (db) => call(db.within(inOrganizations('projects.read', ['o2'])), 'projects.aggregate', { count: true }))
		expect(empty).toEqual([{ count: '0' }])
	})
})

describe('a keyset page over a nullable column', () => {
	/** Every page of the list, `limit` rows at a time, as the names of its rows. */
	async function pages(orderBy: unknown, limit: number): Promise<string[][]> {
		const within = inOrganizations('projects.read')
		const all: string[][] = []
		let after: unknown
		do {
			const page = await invoke('query', (db) => call(db.within(within), 'projects.list', { orderBy, limit, ...(after === undefined ? {} : { after }) }))
			all.push(itemsOf(page).map((row) => String(row['name'])))
			after = field(page, 'next')
		} while (after !== null)
		return all
	}

	beforeEach(async () => {
		for (const [name, rank] of [['c', 3], ['n1', null], ['a', 1], ['n2', null], ['b', 2]] as const) {
			await insertProject({ name, rank })
		}
	})

	test('ascending puts nulls last, as Postgres does, and no page skips or repeats a row', async () => {
		const ordered = await pages([['rank', 'asc'], ['name', 'asc']], 2)
		expect(ordered).toEqual([['a', 'b'], ['c', 'n1'], ['n2']])
	})

	test('descending puts nulls first, as Postgres does, and no page skips or repeats a row', async () => {
		const ordered = await pages([['rank', 'desc'], ['name', 'asc']], 2)
		expect(ordered).toEqual([['n1', 'n2'], ['c', 'b'], ['a']])
		expect((await pages([['rank', 'desc'], ['name', 'asc']], 1)).flat()).toEqual(['n1', 'n2', 'c', 'b', 'a'])
	})

	test('a page that ends inside the nulls continues among them', async () => {
		expect(await pages([['rank', 'asc'], ['name', 'desc']], 4)).toEqual([['a', 'b', 'c', 'n2'], ['n1']])
	})
})

describe('a keyset page after a cursor', () => {
	const within = () => inOrganizations('projects.read')

	async function list(options: Record<string, unknown>): Promise<{ readonly names: string[]; readonly next: string | null }> {
		const page = await invoke('query', (db) => call(db.within(within()), 'projects.list', options))
		const next = field(page, 'next')
		return { names: itemsOf(page).map((row) => String(row['name'])), next: typeof next === 'string' ? next : null }
	}

	/** Every page of the list, `limit` rows at a time, as the names of its rows in the order read. */
	async function walk(orderBy: unknown, limit: number): Promise<string[]> {
		const names: string[] = []
		let after: string | null = null
		do {
			const page = await list({ orderBy, limit, ...(after === null ? {} : { after }) })
			names.push(...page.names)
			after = page.next
		} while (after !== null)
		return names
	}

	/** The SQL texts and bindings of every statement `work` sent, and what it answered. */
	async function recorded(work: () => Promise<unknown>): Promise<{ readonly answer: unknown; readonly statements: (readonly unknown[])[] }> {
		const exec = spyOn(storage.sql, 'exec')
		try {
			const answer = await work().catch((error: unknown) => error)
			return { answer, statements: exec.mock.calls.map((args) => [...args]) }
		} finally {
			exec.mockRestore()
		}
	}

	beforeEach(async () => {
		// Ties in every column but the name, nulls in the nullable rank, both values of the NOT NULL boolean.
		const rows = [['a', 2, false], ['b', null, true], ['c', 1, false], ['d', 2, true], ['e', null, false], ['f', 1, true], ['g', 2, false]] as const
		for (const [name, rank, archived] of rows) {
			await insertProject({ name, rank, archived })
		}
	})

	test('reads, page after page, exactly the rows of the whole read in its order, in every direction', async () => {
		for (const [first, second] of [['rank', 'name'], ['archived', 'rank'], ['archived', 'name'], ['name', 'rank']] as const) {
			for (const one of ['asc', 'desc'] as const) {
				for (const two of ['asc', 'desc'] as const) {
					const orderBy = [[first, one], [second, two]]
					const whole = await invoke('query', (db) => call(db.within(within()), 'projects.all', { orderBy }))
					const expected = Array.isArray(whole) ? whole.map((row) => String(field(row, 'name'))) : []
					expect(expected).toHaveLength(7)
					for (const limit of [1, 2, 3]) {
						expect({ orderBy, limit, names: await walk(orderBy, limit) }).toEqual({ orderBy, limit, names: expected })
					}
				}
			}
		}
	})

	test('reads the range of an index on its order, not every row before the cursor', async () => {
		storage.sql.exec('create index projects_archived_name on projects (archived, name)')
		const orderBy = [['archived', 'desc'], ['name', 'desc']]
		const first = await list({ orderBy, limit: 2 })
		const { answer, statements } = await recorded(() => list({ orderBy, limit: 2, ...(first.next === null ? {} : { after: first.next }) }))
		expect(field(answer, 'names')).toEqual(['b', 'g'])
		const select = statements.find(([text]) => typeof text === 'string' && text.startsWith('select') && text.includes('from "projects"'))
		const [text, ...bindings] = select ?? []
		const values = bindings.filter((value) => typeof value === 'string' || typeof value === 'number')
		// Every binding is a text or a number, so none is dropped and the plan is the statement's own.
		expect(values).toHaveLength(bindings.length)
		const plan = storage.sql.exec(`explain query plan ${String(text)}`, ...values).toArray().map((row) => String(row['detail'])).join('\n')
		expect(plan).toContain('SEARCH projects USING INDEX projects_archived_name')
		expect(plan).not.toContain('MULTI-INDEX OR')
		expect(plan).not.toContain('USE TEMP B-TREE FOR ORDER BY')
	})

	test('a cursor whose values were edited is refused before any statement reads a row', async () => {
		const first = await list({ orderBy: [['name', 'asc']], limit: 2 })
		const [, signature = ''] = (first.next ?? '').split('.')
		const edited = `${Buffer.from(JSON.stringify(['a', 'x'])).toString('base64url')}.${signature}`
		const { answer, statements } = await recorded(() => list({ orderBy: [['name', 'asc']], limit: 2, after: edited }))
		expect(answer).toBeInstanceOf(QueryRefusedError)
		expect(field(answer, 'reason')).toBe('list_cursor')
		expect(statements.filter(([text]) => typeof text === 'string' && text.includes('from "projects"'))).toEqual([])
		expect((await list({ orderBy: [['name', 'asc']], limit: 2, ...(first.next === null ? {} : { after: first.next }) })).names).toEqual(['c', 'd'])
	})
})

describe('all(): every row of a read, bounded', () => {
	/** Inserts `count` projects into `org` in one statement, named `<prefix>-<n>`. */
	function insertMany(count: number, org: string, prefix: string): void {
		storage.sql.exec(
			`with recursive n(i) as (select 1 union all select i + 1 from n where i < ${count})
			insert into projects (id, organization_id, name, version) select '${prefix}-' || i, '${org}', '${prefix}-' || i, 1 from n`,
		)
	}
	const all = (options?: unknown, ids: readonly string[] = ['o1']) =>
		invoke('query', (db) => call(db.within(inOrganizations('projects.read', ids)), 'projects.all', options))
	const count = (rows: unknown) => (Array.isArray(rows) ? rows.length : -1)

	test('answers every row of its scope up to the cap, not a page of them, and none of another scope', async () => {
		insertMany(MAX_ALL_ROWS, 'o1', 'a')
		insertMany(5, 'o2', 'b')
		const rows = await all()
		expect(count(rows)).toBe(MAX_ALL_ROWS)
		expect(Array.isArray(rows) && rows.every((row) => field(row, 'organization_id') === 'o1')).toBe(true)
		expect(count(await all(undefined, ['o2']))).toBe(5)
	})

	test('refuses one row past the cap instead of truncating, and where narrows what counts', async () => {
		insertMany(MAX_ALL_ROWS + 1, 'o1', 'a')
		const refused = await all().then(() => null, (error: unknown) => error)
		expect(refused).toBeInstanceOf(QueryRefusedError)
		expect(field(refused, 'reason')).toBe('too_many_rows')
		expect(count(await all({ where: [['name', '=', 'a-1']] }))).toBe(1)
	})

	test('honours where and orderBy, with the key as the tiebreak', async () => {
		for (const [name, rank] of [['c', 1], ['a', 2], ['b', 1]] as const) {
			await insertProject({ name, rank })
		}
		const names = (rows: unknown) => (Array.isArray(rows) ? rows.map((row) => field(row, 'name')) : [])
		expect(names(await all({ orderBy: [['name', 'desc']] }))).toEqual(['c', 'b', 'a'])
		expect(names(await all({ where: [['rank', '=', 1]], orderBy: [['name', 'asc']] }))).toEqual(['b', 'c'])
		await expect(all({ after: 'x' })).rejects.toThrow('after is not an option of all')
	})
})

describe("an empty 'in' list matches no row", () => {
	/** Runs `work` and answers what it answered with the number of statements it sent to the database. */
	async function counted(work: () => Promise<unknown>): Promise<{ readonly answer: unknown; readonly statements: number }> {
		const exec = spyOn(storage.sql, 'exec')
		try {
			const answer = await work()
			return { answer, statements: exec.mock.calls.length }
		} finally {
			exec.mockRestore()
		}
	}
	const read = (method: string, options: unknown) =>
		counted(() => invoke('query', (db) => call(db.within(inOrganizations('projects.read')), `projects.${method}`, options)))

	test('all, list and count answer nothing without a statement', async () => {
		await insertProject({ name: 'kept' })
		const where = [['name', '=', 'kept'], ['id', 'in', []]]
		expect(await read('all', { where })).toEqual({ answer: [], statements: 0 })
		expect(await read('list', { where, limit: 10 })).toEqual({ answer: { items: [], next: null }, statements: 0 })
		expect(await read('count', { where })).toEqual({ answer: 0, statements: 0 })
		// The same read without the empty list finds the row: the answer comes from the list, not from the data.
		expect(itemsOf((await read('list', { where: [['name', '=', 'kept']] })).answer)).toHaveLength(1)
	})

	test('every other condition and option is still checked first', async () => {
		await expect(read('all', { where: [['nope', 'in', []]] })).rejects.toThrow(QueryRefusedError)
		await expect(read('all', { where: [['settings', 'in', []]] })).rejects.toThrow(QueryRefusedError)
		await expect(read('all', { where: [['id', 'in', []], ['name', '=', { x: 1 }]] })).rejects.toThrow(QueryRefusedError)
		await expect(read('all', { where: [['id', 'in', []]], after: 'x' })).rejects.toThrow('after is not an option of all')
		await expect(read('list', { where: [['id', 'in', []]], after: 'forged' })).rejects.toThrow(QueryRefusedError)
		await expect(read('all', { where: [['id', 'not in', []]] })).rejects.toThrow('not in needs a non-empty plain array of values')
	})

	test("aggregate's where answers no group without a statement, its column still checked", async () => {
		await insertProject({ name: 'kept', rank: 2 })
		const emptyIn = (column: string) => (q: Condition) => q.where('name', '=', 'kept').where(column, 'in', [])
		expect(await read('aggregate', { count: true, where: emptyIn('id') })).toEqual({ answer: [], statements: 0 })
		expect(await read('aggregate', { groupBy: ['name'], sum: ['rank'], where: emptyIn('id') })).toEqual({ answer: [], statements: 0 })
		// Without the empty list the same aggregate counts the row.
		expect((await read('aggregate', { count: true, where: (q: Condition) => q.where('name', '=', 'kept') })).answer).toEqual([{ count: '1' }])
		await expect(read('aggregate', { count: true, where: emptyIn('nope') })).rejects.toThrow(QueryRefusedError)
		await expect(read('aggregate', { count: true, where: emptyIn('settings') })).rejects.toThrow('settings of projects is a JSON column')
		await expect(read('aggregate', { count: true, where: (q: Condition) => q.where('id', 'not in', []) })).rejects.toThrow(
			'not in needs a non-empty plain array of values',
		)
	})
})

describe("a long 'in' list of numbers binds as one parameter", () => {
	/** The rows `options` lists in organization o1, sorted by rank, and how many parameters each statement bound. */
	async function listed(options: unknown): Promise<{ readonly ranks: unknown[]; readonly bound: number[] }> {
		const exec = spyOn(storage.sql, 'exec')
		try {
			const rows = itemsOf(await invoke('query', (db) => call(db.within(inOrganizations('projects.read')), 'projects.list', options)))
			return { ranks: rows.map((row) => row['rank']).sort(), bound: exec.mock.calls.map((args) => args.length - 1) }
		} finally {
			exec.mockRestore()
		}
	}
	// Past workerd's 100 parameters a statement: one parameter a value would be a DatabaseError.
	const ranks = Array.from({ length: 200 }, (_, index) => index + 1)

	test('in and not in answer their rows over 200 numbers, and a boolean list compares as 0 and 1', async () => {
		await insertProject({ name: 'low', rank: 2 })
		await insertProject({ name: 'high', rank: 500, archived: true })
		await insertProject({ name: 'none' })
		const inside = await listed({ where: [['rank', 'in', ranks]], limit: 10 })
		expect(inside.ranks).toEqual([2])
		expect(Math.max(...inside.bound)).toBeLessThan(100)
		expect((await listed({ where: [['rank', 'not in', ranks]], limit: 10 })).ranks).toEqual([500])
		expect((await listed({ where: [['rank', 'in', [...ranks.map((rank) => rank * 1.5), 2]]], limit: 10 })).ranks).toEqual([2])
		expect((await listed({ where: [['archived', 'in', [true]]], limit: 10 })).ranks).toEqual([500])
	})

	test('a whole number past 2^53 keeps its own parameter and compares exactly', async () => {
		// Its JSON text, 1152921504606847000, would read back as another INTEGER than the one stored.
		await insertProject({ name: 'huge', rank: 2 ** 60 })
		expect((await listed({ where: [['rank', 'in', [2 ** 60, 7]]], limit: 10 })).ranks).toEqual([2 ** 60])
		expect((await listed({ where: [['rank', 'not in', [2 ** 60, 7]]], limit: 10 })).ranks).toEqual([])
	})

	test('a number list compares with a TEXT, an INTEGER, a REAL and an untyped column as bun binds a number', async () => {
		await insertProject({ name: '5', rank: 5 })
		expect((await listed({ where: [['name', 'in', [5, ...ranks]]], limit: 10 })).ranks).toEqual([5])
		expect((await listed({ where: [['name', 'not in', [5, ...ranks]]], limit: 10 })).ranks).toEqual([])
		const count = (sql: string, value: string | number): unknown => Object.values(storage.sql.exec(sql, value).toArray()[0] ?? {})[0]
		storage.sql.exec('create table typed (t text, i integer, r real, x)')
		storage.sql.exec("insert into typed values ('5', 5, 5.0, '5')")
		for (const column of ['t', 'i', 'r', 'x']) {
			for (const value of [5, 5.5, '5', '05']) {
				expect([column, value, count(`select count(*) from typed where ${column} in (select +value from json_each(?))`, JSON.stringify([value]))])
					.toEqual([column, value, count(`select count(*) from typed where ${column} in (?)`, value)])
			}
		}
	})
})

describe('a scoped read still sees only its scope on SQLite', () => {
	test("a Within of one organization lists its projects and their events, never another organization's", async () => {
		const own = await insertProject({ name: 'own' }, 'o1')
		const other = await insertProject({ name: 'other' }, 'o2')
		await invoke('mutation', (db) => call(db.target(project('projects.write', own, 'o1'), 'on'), 'events.insert', { at: new Date(0), urgent: false }))
		await invoke('mutation', (db) => call(db.target(project('projects.write', other, 'o2'), 'on'), 'events.insert', { at: new Date(0), urgent: true }))
		const within = inOrganizations('projects.read', ['o1'])
		const projects = itemsOf(await invoke('query', (db) => call(db.within(within), 'projects.list')))
		expect(projects.map((row) => row['id'])).toEqual([own])
		const events = itemsOf(await invoke('query', (db) => call(db.within(within), 'events.list')))
		expect(events.map((row) => row['project_id'])).toEqual([own])
		expect(await invoke('query', (db) => call(db.within(within), 'events.count', { where: [['urgent', '=', true]] }))).toBe(0)
	})

	test("a Within of a contained dimension lists that dimension's own rows: its values, and a container grant's", async () => {
		const own = await insertProject({ name: 'own' }, 'o1')
		const sibling = await insertProject({ name: 'sibling' }, 'o1')
		const foreign = await insertProject({ name: 'foreign' }, 'o2')
		const listed = async (within: unknown) =>
			new Set(itemsOf(await invoke('query', (db) => call(db.within(within), 'projects.list'))).map((row) => row['id']))
		expect(await listed(alice.within('project', 'projects.read', [own]))).toEqual(new Set([own]))
		expect(await listed(alice.within('project', 'projects.read', [own, foreign]))).toEqual(new Set([own, foreign]))
		// A grant on the organization reaches every project in it through `organization_id`, and none of another.
		const byOrganization = alice.within('project', 'projects.read', [], [{ dimension: 'organization', values: ['o1'] }])
		expect(await listed(byOrganization)).toEqual(new Set([own, sibling]))
		expect(await listed(alice.within('project', 'projects.read', []))).toEqual(new Set())
		await expect(listed(alice.within('project', 'projects.write', [own]))).rejects.toThrow('projects.write')
	})

	test("a project's Ref reads its own events only, and not another project's by key", async () => {
		const first = await insertProject({ name: 'first' })
		const second = await insertProject({ name: 'second' })
		await invoke('mutation', (db) => call(db.target(project('projects.write', first), 'on'), 'events.insert', { at: new Date(0), urgent: false }))
		const foreign = idOf(
			await invoke('mutation', (db) => call(db.target(project('projects.write', second), 'on'), 'events.insert', { at: new Date(0), urgent: true })),
		)
		const own = itemsOf(await invoke('query', (db) => call(db.target(project('projects.read', first), 'on'), 'events.list')))
		expect(own.map((row) => row['project_id'])).toEqual([first])
		await expect(invoke('query', (db) => call(db.target(project('projects.read', first), 'on'), 'events.get', foreign))).rejects.toThrow(
			'events not found',
		)
		// A Ref whose chain names another organization reaches nothing of the project.
		await expect(invoke('query', (db) => call(db.target(project('projects.read', first, 'o2'), 'on'), 'get'))).rejects.toThrow('projects not found')
	})
})

describe('ctx.sql on SQLite', () => {
	/** One invocation's `ctx.sql` of `mode`, bound to it as the framework binds it. */
	function sqlInvocation(mode: 'read' | 'write', readOnly: boolean) {
		const transaction = data.invocation(readOnly)
		const sql = data.sql({ mode, check() {}, session: () => transaction.session(), fail: () => transaction.fail() })
		return { transaction, sql }
	}
	const Name = z.object({ name: z.string() })

	test("reads and writes in the object's database, each fragment's values bound as ?n parameters", async () => {
		await insertProject({ name: 'one' })
		await insertProject({ name: 'two' })
		await insertProject({ name: 'elsewhere' }, 'o2')
		const writer = sqlInvocation('write', false)
		await writer.transaction.enclose(async () => {
			const renamed = await writer.sql(z.object({ id: z.string() }))`update projects set name = ${'renamed'}, version = version + 1
				where name = ${'one'} and ${writer.sql.scope(organization('projects.write'), 'projects', { use: 'update' })} returning id`
			expect(renamed).toHaveLength(1)
			await writer.transaction.commit()
		}, HOLD)
		const reader = sqlInvocation('read', true)
		const names = await reader.sql(Name)`select p.name from projects p
			where ${reader.sql.scope(inOrganizations('projects.read', ['o1']), 'projects', { alias: 'p' })} order by p.name`
		expect(names).toEqual([{ name: 'renamed' }, { name: 'two' }])
		await reader.transaction.rollback()
	})

	test('a boolean, a bigint, a Date and a list bind as SQLite stores them; a list is JSON that json_each reads', async () => {
		const reader = sqlInvocation('read', true)
		const Bound = z.object({ flag: z.number(), big: z.number(), at: z.string(), listed: z.number() })
		const at = new Date('2026-10-12T08:30:00.000Z')
		expect(
			await reader.sql(Bound)`select ${true} as flag, ${9007199254740991n} as big, ${at} as at,
			(select count(*) from json_each(${['a', 'b"', 'c']})) as listed`,
		).toEqual([{ flag: 1, big: 9007199254740991, at: at.toISOString(), listed: 3 }])
		await expect(reader.sql(Bound)`select ${9007199254740993n} as big`).rejects.toThrow('a bigint outside the safe integer range')
		await reader.transaction.rollback()
	})

	test('a statement SQLite refuses, and one the classifier refuses, fail the invocation: nothing it wrote commits', async () => {
		const id = await insertProject({ name: 'kept' })
		const writer = sqlInvocation('write', false)
		await writer.transaction.enclose(async () => {
			await writer.sql(z.object({}))`update projects set name = ${'changed'} where id = ${id}`
			await writer.sql(z.object({}))`select * from sqlite_master`.catch(() => undefined)
			await expect(writer.transaction.commit()).rejects.toThrow('a statement of this invocation failed')
		}, HOLD)
		expect(stored(`select name from projects where id = '${id}'`)).toEqual([{ name: 'kept' }])
	})

	test("a 'read' statement that writes in a writing invocation is refused and rolled back, past the classifier", async () => {
		const id = await insertProject({ name: 'kept' })
		const writer = sqlInvocation('read', false)
		await writer.transaction.enclose(async () => {
			const session = await writer.transaction.session()
			// The classifier refuses this text on a 'read' site; the backstop is what holds for one it would miss.
			const written = runApplicationStatement(session, `update projects set name = 'changed' where id = '${id}'`, [], 'read')
			await expect(written).rejects.toMatchObject({ sqlState: '25006' })
			expect(stored(`select name from projects where id = '${id}'`)).toEqual([{ name: 'kept' }])
			const [count] = await writer.sql(z.object({ n: z.number() }))`select count(*) as n from projects where id = ${id}`
			expect(count).toEqual({ n: 1 })
			await expect(writer.transaction.commit()).rejects.toThrow('a statement of this invocation failed')
		}, HOLD)
		expect(stored(`select name from projects where id = '${id}'`)).toEqual([{ name: 'kept' }])
	})
})
