import type { DataDefinition, Entity, Field } from '@fabrika/data-contract'
import { describe, expect, test } from 'bun:test'
import { columnName, planDataMigration, tableName } from '../index.js'

function id(value: number): string {
	return `00000000-0000-4000-8000-${value.toString(16).padStart(12, '0')}`
}

function definition(revision = 1): DataDefinition {
	return {
		formatVersion: 1,
		kernelVersion: 1,
		schemaRevisionId: id(revision),
		entities: [{
			id: id(10),
			name: 'Equipment',
			fields: [{ id: id(11), name: 'Serial', scalar: { type: 'text', maxLength: 100 }, nullable: true }],
			unique: [],
			indexes: [],
		}],
		relations: [],
		actions: [],
		workflows: [],
	}
}

function entity(value: DataDefinition): Entity {
	const result = value.entities[0]
	if (result === undefined) throw new Error('Missing fixture entity')
	return result
}

function field(value: DataDefinition): Field {
	const result = entity(value).fields[0]
	if (result === undefined) throw new Error('Missing fixture field')
	return result
}

describe('migration classification', () => {
	test('initial creation is additive even for required fields', () => {
		const target = definition()
		field(target).nullable = false
		expect(planDataMigration(null, target)).toEqual({
			fromRevisionId: null,
			toRevisionId: id(1),
			changes: [{ id: id(10), kind: 'entity-added', classification: 'additive' }],
			requiresBackfill: false,
			requiresRestoreWitness: false,
		})
	})

	test('revision changes alone do not produce physical changes', () => {
		expect(planDataMigration(definition(), definition(2)).changes).toEqual([])
	})

	test('display-label renames preserve physical identifiers', () => {
		const before = definition()
		const after = definition(2)
		entity(after).name = 'Renamed equipment'
		field(after).name = 'owner_id'
		const plan = planDataMigration(before, after)
		expect(plan.changes).toEqual([
			{ id: id(10), kind: 'label-changed', classification: 'additive' },
			{ id: id(11), kind: 'label-changed', classification: 'additive' },
		])
		expect(tableName(entity(before).id)).toBe(tableName(entity(after).id))
		expect(columnName(field(before).id)).toBe(columnName(field(after).id))
		expect(plan.requiresBackfill).toBe(false)
		expect(plan.requiresRestoreWitness).toBe(false)
	})

	test('required fields added to an existing entity require backfill', () => {
		for (const nullable of [false, true]) {
			const after = definition(2)
			entity(after).fields.push({ id: id(12), name: 'Count', scalar: { type: 'integer', min: 0, max: 100 }, nullable })
			const plan = planDataMigration(definition(), after)
			expect(plan.changes).toEqual([{ id: id(12), kind: 'field-added', classification: nullable ? 'additive' : 'rebuild' }])
			expect(plan.requiresBackfill).toBe(!nullable)
		}
	})

	test('nullable-to-required changes require backfill', () => {
		const after = definition(2)
		field(after).nullable = false
		const plan = planDataMigration(definition(), after)
		expect(plan.changes).toEqual([{ id: id(11), kind: 'field-changed', classification: 'rebuild' }])
		expect(plan.requiresBackfill).toBe(true)
	})

	test('relation storage changes retain optional-to-required backfill and restore requirements', () => {
		const before = definition()
		before.entities.push({ id: id(20), name: 'Original target', fields: [], unique: [], indexes: [] })
		before.entities.push({ id: id(30), name: 'Replacement target', fields: [], unique: [], indexes: [] })
		before.relations.push({
			id: id(40),
			name: 'Target',
			sourceEntityId: id(10),
			targetEntityId: id(20),
			cardinality: 'manyToOne',
			required: false,
			onDelete: 'restrict',
			join: null,
		})
		for (const change of ['target', 'cardinality']) {
			const after: DataDefinition = structuredClone(before)
			after.schemaRevisionId = id(2)
			const relation = after.relations[0]
			if (relation === undefined) throw new Error('Missing fixture relation')
			relation.required = true
			if (change === 'target') relation.targetEntityId = id(30)
			else relation.cardinality = 'oneToOne'
			const plan = planDataMigration(before, after)
			expect(plan.changes).toEqual([{ id: id(40), kind: 'relation-changed', classification: 'destructive' }])
			expect(plan.requiresBackfill).toBe(true)
			expect(plan.requiresRestoreWitness).toBe(true)
		}
	})

	test('removed data, smaller bounds and incompatible types require restore witnesses', () => {
		for (
			const mutate of [
				(value: DataDefinition) => {
					value.entities = []
				},
				(value: DataDefinition) => {
					entity(value).fields = []
				},
				(value: DataDefinition) => {
					field(value).scalar = { type: 'text', maxLength: 50 }
				},
				(value: DataDefinition) => {
					field(value).scalar = { type: 'integer', min: 0, max: 100 }
				},
			]
		) {
			const after = definition(2)
			mutate(after)
			const plan = planDataMigration(definition(), after)
			expect(plan.changes.some(change => change.classification === 'destructive')).toBe(true)
			expect(plan.requiresRestoreWitness).toBe(true)
		}
	})

	test('decimal scale changes and enum value removal are destructive', () => {
		const before = definition()
		const after = definition(2)
		field(before).scalar = { type: 'decimal', precision: 10, scale: 2 }
		field(after).scalar = { type: 'decimal', precision: 10, scale: 3 }
		expect(planDataMigration(before, after).requiresRestoreWitness).toBe(true)
		field(before).scalar = { type: 'enum', values: ['pending', 'approved'] }
		field(after).scalar = { type: 'enum', values: ['pending'] }
		expect(planDataMigration(before, after).requiresRestoreWitness).toBe(true)
	})

	test('wider bounds are additive and unique additions need existing-data validation', () => {
		const after = definition(2)
		field(after).scalar = { type: 'text', maxLength: 200 }
		entity(after).unique.push({ id: id(12), fieldIds: [id(11)] })
		expect(planDataMigration(definition(), after).changes).toEqual([
			{ id: id(11), kind: 'field-changed', classification: 'additive' },
			{ id: id(12), kind: 'unique-added', classification: 'rebuild' },
		])
	})

	test('validates full source and target instead of treating flags as permission to migrate', () => {
		const after = definition(2)
		entity(after).indexes.push({ id: id(12), fieldIds: [id(999)] })
		expect(() => planDataMigration(definition(), after)).toThrow('invalid-definition')
		expect(() => planDataMigration(after, definition())).toThrow('invalid-definition')
	})
})
