// The requests to end a person's sessions (ADR-0104 §6) on both dialects: a request is found by its id with who asked and
// when, its first outcome is the one kept, and each write prunes a bounded batch past the retention. SQLite always runs (a
// bun:sqlite stand-in for a Durable Object's storage); Postgres skips cleanly when FABRIKA_TEST_POSTGRES_URL is unset.

import { openPostgres } from '@fabrika/db/postgres'
import { SQL } from 'bun'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { type Database, type Session, sessionOf } from '../database'
import { FRAMEWORK_MIGRATIONS, SIGN_OUTS_TABLE } from '../migrations'
import { type SignOutRequest, signOutRequests } from '../sign-out-requests'
import { sqliteFramework } from './fixtures/sqlite-framework'

const URL_VAR = 'FABRIKA_TEST_POSTGRES_URL'
const url = process.env[URL_VAR] ?? ''
const hasPostgres = url !== ''

if (!hasPostgres) {
	console.warn(`sign-out-requests.test.ts: the Postgres half skipped: set ${URL_VAR} to run it`)
}

const requests = signOutRequests()
const NOW = 1_800_000_000
const KEPT_SINCE = NOW - 30 * 24 * 60 * 60
const request = (id: string, requestedAt = NOW): SignOutRequest => ({ id, principal: 'user:klara', requestedBy: 'user:eva', requestedAt })

/** What one dialect's half needs: a session, and the ids stored, read past the data layer. */
interface Backend {
	session(): Session
	ids(): Promise<string[]>
}

function suite(name: string, backend: () => Backend, skip: boolean): void {
	describe.skipIf(skip)(`sign-out requests on ${name}`, () => {
		test('a request is found by its id, undecided until IAM decided it', async () => {
			const session = backend().session()
			expect(await requests.find(session, 'r-1')).toBeNull()
			await requests.record(session, request('r-1'), KEPT_SINCE)
			expect(await requests.find(session, 'r-1')).toEqual({ ...request('r-1'), outcome: null })
			expect(await requests.find(session, 'user:klara')).toBeNull()
			await expect(requests.record(session, request('r-1'), KEPT_SINCE)).rejects.toThrow()
		})

		test('keeps its first outcome, which only a confirmation replaces, and settling an id nobody asked for stores nothing', async () => {
			const session = backend().session()
			await requests.record(session, request('r-1'), KEPT_SINCE)
			await requests.record(session, request('r-2'), KEPT_SINCE)
			await requests.settle(session, 'r-1', { confirmedAt: NOW + 5 })
			await requests.settle(session, 'r-1', { confirmedAt: NOW + 900 })
			await requests.settle(session, 'r-1', { refused: 'expired' })
			expect((await requests.find(session, 'r-1'))?.outcome).toEqual({ confirmedAt: NOW + 5 })
			await requests.settle(session, 'r-2', { refused: 'not_a_member' })
			await requests.settle(session, 'r-2', { refused: 'expired' })
			expect((await requests.find(session, 'r-2'))?.outcome).toEqual({ refused: 'not_a_member' })
			await requests.settle(session, 'r-2', { confirmedAt: NOW })
			expect((await requests.find(session, 'r-2'))?.outcome).toEqual({ confirmedAt: NOW })
			await requests.settle(session, 'r-3', { confirmedAt: NOW })
			expect(await backend().ids()).toEqual(['r-1', 'r-2'])
		})

		test('a write prunes a bounded batch decided before the retention and keeps the rest: decided within it, or not yet', async () => {
			const session = backend().session()
			for (let i = 0; i < 40; i++) {
				await requests.record(session, request(`old-${i}`, KEPT_SINCE - 1 - i), 0)
				await requests.settle(session, `old-${i}`, i % 2 === 0 ? { refused: 'expired' } : { confirmedAt: KEPT_SINCE - 1 })
			}
			await requests.record(session, request('kept', KEPT_SINCE - 1), 0)
			await requests.settle(session, 'kept', { confirmedAt: KEPT_SINCE })
			await requests.record(session, request('open', KEPT_SINCE - 1), 0)
			await requests.record(session, request('new-1'), KEPT_SINCE)
			expect((await backend().ids()).filter((id) => id.startsWith('old-'))).toHaveLength(8)
			await requests.record(session, request('new-2'), KEPT_SINCE)
			expect(await backend().ids()).toEqual(['kept', 'new-1', 'new-2', 'open'])
		})

		test('a request of a transaction that rolls back is not kept', async () => {
			const refused = new Error('the handler failed after it asked')
			await expect(
				backend().session().transaction(async (session) => {
					await requests.record(session, request('r-1'), KEPT_SINCE)
					throw refused
				}),
			).rejects.toBe(refused)
			expect(await backend().ids()).toEqual([])
		})

		test('refuses a time that is no unix second', async () => {
			const session = backend().session()
			for (const requestedAt of [-1, 1.5, Number.NaN]) {
				expect(() => requests.record(session, request('r-1', requestedAt), KEPT_SINCE)).toThrow('unix seconds')
			}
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
		ids: async () => sqlite.exec(`select id from ${SIGN_OUTS_TABLE} order by id`).map((row) => String(row['id'])),
	}), false)
})

const schema = `so_${Bun.randomUUIDv7().replaceAll('-', '').slice(-12)}`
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
		postgres = openPostgres({ url, schema, max: 4 })
	})
	beforeEach(async () => {
		if (hasPostgres) await admin((sql) => sql.unsafe(`delete from ${schema}.${SIGN_OUTS_TABLE}`))
	})
	afterAll(async () => {
		if (!hasPostgres) return
		await postgres.close()
		await admin((sql) => sql.unsafe(`drop schema ${schema} cascade`))
	})
	suite('Postgres', () => ({
		session: () => sessionOf({ database: postgres }),
		ids: async () => {
			const rows = await admin((sql) => sql.unsafe<{ id: string }[]>(`select id from ${schema}.${SIGN_OUTS_TABLE} order by id`))
			return rows.map((row) => row.id)
		},
	}), !hasPostgres)
})
