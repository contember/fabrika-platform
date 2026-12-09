// The Resource Manager client: what it sends, what it reads, and what an error may carry. The fake checks every request's
// form (`helpers/fake-arm.ts`); the cases the fake cannot produce use a `fetch` of their own.

import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { ARM_ORIGIN, armClient, type ArmClientOptions, armResourcePath, AzureError, isNotFound, isThrottled } from '../azure/arm'
import { armAnswer, armError, FAKE_ARM_REFUSAL, FAKE_ARM_ROUTE_MISSING, FAKE_ARM_TOKEN, FAKE_SCOPE, fakeArm } from './helpers/fake-arm'

const VERSION = '2026-07-01'
const APP = armResourcePath(FAKE_SCOPE, 'Microsoft.App', ['containerApps', 'notes-prod'])
const named = z.object({ name: z.string() })

/** The `AzureError` a call fails with. */
async function failure(call: Promise<unknown>): Promise<AzureError> {
	try {
		await call
	} catch (error) {
		if (error instanceof AzureError) return error
		throw error
	}
	throw new Error('the call did not fail')
}

/** Options whose every request gets `respond`'s answer, with the fake's bearer. */
function answering(
	respond: (input: string, init: RequestInit) => Promise<Response> | Response,
	more: Partial<ArmClientOptions> = {},
): ArmClientOptions {
	return { tokens: { token: () => Promise.resolve(FAKE_ARM_TOKEN) }, fetch: (input, init) => Promise.resolve(respond(input, init)), ...more }
}

describe('armResourcePath', () => {
	test('joins the scope, the resource provider and the segments', () => {
		expect(APP).toBe(
			'/subscriptions/0f1e2d3c-4b5a-4968-8776-655443322110/resourceGroups/fabrika-prod/providers/Microsoft.App/containerApps/notes-prod',
		)
		expect(armResourcePath(FAKE_SCOPE, 'Microsoft.ContainerRegistry', ['registries', 'fabrikaprod', 'listBuildSourceUploadUrl'])).toEndWith(
			'/providers/Microsoft.ContainerRegistry/registries/fabrikaprod/listBuildSourceUploadUrl',
		)
	})

	test('refuses a part that would add a segment, a query or an escape, naming the part and not its value', () => {
		const refusals: readonly (readonly [() => string, string])[] = [
			[() => armResourcePath({ ...FAKE_SCOPE, subscriptionId: 'me' }, 'Microsoft.App', ['jobs']), 'subscription'],
			[() => armResourcePath({ ...FAKE_SCOPE, resourceGroup: 'a/b' }, 'Microsoft.App', ['jobs']), 'resource group'],
			[() => armResourcePath({ ...FAKE_SCOPE, resourceGroup: 'group.' }, 'Microsoft.App', ['jobs']), 'resource group'],
			[() => armResourcePath({ ...FAKE_SCOPE, resourceGroup: 'g'.repeat(91) }, 'Microsoft.App', ['jobs']), 'resource group'],
			[() => armResourcePath(FAKE_SCOPE, 'Microsoft.App/x', ['jobs']), 'resource provider'],
			[() => armResourcePath(FAKE_SCOPE, 'App', ['jobs']), 'resource provider'],
			[() => armResourcePath(FAKE_SCOPE, 'Microsoft.App', []), 'segments'],
			[() => armResourcePath(FAKE_SCOPE, 'Microsoft.App', ['containerApps', '..']), 'segment 1'],
			[() => armResourcePath(FAKE_SCOPE, 'Microsoft.App', ['containerApps', 'a/b']), 'segment 1'],
			[() => armResourcePath(FAKE_SCOPE, 'Microsoft.App', ['containerApps', 'a?x=1']), 'segment 1'],
			[() => armResourcePath(FAKE_SCOPE, 'Microsoft.App', ['containerApps', 'a%2Fb']), 'segment 1'],
			[() => armResourcePath(FAKE_SCOPE, 'Microsoft.App', ['containerApps', '']), 'segment 1'],
		]
		for (const [build, part] of refusals) expect(build).toThrow(part)
		expect(() => armResourcePath(FAKE_SCOPE, 'Microsoft.App', ['containerApps', 'secret/value'])).not.toThrow('secret/value')
	})
})

describe('the Resource Manager client', () => {
	test('sends a GET with the bearer and the api-version, and reads the answer with the schema', async () => {
		const { options, calls } = fakeArm(VERSION, { [`GET ${APP}`]: () => ({ name: 'notes-prod', location: 'germanywestcentral' }) })
		const answer = await armClient(options).call('ContainerApps.Get', { method: 'GET', path: APP, apiVersion: VERSION }, named)
		expect(answer).toEqual({ status: 200, value: { name: 'notes-prod' }, requestId: 'fake-request-0001' })
		expect(calls).toEqual([{ method: 'GET', path: APP, apiVersion: VERSION, query: {}, body: undefined }])
	})

	test('sends a body as JSON, and further query parameters encoded', async () => {
		const { options, calls } = fakeArm(VERSION, { [`PUT ${APP}`]: (call) => armAnswer(201, { name: 'notes-prod', sent: call.body }) })
		const request = {
			method: 'PUT',
			path: APP,
			apiVersion: VERSION,
			query: [['$filter', "contains(name, 'a b')"]],
			body: { location: 'germanywestcentral', properties: { template: { revisionSuffix: 'r1' } } },
		} as const
		const answer = await armClient(options).call('ContainerApps.CreateOrUpdate', request, named)
		// An accepted long-running operation is told by its status; the client follows no status URL.
		expect(answer.status).toBe(201)
		expect(calls[0]?.body).toEqual(request.body)
		expect(calls[0]?.query).toEqual({ $filter: "contains(name, 'a b')" })
	})

	test('a POST without a body sends none, and an empty answer reads as an empty object', async () => {
		const stop = `${APP}/stop`
		const accepted = armAnswer(202, undefined, { 'azure-asyncoperation': 'https://elsewhere.example/op' })
		const { options, calls } = fakeArm(VERSION, { [`POST ${stop}`]: () => accepted })
		const empty = z.object({}).strict()
		const answer = await armClient(options).call('ContainerApps.Stop', { method: 'POST', path: stop, apiVersion: VERSION }, empty)
		expect(answer).toMatchObject({ status: 202, value: {} })
		// One request only: the status URL an answer names is never fetched.
		expect(calls).toHaveLength(1)
	})

	test('an empty 200 to a read or a write is a cut-off answer, never a resource with nothing set', async () => {
		const lenient = z.object({ name: z.string().optional() })
		const cut = answering(() => new Response('', { status: 200 }))
		for (const method of ['GET', 'PUT'] as const) {
			const body = method === 'PUT' ? { body: {} } : {}
			const error = await failure(armClient(cut).call('ContainerApps.Get', { method, path: APP, apiVersion: VERSION, ...body }, lenient))
			expect([error.code, error.detail, error.retryable]).toEqual(['invalid_answer', 'empty', false])
		}
		const deleted = await armClient(cut).call('ContainerApps.Delete', { method: 'DELETE', path: APP, apiVersion: VERSION }, lenient)
		expect(deleted.value).toEqual({})
	})

	test("an error answer is its code, status and request id, never the answer's message", async () => {
		const { options } = fakeArm(VERSION, { [`GET ${APP}`]: () => armError('ResourceNotFound', 404) })
		const error = await failure(armClient(options).call('ContainerApps.Get', { method: 'GET', path: APP, apiVersion: VERSION }, named))
		expect(error).toMatchObject({ operation: 'ContainerApps.Get', code: 'ResourceNotFound', status: 404, retryable: false })
		expect(error.requestId).toBe('fake-request-0001')
		expect(error.message).toBe('Azure ContainerApps.Get failed: ResourceNotFound (HTTP 404), request fake-request-0001')
		expect(error.message).not.toContain(FAKE_ARM_TOKEN)
		expect(isNotFound(error)).toBe(true)
		expect(isThrottled(error)).toBe(false)
	})

	test('a throttled call is retryable and carries the wait the answer asked for', async () => {
		const { options } = fakeArm(VERSION, { [`GET ${APP}`]: () => armError('TooManyRequests', 429, { 'retry-after': '17' }) })
		const error = await failure(armClient(options).call('ContainerApps.Get', { method: 'GET', path: APP, apiVersion: VERSION }, named))
		expect(error).toMatchObject({ code: 'TooManyRequests', status: 429, retryable: true, retryAfterMs: 17_000 })
		expect(isThrottled(error)).toBe(true)
	})

	test('a 5xx is retryable, a 4xx is not, and a code of another form is unknown', async () => {
		const client = (status: number, body: string): ReturnType<typeof armClient> => armClient(answering(() => new Response(body, { status })))
		const get = { method: 'GET', path: APP, apiVersion: VERSION } as const
		expect(await failure(client(503, '{"error":{"code":"ServiceUnavailable"}}').call('Get', get, named))).toMatchObject({ retryable: true })
		expect(await failure(client(409, '{"error":{"code":"Conflict"}}').call('Get', get, named))).toMatchObject({ code: 'Conflict', retryable: false })
		// Some services write the code at the top level.
		expect(await failure(client(400, '{"code":"BadRequest","message":"x"}').call('Get', get, named))).toMatchObject({ code: 'BadRequest' })
		expect(await failure(client(400, '{"error":{"code":"a code with spaces"}}').call('Get', get, named))).toMatchObject({ code: 'unknown' })
		const gateway = await failure(client(502, '<html>bad gateway</html>').call('Get', get, named))
		expect(gateway).toMatchObject({ code: 'unknown', status: 502, retryable: true })
	})

	test('an answer the schema refuses names its fields, never a value', async () => {
		const { options } = fakeArm(VERSION, { [`GET ${APP}`]: () => ({ name: 42, properties: { secret: 'value-not-to-quote' } }) })
		const error = await failure(armClient(options).call('ContainerApps.Get', { method: 'GET', path: APP, apiVersion: VERSION }, named))
		expect(error).toMatchObject({ code: 'invalid_answer', detail: 'schema: name', retryable: false })
		expect(error.message).not.toContain('value-not-to-quote')
		const text = armClient(answering(() => new Response('not json', { status: 200 })))
		const notJson = await failure(text.call('Get', { method: 'GET', path: APP, apiVersion: VERSION }, named))
		expect(notJson).toMatchObject({ code: 'invalid_answer', detail: 'not JSON' })
	})

	test('a redirect is not followed and not ok', async () => {
		let requests = 0
		const client = armClient(answering(() => {
			requests += 1
			return new Response(null, { status: 307, headers: { location: 'https://elsewhere.example/' } })
		}))
		const error = await failure(client.call('ContainerApps.Get', { method: 'GET', path: APP, apiVersion: VERSION }, named))
		expect(error).toMatchObject({ code: 'redirect', status: 307, retryable: false })
		expect(requests).toBe(1)
	})

	test('a request of another form is refused before a token is read or anything is sent', async () => {
		let tokens = 0
		let requests = 0
		const options: ArmClientOptions = {
			tokens: {
				token: () => {
					tokens += 1
					return Promise.resolve(FAKE_ARM_TOKEN)
				},
			},
			fetch: () => {
				requests += 1
				return Promise.resolve(new Response('{}'))
			},
		}
		const client = armClient(options)
		const get = { method: 'GET', path: APP, apiVersion: VERSION } as const
		const refused: readonly (readonly [Promise<unknown>, string, string | undefined])[] = [
			[client.call('not an operation', get, named), 'invalid_operation', undefined],
			[client.call('Get', { ...get, path: '/subscriptions' }, named), 'invalid_request', 'path'],
			[client.call('Get', { ...get, path: `${APP}/../other` }, named), 'invalid_request', 'path'],
			[client.call('Get', { ...get, path: `${APP}//other` }, named), 'invalid_request', 'path'],
			// Only what `armResourcePath` builds: one provider's namespace, then one to eight segments.
			[client.call('Get', { ...get, path: APP.replace('Microsoft.App', 'x') }, named), 'invalid_request', 'path'],
			[client.call('Get', { ...get, path: APP.replace('/containerApps/notes-prod', '') }, named), 'invalid_request', 'path'],
			[client.call('Get', { ...get, path: `${APP}${'/a'.repeat(7)}` }, named), 'invalid_request', 'path'],
			[client.call('Get', { ...get, path: APP.replace('fabrika-prod', 'group.') }, named), 'invalid_request', 'path'],
			[client.call('Get', { ...get, path: APP.replace('0f1e2d3c', 'ZZZZZZZZ') }, named), 'invalid_request', 'path'],
			[client.call('Get', { ...get, path: `${APP}?api-version=1` }, named), 'invalid_request', 'path'],
			[client.call('Get', { ...get, apiVersion: 'latest' }, named), 'invalid_request', 'apiVersion'],
			[client.call('Get', { ...get, query: [['api-version', '2020-01-01']] }, named), 'invalid_request', 'query'],
			[client.call('Get', { ...get, query: [['a&b', '1']] }, named), 'invalid_request', 'query'],
			[client.call('Get', { ...get, body: {} }, named), 'invalid_request', 'body'],
			[client.call('Put', { ...get, method: 'PUT', body: { big: 1n } }, named), 'invalid_request', 'body'],
			[armClient({ ...options, origin: 'http://management.azure.com' }).call('Get', get, named), 'invalid_request', 'origin'],
			[armClient({ ...options, origin: 'https://management.azure.com/path' }).call('Get', get, named), 'invalid_request', 'origin'],
		]
		// Every rejection gets its reader at once, before the first is awaited.
		const failures = refused.map(([call, code, detail]) => ({ error: failure(call), code, detail }))
		for (const { error, code, detail } of failures) expect(await error).toMatchObject({ code, detail, status: 0, retryable: false })
		expect({ tokens, requests }).toEqual({ tokens: 0, requests: 0 })
	})

	test('an http origin is taken only when allowed: a local emulator', async () => {
		const seen: string[] = []
		const options = answering((input) => {
			seen.push(input)
			return new Response('{"name":"x"}')
		}, { origin: 'http://127.0.0.1:8080', allowInsecureOrigin: true })
		await armClient(options).call('Get', { method: 'GET', path: APP, apiVersion: VERSION }, named)
		expect(seen).toEqual([`http://127.0.0.1:8080${APP}?api-version=${VERSION}`])
	})

	test('a token source that fails is `credentials`, retryable, and nothing is sent', async () => {
		let requests = 0
		const client = armClient({
			tokens: { token: () => Promise.reject(new Error(`the endpoint said ${FAKE_ARM_TOKEN}`)) },
			fetch: () => {
				requests += 1
				return Promise.resolve(new Response('{}'))
			},
		})
		const error = await failure(client.call('Get', { method: 'GET', path: APP, apiVersion: VERSION }, named))
		expect(error).toMatchObject({ code: 'credentials', status: 0, retryable: true })
		expect(error.message).not.toContain(FAKE_ARM_TOKEN)
		expect(requests).toBe(0)
	})

	test("the caller's abort is `aborted`, the deadline is `timeout`, a failed connection is `unreachable`", async () => {
		const get = { method: 'GET', path: APP, apiVersion: VERSION } as const
		const hanging = (_input: string, init: RequestInit): Promise<Response> =>
			new Promise((_resolve, reject) => {
				init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
			})
		const already = AbortSignal.abort()
		expect(await failure(armClient(answering(hanging)).call('Get', get, named, already))).toMatchObject({ code: 'aborted', retryable: false })
		const controller = new AbortController()
		const inFlight = failure(armClient(answering(hanging)).call('Get', get, named, controller.signal))
		controller.abort()
		expect(await inFlight).toMatchObject({ code: 'aborted', retryable: false })
		expect(await failure(armClient(answering(hanging, { timeoutMs: 5 })).call('Get', get, named))).toMatchObject({ code: 'timeout', retryable: true })
		const refusing = armClient(answering(() => Promise.reject(new Error(`connect failed with ${FAKE_ARM_TOKEN}`))))
		const error = await failure(refusing.call('Get', get, named))
		expect(error).toMatchObject({ code: 'unreachable', retryable: true })
		expect(error.message).not.toContain(FAKE_ARM_TOKEN)
	})

	test('an answer past the bound is refused, not read', async () => {
		const client = armClient(answering(() => new Response(JSON.stringify({ name: 'x'.repeat(2048) })), { maxAnswerBytes: 1024 }))
		const error = await failure(client.call('Get', { method: 'GET', path: APP, apiVersion: VERSION }, named))
		expect(error).toMatchObject({ code: 'answer_too_large', retryable: false })
	})

	test('the fake refuses what Resource Manager would: another api-version, and a call without a handler', async () => {
		const { options } = fakeArm(VERSION, { [`GET ${APP}`]: () => ({ name: 'x' }) })
		const client = armClient(options)
		expect(await failure(client.call('Get', { method: 'GET', path: APP, apiVersion: '2019-04-01' }, named))).toMatchObject({ code: FAKE_ARM_REFUSAL })
		expect(await failure(client.call('Delete', { method: 'DELETE', path: APP, apiVersion: VERSION }, named))).toMatchObject({
			code: FAKE_ARM_ROUTE_MISSING,
		})
		expect(ARM_ORIGIN).toBe('https://management.azure.com')
	})
})
