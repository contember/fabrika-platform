import type { SqlDatabase } from '@fabrika/platform'
import { applyPostgresMigrations, PostgresDatabase, type PostgresMigrationPlan } from '@fabrika/platform-node'
import type { ExecutionAttempt, ExecutionInput, ProviderEnvelope } from '@fabrika/provider-contract'
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { z } from 'zod'
import { checkInput, executionAccess, executionAttempt, providerConfig } from '../../provider-execution-swarmvm/broker/fixtures'
import { createNodeExecution, type NodeExecution } from './node-execution'
import { parseNodeExecutionConfiguration } from './node-execution-config'
import { SwarmHttpFixture } from './node-execution-test-harness'
import { CHECK_RECIPE, RECIPE_DIGEST, sha256 } from './persistence/contracts'
import { SqliteTestDatabase } from './persistence/test-harness'

const target: ProviderEnvelope = {
	provider: 'swarmvm-execution',
	version: 1,
	payload: { poolBindingReference: providerConfig.poolBindingReference },
}
const scope = { installationId: providerConfig.installationId, targets: [target] }
const configuration = () =>
	parseNodeExecutionConfiguration({
		provider: 'swarmvm-execution',
		config: { ...providerConfig, recipe: CHECK_RECIPE, recipeDigest: RECIPE_DIGEST },
	}, scope)

interface TestSql {
	readonly database: SqlDatabase
	migrate(plan: Readonly<PostgresMigrationPlan>): Promise<void>
	close(): Promise<void>
}

function sqlite(): TestSql {
	const sqlite = new Database(':memory:')
	sqlite.exec('PRAGMA foreign_keys = ON')
	return {
		database: new SqliteTestDatabase(sqlite),
		async migrate(plan) {
			for (const bundle of plan.bundles) for (const migration of bundle.migrations) sqlite.exec(migration.sql)
		},
		async close() {
			sqlite.close()
		},
	}
}

const { FABRIKA_TEST_POSTGRES_URL: postgresUrl } = process.env
if (!postgresUrl) console.info('Node Swarm composition Postgres witness skipped: set FABRIKA_TEST_POSTGRES_URL.')

async function postgres(): Promise<TestSql> {
	if (!postgresUrl) throw new Error('Postgres test URL is not configured')
	const schema = `test_node_execution_${crypto.randomUUID().replaceAll('-', '_')}`
	if (!/^test_node_execution_[a-f0-9_]+$/.test(schema)) throw new Error('Invalid test schema')
	const admin = PostgresDatabase.connect(postgresUrl, { max: 1 })
	try {
		await admin.prepare(`CREATE SCHEMA "${schema}"`).run()
	} catch (error) {
		await admin.close()
		throw error
	}
	const database = PostgresDatabase.connect(postgresUrl, { max: 1, connection: { search_path: schema } })
	return {
		database,
		async migrate(plan) {
			expect(await applyPostgresMigrations(database, plan)).toEqual([
				'execution-swarmvm/0001-custody.sql',
				'execution-swarmvm/0002_execution_artifacts.sql',
			])
		},
		async close() {
			try {
				await database.close()
				await admin.prepare(`DROP SCHEMA "${schema}" CASCADE`).run()
			} finally {
				await admin.close()
			}
		},
	}
}

async function compose(sql: TestSql, http: SwarmHttpFixture): Promise<NodeExecution> {
	return createNodeExecution({ database: sql.database, configuration: configuration(), swarmFetch: (url, init) => http.fetch(url, init) })
}

function input(): ExecutionInput {
	const config = configuration()
	if (config.provider !== 'swarmvm-execution') throw new Error('Wrong provider')
	return { ...checkInput(), recipe: config.config.recipe, recipeDigest: RECIPE_DIGEST }
}

for (const backend of [{ name: 'SQLite', create: sqlite, enabled: true }, { name: 'Postgres', create: postgres, enabled: Boolean(postgresUrl) }]) {
	test.skipIf(!backend.enabled)(`Node composition selects native Swarm check, artifact, and stop on ${backend.name}`, async () => {
		const sql = await backend.create()
		try {
			const http = new SwarmHttpFixture()
			const execution = await compose(sql, http)
			expect(http.effects).toEqual([])
			expect(execution.provider).toBe('swarmvm-execution')
			expect(execution.runtime.id).toBe('swarmvm-execution')
			expect(execution.target).toEqual(target)
			expect(execution.migrationPlan.ledgerTable).toBe('execution_swarmvm_schema_migrations')
			expect(execution.migrationPlan.bundles.map(bundle => bundle.name)).toEqual(['execution-swarmvm'])
			for (
				const value of [
					execution,
					execution.runtime,
					execution.target,
					execution.target.payload,
					execution.migrationPlan,
					execution.migrationPlan.bundles,
				]
			) expect(Object.isFrozen(value)).toBe(true)
			expect(JSON.stringify(execution)).not.toContain(providerConfig.apiToken)
			expect(JSON.stringify(execution)).not.toContain('encryptionKey')
			await sql.migrate(execution.migrationPlan)
			const attempt = executionAttempt()
			const handle = await execution.runtime.prepare({ attempt, target: execution.target })
			expect(http.effects).toEqual([])
			await execution.runtime.dispatch(handle, input(), executionAccess())
			const observed = await execution.runtime.inspect(handle, executionAccess().signal)
			expect(observed).toMatchObject({
				state: 'succeeded',
				health: null,
				artifact: {
					executionProvider: 'swarmvm-execution',
					recipeDigest: RECIPE_DIGEST,
					digest: sha256(http.artifact),
					bytes: http.artifact.length,
					format: 'bun-server-js-v1',
				},
			})
			expect(await execution.runtime.readArtifact(handle, executionAccess().signal)).toEqual(http.artifact)
			const metadata = await sql.database.prepare('SELECT target_json, encrypted_lease FROM execution_swarmvm_custody').first<unknown>()
			const privateRow = z.object({ target_json: z.string(), encrypted_lease: z.string() }).parse(metadata)
			expect(privateRow.encrypted_lease).not.toContain(http.lease)
			expect(privateRow.target_json).not.toContain(providerConfig.apiToken)
			expect(privateRow.target_json).not.toContain('encryptionKey')
			expect(await execution.runtime.stop(handle, executionAccess())).toBe('confirmed')
			expect(http.effects.filter(effect => effect === 'broker run')).toHaveLength(1)
			expect(http.effects.filter(effect => effect === 'broker putchunk')).toHaveLength(4)
			expect(http.effects.filter(effect => effect === 'broker terminate')).toHaveLength(1)
			expect(http.effects.slice(-2)).toEqual(['DELETE /container/container-one', 'GET /container/container-one'])
			const restarted = await compose(sql, http)
			expect(await restarted.runtime.readArtifact(handle, executionAccess().signal)).toEqual(http.artifact)
			expect((await restarted.runtime.inspect(handle, executionAccess().signal)).state).toBe('stopped')
		} finally {
			await sql.close()
		}
	}, 15000)

	test.skipIf(!backend.enabled)(`restarting Node composition cannot redispatch an unknown Swarm run on ${backend.name}`, async () => {
		const sql = await backend.create()
		try {
			const http = new SwarmHttpFixture()
			http.lostRun = true
			const execution = await compose(sql, http)
			await sql.migrate(execution.migrationPlan)
			const attempt: ExecutionAttempt = executionAttempt()
			const handle = await execution.runtime.prepare({ attempt, target: execution.target })
			await expect(execution.runtime.dispatch(handle, input(), executionAccess())).rejects.toMatchObject({
				category: 'transport',
				message: 'Execution contract rejected the operation',
			})
			const restarted = await compose(sql, http)
			const effects = http.effects.length
			expect((await restarted.runtime.inspect(handle, executionAccess().signal)).state).toBe('unknown')
			await restarted.runtime.dispatch(handle, input(), executionAccess())
			expect(await restarted.runtime.stop(handle, executionAccess())).toBe('unknown')
			const replacement = await restarted.runtime.prepare({
				attempt: { ...attempt, attemptId: crypto.randomUUID(), fence: 999 },
				target: restarted.target,
			})
			await expect(restarted.runtime.dispatch(replacement, input(), executionAccess())).rejects.toMatchObject({ category: 'capacity' })
			expect(http.effects.length).toBe(effects)
			expect(http.effects.filter(effect => effect === 'broker run')).toHaveLength(1)
			expect(http.effects.filter(effect => effect === 'POST /container/acquire')).toHaveLength(1)
		} finally {
			await sql.close()
		}
	}, 15000)
}
