import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { dataDefinitionSchema, dataRequestSchema, jsonObjectSchema, type JsonValue, jsonValueSchema, operandSchema } from '../index.js'
import { id, inventoryDefinition } from './fixtures.js'

const encoded =
	'{"__proto__":{"polluted":true},"constructor":{"prototype":{"actorId":"ordinary-data"}},"nested":[{"__proto__":"😀"}],"prototype":null}'

function decoded(): unknown {
	return JSON.parse(encoded)
}

describe('lossless JSON boundary', () => {
	test('advertises representable input schemas for primitive and nested application JSON', () => {
		expect(z.toJSONSchema(jsonValueSchema, { io: 'input' }).anyOf?.map(schema => schema.type)).toEqual([
			'null',
			'boolean',
			'number',
			'string',
			'array',
			'object',
		])
		const object = z.toJSONSchema(jsonObjectSchema, { io: 'input' })
		expect(object.type).toBe('object')
		expect(object.additionalProperties).toBe(true)
		expect(z.toJSONSchema(dataDefinitionSchema, { io: 'input' }).type).toBe('object')
		expect(z.toJSONSchema(dataRequestSchema, { io: 'input' }).type).toBe('object')
	})

	test('preserves native JSON keys and validated values without mutation or prototype changes', () => {
		const input = decoded()
		const value = jsonValueSchema.parse(input)
		const object = jsonObjectSchema.parse(input)
		expect(input).toBe(value)
		expect(input).toBe(object)
		expect(JSON.stringify(value)).toBe(encoded)
		expect(Object.hasOwn(object, '__proto__')).toBe(true)
		expect(Object.hasOwn(object, 'constructor')).toBe(true)
		expect(Object.hasOwn(object, 'prototype')).toBe(true)
		expect(Object.getPrototypeOf(object)).toBe(Object.prototype)
		expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false)
	})

	test('accepts null-prototype records and repeated acyclic values', () => {
		const input: unknown = Object.create(null)
		if (typeof input !== 'object' || input === null) throw new Error('Expected fixture object')
		Object.defineProperty(input, '__proto__', { value: { nested: true }, enumerable: true })
		const value = jsonObjectSchema.parse(input)
		expect(input).toBe(value)
		expect(Object.getPrototypeOf(value)).toBeNull()
		expect(JSON.stringify(value)).toBe('{"__proto__":{"nested":true}}')
		expect(JSON.stringify(jsonValueSchema.parse([input, input]))).toBe('[{"__proto__":{"nested":true}},{"__proto__":{"nested":true}}]')
	})

	test('preserves model literal operands and mutation request payloads', () => {
		const value = jsonValueSchema.parse(decoded())
		const operand = operandSchema.parse({ type: 'literal', value })
		if (operand.type !== 'literal') throw new Error('Expected literal')
		expect(JSON.stringify(operand.value)).toBe(encoded)
		const definition = inventoryDefinition()
		const entity = definition.entities[1]
		if (entity === undefined) throw new Error('Missing fixture entity')
		entity.fields.push({ id: id(25), name: 'Metadata', scalar: { type: 'json', maxBytes: 1024, maxDepth: 5 }, nullable: false })
		const access = definition.actions[0]?.access[0]
		if (access === undefined) throw new Error('Missing fixture access')
		access.writeFields.push(id(25))
		const transition = definition.workflows[0]?.transitions[0]
		if (transition === undefined) throw new Error('Missing fixture transition')
		transition.assignments.push({ fieldId: id(25), value: operand })
		const parsed = dataDefinitionSchema.parse(definition)
		expect(JSON.stringify(parsed)).toBe(JSON.stringify(definition))
		const request = dataRequestSchema.parse({
			version: 1,
			capability: 'A'.repeat(43),
			requestId: id(1),
			command: {
				type: 'mutate',
				idempotencyKey: 'json:create:1',
				steps: [{ type: 'create', key: 'record', entityId: id(20), values: [{ fieldId: id(21), value }], links: [] }],
			},
		})
		if (request.command.type !== 'mutate') throw new Error('Expected mutation')
		const step = request.command.steps[0]
		if (step === undefined || step.type !== 'create') throw new Error('Expected creation')
		const field = step.values[0]
		if (field === undefined) throw new Error('Missing field value')
		expect(JSON.stringify(field.value)).toBe(encoded)
		expect(Object.getPrototypeOf(field.value)).toBe(Object.prototype)
		expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false)
	})

	test('rejects cycles, nonfinite numbers, functions, dates, symbols and non-JSON object structures', () => {
		const cycle: JsonValue[] = []
		cycle.push(cycle)
		const hidden = Object.defineProperty({}, 'hidden', { value: 1 })
		const symbolKey = { [Symbol('secret')]: 'value' }
		const inherited = Object.create({ inherited: 1 })
		const sparse: unknown[] = new Array(2)
		sparse[1] = 1
		for (const value of [cycle, NaN, Infinity, -Infinity, undefined, () => 1, new Date(), Symbol('value'), 1n, hidden, symbolKey, inherited, sparse]) {
			expect(jsonValueSchema.safeParse(value).success).toBe(false)
			expect(jsonObjectSchema.safeParse(value).success).toBe(false)
		}
		for (const value of [null, 1, 'text', false, []]) expect(jsonObjectSchema.safeParse(value).success).toBe(false)
	})

	test('rejects accessors without invoking them and sanitizes inspection exceptions', () => {
		let calls = 0
		const accessor = Object.defineProperty({}, 'secret', {
			enumerable: true,
			get() {
				calls++
				throw new Error('private-value')
			},
		})
		for (const schema of [jsonValueSchema, jsonObjectSchema]) {
			const result = schema.safeParse(accessor)
			expect(result.success).toBe(false)
			if (result.success) throw new Error('Expected failure')
			expect(result.error.message).not.toContain('private-value')
		}
		expect(calls).toBe(0)
		const throwing = new Proxy({}, {
			ownKeys: () => {
				throw new Error('private-value')
			},
		})
		expect(jsonValueSchema.safeParse(throwing).success).toBe(false)
		expect(jsonObjectSchema.safeParse(throwing).success).toBe(false)
		const revocable = Proxy.revocable({}, {})
		revocable.revoke()
		expect(jsonValueSchema.safeParse(revocable.proxy).success).toBe(false)
		expect(jsonObjectSchema.safeParse(revocable.proxy).success).toBe(false)
	})
})
