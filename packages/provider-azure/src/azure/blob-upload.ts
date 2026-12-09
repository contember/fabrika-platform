// The Blob Storage calls the source upload makes (the Azure idea's checklist, step 5): one blob written in blocks under
// the upload URL the registry hands out (`acr.ts`, `sourceUploadUrl`), of the shape Control's source client takes
// (`SourcePartWriter` in `packages/control/src/github/source/types.ts`, structurally: a provider imports nothing of
// Control). Control cuts the repository's archive into parts and hands each here in order; the blob exists only once
// `complete` ran, which Control calls after the archive passed its verdict.
//
// - The upload URL carries a shared access signature: it is a credential that writes this one blob. It is never logged,
//   persisted or put into an error, and no request to it follows a redirect.
// - Every part but the last is `BLOB_BLOCK_BYTES`, 4 MiB: the largest block every service version takes. A signed URL's
//   requests run at the version its `sv` names, which this code does not choose, so it sends no `x-ms-version` and
//   stays inside what the oldest version allows (4 MiB a block, 64 MiB a single `Put Blob`).
// - Each block is a `Put Block` under an id derived from its index, sent with its MD5 (`Content-MD5`), so Blob Storage
//   refuses a block that changed in transit. A block answered with a retryable error is sent again, at most
//   `BLOB_BLOCK_ATTEMPTS` times: the same id with the same bytes replaces the uncommitted block.
// - `Put Block List` makes the blocks one blob. An archive that fits one part is a single `Put Blob` instead.
// - `abort` sends nothing. Uncommitted blocks are not a blob and Blob Storage drops them after a week; the URL may only
//   write, so a blob a lost completion made cannot be deleted through it. It lies in the registry's own storage under a
//   path of this one upload, which nothing builds from unless a run names it.
//
// UNVERIFIED: the operations' query parameters and headers, the statuses, the block limits and the error code header
// follow the Blob Storage REST reference; the host form of the registry's upload URL and the permissions of its
// signature come from a sample. None was checked against a subscription.

import { AzureError } from './arm'

/** The size of every part but the last: 4 MiB, a multiple of 256 KiB and the block limit of every service version. */
export const BLOB_BLOCK_BYTES = 4 * 1024 * 1024
/** The most blocks one blob commits: an archive of up to 200 GB at this block size. */
export const BLOB_MAX_BLOCKS = 50_000
/** How often a block (or the single blob, or the list) is sent when Blob Storage answers it with a retryable error. */
export const BLOB_BLOCK_ATTEMPTS = 3
/** The deadline of one request, its answer read included. */
export const BLOB_CALL_TIMEOUT_MS = 120_000
/** The host suffix of Blob Storage in the public cloud. */
export const BLOB_HOST_SUFFIX = '.blob.core.windows.net'

const ERROR_CODE = /^[A-Za-z][A-Za-z0-9_.]{0,127}$/
const REQUEST_ID = /^[A-Za-z0-9-]{1,128}$/
const RETRYABLE_STATUS: ReadonlySet<number> = new Set([408, 429, 500, 502, 503, 504])
/** A storage account's name as a host label: 3 to 24 lowercase letters and digits. */
const ACCOUNT = /^[a-z0-9]{3,24}$/

/** The wait before the first repeat of a request; each further repeat waits as much longer again. */
export const BLOB_RETRY_BACKOFF_MS = 500
/** A host suffix: a period, then a host name. */
const HOST_SUFFIX = /^(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?){2,8}$/

export interface BlobBlockWriterOptions {
	/** `BLOB_RETRY_BACKOFF_MS` by default; a test's shorter one. */
	readonly retryBackoffMs?: number
	readonly fetch?: (input: string, init: RequestInit) => Promise<Response>
	/** The deadline of one request. */
	readonly timeoutMs?: number
	/** The host suffix an upload URL must end with; `BLOB_HOST_SUFFIX` by default, a sovereign cloud's otherwise. */
	readonly hostSuffix?: string
}

/** Writes one blob in blocks, as Control's source client takes it (`SourcePartWriter`). */
export interface BlobBlockWriter {
	readonly partBytes: number
	writePart(index: number, bytes: Uint8Array, signal: AbortSignal): Promise<void>
	complete(upload: { readonly last: Uint8Array; readonly parts: number; readonly bytes: number }, signal: AbortSignal): Promise<void>
	abort(signal: AbortSignal): Promise<void>
}

/**
 * Whether `uploadUrl` is a blob's signed URL this writer sends an archive to: `https:`, a storage account's blob host
 * (`<account><suffix>`), a container and a blob in the path, a signature in the query, no credentials and no fragment.
 */
export function isBlobUploadUrl(uploadUrl: string, hostSuffix: string = BLOB_HOST_SUFFIX): boolean {
	if (!HOST_SUFFIX.test(hostSuffix)) return false
	if (!uploadUrl.startsWith('https://') || uploadUrl.includes('#') || uploadUrl.length > 4096) return false
	let url: URL
	try {
		url = new URL(uploadUrl)
	} catch {
		return false
	}
	if (url.username !== '' || url.password !== '' || url.port !== '') return false
	if (!url.hostname.endsWith(hostSuffix) || !ACCOUNT.test(url.hostname.slice(0, -hostSuffix.length))) return false
	const segments = url.pathname.split('/').slice(1)
	if (segments.length < 2 || segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return false
	// The writer adds `comp` and `blockid`; a URL that already names either is not an upload location.
	return (url.searchParams.get('sig') ?? '') !== '' && !url.searchParams.has('comp') && !url.searchParams.has('blockid')
}

/** The id of block `index`: Base64 of a fixed-width name, so every id of one blob has the same length. */
export function blobBlockId(index: number): string {
	return btoa(`block-${String(index).padStart(6, '0')}`)
}

/** The body, dropped unread: an answer's text is never used (the code is in a header), and the connection is freed. */
async function drained(response: Response): Promise<void> {
	await response.body?.cancel().catch(() => {})
}

/**
 * A writer of one blob at `uploadUrl`. Throws a plain `Error`, without the URL, when it is not a blob's signed URL. A
 * failed request is an `AzureError` with Blob Storage's error code, the status and the request id, never the URL.
 */
export function blobBlockWriter(uploadUrl: string, options: BlobBlockWriterOptions = {}): BlobBlockWriter {
	// A suffix without its leading period would take `evilblob.core.windows.net` for the account `evil`.
	if (options.hostSuffix !== undefined && !HOST_SUFFIX.test(options.hostSuffix)) {
		throw new Error('Blob Storage: the host suffix is not a period and a host name')
	}
	if (!isBlobUploadUrl(uploadUrl, options.hostSuffix)) throw new Error('Blob Storage: the upload URL is not a signed blob URL')
	const send = options.fetch ?? ((input: string, init: RequestInit) => fetch(input, init))
	let written = 0
	let completeCalled = false

	/** One `PUT` under one deadline; answers nothing on `201`, throws an `AzureError` otherwise. */
	const put = async (
		operation: string,
		query: string,
		headers: Readonly<Record<string, string>>,
		body: Uint8Array<ArrayBuffer> | string,
		signal: AbortSignal,
	): Promise<void> => {
		const fail = (code: string, status: number, requestId: string | null, again: boolean): AzureError =>
			new AzureError(operation, code, status, requestId, again)
		if (signal.aborted) throw fail('aborted', 0, null, false)
		const deadline = AbortSignal.timeout(options.timeoutMs ?? BLOB_CALL_TIMEOUT_MS)
		let response: Response
		try {
			response = await send(query === '' ? uploadUrl : `${uploadUrl}&${query}`, {
				method: 'PUT',
				headers,
				body,
				redirect: 'manual',
				signal: AbortSignal.any([signal, deadline]),
			})
		} catch {
			if (signal.aborted) throw fail('aborted', 0, null, false)
			throw deadline.aborted ? fail('timeout', 0, null, true) : fail('unreachable', 0, null, true)
		}
		const id = response.headers.get('x-ms-request-id')
		const requestId = id !== null && REQUEST_ID.test(id) ? id : null
		await drained(response)
		if (response.status >= 300 && response.status < 400) throw fail('redirect', response.status, requestId, false)
		if (response.status === 201) return
		const code = response.headers.get('x-ms-error-code') ?? ''
		// A success of another status is not what the reference documents: refused, not guessed.
		if (response.ok) throw fail('invalid_answer', response.status, requestId, false)
		throw fail(ERROR_CODE.test(code) ? code : 'unknown', response.status, requestId, RETRYABLE_STATUS.has(response.status))
	}

	/** Waits `ms`, or fails as `aborted` once `signal` aborts. */
	const backoff = (ms: number, signal: AbortSignal, operation: string): Promise<void> =>
		new Promise((resolve, reject) => {
			const aborted = (): void => {
				clearTimeout(timer)
				reject(new AzureError(operation, 'aborted', 0, null, false))
			}
			const timer = setTimeout(() => {
				signal.removeEventListener('abort', aborted)
				resolve()
			}, ms)
			if (signal.aborted) aborted()
			else signal.addEventListener('abort', aborted, { once: true })
		})

	/** `put`, sent again while Blob Storage answers a retryable error: each of these requests is idempotent. */
	const repeated = async (
		operation: string,
		query: string,
		headers: Readonly<Record<string, string>>,
		body: Uint8Array<ArrayBuffer> | string,
		signal: AbortSignal,
	): Promise<void> => {
		let attempt = 1
		for (;;) {
			try {
				await put(operation, query, headers, body, signal)
				return
			} catch (error) {
				if (!(error instanceof AzureError) || !error.retryable || attempt >= BLOB_BLOCK_ATTEMPTS) throw error
				// A throttling account refuses an immediate repeat too: wait, longer each time, under the caller's signal.
				await backoff(attempt * (options.retryBackoffMs ?? BLOB_RETRY_BACKOFF_MS), signal, operation)
				attempt += 1
			}
		}
	}

	/** The bytes as a body of their own buffer, and their MD5 as `Content-MD5` takes it. */
	const block = (bytes: Uint8Array): { readonly body: Uint8Array<ArrayBuffer>; readonly md5: string } => {
		const body = new Uint8Array(bytes)
		return { body, md5: new Bun.CryptoHasher('md5').update(body).digest('base64') }
	}

	const putBlock = async (index: number, bytes: Uint8Array, signal: AbortSignal): Promise<void> => {
		const { body, md5 } = block(bytes)
		const query = `comp=block&blockid=${encodeURIComponent(blobBlockId(index))}`
		await repeated('Blob.PutBlock', query, { 'content-md5': md5, 'content-type': 'application/octet-stream' }, body, signal)
	}

	return {
		partBytes: BLOB_BLOCK_BYTES,
		async writePart(index, bytes, signal) {
			if (completeCalled || index !== written || bytes.byteLength !== BLOB_BLOCK_BYTES || index + 1 >= BLOB_MAX_BLOCKS) {
				throw new Error('Blob Storage: a part out of turn, of another size, or past the most blocks')
			}
			await putBlock(index, bytes, signal)
			written += 1
		},
		async complete(upload, signal) {
			if (completeCalled || upload.parts !== written + 1 || upload.bytes !== written * BLOB_BLOCK_BYTES + upload.last.byteLength) {
				throw new Error('Blob Storage: complete with counts that disagree with the parts written')
			}
			if (upload.last.byteLength > BLOB_BLOCK_BYTES || (written > 0 && upload.last.byteLength === 0)) {
				throw new Error('Blob Storage: a last part of another size')
			}
			// Marked only once it succeeded: every request below leaves the same blob when sent again, so a `complete` that
			// failed may be called again with the same upload.
			if (written === 0) {
				// The whole archive in one request: no block, no list.
				const { body, md5 } = block(upload.last)
				const headers = { 'x-ms-blob-type': 'BlockBlob', 'content-md5': md5, 'content-type': 'application/gzip' }
				await repeated('Blob.PutBlob', '', headers, body, signal)
				completeCalled = true
				return
			}
			await putBlock(written, upload.last, signal)
			const ids = Array.from({ length: written + 1 }, (_, index) => `<Latest>${blobBlockId(index)}</Latest>`).join('')
			const list = `<?xml version="1.0" encoding="utf-8"?><BlockList>${ids}</BlockList>`
			// The same list committed twice leaves the same blob, so a retryable answer is sent again.
			const headers = { 'content-type': 'application/xml', 'x-ms-blob-content-type': 'application/gzip' }
			await repeated('Blob.PutBlockList', 'comp=blocklist', headers, list, signal)
			completeCalled = true
		},
		abort() {
			return Promise.resolve()
		},
	}
}
