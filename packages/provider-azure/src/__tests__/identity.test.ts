// The managed identity's token source: the one request it sends, what it takes for a token, and how it holds one. No
// test lets a token, the header value or the endpoint reach an error or the console.

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
	ARM_TOKEN_RESOURCE,
	isIdentityEndpoint,
	type ManagedIdentityOptions,
	managedIdentityTokens,
	TOKEN_EXPIRY_MARGIN_MS,
	TOKEN_MAX_LIFETIME_MS,
	TOKEN_REFRESH_BEFORE_MS,
	TOKEN_RETRY_MS,
} from '../azure/identity'

const ENDPOINT = 'http://localhost:42356/msi/token'
const HEADER = 'identity-header-0123456789abcdef'
const environment = { IDENTITY_ENDPOINT: ENDPOINT, IDENTITY_HEADER: HEADER }
const START = 1_800_000_000_000

/** A token the endpoint could answer, told apart by `label`. */
function bearer(label: string): string {
	return `eyJ0eXAiOiJKV1Qi.${label}.c2lnbmF0dXJl`
}

/** The endpoint's answer for a token that expires `inMs` after `START`. */
function answer(label: string, inMs: number, form: 'string' | 'number' = 'string'): Response {
	const seconds = Math.floor((START + inMs) / 1000)
	return Response.json({ access_token: bearer(label), expires_on: form === 'string' ? String(seconds) : seconds, token_type: 'Bearer' })
}

interface Harness {
	readonly options: ManagedIdentityOptions
	readonly requests: { readonly url: string; readonly init: RequestInit }[]
	time: number
}

/** A source's options over `respond`, with a clock the test moves. */
function harness(respond: (count: number) => Response | Promise<Response>, more: Partial<ManagedIdentityOptions> = {}): Harness {
	const state: Harness = {
		requests: [],
		time: START,
		options: {
			resource: ARM_TOKEN_RESOURCE,
			environment,
			now: () => state.time,
			fetch: (url, init) => {
				state.requests.push({ url, init })
				return Promise.resolve(respond(state.requests.length))
			},
			...more,
		},
	}
	return state
}

/** The message `token()` rejects with. */
async function refusal(promise: Promise<string>): Promise<string> {
	try {
		await promise
	} catch (error) {
		return error instanceof Error ? error.message : ''
	}
	throw new Error('a token was answered')
}

let logged: ReturnType<typeof spyOn<Console, 'error'>>

beforeEach(() => {
	logged = spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
	// Whatever a failure logged names no value.
	for (const call of logged.mock.calls) {
		const line = call.map(String).join(' ')
		expect(line).not.toContain(HEADER)
		expect(line).not.toContain('eyJ0eXAi')
		expect(line).not.toContain('localhost')
	}
	logged.mockRestore()
})

describe('isIdentityEndpoint', () => {
	test("takes the container's own endpoint: the loopback or a link-local address over http, anything over https", () => {
		for (const endpoint of [ENDPOINT, 'http://127.0.0.1:41741/msi/token/', 'http://169.254.129.4:8081/msi/token', 'https://identity.example/token']) {
			expect(isIdentityEndpoint(endpoint)).toBe(true)
		}
	})

	test('refuses another host over http, and an endpoint with credentials, a query or a fragment', () => {
		const refused = [
			'',
			'localhost:42356/msi/token',
			'http://attacker.example/msi/token',
			'http://10.0.0.4/msi/token',
			'http://localhost.attacker.example/msi/token',
			'http://user:pass@localhost:42356/msi/token',
			'http://localhost:42356/msi/token?resource=x',
			'http://localhost:42356/msi/token#x',
			'ftp://localhost/msi/token',
		]
		for (const endpoint of refused) expect(isIdentityEndpoint(endpoint)).toBe(false)
	})
})

describe('managedIdentityTokens', () => {
	test('asks the endpoint once, with the header, the resource and the api-version, following no redirect', async () => {
		const state = harness(() => answer('first', 3_600_000))
		const source = managedIdentityTokens(state.options)
		expect(await source.token()).toBe(bearer('first'))
		expect(await source.token()).toBe(bearer('first'))
		expect(state.requests).toHaveLength(1)
		const [request] = state.requests
		expect(request?.url).toBe(`${ENDPOINT}?api-version=2019-08-01&resource=https%3A%2F%2Fmanagement.azure.com%2F`)
		expect(request?.init).toMatchObject({ method: 'GET', headers: { 'x-identity-header': HEADER }, redirect: 'manual' })
	})

	test('names a user-assigned identity by its client id, and reads `expires_on` as a number too', async () => {
		const clientId = '0f1e2d3c-4b5a-4968-8776-655443322110'
		const state = harness(() => answer('user', 3_600_000, 'number'), { clientId })
		expect(await managedIdentityTokens(state.options).token()).toBe(bearer('user'))
		expect(state.requests[0]?.url).toEndWith(`&client_id=${clientId}`)
	})

	test('refuses a resource or a client id of another form when it is made', () => {
		expect(() => managedIdentityTokens({ resource: 'management.azure.com' })).toThrow('`resource`')
		expect(() => managedIdentityTokens({ resource: 'https://management.azure.com/?x=1' })).toThrow('`resource`')
		expect(() => managedIdentityTokens({ resource: ARM_TOKEN_RESOURCE, clientId: 'me' })).toThrow('`clientId`')
	})

	test('replaces a token in the background shortly before it expires, serving the held one meanwhile', async () => {
		const state = harness((count) => answer(count === 1 ? 'first' : 'second', count === 1 ? 3_600_000 : 7_200_000))
		const source = managedIdentityTokens(state.options)
		expect(await source.token()).toBe(bearer('first'))
		state.time = START + 3_600_000 - TOKEN_REFRESH_BEFORE_MS
		// The held token still answers at once; the refresh it started lands before the next read.
		expect(await source.token()).toBe(bearer('first'))
		await Bun.sleep(0)
		expect(await source.token()).toBe(bearer('second'))
		expect(state.requests).toHaveLength(2)
	})

	test('a refresh that answers the same token waits before it asks again', async () => {
		const state = harness(() => answer('cached', 3_600_000))
		const source = managedIdentityTokens(state.options)
		await source.token()
		state.time = START + 3_600_000 - TOKEN_REFRESH_BEFORE_MS
		await source.token()
		await Bun.sleep(0)
		await source.token()
		await Bun.sleep(0)
		expect(state.requests).toHaveLength(2)
		state.time += TOKEN_RETRY_MS
		await source.token()
		await Bun.sleep(0)
		expect(state.requests).toHaveLength(3)
	})

	test('a failed refresh keeps the held token until it expires, then fails without quoting anything', async () => {
		const state = harness((count) => (count === 1 ? answer('first', 3_600_000) : new Response('no', { status: 500 })))
		const source = managedIdentityTokens(state.options)
		await source.token()
		state.time = START + 3_600_000 - TOKEN_EXPIRY_MARGIN_MS - 1000
		expect(await source.token()).toBe(bearer('first'))
		await Bun.sleep(0)
		expect(await source.token()).toBe(bearer('first'))
		state.time = START + 3_600_000 - TOKEN_EXPIRY_MARGIN_MS
		// Of no use any more (a request sent now may arrive after its expiry), and within the wait after the failure: no
		// request, an immediate refusal.
		expect(await refusal(source.token())).toBe('the managed identity token could not be read')
		expect(state.requests).toHaveLength(2)
		expect(logged).toHaveBeenCalledTimes(1)
	})

	test('a refresh that answered the same token shortly before its end does not keep the next request from asking', async () => {
		const state = harness((count) => (count <= 2 ? answer('cached', 3_600_000) : answer('next', 7_200_000)))
		const source = managedIdentityTokens(state.options)
		await source.token()
		const end = START + 3_600_000 - TOKEN_EXPIRY_MARGIN_MS
		state.time = end - 5000
		expect(await source.token()).toBe(bearer('cached'))
		await Bun.sleep(0)
		expect(state.requests).toHaveLength(2)
		// The wait after the fruitless refresh ends with the held token's use, not `TOKEN_RETRY_MS` later.
		state.time = end
		expect(await source.token()).toBe(bearer('next'))
		state.time = START + 3_600_000 + 1
		expect(await source.token()).toBe(bearer('next'))
		expect(state.requests).toHaveLength(3)
		expect(logged).not.toHaveBeenCalled()
	})

	test('an expiry further ahead than a token lives is refused: `expires_on` in another unit is never held', async () => {
		const milliseconds = (): Response => Response.json({ access_token: bearer('x'), expires_on: START + 3_600_000, token_type: 'Bearer' })
		for (const respond of [milliseconds, () => answer('long', TOKEN_MAX_LIFETIME_MS + 60_000), () => answer('short', TOKEN_EXPIRY_MARGIN_MS)]) {
			const state = harness(respond)
			expect(await refusal(managedIdentityTokens(state.options).token())).toBe('the managed identity token could not be read')
		}
		const state = harness(() => answer('day', 24 * 3_600_000))
		expect(await managedIdentityTokens(state.options).token()).toBe(bearer('day'))
	})

	test('concurrent first reads share one request', async () => {
		const state = harness(() => answer('first', 3_600_000))
		const source = managedIdentityTokens(state.options)
		expect(await Promise.all([source.token(), source.token(), source.token()])).toEqual([bearer('first'), bearer('first'), bearer('first')])
		expect(state.requests).toHaveLength(1)
	})

	test('an answer that is no token is refused: an error status, a redirect, another type, an expired or malformed one', async () => {
		const answers: readonly (() => Response)[] = [
			() => new Response('denied', { status: 403 }),
			() => new Response(null, { status: 302, headers: { location: 'http://attacker.example/' } }),
			() => new Response('not json'),
			() => Response.json({ access_token: bearer('x'), expires_on: String(Math.floor(START / 1000) + 3600), token_type: 'MAC' }),
			() => Response.json({ access_token: 'has spaces and\nnewlines', expires_on: String(Math.floor(START / 1000) + 3600) }),
			() => Response.json({ access_token: bearer('x'), expires_on: 'tomorrow' }),
			() => Response.json({ access_token: bearer('x') }),
			() => answer('expired', -1000),
			() => new Response(JSON.stringify({ access_token: bearer('x'), expires_on: '1900000000', padding: 'p'.repeat(70_000) })),
		]
		for (const respond of answers) {
			const state = harness(respond)
			expect(await refusal(managedIdentityTokens(state.options).token())).toBe('the managed identity token could not be read')
			expect(state.requests).toHaveLength(1)
		}
	})

	test('without the endpoint or its header nothing is sent', async () => {
		const elsewhere = { ...environment, IDENTITY_ENDPOINT: 'http://attacker.example/' }
		for (const broken of [{}, { IDENTITY_ENDPOINT: ENDPOINT }, { IDENTITY_HEADER: HEADER }, elsewhere]) {
			const state = harness(() => answer('first', 3_600_000), { environment: broken })
			expect(await refusal(managedIdentityTokens(state.options).token())).toBe('the managed identity token could not be read')
			expect(state.requests).toHaveLength(0)
		}
		// A header value that could split a header is not sent either.
		const state = harness(() => answer('first', 3_600_000), { environment: { ...environment, IDENTITY_HEADER: 'a\r\nx-other: b' } })
		expect(await refusal(managedIdentityTokens(state.options).token())).toBe('the managed identity token could not be read')
		expect(state.requests).toHaveLength(0)
	})

	test('the header is read at each fetch, because the platform rotates it', async () => {
		const rotating: Record<string, string> = { ...environment }
		const state = harness((count) => answer(`t${count}`, count * 3_600_000), { environment: rotating })
		const source = managedIdentityTokens(state.options)
		await source.token()
		rotating['IDENTITY_HEADER'] = 'rotated-header-fedcba9876543210'
		state.time = START + 3_600_000
		expect(await source.token()).toBe(bearer('t2'))
		expect(state.requests[1]?.init).toMatchObject({ headers: { 'x-identity-header': 'rotated-header-fedcba9876543210' } })
	})
})
