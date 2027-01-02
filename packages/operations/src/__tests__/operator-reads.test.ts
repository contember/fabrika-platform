// What the console's health and issue pages cost on D1, where a statement run alone is a round trip, and that one batch
// answers them as the reads of one check, source or question do. The suite runs on SQLite, which stands in for D1, and,
// when FABRIKA_TEST_POSTGRES_URL is set, on Postgres.

import type { AuthContext } from '@fabrika/auth'
import type { SqlDatabase } from '@fabrika/platform'
import { PostgresDatabase } from '@fabrika/platform-node'
import { MemoryBlobs, RoundTripDatabase } from '@fabrika/platform/testing'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { type HealthRepository, PostgresHealthRepository, SqliteHealthRepository } from '../health-repository.js'
import { applyMigrations } from '../node/migrate.js'
import { type OperationsOperatorOptions, OperationsOperatorUseCases } from '../operator-api.js'
import { createPostgresOperationsRepositories, createSqliteOperationsRepositories, type OperationsRepositories } from '../repositories.js'
import { createHarness } from './helpers/sqlite.js'

const NOW = 100_000_000
const postgresUrl = process.env['FABRIKA_TEST_POSTGRES_URL'] ?? null
if (postgresUrl === null) console.warn('operator-reads.test.ts: the Postgres half is skipped, set FABRIKA_TEST_POSTGRES_URL to run it')

/** Reads the sources of `apps`, or of every application (null). */
function reader(apps: string[] | null): AuthContext {
	return {
		ok: true,
		principal: { id: 'operator-id', type: 'user', label: 'operator@example.test' },
		can: (action, scope) => action === 'operations.read' && (apps === null || (scope?.type === 'app' && apps.includes(scope.value))),
		scopedTo: (action, dimension) => action !== 'operations.read' ? [] : apps === null ? null : dimension === 'app' ? apps : [],
		audit: () => Promise.resolve(),
	}
}

interface Backend {
	db: RoundTripDatabase
	repositories: OperationsRepositories
	health: HealthRepository
}

/** Three sources with checks and issues, one without either; `source-hidden` belongs to an application of its own. */
async function seed({ db, repositories, health }: Backend): Promise<void> {
	for (const [id, appId] of [['source-a', 'app'], ['source-b', 'app'], ['source-bare', 'app'], ['source-hidden', 'hidden']] as const) {
		await repositories.sources.upsert({ id, appId, environment: id, displayName: id, enabled: true })
	}
	for (const [sourceId, state] of [['source-a', 'healthy'], ['source-b', 'failed'], ['source-hidden', 'healthy']] as const) {
		await db.prepare('INSERT INTO current_telemetry_health (source_id, state, observed_at, payload, transition_id) VALUES (?, ?, ?, ?, NULL)')
			.bind(sourceId, state, NOW - 1_000, '{}')
			.run()
		for (const [name, path, observations] of [['first', '/z', 25], ['second', '/a', 3], ['third', '/a', 0]] as const) {
			const checkId = `${sourceId}-${name}`
			await health.upsertCheck({ id: checkId, sourceId, path, enabled: true, intervalMs: 60_000, staleAfterMs: name === 'first' ? 500 : 180_000 })
			for (let index = 0; index < observations; index += 1) {
				// Pairs share a time, so the order within one rests on the id.
				await db.prepare(`INSERT INTO health_observations
						(id, check_id, state, observed_at, latency_ms, detail_code, successful, status_code, transition_id)
						VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`)
					.bind(`${checkId}-${index}`, checkId, 'healthy', NOW - 10_000 + Math.floor(index / 2), index, 'ok', 1, 200)
					.run()
			}
			if (observations === 0) continue
			await db.prepare(`INSERT INTO current_health
					(check_id, state, observed_at, latency_ms, detail_code, consecutive_failures, consecutive_successes, transition_id)
					VALUES (?, 'healthy', ?, 12, 'ok', 0, ?, NULL)`)
				.bind(checkId, NOW - 1_000, observations)
				.run()
		}
		for (
			const [name, status, age] of [['one', 'open', 1_000], ['two', 'open', 2_000], ['three', 'resolved', 3_000], ['merged', 'open', 500]] as const
		) {
			await db.prepare(`INSERT INTO issues (id, source_id, fingerprint, title, culprit, level, status, first_seen, last_seen, merged_into)
					VALUES (?, ?, ?, ?, NULL, 'error', ?, ?, ?, ?)`)
				.bind(`${sourceId}-${name}`, sourceId, name, `Failure ${name}`, status, NOW - age, NOW - age, name === 'merged' ? 'one' : null)
				.run()
			await db.prepare(`INSERT INTO occurrences (id, source_id, fingerprint, event_id, received_at, release, blob_key, applied_at)
					VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`)
				.bind(`occurrence-${sourceId}-${name}`, sourceId, name, `event-${sourceId}-${name}`, NOW - age, `events/${sourceId}/${name}`, NOW)
				.run()
		}
	}
}

function operatorReadsSuite(backend: () => Backend): void {
	const calls = (apps: string[] | null = null) => {
		const { repositories, health } = backend()
		const options: OperationsOperatorOptions = {
			repositories,
			health,
			payloads: new MemoryBlobs(),
			auth: reader(apps),
			principals: { listPrincipals: () => Promise.resolve({ ok: true, principals: [] }) },
			now: () => NOW,
		}
		return new OperationsOperatorUseCases(new Request('https://operations.internal/api/rpc'), options)
	}

	test('health reads the sources and one batch, however many sources and checks there are', async () => {
		const { db, health } = backend()
		const overview = await db.measure(() => calls().health())
		expect({ trips: overview.trips, chain: overview.chain }).toEqual({ trips: 2, chain: 2 })

		expect(overview.value.sources.map((entry) => [entry.source.id, entry.telemetryState, entry.httpChecks.map((check) => check.id)])).toEqual([
			['source-a', 'healthy', ['source-a-second', 'source-a-third', 'source-a-first']],
			['source-b', 'failed', ['source-b-second', 'source-b-third', 'source-b-first']],
			['source-bare', 'unavailable', []],
			['source-hidden', 'healthy', ['source-hidden-second', 'source-hidden-third', 'source-hidden-first']],
		])
		for (const check of overview.value.sources.flatMap((entry) => entry.httpChecks)) {
			const history = await health.history(check.id, 20)
			expect(check.history.map((item) => item.id)).toEqual(history.map((item) => item.id))
			const current = await health.getCurrent(check.id)
			expect(check.current?.consecutiveSuccesses ?? null).toBe(current?.consecutiveSuccesses ?? null)
			expect(check.current?.state ?? null).toBe(current === null ? null : check.id.endsWith('-first') ? 'stale' : 'healthy')
		}
		expect(overview.value.sources[0]?.httpChecks.map((check) => check.history.length)).toEqual([3, 0, 20])

		const one = await db.measure(() => calls().sourceHealth('source-b'))
		expect({ trips: one.trips, chain: one.chain }).toEqual({ trips: 2, chain: 2 })
		const ofOverview = overview.value.sources[1]
		if (ofOverview === undefined) throw new Error('expected source-b')
		expect(one.value).toEqual(ofOverview)
	})

	test('health and issues answer only the sources the caller reads, and ask nothing when there are none', async () => {
		const { db } = backend()
		expect((await calls(['app']).health()).sources.map((entry) => entry.source.id)).toEqual(['source-a', 'source-b', 'source-bare'])
		const issues = await calls(['app']).issues({})
		expect(new Set(issues.items.map((issue) => issue.source.id))).toEqual(new Set(['source-a', 'source-b']))
		expect(issues.summary).toEqual({ total: 6, open: 4, resolved: 2, ignored: 0 })
		await expect(calls(['app']).sourceHealth('source-hidden')).rejects.toThrow()

		const nobody = calls([])
		expect(await db.measure(() => nobody.health())).toMatchObject({ value: { sources: [] }, trips: 1 })
		expect(await db.measure(() => nobody.issues({}))).toMatchObject({ value: { items: [], summary: { total: 0 } }, trips: 1 })
	})

	test('issues reads the sources, one batch and the trends of the page', async () => {
		const { db, repositories } = backend()
		const sourceIds = ['source-a', 'source-b', 'source-bare', 'source-hidden']
		const page = await db.measure(() => calls().issues({ status: 'open', limit: 4 }))
		expect({ trips: page.trips, chain: page.chain }).toEqual({ trips: 3, chain: 3 })
		const listed = await repositories.operator.listIssues({ sourceIds, status: 'open', sort: 'recent', limit: 4 })
		const filter = { sourceIds, status: 'open', sort: 'recent', limit: 4 } as const
		expect((await repositories.operator.issuePage(filter)).issues).toEqual(listed)
		for (const row of listed) expect(row).not.toHaveProperty('part')
		expect(page.value.items.map((issue) => [issue.id, issue.count])).toEqual(
			listed.map((row) => [row.id, Number(row.occurrence_count)]),
		)
		expect(page.value.items.map((issue) => issue.count)).toEqual([2, 2, 2, 1])
		expect(page.value.summary).toEqual({ total: 9, open: 6, resolved: 3, ignored: 0 })
		expect(page.value.nextCursor).not.toBeNull()

		const rest = await calls().issues({ status: 'open', limit: 4, cursor: page.value.nextCursor ?? '' })
		expect(rest.items).toHaveLength(2)
		expect(rest.nextCursor).toBeNull()
	})

	test('an issue without an id gets one before it is listed and counted', async () => {
		const { db } = backend()
		await db.prepare("UPDATE issues SET id = NULL WHERE source_id = 'source-b' AND fingerprint IN ('one', 'merged')").run()
		const page = await db.measure(() => calls().issues({ sourceId: 'source-b' }))
		expect({ trips: page.trips, chain: page.chain }).toEqual({ trips: 5, chain: 5 })
		expect(page.value.items.map((issue) => issue.title)).toEqual(['Failure one', 'Failure two', 'Failure three'])
		expect(page.value.summary).toEqual({ total: 3, open: 2, resolved: 1, ignored: 0 })
		const again = await db.measure(() => calls().issues({ sourceId: 'source-b' }))
		expect(again.value).toEqual(page.value)
		expect(again.trips).toBe(3)
	})
}

describe("the console's operator reads on SQLite, which stands in for D1", () => {
	let backend: Backend
	beforeAll(async () => {
		const db = new RoundTripDatabase(createHarness().db)
		backend = { db, repositories: createSqliteOperationsRepositories(db, { now: () => NOW }), health: new SqliteHealthRepository(db, () => NOW) }
		await seed(backend)
	})
	operatorReadsSuite(() => backend)

	test('counting and charting issues finds the occurrences of each issue by index, never all of a source', async () => {
		const { db, sqlite } = createHarness()
		const seen: string[] = []
		const recording: SqlDatabase = {
			prepare: (sql) => {
				seen.push(sql)
				return db.prepare(sql)
			},
			batch: (statements) => db.batch(statements),
		}
		const counted = new RoundTripDatabase(db)
		await seed({
			db: counted,
			repositories: createSqliteOperationsRepositories(counted, { now: () => NOW }),
			health: new SqliteHealthRepository(counted, () => NOW),
		})
		const { operator } = createSqliteOperationsRepositories(recording, { now: () => NOW })
		const { issues } = await operator.issuePage({ sourceIds: ['source-a'], sort: 'recent', limit: 10 })
		const window = { since: 0, until: NOW, buckets: 2 }
		const merged = await operator.getIssueByCoordinate('source-a', 'merged')
		if (merged === null) throw new Error('expected the merged issue')
		expect(merged.occurrence_count).toBe(1)
		expect(await operator.issueTrends({ issues: [...issues, merged], ...window })).toEqual([
			{ issue_id: 'source-a-merged', bucket: 1, count: 1 },
			{ issue_id: 'source-a-one', bucket: 1, count: 2 },
			{ issue_id: 'source-a-three', bucket: 1, count: 1 },
			{ issue_id: 'source-a-two', bucket: 1, count: 1 },
		])

		const reading = seen.filter((sql) => sql.includes('occurrences occurrence'))
		expect(reading).toHaveLength(3)
		for (const sql of reading) {
			const plan = sqlite.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`).all().map((step) => step.detail)
			const occurrences = plan.filter((step) => /\boccurrence\b/.test(step))
			expect(occurrences).toHaveLength(1)
			expect(occurrences[0]).toContain('idx_occurrences_issue_time (source_id=? AND fingerprint=?')
		}
	})
})

describe.skipIf(postgresUrl === null)("the console's operator reads on Postgres", () => {
	const schema = `operator_reads_${Math.random().toString(36).slice(2, 10)}`
	let connection: PostgresDatabase
	let backend: Backend
	const administer = async (sql: string): Promise<void> => {
		const admin = PostgresDatabase.connect(postgresUrl ?? '')
		await admin.prepare(sql).run()
		await admin.close()
	}
	beforeAll(async () => {
		await administer(`CREATE SCHEMA ${schema}`)
		connection = PostgresDatabase.connect(postgresUrl ?? '', { connection: { search_path: schema }, max: 1 })
		await applyMigrations(connection)
		const db = new RoundTripDatabase(connection)
		backend = { db, repositories: createPostgresOperationsRepositories(db, { now: () => NOW }), health: new PostgresHealthRepository(db, () => NOW) }
		await seed(backend)
	})
	afterAll(async () => {
		await connection.close()
		await administer(`DROP SCHEMA ${schema} CASCADE`)
	})
	operatorReadsSuite(() => backend)
})
