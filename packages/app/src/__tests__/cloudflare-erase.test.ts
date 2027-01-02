// Erasing the object a move into the data jurisdiction left outside it (ADR-0113 §5), through the Worker and both objects
// of one name. Lopata has no jurisdiction and its storage no `deleteAll`, so only a deployed Worker proves Cloudflare's side.

import {
	ENDPOINT_HEADER,
	FABRIKA_APPLICATION_JURISDICTION,
	FABRIKA_APPLICATION_OBJECT,
	FABRIKA_APPLICATION_OBJECTS,
	FABRIKA_OPS_KEY_DIGESTS,
	FABRIKA_PROXY_SECRET,
	formatOpsKeyDigests,
	opsEraseDigest,
	opsKeyDigest,
	parseOpsEraseAck,
	PROXY_SECRET_HEADER,
} from '@fabrika/auth-core'
import { Database as BunDatabase } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { bunSqliteStorage } from '../../../db/src/sqlite-bun'
import { createContractWorker } from '../cloudflare'
import { type ApplicationStorage, FabrikaApplication, OBJECT_NAME_KEY } from '../cloudflare/application'
import { CLOUDFLARE_APPLICATION_BINDING } from '../cloudflare/names'
import { OPS_ENDPOINT } from '../cloudflare/ops'

const ORIGIN = 'https://crm.example.com'
const KEY = 'ops-key-of-the-environment-0123456789abcdef'
const SECRET = 's'.repeat(40)

interface Stored {
	readonly storage: ApplicationStorage
	readonly calls: string[]
	rows(): unknown
}

/** An object's storage with two notes, a name and an alarm. */
function stored(name: string | null): Stored {
	let database = new BunDatabase(':memory:')
	const calls: string[] = []
	const kv = new Map<string, unknown>(name === null ? [] : [[OBJECT_NAME_KEY, name]])
	database.run('CREATE TABLE "MixedCase" (id TEXT)')
	database.run('CREATE TABLE notes (id TEXT PRIMARY KEY)')
	database.run("INSERT INTO notes VALUES ('a'), ('b')")
	const storage: ApplicationStorage = {
		sql: { exec: (query, ...bindings) => bunSqliteStorage(database).sql.exec(query, ...bindings), databaseSize: 8192 },
		transaction: (closure) => bunSqliteStorage(database).transaction(closure),
		transactionSync: (closure) => bunSqliteStorage(database).transactionSync(closure),
		getAlarm: () => Promise.resolve(null),
		setAlarm: () => Promise.resolve(),
		deleteAlarm: () => Promise.resolve(void calls.push('deleteAlarm')),
		kv: {
			get: (key) => kv.get(key),
			put: (key, value) => void kv.set(key, value),
			delete: (key) => kv.delete(key),
			list: () => kv.entries(),
		},
		deleteAll: () => {
			calls.push('deleteAll')
			kv.clear()
			database = new BunDatabase(':memory:')
			return Promise.resolve()
		},
	}
	return {
		storage,
		calls,
		rows: () =>
			database.query("SELECT name FROM sqlite_schema WHERE name = 'notes'").get() === null ? null : database.query('SELECT id FROM notes').all(),
	}
}

const NOTES = [{ id: 'a' }, { id: 'b' }]

/** The environment's Worker over a namespace with one object of each name per jurisdiction. */
function environment(jurisdiction: 'eu' | null, name: string | null = 'application') {
	const objects = new Map<string, Stored>()
	const asked: string[] = []
	const env: Record<string, unknown> = {
		[FABRIKA_PROXY_SECRET]: SECRET,
		[FABRIKA_OPS_KEY_DIGESTS]: formatOpsKeyDigests([opsKeyDigest(KEY)]),
		[FABRIKA_APPLICATION_OBJECT]: 'application',
		[FABRIKA_APPLICATION_OBJECTS]: 'application,rehearsal',
		...(jurisdiction === null ? {} : { [FABRIKA_APPLICATION_JURISDICTION]: jurisdiction }),
	}
	const objectAt = (place: string | null, id: string) => {
		const key = `${place ?? 'outside'}/${id}`
		const held = objects.get(key) ?? stored(name)
		objects.set(key, held)
		const state = {
			id: place === null ? {} : { jurisdiction: place },
			storage: held.storage,
			blockConcurrencyWhile: <T>(callback: () => Promise<T>) => callback(),
			waitUntil: () => {},
		}
		return new FabrikaApplication(state, env)
	}
	const within = (place: string | null) => ({
		idFromName: (id: string) => id,
		get: (id: string) => {
			asked.push(`${place ?? 'outside'}/${id}`)
			return { fetch: (request: Request) => objectAt(place, id).fetch(request) }
		},
	})
	env[CLOUDFLARE_APPLICATION_BINDING] = { ...within(null), jurisdiction: (place: string) => within(place) }
	const worker = createContractWorker(() => Promise.reject(new Error('the application was loaded')))
	const exec = { waitUntil: () => {}, passThroughOnException: () => {} }
	return {
		asked,
		objectAt,
		held: (key: string) => objects.get(key),
		erase: (body: unknown, key = KEY) => worker.fetch(erasure(body, key), env, exec),
	}
}

function erasure(body: unknown, key = KEY): Request {
	return new Request(`${ORIGIN}/__fabrika/ops/erase`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			Authorization: `Bearer ${key}`,
			[ENDPOINT_HEADER]: OPS_ENDPOINT,
			[PROXY_SECRET_HEADER]: SECRET,
		},
		body: JSON.stringify(body),
	})
}

const LOOK = { object: 'application', step: 'look' }

async function looked(response: Response) {
	expect(response.status).toBe(200)
	const ack = parseOpsEraseAck(await response.json())
	if (ack === null) throw new Error('the answer does not parse')
	return ack
}

describe('the object a move left outside the jurisdiction', () => {
	test('is read, then emptied with its alarm, and the one of the same name inside is never asked', async () => {
		const at = environment('eu')
		const inside = at.objectAt('eu', 'application')
		const { contents } = await looked(await at.erase(LOOK))
		expect(contents).toEqual({ sizeBytes: 8192, tables: [{ name: 'MixedCase', rows: 0 }, { name: 'notes', rows: 2 }], migrations: [], entries: 1 })
		expect(at.held('outside/application')?.calls).toEqual([])

		const erase = { object: 'application', step: 'erase', contents: opsEraseDigest(contents) }
		expect((await looked(await at.erase(erase))).contents).toMatchObject({ tables: [], entries: 0 })
		expect(at.held('outside/application')?.calls).toEqual(['deleteAlarm', 'deleteAll'])
		expect(at.held('outside/application')?.rows()).toBeNull()

		// A lost answer: the same step again deletes nothing more.
		expect((await looked(await at.erase(erase))).contents).toMatchObject({ tables: [], entries: 0 })
		expect(at.held('outside/application')?.calls).toHaveLength(2)

		expect(at.asked).toEqual(['outside/application', 'outside/application', 'outside/application'])
		expect((await inside.fetch(erasure(erase))).status).toBe(404)
		expect(at.held('eu/application')?.rows()).toEqual(NOTES)
	})

	test('refuses, and keeps everything, once it holds something else than what was approved', async () => {
		const at = environment('eu')
		const { contents } = await looked(await at.erase(LOOK))
		at.held('outside/application')?.storage.sql.exec("INSERT INTO notes VALUES ('c')")
		const response = await at.erase({ object: 'application', step: 'erase', contents: opsEraseDigest(contents) })
		expect(response.status).toBe(422)
		expect(await response.json()).toEqual({ refused: 'contents_changed', table: null })
		expect(at.held('outside/application')?.calls).toEqual([])
		expect(at.held('outside/application')?.rows()).toEqual([...NOTES, { id: 'c' }])
	})

	test('may have a name the environment lists no more, and refuses a request that names another object', async () => {
		const at = environment('eu', 'r0a1b2')
		expect((await looked(await at.erase({ object: 'r0a1b2', step: 'look' }))).contents.tables).toHaveLength(2)
		expect((await at.objectAt(null, 'r0a1b2').fetch(erasure(LOOK))).status).toBe(404)
	})

	test('serves nothing else: no request, no other operation, no alarm', async () => {
		const at = environment('eu')
		const outside = at.objectAt(null, 'application')
		const headers = { [PROXY_SECRET_HEADER]: SECRET, [ENDPOINT_HEADER]: OPS_ENDPOINT, Authorization: `Bearer ${KEY}` }
		for (const path of ['/', '/healthz', '/__fabrika/ops/inspect', '/__fabrika/ops/state']) {
			expect(outside.fetch(new Request(`${ORIGIN}${path}`, { headers }))).rejects.toThrow("outside the environment's data jurisdiction")
		}
		await outside.alarm()
		expect(at.held('outside/application')?.rows()).toEqual(NOTES)
		expect((await outside.fetch(new Request(`${ORIGIN}/`))).status).toBe(404)
	})
})

test('a caller without the ops key reaches no object', async () => {
	const at = environment('eu')
	expect((await at.erase(LOOK, `${KEY}x`)).status).toBe(404)
	expect((await at.erase({ object: 'application', step: 'erase' })).status).toBe(404)
	expect(at.asked).toEqual([])
	expect((await at.objectAt(null, 'application').fetch(erasure(LOOK, `${KEY}x`))).status).toBe(404)
})

test('an environment outside any jurisdiction erases nothing: the object of that name is the one it serves', async () => {
	const at = environment(null)
	const serving = at.objectAt(null, 'application')
	const contents = opsEraseDigest({ sizeBytes: 0, tables: [{ name: 'MixedCase', rows: 0 }, { name: 'notes', rows: 2 }], migrations: [], entries: 1 })
	for (const body of [LOOK, { object: 'application', step: 'erase', contents }]) {
		expect((await at.erase(body)).status).toBe(404)
		expect((await serving.fetch(erasure(body))).status).toBe(404)
	}
	expect(at.asked).toEqual([])
	expect(at.held('outside/application')?.rows()).toEqual(NOTES)
})
