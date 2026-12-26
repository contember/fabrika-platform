// The Zerops installation's cron command as the one-shot process the platform starts, over a real Postgres: it
// settles two runs left behind and exits 0. It holds no vault key, so it composes no backup pass; the Worker's test does
// (`worker-scheduled.test.ts`).

import { PostgresDatabase } from '@fabrika/platform-node'
import { createZeropsArtifactSourceDescriptor } from '@fabrika/provider-zerops'
import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { controlServiceDigest } from '../../fabrika.service'
import { applyMigrations } from '../bun/migrate'
import { createControlRepositories } from '../db'
import { RESTART_GRACE_S } from '../run-lifecycle'
import { hasPostgres, postgresUrl, skipReason } from './helpers/postgres'
import { providerEnvironment } from './helpers/provider'

if (!hasPostgres) console.warn(`cron-process.test.ts ${skipReason}`)

describe.skipIf(!hasPostgres)('the cron process', () => {
	test('fails a run no provider accepted and a run its invocation left behind, and exits 0', async () => {
		if (postgresUrl === null) return
		const name = `control_cron_${Math.random().toString(36).slice(2, 10)}`
		const admin = PostgresDatabase.connect(postgresUrl, { max: 1 })
		await admin.prepare(`CREATE DATABASE ${name}`).run()
		const url = new URL(postgresUrl)
		url.pathname = `/${name}`
		const db = PostgresDatabase.connect(url.href, { max: 1 })
		try {
			await applyMigrations(db)
			const repositories = createControlRepositories(db)
			await repositories.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes' })
			await repositories.registry.upsertAppEnv(providerEnvironment('notes', 'stage'))
			await repositories.runs.createRun({ id: 'run-1', appId: 'notes', env: 'stage', ref: 'refs/heads/main', trigger: 'manual', actor: 'user:test' })
			await db.prepare('UPDATE runs SET created_at = created_at - 7200').run()

			await repositories.registry.upsertAppEnv({ ...providerEnvironment('notes', 'prod'), provider: 'zerops' })
			await repositories.runs.createRun({ id: 'run-2', appId: 'notes', env: 'prod', ref: 'refs/heads/main', trigger: 'manual', actor: 'user:test' })
			// Past the restart grace and short of the stale sweep's age, so only the provider reconcile settles it.
			const started = Math.floor(Date.now() / 1000) - (RESTART_GRACE_S + 60)
			await db.prepare(`UPDATE runs SET status = 'running', created_at = ?, started_at = ? WHERE id = 'run-2'`).bind(started, started).run()

			const child = Bun.spawn([process.execPath, resolve(import.meta.dir, '../zerops/cron.ts')], {
				env: {
					PATH: process.env['PATH'],
					ENVIRONMENT: 'stage',
					FABRIKA_CONTROL_DATABASE_URL: url.href,
					FABRIKA_SERVICE_TABLE_DIGEST: controlServiceDigest({ mcp: false, cli: false }),
					FABRIKA_CONTROL_RUN_LOGS_BUCKET: 'run-logs',
					FABRIKA_CONTROL_RUN_LOGS_ACCESS_KEY_ID: 'access-key',
					FABRIKA_CONTROL_RUN_LOGS_SECRET_ACCESS_KEY: 'secret-key',
					FABRIKA_IAM_RPC_URL: 'http://127.0.0.1:1',
					FABRIKA_IAM_RPC_KEY: 'iam-rpc-key-at-least-32-characters',
					FABRIKA_ZEROPS_ACCESS_TOKEN: 'zt-placeholder',
					FABRIKA_ZEROPS_CLIENT_ID: 'client-1',
					FABRIKA_ZEROPS_PROXY_SOURCE_JSON: JSON.stringify({
						repository: { owner: 'example', name: 'platform' },
						commitSha: 'a'.repeat(40),
						descriptor: await createZeropsArtifactSourceDescriptor('zerops:\n  - setup: proxy\n'),
					}),
					FABRIKA_ZEROPS_PROXY_IAM_URL: 'https://iam.example.test',
					FABRIKA_ZEROPS_PROXY_IAM_KEY: 'px_proxy_placeholder',
				},
				stdout: 'pipe',
				stderr: 'pipe',
			})
			const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text(), new Response(child.stdout).text()])

			expect(exitCode, stderr).toBe(0)
			expect((await repositories.runs.getRun('run-1'))?.status).toBe('failed')
			expect((await repositories.runs.getRun('run-2'))?.status).toBe('failed')
		} finally {
			await db.close()
			await admin.prepare(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).run()
			await admin.close()
		}
	}, 60_000)
})
