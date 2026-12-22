// The Blob Storage store against a fake at the HTTP level: what it sends, what it takes for an answer, and that no error
// says what was sent. `blob-azure.live.test.ts` runs the same operations against Azurite.

import { describe, expect, test } from 'bun:test'
import {
	AZURE_BLOB_ATTEMPTS,
	AZURE_BLOB_VERSION,
	AZURE_BLOCK_BYTES,
	AzureBlobError,
	AzureBlobStore,
	parseAzureStorageConnection,
	STORAGE_TOKEN_RESOURCE,
} from '../blob-azure'
import { openBlobStore } from '../blob-store'
import { StorageConnectionError } from '../storage-connection'

const ENDPOINT = 'https://examplestorage.blob.core.windows.net'
const TOKEN = 'eyJ0eXAiOiJKV1Qi.storage.c2lnbmF0dXJl'
const CLIENT_ID = '00000000-0000-4000-8000-000000000001'

interface Sent {
	readonly url: URL
	readonly method: string
	readonly headers: Headers
	readonly body: Uint8Array
	readonly redirect: string | undefined
}

/** A store over `respond`, and every request it sent. */
function harness(respond: (request: Sent, count: number) => Response | Promise<Response>, timeoutMs?: number) {
	const sent: Sent[] = []
	const store = new AzureBlobStore({
		endpoint: ENDPOINT,
		container: 'run-logs',
		tokens: { token: () => Promise.resolve(TOKEN) },
		retryBackoffMs: 0,
		...(timeoutMs === undefined ? {} : { timeoutMs }),
		fetch: async (url, init) => {
			const request: Sent = {
				url: new URL(url),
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

const created = (): Response => new Response(null, { status: 201 })
const failure = (status: number, code?: string): Response =>
	new Response('<Error><Message>quoted input</Message></Error>', {
		status,
		headers: { 'x-ms-request-id': 'request-1', ...(code === undefined ? {} : { 'x-ms-error-code': code }) },
	})

/** A stream of `sizes` chunks, each filled with its own index, and whether it was cancelled. */
function stream(sizes: readonly number[]) {
	const state = { cancelled: false }
	let next = 0
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			const size = sizes[next]
			if (size === undefined) controller.close()
			else controller.enqueue(new Uint8Array(size).fill(next++))
		},
		cancel() {
			state.cancelled = true
		},
	})
	return { body, state }
}

async function refusal(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise
	} catch (error) {
		expect(String(error)).not.toContain(TOKEN)
		expect(String(error)).not.toContain('examplestorage')
		expect(String(error)).not.toContain('quoted input')
		return error
	}
	throw new Error('nothing was refused')
}

describe('AzureBlobStore.put', () => {
	test('a string is one Put Blob with the bearer and the version, no redirect followed', async () => {
		const { store, sent } = harness(created)
		await store.put('runs/r 1/log#1.txt', 'příliš')
		expect(sent).toHaveLength(1)
		const [request] = sent
		expect(request?.url.href).toBe(`${ENDPOINT}/run-logs/runs/r%201/log%231.txt`)
		expect(request?.method).toBe('PUT')
		expect(request?.redirect).toBe('manual')
		expect(request?.headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
		expect(request?.headers.get('x-ms-version')).toBe(AZURE_BLOB_VERSION)
		expect(request?.headers.get('x-ms-blob-type')).toBe('BlockBlob')
		expect(new TextDecoder().decode(request?.body)).toBe('příliš')
	})

	test('a buffer is one Put Blob', async () => {
		const { store, sent } = harness(created)
		await store.put('a', new Uint8Array([1, 2, 3]).buffer)
		expect(sent.map((request) => [...request.body])).toEqual([[1, 2, 3]])
	})

	test('a stream that fits one block is a Put Blob, at exactly one block too, and an empty one', async () => {
		for (const sizes of [[3, 4], [AZURE_BLOCK_BYTES], []]) {
			const { store, sent } = harness(created)
			await store.put('a', stream(sizes).body)
			expect(sent.map((request) => request.url.search)).toEqual([''])
			expect(sent[0]?.body.byteLength).toBe(sizes.reduce((sum, size) => sum + size, 0))
		}
	})

	test('a longer stream is blocks, then the list that names them in order', async () => {
		const { store, sent } = harness(created)
		await store.put('a', stream([AZURE_BLOCK_BYTES - 1, 2, AZURE_BLOCK_BYTES]).body)
		expect(sent.map((request) => request.url.searchParams.get('comp'))).toEqual(['block', 'block', 'block', 'blocklist'])
		expect(sent.slice(0, 3).map((request) => request.body.byteLength)).toEqual([AZURE_BLOCK_BYTES, AZURE_BLOCK_BYTES, 1])
		// The second chunk's two bytes lie on both sides of the first border.
		expect([sent[0]?.body.at(-1), sent[1]?.body.at(0), sent[1]?.body.at(1)]).toEqual([1, 1, 2])
		const ids = sent.slice(0, 3).map((request) => request.url.searchParams.get('blockid') ?? '')
		expect(new Set(ids).size).toBe(3)
		expect(new Set(ids.map((id) => id.length)).size).toBe(1)
		const list = new TextDecoder().decode(sent[3]?.body)
		expect(list).toContain(`<BlockList>${ids.map((id) => `<Latest>${id}</Latest>`).join('')}</BlockList>`)
	})

	test('two writes to one key share no block id', async () => {
		const { store, sent } = harness(created)
		await store.put('a', stream([AZURE_BLOCK_BYTES, 1]).body)
		await store.put('a', stream([AZURE_BLOCK_BYTES, 1]).body)
		const ids = sent.flatMap((request) => request.url.searchParams.get('blockid') ?? [])
		expect(ids).toHaveLength(4)
		expect(new Set(ids).size).toBe(4)
	})

	test('a refused block stops the write, cancels the stream and commits nothing', async () => {
		const { store, sent } = harness(() => failure(403, 'AuthorizationPermissionMismatch'))
		const source = stream([AZURE_BLOCK_BYTES, AZURE_BLOCK_BYTES, AZURE_BLOCK_BYTES])
		const error = await refusal(store.put('a', source.body))
		expect(String(error)).toBe('AzureBlobError: Blob Storage: Put Block failed: AuthorizationPermissionMismatch (403, request request-1)')
		expect(sent).toHaveLength(1)
		expect(source.state.cancelled).toBe(true)
	})

	test('a stream that fails commits nothing', async () => {
		const { store, sent } = harness(created)
		let pulls = 0
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (++pulls > 2) controller.error(new Error('the source broke'))
				else controller.enqueue(new Uint8Array(AZURE_BLOCK_BYTES))
			},
		})
		expect(String(await refusal(store.put('a', body)))).toContain('the source broke')
		expect(sent.some((request) => request.url.searchParams.get('comp') === 'blocklist')).toBe(false)
	})
})

describe('AzureBlobStore.get and delete', () => {
	test('one GET answers the body, as a stream or as text', async () => {
		const { store, sent } = harness(() => new Response('the log'))
		expect(await (await store.get('a'))?.text()).toBe('the log')
		expect(await new Response((await store.get('a'))?.body).text()).toBe('the log')
		expect(sent.map((request) => request.method)).toEqual(['GET', 'GET'])
	})

	test('a missing blob reads as null and is deleted already', async () => {
		const { store } = harness(() => failure(404, 'BlobNotFound'))
		expect(await store.get('a')).toBeNull()
		await store.delete('a')
	})

	test('a missing container is an error, and so is a 404 without a code', async () => {
		for (const code of ['ContainerNotFound', undefined]) {
			const { store } = harness(() => failure(404, code))
			expect(await refusal(store.get('a'))).toMatchObject({ status: 404, code: code ?? 'unknown' })
			expect(await refusal(store.delete('a'))).toBeInstanceOf(AzureBlobError)
		}
	})

	test('a delete takes 202', async () => {
		const { store, sent } = harness(() => new Response(null, { status: 202 }))
		await store.delete('a')
		expect(sent.map((request) => request.method)).toEqual(['DELETE'])
	})

	test('a body that takes longer than the deadline is still read whole', async () => {
		const slow = (): Response =>
			new Response(
				new ReadableStream({
					async start(controller) {
						controller.enqueue(new TextEncoder().encode('first '))
						await Bun.sleep(60)
						controller.enqueue(new TextEncoder().encode('second'))
						controller.close()
					},
				}),
			)
		const { store } = harness(slow, 20)
		expect(await (await store.get('a'))?.text()).toBe('first second')
	})
})

describe('AzureBlobStore.write', () => {
	const options = { contentType: 'image/png', maxBytes: AZURE_BLOCK_BYTES * 2 }
	const MARK = 'x-ms-meta-fabrikawrite'
	/** The properties of an object that a write marked `mark` stored. */
	const properties = (mark: string | null | undefined): Response => new Response(null, { status: 200, headers: { [MARK]: mark ?? '' } })

	test('stores a new object with its type, in one request or in blocks, only where there is none', async () => {
		for (const [sizes, last] of [[[3, 4], null], [[AZURE_BLOCK_BYTES, 1], 'blocklist']] as const) {
			const { store, sent } = harness(created)
			const size = sizes.reduce((sum: number, part) => sum + part, 0)
			expect(await store.write('files/a', stream(sizes).body, options)).toEqual({ size, contentType: 'image/png' })
			const request = sent.at(-1)
			expect(request?.url.searchParams.get('comp') ?? null).toBe(last)
			expect(request?.headers.get('if-none-match')).toBe('*')
			expect(request?.headers.get('x-ms-blob-content-type')).toBe('image/png')
			expect(sent.slice(0, -1).some((block) => block.headers.has('if-none-match'))).toBe(false)
		}
	})

	test('a key that is taken is refused, and the object there stays', async () => {
		const { store, sent } = harness(({ method }) => method === 'HEAD' ? properties('another-write') : failure(409, 'BlobAlreadyExists'))
		expect(await refusal(store.write('a', stream([3]).body, options))).toMatchObject({ name: 'ObjectExistsError' })
		expect(sent.map(({ method }) => method)).toEqual(['PUT', 'HEAD'])
		// The key is taken whatever the look at it answers: the caller would delete the other's object after another error.
		const unseen = harness(({ method }) => method === 'HEAD' ? failure(403, 'AuthorizationFailure') : failure(409, 'BlobAlreadyExists'))
		expect(await refusal(unseen.store.write('a', stream([3]).body, options))).toMatchObject({ name: 'ObjectExistsError' })
	})

	test('a write whose answer was lost knows its own object, on the repeat and after the last one', async () => {
		let mark: string | null | undefined
		const repeated = harness((request, count) => {
			if (request.method === 'HEAD') return properties(mark)
			mark = request.headers.get(MARK)
			return count === 1 ? Promise.reject(new Error('the connection broke')) : failure(409, 'BlobAlreadyExists')
		})
		expect(await repeated.store.write('a', stream([3]).body, options)).toMatchObject({ size: 3 })
		const silent = harness((request) => {
			if (request.method === 'HEAD') return properties(mark)
			mark = request.headers.get(MARK)
			return failure(503, 'ServerBusy')
		})
		expect(await silent.store.write('a', stream([3]).body, options)).toMatchObject({ size: 3 })
		// Not stored, or by another write: the first failure stands.
		const lost = harness(({ method }) => method === 'HEAD' ? failure(404, 'BlobNotFound') : failure(503, 'ServerBusy'))
		expect(await refusal(lost.store.write('a', stream([3]).body, options))).toMatchObject({ code: 'ServerBusy' })
	})

	test('a refusal is not asked about', async () => {
		const { store, sent } = harness(() => failure(403, 'AuthorizationPermissionMismatch'))
		expect(await refusal(store.write('a', stream([3]).body, options))).toMatchObject({ status: 403 })
		expect(sent).toHaveLength(1)
	})

	test('past its size it stops reading and makes no object', async () => {
		const { store, sent } = harness(created)
		const source = stream([AZURE_BLOCK_BYTES, AZURE_BLOCK_BYTES, 1, AZURE_BLOCK_BYTES, AZURE_BLOCK_BYTES, AZURE_BLOCK_BYTES])
		expect(await refusal(store.write('a', source.body, options))).toMatchObject({ name: 'ObjectTooLargeError', maxBytes: options.maxBytes })
		expect(source.state.cancelled).toBe(true)
		expect(sent.every((request) => request.url.searchParams.get('comp') === 'block')).toBe(true)
		// Exactly the most bytes are taken.
		expect(await store.write('b', stream([AZURE_BLOCK_BYTES, AZURE_BLOCK_BYTES]).body, options)).toMatchObject({ size: options.maxBytes })
	})

	test('a body that fails makes no object', async () => {
		const { store, sent } = harness(created)
		const body = new ReadableStream<Uint8Array>({ pull: (controller) => controller.error(new Error('the upload broke')) })
		expect(String(await refusal(store.write('a', body, options)))).toContain('the upload broke')
		expect(sent).toEqual([])
	})
})

describe('AzureBlobStore.read and readVersion', () => {
	const object = (): Response => new Response('the file', { headers: { etag: '"0x8D1"', 'content-length': '8', 'content-type': 'image/png' } })

	test('answer the object, its size, type and version from one request', async () => {
		const { store, sent } = harness(object)
		const read = await store.read('a')
		expect(read).toMatchObject({ size: 8, contentType: 'image/png', version: '"0x8D1"' })
		expect(await new Response(read?.body).text()).toBe('the file')
		expect((await store.readVersion('a', '"0x8D1"'))?.version).toBe('"0x8D1"')
		expect(sent.map(({ headers }) => headers.get('if-match'))).toEqual([null, '"0x8D1"'])
	})

	test('a missing object and a replaced version are null', async () => {
		expect(await harness(() => failure(404, 'BlobNotFound')).store.read('a')).toBeNull()
		expect(await harness(() => failure(412, 'ConditionNotMet')).store.readVersion('a', '"0x8D1"')).toBeNull()
	})

	test('an answer without a version or a length is an error', async () => {
		for (const header of [['etag', '"0x8D1"'], ['content-length', '8']] as const) {
			const headers = new Headers([[...header]])
			expect(String(await refusal(harness(() => new Response('the file', { headers })).store.read('a')))).toContain('no version or no length')
		}
	})

	test('a stopped read is not sent again, and says nothing of the request', async () => {
		const stop = new AbortController()
		const { store, sent } = harness(() => {
			stop.abort()
			return Promise.reject(new Error(`stopped ${ENDPOINT}`))
		})
		expect(String(await refusal(store.read('a', stop.signal)))).toContain('the read was stopped')
		expect(sent).toHaveLength(1)
	})
})

describe('a failed request', () => {
	test('is sent again on a retryable status, with the same block', async () => {
		const { store, sent } = harness((_request, count) => count === 1 ? failure(503, 'ServerBusy') : created())
		await store.put('a', stream([AZURE_BLOCK_BYTES, 1]).body)
		expect(sent).toHaveLength(4)
		expect(sent[1]?.url.href).toBe(sent[0]?.url.href)
		expect(sent[1]?.body.byteLength).toBe(AZURE_BLOCK_BYTES)
	})

	test('is given up after the attempts, and a refusal is not repeated', async () => {
		const busy = harness(() => failure(503, 'ServerBusy'))
		expect(await refusal(busy.store.put('a', 'x'))).toMatchObject({ code: 'ServerBusy', status: 503 })
		expect(busy.sent).toHaveLength(AZURE_BLOB_ATTEMPTS)
		const refused = harness(() => failure(403, 'AuthorizationFailure'))
		await refusal(refused.store.get('a'))
		expect(refused.sent).toHaveLength(1)
	})

	test('a redirect is an error, never followed', async () => {
		const { store, sent } = harness(() => new Response(null, { status: 307, headers: { location: 'https://elsewhere.example' } }))
		expect(await refusal(store.put('a', 'x'))).toMatchObject({ code: 'redirect', status: 307 })
		expect(sent).toHaveLength(1)
	})

	test('no answer is named without the runtime error', async () => {
		const { store } = harness(() => Promise.reject(new Error(`cannot reach ${ENDPOINT} with ${TOKEN}`)))
		expect(await refusal(store.get('a'))).toMatchObject({ code: 'unreachable', status: 0 })
	})
})

test.each(['', '/a', 'a/', 'a//b', '.', 'a/../../other/b', 'a./b', 'a.', 'a\\b', 'a\nb', 'x'.repeat(1025)])(
	'the key %j is refused before any request',
	async (key) => {
		const { store, sent } = harness(created)
		await refusal(store.put(key, 'x'))
		await refusal(store.get(key))
		await refusal(store.delete(key))
		expect(sent).toEqual([])
	},
)

describe('the connection', () => {
	const environment = { IDENTITY_ENDPOINT: 'http://localhost:42356/msi/token', IDENTITY_HEADER: 'identity-header-0123456789' }
	const variables = {
		LOGS_CREDENTIALS: 'managed-identity',
		LOGS_ENDPOINT: ENDPOINT,
		LOGS_BUCKET: 'run-logs',
		LOGS_CLIENT_ID: CLIENT_ID,
	}

	test('is the endpoint, the container and the identity', () => {
		expect(parseAzureStorageConnection(variables, 'LOGS', environment)).toEqual({ endpoint: ENDPOINT, container: 'run-logs', clientId: CLIENT_ID })
		expect(parseAzureStorageConnection({ ...variables, LOGS_ENDPOINT: `${ENDPOINT}/` }, 'LOGS', environment).endpoint).toBe(ENDPOINT)
	})

	test.each([
		['another host', { LOGS_ENDPOINT: 'https://examplestorage.blob.core.windows.net.evil.example' }, 'LOGS_ENDPOINT'],
		['plain http', { LOGS_ENDPOINT: 'http://examplestorage.blob.core.windows.net' }, 'LOGS_ENDPOINT'],
		['a path', { LOGS_ENDPOINT: `${ENDPOINT}/other` }, 'LOGS_ENDPOINT'],
		['no container', { LOGS_BUCKET: '' }, 'LOGS_BUCKET'],
		['a container name Azure refuses', { LOGS_BUCKET: 'run--logs' }, 'LOGS_BUCKET'],
		['no identity', { LOGS_CLIENT_ID: '' }, 'LOGS_CLIENT_ID'],
		['a key', { LOGS_SECRET_ACCESS_KEY: 'k'.repeat(40) }, 'LOGS_SECRET_ACCESS_KEY'],
		['a region', { LOGS_REGION: 'westeurope' }, 'LOGS_REGION'],
	])('refuses %s, naming the variable and no value', (_name, extra, variable) => {
		let raised: unknown
		try {
			parseAzureStorageConnection({ ...variables, ...extra }, 'LOGS', environment)
		} catch (error) {
			raised = error
		}
		expect(raised).toBeInstanceOf(StorageConnectionError)
		expect(String(raised)).toContain(variable)
		expect(String(raised)).not.toContain('k'.repeat(40))
		expect(String(raised)).not.toContain('evil')
	})

	test('refuses a container without an identity endpoint', () => {
		expect(() => parseAzureStorageConnection(variables, 'LOGS', {})).toThrow('IDENTITY_ENDPOINT')
	})

	test('openBlobStore picks Blob Storage by the credentials, S3 otherwise, and nothing without variables', () => {
		expect(openBlobStore({ ...variables, ...environment }, 'LOGS')).toBeInstanceOf(AzureBlobStore)
		const s3 = openBlobStore({ LOGS_BUCKET: 'run-logs', LOGS_ACCESS_KEY_ID: 'id', LOGS_SECRET_ACCESS_KEY: 'secret' }, 'LOGS')
		expect(s3).toBeDefined()
		expect(s3).not.toBeInstanceOf(AzureBlobStore)
		expect(openBlobStore({}, 'LOGS')).toBeUndefined()
	})

	test('openBlobStore refuses another word for the credentials, naming all it takes', () => {
		const open = () => openBlobStore({ ...variables, ...environment, LOGS_CREDENTIALS: 'managed_identity' }, 'LOGS')
		expect(open).toThrow("LOGS_CREDENTIALS is 'static', 'container', 'managed-identity' or 'workload-identity'")
	})

	test('asks the identity endpoint for a storage token of the named identity, before any request to the account', async () => {
		const asked: URL[] = []
		const endpoint = Bun.serve({
			port: 0,
			hostname: '127.0.0.1',
			fetch: (request) => {
				asked.push(new URL(request.url))
				return new Response(null, { status: 500 })
			},
		})
		try {
			const own = { IDENTITY_ENDPOINT: `http://127.0.0.1:${endpoint.port}/msi/token`, IDENTITY_HEADER: 'identity-header-0123456789' }
			const store = AzureBlobStore.open(parseAzureStorageConnection(variables, 'LOGS', own), own)
			await refusal(store.get('a'))
			expect(asked[0]?.searchParams.get('resource')).toBe(STORAGE_TOKEN_RESOURCE)
			expect(asked[0]?.searchParams.get('client_id')).toBe(CLIENT_ID)
		} finally {
			await endpoint.stop(true)
		}
	})
})
