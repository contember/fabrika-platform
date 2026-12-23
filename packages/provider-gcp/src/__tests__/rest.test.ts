// The transport of Google's APIs: what it sends, what it reads, and what an error may carry. The fake checks every
// request's form (`helpers/fake-google.ts`); the cases the fake cannot produce use a `fetch` of their own.

import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { googleClient, type GoogleClientOptions, GoogleError, type GoogleRequest, isNotFound, isThrottled } from '../google/rest'
import { FAKE_GOOGLE_TOKEN, FAKE_ROUTE_MISSING, fakeGoogle, FakeGoogleAnswer, googleError, legacyGoogleError } from './helpers/fake-google'

const BUILDS = ['projects', 'fabrika-prod', 'locations', 'europe-west3', 'builds'] as const
const BUILDS_URL = 'https://cloudbuild.googleapis.com/v1/projects/fabrika-prod/locations/europe-west3/builds'
const GET: GoogleRequest = { method: 'GET', service: 'cloudBuild', path: BUILDS }
const named = z.object({ name: z.string() })

/** The `GoogleError` a call fails with; none carries the bearer. */
async function failure(call: Promise<unknown>): Promise<GoogleError> {
	try {
		await call
	} catch (error) {
		if (!(error instanceof GoogleError)) throw error
		expect(error.message).not.toContain(FAKE_GOOGLE_TOKEN)
		return error
	}
	throw new Error('the call did not fail')
}

/** Options whose every request gets `respond`'s answer. */
function answering(respond: (init: RequestInit) => Promise<Response> | Response, more: Partial<GoogleClientOptions> = {}): GoogleClientOptions {
	return { tokens: { token: () => Promise.resolve(FAKE_GOOGLE_TOKEN) }, fetch: async (_input, init) => respond(init), ...more }
}

describe('the Google client', () => {
	test("sends a GET to the service's own origin and reads the answer with the schema", async () => {
		const { options, calls } = fakeGoogle({ [`GET ${BUILDS_URL}`]: () => ({ name: 'x', other: 1 }) })
		const request: GoogleRequest = { ...GET, query: [['filter', 'tags="a&b"'], ['pageSize', '2']] }
		expect(await googleClient(options).call('CloudBuild.ListBuilds', request, named)).toEqual({ name: 'x' })
		expect(calls).toEqual([{ method: 'GET', url: BUILDS_URL, query: { filter: 'tags="a&b"', pageSize: '2' }, body: undefined }])
	})

	test('sends a body as JSON, and a custom method after a colon', async () => {
		const { options, calls } = fakeGoogle({
			[`POST ${BUILDS_URL}`]: () => ({ name: 'created' }),
			[`POST ${BUILDS_URL}/b1:cancel`]: () => ({ name: 'cancelled' }),
		})
		const client = googleClient(options)
		await client.call('CloudBuild.CreateBuild', { ...GET, method: 'POST', body: { tags: ['t'] } }, named)
		await client.call('CloudBuild.CancelBuild', { ...GET, method: 'POST', path: [...BUILDS, 'b1'], customMethod: 'cancel' }, named)
		expect(calls.map((call) => call.body)).toEqual([{ tags: ['t'] }, undefined])
	})

	test('a 204 reads as an empty object; any other empty answer is a cut-off one', async () => {
		const url = 'https://storage.googleapis.com/storage/v1/b/bucket/o/object'
		const { options } = fakeGoogle({ [`DELETE ${url}`]: () => new FakeGoogleAnswer(204, undefined) })
		const remove: GoogleRequest = { method: 'DELETE', service: 'cloudStorage', path: ['b', 'bucket', 'o', 'object'] }
		expect(await googleClient(options).call('CloudStorage.DeleteObject', remove, z.object({}).strict())).toEqual({})
		const cut = googleClient(answering(() => new Response('')))
		expect(await failure(cut.call('Get', GET, z.object({})))).toMatchObject({ code: 'invalid_answer', detail: 'empty', retryable: false })
	})

	test("an error is Google's status, its reason and the HTTP status, never the message", async () => {
		const { options } = fakeGoogle({ [`GET ${BUILDS_URL}`]: () => googleError(403, 'PERMISSION_DENIED', 'SERVICE_DISABLED') })
		const client = googleClient(options)
		const denied = await failure(client.call('CloudBuild.ListBuilds', GET, named))
		expect(denied.message).toBe('Google CloudBuild.ListBuilds failed: PERMISSION_DENIED (HTTP 403) [SERVICE_DISABLED]')
		expect(denied.retryable).toBe(false)
		const missing = await failure(client.call('Get', { ...GET, path: ['projects', 'other'] }, named))
		expect(missing.code).toBe(FAKE_ROUTE_MISSING)
		expect(isNotFound(missing)).toBe(true)
	})

	test('reads the older error form by its reason, and a rate refusal it answers with a 403 as throttled', async () => {
		const failing = (answer: FakeGoogleAnswer): Promise<GoogleError> =>
			failure(googleClient(fakeGoogle({ [`GET ${BUILDS_URL}`]: () => answer }).options).call('Get', GET, named))
		const missing = await failing(legacyGoogleError(404, 'notFound'))
		expect(missing).toMatchObject({ code: 'notFound', retryable: false })
		expect(isThrottled(missing)).toBe(false)
		const throttled = await failing(legacyGoogleError(403, 'rateLimitExceeded'))
		expect(throttled).toMatchObject({ code: 'rateLimitExceeded', retryable: true })
		expect(isThrottled(throttled)).toBe(true)
		// A 403 that carries a status too, with the rate limit in either form's reason.
		const both = { status: 'PERMISSION_DENIED', errors: [{ reason: 'rateLimitExceeded' }] }
		for (const answer of [new FakeGoogleAnswer(403, { error: both }), googleError(403, 'PERMISSION_DENIED', 'RATE_LIMIT_EXCEEDED')]) {
			const limited = await failing(answer)
			expect(limited).toMatchObject({ code: 'PERMISSION_DENIED', retryable: true })
			expect(isThrottled(limited)).toBe(true)
		}
		const denied = await failing(new FakeGoogleAnswer(403, { error: { ...both, errors: [{ reason: 'forbidden' }] } }))
		expect(denied).toMatchObject({ code: 'PERMISSION_DENIED', detail: 'forbidden', retryable: false })
		expect(isThrottled(denied)).toBe(false)
		const exhausted = await failing(googleError(429, 'RESOURCE_EXHAUSTED', undefined, { 'retry-after': '17' }))
		expect(exhausted).toMatchObject({ retryable: true, retryAfterMs: 17_000 })
		expect(isThrottled(exhausted)).toBe(true)
	})

	test('a code of another form is unknown, and an error page past the bound keeps its status', async () => {
		const failing = (status: number, body: string): Promise<GoogleError> =>
			failure(googleClient(answering(() => new Response(body, { status }), { maxAnswerBytes: 256 })).call('Get', GET, named))
		expect(await failing(400, '{"error":{"status":"a code with spaces"}}')).toMatchObject({ code: 'unknown', retryable: false })
		expect(await failing(400, '{"error":"text"}')).toMatchObject({ code: 'unknown' })
		expect(await failing(502, '<html>bad gateway</html>')).toMatchObject({ code: 'unknown', retryable: true })
		expect(await failing(503, 'x'.repeat(1000))).toMatchObject({ code: 'unknown', status: 503, retryable: true })
	})

	test('an answer the schema refuses names its fields, never a value', async () => {
		const { options } = fakeGoogle({ [`GET ${BUILDS_URL}`]: () => ({ name: { secret: 'value-not-to-quote' } }) })
		const error = await failure(googleClient(options).call('Get', GET, named))
		expect(error).toMatchObject({ code: 'invalid_answer', detail: 'schema: name', retryable: false })
		expect(error.message).not.toContain('value-not-to-quote')
		const text = googleClient(answering(() => new Response('not json')))
		expect(await failure(text.call('Get', GET, named))).toMatchObject({ code: 'invalid_answer', detail: 'not JSON' })
		const long = googleClient(answering(() => Response.json({ name: 'x'.repeat(2048) }), { maxAnswerBytes: 1024 }))
		expect(await failure(long.call('Get', GET, named))).toMatchObject({ code: 'answer_too_large', retryable: false })
	})

	test('a redirect is not followed and not ok', async () => {
		const seen: (string | undefined)[] = []
		const client = googleClient(answering((init) => {
			seen.push(init.redirect)
			return new Response(null, { status: 307, headers: { location: 'https://elsewhere.example/' } })
		}))
		expect(await failure(client.call('Get', GET, named))).toMatchObject({ code: 'redirect', status: 307, retryable: false })
		expect(seen).toEqual(['manual'])
	})

	test('a request of another form is refused before a token is read or anything is sent', async () => {
		let touched = 0
		const client = googleClient({
			tokens: {
				token: () => {
					touched += 1
					return Promise.resolve(FAKE_GOOGLE_TOKEN)
				},
			},
			fetch: () => {
				touched += 1
				return Promise.resolve(new Response('{}'))
			},
		})
		expect(await failure(client.call('not an operation', GET, named))).toMatchObject({ code: 'invalid_operation' })
		const refused: readonly (readonly [Partial<GoogleRequest>, string])[] = [
			[{ path: [] }, 'path'],
			[{ path: Array.from({ length: 13 }, () => 'a') }, 'path'],
			...['', '.', '..', 'a/b', 'a?x=1', 'a#b', 'a%2Fb', 'b1:cancel', 'a b', 'a\n'].map((segment) => [{ path: ['projects', segment] }, 'path'] as const),
			...['', '/a', 'a/', 'a//b', 'a/../b', 'a%2Fb', 'a'.repeat(1025)].map((objectName) => [{ objectName }, 'objectName'] as const),
			[{ customMethod: 'cancel/x' }, 'customMethod'],
			[{ query: [['access_token', 'x']] }, 'query'],
			[{ query: [['options.access_token', 'x']] }, 'query'],
			[{ query: [['options.', 'x']] }, 'query'],
			[{ query: [['a&b', '1']] }, 'query'],
			[{ body: {} }, 'body'],
			[{ method: 'POST', body: { big: 1n } }, 'body'],
		]
		for (const [change, detail] of refused) {
			expect(await failure(client.call('Get', { ...GET, ...change }, named))).toMatchObject({
				code: 'invalid_request',
				detail,
				status: 0,
				retryable: false,
			})
		}
		expect(touched).toBe(0)
	})

	test('a token source that fails is `credentials`, retryable, and nothing is sent', async () => {
		let requests = 0
		const options = answering(() => {
			requests += 1
			return new Response('{}')
		}, { tokens: { token: () => Promise.reject(new Error(`the server said ${FAKE_GOOGLE_TOKEN}`)) } })
		expect(await failure(googleClient(options).call('Get', GET, named))).toMatchObject({ code: 'credentials', status: 0, retryable: true })
		expect(requests).toBe(0)
	})

	test("the caller's abort is `aborted`, the deadline is `timeout`, a failed connection is `unreachable`", async () => {
		const hanging = (init: RequestInit): Promise<Response> =>
			new Promise((_resolve, reject) => {
				init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
			})
		const client = googleClient(answering(hanging))
		expect(await failure(client.call('Get', GET, named, AbortSignal.abort()))).toMatchObject({ code: 'aborted', retryable: false })
		const controller = new AbortController()
		const inFlight = failure(client.call('Get', GET, named, controller.signal))
		controller.abort()
		expect(await inFlight).toMatchObject({ code: 'aborted', retryable: false })
		const short = { timeoutMs: 5 }
		expect(await failure(googleClient(answering(hanging, short)).call('Get', GET, named))).toMatchObject({ code: 'timeout', retryable: true })
		// A token source that never answers is held to the same deadline.
		const stuck = { ...short, tokens: { token: () => new Promise<string>(() => {}) } }
		expect(await failure(googleClient(answering(hanging, stuck)).call('Get', GET, named))).toMatchObject({ code: 'timeout', retryable: true })
		const refusing = googleClient(answering(() => Promise.reject(new Error(`connect failed with ${FAKE_GOOGLE_TOKEN}`))))
		expect(await failure(refusing.call('Get', GET, named))).toMatchObject({ code: 'unreachable', retryable: true })
	})
})
