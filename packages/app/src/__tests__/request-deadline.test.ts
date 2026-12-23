// The absolute deadline of a request's commit: synchronous work keeps the abort timer from firing, so a handler that
// blocked past its time would still commit on its signal alone. Every answer that commits (a procedure's, a public
// procedure's, the push subscription's) rolls back past the deadline of its own endpoint, and what it staged goes with it.
// The clock is moved instead of blocked where the time is the default 10 s. On SQLite always, and on Postgres when FABRIKA_TEST_POSTGRES_URL is set.

import { createClient } from '@fabrika/app/client'
import { defineApp, defineVocabulary } from '@fabrika/app/contract'
import { REQUEST_BUDGET_MS, serve } from '@fabrika/app/implement'
import { TEST_PUSH_KEY, testKit } from '@fabrika/app/testing'
import { type Database, scoped, type TypedColumnList } from '@fabrika/db'
import { defineTables } from '@fabrika/db/tables'
import { testDatabase as postgresDatabase } from '@fabrika/db/testing'
import { testDatabase as sqliteDatabase } from '@fabrika/db/testing-sqlite'
import { MemoryFileObjects } from '@fabrika/platform/testing'
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod/v4'

const columns: TypedColumnList<{ entries: { id: string; note: string } }> = {
	entries: { columns: ['id', 'note'], foreignKeys: [], timestamps: [] },
}
const vocabulary = defineVocabulary({
	app: 'ledger',
	dimensions: {},
	actions: { 'entries.read': 'Read entries', 'entries.write': 'Record entries' },
	roles: { clerk: { grants: ['entries.read', 'entries.write'] } },
	notifications: true,
})
const tables = defineTables(vocabulary, columns)({
	entries: { scope: { app: 'one ledger per application' }, actions: { read: 'entries.read', insert: 'entries.write' }, insert: ['note'] },
})
const app = defineApp(vocabulary, tables)

/** How far `performance.now()` runs ahead of the real clock. */
let ahead = 0
const realNow = performance.now.bind(performance)
const clock = spyOn(performance, 'now').mockImplementation(() => realNow() + ahead)

const store = new MemoryFileObjects()
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
/** How many objects the store held once `entries.stored` had put its file. */
let staged = 0

const Entry = z.strictObject({ note: z.string() })
const Done = z.strictObject({ ok: z.boolean() })
const write = { action: 'entries.write', app: true } as const
const read = { action: 'entries.read', app: true } as const

const entries = app.group({ callers: ['human'] }, (r) => ({
	/** Writes, then works past the default budget before it returns. */
	overrun: r.mutation({ input: Entry, output: Done, access: write }).handle(async ({ input, ctx }) => {
		await ctx.db.app.entries.insert(input)
		ahead += REQUEST_BUDGET_MS
		return { ok: true }
	}),
	/** Really blocks past a time limit of its own, far inside the default budget. */
	blocked: r.mutation({ input: Entry, output: Done, access: write, limits: { timeoutMs: 10 } }).handle(async ({ input, ctx }) => {
		await ctx.db.app.entries.insert(input)
		const until = realNow() + 40
		while (realNow() < until) {
			continue
		}
		return { ok: true }
	}),
	/** Works past the default budget, inside a longer limit of its own. */
	patient: r.mutation({ input: Entry, output: Done, access: write, limits: { timeoutMs: REQUEST_BUDGET_MS * 2 } })
		.handle(async ({ input, ctx }) => {
			await ctx.db.app.entries.insert(input)
			ahead += REQUEST_BUDGET_MS
			return { ok: true }
		}),
	/** Stores a file, then works past the default budget. */
	stored: r.mutation({ input: Entry, output: Done, access: write }).handle(async ({ input, ctx }) => {
		await ctx.files.put('notes', PNG, { type: 'image/png', name: input.note })
		staged = store.objects.size
		ahead += REQUEST_BUDGET_MS
		return { ok: true }
	}),
	count: r.query({ input: Entry, output: z.strictObject({ n: z.number() }), access: read })
		.handle(async ({ input, ctx }) => ({ n: (await ctx.db.app.entries.list()).items.filter((entry) => entry.note === input.note).length })),
}))
const visitors = app.group({}, (r) => ({
	overrun: r.mutation({ input: Entry, output: Done, access: { public: true }, actions: ['entries.write'] }).handle(async ({ input, ctx }) => {
		await ctx.db.app('entries.write').entries.insert(input)
		ahead += REQUEST_BUDGET_MS
		return { ok: true }
	}),
}))
const contract = app.contract((c) => ({
	web: c.spa('/', { dir: 'dist/web', access: { member: true } }),
	api: c.rpc('/api', { entries, visitors }),
	files: { notes: c.files({ types: ['image/png'], maxBytes: 1024 }) },
}))

const directory = mkdtempSync(join(tmpdir(), 'fabrika-request-deadline-'))
const migrations = (dialect: string, sql: string): string => {
	mkdirSync(join(directory, dialect))
	writeFileSync(join(directory, dialect, '20261223120000_entries.sql'), sql)
	return join(directory, dialect)
}
const label = 'request-deadline.test.ts'
const sqlite = await sqliteDatabase({
	migrations: migrations('sqlite', 'CREATE TABLE entries (id TEXT PRIMARY KEY, note TEXT NOT NULL) STRICT;\n'),
	label,
})
const postgres = await postgresDatabase({
	migrations: migrations('postgres', 'create table entries (id uuid primary key, note text not null);\n'),
	label,
})

afterAll(async () => {
	clock.mockRestore()
	await sqlite.close()
	await postgres?.close()
	rmSync(directory, { recursive: true, force: true })
})

const drivers: readonly (readonly [string, Database])[] = [
	['SQLite', sqlite.database],
	...(postgres === null ? [] : [['Postgres', postgres.database] as const]),
]

describe.each(drivers)('a request whose synchronous work outlived its time, on %s', (_driver, database) => {
	const kit = testKit(serve(contract, { database: scoped(tables) }), { database, files: store })
	const clerk = kit.browser(kit.testCaller([{ role: 'clerk' }], { id: 'alice' }))
	const client = createClient(contract, 'api', { fetch: clerk })
	const note = (): string => `note ${crypto.randomUUID()}`
	const kept = async (written: string): Promise<number> => (await client.entries.count({ note: written })).n
	const post = (path: string, body: unknown) =>
		clerk(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

	let log: ReturnType<typeof spyOn<Console, 'error'>>
	const logged = (): string => log.mock.calls.map((call) => call.map(String).join(' ')).join('\n')
	beforeEach(() => {
		ahead = 0
		log = spyOn(console, 'error').mockImplementation(() => {})
	})
	afterEach(async () => {
		await kit.drain()
		log.mockRestore()
	})

	test.each(['entries.overrun', 'visitors.overrun', 'entries.blocked'])('%s answers 500 and keeps nothing it wrote', async (procedure) => {
		const written = note()
		expect((await post(`/api/${procedure}`, { note: written })).status).toBe(500)
		expect(logged()).toContain(`api.${procedure}: framework_fault: request_cancelled`)
		expect(await kept(written)).toBe(0)
	})

	test('a file it stored is deleted at once, not left to the sweep', async () => {
		expect((await post('/api/entries.stored', { note: 'a.png' })).status).toBe(500)
		expect(logged()).toContain('request_cancelled')
		expect(staged).toBe(1)
		expect(store.objects.size).toBe(0)
	})

	test('an endpoint with a longer limit commits past the default budget: its own deadline decides', async () => {
		const written = note()
		expect((await post('/api/entries.patient', { note: written })).status).toBe(200)
		expect(await kept(written)).toBe(1)
	})

	test('a push subscription past its deadline is not recorded', async () => {
		const endpoint = `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`
		const subscription = { endpoint, expirationTime: null, keys: { p256dh: `B${'p'.repeat(86)}`, auth: 'A'.repeat(22) } }
		const status = async (): Promise<unknown> => await (await post('/__fabrika/push/subscription', { op: 'status', endpoint })).json()
		// No application code runs here: the clock jumps once the request set its deadline.
		const timers = globalThis.setTimeout
		const timer = spyOn(globalThis, 'setTimeout').mockImplementation(Object.assign((...args: Parameters<typeof timers>) => {
			if (args[1] === REQUEST_BUDGET_MS) {
				queueMicrotask(() => ahead += REQUEST_BUDGET_MS)
			}
			return timers(...args)
		}, timers))
		try {
			expect((await post('/__fabrika/push/subscription', { op: 'record', subscription, key: TEST_PUSH_KEY })).status).toBe(500)
		} finally {
			timer.mockRestore()
		}
		expect(logged()).toContain('request_cancelled')
		expect(await status()).toEqual({ status: 'unknown', endpoint })
	})
})
