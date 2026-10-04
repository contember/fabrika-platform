import { z } from 'zod'
import { DATA_LIMITS } from './limits.js'

export const stableIdSchema = z.uuid()
export const nameSchema = z.string().min(1).max(DATA_LIMITS.maxNameLength)
export const jsonValueSchema = z.json()
export const jsonObjectSchema = z.record(z.string(), jsonValueSchema)
export const rowVersionSchema = z.int().positive()
export const cursorSchema = z.string().min(1).max(DATA_LIMITS.maxCursorLength)
export const idempotencyKeySchema = z.string().min(1).max(DATA_LIMITS.maxIdempotencyKeyLength).regex(/^[\x21-\x7e]+$/)
export const relationDirectionSchema = z.enum(['forward', 'inverse'])

export type JsonValue = z.infer<typeof jsonValueSchema>
export type JsonObject = z.infer<typeof jsonObjectSchema>
export type RelationDirection = z.infer<typeof relationDirectionSchema>

export function uniqueItems<T>(items: readonly T[]): boolean {
	return new Set(items).size === items.length
}

export function uniqueIds<T extends { id: string }>(items: readonly T[]): boolean {
	return uniqueItems(items.map(item => item.id))
}

export const fieldIdsSchema = z.array(stableIdSchema).max(DATA_LIMITS.maxFieldsPerEntity).refine(uniqueItems, 'Duplicate field IDs')
export const relationIdsSchema = z.array(stableIdSchema).max(DATA_LIMITS.maxRelations).refine(uniqueItems, 'Duplicate relation IDs')
