import { type DataAuthorityProvisioningCaller, type EnrollDataAuthorityTargetResult, parseDataAuthorityProvisioningCaller } from '@fabrika/auth-core'
import {
	privateRpcHeaderToken,
	privateRpcJsonBody,
	privateRpcOrigin,
	privateRpcTimeout,
	readPrivateRpcResponse,
	withPrivateRpcDeadline,
} from './private-rpc-http'
import { type FetchLike, IamTransportError } from './rpc-http'

export interface HttpIamDataAuthorityPrivateOptions {
	origin: string
	timeoutMs?: number
	signal?: AbortSignal
	fetch?: FetchLike
}

export class DataAuthorityPrivateHttpTransport {
	private readonly origin: string
	private readonly timeoutMs: number
	private readonly signal: AbortSignal | undefined
	private readonly fetchImpl: FetchLike

	constructor(options: HttpIamDataAuthorityPrivateOptions, purpose: 'provisioning' | 'inspection') {
		this.origin = privateRpcOrigin(options.origin, `Invalid IAM data authority ${purpose} origin`)
		this.timeoutMs = privateRpcTimeout(options.timeoutMs, `Invalid IAM data authority ${purpose} timeout`)
		this.signal = options.signal
		this.fetchImpl = options.fetch ?? globalThis.fetch
	}

	async call<I, R extends EnrollDataAuthorityTargetResult | { ok: true }>(
		path: string,
		header: string,
		label: string,
		caller: DataAuthorityProvisioningCaller,
		input: I,
		parseInput: (value: unknown) => I | null,
		parseResult: (value: unknown) => R | null,
	): Promise<R> {
		try {
			const parsedCaller = parseDataAuthorityProvisioningCaller(caller), parsedInput = parseInput(input)
			if (
				parsedCaller === null || parsedInput === null || !privateRpcHeaderToken(parsedCaller.registrationId)
				|| !privateRpcHeaderToken(parsedCaller.secret)
			) throw new Error()
			const body = privateRpcJsonBody(parsedInput)
			return await withPrivateRpcDeadline(this.timeoutMs, this.signal, async signal => {
				const response = await this.fetchImpl(`${this.origin}${path}`, {
					method: 'POST',
					headers: {
						[header]: parsedCaller.registrationId,
						authorization: `Bearer ${parsedCaller.secret}`,
						'content-type': 'application/json',
						accept: 'application/json',
					},
					body,
					redirect: 'manual',
					credentials: 'omit',
					signal,
				})
				const result = parseResult(await readPrivateRpcResponse(response, signal))
				signal.throwIfAborted()
				if (result === null || response.status !== resultStatus(result)) throw new Error()
				return result
			})
		} catch {
			throw new IamTransportError(label)
		}
	}
}

function resultStatus(result: EnrollDataAuthorityTargetResult | { ok: true }): number {
	if (result.ok) return 200
	const statuses = { invalid_input: 400, unauthenticated: 401, forbidden: 403, conflict: 409, too_large: 413, quota: 429, unavailable: 503 }
	return statuses[result.code]
}
