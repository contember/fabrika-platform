// The Cloud Storage store against a fake at the HTTP level: what it sends, what it takes for an answer, how a chunked
// write goes on after a lost answer, and that no error says what was sent. No bucket was used.

import { ObjectExistsError, ObjectTooLargeError } from '@fabrika/platform'
import { describe, expect, test } from 'bun:test'
import { GOOGLE_BLOB_ATTEMPTS, GOOGLE_CHUNK_BYTES, GoogleBlobError, GoogleBlobStore, parseGoogleStorageConnection } from '../blob-google'
import { openBlobStore, openFileObjectStore } from '../blob-store'
import { StorageConnectionError } from '../storage-connection'

const TOKEN = 'ya29.c.storage.0123456789abcdef'
const OBJECT = 'https://storage.googleapis.com/run-logs/a'
const SESSION = `${OBJECT}?upload_id=session-secret`

interface Sent {
	readonly url: string
	readonly method: string
	readonly headers: Headers
	readonly body: Uint8Array
	readonly redirect: string | undefined
}

/** A store over `respond`, and every request it sent. */
function harness(respond: (request: Sent, count: number) => Response | Promise<Response>, timeoutMs?: number) {
	const sent: Sent[] = []
	const store = new GoogleBlobStore({
		bucket: 'run-logs',
		tokens: { token: () => Promise.resolve(TOKEN) },
		retryBackoffMs: 0,
		...(timeoutMs === undefined ? {} : { timeoutMs }),
		fetch: async (url, init) => {
			const request: Sent = {
				url,
				method: init.method ?? '',
				headers: new Headers(init.headers),
				body: new Uint8Array(await new Response(init.body).arrayBuffer()),
				redirect: init.redirect,
			}
			sent.push(request)
			return respond(request, sent.length)
		},
	})
	return { store, sent }
}

const ok = (): Response => new Response(null, { status: 200 })
const failure = (status: number, code?: string): Response =>
	new Response(`<?xml version='1.0'?><Error>${code === undefined ? '' : `<Code>${code}</Code>`}<Message>quoted input</Message></Error>`, { status })

/** A bucket that keeps what a session was sent; `disturb` may answer a request in its place, after or before storing it. */
function uploads(disturb: (request: Sent, count: number, store: () => Response) => Response | undefined = () => undefined) {
	const state = { session: new Uint8Array(), object: undefined as Uint8Array | undefined }
	const respond = (request: Sent, count: number): Response => {
		const store = (): Response => {
			if (request.method === 'POST') return new Response(null, { status: 201, headers: { location: SESSION } })
			const [, first, total] = /^bytes (\*|\d+)(?:-\d+)?\/(\*|\d+)$/.exec(request.headers.get('content-range') ?? '') ?? []
			if (first === undefined || total === undefined) {
				state.object = request.body
				return ok()
			}
			if (first !== '*') {
				if (Number(first) !== state.session.byteLength) return failure(400, 'InvalidRange')
				state.session = Uint8Array.from([...state.session, ...request.body])
			}
			if (total !== '*' && Number(total) === state.session.byteLength) {
				state.object = state.session
				return ok()
			}
			const held = state.session.byteLength
			return new Response(null, { status: 308, headers: held === 0 ? {} : { range: `bytes=0-${held - 1}` } })
		}
		return disturb(request, count, store) ?? store()
	}
	return { state, respond }
}

/** A stream of `sizes` chunks, each filled with its own index. */
function stream(sizes: readonly number[]): ReadableStream<Uint8Array> {
	let next = 0
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			const size = sizes[next]
			if (size === undefined) controller.close()
			else controller.enqueue(new Uint8Array(size).fill(next++))
		},
	})
}

async function refusal(promise: Promise<unknown>): Promise<GoogleBlobError> {
	try {
		await promise
	} catch (error) {
		for (const hidden of [TOKEN, 'run-logs', 'session-secret', 'quoted input']) expect(String(error)).not.toContain(hidden)
		if (error instanceof GoogleBlobError) return error
		throw error
	}
	throw new Error('nothing was refused')
}

const ranges = (sent: readonly Sent[]): readonly (string | null)[] => sent.map((request) => request.headers.get('content-range'))

describe('GoogleBlobStore.put', () => {
	test('a string and a buffer are one PUT each, with the bearer and no redirect followed', async () => {
		const { store, sent } = harness(ok)
		await store.put('runs/r 1/log#1.txt', 'příliš')
		await store.put('a', new Uint8Array([1, 2, 3]).buffer)
		expect(sent.map(({ method, url }) => `${method} ${url}`)).toEqual([
			'PUT https://storage.googleapis.com/run-logs/runs/r%201/log%231.txt',
			`PUT ${OBJECT}`,
		])
		expect(sent.map(({ headers }) => headers.get('authorization'))).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`])
		expect(sent.map(({ redirect }) => redirect)).toEqual(['manual', 'manual'])
		expect(new TextDecoder().decode(sent[0]?.body)).toBe('příliš')
		expect([...sent[1]?.body ?? []]).toEqual([1, 2, 3])
	})

	test('a stream that fits one chunk is a PUT, at exactly one chunk too, and an empty one', async () => {
		for (const sizes of [[3, 4], [GOOGLE_CHUNK_BYTES], []]) {
			const { store, sent } = harness(ok)
			await store.put('a', stream(sizes))
			expect(sent.map(({ method, url }) => `${method} ${url}`)).toEqual([`PUT ${OBJECT}`])
			expect(sent[0]?.body.byteLength).toBe(sizes.reduce((sum, size) => sum + size, 0))
		}
	})

	test('a longer stream goes through a session, whose requests carry no bearer, and only the last names the size', async () => {
		const bucket = uploads()
		const { store, sent } = harness(bucket.respond)
		await store.put('a', stream([GOOGLE_CHUNK_BYTES - 1, 2]))
		const total = GOOGLE_CHUNK_BYTES + 1
		expect(ranges(sent)).toEqual([null, `bytes 0-${GOOGLE_CHUNK_BYTES - 1}/*`, `bytes ${GOOGLE_CHUNK_BYTES}-${total - 1}/${total}`])
		expect(sent.map(({ url }) => url)).toEqual([OBJECT, SESSION, SESSION])
		expect(sent.map(({ headers }) => headers.has('authorization'))).toEqual([true, false, false])
		expect(sent[0]?.headers.get('x-goog-resumable')).toBe('start')
		expect(sent.every(({ redirect }) => redirect === 'manual')).toBe(true)
		// The second piece's two bytes lie on both sides of the border.
		expect(bucket.state.object?.byteLength).toBe(total)
		expect([...bucket.state.object?.slice(-3) ?? []]).toEqual([0, 1, 1])
	})

	test('after a lost answer the session is asked what it holds, and nothing is stored twice', async () => {
		// The third request, the last chunk: stored, and its answer lost.
		const bucket = uploads((_request, count, store) => {
			if (count !== 3) return undefined
			store()
			return failure(503)
		})
		const { store, sent } = harness(bucket.respond)
		await store.put('a', stream([GOOGLE_CHUNK_BYTES, 5]))
		expect(ranges(sent).at(-1)).toBe(`bytes */${GOOGLE_CHUNK_BYTES + 5}`)
		expect(sent).toHaveLength(4)
		expect(bucket.state.object?.byteLength).toBe(GOOGLE_CHUNK_BYTES + 5)
	})

	test('a chunk kept in part goes on from there', async () => {
		const partial = 256 * 1024
		let kept = false
		const bucket = uploads((request, count) => {
			if (count !== 2) return undefined
			kept = true
			bucket.state.session = request.body.slice(0, partial)
			return new Response(null, { status: 308, headers: { range: `bytes=0-${partial - 1}` } })
		})
		const { store, sent } = harness(bucket.respond)
		await store.put('a', stream([GOOGLE_CHUNK_BYTES, 1]))
		expect(kept).toBe(true)
		expect(ranges(sent)[2]).toBe(`bytes ${partial}-${GOOGLE_CHUNK_BYTES - 1}/*`)
		expect(bucket.state.object?.byteLength).toBe(GOOGLE_CHUNK_BYTES + 1)
	})

	test('a session that keeps failing, forgets or ends early fails the write', async () => {
		const failing = harness(uploads((request) => request.method === 'PUT' ? failure(503) : undefined).respond)
		expect(await refusal(failing.store.put('a', stream([GOOGLE_CHUNK_BYTES, 1])))).toMatchObject({ operation: 'PUT Chunk', status: 503 })
		expect(failing.sent).toHaveLength(1 + GOOGLE_BLOB_ATTEMPTS)
		const forgetting = harness(uploads((_request, count) => count === 3 ? new Response(null, { status: 308 }) : undefined).respond)
		expect((await refusal(forgetting.store.put('a', stream([GOOGLE_CHUNK_BYTES, 1])))).code).toBe('invalid_answer')
		const early = harness(uploads((_request, count) => count === 2 ? ok() : undefined).respond)
		expect((await refusal(early.store.put('a', stream([GOOGLE_CHUNK_BYTES, 1])))).code).toBe('invalid_answer')
	})

	test('a session elsewhere is refused before anything goes to it', async () => {
		const elsewhere = [
			'https://evil.example/run-logs/a?upload_id=1',
			'https://storage.googleapis.com/other/a?upload_id=1',
			'https://storage.googleapis.com/run-logs/../other/a?upload_id=1',
			OBJECT,
			'',
		]
		for (const location of elsewhere) {
			const { store, sent } = harness(() => new Response(null, { status: 201, headers: { location } }))
			expect((await refusal(store.put('a', stream([GOOGLE_CHUNK_BYTES, 1])))).code).toBe('invalid_answer')
			expect(sent).toHaveLength(1)
		}
	})

	test('a retryable answer is sent again, up to the limit, and another is not', async () => {
		const limited = harness((_request, count) => count < 3 ? failure(429, 'SlowDown') : ok())
		await limited.store.put('a', 'x')
		expect(limited.sent.map(({ body }) => body.byteLength)).toEqual([1, 1, 1])
		const down = harness(() => failure(503))
		expect(await refusal(down.store.put('a', 'x'))).toMatchObject({ code: 'unknown', status: 503 })
		expect(down.sent).toHaveLength(GOOGLE_BLOB_ATTEMPTS)
		const denied = harness(() => failure(403, 'AccessDenied'))
		expect(await refusal(denied.store.put('a', 'x'))).toMatchObject({ code: 'AccessDenied', status: 403 })
		expect(denied.sent).toHaveLength(1)
	})

	test('a missing bucket, a redirect, a network failure and a silent server are errors', async () => {
		expect(await refusal(harness(() => failure(404, 'NoSuchBucket')).store.put('a', 'x'))).toMatchObject({ code: 'NoSuchBucket', status: 404 })
		const moved = harness(() => new Response(null, { status: 307, headers: { location: 'https://evil.example/' } }))
		expect((await refusal(moved.store.put('a', 'x'))).code).toBe('redirect')
		expect(moved.sent).toHaveLength(1)
		const unreachable = harness(() => Promise.reject(new Error(`connect ${OBJECT}`)))
		expect((await refusal(unreachable.store.put('a', 'x'))).code).toBe('unreachable')
	})
})

describe('GoogleBlobStore.get and delete', () => {
	test('a read answers the body, and a missing object alone is null', async () => {
		const { store, sent } = harness(() => new Response('zápis'))
		expect(await (await store.get('a'))?.text()).toBe('zápis')
		expect(sent[0]?.method).toBe('GET')
		expect(await harness(() => failure(404, 'NoSuchKey')).store.get('a')).toBeNull()
		expect((await refusal(harness(() => failure(404, 'NoSuchBucket')).store.get('a'))).code).toBe('NoSuchBucket')
		expect((await refusal(harness(() => failure(404)).store.get('a'))).code).toBe('unknown')
	})

	test('a deadline ends with the headers, not in the middle of a long body', async () => {
		const slow = new ReadableStream<Uint8Array>({
			async start(controller) {
				await Bun.sleep(60)
				controller.enqueue(new TextEncoder().encode('late'))
				controller.close()
			},
		})
		expect(await (await harness(() => new Response(slow), 20).store.get('a'))?.text()).toBe('late')
	})

	test('a delete of a missing object succeeds, and of a missing bucket does not', async () => {
		await harness(() => new Response(null, { status: 204 })).store.delete('a')
		await harness(() => failure(404, 'NoSuchKey')).store.delete('a')
		expect((await refusal(harness(() => failure(404, 'NoSuchBucket')).store.delete('a'))).code).toBe('NoSuchBucket')
	})
})

describe('a file', () => {
	const options = { contentType: 'application/pdf', maxBytes: 3 * GOOGLE_CHUNK_BYTES }
	const MARK = 'x-goog-meta-fabrika-write'

	test('is written once, under its type: a short one in one request, a long one by a session opened on the same terms', async () => {
		const short = uploads()
		const one = harness(short.respond)
		expect(await one.store.write('a', stream([2, 1]), options)).toEqual({ size: 3, contentType: 'application/pdf' })
		expect(short.state.object).toEqual(new Uint8Array([0, 0, 1]))
		const long = uploads()
		const many = harness(long.respond)
		expect(await many.store.write('a', stream([GOOGLE_CHUNK_BYTES, 5]), options)).toEqual({
			size: GOOGLE_CHUNK_BYTES + 5,
			contentType: 'application/pdf',
		})
		expect(long.state.object?.byteLength).toBe(GOOGLE_CHUNK_BYTES + 5)
		expect([one.sent.length, many.sent.map(({ method }) => method)]).toEqual([1, ['POST', 'PUT', 'PUT']])
		for (const first of [one.sent[0], many.sent[0]]) {
			expect(first?.headers.get('x-goog-if-generation-match')).toBe('0')
			expect(first?.headers.get('content-type')).toBe('application/pdf')
			expect(first?.headers.get(MARK)).toMatch(/^[0-9a-f-]{36}$/)
		}
	})

	test('past its limit stores nothing and stops reading', async () => {
		for (const [sizes, sent] of [[[2, 2], []], [[GOOGLE_CHUNK_BYTES, 8, 8], ['POST', 'PUT']]] as const) {
			const bucket = uploads()
			const { store, sent: requests } = harness(bucket.respond)
			const maxBytes = sizes[0] + 1
			await expect(store.write('a', stream(sizes), { contentType: 'text/plain', maxBytes })).rejects.toBeInstanceOf(ObjectTooLargeError)
			expect(bucket.state.object).toBeUndefined()
			expect(requests.length).toBeLessThanOrEqual(sent.length)
		}
	})

	test("under a taken key is refused, unless the object there is this write's own", async () => {
		const answered = (mark: (sent: readonly Sent[]) => string | null) => {
			const at = harness((request, count) => {
				// The first answer is lost; the repeat finds an object.
				if (request.method === 'PUT') return count === 1 ? failure(503) : failure(412, 'PreconditionFailed')
				const value = mark(at.sent)
				return new Response(null, { status: 200, headers: value === null ? {} : { [MARK]: value } })
			})
			return at.store.write('a', stream([3]), options)
		}
		expect(await answered((sent) => sent[0]?.headers.get(MARK) ?? null)).toEqual({ size: 3, contentType: 'application/pdf' })
		await expect(answered(() => 'another')).rejects.toBeInstanceOf(ObjectExistsError)
		await expect(answered(() => null)).rejects.toBeInstanceOf(ObjectExistsError)
	})

	test('a write that is refused for another reason says so, and looks at nothing', async () => {
		const { store, sent } = harness(() => failure(403, 'AccessDenied'))
		expect((await refusal(store.write('a', stream([3]), options))).code).toBe('AccessDenied')
		expect(sent).toHaveLength(1)
	})

	const HEADERS = { 'x-goog-generation': '1766480000123456', 'x-goog-stored-content-length': '4', 'content-type': 'text/plain' }

	test('is read with its size, type and version, and only while it is that version', async () => {
		const { store, sent } = harness((_, count) => (count < 3 ? new Response('text', { headers: HEADERS }) : failure(412, 'PreconditionFailed')))
		const object = await store.read('a')
		expect(object).toMatchObject({ size: 4, contentType: 'text/plain', version: '1766480000123456' })
		expect(await new Response(object?.body).text()).toBe('text')
		expect((await store.readVersion('a', '1766480000123456'))?.size).toBe(4)
		expect(await store.readVersion('a', '1766480000123455')).toBeNull()
		expect(sent.map(({ headers }) => headers.get('x-goog-if-generation-match'))).toEqual([null, '1766480000123456', '1766480000123455'])
		// Zero would ask for the opposite, and an ETag is no version here.
		for (const version of ['0', '', '"etag"']) expect(await store.readVersion('a', version)).toBeNull()
		expect(sent).toHaveLength(3)
	})

	test('that is missing is null; an answer without a version, and a bucket that is missing, are errors', async () => {
		expect(await harness(() => failure(404, 'NoSuchKey')).store.read('a')).toBeNull()
		expect((await refusal(harness(() => failure(404, 'NoSuchBucket')).store.read('a'))).code).toBe('NoSuchBucket')
		expect((await refusal(harness(() => new Response('text')).store.read('a'))).code).toBe('invalid_answer')
	})

	test('a read stopped after its headers stops the body', async () => {
		const stop = new AbortController()
		const store = new GoogleBlobStore({
			bucket: 'files',
			tokens: { token: async () => 'token' },
			// The body stays open until the request's signal ends it, as a real one does.
			fetch: async (_, init) => {
				const body = new ReadableStream({
					start: (controller) => init.signal?.addEventListener('abort', () => controller.error(new Error('aborted'))),
				})
				return new Response(body, { headers: HEADERS })
			},
		})
		const object = await store.read('a', stop.signal)
		const reading = new Response(object?.body).text()
		stop.abort()
		await expect(reading).rejects.toThrow('aborted')
	})

	test('a stopped read is not repeated', async () => {
		const stop = new AbortController()
		const { store, sent } = harness(() => {
			stop.abort()
			return failure(503)
		})
		await expect(store.read('a', stop.signal)).rejects.toThrow('the read was stopped')
		expect(sent).toHaveLength(1)
	})
})

test.each(['', '/a', 'a/', 'a//b', '.', 'a/../../other/b', 'a\nb', 'x'.repeat(1025), 'ž'.repeat(600)])(
	'the key %j is refused before any request',
	async (key) => {
		const { store, sent } = harness(ok)
		for (const attempt of [() => store.put(key, 'x'), () => store.get(key), () => store.delete(key)]) {
			await expect(attempt()).rejects.toThrow('the key is not one an object can have')
		}
		expect(sent).toEqual([])
	},
)

describe('the connection', () => {
	const variables = { LOGS_CREDENTIALS: 'workload-identity', LOGS_BUCKET: 'run-logs' }

	test('is the bucket alone, and openBlobStore picks the store by it', () => {
		expect(parseGoogleStorageConnection(variables, 'LOGS')).toEqual({ bucket: 'run-logs' })
		expect(openBlobStore(variables, 'LOGS')).toBeInstanceOf(GoogleBlobStore)
	})

	test("opens an application's files the same way", () => {
		expect(openFileObjectStore(variables, 'LOGS', 'us-east-1')).toBeInstanceOf(GoogleBlobStore)
		expect(() => openFileObjectStore({ ...variables, LOGS_REGION: 'us-east-1' }, 'LOGS', 'us-east-1')).toThrow('LOGS_REGION')
	})

	test.each([
		['no bucket', { LOGS_BUCKET: '' }, 'LOGS_BUCKET'],
		['a path in the bucket', { LOGS_BUCKET: 'run-logs/other' }, 'LOGS_BUCKET'],
		['an endpoint', { LOGS_ENDPOINT: 'https://evil.example' }, 'LOGS_ENDPOINT'],
		['a key', { LOGS_SECRET_ACCESS_KEY: 'private' }, 'LOGS_SECRET_ACCESS_KEY'],
	])('refuses %s, naming the variable and no value', (_name, extra, variable) => {
		let raised: unknown
		try {
			openBlobStore({ ...variables, ...extra }, 'LOGS')
		} catch (error) {
			raised = error
		}
		expect(raised).toBeInstanceOf(StorageConnectionError)
		expect(String(raised)).toContain(variable)
		for (const value of ['private', 'evil', 'other']) expect(String(raised)).not.toContain(value)
	})
})
