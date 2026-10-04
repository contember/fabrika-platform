import { type DataAuthorityResult, parseDataAuthorityResult } from '@fabrika/auth-core'
import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { createIamDataAuthorityRpc } from '../data-authority'
import { type DataAuthorityRegistration } from '../data-authority-config'
import { DATA_AUTHORITY_BODY_BYTES, DATA_AUTHORITY_REGISTRATION_HEADER } from '../data-authority-http'
import type { RequestContext } from '../env'
import { createRuntime } from '../node/runtime'
import { createFetchHandler } from '../node/server'
import { buildServices } from '../services'
import { mintToken } from '../tokens'
import { createHarness, TestSqlDatabase } from './helpers/harness'
import { oauthFixture } from './helpers/oauth'

mock.module('cloudflare:workers', () => ({
	WorkerEntrypoint: class<E> {
		constructor(public readonly ctx: RequestContext, public readonly env: E) {}
	},
}))
const { IamDataAuthority, Propustka } = await import('../index')

let close: () => void
let f: Awaited<ReturnType<typeof oauthFixture>>
let rpc: ReturnType<typeof createIamDataAuthorityRpc>
let worker: InstanceType<typeof IamDataAuthority>
let handler: ReturnType<typeof createFetchHandler>
let registration: DataAuthorityRegistration
let input: {
	requestId: string
	sourceApp: string
	sourceAudience: string
	sourceJwt: string
	target: {
		appId: string
		environment: string
		datasetId: string
		revisionId: string
		actionId: string
		constraintsDigest: string
	}
}
let caller: { registrationId: string; secret: string }

beforeEach(async () => {
	const h = createHarness()
	close = () => h.sqlite.close()
	f = await oauthFixture(h.repositories)
	f.env.DB = new TestSqlDatabase(h.sqlite)
	registration = {
		registrationId: 'builder-stage',
		secret: 'separate-private-data-key-not-generic-rpc',
		appId: 'builder',
		environment: 'stage',
		sources: [{ app: 'builder', audience: 'builder' }],
		targets: [{
			datasetId: 'alpha',
			revisionId: 'v1',
			actionId: 'project.write',
			constraintsDigest: 'a'.repeat(64),
			permissions: [{ action: 'project.write', scope: { type: 'project', value: 'alpha' } }],
		}],
		integrations: [{ integrationId: 'mail', targetId: 'notifications' }],
		maxDispatchSeconds: 86400,
		maxDispatchAttempts: 3,
	}
	f.env.DATA_AUTHORITY_CONFIG = JSON.stringify([registration])
	caller = { registrationId: registration.registrationId, secret: registration.secret }
	const minted = (await mintToken(buildServices(f.env), f.env, { app: 'builder', session: f.sessionToken, requestId: 'transport-mint' })).result
	if (!minted.ok) throw new Error('Missing native proof')
	input = {
		requestId: 'transport-establish',
		sourceApp: 'builder',
		sourceAudience: 'builder',
		sourceJwt: minted.token,
		target: {
			appId: 'builder',
			environment: 'stage',
			datasetId: 'alpha',
			revisionId: 'v1',
			actionId: 'project.write',
			constraintsDigest: 'a'.repeat(64),
		},
	}
	const ctx = { waitUntil: (_task: Promise<unknown>) => {} }
	const instance: unknown = Reflect.construct(IamDataAuthority, [ctx, f.env])
	if (!(instance instanceof IamDataAuthority)) throw new Error('Missing named entrypoint')
	worker = instance
	rpc = createIamDataAuthorityRpc(f.env)
	handler = createFetchHandler({
		env: f.env,
		ctx,
		config: { port: 0, rpcKey: 'generic-rpc-key', proxyKey: 'generic-proxy-key', delegationKey: 'generic-delegation-key' },
		shutdown: async () => {},
	})
})
afterEach(() => close())

function request(method: string, body: unknown, secret = caller.secret): Request {
	return new Request(`${f.env.ISSUER}/data-authority/${method}`, {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			authorization: `Bearer ${secret}`,
			[DATA_AUTHORITY_REGISTRATION_HEADER]: caller.registrationId,
		},
		body: JSON.stringify(body),
	})
}

async function result(response: Response): Promise<DataAuthorityResult> {
	const value: unknown = await response.json()
	const parsed = parseDataAuthorityResult(value)
	if (parsed === null) throw new Error('Invalid data transport result')
	return parsed
}

test('the named Worker entrypoint, private Bun HTTP and shared RPC expose identical authority lifecycle results', async () => {
	expect(Object.hasOwn(Propustka.prototype, 'establish')).toBe(false)
	expect(Object.hasOwn(Propustka.prototype, 'refresh')).toBe(false)
	expect(Object.hasOwn(Propustka.prototype, 'prepareDispatch')).toBe(false)
	const bound = await worker.establish(caller, input),
		shared = await rpc.establish(caller, input),
		http = await result(await handler(request('establish', input)))
	expect(bound.ok).toBe(true)
	if (!bound.ok || !shared.ok || !http.ok) throw new Error('Missing transport authority')
	expect({ ...shared.authority, authorityRef: bound.authority.authorityRef }).toEqual(bound.authority)
	expect({ ...http.authority, authorityRef: bound.authority.authorityRef }).toEqual(bound.authority)
	const refresh = { requestId: 'transport-refresh', authorityRef: bound.authority.authorityRef, target: input.target }
	expect(await worker.refresh(caller, refresh)).toEqual(await rpc.refresh(caller, refresh))
	expect(await result(await handler(request('refresh', refresh)))).toEqual(await rpc.refresh(caller, refresh))
	const prepare = {
		...refresh,
		operationId: 'transport-operation',
		eventId: 'transport-event',
		integrationId: 'mail',
		targetId: 'notifications',
		payloadDigest: 'b'.repeat(64),
		expiresAt: Math.floor(Date.now() / 1000) + 600,
		maxAttempts: 3,
	}
	const boundChild = await worker.prepareDispatch(caller, prepare), httpChild = await result(await handler(request('prepareDispatch', prepare)))
	expect(boundChild.ok).toBe(true)
	if (!boundChild.ok || !httpChild.ok) throw new Error('Missing dispatch child')
	expect({ ...httpChild.authority, authorityRef: boundChild.authority.authorityRef }).toEqual(boundChild.authority)
	await f.repositories.sessions.revokeSessionById(f.sessionId)
	for (const proof of [bound.authority, boundChild.authority]) {
		const revoked = { ...refresh, authorityRef: proof.authorityRef }
		expect(await worker.refresh(caller, revoked)).toEqual({ ok: false, code: 'forbidden' })
		expect(await result(await handler(request('refresh', revoked)))).toEqual({ ok: false, code: 'forbidden' })
	}
})

test('missing registration closes the HTTP surface; generic transport keys and body credentials cannot authenticate it', async () => {
	for (const secret of ['generic-rpc-key', 'generic-proxy-key', 'generic-delegation-key', 'incorrect-secret']) {
		const response = await handler(request('establish', { ...input, caller }, secret))
		expect(response.status).toBe(401)
		expect(await result(response)).toEqual({ ok: false, code: 'unauthenticated' })
	}
	const noHeaders = await handler(
		new Request(`${f.env.ISSUER}/data-authority/establish`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ ...input, caller }),
		}),
	)
	expect(noHeaders.status).toBe(401)
	expect(await result(await handler(request('establish', { ...input, caller })))).toEqual({ ok: false, code: 'invalid_input' })
	f.env.DATA_AUTHORITY_CONFIG = undefined
	expect((await handler(request('establish', input))).status).toBe(404)
	expect(await worker.establish(caller, input)).toEqual({ ok: false, code: 'unauthenticated' })
})

test('private HTTP reads actual bytes, requires JSON, refuses bad UTF-8 and never redirects or writes cookies', async () => {
	const headers = {
		authorization: `Bearer ${caller.secret}`,
		[DATA_AUTHORITY_REGISTRATION_HEADER]: caller.registrationId,
		'content-type': 'application/json',
	}
	for (const body of ['{', new Uint8Array([0xff])]) {
		const response = await handler(new Request(`${f.env.ISSUER}/data-authority/establish`, { method: 'POST', headers, body }))
		expect(response.status).toBe(400)
		expect(response.headers.has('location')).toBe(false)
		expect(response.headers.has('set-cookie')).toBe(false)
		expect(await result(response)).toEqual({ ok: false, code: 'invalid_input' })
	}
	const oversized = await handler(
		new Request(`${f.env.ISSUER}/data-authority/establish`, {
			method: 'POST',
			headers: { ...headers, 'content-length': '1' },
			body: 'x'.repeat(DATA_AUTHORITY_BODY_BYTES + 1),
		}),
	)
	expect(oversized.status).toBe(413)
	expect(await result(oversized)).toEqual({ ok: false, code: 'too_large' })
	const wrongType = await handler(
		new Request(`${f.env.ISSUER}/data-authority/establish`, {
			method: 'POST',
			headers: { ...headers, 'content-type': 'text/plain' },
			body: JSON.stringify(input),
		}),
	)
	expect(wrongType.status).toBe(400)
	expect((await handler(new Request(`${f.env.ISSUER}/data-authority/establish`))).status).toBe(405)
	expect((await handler(request('not-a-method', input))).status).toBe(404)
})

test('Bun configuration maps only the explicit operator registration JSON without generating a key or registry', async () => {
	const config = JSON.stringify([registration])
	const runtime = createRuntime({
		FABRIKA_IAM_DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:1/iam',
		ENVIRONMENT: 'local',
		ISSUER: f.env.ISSUER,
		FABRIKA_IAM_OIDC_ENABLED: 'false',
		FABRIKA_IAM_PASSWORD_ENABLED: 'true',
		FABRIKA_IAM_DATA_AUTHORITY_CONFIG: config,
	})
	try {
		expect(runtime.env.DATA_AUTHORITY_CONFIG).toBe(config)
		expect(buildServices(runtime.env).config.dataAuthority).toEqual([registration])
	} finally {
		await runtime.shutdown()
	}
})

test('an authenticated stalled body hits a real deadline, cancels the stream and allocates no authority', async () => {
	let cancelled = false
	const stream = new ReadableStream<Uint8Array>({
		cancel() {
			cancelled = true
		},
	})
	const response = await handler(
		new Request(`${f.env.ISSUER}/data-authority/establish`, {
			method: 'POST',
			headers: {
				authorization: `Bearer ${caller.secret}`,
				[DATA_AUTHORITY_REGISTRATION_HEADER]: caller.registrationId,
				'content-type': 'application/json',
			},
			body: stream,
		}),
	)
	expect(response.status).toBe(503)
	expect(await result(response)).toEqual({ ok: false, code: 'unavailable' })
	expect(cancelled).toBe(true)
	expect((await f.env.DB.prepare('SELECT id FROM iam_data_authorities').all()).results.length).toBe(0)
}, 10000)
