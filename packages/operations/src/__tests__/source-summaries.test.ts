// `sourceSummaries`: every source the caller reads with its open issues and its last event. The suite runs on SQLite
// and, with FABRIKA_TEST_POSTGRES_URL, on Postgres.

import type { AuthContext } from '@fabrika/auth'
import type { IssueMutation } from '@fabrika/operations-contract'
import { INSTALLATION_ENVIRONMENT, type OperationsSourceActivityDto } from '@fabrika/operations-contract/operator-api'
import { PostgresDatabase } from '@fabrika/platform-node'
import { MemoryBlobs } from '@fabrika/platform/testing'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { SqliteHealthRepository } from '../health-repository.js'
import { INSTALLATION_SOURCE } from '../installation-source.js'
import { applyMigrations } from '../node/migrate.js'
import { OperationsOperatorUseCases } from '../operator-api.js'
import { createPostgresOperationsRepositories, type OperationsRepositories } from '../repositories.js'
import { createHarness } from './helpers/sqlite.js'

/** Past int4, as every stored millisecond time is: Postgres answers it as a string. */
const T0 = 1_800_000_000_000

/** A caller holding `actions` at the given apps and environments; `null` holds them globally. */
function caller(scopes: { apps?: string[]; environments?: string[] } | null, actions: string[] = ['operations.read']): AuthContext {
	const held = { app: scopes?.apps ?? [], environment: scopes?.environments ?? [] }
	const values = (dimension: string): string[] => dimension === 'app' ? held.app : dimension === 'environment' ? held.environment : []
	return {
		ok: true,
		principal: { id: 'operator-id', type: 'user', label: 'operator@example.test' },
		can: (action, scope) => actions.includes(action) && (scopes === null || (scope != null && values(scope.type).includes(scope.value))),
		scopedTo: (action, dimension) => !actions.includes(action) ? [] : scopes === null ? null : values(dimension),
		audit: () => Promise.resolve(),
	}
}

function summariesSuite(label: string, open: () => Promise<OperationsRepositories>) {
	describe(`sourceSummaries (${label})`, () => {
		let repositories: OperationsRepositories
		beforeEach(async () => {
			repositories = await open()
		})

		const operations = (auth: AuthContext): OperationsOperatorUseCases =>
			new OperationsOperatorUseCases(new Request('https://operations.internal/api/rpc'), {
				repositories,
				health: new SqliteHealthRepository(createHarness().db),
				payloads: new MemoryBlobs(),
				auth,
				principals: { listPrincipals: () => Promise.reject(new Error('not asked')) },
				now: () => T0,
			})
		const source = (id: string, appId: string, environment: string = 'prod'): Promise<unknown> =>
			repositories.sources.upsert({ id, appId, environment, displayName: id, enabled: true })
		const event = (sourceId: string, fingerprint: string, receivedAt: number): Promise<unknown> =>
			repositories.ingest.record({
				sourceId,
				fingerprint,
				eventId: `${fingerprint}-${receivedAt}`,
				title: fingerprint,
				culprit: null,
				level: 'error',
				release: null,
				receivedAt,
				blobKey: `events/${fingerprint}`,
			})
		const triage = (sourceId: string, fingerprint: string, mutation: IssueMutation): Promise<unknown> =>
			repositories.issues.mutate({ sourceId, fingerprint, mutation, actorId: null, actorLabel: null })
		const counted = (items: readonly OperationsSourceActivityDto[]) => items.map((item) => [item.source.id, item.openIssues, item.lastEventAt])

		test('counts what the Errors page counts as open: a snoozed, ignored, resolved or merged issue is not', async () => {
			await source('shop-prod', 'shop')
			for (const [index, fingerprint] of ['open', 'target', 'merged', 'ignored', 'resolved', 'snoozed-until', 'snoozed-count'].entries()) {
				await event('shop-prod', fingerprint, T0 + index)
			}
			const all = operations(caller(null))
			expect(counted((await all.sourceSummaries()).items)).toEqual([['shop-prod', 7, T0 + 6]])
			await triage('shop-prod', 'merged', { kind: 'merge', target: 'target' })
			await triage('shop-prod', 'ignored', { kind: 'status', status: 'ignored' })
			await triage('shop-prod', 'resolved', { kind: 'status', status: 'resolved' })
			// Past already: an issue is reopened by its next event, not by the clock.
			await triage('shop-prod', 'snoozed-until', { kind: 'snooze_until', until: T0 - 1 })
			await triage('shop-prod', 'snoozed-count', { kind: 'snooze_count', additional: 5, currentCount: 0 })
			const { items } = await all.sourceSummaries()
			expect(counted(items)).toEqual([['shop-prod', 2, T0 + 6]])
			const errors = await all.issues({ sourceId: 'shop-prod', status: 'open' })
			expect([errors.items.length, errors.summary.open]).toEqual([2, 2])

			// A regression counts again.
			await event('shop-prod', 'resolved', T0 + 100)
			expect(counted((await all.sourceSummaries()).items)).toEqual([['shop-prod', 3, T0 + 100]])
		})

		test('the last event is the newest received, also one of an ignored or merged issue, and never a delayed older one', async () => {
			await source('shop-prod', 'shop')
			await source('shop-stage', 'shop', 'stage')
			await event('shop-prod', 'target', T0)
			await event('shop-prod', 'merged', T0 + 50)
			await triage('shop-prod', 'merged', { kind: 'merge', target: 'target' })
			await event('shop-prod', 'target', T0 - 1_000)
			await event('shop-stage', 'ignored', T0)
			await triage('shop-stage', 'ignored', { kind: 'status', status: 'ignored' })
			await event('shop-stage', 'ignored', T0 + 70)
			expect(counted((await operations(caller(null)).sourceSummaries()).items)).toEqual([
				['shop-prod', 1, T0 + 50],
				['shop-stage', 0, T0 + 70],
			])
		})

		test('answers the sources the caller reads, one without events included, and none to a caller without operations.read', async () => {
			await source('billing-prod', 'billing')
			await source('shop-prod', 'shop')
			await source('shop-stage', 'shop', 'stage')
			await event('billing-prod', 'secret', T0)
			await event('shop-prod', 'open', T0)
			const byApp = await operations(caller({ apps: ['shop'] })).sourceSummaries()
			expect(counted(byApp.items)).toEqual([['shop-prod', 1, T0], ['shop-stage', 0, null]])
			expect(byApp.items.map((item) => item.source)).toEqual((await operations(caller({ apps: ['shop'] })).sources()).items)
			expect(counted((await operations(caller({ environments: ['stage'] })).sourceSummaries()).items)).toEqual([['shop-stage', 0, null]])
			expect((await operations(caller(null, ['operations.triage'])).sourceSummaries()).items).toEqual([])
		})

		test("the installation's source answers a grant at IAM's app id or a global one, never an environment grant", async () => {
			const installation = await repositories.security.ensureInstallationSource()
			if (installation === null) throw new Error('installation source was not created')
			for (const auth of [caller(null), caller({ apps: [INSTALLATION_SOURCE.appId] })]) {
				expect(counted((await operations(auth).sourceSummaries()).items)).toEqual([[installation.id, 0, null]])
			}
			expect((await operations(caller({ environments: [INSTALLATION_ENVIRONMENT] })).sourceSummaries()).items).toEqual([])
		})

		test('answers more sources than D1 binds in one statement', async () => {
			for (let index = 0; index < 120; index++) await source(`fleet-${index}`, `app-${index}`)
			await event('fleet-119', 'open', T0)
			const { items } = await operations(caller(null)).sourceSummaries()
			expect(items).toHaveLength(120)
			expect(items.find((item) => item.source.id === 'fleet-119')).toMatchObject({ openIssues: 1, lastEventAt: T0 })
		})
	})
}

summariesSuite('SQLite', () => Promise.resolve(createHarness(() => T0).repositories))

const postgresUrl = process.env['FABRIKA_TEST_POSTGRES_URL'] ?? null
if (postgresUrl === null) {
	console.warn('source-summaries.test.ts skipped on Postgres: set FABRIKA_TEST_POSTGRES_URL')
}

describe.skipIf(postgresUrl === null)('on Postgres', () => {
	const schema = `operations_${Math.random().toString(36).slice(2, 10)}`
	let db: PostgresDatabase | null = null

	const asAdmin = async (sql: string): Promise<void> => {
		if (postgresUrl === null) return
		const admin = PostgresDatabase.connect(postgresUrl)
		await admin.prepare(sql).run()
		await admin.close()
	}

	beforeAll(async () => {
		if (postgresUrl === null) return
		await asAdmin(`CREATE SCHEMA ${schema}`)
		db = PostgresDatabase.connect(postgresUrl, { connection: { search_path: schema }, max: 1 })
		await applyMigrations(db)
	})
	afterAll(async () => {
		await db?.close()
		await asAdmin(`DROP SCHEMA ${schema} CASCADE`)
	})

	summariesSuite('Postgres', async () => {
		if (db === null) throw new Error('fixture')
		await db.prepare('TRUNCATE sources CASCADE').run()
		return createPostgresOperationsRepositories(db, { now: () => T0 })
	})
})
