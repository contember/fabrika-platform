import { z } from 'zod'
import { DATA_LIMITS } from './limits.js'
import { fieldIdsSchema, jsonValueSchema, nameSchema, stableIdSchema, uniqueItems } from './primitives.js'

export const operandSchema = z.discriminatedUnion('type', [
	z.strictObject({ type: z.literal('literal'), value: jsonValueSchema }),
	z.strictObject({ type: z.literal('input'), name: nameSchema }),
	z.strictObject({ type: z.literal('actorId') }),
])

export const clauseSchema = z.strictObject({
	fieldId: stableIdSchema,
	op: z.enum(['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'in', 'isNull']),
	value: operandSchema,
})

export const predicateSchema = z.strictObject({ all: z.array(clauseSchema).max(DATA_LIMITS.maxPredicateClauses) })
export const entityAccessSchema = z.strictObject({
	entityId: stableIdSchema,
	operations: z.array(z.enum(['read', 'create', 'update', 'delete'])).max(4).refine(uniqueItems, 'Duplicate operations'),
	readFields: fieldIdsSchema,
	writeFields: fieldIdsSchema,
	filterFields: fieldIdsSchema,
	orderFields: fieldIdsSchema,
	where: predicateSchema,
})

export type Operand = z.infer<typeof operandSchema>
export type Clause = z.infer<typeof clauseSchema>
export type Predicate = z.infer<typeof predicateSchema>
export type EntityAccess = z.infer<typeof entityAccessSchema>
