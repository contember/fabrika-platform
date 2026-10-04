import { type JsonValue, jsonValueSchema, type Scalar } from '@fabrika/data-contract'
import { describe, expect, test } from 'bun:test'
import { DataModelError, decodeScalarValue, encodeScalarValue } from '../index.js'

describe('scalar codecs', () => {
	test('round-trips the portable SQL scalar representations', () => {
		const cases: { scalar: Scalar; value: JsonValue; storage: string | number }[] = [
			{ scalar: { type: 'text', maxLength: 3 }, value: 'a😀b', storage: 'a😀b' },
			{ scalar: { type: 'integer', min: -2147483648, max: 2147483647 }, value: -2147483648, storage: -2147483648 },
			{ scalar: { type: 'boolean' }, value: false, storage: 0 },
			{ scalar: { type: 'boolean' }, value: true, storage: 1 },
			{ scalar: { type: 'decimal', precision: 15, scale: 6 }, value: '-123456789.012345', storage: -123456789012345 },
			{ scalar: { type: 'decimal', precision: 3, scale: 3 }, value: '0.001', storage: 1 },
			{ scalar: { type: 'decimal', precision: 3, scale: 0 }, value: '123', storage: 123 },
			{ scalar: { type: 'time' }, value: '2024-02-29T23:59:59.123Z', storage: '2024-02-29T23:59:59.123Z' },
			{ scalar: { type: 'enum', values: ['pending', 'approved'] }, value: 'pending', storage: 'pending' },
			{ scalar: { type: 'json', maxDepth: 2, maxBytes: 64 }, value: { values: [true, '😀', null] }, storage: '{"values":[true,"😀",null]}' },
		]
		for (const { scalar, value, storage } of cases) {
			expect(encodeScalarValue(scalar, false, value)).toBe(storage)
			expect(decodeScalarValue(scalar, false, storage)).toEqual(value)
			expect(encodeScalarValue(scalar, true, null)).toBeNull()
			expect(decodeScalarValue(scalar, true, null)).toBeNull()
			expect(() => encodeScalarValue(scalar, false, null)).toThrow('invalid-value')
			expect(() => decodeScalarValue(scalar, false, null)).toThrow('incompatible-storage')
		}
	})

	test('rejects integer overflow, fractional values, NaN and range violations', () => {
		const scalar: Scalar = { type: 'integer', min: -2147483648, max: 2147483647 }
		for (const value of [2147483648, -2147483649, 1.5, NaN, Infinity, '1']) {
			expect(() => encodeScalarValue(scalar, false, value)).toThrow('invalid-value')
		}
		expect(decodeScalarValue(scalar, false, '2147483647')).toBe(2147483647)
		expect(() => decodeScalarValue(scalar, false, '2147483648')).toThrow('incompatible-storage')
	})

	test('decimals parse exactly at declared scale without float arithmetic', () => {
		const scalar: Scalar = { type: 'decimal', precision: 15, scale: 2 }
		expect(encodeScalarValue(scalar, false, '9999999999999.99')).toBe(999999999999999)
		expect(decodeScalarValue(scalar, false, '999999999999999')).toBe('9999999999999.99')
		expect(encodeScalarValue(scalar, false, '0.29')).toBe(29)
		expect(decodeScalarValue(scalar, false, '-29')).toBe('-0.29')
		for (const value of ['10000000000000.00', '01.00', '+1.00', '1', '1.0', '1.000', '1e2', '-0.00', '.29', '1.00 ', 0.29]) {
			expect(() => encodeScalarValue(scalar, false, value)).toThrow('invalid-value')
		}
		for (const value of ['1e2', '01', '-0', '+1', '1.0', '9007199254740993', '1000000000000000', 1.1, 9007199254740992]) {
			expect(() => decodeScalarValue(scalar, false, value)).toThrow('incompatible-storage')
		}
	})

	test('accepts only integer 0/1 boolean storage', () => {
		const scalar: Scalar = { type: 'boolean' }
		expect(decodeScalarValue(scalar, false, '1')).toBe(true)
		for (const value of [true, 'true', 2, -1, undefined]) expect(() => decodeScalarValue(scalar, false, value)).toThrow('incompatible-storage')
	})

	test('requires exact valid UTC time with milliseconds', () => {
		const scalar: Scalar = { type: 'time' }
		for (
			const value of [
				'2023-02-29T00:00:00.000Z',
				'2024-04-31T00:00:00.000Z',
				'2024-01-01T24:00:00.000Z',
				'2024-01-01T00:00:60.000Z',
				'2024-01-01T00:00:00Z',
				'2024-01-01T00:00:00.000+00:00',
				'2024-01-01',
			]
		) expect(() => encodeScalarValue(scalar, false, value)).toThrow('invalid-value')
		expect(() => decodeScalarValue(scalar, false, new Date())).toThrow('incompatible-storage')
	})

	test('bounds text in Unicode code points and refuses lossy strings', () => {
		const scalar: Scalar = { type: 'text', maxLength: 1 }
		expect(encodeScalarValue(scalar, false, '😀')).toBe('😀')
		for (const value of ['ab', '😀😀', '\uD800', '\uDC00', '\0']) expect(() => encodeScalarValue(scalar, false, value)).toThrow('invalid-value')
	})

	test('enforces JSON container depth and actual serialized UTF-8 bytes', () => {
		const scalar: Scalar = { type: 'json', maxDepth: 2, maxBytes: 8 }
		expect(encodeScalarValue(scalar, false, '😀')).toBe('"😀"')
		expect(encodeScalarValue(scalar, false, [[0]])).toBe('[[0]]')
		expect(() => encodeScalarValue(scalar, false, [[[0]]])).toThrow('invalid-value')
		expect(() => encodeScalarValue(scalar, false, '😀😀')).toThrow('invalid-value')
		expect(() => decodeScalarValue(scalar, false, ' "😀" ')).not.toThrow()
		expect(() => decodeScalarValue(scalar, false, '  "😀" ')).toThrow('incompatible-storage')
		expect(() => decodeScalarValue(scalar, false, '[[[0]]]')).toThrow('incompatible-storage')
		expect(() => decodeScalarValue(scalar, false, '{broken}')).toThrow('incompatible-storage')
		expect(() => decodeScalarValue(scalar, false, { value: 1 })).toThrow('incompatible-storage')
	})

	test('preserves own JSON keys through storage and includes them in the byte budget', () => {
		const serialized = '{"__proto__":{"actorId":"😀"},"constructor":{"prototype":true},"prototype":null}'
		const input: unknown = JSON.parse(serialized)
		const value = jsonValueSchema.parse(input)
		if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected fixture object')
		const bytes = new TextEncoder().encode(serialized).byteLength
		const scalar: Scalar = { type: 'json', maxDepth: 2, maxBytes: bytes }
		expect(encodeScalarValue(scalar, false, value)).toBe(serialized)
		expect(JSON.stringify(decodeScalarValue(scalar, false, serialized))).toBe(serialized)
		expect(JSON.stringify(value)).toBe(serialized)
		expect(Object.getPrototypeOf(value)).toBe(Object.prototype)
		expect(Object.hasOwn(value, '__proto__')).toBe(true)
		expect(Object.hasOwn(Object.prototype, 'actorId')).toBe(false)
		const reduced: Scalar = { ...scalar, maxBytes: bytes - 1 }
		expect(() => encodeScalarValue(reduced, false, value)).toThrow('invalid-value')
		expect(() => decodeScalarValue(reduced, false, serialized)).toThrow('incompatible-storage')
	})

	test('refuses cyclic and non-JSON runtime values without exposing exceptions', () => {
		const scalar: Scalar = { type: 'json', maxDepth: 4, maxBytes: 100 }
		const cycle: JsonValue[] = []
		cycle.push(cycle)
		expect(() => encodeScalarValue(scalar, false, cycle)).toThrow(new DataModelError('invalid-value'))
		expect(() => decodeScalarValue(scalar, false, undefined)).toThrow('incompatible-storage')
		try {
			decodeScalarValue(scalar, false, 'private-row-value')
			throw new Error('Expected failure')
		} catch (error) {
			if (!(error instanceof DataModelError)) throw error
			expect(error.message).toBe('incompatible-storage')
			expect(error.cause).toBeUndefined()
		}
	})
})
