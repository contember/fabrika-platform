// The browsers' Web Push subscriptions (ADR-0088) on both dialects: a subscription is bound to the principal who
// recorded it and never rebound to another; a replacement is accepted only from the old endpoint's own principal, from
// its live row or its tombstone within the retention, and carries its cursor; a principal keeps at most ten; a removal
// reaches only the caller's own row. SQLite always runs (a bun:sqlite stand-in for a Durable Object's storage); Postgres
// skips cleanly when FABRIKA_TEST_POSTGRES_URL is unset.

import { openTestPostgres } from '@fabrika/db/testing'
import { SQL } from 'bun'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { type Database, type Session, sessionOf } from '../database'
import { FRAMEWORK_MIGRATIONS, NOTIFICATION_READS_TABLE, NOTIFICATIONS_TABLE, PUSH_SUBSCRIPTIONS_TABLE } from '../migrations'
import { NOTIFICATION_LIMITS, type NotificationAbout, notifications } from '../notifications'
import { PUSH_SUBSCRIPTION_LIMITS, type PushSubscriptionKeys, pushSubscriptions } from '../push-subscriptions'
import { sqliteFramework } from './fixtures/sqlite-framework'

const URL_VAR = 'FABRIKA_TEST_POSTGRES_URL'
const url = process.env[URL_VAR] ?? ''
const hasPostgres = url !== ''

if (!hasPostgres) {
	console.warn(`push-subscriptions.test.ts: the Postgres half skipped: set ${URL_VAR} to run it`)
}

const push = pushSubscriptions()
const table = notifications()
const NOW = 1_800_000_000_000
const DAY = 24 * 60 * 60 * 1_000
const ALICE = 'user:alice'
const BOB = 'user:bob'

const id = (n: number) => `0190f000-0000-7000-8000-${String(n).padStart(12, '0')}`
const endpoint = (name: string) => `https://fcm.googleapis.com/fcm/send/${name}`
const keys = (name: string, vapidKey = 'K1'): PushSubscriptionKeys => ({ endpoint: endpoint(name), p256dh: `p-${name}`, auth: `a-${name}`, vapidKey })

const note = (n: number, createdAt = NOW) => ({
	id: id(n),
	principal: ALICE,
	title: `t${n}`,
	body: 'b',
	path: '/',
	about: { action: 'notes.read', dimension: null, value: null },
	createdAt,
})

/** One read of the inbox for ALICE's endpoint `name`, in one transaction as the framework runs it: the ids it answered. */
function read(session: Session, name: string, limit = 10): Promise<readonly string[]> {
	return session.transaction((transaction) => readIn(transaction, name, limit))
}

async function readIn(session: Session, name: string, limit: number): Promise<readonly string[]> {
	const reader = await push.inbox(session, ALICE, endpoint(name))
	if (reader === null) throw new Error(`${name} is not Alice's`)
	const ids = (await table.unread(session, ALICE, reader, NOW, limit)).map((row) => row.id)
	await table.markRead(session, reader, ids)
	return ids
}

/** What one dialect's half needs: a session, and the rows of the table, read past the data layer. */
interface Backend {
	session(): Session
	rows(where?: string): Promise<readonly Record<string, unknown>[]>
	exec(statement: string): Promise<void>
	/** How many reads are recorded. */
	reads(): Promise<number>
}

function suite(name: string, backend: () => Backend, skip: boolean): void {
	describe.skipIf(skip)(`push subscriptions on ${name}`, () => {
		test("a browser's endpoint is the caller's, another principal's, or unknown", async () => {
			const session = backend().session()
			expect(await push.binding(session, ALICE, endpoint('e1'))).toBe('unknown')
			expect(await push.record(session, ALICE, id(1), keys('e1'), null, NOW)).toBe('recorded')
			expect(await push.binding(session, ALICE, endpoint('e1'))).toBe('mine')
			expect(await push.binding(session, BOB, endpoint('e1'))).toBe('other')
		})

		test('a record of the same endpoint keeps its row and takes the new keys; another principal never takes it over', async () => {
			const session = backend().session()
			await push.record(session, ALICE, id(1), keys('e1'), null, NOW)
			expect(await push.record(session, ALICE, id(2), { ...keys('e1', 'K2'), p256dh: 'p-new' }, null, NOW + 1)).toBe('recorded')
			expect(await backend().rows()).toMatchObject([{ id: id(1), principal: ALICE, p256dh: 'p-new', vapid_key: 'K2' }])
			expect(await push.record(session, BOB, id(3), keys('e1'), null, NOW + 2)).toBe('taken')
			expect(await backend().rows()).toMatchObject([{ id: id(1), principal: ALICE, p256dh: 'p-new' }])
		})

		test("a replacement of the caller's own endpoint moves its cursor to the new row, and the old row goes", async () => {
			const session = backend().session()
			await push.record(session, ALICE, id(1), keys('old'), null, NOW)
			await backend().exec(`update ${PUSH_SUBSCRIPTIONS_TABLE} set cursor = 'n-7' where endpoint = '${endpoint('old')}'`)
			expect(await push.record(session, ALICE, id(2), keys('new', 'K2'), endpoint('old'), NOW + 1)).toBe('recorded')
			expect(await backend().rows()).toMatchObject([{ id: id(2), endpoint: endpoint('new'), cursor: 'n-7', vapid_key: 'K2' }])
		})

		test("a replacement of another principal's endpoint, or of one nobody recorded, is refused and writes nothing", async () => {
			const session = backend().session()
			await push.record(session, ALICE, id(1), keys('alice'), null, NOW)
			expect(await push.record(session, BOB, id(2), keys('bob'), endpoint('alice'), NOW)).toBe('not_replaceable')
			expect(await push.record(session, BOB, id(3), keys('bob'), endpoint('nobody'), NOW)).toBe('not_replaceable')
			expect((await backend().rows()).map((row) => row['endpoint'])).toEqual([endpoint('alice')])
		})

		test("a gone endpoint leaves a tombstone, which answers only its own principal's replacement, for 30 days", async () => {
			const session = backend().session()
			await push.record(session, ALICE, id(1), keys('gone'), null, NOW)
			expect(await push.retire(session, endpoint('gone'), NOW)).toBe(true)
			expect(await push.retire(session, endpoint('gone'), NOW)).toBe(false)
			expect(await backend().rows()).toMatchObject([{ principal: ALICE, p256dh: null, auth: null, vapid_key: null }])
			// A tombstone is no subscription of anyone's.
			expect(await push.binding(session, ALICE, endpoint('gone'))).toBe('unknown')
			// Another principal neither replaces it nor records its endpoint while it answers.
			expect(await push.record(session, BOB, id(2), keys('bob'), endpoint('gone'), NOW + 1)).toBe('not_replaceable')
			expect(await push.record(session, BOB, id(3), keys('gone'), null, NOW + 1)).toBe('taken')
			expect(await push.record(session, ALICE, id(4), keys('next'), endpoint('gone'), NOW + DAY)).toBe('recorded')
			expect(await backend().rows()).toMatchObject([{ id: id(4), endpoint: endpoint('next'), principal: ALICE }])
		})

		test('a tombstone past the retention answers no replacement, is pruned, and its endpoint may be recorded again', async () => {
			const session = backend().session()
			await push.record(session, ALICE, id(1), keys('gone'), null, NOW)
			await push.retire(session, endpoint('gone'), NOW)
			const later = NOW + PUSH_SUBSCRIPTION_LIMITS.tombstoneRetentionMs + 1
			expect(await push.record(session, ALICE, id(2), keys('next'), endpoint('gone'), later)).toBe('not_replaceable')
			expect((await backend().rows()).length).toBe(0)
			await push.record(session, ALICE, id(3), keys('old'), null, NOW)
			await push.retire(session, endpoint('old'), NOW)
			// Negative control: one day short of the retention it still answers.
			expect(await push.record(session, ALICE, id(4), keys('new'), endpoint('old'), later - DAY)).toBe('recorded')
		})

		test("a replacement onto another principal's endpoint is taken, and the old row stays though the caller commits", async () => {
			await push.record(backend().session(), ALICE, id(1), keys('old'), null, NOW)
			await push.record(backend().session(), BOB, id(2), keys('bob'), null, NOW)
			const outcome = await backend().session().transaction((session) => push.record(session, ALICE, id(3), keys('bob'), endpoint('old'), NOW + 1))
			expect(outcome).toBe('taken')
			expect(await push.binding(backend().session(), ALICE, endpoint('old'))).toBe('mine')
			expect(await push.binding(backend().session(), BOB, endpoint('bob'))).toBe('mine')
		})

		test("a principal keeps its ten newest subscriptions; another principal's are not counted", async () => {
			const session = backend().session()
			await push.record(session, BOB, id(100), keys('bob'), null, NOW)
			for (let n = 0; n < 11; n++) {
				expect(await push.record(session, ALICE, id(n), keys(`e${n}`), null, NOW + n)).toBe('recorded')
			}
			const alice = await backend().rows(`principal = '${ALICE}'`)
			expect(alice.length).toBe(PUSH_SUBSCRIPTION_LIMITS.perPrincipal)
			expect(alice.map((row) => row['endpoint'])).not.toContain(endpoint('e0'))
			expect(await push.binding(session, BOB, endpoint('bob'))).toBe('mine')
		})

		test("a removal reaches only the caller's own row", async () => {
			const session = backend().session()
			await push.record(session, ALICE, id(1), keys('e1'), null, NOW)
			expect(await push.remove(session, BOB, endpoint('e1'))).toBe(false)
			expect(await push.binding(session, ALICE, endpoint('e1'))).toBe('mine')
			expect(await push.remove(session, ALICE, endpoint('e1'))).toBe(true)
			expect(await push.remove(session, ALICE, endpoint('e1'))).toBe(false)
			expect((await backend().rows()).length).toBe(0)
		})

		test("the inbox reads the caller's subscription and its cursor, and deletes another principal's", async () => {
			const session = backend().session()
			await push.record(session, ALICE, id(1), keys('e1'), null, NOW)
			// A new subscription starts after its own id: it reads only what is written after it.
			expect(await push.inbox(session, ALICE, endpoint('e1'))).toEqual({ id: id(1), since: id(1) })
			expect(await push.inbox(session, ALICE, endpoint('nobody'))).toBeNull()
			expect(await push.inbox(session, BOB, endpoint('e1'))).toBeNull()
			expect(await push.binding(session, ALICE, endpoint('e1'))).toBe('unknown')
		})

		test('a subscription reads each notification once, whatever the order they appear in, apart from the others', async () => {
			const session = backend().session()
			await push.record(session, ALICE, id(1), keys('e1'), null, NOW)
			await push.record(session, ALICE, id(2), keys('e2'), null, NOW)
			await table.record(session, note(11))
			expect(await read(session, 'e1')).toEqual([id(11)])
			// Older than the one read, as from a transaction that began earlier and committed later.
			await table.record(session, note(10))
			expect(await read(session, 'e1')).toEqual([id(10)])
			expect(await read(session, 'e1')).toEqual([])
			expect(await read(session, 'e2')).toEqual([id(10), id(11)])
		})

		test('a replacement keeps what the old endpoint read, also onto an endpoint the caller had, and a deleted row takes its reads', async () => {
			const session = backend().session()
			await push.record(session, ALICE, id(1), keys('old'), null, NOW)
			await table.record(session, note(10))
			await table.record(session, note(11))
			expect(await read(session, 'old', 1)).toEqual([id(10)])
			await push.record(session, ALICE, id(3), keys('new'), endpoint('old'), NOW)
			expect(await read(session, 'new', 1)).toEqual([id(11)])
			await push.record(session, ALICE, id(4), keys('had'), null, NOW)
			await table.record(session, note(12))
			expect(await read(session, 'new')).toEqual([id(12)])
			await push.record(session, ALICE, id(5), keys('had'), endpoint('new'), NOW)
			expect(await read(session, 'had')).toEqual([])
			await push.remove(session, ALICE, endpoint('had'))
			expect(await backend().reads()).toBe(0)
		})

		test("another principal's expired tombstone leaves no read to the principal that records its endpoint", async () => {
			const session = backend().session()
			const gone = NOW - PUSH_SUBSCRIPTION_LIMITS.tombstoneRetentionMs - 1
			await push.record(session, ALICE, id(1), keys('e1'), null, NOW)
			await table.record(session, note(10))
			expect(await read(session, 'e1')).toEqual([id(10)])
			// More expired tombstones than one record prunes, this one last.
			for (let n = 0; n < 40; n++) await push.record(session, `user:${n}`, id(100 + n), keys(`old-${n}`), null, NOW)
			for (let n = 0; n < 40; n++) await push.retire(session, endpoint(`old-${n}`), gone - 1)
			await push.retire(session, endpoint('e1'), gone)
			expect(await push.record(session, BOB, id(2), keys('e1'), null, NOW)).toBe('recorded')
			expect(await backend().rows(`endpoint = '${endpoint('e1')}'`)).toMatchObject([{ id: id(2), principal: BOB, cursor: id(2) }])
			expect(await backend().reads()).toBe(0)
		})

		test('a notification past the retention goes with its reads', async () => {
			const session = backend().session()
			await push.record(session, ALICE, id(1), keys('e1'), null, NOW)
			await table.record(session, note(10))
			await read(session, 'e1')
			expect(await backend().reads()).toBe(1)
			await table.record(session, note(11, NOW + NOTIFICATION_LIMITS.retentionMs + 1))
			expect(await backend().reads()).toBe(0)
		})

		test("notifications are read after a subscription's start, oldest first, the principal's own, within seven days", async () => {
			const session = backend().session()
			const about: NotificationAbout = { action: 'notes.read', dimension: 'workspace', value: 'w1' }
			const write = (n: number, principal: string, createdAt: number) =>
				table.record(session, { id: id(n), principal, title: `t${n}`, body: 'b', path: '/', about, createdAt })
			await write(3, ALICE, NOW)
			await write(1, ALICE, NOW)
			await write(2, BOB, NOW)
			await write(4, ALICE, NOW - NOTIFICATION_LIMITS.retentionMs - 1)
			await table.record(session, {
				id: id(5),
				principal: ALICE,
				title: 't5',
				body: 'b',
				path: '/',
				about: { action: 'notes.read', dimension: null, value: null },
				createdAt: NOW,
			})
			const from = (since: string | null) => ({ id: id(99), since })
			const all = await table.unread(session, ALICE, from(null), NOW, 10)
			expect(all.map((row) => row.id)).toEqual([id(1), id(3), id(5)])
			expect(all[2]?.about).toEqual({ action: 'notes.read', dimension: null, value: null })
			expect((await table.unread(session, ALICE, from(id(1)), NOW, 1)).map((row) => row.id)).toEqual([id(3)])
			expect(await table.countUnread(session, ALICE, from(id(1)), NOW)).toBe(2)
			expect(await table.countUnread(session, ALICE, from(null), NOW)).toBe(3)
		})
	})
}

// ── SQLite ─────────────────────────────────────────────────────────────────────────────────────────────────────────

let sqlite: Awaited<ReturnType<typeof sqliteFramework>>

describe('SQLite', () => {
	beforeEach(async () => {
		sqlite = await sqliteFramework()
	})
	suite('SQLite', () => ({
		session: () => sessionOf({ database: sqlite.database }),
		rows: async (where = 'true') => sqlite.exec(`select * from ${PUSH_SUBSCRIPTIONS_TABLE} where ${where} order by endpoint`),
		exec: async (statement) => {
			sqlite.exec(statement)
		},
		reads: async () => sqlite.exec(`select 1 from ${NOTIFICATION_READS_TABLE}`).length,
	}), false)
})

// ── Postgres ───────────────────────────────────────────────────────────────────────────────────────────────────────

const schema = `ps_${Bun.randomUUIDv7().replaceAll('-', '').slice(-12)}`
let postgres: Database

async function admin<T>(work: (sql: SQL) => Promise<T>): Promise<T> {
	const sql = new SQL({ url, adapter: 'postgres', max: 1 })
	try {
		return await work(sql)
	} finally {
		await sql.close()
	}
}

describe('Postgres', () => {
	beforeAll(async () => {
		if (!hasPostgres) return
		const framework = FRAMEWORK_MIGRATIONS.map((file) => file.sql).join('\n')
		await admin((sql) => sql.unsafe(`create schema ${schema}; set search_path to ${schema}; ${framework}`))
		postgres = openTestPostgres({ url, schema, max: 4 })
	})
	beforeEach(async () => {
		if (!hasPostgres) return
		await admin((sql) => sql.unsafe(`delete from ${schema}.${PUSH_SUBSCRIPTIONS_TABLE}; delete from ${schema}.${NOTIFICATIONS_TABLE}`))
	})
	afterAll(async () => {
		if (!hasPostgres) return
		await postgres.close()
		await admin((sql) => sql.unsafe(`drop schema ${schema} cascade`))
	})
	suite('Postgres', () => ({
		session: () => sessionOf({ database: postgres }),
		rows: (where = 'true') =>
			admin(async (sql) => {
				const rows: Record<string, unknown>[] = await sql.unsafe(
					`select id::text as id, principal, endpoint, p256dh, auth, vapid_key, cursor from ${schema}.${PUSH_SUBSCRIPTIONS_TABLE} where ${where} order by endpoint`,
				)
				// Bun.SQL answers an array with fields of its own (count, command); compare plain rows.
				return rows.map((row) => ({ ...row }))
			}),
		exec: async (statement) => {
			await admin((sql) => sql.unsafe(`set search_path to ${schema}; ${statement}`))
		},
		reads: () => admin(async (sql) => (await sql.unsafe(`select 1 from ${schema}.${NOTIFICATION_READS_TABLE}`)).length),
	}), !hasPostgres)

	test.skipIf(!hasPostgres)('a notification whose transaction commits after a newer one was read is still read', async () => {
		const session = sessionOf({ database: postgres })
		await push.record(session, ALICE, id(1), keys('e1'), null, NOW)
		const wrote = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const slow = session.transaction(async (transaction) => {
			await table.record(transaction, note(10))
			wrote.resolve()
			await release.promise
		})
		await wrote.promise
		await table.record(session, note(11))
		expect(await read(session, 'e1')).toEqual([id(11)])
		release.resolve()
		await slow
		expect(await read(session, 'e1')).toEqual([id(10)])
		expect(await read(session, 'e1')).toEqual([])
	})

	test.skipIf(!hasPostgres)('a notification another transaction is pruning is not recorded as read, and nothing fails', async () => {
		const session = sessionOf({ database: postgres })
		await push.record(session, ALICE, id(1), keys('e1'), null, NOW)
		await table.record(session, note(10))
		const pruned = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const pruning = session.transaction(async (transaction) => {
			await table.record(transaction, note(11, NOW + NOTIFICATION_LIMITS.retentionMs + 1))
			pruned.resolve()
			await release.promise
		})
		await pruned.promise
		expect(await read(session, 'e1')).toEqual([id(10)])
		release.resolve()
		await pruning
		expect((await admin((sql) => sql.unsafe(`select 1 from ${schema}.${NOTIFICATION_READS_TABLE}`))).length).toBe(0)
	})

	test.skipIf(!hasPostgres)('a replacement while a notification it read is being pruned keeps the other reads, and nothing fails', async () => {
		const session = sessionOf({ database: postgres })
		await push.record(session, ALICE, id(1), keys('e1'), null, NOW)
		await table.record(session, note(10))
		await table.record(session, note(11, NOW + 2))
		expect(await read(session, 'e1')).toEqual([id(10), id(11)])
		const pruned = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const pruning = session.transaction(async (transaction) => {
			await table.record(transaction, note(12, NOW + NOTIFICATION_LIMITS.retentionMs + 1))
			pruned.resolve()
			await release.promise
		})
		await pruned.promise
		const replacing = push.record(session, ALICE, id(2), keys('e2'), endpoint('e1'), NOW)
		// Long enough for a replacement that waits for the prune to be waiting.
		await Promise.race([replacing, Bun.sleep(200)])
		release.resolve()
		await pruning
		expect(await replacing).toBe('recorded')
		const reads = await admin((sql) => sql.unsafe(`select notification_id::text as id from ${schema}.${NOTIFICATION_READS_TABLE}`))
		expect(reads.map((row: { id: string }) => row.id)).toEqual([id(11)])
	})

	test.skipIf(!hasPostgres)('two reads of one subscription at once answer each notification to one of them', async () => {
		const session = sessionOf({ database: postgres })
		await push.record(session, ALICE, id(1), keys('e1'), null, NOW)
		for (const n of [10, 11, 12]) await table.record(session, note(n))
		const first = Promise.withResolvers<readonly string[]>()
		const release = Promise.withResolvers<void>()
		const holding = session.transaction(async (transaction) => {
			first.resolve(await readIn(transaction, 'e1', 2))
			await release.promise
		})
		expect(await first.promise).toEqual([id(10), id(11)])
		const second = read(session, 'e1', 2)
		await Promise.race([second, Bun.sleep(200)])
		release.resolve()
		await holding
		expect(await second).toEqual([id(12)])
	})

	test.skipIf(!hasPostgres)('of two principals recording one endpoint at once, exactly one is bound to it', async () => {
		const outcomes = await Promise.all([
			sessionOf({ database: postgres }).transaction((session) => push.record(session, ALICE, id(1), keys('shared'), null, NOW)),
			sessionOf({ database: postgres }).transaction((session) => push.record(session, BOB, id(2), keys('shared'), null, NOW)),
		])
		expect([...outcomes].sort()).toEqual(['recorded', 'taken'])
	})
})
