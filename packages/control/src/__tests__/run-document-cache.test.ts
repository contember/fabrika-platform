import { sha256Hex } from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { createControlRepositories } from '../db'
import { dataCenterDocuments, layeredDocuments, MemoryDocuments } from '../run-document-cache'
import { createHarness } from './helpers/harness'

const TEXT = '{"a":1}'
const HEX = sha256Hex(TEXT)

/** The data center's cache: what it holds by address, and a switch that fails it. */
class FakeCache {
	readonly entries = new Map<string, Response>()
	failing = false

	match(request: RequestInfo | URL): Promise<Response | undefined> {
		if (this.failing) return Promise.reject(new Error('cache down'))
		return Promise.resolve(this.entries.get(String(request))?.clone())
	}

	put(request: RequestInfo | URL, response: Response): Promise<void> {
		if (this.failing) return Promise.reject(new Error('cache down'))
		this.entries.set(String(request), response)
		return Promise.resolve()
	}
}

function dataCenter(cache: FakeCache, secret = 'secret') {
	const pending: Promise<unknown>[] = []
	return {
		documents: dataCenterDocuments(() => Promise.resolve(cache), secret, (promise) => void pending.push(promise)),
		settled: () => Promise.all(pending),
	}
}

/** An object store that counts its reads. */
function countedObjects() {
	const objects = new Map<string, string>()
	const reads: string[] = []
	return {
		objects,
		reads,
		put: (key: string, value: string | ArrayBuffer | ReadableStream) => Promise.resolve(void objects.set(key, String(value))),
		get: (key: string) => {
			reads.push(key)
			const text = objects.get(key)
			return Promise.resolve(text === undefined ? null : { body: new Blob([text]).stream(), text: () => Promise.resolve(text) })
		},
		delete: (key: string) => Promise.resolve(void objects.delete(key)),
	}
}

describe('the cache of run documents', () => {
	test('a document is read from its object once, and a wrong copy counts as none', async () => {
		const store = countedObjects()
		const cache = new MemoryDocuments(1_000)
		const { runs } = createControlRepositories(createHarness().d1, { runDocuments: store, runDocumentCache: cache })
		store.objects.set(`access/${HEX}.json`, TEXT)
		expect(await runs.document(`sha256:${HEX}`)).toBe(TEXT)
		expect(await runs.document(`sha256:${HEX}`)).toBe(TEXT)
		expect(store.reads).toHaveLength(1)

		const other = '{"b":2}'
		store.objects.set(`access/${sha256Hex(other)}.json`, other)
		await cache.put(sha256Hex(other), 'something else')
		expect(await runs.document(`sha256:${sha256Hex(other)}`)).toBe(other)
		expect(await cache.get(sha256Hex(other))).toBe(other)
	})

	test('an object that does not match its digest is refused and never kept', async () => {
		const store = countedObjects()
		const cache = new MemoryDocuments(1_000)
		const { runs } = createControlRepositories(createHarness().d1, { runDocuments: store, runDocumentCache: cache })
		store.objects.set(`access/${HEX}.json`, 'changed')
		await expect(runs.document(`sha256:${HEX}`)).rejects.toThrow('does not match its digest')
		expect(await cache.get(HEX)).toBeNull()
	})

	test('memory keeps what was read last, within its size', async () => {
		const memory = new MemoryDocuments(10)
		await memory.put('a', '12345')
		await memory.put('b', '12345')
		await memory.get('a')
		await memory.put('c', '1')
		// Put again, a document counts once.
		await memory.put('c', '1')
		await memory.put('a', '12345')
		expect([await memory.get('a'), await memory.get('b'), await memory.get('c')]).toEqual(['12345', null, '1'])
		await memory.put('d', '12345678901')
		expect([await memory.get('a'), await memory.get('d')]).toEqual(['12345', null])
	})

	test("the data center's copy serves another isolate, at an address that does not name the digest", async () => {
		const cache = new FakeCache()
		const first = dataCenter(cache)
		await layeredDocuments(new MemoryDocuments(1_000), first.documents).put(HEX, TEXT)
		await first.settled()
		const near = new MemoryDocuments(1_000)
		expect(await layeredDocuments(near, dataCenter(cache).documents).get(HEX)).toBe(TEXT)
		expect(await near.get(HEX)).toBe(TEXT)
		expect([...cache.entries.keys()].some((address) => address.includes(HEX))).toBe(false)
		expect(await dataCenter(cache, 'another installation').documents.get(HEX)).toBeNull()
	})

	test('a cache that fails is a miss', async () => {
		const cache = new FakeCache()
		cache.failing = true
		const { documents, settled } = dataCenter(cache)
		expect(await documents.get(HEX)).toBeNull()
		await documents.put(HEX, TEXT)
		await settled()
	})
})
