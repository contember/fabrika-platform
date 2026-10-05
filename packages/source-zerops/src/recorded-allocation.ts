import type { SqlDatabase } from '@fabrika/platform'
import {
	parseZeropsRuntimeAllocationInventoryBindings,
	parseZeropsRuntimeAllocationReceipt,
	parseZeropsRuntimeAllocationRequest,
	parseZeropsRuntimeExecutionInventory,
	zeropsRuntimeAllocationSha256,
} from '@fabrika/provider-zerops'
import type {
	ZeropsRuntimeAllocationInventoryBinding,
	ZeropsRuntimeAllocationRequest,
	ZeropsRuntimeAllocationSelectorInput,
	ZeropsRuntimeExecutionInventory,
} from '@fabrika/provider-zerops'
import { mutationIdentifier, mutationObject } from './mutation-codecs'
import { sourceMutationDigest, SourceMutationError, SqlSourceMutationStore } from './mutation-store'

export interface ZeropsRecordedAllocationPort {
	readExecutionInventory(input: { readonly bindingId: string }, signal: AbortSignal): Promise<ZeropsRuntimeExecutionInventory>
	resolveAllocation(input: ZeropsRuntimeAllocationSelectorInput, signal: AbortSignal): Promise<ZeropsRuntimeAllocationRequest>
}

export function createZeropsRecordedExecutionInventory(options: {
	readonly database: SqlDatabase
	readonly bindings: () => readonly ZeropsRuntimeAllocationInventoryBinding[]
}): ZeropsRecordedAllocationPort {
	parseZeropsRuntimeAllocationInventoryBindings(options.bindings())
	const store = new SqlSourceMutationStore(options.database)
	const authorize = (request: ZeropsRuntimeAllocationRequest, bindings: readonly ZeropsRuntimeAllocationInventoryBinding[]) => {
		const matching = bindings.filter(binding => binding.appId === request.appId && binding.env === request.env)
		const binding = matching.length === 1 ? matching[0] : undefined
		if (
			!binding || binding.trustedProjectId !== request.trustedProjectId || binding.executionProjectId !== request.executionProjectId
			|| JSON.stringify(binding.repository) !== JSON.stringify(request.repository)
		) throw new SourceMutationError('forbidden')
		return binding
	}
	const read = async (allocationId: string) => {
		const row = await store.read(allocationId)
		if (!row) throw new SourceMutationError('unavailable')
		const intent = mutationObject(JSON.parse(row.intent), ['kind', 'request'])
		if (intent['kind'] !== 'zerops-runtime-allocation' || row.requestDigest !== sourceMutationDigest(intent)) throw new SourceMutationError('forbidden')
		const request = parseZeropsRuntimeAllocationRequest(intent['request'])
		if (request.allocationId !== allocationId || row.resource !== `runtime-allocation:${request.appId}/${request.env}`) {
			throw new SourceMutationError('conflict')
		}
		return { row, request }
	}
	return {
		async resolveAllocation(raw, signal) {
			const input = mutationObject(raw, ['allocationId', 'appId', 'env', 'revisionId'])
			const allocationId = mutationIdentifier(input['allocationId']),
				appId = mutationIdentifier(input['appId']),
				env = mutationIdentifier(input['env']),
				revisionId = mutationIdentifier(input['revisionId'])
			const bindings = parseZeropsRuntimeAllocationInventoryBindings(options.bindings())
			if (!bindings.some(binding => binding.appId === appId && binding.env === env)) throw new SourceMutationError('forbidden')
			signal.throwIfAborted()
			const { request } = await read(allocationId)
			if (request.appId !== appId || request.env !== env || request.roles.revisionId !== revisionId) throw new SourceMutationError('conflict')
			authorize(request, parseZeropsRuntimeAllocationInventoryBindings(options.bindings()))
			signal.throwIfAborted()
			return request
		},
		async readExecutionInventory(raw, signal) {
			const input = mutationObject(raw, ['bindingId']), bindingId = mutationIdentifier(input['bindingId'])
			const bindings = parseZeropsRuntimeAllocationInventoryBindings(options.bindings()),
				binding = bindings.find(binding => binding.bindingId === bindingId)
			if (!binding) throw new SourceMutationError('forbidden')
			signal.throwIfAborted()
			const rows = await options.database.prepare(
				"SELECT operation_id FROM source_mutation_intents WHERE state = 'complete' AND resource LIKE 'runtime-allocation:%' LIMIT 4097",
			).all<unknown>()
			if (rows.results.length > 4096) throw new SourceMutationError('unavailable')
			const services: ZeropsRuntimeExecutionInventory['services'][number][] = []
			for (const raw of rows.results) {
				const row = mutationObject(raw, ['operation_id']), { row: stored, request } = await read(mutationIdentifier(row['operation_id']))
				if (request.executionProjectId !== binding.executionProjectId) continue
				authorize(request, bindings)
				if (stored.state !== 'complete' || stored.receipt === null) throw new SourceMutationError('unavailable')
				const receipt = parseZeropsRuntimeAllocationReceipt(JSON.parse(stored.receipt))
				if (JSON.stringify(receipt.request) !== JSON.stringify(request)) throw new SourceMutationError('conflict')
				services.push({
					allocationId: request.allocationId,
					allocationSha256: zeropsRuntimeAllocationSha256(receipt),
					revisionId: request.roles.revisionId,
					serviceId: receipt.generatedServiceId,
					hostname: request.roles.generated,
					dataOrigin: receipt.dataOrigin,
				})
			}
			if (JSON.stringify(parseZeropsRuntimeAllocationInventoryBindings(options.bindings())) !== JSON.stringify(bindings)) {
				throw new SourceMutationError('conflict')
			}
			signal.throwIfAborted()
			return parseZeropsRuntimeExecutionInventory({ bindingId, executionProjectId: binding.executionProjectId, services })
		},
	}
}
