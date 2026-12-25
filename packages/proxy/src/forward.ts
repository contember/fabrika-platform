import { PROXY_SECRET_HEADER, proxySecretVariable } from '@fabrika/auth-core'
import { FORWARDED_HOST_HEADER, FORWARDED_PROTO_HEADER, type ForwardToUpstream, MCP_SERVICE_LIMITS } from '@fabrika/proxy-core'

/** Past the longest answer the service waits for, so Bun never closes the connection under a running tool. */
export const TOOL_IDLE_SECONDS = MCP_SERVICE_LIMITS.answerMs / 1000 + 10

/**
 * Dials an application with a tool's call, which Caddy's own hop to it never carries (ADR-0109). What that hop sets, this
 * one sets: the proxy secret from the same variable, the entry's `upstreamHost`, and the forwarding headers.
 */
export function createForwarder(source: Record<string, string | undefined>): ForwardToUpstream {
	return (app, request, hop) => {
		const url = new URL(request.url)
		const headers = new Headers(request.headers)
		headers.set('Host', app.upstreamHost ?? url.host)
		headers.set(PROXY_SECRET_HEADER, source[proxySecretVariable(app.id)] ?? '')
		headers.set(FORWARDED_HOST_HEADER, url.host)
		headers.set(FORWARDED_PROTO_HEADER, url.protocol === 'http:' ? 'http' : 'https')
		// Caddy drops a client's own before any hop and writes the address it was dialed from: a balancer's, where there is one.
		const peer = hop.headers.get('X-Forwarded-For')
		// The Box router refuses it on a `project` port, which is where an `upstreamHost` leads.
		if (peer !== null && app.upstreamHost === undefined) headers.set('X-Forwarded-For', peer)
		return fetch(`http://${app.upstream}${url.pathname}${url.search}`, {
			method: request.method,
			headers,
			body: request.body,
			redirect: 'manual',
			signal: request.signal,
		})
	}
}
