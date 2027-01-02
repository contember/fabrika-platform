// Operations as an approval request reads and changes it (ADR-0083 §8). Control reads an environment's settings under
// its sync key, which its maintenance has too; it changes them only as the approver, with their own console token.

import { createRpcClient, RpcError } from '@fabrika/app'
import { PROXY_TOKEN_HEADER } from '@fabrika/auth'
import type { OperationsRpcContract } from '@fabrika/operations-contract/rpc'
import {
	OPERATIONS_SETTINGS_READ_PATH,
	type OperationsSettings,
	type OperationsSettingsChange,
	operationsSettingsReadResponseSchema,
} from '@fabrika/operations-contract/settings'
import type { HttpService } from '@fabrika/platform'
import { fail } from '../../api/domain'

const REQUEST_TIMEOUT_MS = 15_000
const MIN_SYNC_KEY_LENGTH = 32

export interface OperationsReader {
	/** The settings of one environment, null where Operations has no source of it. Refuses (`fail`) when it cannot say. */
	settings(at: { readonly appId: string; readonly env: string }): Promise<OperationsSettings | null>
}

export interface OperationsApprover {
	/** One change as the person; a refusal of Operations is a `fail` with its status, any other throw an unseen outcome. */
	apply(sourceId: string, change: OperationsSettingsChange, signal: AbortSignal): Promise<void>
}

/** Null for a key Operations would refuse. */
export function operationsReader(service: HttpService, syncKey: string): OperationsReader | null {
	if (syncKey.length < MIN_SYNC_KEY_LENGTH) return null
	return {
		async settings({ appId, env }) {
			let response: Response
			let body: unknown
			try {
				response = await service.fetch(
					new Request(`https://operations.internal${OPERATIONS_SETTINGS_READ_PATH}`, {
						method: 'POST',
						headers: { authorization: `Bearer ${syncKey}`, 'content-type': 'application/json' },
						body: JSON.stringify({ coordinate: { appId, environment: env } }),
						signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
						redirect: 'manual',
					}),
				)
				body = response.ok ? await response.json() : null
			} catch {
				return fail(503, 'Operations did not answer, so Control cannot tell what is set there now; try again in a moment')
			}
			const parsed = operationsSettingsReadResponseSchema.safeParse(body)
			if (response.status === 404 || (response.ok && !parsed.success)) {
				fail(409, 'the Operations service of this installation is older than this Control and takes no requests yet; upgrade the installation first')
			}
			if (!parsed.success) {
				fail(503, `Operations gave no answer this Control can read (HTTP ${response.status}), so it cannot tell what is set there now`)
			}
			return parsed.data.settings
		},
	}
}

/** Operations as the person in the console, over the console gateway's transport; null without a console token on `request`. */
export function operationsApprover(service: HttpService, request: Request): OperationsApprover | null {
	const token = request.headers.get(PROXY_TOKEN_HEADER)?.trim() ?? ''
	if (token === '') return null
	return {
		async apply(sourceId, change, signal) {
			const client = createRpcClient<OperationsRpcContract>({
				baseUrl: 'https://operations.internal/api/rpc',
				bounceOnAuth: false,
				fetch: (input, init) => {
					const headers = new Headers(init?.headers)
					headers.set(PROXY_TOKEN_HEADER, token)
					// The token must never reach a redirect target; the client reads a 3xx as a failed call.
					return service.fetch(
						new Request(input, {
							method: 'POST',
							headers,
							body: init?.body ?? null,
							redirect: 'manual',
							signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
						}),
					)
				},
			})
			try {
				await client.applySettingsChange({ sourceId, change })
			} catch (cause) {
				if (cause instanceof RpcError && cause.httpStatus !== undefined && cause.httpStatus >= 400 && cause.httpStatus < 500) {
					fail(cause.httpStatus, refusal(cause))
				}
				throw cause
			}
		},
	}
}

function refusal(cause: RpcError): string {
	if (cause.type === 'method_not_found') return 'the Operations service is older than this Control and cannot make the change, so nothing was done'
	if (cause.httpStatus === 401) return 'Operations did not accept your console session, so nothing was done; sign in again and have it asked again'
	if (cause.httpStatus === 404) return 'Operations does not know this environment, or does not let you manage it, so nothing was done'
	return `Operations refused the change, so nothing was done: ${cause.message}`
}
