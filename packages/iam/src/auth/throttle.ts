import { unixNow } from '../repositories/sql'
import type { Services } from '../services'

const BLOCK_SECONDS = 15 * 60

/** How many attempts a bucket admits in a window. */
export interface AttemptLimit {
	/** The attempt that reaches it is the FIRST ONE REFUSED: five admitted attempts are `maxAttempts: 6`. */
	readonly maxAttempts: number
	readonly windowSeconds: number
}

/**
 * Record one attempt against `key` (a hash, never the value it limits) and decide admission from the row that statement
 * returns, so each request of a burst reads its own increment. A blocked bucket opens after 15 minutes, and refuses
 * again at once while its window lasts.
 */
export async function attemptBlocked(services: Services, key: string, limit: AttemptLimit): Promise<boolean> {
	const row = await services.repositories.passwords.recordLoginFailure({
		loginKeyHash: key,
		windowSeconds: limit.windowSeconds,
		maxAttempts: limit.maxAttempts,
		blockSeconds: BLOCK_SECONDS,
	})
	return (row.blocked_until ?? 0) > unixNow()
}

/** Whether `key` is blocked now, spending nothing. */
export async function isBlocked(services: Services, key: string): Promise<boolean> {
	return ((await services.repositories.passwords.getLoginThrottle(key))?.blocked_until ?? 0) > unixNow()
}
