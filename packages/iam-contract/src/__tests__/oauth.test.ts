import { expect, test } from 'bun:test'
import { type OAuthAuthorizationCoordinates, type OAuthAuthorizationParseResult, parseOAuthAuthorizationAttempt } from '../index'
import {
	type OAuthAuthorizationRequest,
	type OAuthManagedClient,
	type OAuthTokenRequest,
	parseOAuthAuthorizationRequest,
	parseOAuthClientMetadata,
	parseOAuthManagedClient,
	parseOAuthResourceDto,
	parseOAuthRevocationRequest,
	parseOAuthTokenRequest,
	resolveOAuthAuthorizationScopes,
} from '../oauth'

const client: OAuthManagedClient = {
	provider: 'claude',
	clientId: 'https://client.test/metadata.json',
	redirectUris: ['https://client.test/callback'],
}

test('CIMD metadata is bound to the managed client and exact redirect allowlist', () => {
	const managed = parseOAuthManagedClient(client)
	if (managed === null) throw new Error('client rejected')
	const metadata = {
		client_id: client.clientId,
		redirect_uris: client.redirectUris,
		token_endpoint_auth_method: 'none',
		grant_types: ['refresh_token', 'authorization_code'],
		response_types: ['code'],
	}
	expect(parseOAuthClientMetadata(metadata, managed)?.client_id).toBe(client.clientId)
	for (
		const changes of [
			{ client_id: 'https://other.test/metadata.json' },
			{ redirect_uris: ['https://client.test/callback/extra'] },
			{ redirect_uris: ['https://client.test/callback', 'https://attacker.test/callback'] },
			{ token_endpoint_auth_method: 'client_secret_post' },
			{ grant_types: ['client_credentials', 'authorization_code'] },
			{ response_types: ['token'] },
		]
	) expect(parseOAuthClientMetadata({ ...metadata, ...changes }, managed)).toBeNull()
	expect(parseOAuthManagedClient({ ...client, provider: 'unmanaged' })).toBeNull()
})

test('authorization requires resource and S256 PKCE; supplied optional fields are preserved', () => {
	const input: OAuthAuthorizationRequest = {
		response_type: 'code',
		client_id: client.clientId,
		redirect_uri: 'https://client.test/callback',
		resource: 'https://builder.test/mcp',
		scope: 'builder.read',
		state: 'nonce',
		code_challenge: 'a'.repeat(43),
		code_challenge_method: 'S256',
	}
	expect(parseOAuthAuthorizationRequest(input)).toEqual(input)
	for (
		const changes of [
			{ resource: undefined },
			{ state: 1 },
			{ state: 's'.repeat(2049) },
			{ code_challenge_method: 'plain' },
			{ code_challenge: 'a'.repeat(42) },
			{ redirect_uri: 'https://client.test/callback#fragment' },
			{ scope: 'builder.read builder.read' },
			{ response_type: 'token' },
		]
	) expect(parseOAuthAuthorizationRequest({ ...input, ...changes })).toBeNull()
	const { state: _state, scope: _scope, ...minimal } = input
	expect(parseOAuthAuthorizationRequest(minimal)).toEqual(minimal)
	for (const state of ['', '  byte-exact state  ', 'opaque\tstate']) expect(parseOAuthAuthorizationRequest({ ...minimal, state })?.state).toBe(state)
})

const authorizationCoordinates: OAuthAuthorizationCoordinates = {
	response_type: 'code',
	client_id: client.clientId,
	redirect_uri: client.redirectUris[0] ?? '',
	resource: 'https://builder.test/mcp',
	code_challenge: 'a'.repeat(43),
	code_challenge_method: 'S256',
}

test('authorization attempt exports preserve malformed scope text and separate scope-free coordinates', () => {
	for (const scope of ['', 'builder.read builder.read', 'builder.read\tbuilder.write', ' builder.read', 'builder.read ']) {
		const coordinates = { ...authorizationCoordinates, state: '  opaque\tstate  ' }
		const result: OAuthAuthorizationParseResult = parseOAuthAuthorizationAttempt({ ...coordinates, scope })
		expect(result).toEqual({ kind: 'invalid_scope', coordinates, rawScope: scope })
		if (result.kind !== 'invalid_scope') throw new Error('expected malformed string scope')
		expect(Object.hasOwn(result.coordinates, 'scope')).toBe(false)
		expect(parseOAuthAuthorizationRequest({ ...coordinates, scope })).toBeNull()
	}
})

test('authorization attempts validate all non-scope fields before classifying a malformed string scope', () => {
	for (
		const changes of [
			{ response_type: 'token' },
			{ response_type: undefined },
			{ client_id: 'not-a-uri' },
			{ redirect_uri: 'https://client.test/callback#fragment' },
			{ resource: undefined },
			{ code_challenge_method: 'plain' },
			{ code_challenge_method: undefined },
			{ code_challenge: 'a'.repeat(42) },
			{ code_challenge: undefined },
			{ state: 1 },
			{ state: null },
			{ state: 's'.repeat(2049) },
		]
	) {
		const input = { ...authorizationCoordinates, scope: '', ...changes }
		expect(parseOAuthAuthorizationAttempt(input)).toEqual({ kind: 'invalid_request' })
		expect(parseOAuthAuthorizationRequest(input)).toBeNull()
	}
	for (const scope of [null, 1, false, [], {}]) {
		const input = { ...authorizationCoordinates, scope }
		expect(parseOAuthAuthorizationAttempt(input)).toEqual({ kind: 'invalid_request' })
		expect(parseOAuthAuthorizationRequest(input)).toBeNull()
	}
})

test('valid authorization attempts leave unknown and omitted scopes to IAM and preserve optional state exactly', () => {
	expect(parseOAuthAuthorizationAttempt(authorizationCoordinates)).toEqual({ kind: 'valid', request: authorizationCoordinates })
	for (const state of ['', '  byte-exact state  ', 'opaque\tstate', 's'.repeat(2048)]) {
		for (const scope of [undefined, 'unknown', 'builder.read builder.write']) {
			const request: OAuthAuthorizationRequest = { ...authorizationCoordinates, state }
			if (scope !== undefined) request.scope = scope
			expect(parseOAuthAuthorizationAttempt(request)).toEqual({ kind: 'valid', request })
			expect(parseOAuthAuthorizationRequest(request)).toEqual(request)
		}
	}
})

test('code exchange and refresh always carry an explicit resource and public CIMD client', () => {
	const base = { client_id: client.clientId, resource: 'https://builder.test/mcp' }
	const code: OAuthTokenRequest = {
		...base,
		grant_type: 'authorization_code',
		code: 'code',
		redirect_uri: 'https://client.test/callback',
		code_verifier: 'a'.repeat(43),
	}
	const refresh: OAuthTokenRequest = { ...base, grant_type: 'refresh_token', refresh_token: 'refresh' }
	expect(parseOAuthTokenRequest(code)).toEqual(code)
	expect(parseOAuthTokenRequest(refresh)).toEqual(refresh)
	expect(parseOAuthTokenRequest({ ...refresh, resource: undefined })).toBeNull()
	expect(parseOAuthTokenRequest({ ...code, code_verifier: 'short' })).toBeNull()
	expect(parseOAuthTokenRequest({ ...base, grant_type: 'client_credentials' })).toBeNull()
	expect(parseOAuthRevocationRequest({ client_id: client.clientId, token: 'refresh', token_type_hint: 'refresh_token' })).not.toBeNull()
	expect(parseOAuthRevocationRequest({ client_id: client.clientId, token: 'refresh', token_type_hint: 'session' }))
		.toEqual({ client_id: client.clientId, token: 'refresh' })
	expect(parseOAuthRevocationRequest({ client_id: client.clientId, token: 'refresh', token_type_hint: 1 })).toBeNull()
	expect(parseOAuthRevocationRequest({ client_id: client.clientId, token: 'refresh', token_type_hint: 'x'.repeat(201) })).toBeNull()
})

test('CIMD omitted grant and response types use RFC defaults without synthesizing refresh support', () => {
	const managed = parseOAuthManagedClient(client)
	if (managed === null) throw new Error('client rejected')
	const base = { client_id: client.clientId, redirect_uris: client.redirectUris, token_endpoint_auth_method: 'none' }
	expect(parseOAuthClientMetadata(base, managed)?.grant_types).toEqual(['authorization_code'])
	expect(parseOAuthClientMetadata(base, managed)?.response_types).toEqual(['code'])
	expect(parseOAuthClientMetadata({ ...base, grant_types: ['authorization_code'] }, managed)?.grant_types).toEqual(['authorization_code'])
	expect(parseOAuthClientMetadata({ ...base, grant_types: ['refresh_token', 'authorization_code'] }, managed)?.grant_types)
		.toEqual(['refresh_token', 'authorization_code'])
	for (
		const changes of [{ grant_types: null }, { response_types: null }, { grant_types: ['authorization_code', 'authorization_code'] }, {
			client_secret: 'secret',
		}]
	) {
		expect(parseOAuthClientMetadata({ ...base, ...changes }, managed)).toBeNull()
	}
})

test('managed CIMD and redirect allowlists retain exact original text including explicit default ports', () => {
	const registration = { ...client, clientId: 'https://client.test:443/metadata.json', redirectUris: ['https://client.test:443/callback'] }
	const managed = parseOAuthManagedClient(registration)
	if (managed === null) throw new Error('client rejected')
	expect(managed).toEqual(registration)
	const metadata = { client_id: registration.clientId, redirect_uris: registration.redirectUris, token_endpoint_auth_method: 'none' }
	expect(parseOAuthClientMetadata(metadata, managed)?.client_id).toBe(registration.clientId)
	expect(parseOAuthClientMetadata({ ...metadata, client_id: client.clientId }, managed)).toBeNull()
	expect(parseOAuthClientMetadata({ ...metadata, redirect_uris: ['https://client.test/callback'] }, managed)).toBeNull()
})

test('omitted scopes resolve only to configured defaults and config carries explicit paired downstream ceilings', () => {
	const config = {
		app: 'builder',
		resource: 'https://builder.test/mcp',
		defaultScopes: ['builder.read'],
		scopeGrants: [
			{ scope: 'builder.read', permissions: [{ action: 'project.read', scope: { type: 'project', value: 'p1' } }] },
			{
				scope: 'builder.deploy',
				permissions: [{ action: 'project.read', scope: { type: 'project', value: 'p1' } }],
				downstream: [{
					app: 'control',
					resource: 'https://control.test/builder',
					permissions: [{ action: 'builder.deploy', scope: { type: 'app', value: 'A' } }],
					targets: [{ action: 'builder.deploy', target: { appId: 'A', env: 'stage' } }],
				}],
			},
		],
	}
	const resource = parseOAuthResourceDto(config)
	if (resource === null) throw new Error('resource rejected')
	expect(resource.scopeGrants[1]?.downstream?.[0]?.targets).toEqual(config.scopeGrants[1]?.downstream?.[0]?.targets)
	expect(resolveOAuthAuthorizationScopes(undefined, resource)).toEqual(['builder.read'])
	expect(resolveOAuthAuthorizationScopes(undefined, { ...resource, defaultScopes: undefined })).toBeNull()
	expect(resolveOAuthAuthorizationScopes(undefined, { ...resource, defaultScopes: [] })).toBeNull()
	expect(resolveOAuthAuthorizationScopes('missing', resource)).toBeNull()
	expect(parseOAuthResourceDto({ ...config, defaultScopes: ['missing'] })).toBeNull()
	expect(
		parseOAuthResourceDto({
			...config,
			scopeGrants: [{
				...config.scopeGrants[1],
				downstream: [{ app: 'control', resource: 'https://control.test/builder', permissions: [], targets: [] }],
			}],
		}),
	).toBeNull()
})
