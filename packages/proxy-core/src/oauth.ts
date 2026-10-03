import { type OAuthProtectedResource, oauthProtectedResourceMetadata, type ProxyApp } from '@fabrika/proxy-contract'

/** Metadata 2xx must never be mistaken for forward_auth admission to the application. */
export const OAUTH_METADATA_VERIFY_PATH = '/oauth-metadata'

export interface OAuthMetadataRequest {
	authority: string
	requestUri: string
}

/** Match the public origin and transport-observable escaped path without normalizing the request URI. */
export function findOAuthMetadata(app: ProxyApp, request: OAuthMetadataRequest): OAuthProtectedResource | null {
	const origin = new URL(`${app.scheme}://${request.authority}`).origin
	const pathname = request.requestUri.split('?')[0]
	return app.oauthResources?.find((resource) => {
		const metadata = new URL(resource.resourceMetadata)
		return metadata.origin === origin && metadata.pathname === pathname
	}) ?? null
}

export function oauthMetadataResponse(resource: OAuthProtectedResource, method: string): Response {
	if (method !== 'GET' && method !== 'HEAD') {
		return new Response('method not allowed', { status: 405, headers: { allow: 'GET, HEAD', 'cache-control': 'no-store' } })
	}
	return new Response(method === 'HEAD' ? null : JSON.stringify(oauthProtectedResourceMetadata(resource)), {
		status: 200,
		headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
	})
}
