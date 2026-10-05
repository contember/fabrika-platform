import { parseZeropsRuntimeAllocationRequest, parseZeropsRuntimeExecutionInventory } from '@fabrika/provider-zerops'
import type { ZeropsRuntimeAllocationSelectorInput } from '@fabrika/provider-zerops'
import { createHash, timingSafeEqual } from 'node:crypto'
import { sourceAbortable } from './kernel-repository'
import { SourceMutationError } from './mutation-store'
import { readSourcePrivateJson, sourcePrivateKeyDigest, sourcePrivateOrigin, sourcePrivateResponse } from './private-http'
import type { ZeropsRecordedAllocationPort } from './recorded-allocation'

export const ZEROPS_RECORDED_ALLOCATION_PATH = '/private/zerops/runtime-allocations'
const MAX_BYTES = 64 * 1024

export function attachZeropsRecordedAllocations(source: { fetch(request: Request): Promise<Response> }, options: {
	readonly port: ZeropsRecordedAllocationPort
	readonly readKey: string
	readonly otherPrivateKeys: readonly string[]
}) {
	const key = sourcePrivateKeyDigest(options.readKey)
	if (options.otherPrivateKeys.some(other => timingSafeEqual(key, sourcePrivateKeyDigest(other)))) {
		throw new Error('allocation inventory requires a separate key')
	}
	return {
		async fetch(request: Request): Promise<Response> {
			const url = new URL(request.url)
			if (!url.pathname.startsWith(`${ZEROPS_RECORDED_ALLOCATION_PATH}/`)) return source.fetch(request)
			const token = request.headers.get('authorization') ?? ''
			if (!timingSafeEqual(key, createHash('sha256').update(token.startsWith('Bearer ') ? token.slice(7) : '').digest())) {
				return sourcePrivateResponse(
					{ error: 'forbidden' },
					MAX_BYTES,
					401,
				)
			}
			const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30_000)])
			try {
				if (
					url.search || request.method !== 'POST' || request.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json'
				) throw new SourceMutationError('refused')
				const input = await readSourcePrivateJson(request.body, signal, MAX_BYTES)
				if (url.pathname === `${ZEROPS_RECORDED_ALLOCATION_PATH}/execution-inventory`) {
					if (
						typeof input !== 'object' || input === null || !('bindingId' in input) || typeof input.bindingId !== 'string'
					) throw new SourceMutationError('refused')
					return sourcePrivateResponse(await options.port.readExecutionInventory({ ...input, bindingId: input.bindingId }, signal), MAX_BYTES)
				}
				if (url.pathname === `${ZEROPS_RECORDED_ALLOCATION_PATH}/request`) {
					if (
						typeof input !== 'object' || input === null || !('allocationId' in input) || !('appId' in input) || !('env' in input)
						|| !('revisionId' in input)
						|| typeof input.allocationId !== 'string' || typeof input.appId !== 'string' || typeof input.env !== 'string'
						|| typeof input.revisionId !== 'string'
					) throw new SourceMutationError('refused')
					return sourcePrivateResponse(
						await options.port.resolveAllocation({
							...input,
							allocationId: input.allocationId,
							appId: input.appId,
							env: input.env,
							revisionId: input.revisionId,
						}, signal),
						MAX_BYTES,
					)
				}
				return sourcePrivateResponse({ error: 'not-found' }, MAX_BYTES, 404)
			} catch (error) {
				const code = signal.aborted ? 'unavailable' : error instanceof SourceMutationError ? error.code : 'refused'
				return sourcePrivateResponse(
					{ error: code },
					MAX_BYTES,
					code === 'forbidden' ? 403 : code === 'conflict' ? 409 : code === 'unavailable' ? 503 : 400,
				)
			}
		},
	}
}

export class HttpZeropsRuntimeAllocationInventoryClient implements ZeropsRecordedAllocationPort {
	private readonly origin: string
	constructor(
		private readonly options: {
			readonly baseUrl: string
			readonly readKey: string
			readonly fetch?: (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise<Response>
		},
	) {
		this.origin = sourcePrivateOrigin(options.baseUrl)
		sourcePrivateKeyDigest(options.readKey)
	}
	private async read(path: string, input: unknown, signal: AbortSignal): Promise<unknown> {
		const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
		const response = await sourceAbortable(
			(this.options.fetch ?? fetch)(`${this.origin}${ZEROPS_RECORDED_ALLOCATION_PATH}/${path}`, {
				method: 'POST',
				redirect: 'error',
				signal: deadline,
				headers: { authorization: `Bearer ${this.options.readKey}`, 'content-type': 'application/json' },
				body: JSON.stringify(input),
			}),
			deadline,
		)
		if (!response.ok) {
			void response.body?.cancel()
			throw new SourceMutationError('unavailable')
		}
		return readSourcePrivateJson(response.body, deadline, MAX_BYTES)
	}
	async readExecutionInventory(input: { readonly bindingId: string }, signal: AbortSignal) {
		const inventory = parseZeropsRuntimeExecutionInventory(await this.read('execution-inventory', input, signal))
		if (inventory.bindingId !== input.bindingId) throw new SourceMutationError('conflict')
		return inventory
	}
	async resolveAllocation(input: ZeropsRuntimeAllocationSelectorInput, signal: AbortSignal) {
		const request = parseZeropsRuntimeAllocationRequest(await this.read('request', input, signal))
		if (
			request.allocationId !== input.allocationId || request.appId !== input.appId || request.env !== input.env
			|| request.roles.revisionId !== input.revisionId
		) throw new SourceMutationError('conflict')
		return request
	}
}
