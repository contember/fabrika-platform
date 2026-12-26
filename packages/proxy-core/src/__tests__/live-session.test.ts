/**
 * An endpoint declared `session: 'live'` (ADR-0104): the proxy admits only a request that carries the session cookie of a
 * person who signed in at IAM. The person's own `px_` key, an agent's grant and a session asserted at a terminal are the
 * same person and not that session.
 */

import {
	AGENT_CLIENT_ID,
	type BodyAdmission,
	type EndpointRow,
	type MintTokenResult,
	parseAgentScope,
	requirementDigest,
	SESSION_COOKIE,
	SESSION_REQUIRED_MESSAGE,
} from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { cacheKey, MemoryTokenCache } from '../cache'
import { ENDPOINT_HEADER, PROXY_TOKEN_HEADER } from '../constants'
import { type ProxyEndpointRow, proxyEndpointRowSchema } from '../manifest'
import { createVerifyService } from '../service'
import {
	APP,
	CapturingLogger,
	contractAppWith,
	endpointRow,
	FakeGrants,
	FakeIam,
	ISSUER,
	type SignOptions,
	signRawClaims,
	signToken,
	verifyRequest,
	type VerifyRequestOptions,
} from './helpers'

const JSON_BODY: BodyAdmission = { contentTypes: ['application/json'], maxBytes: 1024 }
const COOKIE = `${SESSION_COOKIE}=cookie-value`
const KEY = 'px_personal'
const SESSION_ID = '0199-session-1'

const SEND = endpointRow({
	id: 'api.mail.send',
	kind: 'mutation',
	method: 'POST',
	path: '/api/mail.send',
	callers: ['human'],
	requirement: { kind: 'action', action: 'demo.read', access: { form: 'app' } },
	admission: JSON_BODY,
	session: 'live',
})
const REVEALED = endpointRow({
	id: 'api.mail.revealed',
	kind: 'query',
	method: 'GET',
	path: '/api/mail.revealed',
	callers: ['human'],
	requirement: { kind: 'member' },
	admission: null,
	session: 'live',
})
const LIST = endpointRow({
	id: 'api.mail.list',
	kind: 'query',
	method: 'POST',
	path: '/api/mail.list',
	callers: ['human'],
	requirement: { kind: 'member' },
	admission: JSON_BODY,
})
const ROWS: ProxyEndpointRow[] = [SEND, REVEALED, LIST]

const call = (path: string, options: VerifyRequestOptions = {}): VerifyRequestOptions => ({
	method: 'POST',
	path,
	...options,
	headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin', ...options.headers },
})

const minted = async (options: SignOptions): Promise<{ ok: true; token: string; expiresAt: number }> => ({
	ok: true,
	token: await signToken({ type: 'user', ...options }),
	expiresAt: Math.floor(Date.now() / 1000) + 300,
})

const signedIn = await minted({ sessionId: SESSION_ID })
const personalKey = await minted({})
const terminal = await minted({ sessionId: SESSION_ID, terminal: { id: 'terminal-1', label: 'Entrance' } })

function service(iam: FakeIam, options: { cache?: MemoryTokenCache | null; logger?: CapturingLogger; grants?: FakeGrants } = {}) {
	return createVerifyService({
		manifest: { apps: [contractAppWith(ROWS)] },
		iam,
		revocations: iam,
		issuer: ISSUER,
		cache: options.cache === undefined ? new MemoryTokenCache() : options.cache,
		...(options.logger === undefined ? {} : { logger: options.logger }),
		...(options.grants === undefined ? {} : { grants: options.grants }),
	})
}

async function refusal(response: Response): Promise<{ status: number; type: unknown }> {
	const parsed: unknown = await response.json()
	const error = typeof parsed === 'object' && parsed !== null && 'error' in parsed ? parsed.error : null
	return { status: response.status, type: typeof error === 'object' && error !== null && 'type' in error ? error.type : null }
}

describe('an endpoint that needs a live session', () => {
	test('admits the person signed in to the browser and hands the application the session token', async () => {
		const response = await service(new FakeIam({ mintToken: signedIn }))(verifyRequest(call('/api/mail.send', { cookie: COOKIE })))
		expect(response.status).toBe(204)
		expect(response.headers.get(PROXY_TOKEN_HEADER)).toBe(signedIn.token)
		expect(response.headers.get(ENDPOINT_HEADER)).toBe(`api.mail.send@${SEND.digest}`)
	})

	test("refuses the same person's own key, by name and with the operation's requirement", async () => {
		const logger = new CapturingLogger()
		const response = await service(new FakeIam({ mintFromKey: personalKey }), { logger })(verifyRequest(call('/api/mail.send', { bearer: KEY })))
		expect(response.status).toBe(403)
		expect(response.headers.get('content-type')).toContain('application/json')
		expect(await response.json()).toEqual({ error: { type: 'session_required', message: SESSION_REQUIRED_MESSAGE } })
		expect(logger.lines.at(-1)?.fields).toMatchObject({ reason: 'session_required', status: 403 })
	})

	test('refuses the key again from the cache, and a key never reads the session cached beside it', async () => {
		const iam = new FakeIam({ mintFromKey: personalKey, mintToken: signedIn })
		const proxy = service(iam)
		expect((await proxy(verifyRequest(call('/api/mail.send', { cookie: COOKIE })))).status).toBe(204)
		for (let attempt = 0; attempt < 2; attempt++) {
			expect(await refusal(await proxy(verifyRequest(call('/api/mail.send', { bearer: KEY }))))).toEqual({ status: 403, type: 'session_required' })
		}
		expect(iam.mintFromKeyCalls).toBe(1)
		// The key serves what needs no session as before, and the session still serves both.
		expect((await proxy(verifyRequest(call('/api/mail.list', { bearer: KEY })))).status).toBe(204)
		expect((await proxy(verifyRequest(call('/api/mail.send', { cookie: COOKIE })))).status).toBe(204)
		expect(iam.mintTokenCalls).toBe(1)
	})

	test('lets the key decide when a request carries both the key and a valid cookie', async () => {
		const iam = new FakeIam({ mintFromKey: personalKey, mintToken: signedIn })
		const response = await service(iam)(verifyRequest(call('/api/mail.send', { bearer: KEY, cookie: COOKIE })))
		expect(await refusal(response)).toEqual({ status: 403, type: 'session_required' })
		expect(iam.mintTokenCalls).toBe(0)
	})

	test('refuses a key whose token claims a session, and a session whose token does not', async () => {
		// Neither is what IAM signs; the row needs the cookie and the claim, not one of them.
		const claimed = new FakeIam({ mintFromKey: signedIn })
		expect(await refusal(await service(claimed)(verifyRequest(call('/api/mail.send', { bearer: KEY }))))).toMatchObject({
			type: 'session_required',
		})
		const unclaimed = new FakeIam({ mintToken: personalKey })
		expect(await refusal(await service(unclaimed)(verifyRequest(call('/api/mail.send', { cookie: COOKIE }))))).toMatchObject({
			type: 'session_required',
		})
	})

	test('refuses a session asserted at a terminal', async () => {
		const response = await service(new FakeIam({ mintToken: terminal }))(verifyRequest(call('/api/mail.send', { cookie: COOKIE })))
		expect(await refusal(response)).toEqual({ status: 403, type: 'session_required' })
	})

	test('refuses a machine, an agent and a connector by their caller kind', async () => {
		const answer = async (iam: FakeIam) => (await service(iam)(verifyRequest(call('/api/mail.send', { bearer: KEY })))).text()
		expect(await answer(new FakeIam({ mintFromKey: await minted({ type: 'service' }) }))).toBe('forbidden')
		expect(await answer(new FakeIam({ mintFromKey: await minted({ type: 'app', workload: 'shop' }) }))).toBe('forbidden')
		const scope = parseAgentScope('write')
		if (scope === null) throw new Error('write is a scope')
		// No row lists `agent`, so its bearer is not even exchanged; a token that acts for one is refused by its kind.
		const agent = await minted({ act: { sub: AGENT_CLIENT_ID, grant: 'grant-1', scope } })
		const grants = new FakeGrants(agent)
		const exchanged = await service(new FakeIam(), { grants })(verifyRequest(call('/api/mail.send', { bearer: 'not-a-key' })))
		expect(exchanged.status).toBe(401)
		expect(grants.seen).toEqual([])
		const logger = new CapturingLogger()
		await service(new FakeIam({ mintToken: agent }), { logger })(verifyRequest(call('/api/mail.send', { cookie: COOKIE })))
		expect(logger.lines.at(-1)?.fields).toMatchObject({ reason: 'caller_kind' })
	})

	test('keeps every other refusal of a signed-in person as it was', async () => {
		const iam = () => new FakeIam({ mintToken: signedIn })
		const crossSite = new CapturingLogger()
		await service(iam(), { logger: crossSite })(
			verifyRequest(call('/api/mail.send', { cookie: COOKIE, headers: { 'Sec-Fetch-Site': 'cross-site' } })),
		)
		expect(crossSite.lines.at(-1)?.fields).toMatchObject({ reason: 'cross_site', status: 403 })
		const lacking = new CapturingLogger()
		const nothing = new FakeIam({ mintToken: await minted({ sessionId: SESSION_ID, permissions: [] }) })
		await service(nothing, { logger: lacking })(verifyRequest(call('/api/mail.send', { cookie: COOKIE })))
		expect(lacking.lines.at(-1)?.fields).toMatchObject({ reason: 'insufficient_permission', status: 403 })
		const anonymous = await service(iam())(verifyRequest(call('/api/mail.send', { headers: { 'Sec-Fetch-Mode': 'cors' } })))
		expect(anonymous.status).toBe(401)
		expect(await anonymous.json()).toMatchObject({ error: { type: 'auth', loginUrl: expect.stringContaining('/auth/login') } })
	})

	test('answers a navigation with the page of its status, not the envelope', async () => {
		const page = { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' }
		const response = await service(new FakeIam({ mintToken: terminal }))(
			verifyRequest({ method: 'GET', path: '/api/mail.revealed', cookie: COOKIE, headers: page }),
		)
		expect(response.status).toBe(403)
		expect(response.headers.get('content-type')).toContain('text/html')
	})
})

/** A session's token as an IAM older than the `sid` claim signs it. */
const older = await signRawClaims({
	iss: ISSUER,
	aud: APP,
	sub: 'user-1',
	iat: Math.floor(Date.now() / 1000),
	exp: Math.floor(Date.now() / 1000) + 300,
	perms: [{ action: 'demo.read', scope: null, source: 'grant' }],
	label: 'a@b.cz',
	ptype: 'user',
	session: true,
})

describe('a token cached before IAM named its session', () => {
	test('is minted anew once, for the endpoint that needs the session only', async () => {
		const cache = new MemoryTokenCache()
		cache.set(cacheKey(APP, 'session', 'cookie-value'), { token: older, expiresAt: Math.floor(Date.now() / 1000) + 300 })
		const iam = new FakeIam({ mintToken: signedIn })
		const proxy = service(iam, { cache })
		expect((await proxy(verifyRequest(call('/api/mail.list', { cookie: COOKIE })))).headers.get(PROXY_TOKEN_HEADER)).toBe(older)
		expect(iam.mintTokenCalls).toBe(0)
		expect((await proxy(verifyRequest(call('/api/mail.send', { cookie: COOKIE })))).headers.get(PROXY_TOKEN_HEADER)).toBe(signedIn.token)
		expect((await proxy(verifyRequest(call('/api/mail.send', { cookie: COOKIE })))).status).toBe(204)
		expect(iam.mintTokenCalls).toBe(1)
	})

	test('is refused while IAM still does not name it: the proxy asks once per request and never guesses', async () => {
		const answer: MintTokenResult = { ok: true, token: older, expiresAt: Math.floor(Date.now() / 1000) + 300 }
		const iam = new FakeIam({ mintToken: answer })
		const proxy = service(iam)
		expect(await refusal(await proxy(verifyRequest(call('/api/mail.send', { cookie: COOKIE }))))).toMatchObject({ type: 'session_required' })
		expect(iam.mintTokenCalls).toBe(1)
	})

	test('keeps serving the other endpoints while IAM does not answer the new mint', async () => {
		const cache = new MemoryTokenCache()
		cache.set(cacheKey(APP, 'session', 'cookie-value'), { token: older, expiresAt: Math.floor(Date.now() / 1000) + 300 })
		const iam = new FakeIam({
			mintToken: () => {
				throw new Error('IAM is down')
			},
		})
		const proxy = service(iam, { cache })
		expect((await proxy(verifyRequest(call('/api/mail.send', { cookie: COOKIE })))).status).toBe(503)
		const other = await proxy(verifyRequest(call('/api/mail.list', { cookie: COOKIE })))
		expect(other.headers.get(PROXY_TOKEN_HEADER)).toBe(older)
		expect(iam.mintTokenCalls).toBe(1)
	})

	test('is dropped once IAM refuses the session', async () => {
		const cache = new MemoryTokenCache()
		cache.set(cacheKey(APP, 'session', 'cookie-value'), { token: older, expiresAt: Math.floor(Date.now() / 1000) + 300 })
		const proxy = service(new FakeIam({ mintToken: { ok: false, reason: 'invalid_session' } }), { cache })
		for (const path of ['/api/mail.send', '/api/mail.list']) {
			expect((await proxy(verifyRequest(call(path, { cookie: COOKIE, headers: { 'Sec-Fetch-Mode': 'cors' } })))).status).toBe(401)
		}
	})
})

describe('the row of the manifest', () => {
	const row = (fields: Partial<EndpointRow>) => {
		const { digest: _digest, ...rules } = { ...SEND, ...fields }
		return { ...rules, digest: `sha256:${'0'.repeat(64)}` }
	}
	const problems = (value: unknown) => {
		const parsed = proxyEndpointRowSchema.safeParse(value)
		return parsed.success ? [] : parsed.error.issues.map((issue) => issue.message)
	}

	test('its digest covers the field, so an application and its proxy cannot disagree on it', () => {
		const { session: _session, digest: _digest, ...plain } = { ...SEND, session: undefined }
		expect(requirementDigest({ ...plain, delegation: null })).not.toBe(SEND.digest)
		expect(proxyEndpointRowSchema.safeParse(SEND).success).toBe(true)
		expect(problems({ ...plain, digest: SEND.digest })).not.toEqual([])
	})

	test('refuses the field on a row another caller, another origin or no person reaches, and any other value', () => {
		const refused = "only a query or a mutation whose one caller is 'human', called from its own origin, requires a live session"
		expect(problems(row({ callers: ['human', 'machine'] }))).toContain(refused)
		expect(problems(row({ callers: ['human', 'agent'] }))).toContain(refused)
		expect(problems(row({ callers: ['machine'] }))).toContain(refused)
		expect(problems(row({ crossOrigin: 'environment' }))).toContain(refused)
		expect(problems({ ...SEND, kind: 'spa' })).toContain(refused)
		expect(problems({ ...SEND, session: 'recent' })).not.toEqual([])
		expect(problems({ ...SEND, kind: 'public', callers: [], requirement: null })).not.toEqual([])
	})
})
