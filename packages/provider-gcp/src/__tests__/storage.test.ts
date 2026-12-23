// The source upload's part writer against a fake bucket that keeps a resumable session as Google documents one: what it
// sends, how it goes on after a chunk stored in part or an answer that was lost, and that neither the bearer nor the
// session's URL (a credential) goes where it must not.

import { describe, expect, test } from 'bun:test'
import { GoogleError } from '../google/rest'
import {
	gcpSourceObject,
	STORAGE_ATTEMPTS,
	STORAGE_PART_BYTES,
	type StoragePartWriter,
	storagePartWriter,
	type StoragePartWriterOptions,
} from '../google/storage'
import { FAKE_GOOGLE_TOKEN } from './helpers/fake-google'

const BUCKET = 'fabrika-prod-sources'
const NAME = gcpSourceObject('notes', 'prod', '0f1e2d3c-4b5a-4968-8776-655443322110')
const UPLOADS = `https://storage.googleapis.com/upload/storage/v1/b/${BUCKET}/o`
const SESSION_ID = 'session-id-not-to-leak'
const SESSION = `${UPLOADS}?uploadType=resumable&name=${encodeURIComponent(NAME)}&upload_id=${SESSION_ID}`
const OBJECT = `https://storage.googleapis.com/storage/v1/b/${BUCKET}/o/${encodeURIComponent(NAME)}`
const live = new AbortController().signal

/** Archive bytes that differ along their length, so a chunk stored at a wrong place changes the digest. */
function archive(size: number): Uint8Array<ArrayBuffer> {
	const bytes = new Uint8Array(size)
	for (let index = 0; index < size; index += 1) bytes[index] = (index * 31 + (index >> 13)) & 0xff
	return bytes
}

/** What the test makes of one request to the session: nothing special, or an answer of its own. */
interface Disturbance {
	/** Keep only this many of the chunk's bytes. */
	readonly keep?: number
	/** Answer this instead, after the chunk was (or was not) stored. */
	readonly answer?: () => Response | Promise<Response>
	/** Whether the chunk is stored all the same: an answer lost on its way. */
	readonly stored?: boolean
}

interface FakeBucket {
	readonly options: StoragePartWriterOptions
	/** Each request as `<METHOD> <what>`: `start`, a `Content-Range`, `cancel`, `delete`. */
	readonly log: string[]
	/** The object, once finished. */
	object(): Uint8Array | null
}

function fakeBucket(
	disturb: (request: string, count: number) => Disturbance | undefined = () => undefined,
	fields: Record<string, unknown> = {},
): FakeBucket {
	const log: string[] = []
	let data = new Uint8Array(0)
	let finished: Uint8Array | null = null
	const incomplete = (): Response =>
		new Response(null, { status: 308, headers: data.byteLength === 0 ? {} : { range: `bytes=0-${data.byteLength - 1}` } })
	const made = (bytes: Uint8Array): Response =>
		Response.json({
			bucket: BUCKET,
			name: NAME,
			generation: '1760000000000001',
			size: String(bytes.byteLength),
			md5Hash: new Bun.CryptoHasher('md5').update(bytes).digest('base64'),
			...fields,
		})
	const receive = (range: string, chunk: Uint8Array, keep: number): Response => {
		const match = /^bytes (?:(\d+)-(\d+)|\*)\/(\d+|\*)$/.exec(range)
		if (match === null) return new Response(null, { status: 400 })
		if (finished !== null) return made(finished)
		const [, first, last, total] = match
		if (first !== undefined) {
			expect(Number(last) - Number(first) + 1).toBe(chunk.byteLength)
			if (Number(first) !== data.byteLength) return new Response(null, { status: 400 })
			if (total === '*' && chunk.byteLength % (256 * 1024) !== 0) return new Response(null, { status: 400 })
			const next = new Uint8Array(data.byteLength + Math.min(keep, chunk.byteLength))
			next.set(data)
			next.set(chunk.subarray(0, keep), data.byteLength)
			data = next
		}
		if (total !== '*' && Number(total) === data.byteLength) {
			finished = data
			return made(finished)
		}
		return incomplete()
	}
	const options: StoragePartWriterOptions = {
		tokens: { token: () => Promise.resolve(FAKE_GOOGLE_TOKEN) },
		retryBackoffMs: 1,
		fetch: async (input, init) => {
			expect(init.redirect).toBe('manual')
			const headers = new Headers(init.headers)
			const bearer = headers.get('authorization')
			if (input === SESSION) {
				// The session's URL stands in for the bearer.
				expect(bearer).toBeNull()
				const cancel = init.method === 'DELETE'
				const range = headers.get('content-range') ?? ''
				const request = cancel ? 'cancel' : range
				log.push(request)
				const disturbance = disturb(request, log.length)
				const chunk = init.body instanceof Uint8Array ? init.body : new Uint8Array(0)
				if (disturbance?.answer !== undefined) {
					if (disturbance.stored === true) receive(range, chunk, chunk.byteLength)
					return disturbance.answer()
				}
				return cancel ? new Response(null, { status: 499 }) : receive(range, chunk, disturbance?.keep ?? chunk.byteLength)
			}
			expect(bearer).toBe(`Bearer ${FAKE_GOOGLE_TOKEN}`)
			const request = input === OBJECT && init.method === 'DELETE' ? 'delete' : input === `${OBJECT}?generation=1760000000000001` ? 'read' : 'start'
			log.push(request)
			const disturbance = disturb(request, log.length)
			if (disturbance?.answer !== undefined) return disturbance.answer()
			if (request === 'delete') return new Response(null, { status: finished === null ? 404 : 204 })
			if (request === 'read' && finished !== null) {
				expect(init.method).toBe('GET')
				return Response.json({ md5Hash: new Bun.CryptoHasher('md5').update(finished).digest('base64') })
			}
			expect(init.method).toBe('POST')
			expect(input).toBe(`${UPLOADS}?${new URLSearchParams({ uploadType: 'resumable', name: NAME }).toString()}`)
			expect(init.body).toBe('{"contentType":"application/gzip"}')
			return new Response('', { status: 200, headers: { location: SESSION } })
		},
	}
	return { options, log, object: () => finished }
}

/** Writes `bytes` as Control's transport does. */
async function upload(writer: StoragePartWriter, bytes: Uint8Array): Promise<void> {
	const parts = Math.max(1, Math.ceil(bytes.byteLength / writer.partBytes))
	for (let index = 0; index < parts - 1; index += 1) {
		await writer.writePart(index, bytes.slice(index * writer.partBytes, (index + 1) * writer.partBytes), live)
	}
	await writer.complete({ last: bytes.slice((parts - 1) * writer.partBytes), parts, bytes: bytes.byteLength }, live)
}

/** The `GoogleError` a call fails with; none carries the bearer or the session. */
async function failure(call: Promise<unknown>): Promise<GoogleError> {
	try {
		await call
	} catch (error) {
		if (!(error instanceof GoogleError)) throw error
		expect(error.message).not.toContain(SESSION_ID)
		expect(error.message).not.toContain(FAKE_GOOGLE_TOKEN)
		return error
	}
	throw new Error('the call did not fail')
}

const P = STORAGE_PART_BYTES
const LARGE = archive(P + 1000)
const LARGE_FIRST = `bytes 0-${P - 1}/*`
const LARGE_LAST = `bytes ${P}-${P + 999}/${P + 1000}`

describe('gcpSourceObject', () => {
	test("names one attempt's archive under its environment, and refuses a part of another form", () => {
		expect(NAME).toBe('sources/notes/prod/0f1e2d3c-4b5a-4968-8776-655443322110.tar.gz')
		for (const [app, env, token] of [['a/b', 'prod', 'x'], ['notes', '..', 'x'], ['notes', 'prod', 'x']] as const) {
			expect(() => gcpSourceObject(app, env, token)).toThrow('not one this provider names')
		}
		expect(() => storagePartWriter(fakeBucket().options, 'a/b', NAME)).toThrow('bucket or the object')
		expect(() => storagePartWriter(fakeBucket().options, BUCKET, 'sources/../x')).toThrow('bucket or the object')
	})
})

describe('storagePartWriter', () => {
	test('an archive that fits one part is one chunk that names its total', async () => {
		const bucket = fakeBucket()
		const writer = storagePartWriter(bucket.options, BUCKET, NAME)
		expect(writer.stored()).toBeNull()
		await upload(writer, archive(1000))
		expect(bucket.log).toEqual(['start', 'bytes 0-999/1000'])
		expect(bucket.object()).toEqual(archive(1000))
		expect(writer.stored()).toEqual({ bucket: BUCKET, name: NAME, generation: '1760000000000001' })
	})

	test('a larger one is chunks without a total, then the last with it', async () => {
		const bucket = fakeBucket()
		await upload(storagePartWriter(bucket.options, BUCKET, NAME), LARGE)
		expect(bucket.log).toEqual(['start', LARGE_FIRST, LARGE_LAST])
		expect(bucket.object()).toEqual(LARGE)
	})

	test('a chunk stored in part is gone on with from what the session holds', async () => {
		const keep = 1024 * 1024
		const bucket = fakeBucket((request) => (request === LARGE_FIRST ? { keep } : undefined))
		await upload(storagePartWriter(bucket.options, BUCKET, NAME), LARGE)
		expect(bucket.log).toEqual(['start', LARGE_FIRST, `bytes ${keep}-${P - 1}/*`, LARGE_LAST])
		expect(bucket.object()).toEqual(LARGE)
	})

	test('after an error the session is asked what it holds before anything is sent again', async () => {
		const unavailable = (): Response => new Response(null, { status: 503 })
		const nothing = fakeBucket((request, count) => (count === 2 ? { answer: unavailable } : undefined))
		await upload(storagePartWriter(nothing.options, BUCKET, NAME), LARGE)
		expect(nothing.log).toEqual(['start', LARGE_FIRST, 'bytes */*', LARGE_FIRST, LARGE_LAST])
		expect(nothing.object()).toEqual(LARGE)
		// Stored, the answer lost: nothing is sent twice.
		const lost = fakeBucket((
			_request,
			count,
		) => (count === 2 ? { answer: () => Promise.reject(new Error(`reset at ${SESSION}`)), stored: true } : undefined))
		await upload(storagePartWriter(lost.options, BUCKET, NAME), LARGE)
		expect(lost.log).toEqual(['start', LARGE_FIRST, 'bytes */*', LARGE_LAST])
	})

	test('a lost answer to the last chunk is read as the object it made', async () => {
		const bucket = fakeBucket((request) => (request === LARGE_LAST ? { answer: () => new Response(null, { status: 502 }), stored: true } : undefined))
		const writer = storagePartWriter(bucket.options, BUCKET, NAME)
		await upload(writer, LARGE)
		expect(bucket.log).toEqual(['start', LARGE_FIRST, LARGE_LAST, `bytes */${LARGE.byteLength}`])
		expect(writer.stored()?.generation).toBe('1760000000000001')
	})

	test('a session that keeps failing, or keeps storing nothing, ends the upload', async () => {
		const down = fakeBucket((request) => (request === 'start' ? undefined : { answer: () => new Response(null, { status: 503 }) }))
		const error = await failure(upload(storagePartWriter(down.options, BUCKET, NAME), LARGE))
		expect(error).toMatchObject({ operation: 'CloudStorage.UploadChunk', status: 503, retryable: true })
		expect(down.log).toHaveLength(1 + STORAGE_ATTEMPTS)
		const stuck = fakeBucket((request) => (request === LARGE_FIRST ? { keep: 0 } : undefined))
		expect(await failure(upload(storagePartWriter(stuck.options, BUCKET, NAME), LARGE))).toMatchObject({ code: 'incomplete' })
		expect(stuck.log.filter((request) => request === LARGE_FIRST)).toHaveLength(STORAGE_ATTEMPTS)
	})

	test('a refusal is not sent again, and nothing but abort follows a failed part', async () => {
		const bucket = fakeBucket((request) => (request === LARGE_FIRST ? { answer: () => new Response(null, { status: 410 }) } : undefined))
		const writer = storagePartWriter(bucket.options, BUCKET, NAME)
		expect(await failure(writer.writePart(0, LARGE.slice(0, P), live))).toMatchObject({ status: 410, retryable: false })
		await expect(writer.writePart(0, LARGE.slice(0, P), live)).rejects.toThrow('out of turn')
		expect(bucket.log).toEqual(['start', LARGE_FIRST])
	})

	test("an answer that is not this session's is refused", async () => {
		const range = (value: string) => (): Response => new Response(null, { status: 308, headers: { range: value } })
		const answers: readonly (readonly [() => Response, string])[] = [
			[range(`bytes=0-${P}`), 'invalid_answer'],
			[range('bytes=5-10'), 'invalid_answer'],
			[range('everything'), 'invalid_answer'],
			[() => Response.json({}), 'invalid_answer'],
			[() => new Response(null, { status: 307, headers: { location: 'https://elsewhere.example/' } }), 'redirect'],
		]
		for (const [answer, code] of answers) {
			const bucket = fakeBucket((request) => (request === LARGE_FIRST ? { answer } : undefined))
			expect(await failure(upload(storagePartWriter(bucket.options, BUCKET, NAME), LARGE))).toMatchObject({ code, retryable: false })
			expect(bucket.log).toEqual(['start', LARGE_FIRST])
		}
	})

	test("a session at any address but this bucket's is refused, and nothing is sent to it", async () => {
		const locations = [
			undefined,
			SESSION.replace('https://', 'http://'),
			SESSION.replace('storage.googleapis.com', 'storage.googleapis.com.attacker.example'),
			SESSION.replace('storage.googleapis.com', 'user:pass@storage.googleapis.com'),
			SESSION.replace(BUCKET, 'another-bucket'),
			SESSION.replace(SESSION_ID, ''),
			`${SESSION}#x`,
		]
		for (const location of locations) {
			const answer = (): Response => new Response('', { status: 200, headers: location === undefined ? {} : { location } })
			const bucket = fakeBucket(() => ({ answer }))
			const error = await failure(upload(storagePartWriter(bucket.options, BUCKET, NAME), archive(10)))
			expect(error).toMatchObject({ operation: 'CloudStorage.StartUpload', code: 'invalid_answer', detail: 'location' })
			expect(bucket.log).toEqual(['start'])
		}
	})

	test('opening the session is sent again after a retryable error only', async () => {
		const flaky = fakeBucket((_request, count) => (count === 1 ? { answer: () => new Response(null, { status: 503 }) } : undefined))
		await upload(storagePartWriter(flaky.options, BUCKET, NAME), archive(10))
		expect(flaky.log).toEqual(['start', 'start', 'bytes 0-9/10'])
		const denied = fakeBucket(() => ({ answer: () => new Response(null, { status: 403 }) }))
		expect(await failure(upload(storagePartWriter(denied.options, BUCKET, NAME), archive(10)))).toMatchObject({ status: 403 })
		expect(denied.log).toEqual(['start'])
	})

	test('an object of another name, size or digest is not the archive', async () => {
		const wrong: readonly (readonly [Record<string, unknown>, string])[] = [
			[{ bucket: 'another-bucket' }, 'bucket'],
			[{ name: 'sources/other' }, 'name'],
			[{ size: '11' }, 'size'],
			[{ md5Hash: 'AAAAAAAAAAAAAAAAAAAAAA==' }, 'md5Hash'],
			[{ generation: 'latest' }, 'schema: generation'],
		]
		for (const [fields, detail] of wrong) {
			const writer = storagePartWriter(fakeBucket(undefined, fields).options, BUCKET, NAME)
			expect(await failure(upload(writer, archive(10)))).toMatchObject({ code: 'invalid_answer', detail })
			expect(writer.stored()).toBeNull()
		}
	})

	test('an answer without a digest is followed by a read of the metadata, which must have the right one', async () => {
		const without = { md5Hash: undefined }
		const bucket = fakeBucket((_request, count) => (count === 3 ? { answer: () => new Response(null, { status: 503 }) } : undefined), without)
		const writer = storagePartWriter(bucket.options, BUCKET, NAME)
		await upload(writer, archive(10))
		expect(bucket.log).toEqual(['start', 'bytes 0-9/10', 'read', 'read'])
		expect(writer.stored()).not.toBeNull()
		for (const [metadata, detail] of [[{}, 'schema: md5Hash'], [{ md5Hash: 'AAAAAAAAAAAAAAAAAAAAAA==' }, 'md5Hash']] as const) {
			const wrong = fakeBucket((request) => (request === 'read' ? { answer: () => Response.json(metadata) } : undefined), without)
			const refused = storagePartWriter(wrong.options, BUCKET, NAME)
			expect(await failure(upload(refused, archive(10)))).toMatchObject({ code: 'invalid_answer', detail })
			expect(refused.stored()).toBeNull()
		}
	})

	test('calls out of order are refused before anything is sent', async () => {
		const bucket = fakeBucket()
		const writer = storagePartWriter(bucket.options, BUCKET, NAME)
		await expect(writer.writePart(1, archive(P), live)).rejects.toThrow('out of turn')
		await expect(writer.writePart(0, archive(100), live)).rejects.toThrow('another size')
		await expect(writer.complete({ last: archive(5), parts: 2, bytes: 5 }, live)).rejects.toThrow('disagree')
		await expect(writer.complete({ last: archive(5), parts: 1, bytes: 6 }, live)).rejects.toThrow('disagree')
		await expect(writer.complete({ last: archive(0), parts: 1, bytes: 0 }, live)).rejects.toThrow('last part')
		await writer.abort(live)
		expect(bucket.log).toEqual([])
		await upload(writer, archive(5))
		await expect(writer.complete({ last: archive(5), parts: 1, bytes: 5 }, live)).rejects.toThrow('disagree')
	})

	test('abort cancels the session, and deletes the object only when the last chunk was sent', async () => {
		const early = fakeBucket()
		const first = storagePartWriter(early.options, BUCKET, NAME)
		await first.writePart(0, archive(P), live)
		await first.abort(live)
		expect(early.log).toEqual(['start', LARGE_FIRST, 'cancel'])

		const late = fakeBucket((request) => (request === 'bytes 0-9/10' ? { answer: () => new Response(null, { status: 403 }) } : undefined))
		const second = storagePartWriter(late.options, BUCKET, NAME)
		await failure(upload(second, archive(10)))
		// The object was never made: its absence is not a failure.
		await second.abort(live)
		expect(late.log).toEqual(['start', 'bytes 0-9/10', 'cancel', 'delete'])

		// A cancellation that failed is reported, after the object was deleted all the same.
		const down = fakeBucket((request) => (request === 'cancel' ? { answer: () => new Response(null, { status: 503 }) } : undefined), { size: '11' })
		const third = storagePartWriter(down.options, BUCKET, NAME)
		await failure(upload(third, archive(10)))
		expect(await failure(third.abort(live))).toMatchObject({ operation: 'CloudStorage.CancelUpload', status: 503 })
		expect(down.log.slice(-2)).toEqual(['cancel', 'delete'])

		// An object reported before the last part is deleted too.
		const hasty = fakeBucket((request) => (request === LARGE_FIRST ? { answer: () => Response.json({}) } : undefined))
		const fourth = storagePartWriter(hasty.options, BUCKET, NAME)
		expect(await failure(upload(fourth, LARGE))).toMatchObject({ detail: 'finished early' })
		await fourth.abort(live)
		expect(hasty.log).toEqual(['start', LARGE_FIRST, 'cancel', 'delete'])
	})

	test('a cancellation refused for rate or time was not carried out; one refused because the session is gone is done', async () => {
		const limited = JSON.stringify({ error: { code: 403, errors: [{ reason: 'rateLimitExceeded' }] } })
		const answers = [[408, null, true], [429, null, true], [403, limited, true], [403, null, false], [404, null, false], [410, null, false]] as const
		for (const [status, body, open] of answers) {
			const bucket = fakeBucket((request) => (request === 'cancel' ? { answer: () => new Response(body, { status }) } : undefined))
			const writer = storagePartWriter(bucket.options, BUCKET, NAME)
			await writer.writePart(0, archive(P), live)
			if (open) expect(await failure(writer.abort(live))).toMatchObject({ operation: 'CloudStorage.CancelUpload', status })
			else await writer.abort(live)
		}
	})

	test('over a connection: Bun hands a 308 without a location back, and an empty request states its length', async () => {
		const bucket = fakeBucket((_request, count) => (count === 3 ? { answer: () => new Response(null, { status: 503 }) } : undefined))
		const lengths: string[] = []
		const server = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch: async (request) => {
				const { pathname, search } = new URL(request.url)
				const body = new Uint8Array(await request.arrayBuffer())
				if (body.byteLength === 0) lengths.push(`${request.method} ${request.headers.get('content-length')}`)
				const answer = await bucket.options.fetch?.(`https://storage.googleapis.com${pathname}${search}`, {
					method: request.method,
					headers: request.headers,
					body: request.method === 'POST' ? new TextDecoder().decode(body) : body,
					redirect: 'manual',
				})
				return answer ?? new Response(null, { status: 500 })
			},
		})
		try {
			const writer = storagePartWriter(
				{
					...bucket.options,
					fetch: (input, init) => fetch(input.replace('https://storage.googleapis.com', `http://127.0.0.1:${server.port}`), { ...init, proxy: false }),
				},
				BUCKET,
				NAME,
			)
			await writer.writePart(0, LARGE.slice(0, P), live)
			// The second part fails once, so the session is asked with an empty request.
			await writer.complete({ last: LARGE.slice(P), parts: 2, bytes: LARGE.byteLength }, live)
			expect(bucket.object()).toEqual(LARGE)
			await writer.abort(live)
			expect(bucket.log).toEqual(['start', LARGE_FIRST, LARGE_LAST, `bytes */${LARGE.byteLength}`, LARGE_LAST, 'cancel', 'delete'])
			expect(lengths.slice(0, 2)).toEqual(['PUT 0', 'DELETE 0'])
		} finally {
			await server.stop(true)
		}
	})

	test("the caller's abort stops a chunk and is not sent again", async () => {
		const controller = new AbortController()
		const bucket = fakeBucket((request) => {
			if (request !== LARGE_FIRST) return undefined
			controller.abort()
			return { answer: () => Promise.reject(new Error('aborted')) }
		})
		const writer = storagePartWriter(bucket.options, BUCKET, NAME)
		expect(await failure(writer.writePart(0, archive(P), controller.signal))).toMatchObject({ code: 'aborted', retryable: false })
		expect(bucket.log).toEqual(['start', LARGE_FIRST])
	})
})
