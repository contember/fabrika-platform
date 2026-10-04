import { describe, expect, test } from 'bun:test'
import {
	actionSchema,
	DATA_LIMITS,
	dataDefinitionSchema,
	entitySchema,
	fieldSchema,
	operandSchema,
	predicateSchema,
	relationSchema,
	type Scalar,
	scalarSchema,
	workflowSchema,
} from '../index.js'
import { id, inventoryDefinition, trainingDefinition } from './fixtures.js'

describe('version-1 model boundary', () => {
	test.each([
		{ label: 'equipment inventory and loans', definition: inventoryDefinition() },
		{ label: 'training and course enrollment', definition: trainingDefinition() },
	])('preserves stable IDs and source meaning for $label', ({ definition }) => {
		expect(dataDefinitionSchema.parse(JSON.parse(JSON.stringify(definition)))).toEqual(definition)
		const renamed = { ...definition, entities: definition.entities.map(entity => ({ ...entity, name: `Renamed ${entity.name}` })) }
		expect(dataDefinitionSchema.parse(renamed).entities.map(entity => entity.id)).toEqual(definition.entities.map(entity => entity.id))
	})

	test('accepts all seven scalar kinds across unrelated models', () => {
		const models = [inventoryDefinition(), trainingDefinition()].map(definition => dataDefinitionSchema.parse(definition))
		const kinds = models.flatMap(model => model.entities.flatMap(entity => entity.fields.map(field => field.scalar.type)))
		expect(new Set(kinds)).toEqual(new Set(['text', 'integer', 'boolean', 'decimal', 'time', 'enum', 'json']))
	})

	test('accepts exact scalar boundaries without coercion', () => {
		const scalars: Scalar[] = [
			{ type: 'text', maxLength: 32_000 },
			{ type: 'integer', min: -2_147_483_648, max: 2_147_483_647 },
			{ type: 'decimal', precision: 15, scale: 6 },
			{ type: 'json', maxBytes: 16_384, maxDepth: 8 },
		]
		for (const scalar of scalars) expect(scalarSchema.parse(scalar)).toEqual(scalar)
	})

	test.each([
		{ type: 'text', maxLength: 0 },
		{ type: 'text', maxLength: 32_001 },
		{ type: 'text', maxLength: '100' },
		{ type: 'integer', min: 2, max: 1 },
		{ type: 'integer', min: -2_147_483_649, max: 1 },
		{ type: 'integer', min: 0, max: 1.5 },
		{ type: 'decimal', precision: 2, scale: 3 },
		{ type: 'decimal', precision: 16, scale: 6 },
		{ type: 'decimal', precision: 10, scale: 7 },
		{ type: 'enum', values: [] },
		{ type: 'enum', values: ['same', 'same'] },
		{ type: 'enum', values: [''] },
		{ type: 'json', maxBytes: 16_385, maxDepth: 8 },
		{ type: 'json', maxBytes: 1, maxDepth: 9 },
		{ type: 'boolean', sql: 'DROP TABLE records' },
		{ type: 'javascript', source: 'return true' },
	])('rejects invalid or executable scalar %j', scalar => {
		expect(scalarSchema.safeParse(scalar).success).toBe(false)
	})

	test('rejects unknown properties at model, field, action and predicate boundaries', () => {
		const definition = inventoryDefinition()
		expect(dataDefinitionSchema.safeParse({ ...definition, operatorCeiling: 'disabled' }).success).toBe(false)
		expect(fieldSchema.safeParse({ id: id(1), name: 'Computed', scalar: { type: 'boolean' }, nullable: false, expression: 'process.env' }).success)
			.toBe(false)
		for (const action of definition.actions) expect(actionSchema.safeParse({ ...action, grantRoles: ['admin'] }).success).toBe(false)
		expect(predicateSchema.safeParse({ all: [], sql: '1=1' }).success).toBe(false)
		expect(operandSchema.safeParse({ type: 'actorId', actorId: id(1) }).success).toBe(false)
	})

	test('rejects duplicate local IDs, field sets, inputs and workflow states', () => {
		const definition = inventoryDefinition()
		expect(dataDefinitionSchema.safeParse({ ...definition, entities: [...definition.entities, ...definition.entities] }).success).toBe(false)
		for (const entity of definition.entities) {
			expect(entitySchema.safeParse({ ...entity, fields: [...entity.fields, ...entity.fields] }).success).toBe(false)
			expect(entitySchema.safeParse({ ...entity, unique: [{ id: id(900), fieldIds: [id(11), id(11)] }] }).success).toBe(false)
		}
		for (const action of definition.actions) {
			expect(actionSchema.safeParse({ ...action, input: [...action.input, ...action.input] }).success).toBe(false)
		}
		for (const workflow of definition.workflows) {
			expect(workflowSchema.safeParse({ ...workflow, states: ['requested', 'requested'] }).success).toBe(false)
		}
	})

	test('bounds model resources and the total transitions across workflows', () => {
		const definition = inventoryDefinition()
		const entity = definition.entities.find(item => item.id === id(10))
		const workflow = definition.workflows.find(item => item.id === id(50))
		const transition = workflow?.transitions.find(item => item.id === id(51))
		if (!entity || !workflow || !transition) throw new Error('Missing inventory fixture')
		expect(
			dataDefinitionSchema.safeParse({
				...definition,
				entities: Array.from({ length: DATA_LIMITS.maxEntities + 1 }, (_, index) => ({ ...entity, id: id(1000 + index) })),
			}).success,
		).toBe(false)
		expect(
			dataDefinitionSchema.safeParse({
				...definition,
				workflows: [0, 1].map(index => ({
					...workflow,
					id: id(2000 + index),
					transitions: Array.from({ length: 65 }, (_, offset) => ({ ...transition, id: id(3000 + index * 65 + offset) })),
				})),
			}).success,
		).toBe(false)
		expect(
			predicateSchema.safeParse({
				all: Array.from({ length: 65 }, () => ({ fieldId: id(11), op: 'eq', value: { type: 'literal', value: true } })),
			}).success,
		).toBe(false)
	})

	test('leaves foreign-reference and workflow semantic validation to the core', () => {
		const definition = inventoryDefinition()
		const structurallyValid = { ...definition, workflows: definition.workflows.map(workflow => ({ ...workflow, entityId: id(9999) })) }
		expect(dataDefinitionSchema.safeParse(structurallyValid).success).toBe(true)
	})
})

describe('relation shapes', () => {
	const direct = {
		id: id(30),
		name: 'Related records',
		sourceEntityId: id(20),
		targetEntityId: id(10),
		cardinality: 'manyToOne',
		required: false,
		onDelete: 'unlink',
		join: null,
	}
	const join = { entityId: id(120), leftRelationId: id(171), rightRelationId: id(172) }

	test('accepts direct and explicit join relations', () => {
		expect(relationSchema.safeParse(direct).success).toBe(true)
		expect(relationSchema.safeParse({ ...direct, cardinality: 'oneToOne' }).success).toBe(true)
		expect(relationSchema.safeParse({ ...direct, cardinality: 'manyToMany', join }).success).toBe(true)
	})

	test.each([
		{ ...direct, required: true },
		{ ...direct, join },
		{ ...direct, cardinality: 'manyToMany' },
		{ ...direct, cardinality: 'oneToMany' },
		{ ...direct, onDelete: 'cascade' },
		{ ...direct, targetTable: 'users' },
	])('rejects invalid relation %j', relation => {
		expect(relationSchema.safeParse(relation).success).toBe(false)
	})
})
