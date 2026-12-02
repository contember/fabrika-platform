import { describe, expect, test } from 'bun:test'
import {
	createPkcePair,
	exchangeGitHubUserCode,
	type GitHubAppFetch,
	GitHubUserAuthorizationError,
	gitHubUserAuthorizationUrl,
	pkceChallenge,
	readGitHubUser,
	revokeGitHubUserToken,
} from '../index'

const CLIENT_ID = 'Iv23liExampleClient'
const CLIENT_SECRET = 'client-secret-sentinel'
const CODE = 'code-sentinel'
const TOKEN = 'ghu_tokensentinel'
const REDIRECT_URI = 'https://control.example.test/api/github/user/callback'
// RFC 7636 appendix B: the random octets, the verifier they encode and its S256 challenge.
const RFC_OCTETS = [
	116,
	24,
	223,
	180,
	151,
	153,
	224,
	37,
	79,
	250,
	96,
	125,
	216,
	173,
	187,
	186,
	22,
	212,
	37,
	77,
	105,
	214,
	191,
	240,
	91,
	88,
	5,
	88,
	83,
	132,
	141,
	121,
]
const RFC_VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
const RFC_CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'

interface Call {
	readonly url: string
	readonly init: RequestInit | undefined
}

function capturing(responses: readonly Response[]): { readonly fetch: GitHubAppFetch; readonly calls: Call[] } {
	const calls: Call[] = []
	let index = 0
	return {
		calls,
		fetch: (input, init) => {
			calls.push({ url: String(input), init })
			const response = responses[index++]
			return response === undefined ? Promise.reject(new Error('unexpected request')) : Promise.resolve(response)
		},
	}
}

function callAt(calls: readonly Call[], index: number): Call {
	const call = calls[index]
	if (call === undefined) throw new Error(`no request ${index}`)
	return call
}

async function failureOf(promise: Promise<unknown>): Promise<GitHubUserAuthorizationError> {
	const raised = await promise.then(() => undefined, (error: unknown) => error)
	if (!(raised instanceof GitHubUserAuthorizationError)) throw new Error('expected a GitHubUserAuthorizationError')
	for (const sentinel of [CLIENT_SECRET, CODE, TOKEN]) expect(raised.message).not.toContain(sentinel)
	return raised
}

const exchange = (fetch: GitHubAppFetch) =>
	exchangeGitHubUserCode(
		{ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, code: CODE, redirectUri: REDIRECT_URI, codeVerifier: RFC_VERIFIER },
		{ fetch },
	)

describe('GitHub user authorization URL', () => {
	test('names the client, the callback, the state and an S256 challenge, and refuses sign-up', () => {
		const url = new URL(gitHubUserAuthorizationUrl({ clientId: CLIENT_ID, redirectUri: REDIRECT_URI, state: 'state-1', codeChallenge: RFC_CHALLENGE }))
		expect(`${url.origin}${url.pathname}`).toBe('https://github.com/login/oauth/authorize')
		expect(Object.fromEntries(url.searchParams)).toEqual({
			client_id: CLIENT_ID,
			redirect_uri: REDIRECT_URI,
			state: 'state-1',
			code_challenge: RFC_CHALLENGE,
			code_challenge_method: 'S256',
			allow_signup: 'false',
		})
	})

	test.each([
		{ clientId: '' },
		{ clientId: 'Iv1/../x' },
		{ redirectUri: 'http://control.example.test/callback' },
		{ state: '' },
		{ state: 'a b' },
		{ codeChallenge: 'short' },
	])('refuses invalid input %j', (override) => {
		expect(() =>
			gitHubUserAuthorizationUrl({ clientId: CLIENT_ID, redirectUri: REDIRECT_URI, state: 'state-1', codeChallenge: RFC_CHALLENGE, ...override })
		)
			.toThrow('invalid')
	})
})

describe('PKCE', () => {
	test('derives the RFC 7636 appendix B challenge', async () => {
		expect(await pkceChallenge(RFC_VERIFIER)).toBe(RFC_CHALLENGE)
		expect(await createPkcePair(() => new Uint8Array(RFC_OCTETS))).toEqual({ verifier: RFC_VERIFIER, challenge: RFC_CHALLENGE })
	})

	test('encodes 32 random bytes as the verifier and pairs it with its challenge', async () => {
		const pair = await createPkcePair((length) => new Uint8Array(length).fill(0xfb))
		expect(pair.verifier).toHaveLength(43)
		expect(pair.verifier).toMatch(/^[A-Za-z0-9_-]+$/)
		expect(pair.challenge).toBe(await pkceChallenge(pair.verifier))
		const random = await createPkcePair()
		expect(random.verifier).toHaveLength(43)
		expect(random.verifier).not.toBe((await createPkcePair()).verifier)
	})

	test('refuses a random source of the wrong length', async () => {
		await expect(createPkcePair(() => new Uint8Array(16))).rejects.toThrow('wrong length')
	})
})

describe('GitHub user code exchange', () => {
	test('posts the code with the client credentials and the verifier, and returns the token', async () => {
		const capture = capturing([Response.json({ access_token: TOKEN, token_type: 'bearer', scope: '' })])
		expect(await exchange(capture.fetch)).toBe(TOKEN)
		const call = callAt(capture.calls, 0)
		expect(call.url).toBe('https://github.com/login/oauth/access_token')
		expect(call.init?.method).toBe('POST')
		expect(call.init?.redirect).toBe('manual')
		expect(new Headers(call.init?.headers).get('accept')).toBe('application/json')
		expect(JSON.parse(String(call.init?.body))).toEqual({
			client_id: CLIENT_ID,
			client_secret: CLIENT_SECRET,
			code: CODE,
			redirect_uri: REDIRECT_URI,
			code_verifier: RFC_VERIFIER,
		})
	})

	test.each([
		{ error: 'bad_verification_code', expected: 'code_rejected' },
		{ error: 'redirect_uri_mismatch', expected: 'code_rejected' },
		{ error: 'incorrect_client_credentials', expected: 'client_rejected' },
	])('classifies GitHub $error as $expected', async ({ error, expected }) => {
		const capture = capturing([Response.json({ error, error_description: `${CODE} ${CLIENT_SECRET}` })])
		expect((await failureOf(exchange(capture.fetch))).code).toBe(expected)
	})

	test('a redirect is unavailable and is never followed', async () => {
		const capture = capturing([new Response(null, { status: 302, headers: { location: 'https://evil.example/' } })])
		expect((await failureOf(exchange(capture.fetch))).code).toBe('unavailable')
		expect(capture.calls).toHaveLength(1)
		expect(callAt(capture.calls, 0).init?.redirect).toBe('manual')
	})

	test.each([
		{ name: 'a server error', fetch: (): Promise<Response> => Promise.resolve(new Response(TOKEN, { status: 500 })) },
		{ name: 'a network failure', fetch: (): Promise<Response> => Promise.reject(new Error(`connect ${CLIENT_SECRET}`)) },
		{ name: 'a body without a token', fetch: (): Promise<Response> => Promise.resolve(Response.json({ token_type: 'bearer' })) },
		{ name: 'a token with whitespace', fetch: (): Promise<Response> => Promise.resolve(Response.json({ access_token: 'a b', token_type: 'bearer' })) },
		{ name: 'a body that is not JSON', fetch: (): Promise<Response> => Promise.resolve(new Response(`<html>${TOKEN}`)) },
		{
			name: 'an oversized body',
			fetch: (): Promise<Response> => Promise.resolve(new Response(JSON.stringify({ access_token: TOKEN.repeat(10_000) }))),
		},
	])('$name is unavailable', async ({ fetch }) => {
		expect((await failureOf(exchange(fetch))).code).toBe('unavailable')
	})

	test('a request past its deadline is unavailable; a caller abort stays an abort', async () => {
		const hanging: GitHubAppFetch = (_input, init) =>
			new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))))
		const input = { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, code: CODE, redirectUri: REDIRECT_URI, codeVerifier: RFC_VERIFIER }
		expect((await failureOf(exchangeGitHubUserCode(input, { fetch: hanging, timeoutMs: 10 }))).code).toBe('unavailable')
		const controller = new AbortController()
		const pending = exchangeGitHubUserCode(input, { fetch: hanging, signal: controller.signal })
		controller.abort()
		const raised = await pending.then(() => undefined, (error: unknown) => error)
		expect(raised instanceof DOMException ? raised.name : '').toBe('AbortError')
		await expect(exchangeGitHubUserCode(input, { fetch: hanging, timeoutMs: 30_001 })).rejects.toThrow('timeout is invalid')
	})
})

describe('GitHub user read', () => {
	test('reads the id, login and type with the token', async () => {
		const capture = capturing([Response.json({ id: 583231, login: 'octocat', type: 'User', name: 'ignored' })])
		expect(await readGitHubUser(TOKEN, { fetch: capture.fetch })).toEqual({ id: 583231, login: 'octocat', type: 'User' })
		const call = callAt(capture.calls, 0)
		expect(call.url).toBe('https://api.github.com/user')
		expect(call.init?.redirect).toBe('manual')
		const headers = new Headers(call.init?.headers)
		expect(headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
		expect(headers.get('accept')).toBe('application/vnd.github+json')
		expect(headers.get('x-github-api-version')).toBe('2022-11-28')
	})

	test.each([
		{ id: 0, login: 'octocat', type: 'User' },
		{ id: Number.MAX_SAFE_INTEGER + 1, login: 'octocat', type: 'User' },
		{ id: '583231', login: 'octocat', type: 'User' },
		{ id: 583231, login: 'octo_cat', type: 'User' },
		{ id: 583231, login: 'a'.repeat(40), type: 'User' },
		{ id: 583231, login: 'octocat' },
	])('refuses a malformed user %j', async (body) => {
		expect((await failureOf(readGitHubUser(TOKEN, { fetch: capturing([Response.json(body)]).fetch }))).code).toBe('unavailable')
	})

	test('a refused token is unavailable', async () => {
		const capture = capturing([new Response(JSON.stringify({ message: TOKEN }), { status: 401 })])
		expect((await failureOf(readGitHubUser(TOKEN, { fetch: capture.fetch }))).code).toBe('unavailable')
	})
})

describe('GitHub user token revocation', () => {
	test('deletes the token with the client credentials as basic auth', async () => {
		const capture = capturing([new Response(null, { status: 204 })])
		await revokeGitHubUserToken({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, token: TOKEN }, { fetch: capture.fetch })
		const call = callAt(capture.calls, 0)
		expect(call.url).toBe(`https://api.github.com/applications/${CLIENT_ID}/token`)
		expect(call.init?.method).toBe('DELETE')
		expect(call.init?.redirect).toBe('manual')
		expect(new Headers(call.init?.headers).get('authorization')).toBe(`Basic ${btoa(`${CLIENT_ID}:${CLIENT_SECRET}`)}`)
		expect(JSON.parse(String(call.init?.body))).toEqual({ access_token: TOKEN })
	})

	test.each([200, 302, 404, 422])('a %i is unavailable', async (status) => {
		const capture = capturing([new Response(status === 200 ? TOKEN : null, { status })])
		const failure = await failureOf(revokeGitHubUserToken({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, token: TOKEN }, { fetch: capture.fetch }))
		expect(failure.code).toBe('unavailable')
	})
})
