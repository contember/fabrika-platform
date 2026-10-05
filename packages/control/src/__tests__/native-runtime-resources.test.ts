import { uuidv7 } from '@fabrika/auth-core'
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { z } from 'zod'
import { cloudflareBuilderResourceRecipe } from '../../../builder-hosted-spike/src/cloudflare'
import { nativeBuilderHarness } from '../../../builder-hosted-spike/src/consumer/cloudflare-test-harness'
import { buildControlApplicationWorker } from '../../fabrika.config'
import { controlNativeRuntimeResources } from '../../native-runtime-resources'
import { ResourceProcessor } from '../../node_modules/oblaka-iac/src/commands/resource-processor'

const accountId = 'a'.repeat(32),
	scopes = JSON.stringify([{
		bindingId: uuidv7(),
		appId: 'demo',
		env: 'preview',
		iamService: 'iam',
		checkRecipeDigest: 'a'.repeat(64),
		probeRouter: { name: 'private-probe', initialVersion: null },
	}])

test('Control generated native references preserve Builder identities and migration history when enabled and removed', async () => {
	const h = await nativeBuilderHarness()
	const directory = await mkdtemp('/tmp/opencode/control-native-graph-')
	const originalWrangler = readFileSync(`${import.meta.dir}/../../wrangler.jsonc`, 'utf8')
	const names = ['FABRIKA_CONTROL_NATIVE_RUNTIME_RESOURCES', 'FABRIKA_CONTROL_NATIVE_RUNTIME_BINDINGS', 'CLOUDFLARE_ACCOUNT_ID']
	const original = new Map(names.map(name => [name, process.env[name]]))
	try {
		for (const stage of ['local', 'stage', 'production']) {
			const workerDirectory = resolve(directory, stage)
			await mkdir(workerDirectory)
			await writeFile(resolve(workerDirectory, 'wrangler.jsonc'), originalWrangler)
			const scriptName = 'offline-builder', ownerName = stage === 'local' ? scriptName : `${stage}-${scriptName}`
			const rollout = {
				accountId,
				databaseId: uuidv7(),
				probeRouters: [{
					scope: `${accountId}/demo/preview`,
					proxyName: 'demo-proxy',
					routerName: 'private-probe',
					binding: 'PRIVATE_PROBE',
					initialVersion: null,
				}],
			}
			const recipe = await cloudflareBuilderResourceRecipe({
				name: ownerName,
				iamService: 'iam',
				builderDatabaseId: uuidv7(),
				executionDatabaseId: uuidv7(),
				configuration: h.env,
				execution: h.config,
				runtimeRollout: rollout,
			})
			const db = recipe.builder.d1_databases.find(item => item.binding === 'RUNTIME_ROLLOUT_DB')
			const bucket = recipe.builder.r2_buckets.find(item => item.binding === 'EXECUTION_ARTIFACTS')
			if (!db || !bucket) throw new Error('Builder native recipe resources missing')
			const inventory = {
				accountId,
				stage,
				scriptName,
				builder: {
					name: recipe.builder.name,
					rolloutDatabase: { id: db.database_id, name: db.database_name },
					artifactBucketName: bucket.bucket_name,
				},
			}
			process.env.FABRIKA_CONTROL_NATIVE_RUNTIME_RESOURCES = JSON.stringify(inventory)
			process.env.FABRIKA_CONTROL_NATIVE_RUNTIME_BINDINGS = scopes
			process.env.CLOUDFLARE_ACCOUNT_ID = accountId
			const worker = buildControlApplicationWorker({ env: stage })
			worker.options.dir = workerDirectory
			const resources: unknown[] = []
			const processor = new ResourceProcessor({
				async applyResource<T>(resource: { getId(): unknown }): Promise<T | undefined> {
					resources.push(resource.getId())
					return undefined
				},
			}, async (path, content) => writeFile(path, content))
			const generated = await processor.process({ definition: worker, env: stage }), config = generated[0]?.config
			if (!config) throw new Error('Control generated graph missing')
			expect(config.d1_databases).toContainEqual(db)
			expect(config.r2_buckets).toContainEqual(bucket)
			expect(config.services).toContainEqual({ binding: 'RUNTIME_PUBLISHED_ARTIFACTS', service: recipe.builder.name })
			expect(config.durable_objects?.bindings).toEqual(
				recipe.builder.durable_objects?.bindings.map(item => ({ ...item, script_name: recipe.builder.name })),
			)
			expect(resources).not.toContainEqual({ resource: 'd1_database', id: db.database_name })
			expect(resources).not.toContainEqual({ resource: 'r2_bucket', id: bucket.bucket_name })
			expect(resources).not.toContainEqual({ resource: 'worker', id: recipe.builder.name })
			expect(resources.some(item => z.object({ resource: z.string() }).parse(item).resource === 'durable_object')).toBe(false)
			const stored: unknown = JSON.parse(originalWrangler.replace(/^\/\*[\s\S]*?\*\//, ''))
			expect(JSON.stringify(config.migrations)).toBe(JSON.stringify(z.object({ migrations: z.array(z.unknown()) }).parse(stored).migrations))
			expect(config.vars?.FABRIKA_CONTROL_NATIVE_RUNTIME_BINDINGS).toBe(scopes)
			expect(config.vars?.FABRIKA_CONTROL_NATIVE_RUNTIME_SECRETS).toBeUndefined()
			delete process.env.FABRIKA_CONTROL_NATIVE_RUNTIME_RESOURCES
			delete process.env.FABRIKA_CONTROL_NATIVE_RUNTIME_BINDINGS
			const classicWorker = buildControlApplicationWorker({ env: stage })
			classicWorker.options.dir = workerDirectory
			const classic = (await processor.process({ definition: classicWorker, env: stage }))[0]?.config
			if (!classic) throw new Error('Control classic graph missing')
			expect(classic.durable_objects?.bindings ?? []).toEqual([])
			expect(classic.migrations).toEqual(config.migrations)
			expect(classic.d1_databases?.some(item => item.binding === 'RUNTIME_ROLLOUT_DB')).toBe(false)
			expect(classic.r2_buckets?.some(item => item.binding === 'EXECUTION_ARTIFACTS')).toBe(false)
			expect(classic.services?.some(item => item.binding === 'RUNTIME_PUBLISHED_ARTIFACTS')).toBe(false)
		}
	} finally {
		for (const [name, value] of original) {
			if (value === undefined) delete process.env[name]
			else process.env[name] = value
		}
		h.close()
		await rm(directory, { recursive: true, force: true })
	}
})

test('native resource inventory rejects partial, oversized, foreign and prefix-mismatched configuration before graph assembly', () => {
	const inventory = {
		accountId,
		stage: 'stage',
		scriptName: 'offline-builder',
		builder: {
			name: 'stage-offline-builder',
			rolloutDatabase: { id: uuidv7(), name: 'stage-offline-builder-rollout' },
			artifactBucketName: 'stage-offline-builder-execution-artifacts',
		},
	}
	const input = { inventory: JSON.stringify(inventory), scopes, accountId, stage: 'stage' }
	expect(controlNativeRuntimeResources({ ...input, inventory: undefined, scopes: undefined })).toBeNull()
	for (
		const altered of [
			{ ...input, inventory: undefined },
			{ ...input, scopes: undefined },
			{ ...input, inventory: ' '.repeat(16_385) },
			{ ...input, accountId: 'b'.repeat(32) },
			{ ...input, stage: 'production' },
		]
	) expect(() => controlNativeRuntimeResources(altered)).toThrow()
	for (
		const altered of [
			{ ...inventory, scriptName: 'stage-offline-builder' },
			{ ...inventory, scriptName: 'offline-builder\n' },
			{ ...inventory, className: 'CallerSelectedClass' },
			{ ...inventory, builder: { ...inventory.builder, name: 'offline-builder' } },
			{ ...inventory, builder: { ...inventory.builder, artifactBucketName: 'foreign-artifacts' } },
			{ ...inventory, builder: { ...inventory.builder, rolloutDatabase: { ...inventory.builder.rolloutDatabase, name: 'foreign-rollout' } } },
			{ ...inventory, builder: { ...inventory.builder, rolloutDatabase: { ...inventory.builder.rolloutDatabase, id: 'not-a-uuid' } } },
		]
	) expect(() => controlNativeRuntimeResources({ ...input, inventory: JSON.stringify(altered) })).toThrow()
})
