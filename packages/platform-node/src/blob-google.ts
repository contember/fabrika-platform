// `BlobStore` and `FileObjectStore` over Cloud Storage's XML API (ADR-0101): Control's run logs, Operations' payloads and
// an application's files on Google Cloud. Each request carries a token of the service account the pod runs as (`google-identity.ts`).
// Cloud Storage speaks S3 too, but only to a long-lived HMAC key, which no installation has.
//
// - The XML API, not the JSON one: its error code tells a missing object from a missing bucket, and the JSON API answers
//   both alike. Only a missing object reads as `null`; a missing bucket is an error, because the store is misconfigured
//   and an absent run log must not hide it.
// - A string or a buffer is one `PUT`. A stream has no length: one that fits `GOOGLE_CHUNK_BYTES` is a `PUT` as well, a
//   longer one goes in chunks through a resumable upload session. Nothing is visible under the key before the last
//   chunk, so a failed write leaves what was there; its session expires by itself.
// - A session's URL writes the object without a bearer, so it is a credential: checked to be this bucket's, never logged
//   and never in an error, and no request to it carries the bearer.
// - Every write and delete leaves the same result when it is sent again, so a retryable answer is, up to
//   `GOOGLE_BLOB_ATTEMPTS` times, each wait twice the last. Google takes about one write a second of one object, and a run
//   log is written whole again and again, so a `429` is expected.
// - `write` makes a file's object once: `x-goog-if-generation-match: 0` lets Cloud Storage itself refuse a key that is
//   taken. When the answer is lost, the object's metadata tells whose it is. An object's version is its generation.
// - No request follows a redirect, and no error holds the URL, the key, the token or the answer's text.
//
// UNVERIFIED: that a session checks its condition when it finishes. Google documents the condition and the metadata on the
// request that opens a session, and not when the condition is checked: two sessions open under one key at once would show
// it. The framework gives every file a key of its own. Also the statuses, the error codes, the session's protocol and the form of its URL follow Google's published
// references; none was checked against a bucket. A caller without the right to list the bucket is said to be answered 403
// for a missing object, so the service's role needs `storage.objects.list`.

import {
	type BlobStore,
	type FileObjectStore,
	ObjectExistsError,
	type ObjectMetadata,
	type ObjectRange,
	ObjectRangeError,
	ObjectTooLargeError,
	type ObjectWriteOptions,
	type StoredObject,
} from '@fabrika/platform'
import { boundedText } from './bounded-text'
import { type GoogleTokenSource, metadataTokens } from './google-identity'
import { rangedObjectSize, rangeHeader } from './object-range'
import { StorageConnectionError } from './storage-connection'
import { streamBlocks } from './stream-blocks'

/** The one origin the token is sent to. Never an option. */
export const GOOGLE_STORAGE_ORIGIN = 'https://storage.googleapis.com'
/** The size of every chunk of a stream but the last: Google asks for a multiple of 256 KiB. */
export const GOOGLE_CHUNK_BYTES = 8 * 1024 * 1024
/** How often a request is sent when Cloud Storage answers it with a retryable error, or does not answer. */
export const GOOGLE_BLOB_ATTEMPTS = 5
/** The wait before the first repeat; each further one waits twice as long. */
const RETRY_BACKOFF_MS = 500
/** The deadline of one request until its answer's headers. A read's body is not bounded, as the S3 store's is not. */
const REQUEST_TIMEOUT_MS = 120_000
const MAX_ERROR_BYTES = 16 * 1024

const RETRYABLE_STATUS: ReadonlySet<number> = new Set([408, 429, 500, 502, 503, 504])
const ERROR_CODE = /<Code>([A-Za-z]{1,64})<\/Code>/
/** What a session holds so far. */
const STORED_RANGE = /^bytes=0-(\d{1,15})$/
/** An object's version: a positive number, larger than a JavaScript number holds, so it stays text. */
const GENERATION = /^[1-9]\d{0,19}$/
/** The metadata that tells which `write` stored an object: its answer may be lost. */
const WRITE_MARK = 'x-goog-meta-fabrika-write'
/** A bucket's name without a dot: with one it is a domain's. */
const BUCKET = /^[a-z0-9][a-z0-9_-]{1,61}[a-z0-9]$/

/** The value of `<prefix>_CREDENTIALS` that names this store. */
export const WORKLOAD_IDENTITY_CREDENTIALS = 'workload-identity'

export interface GoogleStorageConnection {
	readonly bucket: string
}

/**
 * The connection the variables under `prefix` describe with `<prefix>_CREDENTIALS=workload-identity`: `_BUCKET` alone. The
 * variables only another store reads are refused. Throws a `StorageConnectionError`, which names variables and no value.
 */
export function parseGoogleStorageConnection(variables: Readonly<Record<string, string | undefined>>, prefix: string): GoogleStorageConnection {
	const value = (suffix: string): string => variables[`${prefix}_${suffix}`]?.trim() ?? ''
	const problems = ['ENDPOINT', 'REGION', 'ADDRESSING', 'ACCESS_KEY_ID', 'SECRET_ACCESS_KEY', 'CLIENT_ID']
		.filter((suffix) => value(suffix) !== '')
		.map((suffix) => `${prefix}_${suffix} is set, but ${prefix}_CREDENTIALS is '${WORKLOAD_IDENTITY_CREDENTIALS}'`)
	if (!BUCKET.test(value('BUCKET'))) problems.push(`${prefix}_BUCKET is not a Cloud Storage bucket's name`)
	if (problems.length > 0) throw new StorageConnectionError(problems)
	return { bucket: value('BUCKET') }
}

export interface GoogleBlobStoreOptions {
	readonly bucket: string
	readonly tokens: GoogleTokenSource
	readonly fetch?: (input: string, init: RequestInit) => Promise<Response>
	/** A test's shorter wait. */
	readonly retryBackoffMs?: number
	/** A test's shorter deadline. */
	readonly timeoutMs?: number
}

/** A request Cloud Storage did not carry out: which one, the status and Google's own code, never what was sent. */
export class GoogleBlobError extends Error {
	override readonly name = 'GoogleBlobError'
	constructor(
		readonly operation: string,
		/** Google's error code, or `unreachable`, `timeout`, `redirect`, `invalid_answer`, `unknown`. */
		readonly code: string,
		/** 0 when there was no answer. */
		readonly status: number,
		readonly retryable: boolean,
	) {
		super(`Cloud Storage: ${operation} failed: ${code} (${status})`)
	}
}

type Bytes = Uint8Array<ArrayBuffer>

/** What an object is stored with, and under which condition: sent with its one request, or with the one that opens its session. */
type ObjectHeaders = Readonly<Record<string, string>>
/** The platform's own objects say nothing of what they hold. */
const BINARY: ObjectHeaders = { 'content-type': 'application/octet-stream' }

interface StorageRequest {
	readonly operation: string
	readonly method: 'GET' | 'HEAD' | 'PUT' | 'POST' | 'DELETE'
	readonly url: string
	readonly headers?: Readonly<Record<string, string>>
	readonly body?: Bytes | string
	/** The statuses that are no failure. */
	readonly expected: readonly number[]
	/** A request to an upload session, whose URL stands in for the bearer. */
	readonly session?: true
	/** A read's own: it stops the request, its repeats and the body. */
	readonly signal?: AbortSignal
}

export class GoogleBlobStore implements BlobStore, FileObjectStore {
	readonly #options: GoogleBlobStoreOptions
	readonly #fetch: (input: string, init: RequestInit) => Promise<Response>

	constructor(options: GoogleBlobStoreOptions) {
		if (!BUCKET.test(options.bucket)) throw new Error("Cloud Storage: the bucket's name is not one")
		this.#options = options
		this.#fetch = options.fetch ?? ((input, init) => fetch(input, init))
	}

	/** A store over a parsed connection, with the tokens of the pod's service account. */
	static open(connection: GoogleStorageConnection): GoogleBlobStore {
		return new GoogleBlobStore({ bucket: connection.bucket, tokens: metadataTokens() })
	}

	async put(key: string, value: string | ArrayBuffer | ReadableStream): Promise<void> {
		const url = this.#url(key)
		if (value instanceof ReadableStream) await this.#putStream(url, value, BINARY)
		else await this.#putObject(url, typeof value === 'string' ? value : new Uint8Array(value), BINARY)
	}

	async write(key: string, body: ReadableStream<Uint8Array>, options: ObjectWriteOptions): Promise<ObjectMetadata> {
		const url = this.#url(key)
		let size = 0
		// Erroring the transform cancels `body`, so no more than one chunk past the limit is read.
		const bounded = body.pipeThrough(
			new TransformStream<Uint8Array, Uint8Array>({
				transform(chunk, controller) {
					size += chunk.byteLength
					if (size > options.maxBytes) controller.error(new ObjectTooLargeError(options.maxBytes))
					else controller.enqueue(chunk)
				},
			}),
		)
		const mark = crypto.randomUUID()
		try {
			await this.#putStream(url, bounded, { 'content-type': options.contentType, 'x-goog-if-generation-match': '0', [WRITE_MARK]: mark })
		} catch (error) {
			if (!(error instanceof GoogleBlobError)) throw error
			const exists = error.status === 412
			// An answer that was lost may have stored the object, and the repeat is then refused by this write's own object.
			if (!exists && error.status !== 0 && error.status < 500) throw error
			// A taken key stays one when this look fails: the caller deletes the object of any other failed write.
			const refusal = exists ? new ObjectExistsError() : error
			const stored = await this.#sendUntilAnswered({ operation: 'HEAD Object', method: 'HEAD', url, expected: [200] }).catch(() => null)
			if (stored?.headers.get(WRITE_MARK) !== mark) throw refusal
		}
		return { size, contentType: options.contentType }
	}

	read(key: string, signal?: AbortSignal): Promise<StoredObject | null> {
		return this.#read(key, {}, signal)
	}

	async readVersion(key: string, version: string, signal?: AbortSignal): Promise<StoredObject | null> {
		// No object has a version of another form, and `0` would mean "only when there is none".
		return GENERATION.test(version) ? this.#read(key, { 'x-goog-if-generation-match': version }, signal) : null
	}

	async readRange(key: string, version: string | null, range: ObjectRange, signal?: AbortSignal): Promise<StoredObject | null> {
		const asked = { range: rangeHeader(range) }
		if (version !== null && !GENERATION.test(version)) return null
		const headers = { ...asked, ...(version === null ? {} : { 'x-goog-if-generation-match': version }) }
		return await this.#read(key, headers, signal, range)
	}

	async #read(
		key: string,
		headers: Readonly<Record<string, string>>,
		signal: AbortSignal | undefined,
		range?: ObjectRange,
	): Promise<StoredObject | null> {
		const url = this.#url(key)
		const request: StorageRequest = {
			operation: 'GET Object',
			method: 'GET',
			url,
			headers,
			expected: [range === undefined ? 200 : 206],
			...(signal === undefined ? {} : { signal }),
		}
		const response = await this.#sendUntilAnswered(request).catch((error: unknown) => {
			// 416 is a range past the object, 200 one the service ignored: neither answers the bytes asked for.
			throw range !== undefined && error instanceof GoogleBlobError && (error.status === 416 || error.status === 200) ? new ObjectRangeError() : error
		})
		if (response === null) return null
		const ranged = range === undefined ? null : rangedObjectSize(range, response.headers.get('content-range'))
		if (range !== undefined && ranged === null) {
			await response.body?.cancel().catch(() => undefined)
			throw new ObjectRangeError()
		}
		const version = response.headers.get('x-goog-generation') ?? ''
		const length = ranged === null ? response.headers.get('x-goog-stored-content-length') ?? '' : String(ranged)
		if (!GENERATION.test(version) || !/^\d{1,15}$/.test(length)) {
			await response.body?.cancel().catch(() => undefined)
			throw new GoogleBlobError('GET Object', 'invalid_answer', response.status, false)
		}
		const type = response.headers.get('content-type')
		return { size: Number(length), contentType: type === null || type === '' ? null : type, version, body: response.body ?? new Blob([]).stream() }
	}

	/** Stores the stream as one object with `headers`: in one request when it fits a chunk, else through a session. */
	async #putStream(url: string, value: ReadableStream, headers: ObjectHeaders): Promise<void> {
		let session: string | undefined
		let begin = 0
		// One chunk is held back: only the end of the stream tells whether it is the last.
		let held: Bytes | undefined
		for await (const chunk of streamBlocks(value, GOOGLE_CHUNK_BYTES)) {
			if (held !== undefined) {
				session ??= await this.#openSession(url, headers)
				await this.#putChunk(session, held, begin, null)
				begin += held.byteLength
			}
			held = chunk
		}
		if (session === undefined) await this.#putObject(url, held ?? new Uint8Array(), headers)
		else if (held !== undefined) await this.#putChunk(session, held, begin, begin + held.byteLength)
	}

	async get(key: string): Promise<{ body: ReadableStream; text(): Promise<string> } | null> {
		const response = await this.#sendUntilAnswered({ operation: 'GET Object', method: 'GET', url: this.#url(key), expected: [200] })
		if (response === null) return null
		const body: ReadableStream = response.body ?? new Response('').body ?? new ReadableStream()
		return { body, text: () => new Response(body).text() }
	}

	async delete(key: string): Promise<void> {
		// A missing object is `null`: deleted already, by an earlier call or by this one's first attempt.
		await this.#sendUntilAnswered({ operation: 'DELETE Object', method: 'DELETE', url: this.#url(key), expected: [200, 204] })
	}

	/**
	 * The object's URL. A segment a URL parser drops or resolves (`.`, `..`, an empty one) is refused, because the request
	 * would reach another object or bucket, and so is a control character, which Google's naming rules exclude.
	 */
	#url(key: string): string {
		const segments = key.split('/')
		const refused = segments.some((segment) => segment === '' || segment === '.' || segment === '..')
		// oxlint-disable-next-line no-control-regex -- the control characters are what this refuses
		const invalid = refused || new TextEncoder().encode(key).byteLength > 1024 || /[\u0000-\u001f\u007f]/.test(key)
		if (invalid) throw new Error('Cloud Storage: the key is not one an object can have')
		return `${GOOGLE_STORAGE_ORIGIN}/${this.#options.bucket}/${segments.map(encodeURIComponent).join('/')}`
	}

	async #putObject(url: string, body: Bytes | string, headers: ObjectHeaders): Promise<void> {
		await this.#sendUntilAnswered({ operation: 'PUT Object', method: 'PUT', url, headers, body, expected: [200] })
	}

	/** Opens an upload session. One whose answer was lost holds nothing and expires, so this is sent again too. */
	async #openSession(url: string, object: ObjectHeaders): Promise<string> {
		const operation = 'POST Resumable Upload'
		const headers = { ...object, 'x-goog-resumable': 'start' }
		const response = await this.#sendUntilAnswered({ operation, method: 'POST', url, headers, body: '', expected: [201] })
		const location = response?.headers.get('location') ?? ''
		// The object goes to that URL with no bearer, so it is taken at Google's origin and this bucket alone.
		const session = URL.canParse(location) ? new URL(location) : null
		const own = session?.origin === GOOGLE_STORAGE_ORIGIN && session.username === '' && session.password === ''
			&& session.pathname.startsWith(`/${this.#options.bucket}/`) && (session.searchParams.get('upload_id') ?? '') !== ''
		if (!own) throw new GoogleBlobError(operation, 'invalid_answer', response?.status ?? 0, false)
		return location
	}

	/**
	 * Stores `bytes`, which start at `begin` of the object; `total` is its size with the last chunk, else `null`. Cloud
	 * Storage may keep less than was sent, and says how much, so the rest goes again. After a failure it is asked first
	 * what it holds, so a lost answer to the last chunk is read as the object it made.
	 */
	async #putChunk(session: string, bytes: Bytes, begin: number, total: number | null): Promise<void> {
		const operation = 'PUT Chunk'
		let kept = 0
		let ask = false
		for (let failures = 0;;) {
			const range = ask ? '*' : `${begin + kept}-${begin + bytes.byteLength - 1}`
			let failure: GoogleBlobError
			try {
				const response = await this.#send({
					operation,
					method: 'PUT',
					url: session,
					headers: { 'content-range': `bytes ${range}/${total ?? '*'}` },
					body: ask ? '' : bytes.subarray(kept),
					expected: [200, 201, 308],
					session: true,
				})
				const status = response?.status ?? 0
				if (status !== 308) {
					// An object from a chunk that named no total is not one this write finished.
					if (total === null) throw new GoogleBlobError(operation, 'invalid_answer', status, false)
					return
				}
				const header = response?.headers.get('range') ?? null
				const now = (header === null ? 0 : Number(STORED_RANGE.exec(header)?.[1] ?? Number.NaN) + 1) - begin
				// Less than it held before, or more than was sent, is not this upload.
				if (!(now >= kept && now <= bytes.byteLength)) throw new GoogleBlobError(operation, 'invalid_answer', status, false)
				const answered = ask
				if (now > kept) failures = 0
				const progress = now > kept || (answered && now < bytes.byteLength)
				kept = now
				if (kept === bytes.byteLength && total === null) return
				// Every byte is there and no object yet: the session is asked for it, with the total that finishes it.
				ask = kept === bytes.byteLength
				if (progress) continue
				failure = new GoogleBlobError(operation, 'incomplete', status, true)
			} catch (error) {
				if (!(error instanceof GoogleBlobError)) throw error
				failure = error
				ask = true
			}
			failures += 1
			if (!failure.retryable || failures >= GOOGLE_BLOB_ATTEMPTS) throw failure
			await this.#pause(failures)
		}
	}

	/** The answer, or `null` for a read or a delete of a missing object; any other failure throws after its repeats. */
	async #sendUntilAnswered(request: StorageRequest): Promise<Response | null> {
		for (let attempt = 1;; attempt++) {
			try {
				return await this.#send(request)
			} catch (error) {
				if (request.signal?.aborted === true) throw new Error('Cloud Storage: the read was stopped')
				if (!(error instanceof GoogleBlobError) || !error.retryable || attempt >= GOOGLE_BLOB_ATTEMPTS) throw error
				await this.#pause(attempt)
			}
		}
	}

	#pause(failures: number): Promise<void> {
		return Bun.sleep(2 ** (failures - 1) * (this.#options.retryBackoffMs ?? RETRY_BACKOFF_MS))
	}

	/** One request: an expected answer, `null` for a read or a delete of a missing object, or a `GoogleBlobError`. */
	async #send(request: StorageRequest): Promise<Response | null> {
		const { operation, method } = request
		const authorization = request.session === true ? undefined : `Bearer ${await this.#options.tokens.token()}`
		const deadline = new AbortController()
		const timer = setTimeout(() => deadline.abort(), this.#options.timeoutMs ?? REQUEST_TIMEOUT_MS)
		let response: Response
		let code: string | undefined
		try {
			response = await this.#fetch(request.url, {
				method,
				headers: { ...request.headers, ...(authorization === undefined ? {} : { authorization }) },
				...(request.body === undefined ? {} : { body: request.body }),
				redirect: 'manual',
				// The caller's signal still stops the body after the deadline was cleared.
				signal: request.signal === undefined ? deadline.signal : AbortSignal.any([deadline.signal, request.signal]),
			})
			if (request.expected.includes(response.status)) {
				if (method !== 'GET') await response.body?.cancel().catch(() => undefined)
				return response
			}
			// Read under the deadline too; without a body the status alone decides.
			code = ERROR_CODE.exec((await boundedText(response, MAX_ERROR_BYTES).catch(() => null)) ?? '')?.[1]
		} catch {
			// The runtime's own error is dropped: it may quote the URL.
			throw new GoogleBlobError(operation, deadline.signal.aborted ? 'timeout' : 'unreachable', 0, true)
		} finally {
			// An answer's headers end the deadline: a signal that aborts later would cut a long read's body.
			clearTimeout(timer)
		}
		const { status } = response
		if (status === 404 && code === 'NoSuchKey' && (method === 'GET' || method === 'DELETE')) return null
		// The condition of a read: the object was replaced, or is gone.
		if (status === 412 && method === 'GET') return null
		const redirected = status >= 300 && status < 400
		throw new GoogleBlobError(operation, redirected ? 'redirect' : code ?? 'unknown', status, RETRYABLE_STATUS.has(status))
	}
}
