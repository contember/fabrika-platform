// The headers of the hop to an upstream, for a composition that builds the request itself: the Cloudflare Worker for
// every request, and the Bun service for a tool's call. Caddy makes the same ones of its own config.

import { FABRIKA_HOP_HEADERS } from '@fabrika/auth-core'
import { uuidv7 } from '@fabrika/platform'
import {
	CLIENT_ADDRESS_HEADER,
	DELEGATION_HEADER,
	ENDPOINT_HEADER,
	FORWARD_AUTHORIZATION_HEADER,
	PROXY_TOKEN_HEADER,
	REQUEST_ID_HEADER,
	UNTRUSTED_FORWARD_HEADERS,
} from './constants'
import { stripFabrikaCookies } from './handoff'

/**
 * An id for `X-Request-Id`, for a composition that records it and never sees the request it goes out with: the Worker,
 * whose service sends a tool's call itself. Everywhere else the service makes the id and its allow carries it.
 */
export function newRequestId(): string {
	return uuidv7()
}

/** What only the decision may assert to the upstream; each is copied from an allow, the way Caddy's `copy_headers` does. */
const PROXY_ASSERTED_HEADERS = [PROXY_TOKEN_HEADER, REQUEST_ID_HEADER, ENDPOINT_HEADER, DELEGATION_HEADER]

/** Delete every header only the proxy may assert, so nothing downstream can read a caller's version. */
export function stripClientAsserted(headers: Headers): void {
	for (const header of FABRIKA_HOP_HEADERS) headers.delete(header)
	headers.delete(REQUEST_ID_HEADER)
	for (const header of UNTRUSTED_FORWARD_HEADERS) headers.delete(header)
}

export interface UpstreamHop {
	/** The headers of the service's allow (`createVerifyService`). */
	readonly decision: Headers
	/** The client as this composition saw it; `null` where it saw none. */
	readonly clientAddress: string | null
	/** Whether the upstream is an application (`isApplicationEntry`), which never receives the caller's credential. */
	readonly application: boolean
}

/** The headers `request` reaches its upstream with: the client's own, without what it may not assert, and the decision's. */
export function upstreamHeaders(request: Headers, { decision, clientAddress, application }: UpstreamHop): Headers {
	const headers = new Headers(request)
	stripClientAsserted(headers)
	stripFabrikaCookies(headers)
	if (clientAddress !== null && clientAddress !== '') headers.set(CLIENT_ADDRESS_HEADER, clientAddress)
	for (const header of PROXY_ASSERTED_HEADERS) {
		const value = decision.get(header)
		if (value !== null && value !== '') headers.set(header, value)
	}
	// An application never receives the caller's `px_` key (ADR-0022 rule 3): an anonymous endpoint mints no token and
	// loses the header, a credentialed one gets the minted token in its place, and a webhook the decision marked keeps its own.
	const minted = headers.get(PROXY_TOKEN_HEADER)
	if (application && decision.get(FORWARD_AUTHORIZATION_HEADER) !== '1') {
		if (minted === null) headers.delete('Authorization')
		else if (headers.has('Authorization')) headers.set('Authorization', `Bearer ${minted}`)
	}
	return headers
}
