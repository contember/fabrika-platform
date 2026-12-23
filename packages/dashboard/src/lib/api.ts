import { createRpcClient, RpcError, type RpcFetch } from '@fabrika/app'
import type { ControlRpcContract } from '@fabrika/control-contract'

export type * from '@fabrika/control-contract'
export { GITHUB_SETUP_OUTCOME_PARAM, GITHUB_SOURCE_CONNECTION_DEFAULT_PAGE_SIZE } from '@fabrika/control-contract'

const RPC_BASE = '/api/rpc'
const LOGIN_BOUNCE_KEY = 'fabrika.delivery.auth.login-bounce'
const LOGIN_BOUNCE_WINDOW_MS = 10_000

export type ControlFetch = RpcFetch

/** Same-origin typed Delivery client with the console's guarded SSO bounce. */
export function createControlClient(fetcher: ControlFetch = (input, init) => fetch(input, init)) {
	return createRpcClient<ControlRpcContract>({
		baseUrl: RPC_BASE,
		fetch: fetcher,
		bounceOnAuth: { sessionKey: LOGIN_BOUNCE_KEY, windowMs: LOGIN_BOUNCE_WINDOW_MS },
	})
}

export const api = createControlClient()

/** For background reads, which start no sign-in: the page's own reads answer an expired session. */
export const quietControl = createRpcClient<ControlRpcContract>({ baseUrl: RPC_BASE, bounceOnAuth: false })

/** RPC failures retain the route error-boundary name used throughout the dashboard. */
export { RpcError as ApiError }
