// The Cloud Storage calls of the source upload (the Google Cloud idea's checklist, step 6): one object written in chunks
// through a resumable upload session, of the shape Control's source client takes (`SourcePartWriter` in
// `packages/control/src/github/source/types.ts`, structurally: a provider imports nothing of Control). Control cuts the
// repository's archive into parts and hands each here in order; the object exists only once `complete` ran, which
// Control calls after the archive passed its verdict.
//
// - The session is opened with the bearer. Its URL then writes the object without one, so it is a credential: never
//   logged, persisted or put into an error, checked against this bucket's upload address before anything goes to it, and
//   no request to it carries the bearer or follows a redirect.
// - A part is a chunk without the total size (`bytes X-Y/*`), which cannot finish the object; the last names the total.
// - Cloud Storage may keep less of a chunk than was sent: each `308` says how much it holds, and the rest is sent again
//   from there. After an error whose outcome is unknown the session is asked first (`bytes */*`), so a lost answer to the
//   last chunk is read as the object it made.
// - The finished object must have the archive's size and MD5; an answer without the MD5 (Google leaves it out of some
//   answers for an object under a customer's key) is followed by a read of the object's metadata. Its generation is what
//   a build is pinned to.
// - An object's name is one attempt's own (`gcpSourceObject` carries the build token): `abort` deletes whatever the name
//   holds, so two writers must never share one.
//
// UNVERIFIED: the session's protocol (the statuses, `Range`, `499` to a cancellation), the form of its URL and the
// object's fields follow Google's published references; none was checked against a bucket.

import { z } from 'zod'
import { BUCKET } from './forms'
import {
	callBound,
	type GoogleAnswer,
	googleAnswer,
	googleClient,
	type GoogleClientOptions,
	GoogleError,
	isNotFound,
	isObjectName,
	MAX_RETRY_WAIT_MS,
	readAnswer,
	refusal,
	sendOnce,
} from './rest'

/** The size of every part but the last: 8 MiB, what Google recommends at least; a chunk is a multiple of 256 KiB. */
export const STORAGE_PART_BYTES = 8 * 1024 * 1024
/** How many requests in a row may fail or store nothing before the upload does. */
export const STORAGE_ATTEMPTS = 3
/** The wait after the first of them; each further one waits as much longer again. */
export const STORAGE_RETRY_BACKOFF_MS = 500
/** The deadline of one request to the session, its answer read included. */
export const STORAGE_UPLOAD_TIMEOUT_MS = 120_000

/** An application's or environment's id as it stands in an object's name. */
const NAME_PART = /^[a-z0-9][a-z0-9-]{0,62}$/
/** A build token: a lowercase UUID. */
const TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** What the session holds so far: `bytes=0-<last byte>`. */
const STORED_RANGE = /^bytes=0-(\d{1,15})$/
const UPLOAD_ORIGIN = 'https://storage.googleapis.com'

/**
 * The name of one run's source archive: under the application environment's own prefix, with the run's build token, so
 * no two attempts share a name.
 */
export function gcpSourceObject(appId: string, env: string, buildToken: string): string {
	return archiveObject('sources', appId, env, buildToken)
}

/** The name of one proxy build's archive: the namespace's, under a prefix no application's archive has. */
export function gcpProxySourceObject(namespaceId: string, env: string, buildToken: string): string {
	return archiveObject('proxies', namespaceId, env, buildToken)
}

/** The name of the archive one build of the platform's own images reads, under a prefix of theirs alone. */
export function gcpPlatformSourceObject(image: 'services' | 'proxy', commitSha: string, buildToken: string): string {
	return archiveObject('platform', image, commitSha, buildToken)
}

function archiveObject(prefix: string, id: string, env: string, buildToken: string): string {
	if (!NAME_PART.test(id) || !NAME_PART.test(env) || !TOKEN.test(buildToken)) {
		throw new Error('Cloud Storage: the source object is not one this provider names')
	}
	return `${prefix}/${id}/${env}/${buildToken}.tar.gz`
}

/** One version of one object: what a build's `storageSource` takes. */
export interface StoredObject {
	readonly bucket: string
	readonly name: string
	readonly generation: string
}

/** Writes one object in parts, as Control's source client takes it (`SourcePartWriter`). */
export interface StoragePartWriter {
	readonly partBytes: number
	writePart(index: number, bytes: Uint8Array, signal: AbortSignal): Promise<void>
	complete(upload: { readonly last: Uint8Array; readonly parts: number; readonly bytes: number }, signal: AbortSignal): Promise<void>
	abort(signal: AbortSignal): Promise<void>
	/** The object `complete` made; `null` until it succeeded. */
	stored(): StoredObject | null
}

export interface StoragePartWriterOptions extends GoogleClientOptions {
	/** The deadline of one request to the session; `STORAGE_UPLOAD_TIMEOUT_MS` by default. */
	readonly uploadTimeoutMs?: number
	/** `STORAGE_RETRY_BACKOFF_MS` by default; a test's shorter one. */
	readonly retryBackoffMs?: number
}

const objectSchema = z.object({
	bucket: z.string(),
	name: z.string(),
	generation: z.string().regex(/^[1-9]\d{0,18}$/),
	size: z.string().regex(/^\d{1,15}$/),
	md5Hash: z.string().optional(),
})
const digestSchema = z.object({ md5Hash: z.string() })

/** Whether `location` is an upload session of `bucket`: the one address a session's URL is taken at. */
function isSessionUrl(location: string, bucket: string): boolean {
	if (!location.startsWith(`${UPLOAD_ORIGIN}/`) || location.includes('#') || location.length > 8192) return false
	let url: URL
	try {
		url = new URL(location)
	} catch {
		return false
	}
	return url.origin === UPLOAD_ORIGIN && url.pathname === `/upload/storage/v1/b/${bucket}/o` && (url.searchParams.get('upload_id') ?? '') !== ''
}

/** Waits `ms`, or fails as `aborted` once `signal` aborts. */
function pause(ms: number, signal: AbortSignal, operation: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const stop = (): void => {
			clearTimeout(timer)
			reject(new GoogleError(operation, 'aborted', 0, false))
		}
		const timer = setTimeout(() => {
			signal.removeEventListener('abort', stop)
			resolve()
		}, ms)
		if (signal.aborted) stop()
		else signal.addEventListener('abort', stop, { once: true })
	})
}

/**
 * The object `name` of `bucket`, written in parts. The writer refuses calls out of the order Control makes them: a part
 * out of turn or of another size, `complete` with counts that disagree with the parts written, a second `complete`. A
 * part that failed ends the upload: only `abort` follows it.
 */
export function storagePartWriter(options: StoragePartWriterOptions, bucket: string, name: string): StoragePartWriter {
	if (!BUCKET.test(bucket) || !isObjectName(name)) throw new Error('Cloud Storage: the bucket or the object is not one this provider names')
	const digest = new Bun.CryptoHasher('md5')
	let session: string | null = null
	let written = 0
	let ended = false
	// Whether the last chunk was sent, or an answer reported the object: only then may it exist, and `abort` deletes it.
	let objectMayExist = false
	let object: StoredObject | null = null

	/** One request to the session: without the bearer, which its URL stands in for. */
	const toSession = (
		operation: string,
		url: string,
		init: { readonly method: 'PUT' | 'DELETE'; readonly headers?: Readonly<Record<string, string>>; readonly body: Uint8Array<ArrayBuffer> | '' },
		signal: AbortSignal,
	): Promise<GoogleAnswer> => {
		if (signal.aborted) return Promise.reject(new GoogleError(operation, 'aborted', 0, false))
		return sendOnce(options, url, init, callBound(operation, options.uploadTimeoutMs ?? STORAGE_UPLOAD_TIMEOUT_MS, signal))
	}

	/** Waits before the next request, or throws `error` when it cannot be repeated or `failures` are enough. */
	const repeatable = async (error: unknown, failures: number, signal: AbortSignal): Promise<void> => {
		if (!(error instanceof GoogleError) || !error.retryable || failures >= STORAGE_ATTEMPTS) throw error
		const asked = Math.min(error.retryAfterMs ?? 0, MAX_RETRY_WAIT_MS)
		await pause(Math.max(asked, failures * (options.retryBackoffMs ?? STORAGE_RETRY_BACKOFF_MS)), signal, error.operation)
	}

	/** Opens the session. A session whose answer was lost holds nothing and expires by itself, so this is sent again. */
	const start = async (signal: AbortSignal): Promise<string> => {
		const operation = 'CloudStorage.StartUpload'
		for (let failures = 1;; failures += 1) {
			try {
				const answer = await googleAnswer(options, operation, {
					method: 'POST',
					service: 'cloudStorageUpload',
					path: ['b', bucket, 'o'],
					query: [['uploadType', 'resumable'], ['name', name]],
					body: { contentType: 'application/gzip' },
				}, signal)
				const location = answer.headers.get('location') ?? ''
				if (!isSessionUrl(location, bucket)) throw new GoogleError(operation, 'invalid_answer', answer.status, false, 'location')
				return location
			} catch (error) {
				await repeatable(error, failures, signal)
			}
		}
	}

	/**
	 * Stores `bytes`, which start at the parts written so far; `total` is the archive's size with its last chunk, else
	 * `null`. Answers the finished object's answer for the last chunk, `null` for any other.
	 */
	const store = async (bytes: Uint8Array, total: number | null, signal: AbortSignal): Promise<GoogleAnswer | null> => {
		const operation = 'CloudStorage.UploadChunk'
		const url = session ??= await start(signal)
		// A copy over its own buffer, as a request's body takes it.
		const body = new Uint8Array(bytes)
		const begin = written * STORAGE_PART_BYTES
		let kept = 0
		let ask = false
		let failures = 0
		for (;;) {
			try {
				const range = ask ? '*' : `${begin + kept}-${begin + body.byteLength - 1}`
				const answer = await toSession(operation, url, {
					method: 'PUT',
					headers: { 'content-range': `bytes ${range}/${total ?? '*'}` },
					body: ask ? '' : body.subarray(kept),
				}, signal)
				if (answer.status === 308) {
					const invalid = new GoogleError(operation, 'invalid_answer', answer.status, false, 'range')
					const header = answer.headers.get('range')
					const last = header === null ? -1 : Number(STORED_RANGE.exec(header)?.[1] ?? Number.NaN)
					const now = last + 1 - begin
					// Less than the session said before, or more than was sent, is not this upload.
					if (!(now >= kept && now <= body.byteLength)) throw invalid
					const progress = now > kept
					kept = now
					if (total === null && kept === body.byteLength) return null
					const nothingNew = !progress && !(ask && kept < body.byteLength)
					// Every byte stored but no object yet: the session is asked for it, with the total that finishes it.
					ask = kept === body.byteLength
					failures = progress ? 0 : failures
					if (nothingNew) throw new GoogleError(operation, 'incomplete', answer.status, true)
					continue
				}
				if (answer.status !== 200 && answer.status !== 201) throw refusal(operation, answer)
				// An object from a chunk that named no total is not one this upload finished.
				if (total === null) {
					objectMayExist = true
					throw new GoogleError(operation, 'invalid_answer', answer.status, false, 'finished early')
				}
				return answer
			} catch (error) {
				failures += 1
				await repeatable(error, failures, signal)
				// What was stored is not known: ask before sending again.
				ask = true
			}
		}
	}

	/** The MD5 in the metadata of the object's `generation`; metadata without one is `invalid_answer`. */
	const readDigest = async (generation: string, signal: AbortSignal): Promise<string> => {
		const request = { method: 'GET', service: 'cloudStorage', path: ['b', bucket, 'o'], objectName: name, query: [['generation', generation]] } as const
		for (let failures = 1;; failures += 1) {
			try {
				return (await googleClient(options).call('CloudStorage.GetObject', request, digestSchema, signal)).md5Hash
			} catch (error) {
				await repeatable(error, failures, signal)
			}
		}
	}

	return {
		partBytes: STORAGE_PART_BYTES,

		async writePart(index, bytes, signal) {
			if (ended || index !== written || bytes.byteLength !== STORAGE_PART_BYTES) throw new Error('Cloud Storage: a part out of turn or of another size')
			ended = true
			await store(bytes, null, signal)
			digest.update(bytes)
			written += 1
			ended = false
		},

		async complete(upload, signal) {
			const { last, parts, bytes } = upload
			if (ended || parts !== written + 1 || bytes !== written * STORAGE_PART_BYTES + last.byteLength) {
				throw new Error('Cloud Storage: complete with counts that disagree with the parts written')
			}
			// A gzip stream is never empty, so an archive always has a last part.
			if (last.byteLength === 0 || last.byteLength > STORAGE_PART_BYTES) throw new Error('Cloud Storage: a last part of another size')
			ended = true
			session ??= await start(signal)
			objectMayExist = true
			const operation = 'CloudStorage.UploadChunk'
			const answer = await store(last, bytes, signal)
			if (answer === null) throw new GoogleError(operation, 'invalid_answer', 0, false, 'object')
			const made = readAnswer(operation, answer, objectSchema)
			const md5 = digest.update(last).digest('base64')
			const differs = made.bucket !== bucket
				? 'bucket'
				: made.name !== name
				? 'name'
				: Number(made.size) !== bytes
				? 'size'
				: (made.md5Hash ?? await readDigest(made.generation, signal)) !== md5
				? 'md5Hash'
				: undefined
			if (differs !== undefined) throw new GoogleError(operation, 'invalid_answer', answer.status, false, differs)
			object = { bucket, name, generation: made.generation }
		},

		async abort(signal) {
			// The session first: a last chunk still on its way may make the object after a delete.
			let failed: unknown
			if (session !== null) {
				const operation = 'CloudStorage.CancelUpload'
				try {
					const answer = await toSession(operation, session, { method: 'DELETE', body: '' }, signal)
					// Google answers a cancellation with `499`. Another 4xx is a session that is finished or gone, unless it asks for
					// a repeat (a timeout, a rate limit): then nothing was cancelled.
					const refused = refusal(operation, answer)
					const cancelled = answer.status >= 200 && answer.status < 500 && refused.code !== 'redirect' && !refused.retryable
					if (!cancelled) failed = refused
				} catch (error) {
					failed = error
				}
			}
			if (objectMayExist) {
				const request = { method: 'DELETE', service: 'cloudStorage', path: ['b', bucket, 'o'], objectName: name } as const
				try {
					await googleClient(options).call('CloudStorage.DeleteObject', request, z.object({}), signal)
				} catch (error) {
					if (!isNotFound(error)) throw error
				}
			}
			if (failed !== undefined) throw failed
		},

		stored: () => object,
	}
}
