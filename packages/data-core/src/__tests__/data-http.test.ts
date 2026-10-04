import type { DataResult } from '@fabrika/data-contract'
import { describe, expect, test } from 'bun:test'
import { DataHttp } from '../data-http.js'
import { parseDataRequest } from '../invocation-schema.js'
import { DataKernelError } from '../sql-seam.js'
import { id, query } from './sql-harness.js'

const result: DataResult = { type: 'query', page: { rows: [], count: 0, next: null } }
const requestBody = { version: 1, capability: 'A'.repeat(43), requestId: id(1), command: { type: 'query', query: query() } }
function post(body: BodyInit, headers?: HeadersInit): Request {
	return new Request('https://data.example/data', { method: 'POST', headers, body })
}

describe('execute-only data HTTP boundary', () => {
	test('exposes only POST at the exact path and never reflects origins or cookie headers', async () => {
		let calls = 0
		const handler = new DataHttp({
			async execute() {
				calls++
				return result
			},
		})
		for (const method of ['GET', 'HEAD', 'OPTIONS', 'DELETE']) {
			expect((await handler.fetch(new Request('https://data.example/data', { method }))).status).toBe(405)
		}
		expect((await handler.fetch(new Request('https://data.example/open'))).status).toBe(404)
		const response = await handler.fetch(
			post(JSON.stringify(requestBody), {
				origin: 'https://untrusted.example',
				cookie: 'source=secret',
				'X-Fabrika-Token': 'source-jwt',
				authorization: 'Bearer caller-marker',
			}),
		)
		expect(response.status).toBe(200)
		expect(calls).toBe(1)
		expect(response.headers.get('set-cookie')).toBeNull()
		expect(response.headers.get('access-control-allow-origin')).toBeNull()
		expect(await response.json()).toEqual(result)
	})

	test('counts actual UTF-8 bytes before parsing and refuses malformed UTF-8', async () => {
		let calls = 0
		const handler = new DataHttp({
			async execute() {
				calls++
				return result
			},
		})
		const oversized = await handler.fetch(post(' '.repeat(65530) + '💥💥'))
		expect(oversized.status).toBe(413)
		expect(await oversized.json()).toEqual({ code: 'too_large' })
		const invalid = await handler.fetch(post(new Uint8Array([0xff, 0xfe])))
		expect(invalid.status).toBe(400)
		expect(calls).toBe(0)
	})

	test('cancels unfinished bodies at five seconds while permitting the separate execution phase to run longer', async () => {
		let cancelled = false
		let calls = 0
		const stalled = new DataHttp({
			async execute() {
				calls++
				return result
			},
		})
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('{"version":'))
			},
			cancel() {
				cancelled = true
			},
		})
		let deadline: ReturnType<typeof setTimeout> | undefined
		const late = new Promise<never>((_, reject) => {
			deadline = setTimeout(() => reject(new Error('Body deadline did not respond within 5.2 seconds')), 5200)
		})
		const slowExecution = new DataHttp({
			async execute() {
				await new Promise<void>(resolve => setTimeout(resolve, 5100))
				return result
			},
		})
		try {
			const [timedOut, completed] = await Promise.all([
				Promise.race([stalled.fetch(post(body, { 'content-length': '1' })), late]),
				slowExecution.fetch(post(JSON.stringify(requestBody))),
			])
			expect(timedOut.status).toBe(503)
			expect(await timedOut.json()).toEqual({ code: 'unavailable' })
			expect(cancelled).toBe(true)
			expect(calls).toBe(0)
			expect(completed.status).toBe(200)
		} finally {
			if (deadline !== undefined) clearTimeout(deadline)
		}
	}, 7000)

	test('rejects generated credentials and forged coordinates instead of using ambient authorization', async () => {
		let calls = 0
		const handler = new DataHttp({
			async execute() {
				calls++
				return result
			},
		})
		for (const field of ['sourceJwt', 'actorId', 'datasetId', 'environment', 'authorityRef', 'scope']) {
			const response = await handler.fetch(post(JSON.stringify({ ...requestBody, [field]: 'secret' })))
			expect(response.status).toBe(400)
		}
		expect(calls).toBe(0)
	})

	test('strictly parses in-process values, refusing cyclic, lossy JSON and accessors', () => {
		const cyclic: { self?: unknown } = {}
		cyclic.self = cyclic
		for (
			const value of [cyclic, { ...requestBody, extra: undefined }, { ...requestBody, extra: 2n }, { ...requestBody, extra: Number.NaN }, {
				get version() {
					throw new Error('secret')
				},
			}]
		) {
			expect(() => parseDataRequest(value)).toThrow(new DataKernelError('invalid_input'))
		}
	})

	test('validates and bounds response DTOs and sanitizes exception messages', async () => {
		const malformed = new DataHttp({
			async execute() {
				return { ...result, sourceJwt: 'secret' }
			},
		})
		const response = await malformed.fetch(post(JSON.stringify(requestBody)))
		expect(response.status).toBe(503)
		expect(await response.json()).toEqual({ code: 'unavailable' })
		const throwing = new DataHttp({
			async execute() {
				throw new Error('private jwt bearer secret')
			},
		})
		expect(await (await throwing.fetch(post(JSON.stringify(requestBody)))).json()).toEqual({ code: 'unavailable' })
		const big: DataResult = {
			type: 'query',
			page: { rows: [{ rowId: id(3), version: 1, values: [{ fieldId: id(11), value: '💥'.repeat(65536) }], relations: [] }], count: 1, next: null },
		}
		const bounded = new DataHttp({
			async execute() {
				return big
			},
		})
		expect((await bounded.fetch(post(JSON.stringify(requestBody)))).status).toBe(413)
	})
})
