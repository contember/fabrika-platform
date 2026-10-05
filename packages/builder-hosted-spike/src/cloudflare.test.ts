import { CallToolResultSchema, DiscoverResultSchema, JSONRPCResultResponseSchema } from '@modelcontextprotocol/core'
import { expect, spyOn, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { z } from 'zod'
import { createIamDataAuthorityInspectionRpc } from '../../iam/src/data-authority-provisioning'
import { createIamDelegationRpc } from '../../iam/src/delegation'
import { connectedProjectSchema } from '../e2e/connected-builder'
import { connectedProduct } from '../e2e/connected-product'
import worker, { cloudflareBuilderResourceRecipe, cloudflareExecutionAdapter, createCloudflareBuilder } from './cloudflare'
import { nativeBatch, nativeBuilderHarness, NativeMessage } from './consumer/cloudflare-test-harness'
import { publicJobSchema, testPlan } from './consumer/test-harness'
import { CHECK_RECIPE, RECIPE_DIGEST } from './persistence/contracts'

const projectStateSchema = z.object({
	project: z.object({ id: z.string().uuid(), currentRevision: z.string().uuid(), createdBy: z.string() }),
	revision: z.object({ id: z.string().uuid(), definition: z.unknown() }),
})

async function tool(h: Awaited<ReturnType<typeof nativeBuilderHarness>>, name: string, args: object) {
	const response = await h.rpcRequest('tools/call', { name, arguments: args })
	expect(response.status).toBe(200)
	return CallToolResultSchema.parse(JSONRPCResultResponseSchema.parse(await response.json()).result)
}

test('native composition uses signed app/resource audiences, portable browser assets and modern MCP only', async () => {
	const h = await nativeBuilderHarness()
	try {
		expect((await h.fetch('/healthz')).status).toBe(200)
		expect((await h.fetch('/', { headers: { authorization: 'Bearer untrusted-raw-token' } })).status).toBe(401)
		const session = await h.token('session')
		expect((await h.fetch('/', {}, session)).status).toBe(200)
		for (
			const signed of [
				session,
				await h.token('oauth', { resource: 'https://foreign.example.test/mcp' }),
				await h.token('oauth', { issuer: 'https://foreign.example.test' }),
				await h.token('oauth', { expiresAt: 1 }),
			]
		) {
			expect((await h.rpcRequest('server/discover', {}, signed)).status).toBe(401)
		}
		const discovered = await h.rpcRequest('server/discover')
		expect(DiscoverResultSchema.parse(JSONRPCResultResponseSchema.parse(await discovered.json()).result).supportedVersions).toEqual(['2026-07-28'])
		expect((await h.rpcRequest('tools/list', {}, undefined, '2025-11-25')).status).not.toBe(200)
		for (const path of ['/style.css', '/ui.js']) expect((await h.fetch(path, {}, session)).status).toBe(200)
		expect(h.assetRequests).toHaveLength(2)
		for (const request of h.assetRequests) {
			expect([...request.headers]).toEqual([])
			expect(await request.text()).toBe('')
		}
	} finally {
		h.close()
	}
})

test('native outbox and Queue delivery capture verified R2 artifacts after native execution closure and survive duplicate delivery', async () => {
	const h = await nativeBuilderHarness()
	try {
		h.loseResponse()
		const created = await tool(h, 'create_project', h.creation)
		const state = projectStateSchema.parse(created.structuredContent)
		expect(state.revision.definition).toEqual(h.creation.definition)
		expect(state.project.createdBy).toBe('native-actor')
		expect(projectStateSchema.parse((await tool(h, 'create_project', h.creation)).structuredContent).project.id).toBe(state.project.id)
		const checked = publicJobSchema.parse(
			(await tool(h, 'check_revision', { projectId: state.project.id, revisionId: state.revision.id, idempotencyKey: 'native-check' }))
				.structuredContent,
		)
		expect(checked.status).toBe('queued')
		expect(h.queue.messages).toEqual([{ operationId: checked.id }])
		const delivery = new NativeMessage(h.queue.messages[0])
		await worker.queue(nativeBatch([delivery]), h.env)
		expect(delivery.acked).toBe(true)
		expect(delivery.retries).toEqual([])
		const restarted = createCloudflareBuilder(h.env)
		expect((await restarted.store.job(checked.id)).status).toBe('passed')
		const operation = await restarted.store.operation(checked.id)
		if (!operation.artifactId) throw new Error('Expected verified artifact')
		const artifact = await restarted.store.artifact(operation.artifactId)
		expect(artifact.executionProvider).toBe('cloudflare-execution')
		expect(h.artifacts.objects.get(artifact.key)).toEqual(new TextEncoder().encode('export default { fetch: () => new Response("checked") }'))
		expect((await restarted.store.executionAttempts(checked.id)).every((attempt) => attempt.stopped)).toBe(true)
		const duplicate = new NativeMessage({ operationId: checked.id })
		await worker.queue(nativeBatch([duplicate]), h.env)
		expect(duplicate.acked).toBe(true)
		expect(h.executions).toHaveLength(1)
		expect(JSON.stringify(h.executions[0]?.job.input.recipe)).toBe(JSON.stringify(CHECK_RECIPE))
		expect(h.executions[0]?.job.input.recipeDigest).toBe(RECIPE_DIGEST)
		const serialized = JSON.stringify({
			jobs: h.executions,
			handles: (await restarted.store.executionAttempts(checked.id)).map((attempt) => attempt.handle),
			result: (await tool(h, 'get_job', { projectId: state.project.id, jobId: checked.id })).structuredContent,
		})
		for (
			const secret of [
				h.env.FABRIKA_EXECUTION_KEY,
				await h.token(),
				'FABRIKA_EXECUTION_KEY',
				'connectionId',
				'dataRegistrationId',
				'FABRIKA_BUILDER_DATABASE_URL',
				'FABRIKA_BUILDER_S3_SECRET_ACCESS_KEY',
			]
		) expect(serialized).not.toContain(secret)
	} finally {
		h.close()
	}
})

test('unconfirmed native custody cannot expire, dispatch a replacement or acknowledge cancellation across Worker recomposition', async () => {
	const h = await nativeBuilderHarness()
	try {
		h.unknown()
		const state = projectStateSchema.parse((await tool(h, 'create_project', h.creation)).structuredContent)
		const job = publicJobSchema.parse(
			(await tool(h, 'check_revision', { projectId: state.project.id, revisionId: state.revision.id, idempotencyKey: 'unknown-check' }))
				.structuredContent,
		)
		const first = new NativeMessage({ operationId: job.id })
		await worker.queue(nativeBatch([first]), h.env)
		expect(first.acked).toBe(false)
		expect(first.retries).toEqual([{ delaySeconds: 30 }])
		const original = h.executions[0]
		if (!original) throw new Error('Expected admitted native execution')
		const admission = await h.custody.active(original.job.reference)
		expect(admission).not.toBeNull()
		h.expireBuilderLease()
		const recovered = new NativeMessage({ operationId: job.id })
		await worker.queue(nativeBatch([recovered]), h.env)
		expect(recovered.acked).toBe(false)
		expect(await h.custody.active(original.job.reference)).toEqual(admission)
		expect(h.executions).toHaveLength(1)
		await tool(h, 'cancel_operation', { projectId: state.project.id, operationId: job.id })
		h.expireBuilderLease()
		const cancelled = new NativeMessage({ operationId: job.id })
		await worker.queue(nativeBatch([cancelled]), h.env)
		expect(cancelled.acked).toBe(false)
		expect((await createCloudflareBuilder(h.env).store.operation(job.id)).status).toBe('running')
		expect(await h.custody.active(original.job.reference)).toEqual(admission)
		const replacement = publicJobSchema.parse(
			(await tool(h, 'check_revision', { projectId: state.project.id, revisionId: state.revision.id, idempotencyKey: 'replacement-check' }))
				.structuredContent,
		)
		const replacementDelivery = new NativeMessage({ operationId: replacement.id })
		await worker.queue(nativeBatch([replacementDelivery]), h.env)
		expect(replacementDelivery.acked).toBe(false)
		expect(h.executions).toHaveLength(1)
		await h.completeUnknown()
		h.expireBuilderLease()
		const closure = new NativeMessage({ operationId: job.id })
		await worker.queue(nativeBatch([closure]), h.env)
		expect(closure.acked).toBe(true)
		expect((await createCloudflareBuilder(h.env).store.operation(job.id)).status).toBe('cancelled')
		expect(await h.custody.active(original.job.reference)).toBeNull()
	} finally {
		h.close()
	}
})

test('native maintenance retains an outbox when Queue send fails and re-dispatches after recovery', async () => {
	const h = await nativeBuilderHarness()
	try {
		const state = projectStateSchema.parse((await tool(h, 'create_project', h.creation)).structuredContent)
		h.queue.fail = true
		const job = publicJobSchema.parse(
			(await tool(h, 'check_revision', { projectId: state.project.id, revisionId: state.revision.id, idempotencyKey: 'send-failure' }))
				.structuredContent,
		)
		expect(h.queue.messages).toEqual([])
		expect(h.builderSqlite.query('SELECT operation_id FROM builder_outbox').all()).toEqual([{ operation_id: job.id }])
		h.queue.fail = false
		await worker.scheduled({ scheduledTime: Date.now(), cron: '* * * * *', noRetry: () => {} }, h.env)
		expect(h.queue.messages).toEqual([{ operationId: job.id }])
	} finally {
		h.close()
	}
})

test('artifact publication waits for the original positive native cleanup receipt across recomposition', async () => {
	const h = await nativeBuilderHarness()
	try {
		h.unknownCleanup()
		const state = projectStateSchema.parse((await tool(h, 'create_project', h.creation)).structuredContent)
		const job = publicJobSchema.parse(
			(await tool(h, 'check_revision', { projectId: state.project.id, revisionId: state.revision.id, idempotencyKey: 'cleanup-receipt' }))
				.structuredContent,
		)
		const first = new NativeMessage({ operationId: job.id })
		await worker.queue(nativeBatch([first]), h.env)
		expect(first.acked).toBe(false)
		expect(h.artifacts.objects.size).toBe(0)
		const original = h.executions[0]
		if (!original) throw new Error('Expected native execution')
		const cleanup = await h.custody.active(original.job.reference)
		expect(cleanup?.kind).toBe('cleanup')
		h.expireBuilderLease()
		h.allowCleanup()
		const retry = new NativeMessage({ operationId: job.id })
		await worker.queue(nativeBatch([retry]), h.env)
		expect(retry.acked).toBe(false)
		expect(await h.custody.active(original.job.reference)).toEqual(cleanup)
		expect(h.artifacts.objects.size).toBe(0)
		await h.confirmOriginalCleanup()
		h.expireBuilderLease()
		const confirmed = new NativeMessage({ operationId: job.id })
		await worker.queue(nativeBatch([confirmed]), h.env)
		expect(confirmed.acked).toBe(true)
		expect((await createCloudflareBuilder(h.env).store.operation(job.id)).status).toBe('passed')
		expect(h.artifacts.objects.size).toBe(1)
		expect(h.executions).toHaveLength(1)
	} finally {
		h.close()
	}
})

test('poison Queue DTOs never reach SQL and missing preview/provisioning collaborators remain explicitly closed', async () => {
	const h = await nativeBuilderHarness()
	try {
		const sql = spyOn(h.env.BUILDER_DB, 'prepare')
		try {
			const deliveries = [
				new NativeMessage({ operationId: 'invalid' }),
				new NativeMessage({ operationId: crypto.randomUUID(), credential: h.env.FABRIKA_EXECUTION_KEY }),
			]
			await worker.queue(nativeBatch(deliveries), h.env)
			expect(deliveries.every((message) => message.acked)).toBe(true)
			expect(sql).not.toHaveBeenCalled()
		} finally {
			sql.mockRestore()
		}
		const state = projectStateSchema.parse((await tool(h, 'create_project', h.creation)).structuredContent)
		const unavailable = await tool(h, 'start_preview', { projectId: state.project.id, revisionId: state.revision.id, idempotencyKey: 'native-preview' })
		expect(unavailable.isError).toBe(true)
		expect(unavailable.content).toEqual([{ type: 'text', text: 'Hosted preview and private Control delivery are not configured.' }])
		const forwarded = await h.fetch(`https://preview.example.test/p/${state.project.id}/`, {}, await h.token('runtime'))
		expect(forwarded.status).toBe(503)
		expect(await forwarded.text()).toContain('not available yet')
		expect(h.executions).toEqual([])
	} finally {
		h.close()
	}
})

test('native RPC adapter authenticates at the root, guards side effects and sanitizes transport failures', async () => {
	const h = await nativeBuilderHarness()
	try {
		const execution = cloudflareExecutionAdapter(h.env.EXECUTION, 'incorrect-private-key-0123456789012345')
		await expect(execution.inventory({ installationId: h.env.FABRIKA_BUILDER_INSTALLATION_ID, limit: 10 }, new AbortController().signal)).rejects
			.toMatchObject({ category: 'transport' })
		const call = spyOn(h.env.EXECUTION, 'dispatch')
		try {
			const guarded = cloudflareExecutionAdapter(h.env.EXECUTION, h.env.FABRIKA_EXECUTION_KEY)
			await expect(guarded.dispatch({ provider: 'cloudflare-execution', version: 1, payload: { reference: crypto.randomUUID() } }, {
				kind: 'check',
				files: [],
				recipe: h.config.recipe,
				recipeDigest: h.config.recipeDigest,
				timeoutMs: 1_000,
			}, {
				signal: new AbortController().signal,
				assertCurrent: async () => {
					throw new Error('Fence lost')
				},
			})).rejects.toMatchObject({ category: 'transport' })
			expect(call).not.toHaveBeenCalled()
		} finally {
			call.mockRestore()
		}
	} finally {
		h.close()
	}
})

test('native resource recipe declares separate D1/R2 custody and queue bindings with operator migrations and immutable broker image', async () => {
	const h = await nativeBuilderHarness()
	try {
		const options = {
			name: 'offline-builder',
			iamService: 'offline-iam',
			builderDatabaseId: crypto.randomUUID(),
			executionDatabaseId: crypto.randomUUID(),
			configuration: h.env,
			execution: h.config,
		}
		const recipe = await cloudflareBuilderResourceRecipe(options)
		expect(recipe.builder.workers_dev).toBe(false)
		expect(recipe.builder.preview_urls).toBe(false)
		expect(recipe.builder.services).toContainEqual({
			binding: 'EXECUTION',
			service: 'offline-builder-execution',
			entrypoint: 'CloudflareExecutionWorker',
		})
		expect(recipe.builder.assets).toEqual({ directory: './dist/cloudflare-assets', binding: 'ASSETS', run_worker_first: true })
		expect(recipe.builderMigrations).toEqual([
			'0001_builder.sql',
			'0002_execution_handles.sql',
			'0003_project_bindings.sql',
			'0004_hosted_lifecycle.sql',
			'0005_hosted_published_artifacts.sql',
		])
		for (const path of recipe.builderMigrations) {
			expect(readFileSync(resolve(import.meta.dir, '..', recipe.builder.d1_databases[0]?.migrations_dir ?? '', path), 'utf8')).toContain('builder_')
		}
		expect(recipe.executionMigrations).toEqual(['0001-custody.sql', '0002-worker-artifacts.sql'])
		expect(recipe.operatorInitialization.sourceMigrationBundles.map(bundle => ({ bundle: bundle.bundle, filename: bundle.filename })))
			.toContainEqual({ bundle: 'source-revision-bindings', filename: '0001_source_revision_bindings.sql' })
		expect(recipe.operatorInitialization.controlCompilerBinding).toEqual({ binding: 'DELIVERY_COMPILER', service: 'offline-builder' })
		expect(recipe.operatorInitialization.controlIamProvisioningBinding).toEqual({
			binding: 'IAM_DATA_PROVISIONING',
			service: 'offline-iam',
			entrypoint: 'IamDataAuthorityProvisioning',
		})
		expect(readFileSync(resolve(import.meta.dir, '..', recipe.execution.d1_databases[0]?.migrations_dir ?? '', '0001-custody.sql'), 'utf8')).toContain(
			'execution_cloudflare_admissions',
		)
		expect(recipe.execution.containers[0]).toMatchObject({
			image: h.config.brokerImage,
			instance_type: { vcpu: 1, memory_mib: 256, disk_mb: 512 },
			max_instances: 2,
		})
		expect(recipe.builder.vars).not.toHaveProperty('FABRIKA_EXECUTION_KEY')
		expect(recipe.execution.vars).not.toHaveProperty('FABRIKA_EXECUTION_KEY')
		expect(recipe.secrets).toEqual({ builder: ['FABRIKA_EXECUTION_KEY'], execution: ['FABRIKA_EXECUTION_KEY'] })
		const rollout = {
			accountId: 'a'.repeat(32),
			databaseId: crypto.randomUUID(),
			probeRouters: [{
				scope: `${'a'.repeat(32)}/offline-app/preview`,
				proxyName: 'offline-proxy',
				routerName: 'offline-private-router',
				binding: 'OFFLINE_PRIVATE_ROUTER',
				initialVersion: crypto.randomUUID(),
			}],
		}
		const hostedRecipe = await cloudflareBuilderResourceRecipe({ ...options, runtimeRollout: rollout })
		expect(hostedRecipe.builder.main).toBe('./dist/cloudflare-native.js')
		expect(hostedRecipe.builder.d1_databases).toContainEqual({
			binding: 'RUNTIME_ROLLOUT_DB',
			database_name: 'offline-builder-rollout',
			database_id: rollout.databaseId,
		})
		expect(hostedRecipe.builder.r2_buckets).toContainEqual({ binding: 'EXECUTION_ARTIFACTS', bucket_name: 'offline-builder-execution-artifacts' })
		expect(hostedRecipe.builder.d1_databases).toContainEqual({
			binding: 'EXECUTION_DB',
			database_name: 'offline-builder-execution',
			database_id: options.executionDatabaseId,
		})
		expect(hostedRecipe.builder.services).toContainEqual({
			binding: 'EXECUTION_BUILDS',
			service: 'offline-builder-execution',
			entrypoint: 'CloudflareExecutionWorker',
		})
		expect(hostedRecipe.builder.durable_objects?.bindings).toEqual([
			{ name: 'RUNTIME_PROXY_SELECTIONS', class_name: 'NativeRuntimeProxySelection' },
			{ name: 'RUNTIME_PROBE_ROUTING', class_name: 'NativeRuntimeProbeRouting' },
		])
		expect(hostedRecipe.builder.migrations).toEqual([
			{ tag: 'runtime-proxy-selections-v1', new_sqlite_classes: ['NativeRuntimeProxySelection'] },
			{ tag: 'runtime-probe-routing-v1', new_sqlite_classes: ['NativeRuntimeProbeRouting'] },
		])
		expect(hostedRecipe.builder.services).toContainEqual({ binding: 'OFFLINE_PRIVATE_ROUTER', service: 'offline-private-router' })
		expect(hostedRecipe.builder.services.some(service => service.binding === 'RUNTIME_CANDIDATE_PROBE')).toBe(false)
		expect(JSON.parse(hostedRecipe.builder.vars.RUNTIME_PROBE_ROUTER_CONFIG ?? '')).toEqual(rollout.probeRouters)
		expect(hostedRecipe.operatorInitialization.privateProbeRouters?.[0]).toMatchObject({
			initialVersion: rollout.probeRouters[0]?.initialVersion,
			workers_dev: false,
			preview_urls: false,
			routes: [],
			services: [],
			secrets: ['FABRIKA_PROBE_KEY'],
		})
		expect(hostedRecipe.builder.vars).toHaveProperty('CLOUDFLARE_ACCOUNT_ID', rollout.accountId)
		expect(hostedRecipe.builder.vars).not.toHaveProperty('CLOUDFLARE_API_TOKEN')
		expect(hostedRecipe.builder.vars).not.toHaveProperty('FABRIKA_ROLLOUT_KEY')
		expect(hostedRecipe.secrets.builder).toEqual(['FABRIKA_EXECUTION_KEY', 'CLOUDFLARE_API_TOKEN', 'FABRIKA_ROLLOUT_KEY', 'FABRIKA_PROBE_KEY'])
		const rolloutSql = hostedRecipe.operatorInitialization.runtimeRolloutMigrationBundles?.flatMap(bundle => bundle.statements).join('\n')
		expect(rolloutSql).toContain('CREATE TABLE runtime_rollouts')
		expect(rolloutSql).toContain('CREATE TABLE runtime_proxy_owners')
		expect(rolloutSql).toContain('CREATE TABLE runtime_rollout_resources')
		await expect(cloudflareBuilderResourceRecipe({ ...options, runtimeRollout: { ...rollout, databaseId: options.builderDatabaseId } }))
			.rejects.toThrow('separate D1 custody')
		await expect(cloudflareBuilderResourceRecipe({ ...options, execution: { ...h.config, installationId: crypto.randomUUID() } })).rejects.toThrow(
			'do not match',
		)
		await expect(cloudflareBuilderResourceRecipe({ ...options, executionDatabaseId: options.builderDatabaseId })).rejects.toThrow(
			'separate D1 databases',
		)
		expect(() =>
			createCloudflareBuilder({
				...h.env,
				FABRIKA_BUILDER_BINDINGS: JSON.stringify([{ ...h.creation, executionTarget: { provider: 'docker-execution', version: 1, payload: {} } }]),
			})
		).toThrow()
	} finally {
		h.close()
	}
})

test('hosted native resource recipe pins shared build custody, independent readers and exact private predecessors', async () => {
	const h = await nativeBuilderHarness()
	const product = await connectedProduct('cloudflare')
	try {
		const seed = connectedProjectSchema.parse(
			(await product.builder.call('create_project', {
				bindingId: product.builder.binding.id,
				name: 'Native recipe',
				brief: 'Verify production resource wiring.',
				plan: testPlan,
				definition: product.model.definition,
				idempotencyKey: 'native-recipe-registration',
			})).structuredContent,
		)
		const { projectId: _projectId, ...registration } = await product.compiler.registration(seed.project.id)
		if (registration.deployment.provider !== 'cloudflare') throw new Error('Expected native runtime registration')
		const binding = {
			...registration.binding,
			executionTarget: { provider: 'cloudflare-execution', version: 1, payload: { operatorPresetReference: h.config.operatorPresetReference } },
		}
		const accountId = 'a'.repeat(32)
		const scope = `${accountId}/${binding.application.appId}/${binding.application.environment}`
		const proxyName = `${binding.application.appId}-proxy`
		const execution = { ...h.config, catalogDigest: 'c'.repeat(64) }
		const rollout = {
			accountId,
			databaseId: crypto.randomUUID(),
			probeRouters: [{ scope, proxyName, routerName: 'offline-recipe-router', binding: 'OFFLINE_RECIPE_ROUTER', initialVersion: crypto.randomUUID() }],
			proxyInitialVersions: [{ scope, proxyName, initialVersion: crypto.randomUUID() }],
			artifactPins: { brokerSourceDigest: execution.brokerSourceDigest, catalogDigest: execution.catalogDigest },
		}
		const options = {
			name: 'offline-hosted-builder',
			iamService: registration.deployment.iamWorker,
			controlService: 'offline-control',
			builderDatabaseId: crypto.randomUUID(),
			executionDatabaseId: crypto.randomUUID(),
			execution,
			configuration: {
				...h.env,
				FABRIKA_BUILDER_BINDINGS: JSON.stringify([binding]),
				FABRIKA_IAM_ISSUER: registration.deployment.iamIssuer,
				FABRIKA_BUILDER_HOSTED_CONFIG: JSON.stringify({
					organizationId: binding.organizationId,
					controlApp: 'vozka',
					controlResource: 'https://control.example.test/api/automation/rpc',
					registrations: [{ ...registration, binding }],
				}),
			},
			runtimeRollout: rollout,
		}
		const recipe = await cloudflareBuilderResourceRecipe(options)
		expect(recipe.builder.services).toContainEqual({
			binding: 'IAM_DATA_ENROLLMENT_INSPECTION',
			service: options.iamService,
			entrypoint: 'IamDataAuthorityInspection',
		})
		expect(recipe.builder.services.some(service => service.binding === 'IAM_DATA_INSPECTION')).toBe(false)
		expect(recipe.operatorInitialization).toMatchObject({
			iamInspectionConfiguration: 'DATA_AUTHORITY_INSPECTION_CONFIG',
			inspectionProvisionerPolicyField: 'provisioningRegistrationIds',
			provisionerInspectionPolicyField: 'inspectionRegistrationIds',
			controlRevisionProvisioningConfiguration: 'FABRIKA_CONTROL_REVISION_BINDINGS',
			controlInspectionReaderPolicyField: 'inspectionReaders',
			controlCompilerSemantics: { name: 'FABRIKA_DELIVERY_COMPILER_SEMANTICS', value: 'readonly-deterministic' },
		})
		for (const path of Object.values(recipe.operatorInitialization.iamInspectionMigrations ?? {})) {
			expect(readFileSync(resolve(import.meta.dir, '..', path), 'utf8')).toContain('CREATE TABLE iam_data_authority_inspection_targets')
		}
		expect(recipe.builder.services).toContainEqual({
			binding: 'CONTROL_PUBLISHED_DEPLOYMENT',
			service: 'offline-control',
			entrypoint: 'ControlPublishedDeployment',
		})
		expect(recipe.builder.r2_buckets.find(bucket => bucket.binding === 'EXECUTION_ARTIFACTS')?.bucket_name).toBe(
			recipe.execution.r2_buckets[0]?.bucket_name,
		)
		expect(recipe.builder.d1_databases.find(database => database.binding === 'EXECUTION_DB')?.database_id).toBe(options.executionDatabaseId)
		expect(JSON.parse(recipe.builder.vars.RUNTIME_PROXY_SELECTION_CONFIG ?? '')).toEqual(rollout.proxyInitialVersions)
		expect(JSON.parse(recipe.builder.vars.FABRIKA_BUILDER_NATIVE_ARTIFACT_PINS ?? '')).toEqual(rollout.artifactPins)
		expect(recipe.secrets.builder).toContain('FABRIKA_BUILDER_PUBLISHED_DEPLOYMENT_KEY')
		expect(recipe.secrets.builder).toContain('FABRIKA_BUILDER_TRUSTED_RUNTIME_SECRETS')
		expect(recipe.builder.vars).not.toHaveProperty('FABRIKA_BUILDER_TRUSTED_RUNTIME_SECRETS')
		let nativeEffects = 0
		function denyNativeEffect(): never {
			nativeEffects++
			throw new Error('Invalid published requests must not reach native effects')
		}
		const compilerKey = 'offline-native-private-compiler-key-32-bytes'
		const rolloutKey = 'offline-native-private-rollout-key-32-bytes'
		const root = createCloudflareBuilder({
			...options.configuration,
			IAM: product.builder.auth.rpc,
			IAM_DELEGATION: createIamDelegationRpc(product.builder.auth.fixture.env),
			EXECUTION_DB: { prepare: denyNativeEffect, batch: async () => denyNativeEffect() },
			EXECUTION_ARTIFACTS: h.executionArtifacts,
			EXECUTION_BUILDS: {
				readCheckedSource: async () => denyNativeEffect(),
				prepareWorkerBuild: async () => denyNativeEffect(),
				inspectWorkerBuild: async () => denyNativeEffect(),
			},
			RUNTIME_ROLLOUT_DB: {
				prepare: denyNativeEffect,
				batch: async () => denyNativeEffect(),
				exec: async () => denyNativeEffect(),
				dump: async () => denyNativeEffect(),
				withSession: denyNativeEffect,
			},
			RUNTIME_PROXY_SELECTIONS: { idFromName: denyNativeEffect, get: denyNativeEffect },
			RUNTIME_PROBE_ROUTING: { idFromName: denyNativeEffect, get: denyNativeEffect },
			IAM_DATA_ENROLLMENT_INSPECTION: createIamDataAuthorityInspectionRpc(product.builder.auth.fixture.env),
			CONTROL_PUBLISHED_DEPLOYMENT: { resolvePublishedDeployment: async () => denyNativeEffect() },
			CONTROL_REVISION_PROVISIONING: { enrollRevision: async () => denyNativeEffect() },
			CLOUDFLARE_ACCOUNT_ID: accountId,
			CLOUDFLARE_API_TOKEN: 'offline-native-provider-api-token-32-bytes',
			FABRIKA_ROLLOUT_KEY: rolloutKey,
			FABRIKA_PROBE_KEY: 'offline-native-private-probe-key-32-bytes',
			FABRIKA_BUILDER_COMPILER_KEY: compilerKey,
			FABRIKA_BUILDER_REVISION_PROVISIONING_KEY: 'offline-native-private-provisioning-key-32-bytes',
			FABRIKA_BUILDER_PUBLISHED_DEPLOYMENT_KEY: 'offline-native-private-published-read-key-32-bytes',
			FABRIKA_BUILDER_NATIVE_IAM_SERVICE: registration.deployment.iamWorker,
			FABRIKA_BUILDER_NATIVE_ARTIFACT_PINS: JSON.stringify(rollout.artifactPins),
			RUNTIME_PROBE_ROUTER_CONFIG: JSON.stringify(rollout.probeRouters),
			RUNTIME_PROXY_SELECTION_CONFIG: JSON.stringify(rollout.proxyInitialVersions),
			FABRIKA_BUILDER_TRUSTED_RUNTIME_SECRETS: JSON.stringify([{
				bindingId: binding.id,
				secrets: {
					FABRIKA_DATA_IAM_KEY: 'offline-native-private-data-iam-key-32-bytes',
					FABRIKA_CURSOR_KEY: 'offline-native-private-cursor-key-32-bytes',
					FABRIKA_DATA_INSPECTION_ID: product.inspector.registrationId,
					FABRIKA_DATA_INSPECTION_KEY: product.inspector.secret,
					FABRIKA_PROBE_SOURCE_KEY: 'offline-native-private-source-probe-key-32-bytes',
				},
			}]),
		})
		for (const action of ['prepare-published', 'load-published']) {
			const request = (key: string) =>
				new Request(`${root.service.builderOrigin}/private/cloudflare-artifacts/${action}`, {
					method: 'POST',
					headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
					body: '{}',
				})
			expect((await root.handler(request(compilerKey))).status).toBe(403)
			expect((await root.handler(request(rolloutKey))).status).toBe(400)
		}
		expect(nativeEffects).toBe(0)
		await expect(
			cloudflareBuilderResourceRecipe({
				...options,
				runtimeRollout: {
					...rollout,
					probeRouters: [{
						scope,
						proxyName,
						routerName: 'offline-recipe-router',
						binding: 'IAM_DATA_ENROLLMENT_INSPECTION',
						initialVersion: crypto.randomUUID(),
					}],
				},
			}),
		)
			.rejects.toThrow('collides with a native root binding')
		await expect(cloudflareBuilderResourceRecipe({ ...options, runtimeRollout: { ...rollout, artifactPins: undefined } })).rejects.toThrow(
			'pinned build catalog',
		)
		await expect(
			cloudflareBuilderResourceRecipe({
				...options,
				runtimeRollout: { ...rollout, artifactPins: { ...rollout.artifactPins, catalogDigest: 'f'.repeat(64) } },
			}),
		).rejects.toThrow('approved execution build catalog')
		await expect(
			cloudflareBuilderResourceRecipe({
				...options,
				runtimeRollout: {
					...rollout,
					proxyInitialVersions: [{ proxyName, initialVersion: crypto.randomUUID(), scope: `${accountId}/foreign-app/preview` }],
				},
			}),
		).rejects.toThrow('proxy predecessors')
	} finally {
		h.close()
		await product.close()
	}
})

test('native Worker entrypoints exclude all Bun, filesystem, Postgres and Docker hosting imports', async () => {
	const imports: string[] = []
	const result = await Bun.build({
		entrypoints: ['cloudflare.ts', 'cloudflare-native.ts'].map(entrypoint => resolve(import.meta.dir, entrypoint)),
		target: 'browser',
		external: ['node:*', 'cloudflare:*'],
		plugins: [{
			name: 'native-import-boundary',
			setup(build) {
				build.onResolve({ filter: /.*/ }, (args) => {
					imports.push(args.path)
					if (/^(?:bun:|node:(?:fs|path|child_process|os)|@fabrika\/(?:platform-node|provider-execution-docker))/.test(args.path)) {
						throw new Error(`Native build imported forbidden hosting module: ${args.path}`)
					}
					return undefined
				})
			},
		}],
	})
	expect(result.success).toBe(true)
	expect(imports.some((path) => path.includes('platform-node') || path.includes('execution-docker') || path.startsWith('bun:'))).toBe(false)
	expect(result.outputs).toHaveLength(2)
	for (const output of result.outputs) {
		const javascript = await output.text()
		const externalImports = new Bun.Transpiler({ loader: 'js' }).scanImports(javascript)
		expect(
			externalImports.map(value => value.path).filter(path =>
				/^(?:bun:|node:(?:fs|path|child_process|os)|.*(?:postgres|platform-node|execution-docker))/.test(path)
			),
		).toEqual([])
		for (
			const forbidden of [
				'FABRIKA_BUILDER_DATABASE_URL',
				'FABRIKA_BUILDER_S3_SECRET_ACCESS_KEY',
				'Bun.file(',
			]
		) expect(javascript).not.toContain(forbidden)
	}
})
