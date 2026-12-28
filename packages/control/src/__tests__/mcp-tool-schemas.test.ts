// The schemas of an application's tools (ADR-0109) against the validator an MCP client ships: it accepts every answer the
// application gives, labelled as the proxy labels it, and refuses no input the application takes.

import { compileContract, defineApp, defineVocabulary } from '@fabrika/app/contract'
import { untrusted } from '@fabrika/app/schema'
import { labelUntrusted, type McpToolDefinition, mcpToolDefinitions } from '@fabrika/auth-core'
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv'
import { describe, expect, test } from 'bun:test'
import { z } from 'zod/v4'

const app = defineApp(defineVocabulary({
	app: 'desk',
	dimensions: { project: {} },
	actions: { 'work.read': 'Read' },
	roles: { member: { grants: ['work.read'] } },
}))
const validator = new AjvJsonSchemaValidator()
const accepts = (schema: McpToolDefinition['inputSchema'], value: unknown): boolean => validator.getValidator(schema)(value).valid

/** The one tool of a query that takes `field` and answers `output`. */
function toolOf(field: z.ZodType, output: z.ZodType): McpToolDefinition {
	const group = app.group({ callers: ['agent'] }, (r) => ({
		read: r.query({
			input: z.strictObject({ field }),
			output,
			access: { action: 'work.read', app: true },
			mcp: { name: 'read_desk', description: 'Reads the desk.' },
		}).handle(() => {
			throw new Error('never called')
		}),
	}))
	const [tool] = mcpToolDefinitions(compileContract(app.contract((c) => ({ api: c.rpc('/api', { desk: group }) })), {}))
	if (tool === undefined) throw new Error('the contract declares a tool')
	return tool
}

const email = () => untrusted(z.string(), 'email')
const chat = () => untrusted(z.string(), 'chat')

const ANSWERS: readonly (readonly [what: string, output: z.ZodType, answers: readonly unknown[]])[] = [
	['a tuple beside a list of another source', z.union([z.tuple([email()]), z.array(chat())]), [['x'], ['x', 'y'], []]],
	['a tuple of an own text, a marked one and marked others', z.tuple([z.string(), email()], chat()), [['id', 'x'], ['id', 'x', 'y', 'z']]],
	['a list whose element may be left out', z.array(z.optional(email())), [['x', undefined], [undefined]]],
	['a tuple whose first element may be left out', z.tuple([z.optional(z.number()), email()]), [[undefined, 'x'], [1, 'x']]],
	['an answer that may be left out', z.optional(email()), [undefined, 'x']],
	['a field absent under a nullable', z.strictObject({ a: email().optional().nullable() }), [{}, { a: null }, { a: 'x' }]],
	[
		'an object beside a record of another source',
		z.union([z.strictObject({ a: email() }), z.record(z.string(), chat())]),
		[{ a: 'x' }, { a: 'x', b: 'y' }, {}],
	],
	['a field whose enum holds no value', z.strictObject({ text: z.optional(z.enum([])) }), [{}]],
	['a record of a list', z.record(z.string(), z.array(email())), [{ a: ['x'], b: [] }]],
	['a text of a format', z.strictObject({ at: z.iso.time(), on: z.iso.date(), text: untrusted(z.string().min(2), 'web') }), [{
		at: '12:30:00',
		on: '2026-01-31',
		text: '😀',
	}]],
]

describe('the output schema', () => {
	for (const [what, output, answers] of ANSWERS) {
		test(`accepts ${what}`, () => {
			const tool = toolOf(z.string(), output)
			for (const answer of answers) {
				const sent: { readonly result?: unknown } = JSON.parse(JSON.stringify({ result: z.parse(output, answer) }))
				const labelled = labelUntrusted(sent.result, tool.untrusted ?? null)
				const result = tool.wrapped === true ? { ...('result' in sent ? { result: labelled } : {}) } : labelled
				expect([answer, accepts(tool.outputSchema, result)]).toEqual([answer, true])
			}
		})
	}

	test('refuses a marked text that lost its label', () => {
		const tool = toolOf(z.string(), z.strictObject({ text: email() }))
		expect(accepts(tool.outputSchema, { text: 'x' })).toBe(false)
		expect(accepts(tool.outputSchema, { text: { untrusted: 'chat', text: 'x' } })).toBe(false)
	})
})

const INPUTS: readonly (readonly [what: string, field: z.ZodType, values: readonly unknown[]])[] = [
	['a time without an offset', z.iso.time(), ['12:30', '12:30:00', '12:30:00.5']],
	['a date and a moment', z.union([z.iso.date(), z.iso.datetime()]), ['2026-01-31', '2026-01-31T12:30:00Z', '2026-01-31T12:30Z']],
	['a moment of an exact length', z.iso.datetime().length(17), ['2026-01-31T12:30Z']],
	['a duration with a fraction', z.iso.duration(), ['PT0.5S', 'P1DT2H']],
	['an address with a letter of another alphabet', z.url(), ['https://example.com/žluť']],
	['a length counted in UTF-16 units', z.string().min(2).max(4), ['😀', '😀😀', 'ab', 'abcd']],
	['a pattern that counts UTF-16 units', z.string().regex(/^..$/), ['😀', 'ab']],
	['a pattern Unicode mode refuses', z.string().regex(/^[\w-.]+$/), ['a.b-']],
	['an amount in hundredths', z.number().multipleOf(0.01), [0.29, 1.1, 19.99]],
	['a field whose enum holds no value', z.optional(z.enum([])), [undefined]],
	['a list with an element of its own', z.tuple([z.string(), z.number()]), [['a', 1]]],
	['a list whose tail may be left out', z.tuple([z.string(), z.number().optional()]), [['a'], ['a', 1]]],
	['a field absent under a nullable', z.string().optional().nullable(), [null, 'x', undefined]],
]

describe('the input schema', () => {
	for (const [what, field, values] of INPUTS) {
		test(`accepts ${what}`, () => {
			const { inputSchema } = toolOf(field, z.strictObject({}))
			for (const value of values) {
				expect(z.safeParse(field, value).success).toBe(true)
				expect([value, accepts(inputSchema, JSON.parse(JSON.stringify({ field: value })))]).toEqual([value, true])
			}
		})
	}

	test('refuses what the application would refuse, where JSON Schema can say it', () => {
		const { inputSchema } = toolOf(z.strictObject({ text: z.string().min(1).max(3), state: z.enum(['open', 'done']) }), z.strictObject({}))
		expect(accepts(inputSchema, { field: { text: 'abc', state: 'open' } })).toBe(true)
		expect(accepts(inputSchema, { field: { text: '', state: 'open' } })).toBe(false)
		expect(accepts(inputSchema, { field: { text: 'abcd', state: 'open' } })).toBe(false)
		expect(accepts(inputSchema, { field: { text: 'abc', state: 'late' } })).toBe(false)
		expect(accepts(inputSchema, { field: { text: 'abc', state: 'open', more: 1 } })).toBe(false)
	})
})
