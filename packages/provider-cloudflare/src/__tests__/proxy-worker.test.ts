import type { AppGates } from '@fabrika/auth'
import { encodeProxyManifestJson } from '@fabrika/proxy-contract'
import { PROXY_GATE_HEADER } from '@fabrika/proxy-core'
import { describe, expect, test } from 'bun:test'
import { Worker } from 'oblaka-iac'
import {
	APP,
	FakeIam,
	HOST,
	ISSUER,
	LOCAL_OAUTH_RESOURCE,
	METADATA_RESOURCES,
	MIXED_GATES,
	OAUTH_GATES,
	OAUTH_RESOURCE,
	RESOURCE,
	RESOURCE_METADATA,
	signResourceToken,
	signUserToken,
} from '../../../proxy-core/src/__tests__/helpers'
import { createCloudflareProxyWorker } from '../proxy'
import { type CloudflareProxyEnv, createCloudflareProxyHandler } from '../proxy-worker'

const environment = (
	gates: AppGates,
	upstream: CloudflareProxyEnv['APP'] = { fetch: () => Promise.resolve(new Response('upstream')) },
): CloudflareProxyEnv => ({
	IAM: new FakeIam(),
	FABRIKA_IAM_ISSUER: ISSUER,
	FABRIKA_PROXY_MANIFEST_JSON: encodeProxyManifestJson({
		apps: [{ id: APP, hosts: [HOST], upstream: 'APP', scheme: 'https', gates }],
	}),
	APP: upstream,
})

describe('Cloudflare proxy Worker', () => {
	test('serves registered resource metadata before protected admission and without calling the app', async () => {
		let calls = 0
		const iam = new FakeIam({ jwksUnreachable: true })
		const env: CloudflareProxyEnv = {
			IAM: iam,
			FABRIKA_IAM_ISSUER: ISSUER,
			FABRIKA_PROXY_MANIFEST_JSON: encodeProxyManifestJson({
				apps: [{ id: APP, hosts: [HOST], upstream: 'APP', scheme: 'https', gates: OAUTH_GATES, oauthResources: [OAUTH_RESOURCE] }],
			}),
			APP: {
				fetch: () => {
					calls++
					return Promise.resolve(new Response('upstream'))
				},
			},
		}
		const handler = createCloudflareProxyHandler(env)
		const metadata = await handler(new Request(RESOURCE_METADATA, { headers: { 'X-Forwarded-Host': 'evil.example.com' } }))
		expect(metadata.status).toBe(200)
		expect(metadata.headers.get(PROXY_GATE_HEADER)).toBeNull()
		expect(metadata.headers.get('X-Fabrika-Token')).toBeNull()
		expect(await metadata.text()).toBe(JSON.stringify({
			resource: RESOURCE,
			authorization_servers: [ISSUER],
			scopes_supported: ['mcp:read', 'mcp:write'],
			bearer_methods_supported: ['header'],
		}))
		expect((await handler(new Request(RESOURCE_METADATA, { method: 'POST' }))).status).toBe(405)
		expect(calls).toBe(0)
		expect(iam.jwksCalls).toBe(0)
		const unavailable = await handler(new Request(RESOURCE, { headers: { Authorization: `Bearer ${await signResourceToken()}` } }))
		expect(unavailable.status).toBe(503)
		expect(unavailable.headers.get(PROXY_GATE_HEADER)).toBeNull()
		expect(unavailable.headers.get('WWW-Authenticate')).toBeNull()
		expect(calls).toBe(0)
	})

	test('metadata matches only actual public origins and exact observable escaped paths', async () => {
		let calls = 0
		const iam = new FakeIam({ unreachable: true })
		const handler = createCloudflareProxyHandler({
			IAM: iam,
			FABRIKA_IAM_ISSUER: ISSUER,
			FABRIKA_PROXY_MANIFEST_JSON: encodeProxyManifestJson({
				apps: [
					{ id: APP, hosts: [HOST], upstream: 'APP', scheme: 'https', gates: OAUTH_GATES, oauthResources: METADATA_RESOURCES },
					{
						id: 'local-app',
						hosts: ['app.fabrika.localhost'],
						upstream: 'APP',
						scheme: 'http',
						gates: { rules: [{ kind: 'oauth', path: '/*', resource: LOCAL_OAUTH_RESOURCE.resource, scopes: ['mcp:read'] }] },
						oauthResources: [LOCAL_OAUTH_RESOURCE],
					},
				],
			}),
			APP: {
				fetch: () => {
					calls++
					return Promise.resolve(new Response('upstream'))
				},
			},
		})
		const path = new URL(RESOURCE_METADATA).pathname
		for (const authority of [HOST, `${HOST}:443`, `${HOST}:00443`, HOST.toUpperCase(), `${HOST}:8443`, `${HOST}:08443`, `${HOST}:9443`]) {
			const response = await handler(
				new Request(`https://${authority}${path}?query=1`, {
					headers: { 'X-Forwarded-Host': 'evil.example.com:10443', 'X-Forwarded-Uri': '/spoof', [PROXY_GATE_HEADER]: 'oauth' },
				}),
			)
			expect(response.status).toBe(200)
			const port = new URL(`https://${authority}`).port
			expect(await response.json()).toHaveProperty('resource', `https://${HOST}${port === '' ? '' : `:${port}`}/mcp`)
			expect(response.headers.get(PROXY_GATE_HEADER)).toBeNull()
			expect(response.headers.get('X-Fabrika-Token')).toBeNull()
		}
		for (const authority of ['app.fabrika.localhost', 'APP.FABRIKA.LOCALHOST:80', 'app.fabrika.localhost:00080']) {
			expect((await handler(new Request(`http://${authority}${path}`))).status).toBe(200)
		}
		const head = await handler(new Request(`${RESOURCE_METADATA}?query=1`, { method: 'HEAD' }))
		expect(head.status).toBe(200)
		expect(await head.text()).toBe('')
		expect((await handler(new Request(RESOURCE_METADATA, { method: 'POST' }))).status).toBe(405)
		for (
			const url of [
				`https://${HOST}:80${path}`,
				`https://${HOST}:10443${path}`,
				`http://${HOST}${path}`,
				`https://app.fabrika.localhost${path}`,
				`https://${HOST}${path.toUpperCase()}`,
				`https://${HOST}${path.replace('mcp', '%6dcp')}`,
				`https://${HOST}${path.replace('mcp', '%6Dcp')}`,
				`https://${HOST}${path.replace('/mcp', '%2Fmcp')}`,
				`https://${HOST}${path.replace('/mcp', '//mcp')}`,
				`https://${HOST}${path}/`,
				`https://${HOST}/.well-known/oauth-protected-resource/unknown`,
				`https://${HOST}/.well-known/oauth-protected-resource/escaped`,
			]
		) {
			const response = await handler(
				new Request(url, {
					headers: { 'X-Forwarded-Host': HOST, 'X-Forwarded-Proto': 'https', 'X-Forwarded-Uri': path },
				}),
			)
			expect(response.status).toBe(401)
			expect(response.headers.get('WWW-Authenticate')).not.toBeNull()
			expect(response.headers.get(PROXY_GATE_HEADER)).toBeNull()
		}
		const escaped = await handler(new Request(`https://${HOST}/.well-known/oauth-protected-resource/%65scaped`))
		expect(escaped.status).toBe(200)
		expect(await escaped.json()).toHaveProperty('resource', `https://${HOST}/escaped`)
		expect(calls).toBe(0)
		expect(iam.jwksCalls + iam.mintFromKeyCalls + iam.mintTokenCalls).toBe(0)
	})

	test('the handler receives normalized Request URLs rather than original dot-segment spellings', async () => {
		const handler = createCloudflareProxyHandler({
			...environment(OAUTH_GATES),
			FABRIKA_PROXY_MANIFEST_JSON: encodeProxyManifestJson({
				apps: [{ id: APP, hosts: [HOST], upstream: 'APP', scheme: 'https', gates: OAUTH_GATES, oauthResources: [OAUTH_RESOURCE] }],
			}),
		})
		for (const suffix of ['/nested/../mcp', '/nested/%2e%2e/mcp']) {
			const request = new Request(`https://${HOST}/.well-known/oauth-protected-resource${suffix}`)
			expect(request.url).toBe(RESOURCE_METADATA)
			expect((await handler(request)).status).toBe(200)
		}
	})

	test('mixed native and OAuth gates preserve Authorization according to the actual decision, never caller markers', async () => {
		const token = await signUserToken()
		const resourceToken = await signResourceToken()
		const seen: Request[] = []
		const handler = createCloudflareProxyHandler({
			IAM: new FakeIam({
				mintFromKey: { ok: true, token, expiresAt: Math.floor(Date.now() / 1000) + 300 },
				mintToken: { ok: true, token, expiresAt: Math.floor(Date.now() / 1000) + 300 },
			}),
			FABRIKA_IAM_ISSUER: ISSUER,
			FABRIKA_PROXY_MANIFEST_JSON: encodeProxyManifestJson({
				apps: [{ id: APP, hosts: [HOST], upstream: 'APP', scheme: 'https', gates: MIXED_GATES, oauthResources: [OAUTH_RESOURCE] }],
			}),
			APP: {
				fetch: (request: Request) => {
					seen.push(request)
					return Promise.resolve(new Response('upstream'))
				},
			},
		})
		const cases = [
			{ path: '/public', authorization: 'Basic app-key', injected: null },
			{ path: '/overlap-public', authorization: `Bearer ${resourceToken}`, injected: null },
			{ path: '/fallback', authorization: null, injected: null },
			{ path: '/service', authorization: 'Bearer px_native', injected: token },
			{ path: '/overlap-service', authorization: 'Bearer px_native', injected: token },
			{ path: '/fallback', authorization: 'Bearer px_native', injected: token },
			{ path: '/human', authorization: 'Basic app-key', injected: token },
			{ path: '/overlap-human', authorization: `Bearer ${resourceToken}`, injected: token },
			{ path: '/oauth', authorization: `Bearer ${resourceToken}`, injected: resourceToken },
		]
		for (const item of cases) {
			const headers = new Headers({
				[PROXY_GATE_HEADER]: item.path === '/oauth' ? 'public' : 'oauth',
				'X-Fabrika-Token': 'forged',
				'X-Request-Id': 'caller-id',
				Cookie: '__Host-px_session=session; app-cookie=kept',
			})
			if (item.authorization !== null) headers.set('Authorization', item.authorization)
			expect((await handler(new Request(`https://${HOST}${item.path}`, { headers }))).status).toBe(200)
			const upstream = seen.at(-1)
			expect(upstream?.headers.get('Authorization')).toBe(item.path === '/oauth' ? null : item.authorization)
			expect(upstream?.headers.get('X-Fabrika-Token')).toBe(item.injected)
			expect(upstream?.headers.get(PROXY_GATE_HEADER)).toBeNull()
			expect(upstream?.headers.get('Cookie')).toBe('app-cookie=kept')
			expect(upstream?.headers.get('X-Request-Id')).not.toBe('caller-id')
			expect(upstream?.headers.get('X-Request-Id')).toMatch(/^[0-9a-f-]{36}$/)
		}
		expect(seen).toHaveLength(cases.length)
		const missing = await handler(
			new Request(`${RESOURCE}?access_token=px_query`, {
				headers: { Cookie: '__Host-px_session=session', 'X-Api-Key': 'px_native', [PROXY_GATE_HEADER]: 'public' },
			}),
		)
		expect(missing.status).toBe(401)
		expect(missing.headers.get('WWW-Authenticate')).toBe(`Bearer resource_metadata="${RESOURCE_METADATA}"`)
		expect(missing.headers.get(PROXY_GATE_HEADER)).toBeNull()
		expect(seen).toHaveLength(cases.length)
	})

	test('OAuth gate preserves 401/403 challenges and injects only verified identity', async () => {
		const seen: Request[] = []
		const env: CloudflareProxyEnv = {
			IAM: new FakeIam(),
			FABRIKA_IAM_ISSUER: ISSUER,
			FABRIKA_PROXY_MANIFEST_JSON: encodeProxyManifestJson({
				apps: [{ id: APP, hosts: [HOST], upstream: 'APP', scheme: 'https', gates: OAUTH_GATES, oauthResources: [OAUTH_RESOURCE] }],
			}),
			APP: {
				fetch: (request: Request) => {
					seen.push(request)
					return Promise.resolve(new Response('upstream'))
				},
			},
		}
		const handler = createCloudflareProxyHandler(env)
		const missing = await handler(new Request(RESOURCE, { headers: { Cookie: '__Host-px_session=secret', Origin: `https://${HOST}` } }))
		expect(missing.status).toBe(401)
		expect(missing.headers.get(PROXY_GATE_HEADER)).toBeNull()
		expect(missing.headers.get('WWW-Authenticate')).toBe(`Bearer resource_metadata="${RESOURCE_METADATA}"`)
		expect(missing.headers.get('location')).toBeNull()
		for (
			const token of [
				await signUserToken(),
				await signResourceToken({ app: 'other-app' }),
				await signResourceToken({ audience: 'https://other.example.com/mcp' }),
				await signResourceToken({ typ: null }),
				await signResourceToken({ typ: 'JWT' }),
			]
		) {
			const denied = await handler(new Request(RESOURCE, { headers: { Authorization: `Bearer ${token}` } }))
			expect(denied.status).toBe(401)
			expect(denied.headers.get('WWW-Authenticate')).toBe(`Bearer resource_metadata="${RESOURCE_METADATA}", error="invalid_token"`)
		}
		const insufficient = await handler(
			new Request(RESOURCE, { headers: { Authorization: `Bearer ${await signResourceToken({ scopes: ['mcp:write'] })}` } }),
		)
		expect(insufficient.status).toBe(403)
		expect(insufficient.headers.get(PROXY_GATE_HEADER)).toBeNull()
		expect(insufficient.headers.get('WWW-Authenticate')).toBe(
			`Bearer resource_metadata="${RESOURCE_METADATA}", error="insufficient_scope", scope="mcp:read"`,
		)
		expect(seen).toHaveLength(0)
		const token = await signResourceToken()
		expect(
			(await handler(
				new Request(RESOURCE, {
					headers: { Authorization: `Bearer ${token}`, Cookie: '__Host-px_session=secret; app-cookie=kept', 'X-Fabrika-Token': 'forged' },
				}),
			)).status,
		).toBe(200)
		expect(seen[0]?.headers.get('X-Fabrika-Token')).toBe(token)
		expect(seen[0]?.headers.get('Authorization')).toBeNull()
		expect(seen[0]?.headers.get('Cookie')).toBe('app-cookie=kept')
	})

	test('rejects an application Worker that can still be published on workers.dev', () => {
		const app = new Worker({ dir: '.', name: APP, main: './src/index.ts', compatibility_flags: [], bindings: {}, routes: [] })
		expect(() => createCloudflareProxyWorker({ name: 'proxy', app, appId: APP, appHost: HOST, gates: { rules: [] } })).toThrow(
			'must disable workers.dev',
		)
	})

	test('disables automatic invocation logs because callback URLs carry a one-time code', () => {
		const app = new Worker({
			dir: '.',
			name: APP,
			main: './src/index.ts',
			compatibility_flags: [],
			bindings: {},
			routes: [],
			workers_dev: false,
		})
		const proxy = createCloudflareProxyWorker({ name: 'proxy', app, appId: APP, appHost: HOST, gates: { rules: [] } })
		expect(proxy.options.observability).toEqual({ logs: { enabled: true, invocation_logs: false } })
	})

	test('forwards a public request with its method and body, but never a client token', async () => {
		let seen: Request | undefined
		const env = environment(
			{ rules: [{ path: '/public/*', kind: 'public' }] },
			{
				fetch: (request: Request) => {
					seen = request
					return Promise.resolve(new Response('streamed', { status: 201 }))
				},
			},
		)
		const response = await createCloudflareProxyHandler(env)(
			new Request(`https://${HOST}/public/stream?x=1`, {
				method: 'POST',
				body: 'payload',
				headers: {
					'X-Fabrika-Token': 'forged',
					'X-Request-Id': 'request-1',
					Cookie: '__Host-px_session=session-secret; app-cookie=kept; __Host-px_handoff_state=verifier',
				},
			}),
		)

		expect(response.status).toBe(201)
		expect(seen?.method).toBe('POST')
		expect(seen?.url).toBe(`https://${HOST}/public/stream?x=1`)
		expect(seen?.headers.get('X-Fabrika-Token')).toBeNull()
		// The proxy mints the correlation id: a client-chosen one would land in IAM's audit trail.
		const requestId = seen?.headers.get('X-Request-Id')
		expect(requestId).not.toBe('request-1')
		expect(requestId).toMatch(/^[0-9a-f-]{36}$/)
		expect(seen?.headers.get('Cookie')).toBe('app-cookie=kept')
		expect(await seen?.text()).toBe('payload')
		expect(await response.text()).toBe('streamed')
	})

	// The spoofing test for THIS composition. `CF-Connecting-IP` is written by Cloudflare's edge and
	// replaces a caller's, so it is the only address here a limiter may key on; every other name a client
	// address travels under is deleted, so an upstream reading `X-Fabrika-Client-Ip` reads the edge.
	test('a caller cannot choose the client coordinate on any of the names it travels under', async () => {
		const forged = { 'X-Fabrika-Client-Ip': '203.0.113.99', 'X-Forwarded-For': '203.0.113.99' }
		const upstreamHeaders = async (headers: Record<string, string>): Promise<Headers> => {
			const seen: Request[] = []
			const env = environment({ rules: [{ path: '/*', kind: 'public' }] }, {
				fetch: (request: Request) => {
					seen.push(request)
					return Promise.resolve(new Response('ok'))
				},
			})
			await createCloudflareProxyHandler(env)(new Request(`https://${HOST}/anything`, { headers }))
			const first = seen[0]
			if (first === undefined) throw new Error('the upstream was never reached')
			return first.headers
		}

		const withEdge = await upstreamHeaders({ ...forged, 'CF-Connecting-IP': '198.51.100.7' })
		expect(withEdge.get('X-Fabrika-Client-Ip')).toBe('198.51.100.7')
		// Deleted rather than passed through: an app that read one of these would key on a forgery here
		// and on a real address on the other cloud, or the other way round.
		expect(withEdge.get('X-Forwarded-For')).toBeNull()
		expect(withEdge.get('CF-Connecting-IP')).toBeNull()

		// Edge header absent (a local run, or a service-binding call): this hop cannot see the client, so
		// it injects nothing and the upstream falls back to its deployment-wide bucket. It does NOT
		// promote the caller's value.
		const withoutEdge = await upstreamHeaders(forged)
		expect(withoutEdge.get('X-Fabrika-Client-Ip')).toBeNull()
		expect(withoutEdge.get('X-Forwarded-For')).toBeNull()
	})

	test('injects only a verified token on a protected request', async () => {
		const token = await signUserToken()
		let seen: Request | undefined
		const env = environment(
			{ rules: [{ path: '/*', kind: 'human' }] },
			{
				fetch: (request: Request) => {
					seen = request
					return Promise.resolve(new Response('ok'))
				},
			},
		)
		const configured: CloudflareProxyEnv = {
			...env,
			IAM: new FakeIam({ mintToken: { ok: true, token, expiresAt: Math.floor(Date.now() / 1000) + 300 } }),
		}
		const response = await createCloudflareProxyHandler(configured)(
			new Request(`https://${HOST}/private`, {
				headers: { Cookie: '__Host-px_session=session; app-cookie=kept', 'X-Fabrika-Token': 'forged' },
			}),
		)

		expect(response.status).toBe(200)
		expect(seen?.headers.get('X-Fabrika-Token')).toBe(token)
		expect(seen?.headers.get('Cookie')).toBe('app-cookie=kept')
	})

	test('uses the shared service gate before a later human gate', async () => {
		const token = await signUserToken()
		let seen: Request | undefined
		const env = environment(
			{ rules: [{ path: '/*', kind: 'service' }, { path: '/*', kind: 'human' }] },
			{
				fetch: (request: Request) => {
					seen = request
					return Promise.resolve(new Response('ok'))
				},
			},
		)
		const configured: CloudflareProxyEnv = {
			...env,
			IAM: new FakeIam({
				mintFromKey: { ok: true, token, expiresAt: Math.floor(Date.now() / 1000) + 300 },
				mintToken: { ok: false, reason: 'no_session' },
			}),
		}
		const response = await createCloudflareProxyHandler(configured)(
			new Request(`https://${HOST}/private`, {
				headers: { Authorization: 'Bearer px_service', Cookie: '__Host-px_session=ignored' },
			}),
		)

		expect(response.status).toBe(200)
		expect(seen?.headers.get('X-Fabrika-Token')).toBe(token)
		expect(seen?.headers.get('Cookie')).toBeNull()
		expect(seen?.headers.get('Authorization')).toBe('Bearer px_service')
	})

	test('returns the shared login bounce and does not call the application', async () => {
		let calls = 0
		const env = environment(
			{ rules: [{ path: '/*', kind: 'human' }] },
			{
				fetch: () => {
					calls++
					return Promise.resolve(new Response('should not run'))
				},
			},
		)
		const response = await createCloudflareProxyHandler(env)(new Request(`https://${HOST}/private`))

		expect(response.status).toBe(302)
		expect(response.headers.get('location')).toContain(`${ISSUER}/auth/login`)
		expect(calls).toBe(0)
	})

	test('denies an invalid service credential and a malformed manifest before the app', async () => {
		let calls = 0
		const upstream = {
			fetch: () => {
				calls++
				return Promise.resolve(new Response('should not run'))
			},
		}
		const service = environment({ rules: [{ path: '/*', kind: 'service' }] }, upstream)
		const denied = await createCloudflareProxyHandler(service)(
			new Request(`https://${HOST}/private`, {
				headers: { Authorization: 'Bearer not-a-token' },
			}),
		)
		expect(denied.status).toBe(401)
		expect(calls).toBe(0)

		const malformed = createCloudflareProxyHandler({ ...service, FABRIKA_PROXY_MANIFEST_JSON: '{' })
		expect((await malformed(new Request(`https://${HOST}/private`))).status).toBe(503)
		expect(calls).toBe(0)
	})

	// The Bun composition refuses to boot without a usable issuer (`readProxyEnv`); this Worker does not
	// run that, so the same refusal has to exist here or the invariant holds on one provider only. An
	// absent issuer does not degrade — jose compares `iss` byte-for-byte, so it fails EVERY verification.
	test('refuses to serve without a usable issuer rather than failing every verification', async () => {
		let calls = 0
		const upstream = {
			fetch: () => {
				calls++
				return Promise.resolve(new Response('should not run'))
			},
		}
		const base = environment({ rules: [{ path: '/*', kind: 'public' }] }, upstream)
		for (const issuer of [undefined, '', '   ', 'not a url', 'ftp://iam.test']) {
			const handler = createCloudflareProxyHandler({ ...base, FABRIKA_IAM_ISSUER: issuer })
			expect((await handler(new Request(`https://${HOST}/anything`))).status).toBe(503)
		}
		expect(calls).toBe(0)

		// A trailing slash is the same issuer, not a second one — jose would disagree.
		const canonical = createCloudflareProxyHandler({ ...base, FABRIKA_IAM_ISSUER: `${ISSUER}/` })
		expect((await canonical(new Request(`https://${HOST}/anything`))).status).toBe(200)
	})
})
