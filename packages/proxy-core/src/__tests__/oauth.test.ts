import { HANDOFF_COOKIE_PREFIX, SESSION_COOKIE } from '@fabrika/auth-core'
import { formatOAuthBearerChallenge, type OAuthBearerChallenge } from '@fabrika/proxy-contract'
import { describe, expect, test } from 'bun:test'
import { PROXY_GATE_HEADER } from '../constants'
import { OAUTH_METADATA_VERIFY_PATH } from '../oauth'
import { createVerifyService } from '../service'
import {
	APP,
	FakeIam,
	foreignPrivateKey,
	HOST,
	ISSUER,
	LOCAL_OAUTH_RESOURCE,
	manifestWith,
	METADATA_RESOURCES,
	MIXED_GATES,
	OAUTH_GATES,
	OAUTH_RESOURCE,
	RESOURCE,
	RESOURCE_METADATA,
	type ResourceSignOptions,
	signResourceToken,
	signUserToken,
	verifyRequest,
} from './helpers'

function service(iam = new FakeIam()) {
	return createVerifyService({ manifest: manifestWith(OAUTH_GATES, { oauthResources: [OAUTH_RESOURCE] }), iam, issuer: ISSUER })
}

function expectOAuthChallenge(response: Response, status: number, parameters: Omit<OAuthBearerChallenge, 'resource_metadata'> = {}) {
	expect(response.status).toBe(status)
	expect(response.headers.get('WWW-Authenticate')).toBe(formatOAuthBearerChallenge({ resource_metadata: RESOURCE_METADATA, ...parameters }))
	expect(response.headers.get('location')).toBeNull()
	expect(response.headers.get('set-cookie')).toBeNull()
	expect(response.headers.get('X-Fabrika-Token')).toBeNull()
	expect(response.headers.get(PROXY_GATE_HEADER)).toBeNull()
}

describe('OAuth resource gate', () => {
	test('header bearer verifies locally and injects the same resource-bound token', async () => {
		const iam = new FakeIam()
		const token = await signResourceToken()
		const response = await service(iam)(verifyRequest({ path: '/mcp', bearer: token }))
		expect(response.status).toBe(204)
		expect(response.headers.get('X-Fabrika-Token')).toBe(token)
		expect(response.headers.get(PROXY_GATE_HEADER)).toBe('oauth')
		expect(iam.jwksCalls).toBe(1)
		expect(iam.mintTokenCalls + iam.mintFromKeyCalls).toBe(0)
	})

	test('OAuth paths use the canonical case-sensitive matcher with wildcards crossing slashes', async () => {
		const verify = createVerifyService({
			manifest: manifestWith({ rules: [{ kind: 'oauth', path: '/MCP/*/x', resource: RESOURCE, scopes: ['mcp:read'] }] }, {
				oauthResources: [OAUTH_RESOURCE],
			}),
			iam: new FakeIam(),
			issuer: ISSUER,
		})
		const bearer = await signResourceToken()
		expect((await verify(verifyRequest({ path: '/MCP/a/b/x', bearer }))).status).toBe(204)
		const unmatched = await verify(verifyRequest({ path: '/mcp/a/b/x', bearer }))
		expect(unmatched.status).toBe(403)
		expect(unmatched.headers.get('WWW-Authenticate')).toBeNull()
	})

	test('missing header challenges even with cookies, query keys, Origin or later native/public rules', async () => {
		const iam = new FakeIam()
		const verify = createVerifyService({
			manifest: manifestWith({ rules: [...OAUTH_GATES.rules, { kind: 'human', path: '/*' }, { kind: 'public', path: '/*' }] }, {
				oauthResources: [OAUTH_RESOURCE],
			}),
			iam,
			issuer: ISSUER,
		})
		const response = await verify(verifyRequest({
			path: '/mcp?access_token=px_query&resource=https://evil.example/mcp',
			cookie: `${SESSION_COOKIE}=session`,
			headers: { Origin: `https://${HOST}`, 'X-Api-Key': 'px_key', 'Sec-Fetch-Mode': 'navigate' },
		}))
		expectOAuthChallenge(response, 401)
		expect(iam.mintTokenCalls + iam.mintFromKeyCalls + iam.jwksCalls).toBe(0)
	})

	test('opaque keys and malformed authorization never exchange through native IAM', async () => {
		const iam = new FakeIam()
		const verify = service(iam)
		for (const authorization of ['Bearer px_key', 'Basic value', 'Bearer', 'Bearer a.b.c extra', 'Bearer first, Bearer second']) {
			expectOAuthChallenge(await verify(verifyRequest({ headers: { Authorization: authorization } })), 401, { error: 'invalid_token' })
		}
		expect(iam.mintFromKeyCalls + iam.mintTokenCalls + iam.jwksCalls).toBe(0)
	})

	test('signed native and legacy tokens are unsupported on an OAuth resource', async () => {
		const verify = service()
		for (
			const bearer of [
				await signUserToken(),
				await signResourceToken({ authentication: { kind: 'session', sessionId: 'session' } }),
				await signResourceToken({ authentication: { kind: 'legacy' } }),
				await signResourceToken({ authentication: { kind: 'credential', credentialId: 'key' } }),
			]
		) {
			expectOAuthChallenge(await verify(verifyRequest({ bearer })), 401, { error: 'invalid_token' })
		}
	})

	const invalid: Record<string, ResourceSignOptions> = {
		'wrong resource': { audience: 'https://other.example.com/mcp' },
		'wrong signed app': { app: 'other-app' },
		'wrong issuer': { issuer: 'https://other-iam.example.com' },
		'wrong signature': { key: foreignPrivateKey },
		'expired token': { ttlSeconds: -1 },
		'service principal with OAuth provenance': { type: 'service' },
		'empty scopes': { scopes: [] },
		'missing resource token typ': { typ: null },
		'wrong resource token typ': { typ: 'JWT' },
		'missing client_id': { clientId: null },
		'mismatched client_id': { clientId: 'https://different.example.com/client.json' },
		'missing standard scope': { scope: null },
		'mismatched standard scope': { scope: 'mcp:write' },
		'missing jti': { tokenId: null },
	}
	for (const [name, options] of Object.entries(invalid)) {
		test(`${name} denies before injection`, async () => {
			expectOAuthChallenge(await service()(verifyRequest({ bearer: await signResourceToken(options) })), 401, { error: 'invalid_token' })
		})
	}

	test('missing required scope returns 403 with required scope, never a login', async () => {
		expectOAuthChallenge(await service()(verifyRequest({ bearer: await signResourceToken({ scopes: ['mcp:write'] }) })), 403, {
			error: 'insufficient_scope',
			scope: 'mcp:read',
		})
	})

	test('OAuth-origin delegation carries scopes and target app/resource binding', async () => {
		const token = await signResourceToken({
			authentication: {
				kind: 'delegation',
				delegationId: 'delegation-1',
				sourceApp: 'source-app',
				source: {
					kind: 'oauth',
					clientId: 'https://client.example.com/metadata.json',
					grantId: 'grant-1',
					scopes: ['mcp:read'],
					downstream: [{
						app: APP,
						resource: RESOURCE,
						permissions: [{ action: 'demo.read', scope: { type: 'object', value: 'one' } }],
						targets: [{ action: 'demo.read', target: { appId: 'delivered-app', env: 'prod' } }],
					}],
				},
				targets: [{ action: 'demo.read', target: { appId: 'delivered-app', env: 'prod' } }],
			},
			permissions: [{ action: 'demo.read', scope: { type: 'object', value: 'one' }, source: 'grant' }],
		})
		expect((await service()(verifyRequest({ bearer: token }))).status).toBe(204)
		expectOAuthChallenge(
			await service()(verifyRequest({
				bearer: await signResourceToken({
					authentication: {
						kind: 'delegation',
						delegationId: 'delegation-2',
						sourceApp: APP,
						source: { kind: 'session', sessionId: 's' },
						targets: [{ action: 'demo.read', target: { appId: 'delivered-app', env: 'prod' } }],
					},
				}),
			})),
			401,
			{ error: 'invalid_token' },
		)
	})

	test('JWKS outage is 503 without authentication challenge', async () => {
		const response = await service(new FakeIam({ jwksUnreachable: true }))(verifyRequest({ bearer: await signResourceToken() }))
		expect(response.status).toBe(503)
		expect(response.headers.get(PROXY_GATE_HEADER)).toBeNull()
		expect(response.headers.get('WWW-Authenticate')).toBeNull()
		expect(response.headers.get('location')).toBeNull()
	})

	test('native-origin delegation requires a signed resource profile and matching delegated scopes', async () => {
		const verify = createVerifyService({
			manifest: manifestWith({ rules: [{ kind: 'oauth', path: '/*', resource: RESOURCE, scopes: ['demo.read'] }] }, {
				oauthResources: [{ ...OAUTH_RESOURCE, scopesSupported: ['demo.read'] }],
			}),
			iam: new FakeIam(),
			issuer: ISSUER,
		})
		const bearer = await signResourceToken({
			authentication: {
				kind: 'delegation',
				delegationId: 'delegation-native',
				sourceApp: 'source-app',
				source: { kind: 'credential', credentialId: 'credential-1' },
				targets: [{ action: 'demo.read', target: { appId: 'delivered-app', env: 'prod' } }],
			},
			permissions: [{ action: 'demo.read', scope: { type: 'object', value: 'one' }, source: 'grant' }],
			type: 'service',
		})
		expect((await verify(verifyRequest({ bearer }))).status).toBe(204)
		expectOAuthChallenge(await service()(verifyRequest({ bearer })), 403, { error: 'insufficient_scope', scope: 'mcp:read' })
	})

	test('metadata is public on only the configured host and exact path, without admission or IAM', async () => {
		const iam = new FakeIam({ unreachable: true })
		const verify = service(iam)
		const endpoint = OAUTH_METADATA_VERIFY_PATH
		const response = await verify(verifyRequest({ endpoint, path: new URL(RESOURCE_METADATA).pathname, bearer: 'invalid' }))
		expect(response.status).toBe(200)
		expect(response.headers.get(PROXY_GATE_HEADER)).toBeNull()
		expect(response.headers.get('X-Fabrika-Token')).toBeNull()
		expect(await response.json()).toEqual({
			resource: RESOURCE,
			authorization_servers: [ISSUER],
			scopes_supported: ['mcp:read', 'mcp:write'],
			bearer_methods_supported: ['header'],
		})
		expect(iam.jwksCalls + iam.mintTokenCalls).toBe(0)
		expect((await verify(verifyRequest({ endpoint, path: new URL(RESOURCE_METADATA).pathname, method: 'POST' }))).status).toBe(405)
		const head = await verify(verifyRequest({ endpoint, path: new URL(RESOURCE_METADATA).pathname, method: 'HEAD' }))
		expect(head.status).toBe(200)
		expect(await head.text()).toBe('')
		expectOAuthChallenge(await verify(verifyRequest({ path: '/.well-known/oauth-protected-resource/unknown' })), 401)
		expect((await verify(verifyRequest({ endpoint, path: new URL(RESOURCE_METADATA).pathname, host: 'evil.example.com' }))).status).toBe(403)
		expect((await verify(verifyRequest({ endpoint, path: '/.well-known/oauth-protected-resource/unknown' }))).status).toBe(404)
		expectOAuthChallenge(await verify(verifyRequest({ path: new URL(RESOURCE_METADATA).pathname })), 401)
	})

	test('the response gate records the actual ordered decision, ignoring caller markers', async () => {
		const token = await signUserToken()
		const resourceToken = await signResourceToken()
		const expiresAt = Math.floor(Date.now() / 1000) + 300
		const iam = new FakeIam({
			mintFromKey: { ok: true, token, expiresAt },
			mintToken: { ok: true, token, expiresAt },
			exchangeAuthCode: { ok: true, session: 'app-session', returnUrl: `https://${HOST}/human`, expiresAt },
		})
		const verify = createVerifyService({ manifest: manifestWith(MIXED_GATES, { oauthResources: [OAUTH_RESOURCE] }), iam, issuer: ISSUER })
		for (const path of ['/public', '/overlap-public', '/fallback']) {
			const response = await verify(verifyRequest({ path, headers: { [PROXY_GATE_HEADER]: 'oauth', Authorization: 'Basic app-key' } }))
			expect(response.status).toBe(204)
			expect(response.headers.get(PROXY_GATE_HEADER)).toBe('public')
			expect(response.headers.get('X-Fabrika-Token')).toBeNull()
		}
		for (const path of ['/service', '/overlap-service', '/fallback']) {
			const response = await verify(verifyRequest({ path, bearer: 'px_native', headers: { [PROXY_GATE_HEADER]: 'oauth' } }))
			expect(response.status).toBe(204)
			expect(response.headers.get(PROXY_GATE_HEADER)).toBe('service')
			expect(response.headers.get('X-Fabrika-Token')).toBe(token)
		}
		for (const path of ['/human', '/overlap-human']) {
			const response = await verify(verifyRequest({ path, cookie: `${SESSION_COOKIE}=session`, headers: { [PROXY_GATE_HEADER]: 'oauth' } }))
			expect(response.status).toBe(204)
			expect(response.headers.get(PROXY_GATE_HEADER)).toBe('human')
			expect(response.headers.get('X-Fabrika-Token')).toBe(token)
		}
		const oauth = await verify(verifyRequest({ path: '/oauth', bearer: resourceToken, headers: { [PROXY_GATE_HEADER]: 'public' } }))
		expect(oauth.status).toBe(204)
		expect(oauth.headers.get(PROXY_GATE_HEADER)).toBe('oauth')
		expect(oauth.headers.get('X-Fabrika-Token')).toBe(resourceToken)
		for (const path of ['/human', '/__fabrika/auth/callback']) {
			const response = await verify(verifyRequest({ path, headers: { [PROXY_GATE_HEADER]: 'oauth' } }))
			expect(response.status).toBeGreaterThanOrEqual(300)
			expect(response.headers.get(PROXY_GATE_HEADER)).toBeNull()
		}
		const state = 'state-state-state1'
		const callback = await verify(verifyRequest({
			path: `/__fabrika/auth/callback?code=code&state=${state}`,
			cookie: `${HANDOFF_COOKIE_PREFIX}${state}=browser-held-verifier`,
		}))
		expect(callback.status).toBe(302)
		expect(callback.headers.get(PROXY_GATE_HEADER)).toBeNull()
		expect((await verify(new Request('http://127.0.0.1:9000/healthz'))).headers.get(PROXY_GATE_HEADER)).toBeNull()
	})

	test('metadata matches public origins including default and custom ports, not forwarded transport schemes', async () => {
		const iam = new FakeIam({ unreachable: true })
		const verify = createVerifyService({ manifest: manifestWith(OAUTH_GATES, { oauthResources: METADATA_RESOURCES }), iam, issuer: ISSUER })
		const path = new URL(RESOURCE_METADATA).pathname
		for (const host of [HOST, `${HOST}:443`, `${HOST}:00443`, HOST.toUpperCase(), `${HOST}:8443`, `${HOST}:08443`, `${HOST}:9443`]) {
			const response = await verify(verifyRequest({ endpoint: OAUTH_METADATA_VERIFY_PATH, host, path: `${path}?query=1`, proto: 'http' }))
			expect(response.status).toBe(200)
			const port = new URL(`https://${host}`).port
			expect(await response.json()).toHaveProperty('resource', `https://${HOST}${port === '' ? '' : `:${port}`}/mcp`)
			expect(response.headers.get(PROXY_GATE_HEADER)).toBeNull()
			expect(response.headers.get('X-Fabrika-Token')).toBeNull()
		}
		for (const host of [`${HOST}:80`, `${HOST}:10443`]) {
			expect((await verify(verifyRequest({ endpoint: OAUTH_METADATA_VERIFY_PATH, host, path }))).status).toBe(404)
			expectOAuthChallenge(await verify(verifyRequest({ host, path })), 401)
		}
		const local = createVerifyService({
			manifest: manifestWith({ rules: [{ kind: 'oauth', path: '/*', resource: LOCAL_OAUTH_RESOURCE.resource, scopes: ['mcp:read'] }] }, {
				hosts: ['app.fabrika.localhost'],
				scheme: 'http',
				oauthResources: [LOCAL_OAUTH_RESOURCE],
			}),
			iam,
			issuer: ISSUER,
		})
		for (const host of ['app.fabrika.localhost', 'APP.FABRIKA.LOCALHOST:80', 'app.fabrika.localhost:00080']) {
			expect((await local(verifyRequest({ endpoint: OAUTH_METADATA_VERIFY_PATH, host, path }))).status).toBe(200)
		}
		expect(iam.jwksCalls + iam.mintTokenCalls + iam.mintFromKeyCalls).toBe(0)
	})

	test('metadata compares escaped URI text exactly; verify never admits metadata implicitly', async () => {
		const verify = createVerifyService({
			manifest: manifestWith(OAUTH_GATES, { oauthResources: METADATA_RESOURCES }),
			iam: new FakeIam(),
			issuer: ISSUER,
		})
		const path = new URL(RESOURCE_METADATA).pathname
		for (
			const variant of [
				path.toUpperCase(),
				path.replace('mcp', '%6dcp'),
				path.replace('mcp', '%6Dcp'),
				path.replace('/mcp', '%2Fmcp'),
				path.replace('/mcp', '//mcp'),
				`${path}/`,
				`${path}/.`,
				`${path}/%2e`,
				path.replace('/mcp', '/nested/../mcp'),
				path.replace('/mcp', '/nested/%2e%2e/mcp'),
				'/.well-known/oauth-protected-resource/unknown',
				'/.well-known/oauth-protected-resource/escaped',
			]
		) {
			expect((await verify(verifyRequest({ endpoint: OAUTH_METADATA_VERIFY_PATH, path: variant }))).status).toBe(404)
			expectOAuthChallenge(await verify(verifyRequest({ path: variant })), 401)
		}
		const escaped = '/.well-known/oauth-protected-resource/%65scaped'
		const response = await verify(verifyRequest({ endpoint: OAUTH_METADATA_VERIFY_PATH, path: escaped }))
		expect(response.status).toBe(200)
		expect(await response.json()).toHaveProperty('resource', `https://${HOST}/escaped`)
		expectOAuthChallenge(await verify(verifyRequest({ path: escaped })), 401)
		expectOAuthChallenge(await verify(verifyRequest({ path })), 401)
	})

	test('constructing the public URL preserves HTTPS port 80 before login and callback processing', async () => {
		const verify = createVerifyService({ manifest: manifestWith({ rules: [{ kind: 'human', path: '/*' }] }), iam: new FakeIam(), issuer: ISSUER })
		const response = await verify(verifyRequest({ host: `${HOST}:80`, path: '/review?tab=one', proto: 'http' }))
		expect(response.status).toBe(302)
		expect(response.headers.get(PROXY_GATE_HEADER)).toBeNull()
		const location = response.headers.get('location')
		if (location === null) throw new Error('missing login redirect')
		expect(new URL(location).searchParams.get('redirect')).toBe(`https://${HOST}:80/review?tab=one`)
	})
})
