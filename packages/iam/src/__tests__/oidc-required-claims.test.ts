// `OIDC_REQUIRED_CLAIMS`: every OIDC sign-in must present a verified id_token that carries the claims the installation
// requires (Google's `hd` names the organization an account belongs to), whoever the person is to IAM already. The
// tokens here are signed and verified for real; only discovery, the key set and the code exchange are local.

import { type OidcRequiredClaims, parseOidcRequiredClaims, SESSION_COOKIE } from '@fabrika/auth-core'
import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test'
import { createLocalJWKSet, exportJWK, generateKeyPair, type JWTPayload, SignJWT } from 'jose'
import { handleAuth } from '../auth/routes'
import { SECOND_FACTOR_COOKIE } from '../auth/second-factor-challenge'
import { DataKeyring } from '../data-key'
import { OidcClient, type OidcMetadata, pkceChallenge } from '../oidc'
import { generateTotpSecret, totpCode, totpStep } from '../totp'
import { createHarness, type Harness, type MakeServicesOptions, seedUser } from './helpers/harness'

const ISSUER = 'http://localhost:18191'
const APP_ORIGIN = 'https://app.test'
const AUTH_ENV = { FABRIKA_IAM_SIGNING_KEYS: '', ENVIRONMENT: 'local' }
const FLIGHT_COOKIE = '__Host-fabrika_oidc'
const HANDOFF = { app: 'notes', redirect: `${APP_ORIGIN}/private`, state: 'state-state-state1', code_challenge: await pkceChallenge('a-verifier') }

const IDP: OidcMetadata = {
	issuer: 'https://idp.test',
	authorizationEndpoint: 'https://idp.test/authorize',
	tokenEndpoint: 'https://idp.test/token',
	jwksUri: 'https://idp.test/jwks',
}
const { publicKey, privateKey } = await generateKeyPair('RS256')
const jwks = createLocalJWKSet({ keys: [{ ...await exportJWK(publicKey), kid: 'idp', alg: 'RS256' }] })

/** The real client over a provider whose next id_token carries `claims`. */
class Provider extends OidcClient {
	claims: JWTPayload = {}

	constructor(requiredClaims: OidcRequiredClaims) {
		super(
			{
				issuer: IDP.issuer,
				clientId: 'client',
				clientSecret: 'secret',
				redirectUri: `${ISSUER}/auth/callback`,
				scopes: '',
				requireVerifiedEmail: true,
				requiredClaims,
			},
			{ metadata: IDP, jwks },
		)
	}

	override exchangeCode(): Promise<string> {
		return new SignJWT({ email_verified: true, ...this.claims })
			.setProtectedHeader({ alg: 'RS256', kid: 'idp' })
			.setIssuer(IDP.issuer)
			.setAudience('client')
			.setExpirationTime('5m')
			.sign(privateKey)
	}
}

function cookie(response: Response, name: string): string | undefined {
	return response.headers.getSetCookie().find((header) => header.startsWith(`${name}=`))?.split(';')[0]
}

function start(required: string | undefined, options: MakeServicesOptions = {}, harness = createHarness()) {
	const provider = new Provider(parseOidcRequiredClaims(required))
	const services = harness.makeServices({ issuer: ISSUER, oidc: provider, ...options })
	const visit = (url: string, headers: Record<string, string> = {}) =>
		handleAuth(new Request(new URL(url, ISSUER), { headers: { 'Accept-Language': 'cs', ...headers } }), services, AUTH_ENV, { waitUntil() {} })
	return {
		harness,
		services,
		visit,
		/** A form of IAM's own page, sent with the cookie `held`. */
		post: (path: string, body: Record<string, string>, held: string) =>
			handleAuth(
				new Request(new URL(path, ISSUER), {
					method: 'POST',
					headers: { Origin: ISSUER, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/x-www-form-urlencoded', Cookie: held },
					body: new URLSearchParams(body),
				}),
				services,
				AUTH_ENV,
				{ waitUntil() {} },
			),
		/** Sign in as the person `claims` describe: from `from` to the provider and back. */
		async signIn(claims: JWTPayload, from = '/auth/login') {
			provider.claims = claims
			const out = await visit(from)
			const authorize = new URL(out.headers.get('location') ?? '')
			const callback = await visit(`/auth/callback?code=code&state=${authorize.searchParams.get('state')}`, { Cookie: cookie(out, FLIGHT_COOKIE) ?? '' })
			return { authorize, callback }
		},
	}
}

const person = (claims: JWTPayload = {}): JWTPayload => ({ sub: 's-1', email: 'ada@contember.com', ...claims })

async function lastAuthLog(harness: Harness) {
	const [row] = await harness.repositories.audit.listAuthLog({ limit: 1 })
	return row
}

const logged: string[] = []
const spies = (['log', 'info', 'warn', 'error'] as const).map((method) =>
	spyOn(console, method).mockImplementation((...args: unknown[]) => {
		// As the console prints it: `String` would make `[object Object]` of a whole token.
		logged.push(Bun.inspect(args, { depth: 10 }))
	})
)
afterEach(() => {
	logged.length = 0
})
afterAll(() => {
	for (const spy of spies) spy.mockRestore()
})

describe('a sign-in under OIDC_REQUIRED_CLAIMS', () => {
	const HD = '{"hd":"example.com"}'

	test('admits a token that carries the claim, and hints it to the provider', async () => {
		const { authorize, callback } = await start(HD).signIn(person({ hd: 'example.com' }))
		expect(authorize.searchParams.get('hd')).toBe('example.com')
		expect(callback.status).toBe(302)
		expect(cookie(callback, SESSION_COOKIE)).toBeDefined()
	})

	test.each([
		['no claim', {}],
		['another organization', { hd: 'other.example' }],
		['another case', { hd: 'Example.com' }],
		['a subdomain', { hd: 'eu.example.com' }],
		['a number', { hd: 1 }],
		['a list', { hd: ['example.com'] }],
		['null', { hd: null }],
		['an e-mail address of the domain alone', { email: 'ada@example.com' }],
	])('refuses a token with %s: a 403, no session, the flight spent, its own reason in auth_log', async (_name, claims) => {
		const app = start(HD, { human: { emailDomains: ['example.com', 'contember.com'] } })
		const { callback } = await app.signIn(person(claims))
		expect(callback.status).toBe(403)
		expect(cookie(callback, SESSION_COOKIE)).toBeUndefined()
		expect(cookie(callback, FLIGHT_COOKIE)).toBe(`${FLIGHT_COOKIE}=`)
		expect(await app.harness.repositories.principals.getUserByExternalId('s-1')).toBeNull()
		expect(await lastAuthLog(app.harness)).toMatchObject({ decision: 'deny', reason: 'oidc_claim_mismatch', principal_id: null })
	})

	test('refuses whoever IAM already knows: a person linked to the provider, an invited one and a bootstrap administrator', async () => {
		const app = start(HD, { bootstrapAdmins: new Set(['root@contember.com']) })
		seedUser(app.harness.sqlite, { email: 'ada@contember.com', sub: 's-1' })
		const invited = await app.harness.repositories.principals.inviteUser('guest@partner.test', 'Guest')
		for (const who of [person(), person({ sub: 's-2', email: 'guest@partner.test' }), person({ sub: 's-3', email: 'root@contember.com' })]) {
			const { callback } = await app.signIn({ ...who, hd: 'other.example' })
			expect(callback.status).toBe(403)
			expect(cookie(callback, SESSION_COOKIE)).toBeUndefined()
			expect((await lastAuthLog(app.harness))?.reason).toBe('oidc_claim_mismatch')
		}
		// The refused sign-in claimed no invitation; the right account still does.
		expect((await app.harness.repositories.principals.getPrincipalById(invited.id))?.external_id).toBeNull()
		expect((await app.signIn({ sub: 's-2', email: 'guest@partner.test', hd: 'example.com' })).callback.status).toBe(302)
	})

	test('writes the value of the claim to no log', async () => {
		const app = start(HD)
		await app.signIn(person({ hd: 'secret-organization.example' }))
		expect(JSON.stringify(await app.harness.repositories.audit.listAuthLog({ limit: 10 }))).not.toContain('secret-organization')
		expect(logged.join('\n')).not.toContain('secret-organization')
	})

	test('a sign-in waiting for its second factor ends when the rule its token was checked by has changed', async () => {
		const key = new DataKeyring([crypto.getRandomValues(new Uint8Array(new ArrayBuffer(32)))])
		const harness = createHarness()
		const principal = seedUser(harness.sqlite, { email: 'ada@contember.com', sub: 's-1' })
		const secret = generateTotpSecret()
		const sealed = await key.seal(principal, secret)
		await harness.repositories.secondFactors.begin(principal, sealed)
		await harness.repositories.secondFactors.confirm(
			{ principalId: principal, ciphertext: sealed.ciphertext, step: totpStep(Date.now() / 1000) - 2, recoveryCodeHashes: [] },
			{
				requestId: 'seed',
				principalId: principal,
				principalLabel: principal,
				app: 'propustka',
				action: 'iam.second_factor.enrol',
				resourceType: 'principal',
			},
		)
		const under = (required: string | undefined) => start(required, { dataKey: key }, harness)
		/** The status of the code form's answer, for a token that met `first`, when `then` is the rule by the time of the code. */
		const finished = async (first: string | undefined, then: string | undefined) => {
			const { callback } = await under(first).signIn(person({ hd: 'example.com' }))
			expect(callback.status).toBe(200)
			expect(cookie(callback, SESSION_COOKIE)).toBeUndefined()
			// Any answer but `expired` is about the code: a wrong one is asked for again and spends nothing.
			const held = cookie(callback, SECOND_FACTOR_COOKIE) ?? ''
			const answer = await under(then).post('/auth/second-factor', { code: 'not-a-code' }, held)
			expect(cookie(answer, SESSION_COOKIE)).toBeUndefined()
			return (await lastAuthLog(harness))?.reason
		}
		expect(await finished(undefined, HD)).toBe('second_factor_expired')
		expect(await finished('{"hd":["example.com","other.example"]}', HD)).toBe('second_factor_expired')
		expect(await finished(HD, '{"hd":"example.com","tid":"t"}')).toBe('second_factor_expired')
		expect(await finished(HD, undefined)).toBe('second_factor_expired')
		expect(await finished(HD, HD)).toBe('second_factor_invalid')
		expect(await finished('{"hd":["example.com","b.example"]}', '{"hd":["b.example","example.com"]}')).toBe('second_factor_invalid')
		expect(await finished(undefined, undefined)).toBe('second_factor_invalid')

		// The whole way, with the right code.
		const { callback } = await under(HD).signIn(person({ hd: 'example.com' }))
		const code = await totpCode(secret, totpStep(Date.now() / 1000))
		const opened = await under(HD).post('/auth/second-factor', { code }, cookie(callback, SECOND_FACTOR_COOKIE) ?? '')
		expect(opened.status).toBe(302)
		expect(cookie(opened, SESSION_COOKIE)).toBeDefined()
	})

	test('a list admits each of its values and hints none', async () => {
		for (const [hd, status] of [['one.example', 302], ['two.example', 302], ['three.example', 403]] as const) {
			const { authorize, callback } = await start('{"hd":["one.example","two.example"]}').signIn(person({ hd }))
			expect(authorize.searchParams.has('hd')).toBe(false)
			expect(callback.status).toBe(status)
		}
	})

	test('every named claim must match, and a claim other than hd is never sent', async () => {
		const required = '{"tid":"tenant-1","hd":"example.com"}'
		for (
			const [claims, status] of [
				[{ tid: 'tenant-1', hd: 'example.com' }, 302],
				[{ tid: 'tenant-1' }, 403],
				[{ hd: 'example.com' }, 403],
				[{ tid: 'tenant-2', hd: 'example.com' }, 403],
			] as const
		) {
			const { authorize, callback } = await start(required).signIn(person(claims))
			expect(callback.status).toBe(status)
			expect(authorize.searchParams.has('tid')).toBe(false)
		}
	})

	test('a parameter of the callback stands in for no claim', async () => {
		const app = start(HD)
		const { authorize } = await app.signIn(person())
		const out = await app.visit('/auth/login')
		const state = new URL(out.headers.get('location') ?? '').searchParams.get('state')
		expect(authorize.searchParams.get('hd')).toBe('example.com')
		const callback = await app.visit(`/auth/callback?code=code&state=${state}&hd=example.com`, { Cookie: cookie(out, FLIGHT_COOKIE) ?? '' })
		expect(callback.status).toBe(403)
	})

	test('the refusal offers the same sign-in with another account, which lands in the application it began in', async () => {
		const app = start(HD)
		await app.services.repositories.handoff.setReturnOrigins('notes', [APP_ORIGIN])
		const refused = await app.signIn(person(), `/auth/login?${new URLSearchParams(HANDOFF)}`)
		const page = await refused.callback.text()
		expect(refused.callback.status).toBe(403)
		expect(page).toContain('Přihlaste se firemním účtem')
		const link = /<a class="button" href="([^"]+)">Vybrat jiný účet<\/a>/.exec(page)?.[1]?.replaceAll('&amp;', '&') ?? ''
		expect(link.startsWith('/auth/oidc/start?')).toBe(true)

		// Single sign-on is the only method here, so the sign-in page would lead where this link does.
		expect(page).not.toContain('/auth/login')
		const withPassword = start(HD, { authentication: { oidc: true, password: true } })
		const back = await (await withPassword.signIn(person(), '/auth/oidc/start')).callback.text()
		expect(back).toContain('<a href="/auth/login?redirect=&amp;prompt=select_account">Zpět na přihlášení</a>')

		const again = await app.signIn(person({ hd: 'example.com' }), link)
		expect(again.authorize.searchParams.get('prompt')).toBe('select_account')
		expect(again.callback.status).toBe(302)
		const landing = new URL(again.callback.headers.get('location') ?? '')
		expect(landing.origin).toBe(APP_ORIGIN)
		expect(landing.searchParams.get('state')).toBe(HANDOFF.state)
	})
})

test('without OIDC_REQUIRED_CLAIMS the authorization request and the sign-in are the ones before it existed', async () => {
	for (const claims of [{}, { hd: 'other.example' }]) {
		const { authorize, callback } = await start(undefined).signIn(person(claims))
		expect([...authorize.searchParams.keys()]).toEqual([
			'client_id',
			'redirect_uri',
			'response_type',
			'scope',
			'state',
			'code_challenge',
			'code_challenge_method',
		])
		expect(callback.status).toBe(302)
	}
	expect(spies).toHaveLength(4)
})
