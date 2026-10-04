import { z } from 'zod'
import { DATA_LIMITS } from './limits.js'

export const stableIdSchema = z.uuid()
export const nameSchema = z.string().min(1).max(DATA_LIMITS.maxNameLength)

export type JsonValue = z.JSONType
export type JsonObject = Record<string, JsonValue>

function isJsonProperty(descriptor: PropertyDescriptor | undefined, ancestors: Set<object>): boolean {
	if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor)) return false
	const value: unknown = descriptor.value
	return isJsonTree(value, ancestors)
}

function isJsonTree(value: unknown, ancestors: Set<object>): value is JsonValue {
	if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
	if (typeof value === 'number') return Number.isFinite(value)
	if (typeof value !== 'object' || ancestors.has(value)) return false
	ancestors.add(value)
	const keys = Reflect.ownKeys(value)
	if (Array.isArray(value)) {
		if (Object.getPrototypeOf(value) !== Array.prototype || keys.length !== value.length + 1) return false
		for (let index = 0; index < value.length; index++) {
			if (!isJsonProperty(Object.getOwnPropertyDescriptor(value, String(index)), ancestors)) return false
		}
	} else {
		const prototype: unknown = Object.getPrototypeOf(value)
		if (prototype !== Object.prototype && prototype !== null) return false
		for (const key of keys) {
			if (typeof key !== 'string' || !isJsonProperty(Object.getOwnPropertyDescriptor(value, key), ancestors)) return false
		}
	}
	ancestors.delete(value)
	return true
}

function isJsonValue(value: unknown): value is JsonValue {
	try {
		return isJsonTree(value, new Set())
	} catch {
		return false
	}
}

function isJsonObject(value: unknown): value is JsonObject {
	try {
		return value !== null && typeof value === 'object' && !Array.isArray(value) && isJsonValue(value)
	} catch {
		return false
	}
}

export const jsonValueSchema = z.unknown().meta({
	anyOf: [{ type: 'null' }, { type: 'boolean' }, { type: 'number' }, { type: 'string' }, { type: 'array' }, { type: 'object' }],
}).transform((value, context) => {
	if (isJsonValue(value)) return value
	context.addIssue({ code: 'custom', message: 'Invalid JSON value' })
	return z.NEVER
})
export const jsonObjectSchema = z.unknown().meta({ type: 'object', additionalProperties: true }).transform((value, context) => {
	if (isJsonObject(value)) return value
	context.addIssue({ code: 'custom', message: 'Invalid JSON object' })
	return z.NEVER
})
export const rowVersionSchema = z.int().positive()
export const cursorSchema = z.string().min(1).max(DATA_LIMITS.maxCursorLength)
export const idempotencyKeySchema = z.string().min(1).max(DATA_LIMITS.maxIdempotencyKeyLength).regex(/^[\x21-\x7e]+$/)
export const relationDirectionSchema = z.enum(['forward', 'inverse'])

export type RelationDirection = z.infer<typeof relationDirectionSchema>

export function uniqueItems<T>(items: readonly T[]): boolean {
	return new Set(items).size === items.length
}

export function uniqueIds<T extends { id: string }>(items: readonly T[]): boolean {
	return uniqueItems(items.map(item => item.id))
}

export const fieldIdsSchema = z.array(stableIdSchema).max(DATA_LIMITS.maxFieldsPerEntity).refine(uniqueItems, 'Duplicate field IDs')
export const relationIdsSchema = z.array(stableIdSchema).max(DATA_LIMITS.maxRelations).refine(uniqueItems, 'Duplicate relation IDs')
