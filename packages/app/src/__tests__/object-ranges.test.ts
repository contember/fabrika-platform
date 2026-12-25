// Byte ranges over every object store a Bun runtime opens: memory, and S3, Blob Storage and Cloud Storage over a stand-in
// HTTP server, and over a real one where `real-stores.ts` finds it. R2 has the same suites in `cloudflare-runtime.test.ts`.

import type { FileObjectStore } from '@fabrika/platform'
import { MemoryFileObjects } from '@fabrika/platform/testing'
import { describe, expect, test } from 'bun:test'
import { r2FileObjectStore } from '../cloudflare/r2-files'
import { type Bucket, bytesOf, describeObjectRanges, pattern, writingBucket } from './fixtures/object-ranges'
import { httpBucket, type HttpStore } from './fixtures/object-server'
import { describeRangeAnswers, rangeWorld } from './fixtures/range-answers'
import { REAL_STORES } from './fixtures/real-stores'

const HTTP: readonly HttpStore[] = ['S3', 'Blob Storage', 'Cloud Storage']
const stores: { readonly label: string; readonly open: () => Promise<Bucket> }[] = [
	{ label: 'memory', open: async () => writingBucket(new MemoryFileObjects()) },
	...HTTP.map((name) => ({ label: `${name}, a stand-in`, open: async () => httpBucket(name) })),
	...REAL_STORES.map(({ label, open }) => ({
		label,
		open: async () => {
			const { store, close } = await open()
			return writingBucket(store, close)
		},
	})),
]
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

test('a whole file of a ranges kind that stops short breaks the download too', async () => {
	const memory = new MemoryFileObjects()
	const cut: FileObjectStore = {
		write: (key, body, options) => memory.write(key, body, options),
		read: async (key) => {
			const object = await memory.read(key)
			await object?.body.cancel()
			return object === null ? null : { ...object, body: new Blob([pattern(100)]).stream() }
		},
		readVersion: (key, version) => memory.readVersion(key, version),
		readRange: (key, version, range, signal) => memory.readRange(key, version, range, signal),
		delete: (key) => memory.delete(key),
	}
	const file = await (await rangeWorld(writingBucket(cut))).file(pattern(1200))
	const requests: readonly Readonly<Record<string, string>>[] = [{}, { Range: 'bytes=0-9', 'If-Range': '"an older one"' }]
	for (const method of ['GET', 'POST']) {
		for (const headers of requests) {
			const answer = await file.ask(headers, method)
			expect([answer.status, answer.headers.get('Content-Length')]).toEqual([200, '1200'])
			await expect(bytesOf(answer.body ?? new Blob([]).stream())).rejects.toThrow('another byte')
		}
	}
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
