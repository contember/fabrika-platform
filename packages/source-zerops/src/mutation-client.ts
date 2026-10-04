import {
	assertDeliveryPublishedRevision,
	assertDeliverySourceMutationResult,
	assertDeliverySourceObservation,
	assertDeliverySourceOperationStatus,
} from '@fabrika/control-contract'
import type {
	DeliveryPublishedRevisionDto,
	DeliverySourceMutationResultDto,
	DeliverySourceObservationDto,
	DeliverySourceOperationStatusDto,
} from '@fabrika/control-contract'
import type { GitHubAppFetch } from '@fabrika/github-app'
import { abortable } from './github-connection'
import {
	parseSourceMergeRequest,
	parseSourceObservationRequest,
	parseSourceOperationStatusRequest,
	parseSourcePublishRequest,
	parseSourcePullRequestRequest,
	SOURCE_MERGE_PATH,
	SOURCE_MUTATION_MAX_BYTES,
	SOURCE_MUTATION_STATUS_PATH,
	SOURCE_OBSERVATION_MAX_BYTES,
	SOURCE_OBSERVE_PATH,
	SOURCE_PUBLISH_PATH,
	SOURCE_PULL_REQUEST_PATH,
} from './mutation-codecs'
import type {
	SourceMergeRequest,
	SourceObservationRequest,
	SourceOperationStatusRequest,
	SourcePublishRequest,
	SourcePullRequestRequest,
} from './mutation-codecs'
import { SourceMutationError } from './mutation-store'

export interface SourceMutationClientOptions {
	readonly baseUrl: string
	readonly rpcKey: string
	readonly fetch?: GitHubAppFetch
	readonly timeoutMs?: number
}

/** Private keyed transport. It returns credential-free receipts and never retries a write. */
export class ZeropsSourceMutationClient {
	private readonly baseUrl: string
	private readonly fetchImplementation: GitHubAppFetch
	private readonly timeoutMs: number
	constructor(private readonly options: SourceMutationClientOptions) {
		const url = new URL(options.baseUrl)
		if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
			throw new Error('invalid source URL')
		}
		if (options.rpcKey.length < 32 || options.rpcKey.length > 4096) throw new Error('invalid source RPC key')
		this.baseUrl = url.origin
		this.timeoutMs = options.timeoutMs ?? 125_000
		if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs <= 0 || this.timeoutMs > 125_000) throw new Error('invalid source timeout')
		this.fetchImplementation = options.fetch ?? fetch
	}
	async publishRevision(input: SourcePublishRequest & { readonly signal: AbortSignal }): Promise<DeliveryPublishedRevisionDto> {
		const parsed = parseSourcePublishRequest(withoutSignal(input))
		return assertDeliveryPublishedRevision(parsed, parsed.intent, parsed.decision.actor, await this.request(SOURCE_PUBLISH_PATH, parsed, input.signal))
	}
	async createPullRequest(input: SourcePullRequestRequest & { readonly signal: AbortSignal }): Promise<DeliverySourceMutationResultDto> {
		const parsed = parseSourcePullRequestRequest(withoutSignal(input))
		return assertDeliverySourceMutationResult(parsed, await this.request(SOURCE_PULL_REQUEST_PATH, parsed, input.signal))
	}
	async mergePullRequest(input: SourceMergeRequest & { readonly signal: AbortSignal }): Promise<DeliverySourceMutationResultDto> {
		const parsed = parseSourceMergeRequest(withoutSignal(input))
		return assertDeliverySourceMutationResult(parsed, await this.request(SOURCE_MERGE_PATH, parsed, input.signal))
	}
	async status(input: SourceOperationStatusRequest & { readonly signal: AbortSignal }): Promise<DeliverySourceOperationStatusDto> {
		const parsed = parseSourceOperationStatusRequest(withoutSignal(input))
		return assertDeliverySourceOperationStatus(parsed.operation, await this.request(SOURCE_MUTATION_STATUS_PATH, parsed, input.signal))
	}
	async observe(input: SourceObservationRequest & { readonly signal: AbortSignal }): Promise<DeliverySourceObservationDto> {
		const parsed = parseSourceObservationRequest(withoutSignal(input))
		const value = await this.request(SOURCE_OBSERVE_PATH, parsed, input.signal, SOURCE_OBSERVATION_MAX_BYTES, true)
		try {
			return assertDeliverySourceObservation(parsed.sourceBinding, parsed.registration, value, parsed.pullRequestNumber)
		} catch {
			throw new SourceMutationError('unavailable')
		}
	}
	private async request(path: string, input: unknown, caller: AbortSignal, maxResponseBytes = 64 * 1024, readOnly = false): Promise<unknown> {
		const failure = (): SourceMutationError => new SourceMutationError(readOnly ? 'unavailable' : 'outcome-unknown')
		const body = JSON.stringify(input)
		if (new TextEncoder().encode(body).byteLength > (readOnly ? 64 * 1024 : SOURCE_MUTATION_MAX_BYTES)) throw new SourceMutationError('refused')
		const signal = AbortSignal.any([caller, AbortSignal.timeout(this.timeoutMs)])
		if (signal.aborted) throw failure()
		let response: Response
		try {
			response = await abortable(
				this.fetchImplementation(`${this.baseUrl}${path}`, {
					method: 'POST',
					headers: { authorization: `Bearer ${this.options.rpcKey}`, 'content-type': 'application/json' },
					body,
					redirect: readOnly ? 'manual' : 'error',
					signal,
				}),
				signal,
			)
		} catch {
			throw failure()
		}
		const reader = response.body?.getReader()
		if (reader === undefined) throw failure()
		const cancel = (): void => {
			void reader.cancel().catch(() => {})
		}
		signal.addEventListener('abort', cancel, { once: true })
		if (signal.aborted) cancel()
		const chunks: Uint8Array[] = []
		let size = 0
		try {
			while (true) {
				const chunk = await abortable(reader.read(), signal)
				signal.throwIfAborted()
				if (chunk.done) break
				size += chunk.value.byteLength
				if (size > maxResponseBytes) {
					cancel()
					throw failure()
				}
				chunks.push(chunk.value)
			}
		} catch {
			throw failure()
		} finally {
			signal.removeEventListener('abort', cancel)
			reader.releaseLock()
		}
		const bytes = new Uint8Array(size)
		let offset = 0
		for (const chunk of chunks) {
			bytes.set(chunk, offset)
			offset += chunk.byteLength
		}
		let value: unknown
		try {
			value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
		} catch {
			throw failure()
		}
		if (!response.ok) {
			const error: unknown = typeof value === 'object' && value !== null ? Reflect.get(value, 'error') : undefined
			const code: unknown = typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined
			if (code === 'forbidden' || code === 'conflict' || code === 'busy' || code === 'refused' || code === 'unavailable') {
				throw new SourceMutationError(code)
			}
			throw failure()
		}
		return value
	}
}

function withoutSignal<T extends { readonly signal: AbortSignal }>(input: T): Omit<T, 'signal'> {
	const { signal: _signal, ...value } = input
	return value
}
