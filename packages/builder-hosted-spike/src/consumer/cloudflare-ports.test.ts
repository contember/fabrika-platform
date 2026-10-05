import { expect, test } from 'bun:test'
import { cloudflareBuilderBlobStore, portableNativeBody } from './cloudflare-ports'
import { NativeR2 } from './cloudflare-test-harness'

test('native R2 adapter retains binary bytes, supports text reads and refuses oversized streaming uploads before mutation', async () => {
	const bucket = new NativeR2()
	const blobs = cloudflareBuilderBlobStore(bucket)
	const bytes = new Uint8Array([0, 1, 2, 255])
	await blobs.put(
		'binary',
		new ReadableStream({
			start(controller) {
				controller.enqueue(bytes)
				controller.close()
			},
		}),
	)
	const binary = await blobs.get('binary')
	if (!binary) throw new Error('Missing binary object')
	expect(new Uint8Array(await new Response(binary.body).arrayBuffer())).toEqual(bytes)
	await blobs.put('text', 'Readable artifact')
	expect(await (await blobs.get('text'))?.text()).toBe('Readable artifact')
	await expect(blobs.put(
		'oversized',
		new ReadableStream({
			start(controller) {
				controller.enqueue(new Uint8Array(1_000_001))
				controller.close()
			},
		}),
	)).rejects.toThrow('byte budget')
	expect(bucket.objects.has('oversized')).toBe(false)
	await blobs.delete('binary')
	expect(await blobs.get('binary')).toBeNull()
})

test('native response stream cancellation reaches the native reader and releases ownership', async () => {
	let cancelled = false
	let released = false
	const body = portableNativeBody({
		getReader: () => ({
			read: async () => ({ done: false, value: new Uint8Array([42]) }),
			cancel: async () => {
				cancelled = true
			},
			releaseLock: () => {
				released = true
			},
		}),
	})
	const reader = body.getReader()
	expect((await reader.read()).value).toEqual(new Uint8Array([42]))
	await reader.cancel()
	expect(cancelled).toBe(true)
	expect(released).toBe(true)
})
