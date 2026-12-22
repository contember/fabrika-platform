// The source upload's block writer: the requests it sends under the signed URL, in the shape Control's source client
// calls it, and that the URL (a credential) never reaches an error.

import { describe, expect, test } from 'bun:test'
import { AzureError } from '../azure/arm'
import {
	BLOB_BLOCK_ATTEMPTS,
	BLOB_BLOCK_BYTES,
	blobBlockId,
	blobBlockWriter,
	type BlobBlockWriterOptions,
	isBlobUploadUrl,
} from '../azure/blob-upload'

const SIGNATURE = 'c2lnbmF0dXJlLW5vdC10by1sZWFr'
const BLOB = 'https://acrtaskprodweu042.blob.core.windows.net/container/source/202612090000/archive.tar.gz'
const UPLOAD_URL = `${BLOB}?sv=2023-11-03&sr=b&sp=cw&sig=${SIGNATURE}`

interface Sent {
	readonly query: Readonly<Record<string, string>>
	readonly headers: Readonly<Record<string, string>>
	readonly bytes: number
	readonly text: string | undefined
	readonly redirect: RequestInit['redirect']
}

/** Options that record each request and answer `respond`'s status (201 by default). */
function recording(respond: (sent: Sent, count: number) => Response = () => new Response(null, { status: 201 })): {
	readonly options: BlobBlockWriterOptions
	readonly sent: Sent[]
} {
	const sent: Sent[] = []
	const options: BlobBlockWriterOptions = {
		fetch: (input, init) => {
			const url = new URL(input)
			expect(`${url.origin}${url.pathname}`).toBe(BLOB)
			expect(url.searchParams.get('sig')).toBe(SIGNATURE)
			const query: Record<string, string> = {}
			for (const [name, value] of url.searchParams) if (name === 'comp' || name === 'blockid') query[name] = value
			const headers: Record<string, string> = {}
			if (init.headers !== undefined && !(init.headers instanceof Headers) && !Array.isArray(init.headers)) Object.assign(headers, init.headers)
			const body = init.body
			const record: Sent = {
				query,
				headers,
				bytes: body instanceof Uint8Array ? body.byteLength : typeof body === 'string' ? body.length : -1,
				text: typeof body === 'string' ? body : undefined,
				redirect: init.redirect,
			}
			sent.push(record)
			return Promise.resolve(respond(record, sent.length))
		},
	}
	return { options, sent }
}

const live = new AbortController().signal
const part = (fill: number, size = BLOB_BLOCK_BYTES): Uint8Array => new Uint8Array(size).fill(fill)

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

describe('isBlobUploadUrl', () => {
	test("takes a blob's signed https URL on a storage account's host", () => {
		expect(isBlobUploadUrl(UPLOAD_URL)).toBe(true)
		expect(isBlobUploadUrl('https://account.blob.core.usgovcloudapi.net/c/b?sig=x', '.blob.core.usgovcloudapi.net')).toBe(true)
	})

	test('refuses another scheme or host, a URL without a signature or a blob, and one that already names a block', () => {
		const refused = [
			UPLOAD_URL.replace('https://', 'http://'),
			UPLOAD_URL.replace('.blob.core.windows.net', '.blob.core.windows.net.attacker.example'),
			UPLOAD_URL.replace('acrtaskprodweu042.blob.core.windows.net', 'attacker.example'),
			UPLOAD_URL.replace('acrtaskprodweu042', 'a.b'),
			UPLOAD_URL.replace('https://', 'https://user:pass@'),
			UPLOAD_URL.replace('.net/', '.net:8443/'),
			`${UPLOAD_URL}#fragment`,
			`${UPLOAD_URL}&comp=block`,
			UPLOAD_URL.replace(`&sig=${SIGNATURE}`, ''),
			'https://acrtaskprodweu042.blob.core.windows.net/container?sig=x',
			'https://acrtaskprodweu042.blob.core.windows.net/container//blob?sig=x',
			'not a url',
		]
		for (const url of refused) expect(isBlobUploadUrl(url)).toBe(false)
		expect(() => blobBlockWriter(`${UPLOAD_URL}#x`)).toThrow('not a signed blob URL')
		expect(() => blobBlockWriter(`${UPLOAD_URL}#x`)).not.toThrow(SIGNATURE)
	})
})

describe('blobBlockWriter', () => {
	test('an archive that fits one part is a single Put Blob', async () => {
		const { options, sent } = recording()
		const writer = blobBlockWriter(UPLOAD_URL, options)
		await expect(writer.partBytes).toBe(4 * 1024 * 1024)
		await writer.complete({ last: part(7, 1000), parts: 1, bytes: 1000 }, live)
		expect(sent).toHaveLength(1)
		expect(sent[0]).toMatchObject({ query: {}, bytes: 1000, redirect: 'manual' })
		expect(sent[0]?.headers).toMatchObject({ 'x-ms-blob-type': 'BlockBlob', 'content-type': 'application/gzip' })
		// The MD5 of the bytes sent, as Base64.
		expect(sent[0]?.headers['content-md5']).toBe(new Bun.CryptoHasher('md5').update(part(7, 1000)).digest('base64'))
		// No service version of its own: the signed URL's `sv` decides.
		expect(sent[0]?.headers['x-ms-version']).toBeUndefined()
	})

	test('a larger archive is blocks in order, then their list', async () => {
		const { options, sent } = recording()
		const writer = blobBlockWriter(UPLOAD_URL, options)
		await writer.writePart(0, part(1), live)
		await writer.writePart(1, part(2), live)
		await writer.complete({ last: part(3, 10), parts: 3, bytes: 2 * BLOB_BLOCK_BYTES + 10 }, live)
		expect(sent.map((request) => request.query)).toEqual([
			{ comp: 'block', blockid: blobBlockId(0) },
			{ comp: 'block', blockid: blobBlockId(1) },
			{ comp: 'block', blockid: blobBlockId(2) },
			{ comp: 'blocklist' },
		])
		expect(sent.map((request) => request.bytes).slice(0, 3)).toEqual([BLOB_BLOCK_BYTES, BLOB_BLOCK_BYTES, 10])
		const ids = [0, 1, 2].map((index) => `<Latest>${blobBlockId(index)}</Latest>`).join('')
		expect(sent[3]?.text).toBe(`<?xml version="1.0" encoding="utf-8"?><BlockList>${ids}</BlockList>`)
		expect(sent[3]?.headers).toMatchObject({ 'x-ms-blob-content-type': 'application/gzip' })
		expect(sent.every((request) => request.redirect === 'manual')).toBe(true)
	})

	test('every block id of one blob has the same length and is Base64', () => {
		const ids = [0, 1, 999, 49_999].map(blobBlockId)
		expect(new Set(ids.map((id) => id.length)).size).toBe(1)
		expect(ids.every((id) => /^[A-Za-z0-9+/]+={0,2}$/.test(id))).toBe(true)
		expect(atob(blobBlockId(42))).toBe('block-000042')
	})

	test('a host suffix without its leading period is refused: it would take another host for an account', () => {
		const other = 'https://evilblob.core.windows.net/source/abc.tar.gz?sig=x'
		expect(isBlobUploadUrl(other, 'blob.core.windows.net')).toBe(false)
		expect(() => blobBlockWriter(other, { hostSuffix: 'blob.core.windows.net' })).toThrow('host suffix')
		expect(isBlobUploadUrl('https://acct.blob.core.usgovcloudapi.net/source/abc.tar.gz?sig=x', '.blob.core.usgovcloudapi.net')).toBe(true)
	})

	test('a complete that failed may be called again, and one that succeeded may not', async () => {
		const flaky = recording((_sent, count) => new Response(null, { status: count === 1 ? 403 : 201 }))
		const writer = blobBlockWriter(UPLOAD_URL, flaky.options)
		const upload = { last: part(1, 5), parts: 1, bytes: 5 }
		expect(await failure(writer.complete(upload, live))).toMatchObject({ status: 403 })
		await writer.complete(upload, live)
		expect(flaky.sent).toHaveLength(2)
		await expect(writer.complete(upload, live)).rejects.toThrow('counts that disagree')
	})

	test('a retryable answer is sent again after a wait, a few times; another refusal is not', async () => {
		const flaky = recording((_sent, count) => new Response(null, { status: count < BLOB_BLOCK_ATTEMPTS ? 503 : 201 }))
		const started = performance.now()
		await blobBlockWriter(UPLOAD_URL, { ...flaky.options, retryBackoffMs: 20 }).writePart(0, part(1), live)
		expect(flaky.sent).toHaveLength(BLOB_BLOCK_ATTEMPTS)
		// One wait before the second attempt and a doubled one before the third.
		expect(performance.now() - started).toBeGreaterThanOrEqual(55)

		const down = recording(() => new Response(null, { status: 503, headers: { 'x-ms-error-code': 'ServerBusy', 'x-ms-request-id': 'req-1' } }))
		const busy = await failure(blobBlockWriter(UPLOAD_URL, { ...down.options, retryBackoffMs: 1 }).writePart(0, part(1), live))
		expect(busy).toMatchObject({ operation: 'Blob.PutBlock', code: 'ServerBusy', status: 503, requestId: 'req-1', retryable: true })
		expect(down.sent).toHaveLength(BLOB_BLOCK_ATTEMPTS)

		const refusedBody = '<Error><Code>x</Code></Error>'
		const denied = recording(() => new Response(refusedBody, { status: 403, headers: { 'x-ms-error-code': 'AuthenticationFailed' } }))
		const error = await failure(blobBlockWriter(UPLOAD_URL, denied.options).writePart(0, part(1), live))
		expect(error).toMatchObject({ code: 'AuthenticationFailed', status: 403, retryable: false })
		expect(denied.sent).toHaveLength(1)
	})

	test('no error holds the upload URL or its signature', async () => {
		const answers: readonly (() => Response | Promise<Response>)[] = [
			() => new Response(null, { status: 403, headers: { 'x-ms-error-code': `leak ${SIGNATURE}` } }),
			() => new Response(null, { status: 307, headers: { location: `${UPLOAD_URL}&again=1` } }),
			() => new Response(null, { status: 200 }),
			() => Promise.reject(new Error(`connect to ${UPLOAD_URL} failed`)),
		]
		const codes: string[] = []
		for (const respond of answers) {
			const options: BlobBlockWriterOptions = { fetch: () => Promise.resolve().then(respond), retryBackoffMs: 1 }
			const error = await failure(blobBlockWriter(UPLOAD_URL, options).complete({ last: part(1, 5), parts: 1, bytes: 5 }, live))
			expect(error.message).not.toContain(SIGNATURE)
			expect(error.message).not.toContain('acrtaskprodweu042')
			codes.push(error.code)
		}
		// An unreachable host is retried, so it ends as its last failure.
		expect(codes).toEqual(['unknown', 'redirect', 'invalid_answer', 'unreachable'])
	})

	test("the caller's abort stops a request and is not retried", async () => {
		let requests = 0
		const options: BlobBlockWriterOptions = {
			fetch: (_input, init) => {
				requests += 1
				return new Promise((_resolve, reject) => {
					init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
				})
			},
		}
		const controller = new AbortController()
		const pending = failure(blobBlockWriter(UPLOAD_URL, options).writePart(0, part(1), controller.signal))
		controller.abort()
		expect(await pending).toMatchObject({ code: 'aborted', retryable: false })
		expect(requests).toBe(1)
		expect(await failure(blobBlockWriter(UPLOAD_URL, options).writePart(0, part(1), AbortSignal.abort()))).toMatchObject({ code: 'aborted' })
		expect(requests).toBe(1)
	})

	test('a part out of turn or of another size, and counts that disagree, are refused before anything is sent', async () => {
		const { options, sent } = recording()
		const writer = blobBlockWriter(UPLOAD_URL, options)
		await expect(writer.writePart(1, part(1), live)).rejects.toThrow('out of turn')
		await expect(writer.writePart(0, part(1, 100), live)).rejects.toThrow('another size')
		await expect(writer.complete({ last: part(1, 5), parts: 2, bytes: 5 }, live)).rejects.toThrow('disagree')
		await expect(writer.complete({ last: part(1, 5), parts: 1, bytes: 6 }, live)).rejects.toThrow('disagree')
		expect(sent).toHaveLength(0)
		await writer.writePart(0, part(1), live)
		await expect(writer.complete({ last: new Uint8Array(0), parts: 2, bytes: BLOB_BLOCK_BYTES }, live)).rejects.toThrow('last part')
		await writer.complete({ last: part(2, 1), parts: 2, bytes: BLOB_BLOCK_BYTES + 1 }, live)
		// Once completed, nothing more is written.
		await expect(writer.writePart(1, part(1), live)).rejects.toThrow('out of turn')
		await expect(writer.complete({ last: part(2, 1), parts: 2, bytes: BLOB_BLOCK_BYTES + 1 }, live)).rejects.toThrow('disagree')
		expect(sent).toHaveLength(3)
	})

	test('an empty archive is an empty blob, and abort sends nothing', async () => {
		const { options, sent } = recording()
		const writer = blobBlockWriter(UPLOAD_URL, options)
		await writer.complete({ last: new Uint8Array(0), parts: 1, bytes: 0 }, live)
		expect(sent[0]).toMatchObject({ query: {}, bytes: 0 })
		await writer.abort(live)
		expect(sent).toHaveLength(1)
	})
})
