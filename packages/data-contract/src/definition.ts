import { z } from 'zod'
import { DATA_LIMITS } from './limits.js'
import { entityAccessSchema, operandSchema, predicateSchema } from './policy.js'
import { fieldIdsSchema, nameSchema, stableIdSchema, uniqueIds, uniqueItems } from './primitives.js'
import { scalarSchema } from './scalar.js'

export const fieldSchema = z.strictObject({ id: stableIdSchema, name: nameSchema, scalar: scalarSchema, nullable: z.boolean() })
export const fieldSetSchema = z.strictObject({ id: stableIdSchema, fieldIds: fieldIdsSchema.refine(value => value.length > 0, 'Empty field set') })
export const entitySchema = z.strictObject({
	id: stableIdSchema,
	name: nameSchema,
	fields: z.array(fieldSchema).max(DATA_LIMITS.maxFieldsPerEntity).refine(uniqueIds, 'Duplicate field IDs'),
	unique: z.array(fieldSetSchema).max(DATA_LIMITS.maxFieldsPerEntity).refine(uniqueIds, 'Duplicate constraint IDs'),
	indexes: z.array(fieldSetSchema).max(DATA_LIMITS.maxFieldsPerEntity).refine(uniqueIds, 'Duplicate index IDs'),
})

export const relationSchema = z.strictObject({
	id: stableIdSchema,
	name: nameSchema,
	sourceEntityId: stableIdSchema,
	targetEntityId: stableIdSchema,
	cardinality: z.enum(['manyToOne', 'oneToOne', 'manyToMany']),
	required: z.boolean(),
	onDelete: z.enum(['restrict', 'unlink']),
	join: z.strictObject({ entityId: stableIdSchema, leftRelationId: stableIdSchema, rightRelationId: stableIdSchema }).nullable(),
}).superRefine((value, context) => {
	if (value.onDelete === 'unlink' && value.required) {
		context.addIssue({ code: 'custom', path: ['onDelete'], message: 'Unlink requires an optional relation' })
	}
	if ((value.cardinality === 'manyToMany') !== (value.join !== null)) {
		context.addIssue({ code: 'custom', path: ['join'], message: 'Join is required only for many-to-many relations' })
	}
})

export const actionInputSchema = z.strictObject({ name: nameSchema, scalar: scalarSchema, nullable: z.boolean() })
export const actionSchema = z.strictObject({
	id: stableIdSchema,
	name: nameSchema,
	permission: nameSchema,
	mode: z.enum(['read', 'write']),
	input: z.array(actionInputSchema).max(DATA_LIMITS.maxFieldsPerEntity).refine(
		value => uniqueItems(value.map(item => item.name)),
		'Duplicate input names',
	),
	access: z.array(entityAccessSchema).max(DATA_LIMITS.maxEntities).refine(
		value => uniqueItems(value.map(item => item.entityId)),
		'Duplicate entity access',
	),
	transitionIds: z.array(stableIdSchema).max(DATA_LIMITS.maxTransitions).refine(uniqueItems, 'Duplicate transition IDs'),
	integrationIds: z.array(stableIdSchema).max(DATA_LIMITS.maxRelations).refine(uniqueItems, 'Duplicate integration IDs'),
})

export const assignmentSchema = z.strictObject({ fieldId: stableIdSchema, value: operandSchema })
export const transitionSchema = z.strictObject({
	id: stableIdSchema,
	name: nameSchema,
	from: nameSchema,
	to: nameSchema,
	actionId: stableIdSchema,
	guard: predicateSchema,
	assignments: z.array(assignmentSchema).max(DATA_LIMITS.maxFieldsPerEntity)
		.refine(value => uniqueItems(value.map(item => item.fieldId)), 'Duplicate assignment fields'),
})
export const workflowSchema = z.strictObject({
	id: stableIdSchema,
	entityId: stableIdSchema,
	stateFieldId: stableIdSchema,
	initialState: nameSchema,
	states: z.array(nameSchema).min(1).max(DATA_LIMITS.maxEnumValues).refine(uniqueItems, 'Duplicate workflow states'),
	transitions: z.array(transitionSchema).max(DATA_LIMITS.maxTransitions).refine(uniqueIds, 'Duplicate transition IDs'),
})

export const dataDefinitionSchema = z.strictObject({
	formatVersion: z.literal(1),
	schemaRevisionId: stableIdSchema,
	kernelVersion: z.literal(1),
	entities: z.array(entitySchema).max(DATA_LIMITS.maxEntities).refine(uniqueIds, 'Duplicate entity IDs'),
	relations: z.array(relationSchema).max(DATA_LIMITS.maxRelations).refine(uniqueIds, 'Duplicate relation IDs'),
	actions: z.array(actionSchema).max(DATA_LIMITS.maxActions).refine(uniqueIds, 'Duplicate action IDs'),
	workflows: z.array(workflowSchema).max(DATA_LIMITS.maxEntities).refine(uniqueIds, 'Duplicate workflow IDs'),
}).refine(
	value => value.workflows.reduce((count, workflow) => count + workflow.transitions.length, 0) <= DATA_LIMITS.maxTransitions,
	'Too many transitions',
)

export type Field = z.infer<typeof fieldSchema>
export type FieldSet = z.infer<typeof fieldSetSchema>
export type Entity = z.infer<typeof entitySchema>
export type Relation = z.infer<typeof relationSchema>
export type ActionInput = z.infer<typeof actionInputSchema>
export type Action = z.infer<typeof actionSchema>
export type Assignment = z.infer<typeof assignmentSchema>
export type Transition = z.infer<typeof transitionSchema>
export type Workflow = z.infer<typeof workflowSchema>
export type DataDefinition = z.infer<typeof dataDefinitionSchema>
