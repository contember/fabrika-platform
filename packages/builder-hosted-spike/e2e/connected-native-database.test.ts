import { uuidv7 } from '@fabrika/auth-core'
import { PostgresDatabase, S3BlobStore } from '@fabrika/platform-node'
import { expect, test } from 'bun:test'
import { z } from 'zod'
import { compileDefinitionInstall } from '../../data-core/src/sql-schema'
import { testDefinition } from '../src/consumer/test-harness'
import { ConnectedNativeDatabaseNetwork } from './connected-native-database'

const {
	FABRIKA_CONNECTED_NATIVE_WITNESS_INNER: witnessMode,
	FABRIKA_CONNECTED_NATIVE_POSTGRES_IMAGE: postgresImage,
	FABRIKA_CONNECTED_NATIVE_BUN_IMAGE: bunImage,
	FABRIKA_TEST_POSTGRES_URL: custodyUrl,
	FABRIKA_TEST_S3_ENDPOINT: custodyStorageEndpoint,
} = process.env
const inner = witnessMode === '1'

if (inner) {
	test('native allocation DNS reaches separate real PostgreSQL 18 backends and installs the actual Data schema', async () => {
		const network = await ConnectedNativeDatabaseNetwork.fromEnvironment()
		if (custodyUrl) {
			const custody = PostgresDatabase.connect(custodyUrl, { max: 1, connectionTimeout: 10 })
			try {
				const result = z.object({ witness: z.literal(1) }).parse(await custody.prepare('SELECT 1 AS witness').first())
				expect(result.witness).toBe(1)
			} finally {
				await custody.close()
			}
		}
		if (custodyStorageEndpoint) {
			const storage = z.object({
				FABRIKA_TEST_S3_ENDPOINT: z.string(),
				FABRIKA_TEST_S3_BUCKET: z.string(),
				FABRIKA_TEST_S3_ACCESS_KEY_ID: z.string(),
				FABRIKA_TEST_S3_SECRET_ACCESS_KEY: z.string(),
				FABRIKA_TEST_S3_REGION: z.string(),
			}).parse(process.env)
			const blobs = S3BlobStore.connect({
				endpoint: storage.FABRIKA_TEST_S3_ENDPOINT,
				bucket: storage.FABRIKA_TEST_S3_BUCKET,
				accessKeyId: storage.FABRIKA_TEST_S3_ACCESS_KEY_ID,
				secretAccessKey: storage.FABRIKA_TEST_S3_SECRET_ACCESS_KEY,
				region: storage.FABRIKA_TEST_S3_REGION,
			})
			expect(await blobs.get(`native-database-witness-absent-${crypto.randomUUID()}`)).toBeNull()
		}
		const first = await network.provisionPostgres('allocation-one-postgres')
		const second = await network.provisionPostgres('allocation-two-postgres')
		for (const backend of [first, second]) {
			const url = new URL(backend.connectionString)
			expect(url.hostname).toBe(backend.serviceName)
			expect(url.port).toBe('5432')
		}
		const db = PostgresDatabase.connect(first.connectionString, { max: 1, connectionTimeout: 10 })
		const other = PostgresDatabase.connect(second.connectionString, { max: 1, connectionTimeout: 10 })
		try {
			for (const database of [db, other]) {
				const native = z.object({ port: z.literal(5432), version: z.number().min(180000).max(189999) }).parse(
					await database.prepare("SELECT inet_server_port() AS port, current_setting('server_version_num')::int AS version").first(),
				)
				expect(native.port).toBe(5432)
			}
			const datasetId = uuidv7(), revisionId = uuidv7(), definition = testDefinition('NativeAllocationRecord')
			const install = await compileDefinitionInstall({
				definition,
				dialect: 'postgres',
				datasetId,
				revisionId,
				generation: 'native-witness',
				executionFence: 1,
			})
			await db.batch(install.statements.map(statement => db.prepare(statement.text).bind(...statement.values)))
			const installed = z.object({ dataset_id: z.string(), revision_id: z.string(), definition_digest: z.string() }).parse(
				await db.prepare('SELECT dataset_id, revision_id, definition_digest FROM data_definitions WHERE dataset_id = ?').bind(datasetId).first(),
			)
			expect(installed).toEqual({ dataset_id: datasetId, revision_id: revisionId, definition_digest: install.definitionDigest })
			expect(await other.prepare("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'").all()).toEqual({ results: [] })
			await expect(db.batch([
				db.prepare('UPDATE data_dataset_state SET generation = ? WHERE dataset_id = ?').bind('must-rollback', datasetId),
				db.prepare('INSERT INTO data_dataset_state (dataset_id, active_revision, generation, execution_fence) VALUES (?, ?, ?, ?)')
					.bind(datasetId, revisionId, 'duplicate', 1),
			])).rejects.toThrow()
			const rolledBack = z.object({ generation: z.string() }).parse(
				await db.prepare('SELECT generation FROM data_dataset_state WHERE dataset_id = ?').bind(datasetId).first(),
			)
			expect(rolledBack.generation).toBe('native-witness')
			await db.close()
			const reopenedNetwork = await ConnectedNativeDatabaseNetwork.fromEnvironment()
			const recovered = await reopenedNetwork.provisionPostgres(first.serviceName)
			expect(recovered.connectionString === first.connectionString).toBe(true)
			const reopened = PostgresDatabase.connect(recovered.connectionString, { max: 1, connectionTimeout: 10 })
			try {
				const recoveredState = z.object({ active_revision: z.string() }).parse(
					await reopened.prepare('SELECT active_revision FROM data_dataset_state WHERE dataset_id = ?').bind(datasetId).first(),
				)
				expect(recoveredState.active_revision).toBe(revisionId)
			} finally {
				await reopened.close()
			}
		} finally {
			await db.close()
			await other.close()
		}
	}, 60_000)
} else {
	if (!postgresImage || !bunImage) {
		console.info(
			'Native allocation database witness skipped: set FABRIKA_CONNECTED_NATIVE_POSTGRES_IMAGE and FABRIKA_CONNECTED_NATIVE_BUN_IMAGE to approved cached sha256 image IDs.',
		)
	}
	test.skipIf(!postgresImage || !bunImage)('owned private native network: real SQL/install witness and positive resource closure', async () => {
		if (!postgresImage || !bunImage) throw new Error('Pinned cached native witness images missing')
		const network = await ConnectedNativeDatabaseNetwork.create({ postgresImage, bunImage })
		const environment: Record<string, string> = { FABRIKA_CONNECTED_NATIVE_WITNESS_INNER: '1' }
		for (const [key, value] of Object.entries(process.env)) {
			if (value !== undefined && (key === 'FABRIKA_TEST_POSTGRES_URL' || key.startsWith('FABRIKA_TEST_S3_'))) environment[key] = value
		}
		try {
			const result = await network.runHarness({
				command: ['bun', 'test', 'packages/builder-hosted-spike/e2e/connected-native-database.test.ts'],
				environment,
			})
			if (result.exitCode !== 0) {
				console.error(result.stdout, result.stderr)
				throw new Error(`Native allocation database witness failed (exit ${result.exitCode})`)
			}
			expect(result.stderr).toContain('1 pass')
			expect(result.stderr).toContain('0 fail')
			const failed = await network.runHarness({
				command: ['bun', '-e', 'console.log(process.env.FABRIKA_TEST_DIAGNOSTIC_SECRET); process.exit(7)'],
				environment: { FABRIKA_TEST_DIAGNOSTIC_SECRET: 'private-diagnostic-witness' },
			})
			expect(failed.exitCode).toBe(7)
			expect(failed.stdout).toBe('[private credential]')
		} finally {
			await network.close()
		}
		await network.assertClosed()
	}, 120_000)
}
