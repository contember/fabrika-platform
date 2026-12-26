// `node/prune.ts` as the one-shot process a platform cron starts, over a real Postgres when FABRIKA_TEST_POSTGRES_URL is
// set. What the sweep deletes from each table is `cron.test.ts`'s subject; here one old row must be gone once the process
// has exited. The Worker's `scheduled()` is in `index.test.ts`.

import { PostgresDatabase } from '@fabrika/platform-node'
import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { applyMigrations } from '../node/migrate'
import { hasPostgres, postgresUrl, skipReason } from './helpers/postgres'

const INSERT_LOG = `INSERT INTO auth_log (request_id, app, kind, decision, created_at) VALUES (?, 'notes', 'authenticate', 'allow', ?)`

if (!hasPostgres) console.warn(`prune-process.test.ts ${skipReason}`)

describe.skipIf(!hasPostgres)('the prune process', () => {
	test('finishes its deletes before it exits 0', async () => {
		if (postgresUrl === null) return
		const name = `iam_prune_${Math.random().toString(36).slice(2, 10)}`
		const admin = PostgresDatabase.connect(postgresUrl, { max: 1 })
		await admin.prepare(`CREATE DATABASE ${name}`).run()
		const url = new URL(postgresUrl)
		url.pathname = `/${name}`
		const db = PostgresDatabase.connect(url.href, { max: 1 })
		try {
			await applyMigrations(db)
			const now = Math.floor(Date.now() / 1000)
			// The default retention is 30 days.
			await db.prepare(INSERT_LOG).bind('old', now - 40 * 86_400).run()
			await db.prepare(INSERT_LOG).bind('recent', now - 86_400).run()
			const child = Bun.spawn([process.execPath, resolve(import.meta.dir, '../node/prune.ts')], {
				env: {
					PATH: process.env['PATH'],
					FABRIKA_IAM_DATABASE_URL: url.href,
					ENVIRONMENT: 'stage',
					ISSUER: 'https://iam.example.test',
					FABRIKA_IAM_OIDC_ENABLED: 'false',
					FABRIKA_IAM_PASSWORD_ENABLED: 'true',
					FABRIKA_IAM_SIGNING_KEYS: 'signing-key-material',
				},
				stdout: 'pipe',
				stderr: 'pipe',
			})
			const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
			expect(exitCode, stderr).toBe(0)
			expect(stdout).toContain('IAM maintenance complete')
			expect((await db.prepare('SELECT request_id FROM auth_log').all()).results).toEqual([{ request_id: 'recent' }])
		} finally {
			await db.close()
			await admin.prepare(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).run()
			await admin.close()
		}
	}, 60_000)
})
