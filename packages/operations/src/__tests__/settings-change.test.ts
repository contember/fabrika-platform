// What an approval request in Control reads and writes of an environment's settings: the read under the sync key, which
// answers no webhook address, and one change written only over what it expects, on SQLite and, when given, Postgres.

import type { AuthContext, DomainEvent } from '@fabrika/auth'
import type { OperationsSettings, OperationsSettingsChange } from '@fabrika/operations-contract/settings'
import { operationsSettingsReadResponseSchema } from '@fabrika/operations-contract/settings'
import { PostgresDatabase } from '@fabrika/platform-node'
import { MemoryBlobs } from '@fabrika/platform/testing'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { type HealthRepository, PostgresHealthRepository, SqliteHealthRepository } from '../health-repository.js'
import { applyMigrations } from '../node/migrate.js'
import { OperationsOperatorUseCases } from '../operator-api.js'
import { createPostgresOperationsRepositories, type OperationsRepositories } from '../repositories.js'
import { handleOperationsSettingsRequest } from '../settings-handler.js'
import { createHarness } from './helpers/sqlite.js'

const SYNC_KEY = 'k'.repeat(32)
const TARGET = 'https://hooks.example.com/services/secret-token'
const DIGEST = new Bun.CryptoHasher('sha256').update(TARGET).digest('hex')
const CHECK = {
	path: '/health',
	enabled: true,
	intervalMs: 60_000,
	timeoutMs: 5_000,
	expectedStatus: 200,
	failureThreshold: 3,
	recoveryThreshold: 2,
	staleAfterMs: 180_000,
}

interface Store {
	repositories: OperationsRepositories
	health: HealthRepository
}

const postgresUrl = process.env['FABRIKA_TEST_POSTGRES_URL'] ?? null
if (postgresUrl === null) console.warn('settings-change.test.ts: set FABRIKA_TEST_POSTGRES_URL to run its guarded writes on Postgres too')
let postgres: { readonly schema: string; readonly db: PostgresDatabase } | undefined

beforeAll(async () => {
	if (postgresUrl === null) return
	const schema = `settings_${Math.random().toString(36).slice(2, 10)}`
	const admin = PostgresDatabase.connect(postgresUrl)
	await admin.prepare(`CREATE SCHEMA ${schema}`).run()
	await admin.close()
	// The migrations hold a session lock, so they run on one connection; the races below take several.
	const migrating = PostgresDatabase.connect(postgresUrl, { connection: { search_path: schema }, max: 1 })
	await applyMigrations(migrating)
	await migrating.close()
	postgres = { schema, db: PostgresDatabase.connect(postgresUrl, { connection: { search_path: schema }, max: 4 }) }
})

afterAll(async () => {
	if (postgresUrl === null || postgres === undefined) return
	await postgres.db.close()
	const admin = PostgresDatabase.connect(postgresUrl)
	await admin.prepare(`DROP SCHEMA ${postgres.schema} CASCADE`).run()
	await admin.close()
})

function store(engine: 'sqlite' | 'postgres'): Store {
	if (engine === 'sqlite') {
		const { db, repositories } = createHarness(() => 10_000)
		return { repositories, health: new SqliteHealthRepository(db, () => 10_000) }
	}
	if (postgres === undefined) throw new Error('no Postgres')
	return {
		repositories: createPostgresOperationsRepositories(postgres.db, { now: () => 10_000 }),
		health: new PostgresHealthRepository(postgres.db, () => 10_000),
	}
}

/** One application's source of its own, so the engines' tests share one database. */
async function world(engine: 'sqlite' | 'postgres' = 'sqlite') {
	const { repositories, health } = store(engine)
	const appId = `app-${Math.random().toString(36).slice(2, 10)}`
	const sourceId = `source-${appId}`
	await repositories.sources.upsert({
		id: sourceId,
		appId,
		environment: 'prod',
		displayName: appId,
		enabled: true,
		publicOrigin: `https://${appId}.example.com`,
	})
	const audits: DomainEvent[] = []
	const operations = (actions: readonly string[] = ['operations.manage']) => {
		const auth: AuthContext = {
			ok: true,
			principal: { id: 'p-ada', type: 'user', label: 'ada@example.com' },
			can: (action, scope) => actions.includes(action) && scope?.type === 'app' && scope.value === appId,
			scopedTo: (action) => (actions.includes(action) ? [appId] : []),
			audit: (event) => {
				audits.push(event)
				return Promise.resolve()
			},
		}
		return new OperationsOperatorUseCases(new Request('https://operations.internal/api/rpc'), {
			repositories,
			health,
			payloads: new MemoryBlobs(),
			auth,
			principals: { listPrincipals: () => Promise.resolve({ ok: true, principals: [] }) },
			now: () => 10_000,
		})
	}
	const request = (coordinate: unknown, init: { key?: string; method?: string } = {}) =>
		handleOperationsSettingsRequest(
			new Request('https://operations.internal/private/settings/read', {
				method: init.method ?? 'POST',
				headers: { authorization: `Bearer ${init.key ?? SYNC_KEY}` },
				...(init.method === 'GET' ? {} : { body: JSON.stringify({ coordinate }) }),
			}),
			{ repositories, health, syncKey: SYNC_KEY },
		)
	return {
		repositories,
		health,
		appId,
		sourceId,
		audits,
		request,
		read: async (environment = 'prod'): Promise<OperationsSettings | null> =>
			operationsSettingsReadResponseSchema.parse(await (await request({ appId, environment })).json()).settings,
		apply: async (change: OperationsSettingsChange, actions?: readonly string[]): Promise<number> => {
			try {
				await operations(actions).applySettingsChange(sourceId, change)
				return 200
			} catch (error) {
				if (error instanceof Error && 'httpStatus' in error && typeof error.httpStatus === 'number') return error.httpStatus
				throw error
			}
		},
		notify: (channelId: string) =>
			repositories.alerts.enqueueNotification({ dedupKey: `${sourceId}:${channelId}`, sourceId, channelId, kind: 'new_issue', payload: {} }),
	}
}

describe('the settings read', () => {
	test('answers the settings of an application source with the host and digest of a webhook, never its address', async () => {
		const w = await world()
		expect(await w.read()).toEqual({
			sourceId: w.sourceId,
			publicOrigin: `https://${w.appId}.example.com`,
			spike: null,
			rules: [],
			channels: [],
			checks: [],
		})
		await w.repositories.alerts.setRule(w.sourceId, 'regression', false)
		await w.repositories.alerts.setRule(w.sourceId, 'security', true)
		await w.repositories.alerts.setConfig(w.sourceId, { threshold: 7, enabled: true })
		await w.repositories.alerts.upsertChannel({ id: 'c-1', sourceId: w.sourceId, scope: 'new_issue', type: 'webhook', target: TARGET, enabled: true })
		await w.health.upsertCheck({ id: 'h-1', sourceId: w.sourceId, ...CHECK })
		await w.notify('c-1')
		const answer = await (await w.request({ appId: w.appId, environment: 'prod' })).text()
		expect(answer).not.toContain('secret-token')
		expect(operationsSettingsReadResponseSchema.parse(JSON.parse(answer)).settings).toMatchObject({
			spike: { threshold: 7, enabled: true },
			rules: [{ alert: 'regression', enabled: false }],
			channels: [{ id: 'c-1', alert: 'new_issue', enabled: true, host: 'hooks.example.com', targetDigest: DIGEST, notified: true }],
			checks: [{ id: 'h-1', ...CHECK }],
		})
	})

	test('takes the sync key and a POST, and knows neither an absent source nor the installation of its own', async () => {
		const w = await world()
		const coordinate = { appId: w.appId, environment: 'prod' }
		const answers = await Promise.all([
			w.request(coordinate, { key: 'x'.repeat(32) }),
			w.request(coordinate, { method: 'GET' }),
			w.request({ appId: w.appId }),
			w.request(coordinate),
		])
		expect(answers.map((answer) => answer.status)).toEqual([401, 405, 400, 200])
		expect(await w.read('staging')).toBeNull()
		await w.repositories.security.ensureInstallationSource()
		const installation = (await w.repositories.sources.list()).find((source) => source.origin === 'installation')
		const own = await (await w.request({ appId: installation?.app_id, environment: installation?.environment })).json()
		expect(own).toEqual({ settings: null })
	})
})

describe('a settings change', () => {
	test('is refused to one who does not manage the source, and where the source is the installation or gone', async () => {
		const w = await world()
		const change: OperationsSettingsChange = { kind: 'rule', alert: 'new_issue', expected: null, next: true }
		expect(await w.apply(change, ['operations.read', 'operations.triage'])).toBe(404)
		expect(w.audits).toEqual([])
		await w.repositories.sources.upsert({ id: w.sourceId, appId: w.appId, environment: 'prod', displayName: 'x', enabled: false })
		expect(await w.apply(change)).toBe(409)
		expect(await w.repositories.alerts.listRules(w.sourceId)).toEqual([])
	})

	test('refuses what the console refuses: a private address, an endless timeout, a path of another host', async () => {
		const w = await world()
		for (const target of ['http://hooks.example.com/x', 'https://10.0.0.1/x', 'https://user:pw@hooks.example.com/', null]) {
			expect(await w.apply({ kind: 'channel', id: 'c', expected: null, next: { alert: 'spike', enabled: true, target } })).toBe(400)
		}
		for (const broken of [{ timeoutMs: 60_000 }, { path: '//other.example.com/' }, { expectedStatus: 700 }]) {
			const change: OperationsSettingsChange = { kind: 'check', id: 'h', expected: null, next: { ...CHECK, ...broken } }
			await expect(w.apply(change)).rejects.toThrow(RangeError)
		}
		expect(await w.read()).toMatchObject({ channels: [], checks: [] })
		expect(w.audits).toEqual([])
	})
})

describe.each(['sqlite', 'postgres'] as const)('a guarded settings write on %s', (engine) => {
	const on = test.skipIf(engine === 'postgres' && postgresUrl === null)

	on('the spike setting and a rule are written only over what was expected', async () => {
		const w = await world(engine)
		const first = { threshold: 10, enabled: true }
		expect(await w.apply({ kind: 'spike', expected: null, next: first })).toBe(200)
		expect(await w.apply({ kind: 'spike', expected: null, next: { threshold: 1, enabled: true } })).toBe(409)
		expect(await w.apply({ kind: 'spike', expected: { ...first, enabled: false }, next: { threshold: 1, enabled: true } })).toBe(409)
		expect((await w.read())?.spike).toEqual(first)
		expect(await w.apply({ kind: 'spike', expected: first, next: { threshold: 20, enabled: false } })).toBe(200)
		expect((await w.read())?.spike).toEqual({ threshold: 20, enabled: false })

		expect(await w.apply({ kind: 'rule', alert: 'new_issue', expected: null, next: true })).toBe(200)
		expect(await w.apply({ kind: 'rule', alert: 'new_issue', expected: null, next: false })).toBe(409)
		expect(await w.apply({ kind: 'rule', alert: 'new_issue', expected: true, next: false })).toBe(200)
		expect(await w.apply({ kind: 'rule', alert: 'new_issue', expected: true, next: true })).toBe(409)
		expect((await w.read())?.rules).toEqual([{ alert: 'new_issue', enabled: false }])
		expect(w.audits.map((event) => event.action)).toEqual([
			'operations.alert.spike',
			'operations.alert.spike',
			'operations.alert.rule',
			'operations.alert.rule',
		])
	})

	on('a channel is created once, changed and removed only as expected, and its address stays when none is given', async () => {
		const w = await world(engine)
		const id = `c-${w.appId}`
		const created = { alert: 'new_issue' as const, enabled: true }
		expect(await w.apply({ kind: 'channel', id, expected: null, next: { ...created, target: TARGET } })).toBe(200)
		expect(await w.apply({ kind: 'channel', id, expected: null, next: { ...created, target: TARGET } })).toBe(409)
		const seen = { ...created, targetDigest: DIGEST }
		const disable = { alert: 'spike' as const, enabled: false, target: null }
		for (const changed of [{ enabled: false }, { alert: 'spike' as const }, { targetDigest: 'a'.repeat(64) }]) {
			expect(await w.apply({ kind: 'channel', id, expected: { ...seen, ...changed }, next: disable })).toBe(409)
			expect(await w.apply({ kind: 'channel_removal', id, expected: { ...seen, ...changed } })).toBe(409)
		}
		expect(await w.apply({ kind: 'channel', id, expected: seen, next: disable })).toBe(200)
		const now = { alert: 'spike' as const, enabled: false, targetDigest: DIGEST }
		expect((await w.read())?.channels).toEqual([{ id, ...now, host: 'hooks.example.com', notified: false }])
		expect(await w.apply({ kind: 'channel_removal', id, expected: now })).toBe(200)
		expect((await w.read())?.channels).toEqual([])
		expect(w.audits.map((event) => event.action)).toEqual(['create', 'update', 'delete'].map((verb) => `operations.alert_channel.${verb}`))
	})

	on('a channel the delivery history names is not removed', async () => {
		const w = await world(engine)
		const id = `c-${w.appId}`
		await w.repositories.alerts.upsertChannel({ id, sourceId: w.sourceId, scope: 'new_issue', type: 'webhook', target: TARGET, enabled: true })
		await w.notify(id)
		expect(await w.apply({ kind: 'channel_removal', id, expected: { alert: 'new_issue', enabled: true, targetDigest: DIGEST } })).toBe(409)
		expect((await w.read())?.channels).toHaveLength(1)
	})

	on('a channel changed between the read and the write is left as it is', async () => {
		const w = await world(engine)
		const id = `c-${w.appId}`
		const row = { id, sourceId: w.sourceId, scope: 'new_issue', type: 'webhook', target: TARGET, enabled: true }
		await w.repositories.alerts.upsertChannel(row)
		const list = w.repositories.alerts.listChannels.bind(w.repositories.alerts)
		const expected = { alert: 'new_issue' as const, enabled: true, targetDigest: DIGEST }
		const changes: OperationsSettingsChange[] = [
			{ kind: 'channel', id, expected, next: { alert: 'new_issue', enabled: false, target: null } },
			{ kind: 'channel_removal', id, expected },
		]
		for (const change of changes) {
			await w.repositories.alerts.upsertChannel(row)
			w.repositories.alerts.listChannels = async (sourceId) => {
				const rows = await list(sourceId)
				await w.repositories.alerts.upsertChannel({ ...row, target: 'https://other.example.com/' })
				return rows
			}
			expect(await w.apply(change)).toBe(409)
			w.repositories.alerts.listChannels = list
			expect((await w.read())?.channels).toMatchObject([{ host: 'other.example.com', enabled: true }])
		}
	})

	on('a check is created once, changed and removed with its history only as expected', async () => {
		const w = await world(engine)
		const id = `h-${w.appId}`
		expect(await w.apply({ kind: 'check', id, expected: null, next: CHECK })).toBe(200)
		expect(await w.apply({ kind: 'check', id, expected: null, next: CHECK })).toBe(409)
		const next = { ...CHECK, path: '/ready', intervalMs: 120_000, enabled: false }
		await w.health.recordHttpObservation({
			sourceId: w.sourceId,
			checkId: id,
			observationId: `o-${w.appId}`,
			attempt: { successful: true, observedAt: 10_000, latencyMs: 1, status: 200, detailCode: 'ok' },
			decision: {
				current: {
					state: 'healthy',
					observedAt: 10_000,
					latencyMs: 1,
					detailCode: 'ok',
					consecutiveFailures: 0,
					consecutiveSuccesses: 2,
					transitionId: null,
				},
				transition: null,
			},
		})
		for (const changed of [{ path: '/other' }, { enabled: false }, { intervalMs: 1 }, { expectedStatus: 204 }, { staleAfterMs: 1 }]) {
			expect(await w.apply({ kind: 'check', id, expected: { ...CHECK, ...changed }, next })).toBe(409)
			expect(await w.apply({ kind: 'check_removal', id, expected: { ...CHECK, ...changed } })).toBe(409)
		}
		expect((await w.health.overview([w.sourceId], 5)).get(w.sourceId)?.checks[0]?.history).toHaveLength(1)
		expect(await w.apply({ kind: 'check', id, expected: CHECK, next })).toBe(200)
		expect((await w.read())?.checks).toEqual([{ id, ...next }])
		expect(await w.apply({ kind: 'check_removal', id, expected: next })).toBe(200)
		expect((await w.read())?.checks).toEqual([])
		expect(await w.health.getCurrent(id)).toBeNull()
	})

	on('two changes over the same setting at the same time: one is written', async () => {
		const w = await world(engine)
		await w.health.upsertCheck({ id: `h-${w.appId}`, sourceId: w.sourceId, ...CHECK })
		const results = await Promise.all([
			w.apply({ kind: 'check', id: `h-${w.appId}`, expected: CHECK, next: { ...CHECK, path: '/one' } }),
			w.apply({ kind: 'check_removal', id: `h-${w.appId}`, expected: CHECK }),
		])
		expect(results.sort()).toEqual([200, 409])
	})
})
