// Byte ranges over every object store a Bun runtime opens: memory, and S3, Blob Storage and Cloud Storage over a stand-in
// HTTP server. With FABRIKA_TEST_S3_* or FABRIKA_TEST_AZURITE_* set (how: `platform-node/src/__tests__/helpers/s3.ts` and
// the head of `blob-azure.live.test.ts` there), the same suites run over a real one. R2 has them in
// `cloudflare-runtime.test.ts`.

import { AzureBlobStore, S3BlobStore, STORAGE_TOKEN_RESOURCE } from '@fabrika/platform-node'
import { MemoryFileObjects } from '@fabrika/platform/testing'
import { describe, expect, test } from 'bun:test'
import { r2FileObjectStore } from '../cloudflare/r2-files'
import { type Bucket, bytesOf, describeObjectRanges, pattern, writingBucket } from './fixtures/object-ranges'
import { httpBucket, type HttpStore } from './fixtures/object-server'
import { describeRangeAnswers, rangeWorld } from './fixtures/range-answers'

const HTTP: readonly HttpStore[] = ['S3', 'Blob Storage', 'Cloud Storage']
const variable = (name: string): string => process.env[name] ?? ''

/** Azurite takes a token it can read and does not check; valid from an hour ago, for a container whose clock is behind. */
async function azuriteBucket(): Promise<Bucket> {
	const part = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url')
	const now = Math.floor(Date.now() / 1000)
	const tenant = '00000000-0000-4000-8000-000000000001'
	const claims = { aud: STORAGE_TOKEN_RESOURCE, iss: `https://sts.windows.net/${tenant}/`, iat: now - 3600, nbf: now - 3600, exp: now + 3600 }
	const token = `${part({ alg: 'RS256', typ: 'JWT' })}.${part(claims)}.${part({ signature: 'unchecked' })}`
	const ca = await Bun.file(variable('FABRIKA_TEST_AZURITE_CA')).text()
	const send = async (input: string, init: RequestInit): Promise<Response> => await fetch(input, { ...init, tls: { ca } })
	const endpoint = variable('FABRIKA_TEST_AZURITE_URL')
	const container = `ranges-${crypto.randomUUID()}`
	const created = await send(`${endpoint}/${container}?restype=container`, {
		method: 'PUT',
		headers: { authorization: `Bearer ${token}`, 'x-ms-version': '2023-11-03' },
		redirect: 'manual',
	})
	if (created.status !== 201) throw new Error(`Azurite answered ${created.status} to a new container`)
	return writingBucket(new AzureBlobStore({ endpoint, container, tokens: { token: async () => token }, fetch: send, retryBackoffMs: 0 }))
}

const stores: { readonly label: string; readonly open: () => Promise<Bucket> }[] = [
	{ label: 'memory', open: async () => writingBucket(new MemoryFileObjects()) },
	...HTTP.map((name) => ({ label: `${name}, a stand-in`, open: async () => httpBucket(name) })),
]
if (variable('FABRIKA_TEST_S3_BUCKET') !== '') {
	stores.push({
		label: 'S3, a real bucket',
		open: async () =>
			writingBucket(S3BlobStore.connect({
				bucket: variable('FABRIKA_TEST_S3_BUCKET'),
				accessKeyId: variable('FABRIKA_TEST_S3_ACCESS_KEY_ID'),
				secretAccessKey: variable('FABRIKA_TEST_S3_SECRET_ACCESS_KEY'),
				endpoint: variable('FABRIKA_TEST_S3_ENDPOINT'),
				region: process.env['FABRIKA_TEST_S3_REGION'] ?? 'us-east-1',
				virtualHostedStyle: false,
			})),
	})
}
if (variable('FABRIKA_TEST_AZURITE_URL') !== '') {
	stores.push({ label: 'Blob Storage, Azurite', open: azuriteBucket })
}

for (const { label, open } of stores) {
	describeObjectRanges(label, open)
	describeRangeAnswers(label, open)
}

describe.each(HTTP)('%s answering a range wrong', (name) => {
	async function wrong<T>(work: (bucket: ReturnType<typeof httpBucket>) => Promise<T>): Promise<T> {
		const bucket = httpBucket(name)
		try {
			return await work(bucket)
		} finally {
			await bucket.close?.()
		}
	}

	test.each(['whole', 'other range'] as const)('%s: refused before a byte is read', async (fault) => {
		await wrong(async (bucket) => {
			await bucket.place('a', pattern(1200))
			bucket.server.fault = fault
			await expect(bucket.store.readRange('a', null, { offset: 10, length: 20 })).rejects.toMatchObject({ name: 'ObjectRangeError' })
			const file = await (await rangeWorld(bucket)).file(pattern(1200))
			await expect(file.ask({ Range: 'bytes=10-29' })).rejects.toMatchObject({ name: 'ServerFault', reason: 'file_object_mismatch' })
		})
	})

	test.each(['short', 'long'] as const)('the right headers over a %s body: the download breaks, and never ends as if whole', async (fault) => {
		await wrong(async (bucket) => {
			const file = await (await rangeWorld(bucket)).file(pattern(200_000))
			bucket.server.fault = fault
			const answer = await file.ask({ Range: 'bytes=10-150009' })
			expect([answer.status, answer.headers.get('Content-Length')]).toEqual([206, '150000'])
			await expect(bytesOf(answer.body ?? new Blob([]).stream())).rejects.toThrow('another byte')
		})
	})

	test('a client that leaves in the middle of a range ends the read of the store', async () => {
		await wrong(async (bucket) => {
			const file = await (await rangeWorld(bucket)).file(pattern(4_000_000))
			const answer = await file.ask({ Range: 'bytes=10-' })
			const reader = answer.body?.getReader()
			await reader?.read()
			await reader?.cancel()
			for (let waited = 0; bucket.server.left() === 0 && waited < 200; waited++) await Bun.sleep(10)
			expect(bucket.server.left()).toBe(1)
		})
	})
})

describe('R2 answering a range wrong', () => {
	const held = { size: 26, etag: 'e1', httpMetadata: { contentType: 'video/mp4' } }
	/** A bucket holding 26 bytes under every key; `get` answers what the test says. */
	function store(get: () => unknown, head: unknown = held) {
		const files = r2FileObjectStore({ head: async () => head, get: async () => get(), put: async () => null, delete: async () => undefined })
		if (files === undefined) throw new Error('the binding is not a bucket')
		return files
	}

	test('as many bytes from another place are refused, and their read ends', async () => {
		let cancelled = 0
		const body = () => new ReadableStream<Uint8Array>({ cancel: () => void cancelled++ })
		const other = store(() => ({ ...held, range: { offset: 1, length: 3 }, body: body() }))
		await expect(other.readRange('a', null, { offset: 2, length: 3 })).rejects.toMatchObject({ name: 'ObjectRangeError' })
		expect(cancelled).toBe(1)
		const asked = store(() => ({ ...held, range: { offset: 2, length: 3 }, body: body() }))
		expect(await asked.readRange('a', null, { offset: 2, length: 3 })).toMatchObject({ size: 26, version: 'e1' })
	})

	test('an error is a range past the end only when the object is that short', async () => {
		const fails = (head: unknown = held) =>
			store(() => {
				throw new Error('get: Unspecified error (0)')
			}, head)
		await expect(fails().readRange('a', 'e1', { offset: 26, length: 1 })).rejects.toMatchObject({ name: 'ObjectRangeError' })
		await expect(fails().readRange('a', null, { offset: 25, length: 1 })).rejects.toThrow('Unspecified error')
		expect(await fails().readRange('a', 'e0', { offset: 26, length: 1 })).toBeNull()
		expect(await fails(null).readRange('a', null, { offset: 26, length: 1 })).toBeNull()
	})
})
