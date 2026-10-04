import type { Action, DataDefinition, EntityAccess, Query } from '../index.js'

export function id(value: number): string {
	return `00000000-0000-4000-8000-${value.toString(16).padStart(12, '0')}`
}

export function access(entityId: string, fieldIds: string[]): EntityAccess {
	return {
		entityId,
		operations: ['read', 'create', 'update'],
		readFields: fieldIds,
		writeFields: fieldIds,
		filterFields: fieldIds,
		orderFields: fieldIds,
		where: { all: [] },
	}
}

export function inventoryDefinition(): DataDefinition {
	return {
		formatVersion: 1,
		schemaRevisionId: id(1),
		kernelVersion: 1,
		entities: [
			{
				id: id(10),
				name: 'Equipment inventory',
				fields: [
					{ id: id(11), name: 'Serial number', scalar: { type: 'text', maxLength: 200 }, nullable: false },
					{ id: id(12), name: 'Available', scalar: { type: 'boolean' }, nullable: false },
				],
				unique: [{ id: id(13), fieldIds: [id(11)] }],
				indexes: [],
			},
			{
				id: id(20),
				name: 'Equipment loans',
				fields: [
					{ id: id(21), name: 'Borrower', scalar: { type: 'text', maxLength: 100 }, nullable: false },
					{ id: id(22), name: 'Loan status', scalar: { type: 'enum', values: ['requested', 'lent', 'returned'] }, nullable: false },
					{ id: id(23), name: 'Return deadline', scalar: { type: 'time' }, nullable: true },
				],
				unique: [],
				indexes: [{ id: id(24), fieldIds: [id(21), id(22)] }],
			},
		],
		relations: [{
			id: id(30),
			name: 'Loaned equipment',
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
			access: [{
				...access(id(20), [id(21), id(22), id(23)]),
				where: { all: [{ fieldId: id(21), op: 'eq', value: { type: 'actorId' } }] },
			}],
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

export function trainingDefinition(): DataDefinition {
	const action: Action = {
		id: id(140),
		name: 'Complete course',
		permission: 'training.complete',
		mode: 'write',
		input: [{ name: 'score', scalar: { type: 'decimal', precision: 5, scale: 2 }, nullable: false }],
		access: [access(id(120), [id(121), id(122)])],
		transitionIds: [id(151)],
		integrationIds: [id(160)],
	}
	return {
		formatVersion: 1,
		schemaRevisionId: id(101),
		kernelVersion: 1,
		entities: [
			{
				id: id(110),
				name: 'Courses',
				fields: [
					{ id: id(111), name: 'Title', scalar: { type: 'text', maxLength: 500 }, nullable: false },
					{ id: id(112), name: 'Seats', scalar: { type: 'integer', min: 1, max: 1000 }, nullable: false },
					{ id: id(113), name: 'Content settings', scalar: { type: 'json', maxBytes: 4096, maxDepth: 4 }, nullable: true },
				],
				unique: [],
				indexes: [],
			},
			{
				id: id(120),
				name: 'Enrollments',
				fields: [
					{ id: id(121), name: 'Progress', scalar: { type: 'enum', values: ['enrolled', 'complete'] }, nullable: false },
					{ id: id(122), name: 'Score', scalar: { type: 'decimal', precision: 5, scale: 2 }, nullable: true },
				],
				unique: [],
				indexes: [],
			},
			{
				id: id(130),
				name: 'Learners',
				fields: [{ id: id(131), name: 'Display name', scalar: { type: 'text', maxLength: 100 }, nullable: false }],
				unique: [],
				indexes: [],
			},
		],
		relations: [
			{
				id: id(171),
				name: 'Course',
				sourceEntityId: id(120),
				targetEntityId: id(110),
				cardinality: 'manyToOne',
				required: true,
				onDelete: 'restrict',
				join: null,
			},
			{
				id: id(172),
				name: 'Learner',
				sourceEntityId: id(120),
				targetEntityId: id(130),
				cardinality: 'manyToOne',
				required: true,
				onDelete: 'restrict',
				join: null,
			},
			{
				id: id(173),
				name: 'Course learners',
				sourceEntityId: id(110),
				targetEntityId: id(130),
				cardinality: 'manyToMany',
				required: false,
				onDelete: 'unlink',
				join: { entityId: id(120), leftRelationId: id(171), rightRelationId: id(172) },
			},
		],
		actions: [action],
		workflows: [{
			id: id(150),
			entityId: id(120),
			stateFieldId: id(121),
			initialState: 'enrolled',
			states: ['enrolled', 'complete'],
			transitions: [{
				id: id(151),
				name: 'Complete',
				from: 'enrolled',
				to: 'complete',
				actionId: id(140),
				guard: { all: [{ fieldId: id(122), op: 'gte', value: { type: 'literal', value: '80.00' } }] },
				assignments: [{ fieldId: id(122), value: { type: 'input', name: 'score' } }],
			}],
		}],
	}
}

export function query(): Query {
	return {
		entityId: id(20),
		fields: [id(21), id(22)],
		where: { all: [{ fieldId: id(21), op: 'eq', value: { type: 'actorId' } }] },
		orderBy: [{ fieldId: id(23), direction: 'asc' }],
		relations: [],
		page: { limit: 25, cursor: null },
		count: false,
	}
}
