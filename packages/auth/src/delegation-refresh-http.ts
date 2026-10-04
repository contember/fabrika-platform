import {
	type DelegationRefreshCaller,
	type IamDelegationRefreshRpc,
	parseDelegationRefreshCaller,
	parseRefreshDelegationInput,
	parseRefreshDelegationResult,
	type RefreshDelegationInput,
	type RefreshDelegationResult,
} from '@fabrika/auth-core'
import {
	privateRpcHeaderToken,
	privateRpcJsonBody,
	privateRpcOrigin,
	privateRpcTimeout,
	readPrivateRpcResponse,
	withPrivateRpcDeadline,
} from './private-rpc-http'
import { type FetchLike, IamTransportError } from './rpc-http'

export interface HttpIamDelegationRefreshRpcOptions {
	/** Operator-configured HTTP(S) IAM origin. A single trailing slash is accepted. */
	origin: string
	/** Per-call deadline, including the response body. Defaults to 5000 ms. */
	timeoutMs?: number
	/** Optional caller cancellation, including response body reads. */
	signal?: AbortSignal
	fetch?: FetchLike
}

/** A registered trusted caller refreshes only an existing delegation, without sending source credentials. */
export class HttpIamDelegationRefreshRpc implements IamDelegationRefreshRpc {
	private readonly origin: string
	private readonly timeoutMs: number
	private readonly signal: AbortSignal | undefined
	private readonly fetchImpl: FetchLike

	constructor(options: HttpIamDelegationRefreshRpcOptions) {
		this.origin = privateRpcOrigin(options.origin, 'Invalid IAM delegation refresh origin')
		this.timeoutMs = privateRpcTimeout(options.timeoutMs, 'Invalid IAM delegation refresh timeout')
		this.signal = options.signal
		this.fetchImpl = options.fetch ?? globalThis.fetch
	}

	async refreshDelegation(caller: DelegationRefreshCaller, input: RefreshDelegationInput): Promise<RefreshDelegationResult> {
		try {
			const parsedCaller = parseDelegationRefreshCaller(caller)
			const parsedInput = parseRefreshDelegationInput(input)
			if (parsedCaller === null || parsedInput === null) throw new Error()
			if (!privateRpcHeaderToken(parsedCaller.registrationId) || !privateRpcHeaderToken(parsedCaller.secret)) throw new Error()
			const body = privateRpcJsonBody(parsedInput)
			return await withPrivateRpcDeadline(this.timeoutMs, this.signal, (signal) => this.exchange(parsedCaller, body, signal))
		} catch {
			// Exceptions may contain private registration credentials or freshly minted tokens.
			throw new IamTransportError('delegationRefresh.refreshDelegation')
		}
	}

	private async exchange(caller: DelegationRefreshCaller, body: string, signal: AbortSignal): Promise<RefreshDelegationResult> {
		const response = await this.fetchImpl(`${this.origin}/delegation-refresh`, {
			method: 'POST',
			headers: {
				'X-Fabrika-Delegation-Registration': caller.registrationId,
				authorization: `Bearer ${caller.secret}`,
				'content-type': 'application/json',
				accept: 'application/json',
			},
			body,
			redirect: 'manual',
			credentials: 'omit',
			signal,
		})
		const result = parseRefreshDelegationResult(await readPrivateRpcResponse(response, signal))
		signal.throwIfAborted()
		if (result === null || response.status !== resultStatus(result)) throw new Error()
		return result
	}
}

function resultStatus(result: RefreshDelegationResult): number {
	if (result.ok) return 200
	const statuses = { invalid_input: 400, unauthenticated: 401, forbidden: 403, not_configured: 404, too_large: 413, unavailable: 503 }
	return statuses[result.code]
}
