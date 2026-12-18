import { describe, expect, test } from 'bun:test'
import { recordRequestId, REQUEST_ID_SPAN_ATTRIBUTE } from '../trace'

/** An execution context whose tracing records what its active span is given, as Workers' `ctx.tracing` does. */
function tracedContext() {
	const attributes: (readonly [string, unknown])[] = []
	const span = { setAttribute: (key: string, value: unknown) => void attributes.push([key, value]) }
	return { attributes, context: { waitUntil: () => {}, tracing: { getActiveSpan: () => span } } }
}

describe('recordRequestId', () => {
	test("records the proxy's id on the active span", () => {
		const { attributes, context } = tracedContext()
		recordRequestId(context, '01a17337-44ab-7010-bf80-0ec571cf4049')
		expect(attributes).toEqual([[REQUEST_ID_SPAN_ATTRIBUTE, '01a17337-44ab-7010-bf80-0ec571cf4049']])
	})

	test('records nothing for a missing id or one that is not a bounded token', () => {
		const { attributes, context } = tracedContext()
		for (const id of [null, '', 'x'.repeat(65), 'id with spaces', 'id\nnext']) recordRequestId(context, id)
		expect(attributes).toEqual([])
	})

	test('a context without tracing, without an active span, or whose tracing throws, leaves the request alone', () => {
		const contexts: unknown[] = [
			undefined,
			{ waitUntil: () => {} },
			{ tracing: {} },
			{ tracing: { getActiveSpan: () => undefined } },
			{
				tracing: {
					getActiveSpan: () => {
						throw new Error('tracing failed')
					},
				},
			},
		]
		for (const context of contexts) expect(() => recordRequestId(context, 'request-1')).not.toThrow()
	})
})
