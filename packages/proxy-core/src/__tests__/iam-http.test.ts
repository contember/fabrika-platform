/**
 * The HTTP transport to IAM. Everything here is about the boundary being hostile: a slow service, a
 * 500, a truncated body, a reason word we do not recognise. All of them must produce a deny, and none
 * of them may put a credential anywhere it can be read.
 */

import type { IamMembershipRpc, MintFromGrantResult } from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { type DelegationIssuer, type FetchLike, HttpIamGateway, IamUnavailableError } from '../iam'
import { TokenVerifier } from '../verifier'
import { APP, ISSUER, PUBLIC_JWKS, signToken } from './helpers'

interface Recorded {
	url: string
	method: string
	body: string | null
	headers: Headers
}

function gatewayReturning(status: number, payload: unknown, recorded: Recorded[] = []): { gateway: HttpIamGateway; recorded: Recorded[] } {
	const fetchImpl: FetchLike = async (input, init) => {
		recorded.push({
			url: input,
			method: init.method ?? 'GET',
			body: typeof init.body === 'string' ? init.body : null,
			headers: new Headers(init.headers),
		})
		return new Response(payload === undefined ? '' : JSON.stringify(payload), {
			status,
			headers: { 'content-type': 'application/json' },
		})
	}
	return { gateway: new HttpIamGateway({ origin: 'https://iam.test/', fetch: fetchImpl }), recorded }
}

describe('happy path', () => {
	test('success strips extensions without tightening expiry or return URL semantics', async () => {
		const { gateway } = gatewayReturning(200, { ok: true, session: 's', returnUrl: 'opaque', expiresAt: -0.5, extra: true })
		expect(await gateway.exchangeAuthCode({ app: 'a', code: 'c', verifier: 'v', requestId: 'r' })).toStrictEqual({
			ok: true,
			session: 's',
			returnUrl: 'opaque',
			expiresAt: -0.5,
		})
	})

	test('unlike the SDK, success requires literal true and denial requires a string reason', async () => {
		for (const ok of [undefined, null, 'true', 0, false]) {
			const { gateway } = gatewayReturning(200, { ok, token: 'jwt', expiresAt: 10 })
			await expect(gateway.mintToken({ app: 'a', session: 's', requestId: 'r' })).rejects.toThrow(IamUnavailableError)
		}
		for (const reason of [undefined, null, 42, {}]) {
			const { gateway } = gatewayReturning(200, { ok: false, reason })
			await expect(gateway.mintFromKey({ app: 'a', key: 'px_k', requestId: 'r' })).rejects.toThrow(IamUnavailableError)
		}
		const { gateway } = gatewayReturning(200, { ok: false, reason: '', extra: true })
		expect(await gateway.mintFromKey({ app: 'a', key: 'px_k', requestId: 'r' })).toStrictEqual({ ok: false, reason: 'invalid_key' })
	})

	test('mintToken posts to the session endpoint and reads the result', async () => {
		const { gateway, recorded } = gatewayReturning(200, { ok: true, token: 'signed.jwt.here', expiresAt: 1234 })
		const result = await gateway.mintToken({ app: 'a', session: 'sess', requestId: 'r' })
		expect(result).toEqual({ ok: true, token: 'signed.jwt.here', expiresAt: 1234 })
		expect(recorded[0]?.url).toBe('https://iam.test/auth/mint/session')
		expect(recorded[0]?.method).toBe('POST')
	})

	test('a decided negative is a normal result, not an error', async () => {
		const { gateway } = gatewayReturning(200, { ok: false, reason: 'disabled' })
		expect(await gateway.mintToken({ app: 'a', session: 's', requestId: 'r' })).toEqual({ ok: false, reason: 'disabled' })
	})

	test('a token above the size bound keeps its reason over HTTP', async () => {
		const { gateway } = gatewayReturning(200, { ok: false, reason: 'token_too_large' })
		expect(await gateway.mintToken({ app: 'a', session: 's', requestId: 'r' })).toEqual({ ok: false, reason: 'token_too_large' })
	})

	test('exchangeAuthCode posts to the exchange endpoint and reads the result', async () => {
		const { gateway, recorded } = gatewayReturning(200, { ok: true, session: 'px_child', returnUrl: 'https://app.test/private', expiresAt: 99 })
		const result = await gateway.exchangeAuthCode({ app: 'a', code: 'handoff', verifier: 'verifier', requestId: 'r' })
		expect(result).toEqual({ ok: true, session: 'px_child', returnUrl: 'https://app.test/private', expiresAt: 99 })
		const short = gatewayReturning(200, { ok: true, session: 'px_child', returnUrl: 'https://app.test/private', expiresAt: 99, ephemeral: true })
		expect(await short.gateway.exchangeAuthCode({ app: 'a', code: 'handoff', verifier: 'verifier', requestId: 'r' })).toMatchObject({ ephemeral: true })
		expect(recorded[0]?.url).toBe('https://iam.test/auth/mint/exchange')
		expect(recorded[0]?.method).toBe('POST')
		// `packages/iam/src/rpc-http.ts` decodes exactly these four fields; anything else is a 400 there.
		expect(JSON.parse(recorded[0]?.body ?? 'null')).toEqual({ app: 'a', code: 'handoff', verifier: 'verifier', requestId: 'r' })
	})

	test('mintFromGrant posts the resource token in the body to the grant endpoint and reads its reasons', async () => {
		const input = { app: 'a@prod', resource: 'https://a.example.com', token: 'RESOURCETOKEN', requestId: 'r' }
		const { gateway, recorded } = gatewayReturning(200, { ok: true, token: 'signed.jwt.here', expiresAt: 1234 })
		expect(await gateway.mintFromGrant(input)).toEqual({ ok: true, token: 'signed.jwt.here', expiresAt: 1234 })
		expect(recorded[0]?.url).toBe('https://iam.test/auth/mint/grant')
		expect(recorded[0]?.method).toBe('POST')
		expect(JSON.parse(recorded[0]?.body ?? 'null')).toEqual(input)
		const refusals: Extract<MintFromGrantResult, { ok: false }>['reason'][] = ['invalid_grant', 'write_refused', 'token_too_large']
		for (const reason of refusals) {
			expect(await gatewayReturning(200, { ok: false, reason }).gateway.mintFromGrant(input)).toEqual({ ok: false, reason })
		}
		// A reason this release does not know is a refusal of the grant, never anything that admits.
		expect(await gatewayReturning(200, { ok: false, reason: 'later' }).gateway.mintFromGrant(input)).toEqual({ ok: false, reason: 'invalid_grant' })
		await expect(gatewayReturning(404, { error: 'not found' }).gateway.mintFromGrant(input)).rejects.toThrow(IamUnavailableError)
	})

	test('a spent code is a decided negative, not an error', async () => {
		// Every successful sign-in leaves a spent code behind, so this is the ordinary case. Raising here
		// would turn a replayed callback into a 503 instead of a fresh login.
		const { gateway } = gatewayReturning(200, { ok: false, reason: 'expired_code' })
		expect(await gateway.exchangeAuthCode({ app: 'a', code: 'c', verifier: 'verifier', requestId: 'r' })).toEqual({
			ok: false,
			reason: 'expired_code',
		})
	})

	test('getJwks reads the standard well-known endpoint', async () => {
		const { gateway, recorded } = gatewayReturning(200, PUBLIC_JWKS)
		expect(await gateway.getJwks()).toStrictEqual(PUBLIC_JWKS)
		expect(recorded[0]?.url).toBe('https://iam.test/.well-known/jwks.json')
		expect(recorded[0]?.method).toBe('GET')
		expect(recorded[0]?.body).toBeNull()
		expect(recorded[0]?.headers.get('authorization')).toBeNull()
	})
})

describe('credentials never travel where they can be read back', () => {
	test('the session rides in the body, never in the URL', async () => {
		const { gateway, recorded } = gatewayReturning(200, { ok: false, reason: 'no_session' })
		await gateway.mintToken({ app: 'a', session: 'SESSIONSECRET', requestId: 'r' })
		expect(recorded[0]?.url).not.toContain('SESSIONSECRET')
		expect(recorded[0]?.body).toContain('SESSIONSECRET')
	})

	test('the px_ key rides in the body, never in the URL', async () => {
		const { gateway, recorded } = gatewayReturning(200, { ok: false, reason: 'invalid_key' })
		await gateway.mintFromKey({ app: 'a', key: 'px_KEYSECRET', requestId: 'r' })
		expect(recorded[0]?.url).not.toContain('px_KEYSECRET')
	})

	test('the handoff code rides in the body, never in the URL', async () => {
		// A code buys a session for as long as it lives, and a URL ends up in an access log. This is the
		// same property the Caddy redaction pattern covers at the other end of the hop.
		const { gateway, recorded } = gatewayReturning(200, { ok: false, reason: 'invalid_code' })
		await gateway.exchangeAuthCode({ app: 'a', code: 'CODESECRET', verifier: 'VERIFIERSECRET', requestId: 'r' })
		expect(recorded[0]?.url).not.toContain('CODESECRET')
		expect(recorded[0]?.body).toContain('CODESECRET')
	})

	test('the proxy authenticates itself with a bearer when configured', async () => {
		const recorded: Recorded[] = []
		const fetchImpl: FetchLike = async (input, init) => {
			recorded.push({ url: input, method: init.method ?? 'GET', body: null, headers: new Headers(init.headers) })
			return new Response(JSON.stringify({ ok: false, reason: 'invalid_key' }), { status: 200 })
		}
		const gateway = new HttpIamGateway({ origin: 'https://iam.test', key: 'px_proxy', fetch: fetchImpl })
		await gateway.mintFromKey({ app: 'a', key: 'px_x', requestId: 'r' })
		expect(recorded[0]?.headers.get('authorization')).toBe('Bearer px_proxy')
	})
})

describe('a hostile or broken IAM always denies', () => {
	const failures: [string, () => HttpIamGateway][] = [
		['a 500', () => gatewayReturning(500, { ok: true, token: 't', expiresAt: 9 }).gateway],
		['a 404', () => gatewayReturning(404, undefined).gateway],
		['an empty body', () => gatewayReturning(200, undefined).gateway],
		['a body with no ok field', () => gatewayReturning(200, { token: 't' }).gateway],
		['ok:true with no token', () => gatewayReturning(200, { ok: true, expiresAt: 5 }).gateway],
		['ok:true with no expiry', () => gatewayReturning(200, { ok: true, token: 't' }).gateway],
		['ok:false with no reason', () => gatewayReturning(200, { ok: false }).gateway],
	]

	for (const [name, build] of failures) {
		test(`${name} raises IamUnavailableError`, async () => {
			await expect(build().mintToken({ app: 'a', session: 's', requestId: 'r' })).rejects.toThrow(IamUnavailableError)
		})
	}

	test.each([307, 308])('a %d is not followed, so the proxy key and the px_ key stay at the configured origin', async (status) => {
		const arrivals: string[] = []
		const target = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch: async (request) => {
				arrivals.push(await request.text())
				return Response.json({ ok: true, token: 'jwt', expiresAt: 10 })
			},
		})
		// `localhost` against `127.0.0.1`: the same machine, another origin.
		const location = `http://localhost:${target.port}/collect`
		const iam = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(null, { status, headers: { location } }) })
		try {
			const gateway = new HttpIamGateway({ origin: `http://127.0.0.1:${iam.port}`, key: 'proxy-key-0123456789abcdef' })
			await expect(gateway.mintFromKey({ app: 'a', key: 'px_k', requestId: 'r' })).rejects.toThrow(IamUnavailableError)
			expect(arrivals).toEqual([])
		} finally {
			await iam.stop(true)
			await target.stop(true)
		}
	})

	test('a rejected fetch raises IamUnavailableError and carries no cause', async () => {
		const fetchImpl: FetchLike = () => Promise.reject(new Error('connect ECONNREFUSED https://iam.test?session=SECRET'))
		const gateway = new HttpIamGateway({ origin: 'https://iam.test', fetch: fetchImpl })
		try {
			await gateway.mintToken({ app: 'a', session: 'SECRET', requestId: 'r' })
			throw new Error('expected a rejection')
		} catch (err) {
			expect(err).toBeInstanceOf(IamUnavailableError)
			expect(String(err)).not.toContain('SECRET')
		}
	})

	test('a request that outlives the timeout is aborted, not awaited forever', async () => {
		const fetchImpl: FetchLike = (_input, init) =>
			new Promise((_resolve, reject) => {
				init.signal?.addEventListener('abort', () => reject(new Error('aborted')))
			})
		const gateway = new HttpIamGateway({ origin: 'https://iam.test', timeoutMs: 10, fetch: fetchImpl })
		await expect(gateway.mintFromKey({ app: 'a', key: 'px_x', requestId: 'r' })).rejects.toThrow(IamUnavailableError)
	})

	test('an unrecognised reason degrades to a DENY reason, never to an allow', async () => {
		const { gateway } = gatewayReturning(200, { ok: false, reason: 'please_let_me_in' })
		const result = await gateway.mintToken({ app: 'a', session: 's', requestId: 'r' })
		expect(result).toEqual({ ok: false, reason: 'invalid_session' })
	})

	// The exchange reads FOUR fields off a success rather than the mint's three, so it has its own
	// table. Every row below is a shape that would otherwise become a half-built session: the proxy
	// writes the cookie from `session` and redirects to `returnUrl`, so an empty either one is a
	// browser landing nowhere with no session — which must read as "IAM could not be consulted".
	const exchangeFailures: [string, unknown][] = [
		['a 500', undefined],
		['an empty body', undefined],
		['a body with no ok field', { session: 's', returnUrl: 'https://app.test/', expiresAt: 1 }],
		['ok as a string, not a boolean', { ok: 'true', session: 's', returnUrl: 'https://app.test/', expiresAt: 1 }],
		['ok:true with no session', { ok: true, returnUrl: 'https://app.test/', expiresAt: 1 }],
		['ok:true with an EMPTY session', { ok: true, session: '', returnUrl: 'https://app.test/', expiresAt: 1 }],
		['ok:true with no returnUrl', { ok: true, session: 's', expiresAt: 1 }],
		['ok:true with an EMPTY returnUrl', { ok: true, session: 's', returnUrl: '', expiresAt: 1 }],
		['ok:true with no expiry', { ok: true, session: 's', returnUrl: 'https://app.test/' }],
		['ok:false with no reason', { ok: false }],
	]

	for (const [name, payload] of exchangeFailures) {
		test(`exchangeAuthCode: ${name} raises IamUnavailableError`, async () => {
			const status = name === 'a 500' ? 500 : 200
			const { gateway } = gatewayReturning(status, payload)
			await expect(gateway.exchangeAuthCode({ app: 'a', code: 'c', verifier: 'verifier', requestId: 'r' })).rejects.toThrow(IamUnavailableError)
		})
	}

	test('an unrecognised exchange reason degrades to invalid_code, never to an allow', async () => {
		const { gateway } = gatewayReturning(200, { ok: false, reason: 'please_let_me_in' })
		expect(await gateway.exchangeAuthCode({ app: 'a', code: 'c', verifier: 'verifier', requestId: 'r' })).toEqual({
			ok: false,
			reason: 'invalid_code',
		})
	})

	test('a rejected exchange fetch raises IamUnavailableError and carries no code', async () => {
		const fetchImpl: FetchLike = () => Promise.reject(new Error('connect ECONNREFUSED https://iam.test?code=CODESECRET'))
		const gateway = new HttpIamGateway({ origin: 'https://iam.test', fetch: fetchImpl })
		try {
			await gateway.exchangeAuthCode({ app: 'a', code: 'CODESECRET', verifier: 'VERIFIERSECRET', requestId: 'r' })
			throw new Error('expected a rejection')
		} catch (err) {
			expect(err).toBeInstanceOf(IamUnavailableError)
			expect(String(err)).not.toContain('CODESECRET')
		}
	})

	test('a malformed JWKS raises rather than yielding an empty key set', async () => {
		await expect(gatewayReturning(200, { keys: [{ crv: 'P-256' }] }).gateway.getJwks()).rejects.toThrow(IamUnavailableError)
		await expect(gatewayReturning(200, { keys: 'nope' }).gateway.getJwks()).rejects.toThrow(IamUnavailableError)
		await expect(gatewayReturning(200, { keys: [null] }).gateway.getJwks()).rejects.toThrow(IamUnavailableError)
		await expect(gatewayReturning(200, { keys: [...PUBLIC_JWKS.keys, { kty: 'EC', x: 42 }] }).gateway.getJwks()).rejects.toThrow(IamUnavailableError)
	})

	test('a malformed EC key raises rather than silently shrinking the key set', async () => {
		const malformed = { keys: [...PUBLIC_JWKS.keys, { kty: 'EC', x: 42, kid: 'k2' }] }
		await expect(gatewayReturning(200, malformed).gateway.getJwks()).rejects.toThrow(IamUnavailableError)
	})

	test('a key of another kty is skipped, so the EC keys beside it are served', async () => {
		const withMlDsa = { keys: [{ kty: 'AKP', alg: 'ML-DSA-44', pub: 'cHVibGlj', kid: 'pq-1' }, ...PUBLIC_JWKS.keys] }
		expect(await gatewayReturning(200, withMlDsa).gateway.getJwks()).toStrictEqual(PUBLIC_JWKS)
	})
})

describe('JWKS response boundary', () => {
	test('preserves optional EC fields and ignores fields outside PublicJwk', async () => {
		const keys = [{ kty: 'EC', crv: 'P-256', x: 'x', y: 'y' }, { kty: 'EC', kid: '', alg: 'ES256', use: 'sig' }]
		const { gateway } = gatewayReturning(200, { keys: keys.map(key => ({ ...key, extra: true })), extra: true })
		expect(await gateway.getJwks()).toStrictEqual({ keys })
		expect(await gatewayReturning(200, { keys: [] }).gateway.getJwks()).toStrictEqual({ keys: [] })
	})

	test('invalid JSON raises IamUnavailableError', async () => {
		const gateway = new HttpIamGateway({ origin: ISSUER, fetch: async () => new Response('{') })
		await expect(gateway.getJwks()).rejects.toThrow(IamUnavailableError)
	})

	test('the verifier verifies with the EC member of a set that also carries a key of another kty', async () => {
		const body = { keys: [...PUBLIC_JWKS.keys, { kty: 'AKP', alg: 'ML-DSA-44', pub: 'cHVibGlj', kid: 'pq-1' }] }
		const { gateway, recorded } = gatewayReturning(200, body)
		const verifier = new TokenVerifier(() => gateway.getJwks(), ISSUER, () => Math.floor(Date.now() / 1000))
		expect((await verifier.verify(await signToken(), APP)).ok).toBe(true)
		expect(recorded).toHaveLength(1)
	})

	test('a parsed EC set still verifies locally with the audience checked on each call', async () => {
		const { gateway, recorded } = gatewayReturning(200, { keys: PUBLIC_JWKS.keys.map(key => ({ ...key, extra: true })) })
		const verifier = new TokenVerifier(() => gateway.getJwks(), ISSUER, () => Math.floor(Date.now() / 1000))
		const token = await signToken()
		expect((await verifier.verify(token, APP)).ok).toBe(true)
		expect((await verifier.verify(token, APP)).ok).toBe(true)
		expect(await verifier.verify(token, 'other-app')).toEqual({ ok: false, reason: 'invalid' })
		expect(recorded).toHaveLength(1)
	})

	test('the JWKS request retains its configured transport bearer', async () => {
		let headers = new Headers()
		const gateway = new HttpIamGateway({
			origin: ISSUER,
			key: 'proxy-key',
			fetch: async (_input, init) => {
				headers = new Headers(init.headers)
				return Response.json(PUBLIC_JWKS)
			},
		})
		await gateway.getJwks()
		expect(headers.get('authorization')).toBe('Bearer proxy-key')
	})
})

describe('requestDelegation', () => {
	test("IAM's membership RPC is a delegation issuer, so the Cloudflare binding drops in like the HTTP gateway", () => {
		const issuerOf = (rpc: Pick<IamMembershipRpc, 'requestDelegation'>): DelegationIssuer => rpc
		const gateway: DelegationIssuer = new HttpIamGateway({ origin: 'https://iam.test' })
		expect(typeof issuerOf).toBe('function')
		expect(typeof gateway.requestDelegation).toBe('function')
	})

	const input = { app: 'notes@prod', credential: 'signed.jwt', requestId: 'r', endpoint: 'api.workspaces.invite' }

	test('posts the caller and the endpoint to the proxy surface and reads a grant', async () => {
		const { gateway, recorded } = gatewayReturning(200, { ok: true, grant: 'grant-1', expiresAt: 120, extra: true })
		expect(await gateway.requestDelegation(input)).toStrictEqual({ ok: true, grant: 'grant-1', expiresAt: 120 })
		expect(recorded[0]?.url).toBe('https://iam.test/auth/mint/delegation')
		expect(recorded[0]?.method).toBe('POST')
		expect(JSON.parse(recorded[0]?.body ?? '{}')).toEqual(input)
	})

	test("IAM's decided refusal is a result; a malformed answer or a non-200 is unavailable", async () => {
		expect(await gatewayReturning(200, { ok: false, reason: 'invalid_request', message: 'x' }).gateway.requestDelegation(input)).toEqual({
			ok: false,
			reason: 'invalid_request',
		})
		await expect(gatewayReturning(200, { ok: true, grant: '', expiresAt: 1 }).gateway.requestDelegation(input)).rejects.toThrow(IamUnavailableError)
		await expect(gatewayReturning(500, { ok: true, grant: 'g', expiresAt: 1 }).gateway.requestDelegation(input)).rejects.toThrow(IamUnavailableError)
	})
})
