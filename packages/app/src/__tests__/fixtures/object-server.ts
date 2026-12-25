// An object store over HTTP that answers reads as S3, Blob Storage and Cloud Storage do: the version, size and range
// headers of all three at once, 412 for a replaced version, 416 for a range that starts past the object, and a range
// that ends past it cut. A test may make it answer a range as a store that got it wrong.

import { type FileObjectStore, ObjectExistsError, ObjectTooLargeError } from '@fabrika/platform'
import { AzureBlobStore, GoogleBlobStore, S3BlobStore } from '@fabrika/platform-node'
import { type Bucket, bytesOf } from './object-ranges'

/** How the server answers a range wrong: whole with 200, another range, or the right headers over fewer or more bytes. */
export type RangeFault = 'whole' | 'other range' | 'short' | 'long'

export interface ObjectServer {
	readonly url: string
	/** Set by a test; `null` answers ranges right. */
	fault: RangeFault | null
	/** How many answers a client left before their end. */
	readonly left: () => number
	place(key: string, bytes: Uint8Array): void
	has(key: string): boolean
	stop(): Promise<void>
}

const CHUNK = 65_536

export function objectServer(bucket: string): ObjectServer {
	const objects = new Map<string, { readonly bytes: Uint8Array<ArrayBuffer>; readonly version: number }>()
	let versions = 1_000
	let left = 0
	const failure = (status: number, code: string): Response =>
		new Response(`<?xml version="1.0"?><Error><Code>${code}</Code></Error>`, { status, headers: { 'x-ms-error-code': code } })

	/** The bytes in chunks, so a client may leave between them. */
	const streamed = (bytes: Uint8Array<ArrayBuffer>): ReadableStream<Uint8Array> => {
		let sent = 0
		return new ReadableStream<Uint8Array>({
			async pull(controller) {
				await new Promise((resolve) => setTimeout(resolve, 0))
				if (sent >= bytes.byteLength) controller.close()
				else controller.enqueue(bytes.slice(sent, sent += CHUNK))
			},
			cancel() {
				left += 1
			},
		})
	}

	const handler: ObjectServer = {
		url: '',
		fault: null,
		left: () => left,
		place: (key, bytes) => void objects.set(key, { bytes: new Uint8Array(bytes), version: ++versions }),
		has: (key) => objects.has(key),
		stop: async () => {},
	}
	const answer = (request: Request): Response => {
		const key = decodeURIComponent(new URL(request.url).pathname).slice(bucket.length + 2)
		const azure = request.headers.has('x-ms-version')
		const missing = (): Response => failure(404, azure ? 'BlobNotFound' : 'NoSuchKey')
		if (request.method === 'DELETE') {
			return objects.delete(key) ? new Response(null, { status: azure ? 202 : 204 }) : missing()
		}
		const object = objects.get(key)
		if (object === undefined) return missing()
		const { bytes, version } = object
		const etag = `"v${version}"`
		const conditions = [[request.headers.get('if-match'), etag], [request.headers.get('x-goog-if-generation-match'), String(version)]]
		if (conditions.some(([asked, held]) => asked !== null && asked !== held)) return failure(412, 'ConditionNotMet')
		const headers = {
			'Content-Type': 'video/mp4',
			ETag: etag,
			'x-goog-generation': String(version),
			'x-goog-stored-content-length': String(bytes.byteLength),
		}
		const whole = (): Response => new Response(bytes, { headers })
		const [, first, last] = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get('range') ?? '') ?? []
		if (first === undefined || last === undefined || handler.fault === 'whole') return whole()
		const offset = Number(first) + (handler.fault === 'other range' ? 1 : 0)
		if (offset >= bytes.byteLength) return failure(416, 'InvalidRange')
		const end = Math.min(Number(last), bytes.byteLength - 1)
		const surplus = handler.fault === 'long' ? 1 : handler.fault === 'short' ? -1 : 0
		const part = surplus > 0 ? Uint8Array.from([...bytes.slice(offset, end + 1), 0]) : bytes.slice(offset, end + 1 + surplus)
		return new Response(streamed(part), {
			status: 206,
			headers: { ...headers, 'Content-Range': `bytes ${offset}-${end}/${bytes.byteLength}` },
		})
	}
	const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: answer })
	return Object.assign(handler, { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) })
}

const BUCKET = 'media'
const redirected = (server: ObjectServer) => async (input: string, init: RequestInit): Promise<Response> =>
	await fetch(`${server.url}${new URL(input).pathname}`, init)

/** The three HTTP stores over one server each. */
export const HTTP_STORES = {
	S3: (server) =>
		S3BlobStore.connect({
			bucket: BUCKET,
			accessKeyId: 'example-key',
			secretAccessKey: 'example-secret',
			endpoint: server.url,
			region: 'us-east-1',
			virtualHostedStyle: false,
		}),
	'Blob Storage': (server) =>
		new AzureBlobStore({
			endpoint: 'https://examplestorage.blob.core.windows.net',
			container: BUCKET,
			tokens: { token: async () => 'token' },
			fetch: redirected(server),
			retryBackoffMs: 0,
		}),
	'Cloud Storage': (server) =>
		new GoogleBlobStore({ bucket: BUCKET, tokens: { token: async () => 'token' }, fetch: redirected(server), retryBackoffMs: 0 }),
} satisfies Record<string, (server: ObjectServer) => Bucket['store']>

export type HttpStore = keyof typeof HTTP_STORES

export function httpBucket(name: HttpStore): Bucket & { readonly server: ObjectServer } {
	const server = objectServer(BUCKET)
	return {
		server,
		store: HTTP_STORES[name](server),
		place: async (key, bytes) => server.place(key, bytes),
		close: () => server.stop(),
	}
}

/** The S3 store over a stand-in, for an application: it reads over HTTP, and its writes are put in place. */
export function servedFiles(): { readonly server: ObjectServer; readonly store: FileObjectStore } {
	const { server, store } = httpBucket('S3')
	return {
		server,
		store: {
			write: async (key, body, { contentType, maxBytes }) => {
				const bytes = await bytesOf(body)
				if (server.has(key)) throw new ObjectExistsError()
				if (bytes.byteLength > maxBytes) throw new ObjectTooLargeError(maxBytes)
				server.place(key, bytes)
				return { size: bytes.byteLength, contentType }
			},
			read: (key, signal) => store.read(key, signal),
			readVersion: (key, version, signal) => store.readVersion(key, version, signal),
			readRange: (key, version, range, signal) => store.readRange(key, version, range, signal),
			delete: (key) => store.delete(key),
		},
	}
}
