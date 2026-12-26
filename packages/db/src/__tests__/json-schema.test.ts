// A jsonb column whose policy declares a zod schema (`json`), on a REAL Postgres: a write is parsed before it is bound,
// and the value Bun.SQL decodes is parsed again on read. Skips cleanly (with a reason) when FABRIKA_TEST_POSTGRES_URL
// is unset; `data-ergonomics.test.ts` names the container to run.

import { openTestPostgres } from '@fabrika/db/testing'
import { SQL } from 'bun'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { z } from 'zod/v4'
import type { Database } from '../database'
import { QueryRefusedError } from '../errors'
import { bindScopedDatabase, type DataAccess, dataAccessOf, type DataHandles } from '../framework'
import { FRAMEWORK_MIGRATIONS } from '../migrations'
import { defineTables } from '../policy'
import { scoped } from '../store'
import { TestAuthority } from './fixtures/authority'
import { columns, migration, vocabulary } from './fixtures/tasks'

const URL_VAR = 'FABRIKA_TEST_POSTGRES_URL'
const url = process.env[URL_VAR]
const hasPostgres = url !== undefined && url !== ''

if (!hasPostgres) {
	console.warn(`json-schema.test.ts skipped: set ${URL_VAR} to run the Postgres-backed tests`)
}

const Details = z.strictObject({ kind: z.enum(['blocks', 'note']), weight: z.number().default(1) })

const tables = defineTables(vocabulary, columns)({
	projects: { scope: { dimension: 'project' }, actions: { read: 'tasks.read' } },
	tasks: {
		scope: { dimension: 'task' },
		actions: { read: 'tasks.read', insert: 'tasks.write', update: 'tasks.write' },
		insert: ['title', 'details'],
		update: ['details'],
		version: 'version',
		createdBy: 'created_by',
		json: { details: Details },
	},
	task_comments: { scope: { child: 'tasks' }, actions: { read: 'tasks.read' } },
})

const schema = `jsonschema_${Bun.randomUUIDv7().replaceAll('-', '').slice(-12)}`
const alice = new TestAuthority('user:alice')
let database: Database
let data: DataAccess

async function admin<T>(work: (sql: SQL) => Promise<T>): Promise<T> {
	const sql = new SQL({ url, adapter: 'postgres', max: 1 })
	try {
		return await work(sql)
	} finally {
		await sql.close()
	}
}

beforeAll(async () => {
	if (!hasPostgres) return
	await admin(async (sql) => {
		await sql.unsafe(`create schema ${schema}`)
		await sql.unsafe(`set search_path to ${schema}; ${FRAMEWORK_MIGRATIONS.map((file) => file.sql).join('\n')} ${migration}`)
		await sql.unsafe(`insert into ${schema}.projects (id, org_id, title) values ('p1', 'o1', 'One')`)
	})
	database = openTestPostgres({ url: url ?? '', schema, max: 2 })
	const layer = scoped(tables)
	bindScopedDatabase(layer, { database, capabilities: alice })
	data = dataAccessOf(layer)
})

afterAll(async () => {
	if (!hasPostgres) return
	await database.close()
	await admin((sql) => sql.unsafe(`drop schema ${schema} cascade`))
})

async function invoke<T>(readOnly: boolean, work: (handles: DataHandles) => Promise<T>): Promise<T> {
	const transaction = data.invocation(readOnly)
	const handles = data.handles({
		kind: readOnly ? 'query' : 'mutation',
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

async function call(handle: unknown, path: string, ...args: unknown[]): Promise<unknown> {
	const parts = path.split('.')
	const name = parts.pop() ?? ''
	const target = parts.reduce<unknown>((node, part) => (typeof node === 'object' && node !== null ? Reflect.get(node, part) : undefined), handle)
	const method: unknown = typeof target === 'object' && target !== null ? Reflect.get(target, name) : undefined
	if (typeof method !== 'function') throw new TypeError(`${path} is not a method of the handle`)
	return Reflect.apply(method, target, args)
}

const field = (value: unknown, name: string): unknown => (typeof value === 'object' && value !== null ? Reflect.get(value, name) : undefined)
const task = (action: string, id: string) => alice.ref('task', action, id, { project: 'p1', org: 'o1' })
const insert = (details: unknown) =>
	invoke(false, (db) => call(db.target(alice.ref('project', 'tasks.write', 'p1', { org: 'o1' }), 'in'), 'tasks.insert', { title: 't', details }))
const details = async (id: string): Promise<unknown> =>
	field(await invoke(true, (db) => call(db.target(task('tasks.read', id), 'on'), 'get')), 'details')

async function refusal(work: Promise<unknown>): Promise<QueryRefusedError> {
	const error = await work.then(() => undefined, (rejected: unknown) => rejected)
	if (!(error instanceof QueryRefusedError)) throw new Error(`expected a QueryRefusedError, got ${String(error)}`)
	return error
}

describe.skipIf(!hasPostgres)('a jsonb column with a declared schema', () => {
	test("a write stores the schema's output; one the schema refuses is invalid_value and sends nothing", async () => {
		const id = String(field(await insert({ kind: 'note' }), 'id'))
		expect(await details(id)).toEqual({ kind: 'note', weight: 1 })
		const stored = await admin((sql) => sql.unsafe(`select details::text as text from ${schema}.tasks where id = $1`, [id]))
		expect(stored).toEqual([{ text: '{"kind": "note", "weight": 1}' }])

		const error = await refusal(insert({ kind: 'todo' }))
		expect(error.reason).toBe('invalid_value')
		expect(error.message).toBe('tasks.details does not match its JSON schema (invalid_value)')
		const update = invoke(false, (db) => call(db.target(task('tasks.write', id), 'on'), 'update', { details: { kind: 'x' } }, { expectVersion: 1 }))
		expect((await refusal(update)).reason).toBe('invalid_value')
	})

	test('a stored value the schema refuses is unexpected_row; one it accepts is answered as it parses it', async () => {
		const id = String(field(await insert({ kind: 'blocks', weight: 2 }), 'id'))
		await admin((sql) => sql.unsafe(`update ${schema}.tasks set details = '{"kind": "blocks"}' where id = $1`, [id]))
		expect(await details(id)).toEqual({ kind: 'blocks', weight: 1 })
		await admin((sql) => sql.unsafe(`update ${schema}.tasks set details = '[1]' where id = $1`, [id]))
		const error = await refusal(details(id))
		expect(error.reason).toBe('unexpected_row')
		expect(error.message).toStartWith('tasks.details came back in a shape its JSON schema refuses (')
		const listed = invoke(true, (db) => call(db.within(alice.within('org', 'tasks.read', ['o1'])), 'tasks.list'))
		expect((await refusal(listed)).reason).toBe('unexpected_row')
	})
})
