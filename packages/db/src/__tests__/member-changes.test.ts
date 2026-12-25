// Where each person's access stands and which changes wait for the job that declares `memberChanges` (ADR-0111), on both
// dialects: who is recorded without starting work, what counts as a change, what `done` marks and what it leaves, when the
// job is kicked again, and what a listing of everyone does with the people it leaves out. SQLite always runs (a bun:sqlite
// stand-in for a Durable Object's storage); Postgres skips cleanly when FABRIKA_TEST_POSTGRES_URL is unset.

import { openTestPostgres } from '@fabrika/db/testing'
import { SQL } from 'bun'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { type Database, type Session, sessionOf } from '../database'
import { type ListedMember, type MemberState, memberStates } from '../member-changes'
import { FRAMEWORK_MIGRATIONS, MEMBER_CURSOR_TABLE, MEMBER_STATES_TABLE } from '../migrations'
import { sqliteFramework } from './fixtures/sqlite-framework'

const URL_VAR = 'FABRIKA_TEST_POSTGRES_URL'
const url = process.env[URL_VAR] ?? ''
const hasPostgres = url !== ''

if (!hasPostgres) {
	console.warn(`member-changes.test.ts: the Postgres half skipped: set ${URL_VAR} to run it`)
}

const members = memberStates()
/** IAM's clock, in seconds: long ago for this database, whose own clock is real. */
const T = 1_700_000_000
const MINUTE = 60_000

const person = (principalId: string, state: MemberState, changedAt: number | null = null): ListedMember => ({ principalId, state, changedAt })

interface Backend {
	session(): Session
	/** One statement past the data layer. */
	exec(statement: string): Promise<void>
}

function suite(name: string, backend: () => Backend, skip: boolean): void {
	describe.skipIf(skip)(`the changes of people's access on ${name}`, () => {
		const session = () => backend().session()
		const waiting = async (includeInitial = false) =>
			(await members.pending(session(), 100, includeInitial)).map(({ principalId, state }) => `${principalId}:${state}`)
		/** Ends a first listing, so later pages are changes. */
		const settled = async (page: readonly ListedMember[] = []) => {
			await members.reading(session())
			await members.record(session(), page, Date.now())
			await members.ended(session(), T, 'agreed')
		}

		test('the first reading starts once, and where it stands is what the last one that ended left', async () => {
			const first = await members.reading(session())
			expect(first).toMatchObject({ since: null, listedAt: null, agreedAt: first.startedAt })
			expect(Math.abs(first.now - Date.now())).toBeLessThan(MINUTE)
			await members.ended(session(), T, 'agreed')
			const next = await members.reading(session())
			expect(next).toMatchObject({ startedAt: first.startedAt, since: T })
			expect(next.listedAt).toBeGreaterThanOrEqual(first.startedAt)
			expect(next.agreedAt).toBe(next.listedAt ?? 0)
		})

		test('a doubted listing is not due again at once, and leaves the last believed one where it was', async () => {
			await settled()
			await backend().exec(`update ${MEMBER_CURSOR_TABLE} set listed_at = listed_at - ${MINUTE}, agreed_at = agreed_at - ${MINUTE}`)
			const before = await members.reading(session())
			await members.ended(session(), T + 1, 'doubted')
			const after = await members.reading(session())
			expect(after).toMatchObject({ since: T + 1, agreedAt: before.agreedAt })
			expect(after.listedAt).toBeGreaterThan(before.listedAt ?? 0)
		})

		test('the cursor only grows: a reading that ended with an older clock never moves it back', async () => {
			await members.reading(session())
			await members.ended(session(), T + 10, null)
			await members.ended(session(), T, null)
			expect((await members.reading(session())).since).toBe(T + 10)
		})

		test('everyone of the first reading is recorded and nobody waits, the people disabled long ago included', async () => {
			const { startedAt } = await members.reading(session())
			const page = [person('a', 'active'), person('b', 'disabled', T), person('c', 'no_access', T), person('d', 'no_access'), person('e', 'erased', T)]
			expect(await members.record(session(), page, startedAt)).toBe(false)
			expect(await waiting()).toEqual([])
			expect((await waiting(true)).sort()).toEqual(['a:active', 'b:disabled', 'c:no_access', 'd:no_access', 'e:erased'])
			expect(await members.kick(session(), false)).toBe(false)
		})

		test('someone who left while the first reading ran waits for the job', async () => {
			const { startedAt } = await members.reading(session())
			const at = Math.ceil(startedAt / 1_000)
			expect(await members.record(session(), [person('a', 'disabled', at), person('b', 'disabled', at - 5)], startedAt)).toBe(true)
			expect(await waiting()).toEqual(['a:disabled'])
		})

		test('a state that differs waits; the same answer again, on any page, changes nothing', async () => {
			await settled([person('a', 'active'), person('b', 'active')])
			expect(await members.record(session(), [person('a', 'no_access', T + 5), person('b', 'active', T + 6)], null)).toBe(true)
			const [change] = await members.pending(session(), 10, false)
			expect(change).toEqual({ principalId: 'a', state: 'no_access', changedAt: expect.any(Number) })
			expect(await members.record(session(), [person('a', 'no_access', T + 5), person('b', 'active', T + 6)], null)).toBe(false)
			expect(await members.pending(session(), 10, false)).toEqual(change === undefined ? [] : [change])
		})

		test('access that ended again since it was handled waits again, though its state is the same', async () => {
			await settled([person('a', 'active')])
			await members.record(session(), [person('a', 'disabled', T + 5)], null)
			const [first] = await members.pending(session(), 10, false)
			if (first === undefined) throw new Error('nothing waits')
			expect(await members.done(session(), first)).toBe(true)
			expect(await members.record(session(), [person('a', 'disabled', T + 9)], null)).toBe(true)
			const [second] = await members.pending(session(), 10, false)
			expect(second?.changedAt).toBeGreaterThan(first.changedAt)
			expect(await members.record(session(), [person('a', 'active', T + 10)], null)).toBe(true)
			expect(await waiting()).toEqual(['a:active'])
		})

		test('a person seen for the first time after it left waits; one who joined does not', async () => {
			await settled()
			expect(
				await members.record(session(), [person('left', 'no_access', T + 5), person('joined', 'active', T + 5), person('guest', 'no_access')], null),
			)
				.toBe(true)
			expect(await waiting()).toEqual(['left:no_access'])
		})

		test('a change is marked handled once, and an older one never hides a newer', async () => {
			await settled([person('a', 'active')])
			await members.record(session(), [person('a', 'no_access', T + 5)], null)
			const [older] = await members.pending(session(), 10, false)
			if (older === undefined) throw new Error('nothing waits')
			await members.record(session(), [person('a', 'disabled', T + 6)], null)
			expect(await members.done(session(), older)).toBe(false)
			expect(await waiting()).toEqual(['a:disabled'])
			const [newer] = await members.pending(session(), 10, false)
			if (newer === undefined) throw new Error('nothing waits')
			expect(await members.done(session(), { ...newer, state: 'no_access' })).toBe(false)
			expect(await members.done(session(), { ...newer, principalId: 'b' })).toBe(false)
			expect(await members.done(session(), newer)).toBe(true)
			expect(await members.done(session(), newer)).toBe(false)
			expect(await waiting()).toEqual([])
		})

		test("a change IAM's clock dates before the last one is still newer here", async () => {
			await settled([person('a', 'active')])
			await members.record(session(), [person('a', 'disabled', T + 500)], null)
			const [first] = await members.pending(session(), 10, false)
			await members.record(session(), [person('a', 'active', T + 400)], null)
			const [second] = await members.pending(session(), 10, false)
			expect(second?.state).toBe('active')
			expect(second?.changedAt ?? 0).toBeGreaterThan(first?.changedAt ?? Number.POSITIVE_INFINITY)
		})

		test('a person as first seen is read on request, and marked like a change', async () => {
			await settled([person('a', 'active'), person('b', 'active')])
			const [a] = await members.pending(session(), 1, true)
			if (a === undefined) throw new Error('nobody was recorded')
			expect(await members.done(session(), a)).toBe(true)
			expect(await waiting(true)).toEqual(['b:active'])
		})

		test('the oldest change comes first, and a page holds as many as asked', async () => {
			await settled()
			await members.record(session(), [person('a', 'disabled', T + 3), person('b', 'disabled', T + 1), person('c', 'disabled', T + 2)], null)
			expect((await members.pending(session(), 2, false)).map(({ principalId }) => principalId)).toEqual(['b', 'c'])
			expect(() => members.pending(session(), 0, false)).toThrow('at least 1')
		})

		test('the job is kicked for a new change, for the rest once it handled some, and never for what it keeps failing', async () => {
			await settled()
			expect(await members.kick(session(), true)).toBe(false)
			await members.record(session(), [person('a', 'disabled', T + 1), person('b', 'disabled', T + 2)], null)
			expect(await members.kick(session(), true)).toBe(true)
			expect(await members.kick(session(), false)).toBe(false)
			// A person who joins is recorded as handled, which is no progress of the job.
			await members.record(session(), [person('c', 'active', T + 3)], null)
			expect(await members.kick(session(), false)).toBe(false)
			const [first] = await members.pending(session(), 1, false)
			if (first === undefined) throw new Error('nothing waits')
			await members.done(session(), first)
			expect(await members.kick(session(), false)).toBe(true)
			const [last] = await members.pending(session(), 1, false)
			if (last === undefined) throw new Error('nothing waits')
			await members.done(session(), last)
			expect(await members.kick(session(), false)).toBe(false)
		})

		test('whoever a listing of everyone left out is erased and waits; once that is handled, the id is forgotten', async () => {
			await settled([person('a', 'active'), person('b', 'no_access', T), person('c', 'active')])
			const living = (principalId: string) => ({ principalId, erased: false })
			expect(await members.recorded(session(), null, 2)).toEqual([living('a'), living('b')])
			expect(await members.recorded(session(), 'b', 2)).toEqual([living('c')])
			expect(await members.unlisted(session(), ['a', 'b'])).toBe(true)
			expect(await members.recorded(session(), null, 1)).toEqual([{ principalId: 'a', erased: true }])
			expect((await waiting()).sort()).toEqual(['a:erased', 'b:erased'])
			// Still waiting: a later listing neither forgets it nor delivers it again.
			expect(await members.unlisted(session(), ['a', 'b'])).toBe(false)
			for (const change of await members.pending(session(), 10, false)) expect(await members.done(session(), change)).toBe(true)
			expect(await members.unlisted(session(), ['a', 'b'])).toBe(false)
			expect(await members.recorded(session(), null, 10)).toEqual([living('c')])
		})

		test('a silence is reported by one caller, once per interval, and an answer ends it', async () => {
			await members.reading(session())
			expect(await members.claimSilence(session(), 15 * MINUTE, 60 * MINUTE)).toBeNull()
			await backend().exec(`update ${MEMBER_CURSOR_TABLE} set started_at = started_at - ${16 * MINUTE}`)
			expect(await members.claimSilence(session(), 15 * MINUTE, 60 * MINUTE)).toBeGreaterThanOrEqual(16 * MINUTE)
			expect(await members.claimSilence(session(), 15 * MINUTE, 60 * MINUTE)).toBeNull()
			await backend().exec(`update ${MEMBER_CURSOR_TABLE} set reported_at = reported_at - ${61 * MINUTE}`)
			expect(await members.claimSilence(session(), 15 * MINUTE, 60 * MINUTE)).not.toBeNull()
			// A question answered is not yet a whole reading: the silence lasts until one ends.
			await members.ended(session(), T, null)
			await backend().exec(`update ${MEMBER_CURSOR_TABLE} set reported_at = reported_at - ${61 * MINUTE}`)
			expect(await members.claimSilence(session(), 15 * MINUTE, 60 * MINUTE)).not.toBeNull()
			await members.answered(session())
			expect(await members.claimSilence(session(), 15 * MINUTE, 60 * MINUTE)).toBeNull()
		})

		test('what a rolled back transaction recorded or marked never happened', async () => {
			await settled([person('a', 'active')])
			const undone = new Error('undone')
			await expect(
				session().transaction(async (transaction) => {
					await members.record(transaction, [person('a', 'disabled', T + 1)], null)
					throw undone
				}),
			).rejects.toBe(undone)
			expect(await waiting()).toEqual([])
			await members.record(session(), [person('a', 'disabled', T + 1)], null)
			const [change] = await members.pending(session(), 1, false)
			if (change === undefined) throw new Error('nothing waits')
			await expect(
				session().transaction(async (transaction) => {
					expect(await members.done(transaction, change)).toBe(true)
					throw undone
				}),
			).rejects.toBe(undone)
			expect(await waiting()).toEqual(['a:disabled'])
		})

		test('a page of 500 people is recorded whole', async () => {
			await settled()
			const page = Array.from({ length: 500 }, (_, index) => person(`p-${String(index).padStart(3, '0')}`, 'disabled', T + index))
			expect(await members.record(session(), page, null)).toBe(true)
			expect(await members.pending(session(), 500, false)).toHaveLength(500)
		})
	})
}

let sqlite: Awaited<ReturnType<typeof sqliteFramework>>

describe('SQLite', () => {
	beforeEach(async () => {
		sqlite = await sqliteFramework()
	})
	suite('SQLite', () => ({
		session: () => sessionOf({ database: sqlite.database }),
		exec: async (statement) => {
			sqlite.exec(statement)
		},
	}), false)
})

// ── Postgres ───────────────────────────────────────────────────────────────────────────────────────────────────────

const schema = `mc_${Bun.randomUUIDv7().replaceAll('-', '').slice(-12)}`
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
		await admin((sql) => sql.unsafe(`delete from ${schema}.${MEMBER_STATES_TABLE}; delete from ${schema}.${MEMBER_CURSOR_TABLE}`))
	})
	afterAll(async () => {
		if (!hasPostgres) return
		await postgres.close()
		await admin((sql) => sql.unsafe(`drop schema ${schema} cascade`))
	})
	suite('Postgres', () => ({
		session: () => sessionOf({ database: postgres }),
		exec: async (statement) => {
			await admin((sql) => sql.unsafe(`set search_path to ${schema}; ${statement}`))
		},
	}), !hasPostgres)

	test.skipIf(!hasPostgres)('a job marking many changes and a reading recording the same people wait for each other, and deadlock never', async () => {
		const session = () => sessionOf({ database: postgres })
		const people = Array.from({ length: 40 }, (_, index) => `p-${String(index).padStart(2, '0')}`)
		await members.reading(session())
		await members.record(session(), people.map((id) => person(id, 'active')), Date.now())
		await members.ended(session(), T, 'agreed')
		for (let round = 1; round <= 12; round++) {
			const state = round % 2 === 0 ? 'no_access' : 'disabled'
			await members.record(session(), people.map((id) => person(id, state, T + round)), null)
			const changes = await members.pending(session(), 100, false)
			const next = round % 2 === 0 ? 'disabled' : 'no_access'
			const [marked] = await Promise.all([
				// In the order the job reads them, one by one; the reading takes them in the page's order, all at once.
				session().transaction(async (transaction) => {
					const done: boolean[] = []
					for (const change of [...changes].reverse()) done.push(await members.done(transaction, change))
					return done
				}),
				session().transaction((transaction) => members.record(transaction, people.map((id) => person(id, next, T + round)), null)),
			])
			// Whoever went first, every person's newest change waits.
			expect(new Set(marked).size).toBe(1)
			expect(new Set((await members.pending(session(), 100, false)).map(({ state }) => state))).toEqual(new Set([next]))
			expect(await members.pending(session(), 100, false)).toHaveLength(people.length)
			for (const change of await members.pending(session(), 100, false)) await members.done(session(), change)
		}
	})
})
