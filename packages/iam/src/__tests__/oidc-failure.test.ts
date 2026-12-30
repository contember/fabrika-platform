// A sign-in the identity provider ends, or never answers: the person gets a page in their language with a way back to the
// sign-in page, the operator a reason in the log, and neither gets the other's.

import { type Locale } from '@fabrika/auth-core'
import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test'
import { handleAuth } from '../auth/routes'
import { type IdTokenVerification, OidcClient, OidcProviderError, pkceChallenge } from '../oidc'
import { createHarness, type MakeServicesOptions, seedUser } from './helpers/harness'

const ISSUER = 'http://localhost:18191'
const APP_ORIGIN = 'https://app.test'
const AUTH_ENV = { FABRIKA_IAM_SIGNING_KEYS: '', ENVIRONMENT: 'local' }
const FLIGHT_COOKIE = '__Host-fabrika_oidc'
const HANDOFF = { app: 'notes', redirect: `${APP_ORIGIN}/private`, state: 'state-state-state1', code_challenge: await pkceChallenge('a-verifier') }

/** A provider that fails where a test tells it to. */
class Provider extends OidcClient {
	discovery: Error | null = null
	exchange: Error | null = null
	verification: IdTokenVerification = { ok: true, identity: { sub: 's-1', email: 'ada@contember.com' } }

	constructor() {
		super(
			{
				issuer: 'https://idp.test',
				clientId: 'client',
				clientSecret: 'secret',
				redirectUri: `${ISSUER}/auth/callback`,
				scopes: '',
				requireVerifiedEmail: true,
				requiredClaims: new Map(),
			},
			{
				metadata: {
					issuer: 'https://idp.test',
					authorizationEndpoint: 'https://idp.test/authorize',
					tokenEndpoint: 'https://idp.test/token',
					jwksUri: 'https://idp.test/jwks',
				},
			},
		)
	}
	override authorizationUrl(params: { state: string; codeChallenge: string; chooseAccount?: boolean }): Promise<string> {
		return this.discovery === null ? super.authorizationUrl(params) : Promise.reject(this.discovery)
	}
	override exchangeCode(): Promise<string> {
		return this.exchange === null ? Promise.resolve('the-token') : Promise.reject(this.exchange)
	}
	override async verifyIdToken(): Promise<IdTokenVerification> {
		return this.verification
	}
}

function start(options: MakeServicesOptions = {}) {
	const harness = createHarness()
	const provider = new Provider()
	const services = harness.makeServices({ issuer: ISSUER, oidc: provider, authentication: { oidc: true, password: true }, ...options })
	const visit = (path: string, locale: Locale, cookie = '') =>
		handleAuth(
			new Request(new URL(path, ISSUER), { headers: { 'Accept-Language': locale, Cookie: cookie } }),
			services,
			AUTH_ENV,
			{ waitUntil() {} },
			null,
			'req-1',
		)
	return {
		harness,
		provider,
		services,
		visit,
		/** To the provider and back with `returned`, as the browser that started. */
		async comeBack(returned: Record<string, string>, { from = '/auth/oidc/start', locale = 'en' }: { from?: string; locale?: Locale } = {}) {
			const out = await visit(from, locale)
			const state = new URL(out.headers.get('location') ?? '').searchParams.get('state') ?? ''
			const flight = out.headers.getSetCookie().find((header) => header.startsWith(`${FLIGHT_COOKIE}=`))?.split(';')[0]
			return visit(`/auth/callback?${new URLSearchParams({ state, ...returned })}`, locale, flight)
		},
		async lastRefusal() {
			const [row] = await harness.repositories.audit.listAuthLog({ limit: 1 })
			return row?.reason ?? null
		},
	}
}

/** The link of the page back to the sign-in page. */
function wayBack(page: string): string {
	return /<a class="button" href="([^"]+)">/.exec(page)?.[1]?.replaceAll('&amp;', '&') ?? ''
}

function spendsFlight(response: Response): boolean {
	return response.headers.getSetCookie().some((header) => header.startsWith(`${FLIGHT_COOKIE}=;`) && header.includes('Max-Age=0'))
}

const logged: string[] = []
const spies = (['log', 'info', 'warn', 'error'] as const).map((method) =>
	spyOn(console, method).mockImplementation((...args: unknown[]) => {
		logged.push(Bun.inspect(args, { depth: 10 }))
	})
)
afterEach(() => {
	logged.length = 0
})
afterAll(() => {
	for (const spy of spies) spy.mockRestore()
})

describe('a sign-in the identity provider ends', () => {
	test.each([
		['access_denied', 403, 'oidc_provider_refused', 'The sign-in was cancelled or refused at the identity provider.'],
		['temporarily_unavailable', 503, 'oidc_provider_unavailable', 'The identity provider is not answering now. Try again later.'],
		['invalid_scope', 502, 'oidc_code_exchange_failed', 'The identity provider did not complete the sign-in.'],
	])('%s answers %d, records %s and logs the code alone', async (error, status, reason, words) => {
		const app = start()
		const response = await app.comeBack({ error, error_description: 'ada@example.com said no' })
		const page = await response.text()
		expect(response.status).toBe(status)
		expect(spendsFlight(response)).toBe(true)
		expect(page).toContain('<h1>Single sign-on did not work</h1>')
		expect(page).toContain(words)
		expect(page).not.toContain(error)
		expect(page).not.toContain('ada@example.com')
		expect(await app.lastRefusal()).toBe(reason)
		expect(logged.join('\n')).toContain(`request 'req-1': the identity provider ended a sign-in: ${error}`)
		expect(logged.join('\n')).not.toContain('ada@example.com')
	})

	test('an error that is no standard code is not repeated, in the page or in the log', async () => {
		const response = await start().comeBack({ error: 'forged <b>line</b>' })
		expect(response.status).toBe(502)
		expect(await response.text()).not.toContain('forged')
		expect(logged.join('\n')).not.toContain('forged')
	})

	test('an error without the state of a sign-in this browser began is an expired attempt', async () => {
		const app = start()
		const response = await app.visit('/auth/callback?error=access_denied&state=x&redirect=https://evil.example', 'en')
		const page = await response.text()
		expect(response.status).toBe(400)
		expect(await app.lastRefusal()).toBe('oidc_invalid_state')
		expect(wayBack(page)).toBe('/auth/login?redirect=')
		expect(page).not.toContain('evil.example')
		expect(logged).toEqual([])
	})

	test('every language has the page, and its link opens the sign-in page with the password', async () => {
		for (
			const [locale, title, back] of [
				['en', 'Single sign-on did not work', 'Return to sign in'],
				['cs', 'Jednotné přihlášení se nepodařilo', 'Zpět na přihlášení'],
				['uk', 'Єдиний вхід не вдався', 'Повернутися до входу'],
			] as const
		) {
			const app = start()
			const page = await (await app.comeBack({ error: 'access_denied' }, { locale })).text()
			expect(page).toContain(`<h1>${title}</h1>`)
			expect(page).toContain(`>${back}</a>`)
			const signIn = await app.visit(wayBack(page), locale)
			expect(signIn.status).toBe(200)
			expect(await signIn.text()).toContain('type="password"')
		}
	})

	test('the link keeps the application the sign-in began in, and the sign-in page checks it again', async () => {
		const app = start()
		await app.services.repositories.handoff.setReturnOrigins('notes', [APP_ORIGIN])
		const page = await (await app.comeBack({ error: 'access_denied' }, { from: `/auth/oidc/start?${new URLSearchParams(HANDOFF)}` })).text()
		const link = new URL(wayBack(page), ISSUER)
		expect(link.origin).toBe(ISSUER)
		expect(Object.fromEntries(link.searchParams)).toEqual({ ...HANDOFF, prompt: 'select_account' })
		expect((await app.visit(wayBack(page), 'en')).status).toBe(200)

		await app.services.repositories.handoff.setReturnOrigins('notes', ['https://moved.test'])
		expect((await app.visit(wayBack(page), 'en')).status).toBe(400)
	})

	test('a return address outside IAM never reaches the link', async () => {
		const page = await (await start().comeBack({ error: 'access_denied' }, { from: '/auth/oidc/start?redirect=https://evil.example/x' })).text()
		expect(wayBack(page)).toBe('/auth/login?redirect=&prompt=select_account')
	})

	test('a sign-in that asked for the account asks again on the way back, and one that did not does not', async () => {
		const back = async (from: string) => wayBack(await (await start().comeBack({ error: 'server_error' }, { from })).text())
		expect(await back('/auth/oidc/start?prompt=select_account')).toBe('/auth/login?redirect=&prompt=select_account')
		expect(await back('/auth/oidc/start')).toBe('/auth/login?redirect=')
	})

	test('a disabled person reads the same words as anybody who may not sign in, and auth_log the reason', async () => {
		const app = start()
		seedUser(app.harness.sqlite, { sub: 's-1', email: 'ada@contember.com', disabled: true })
		const response = await app.comeBack({ code: 'the-code' })
		const page = await response.text()
		expect(response.status).toBe(403)
		expect(page).toContain('This account may not sign in here.')
		expect(page).not.toContain('disabled')
		expect(await app.lastRefusal()).toBe('oidc_disabled')
	})

	test("the flight is spent when IAM's own database fails", async () => {
		const failing = () => Promise.reject(new Error('the database is gone'))
		const refusal = start()
		spyOn(refusal.services.repositories.audit, 'writeAuthLog').mockImplementation(failing)
		const factor = start()
		spyOn(factor.services.repositories.secondFactors, 'isConfirmed').mockImplementation(failing)
		const session = start()
		spyOn(session.services.repositories.sessions, 'createSession').mockImplementation(failing)
		for (const [app, returned] of [[refusal, { error: 'access_denied' }], [factor, { code: 'the-code' }], [session, { code: 'the-code' }]] as const) {
			const response = await app.comeBack(returned)
			expect(response.status).toBe(503)
			expect(spendsFlight(response)).toBe(true)
		}
	})

	test('an account that may not sign in here gets a way back that lets it choose another', async () => {
		const app = start()
		app.provider.verification = { ok: true, identity: { sub: 's-2', email: 'eve@elsewhere.test' } }
		const response = await app.comeBack({ code: 'the-code' })
		expect(response.status).toBe(403)
		expect(wayBack(await response.text())).toBe('/auth/login?redirect=&prompt=select_account')
	})
})

describe('a provider that cannot be reached', () => {
	const down = new OidcProviderError('the discovery document did not answer: connection refused', true)

	test.each(['/auth/oidc/start', '/auth/login'])('%s answers 503 with a page and a link, not an error or a loop', async (path) => {
		const app = start(path === '/auth/login' ? { authentication: { oidc: true, password: false } } : {})
		app.provider.discovery = down
		const response = await app.visit(path, 'cs')
		const page = await response.text()
		expect(response.status).toBe(503)
		expect(response.headers.get('location')).toBeNull()
		expect(response.headers.getSetCookie()).toEqual([])
		expect(page).toContain('Poskytovatel identity teď neodpovídá. Zkuste to později.')
		expect(wayBack(page)).toBe('/auth/login?redirect=')
		expect(page).not.toContain('discovery')
		expect(logged.join('\n')).toContain("request 'req-1': single sign-on could not start: the discovery document did not answer")
	})

	test('a provider set wrong answers 502', async () => {
		const app = start()
		app.provider.discovery = new OidcProviderError('OIDC issuer mismatch', false)
		expect((await app.visit('/auth/oidc/start', 'en')).status).toBe(502)
	})

	test('a token call that fails spends the flight, is recorded and logs no code or token', async () => {
		for (const [unavailable, status, reason] of [[true, 503, 'oidc_provider_unavailable'], [false, 502, 'oidc_code_exchange_failed']] as const) {
			const app = start()
			app.provider.exchange = new OidcProviderError('the token endpoint failed', unavailable)
			const response = await app.comeBack({ code: 'the-code' })
			expect(response.status).toBe(status)
			expect(spendsFlight(response)).toBe(true)
			expect(wayBack(await response.text())).toBe('/auth/login?redirect=')
			expect(await app.lastRefusal()).toBe(reason)
			expect(logged.join('\n')).toContain('the token endpoint failed')
			expect(logged.join('\n')).not.toContain('the-code')
		}
	})

	test('an id_token nobody could check is the provider out of reach, a wrong one is refused', async () => {
		for (const [reason, status, recorded] of [['unavailable', 503, 'oidc_provider_unavailable'], ['invalid', 401, 'oidc_invalid_id_token']] as const) {
			const app = start()
			app.provider.verification = { ok: false, reason, detail: 'why it was refused' }
			const response = await app.comeBack({ code: 'the-code' })
			const page = await response.text()
			expect(response.status).toBe(status)
			expect(page).not.toContain('why it was refused')
			expect(wayBack(page)).toBe('/auth/login?redirect=')
			expect(await app.lastRefusal()).toBe(recorded)
			expect(logged.join('\n')).toContain('why it was refused')
			expect(logged.join('\n')).not.toContain('the-token')
		}
	})
})
