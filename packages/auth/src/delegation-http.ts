import {
	type DelegateAccessInput,
	type DelegateAccessResult,
	type IamDelegationRpc,
	parseDelegateAccessInput,
	parseDelegateAccessResult,
} from '@fabrika/auth-core'
import { type FetchLike, IamTransportError } from './rpc-http'

const DELEGATION_PATH = '/delegation/delegateAccess'
const MAX_BODY_BYTES = 65_536
const DEFAULT_TIMEOUT_MS = 5_000

export interface HttpIamDelegationRpcOptions {
	/** Configured IAM origin, including a private-network HTTP origin. A trailing slash is accepted. */
	origin: string
	/** FABRIKA_IAM_DELEGATION_KEY, distinct from FABRIKA_IAM_RPC_KEY. */
	delegationKey: string
	/** Per-call deadline, including response body decoding. Defaults to 5000 ms. */
	timeoutMs?: number
	/** Optional caller cancellation. Create a request-scoped client when using a request signal. */
	signal?: AbortSignal
	fetch?: FetchLike
}

/** IAM verifies the source credential in the private JSON body and derives the actor server-side. */
export class HttpIamDelegationRpc implements IamDelegationRpc {
	private readonly endpoint: string
	private readonly key: string
	private readonly timeoutMs: number
	private readonly signal: AbortSignal | undefined
	private readonly fetchImpl: FetchLike

	constructor(options: HttpIamDelegationRpcOptions) {
		this.endpoint = `${configuredOrigin(options.origin)}${DELEGATION_PATH}`
		if (
			options.delegationKey.length === 0 || options.delegationKey.length > 8192
			|| [...options.delegationKey].some((character) => character.charCodeAt(0) <= 32 || character.charCodeAt(0) > 126)
		) {
			throw new TypeError('Invalid IAM delegation key')
		}
		this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
		if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs <= 0 || this.timeoutMs > 2_147_483_647) {
			throw new TypeError('Invalid IAM delegation timeout')
		}
		this.key = options.delegationKey
		this.signal = options.signal
		this.fetchImpl = options.fetch ?? globalThis.fetch
	}

	async delegateAccess(input: DelegateAccessInput): Promise<DelegateAccessResult> {
		try {
			const parsedInput = parseDelegateAccessInput(input)
			if (parsedInput === null) throw new IamTransportError('delegateAccess')
			const body = JSON.stringify(parsedInput)
			if (new TextEncoder().encode(body).byteLength > MAX_BODY_BYTES) throw new IamTransportError('delegateAccess')
			const deadline = AbortSignal.timeout(this.timeoutMs)
			const signal = this.signal === undefined ? deadline : AbortSignal.any([deadline, this.signal])
			signal.throwIfAborted()
			const response = await this.fetchImpl(this.endpoint, {
				method: 'POST',
				headers: { authorization: `Bearer ${this.key}`, 'content-type': 'application/json', accept: 'application/json' },
				body,
				redirect: 'manual',
				credentials: 'omit',
				signal,
			})
			if (response.status !== 200 || response.redirected) {
				void response.body?.cancel().catch(() => {})
				throw new IamTransportError('delegateAccess')
			}
			const result = parseDelegateAccessResult(await readResponse(response, signal))
			signal.throwIfAborted()
			if (result === null) throw new IamTransportError('delegateAccess')
			return result
		} catch {
			throw new IamTransportError('delegateAccess')
		}
	}
}

function configuredOrigin(value: string): string {
	try {
		if (!/^https?:\/\/[^/?#\s\\@]+\/?$/i.test(value)) throw new Error()
		const url = new URL(value)
		if (url.username !== '' || url.password !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== '') throw new Error()
		return url.origin
	} catch {
		throw new TypeError('Invalid IAM delegation origin')
	}
}

async function readResponse(response: Response, signal: AbortSignal): Promise<unknown> {
	if (response.body === null || Number(response.headers.get('content-length')) > MAX_BODY_BYTES) {
		void response.body?.cancel().catch(() => {})
		throw new IamTransportError('delegateAccess')
	}
	const reader = response.body.getReader()
	const cancel = () => {
		void reader.cancel().catch(() => {})
	}
	signal.addEventListener('abort', cancel, { once: true })
	try {
		const decoder = new TextDecoder('utf-8', { fatal: true })
		let size = 0
		let body = ''
		while (true) {
			signal.throwIfAborted()
			const chunk = await reader.read()
			if (chunk.done) break
			size += chunk.value.byteLength
			if (size > MAX_BODY_BYTES) throw new IamTransportError('delegateAccess')
			body += decoder.decode(chunk.value, { stream: true })
		}
		signal.throwIfAborted()
		return JSON.parse(body + decoder.decode())
	} finally {
		signal.removeEventListener('abort', cancel)
		cancel()
		reader.releaseLock()
	}
}
