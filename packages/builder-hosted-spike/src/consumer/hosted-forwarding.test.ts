import { PROXY_TOKEN_HEADER, TokenVerifier } from '@fabrika/auth'
import { expect, setSystemTime, test } from 'bun:test'
import { createCloudflareProxyHandler } from '../../../provider-cloudflare/src/proxy-worker'
import { encodeProxyManifestJson } from '../../../proxy-contract/src/index'
import { silentLogger } from '../../../proxy-core/src/log'
import { connectedBuilder } from '../../e2e/connected-builder'
import { createHostedRuntimeForwarder } from './hosted-forwarding'
import { MAX_REQUEST_BODY_BYTES } from './http'

test('hosted forwarding verifies application JWTs before Bearer transport through the actual public proxy', async () => {
	const h = await connectedBuilder(() => ({ issuer: 'https://iam.example.test' }))
	try {
		const appId = h.binding.application.appId
		const origin = 'https://workshop.example.test'
		await h.auth.harness.repositories.grants.createGrant({
			principalId: h.auth.fixture.principal.id,
			app: appId,
			permissions: ['bookings.read'],
		})
		const token = await h.auth.sessionToken(appId)
		let publicRequests = 0
		let applicationRequests = 0
		const proxy = createCloudflareProxyHandler({
			IAM: h.auth.rpc,
			FABRIKA_IAM_ISSUER: h.auth.fixture.env.ISSUER,
			FABRIKA_PROXY_MANIFEST_JSON: encodeProxyManifestJson({
				apps: [{
					id: appId,
					hosts: ['workshop.example.test'],
					upstream: 'APP',
					scheme: 'https',
					gates: { rules: [{ path: '/*', kind: 'service' }, { path: '/*', kind: 'human' }] },
				}],
			}),
			APP: {
				async fetch(request: Request) {
					applicationRequests++
					expect(request.url).toBe(`${origin}/create?forwarded=1`)
					expect(request.headers.get(PROXY_TOKEN_HEADER) === token).toBe(true)
					expect(request.headers.get('cookie')).toBeNull()
					expect(request.headers.get('x-fabrika-gate')).toBeNull()
					expect(request.headers.get('x-unapproved-header')).toBeNull()
					expect(request.headers.get('origin')).toBe(origin)
					expect(request.headers.get('sec-fetch-site')).toBe('same-origin')
					expect(await request.text()).toBe('{"title":"Booking"}')
					return new Response('created', {
						headers: { 'set-cookie': 'must-not-escape=1', authorization: 'must-not-escape', [PROXY_TOKEN_HEADER]: token },
					})
				},
			},
		}, silentLogger)
		const forward = createHostedRuntimeForwarder({
			iam: h.auth.rpc,
			issuer: h.auth.fixture.env.ISSUER,
			async fetch(input, init) {
				publicRequests++
				const request = new Request(input, init)
				expect(request.headers.get('authorization') === `Bearer ${token}`).toBe(true)
				expect(request.headers.get(PROXY_TOKEN_HEADER)).toBeNull()
				expect(request.headers.get('cookie')).toBeNull()
				expect(request.headers.get('x-forwarded-host')).toBeNull()
				expect(request.headers.get('x-fabrika-client-ip')).toBeNull()
				expect(request.headers.get('x-unapproved-header')).toBeNull()
				expect(init?.redirect).toBe('manual')
				expect(init?.credentials).toBe('omit')
				return proxy(request)
			},
		})
		const request = (credential: string | null, url = `${origin}/create?forwarded=1`, browserOrigin = origin, body = '{"title":"Booking"}') => {
			const headers = new Headers({
				origin: browserOrigin,
				'content-type': 'application/json',
				'sec-fetch-site': 'same-origin',
				authorization: 'Bearer original-caller-credential',
				cookie: '__Host-px_session=must-not-forward; app-cookie=must-not-forward',
				'x-forwarded-host': 'foreign.example.test',
				'x-fabrika-client-ip': '203.0.113.1',
				'x-fabrika-gate': 'public',
				'x-unapproved-header': 'must-not-forward',
			})
			if (credential !== null) headers.set(PROXY_TOKEN_HEADER, credential)
			return new Request(url, { method: 'POST', headers, body })
		}
		const target = { origin, appId }
		const response = await forward(target, request(token))
		expect(response.status).toBe(200)
		expect(await response.text()).toBe('created')
		for (const header of ['set-cookie', 'authorization', PROXY_TOKEN_HEADER]) expect(response.headers.get(header)).toBeNull()
		expect(response.headers.get('cache-control')).toBe('no-store')
		expect(publicRequests).toBe(1)
		expect(applicationRequests).toBe(1)
		const forged = `${token.slice(0, token.lastIndexOf('.') + 1)}${'a'.repeat(86)}`
		for (const credential of [null, forged, await h.auth.humanToken(), h.issued.access_token]) {
			await expect(forward(target, request(credential))).rejects.toThrow(/credential/)
		}
		await expect(forward(target, request(token, 'https://foreign.example.test/create'))).rejects.toThrow('authority changed')
		await expect(forward(target, request(token, undefined, 'https://foreign.example.test'))).rejects.toThrow('Cross-origin')
		await expect(forward(target, request(token, undefined, undefined, 'a'.repeat(MAX_REQUEST_BODY_BYTES + 1)))).rejects.toThrow('could not complete')
		expect(publicRequests).toBe(1)
		expect(applicationRequests).toBe(1)
		const verified = await new TokenVerifier(h.auth.rpc, h.auth.fixture.env.ISSUER, appId).verify(token)
		if (!verified.ok) throw new Error('Application token fixture failed verification')
		setSystemTime(new Date((verified.claims.exp + 1) * 1000))
		await expect(forward(target, request(token))).rejects.toThrow('verification refused')
		expect(publicRequests).toBe(1)
		expect(applicationRequests).toBe(1)
	} finally {
		setSystemTime()
		await h.close()
	}
}, 60_000)
