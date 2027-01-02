// How an application's runtime reaches the hub of its environment (ADR-0105). The runtime decides who may connect; an
// adapter knows where the hub is and how a handshake becomes a socket there.

import { z } from 'zod/v4'
import { ServerFault } from '../implement/faults'
import type { LiveCaller, LiveChange, LiveEnd } from './hub'
import type { RoomRules } from './rooms'

export interface LivePort {
	/** Makes an admitted handshake a connection of `caller`; `protocol` is what the page says it speaks. */
	open(request: Request, caller: LiveCaller, protocol: string | null): Promise<Response>
	/**
	 * Whether the connection is the caller's and still open; it is then good for the caller's new token. Rejects when that
	 * is not known: the hub asks the page again, so nothing is lost by saying so.
	 */
	renew(connection: string, caller: LiveCaller): Promise<boolean>
	/**
	 * Ends what the proxy admitted up to `at`, the moment after the application took the access away, of at most
	 * `LIVE_ENDS` people or connections; said late or twice, it ends nothing else. Settles once whatever is published from
	 * then on reaches no such connection any more, in any process; rejects when that is not certain.
	 */
	remove(ends: readonly LiveEnd[], at: number): Promise<void>
	publish(change: LiveChange): Promise<void>
	/** Who of `principals` has a page open that they look at now, as far as a hub said so within `LIVE_LOOK_MS`. */
	visible(principals: readonly string[]): Promise<readonly string[]>
	/** Tells a hub in this process what the contract says of rooms. One in another place reads it from the contract itself. */
	present?(rules: RoomRules): void
}

/** The hub cannot be asked now. The page refreshes by the clock, and it is no failure of the application. */
export const liveUnavailable = (message: string) => new ServerFault('live_unavailable', message, 503)

/** How many ends of connections one message carries. */
export const LIVE_ENDS = 100

/** How long a hub in another place may take to hear something. */
export const LIVE_TELL_MS = 10_000

/** How long a site waits to learn who looks at the application: it then does without. */
export const LIVE_LOOK_MS = 1_000

/** A caller, a change and the ends of connections as an adapter tells them to the hub's other places. */
export const callerSchema = z.object({ principal: z.string(), external: z.boolean(), askedAt: z.number(), validUntil: z.number() })
export const changeSchema = z.object({ ids: z.array(z.string()), topics: z.array(z.string()), at: z.number(), origin: z.string().nullable() })
export const endsSchema = z.array(z.object({ principal: z.string().nullable(), connection: z.string().optional() }))
