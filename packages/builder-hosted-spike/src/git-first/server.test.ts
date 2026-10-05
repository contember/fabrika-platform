import { expect, test } from 'bun:test'
import { startGitBuilder } from './server'

const { FABRIKA_TEST_POSTGRES_URL: databaseUrl } = process.env
test.skipIf(!databaseUrl)(
	'fresh Git-first entrypoint migrates PostgreSQL and starts with only IAM, delegation and binding configuration',
	async () => {
		const running = await startGitBuilder({
			FABRIKA_BUILDER_ORIGIN: 'https://git-builder.example.test',
			FABRIKA_IAM_ISSUER: 'https://iam.example.test',
			FABRIKA_IAM_RPC_ORIGIN: 'http://127.0.0.1:1',
			FABRIKA_IAM_RPC_KEY: 'test-iam-key',
			FABRIKA_IAM_DELEGATION_KEY: 'test-delegation-key',
			FABRIKA_BUILDER_DATABASE_URL: databaseUrl,
			FABRIKA_BUILDER_CONTROL_RESOURCE: 'https://control.example.test/api/automation/rpc',
			FABRIKA_BUILDER_GIT_BINDINGS: JSON.stringify([{ id: 'test-binding', label: 'Test binding', appId: 'test-app', env: 'preview' }]),
			PORT: 0,
		})
		try {
			const response = await fetch(new URL('/healthz', running.server.url))
			expect(response.status).toBe(200)
			const body: unknown = await response.json()
			expect(body).toEqual({ status: 'ok' })
			const ledger = await running.db.prepare('SELECT COUNT(*) AS count FROM builder_git_schema_migrations').first<{ count: string }>()
			expect(Number(ledger?.count)).toBeGreaterThan(0)
		} finally {
			await running.server.stop(true)
			await running.sql.close()
		}
	},
)
