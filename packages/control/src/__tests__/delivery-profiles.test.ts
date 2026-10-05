import { type AuthContext, PROXY_TOKEN_HEADER } from '@fabrika/auth'
import { expect, test } from 'bun:test'
import { controlAuthMiddleware } from '../iam'
import { controlOriginGuard } from '../origin-guard'
import { controlRpcIngress } from '../rpc-ingress'
import { adminToken, testIamEnv, testResourceToken } from './helpers/tokens'

const origin = 'https://control.test'
const resource = `${origin}/api/automation/rpc`
const env = {
	...testIamEnv,
	FABRIKA_CONTROL_DOMAIN: origin,
	FABRIKA_CONTROL_RESOURCE: resource,
	FABRIKA_CONTROL_BOOTSTRAP_ADMINS: '["automation@test"]',
}

async function authenticate(token: string, path: string, overrides: Partial<typeof env> = {}) {
	const ctx: { auth?: AuthContext | null } = {}
	const middleware = controlAuthMiddleware<typeof ctx>({ ...env, ...overrides })
	const response = await middleware(
		new Request(`${origin}${path}`, { method: 'POST', headers: { [PROXY_TOKEN_HEADER]: token } }),
		ctx,
		() => Promise.resolve(Response.json({ authenticated: true })),
	)
	return { response, auth: ctx.auth }
}

test('resource audience and signed app select the automation profile; native UI tokens never cross profiles', async () => {
	const token = await testResourceToken({ resource })
	expect((await authenticate(token, '/api/automation/rpc')).response.status).toBe(200)
	expect((await authenticate(token, '//api//automation/rpc/')).response.status).toBe(200)
	expect((await authenticate(token, '/api/rpc')).response.status).toBe(401)
	expect((await authenticate(adminToken, '/api/automation/rpc')).response.status).toBe(401)
	expect((await authenticate(adminToken, '/api/rpc')).response.status).toBe(200)
	expect((await authenticate(await testResourceToken({ resource, app: 'other' }), '/api/automation/rpc')).response.status).toBe(401)
	expect((await authenticate(await testResourceToken({ resource: `${origin}/other` }), '/api/automation/rpc')).response.status).toBe(401)
})

test('automation profile fails closed without the canonical configured resource and advertises proxy-owned metadata on 401', async () => {
	const token = await testResourceToken({ resource })
	expect((await authenticate(token, '/api/automation/rpc', { FABRIKA_CONTROL_RESOURCE: `${origin}/wrong` })).response.status).toBe(503)
	const { response } = await authenticate(adminToken, '/api/automation/rpc')
	const body: unknown = await response.json()
	expect(body).toEqual({ error: { type: 'auth', message: 'invalid_token' } })
	expect(response.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/api/automation/rpc"`)
})

test('OAuth never inherits bootstrap administration; its verified provenance alone permits non-browser origin admission', async () => {
	const { auth } = await authenticate(await testResourceToken({ resource }), '/api/automation/rpc')
	if (auth === undefined || auth === null) throw new Error('expected authenticated OAuth')
	expect(auth.can('delivery.policy.manage')).toBe(false)
	const guard = controlOriginGuard<{ auth: AuthContext }>(env)
	expect((await guard(new Request(`${origin}/api/automation/rpc`, { method: 'POST' }), { auth }, () => Promise.resolve(new Response('ok')))).status)
		.toBe(200)
})

test('publication method caps actual JSON request bytes, including whitespace and batch envelopes, at 64 KiB', async () => {
	const guard = controlRpcIngress<object>()
	const call = JSON.stringify({ method: 'deliveryPublications.create', input: {} })
	const request = (body: string, path = '/api/rpc') => new Request(`${origin}${path}`, { method: 'POST', body })
	const next = () => Promise.resolve(new Response('ok'))
	const exact = call.padEnd(65536, ' ')
	expect((await guard(request(exact), {}, next)).status).toBe(200)
	expect((await guard(request(`${exact} `, '//api//automation/rpc/'), {}, next)).status).toBe(413)
	expect((await guard(request(JSON.stringify({ batch: [{ method: 'deliveryPublications.create', input: {} }] }).padEnd(65537, ' ')), {}, next)).status)
		.toBe(413)
	expect((await guard(request(JSON.stringify({ method: 'apps.create', input: {} }).padEnd(65537, ' ')), {}, next)).status).toBe(200)
})

test('malformed oversized streaming RPC is stopped and cancelled before parsing or dispatch', async () => {
	let pulls = 0
	let cancelled = false
	let dispatched = 0
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			pulls++
			controller.enqueue(new Uint8Array(16384).fill(123))
		},
		cancel() {
			cancelled = true
		},
	})
	const request = new Request(`${origin}/api/automation/rpc`, { method: 'POST', body })
	const response = await controlRpcIngress<object>()(request, {}, async () => {
		dispatched++
		return new Response('unexpected')
	})
	expect(response.status).toBe(413)
	await new Promise<void>((resolve) => setTimeout(resolve, 0))
	expect(cancelled).toBe(true)
	expect(pulls).toBeLessThan(70)
	expect(dispatched).toBe(0)
})
