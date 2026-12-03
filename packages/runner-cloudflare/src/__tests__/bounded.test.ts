import { describe, expect, test } from 'bun:test'
import { readLinesFor, withTimeout } from '../bounded'

/** A body that sends `chunks` and then, unless `end`, stays open like `/logs` of a run in flight. */
const body = (chunks: string[], end: boolean): Response =>
	new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk))
				if (end) controller.close()
			},
		}),
	)

describe('withTimeout', () => {
	test('passes a settled result through and rejects work that never settles', async () => {
		expect(await withTimeout(Promise.resolve('ok'), 50)).toBe('ok')
		await expect(withTimeout(new Promise(() => {}), 20)).rejects.toThrow('timed out after 20 ms')
	})
})

describe('readLinesFor', () => {
	test('returns the complete lines of a stream that never ends, within the bound', async () => {
		const started = Date.now()
		expect(await readLinesFor(body(['{"a":1}\n{"b"', ':2}\n{"c":'], false), 50)).toEqual(['{"a":1}', '{"b":2}'])
		expect(Date.now() - started).toBeLessThan(1_000)
	})

	test('keeps the last line of a body that ended without a newline', async () => {
		expect(await readLinesFor(body(['{"a":1}\n\n{"b":2}'], true), 1_000)).toEqual(['{"a":1}', '{"b":2}'])
	})
})
