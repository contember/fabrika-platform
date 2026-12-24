// The proxy half of the session handoff (ADR-0022, ADR-0023).
//
// This is the ONLY path on which the proxy sets a cookie, so the tests are as much about what it
// does NOT do — set one on a failed redemption, trust the request for the destination, reach the
// upstream — as about the happy path.

import { AUTH_CALLBACK_PATH, HANDOFF_COOKIE_PREFIX, SESSION_COOKIE } from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { createVerifyService } from '../service'
import { FakeIam, manifestWith, protocolRow, serviceRow, verifyRequest } from './helpers'

const HUMAN = [protocolRow('/healthz'), serviceRow('/*', ['human'])]

const ISSUER = 'https://iam.test'
const RETURN_URL = 'https://app.example.com/dashboard'
const STATE = 'state-state-state1'
const VERIFIER = 'browser-held-verifier'

function service(iam: FakeIam, scheme: 'http' | 'https' = 'https') {
	return createVerifyService({ manifest: manifestWith(HUMAN, { scheme }), iam, issuer: ISSUER })
}

function callback(code: string | null, options: { state?: string | null; verifier?: string | null } = {}): Request {
	const state = options.state === undefined ? STATE : options.state
	const verifier = options.verifier === undefined ? VERIFIER : options.verifier
	const query = new URLSearchParams()
	if (code !== null) query.set('code', code)
	if (state !== null) query.set('state', state)
	return verifyRequest({
		path: `${AUTH_CALLBACK_PATH}${query.size === 0 ? '' : `?${query.toString()}`}`,
		...(state === null || verifier === null ? {} : { cookie: `${HANDOFF_COOKIE_PREFIX}${state}=${verifier}` }),
	})
}

/** Read one named `Set-Cookie` as value plus its flag set. */
function cookie(response: Response, name = SESSION_COOKIE): { value: string; attributes: string[] } | null {
	const header = response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`)) ?? null
	if (header === null) return null
	const [pair = '', ...rest] = header.split('; ')
	return { value: pair.slice(pair.indexOf('=') + 1), attributes: rest }
}

describe('the handoff callback', () => {
	test('redeems the code, sets the app session host-only, and returns to where IAM said', async () => {
		const iam = new FakeIam({ exchangeAuthCode: { ok: true, session: 'app-session-value', returnUrl: RETURN_URL, expiresAt: nowPlus(3600) } })
		const response = await service(iam)(callback('the-code'))

		expect(response.status).toBe(302)
		expect(response.headers.get('location')).toBe(RETURN_URL)
		expect(iam.seenCodes).toEqual(['the-code'])
		expect(iam.seenVerifiers).toEqual([VERIFIER])

		const set = cookie(response)
		expect(set?.value).toBe('app-session-value')
		expect(set?.attributes).toContain('HttpOnly')
		expect(set?.attributes).toContain('Secure')
		expect(set?.attributes).toContain('SameSite=Lax')
		expect(set?.attributes).toContain('Path=/')
		// Host-only is the whole point: no `Domain`, so no sibling host can read it.
		expect(set?.attributes.some((a) => a.toLowerCase().startsWith('domain='))).toBe(false)
		expect(cookie(response, `${HANDOFF_COOKIE_PREFIX}${STATE}`)?.attributes).toContain('Max-Age=0')
	})

	test("a sign-in on somebody else's computer ends with the browser, and any other keeps its cookie until IAM's end", async () => {
		const answer = { ok: true, session: 's', returnUrl: RETURN_URL, expiresAt: nowPlus(8 * 3600) } as const
		const ending = await service(new FakeIam({ exchangeAuthCode: { ...answer, ephemeral: true } }))(callback('c'))
		expect(cookie(ending)?.value).toBe('s')
		expect(cookie(ending)?.attributes.some((attribute) => /^(max-age|expires)=/i.test(attribute))).toBe(false)
		expect(cookie(ending)?.attributes).toEqual(expect.arrayContaining(['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/']))
		// An IAM that says nothing about it, and what a proxy that does not know the field makes of one that does.
		const kept = cookie(await service(new FakeIam({ exchangeAuthCode: answer }))(callback('c')))?.attributes.find((attribute) =>
			attribute.startsWith('Max-Age=')
		)
		expect(Number(kept?.slice('Max-Age='.length))).toBeGreaterThan(8 * 3600 - 60)
	})

	test('the destination comes from IAM, never from the request', async () => {
		const iam = new FakeIam({ exchangeAuthCode: { ok: true, session: 's', returnUrl: RETURN_URL, expiresAt: nowPlus(60) } })
		const response = await service(iam)(
			verifyRequest({
				path: `${AUTH_CALLBACK_PATH}?code=c&state=${STATE}&redirect=${encodeURIComponent('https://evil.test/')}`,
				cookie: `${HANDOFF_COOKIE_PREFIX}${STATE}=${VERIFIER}`,
			}),
		)
		expect(response.headers.get('location')).toBe(RETURN_URL)
	})

	test('keeps Secure even when the manifest says plain http — `__Host-` requires it (ADR-0023)', async () => {
		// It used to be dropped for local development. `SESSION_COOKIE` now carries the `__Host-` prefix,
		// which a browser honours only WITH `Secure`, so dropping it would produce a cookie nothing
		// stores. Local development is unaffected: browsers treat `*.localhost` as potentially
		// trustworthy and accept a `Secure` cookie there over plain HTTP.
		const iam = new FakeIam({ exchangeAuthCode: { ok: true, session: 's', returnUrl: 'http://app.example.com/x', expiresAt: nowPlus(60) } })
		const response = await service(iam, 'http')(callback('c'))
		expect(cookie(response)?.attributes).toContain('Secure')
	})

	test('a refused code denies, clears the handoff cookie, and sets no session', async () => {
		for (const reason of ['invalid_code', 'expired_code', 'wrong_app', 'invalid_verifier', 'disabled'] as const) {
			const response = await service(new FakeIam({ exchangeAuthCode: { ok: false, reason } }))(callback('c'))
			expect(response.status).toBe(403)
			expect(cookie(response)).toBeNull()
			expect(cookie(response, `${HANDOFF_COOKIE_PREFIX}${STATE}`)?.attributes).toContain('Max-Age=0')
		}
	})

	test('a callback with no code is refused without consulting IAM', async () => {
		const iam = new FakeIam({})
		const response = await service(iam)(callback(null, { state: null }))
		expect(response.status).toBe(403)
		expect(iam.exchangeCalls).toBe(0)
	})

	test('a callback without the browser-held verifier spends the code and sets no session', async () => {
		// IAM consumes a code before it compares the verifier, so a verifier made for no challenge only spends it: whoever
		// started that sign-in elsewhere cannot redeem the code this browser shows (ADR-0067 §3).
		const iam = new FakeIam({ exchangeAuthCode: { ok: false, reason: 'invalid_verifier' } })
		const response = await service(iam)(callback('attacker-code', { verifier: null }))
		expect(response.status).toBe(403)
		expect(iam.seenCodes).toEqual(['attacker-code'])
		expect(iam.seenVerifiers).toHaveLength(1)
		expect(iam.seenVerifiers[0]).not.toBe(VERIFIER)
		expect(cookie(response)).toBeNull()
		expect(cookie(response, `${HANDOFF_COOKIE_PREFIX}${STATE}`)?.attributes).toContain('Max-Age=0')
	})

	test('a callback without the verifier sets no session even if IAM answered one', async () => {
		const iam = new FakeIam({ exchangeAuthCode: { ok: true, session: 'wrong', returnUrl: RETURN_URL, expiresAt: nowPlus(60) } })
		const response = await service(iam)(callback('attacker-code', { verifier: null }))
		expect(response.status).toBe(403)
		expect(cookie(response)).toBeNull()
	})

	test('an unreachable IAM is 503, not a deny that looks like a bad code', async () => {
		const response = await service(new FakeIam({ unreachable: true }))(callback('c'))
		expect(response.status).toBe(503)
		expect(cookie(response)).toBeNull()
		expect(cookie(response, `${HANDOFF_COOKIE_PREFIX}${STATE}`)?.attributes).toContain('Max-Age=0')
	})

	test('the callback is answered by the proxy and never becomes an allow', async () => {
		// A 2xx would let Caddy forward the request — with the code in the query — to the application.
		const iam = new FakeIam({ exchangeAuthCode: { ok: true, session: 's', returnUrl: RETURN_URL, expiresAt: nowPlus(60) } })
		const response = await service(iam)(callback('c'))
		expect(response.status).toBeGreaterThanOrEqual(300)
	})

	test('a failed redemption is readable — this is the one denial a person sees', async () => {
		const response = await service(new FakeIam({ exchangeAuthCode: { ok: false, reason: 'expired_code' } }))(callback('c'))

		expect(response.status).toBe(403)
		expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8')
		const body = await response.text()
		expect(body).not.toContain('forbidden')
		expect(body).toContain('Sign-in did not complete')
		// A link the reader clicks, relative to this app — never an automatic bounce back into login,
		// which loops forever for a browser that keeps IAM's session but drops the handoff cookie.
		expect(body).toContain('href="/"')
		expect(response.headers.get('location')).toBeNull()
	})

	test('the page names no deny reason — coarse reasons stay in the log', async () => {
		for (const reason of ['invalid_code', 'expired_code', 'wrong_app', 'invalid_verifier', 'disabled'] as const) {
			const body = await (await service(new FakeIam({ exchangeAuthCode: { ok: false, reason } }))(callback('c'))).text()
			expect(body).not.toContain(reason)
		}
		// The two 403 causes the proxy decides on its own are equally indistinguishable from out here.
		const missingVerifier = await (await service(new FakeIam({}))(callback('c', { verifier: null }))).text()
		const missingCode = await (await service(new FakeIam({}))(callback(null))).text()
		expect(missingVerifier).toBe(missingCode)
	})

	test('an unreachable IAM says so, rather than blaming the link', async () => {
		const body = await (await service(new FakeIam({ unreachable: true }))(callback('c'))).text()
		expect(body).toContain('Sign-in is unavailable')
		expect(body).not.toContain('expired')
	})

	test('an ordinary deny is untouched — only the callback answers in HTML', async () => {
		// The same 503 the callback now renders as a page, off the callback path: still flat text, because
		// on every other path the reader is a program.
		const response = await service(new FakeIam({ unreachable: true }))(verifyRequest({ path: '/dashboard', cookie: `${SESSION_COOKIE}=s` }))
		expect(response.status).toBe(503)
		expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8')
		expect(await response.text()).toBe('unavailable')
	})

	test('only a login bounce or callback sets a proxy cookie', async () => {
		const iam = new FakeIam({ mintToken: { ok: true, token: 'tok', expiresAt: nowPlus(300) } })
		for (const path of ['/healthz']) {
			const response = await service(iam)(verifyRequest({ path }))
			expect(response.headers.get('set-cookie')).toBeNull()
		}
		for (const path of ['/dashboard', '/__fabrika/auth/callbackx', '/__fabrika/auth']) {
			const response = await service(iam)(verifyRequest({ path }))
			expect(response.headers.getSetCookie().some((value) => value.startsWith(HANDOFF_COOKIE_PREFIX))).toBe(true)
		}
	})
})

function nowPlus(seconds: number): number {
	return Math.floor(Date.now() / 1000) + seconds
}
