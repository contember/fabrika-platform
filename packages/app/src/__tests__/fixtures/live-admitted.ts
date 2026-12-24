import type { LiveCaller } from '../../live/hub'
import { LIVE_LIMITS } from '../../live/protocol'

/** Later than everything a place may have missed before it started, and than every end a test asked for before. */
export const decidedSince = (): number => Date.now() + LIVE_LIMITS.clocksMs + 1_000

/** The person a handshake of the live tests is admitted as, from its address. */
export function admitted(url: string): { readonly caller: LiveCaller; readonly protocol: string | null } {
	const { searchParams } = new URL(url)
	return {
		caller: {
			principal: searchParams.get('person') ?? 'nobody',
			external: false,
			askedAt: Number(searchParams.get('asked') ?? decidedSince()),
			validUntil: Date.now() + Number(searchParams.get('lives') ?? 300_000),
		},
		protocol: searchParams.get('v'),
	}
}
