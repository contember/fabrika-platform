import { isOAuthResourceUri, parseOAuthScopes } from '@fabrika/auth-core'
import { prop } from './json'

/** Configuration, not caller-supplied URLs. Resource and metadata stay on the protected app origin. */
export interface OAuthProtectedResource {
	resource: string
	resourceMetadata: string
	authorizationServers: string[]
	scopesSupported: string[]
}

/** RFC 9728 metadata response; metadata publication does not admit requests to the resource. */
export interface OAuthProtectedResourceMetadata {
	resource: string
	authorization_servers: string[]
	scopes_supported: string[]
	bearer_methods_supported: ['header']
}

/** RFC 6750 challenge parameters with RFC 9728 resource metadata discovery. */
export interface OAuthBearerChallenge {
	resource_metadata: string
	error?: 'invalid_token' | 'insufficient_scope'
	scope?: string
}

export function parseOAuthProtectedResource(value: unknown): OAuthProtectedResource | null {
	const resource = prop(value, 'resource')
	const resourceMetadata = prop(value, 'resourceMetadata')
	const rawServers = prop(value, 'authorizationServers')
	const scopesSupported = parseOAuthScopes(prop(value, 'scopesSupported'))
	if (
		!isOAuthResourceUri(resource) || !isOAuthResourceUri(resourceMetadata) || scopesSupported === null
		|| !Array.isArray(rawServers) || rawServers.length !== 1
	) return null
	const resourceUrl = new URL(resource)
	const metadataUrl = new URL(resourceMetadata)
	if (
		resourceUrl.origin !== metadataUrl.origin
		|| !(metadataUrl.pathname === '/.well-known/oauth-protected-resource' || metadataUrl.pathname.startsWith('/.well-known/oauth-protected-resource/'))
	) return null
	const authorizationServers: string[] = []
	for (const server of rawServers) {
		if (typeof server !== 'string' || !isOAuthResourceUri(`${server}/`) || new URL(server).origin !== server) return null
		authorizationServers.push(server)
	}
	return { resource, resourceMetadata, authorizationServers, scopesSupported }
}

export function oauthProtectedResourceMetadata(config: OAuthProtectedResource): OAuthProtectedResourceMetadata {
	if (parseOAuthProtectedResource(config) === null) throw new Error('Invalid OAuth protected resource config')
	return {
		resource: config.resource,
		authorization_servers: [...config.authorizationServers],
		scopes_supported: [...config.scopesSupported],
		bearer_methods_supported: ['header'],
	}
}

export function parseOAuthBearerChallenge(value: unknown): OAuthBearerChallenge | null {
	const resourceMetadata = prop(value, 'resource_metadata')
	const error = prop(value, 'error')
	const scope = prop(value, 'scope')
	if (!isOAuthResourceUri(resourceMetadata) || (error !== undefined && error !== 'invalid_token' && error !== 'insufficient_scope')) return null
	if (scope !== undefined && (typeof scope !== 'string' || parseOAuthScopes(scope.split(' ')) === null)) return null
	if (error === 'insufficient_scope' && scope === undefined) return null
	const challenge: OAuthBearerChallenge = { resource_metadata: resourceMetadata }
	if (error !== undefined) challenge.error = error
	if (typeof scope === 'string') challenge.scope = scope
	return challenge
}

export function formatOAuthBearerChallenge(value: OAuthBearerChallenge): string {
	const challenge = parseOAuthBearerChallenge(value)
	if (challenge === null) throw new Error('Invalid OAuth bearer challenge')
	const parameters = [`resource_metadata=${JSON.stringify(challenge.resource_metadata)}`]
	if (challenge.error !== undefined) parameters.push(`error=${JSON.stringify(challenge.error)}`)
	if (challenge.scope !== undefined) parameters.push(`scope=${JSON.stringify(challenge.scope)}`)
	return `Bearer ${parameters.join(', ')}`
}
