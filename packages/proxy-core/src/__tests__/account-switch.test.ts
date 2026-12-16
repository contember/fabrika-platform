// A person signed in with an account the endpoint refuses reads a 403 page with a way out: signing in with another
// account. The account switch ends this host's session and its cached token, and sends the browser through IAM's
// sign-out to a sign-in that returns to the refused page. Every other refusal keeps the page or text it had.

import { AUTH_HANDOFF_CHALLENGE_PARAM, AUTH_HANDOFF_STATE_PARAM, type MintTokenResult, SESSION_COOKIE } from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { cacheKey, MemoryTokenCache } from '../cache'
import { AUTH_SIGNOUT_PATH, AUTH_SWITCH_ACCOUNT_PATH } from '../constants'
import { handoffCookieName } from '../handoff'
import { PAGE_STYLE } from '../page-style'
import { errorPage } from '../pages'
import { createVerifyService } from '../service'
import { APP, contractAppWith, endpointRow, FakeIam, HOST, ISSUER, manifestWith, protocolRow, serviceRow, signToken, verifyRequest } from './helpers'

const ROOT = endpointRow({
	id: 'web',
	kind: 'query',
	method: 'GET',
	path: '/',
	callers: ['human'],
	requirement: { kind: 'action', action: 'reports.read', access: { form: 'app' } },
	admission: null,
})
const ME = endpointRow({
	id: 'api.me',
	kind: 'query',
	method: 'GET',
	path: '/api/me',
	callers: ['human'],
	requirement: { kind: 'member' },
	admission: null,
})
const REPORTS = endpointRow({
	id: 'reports',
	kind: 'query',
	method: 'GET',
	path: '/reports',
	callers: ['human', 'machine'],
	requirement: { kind: 'action', action: 'reports.read', access: { form: 'app' } },
	admission: null,
})
const RUN = endpointRow({
	id: 'reports.run',
	kind: 'mutation',
	method: 'POST',
	path: '/reports/run',
	callers: ['human'],
	requirement: { kind: 'action', action: 'reports.read', access: { form: 'app' } },
	admission: null,
})
const EXPORTS = endpointRow({
	id: 'exports',
	kind: 'query',
	method: 'GET',
	path: '/exports',
	callers: ['machine'],
	requirement: { kind: 'member' },
	admission: null,
})
const MANIFEST = { apps: [contractAppWith([ROOT, ME, REPORTS, RUN, EXPORTS])] }
const KEY = `px_${'k'.repeat(43)}`
const SESSION = 'app-session-value'
const COOKIE = `${SESSION_COOKIE}=${SESSION}`
const NAVIGATE = { 'Sec-Fetch-Mode': 'navigate' }
const SWITCH_LABEL = 'Sign in with a different account'

const future = () => Math.floor(Date.now() / 1000) + 300

/** A person's session whose token holds `demo.read` and nothing of `reports.read`. */
async function signedIn(): Promise<FakeIam> {
	const token = await signToken({ type: 'user' })
	return new FakeIam({ mintToken: { ok: true, token, expiresAt: future() } })
}

function hrefs(page: string): string[] {
	return [...page.matchAll(/href="([^"]*)"/g)].map(([, href]) => href ?? '')
}

function setCookie(response: Response, name: string): string | null {
	return response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`)) ?? null
}

describe("a signed-in person's refusal", () => {
	test('a navigation reads a 403 page whose action switches the account and returns to the refused page', async () => {
		const verify = createVerifyService({ manifest: MANIFEST, iam: await signedIn(), issuer: ISSUER })
		const response = await verify(verifyRequest({ path: '/reports?tab=2', cookie: COOKIE, headers: NAVIGATE }))
		expect(response.status).toBe(403)
		expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8')
		const page = await response.text()
		expect(page).toContain('<title>Your account has no access to this page</title>')
		expect(page).toContain(SWITCH_LABEL)
		expect(page).toContain('Status 403')
		expect(hrefs(page)).toEqual([`${AUTH_SWITCH_ACCOUNT_PATH}?redirect=${encodeURIComponent('/reports?tab=2')}`, '/'])
		expect(page).not.toContain('insufficient_permission')
		expect(page).not.toMatch(/<script|<link|<iframe|src=/i)
	})

	test('a refused start page offers no way back to itself', async () => {
		const verify = createVerifyService({ manifest: MANIFEST, iam: await signedIn(), issuer: ISSUER })
		const page = await (await verify(verifyRequest({ path: '/', cookie: COOKIE, headers: NAVIGATE }))).text()
		expect(hrefs(page)).toEqual([`${AUTH_SWITCH_ACCOUNT_PATH}?redirect=%2F`])
		// Alone, it is still the page's step: in the `.actions` row the brand fill applies to.
		expect(page).toContain(`<div class="actions"><a class="button" href="${AUTH_SWITCH_ACCOUNT_PATH}?redirect=%2F">`)
	})

	test('every request that is not a navigation still reads the text', async () => {
		const verify = createVerifyService({ manifest: MANIFEST, iam: await signedIn(), issuer: ISSUER })
		const others: Record<string, string>[] = [{}, { 'Sec-Fetch-Mode': 'cors' }, { 'Sec-Fetch-Mode': 'no-cors' }]
		for (const headers of others) {
			const response = await verify(verifyRequest({ path: '/reports', cookie: COOKIE, headers }))
			expect(response.status).toBe(403)
			expect(response.headers.get('Content-Type')).toBe('text/plain; charset=utf-8')
			expect(await response.text()).toBe('forbidden')
		}
	})

	test('a path no endpoint serves keeps the 403 that names no account, also for a signed-in browser', async () => {
		const iam = await signedIn()
		const verify = createVerifyService({ manifest: MANIFEST, iam, issuer: ISSUER })
		const response = await verify(verifyRequest({ path: '/unknown', cookie: COOKIE, headers: NAVIGATE }))
		expect(response.status).toBe(403)
		expect(await response.text()).toBe(errorPage(403))
	})

	test("a key's refusal keeps the 403 that names no account: there is no session to switch", async () => {
		const token = await signToken({ type: 'service' })
		const iam = new FakeIam({ mintFromKey: { ok: true, token, expiresAt: future() } })
		const verify = createVerifyService({ manifest: MANIFEST, iam, issuer: ISSUER })
		const response = await verify(verifyRequest({ path: '/reports', bearer: KEY, headers: NAVIGATE }))
		expect(response.status).toBe(403)
		expect(iam.mintFromKeyCalls).toBe(1)
		const page = await response.text()
		expect(page).toBe(errorPage(403))
		expect(page).not.toContain(AUTH_SWITCH_ACCOUNT_PATH)
	})

	test('a key whose caller kind the endpoint refuses keeps the 403 that names no account', async () => {
		// A session reaches only a row `human` may call, as a user, so `caller_kind` is a key's refusal: a person's own key here.
		const iam = new FakeIam({ mintFromKey: { ok: true, token: await signToken({ type: 'user' }), expiresAt: future() } })
		const verify = createVerifyService({ manifest: MANIFEST, iam, issuer: ISSUER })
		const response = await verify(verifyRequest({ path: '/exports', bearer: KEY, cookie: COOKIE, headers: NAVIGATE }))
		expect(response.status).toBe(403)
		expect(await response.text()).toBe(errorPage(403))
	})

	test('a refused form post keeps the 403 that names no account: a sign-in returns by GET, not to the post', async () => {
		const verify = createVerifyService({ manifest: MANIFEST, iam: await signedIn(), issuer: ISSUER })
		const headers = { ...NAVIGATE, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/x-www-form-urlencoded' }
		const response = await verify(verifyRequest({ path: '/reports/run', method: 'POST', cookie: COOKIE, headers }))
		expect(response.status).toBe(403)
		expect(await response.text()).toBe(errorPage(403))
	})

	test("a terminal session's action is the sign-out, whose release lets the next person identify (ADR-0067 §5)", async () => {
		const token = await signToken({ type: 'user', terminal: { id: 'terminal-1', label: 'Front desk' } })
		const verify = createVerifyService({
			manifest: MANIFEST,
			iam: new FakeIam({ mintToken: { ok: true, token, expiresAt: future() } }),
			issuer: ISSUER,
		})
		const page = await (await verify(verifyRequest({ path: '/reports', cookie: COOKIE, headers: NAVIGATE }))).text()
		const [action] = hrefs(page)
		expect(action).toBe(`${AUTH_SIGNOUT_PATH}?redirect=%2Freports`)
		const release = await verify(verifyRequest({ path: action ?? '', cookie: COOKIE, headers: { ...NAVIGATE, 'Sec-Fetch-Site': 'same-origin' } }))
		expect(release.status).toBe(302)
		expect(new URL(release.headers.get('location') ?? '').pathname).toBe('/auth/terminals/release')
	})

	test('the action is drawn in the brand fill, before the outlined way to the start page', async () => {
		const verify = createVerifyService({ manifest: MANIFEST, iam: await signedIn(), issuer: ISSUER })
		const page = await (await verify(verifyRequest({ path: '/reports', cookie: COOKIE, headers: NAVIGATE }))).text()
		expect(page).toMatch(/<div class="actions"><a class="button" href="\/__fabrika\/auth\/switch-account[^"]*">[^<]*<\/a><a class="button" href="\/">/)
		expect(PAGE_STYLE).toMatch(/\.actions > a\.button:first-child \{\s*color: var\(--brand-on\);\s*background: var\(--brand\);/)
	})
})

describe('the account switch', () => {
	function switchAccount(href: string, headers: Record<string, string> = { 'Sec-Fetch-Site': 'same-origin', ...NAVIGATE }, method = 'GET'): Request {
		return verifyRequest({ path: href, method, cookie: COOKIE, headers })
	}

	test("the page's action clears the session and its cached token, and goes through IAM's sign-out to a sign-in", async () => {
		let mint: MintTokenResult = { ok: true, token: await signToken({ type: 'user' }), expiresAt: future() }
		const iam = new FakeIam({ mintToken: () => mint })
		const cache = new MemoryTokenCache()
		const verify = createVerifyService({ manifest: MANIFEST, iam, revocations: iam, issuer: ISSUER, cache })

		const refused = await verify(verifyRequest({ path: '/reports?tab=2', cookie: COOKIE, headers: NAVIGATE }))
		expect(cache.get(cacheKey(APP, 'session', SESSION))).toBeDefined()
		const [action] = hrefs(await refused.text())
		const response = await verify(switchAccount(action ?? ''))

		expect(response.status).toBe(302)
		expect(response.headers.get('Cache-Control')).toBe('no-store')
		const logout = new URL(response.headers.get('location') ?? '')
		expect(`${logout.origin}${logout.pathname}`).toBe(`${ISSUER}/auth/logout`)
		// IAM's sign-out returns only to its own origin: the return is the sign-in, which hands off back to the page.
		const login = new URL(logout.searchParams.get('redirect') ?? '')
		expect(`${login.origin}${login.pathname}`).toBe(`${ISSUER}/auth/login`)
		expect(login.searchParams.get('app')).toBe(APP)
		expect(login.searchParams.get('redirect')).toBe(`https://${HOST}/reports?tab=2`)
		expect(login.searchParams.get(AUTH_HANDOFF_CHALLENGE_PARAM)).not.toBeNull()
		// The verifier of that sign-in is on this browser, so the callback can redeem the code IAM issues.
		const handoff = handoffCookieName(login.searchParams.get(AUTH_HANDOFF_STATE_PARAM))
		expect(handoff).not.toBeNull()
		expect(setCookie(response, handoff ?? '')).toContain('Max-Age=600')
		expect(setCookie(response, SESSION_COOKIE)?.split('; ')).toEqual([
			`${SESSION_COOKIE}=`,
			'Path=/',
			'Max-Age=0',
			'HttpOnly',
			'SameSite=Lax',
			'Secure',
		])
		expect(cache.get(cacheKey(APP, 'session', SESSION))).toBeUndefined()

		// IAM has ended the login and its app sessions by now. A browser that kept the old cookie still cannot be served the
		// old account from the cache: it re-mints and bounces to sign-in.
		mint = { ok: false, reason: 'invalid_session' }
		const mints = iam.mintTokenCalls
		const next = await verify(verifyRequest({ path: '/reports', cookie: COOKIE, headers: NAVIGATE }))
		expect(next.status).toBe(302)
		expect(new URL(next.headers.get('location') ?? '').pathname).toBe('/auth/login')
		expect(iam.mintTokenCalls).toBe(mints + 1)
	})

	test('is answered on an installation entry whose `/*` row would otherwise serve the path', async () => {
		const verify = createVerifyService({
			manifest: manifestWith([protocolRow('/healthz'), serviceRow('/*', ['human'])]),
			iam: new FakeIam(),
			issuer: ISSUER,
		})
		const response = await verify(switchAccount(`${AUTH_SWITCH_ACCOUNT_PATH}?redirect=%2F`))
		expect(response.status).toBe(302)
		expect(new URL(response.headers.get('location') ?? '').pathname).toBe('/auth/logout')
		expect(setCookie(response, SESSION_COOKIE)).toContain('Max-Age=0')
	})

	test('refuses a request that is not same-origin, absent fetch metadata included', async () => {
		const variants: Record<string, string>[] = [{ 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-site' }, { 'Sec-Fetch-Site': 'none' }, {}]
		for (const headers of variants) {
			const cache = new MemoryTokenCache()
			cache.set(cacheKey(APP, 'session', SESSION), { token: 't', expiresAt: future() })
			const verify = createVerifyService({ manifest: MANIFEST, iam: new FakeIam(), issuer: ISSUER, cache })
			const response = await verify(switchAccount(`${AUTH_SWITCH_ACCOUNT_PATH}?redirect=%2F`, headers))
			expect(response.status).toBe(403)
			expect(response.headers.get('location')).toBeNull()
			expect(response.headers.getSetCookie()).toEqual([])
			expect(cache.size).toBe(1)
		}
	})

	test('refuses a return that is not a path on this origin, and any method but GET', async () => {
		const verify = createVerifyService({ manifest: MANIFEST, iam: new FakeIam(), issuer: ISSUER })
		for (const redirect of [null, '', 'reports', 'https://evil.test/', '//evil.test/', '/\\evil.test']) {
			const query = redirect === null ? '' : `?redirect=${encodeURIComponent(redirect)}`
			const response = await verify(switchAccount(`${AUTH_SWITCH_ACCOUNT_PATH}${query}`))
			expect(response.status).toBe(400)
			expect(response.headers.getSetCookie()).toEqual([])
		}
		const post = await verify(switchAccount(`${AUTH_SWITCH_ACCOUNT_PATH}?redirect=%2F`, { 'Sec-Fetch-Site': 'same-origin' }, 'POST'))
		expect(post.status).toBe(403)
		expect(post.headers.getSetCookie()).toEqual([])
	})
})
