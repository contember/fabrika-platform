// A JSON column whose policy declares a zod schema (`json`), on SQLite: a write is parsed by the schema before it is
// stored, as its output, and every read value is parsed again, so a row `ctx.sql` or a migration wrote in another shape
// never reaches a handler.

import { beforeEach, describe, expect, test } from 'bun:test'
import { z } from 'zod/v4'
import { QueryRefusedError } from '../errors'
import { bindScopedDatabase, type DataAccess, dataAccessOf, type DataHandles } from '../framework'
import { schemaInput } from '../json'
import { SQLITE_FRAMEWORK_MIGRATIONS } from '../migrations-sqlite'
import type { DataKind } from '../orm-types'
import { openSqlite } from '../sqlite'
import { type BunSqliteStorage, bunSqliteStorage } from '../sqlite-bun'
import { scoped } from '../store'
import { defineTables, PolicyError } from '../tables'
import { TestAuthority } from './fixtures/authority'
import { jsonSchemaTables } from './fixtures/json-schema'
import { sqliteColumns, sqliteMigration, sqliteVocabulary } from './fixtures/sqlite-layer'

const alice = new TestAuthority('user:alice')
let storage: BunSqliteStorage
let data: DataAccess

beforeEach(() => {
	storage = bunSqliteStorage()
	storage.sql.exec(SQLITE_FRAMEWORK_MIGRATIONS.map((file) => file.sql).join('\n'))
	storage.sql.exec(sqliteMigration)
	storage.sql.exec("insert into organizations (id, name) values ('o1', 'One')")
	const layer = scoped(jsonSchemaTables)
	bindScopedDatabase(layer, { database: openSqlite(storage), capabilities: alice })
	data = dataAccessOf(layer)
})

async function invoke<T>(kind: DataKind, work: (handles: DataHandles) => Promise<T>): Promise<T> {
	const transaction = data.invocation(kind === 'query')
	const handles = data.handles({
		kind,
		unscoped: {},
		principal: 'user:alice',
		check() {
			if (transaction.ended) throw new QueryRefusedError('ended', 'this invocation has ended')
		},
		session: () => transaction.session(),
	})
	try {
		const result = await work(handles)
		await transaction.commit()
		return result
	} catch (error) {
		await transaction.rollback()
		throw error
	}
}

/** Calls `path` on an untyped handle, as the framework's typed `ctx.db` does. */
async function call(handle: unknown, path: string, ...args: unknown[]): Promise<unknown> {
	const parts = path.split('.')
	const name = parts.pop() ?? ''
	const target = parts.reduce<unknown>((node, part) => (typeof node === 'object' && node !== null ? Reflect.get(node, part) : undefined), handle)
	const method: unknown = typeof target === 'object' && target !== null ? Reflect.get(target, name) : undefined
	if (typeof method !== 'function') throw new TypeError(`${path} is not a method of the handle`)
	return Reflect.apply(method, target, args)
}

const field = (value: unknown, name: string): unknown => (typeof value === 'object' && value !== null ? Reflect.get(value, name) : undefined)
const organization = alice.ref('organization', 'projects.write', 'o1')
const project = (action: string, id: string) => alice.ref('project', action, id, { organization: 'o1' })
const stored = (id: string): unknown => storage.sql.exec(`select settings from projects where id = '${id}'`).toArray()[0]?.['settings']

async function insert(settings: unknown): Promise<string> {
	const saved = await invoke('mutation', (db) => call(db.target(organization, 'in'), 'projects.insert', { name: 'p', settings }))
	const id = field(saved, 'id')
	if (typeof id !== 'string') throw new TypeError('the acknowledgement carries no id')
	return id
}

const get = (id: string) => invoke('query', (db) => call(db.target(project('projects.read', id), 'on'), 'get'))
const list = () => invoke('query', (db) => call(db.within(alice.within('organization', 'projects.read', ['o1'])), 'projects.list'))
const update = (id: string, version: number, settings: unknown) =>
	invoke('mutation', (db) => call(db.target(project('projects.write', id), 'on'), 'update', { settings }, { expectVersion: version }))

async function refusal(work: Promise<unknown>): Promise<QueryRefusedError> {
	const error = await work.then(() => undefined, (rejected: unknown) => rejected)
	if (!(error instanceof QueryRefusedError)) throw new Error(`expected a QueryRefusedError, got ${String(error)}`)
	return error
}

describe('a write is parsed by the declared schema before it is stored', () => {
	test("the schema's output is stored and read back: a default filled, the key order the schema's", async () => {
		const id = await insert({ label: 'Main', theme: 'dark' })
		expect(stored(id)).toBe('{"theme":"dark","limits":[],"label":"Main"}')
		expect(field(await get(id), 'settings')).toEqual({ theme: 'dark', limits: [], label: 'Main' })
		await update(id, 1, { theme: 'light', limits: [3] })
		expect(field(await get(id), 'settings')).toEqual({ theme: 'light', limits: [3] })
	})

	test('a value the schema refuses is invalid_value naming the column and the issue, and nothing is written', async () => {
		for (const settings of [{ theme: 'blue' }, { theme: 'dark', extra: 1 }, { theme: 'dark', limits: [-1] }, 'dark', []]) {
			const error = await refusal(insert(settings))
			expect(error.reason).toBe('invalid_value')
			expect(error.message).toStartWith('projects.settings does not match its JSON schema (')
		}
		expect((await refusal(insert({ theme: 'dark', limits: [1, 'x'] }))).message).toBe(
			'projects.settings does not match its JSON schema (invalid_type, expected number)',
		)
		expect(storage.sql.exec('select count(*) as n from projects').toArray()).toEqual([{ n: 0 }])
		const id = await insert({ theme: 'dark' })
		expect((await refusal(update(id, 1, { theme: 'blue' }))).reason).toBe('invalid_value')
		expect(stored(id)).toBe('{"theme":"dark","limits":[]}')
	})

	test('a value no JSON column takes is refused before the schema reads it: a class instance, a getter, an inherited member', async () => {
		let read = 0
		const getter = Object.defineProperty({ theme: 'dark' }, 'label', { get: () => `read ${++read}`, enumerable: true })
		for (
			const [settings, detail] of [
				[new Date(0), 'not an instance of a class'],
				[new Map([['theme', 'dark']]), 'not an instance of a class'],
				[getter, 'label is an accessor'],
				[Object.create({ theme: 'dark' }), 'not an instance of a class'],
			] as const
		) {
			const error = await refusal(insert(settings))
			expect(error.reason).toBe('invalid_value')
			expect(error.message).toContain(detail)
		}
		expect(read).toBe(0)
	})

	test('an output the schema answers null is SQL NULL, and one the schema refuses on read is never stored', () => {
		expect(schemaInput(z.preprocess(() => null, z.null()), 7, 't.c')).toBeNull()
		const coerced = z.string().pipe(z.coerce.number())
		expect(() => schemaInput(coerced, '42', 't.c')).toThrow('t.c: its JSON schema refuses its own output, which every read parses again')
		expect(schemaInput(z.strictObject({ n: z.number().default(1) }), {}, 't.c')).toBe('{"n":1}')
	})

	test('null is SQL NULL, which the schema never sees', async () => {
		const id = await insert(null)
		expect(stored(id)).toBeNull()
		expect(field(await get(id), 'settings')).toBeNull()
	})
})

describe('a read value is parsed by the declared schema', () => {
	test('a stored value the schema refuses is unexpected_row on get and list, written by SQL or before the schema', async () => {
		const id = await insert({ theme: 'dark' })
		storage.sql.exec(`update projects set settings = '{"theme":"sepia"}' where id = '${id}'`)
		const error = await refusal(get(id))
		expect(error.reason).toBe('unexpected_row')
		expect(error.message).toBe('projects.settings came back in a shape its JSON schema refuses (invalid_value)')
		expect((await refusal(list())).reason).toBe('unexpected_row')
	})

	test('a stored value is answered as the schema parses it: a member it defaults is filled on read', async () => {
		const id = await insert({ theme: 'dark' })
		storage.sql.exec(`update projects set settings = '{"theme":"light"}' where id = '${id}'`)
		expect(field(await get(id), 'settings')).toEqual({ theme: 'light', limits: [] })
		const [row] = z.array(z.unknown()).parse(field(await list(), 'items'))
		expect(field(row, 'settings')).toEqual({ theme: 'light', limits: [] })
	})
})

describe('the policy parse of json', () => {
	const policies = (json: unknown) => ({
		organizations: { scope: { dimension: 'organization' }, actions: { read: 'projects.read' } },
		projects: { scope: { dimension: 'project' }, actions: { read: 'projects.read' }, version: 'version', json },
		events: { scope: { child: 'projects' }, actions: { read: 'projects.read' } },
	})
	const refused = (json: unknown): string => {
		try {
			Reflect.apply(defineTables(sqliteVocabulary, sqliteColumns), undefined, [policies(json)])
		} catch (error) {
			if (error instanceof PolicyError) return error.message
			throw error
		}
		return 'accepted'
	}

	test('names a JSON column of the column list, with a zod schema whose output is JSON', () => {
		expect(refused({ settings: z.strictObject({ theme: z.string() }) })).toBe('accepted')
		expect(refused({ name: z.string() })).toBe(
			'projects: json names name, which is not a JSON column (jsonb, or JSONB on SQLite; JSON columns: settings)',
		)
		expect(refused({ missing: z.string() })).toStartWith('projects: json names missing, which is not a column')
		expect(refused({ settings: { parse: () => 1 } })).toBe("projects: json.settings is not a zod schema (import z from 'zod/v4')")
		expect(refused({})).toBe('projects: json declares no column; remove it or name a JSON column and its zod schema')
		expect(refused([])).toBe('projects: json must be a plain object')
	})

	test('refuses a schema whose output is not JSON: a Date, a bigint, a transform, z.custom()', () => {
		for (const schema of [z.date(), z.strictObject({ at: z.date() }), z.bigint(), z.string().transform((text) => text.length), z.custom<string>()]) {
			expect(refused({ settings: schema })).toStartWith("projects: json.settings's schema answers a value that is not JSON (")
		}
	})
})
