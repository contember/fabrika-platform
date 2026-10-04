import { permits, type Scope } from '@fabrika/auth-core'
import {
	type Action,
	type Entity,
	type EntityAccess,
	entityAccessSchema,
	type Field,
	jsonObjectSchema,
	type Operand,
	type Predicate,
} from '@fabrika/data-contract'
import { encodeScalarValue } from './scalar.js'
import { assertion, combine, type CompilationContext, DataKernelError, fail, sql, type SqlPlanStatement } from './sql-seam.js'
import { canonicalStorageId, columnName, relationName, tableName } from './storage.js'

export function entity(context: CompilationContext, id: string): Entity {
	validateSqlId(id)
	return context.definition.entities.find(item => item.id === id) ?? fail('invalid_input')
}

export function field(entity: Entity, id: string): Field {
	validateSqlId(id)
	return entity.fields.find(item => item.id === id) ?? fail('invalid_input')
}

export function validateSqlId(value: string): void {
	try {
		canonicalStorageId(value)
	} catch {
		return fail('invalid_input')
	}
}

export function action(context: CompilationContext): Action {
	return context.definition.actions.find(item => item.id === context.access.actionId) ?? fail('forbidden')
}

export function operand(context: CompilationContext, value: Operand) {
	if (value.type === 'literal') return value.value
	if (value.type === 'actorId') return context.access.actorId
	if (!Object.hasOwn(context.access.input, value.name)) return fail('invalid_input')
	return context.access.input[value.name] ?? null
}

export function validateAdmission(context: CompilationContext, writing: boolean): void {
	const { access, fence, operatorPolicy } = context
	for (const id of [context.operationId, access.datasetId, access.revisionId, access.actionId, fence.invocationId]) validateSqlId(id)
	if (
		fence.datasetId !== access.datasetId || fence.revisionId !== access.revisionId || fence.actionId !== access.actionId
		|| fence.actorId !== access.actorId || fence.generation !== access.generation || fence.authorityGeneration !== access.authorityGeneration
		|| !Number.isSafeInteger(fence.executionFence) || fence.executionFence < 0 || fence.executionFence > 2147483647
		|| !Number.isInteger(fence.nowSeconds) || fence.nowSeconds < 1 || fence.nowSeconds > 2147483647
	) return fail('forbidden')
	const declared = action(context)
	if (writing && declared.mode !== 'write') return fail('forbidden')
	if (!permits(access.permissions, declared.permission, access.scope)) return fail('forbidden')
	if (operatorPolicy.owner !== 'actor' && operatorPolicy.owner !== 'any') return fail('forbidden')
	if (!jsonObjectSchema.safeParse(access.input).success) return fail('invalid_input')
	const names = declared.input.map(item => item.name)
	if (Object.keys(access.input).some(name => !names.includes(name))) return fail('invalid_input')
	for (const input of declared.input) {
		if (!Object.hasOwn(access.input, input.name)) return fail('invalid_input')
		encodeScalarValue(input.scalar, input.nullable, access.input[input.name] ?? null)
	}
	if (
		operatorPolicy.scopes !== null && access.scope !== undefined
		&& !operatorPolicy.scopes.some(scope => scope.type === access.scope?.type && scope.value === access.scope.value)
	) return fail('forbidden')
}

export function accesses(context: CompilationContext, id: string, operation: EntityAccess['operations'][number]): [EntityAccess, EntityAccess] {
	const app = action(context).access.find(item => item.entityId === id)
	const ceiling = context.operatorPolicy.entityAccess.find(item => item.entityId === id)
	if (app === undefined || ceiling === undefined || !app.operations.includes(operation) || !ceiling.operations.includes(operation)) {
		return fail('forbidden')
	}
	return [app, ceiling]
}

export function authorizeFields(
	context: CompilationContext,
	id: string,
	kind: 'readFields' | 'writeFields' | 'filterFields' | 'orderFields',
	ids: readonly string[],
): void {
	const [app, ceiling] = accesses(context, id, kind === 'writeFields' ? 'update' : 'read')
	for (const id of ids) {
		if (!app[kind].includes(id) || !ceiling[kind].includes(id)) return fail('forbidden')
		if (kind === 'filterFields' || kind === 'orderFields') {
			if (!app.readFields.includes(id) || !ceiling.readFields.includes(id)) return fail('forbidden')
		}
	}
}

export function predicate(context: CompilationContext, model: Entity, alias: string, filter: Predicate): SqlPlanStatement {
	const clauses = filter.all.map(clause => {
		const target = field(model, clause.fieldId)
		const name = `${alias}.${columnName(target.id)}`
		const value = operand(context, clause.value)
		if (target.scalar.type === 'json') return fail('invalid_input')
		if (clause.op === 'isNull') {
			if (clause.value.type !== 'literal' || typeof value !== 'boolean' || !target.nullable) return fail('invalid_input')
			return sql(`${name} IS ${value ? '' : 'NOT '}NULL`)
		}
		if (clause.op === 'in') {
			if (!Array.isArray(value) || value.length === 0 || value.length > 100) return fail('invalid_input')
			const encoded = value.map(item => encodeScalarValue(target.scalar, target.nullable, item))
			const nonnull = encoded.filter(item => item !== null)
			const options: SqlPlanStatement[] = []
			if (nonnull.length) options.push(sql(`${name} IN (${nonnull.map(() => '?').join(', ')})`, ...nonnull))
			if (encoded.includes(null)) options.push(sql(`${name} IS NULL`))
			return combine(options, ' OR ')
		}
		if (value === null) {
			if (clause.op !== 'eq' && clause.op !== 'ne') return fail('invalid_input')
			return sql(`${name} IS ${clause.op === 'eq' ? '' : 'NOT '}NULL`)
		}
		if (['lt', 'lte', 'gt', 'gte'].includes(clause.op) && (target.scalar.type === 'boolean' || target.scalar.type === 'enum')) {
			return fail('invalid_input')
		}
		const operators = { eq: '=', ne: '<>', lt: '<', lte: '<=', gt: '>', gte: '>=' }
		return sql(`${name} ${operators[clause.op]} ?`, encodeScalarValue(target.scalar, target.nullable, value))
	})
	return combine(clauses)
}

function scopeClause(alias: string, scope: Scope): SqlPlanStatement {
	return sql(`${alias}.scope_type = ? AND ${alias}.scope_value = ?`, scope.type, scope.value)
}

export function rowPolicy(
	context: CompilationContext,
	model: Entity,
	alias: string,
	operation: EntityAccess['operations'][number],
	includeDeleted = false,
): SqlPlanStatement {
	const [app, ceiling] = accesses(context, model.id, operation)
	const permission = action(context).permission
	const parts = [sql(`${alias}.dataset_id = ?`, context.access.datasetId)]
	if (!includeDeleted) parts.push(sql(`${alias}.deleted_at IS NULL`))
	if (context.operatorPolicy.owner === 'actor') parts.push(sql(`${alias}.owner_id = ?`, context.access.actorId))
	const scopes = context.operatorPolicy.scopes
	if (scopes !== null) parts.push(combine(scopes.map(scope => scopeClause(alias, scope)), ' OR '))
	if (scopes?.length === 0) parts.push(sql('1 = 0'))
	if (context.access.scope !== undefined) parts.push(scopeClause(alias, context.access.scope))
	if (!permits(context.access.permissions, permission)) {
		const allowed = context.access.permissions.flatMap(entry =>
			entry.scope !== null && permits(context.access.permissions, permission, entry.scope) ? [entry.scope] : []
		)
		parts.push(allowed.length === 0 ? sql('1 = 0') : combine(allowed.map(scope => scopeClause(alias, scope)), ' OR '))
	}
	parts.push(predicate(context, model, alias, app.where), predicate(context, model, alias, ceiling.where))
	const endpoints = new Map<string, string>()
	for (const relation of context.definition.relations) {
		if (relation.join?.entityId !== model.id) continue
		endpoints.set(relation.join.leftRelationId, relation.sourceEntityId)
		endpoints.set(relation.join.rightRelationId, relation.targetEntityId)
	}
	for (const [reference, targetId] of endpoints) {
		const endpointAlias = `p_${canonicalStorageId(reference)}`
		let endpointPolicy: SqlPlanStatement
		try {
			endpointPolicy = rowPolicy(context, entity(context, targetId), endpointAlias, 'read', includeDeleted)
		} catch (error) {
			if (!(error instanceof DataKernelError) || error.code !== 'forbidden') throw error
			endpointPolicy = sql('1 = 0')
		}
		parts.push(sql(
			`EXISTS (SELECT 1 FROM ${tableName(targetId)} ${endpointAlias}
			WHERE ${endpointAlias}.dataset_id = ${alias}.dataset_id AND ${endpointAlias}.row_id = ${alias}.${
				relationName(reference)
			} AND ${endpointPolicy.text})`,
			...endpointPolicy.values,
		))
	}
	return combine(parts)
}

export function admissionStatements(context: CompilationContext, definitionDigest: string): SqlPlanStatement[] {
	const { fence, operationId } = context
	const lockToken = context.uuid()
	validateSqlId(lockToken)
	const dataset = sql(
		'dataset_id = ? AND active_revision = ? AND generation = ? AND execution_fence = ?',
		fence.datasetId,
		fence.revisionId,
		fence.generation,
		fence.executionFence,
	)
	const invocation = sql(
		'id = ? AND dataset_id = ? AND revision_id = ? AND action_id = ? AND actor_id = ? AND generation = ? AND authority_generation = ? AND execution_fence = ? AND state = ? AND expires_at > ?',
		fence.invocationId,
		fence.datasetId,
		fence.revisionId,
		fence.actionId,
		fence.actorId,
		fence.generation,
		fence.authorityGeneration,
		fence.executionFence,
		'active',
		fence.nowSeconds,
	)
	return [
		sql(`UPDATE data_dataset_state SET lock_token = ? WHERE ${dataset.text}`, lockToken, ...dataset.values),
		assertion(
			sql('EXISTS (SELECT 1 FROM data_dataset_state WHERE dataset_id = ? AND lock_token = ?)', fence.datasetId, lockToken),
			operationId,
			'forbidden',
		),
		assertion(
			sql(
				'EXISTS (SELECT 1 FROM data_definitions WHERE dataset_id = ? AND revision_id = ? AND generation = ? AND definition_digest = ?)',
				fence.datasetId,
				fence.revisionId,
				fence.generation,
				definitionDigest,
			),
			operationId,
			'forbidden',
		),
		assertion(sql(`EXISTS (SELECT 1 FROM data_invocations WHERE ${invocation.text})`, ...invocation.values), operationId, 'forbidden'),
		sql(
			`UPDATE data_invocations SET calls_remaining = calls_remaining - 1, lock_token = ? WHERE ${invocation.text} AND calls_remaining > 0`,
			lockToken,
			...invocation.values,
		),
		assertion(sql('EXISTS (SELECT 1 FROM data_invocations WHERE id = ? AND lock_token = ?)', fence.invocationId, lockToken), operationId, 'quota'),
	]
}

export function auditStatement(context: CompilationContext, kind: string): SqlPlanStatement {
	return sql(
		'INSERT INTO data_audit (id, dataset_id, invocation_id, actor_id, action_id, operation_id, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
		context.uuid(),
		context.access.datasetId,
		context.fence.invocationId,
		context.access.actorId,
		context.access.actionId,
		context.operationId,
		kind,
		context.fence.nowSeconds,
	)
}

export function finishStatements(context: CompilationContext): SqlPlanStatement[] {
	return [sql('DELETE FROM data_assertions WHERE token = ?', context.operationId)]
}

export function validateOperatorPolicy(context: CompilationContext): void {
	const ids = new Set<string>()
	for (const access of context.operatorPolicy.entityAccess) {
		if (!entityAccessSchema.safeParse(access).success) return fail('forbidden')
		if (ids.has(access.entityId)) return fail('forbidden')
		ids.add(access.entityId)
		const model = entity(context, access.entityId)
		for (const id of [...access.readFields, ...access.writeFields, ...access.filterFields, ...access.orderFields]) field(model, id)
		for (const id of [...access.filterFields, ...access.orderFields]) {
			if (!access.readFields.includes(id) || field(model, id).scalar.type === 'json') return fail('forbidden')
		}
		for (const clause of access.where.all) {
			if (!access.readFields.includes(clause.fieldId) || !access.filterFields.includes(clause.fieldId)) return fail('forbidden')
		}
		predicate(context, model, 'e', access.where)
	}
}
