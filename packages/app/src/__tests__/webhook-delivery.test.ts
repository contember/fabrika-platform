// What decides whether a delivery is kept: its own commit, not its time. A delivery whose handler outlived its limit commits,
// because a rollback would only make the provider send the same slow work again. A copy of a delivery that is still
// running, or whose process died, is told to come back; only a completed one is answered as received. On SQLite
// always, and on Postgres when FABRIKA_TEST_POSTGRES_URL is set.

import { createClient } from '@fabrika/app/client'
import { defineApp, defineVocabulary, WebhookSecret } from '@fabrika/app/contract'
import { serve } from '@fabrika/app/implement'
import { testKit } from '@fabrika/app/testing'
import { type Database, scoped, type TypedColumnList } from '@fabrika/db'
import { frameworkTablesOf } from '@fabrika/db/framework'
import { defineTables } from '@fabrika/db/tables'
import { testDatabase as postgresDatabase } from '@fabrika/db/testing'
import { testDatabase as sqliteDatabase } from '@fabrika/db/testing-sqlite'
import { afterAll, describe, expect, test } from 'bun:test'
import { createHmac } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod/v4'
import { deliveryKey } from '../implement/webhook'

const columns: TypedColumnList<{ entries: { id: string; note: string } }> = {
	entries: { columns: ['id', 'note'], foreignKeys: [], timestamps: [] },
}
const vocabulary = defineVocabulary({
	app: 'ledger',
	dimensions: {},
	actions: { 'entries.read': 'Read entries', 'entries.write': 'Record entries' },
	roles: { clerk: { grants: ['entries.read', 'entries.write'] } },
})
const tables = defineTables(vocabulary, columns)({
	entries: { scope: { app: 'one ledger per application' }, actions: { read: 'entries.read', insert: 'entries.write' }, insert: ['note'] },
})
const app = defineApp(vocabulary, tables)

const LIMIT_MS = 10
const Note = z.strictObject({ note: z.string() })
const hooked = { scheme: 'standard-webhooks', boundTo: 'app', actions: ['entries.write'], input: Note } as const

const slow = app.webhook('/hooks/slow', { ...hooked, limits: { timeoutMs: LIMIT_MS } }).handle(async ({ input, ctx }) => {
	await ctx.db.app('entries.write').entries.insert(input)
	await Bun.sleep(LIMIT_MS * 4)
	expect(ctx.signal.aborted).toBe(true)
})
/** Tells the test that the handler runs, and waits until the sender has left. */
let handlerRuns = Promise.withResolvers<void>()
let senderLeft = Promise.withResolvers<void>()
const left = app.webhook('/hooks/left', hooked).handle(async ({ input, ctx }) => {
	await ctx.db.app('entries.write').entries.insert(input)
	handlerRuns.resolve()
	await senderLeft.promise
	ctx.signal.throwIfAborted()
})
const hmacScheme = {
	hmac: { header: 'x-signature', algorithm: 'sha256', encoding: 'hex', timestamp: 'x-timestamp', signed: 'timestamp.body', id: 'x-event-id' },
} as const
const hashed = app.webhook('/hooks/hashed', { ...hooked, scheme: hmacScheme }).handle(async ({ input, ctx }) => {
	await ctx.db.app('entries.write').entries.insert(input)
})
const events = app.webhook('/hooks/events', hooked).handle(async ({ input, ctx }) => {
	await ctx.db.app('entries.write').entries.insert(input)
})

const access = { action: 'entries.write', app: true } as const
const Account = z.strictObject({ account: z.string() })
const entries = app.group({ callers: ['human'] }, (r) => ({
	connectSlow: r.mutation({ input: Account, output: WebhookSecret, access, binds: 'slow' })
		.handle(({ input, ctx }) => ctx.webhooks('slow').bind(ctx.app, input.account)),
	connectLeft: r.mutation({ input: Account, output: WebhookSecret, access, binds: 'left' })
		.handle(({ input, ctx }) => ctx.webhooks('left').bind(ctx.app, input.account)),
	connectHashed: r.mutation({ input: Account, output: WebhookSecret, access, binds: 'hashed' })
		.handle(({ input, ctx }) => ctx.webhooks('hashed').bind(ctx.app, input.account)),
	connectEvents: r.mutation({ input: Account, output: WebhookSecret, access, binds: 'events' })
		.handle(({ input, ctx }) => ctx.webhooks('events').bind(ctx.app, input.account)),
	count: r.query({ input: Note, output: z.strictObject({ n: z.number() }), access: { action: 'entries.read', app: true } })
		.handle(async ({ input, ctx }) => ({ n: (await ctx.db.app.entries.list()).items.filter((entry) => entry.note === input.note).length })),
}))
const contract = app.contract((c) => ({
	web: c.spa('/', { dir: 'dist/web', access: { member: true } }),
	api: c.rpc('/api', { entries }),
	slow,
	left,
	hashed,
	events,
}))

const directory = mkdtempSync(join(tmpdir(), 'fabrika-webhook-delivery-'))
const migrations = (dialect: string, sql: string): string => {
	mkdirSync(join(directory, dialect))
	writeFileSync(join(directory, dialect, '20261226120000_entries.sql'), sql)
	return join(directory, dialect)
}
const label = 'webhook-delivery.test.ts'
const sqlite = await sqliteDatabase({
	migrations: migrations('sqlite', 'CREATE TABLE entries (id TEXT PRIMARY KEY, note TEXT NOT NULL) STRICT;\n'),
	label,
})
const postgres = await postgresDatabase({
	migrations: migrations('postgres', 'create table entries (id uuid primary key, note text not null);\n'),
	label,
})

afterAll(async () => {
	await sqlite.close()
	await postgres?.close()
	rmSync(directory, { recursive: true, force: true })
})

const drivers: readonly (readonly [string, Database])[] = [
	['SQLite', sqlite.database],
	...(postgres === null ? [] : [['Postgres', postgres.database] as const]),
]

describe.each(drivers)('a webhook delivery on %s', (_driver, database) => {
	const data = scoped(tables)
	const kit = testKit(serve(contract, { database: data }), { database })
	const client = createClient(contract, 'api', { fetch: kit.browser(kit.testCaller([{ role: 'clerk' }], { id: 'alice' })) })
	const kept = async (note: string): Promise<number> => (await client.entries.count({ note })).n

	const deliver = (binding: { url: string; secret: string }, id: string, note: string, signal?: AbortSignal): Promise<Response> => {
		const body = JSON.stringify({ note })
		const timestamp = String(Math.floor(Date.now() / 1000))
		const key = Buffer.from(binding.secret.replace('whsec_', ''), 'base64')
		const signature = createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64')
		return kit.fetch(binding.url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': `v1,${signature}` },
			body,
			...(signal === undefined ? {} : { signal }),
		})
	}

	test('whose handler outlived its limit is kept, and its replay runs nothing', async () => {
		const binding = await client.entries.connectSlow({ account: 'a' })
		const note = `slow ${crypto.randomUUID()}`
		expect((await deliver(binding, 'msg_1', note)).status).toBe(200)
		expect(await kept(note)).toBe(1)
		expect((await deliver(binding, 'msg_1', note)).status).toBe(200)
		expect(await kept(note)).toBe(1)
	})

	test('whose sender hung up runs to its end and is kept, and its handler is not stopped', async () => {
		const binding = await client.entries.connectLeft({ account: 'a' })
		const note = `left ${crypto.randomUUID()}`
		handlerRuns = Promise.withResolvers()
		senderLeft = Promise.withResolvers()
		const sender = new AbortController()
		const answered = deliver(binding, 'msg_1', note, sender.signal)
		await handlerRuns.promise
		sender.abort()
		senderLeft.resolve()
		expect((await answered).status).toBe(200)
		expect(await kept(note)).toBe(1)
	})

	test('whose copy still holds the claim is told to come back, runs once the claim ended, and is received only once completed', async () => {
		const binding = await client.entries.connectEvents({ account: 'a' })
		const note = `held ${crypto.randomUUID()}`
		// The claim of a copy that is still running, or whose process died before its commit.
		const deliveries = frameworkTablesOf(data).webhooks
		const key = await deliveryKey(binding.id, new TextEncoder().encode(JSON.stringify({ note })), 'msg_1')
		const claim = await deliveries.claimDelivery(binding.id, key, Date.now(), 60_000, 0)
		if (claim === null) throw new Error('the claim was not free')
		const held = await deliver(binding, 'msg_1', note)
		expect(held.status).toBe(503)
		expect(Number(held.headers.get('Retry-After'))).toBe(40)
		expect(await kept(note)).toBe(0)
		await deliveries.releaseDelivery(claim)
		expect((await deliver(binding, 'msg_1', note)).status).toBe(200)
		expect(await kept(note)).toBe(1)
		expect((await deliver(binding, 'msg_1', note)).status).toBe(200)
		expect(await kept(note)).toBe(1)
	})

	test('with a signed id of its own runs although an earlier one had the same body', async () => {
		const binding = await client.entries.connectEvents({ account: 'a' })
		const note = `same body ${crypto.randomUUID()}`
		for (const id of ['msg_1', 'msg_2', 'msg_1', 'msg_2']) expect((await deliver(binding, id, note)).status).toBe(200)
		expect(await kept(note)).toBe(2)
	})

	test("is told from another of the same body by the id its binding's HMAC signs", async () => {
		const binding = await client.entries.connectHashed({ account: 'a' })
		const note = `hashed ${crypto.randomUUID()}`
		const body = JSON.stringify({ note })
		const timestamp = String(Math.floor(Date.now() / 1000))
		for (const id of ['event-1', 'event-2', 'event-1']) {
			const signature = createHmac('sha256', binding.secret).update(`${id}.${timestamp}.${body}`).digest('hex')
			const answer = await kit.fetch(binding.url, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'x-event-id': id, 'x-timestamp': timestamp, 'x-signature': signature },
				body,
			})
			expect(answer.status).toBe(200)
		}
		expect(await kept(note)).toBe(2)
	})
})
