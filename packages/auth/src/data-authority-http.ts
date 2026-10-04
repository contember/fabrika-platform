import {
	type DataAuthorityCaller,
	type DataAuthorityResult,
	type EstablishDataAuthorityInput,
	type IamDataAuthorityRpc,
	parseDataAuthorityCaller,
	parseDataAuthorityResult,
	parseEstablishDataAuthorityInput,
	parsePrepareDispatchAuthorityInput,
	parseRefreshDataAuthorityInput,
	type PrepareDispatchAuthorityInput,
	type RefreshDataAuthorityInput,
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

type Method = 'establish' | 'refresh' | 'prepareDispatch'

export interface HttpIamDataAuthorityRpcOptions {
	/** Operator-configured HTTP(S) IAM origin. A single trailing slash is accepted. */
	origin: string
	/** Per-call deadline, including the response body. Defaults to 5000 ms. */
	timeoutMs?: number
	/** Optional caller cancellation, including response body reads. */
	signal?: AbortSignal
	fetch?: FetchLike
}

/** The registered service authenticates in headers; source evidence travels only in private JSON. */
export class HttpIamDataAuthorityRpc implements IamDataAuthorityRpc {
	private readonly origin: string
	private readonly timeoutMs: number
	private readonly signal: AbortSignal | undefined
	private readonly fetchImpl: FetchLike

	constructor(options: HttpIamDataAuthorityRpcOptions) {
		this.origin = privateRpcOrigin(options.origin, 'Invalid IAM data authority origin')
		this.timeoutMs = privateRpcTimeout(options.timeoutMs, 'Invalid IAM data authority timeout')
		this.signal = options.signal
		this.fetchImpl = options.fetch ?? globalThis.fetch
	}

	establish(caller: DataAuthorityCaller, input: EstablishDataAuthorityInput): Promise<DataAuthorityResult> {
		return this.call('establish', caller, input)
	}

	refresh(caller: DataAuthorityCaller, input: RefreshDataAuthorityInput): Promise<DataAuthorityResult> {
		return this.call('refresh', caller, input)
	}

	prepareDispatch(caller: DataAuthorityCaller, input: PrepareDispatchAuthorityInput): Promise<DataAuthorityResult> {
		return this.call('prepareDispatch', caller, input)
	}

	private async call(method: Method, caller: DataAuthorityCaller, input: unknown): Promise<DataAuthorityResult> {
		const unavailable = () => new IamTransportError(`dataAuthority.${method}`)
		try {
			const parsedCaller = parseDataAuthorityCaller(caller)
			const parsedInput = method === 'establish'
				? parseEstablishDataAuthorityInput(input)
				: method === 'refresh'
				? parseRefreshDataAuthorityInput(input)
				: parsePrepareDispatchAuthorityInput(input)
			if (parsedCaller === null || parsedInput === null) throw unavailable()
			if (!privateRpcHeaderToken(parsedCaller.registrationId) || !privateRpcHeaderToken(parsedCaller.secret)) throw unavailable()
			const body = privateRpcJsonBody(parsedInput)
			return await withPrivateRpcDeadline(this.timeoutMs, this.signal, (signal) => this.exchange(method, parsedCaller, body, signal))
		} catch {
			// Never retain exceptions from fetch, input getters, or parsers: they can contain credentials.
			throw unavailable()
		}
	}

	private async exchange(method: Method, caller: DataAuthorityCaller, body: string, signal: AbortSignal): Promise<DataAuthorityResult> {
		const response = await this.fetchImpl(`${this.origin}/data-authority/${method}`, {
			method: 'POST',
			headers: {
				'X-Fabrika-Data-Registration': caller.registrationId,
				authorization: `Bearer ${caller.secret}`,
				'content-type': 'application/json',
				accept: 'application/json',
			},
			body,
			redirect: 'manual',
			credentials: 'omit',
			signal,
		})
		const result = parseDataAuthorityResult(await readPrivateRpcResponse(response, signal))
		signal.throwIfAborted()
		if (result === null || response.status !== resultStatus(result)) throw new Error()
		return result
	}
}

function resultStatus(result: DataAuthorityResult): number {
	if (result.ok) return 200
	const statuses = {
		invalid_input: 400,
		unauthenticated: 401,
		forbidden: 403,
		not_found: 404,
		conflict: 409,
		too_large: 413,
		quota: 429,
		unavailable: 503,
	}
	return statuses[result.code]
}
