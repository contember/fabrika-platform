import { type JsonValue, jsonValueSchema, type Scalar, scalarSchema } from '@fabrika/data-contract'
import { DataModelError } from './storage.js'

function invalid(): never {
	throw new DataModelError('invalid-value')
}

function validString(value: string, allowNul = false): boolean {
	return (allowNul || !value.includes('\0')) && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value)
}

function validateJson(value: JsonValue, depth: number, maxDepth: number): void {
	if (typeof value === 'string') {
		if (!validString(value, true)) invalid()
		return
	}
	if (value === null || typeof value !== 'object') return
	if (depth > maxDepth) invalid()
	if (Array.isArray(value)) {
		for (const item of value) validateJson(item, depth + 1, maxDepth)
	} else {
		for (const [key, item] of Object.entries(value)) {
			if (!validString(key, true)) invalid()
			validateJson(item, depth + 1, maxDepth)
		}
	}
}

function decimalInteger(scalar: Extract<Scalar, { type: 'decimal' }>, value: string): number {
	if (value.length > scalar.precision + 3) invalid()
	const fraction = scalar.scale === 0 ? '' : `\\.[0-9]{${scalar.scale}}`
	if (!new RegExp(`^-?(0|[1-9][0-9]*)${fraction}$`).test(value)) invalid()
	const scaled = BigInt(value.replace('.', ''))
	if (scaled === 0n && value.startsWith('-')) invalid()
	const limit = 10n ** BigInt(scalar.precision)
	if (scaled <= -limit || scaled >= limit) invalid()
	const result = Number(scaled)
	if (!Number.isSafeInteger(result)) invalid()
	return result
}

function encode(scalar: Scalar, nullable: boolean, value: unknown): string | number | null {
	if (value === null) {
		if (!nullable) invalid()
		return null
	}
	switch (scalar.type) {
		case 'text':
			if (typeof value !== 'string' || !validString(value) || Array.from(value).length > scalar.maxLength) invalid()
			return value
		case 'integer':
			if (typeof value !== 'number' || !Number.isInteger(value) || value < scalar.min || value > scalar.max) invalid()
			return value === 0 ? 0 : value
		case 'boolean':
			if (typeof value !== 'boolean') invalid()
			return value ? 1 : 0
		case 'decimal':
			if (typeof value !== 'string') invalid()
			return decimalInteger(scalar, value)
		case 'time':
			if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) invalid()
			if (!Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) invalid()
			return value
		case 'enum':
			if (typeof value !== 'string' || !validString(value) || !scalar.values.includes(value)) invalid()
			return value
		case 'json': {
			const result = jsonValueSchema.safeParse(value)
			if (!result.success) invalid()
			validateJson(result.data, 1, scalar.maxDepth)
			const serialized = JSON.stringify(result.data)
			if (new TextEncoder().encode(serialized).byteLength > scalar.maxBytes) invalid()
			return serialized
		}
	}
}

export function encodeScalarValue(scalar: Scalar, nullable: boolean, value: JsonValue): string | number | null {
	try {
		const parsed = scalarSchema.safeParse(scalar)
		if (!parsed.success) invalid()
		return encode(parsed.data, nullable, value)
	} catch {
		throw new DataModelError('invalid-value')
	}
}

function storedInteger(value: unknown): number {
	if (typeof value === 'number' && Number.isSafeInteger(value) && !Object.is(value, -0)) return value
	if (typeof value !== 'string' || value.length > 17 || !/^-?(0|[1-9][0-9]*)$/.test(value) || value === '-0') invalid()
	const result = Number(value)
	if (!Number.isSafeInteger(result) || BigInt(value) !== BigInt(result)) invalid()
	return result
}

export function decodeScalarValue(scalar: Scalar, nullable: boolean, value: unknown): JsonValue {
	try {
		const parsed = scalarSchema.safeParse(scalar)
		if (!parsed.success) invalid()
		const type = parsed.data
		if (value === null) {
			if (!nullable) invalid()
			return null
		}
		let decoded: JsonValue
		switch (type.type) {
			case 'integer':
				decoded = storedInteger(value)
				break
			case 'boolean': {
				const integer = storedInteger(value)
				if (integer !== 0 && integer !== 1) invalid()
				decoded = integer === 1
				break
			}
			case 'decimal': {
				const integer = storedInteger(value)
				const digits = Math.abs(integer).toString().padStart(type.scale + 1, '0')
				const fraction = type.scale === 0 ? digits : `${digits.slice(0, -type.scale)}.${digits.slice(-type.scale)}`
				decoded = `${integer < 0 ? '-' : ''}${fraction}`
				break
			}
			case 'json': {
				if (typeof value !== 'string' || new TextEncoder().encode(value).byteLength > type.maxBytes) invalid()
				const result: unknown = JSON.parse(value)
				const json = jsonValueSchema.safeParse(result)
				if (!json.success) invalid()
				validateJson(json.data, 1, type.maxDepth)
				decoded = json.data
				break
			}
			default:
				if (typeof value !== 'string') invalid()
				decoded = value
		}
		encode(type, nullable, decoded)
		return decoded
	} catch {
		throw new DataModelError('incompatible-storage')
	}
}
