// What the schedule runs, as each host calls it: the Worker's `scheduled()` over SQLite, and `node/cron.ts` as the one-shot
// process a platform cron starts, over a real Postgres when FABRIKA_TEST_POSTGRES_URL is set.

import { PostgresDatabase } from '@fabrika/platform-node'
import { describe, expect, mock, spyOn, test } from 'bun:test'
import { resolve } from 'node:path'
import { type HealthRepository, PostgresHealthRepository, SqliteHealthRepository } from '../health-repository.js'
import { applyMigrations } from '../node/migrate.js'
import { createPostgresOperationsRepositories, type OperationsRepositories } from '../repositories.js'
import { emptyIamBinding, TEST_ISSUER } from './helpers/iam.js'
import { createHarness } from './helpers/sqlite.js'

// bun's module mocks are process-wide, so the stub offers every export another suite's stub does.
mock.module('cloudflare:workers', () => ({
	WorkerEntrypoint: class<E> {
		constructor(public readonly ctx: unknown, public readonly env: E) {}
	},
	DurableObject: class<E> {
		constructor(public readonly ctx: unknown, public readonly env: E) {}
	},
}))

const { OperationsWorker } = await import('../worker')

const HOOK = 'https://hooks.example.test/outage'

/** A checked application at `publicOrigin` whose first failed check is an outage, and an alert channel for it. */
async function watched(repositories: OperationsRepositories, health: HealthRepository, publicOrigin: string, target: string): Promise<void> {
	await repositories.sources.upsert({ id: 'source-a', appId: 'app-a', environment: 'prod', displayName: 'App A', enabled: true, publicOrigin })
	await health.upsertCheck({
		id: 'check-a',
		sourceId: 'source-a',
		path: '/healthz',
		enabled: true,
		intervalMs: 60_000,
		timeoutMs: 5_000,
		expectedStatus: 200,
		failureThreshold: 1,
		recoveryThreshold: 1,
		staleAfterMs: 180_000,
	})
	await repositories.alerts.setRule('source-a', 'failed_check', true)
	await repositories.alerts.upsertChannel({ id: 'channel-a', sourceId: 'source-a', scope: 'failed_check', type: 'webhook', target, enabled: true })
}

test("the Worker's scheduled() records an outage and sends its alert", async () => {
	const harness = createHarness()
	const health = new SqliteHealthRepository(harness.db)
	await watched(harness.repositories, health, 'https://app.example.test', HOOK)

	const alerts: unknown[] = []
	const answer = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const request = new Request(input, init)
		if (request.url === 'https://app.example.test/healthz') return new Response(null, { status: 503 })
		if (request.url !== HOOK) throw new Error(`unexpected request to ${request.url}`)
		alerts.push(await request.json())
		return new Response(null, { status: 204 })
	}
	const network = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(answer, { preconnect: fetch.preconnect }))
	try {
		const bindings = {
			DB: harness.db,
			OPERATIONS_PUBLIC_HOST: 'ops.example.test',
			OPERATIONS_SYNC_KEY: 'sync-key',
			ENVIRONMENT: 'stage',
			FABRIKA_IAM_ISSUER: TEST_ISSUER,
			// It serves no sign-in signals: the security step fails, and the alert still goes out.
			IAM: emptyIamBinding,
		}
		const worker: unknown = Reflect.construct(OperationsWorker, [{ waitUntil: () => {} }, bindings])
		if (!(worker instanceof OperationsWorker)) throw new Error('failed to construct the mocked Worker entrypoint')
		await worker.scheduled()
	} finally {
		network.mockRestore()
	}

	expect((await health.getCurrent('check-a'))?.state).toBe('failed')
	expect(alerts).toHaveLength(1)
	expect(harness.sqlite.query('SELECT delivered FROM notification_attempts').all()).toEqual([{ delivered: 1 }])
})

const postgresUrl = process.env['FABRIKA_TEST_POSTGRES_URL']
if (postgresUrl === undefined) console.warn('scheduled.test.ts skipped its process half: set FABRIKA_TEST_POSTGRES_URL to run it')

describe.skipIf(postgresUrl === undefined)('the cron process', () => {
	test('records an outage, tries its alert, and exits 0', async () => {
		if (postgresUrl === undefined) return
		const name = `operations_cron_${Math.random().toString(36).slice(2, 10)}`
		const admin = PostgresDatabase.connect(postgresUrl, { max: 1 })
		await admin.prepare(`CREATE DATABASE ${name}`).run()
		const url = new URL(postgresUrl)
		url.pathname = `/${name}`
		const db = PostgresDatabase.connect(url.href, { max: 1 })
		const application = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(null, { status: 503 }) })
		try {
			await applyMigrations(db)
			const health = new PostgresHealthRepository(db)
			const repositories = createPostgresOperationsRepositories(db)
			// A webhook is https, so the process cannot reach a local one: nothing listens here, and the attempt is recorded.
			await watched(repositories, health, application.url.origin, 'https://127.0.0.1:1/')

			const child = Bun.spawn([process.execPath, resolve(import.meta.dir, '../node/cron.ts')], {
				env: {
					PATH: process.env['PATH'],
					FABRIKA_OPERATIONS_DATABASE_URL: url.href,
					FABRIKA_OPERATIONS_BLOB_BUCKET: 'payloads',
					FABRIKA_OPERATIONS_BLOB_ACCESS_KEY_ID: 'access-key',
					FABRIKA_OPERATIONS_BLOB_SECRET_ACCESS_KEY: 'secret-key',
					OPERATIONS_SYNC_KEY: 'catalog-sync-key-with-at-least-32-characters',
					FABRIKA_IAM_ISSUER: TEST_ISSUER,
					FABRIKA_IAM_RPC_URL: 'http://127.0.0.1:1',
					FABRIKA_IAM_RPC_KEY: 'rpc-key-with-at-least-thirty-two-characters',
				},
				stdout: 'pipe',
				stderr: 'pipe',
			})
			const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])

			expect(exitCode, stderr).toBe(0)
			expect(stdout).toContain('operations maintenance: checks=1/1')
			expect((await health.getCurrent('check-a'))?.state).toBe('failed')
			expect((await db.prepare('SELECT delivered FROM notification_attempts').all()).results).toEqual([{ delivered: 0 }])
		} finally {
			await application.stop(true)
			await db.close()
			await admin.prepare(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).run()
			await admin.close()
		}
	}, 60_000)
})
