import { parseRefreshDelegationResult, type RefreshDelegationResult } from '@fabrika/auth-core'
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { delegateAccess } from '../delegation'
import { createIamDelegationRefreshRpc } from '../delegation-refresh'
import { type DelegationRefreshRegistration, parseDelegationRefreshConfig } from '../delegation-refresh-config'
import { DELEGATION_REFRESH_BODY_BYTES, DELEGATION_REFRESH_PATH, DELEGATION_REFRESH_REGISTRATION_HEADER } from '../delegation-refresh-http'
import type { RequestContext } from '../env'
import { createRuntime } from '../node/runtime'
import { createFetchHandler } from '../node/server'
import { buildServices } from '../services'
import { getSigner, verifyAccessToken } from '../signing'
import { mintToken } from '../tokens'
import { createHarness, TestSqlDatabase } from './helpers/harness'
import { oauthFixture } from './helpers/oauth'

mock.module('cloudflare:workers', () => ({
	WorkerEntrypoint: class<E> {
		constructor(public readonly ctx: RequestContext, public readonly env: E) {}
	},
}))
const { IamDelegationRefresh, Propustka, IamDataAuthority } = await import('../index')

let close: () => void
let f: Awaited<ReturnType<typeof oauthFixture>>
let handler: ReturnType<typeof createFetchHandler>
let worker: InstanceType<typeof IamDelegationRefresh>
let input: { delegationId: string }
let registration: DelegationRefreshRegistration
const caller = { registrationId: 'delivery', secret: 'independent-delivery-refresh-registration-secret' }

beforeEach(async () => {
	const h = createHarness()
	close = () => h.sqlite.close()
	f = await oauthFixture(h.repositories)
	f.env.DB = new TestSqlDatabase(h.sqlite)
	f.downstream.app = 'vozka'
	f.downstream.resource = 'https://control.example.test/api/automation/rpc'
	f.config.delegationRoutes = f.config.delegationRoutes.map((route) => ({ ...route, targetApp: 'vozka', resource: f.downstream.resource }))
	await f.env.DB.prepare('UPDATE grants SET app = ? WHERE principal_id = ? AND app = ?').bind('vozka', f.principal.id, 'control').run()
	await f.repositories.appSchema.reconcileAppSchema({
		app: 'vozka',
		scopes: [{ scopeType: 'app' }, { scopeType: 'environment' }],
		actions: [{ action: 'deploy.trigger' }, { action: 'deploy.read' }],
		roles: [],
	})
	f.config.nativeCeilings.push({
		sourceApp: 'builder',
		principalId: f.principal.id,
		authentication: { kind: 'session', sessionId: f.sessionId },
		downstream: [f.downstream],
	})
	f.env.OAUTH_CONFIG = JSON.stringify(f.config)
	registration = {
		...caller,
		sourceApps: ['builder'],
		targetApp: 'vozka',
		resource: f.downstream.resource,
		targets: f.downstream.targets,
		maxTokenSeconds: 60,
	}
	f.env.DELEGATION_REFRESH_CONFIG = JSON.stringify([registration])
	const native = (await mintToken(buildServices(f.env), f.env, { app: 'builder', session: f.sessionToken, requestId: 'native-proof' })).result
	if (!native.ok) throw new Error('Missing native proof')
	const delegated = await delegateAccess(f.services, f.env, {
		requestId: 'private-refresh-original',
		sourceApp: 'builder',
		credential: native.token,
		targetApp: 'vozka',
		resource: f.downstream.resource,
		permissions: f.downstream.permissions,
		targets: f.downstream.targets,
	})
	if (!delegated.ok) throw new Error('Missing original delegation')
	input = { delegationId: delegated.delegationId }
	const ctx = { waitUntil: (_task: Promise<unknown>) => {} }
	const instance: unknown = Reflect.construct(IamDelegationRefresh, [ctx, f.env])
	if (!(instance instanceof IamDelegationRefresh)) throw new Error('Missing refresh entrypoint')
	worker = instance
	handler = createFetchHandler({
		env: f.env,
		ctx,
		config: { port: 0, rpcKey: 'generic-rpc-key', proxyKey: 'generic-proxy-key', delegationKey: 'generic-delegation-key' },
		shutdown: async () => {},
	})
})
afterEach(() => close())

function headers(secret = caller.secret) {
	return { 'content-type': 'application/json', authorization: `Bearer ${secret}`, [DELEGATION_REFRESH_REGISTRATION_HEADER]: caller.registrationId }
}
function request(body: unknown = input, secret = caller.secret) {
	return new Request(`${f.env.ISSUER}${DELEGATION_REFRESH_PATH}`, { method: 'POST', headers: headers(secret), body: JSON.stringify(body) })
}
async function result(response: Response): Promise<RefreshDelegationResult> {
	const value: unknown = await response.json(), parsed = parseRefreshDelegationResult(value)
	if (parsed === null) throw new Error('Invalid private refresh response')
	return parsed
}
async function mintCount() {
	return (await f.env.DB.prepare('SELECT jti FROM iam_delegation_mints').all()).results.length
}

test('named Worker, private Bun HTTP and shared RPC use the same authority and keep fresh independent mint audits', async () => {
	expect(Object.hasOwn(Propustka.prototype, 'refreshDelegation')).toBe(false)
	expect(Object.hasOwn(IamDataAuthority.prototype, 'refreshDelegation')).toBe(false)
	expect(Object.hasOwn(IamDelegationRefresh.prototype, 'delegateAccess')).toBe(false)
	const shared = createIamDelegationRefreshRpc(f.env)
	const responses = [
		await shared.refreshDelegation(caller, input),
		await worker.refreshDelegation(caller, input),
		await result(await handler(request())),
	]
	const ids: string[] = []
	for (const response of responses) {
		expect(response.ok).toBe(true)
		if (!response.ok) throw new Error('Missing private refresh proof')
		expect(response.delegationId).toBe(input.delegationId)
		const claims = await verifyAccessToken(await getSigner(f.env), response.token, { issuer: f.env.ISSUER, audience: f.downstream.resource })
		expect(claims?.sub).toBe(f.principal.id)
		expect(claims?.app).toBe('vozka')
		expect(claims?.authentication).toMatchObject({ kind: 'delegation', delegationId: input.delegationId, targets: f.downstream.targets })
		if (claims?.jti === undefined) throw new Error('Missing minted JTI')
		ids.push(claims.jti)
	}
	expect(new Set(ids).size).toBe(3)
	expect(await mintCount()).toBe(4)
	await f.repositories.sessions.revokeSessionById(f.sessionId)
	expect(await worker.refreshDelegation(caller, input)).toEqual({ ok: false, code: 'forbidden' })
	expect(await result(await handler(request()))).toEqual({ ok: false, code: 'forbidden' })
})

test('absent configuration closes both surfaces; header credentials cannot fall back to body or generic keys', async () => {
	for (const secret of ['generic-rpc-key', 'generic-proxy-key', 'generic-delegation-key', 'wrong']) {
		const response = await handler(request({ ...input, caller }, secret))
		expect(response.status).toBe(401)
		expect(await result(response)).toEqual({ ok: false, code: 'unauthenticated' })
	}
	for (const authorization of [undefined, 'Basic invalid', `Bearer ${caller.secret},wrong`]) {
		const credentialHeaders = new Headers({ 'content-type': 'application/json', [DELEGATION_REFRESH_REGISTRATION_HEADER]: caller.registrationId })
		if (authorization !== undefined) credentialHeaders.set('authorization', authorization)
		const response = await handler(
			new Request(`${f.env.ISSUER}${DELEGATION_REFRESH_PATH}`, {
				method: 'POST',
				headers: credentialHeaders,
				body: JSON.stringify({ ...input, caller }),
			}),
		)
		expect(response.status).toBe(401)
	}
	for (const field of ['caller', 'registrationId', 'secret', 'actorId', 'permissions', 'targets', 'sourceJwt', 'targetApp']) {
		expect(await result(await handler(request({ ...input, [field]: 'caller-controlled' })))).toEqual({ ok: false, code: 'invalid_input' })
	}
	expect(await mintCount()).toBe(1)
	f.env.DELEGATION_REFRESH_CONFIG = undefined
	expect((await handler(request())).status).toBe(404)
	expect(await worker.refreshDelegation(caller, input)).toEqual({ ok: false, code: 'not_configured' })
})

test('invalid service/path/query/fragment/userinfo registration fails before HTTP or Worker reference lookup and mint audit', async () => {
	const lookup = spyOn(f.repositories.oauth, 'delegationForRefresh'), mint = spyOn(f.repositories.oauth, 'recordDelegationMint')
	try {
		for (
			const invalid of [
				{ ...registration, targetApp: 'unapproved-service' },
				{ ...registration, resource: 'https://control.example.test/other?scope=admin' },
				{ ...registration, resource: 'https://control.example.test/api/automation/rpc?scope=admin' },
				{ ...registration, resource: 'https://control.example.test/api/automation/rpc#fragment' },
				{ ...registration, resource: 'https://user:secret@control.example.test/api/automation/rpc' },
			]
		) {
			f.env.DELEGATION_REFRESH_CONFIG = JSON.stringify([invalid])
			expect(() => parseDelegationRefreshConfig(f.env.DELEGATION_REFRESH_CONFIG)).toThrow('Invalid DELEGATION_REFRESH_CONFIG')
			const response = await handler(request())
			expect(response.status).toBe(503)
			expect(await result(response)).toEqual({ ok: false, code: 'unavailable' })
			expect(await worker.refreshDelegation(caller, input)).toEqual({ ok: false, code: 'unavailable' })
		}
		expect(lookup).not.toHaveBeenCalled()
		expect(mint).not.toHaveBeenCalled()
		expect(await mintCount()).toBe(1)
	} finally {
		lookup.mockRestore()
		mint.mockRestore()
	}
})

test('private HTTP validates actual bytes and UTF-8, requires POST JSON, and never redirects or writes cookies', async () => {
	for (const body of ['{', new Uint8Array([0xff])]) {
		const response = await handler(new Request(`${f.env.ISSUER}${DELEGATION_REFRESH_PATH}`, { method: 'POST', headers: headers(), body }))
		expect(response.status).toBe(400)
		expect(response.headers.has('location')).toBe(false)
		expect(response.headers.has('set-cookie')).toBe(false)
		expect(response.headers.get('cache-control')).toBe('no-store')
	}
	const large = await handler(
		new Request(`${f.env.ISSUER}${DELEGATION_REFRESH_PATH}`, {
			method: 'POST',
			headers: { ...headers(), 'content-length': '1' },
			body: 'é'.repeat(DELEGATION_REFRESH_BODY_BYTES / 2 + 1),
		}),
	)
	expect(large.status).toBe(413)
	expect(await result(large)).toEqual({ ok: false, code: 'too_large' })
	expect((await handler(new Request(`${f.env.ISSUER}${DELEGATION_REFRESH_PATH}`))).status).toBe(405)
	expect(
		(await handler(
			new Request(`${f.env.ISSUER}${DELEGATION_REFRESH_PATH}/refreshDelegation`, { method: 'POST', headers: headers(), body: JSON.stringify(input) }),
		)).status,
	).toBe(404)
	const wrongType = await handler(
		new Request(`${f.env.ISSUER}${DELEGATION_REFRESH_PATH}`, {
			method: 'POST',
			headers: { ...headers(), 'content-type': 'text/plain' },
			body: JSON.stringify(input),
		}),
	)
	expect(wrongType.status).toBe(400)
	expect(await mintCount()).toBe(1)
})

test('a stalled authenticated body hits the real five-second deadline and produces no mint', async () => {
	let cancelled = false
	const stream = new ReadableStream<Uint8Array>({
		cancel() {
			cancelled = true
		},
	})
	const response = await handler(new Request(`${f.env.ISSUER}${DELEGATION_REFRESH_PATH}`, { method: 'POST', headers: headers(), body: stream }))
	expect(response.status).toBe(503)
	expect(await result(response)).toEqual({ ok: false, code: 'unavailable' })
	expect(cancelled).toBe(true)
	expect(await mintCount()).toBe(1)
}, 10000)

test('Bun maps the operator-owned refresh registration without generic transport-key fallback', async () => {
	const json = JSON.stringify([registration])
	const runtime = createRuntime({
		FABRIKA_IAM_DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:1/iam',
		ENVIRONMENT: 'local',
		ISSUER: f.env.ISSUER,
		FABRIKA_IAM_OIDC_ENABLED: 'false',
		FABRIKA_IAM_PASSWORD_ENABLED: 'true',
		FABRIKA_IAM_DELEGATION_REFRESH_CONFIG: json,
	})
	try {
		expect(runtime.env.DELEGATION_REFRESH_CONFIG).toBe(json)
		expect(buildServices(runtime.env).config.delegationRefresh).toEqual([registration])
	} finally {
		await runtime.shutdown()
	}
})
