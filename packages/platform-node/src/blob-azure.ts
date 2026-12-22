// `BlobStore` and `FileObjectStore` over Azure Blob Storage's REST API (ADR-0096): Control's run logs, Operations'
// payloads and an application's files on Azure. Blob Storage speaks no S3. Each request carries the container's managed
// identity's token (`azure-identity.ts`); there is no account key and no signed URL.
//
// - A string or a buffer is one `Put Blob`. A stream has no length, which every write needs, so it is cut into blocks
//   of `AZURE_BLOCK_BYTES`: a stream that fits one block is a `Put Blob`, a longer one a `Put Block` per block and one
//   `Put Block List`. Nothing is visible under the key before the last request, so a failed write leaves what was there.
// - The blocks of one write have ids no other write uses. Two streams written to one key at a time never mix: the later
//   commit wins, or the write whose blocks the other's commit dropped fails.
// - Every write and delete leaves the same result when it is sent again, so a retryable answer is, up to
//   `AZURE_BLOB_ATTEMPTS` times. The list names its blocks as `Latest`, which finds them after a commit too.
// - `write` makes a file's object once: its last request carries `If-None-Match: *`, so Blob Storage itself refuses a key
//   that is taken, a concurrent writer's too. When the answer to it is lost, the object's metadata tells whose it is.
//   Blocks of a write that stopped are under no key, and Azure drops them after a week.
// - Only a missing blob, or a version that was replaced, reads as `null`. A missing container, or any other 404, is an
//   error: the store is misconfigured, and an absent run log must not hide it.
// - No request follows a redirect, and no error holds the URL, the key, the token or the answer's text.
//
// UNVERIFIED: the operations, statuses, limits and `x-ms-error-code` follow Microsoft's Blob Storage REST reference.
// `blob-azure.live.test.ts` runs them against Azurite, Microsoft's emulator; none ran against a storage account.

import {
	type BlobStore,
	type FileObjectStore,
	ObjectExistsError,
	type ObjectMetadata,
	ObjectTooLargeError,
	type ObjectWriteOptions,
	type StoredObject,
} from '@fabrika/platform'
import {
	type AzureTokenSource,
	IDENTITY_ENDPOINT_VARIABLE,
	IDENTITY_HEADER_VARIABLE,
	isIdentityEndpoint,
	managedIdentityTokens,
} from './azure-identity'
import { StorageConnectionError } from './storage-connection'

/** The resource Blob Storage's tokens are issued for. */
export const STORAGE_TOKEN_RESOURCE = 'https://storage.azure.com/'
/** The service version every request names: the newest one Microsoft lists as deployed in every region. */
export const AZURE_BLOB_VERSION = '2026-04-06'
/** The size of every block of a stream but the last. */
export const AZURE_BLOCK_BYTES = 4 * 1024 * 1024
/** The most blocks one blob commits. */
export const AZURE_MAX_BLOCKS = 50_000
/** How often a request is sent when Blob Storage answers it with a retryable error, or does not answer. */
export const AZURE_BLOB_ATTEMPTS = 3
/** The wait before the first repeat; the second waits twice as long. */
const RETRY_BACKOFF_MS = 500
/** The metadata that tells which `write` stored an object: its answer may be lost. A metadata name is an identifier. */
const WRITE_MARK = 'x-ms-meta-fabrikawrite'
/** The deadline of one request until its answer's headers. A read's body is not bounded, as the S3 store's is not. */
const REQUEST_TIMEOUT_MS = 120_000

const RETRYABLE_STATUS: ReadonlySet<number> = new Set([408, 429, 500, 502, 503, 504])
const ERROR_CODE = /^[A-Za-z][A-Za-z0-9_.]{0,127}$/
const REQUEST_ID = /^[A-Za-z0-9-]{1,128}$/
/** A storage account's blob endpoint in the public cloud, and nothing after it: the token goes there. */
const ACCOUNT_ENDPOINT = /^https:\/\/[a-z0-9]{3,24}\.blob\.core\.windows\.net\/?$/
const CONTAINER = /^(?=.{3,63}$)[a-z0-9]+(?:-[a-z0-9]+)*$/
const CLIENT_ID = /^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$/

/** One container of one account, and the identity that reaches it. */
export interface AzureStorageConnection {
	/** The account's blob endpoint: `https://<account>.blob.core.windows.net`. */
	readonly endpoint: string
	readonly container: string
	/** The client id of the user-assigned identity: a container app may hold several, and which one is never a guess. */
	readonly clientId: string
}

/** The value of `<prefix>_CREDENTIALS` that names this store. */
export const MANAGED_IDENTITY_CREDENTIALS = 'managed-identity'

/**
 * The connection the variables under `prefix` describe with `<prefix>_CREDENTIALS=managed-identity`: `_ENDPOINT` is the
 * account's blob endpoint, `_BUCKET` the container and `_CLIENT_ID` the identity's client id. The variables only S3
 * reads are refused. Throws a `StorageConnectionError`, which names variables and no value.
 */
export function parseAzureStorageConnection(
	variables: Readonly<Record<string, string | undefined>>,
	prefix: string,
	environment: Readonly<Record<string, string | undefined>> = process.env,
): AzureStorageConnection {
	const name = (suffix: string): string => `${prefix}_${suffix}`
	const value = (suffix: string): string => variables[name(suffix)]?.trim() ?? ''
	const mode = `${name('CREDENTIALS')} is '${MANAGED_IDENTITY_CREDENTIALS}'`
	const problems: string[] = []
	for (const suffix of ['REGION', 'ADDRESSING', 'ACCESS_KEY_ID', 'SECRET_ACCESS_KEY']) {
		if (value(suffix) !== '') problems.push(`${name(suffix)} is set, but ${mode}`)
	}
	if (!ACCOUNT_ENDPOINT.test(value('ENDPOINT'))) {
		problems.push(`${name('ENDPOINT')} is not a storage account's blob endpoint (https://<account>.blob.core.windows.net)`)
	}
	if (!CONTAINER.test(value('BUCKET'))) problems.push(`${name('BUCKET')} is not a blob container's name`)
	if (!CLIENT_ID.test(value('CLIENT_ID'))) problems.push(`${name('CLIENT_ID')} is not an identity's client id (a UUID)`)
	if (!isIdentityEndpoint(environment[IDENTITY_ENDPOINT_VARIABLE]?.trim() ?? '')) {
		problems.push(`${mode}, but ${IDENTITY_ENDPOINT_VARIABLE} names no managed identity endpoint`)
	}
	if ((environment[IDENTITY_HEADER_VARIABLE] ?? '') === '') problems.push(`${mode}, but ${IDENTITY_HEADER_VARIABLE} is not set`)
	if (problems.length > 0) throw new StorageConnectionError(problems)
	return { endpoint: value('ENDPOINT').replace(/\/$/, ''), container: value('BUCKET'), clientId: value('CLIENT_ID') }
}

export interface AzureBlobStoreOptions {
	/** The account's blob endpoint, without a trailing slash. The token is sent there: a parsed one, or a test's. */
	readonly endpoint: string
	readonly container: string
	readonly tokens: AzureTokenSource
	readonly fetch?: (input: string, init: RequestInit) => Promise<Response>
	/** A test's shorter wait. */
	readonly retryBackoffMs?: number
	/** A test's shorter deadline. */
	readonly timeoutMs?: number
}

/** A request Blob Storage did not carry out: which one, the status and Azure's own code, never what was sent. */
export class AzureBlobError extends Error {
	override readonly name = 'AzureBlobError'
	constructor(
		readonly operation: string,
		/** Azure's error code, or `unreachable`, `timeout`, `redirect`, `unknown`. */
		readonly code: string,
		/** 0 when there was no answer. */
		readonly status: number,
		requestId: string | null,
	) {
		super(`Blob Storage: ${operation} failed: ${code} (${status}${requestId === null ? '' : `, request ${requestId}`})`)
	}
}

type Bytes = Uint8Array<ArrayBuffer>

interface BlobRequest {
	readonly operation: string
	readonly method: 'GET' | 'HEAD' | 'PUT' | 'DELETE'
	readonly key: string
	readonly query?: string
	readonly headers?: Readonly<Record<string, string>>
	readonly body?: Bytes | string
	/** Stops a read, its body too. */
	readonly signal?: AbortSignal
	/** The one status that is a success. */
	readonly expected: number
}

export class AzureBlobStore implements BlobStore, FileObjectStore {
	readonly #options: AzureBlobStoreOptions
	readonly #fetch: (input: string, init: RequestInit) => Promise<Response>

	constructor(options: AzureBlobStoreOptions) {
		this.#options = options
		this.#fetch = options.fetch ?? ((input, init) => fetch(input, init))
	}

	/** A store over a parsed connection, with the tokens of the identity it names. */
	static open(connection: AzureStorageConnection, environment?: Readonly<Record<string, string | undefined>>): AzureBlobStore {
		return new AzureBlobStore({
			endpoint: connection.endpoint,
			container: connection.container,
			tokens: managedIdentityTokens({
				resource: STORAGE_TOKEN_RESOURCE,
				clientId: connection.clientId,
				...(environment === undefined ? {} : { environment }),
			}),
		})
	}

	async put(key: string, value: string | ArrayBuffer | ReadableStream): Promise<void> {
		if (!(value instanceof ReadableStream)) {
			await this.#send(putBlob(key, typeof value === 'string' ? value : new Uint8Array(value)))
			return
		}
		await this.#send(await this.#upload(key, value, crypto.randomUUID()))
	}

	async write(key: string, body: ReadableStream<Uint8Array>, options: ObjectWriteOptions): Promise<ObjectMetadata> {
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
		const last = await this.#upload(key, bounded, mark)
		const headers = { ...last.headers, 'if-none-match': '*', 'x-ms-blob-content-type': options.contentType, [WRITE_MARK]: mark }
		try {
			await this.#send({ ...last, headers })
		} catch (error) {
			if (!(error instanceof AzureBlobError)) throw error
			const exists = error.code === 'BlobAlreadyExists' || error.status === 412
			// An answer that was lost may have stored the object, and the repeat is then refused by this write's own object.
			if (!exists && error.status !== 0 && error.status < 500) throw error
			// A taken key stays one when this look fails: the caller deletes the object of any other failed write.
			const refusal = exists ? new ObjectExistsError() : error
			const stored = await this.#send({ operation: 'Get Blob Properties', method: 'HEAD', key, expected: 200 }).catch(() => null)
			if (stored?.headers.get(WRITE_MARK) !== mark) throw refusal
		}
		return { size, contentType: options.contentType }
	}

	read(key: string, signal?: AbortSignal): Promise<StoredObject | null> {
		return this.#read(key, {}, signal)
	}

	readVersion(key: string, version: string, signal?: AbortSignal): Promise<StoredObject | null> {
		return this.#read(key, { 'if-match': version }, signal)
	}

	async #read(key: string, headers: Readonly<Record<string, string>>, signal: AbortSignal | undefined): Promise<StoredObject | null> {
		const request: BlobRequest = { operation: 'Get Blob', method: 'GET', key, headers, expected: 200, ...(signal === undefined ? {} : { signal }) }
		const response = await this.#send(request)
		if (response === null) return null
		const version = response.headers.get('etag')
		const length = response.headers.get('content-length')
		if (version === null || length === null || !/^\d{1,15}$/.test(length)) {
			await drop(response)
			throw new Error('Blob Storage: Get Blob answered no version or no length')
		}
		const type = response.headers.get('content-type')
		return { size: Number(length), contentType: type === null || type === '' ? null : type, version, body: response.body ?? new Blob([]).stream() }
	}

	/** Sends every block of the stream under ids of `upload`, and answers the request that makes the blob of them. */
	async #upload(key: string, value: ReadableStream, upload: string): Promise<BlobRequest> {
		const ids: string[] = []
		const putBlock = async (block: Bytes): Promise<void> => {
			if (ids.length >= AZURE_MAX_BLOCKS) throw new Error('Blob Storage: the stream is longer than one blob holds')
			// One length for every id of a blob, whichever write it belongs to, as Blob Storage requires.
			const id = btoa(`${upload}-${String(ids.length).padStart(6, '0')}`)
			const query = `comp=block&blockid=${encodeURIComponent(id)}`
			await this.#send({ operation: 'Put Block', method: 'PUT', key, query, body: block, expected: 201 })
			ids.push(id)
		}
		// One block is held back: only the end of the stream tells whether it is the whole object.
		let held: Bytes | undefined
		for await (const block of blocksOf(value)) {
			if (held !== undefined) await putBlock(held)
			held = block
		}
		if (ids.length === 0) return putBlob(key, held ?? new Uint8Array())
		if (held !== undefined) await putBlock(held)
		const list = ids.map((id) => `<Latest>${id}</Latest>`).join('')
		return {
			operation: 'Put Block List',
			method: 'PUT',
			key,
			query: 'comp=blocklist',
			headers: { 'content-type': 'application/xml' },
			body: `<?xml version="1.0" encoding="utf-8"?><BlockList>${list}</BlockList>`,
			expected: 201,
		}
	}

	async get(key: string): Promise<{ body: ReadableStream; text(): Promise<string> } | null> {
		const response = await this.#send({ operation: 'Get Blob', method: 'GET', key, expected: 200 })
		if (response === null) return null
		const body: ReadableStream = response.body ?? new Response('').body ?? new ReadableStream()
		return { body, text: () => new Response(body).text() }
	}

	async delete(key: string): Promise<void> {
		// A missing blob is `null`: deleted already, by an earlier call or by this one's first attempt.
		await this.#send({ operation: 'Delete Blob', method: 'DELETE', key, expected: 202 })
	}

	/**
	 * The answer, or `null` for a read or a delete of a missing blob and a read of a version that is gone; any other
	 * failure throws after its repeats.
	 */
	async #send(request: BlobRequest): Promise<Response | null> {
		const url = `${this.#options.endpoint}/${this.#options.container}/${blobPath(request.key)}${request.query === undefined ? '' : `?${request.query}`}`
		for (let attempt = 1;; attempt++) {
			const answer = await this.#attempt(url, request)
			if (request.signal?.aborted === true) {
				if ('response' in answer && answer.response !== null) await drop(answer.response)
				throw new Error('Blob Storage: the read was stopped')
			}
			if (!('failure' in answer)) return answer.response
			if (!answer.again || attempt >= AZURE_BLOB_ATTEMPTS) throw answer.failure
			await Bun.sleep(attempt * (this.#options.retryBackoffMs ?? RETRY_BACKOFF_MS))
		}
	}

	async #attempt(url: string, request: BlobRequest): Promise<{ response: Response | null } | { failure: AzureBlobError; again: boolean }> {
		const token = await this.#options.tokens.token()
		const deadline = new AbortController()
		// Cleared once the headers are there: a signal that aborts later would cut a long read's body.
		const timer = setTimeout(() => deadline.abort(), this.#options.timeoutMs ?? REQUEST_TIMEOUT_MS)
		let response: Response
		try {
			response = await this.#fetch(url, {
				method: request.method,
				headers: { ...request.headers, authorization: `Bearer ${token}`, 'x-ms-version': AZURE_BLOB_VERSION, 'x-ms-date': new Date().toUTCString() },
				...(request.body === undefined ? {} : { body: request.body }),
				redirect: 'manual',
				// The caller's signal still stops the body after the deadline was cleared.
				signal: request.signal === undefined ? deadline.signal : AbortSignal.any([deadline.signal, request.signal]),
			})
		} catch {
			// The runtime's own error is dropped: it may quote the URL.
			return { failure: new AzureBlobError(request.operation, deadline.signal.aborted ? 'timeout' : 'unreachable', 0, null), again: true }
		} finally {
			clearTimeout(timer)
		}
		if (response.status === request.expected) {
			if (request.method !== 'GET') await drop(response)
			return { response }
		}
		await drop(response)
		const header = response.headers.get('x-ms-error-code') ?? ''
		if (response.status === 404 && header === 'BlobNotFound' && request.method !== 'PUT') return { response: null }
		// `If-Match` of a read: the blob was replaced.
		if (response.status === 412 && request.method === 'GET') return { response: null }
		const redirected = response.status >= 300 && response.status < 400
		const code = redirected ? 'redirect' : ERROR_CODE.test(header) ? header : 'unknown'
		const id = response.headers.get('x-ms-request-id')
		return {
			failure: new AzureBlobError(request.operation, code, response.status, id !== null && REQUEST_ID.test(id) ? id : null),
			again: RETRYABLE_STATUS.has(response.status),
		}
	}
}

/** The one request that stores a value of known length. */
const putBlob = (key: string, body: Bytes | string): BlobRequest => ({
	operation: 'Put Blob',
	method: 'PUT',
	key,
	headers: { 'x-ms-blob-type': 'BlockBlob', 'content-type': 'application/octet-stream' },
	body,
	expected: 201,
})

/** The body, dropped unread, so the connection is free again. */
async function drop(response: Response): Promise<void> {
	await response.body?.cancel().catch(() => undefined)
}

/**
 * The key as the URL's path. A segment a URL parser drops or resolves (`.`, `..`, an empty one) is refused, because
 * the request would reach another blob or another container; so are a backslash and a control character, which Blob
 * Storage takes for a separator or refuses, and any segment that ends with a dot, which Microsoft's naming rules exclude.
 */
function blobPath(key: string): string {
	const segments = key.split('/')
	const refused = segments.some((segment) => segment === '' || segment.endsWith('.'))
	// oxlint-disable-next-line no-control-regex -- the control characters are what this refuses
	if (refused || key.length > 1024 || /[\\\u0000-\u001f\u007f]/.test(key)) throw new Error('Blob Storage: the key is not one a blob can have')
	return segments.map(encodeURIComponent).join('/')
}

/** The stream in blocks of `AZURE_BLOCK_BYTES`, the last one shorter. Ending early cancels the stream. */
async function* blocksOf(stream: ReadableStream): AsyncGenerator<Bytes> {
	const reader = stream.getReader()
	let block = new Uint8Array(AZURE_BLOCK_BYTES)
	let filled = 0
	let ended = false
	try {
		for (;;) {
			const next = await reader.read()
			if (next.done) break
			const chunk: unknown = next.value
			if (!(chunk instanceof Uint8Array)) throw new TypeError('Blob Storage: a stream of bytes is written, not of another type')
			let offset = 0
			while (offset < chunk.byteLength) {
				const part = chunk.subarray(offset, offset + AZURE_BLOCK_BYTES - filled)
				block.set(part, filled)
				filled += part.byteLength
				offset += part.byteLength
				if (filled === AZURE_BLOCK_BYTES) {
					yield block
					block = new Uint8Array(AZURE_BLOCK_BYTES)
					filled = 0
				}
			}
		}
		ended = true
		if (filled > 0) yield block.slice(0, filled)
	} finally {
		if (!ended) await reader.cancel().catch(() => undefined)
	}
}
