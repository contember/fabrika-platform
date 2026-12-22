// The metadata server's token source: the one request it sends, what it takes for a token, and how it holds one. No test
// lets a token reach an error or the console.

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
	METADATA_TOKEN_URL,
	type MetadataTokenOptions,
	metadataTokens,
	TOKEN_EXPIRY_MARGIN_MS,
	TOKEN_FIRST_RETRY_MS,
	TOKEN_MAX_LIFETIME_MS,
	TOKEN_REFRESH_BEFORE_MS,
	TOKEN_RETRY_MS,
} from '../google/metadata'

const START = 1_800_000_000_000
const HOUR = 3_600_000
const UNREADABLE = 'the Google access token could not be read'

/** A token the server could answer, told apart by `label`. */
function bearer(label: string): string {
	return `ya29.c.${label}.0123456789abcdef`
}

function answer(label: string, livesMs = HOUR): Response {
	return Response.json({ access_token: bearer(label), expires_in: Math.floor(livesMs / 1000), token_type: 'Bearer' })
}

interface Harness {
	readonly options: MetadataTokenOptions
	readonly requests: { readonly url: string; readonly init: RequestInit }[]
	time: number
}

/** A source's options over `respond`, with a clock the test moves. */
function harness(respond: (count: number) => Response | Promise<Response>): Harness {
	const state: Harness = {
		requests: [],
		time: START,
		options: {
			now: () => state.time,
			fetch: async (url, init) => {
				state.requests.push({ url, init })
				return respond(state.requests.length)
			},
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
	for (const call of logged.mock.calls) expect(call.map(String).join(' ')).not.toContain('ya29')
	logged.mockRestore()
})

describe('metadataTokens', () => {
	test("asks the metadata server's fixed address once, with its header, following no redirect and no proxy", async () => {
		const state = harness(() => answer('first'))
		const source = metadataTokens(state.options)
		expect(await Promise.all([source.token(), source.token()])).toEqual([bearer('first'), bearer('first')])
		expect(await source.token()).toBe(bearer('first'))
		expect(state.requests).toHaveLength(1)
		expect(METADATA_TOKEN_URL).toBe('http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token')
		expect(state.requests[0]?.url).toBe(METADATA_TOKEN_URL)
		expect(state.requests[0]?.init).toMatchObject({ method: 'GET', headers: { 'metadata-flavor': 'Google' }, redirect: 'manual', proxy: false })
	})

	test('replaces a token in the background shortly before it expires, serving the held one meanwhile', async () => {
		const state = harness((count) => answer(`t${count}`))
		const source = metadataTokens(state.options)
		await source.token()
		state.time = START + HOUR - TOKEN_REFRESH_BEFORE_MS - 1
		await source.token()
		expect(state.requests).toHaveLength(1)
		state.time += 1
		expect(await source.token()).toBe(bearer('t1'))
		await Bun.sleep(0)
		expect(await source.token()).toBe(bearer('t2'))
		expect(state.requests).toHaveLength(2)
	})

	test("the same token from the server's cache keeps its first expiry, and waits before the next request", async () => {
		// The cached token's life, rounded up by a second: by its expiry alone it would look newer.
		const state = harness((count) => (count === 1 ? answer('cached') : count === 2 ? answer('cached', TOKEN_REFRESH_BEFORE_MS + 1000) : answer('next')))
		const source = metadataTokens(state.options)
		await source.token()
		state.time = START + HOUR - TOKEN_REFRESH_BEFORE_MS
		await source.token()
		await Bun.sleep(0)
		state.time += TOKEN_RETRY_MS - 1
		await source.token()
		await Bun.sleep(0)
		expect(state.requests).toHaveLength(2)
		// Of no use from its first expiry on, whatever the second answer said, so this read waits for a new one.
		state.time = START + HOUR - TOKEN_EXPIRY_MARGIN_MS
		expect(await source.token()).toBe(bearer('next'))
		expect(logged).not.toHaveBeenCalled()
	})

	test('a failed refresh keeps the held token to the end of its use, and is logged once', async () => {
		const state = harness((count) => (count === 1 ? answer('first') : new Response('no', { status: 500 })))
		const source = metadataTokens(state.options)
		await source.token()
		for (const before of [TOKEN_REFRESH_BEFORE_MS, TOKEN_EXPIRY_MARGIN_MS + 1000]) {
			state.time = START + HOUR - before
			expect(await source.token()).toBe(bearer('first'))
			await Bun.sleep(0)
		}
		expect(state.requests).toHaveLength(3)
		// The wait after the last failure ends with the token's use: the next read asks again rather than failing at once.
		state.time = START + HOUR - TOKEN_EXPIRY_MARGIN_MS
		expect(await refusal(source.token())).toBe(UNREADABLE)
		expect(state.requests).toHaveLength(4)
		expect(logged).toHaveBeenCalledTimes(1)
	})

	test('a server that is not up yet on a new pod costs a second, not the wait of a held token', async () => {
		const state = harness((count) => (count === 1 ? Promise.reject(new Error('connection refused')) : answer('late')))
		const source = metadataTokens(state.options)
		expect(await refusal(source.token())).toBe(UNREADABLE)
		// Within the wait nothing is sent.
		expect(await refusal(source.token())).toBe(UNREADABLE)
		expect(state.requests).toHaveLength(1)
		state.time += TOKEN_FIRST_RETRY_MS
		expect(await source.token()).toBe(bearer('late'))
	})

	test('an answer that is no usable token is refused', async () => {
		const good = { access_token: bearer('x'), expires_in: 3600, token_type: 'Bearer' }
		const answers: readonly (() => Response)[] = [
			() => new Response('denied', { status: 403 }),
			() => new Response(null, { status: 302, headers: { location: 'http://attacker.example/' } }),
			() => new Response('not json'),
			() => Response.json(null),
			() => Response.json({ ...good, token_type: 'MAC' }),
			() => Response.json({ ...good, token_type: undefined }),
			() => Response.json({ ...good, access_token: 'has spaces and\nnewlines' }),
			() => Response.json({ ...good, expires_in: '3600' }),
			() => Response.json({ ...good, expires_in: 0 }),
			() => Response.json({ ...good, expires_in: 1_800_003_600 }),
			() => answer('long', TOKEN_MAX_LIFETIME_MS + 1000),
			() => answer('short', TOKEN_EXPIRY_MARGIN_MS),
			() => Response.json({ ...good, padding: 'p'.repeat(70_000) }),
		]
		for (const respond of answers) {
			const state = harness(respond)
			expect(await refusal(metadataTokens(state.options).token())).toBe(UNREADABLE)
			expect(state.requests).toHaveLength(1)
		}
	})
})
