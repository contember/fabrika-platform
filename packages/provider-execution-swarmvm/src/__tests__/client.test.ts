import { describe, expect, test } from 'bun:test'
import { SwarmClient } from '../client'
import { SwarmError } from '../errors'
import { containerFixture } from './fixtures'

function client(
	fetch: (request: Request, options: RequestInit) => Promise<Response>,
	options: { deadlineMs?: number; maxBodyBytes?: number; maxLineBytes?: number } = {},
) {
	return new SwarmClient({
		baseOrigin: 'https://swarm.example',
		apiToken: 'private-api-token',
		fetch: (url, init) => fetch(new Request(url, init), init),
		...options,
	})
}

async function failure(operation: Promise<unknown>): Promise<SwarmError> {
	try {
		await operation
	} catch (error) {
		if (error instanceof SwarmError) return error
		throw error
	}
	throw new Error('Expected SwarmError')
}

describe('Swarm API transport', () => {
	test('literal Container validates; inventory never exposes a lease', async () => {
		const api = client(async (request) => {
			const url = new URL(request.url)
			if (url.pathname === '/container/acquire') return Response.json({ ...containerFixture, lease: 'secret-lease' })
			if (url.pathname === '/container') return Response.json([{ ...containerFixture, lease: 'unexpected-lease' }])
			if (url.pathname === '/pool') return Response.json({ minimumContainerCount: 0, maximumContainerCount: 4 })
			return Response.json(containerFixture)
		})
		expect((await api.acquire({ leaseTtlSeconds: 60, clean: true, start: true })).lease).toBe('secret-lease')
		expect(await api.get('container-one')).toEqual(containerFixture)
		expect(await api.list()).toEqual([containerFixture])
		expect(await api.pool()).toEqual({ minimumContainerCount: 0, maximumContainerCount: 4 })
	})

	test('exact paths and private headers; no cookies, admin token, force, or query credentials', async () => {
		const requests: Request[] = []
		const nativeOptions: RequestInit[] = []
		const api = client(async (request, options) => {
			requests.push(request)
			nativeOptions.push(options)
			return request.method === 'DELETE' ? new Response(null, { status: 200 }) : Response.json(containerFixture)
		})
		await api.renew('id/with space', 'lease-secret')
		await api.release('id/with space', 'lease-secret')
		await api.stop('id/with space', 'lease-secret')
		expect(await api.delete('id/with space', 'lease-secret')).toBe('confirmed')
		expect(requests.map((request) => new URL(request.url).pathname + new URL(request.url).search)).toEqual([
			'/container/id%2Fwith%20space/renew',
			'/container/id%2Fwith%20space/release?reset=true',
			'/container/id%2Fwith%20space/stop',
			'/container/id%2Fwith%20space?wait=true',
		])
		for (const request of requests) {
			expect(request.redirect).toBe('manual')
			expect(request.headers.get('Authorization')).toBe('Bearer private-api-token')
			expect(request.headers.get('X-Swarm-Lease')).toBe('lease-secret')
			expect(request.headers.get('Cookie')).toBeNull()
			expect(request.headers.get('X-Swarm-Admin-Token')).toBeNull()
			expect(request.url.includes('secret')).toBe(false)
		}
		for (const options of nativeOptions) expect(options.credentials).toBe('omit')
	})

	test('acquire TTL and exec timeout are bounded before fetch', async () => {
		let calls = 0
		const api = client(async () => {
			calls++
			return Response.json(containerFixture)
		})
		for (const ttl of [0, -1, 31622401, 1.1]) expect((await failure(api.acquire({ leaseTtlSeconds: ttl }))).category).toBe('invalid-input')
		expect((await failure(api.exec('id', 'lease', { command: ['true'], timeoutSeconds: 601 }))).category).toBe('invalid-input')
		expect(calls).toBe(0)
	})

	test('URL dot-segment IDs and oversized request bodies are rejected before fetch', async () => {
		let calls = 0
		const api = client(async () => {
			calls++
			return new Response()
		}, { maxBodyBytes: 128 })
		for (const id of ['.', '..']) expect((await failure(api.get(id))).category).toBe('invalid-input')
		expect((await failure(api.exec('id', 'lease', { command: ['echo', 'x'.repeat(200)], timeoutSeconds: 1 }))).category).toBe('body-limit')
		expect(calls).toBe(0)
	})

	test('rejects base paths, credentials, queries, fragments, and non-HTTP protocols', () => {
		for (
			const origin of [
				'https://swarm.example/',
				'https://swarm.example/path',
				'https://user:pass@swarm.example',
				'https://swarm.example?token=x',
				'https://swarm.example#x',
				'file:///tmp/swarm',
			]
		) {
			expect(() => new SwarmClient({ baseOrigin: origin, apiToken: 'token', fetch: async () => new Response() })).toThrow(SwarmError)
		}
	})

	test('400 held-by-other is a structured refusal, and never retries', async () => {
		let calls = 0
		const api = client(async () => {
			calls++
			return Response.json({
				error: {
					code: 'containerAction',
					message: 'secret-token https://private.example',
					meta: [
						{ code: 'containerAction', error: 'raw upstream text', metadata: { reason: ['held-by-other'], retryable: ['true'] } },
					],
				},
			}, { status: 400 })
		})
		const error = await failure(api.renew('container-one', 'wrong-lease'))
		expect(error.category).toBe('container-action')
		expect(error.status).toBe(400)
		expect(error.reasons).toEqual(['held-by-other'])
		expect(error.retryable).toEqual([true])
		expect(JSON.stringify(error) + error.stack).not.toContain('secret-token')
		expect(JSON.stringify(error)).not.toContain('private.example')
		expect(calls).toBe(1)
	})

	test('unknown and absent reason fields are valid; malformed metadata is rejected', async () => {
		const unknown = await failure(
			client(async () =>
				Response.json({ error: { code: 'containerAction', message: 'hidden', meta: [{ metadata: { reason: ['future-reason'] } }] } }, { status: 400 })
			).pool(),
		)
		expect(unknown.reasons).toBeNull()
		const absent = await failure(
			client(async () => Response.json({ error: { code: 'containerAction', message: 'platform refusal', meta: null } }, { status: 400 })).pool(),
		)
		expect(absent.reasons).toBeNull()
		expect(absent.retryable).toBeNull()
		const malformed = await failure(
			client(async () =>
				Response.json({ error: { code: 'containerAction', message: 'hidden', meta: [{ metadata: { reason: 'held-by-other' } }] } }, { status: 400 })
			).pool(),
		)
		expect(malformed.category).toBe('protocol')
	})

	test('202 deletion is unknown, even with wait=true', async () => {
		expect(await client(async () => new Response(null, { status: 202 })).delete('id', 'lease')).toBe('unknown')
	})

	test('missing acquisition lease and incomplete Container shapes fail boundary parsing', async () => {
		expect((await failure(client(async () => Response.json(containerFixture)).acquire({ leaseTtlSeconds: 60 }))).category).toBe('protocol')
		expect((await failure(client(async () => Response.json({ id: 'container-one', status: 'ACTIVE' })).get('container-one'))).category).toBe('protocol')
		const denied = await failure(
			client(async () => Response.json({ error: { code: 'notAuthorized', message: 'private credential diagnostic' } }, { status: 401 })).pool(),
		)
		expect(denied.category).toBe('unauthorized')
		expect(denied.reasons).toBeNull()
	})

	test('redirect and raw transport errors are sanitized and have no fallback', async () => {
		let calls = 0
		const redirected = client(async () => {
			calls++
			return new Response(null, { status: 302, headers: { Location: 'https://other.example' } })
		})
		expect((await failure(redirected.pool())).category).toBe('redirect')
		expect(calls).toBe(1)
		const error = await failure(
			client(async () => {
				throw new Error('https://token:secret@private.example')
			}).pool(),
		)
		expect(error.category).toBe('transport')
		expect(error.stack).not.toContain('secret')
	})

	test('fetch-thrown SwarmError is freshly normalized without raw message, cause, extra fields, or synthetic reasons', async () => {
		const secret = 'injected-private-credential'
		const incoming = Object.assign(new SwarmError('container-action', 400, ['held-by-other'], [true]), {
			message: secret,
			stack: secret,
			cause: secret,
			extra: secret,
		})
		Object.defineProperty(incoming, 'reasons', { value: ['held-by-other', secret, 'unknown'] })
		const outgoing = await failure(
			client(async () => {
				throw incoming
			}).pool(),
		)
		expect(outgoing).not.toBe(incoming)
		expect(outgoing.category).toBe('container-action')
		expect(outgoing.status).toBe(400)
		expect(outgoing.reasons).toEqual(['held-by-other'])
		expect(outgoing.retryable).toEqual([true])
		expect(outgoing.message).toBe('Swarm request did not complete successfully')
		expect(Object.hasOwn(outgoing, 'cause')).toBe(false)
		expect(Object.hasOwn(outgoing, 'extra')).toBe(false)
		expect(outgoing.stack + JSON.stringify(outgoing)).not.toContain(secret)
	})

	test('throwing diagnostic getters and invalid or oversized error fields cannot escape normalization', async () => {
		const secret = 'getter-private-credential'
		for (const property of ['category', 'status', 'reasons', 'retryable']) {
			const incoming = new SwarmError('container-action', 400, ['held-by-other'], [true])
			Object.defineProperty(incoming, property, {
				get() {
					throw new Error(secret)
				},
			})
			const outgoing = await failure(
				client(async () => {
					throw incoming
				}).pool(),
			)
			expect(outgoing.category).toBe('transport')
			expect(outgoing.reasons).toBeNull()
			expect(outgoing.stack + JSON.stringify(outgoing)).not.toContain(secret)
		}
		for (
			const [property, value] of [
				['category', secret],
				['status', secret],
				['reasons', Array.from({ length: 33 }, () => 'held-by-other')],
				['retryable', [secret]],
			]
		) {
			if (typeof property !== 'string') throw new Error('Invalid test property')
			const incoming = new SwarmError('container-action', 400)
			Object.defineProperty(incoming, property, { value })
			const outgoing = await failure(
				client(async () => {
					throw incoming
				}).pool(),
			)
			expect(outgoing.category).toBe('transport')
			expect(outgoing.stack + JSON.stringify(outgoing)).not.toContain(secret)
		}
		const messageGetter = new SwarmError('deadline')
		Object.defineProperty(messageGetter, 'message', {
			get() {
				throw new Error(secret)
			},
		})
		const outgoing = await failure(
			client(async () => {
				throw messageGetter
			}).pool(),
		)
		expect(outgoing.category).toBe('deadline')
		expect(outgoing.stack).not.toContain(secret)
	})

	test('actual response bytes are bounded independently of Content-Length', async () => {
		const api = client(async () => new Response('x'.repeat(101), { headers: { 'Content-Length': '1' } }), { maxBodyBytes: 100 })
		expect((await failure(api.pool())).category).toBe('body-limit')
	})

	test('deadline includes the body; abort cancels a paused body', async () => {
		let cancelled = false
		const api = client(async () =>
			new Response(
				new ReadableStream({
					cancel() {
						cancelled = true
					},
				}),
			), { deadlineMs: 20 })
		expect((await failure(api.pool())).category).toBe('deadline')
		expect(cancelled).toBe(true)
		const controller = new AbortController()
		const aborted = client(async () => {
			queueMicrotask(() => controller.abort())
			return new Response(new ReadableStream())
		})
		expect((await failure(aborted.pool(controller.signal))).category).toBe('aborted')
		let calls = 0
		expect(
			(await failure(
				client(async () => {
					calls++
					return new Response()
				}).pool(controller.signal),
			)).category,
		).toBe('aborted')
		expect(calls).toBe(0)
	})
})

describe('bounded NDJSON execution', () => {
	function exec(
		body: string | ReadableStream<Uint8Array>,
		options: { maxBodyBytes?: number; maxLineBytes?: number; deadlineMs?: number } = {},
		output?: 'utf8' | 'binary',
	) {
		return client(async () => new Response(body), options).exec('container-one', 'lease-secret', { command: ['printf', 'hi'], timeoutSeconds: 10 }, {
			output,
		})
	}

	test('handles arbitrary chunk boundaries and a single terminal frame', async () => {
		const bytes = new TextEncoder().encode('{"type":"stdout","data":"aGk="}\n{"type":"exit","exitCode":0}\n')
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
				controller.close()
			},
		})
		const result = await exec(stream)
		expect(result.state).toBe('exited')
		expect(result.exitCode).toBe(0)
		expect(new TextDecoder().decode(result.stdout)).toBe('hi')
	})

	test('nonzero normal exit differs from abnormal timeout and partial unknown', async () => {
		expect((await exec('{"type":"exit","exitCode":2}\n')).state).toBe('exited')
		const timeout = await exec('{"type":"stdout","data":"aGk="}\n{"type":"exit","exitCode":-1,"reason":"command-timeout"}\n')
		expect(timeout.state).toBe('abnormal')
		expect(timeout.reason).toBe('command-timeout')
		const partial = await exec('{"type":"stdout","data":"aGk="}\n')
		expect(partial.state).toBe('unknown')
		expect(partial.exitCode).toBeNull()
		expect(new TextDecoder().decode(partial.stdout)).toBe('hi')
		expect((await exec('{"type":"exit","exitCode":0}')).state).toBe('unknown')
		expect((await exec('{"type":"error","error":"private upstream exception"}\n')).state).toBe('abnormal')
		expect((await exec('{"type":"exit","exitCode":-1,"reason":"future-secret-reason"}\n')).reason).toBe('unknown')
	})

	test('rejects frames after terminal and invalid/noncanonical base64', async () => {
		expect((await failure(exec('{"type":"exit","exitCode":0}\n{"type":"stdout","data":"aGk="}\n'))).category).toBe('protocol')
		for (const data of ['aGk', 'aGk=\n', 'aG!=', 'Zh==']) {
			expect((await failure(exec(`${JSON.stringify({ type: 'stdout', data })}\n{"type":"exit","exitCode":0}\n`))).category).toBe('protocol')
		}
	})

	test('binary artifact output is optional; text must be strict UTF-8', async () => {
		const body = '{"type":"stdout","data":"/wA="}\n{"type":"exit","exitCode":0}\n'
		expect((await failure(exec(body))).category).toBe('protocol')
		expect((await exec(body, {}, 'binary')).stdout).toEqual(Uint8Array.of(255, 0))
		const splitCodepoint = await exec('{"type":"stdout","data":"4g=="}\n{"type":"stdout","data":"gqw="}\n{"type":"exit","exitCode":0}\n')
		expect(new TextDecoder().decode(splitCodepoint.stdout)).toBe('€')
	})

	test('line and total overflow cannot be treated as a terminal success', async () => {
		expect((await failure(exec('{"type":"exit","exitCode":0}\n', { maxLineBytes: 20 }))).category).toBe('body-limit')
		const body = '{"type":"stdout","data":"' + 'YQ=='.repeat(50) + '"}\n{"type":"exit","exitCode":0}\n'
		expect((await failure(exec(body, { maxBodyBytes: 100 }))).category).toBe('body-limit')
	})

	test('terminal receipt without stream closure does not escape the deadline', async () => {
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('{"type":"exit","exitCode":0}\n'))
			},
		})
		expect((await failure(exec(stream, { deadlineMs: 20 }))).category).toBe('deadline')
	})
})
