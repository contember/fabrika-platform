import { applyPostgresMigrations, PostgresDatabase, S3BlobStore } from '@fabrika/platform-node'
import { dockerExecutionPostgresMigrationPlan } from '@fabrika/provider-execution-docker'
import { expect, test } from 'bun:test'
import { z } from 'zod'
import { builderMigrationPlan } from '../persistence/migrate'
import { SqlBuilderStore } from '../persistence/repository'
import { parseServerConfiguration } from './config'

const { FABRIKA_BUILDER_LOCAL_WITNESS } = process.env
const enabled = FABRIKA_BUILDER_LOCAL_WITNESS === '1'

test.skipIf(!enabled)('local entrypoint migrates both ledgers and drains a real Postgres check into S3 through Docker', async () => {
	const { env } = parseServerConfiguration(process.env)
	const database = PostgresDatabase.connect(env.FABRIKA_BUILDER_DATABASE_URL, { max: 2 })
	try {
		const health = await fetch('http://127.0.0.1:3000/healthz', { signal: AbortSignal.timeout(5_000) })
		expect(health.status).toBe(200)
		expect(z.object({ status: z.string() }).strict().parse(await health.json())).toEqual({ status: 'ok' })
		const builderLedger = await database.prepare('SELECT bundle, name FROM builder_schema_migrations ORDER BY bundle, name').all()
		expect(builderLedger.results).toEqual([
			{ bundle: 'builder', name: '0001_builder.sql' },
			{ bundle: 'builder', name: '0002_execution_handles.sql' },
			{ bundle: 'builder', name: '0003_project_bindings.sql' },
			{ bundle: 'builder', name: '0004_hosted_lifecycle.sql' },
			{ bundle: 'builder', name: '0005_hosted_published_artifacts.sql' },
			{ bundle: 'platform-node', name: '0001_jobs.sql' },
		])
		const executionLedger = await database.prepare('SELECT bundle, name FROM execution_docker_schema_migrations').all()
		expect(executionLedger.results).toEqual([{ bundle: 'execution-docker', name: '0001-custody.sql' }])
		for (const plan of [dockerExecutionPostgresMigrationPlan(), builderMigrationPlan()]) {
			const migrationDb = PostgresDatabase.connect(env.FABRIKA_BUILDER_DATABASE_URL, { max: 1 })
			try {
				expect(await applyPostgresMigrations(migrationDb, plan)).toEqual([])
			} finally {
				await migrationDb.close()
			}
		}
		const store = new SqlBuilderStore(database)
		const project = await store.createProject(
			'Local async startup witness',
			'Historical request-demo check only; preview and delivery remain unavailable.',
			{
				summary: 'Verify the local async check path against its actual backends.',
				decisions: ['Use the configured offline execution recipe.'],
				acceptance: ['A queued check reaches a durable result and stores its verified artifact in S3.'],
			},
			'local-backend-witness',
		)
		const accepted = await store.accept({
			projectId: project.id,
			revisionId: project.currentRevision,
			kind: 'check',
			actor: 'local-backend-witness',
			idempotencyKey: project.id,
		})
		expect(accepted.status).toBe('queued')
		const deadline = Date.now() + 90_000
		let operation = await store.operation(accepted.id)
		while (operation.status === 'queued' || operation.status === 'running') {
			if (Date.now() >= deadline) throw new Error(`Local queue witness timed out with status ${operation.status}.`)
			await Bun.sleep(250)
			operation = await store.operation(accepted.id)
		}
		expect(operation.status).toBe('passed')
		const job = await store.checkedJob(project.id, project.currentRevision)
		if (!job.artifact) throw new Error('Local witness completed without its durable artifact binding.')
		const artifact = await store.artifact(job.artifact)
		expect(artifact.executionProvider).toBe('docker-execution')
		const blobs = S3BlobStore.connect({
			bucket: env.FABRIKA_BUILDER_S3_BUCKET,
			endpoint: env.FABRIKA_BUILDER_S3_ENDPOINT,
			region: env.FABRIKA_BUILDER_S3_REGION,
			accessKeyId: env.FABRIKA_BUILDER_S3_ACCESS_KEY_ID,
			secretAccessKey: env.FABRIKA_BUILDER_S3_SECRET_ACCESS_KEY,
			virtualHostedStyle: false,
		})
		await store.verifyBlob(blobs, artifact)
		const attempts = await store.executionAttempts(operation.id)
		expect(attempts.length).toBe(1)
		expect(attempts[0]?.installationId).toBe(env.FABRIKA_BUILDER_INSTALLATION_ID)
		expect(attempts[0]?.stopped).toBe(true)
	} catch {
		throw new Error('Local async backend witness failed; inspect safe status and service readiness without printing credentials.')
	} finally {
		await database.close()
	}
}, 100_000)
