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

/** Whether `attemptBlocked` would refuse `key` now, spending nothing. */
export async function isSpent(services: Services, key: string, limit: AttemptLimit): Promise<boolean> {
	const row = await services.repositories.passwords.getLoginThrottle(key)
	if (row === null) return false
	const now = unixNow()
	if ((row.blocked_until ?? 0) > now) return true
	return row.window_started_at > now - limit.windowSeconds && row.attempt_count + 1 >= limit.maxAttempts
}
