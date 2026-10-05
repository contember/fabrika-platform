import { uuidv7 } from '@fabrika/auth-core'
import {
	createZeropsRuntimeAllocationTemplateResolver,
	parseZeropsRuntimeAllocationInventoryBindings,
	parseZeropsRuntimeAllocationTemplate,
	zeropsRuntimeAllocationSha256,
} from '@fabrika/provider-zerops'
import { expect, test } from 'bun:test'
import { z } from 'zod'
import { createPostgres, postgresUrl } from '../../platform-node/src/__tests__/helpers/postgres'
import { createSourceRuntime, type SourceRuntime } from '../../source-zerops/src/config'
import { applySourceMigrations } from '../../source-zerops/src/migrate'
import { createZeropsRecordedExecutionInventory } from '../../source-zerops/src/recorded-allocation'
import { HttpZeropsRuntimeAllocationInventoryClient, ZEROPS_RECORDED_ALLOCATION_PATH } from '../../source-zerops/src/recorded-allocation-transport'
import { createZeropsSourceAllocationPort } from '../../source-zerops/src/runtime-allocation'
import { ConnectedZeropsCloud } from './connected-zerops-cloud'

test('recorded execution inventory reads actual Source PostgreSQL allocation custody and retries the immutable original request', async () => {
	const source = await createPostgres('connected_source_allocation')
	await applySourceMigrations(source.db)
	const cloud = new ConnectedZeropsCloud(source.db)
	let runtime: SourceRuntime | undefined
	let server: Bun.Server<undefined> | undefined
	try {
		const sizing = {
			minContainers: 1,
			maxContainers: 1,
			verticalAutoscaling: { minCpu: 1, maxCpu: 2, minRam: 1, maxRam: 2, minDisk: 1, maxDisk: 2, cpuMode: 'SHARED' },
		}
		let template = parseZeropsRuntimeAllocationTemplate({
			bindingId: uuidv7(),
			appId: 'acceptance-app',
			env: 'preview',
			repository: { owner: 'example', name: 'acceptance-app' },
			trustedProjectId: 't'.repeat(22),
			executionProjectId: 'e'.repeat(22),
			proxyServiceId: 'p'.repeat(22),
			iamServiceId: 'i'.repeat(22),
			trustedProjectReference: 'trusted',
			executionProjectReference: 'execution',
			rolePrefix: 'booking',
			maxTrustedServices: 20,
			maxExecutionServices: 8,
			services: {
				trusted: { ...sizing, type: 'alpine/bun@1.3' },
				generated: { ...sizing, type: 'alpine/bun@1.3' },
				postgres: { ...sizing, type: 'postgresql:single@18' },
			},
		})
		const { bindingId, appId, env, repository, trustedProjectId, executionProjectId } = template
		let bindings = parseZeropsRuntimeAllocationInventoryBindings([{ bindingId, appId, env, repository, trustedProjectId, executionProjectId }])
		const recorded = createZeropsRecordedExecutionInventory({ database: source.db, bindings: () => bindings })
		const schema = await source.db.prepare('SELECT current_schema() AS schema').first<{ schema: string }>()
		if (!schema || !postgresUrl) throw new Error('Actual isolated Source PostgreSQL is required')
		const sourceUrl = new URL(postgresUrl)
		sourceUrl.searchParams.set('options', `-c search_path=${schema.schema}`)
		const readKey = 'connected-source-inventory-private-key-32-bytes'
		const sourceEnvironment = {
			FABRIKA_SOURCE_RPC_KEY: 'connected-source-mutation-private-key-32-bytes',
			FABRIKA_SOURCE_DATABASE_URL: sourceUrl.href,
			FABRIKA_SOURCE_RUNTIME_ALLOCATION_INVENTORY_KEY: readKey,
			FABRIKA_SOURCE_RUNTIME_ALLOCATION_BINDINGS: JSON.stringify(bindings),
		}
		runtime = await createSourceRuntime({ env: sourceEnvironment })
		server = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch: request => {
				if (!runtime) throw new Error('Actual Source runtime missing')
				return runtime.service.fetch(request)
			},
		})
		const inventory = new HttpZeropsRuntimeAllocationInventoryClient({ baseUrl: server.url.origin, readKey })
		const signal = new AbortController().signal
		const input = { allocationId: uuidv7(), appId, env, revisionId: uuidv7() }
		const select = createZeropsRuntimeAllocationTemplateResolver({
			templates: () => [template],
			resolveExecutionInventory: selected => inventory.readExecutionInventory({ bindingId: selected.bindingId }, signal),
		})
		expect(await recorded.readExecutionInventory({ bindingId }, signal)).toEqual({ bindingId, executionProjectId, services: [] })
		expect(await inventory.readExecutionInventory({ bindingId }, signal)).toEqual({ bindingId, executionProjectId, services: [] })
		const refused = await fetch(`${server.url.origin}${ZEROPS_RECORDED_ALLOCATION_PATH}/execution-inventory`, {
			method: 'POST',
			headers: { authorization: `Bearer ${sourceEnvironment.FABRIKA_SOURCE_RPC_KEY}`, 'content-type': 'application/json' },
			body: JSON.stringify({ bindingId }),
		})
		expect(refused.status).toBe(401)
		expect(z.object({ error: z.string() }).strict().parse(await refused.json())).toEqual({ error: 'forbidden' })
		await expect(recorded.resolveAllocation(input, signal)).rejects.toThrow('unavailable')
		const selected = await select(input)
		const receipt = await cloud.allocateRequest(selected.request, signal)
		expect(receipt.request).toEqual(selected.request)
		expect(await recorded.readExecutionInventory({ bindingId }, signal)).toEqual({
			bindingId,
			executionProjectId,
			services: [{
				allocationId: input.allocationId,
				allocationSha256: zeropsRuntimeAllocationSha256(receipt),
				revisionId: input.revisionId,
				serviceId: receipt.generatedServiceId,
				hostname: receipt.request.roles.generated,
				dataOrigin: receipt.dataOrigin,
			}],
		})
		const effects = cloud.calls.length, uploads = cloud.uploads.length
		await runtime.close()
		runtime = await createSourceRuntime({ env: sourceEnvironment })
		template = { ...template, rolePrefix: 'changed', maxTrustedServices: 16, maxExecutionServices: 6 }
		expect((await select(input)).request).not.toEqual(receipt.request)
		expect(await recorded.resolveAllocation(input, signal)).toEqual(receipt.request)
		expect(await inventory.resolveAllocation(input, signal)).toEqual(receipt.request)
		const restarted = await createZeropsSourceAllocationPort({
			database: source.db,
			api: cloud.api,
			resolveAllocation: ({ allocationId, appId, env, revisionId }) => inventory.resolveAllocation({ allocationId, appId, env, revisionId }, signal),
			uploadFetch: cloud.transport,
			sleep: async () => {},
		})
		expect(await restarted.inspect({ ...input, signal })).toEqual({ state: 'completed', receipt })
		expect(cloud.calls).toHaveLength(effects)
		expect(cloud.uploads).toHaveLength(uploads)
		const nextInput = { ...input, allocationId: uuidv7(), revisionId: uuidv7() }
		const next = await select(nextInput)
		cloud.loseNextUploadResponse = true
		await expect(cloud.allocateRequest(next.request, signal)).rejects.toThrow()
		const unknownEffects = cloud.calls.length, unknownUploads = cloud.uploads.length
		expect(unknownUploads).toBe(uploads + 1)
		expect(await inventory.resolveAllocation(nextInput, signal)).toEqual(next.request)
		expect((await inventory.readExecutionInventory({ bindingId }, signal)).services.map(service => service.allocationId)).toEqual([input.allocationId])
		expect(await restarted.inspect({ ...nextInput, signal })).toEqual({ state: 'unknown' })
		await expect(restarted.open({ ...nextInput, signal, events: { log: () => {}, externalId: async () => {}, checkpoint: async () => {} } }))
			.rejects.toThrow('allocation outcome unknown')
		expect(cloud.calls).toHaveLength(unknownEffects)
		expect(cloud.uploads).toHaveLength(unknownUploads)
		bindings = []
		sourceEnvironment.FABRIKA_SOURCE_RUNTIME_ALLOCATION_BINDINGS = JSON.stringify(bindings)
		await expect(recorded.resolveAllocation(input, signal)).rejects.toThrow()
		await expect(recorded.readExecutionInventory({ bindingId }, signal)).rejects.toThrow()
		await expect(inventory.resolveAllocation(input, signal)).rejects.toThrow('unavailable')
		expect(cloud.calls).toHaveLength(unknownEffects)
	} finally {
		await server?.stop(true)
		await runtime?.close()
		await cloud.close()
		await source.close()
	}
}, 30_000)
