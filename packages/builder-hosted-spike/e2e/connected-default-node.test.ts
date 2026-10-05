import { applyPostgresMigrations, PostgresDatabase, S3BlobStore } from '@fabrika/platform-node'
import { swarmVmExecutionMigrationPlan } from '@fabrika/provider-execution-swarmvm'
import { expect, spyOn, test } from 'bun:test'
import { z } from 'zod'
import { createPostgres } from '../../platform-node/src/__tests__/helpers/postgres'
import { brokerReceiptSchema, recipeSchema } from '../../provider-execution-swarmvm/src/broker-protocol'
import { publicJobSchema, testPlan } from '../src/consumer/test-harness'
import { CHECK_RECIPE, RECIPE_DIGEST, sha256 } from '../src/persistence/contracts'
import { builderMigrationPlan } from '../src/persistence/migrate'
import { connectedProjectSchema } from './connected-builder'
import { connectedDefaultNode } from './connected-default-node'
import { connectedProduct } from './connected-product'
import { ConnectedSwarmApi } from './connected-swarm'

const externalFetch = globalThis.fetch

test('configured default Node root executes uploaded model CHECK with actual broker, PostgreSQL/S3 custody and restart', async () => {
	const environment = z.object({
		FABRIKA_TEST_POSTGRES_URL: z.string().url(),
		FABRIKA_TEST_S3_BUCKET: z.string(),
		FABRIKA_TEST_S3_ENDPOINT: z.string().url(),
		FABRIKA_TEST_S3_ACCESS_KEY_ID: z.string(),
		FABRIKA_TEST_S3_SECRET_ACCESS_KEY: z.string(),
		FABRIKA_TEST_S3_REGION: z.string(),
	}).parse(process.env)
	const schema = `connected_default_builder_${crypto.randomUUID().replaceAll('-', '')}`
	const admin = PostgresDatabase.connect(environment.FABRIKA_TEST_POSTGRES_URL, { max: 1 })
	let database: PostgresDatabase | undefined
	let source: Awaited<ReturnType<typeof createPostgres>> | undefined
	let h: Awaited<ReturnType<typeof connectedProduct>> | undefined
	let swarm: ConnectedSwarmApi | undefined
	let restoreFetch = () => {}
	const artifactKeys: string[] = []
	const storage = {
		bucket: environment.FABRIKA_TEST_S3_BUCKET,
		endpoint: environment.FABRIKA_TEST_S3_ENDPOINT,
		accessKeyId: environment.FABRIKA_TEST_S3_ACCESS_KEY_ID,
		secretAccessKey: environment.FABRIKA_TEST_S3_SECRET_ACCESS_KEY,
		region: environment.FABRIKA_TEST_S3_REGION,
	}
	const blobs = S3BlobStore.connect({ ...storage, virtualHostedStyle: false })
	try {
		await admin.prepare(`CREATE SCHEMA ${schema}`).run()
		const databaseUrl = new URL(environment.FABRIKA_TEST_POSTGRES_URL)
		databaseUrl.searchParams.set('options', `-c search_path=${schema}`)
		database = PostgresDatabase.connect(databaseUrl.href, { max: 1 })
		for (const plan of [swarmVmExecutionMigrationPlan(), builderMigrationPlan()]) await applyPostgresMigrations(database, plan)
		source = await createPostgres('connected_default_source')
		h = await connectedProduct('zerops', 'delivery', 'services-only', { sourceDatabase: source.db })
		const authentication = h.builder.auth
		const routedFetch = spyOn(globalThis, 'fetch').mockImplementation(Object.assign((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : input.toString())
			if (url.href === authentication.fixture.clientId) return Promise.resolve(Response.json(authentication.fixture.metadata))
			if (!['127.0.0.1', 'localhost'].includes(url.hostname)) throw new Error('Acceptance tests prohibit external HTTP requests')
			return externalFetch(input, init)
		}, { preconnect: externalFetch.preconnect }))
		restoreFetch = () => routedFetch.mockRestore()
		swarm = await ConnectedSwarmApi.create({
			recipe: recipeSchema.parse(CHECK_RECIPE),
			recipeDigest: RECIPE_DIGEST,
			imageId: 'sha256:c7b233855e038081984786c223bdcd7aa08ed8f974b40f8a9a444b4546e47756',
			bunVersion: '1.3.14',
		})
		const node = await connectedDefaultNode({ h, database, databaseUrl: databaseUrl.href, blobs, storage, swarm })
		const b = h.builder
		const created = connectedProjectSchema.parse(
			(await b.call('create_project', {
				bindingId: node.binding.id,
				name: 'Actual default Node CHECK',
				brief: 'Execute the admitted model source with the configured production execution provider.',
				definition: h.model.definition,
				plan: testPlan,
				idempotencyKey: 'actual-default-node-create',
			})).structuredContent,
		)
		const changed = connectedProjectSchema.parse(
			(await b.call('apply_changes', {
				projectId: created.project.id,
				baseRevision: created.revision.id,
				definition: h.model.definition,
				plan: testPlan,
				changes: h.model.files,
			})).structuredContent,
		)
		const coordinates = { projectId: changed.project.id, revisionId: changed.revision.id }
		const checked = publicJobSchema.parse(
			(await b.call('check_revision', { ...coordinates, idempotencyKey: 'actual-default-node-check' })).structuredContent,
		)
		expect(checked.status).toBe('queued')
		await node.root.runtime.execute({ operationId: checked.id })
		const job = await node.root.store.job(checked.id)
		expect(job.status, JSON.stringify({ job, failures: swarm.failures })).toBe('passed')
		if (job.artifact === null) throw new Error('Actual configured CHECK artifact missing')
		const artifact = await node.root.store.artifact(job.artifact)
		artifactKeys.push(artifact.key)
		expect(artifact).toMatchObject({ revisionId: coordinates.revisionId, executionProvider: 'swarmvm-execution', recipeDigest: RECIPE_DIGEST })
		const bytes = await node.root.store.readArtifact(blobs, artifact.id)
		expect(sha256(bytes)).toBe(artifact.digest)
		const attempts = await node.root.store.executionAttempts(checked.id)
		expect(attempts).toHaveLength(1)
		expect(attempts[0]).toMatchObject({ installationId: swarm.configuration.installationId, stopped: true })
		const executed = swarm.receipts.map(receipt => brokerReceiptSchema.parse(receipt)).find(receipt => receipt.action === 'run')
		expect(executed).toMatchObject({ state: 'completed', uid: 2023, workloadClosed: true, exitCode: 0, brokerSha256: swarm.configuration.brokerSha256 })
		const sends = swarm.calls.filter(call => call.action === 'run').length
		await node.restart()
		expect(await node.root.store.job(checked.id)).toEqual(job)
		expect(await node.root.store.readArtifact(blobs, artifact.id)).toEqual(bytes)
		await node.root.runtime.execute({ operationId: checked.id })
		expect(swarm.calls.filter(call => call.action === 'run')).toHaveLength(sends)
		expect(h.sourceDatabase).toBe(source.db)
		expect(h.sourceSqlite).toBeNull()
		expect(h.queue).toHaveLength(0)
	} finally {
		restoreFetch()
		await swarm?.close()
		await h?.close()
		await source?.close()
		for (const key of artifactKeys) await blobs.delete(key)
		await database?.close()
		await admin.prepare(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).run()
		await admin.close()
	}
}, 120_000)
