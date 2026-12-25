// What `FileObjectStore.readRange` answers, once for every store: `object-ranges.test.ts` runs it over memory, S3, Azure
// and Google, `cloudflare-runtime.test.ts` over R2.

import type { FileObjectStore, ObjectRange, StoredObject } from '@fabrika/platform'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

/** A store, and a way to put an object under a key, over the one it held: that gives it another version. */
export interface Bucket {
	readonly store: FileObjectStore
	place(key: string, bytes: Uint8Array<ArrayBuffer>): Promise<void>
	close?(): Promise<void>
}

/** A bucket of a store that takes writes: an object is written once, so placing over it deletes it first. Closing leaves none. */
export function writingBucket(store: FileObjectStore): Required<Bucket> {
	const placed = new Set<string>()
	return {
		store,
		place: async (key, bytes) => {
			await store.delete(key)
			await store.write(key, new Blob([bytes]).stream(), { contentType: 'video/mp4', maxBytes: 4_194_304 })
			placed.add(key)
		},
		close: async () => {
			for (const key of placed) await store.delete(key)
		},
	}
}

/** Bytes that tell their own position, so a range cut wrong is seen. */
export function pattern(size: number, seed = 0): Uint8Array<ArrayBuffer> {
	return Uint8Array.from({ length: size }, (_, index) => (index * 31 + (index >> 8) + seed) & 0xff)
}

export async function bytesOf(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
	return new Uint8Array(await new Response(body).arrayBuffer())
}

const SIZE = 1200
const BYTES = pattern(SIZE)

const nameOf = async (promise: Promise<unknown>): Promise<string> =>
	promise.then(() => 'answered', (error: unknown) => (error instanceof Error ? error.name : 'not an error'))

/** The port: the same bytes and the same refusals from every store. */
export function describeObjectRanges(label: string, open: () => Promise<Bucket>): void {
	describe(`readRange: ${label}`, () => {
		const prefix = `ranges/${crypto.randomUUID()}`
		let opened: Bucket | null = null
		const bucket = (): Bucket => {
			if (opened === null) throw new Error('the bucket is not open')
			return opened
		}

		beforeAll(async () => {
			opened = await open()
			await opened.place(`${prefix}/file`, BYTES)
			await opened.place(`${prefix}/empty`, new Uint8Array())
		})
		afterAll(async () => {
			await bucket().close?.()
		})

		const read = (range: ObjectRange, version: string | null = null, name = 'file') => bucket().store.readRange(`${prefix}/${name}`, version, range)
		const versionOf = async (name: string): Promise<string> => {
			const whole = await bucket().store.read(`${prefix}/${name}`)
			await whole?.body.cancel()
			return whole?.version ?? ''
		}

		test.each([
			['the first byte', { offset: 0, length: 1 }],
			['a middle part', { offset: 511, length: 514 }],
			['the last byte', { offset: SIZE - 1, length: 1 }],
			['the whole object', { offset: 0, length: SIZE }],
		])('%s: those bytes, with the size of the whole object', async (_, range) => {
			const part = await read(range)
			if (part === null) throw new Error('nothing answered')
			expect(await bytesOf(part.body)).toEqual(BYTES.slice(range.offset, range.offset + range.length))
			expect(part).toMatchObject({ size: SIZE, contentType: 'video/mp4', version: await versionOf('file') })
		})

		test.each([
			['ends one byte past the object', { offset: SIZE - 1, length: 2 }],
			['starts at its end', { offset: SIZE, length: 1 }],
			['starts far past it', { offset: SIZE * 10, length: 5 }],
		])('a range that %s is refused, never cut', async (_, range) => {
			expect(await nameOf(read(range))).toBe('ObjectRangeError')
			expect(await nameOf(read(range, await versionOf('file')))).toBe('ObjectRangeError')
		})

		test('an empty object has no range', async () => {
			expect(await nameOf(read({ offset: 0, length: 1 }, null, 'empty'))).toBe('ObjectRangeError')
		})

		test.each([
			['a negative offset', { offset: -5, length: 5 }],
			['no byte', { offset: 0, length: 0 }],
			['a negative length', { offset: 5, length: -1 }],
			['half a byte', { offset: 0.5, length: 1 }],
			['no number', { offset: Number.NaN, length: 1 }],
			['an unsafe end', { offset: Number.MAX_SAFE_INTEGER, length: 1 }],
		])('a range of %s is refused, for a missing object too', async (_, range) => {
			expect(await nameOf(read(range))).toBe('ObjectRangeError')
			expect(await nameOf(read(range, null, 'missing'))).toBe('ObjectRangeError')
		})

		test('a missing object answers null, by version and without', async () => {
			expect(await read({ offset: 0, length: 1 }, null, 'missing')).toBeNull()
			expect(await read({ offset: 0, length: 1 }, await versionOf('file'), 'missing')).toBeNull()
		})

		test('a replaced version answers null, inside the new object and past it', async () => {
			await bucket().place(`${prefix}/replaced`, BYTES)
			const old = await versionOf('replaced')
			const held = await read({ offset: 1, length: 3 }, old, 'replaced')
			expect(held === null ? null : await bytesOf(held.body)).toEqual(BYTES.slice(1, 4))
			await bucket().place(`${prefix}/replaced`, pattern(600, 7))
			expect(await read({ offset: 1, length: 3 }, old, 'replaced')).toBeNull()
			expect(await read({ offset: 1000, length: 3 }, old, 'replaced')).toBeNull()
			const now = await read({ offset: 1, length: 3 }, null, 'replaced')
			expect(now === null ? null : await bytesOf(now.body)).toEqual(pattern(600, 7).slice(1, 4))
		})

		test('a reader that leaves in the middle ends the read', async () => {
			await bucket().place(`${prefix}/large`, pattern(3_000_000))
			const part: StoredObject | null = await read({ offset: 1000, length: 2_900_000 }, null, 'large')
			if (part === null) throw new Error('nothing answered')
			const reader = part.body.getReader()
			expect((await reader.read()).value?.at(0)).toBe(pattern(1001)[1000])
			await reader.cancel()
			// The store still answers.
			const next = await read({ offset: 0, length: 2 }, null, 'large')
			expect(next === null ? null : await bytesOf(next.body)).toEqual(pattern(2))
		})

		test('an aborted read is refused', async () => {
			const aborted = bucket().store.readRange(`${prefix}/file`, null, { offset: 0, length: 1 }, AbortSignal.abort())
			expect(await nameOf(aborted.then(async (part) => await part?.body.cancel()))).not.toBe('answered')
		})
	})
}
