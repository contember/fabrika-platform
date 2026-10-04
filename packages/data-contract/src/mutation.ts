import { z } from 'zod'
import { DATA_LIMITS } from './limits.js'
import { idempotencyKeySchema, jsonValueSchema, nameSchema, rowVersionSchema, stableIdSchema, uniqueItems } from './primitives.js'

export const fieldValueSchema = z.strictObject({ fieldId: stableIdSchema, value: jsonValueSchema })
export const targetRefSchema = z.union([
	z.strictObject({ rowId: stableIdSchema, expectedVersion: rowVersionSchema }),
	z.strictObject({ createdKey: nameSchema }),
])
export const relationLinkSchema = z.strictObject({
	relationId: stableIdSchema,
	targets: z.array(targetRefSchema).max(DATA_LIMITS.maxMutationRows)
		.refine(value => uniqueItems(value.map(item => 'rowId' in item ? `row:${item.rowId}` : `key:${item.createdKey}`)), 'Duplicate relation targets'),
})

export const fieldValuesSchema = z.array(fieldValueSchema).max(DATA_LIMITS.maxFieldsPerEntity)
	.refine(value => uniqueItems(value.map(item => item.fieldId)), 'Duplicate value fields')
const linksSchema = z.array(relationLinkSchema).max(DATA_LIMITS.maxRelations)
	.refine(value => uniqueItems(value.map(item => item.relationId)), 'Duplicate relation links')

export const mutationSchema = z.discriminatedUnion('type', [
	z.strictObject({ type: z.literal('create'), key: nameSchema, entityId: stableIdSchema, values: fieldValuesSchema, links: linksSchema }),
	z.strictObject({
		type: z.literal('update'),
		entityId: stableIdSchema,
		rowId: stableIdSchema,
		expectedVersion: rowVersionSchema,
		values: fieldValuesSchema,
		links: linksSchema,
	}),
	z.strictObject({ type: z.literal('delete'), entityId: stableIdSchema, rowId: stableIdSchema, expectedVersion: rowVersionSchema }),
])

export const mutateCommandSchema = z.strictObject({
	type: z.literal('mutate'),
	idempotencyKey: idempotencyKeySchema,
	steps: z.array(mutationSchema).min(1).max(DATA_LIMITS.maxMutationSteps)
		.refine(value => uniqueItems(value.filter(item => item.type === 'create').map(item => item.key)), 'Duplicate create keys'),
})
export const transitionCommandSchema = z.strictObject({
	type: z.literal('transition'),
	idempotencyKey: idempotencyKeySchema,
	transitionId: stableIdSchema,
	rowId: stableIdSchema,
	expectedVersion: rowVersionSchema,
})

export type FieldValue = z.infer<typeof fieldValueSchema>
export type TargetRef = z.infer<typeof targetRefSchema>
export type RelationLink = z.infer<typeof relationLinkSchema>
export type Mutation = z.infer<typeof mutationSchema>
export type MutateCommand = z.infer<typeof mutateCommandSchema>
export type TransitionCommand = z.infer<typeof transitionCommandSchema>
