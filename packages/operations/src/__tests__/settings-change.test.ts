// What an approval request in Control reads and writes of an environment's settings: the read under the sync key, which
// answers no webhook address, and one change written only over what it expects, on SQLite and, when given, Postgres.

import type { AuthContext, DomainEvent } from '@fabrika/auth'
import type { OperationsSettings, OperationsSettingsChange } from '@fabrika/operations-contract/settings'
import { operationsSettingsReadResponseSchema } from '@fabrika/operations-contract/settings'
import type { SqlDatabase } from '@fabrika/platform'
import { PostgresDatabase } from '@fabrika/platform-node'
import { MemoryBlobs } from '@fabrika/platform/testing'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { type HealthRepository, PostgresHealthRepository, SqliteHealthRepository } from '../health-repository.js'
import { applyMigrations } from '../node/migrate.js'
import { OperationsOperatorUseCases } from '../operator-api.js'
import { createPostgresOperationsRepositories, createSqliteOperationsRepositories, type OperationsRepositories } from '../repositories.js'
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
/** The clock of every store below, which one test moves on. */
let now = 10_000
/** `CHECK` as the store holds it once created. */
const STORED = { ...CHECK, createdAt: 10_000 }

interface Store {
	repositories: OperationsRepositories
	health: HealthRepository
	/** The same alerts over a database on which `meanwhile` runs after every batch. */
	alertsBeside(meanwhile: () => Promise<unknown>): OperationsRepositories['alerts']
}

function beside(db: SqlDatabase, meanwhile: () => Promise<unknown>): SqlDatabase {
	return {
		prepare: (sql) => db.prepare(sql),
		batch: async <T>(statements: Parameters<SqlDatabase['batch']>[0]) => {
			const results = await db.batch<T>(statements)
			await meanwhile()
			return results
		},
	}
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
		const { db, repositories } = createHarness(() => now)
		return {
			repositories,
			health: new SqliteHealthRepository(db, () => now),
			alertsBeside: (meanwhile) => createSqliteOperationsRepositories(beside(db, meanwhile), { now: () => now }).alerts,
		}
	}
	if (postgres === undefined) throw new Error('no Postgres')
	const { db } = postgres
	return {
		alertsBeside: (meanwhile) => createPostgresOperationsRepositories(beside(db, meanwhile), { now: () => now }).alerts,
		repositories: createPostgresOperationsRepositories(postgres.db, { now: () => now }),
		health: new PostgresHealthRepository(postgres.db, () => now),
	}
}

/** One application's source of its own, so the engines' tests share one database. */
async function world(engine: 'sqlite' | 'postgres' = 'sqlite') {
	const { repositories, health, alertsBeside } = store(engine)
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
	const operations = (actions: readonly string[] = ['operations.manage'], managed = appId) => {
		const auth: AuthContext = {
			ok: true,
			principal: { id: 'p-ada', type: 'user', label: 'ada@example.com' },
			can: (action, scope) => actions.includes(action) && scope?.type === 'app' && scope.value === managed,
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
			now: () => now,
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
		alertsBeside,
		operations,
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
		notify: (channelId: string, kind = 'new_issue', message = '1') =>
			repositories.alerts.enqueueNotification({ dedupKey: `${sourceId}:${channelId}:${kind}:${message}`, sourceId, channelId, kind, payload: {} }),
		/** What a delivery pass would send for this source, and where. */
		claimed: async (alerts = repositories.alerts) =>
			(await alerts.claimNotifications({ limit: 100, leaseMs: 1 }))
				.filter((message) => message.dedupKey.startsWith(sourceId))
				.map(({ dedupKey, target }) => `${dedupKey.slice(dedupKey.indexOf(':', sourceId.length + 1))} ${target}`),
		deliveries: async () =>
			(await repositories.operator.listNotificationDeliveries(sourceId)).map((delivery) => [delivery.kind, delivery.abandoned_at !== null]),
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
			checks: [{ id: 'h-1', ...STORED }],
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
	test('is refused to one who does not manage the source, and where the source is gone', async () => {
		const w = await world()
		const change: OperationsSettingsChange = { kind: 'rule', alert: 'new_issue', expected: null, next: true }
		expect(await w.apply(change, ['operations.read', 'operations.triage'])).toBe(404)
		expect(w.audits).toEqual([])
		await w.repositories.sources.upsert({ id: w.sourceId, appId: w.appId, environment: 'prod', displayName: 'x', enabled: false })
		expect(await w.apply(change)).toBe(409)
		expect(await w.repositories.alerts.listRules(w.sourceId)).toEqual([])
	})

	test('never reaches the source of the installation, not even for one who manages it', async () => {
		const w = await world()
		const installation = await w.repositories.security.ensureInstallationSource()
		if (installation === null) throw new Error('no installation source')
		const asManager = w.operations(['operations.manage'], installation.app_id)
		const changes: OperationsSettingsChange[] = [
			{ kind: 'rule', alert: 'new_issue', expected: null, next: true },
			{ kind: 'spike', expected: null, next: { threshold: 1, enabled: true } },
			{ kind: 'channel', id: 'c', expected: null, next: { alert: 'new_issue', enabled: true, target: TARGET } },
			{ kind: 'check', id: 'h', expected: null, next: CHECK },
		]
		for (const change of changes) {
			await expect(asManager.applySettingsChange(installation.id, change)).rejects.toThrow('only the settings of an application')
		}
		expect([await w.repositories.alerts.listRules(installation.id), await w.repositories.alerts.listChannels(installation.id), w.audits]).toEqual([
			[],
			[],
			[],
		])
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
		changes.push({ kind: 'channel', id, expected, next: { alert: 'regression', enabled: true, target: null } })
		await w.notify(id)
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
			expect(await w.deliveries()).toEqual([['new_issue', false]])
		}
	})

	on('what waits for a channel is dropped when its address or alert changes, and kept when it is only switched', async () => {
		const w = await world(engine)
		const id = `c-${w.appId}`
		const seen = { alert: 'new_issue' as const, enabled: true, targetDigest: DIGEST }
		await w.repositories.alerts.upsertChannel({ id, sourceId: w.sourceId, scope: 'new_issue', type: 'webhook', target: TARGET, enabled: true })
		await w.notify(id)
		expect(await w.apply({ kind: 'channel', id, expected: seen, next: { alert: 'new_issue', enabled: false, target: TARGET } })).toBe(200)
		expect([await w.claimed(), await w.deliveries()]).toEqual([[], [['new_issue', false]]])
		const off = { ...seen, enabled: false }
		expect(await w.apply({ kind: 'channel', id, expected: off, next: { alert: 'new_issue', enabled: true, target: null } })).toBe(200)
		expect(await w.claimed()).toEqual([`:new_issue:1 ${TARGET}`])

		const moved = 'https://moved.example.com/'
		const change: OperationsSettingsChange = { kind: 'channel', id, expected: seen, next: { alert: 'new_issue', enabled: true, target: moved } }
		expect(await w.apply({ ...change, expected: off })).toBe(409)
		expect(await w.deliveries()).toEqual([['new_issue', false]])
		expect(await w.apply(change)).toBe(200)
		expect([await w.claimed(), await w.deliveries()]).toEqual([[], [['new_issue', true]]])

		await w.notify(id, 'new_issue', '2')
		const now = { ...seen, targetDigest: new Bun.CryptoHasher('sha256').update(moved).digest('hex') }
		expect(await w.apply({ kind: 'channel', id, expected: now, next: { alert: 'recovery', enabled: true, target: null } })).toBe(200)
		expect([await w.claimed(), await w.deliveries()]).toEqual([[], [['new_issue', true], ['new_issue', true]]])
	})

	on('no message goes to a channel that serves another alert than it was queued for, whoever changed it', async () => {
		const w = await world(engine)
		const row = { id: `c-${w.appId}`, sourceId: w.sourceId, scope: 'new_issue', type: 'webhook', target: TARGET, enabled: true }
		await w.repositories.alerts.upsertChannel(row)
		// A producer that read the channel before its alert changed.
		expect(await w.notify(row.id, 'regression')).toBe(false)
		await w.notify(row.id)
		await w.repositories.alerts.upsertChannel({ ...row, scope: 'recovery' })
		expect(await w.claimed()).toEqual([])
		await w.repositories.alerts.upsertChannel(row)
		expect([await w.claimed(), await w.deliveries()]).toEqual([[], [['new_issue', true]]])
	})

	on('a channel changed while a delivery pass claims sends its old message nowhere else', async () => {
		const w = await world(engine)
		const id = `c-${w.appId}`
		const expected = { alert: 'new_issue' as const, enabled: true, targetDigest: DIGEST }
		await w.repositories.alerts.upsertChannel({ id, sourceId: w.sourceId, scope: 'new_issue', type: 'webhook', target: TARGET, enabled: true })
		await w.notify(id)
		const alerts = w.alertsBeside(() =>
			w.apply({ kind: 'channel', id, expected, next: { alert: 'new_issue', enabled: true, target: 'https://moved.example.com/' } })
		)
		expect([await w.claimed(alerts), await w.deliveries()]).toEqual([[], [['new_issue', true]]])
	})

	on('a delivery under way when its message is dropped still records that it arrived', async () => {
		const w = await world(engine)
		const id = `c-${w.appId}`
		await w.repositories.alerts.upsertChannel({ id, sourceId: w.sourceId, scope: 'new_issue', type: 'webhook', target: TARGET, enabled: true })
		await w.notify(id)
		const message = (await w.repositories.alerts.claimNotifications({ limit: 100, leaseMs: 60_000 })).find((item) =>
			item.dedupKey.startsWith(w.sourceId)
		)
		if (message === undefined) throw new Error('nothing was claimed')
		const expected = { alert: 'new_issue' as const, enabled: true, targetDigest: DIGEST }
		expect(await w.apply({ kind: 'channel', id, expected, next: { alert: 'spike', enabled: true, target: null } })).toBe(200)
		expect(await w.repositories.alerts.completeNotification({ id: message.id, claimToken: message.claimToken, delivered: true })).toBe(true)
		expect((await w.repositories.operator.listNotificationDeliveries(w.sourceId)).map((row) => row.delivered_at !== null)).toEqual([true])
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
		for (
			const changed of [{ path: '/other' }, { enabled: false }, { intervalMs: 1 }, { expectedStatus: 204 }, { staleAfterMs: 1 }, { createdAt: 9_999 }]
		) {
			expect(await w.apply({ kind: 'check', id, expected: { ...STORED, ...changed }, next })).toBe(409)
			expect(await w.apply({ kind: 'check_removal', id, expected: { ...STORED, ...changed } })).toBe(409)
		}
		expect((await w.health.overview([w.sourceId], 5)).get(w.sourceId)?.checks[0]?.history).toHaveLength(1)
		expect(await w.apply({ kind: 'check', id, expected: STORED, next })).toBe(200)
		expect((await w.read())?.checks).toEqual([{ id, ...next, createdAt: 10_000 }])
		expect(await w.apply({ kind: 'check_removal', id, expected: { ...next, createdAt: 10_000 } })).toBe(200)
		expect((await w.read())?.checks).toEqual([])
		expect(await w.health.getCurrent(id)).toBeNull()
	})

	on('a check created again under the same id is not the one that was expected', async () => {
		const w = await world(engine)
		const id = `h-${w.appId}`
		await w.health.upsertCheck({ id, sourceId: w.sourceId, ...CHECK })
		await w.health.deleteCheck(w.sourceId, id)
		try {
			now = 20_000
			expect(await w.apply({ kind: 'check', id, expected: null, next: CHECK })).toBe(200)
			expect(await w.apply({ kind: 'check_removal', id, expected: STORED })).toBe(409)
			expect(await w.apply({ kind: 'check', id, expected: STORED, next: { ...CHECK, path: '/ready' } })).toBe(409)
			expect((await w.read())?.checks).toEqual([{ id, ...STORED, createdAt: 20_000 }])
		} finally {
			now = 10_000
		}
	})

	on('another spelling of the address is the same address, and drops nothing', async () => {
		const w = await world(engine)
		const id = `c-${w.appId}`
		const spelled = TARGET.replace('hooks.example.com', 'HOOKS.example.com:443')
		await w.repositories.alerts.upsertChannel({ id, sourceId: w.sourceId, scope: 'new_issue', type: 'webhook', target: spelled, enabled: true })
		await w.notify(id)
		expect((await w.read())?.channels).toMatchObject([{ targetDigest: DIGEST }])
		const expected = { alert: 'new_issue' as const, enabled: true, targetDigest: DIGEST }
		expect(await w.apply({ kind: 'channel', id, expected, next: { alert: 'new_issue', enabled: true, target: TARGET } })).toBe(200)
		expect(await w.claimed()).toEqual([`:new_issue:1 ${TARGET}`])
	})

	on('a channel turned off while a delivery pass claims still gets the message, which would lose its last attempt', async () => {
		const w = await world(engine)
		const id = `c-${w.appId}`
		const channel = { id, sourceId: w.sourceId, scope: 'new_issue', type: 'webhook', target: TARGET, enabled: true }
		await w.repositories.alerts.upsertChannel(channel)
		await w.notify(id)
		const alerts = w.alertsBeside(() => w.repositories.alerts.upsertChannel({ ...channel, enabled: false }))
		expect([await w.claimed(alerts), await w.deliveries()]).toEqual([[`:new_issue:1 ${TARGET}`], [['new_issue', false]]])
		expect(await w.claimed()).toEqual([])
	})

	on('two changes over the same setting at the same time: one is written', async () => {
		const w = await world(engine)
		await w.health.upsertCheck({ id: `h-${w.appId}`, sourceId: w.sourceId, ...CHECK })
		const results = await Promise.all([
			w.apply({ kind: 'check', id: `h-${w.appId}`, expected: STORED, next: { ...CHECK, path: '/one' } }),
			w.apply({ kind: 'check_removal', id: `h-${w.appId}`, expected: STORED }),
		])
		expect(results.sort()).toEqual([200, 409])
	})
})

describe.skipIf(postgresUrl === null)('a message queued while the address of its channel changes, on Postgres', () => {
	const moved = 'https://moved.example.com/'

	/** How many statements of this database wait for a lock. */
	async function waiting(sql: Bun.SQL): Promise<number> {
		const rows = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM pg_stat_activity
			WHERE datname = current_database() AND wait_event_type = 'Lock'`
		return rows[0]?.count ?? 0
	}
	async function until(holds: () => Promise<boolean>): Promise<void> {
		for (let tries = 0; tries < 1_000; tries++) {
			if (await holds()) return
			await Bun.sleep(5)
		}
		throw new Error('it did not come to that')
	}

	/**
	 * Another transaction holds the message's dedup key, so the producer stops between its read of the channel and its
	 * commit; the change runs then, and the producer goes on.
	 */
	async function race(w: Awaited<ReturnType<typeof world>>, scope: string, dedupKey: string, produce: () => Promise<unknown>): Promise<void> {
		if (postgresUrl === null || postgres === undefined) throw new Error('no Postgres')
		const id = `c-${w.appId}`
		await w.repositories.alerts.upsertChannel({ id, sourceId: w.sourceId, scope, type: 'webhook', target: TARGET, enabled: true })
		const sql = new Bun.SQL({ url: postgresUrl, adapter: 'postgres', max: 1, connection: { search_path: postgres.schema } })
		const watcher = new Bun.SQL({ url: postgresUrl, adapter: 'postgres', max: 1 })
		try {
			await sql`BEGIN`
			await sql`INSERT INTO notification_outbox (id, dedup_key, source_id, channel_id, kind, payload, created_at, visible_at)
				VALUES (${`held-${w.appId}`}, ${dedupKey}, ${w.sourceId}, ${id}, ${scope}, '{}', 1, 1)`
			const produced = produce()
			await until(async () => (await waiting(watcher)) === 1)
			let changed = false
			const alert = scope === 'new_issue' ? 'new_issue' : 'unhealthy_telemetry'
			const expected = { alert, enabled: true, targetDigest: DIGEST } as const
			const change = w.apply({ kind: 'channel', id, expected, next: { alert, enabled: true, target: moved } }).finally(() => {
				changed = true
			})
			await until(async () => changed || (await waiting(watcher)) === 2)
			await sql`ROLLBACK`
			await produced
			expect(await change).toBe(200)
		} finally {
			await sql.close()
			await watcher.close()
		}
	}

	test('is dropped with the others, whichever producer queues it', async () => {
		const issue = await world('postgres')
		await race(issue, 'new_issue', `${issue.sourceId}:c-${issue.appId}:new_issue:1`, () => issue.notify(`c-${issue.appId}`))
		expect([await issue.claimed(), await issue.deliveries()]).toEqual([[], [['new_issue', true]]])

		const health = await world('postgres')
		await health.repositories.alerts.setRule(health.sourceId, 'unhealthy_telemetry', true)
		const transition = {
			id: `t-${health.appId}`,
			sourceId: health.sourceId,
			checkId: null,
			kind: 'unhealthy_telemetry' as const,
			from: 'healthy' as const,
			to: 'failed' as const,
			at: 10_000,
		}
		await race(
			health,
			'unhealthy_telemetry',
			`health:${transition.id}:unhealthy_telemetry:c-${health.appId}`,
			() =>
				health.health.recordTelemetryObservation({
					id: `o-${health.appId}`,
					sourceId: health.sourceId,
					evaluated: { state: 'failed', observedAt: 10_000, observation: { observedAt: 10_000, deadLetters: 1 } },
					transition,
				}),
		)
		expect(await health.deliveries()).toEqual([['unhealthy_telemetry', true]])
	})

	test('a delivery pass waits for no change, so the two never wait for each other', async () => {
		if (postgresUrl === null || postgres === undefined) throw new Error('no Postgres')
		const w = await world('postgres')
		const id = `c-${w.appId}`
		await w.repositories.alerts.upsertChannel({ id, sourceId: w.sourceId, scope: 'new_issue', type: 'webhook', target: TARGET, enabled: true })
		await w.notify(id)
		await w.repositories.alerts.upsertChannel({ id, sourceId: w.sourceId, scope: 'recovery', type: 'webhook', target: TARGET, enabled: true })
		const sql = new Bun.SQL({ url: postgresUrl, adapter: 'postgres', max: 1, connection: { search_path: postgres.schema } })
		try {
			await sql`BEGIN`
			await sql`UPDATE notification_outbox SET attempts = attempts WHERE channel_id = ${id}`
			expect(await w.claimed()).toEqual([])
			expect(await w.deliveries()).toEqual([['new_issue', false]])
			await sql`ROLLBACK`
			expect(await w.claimed()).toEqual([])
			expect(await w.deliveries()).toEqual([['new_issue', true]])
		} finally {
			await sql.close()
		}
	})
})
