import {
	type DataAuthorityProvisioningCaller,
	type EnrollDataAuthorityTargetInput,
	type EnrollDataAuthorityTargetResult,
	type IamDataAuthorityProvisioningRpc,
	parseDataAuthorityProvisioningCaller,
	parseEnrollDataAuthorityTargetInput,
	parseEnrollDataAuthorityTargetResult,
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

export interface HttpIamDataAuthorityProvisioningRpcOptions {
	/** Operator-configured HTTP(S) IAM origin. A single trailing slash is accepted. */
	origin: string
	/** Per-call deadline, including the response body. Defaults to 5000 ms. */
	timeoutMs?: number
	/** Optional caller cancellation, including response body reads. */
	signal?: AbortSignal
	fetch?: FetchLike
}

/** A separately registered provisioner enrolls immutable targets without browser credentials. */
export class HttpIamDataAuthorityProvisioningRpc implements IamDataAuthorityProvisioningRpc {
	private readonly origin: string
	private readonly timeoutMs: number
	private readonly signal: AbortSignal | undefined
	private readonly fetchImpl: FetchLike

	constructor(options: HttpIamDataAuthorityProvisioningRpcOptions) {
		this.origin = privateRpcOrigin(options.origin, 'Invalid IAM data authority provisioning origin')
		this.timeoutMs = privateRpcTimeout(options.timeoutMs, 'Invalid IAM data authority provisioning timeout')
		this.signal = options.signal
		this.fetchImpl = options.fetch ?? globalThis.fetch
	}

	async enrollTarget(caller: DataAuthorityProvisioningCaller, input: EnrollDataAuthorityTargetInput): Promise<EnrollDataAuthorityTargetResult> {
		try {
			const parsedCaller = parseDataAuthorityProvisioningCaller(caller)
			const parsedInput = parseEnrollDataAuthorityTargetInput(input)
			if (parsedCaller === null || parsedInput === null) throw new Error()
			if (!privateRpcHeaderToken(parsedCaller.registrationId) || !privateRpcHeaderToken(parsedCaller.secret)) throw new Error()
			const body = privateRpcJsonBody(parsedInput)
			return await withPrivateRpcDeadline(this.timeoutMs, this.signal, (signal) => this.exchange(parsedCaller, body, signal))
		} catch {
			// Input, fetch, and response exceptions can contain private provisioning credentials.
			throw new IamTransportError('dataAuthorityProvisioning.enrollTarget')
		}
	}

	private async exchange(caller: DataAuthorityProvisioningCaller, body: string, signal: AbortSignal): Promise<EnrollDataAuthorityTargetResult> {
		const response = await this.fetchImpl(`${this.origin}/data-authority-provisioning/enrollTarget`, {
			method: 'POST',
			headers: {
				'X-Fabrika-Data-Provisioning-Registration': caller.registrationId,
				authorization: `Bearer ${caller.secret}`,
				'content-type': 'application/json',
				accept: 'application/json',
			},
			body,
			redirect: 'manual',
			credentials: 'omit',
			signal,
		})
		const result = parseEnrollDataAuthorityTargetResult(await readPrivateRpcResponse(response, signal))
		signal.throwIfAborted()
		if (result === null || response.status !== resultStatus(result)) throw new Error()
		return result
	}
}

function resultStatus(result: EnrollDataAuthorityTargetResult): number {
	if (result.ok) return 200
	const statuses = { invalid_input: 400, unauthenticated: 401, forbidden: 403, conflict: 409, too_large: 413, quota: 429, unavailable: 503 }
	return statuses[result.code]
}
