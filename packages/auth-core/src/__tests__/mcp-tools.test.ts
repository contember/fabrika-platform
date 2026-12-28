// The derivation of MCP tool definitions from an artifact (ADR-0109): the schema a client reads for each shape of the
// contract subset, and the labels an answer carries where its schema says so.

import { describe, expect, test } from 'bun:test'
import type {
	ContractArtifact,
	EndpointRequirement,
	EndpointRow,
	McpToolArtifact,
	NumberShape,
	SchemaShape,
	StringShape,
	UntrustedMarks,
} from '../contract'
import { isMcpKey, labelUntrusted, MCP_LIMITS, mcpDescriptionProblem, mcpToolDefinitions } from '../mcp-tools'
import { notesArtifact } from './fixtures/notes-artifact'

const string = (constraints: Partial<Omit<StringShape, 'type'>> = {}): StringShape => ({
	type: 'string',
	format: null,
	minLength: null,
	maxLength: null,
	pattern: null,
	startsWith: null,
	endsWith: null,
	includes: null,
	...constraints,
})
const number = (constraints: Partial<Omit<NumberShape, 'type'>> = {}): NumberShape => ({
	type: 'number',
	int: false,
	min: null,
	exclusiveMin: false,
	max: null,
	exclusiveMax: false,
	multipleOf: null,
	...constraints,
})
const object = (fields: Record<string, SchemaShape>): SchemaShape => ({ type: 'object', fields })
const list = (items: SchemaShape): SchemaShape => ({ type: 'array', items, minItems: 1, maxItems: 5 })

type Row = Partial<Pick<EndpointRow, 'input' | 'output'>> & { readonly kind?: 'query' | 'mutation'; readonly requirement?: EndpointRequirement }

/** The one tool of an artifact with one endpoint, a query without input unless `row` says otherwise. */
function toolOf(row: Row, tool: Partial<McpToolArtifact> = {}, changed: Partial<ContractArtifact> = {}) {
	const endpoint: EndpointRow = {
		id: 'api.it',
		source: { kind: 'mount', name: 'api' },
		method: 'POST',
		path: '/api/it',
		callers: ['agent'],
		requirement: { kind: 'member' },
		admission: { contentTypes: ['application/json'], maxBytes: null },
		input: null,
		output: object({}),
		...row,
		kind: row.kind ?? 'query',
	}
	const [definition] = mcpToolDefinitions({
		...notesArtifact,
		endpoints: [endpoint],
		mcpTools: { 'api.it': { name: 'it', description: 'It.', ...tool } },
		...changed,
	})
	if (definition === undefined) throw new Error('the artifact has a tool')
	return definition
}

const inputOf = (field: SchemaShape) => {
	const { properties, required } = toolOf({ input: object({ field }) }).inputSchema
	return { properties, required }
}
const outputOf = (output: SchemaShape, untrusted?: UntrustedMarks) => toolOf({ output }, untrusted === undefined ? {} : { untrusted }).outputSchema
const accepted = (field: unknown) => ({ properties: { field }, required: ['field'] })

describe('the input schema of a tool', () => {
	test('checks of a text what every client reads alike, and says the rest in words', () => {
		expect(inputOf(string({ minLength: 1, maxLength: 9 }))).toEqual(accepted({ type: 'string', minLength: 1, maxLength: 9 }))
		expect(inputOf(string({ minLength: 0 }))).toEqual(accepted({ type: 'string' }))
		expect(inputOf(string({ format: 'datetime', minLength: 5 }))).toEqual(
			accepted({ type: 'string', minLength: 1, description: 'an ISO 8601 date and time in UTC; at least 5 characters' }),
		)
		// An example another rule refuses would send the model wrong, so it stands only where the format is the one rule.
		expect(inputOf(string({ format: 'date' }))).toEqual(accepted({ type: 'string', description: 'an ISO 8601 date, such as 2026-01-31' }))
		expect(inputOf(string({ format: 'datetime', maxLength: 17 }))).toEqual(
			accepted({ type: 'string', maxLength: 17, description: 'an ISO 8601 date and time in UTC' }),
		)
		expect(inputOf(string({ pattern: '^[a-z]+$', startsWith: 'a"b', endsWith: '$', includes: 'x-y' }))).toEqual(
			accepted({ type: 'string', description: 'matches the regular expression ^[a-z]+$; starts with "a\\"b"; ends with "$"; contains "x-y"' }),
		)
	})

	test('leaves a fractional step to words, and writes no enum a validator refuses', () => {
		expect(inputOf(number({ multipleOf: 0.01 }))).toEqual(accepted({ type: 'number', description: 'a multiple of 0.01' }))
		expect(inputOf({ type: 'enum', values: [] })).toEqual(accepted({ not: {} }))
		expect(inputOf({ type: 'enum', values: ['a', 'b', 'a'] })).toEqual(accepted({ type: 'string', enum: ['a', 'b'] }))
	})

	test('states the constraints of a number, a list, a tuple and a record', () => {
		expect(inputOf(number({ int: true, min: 0, max: 9, exclusiveMax: true, multipleOf: 3 }))).toEqual(
			accepted({ type: 'integer', minimum: 0, exclusiveMaximum: 9, multipleOf: 3 }),
		)
		expect(inputOf(list(string()))).toEqual(accepted({ type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 5 }))
		expect(inputOf({ type: 'tuple', items: [string(), { type: 'optional', inner: number() }], rest: null })).toEqual(
			accepted({ type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'number' }] }, minItems: 1, maxItems: 2 }),
		)
		expect(inputOf({ type: 'record', key: { type: 'enum', values: ['a', 'b'] }, value: number() })).toEqual(
			accepted({ type: 'object', propertyNames: { type: 'string', enum: ['a', 'b'] }, required: ['a', 'b'], additionalProperties: { type: 'number' } }),
		)
		// Two names of one value in an enum are one key; a validator refuses a name required twice.
		expect(inputOf({ type: 'record', key: { type: 'enum', values: ['a', 'a'] }, value: number() }).properties).toHaveProperty('field.required', ['a'])
	})

	test('requires no optional field and offers null for a nullable one', () => {
		expect(inputOf({ type: 'optional', inner: string() })).toEqual({ properties: { field: { type: 'string' } }, required: undefined })
		expect(inputOf({ type: 'nullable', inner: string() })).toEqual(accepted({ anyOf: [{ type: 'string' }, { type: 'null' }] }))
		expect(inputOf({ type: 'union', options: [{ type: 'literal', value: 'x' }, { type: 'boolean' }, { type: 'null' }] })).toEqual(
			accepted({ anyOf: [{ type: 'string', const: 'x' }, { type: 'boolean' }, { type: 'null' }] }),
		)
	})

	test('requires no field that may be absent, however its schema says so', () => {
		const nullable: SchemaShape = { type: 'nullable', inner: { type: 'optional', inner: string() } }
		const either: SchemaShape = { type: 'union', options: [number(), { type: 'optional', inner: string() }] }
		for (const field of [nullable, either]) {
			expect(inputOf(field).required).toBeUndefined()
			expect(outputOf(object({ field }))).not.toHaveProperty('required')
			expect(inputOf({ type: 'record', key: { type: 'enum', values: ['a'] }, value: field }).properties).not.toHaveProperty('field.required')
			expect(inputOf({ type: 'tuple', items: [field, string(), field], rest: null }).properties).toHaveProperty('field.minItems', 2)
		}
	})

	test('offers a key only for a mutation the application answers a repeat of', () => {
		const keyed = (kind: 'query' | 'mutation', changed: Partial<ContractArtifact> = {}, row: Row = {}) => {
			const tool = toolOf({ kind, ...row }, {}, changed)
			return [tool.keyed, Object.keys(Object(tool.inputSchema['properties']))]
		}
		expect(keyed('mutation')).toEqual([true, ['idempotency_key']])
		expect(keyed('query')).toEqual([undefined, []])
		expect(keyed('mutation', { tables: {} })).toEqual([undefined, []])
		expect(keyed('mutation', {}, { requirement: { kind: 'action', action: 'notes.write', access: { form: 'creates', dimension: 'workspace' } } }))
			.toEqual([
				undefined,
				[],
			])
	})

	test('takes no key where the receipt could not answer again: an element left out is stored as null', () => {
		const maybe: SchemaShape = { type: 'optional', inner: string() }
		const keyedBy = (output: SchemaShape) => toolOf({ kind: 'mutation', output }).keyed
		expect(keyedBy(object({ ids: list(string()), note: maybe }))).toBe(true)
		expect(keyedBy(object({ ids: list(maybe) }))).toBeUndefined()
		expect(keyedBy({ type: 'record', key: string(), value: { type: 'tuple', items: [string(), maybe], rest: null } })).toBeUndefined()
		// The JSON of `{ link: ' https://a.example', note: undefined }` fits the first option, which trims the URL.
		const link = object({ link: string({ format: 'url' }) })
		expect(keyedBy(link)).toBe(true)
		expect(keyedBy({ type: 'union', options: [link, object({ link: string(), note: maybe })] })).toBeUndefined()
		const byUrl: SchemaShape = { type: 'record', key: string({ format: 'url' }), value: string() }
		expect(keyedBy(byUrl)).toBe(true)
		expect(keyedBy({ type: 'union', options: [byUrl, { type: 'record', key: string(), value: maybe }] })).toBeUndefined()
	})
})

describe('the output schema of a tool', () => {
	test('states the structure alone: a client that checks a constraint again could refuse what the application answered', () => {
		expect(outputOf(object({
			text: string({ format: 'uuid', maxLength: 3, pattern: '^a' }),
			count: number({ int: true, min: 0 }),
			items: list(string()),
			map: { type: 'record', key: string({ maxLength: 3 }), value: number({ max: 1 }) },
		}))).toEqual({
			type: 'object',
			properties: {
				text: { type: 'string' },
				count: { type: 'integer' },
				items: { type: 'array', items: { type: 'string' } },
				map: { type: 'object', additionalProperties: { type: 'number' } },
			},
			required: ['text', 'count', 'items', 'map'],
			additionalProperties: false,
		})
	})

	test('wraps an answer that is no object, a union of objects too', () => {
		expect(toolOf({ output: list(string()) })).toMatchObject({
			wrapped: true,
			outputSchema: { properties: { result: { type: 'array' } }, required: ['result'] },
		})
		expect(toolOf({ output: { type: 'union', options: [object({}), object({})] } }).wrapped).toBe(true)
		expect(toolOf({ output: { type: 'record', key: string(), value: number() } }).wrapped).toBe(true)
		expect(toolOf({ output: object({}) }).wrapped).toBeUndefined()
	})
})

describe('labels', () => {
	const label = (source: string, text: object = { type: 'string' }) => ({
		type: 'object',
		properties: { untrusted: { const: source }, text },
		required: ['untrusted', 'text'],
		additionalProperties: false,
		'x-fabrika-untrusted': source,
	})

	test('stand in the schema where the answer has them, a tuple, a union and a record included', () => {
		const items: UntrustedMarks = { elements: [null, { source: 'chat' }] }
		expect(outputOf(object({ field: { type: 'tuple', items: [number(), string()], rest: null } }), { fields: { field: items } })).toMatchObject({
			properties: { field: { items: { anyOf: [{ type: 'number' }, label('chat')] } } },
		})
		const either: SchemaShape = { type: 'union', options: [{ type: 'enum', values: ['x'] }, { type: 'literal', value: 'y' }, number()] }
		expect(outputOf(object({ field: either }), { fields: { field: { source: 'mixed' } } })).toMatchObject({
			properties: {
				field: { anyOf: [label('mixed', { type: 'string', enum: ['x'] }), label('mixed', { type: 'string', const: 'y' }), { type: 'number' }] },
			},
		})
		const record: SchemaShape = { type: 'record', key: string(), value: string() }
		expect(outputOf(object({ field: record }), { fields: { field: { fields: { a: { source: 'web' } } } } })).toMatchObject({
			properties: { field: { properties: { a: label('web') }, additionalProperties: { type: 'string' } } },
		})
	})

	test('wrap every text at a marked place, and nothing that is no text', () => {
		const marks: UntrustedMarks = { fields: { a: { source: 'email' }, b: { items: { source: 'chat' } }, c: { values: { source: 'web' } } } }
		expect(labelUntrusted({ a: 'x', b: ['y', 1, null], c: { k: 'z' }, d: 'own' }, marks)).toEqual({
			a: { untrusted: 'email', text: 'x' },
			b: [{ untrusted: 'chat', text: 'y' }, 1, null],
			c: { k: { untrusted: 'web', text: 'z' } },
			d: 'own',
		})
		expect(labelUntrusted({ a: null }, marks)).toEqual({ a: null })
	})

	test("mark a tuple's element by its position, and only those after them as the rest", () => {
		const marks: UntrustedMarks = { elements: [null, { source: 'email' }], items: { source: 'chat' } }
		expect(labelUntrusted(['id', 'x', 'y', 'z'], marks)).toEqual([
			'id',
			{ untrusted: 'email', text: 'x' },
			{ untrusted: 'chat', text: 'y' },
			{ untrusted: 'chat', text: 'z' },
		])
		expect(labelUntrusted(['id', 'x', 'y'], { elements: [null, { source: 'email' }] })).toEqual(['id', { untrusted: 'email', text: 'x' }, 'y'])
	})

	test('read a field named as a member of every object as a field', () => {
		const answer: unknown = JSON.parse('{ "__proto__": "x", "constructor": "y", "toString": "z" }')
		expect(JSON.stringify(labelUntrusted(answer, { fields: Object.fromEntries([['constructor', { source: 'web' as const }]]) }))).toBe(
			'{"__proto__":"x","constructor":{"untrusted":"web","text":"y"},"toString":"z"}',
		)
		expect(JSON.stringify(labelUntrusted(answer, { fields: {} }))).toBe('{"__proto__":"x","constructor":"y","toString":"z"}')
	})
})

test('a key is 8 to 128 characters a header carries', () => {
	expect(['a'.repeat(8), 'a'.repeat(128), 'A-1._~:z'].map(isMcpKey)).toEqual([true, true, true])
	expect(['a'.repeat(7), 'a'.repeat(129), 'with space', 'čeština1', 12345678, null].map(isMcpKey)).toEqual([false, false, false, false, false, false])
})

test('a description is read whole by its approver', () => {
	expect(mcpDescriptionProblem('Reads one.\n\nThen another.')).toBeNull()
	expect(mcpDescriptionProblem('😀'.repeat(MCP_LIMITS.description))).toBeNull()
	expect(mcpDescriptionProblem('😀'.repeat(MCP_LIMITS.description + 1))).toBe('has 1025 characters, more than 1024')
	expect(mcpDescriptionProblem('a\u200db')).toBe('holds an invisible character, which the person approving it could not see')
})
