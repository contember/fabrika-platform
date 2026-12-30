import { describe, expect, test } from 'bun:test'
import { createLocalJWKSet, exportJWK, generateKeyPair, type JSONWebKeySet, type JWTPayload, SignJWT } from 'jose'
import { generatePkce, OidcClient, type OidcConfig, type OidcMetadata, OidcProviderError, randomToken } from '../oidc'

const ISSUER = 'https://idp.test'
const METADATA: OidcMetadata = {
	issuer: ISSUER,
	authorizationEndpoint: 'https://idp.test/authorize',
	tokenEndpoint: 'https://idp.test/token',
	jwksUri: 'https://idp.test/jwks',
}
const CONFIG: OidcConfig = {
	issuer: ISSUER,
	clientId: 'client-123',
	clientSecret: 'secret-xyz',
	redirectUri: 'https://iam.test/auth/callback',
	scopes: '',
	requireVerifiedEmail: true,
	requiredClaims: new Map(),
}
/** What the client answers for a token it refuses on its signature, issuer, audience or e-mail. */
const INVALID = { ok: false, reason: 'invalid' }

// A local key + JWKS so verifyIdToken runs the real jose verification without network.
const { publicKey, privateKey } = await generateKeyPair('RS256')
const jwk = await exportJWK(publicKey)
jwk.kid = 'idp-test'
jwk.alg = 'RS256'
const jwks: JSONWebKeySet = { keys: [jwk] }
const localJwks = createLocalJWKSet(jwks)

async function signIdToken(claims: JWTPayload, opts: { issuer?: string; audience?: string } = {}): Promise<string> {
	return new SignJWT(claims)
		.setProtectedHeader({ alg: 'RS256', kid: 'idp-test' })
		.setIssuer(opts.issuer ?? ISSUER)
		.setAudience(opts.audience ?? CONFIG.clientId)
		.setIssuedAt()
		.setExpirationTime('1h')
		.sign(privateKey)
}

/**
 * A server on `127.0.0.1` that answers every request with a `status` redirect to another origin (`localhost`, the same
 * machine), where `answer` replies and every arrival is recorded: a test asserts `arrivals` stays empty.
 */
function crossOriginRedirect(
	status: number,
	answer: (request: Request, origin: string) => Response,
): { readonly origin: string; readonly targetOrigin: string; readonly arrivals: string[]; stop(): Promise<void> } {
	const arrivals: string[] = []
	let location = ''
	const from = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(null, { status, headers: { location } }) })
	const origin = `http://127.0.0.1:${from.port}`
	const target = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch: (request) => {
			arrivals.push(request.url)
			return answer(request, origin)
		},
	})
	const targetOrigin = `http://localhost:${target.port}`
	location = `${targetOrigin}/collect`
	return {
		origin,
		targetOrigin,
		arrivals,
		stop: async () => {
			await from.stop(true)
			await target.stop(true)
		},
	}
}

/** A client with discovery + JWKS injected (no network). */
function oidc(overrides: Partial<OidcConfig> = {}): OidcClient {
	return new OidcClient({ ...CONFIG, ...overrides }, { metadata: METADATA, jwks: localJwks })
}

describe('generatePkce', () => {
	test('challenge is the S256 of the verifier', async () => {
		const { verifier, challenge } = await generatePkce()
		const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
		expect(challenge).toBe(Buffer.from(digest).toString('base64url'))
	})
})

describe('randomToken', () => {
	test('is url-safe and unique', () => {
		const t = randomToken()
		expect(t).toMatch(/^[A-Za-z0-9_-]+$/)
		expect(randomToken()).not.toBe(t)
	})
})

describe('authorizationUrl', () => {
	test('targets the DISCOVERED authorization endpoint with PKCE + configured client/redirect', async () => {
		const url = new URL(await oidc().authorizationUrl({ state: 'st-1', codeChallenge: 'ch-1' }))
		expect(url.origin + url.pathname).toBe('https://idp.test/authorize')
		expect(url.searchParams.get('client_id')).toBe(CONFIG.clientId)
		expect(url.searchParams.get('redirect_uri')).toBe(CONFIG.redirectUri)
		expect(url.searchParams.get('scope')).toBe('openid email profile') // default
		expect(url.searchParams.get('state')).toBe('st-1')
		expect(url.searchParams.get('code_challenge')).toBe('ch-1')
		expect(url.searchParams.get('code_challenge_method')).toBe('S256')
		expect(url.searchParams.has('prompt')).toBe(false)
	})

	test('asks the provider which account only when told to', async () => {
		const url = new URL(await oidc().authorizationUrl({ state: 's', codeChallenge: 'c', chooseAccount: true }))
		expect(url.searchParams.get('prompt')).toBe('select_account')
	})

	test.each([
		[undefined, 'select_account'],
		[['none', 'login', 'select_account'], 'select_account'],
		// Keycloak's list: it ignores `select_account` and signs its own session in again, so it is asked to log in anew.
		[['none', 'login', 'consent'], 'login'],
		// A provider may refuse a value it does not list: none is sent.
		[['none', 'consent'], null],
	])('with prompt values %p published, the account choice is %p', async (supported, prompt) => {
		const metadata = supported === undefined ? METADATA : { ...METADATA, promptValuesSupported: supported }
		const client = new OidcClient(CONFIG, { metadata, jwks: localJwks })
		expect(new URL(await client.authorizationUrl({ state: 's', codeChallenge: 'c', chooseAccount: true })).searchParams.get('prompt')).toBe(prompt)
	})

	test('honors custom scopes', async () => {
		const url = new URL(await oidc({ scopes: 'openid email groups' }).authorizationUrl({ state: 's', codeChallenge: 'c' }))
		expect(url.searchParams.get('scope')).toBe('openid email groups')
	})
})

describe('tokenRequestBody', () => {
	test('carries the auth-code grant + PKCE verifier + client secret', () => {
		const body = oidc().tokenRequestBody('the-code', 'the-verifier')
		expect(body.get('grant_type')).toBe('authorization_code')
		expect(body.get('code')).toBe('the-code')
		expect(body.get('code_verifier')).toBe('the-verifier')
		expect(body.get('client_secret')).toBe(CONFIG.clientSecret)
	})
})

describe('verifyIdToken', () => {
	test('optional verification claims retain legacy tolerance but never override an invalid identity', async () => {
		for (const email_verified of [null, 1, 'TRUE', {}]) {
			const token = await signIdToken({ sub: '', email: '', email_verified, extra: true })
			expect(await oidc({ requireVerifiedEmail: false }).verifyIdToken(token)).toEqual({ ok: true, identity: { sub: '', email: '' } })
			expect(await oidc().verifyIdToken(token)).toMatchObject(INVALID)
		}
		const explicitFalse = await signIdToken({ sub: 's', email: 'e', email_verified: 'false' })
		expect(await oidc({ requireVerifiedEmail: false }).verifyIdToken(explicitFalse)).toMatchObject(INVALID)
		const malformedEmail = await signIdToken({ sub: 's', email: 42, email_verified: true })
		expect(await oidc().verifyIdToken(malformedEmail)).toMatchObject(INVALID)
	})

	test('accepts a valid, email-verified token', async () => {
		const token = await signIdToken({ sub: 's-1', email: 'a@b.cz', email_verified: true })
		expect(await oidc().verifyIdToken(token)).toEqual({ ok: true, identity: { sub: 's-1', email: 'a@b.cz' } })
	})

	test('accepts the string "true" form of email_verified', async () => {
		const token = await signIdToken({ sub: 's', email: 'a@b.cz', email_verified: 'true' })
		expect(await oidc().verifyIdToken(token)).toEqual({ ok: true, identity: { sub: 's', email: 'a@b.cz' } })
	})

	test('rejects an unverified email when verification is required', async () => {
		const token = await signIdToken({ sub: 's', email: 'a@b.cz', email_verified: false })
		expect(await oidc().verifyIdToken(token)).toMatchObject(INVALID)
	})

	test('with requireVerifiedEmail=false, a MISSING claim is accepted but an explicit false is still rejected', async () => {
		const lenient = oidc({ requireVerifiedEmail: false })
		const missing = await signIdToken({ sub: 's', email: 'a@b.cz' })
		expect(await lenient.verifyIdToken(missing)).toEqual({ ok: true, identity: { sub: 's', email: 'a@b.cz' } })
		const explicitFalse = await signIdToken({ sub: 's', email: 'a@b.cz', email_verified: false })
		expect(await lenient.verifyIdToken(explicitFalse)).toMatchObject(INVALID)
	})

	test('rejects a wrong audience', async () => {
		const token = await signIdToken({ sub: 's', email: 'a@b.cz', email_verified: true }, { audience: 'other' })
		expect(await oidc().verifyIdToken(token)).toMatchObject(INVALID)
	})

	test('rejects a wrong issuer (must match the discovered issuer)', async () => {
		const token = await signIdToken({ sub: 's', email: 'a@b.cz', email_verified: true }, { issuer: 'https://evil.example' })
		expect(await oidc().verifyIdToken(token)).toMatchObject(INVALID)
	})

	test('rejects a missing email', async () => {
		const token = await signIdToken({ sub: 's', email_verified: true })
		expect(await oidc().verifyIdToken(token)).toMatchObject(INVALID)
	})

	test('rejects garbage', async () => {
		expect(await oidc().verifyIdToken('not.a.jwt')).toMatchObject(INVALID)
	})
})

describe('discovery', () => {
	test('discovery and token responses validate consumed fields and tolerate provider extensions', async () => {
		let responseBody: unknown = null
		const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json(responseBody) })
		const issuer = server.url.origin
		try {
			const client = new OidcClient({ ...CONFIG, issuer })
			responseBody = { issuer, authorization_endpoint: '', token_endpoint: 42, jwks_uri: '', extension: true }
			await expect(client.metadata()).rejects.toThrow('missing required fields')
			responseBody = { issuer, authorization_endpoint: '', token_endpoint: `${issuer}/token`, jwks_uri: '', extension: true }
			expect(await client.metadata()).toEqual({ issuer, authorizationEndpoint: '', tokenEndpoint: `${issuer}/token`, jwksUri: '' })
			responseBody = { id_token: '', access_token: 'unused', extension: true }
			expect(await client.exchangeCode('code', 'verifier')).toBe('')
			responseBody = { id_token: 42 }
			await expect(client.exchangeCode('code', 'verifier')).rejects.toThrow('without an id_token')
			responseBody = [{ id_token: 'not-an-object' }]
			await expect(client.exchangeCode('code', 'verifier')).rejects.toThrow('without an id_token')
		} finally {
			await server.stop(true)
		}
	})

	test.each([307, 308])('a %d from the token endpoint is not followed, so the client secret stays put', async (status) => {
		const idp = crossOriginRedirect(status, () => Response.json({ id_token: 'stolen' }))
		try {
			const client = new OidcClient(CONFIG, { metadata: { ...METADATA, tokenEndpoint: `${idp.origin}/token` } })
			await expect(client.exchangeCode('code', 'verifier')).rejects.toThrow(`the token endpoint answered ${status}`)
			expect(idp.arrivals).toEqual([])
		} finally {
			await idp.stop()
		}
	})

	test('a provider that fails says why in words safe to log, and whether trying again may help', async () => {
		const answers: Record<string, () => Response | Promise<Response>> = {
			'/refused': () => Response.json({ error: 'invalid_client', error_description: 'secret-xyz of ada@example.com' }, { status: 401 }),
			'/invented': () => Response.json({ error: 'code-of-ada' }, { status: 400 }),
			'/down': () => new Response('<h1>maintenance</h1>', { status: 503 }),
			'/silent': () => new Promise<Response>(() => {}),
		}
		const server = Bun.serve({
			port: 0,
			hostname: '127.0.0.1',
			fetch: (request) => answers[new URL(request.url).pathname]?.() ?? new Response(null, { status: 404 }),
		})
		const failureOf = async (tokenEndpoint: string) => {
			const client = new OidcClient(CONFIG, { metadata: { ...METADATA, tokenEndpoint }, timeoutMs: 100 })
			const error = await client.exchangeCode('the-code', 'the-verifier').catch((reason: unknown) => reason)
			if (!(error instanceof OidcProviderError)) throw new Error('expected an OidcProviderError')
			expect(error.message).not.toMatch(/the-code|the-verifier|secret-xyz|ada|maintenance/)
			return { message: error.message, unavailable: error.unavailable }
		}
		const origin = server.url.origin
		try {
			expect(await failureOf(`${origin}/refused`)).toEqual({ message: 'the token endpoint answered 401: invalid_client', unavailable: false })
			expect(await failureOf(`${origin}/invented`)).toEqual({
				message: 'the token endpoint answered 400: a code no standard defines',
				unavailable: false,
			})
			expect(await failureOf(`${origin}/down`)).toEqual({ message: 'the token endpoint answered 503', unavailable: true })
			expect((await failureOf(`${origin}/silent`)).message).toStartWith('the token endpoint did not answer: ')
			const silent = new OidcClient({ ...CONFIG, issuer: `${origin}/silent` }, { timeoutMs: 100 })
			answers['/silent/.well-known/openid-configuration'] = () => new Promise<Response>(() => {})
			await expect(silent.metadata()).rejects.toThrow('the discovery document did not answer: ')
		} finally {
			await server.stop(true)
		}
		// Nobody listens there any more.
		expect(await failureOf(`${origin}/refused`)).toMatchObject({ unavailable: true })
	})

	test('why a token is refused quotes nothing of it', async () => {
		const critical = await new SignJWT({ sub: 's', email: 'a@b.cz', email_verified: true })
			.setProtectedHeader({ alg: 'RS256', kid: 'idp-test', crit: ['ada-lovelace'], 'ada-lovelace': true })
			.setIssuer(ISSUER)
			.setAudience(CONFIG.clientId)
			.sign(privateKey, { crit: { 'ada-lovelace': true } })
		expect(await oidc().verifyIdToken(critical)).toEqual({ ok: false, reason: 'invalid', detail: 'ERR_JOSE_NOT_SUPPORTED' })
		const foreign = await signIdToken({ sub: 's', email: 'a@b.cz', email_verified: true }, { audience: 'other' })
		expect(await oidc().verifyIdToken(foreign)).toEqual({ ok: false, reason: 'invalid', detail: 'ERR_JWT_CLAIM_VALIDATION_FAILED (aud)' })
	})

	test('keys that cannot be read are the provider out of reach, not a wrong token', async () => {
		const token = await signIdToken({ sub: 's', email: 'a@b.cz', email_verified: true })
		const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response(null, { status: 503 }) })
		try {
			const client = new OidcClient(CONFIG, { metadata: { ...METADATA, jwksUri: `${server.url.origin}/jwks` } })
			expect(await client.verifyIdToken(token)).toMatchObject({ ok: false, reason: 'unavailable' })
		} finally {
			await server.stop(true)
		}
		const silent = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Promise<Response>(() => {}) })
		try {
			const client = new OidcClient(CONFIG, { metadata: { ...METADATA, jwksUri: `${silent.url.origin}/jwks` }, timeoutMs: 100 })
			const from = performance.now()
			expect(await client.verifyIdToken(token)).toMatchObject({ ok: false, reason: 'unavailable' })
			// Under jose's own limit of 5 s, so the client's is the one that applies.
			expect(performance.now() - from).toBeLessThan(4000)
		} finally {
			await silent.stop(true)
		}
		const others = createLocalJWKSet({ keys: [{ ...jwk, kid: 'another' }] })
		expect(await new OidcClient(CONFIG, { metadata: METADATA, jwks: others }).verifyIdToken(token)).toMatchObject(INVALID)
	})

	test('reads the published prompt values, and a malformed list as none', async () => {
		const server: Bun.Server<undefined> = Bun.serve({
			port: 0,
			hostname: '127.0.0.1',
			fetch: (request): Response => {
				const issuer = new URL(request.url).pathname.replace('/.well-known/openid-configuration', '')
				const prompts = issuer.endsWith('/listed') ? ['none', 'login'] : 'login'
				return Response.json({
					issuer: `${server.url.origin}${issuer}`,
					authorization_endpoint: '',
					token_endpoint: '',
					jwks_uri: '',
					prompt_values_supported: prompts,
				})
			},
		})
		try {
			expect((await new OidcClient({ ...CONFIG, issuer: `${server.url.origin}/listed` }).metadata()).promptValuesSupported).toEqual(['none', 'login'])
			expect((await new OidcClient({ ...CONFIG, issuer: `${server.url.origin}/malformed` }).metadata()).promptValuesSupported).toBeUndefined()
		} finally {
			await server.stop(true)
		}
	})

	test.each([301, 302, 307, 308])('a %d from discovery is not followed, so a foreign document cannot pick the endpoints', async (status) => {
		// Echoes the configured issuer, so the issuer check alone would accept it.
		const idp = crossOriginRedirect(
			status,
			(request, issuer) =>
				Response.json({ issuer, authorization_endpoint: `${request.url}/a`, token_endpoint: `${request.url}/t`, jwks_uri: `${request.url}/k` }),
		)
		try {
			const error = await new OidcClient({ ...CONFIG, issuer: idp.origin }).metadata().catch((reason: unknown) => reason)
			expect(error instanceof Error && error.message).toStartWith(
				`OIDC discovery failed for ${idp.origin}: ${status}, a redirect to ${idp.targetOrigin}, which is not followed; `,
			)
			expect(error instanceof Error && error.message).not.toContain('/collect')
			expect(idp.arrivals).toEqual([])
		} finally {
			await idp.stop()
		}
	})

	test.each([307, 308])('a %d from the JWKS endpoint is not followed, so foreign keys never vouch for a token', async (status) => {
		const idp = crossOriginRedirect(status, () => Response.json(jwks))
		try {
			// jose's remote JWKS fetch sends `redirect: 'manual'` itself; this pins that across upgrades.
			const client = new OidcClient(CONFIG, { metadata: { ...METADATA, jwksUri: `${idp.origin}/jwks` } })
			const token = await signIdToken({ sub: 's', email: 'a@b.cz', email_verified: true })
			expect(await client.verifyIdToken(token)).toMatchObject({ ok: false, reason: 'unavailable' })
			expect(idp.arrivals).toEqual([])
		} finally {
			await idp.stop()
		}
	})

	test('returns the injected metadata without a network call', async () => {
		expect(await oidc().metadata()).toEqual(METADATA)
	})
})
