import { z } from 'zod'
import { DATA_LIMITS } from './limits.js'
import { fieldValuesSchema } from './mutation.js'
import { cursorSchema, nameSchema, relationDirectionSchema, rowVersionSchema, stableIdSchema, uniqueItems } from './primitives.js'

export const receiptChangeSchema = z.strictObject({
	key: nameSchema.nullable(),
	entityId: stableIdSchema,
	rowId: stableIdSchema,
	version: rowVersionSchema,
})
export const mutationReceiptSchema = z.strictObject({
	operationId: stableIdSchema,
	requestDigest: z.string().regex(/^[0-9a-f]{64}$/),
	changes: z.array(receiptChangeSchema).max(DATA_LIMITS.maxMutationRows)
		.refine(value => uniqueItems(value.flatMap(item => item.key === null ? [] : [item.key])), 'Duplicate receipt keys'),
	outboxIds: z.array(stableIdSchema).max(DATA_LIMITS.maxMutationRows).refine(uniqueItems, 'Duplicate outbox IDs'),
})

const rowShape = { rowId: stableIdSchema, version: rowVersionSchema, values: fieldValuesSchema }
const paginationShape = { count: z.int().nonnegative().nullable(), next: cursorSchema.nullable() }
const queryRowLeafSchema = z.strictObject({ ...rowShape, relations: z.array(z.never()).max(0) })
const queryRowInnerRelationSchema = z.strictObject({
	relationId: stableIdSchema,
	direction: relationDirectionSchema,
	rows: z.array(queryRowLeafSchema).max(DATA_LIMITS.maxPageSize),
	...paginationShape,
})
const queryRowInnerSchema = z.strictObject({
	...rowShape,
	relations: z.array(queryRowInnerRelationSchema).max(DATA_LIMITS.maxRelations)
		.refine(value => uniqueItems(value.map(item => `${item.relationId}:${item.direction}`)), 'Duplicate result relations'),
})
export const queryRowRelationSchema = z.strictObject({
	relationId: stableIdSchema,
	direction: relationDirectionSchema,
	rows: z.array(queryRowInnerSchema).max(DATA_LIMITS.maxPageSize),
	...paginationShape,
})
export const queryRowSchema = z.strictObject({
	...rowShape,
	relations: z.array(queryRowRelationSchema).max(DATA_LIMITS.maxRelations)
		.refine(value => uniqueItems(value.map(item => `${item.relationId}:${item.direction}`)), 'Duplicate result relations'),
})
export const queryPageSchema = z.strictObject({
	rows: z.array(queryRowSchema).max(DATA_LIMITS.maxPageSize),
	...paginationShape,
})
export const dataResultSchema = z.discriminatedUnion('type', [
	z.strictObject({ type: z.literal('query'), page: queryPageSchema }),
	z.strictObject({ type: z.literal('mutation'), receipt: mutationReceiptSchema }),
])

export type ReceiptChange = z.infer<typeof receiptChangeSchema>
export type MutationReceipt = z.infer<typeof mutationReceiptSchema>
export type QueryRowRelation = z.infer<typeof queryRowRelationSchema>
export type QueryRow = z.infer<typeof queryRowSchema>
export type QueryPage = z.infer<typeof queryPageSchema>
export type DataResult = z.infer<typeof dataResultSchema>
