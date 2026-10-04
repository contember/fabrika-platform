import type { DataDefinition, Field, Scalar } from '@fabrika/data-contract'
import { validateDataDefinition } from './model.js'

export type MigrationClassification = 'additive' | 'rebuild' | 'destructive'
export type MigrationChangeKind =
	| 'entity-added'
	| 'entity-removed'
	| 'label-changed'
	| 'field-added'
	| 'field-removed'
	| 'field-changed'
	| 'unique-added'
	| 'unique-removed'
	| 'unique-changed'
	| 'index-added'
	| 'index-removed'
	| 'index-changed'
	| 'relation-added'
	| 'relation-removed'
	| 'relation-changed'
	| 'action-added'
	| 'action-removed'
	| 'action-changed'
	| 'workflow-added'
	| 'workflow-removed'
	| 'workflow-changed'

export interface MigrationChange {
	id: string
	kind: MigrationChangeKind
	classification: MigrationClassification
}

export interface MigrationPlan {
	fromRevisionId: string | null
	toRevisionId: string
	changes: MigrationChange[]
	requiresBackfill: boolean
	requiresRestoreWitness: boolean
}

function equal(left: unknown, right: unknown): boolean {
	return JSON.stringify(left) === JSON.stringify(right)
}

function scalarClassification(before: Scalar, after: Scalar): MigrationClassification {
	if (before.type === 'text' && after.type === 'text') return after.maxLength < before.maxLength ? 'destructive' : 'additive'
	if (before.type === 'integer' && after.type === 'integer') return after.min > before.min || after.max < before.max ? 'destructive' : 'additive'
	if (before.type === 'decimal' && after.type === 'decimal') {
		return after.scale !== before.scale || after.precision < before.precision ? 'destructive' : 'additive'
	}
	if (before.type === 'enum' && after.type === 'enum') return before.values.some(value => !after.values.includes(value)) ? 'destructive' : 'additive'
	if (before.type === 'json' && after.type === 'json') {
		return after.maxBytes < before.maxBytes || after.maxDepth < before.maxDepth ? 'destructive' : 'additive'
	}
	return before.type === after.type ? 'additive' : 'destructive'
}

function fieldClassification(before: Field, after: Field): MigrationClassification {
	const scalar = scalarClassification(before.scalar, after.scalar)
	if (scalar === 'destructive') return scalar
	return before.nullable && !after.nullable ? 'rebuild' : scalar
}

export function planDataMigration(before: DataDefinition | null, after: DataDefinition): MigrationPlan {
	const source = before === null ? null : validateDataDefinition(before)
	const target = validateDataDefinition(after)
	const plan: MigrationPlan = {
		fromRevisionId: source?.schemaRevisionId ?? null,
		toRevisionId: target.schemaRevisionId,
		changes: [],
		requiresBackfill: false,
		requiresRestoreWitness: false,
	}
	const add = (id: string, kind: MigrationChangeKind, classification: MigrationClassification, backfill = false): void => {
		plan.changes.push({ id, kind, classification })
		plan.requiresBackfill ||= backfill
		plan.requiresRestoreWitness ||= classification === 'destructive'
	}
	const oldEntities = new Map(source?.entities.map(entity => [entity.id, entity]))
	const newEntities = new Map(target.entities.map(entity => [entity.id, entity]))
	for (const entity of oldEntities.values()) {
		if (!newEntities.has(entity.id)) add(entity.id, 'entity-removed', 'destructive')
	}
	for (const entity of target.entities) {
		const previous = oldEntities.get(entity.id)
		if (previous === undefined) {
			add(entity.id, 'entity-added', 'additive')
			continue
		}
		if (previous.name !== entity.name) add(entity.id, 'label-changed', 'additive')
		const oldFields = new Map(previous.fields.map(field => [field.id, field]))
		const newFields = new Map(entity.fields.map(field => [field.id, field]))
		for (const field of previous.fields) {
			if (!newFields.has(field.id)) add(field.id, 'field-removed', 'destructive')
		}
		for (const field of entity.fields) {
			const old = oldFields.get(field.id)
			if (old === undefined) {
				add(field.id, 'field-added', field.nullable ? 'additive' : 'rebuild', !field.nullable)
			} else {
				if (old.name !== field.name) add(field.id, 'label-changed', 'additive')
				if (old.nullable !== field.nullable || !equal(old.scalar, field.scalar)) {
					add(field.id, 'field-changed', fieldClassification(old, field), old.nullable && !field.nullable)
				}
			}
		}
		for (const type of ['unique', 'indexes']) {
			const oldSets = type === 'unique' ? previous.unique : previous.indexes
			const newSets = type === 'unique' ? entity.unique : entity.indexes
			for (const set of oldSets) {
				if (!newSets.some(item => item.id === set.id)) add(set.id, type === 'unique' ? 'unique-removed' : 'index-removed', 'additive')
			}
			for (const set of newSets) {
				const old = oldSets.find(item => item.id === set.id)
				if (old === undefined) {
					add(set.id, type === 'unique' ? 'unique-added' : 'index-added', type === 'unique' ? 'rebuild' : 'additive')
				} else if (!equal(old.fieldIds, set.fieldIds)) {
					add(set.id, type === 'unique' ? 'unique-changed' : 'index-changed', 'rebuild')
				}
			}
		}
	}
	for (const relation of source?.relations ?? []) {
		if (!target.relations.some(item => item.id === relation.id)) add(relation.id, 'relation-removed', 'destructive')
	}
	for (const relation of target.relations) {
		const old = source?.relations.find(item => item.id === relation.id)
		if (old === undefined) {
			const backfill = relation.required && oldEntities.has(relation.sourceEntityId)
			add(relation.id, 'relation-added', backfill ? 'rebuild' : 'additive', backfill)
		} else {
			if (old.name !== relation.name) add(relation.id, 'label-changed', 'additive')
			const backfill = !old.required && relation.required
			const sameStorage = old.sourceEntityId === relation.sourceEntityId && old.targetEntityId === relation.targetEntityId
				&& old.cardinality === relation.cardinality && equal(old.join, relation.join)
			if (!sameStorage) add(relation.id, 'relation-changed', 'destructive', backfill)
			else if (old.required !== relation.required || old.onDelete !== relation.onDelete) {
				add(relation.id, 'relation-changed', backfill ? 'rebuild' : 'additive', backfill)
			}
		}
	}
	for (const action of source?.actions ?? []) {
		if (!target.actions.some(item => item.id === action.id)) add(action.id, 'action-removed', 'additive')
	}
	for (const action of target.actions) {
		const old = source?.actions.find(item => item.id === action.id)
		if (old === undefined) add(action.id, 'action-added', 'additive')
		else if (!equal(old, action)) add(action.id, 'action-changed', 'additive')
	}
	for (const workflow of source?.workflows ?? []) {
		if (!target.workflows.some(item => item.id === workflow.id)) add(workflow.id, 'workflow-removed', 'destructive')
	}
	for (const workflow of target.workflows) {
		const old = source?.workflows.find(item => item.id === workflow.id)
		if (old === undefined) {
			const backfill = oldEntities.has(workflow.entityId)
			add(workflow.id, 'workflow-added', backfill ? 'rebuild' : 'additive', backfill)
		} else if (!equal(old, workflow)) {
			const changedStorage = old.entityId !== workflow.entityId || old.stateFieldId !== workflow.stateFieldId
			add(workflow.id, 'workflow-changed', changedStorage ? 'destructive' : 'additive')
		}
	}
	return plan
}
