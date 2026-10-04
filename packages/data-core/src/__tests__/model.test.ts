import type { DataDefinition, EntityAccess, Field, Relation } from '@fabrika/data-contract'
import { describe, expect, test } from 'bun:test'
import { columnName, DataModelError, relationName, tableName, validateDataDefinition } from '../index.js'

function id(value: number): string {
	return `00000000-0000-4000-8000-${value.toString(16).padStart(12, '0')}`
}

function item<T>(value: T | undefined): T {
	if (value === undefined) throw new Error('Missing fixture item')
	return value
}

function access(entityId: string, fields: string[]): EntityAccess {
	return {
		entityId,
		operations: ['read', 'create', 'update'],
		readFields: fields,
		writeFields: fields,
		filterFields: fields,
		orderFields: fields,
		where: { all: [] },
	}
}

function loans(): DataDefinition {
	return {
		formatVersion: 1,
		kernelVersion: 1,
		schemaRevisionId: id(1),
		entities: [
			{
				id: id(10),
				name: 'Equipment',
				fields: [{ id: id(11), name: 'Serial number', scalar: { type: 'text', maxLength: 100 }, nullable: false }],
				unique: [{ id: id(12), fieldIds: [id(11)] }],
				indexes: [],
			},
			{
				id: id(20),
				name: 'Loans',
				fields: [
					{ id: id(21), name: 'Borrower', scalar: { type: 'text', maxLength: 100 }, nullable: false },
					{ id: id(22), name: 'State', scalar: { type: 'enum', values: ['requested', 'lent', 'returned'] }, nullable: false },
					{ id: id(23), name: 'Deadline', scalar: { type: 'time' }, nullable: true },
				],
				unique: [],
				indexes: [{ id: id(24), fieldIds: [id(21), id(22)] }],
			},
		],
		relations: [{
			id: id(30),
			name: 'Equipment',
			sourceEntityId: id(20),
			targetEntityId: id(10),
			cardinality: 'manyToOne',
			required: true,
			onDelete: 'restrict',
			join: null,
		}],
		actions: [{
			id: id(40),
			name: 'Lend equipment',
			permission: 'equipment.lend',
			mode: 'write',
			input: [{ name: 'deadline', scalar: { type: 'time' }, nullable: false }],
			access: [{ ...access(id(20), [id(21), id(22), id(23)]), where: { all: [{ fieldId: id(21), op: 'eq', value: { type: 'actorId' } }] } }],
			transitionIds: [id(51)],
			integrationIds: [],
		}],
		workflows: [{
			id: id(50),
			entityId: id(20),
			stateFieldId: id(22),
			initialState: 'requested',
			states: ['requested', 'lent', 'returned'],
			transitions: [{
				id: id(51),
				name: 'Lend',
				from: 'requested',
				to: 'lent',
				actionId: id(40),
				guard: { all: [{ fieldId: id(22), op: 'eq', value: { type: 'literal', value: 'requested' } }] },
				assignments: [{ fieldId: id(23), value: { type: 'input', name: 'deadline' } }],
			}],
		}],
	}
}

function approvals(): DataDefinition {
	const reference = (value: number, target: number): Relation => ({
		id: id(value),
		name: 'Reference',
		sourceEntityId: id(120),
		targetEntityId: id(target),
		cardinality: 'manyToOne',
		required: true,
		onDelete: 'restrict',
		join: null,
	})
	const fields: Field[] = [
		{ id: id(121), name: 'State', scalar: { type: 'enum', values: ['pending', 'approved'] }, nullable: false },
		{ id: id(122), name: 'Amount', scalar: { type: 'decimal', precision: 12, scale: 2 }, nullable: false },
	]
	return {
		formatVersion: 1,
		kernelVersion: 1,
		schemaRevisionId: id(101),
		entities: [
			{
				id: id(110),
				name: 'Purchases',
				fields: [{ id: id(111), name: 'Description', scalar: { type: 'text', maxLength: 100 }, nullable: false }],
				unique: [],
				indexes: [],
			},
			{ id: id(120), name: 'Approval records', fields, unique: [], indexes: [] },
			{
				id: id(130),
				name: 'Approvers',
				fields: [{ id: id(131), name: 'Actor', scalar: { type: 'text', maxLength: 100 }, nullable: false }],
				unique: [],
				indexes: [],
			},
		],
		relations: [reference(171, 110), reference(172, 130), {
			id: id(173),
			name: 'Purchase approvers',
			sourceEntityId: id(110),
			targetEntityId: id(130),
			cardinality: 'manyToMany',
			required: false,
			onDelete: 'unlink',
			join: { entityId: id(120), leftRelationId: id(171), rightRelationId: id(172) },
		}],
		actions: [{
			id: id(140),
			name: 'Approve',
			permission: 'purchases.approve',
			mode: 'write',
			input: [{ name: 'amount', scalar: { type: 'decimal', precision: 10, scale: 2 }, nullable: false }],
			access: [access(id(120), [id(121), id(122)])],
			transitionIds: [id(151)],
			integrationIds: [],
		}],
		workflows: [{
			id: id(150),
			entityId: id(120),
			stateFieldId: id(121),
			initialState: 'pending',
			states: ['pending', 'approved'],
			transitions: [{
				id: id(151),
				name: 'Approve',
				from: 'pending',
				to: 'approved',
				actionId: id(140),
				guard: { all: [{ fieldId: id(122), op: 'lte', value: { type: 'literal', value: '10000.00' } }] },
				assignments: [{ fieldId: id(122), value: { type: 'input', name: 'amount' } }],
			}],
		}],
	}
}

describe('semantic model boundary', () => {
	test('accepts two distinct multi-entity models and returns independent parsed DTOs', () => {
		for (const definition of [loans(), approvals()]) {
			const parsed = validateDataDefinition(definition)
			expect(parsed).toEqual(definition)
			expect(parsed).not.toBe(definition)
			expect(parsed.entities).not.toBe(definition.entities)
		}
	})

	const invalidModels: { name: string; mutate: (definition: DataDefinition) => void }[] = [
		{
			name: 'global entity/field ID collision',
			mutate: value => {
				item(value.entities[0]).id = id(21)
			},
		},
		{
			name: 'global field/constraint ID collision',
			mutate: value => {
				item(item(value.entities[0]).unique[0]).id = id(21)
			},
		},
		{
			name: 'global action/transition ID collision',
			mutate: value => {
				item(value.actions[0]).id = id(51)
			},
		},
		{
			name: 'uppercase UUID',
			mutate: value => {
				value.schemaRevisionId = '00000000-0000-4000-8000-0000000000AB'
			},
		},
		{
			name: 'foreign field in local index',
			mutate: value => {
				item(item(value.entities[0]).unique[0]).fieldIds = [id(21)]
			},
		},
		{
			name: 'unknown relation target',
			mutate: value => {
				item(value.relations[0]).targetEntityId = id(999)
			},
		},
		{
			name: 'unknown access entity',
			mutate: value => {
				item(item(value.actions[0]).access[0]).entityId = id(999)
			},
		},
		{
			name: 'unknown write field',
			mutate: value => {
				item(item(value.actions[0]).access[0]).writeFields.push(id(999))
			},
		},
		{
			name: 'hidden filter field',
			mutate: value => {
				item(item(value.actions[0]).access[0]).readFields = [id(22), id(23)]
			},
		},
		{
			name: 'hidden order field',
			mutate: value => {
				const scope = item(item(value.actions[0]).access[0])
				scope.readFields = [id(21), id(22)]
				scope.filterFields = [id(21), id(22)]
			},
		},
		{
			name: 'unapproved predicate field',
			mutate: value => {
				item(item(value.actions[0]).access[0]).where.all.push({ fieldId: id(11), op: 'eq', value: { type: 'literal', value: 'secret' } })
			},
		},
		{
			name: 'wrong actor ID type',
			mutate: value => {
				item(item(value.actions[0]).access[0]).where = { all: [{ fieldId: id(23), op: 'eq', value: { type: 'actorId' } }] }
			},
		},
		{
			name: 'nullable test on required field',
			mutate: value => {
				item(item(value.actions[0]).access[0]).where = { all: [{ fieldId: id(21), op: 'isNull', value: { type: 'literal', value: true } }] }
			},
		},
		{
			name: 'null ordered operand',
			mutate: value => {
				item(item(value.actions[0]).access[0]).where = { all: [{ fieldId: id(23), op: 'lt', value: { type: 'literal', value: null } }] }
			},
		},
		{
			name: 'read action with mutation effects',
			mutate: value => {
				item(value.actions[0]).mode = 'read'
			},
		},
		{
			name: 'missing workflow initial state',
			mutate: value => {
				item(value.workflows[0]).initialState = 'unknown'
			},
		},
		{
			name: 'workflow states differ from enum',
			mutate: value => {
				item(value.workflows[0]).states.push('unknown')
			},
		},
		{
			name: 'nullable workflow state',
			mutate: value => {
				item(item(value.entities[1]).fields[1]).nullable = true
			},
		},
		{
			name: 'unknown transition source',
			mutate: value => {
				item(item(value.workflows[0]).transitions[0]).from = 'unknown'
			},
		},
		{
			name: 'missing reciprocal transition declaration',
			mutate: value => {
				item(value.actions[0]).transitionIds = []
			},
		},
		{
			name: 'unknown assignment input',
			mutate: value => {
				item(item(item(value.workflows[0]).transitions[0]).assignments[0]).value = { type: 'input', name: 'missing' }
			},
		},
		{
			name: 'wrong assignment scalar type',
			mutate: value => {
				item(item(value.actions[0]).input[0]).scalar = { type: 'text', maxLength: 100 }
			},
		},
		{
			name: 'unapproved assignment field',
			mutate: value => {
				item(item(value.actions[0]).access[0]).writeFields = [id(21)]
			},
		},
		{
			name: 'direct state assignment',
			mutate: value => {
				item(item(value.workflows[0]).transitions[0]).assignments = [{ fieldId: id(22), value: { type: 'literal', value: 'lent' } }]
			},
		},
		{
			name: 'wildcard permission',
			mutate: value => {
				item(value.actions[0]).permission = 'equipment.*'
			},
		},
		{
			name: 'IAM admin permission',
			mutate: value => {
				item(value.actions[0]).permission = 'iam.admin'
			},
		},
	]
	for (const { name, mutate } of invalidModels) {
		test(`rejects ${name}`, () => {
			const definition = loans()
			mutate(definition)
			expect(() => validateDataDefinition(definition)).toThrow(new DataModelError('invalid-definition'))
		})
	}

	test('rejects JSON indexes, filters and sorting', () => {
		for (const kind of ['index', 'filter', 'order']) {
			const definition = loans()
			const entity = item(definition.entities[1])
			entity.fields.push({ id: id(25), name: 'Settings', scalar: { type: 'json', maxBytes: 100, maxDepth: 2 }, nullable: true })
			expect(validateDataDefinition(definition)).toEqual(definition)
			const scope = item(item(definition.actions[0]).access[0])
			scope.readFields.push(id(25))
			if (kind === 'index') entity.indexes.push({ id: id(26), fieldIds: [id(25)] })
			if (kind === 'filter') scope.filterFields.push(id(25))
			if (kind === 'order') scope.orderFields.push(id(25))
			expect(() => validateDataDefinition(definition)).toThrow('invalid-definition')
		}
	})

	test('accepts a read-only action with explicit projections and predicates', () => {
		const definition = loans()
		definition.workflows = []
		const action = item(definition.actions[0])
		action.mode = 'read'
		action.transitionIds = []
		const scope = item(action.access[0])
		scope.operations = ['read']
		scope.writeFields = []
		expect(validateDataDefinition(definition)).toEqual(definition)
	})

	test('rejects boolean ordering comparisons but permits equality, membership and nullable tests', () => {
		const definition = loans()
		const bool = item(item(definition.entities[1]).fields[0])
		bool.scalar = { type: 'boolean' }
		bool.nullable = true
		const scope = item(item(definition.actions[0]).access[0])
		scope.where = {
			all: [
				{ fieldId: bool.id, op: 'eq', value: { type: 'literal', value: true } },
				{ fieldId: bool.id, op: 'in', value: { type: 'literal', value: [true, false, null] } },
				{ fieldId: bool.id, op: 'isNull', value: { type: 'literal', value: false } },
			],
		}
		expect(validateDataDefinition(definition)).toEqual(definition)
		scope.where = { all: [{ fieldId: bool.id, op: 'gt', value: { type: 'literal', value: false } }] }
		expect(() => validateDataDefinition(definition)).toThrow('invalid-definition')
	})

	test('validates join endpoints without excluding custom join entity data', () => {
		const definition = approvals()
		expect(validateDataDefinition(definition)).toEqual(definition)
		item(definition.relations[1]).targetEntityId = id(110)
		expect(() => validateDataDefinition(definition)).toThrow('invalid-definition')
	})

	test('rejects optional, cyclic and reused join endpoint references', () => {
		for (
			const mutate of [
				(value: DataDefinition) => {
					item(value.relations[0]).required = false
				},
				(value: DataDefinition) => {
					const join = item(value.relations[2]).join
					if (join !== null) join.entityId = id(110)
				},
				(value: DataDefinition) => {
					const join = item(value.relations[2]).join
					if (join !== null) join.rightRelationId = join.leftRelationId
				},
			]
		) {
			const definition = approvals()
			mutate(definition)
			expect(() => validateDataDefinition(definition)).toThrow('invalid-definition')
		}
	})

	test('rejects cycles between otherwise valid join entity dependencies', () => {
		const definition = approvals()
		for (const [value, target] of [[180, 120], [181, 130]]) {
			if (value === undefined || target === undefined) throw new Error('Missing fixture endpoint')
			definition.relations.push({
				id: id(value),
				name: 'Nested reference',
				sourceEntityId: id(110),
				targetEntityId: id(target),
				cardinality: 'manyToOne',
				required: true,
				onDelete: 'restrict',
				join: null,
			})
		}
		definition.relations.push({
			id: id(182),
			name: 'Nested join',
			sourceEntityId: id(120),
			targetEntityId: id(130),
			cardinality: 'manyToMany',
			required: false,
			onDelete: 'unlink',
			join: { entityId: id(110), leftRelationId: id(180), rightRelationId: id(181) },
		})
		expect(() => validateDataDefinition(definition)).toThrow('invalid-definition')
	})

	test('supports ordinary self-referencing many-to-one models and arbitrary app permission namespaces', () => {
		const definition = loans()
		item(definition.relations[0]).targetEntityId = id(20)
		item(definition.actions[0]).permission = 'custom:warehouse/lend'
		item(item(definition.entities[1]).fields[0]).name = 'owner_id'
		expect(validateDataDefinition(definition)).toEqual(definition)
	})

	test('sanitizes shape and scalar validation failures', () => {
		const secret = 'private-row-value'
		const definition = loans()
		item(item(definition.workflows[0]).transitions[0]).assignments = [{ fieldId: id(23), value: { type: 'literal', value: secret } }]
		try {
			validateDataDefinition(definition)
			throw new Error('Expected validation failure')
		} catch (error) {
			expect(error).toBeInstanceOf(DataModelError)
			if (!(error instanceof DataModelError)) throw error
			expect(error.message).toBe('invalid-definition')
			expect(error.cause).toBeUndefined()
		}
		expect(() => validateDataDefinition({ sql: secret })).toThrow('invalid-definition')
	})
})

test('storage identifiers use stable IDs and reject display labels/noncanonical UUIDs', () => {
	expect(tableName(id(10))).toBe('e_0000000000004000800000000000000a')
	expect(columnName(id(11))).toBe('f_0000000000004000800000000000000b')
	expect(relationName(id(30))).toBe('r_0000000000004000800000000000001e')
	for (const value of ['owner_id', 'x; DROP TABLE e', id(10).toUpperCase()]) {
		expect(() => tableName(value)).toThrow('incompatible-storage')
	}
})
