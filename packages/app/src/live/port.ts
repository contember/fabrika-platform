// How an application's runtime reaches the hub of its environment (ADR-0105). The runtime decides who may connect; an
// adapter knows where the hub is and how a handshake becomes a socket there.

import type { LiveCaller, LiveChange, LiveEnd } from './hub'

export interface LivePort {
	/** Makes an admitted handshake a connection of `caller`; `protocol` is what the page says it speaks. */
	open(request: Request, caller: LiveCaller, protocol: string | null): Promise<Response>
	/**
	 * Whether the connection is the caller's and still open; it is then good for the caller's new token. Rejects when that
	 * is not known: the hub asks the page again, so nothing is lost by saying so.
	 */
	renew(connection: string, caller: LiveCaller): Promise<boolean>
	/**
	 * Ends what the proxy admitted up to `at`, the moment after the application took the access away; said late or twice, it
	 * ends nothing else. Rejects when not everybody who may hold such a connection was told.
	 */
	remove(ends: readonly LiveEnd[], at: number): Promise<void>
	publish(change: LiveChange): Promise<void>
}
