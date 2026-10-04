import {
	type Action,
	type ActionInput,
	type DataDefinition,
	dataDefinitionSchema,
	type Entity,
	type EntityAccess,
	type Field,
	type Operand,
	type Predicate,
	type Scalar,
	type Transition,
} from '@fabrika/data-contract'
import { encodeScalarValue } from './scalar.js'
import { canonicalStorageId, DataModelError } from './storage.js'

function invalid(): never {
	throw new DataModelError('invalid-definition')
}

function present<T>(value: T | undefined): T {
	if (value === undefined) invalid()
	return value
}

function field(entity: Entity, id: string): Field {
	return present(entity.fields.find(item => item.id === id))
}

function scalarFits(source: Scalar, target: Scalar): boolean {
	if (source.type === 'text' && target.type === 'text') return source.maxLength <= target.maxLength
	if (source.type === 'integer' && target.type === 'integer') return source.min >= target.min && source.max <= target.max
	if (source.type === 'decimal' && target.type === 'decimal') return source.scale === target.scale && source.precision <= target.precision
	if (source.type === 'enum' && target.type === 'enum') return source.values.every(value => target.values.includes(value))
	if (source.type === 'json' && target.type === 'json') return source.maxBytes <= target.maxBytes && source.maxDepth <= target.maxDepth
	return source.type === target.type && (source.type === 'boolean' || source.type === 'time')
}

function validateScalar(scalar: Scalar): void {
	if (scalar.type === 'enum') {
		for (const value of scalar.values) encodeScalarValue(scalar, false, value)
	}
}

function validateOperand(target: Field, operand: Operand, inputs: ActionInput[]): void {
	switch (operand.type) {
		case 'literal':
			encodeScalarValue(target.scalar, target.nullable, operand.value)
			return
		case 'actorId':
			if (target.scalar.type !== 'text') invalid()
			return
		case 'input': {
			const input = present(inputs.find(item => item.name === operand.name))
			if ((!target.nullable && input.nullable) || !scalarFits(input.scalar, target.scalar)) invalid()
		}
	}
}

function validatePredicate(predicate: Predicate, entity: Entity, action: Action, access: EntityAccess): void {
	for (const clause of predicate.all) {
		const target = field(entity, clause.fieldId)
		if (!access.readFields.includes(target.id) || !access.filterFields.includes(target.id) || target.scalar.type === 'json') invalid()
		if (clause.op === 'isNull') {
			if (!target.nullable || clause.value.type !== 'literal' || typeof clause.value.value !== 'boolean') invalid()
		} else if (clause.op === 'in') {
			if (clause.value.type !== 'literal' || !Array.isArray(clause.value.value) || clause.value.value.length === 0) invalid()
			for (const value of clause.value.value) validateOperand(target, { type: 'literal', value }, action.input)
		} else {
			const ordered = clause.op !== 'eq' && clause.op !== 'ne'
			if (ordered && target.scalar.type === 'boolean') invalid()
			if (ordered && clause.value.type === 'literal' && clause.value.value === null) invalid()
			validateOperand(ordered ? { ...target, nullable: false } : target, clause.value, action.input)
		}
	}
}

function validateAccess(access: EntityAccess, entity: Entity, action: Action): void {
	for (const id of [...access.readFields, ...access.writeFields, ...access.filterFields, ...access.orderFields]) field(entity, id)
	for (const id of [...access.filterFields, ...access.orderFields]) {
		if (!access.readFields.includes(id) || field(entity, id).scalar.type === 'json') invalid()
	}
	if (action.mode === 'read' && (access.operations.some(op => op !== 'read') || access.writeFields.length > 0)) invalid()
	if (access.writeFields.length > 0 && !access.operations.includes('create') && !access.operations.includes('update')) invalid()
	validatePredicate(access.where, entity, action, access)
}

function validateRelations(definition: DataDefinition, entities: Map<string, Entity>): void {
	const relations = new Map(definition.relations.map(relation => [relation.id, relation]))
	const joinDependencies = new Map<string, string[]>()
	for (const relation of definition.relations) {
		present(entities.get(relation.sourceEntityId))
		present(entities.get(relation.targetEntityId))
		if (relation.join === null) continue
		const join = relation.join
		present(entities.get(join.entityId))
		if (join.entityId === relation.sourceEntityId || join.entityId === relation.targetEntityId || join.leftRelationId === join.rightRelationId) {
			invalid()
		}
		const left = present(relations.get(join.leftRelationId))
		const right = present(relations.get(join.rightRelationId))
		for (const endpoint of [left, right]) {
			if (endpoint.cardinality !== 'manyToOne' || !endpoint.required || endpoint.sourceEntityId !== join.entityId || endpoint.join !== null) invalid()
		}
		if (left.targetEntityId !== relation.sourceEntityId || right.targetEntityId !== relation.targetEntityId) invalid()
		const dependencies = joinDependencies.get(join.entityId) ?? []
		dependencies.push(relation.sourceEntityId, relation.targetEntityId)
		joinDependencies.set(join.entityId, dependencies)
	}
	const visited = new Set<string>()
	const active = new Set<string>()
	const visit = (id: string): void => {
		if (active.has(id)) invalid()
		if (visited.has(id)) return
		active.add(id)
		for (const dependency of joinDependencies.get(id) ?? []) {
			if (joinDependencies.has(dependency)) visit(dependency)
		}
		active.delete(id)
		visited.add(id)
	}
	for (const id of joinDependencies.keys()) visit(id)
}

function validateWorkflows(definition: DataDefinition, entities: Map<string, Entity>): void {
	const stateFields = new Set<string>()
	const actions = new Map(definition.actions.map(action => [action.id, action]))
	const transitions = new Map<string, Transition>()
	for (const workflow of definition.workflows) {
		if (stateFields.has(workflow.stateFieldId)) invalid()
		stateFields.add(workflow.stateFieldId)
		for (const transition of workflow.transitions) transitions.set(transition.id, transition)
	}
	for (const workflow of definition.workflows) {
		const entity = present(entities.get(workflow.entityId))
		const state = field(entity, workflow.stateFieldId)
		if (state.nullable || state.scalar.type !== 'enum') invalid()
		if (state.scalar.values.length !== workflow.states.length || !state.scalar.values.every(value => workflow.states.includes(value))) invalid()
		if (!workflow.states.includes(workflow.initialState)) invalid()
		for (const transition of workflow.transitions) {
			if (!workflow.states.includes(transition.from) || !workflow.states.includes(transition.to)) invalid()
			const action = present(actions.get(transition.actionId))
			if (action.mode !== 'write' || !action.transitionIds.includes(transition.id)) invalid()
			const access = present(action.access.find(item => item.entityId === entity.id))
			if (!access.operations.includes('update')) invalid()
			validatePredicate(transition.guard, entity, action, access)
			for (const assignment of transition.assignments) {
				const target = field(entity, assignment.fieldId)
				if (stateFields.has(target.id) || !access.writeFields.includes(target.id)) invalid()
				validateOperand(target, assignment.value, action.input)
			}
		}
	}
	for (const action of definition.actions) {
		if (action.mode === 'read' && (action.transitionIds.length > 0 || action.integrationIds.length > 0)) invalid()
		for (const id of action.transitionIds) {
			if (present(transitions.get(id)).actionId !== action.id) invalid()
		}
	}
}

export function validateDataDefinition(value: unknown): DataDefinition {
	try {
		const parsed = dataDefinitionSchema.safeParse(value)
		if (!parsed.success) invalid()
		const definition = parsed.data
		const ids = new Set<string>()
		const register = (id: string): void => {
			canonicalStorageId(id)
			if (ids.has(id)) invalid()
			ids.add(id)
		}
		register(definition.schemaRevisionId)
		for (const entity of definition.entities) {
			register(entity.id)
			for (const item of [...entity.fields, ...entity.unique, ...entity.indexes]) register(item.id)
			for (const field of entity.fields) validateScalar(field.scalar)
			for (const set of [...entity.unique, ...entity.indexes]) {
				for (const id of set.fieldIds) {
					if (field(entity, id).scalar.type === 'json') invalid()
				}
			}
		}
		for (const relation of definition.relations) register(relation.id)
		for (const action of definition.actions) {
			register(action.id)
			for (const input of action.input) validateScalar(input.scalar)
			if (action.permission.trim().length === 0 || action.permission.includes('*') || action.permission === 'iam.admin') invalid()
			for (const id of action.integrationIds) canonicalStorageId(id)
		}
		for (const workflow of definition.workflows) {
			register(workflow.id)
			for (const transition of workflow.transitions) register(transition.id)
		}
		const entities = new Map(definition.entities.map(entity => [entity.id, entity]))
		validateRelations(definition, entities)
		for (const action of definition.actions) {
			for (const access of action.access) validateAccess(access, present(entities.get(access.entityId)), action)
		}
		validateWorkflows(definition, entities)
		return definition
	} catch {
		throw new DataModelError('invalid-definition')
	}
}
