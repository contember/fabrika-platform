/**
 * The client coordinate a per-client abuse limit is keyed on — and, more importantly, the rule about
 * where it may come from.
 *
 * IAM cannot derive it. Behind a balancer its socket peer IS the balancer, and a forwarding header the
 * caller can write is worse than no limiter because it looks like protection — backlog 21 and 49
 * refused to build on one twice before this shipped
 * ([sprint](../../../docs/archive/sprint-2026-08-05-auth-track-closeout.md)). So IAM does not
 * choose a header: the COMPOSITION ROOT names the one header its own ingress guarantees, and shared
 * code reads that one and nothing else. Naming none is a supported configuration — it means this
 * installation cannot see its clients, and the account and deployment-wide buckets carry the load
 * alone, exactly as they did before.
 *
 * The two roots and what they name:
 *
 *   - `src/index.ts` (Cloudflare) — `CF-Connecting-IP`. IAM's Worker holds its own Custom Domain, so
 *     it is reached through Cloudflare's edge, which writes that header and replaces a caller's.
 *   - `src/node/server.ts` (Bun) — what `IAM_CLIENT_ADDRESS_HEADER_VARIABLE` names: `CLIENT_ADDRESS_HEADER` or
 *     none. The Caddy proxy in front of it writes that header. AWS names it: its platform proxy trusts the
 *     balancer's subnets, so the header is the client. Zerops names none: behind its balancer that value is the
 *     balancer for every client ([platform facts](../../../docs/reference/zerops-platform.md#public-access)), so one
 *     bucket would hold the whole installation. Without the proxy's secret a request still keys on
 *     `UNPROVEN_CLIENT_ADDRESS` (`src/proxy-proof.ts`).
 *
 * A composition names a header only when its ingress overwrites it with the client's own address. That is the whole
 * invariant. The same header gives the address `auth_log` and `audit_events` store (`readRequestClient`): the exact
 * address, never the /64 a bucket counts, and null wherever the bucket has none.
 */

import { clientAddressKey, clientIpAddress } from '@fabrika/auth-core'
import { prop } from './json'
import type { RequestClient } from './repositories/audit'

/** The longest `User-Agent` a row stores; a browser's is about 150 characters. */
export const MAX_USER_AGENT_LENGTH = 512

/**
 * Read the coordinate, or `null` when this composition cannot see one or the value is no IP address. An IPv6 client
 * counts by its /64, and only the first value counts (`clientAddressKey`).
 */
export function readClientAddress(request: Request, header: string | undefined): string | null {
	if (header === undefined || header === '') {
		return null
	}
	return clientAddressKey(request.headers.get(header))
}

/**
 * The country the request came from (ISO 3166-1 alpha-2) as Cloudflare's edge names it on the request, or null: other
 * platforms name none, and a value that is no country (`T1` for Tor, `XX` for unknown) is none. Not a header, so no caller
 * writes it.
 */
export function readClientCountry(request: Request): string | null {
	const country = prop(Reflect.get(request, 'cf'), 'country')
	return typeof country === 'string' && /^[A-Z]{2}$/.test(country) && country !== 'XX' ? country : null
}

/**
 * Where the request came from, for its audit rows: the client's exact address from the header this composition names,
 * only for a request that proved the proxy sent it (`attributed`, `src/proxy-proof.ts`), else null; and the
 * `User-Agent`, which is the caller's own word either way, with control characters removed and cut to
 * `MAX_USER_AGENT_LENGTH`.
 */
export function readRequestClient(request: Request, header: string | undefined, attributed: boolean): RequestClient {
	const ip = attributed && header !== undefined && header !== '' ? clientIpAddress(request.headers.get(header)) : null
	return { ip, userAgent: boundedUserAgent(request.headers.get('User-Agent')) }
}

// oxlint-disable-next-line no-control-regex -- the point is to remove control characters
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/g

function boundedUserAgent(value: string | null): string | null {
	const cleaned = (value ?? '').replace(CONTROL_CHARACTERS, '').trim().slice(0, MAX_USER_AGENT_LENGTH)
	return cleaned === '' ? null : cleaned
}
