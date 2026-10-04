import { z } from 'zod'
import { DATA_LIMITS } from './limits.js'
import { predicateSchema } from './policy.js'
import { cursorSchema, fieldIdsSchema, type RelationDirection, relationDirectionSchema, stableIdSchema, uniqueItems } from './primitives.js'

export const orderBySchema = z.strictObject({ fieldId: stableIdSchema, direction: z.enum(['asc', 'desc']) })
export const queryPageRequestSchema = z.strictObject({
	limit: z.int().positive().max(DATA_LIMITS.maxPageSize).default(DATA_LIMITS.defaultPageSize),
	cursor: cursorSchema.nullable(),
})

const queryShape = {
	entityId: stableIdSchema,
	byIds: z.array(stableIdSchema).min(1).max(100).refine(uniqueItems, 'Duplicate row IDs').optional(),
	fields: fieldIdsSchema,
	where: predicateSchema,
	orderBy: z.array(orderBySchema).max(DATA_LIMITS.maxFieldsPerEntity)
		.refine(value => uniqueItems(value.map(item => item.fieldId)), 'Duplicate ordering fields'),
	page: queryPageRequestSchema,
	count: z.boolean(),
}

function queryWithRelations<T extends z.ZodType<{ relationId: string; direction: RelationDirection }>>(relation: T) {
	return z.strictObject({
		...queryShape,
		relations: z.array(relation).max(DATA_LIMITS.maxRelations)
			.refine(value => uniqueItems(value.map(item => `${item.relationId}:${item.direction}`)), 'Duplicate relation selections'),
	})
}

const queryLeafSchema = z.strictObject({ ...queryShape, relations: z.array(z.never()).max(0) })
const queryInnerRelationSchema = z.strictObject({ relationId: stableIdSchema, direction: relationDirectionSchema, query: queryLeafSchema })
const queryInnerSchema = queryWithRelations(queryInnerRelationSchema)
export const queryRelationSchema = z.strictObject({ relationId: stableIdSchema, direction: relationDirectionSchema, query: queryInnerSchema })
const boundedQuerySchema = queryWithRelations(queryRelationSchema)

export const querySchema = boundedQuerySchema.superRefine((value, context) => {
	const pending: z.infer<typeof boundedQuerySchema>[] = [value]
	let nodes = 0
	let selectedFields = 0
	while (pending.length > 0) {
		const node = pending.pop()
		if (!node) break
		nodes += 1
		selectedFields += node.fields.length
		pending.push(...node.relations.map(relation => relation.query))
	}
	if (nodes > DATA_LIMITS.maxQueryNodes) context.addIssue({ code: 'custom', message: 'Too many query nodes' })
	if (selectedFields > DATA_LIMITS.maxQuerySelectedFields) context.addIssue({ code: 'custom', message: 'Too many selected fields' })
})

export type OrderBy = z.infer<typeof orderBySchema>
export type QueryPageRequest = z.infer<typeof queryPageRequestSchema>
export type QueryRelation = z.infer<typeof queryRelationSchema>
export type Query = z.infer<typeof querySchema>
