import { expect, test } from 'bun:test'
import {
	encodeProxyManifestJson,
	formatOAuthBearerChallenge,
	oauthProtectedResourceMetadata,
	parseOAuthBearerChallenge,
	parseProxyManifest,
	parseProxyManifestJson,
} from '..'
import type { OAuthProtectedResource } from '..'

const config = {
	resource: 'https://builder.test/mcp',
	resourceMetadata: 'https://builder.test/.well-known/oauth-protected-resource/mcp',
	authorizationServers: ['https://iam.test'],
	scopesSupported: ['builder.read', 'builder.write'],
}
function manifest(
	resourceConfig: unknown = config,
	rule: unknown = { path: '/mcp', kind: 'oauth', resource: config.resource, scopes: ['builder.read'] },
) {
	return { apps: [{ id: 'builder', hosts: ['builder.test'], upstream: 'builder:3000', oauthResources: [resourceConfig], gates: { rules: [rule] } }] }
}

const localConfig = {
	...config,
	resource: 'http://builder.fabrika.localhost:18080/mcp',
	resourceMetadata: 'http://builder.fabrika.localhost:18080/.well-known/oauth-protected-resource/mcp',
}

function localManifest(resourceConfig: OAuthProtectedResource = localConfig, hosts = ['builder.fabrika.localhost']) {
	return {
		apps: [{
			id: 'builder',
			hosts,
			upstream: 'builder:3000',
			scheme: 'http',
			oauthResources: [resourceConfig],
			gates: { rules: [{ path: '/mcp', kind: 'oauth', resource: resourceConfig.resource, scopes: ['builder.read'] }] },
		}],
	}
}

test('local OAuth resource ports survive manifest and discovery round-trips byte-for-byte', () => {
	const parsed = parseProxyManifest(localManifest())
	if (parsed === null) throw new Error('local OAuth manifest rejected')
	expect(parsed.apps[0]?.hosts).toEqual(['builder.fabrika.localhost'])
	expect(parsed.apps[0]?.oauthResources).toEqual([localConfig])
	expect(parsed.apps[0]?.gates.rules[0]).toEqual({ path: '/mcp', kind: 'oauth', resource: localConfig.resource, scopes: ['builder.read'] })
	expect(parseProxyManifestJson(encodeProxyManifestJson(parsed))).toEqual(parsed)
	expect(oauthProtectedResourceMetadata(localConfig).resource).toBe(localConfig.resource)
	expect(formatOAuthBearerChallenge({ resource_metadata: localConfig.resourceMetadata }))
		.toBe(`Bearer resource_metadata="${localConfig.resourceMetadata}"`)
})

test('a resource port never permits another hostname or a port-bearing manifest host', () => {
	expect(parseProxyManifest(localManifest({
		...localConfig,
		resource: 'http://other.fabrika.localhost:18080/mcp',
		resourceMetadata: 'http://other.fabrika.localhost:18080/.well-known/oauth-protected-resource/mcp',
	}))).toBeNull()
	expect(parseProxyManifest(localManifest(localConfig, ['builder.fabrika.localhost:18080']))).toBeNull()
})

test('resource metadata must retain the resource origin port', () => {
	for (
		const resourceMetadata of [
			'http://builder.fabrika.localhost:18081/.well-known/oauth-protected-resource/mcp',
			'http://builder.fabrika.localhost/.well-known/oauth-protected-resource/mcp',
		]
	) expect(parseProxyManifest(localManifest({ ...localConfig, resourceMetadata }))).toBeNull()
})

test('OAuth manifest links every gate to one same-origin resource with supported scopes', () => {
	expect(parseProxyManifest(manifest())?.apps[0]?.oauthResources).toEqual([config])
	expect(oauthProtectedResourceMetadata(config)).toEqual({
		resource: config.resource,
		authorization_servers: ['https://iam.test'],
		scopes_supported: config.scopesSupported,
		bearer_methods_supported: ['header'],
	})
})

test('resource misconfiguration rejects the entire manifest', () => {
	for (
		const changes of [
			{ resource: 'https://other.test/mcp' },
			{ resourceMetadata: 'https://other.test/.well-known/oauth-protected-resource' },
			{ resourceMetadata: 'https://builder.test/not-discovery' },
			{ authorizationServers: [] },
			{ authorizationServers: ['http://iam.test'] },
			{ authorizationServers: ['https://iam.test/path'] },
			{ scopesSupported: ['bad scope'] },
			{ scopesSupported: null },
		]
	) expect(parseProxyManifest(manifest({ ...config, ...changes }))).toBeNull()
	for (
		const rule of [
			{ path: '/mcp', kind: 'oauth', resource: config.resource, scopes: ['missing'] },
			{ path: '/mcp', kind: 'oauth', resource: 'https://builder.test/other', scopes: ['builder.read'] },
			{ path: '/mcp', kind: 'oauth', resource: config.resource, scopes: ['builder.read'], credential: { in: 'query', name: 'token' } },
			{ path: '/mcp', kind: 'human', resource: config.resource },
		]
	) expect(parseProxyManifest(manifest(config, rule))).toBeNull()
	expect(
		parseProxyManifest({
			apps: [{ id: 'builder', hosts: ['builder.test'], upstream: 'builder:3000', scheme: false, oauthResources: [config], gates: { rules: [] } }],
		}),
	)
		.toBeNull()
	expect(parseProxyManifest({
		apps: [{
			id: 'builder',
			hosts: ['builder.test'],
			upstream: 'builder:3000',
			gates: {
				rules: [
					{ path: '/mcp', kind: 'oauth', resource: config.resource, scopes: ['builder.read'] },
				],
			},
		}],
	})).toBeNull()
})

test('standard discovery challenge is safe to emit as a header and has explicit scope errors', () => {
	expect(formatOAuthBearerChallenge({ resource_metadata: config.resourceMetadata })).toBe(`Bearer resource_metadata="${config.resourceMetadata}"`)
	expect(formatOAuthBearerChallenge({ resource_metadata: config.resourceMetadata, error: 'insufficient_scope', scope: 'builder.write' }))
		.toBe(`Bearer resource_metadata="${config.resourceMetadata}", error="insufficient_scope", scope="builder.write"`)
	for (
		const value of [
			{ resource_metadata: config.resourceMetadata, error: 'insufficient_scope' },
			{ resource_metadata: config.resourceMetadata, scope: 'read\r\nX-Fake: yes' },
			{ resource_metadata: `${config.resourceMetadata}#fragment` },
			{ resource_metadata: config.resourceMetadata, error: 'unexpected' },
		]
	) expect(parseOAuthBearerChallenge(value)).toBeNull()
})
