import { selectZeropsRuntimeAllocation, zeropsRuntimeAllocationSha256 } from '@fabrika/provider-zerops'
import { expect, test } from 'bun:test'
import { createPostgres, hasPostgres, skipReason } from '../../../platform-node/src/__tests__/helpers/postgres'
import { emptyInventory, selectorInput, template } from '../../../provider-zerops/src/__tests__/runtime-allocation-template.test'
import { createSourceRuntime } from '../config'
import { applySourceMigrations } from '../migrate'
import { createZeropsRecordedExecutionInventory } from '../recorded-allocation'
import { HttpZeropsRuntimeAllocationInventoryClient } from '../recorded-allocation-transport'
import { fixture } from './runtime-allocation.test'

if (!hasPostgres) console.warn(`recorded-allocation-postgres.test.ts ${skipReason}`)
const inventoryBinding = {
	bindingId: template.bindingId,
	appId: template.appId,
	env: template.env,
	repository: template.repository,
	trustedProjectId: template.trustedProjectId,
	executionProjectId: template.executionProjectId,
}

test.skipIf(!hasPostgres)(
	'Source inventory HTTP reads actual native allocation completion from the shared PostgreSQL custody and keeps original request on registry changes',
	async () => {
		const pg = await createPostgres('recorded_allocation')
		const selected = selectZeropsRuntimeAllocation(template, selectorInput, emptyInventory)
		const h = await fixture('none', selected.request, pg.db)
		let runtime: Awaited<ReturnType<typeof createSourceRuntime>> | undefined
		try {
			await applySourceMigrations(pg.db)
			const session = await h.port.open(h.input)
			for (const step of session.plan.steps) await session.execute(step.id)
			const receipt = await session.receipt()
			const key = 'separate-source-inventory-key-'.repeat(2)
			const binding = inventoryBinding
			const env = {
				FABRIKA_SOURCE_RPC_KEY: 'separate-source-mutation-key-'.repeat(2),
				FABRIKA_SOURCE_RUNTIME_ALLOCATION_INVENTORY_KEY: key,
				FABRIKA_SOURCE_RUNTIME_ALLOCATION_BINDINGS: JSON.stringify([binding]),
			}
			runtime = await createSourceRuntime({ env, mutationDatabase: pg.db })
			const root = runtime
			const client = new HttpZeropsRuntimeAllocationInventoryClient({
				baseUrl: 'http://source',
				readKey: key,
				fetch: (input, init) => root.service.fetch(new Request(input, init)),
			})
			const nativeCalls = h.calls.length
			expect(await client.readExecutionInventory({ bindingId: template.bindingId }, h.controller.signal)).toEqual({
				bindingId: template.bindingId,
				executionProjectId: template.executionProjectId,
				services: [{
					allocationId: selectorInput.allocationId,
					allocationSha256: zeropsRuntimeAllocationSha256(receipt),
					revisionId: selectorInput.revisionId,
					serviceId: receipt.generatedServiceId,
					hostname: receipt.request.roles.generated,
					dataOrigin: receipt.dataOrigin,
				}],
			})
			expect(await client.resolveAllocation(selectorInput, h.controller.signal)).toEqual(selected.request)
			const changed = selectZeropsRuntimeAllocation({ ...template, rolePrefix: 'another', maxTrustedServices: 20 }, selectorInput, emptyInventory)
			expect(changed.request).not.toEqual(selected.request)
			expect(await client.resolveAllocation(selectorInput, h.controller.signal)).toEqual(selected.request)
			const restarted = await h.port.open(h.input)
			expect(restarted.plan.steps).toEqual([])
			expect(await restarted.receipt()).toEqual(receipt)
			expect(h.calls.length).toBe(nativeCalls)
			const unknownFields = await root.service.fetch(
				new Request('http://source/private/zerops/runtime-allocations/execution-inventory', {
					method: 'POST',
					headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
					body: JSON.stringify({ bindingId: template.bindingId, executionProjectId: template.trustedProjectId }),
				}),
			)
			expect(unknownFields.status).toBe(400)
			const wrongAuthority = await root.service.fetch(
				new Request('http://source/private/zerops/runtime-allocations/request', {
					method: 'POST',
					headers: { authorization: `Bearer ${env.FABRIKA_SOURCE_RPC_KEY}`, 'content-type': 'application/json' },
					body: JSON.stringify(selectorInput),
				}),
			)
			expect(wrongAuthority.status).toBe(401)
			await pg.db.prepare('UPDATE source_mutation_intents SET receipt = ? WHERE operation_id = ?')
				.bind(JSON.stringify({ ...receipt, request: { ...receipt.request, maxTrustedServices: 20 } }), selectorInput.allocationId).run()
			await expect(client.readExecutionInventory({ bindingId: template.bindingId }, h.controller.signal)).rejects.toThrow()
			await pg.db.prepare('UPDATE source_mutation_intents SET receipt = ? WHERE operation_id = ?').bind(
				JSON.stringify(receipt),
				selectorInput.allocationId,
			).run()
			expect(h.calls.length).toBe(nativeCalls)
			env.FABRIKA_SOURCE_RUNTIME_ALLOCATION_BINDINGS = JSON.stringify([{ ...binding, bindingId: 'foreign', appId: 'foreign' }])
			await expect(client.readExecutionInventory({ bindingId: template.bindingId }, h.controller.signal)).rejects.toThrow()
			await expect(client.resolveAllocation(selectorInput, h.controller.signal)).rejects.toThrow()
			expect(h.calls.length).toBe(nativeCalls)
		} finally {
			await runtime?.close()
			h.db.sqlite.close()
			await pg.close()
		}
	},
)

test.skipIf(!hasPostgres)(
	'unknown Source allocation on real PostgreSQL is not inventory and never replays native effects after resolver restart',
	async () => {
		const pg = await createPostgres('recorded_unknown')
		const selected = selectZeropsRuntimeAllocation(template, selectorInput, emptyInventory), h = await fixture('import-lost', selected.request, pg.db)
		try {
			const session = await h.port.open(h.input)
			await expect((async () => {
				for (const step of session.plan.steps) await session.execute(step.id)
			})()).rejects.toThrow()
			const before = h.calls.length
			const port = createZeropsRecordedExecutionInventory({ database: pg.db, bindings: () => [inventoryBinding] })
			expect(await port.readExecutionInventory({ bindingId: template.bindingId }, h.controller.signal)).toEqual(emptyInventory)
			expect(await port.resolveAllocation(selectorInput, h.controller.signal)).toEqual(selected.request)
			await expect(h.port.open(h.input)).rejects.toThrow('outcome unknown')
			expect(h.calls.length).toBe(before)
		} finally {
			h.db.sqlite.close()
			await pg.close()
		}
	},
)
