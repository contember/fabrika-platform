import {
	capabilitySchema,
	DATA_LIMITS,
	type Entity,
	type EntityAccess,
	type FieldValue,
	jsonObjectSchema,
	mutateCommandSchema,
	type Relation,
	type RelationLink,
	type TargetRef,
	transitionCommandSchema,
} from '@fabrika/data-contract'
import { canonicalJson, digest } from './cursor.js'
import { encodeScalarValue } from './scalar.js'
import {
	accesses,
	action,
	admissionStatements,
	authorizeFields,
	entity,
	field,
	finishStatements,
	operand,
	predicate,
	rowPolicy,
	validateAdmission,
	validateOperatorPolicy,
	validateSqlId,
} from './sql-policy.js'
import {
	assertion,
	combine,
	type CommandDigestInput,
	DataKernelError,
	enforcePlanLimits,
	fail,
	type MutationCompilation,
	type PreparedMutationPlan,
	sql,
	type SqlPlanStatement,
	sqlUuidList,
} from './sql-seam.js'
import { columnName, relationName, tableName } from './storage.js'

interface CreatedRow {
	id: string
	entityId: string
}

type RowSelection = (alias: string) => SqlPlanStatement

class MutationBuilder {
	readonly statements: SqlPlanStatement[]
	readonly created = new Map<string, CreatedRow>()
	readonly finalChecks: SqlPlanStatement[] = []
	readonly fresh: SqlPlanStatement
	readonly claimToken: string
	readonly changedModels = new Map<string, Entity>()

	constructor(readonly context: MutationCompilation, definitionDigest: string) {
		this.statements = admissionStatements(context, definitionDigest)
		this.claimToken = context.uuid()
		validateSqlId(this.claimToken)
		this.fresh = sql('EXISTS (SELECT 1 FROM data_receipts WHERE operation_id = ? AND claim_token = ?)', context.operationId, this.claimToken)
	}

	guard(condition: SqlPlanStatement, code: 'not_found' | 'conflict' | 'forbidden' | 'quota' = 'not_found'): void {
		this.statements.push(
			assertion(sql(`NOT (${this.fresh.text}) OR (${condition.text})`, ...this.fresh.values, ...condition.values), this.context.operationId, code),
		)
	}

	writePermission(model: Entity, operation: EntityAccess['operations'][number], values: FieldValue[]): void {
		const [app, ceiling] = accesses(this.context, model.id, operation)
		accesses(this.context, model.id, 'read')
		for (const value of values) {
			field(model, value.fieldId)
			if (!app.writeFields.includes(value.fieldId) || !ceiling.writeFields.includes(value.fieldId)) return fail('forbidden')
		}
	}

	requireVisible(model: Entity, rowId: string, operation: 'update' | 'delete'): void {
		const policy = rowPolicy(this.context, model, 'e', operation)
		const read = rowPolicy(this.context, model, 'e', 'read')
		this.guard(
			sql(
				`EXISTS (SELECT 1 FROM ${tableName(model.id)} e WHERE e.row_id = ? AND ${policy.text} AND ${read.text})`,
				rowId,
				...policy.values,
				...read.values,
			),
		)
	}

	change(model: Entity, stepId: string, key: string | null, kind: string): void {
		this.changedModels.set(model.id, model)
		this.statements.push(sql(
			`INSERT INTO data_changes (operation_id, step_id, entity_id, row_id, version, create_key, kind)
			SELECT ?, ?, ?, e.row_id, e.version, ?, ? FROM ${tableName(model.id)} e WHERE e.dataset_id = ? AND e.operation_id = ? AND e.step_id = ?`,
			this.context.operationId,
			stepId,
			model.id,
			key,
			kind,
			this.context.access.datasetId,
			this.context.operationId,
			stepId,
		))
	}

	stampGuard(model: Entity, rowId: string, stepId: string, existing: SqlPlanStatement | null = null): void {
		const stamped = sql(
			`EXISTS (SELECT 1 FROM ${tableName(model.id)} e WHERE e.dataset_id = ? AND e.row_id = ? AND e.operation_id = ? AND e.step_id = ?)`,
			this.context.access.datasetId,
			rowId,
			this.context.operationId,
			stepId,
		)
		this.guard(existing === null ? stamped : combine([existing, stamped], ' OR '), 'conflict')
	}

	target(reference: TargetRef, modelId: string): string {
		const model = entity(this.context, modelId)
		const policy = rowPolicy(this.context, model, 't', 'read')
		if ('createdKey' in reference) {
			const created = this.created.get(reference.createdKey)
			if (created === undefined || created.entityId !== modelId) return fail('invalid_input')
			this.finalChecks.push(sql(`EXISTS (SELECT 1 FROM ${tableName(modelId)} t WHERE t.row_id = ? AND ${policy.text})`, created.id, ...policy.values))
			return created.id
		}
		validateSqlId(reference.rowId)
		this.guard(sql(`EXISTS (SELECT 1 FROM ${tableName(modelId)} t WHERE t.row_id = ? AND ${policy.text})`, reference.rowId, ...policy.values))
		this.guard(
			sql(
				`EXISTS (SELECT 1 FROM ${tableName(modelId)} t WHERE t.row_id = ? AND t.version = ? AND ${policy.text})`,
				reference.rowId,
				reference.expectedVersion,
				...policy.values,
			),
			'conflict',
		)
		return reference.rowId
	}

	links(
		model: Entity,
		links: RelationLink[],
	): { references: { name: string; value: string | null }[]; many: { relation: Relation; targets: string[] }[] } {
		const references: { name: string; value: string | null }[] = []
		const many: { relation: Relation; targets: string[] }[] = []
		for (const link of links) {
			const relation = this.context.definition.relations.find(item => item.id === link.relationId)
			if (relation === undefined || relation.sourceEntityId !== model.id) return fail('invalid_input')
			if (relation.join === null && (link.targets.length > 1 || (relation.required && link.targets.length !== 1))) return fail('invalid_input')
			const targets = link.targets.map(reference => this.target(reference, relation.targetEntityId))
			if (relation.join === null) references.push({ name: relationName(relation.id), value: targets[0] ?? null })
			else many.push({ relation, targets })
		}
		return { references, many }
	}

	uniqueGuards(
		model: Entity,
		rowId: string,
		values: Map<string, string | number | null>,
		creating: boolean,
		existing: SqlPlanStatement | null = null,
	): void {
		const sets = model.unique.map(set => set.fieldIds.map(columnName))
		for (const relation of this.context.definition.relations) {
			if (relation.sourceEntityId === model.id && relation.cardinality === 'oneToOne') sets.push([relationName(relation.id)])
			if (relation.join?.entityId === model.id) sets.push([relationName(relation.join.leftRelationId), relationName(relation.join.rightRelationId)])
		}
		for (const names of sets) {
			const comparisons = names.map(name =>
				values.has(name) ? sql(`other.${name} = ?`, values.get(name) ?? null) : sql(`other.${name} = original.${name}`)
			)
			const filter = combine(comparisons)
			const original = creating ? '' : ` JOIN ${tableName(model.id)} original ON original.dataset_id = other.dataset_id AND original.row_id = ?`
			if (creating && names.some(name => !values.has(name))) continue
			const unique = sql(
				`NOT EXISTS (SELECT 1 FROM ${
					tableName(model.id)
				} other${original} WHERE other.dataset_id = ? AND other.deleted_at IS NULL AND other.row_id <> ? AND ${filter.text})`,
				...(creating ? [] : [rowId]),
				this.context.access.datasetId,
				rowId,
				...filter.values,
			)
			this.guard(existing === null ? unique : combine([existing, unique], ' OR '))
		}
	}

	create(
		model: Entity,
		rowId: string,
		key: string | null,
		values: FieldValue[],
		references: { name: string; value: string | null }[],
		existing: SqlPlanStatement | null = null,
	): void {
		this.writePermission(model, 'create', values)
		const workflow = this.context.definition.workflows.find(item => item.entityId === model.id)
		if (workflow !== undefined && values.some(item => item.fieldId === workflow.stateFieldId)) return fail('forbidden')
		const stepId = this.context.uuid()
		const columns = ['dataset_id', 'row_id', 'owner_id', 'scope_type', 'scope_value', 'version', 'operation_id', 'step_id']
		const encoded: (string | number | null)[] = [
			this.context.access.datasetId,
			rowId,
			this.context.access.actorId,
			this.context.access.scope?.type ?? null,
			this.context.access.scope?.value ?? null,
			1,
			this.context.operationId,
			stepId,
		]
		for (const target of model.fields) {
			const supplied = values.find(value => value.fieldId === target.id)
			const value = workflow?.stateFieldId === target.id ? workflow.initialState : supplied?.value ?? null
			columns.push(columnName(target.id))
			encoded.push(encodeScalarValue(target.scalar, target.nullable, value))
		}
		for (const reference of references) {
			columns.push(reference.name)
			encoded.push(reference.value)
		}
		this.uniqueGuards(model, rowId, new Map(columns.map((name, index) => [name, encoded[index] ?? null])), true, existing)
		const admission = existing === null ? this.fresh : combine([this.fresh, sql(`NOT (${existing.text})`, ...existing.values)])
		this.statements.push(
			sql(
				`INSERT INTO ${tableName(model.id)} (${columns.join(', ')}) SELECT ${encoded.map(() => '?').join(', ')} WHERE ${admission.text}`,
				...encoded,
				...admission.values,
			),
		)
		this.stampGuard(model, rowId, stepId, existing)
		this.change(model, stepId, key, 'create')
		const policy = rowPolicy(this.context, model, 'e', 'create')
		const authorized = sql(`EXISTS (SELECT 1 FROM ${tableName(model.id)} e WHERE e.row_id = ? AND ${policy.text})`, rowId, ...policy.values)
		const check = existing === null ? authorized : combine([
			sql(`NOT EXISTS (SELECT 1 FROM ${tableName(model.id)} e WHERE e.dataset_id = ? AND e.row_id = ?)`, this.context.access.datasetId, rowId),
			authorized,
		], ' OR ')
		if (this.context.definition.relations.some(relation => relation.join?.entityId === model.id)) this.finalChecks.push(check)
		else this.guard(check)
	}

	update(
		model: Entity,
		rowId: string,
		expectedVersion: number,
		values: FieldValue[],
		references: { name: string; value: string | null }[],
		extra = sql('1 = 1'),
		transition = false,
	): void {
		const workflow = this.context.definition.workflows.find(item => item.entityId === model.id)
		this.writePermission(model, 'update', transition ? values.filter(value => value.fieldId !== workflow?.stateFieldId) : values)
		if (!transition && workflow !== undefined && values.some(value => value.fieldId === workflow.stateFieldId)) return fail('forbidden')
		const policy = rowPolicy(this.context, model, 'e', 'update')
		const stepId = this.context.uuid()
		const assignments = values.map(value => `${columnName(value.fieldId)} = ?`)
		const encoded = values.map(value => {
			const target = field(model, value.fieldId)
			return encodeScalarValue(target.scalar, target.nullable, value.value)
		})
		for (const reference of references) {
			assignments.push(`${reference.name} = ?`)
			encoded.push(reference.value)
		}
		const uniqueValues = new Map<string, string | number | null>(values.map((value, index) => [columnName(value.fieldId), encoded[index] ?? null]))
		for (const reference of references) uniqueValues.set(reference.name, reference.value)
		this.uniqueGuards(model, rowId, uniqueValues, false)
		assignments.push('version = version + 1', 'operation_id = ?', 'step_id = ?')
		this.statements.push(
			sql(
				`UPDATE ${tableName(model.id)} AS e SET ${
					assignments.join(', ')
				} WHERE e.row_id = ? AND e.version = ? AND ${policy.text} AND ${extra.text} AND ${this.fresh.text}`,
				...encoded,
				this.context.operationId,
				stepId,
				rowId,
				expectedVersion,
				...policy.values,
				...extra.values,
				...this.fresh.values,
			),
		)
		this.stampGuard(model, rowId, stepId)
		this.change(model, stepId, null, 'update')
	}

	softDelete(model: Entity, rowId: string, expectedVersion: number): void {
		this.writePermission(model, 'delete', [])
		const policy = rowPolicy(this.context, model, 'e', 'delete')
		this.requireVisible(model, rowId, 'delete')
		this.incomingDeletionRules(
			model,
			alias => sql(`${alias}.dataset_id = ? AND ${alias}.deleted_at IS NULL AND ${alias}.row_id = ?`, this.context.access.datasetId, rowId),
			[model.id],
		)
		const stepId = this.context.uuid()
		this.statements.push(
			sql(
				`UPDATE ${
					tableName(model.id)
				} AS e SET deleted_at = ?, version = version + 1, operation_id = ?, step_id = ? WHERE e.row_id = ? AND e.version = ? AND ${policy.text} AND ${this.fresh.text}`,
				this.context.fence.nowSeconds,
				this.context.operationId,
				stepId,
				rowId,
				expectedVersion,
				...policy.values,
				...this.fresh.values,
			),
		)
		this.stampGuard(model, rowId, stepId)
		this.change(model, stepId, null, 'delete')
	}

	incomingDeletionRules(model: Entity, selected: RowSelection, path: readonly string[]): void {
		const targetAlias = `d${path.length}`
		const targets = selected(targetAlias)
		for (const relation of this.context.definition.relations.filter(item => item.targetEntityId === model.id && item.join === null)) {
			const source = entity(this.context, relation.sourceEntityId)
			const incoming: RowSelection = alias =>
				sql(
					`${alias}.dataset_id = ? AND ${alias}.deleted_at IS NULL
				AND EXISTS (SELECT 1 FROM ${tableName(model.id)} ${targetAlias} WHERE ${targetAlias}.dataset_id = ${alias}.dataset_id
				AND ${targetAlias}.row_id = ${alias}.${relationName(relation.id)} AND ${targets.text})`,
					this.context.access.datasetId,
					...targets.values,
				)
			const rows = incoming('s')
			const joins = this.context.definition.relations.filter(item =>
				item.join?.leftRelationId === relation.id || item.join?.rightRelationId === relation.id
			)
			if (joins.length > 0 && joins.every(item => item.onDelete === 'unlink') && !path.includes(source.id)) {
				this.softDeleteRows(source, incoming, [...path, source.id])
			} else if (joins.length > 0 || relation.onDelete === 'restrict') {
				this.guard(sql(`NOT EXISTS (SELECT 1 FROM ${tableName(source.id)} s WHERE ${rows.text})`, ...rows.values))
			} else this.unlink(source, relationName(relation.id), rows)
			enforcePlanLimits(this.statements)
		}
	}

	softDeleteRows(model: Entity, selected: RowSelection, path: readonly string[] = [model.id]): void {
		const incoming = selected('s')
		let authorized: SqlPlanStatement
		try {
			authorized = combine([rowPolicy(this.context, model, 's', 'delete'), rowPolicy(this.context, model, 's', 'read')])
		} catch (error) {
			if (!(error instanceof DataKernelError) || error.code !== 'forbidden') throw error
			this.guard(sql(`NOT EXISTS (SELECT 1 FROM ${tableName(model.id)} s WHERE ${incoming.text})`, ...incoming.values))
			return
		}
		this.guard(
			sql(
				`NOT EXISTS (SELECT 1 FROM ${tableName(model.id)} s WHERE ${incoming.text} AND (${authorized.text}) IS NOT TRUE)`,
				...incoming.values,
				...authorized.values,
			),
		)
		enforcePlanLimits(this.statements)
		this.incomingDeletionRules(model, selected, path)
		const stepId = this.context.uuid()
		this.statements.push(sql(
			`UPDATE ${tableName(model.id)} AS s SET deleted_at = ?, version = version + 1, operation_id = ?, step_id = ?
			WHERE ${incoming.text} AND ${authorized.text} AND ${this.fresh.text}`,
			this.context.fence.nowSeconds,
			this.context.operationId,
			stepId,
			...incoming.values,
			...authorized.values,
			...this.fresh.values,
		))
		this.change(model, stepId, null, 'delete')
	}

	unlink(model: Entity, reference: string, incoming: SqlPlanStatement): void {
		let update: SqlPlanStatement
		let read: SqlPlanStatement
		try {
			update = rowPolicy(this.context, model, 's', 'update')
			read = rowPolicy(this.context, model, 's', 'read')
		} catch (error) {
			if (!(error instanceof DataKernelError) || error.code !== 'forbidden') throw error
			this.guard(sql(`NOT EXISTS (SELECT 1 FROM ${tableName(model.id)} s WHERE ${incoming.text})`, ...incoming.values))
			return
		}
		const authorized = combine([update, read])
		this.guard(
			sql(
				`NOT EXISTS (SELECT 1 FROM ${tableName(model.id)} s WHERE ${incoming.text} AND (${authorized.text}) IS NOT TRUE)`,
				...incoming.values,
				...authorized.values,
			),
		)
		const stepId = this.context.uuid()
		this.statements.push(
			sql(
				`UPDATE ${
					tableName(model.id)
				} AS s SET ${reference} = NULL, version = version + 1, operation_id = ?, step_id = ? WHERE ${incoming.text} AND ${authorized.text} AND ${this.fresh.text}`,
				this.context.operationId,
				stepId,
				...incoming.values,
				...authorized.values,
				...this.fresh.values,
			),
		)
		this.change(model, stepId, null, 'update')
	}

	manyToMany(sourceId: string, relation: Relation, targets: string[]): void {
		const join = relation.join
		if (join === null) return fail('invalid_input')
		const model = entity(this.context, join.entityId)
		const workflow = this.context.definition.workflows.find(item => item.entityId === model.id)
		if (model.fields.some(item => !item.nullable && item.id !== workflow?.stateFieldId)) return fail('invalid_input')
		const left = relationName(join.leftRelationId)
		const right = relationName(join.rightRelationId)
		const incoming: RowSelection = alias =>
			sql(
				`${alias}.dataset_id = ? AND ${alias}.deleted_at IS NULL AND ${alias}.${left} = ?${
					targets.length
						? ` AND ${alias}.${right} NOT IN (${sqlUuidList(targets)})`
						: ''
				}`,
				this.context.access.datasetId,
				sourceId,
			)
		this.softDeleteRows(model, incoming)
		for (const targetId of targets) {
			const exists = sql(
				`EXISTS (SELECT 1 FROM ${tableName(model.id)} j WHERE j.dataset_id = ? AND j.deleted_at IS NULL AND j.${left} = ? AND j.${right} = ?)`,
				this.context.access.datasetId,
				sourceId,
				targetId,
			)
			const readable = rowPolicy(this.context, model, 'j', 'read')
			this.guard(
				sql(
					`NOT (${exists.text}) OR EXISTS (SELECT 1 FROM ${tableName(model.id)} j WHERE j.${left} = ? AND j.${right} = ? AND ${readable.text})`,
					...exists.values,
					sourceId,
					targetId,
					...readable.values,
				),
			)
			this.create(model, this.context.uuid(), null, [], [{ name: left, value: sourceId }, { name: right, value: targetId }], exists)
		}
	}
}

function requiredChecks(builder: MutationBuilder): void {
	for (const relation of builder.context.definition.relations.filter(item => item.required && item.join === null)) {
		const source = tableName(relation.sourceEntityId)
		const target = tableName(relation.targetEntityId)
		const reference = relationName(relation.id)
		builder.guard(
			sql(
				`NOT EXISTS (SELECT 1 FROM ${source} s WHERE s.dataset_id = ? AND s.deleted_at IS NULL AND s.operation_id = ? AND (s.${reference} IS NULL OR NOT EXISTS (SELECT 1 FROM ${target} t WHERE t.dataset_id = s.dataset_id AND t.row_id = s.${reference} AND t.deleted_at IS NULL)))`,
				builder.context.access.datasetId,
				builder.context.operationId,
			),
		)
	}
	for (const relation of builder.context.definition.relations.filter(item => item.required && item.join !== null)) {
		const join = relation.join
		if (join === null) return fail('invalid_input')
		builder.guard(sql(
			`NOT EXISTS (SELECT 1 FROM ${tableName(relation.sourceEntityId)} s WHERE s.dataset_id = ? AND s.deleted_at IS NULL
			AND NOT EXISTS (SELECT 1 FROM ${tableName(join.entityId)} j JOIN ${tableName(relation.targetEntityId)} t
			ON t.dataset_id = j.dataset_id AND t.row_id = j.${relationName(join.rightRelationId)} AND t.deleted_at IS NULL
			WHERE j.dataset_id = s.dataset_id AND j.${relationName(join.leftRelationId)} = s.row_id AND j.deleted_at IS NULL))`,
			builder.context.access.datasetId,
		))
	}
}

async function validateOutboxEffects(context: MutationCompilation): Promise<void> {
	const effects = context.command.effects ?? []
	const prepared = context.authorizedOutboxEffects ?? []
	if (prepared.length !== 0 && prepared.length !== effects.length) return fail('forbidden')
	const eventIds = new Set<string>()
	for (let index = 0; index < effects.length; index++) {
		const effect = effects[index]
		const authorized = prepared[index]
		if (
			effect === undefined || !action(context).integrationIds.includes(effect.integrationId)
			|| !(context.operatorPolicy.integrationIds ?? []).includes(effect.integrationId)
		) return fail('forbidden')
		if (prepared.length === 0) continue
		if (authorized === undefined) return fail('forbidden')
		for (const id of [authorized.id, authorized.integrationId, authorized.targetId]) validateSqlId(id)
		if (
			eventIds.has(authorized.id) || authorized.id === context.operationId || authorized.integrationId !== effect.integrationId
			|| !action(context).integrationIds.includes(effect.integrationId)
			|| !(context.operatorPolicy.integrationIds ?? []).includes(effect.integrationId)
			|| !jsonObjectSchema.safeParse(authorized.payload).success
			|| !capabilitySchema.safeParse(authorized.authorityRef).success
			|| !/^[0-9a-f]{64}$/.test(authorized.authorityGeneration)
			|| !Number.isInteger(authorized.expiresAt) || authorized.expiresAt <= context.fence.nowSeconds
			|| authorized.expiresAt > Math.min(2147483647, context.fence.nowSeconds + 86400)
			|| !Number.isInteger(authorized.maxAttempts) || authorized.maxAttempts < 1 || authorized.maxAttempts > 3
		) return fail('forbidden')
		const expectedDigest = await digest(effect.payload)
		if (authorized.payloadDigest !== expectedDigest || await digest(authorized.payload) !== expectedDigest) return fail('forbidden')
		eventIds.add(authorized.id)
	}
}

export async function commandDigest({ command, access }: CommandDigestInput): Promise<string> {
	const parsed = command.type === 'mutate' ? mutateCommandSchema.safeParse(command) : transitionCommandSchema.safeParse(command)
	if (!parsed.success) return fail('invalid_input')
	return digest({
		command: parsed.data,
		input: access.input,
		actorId: access.actorId,
		scope: access.scope ?? null,
		projectId: access.projectId,
		appId: access.appId,
		environment: access.environment,
		datasetId: access.datasetId,
		revisionId: access.revisionId,
		actionId: access.actionId,
		generation: access.generation,
	})
}

export async function compileMutationPlan(context: MutationCompilation): Promise<PreparedMutationPlan> {
	validateAdmission(context, true)
	validateOperatorPolicy(context)
	const parsed = context.command.type === 'mutate'
		? mutateCommandSchema.safeParse(context.command)
		: transitionCommandSchema.safeParse(context.command)
	if (!parsed.success) return fail('invalid_input')
	const command = parsed.data
	await validateOutboxEffects({ ...context, command })
	const builder = new MutationBuilder({ ...context, command }, await digest(context.definition))
	const requestDigest = await commandDigest({ command, access: context.access })
	const receiptKey = sql(
		'dataset_id = ? AND actor_id = ? AND action_id = ? AND request_key = ?',
		context.access.datasetId,
		context.access.actorId,
		context.access.actionId,
		command.idempotencyKey,
	)
	if ((command.effects?.length ?? 0) > 0 && (context.authorizedOutboxEffects?.length ?? 0) === 0) {
		builder.statements.push(
			assertion(
				sql(
					`EXISTS (SELECT 1 FROM data_receipts WHERE ${receiptKey.text} AND request_digest = ? AND revision_id = ? AND generation = ?)`,
					...receiptKey.values,
					requestDigest,
					context.access.revisionId,
					context.access.generation,
				),
				context.operationId,
				'forbidden',
			),
		)
	}
	builder.statements.push(
		sql(
			'INSERT INTO data_receipts (dataset_id, actor_id, action_id, request_key, request_digest, operation_id, revision_id, generation, claim_token) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (dataset_id, actor_id, action_id, request_key) DO NOTHING',
			...receiptKey.values,
			requestDigest,
			context.operationId,
			context.access.revisionId,
			context.access.generation,
			builder.claimToken,
		),
	)
	builder.statements.push(
		assertion(
			sql(
				`EXISTS (SELECT 1 FROM data_receipts WHERE ${receiptKey.text} AND revision_id = ? AND generation = ?)`,
				...receiptKey.values,
				context.access.revisionId,
				context.access.generation,
			),
			context.operationId,
			'forbidden',
		),
	)
	builder.statements.push(
		assertion(
			sql(`EXISTS (SELECT 1 FROM data_receipts WHERE ${receiptKey.text} AND request_digest = ?)`, ...receiptKey.values, requestDigest),
			context.operationId,
			'conflict',
		),
	)
	if (command.type === 'mutate') {
		for (const step of command.steps) {
			if (step.type === 'create') builder.created.set(step.key, { id: context.uuid(), entityId: step.entityId })
		}
		for (const step of command.steps) {
			const model = entity(context, step.entityId)
			if (step.type === 'delete') builder.softDelete(model, step.rowId, step.expectedVersion)
			else {
				if (step.type === 'update') builder.requireVisible(model, step.rowId, 'update')
				const links = builder.links(model, step.links)
				const rowId = step.type === 'create' ? builder.created.get(step.key)?.id : step.rowId
				if (rowId === undefined) return fail('invalid_input')
				if (step.type === 'create') builder.create(model, rowId, step.key, step.values, links.references)
				else builder.update(model, rowId, step.expectedVersion, step.values, links.references)
				for (const link of links.many) builder.manyToMany(rowId, link.relation, link.targets)
			}
		}
	} else {
		const workflow = context.definition.workflows.find(item => item.transitions.some(transition => transition.id === command.transitionId))
		const transition = workflow?.transitions.find(item => item.id === command.transitionId)
		if (
			workflow === undefined || transition === undefined || transition.actionId !== context.access.actionId
			|| !action(context).transitionIds.includes(transition.id)
		) return fail('forbidden')
		const model = entity(context, workflow.entityId)
		authorizeFields(context, model.id, 'filterFields', [workflow.stateFieldId, ...transition.guard.all.map(clause => clause.fieldId)])
		const values = transition.assignments.map(item => ({ fieldId: item.fieldId, value: operand(context, item.value) }))
		const extra = combine([sql(`e.${columnName(workflow.stateFieldId)} = ?`, transition.from), predicate(context, model, 'e', transition.guard)])
		builder.writePermission(model, 'update', values)
		builder.requireVisible(model, command.rowId, 'update')
		builder.update(
			model,
			command.rowId,
			command.expectedVersion,
			[...values, { fieldId: workflow.stateFieldId, value: transition.to }],
			[],
			extra,
			true,
		)
	}
	for (const check of builder.finalChecks) builder.guard(check)
	requiredChecks(builder)
	builder.guard(sql('(SELECT COUNT(*) FROM data_changes WHERE operation_id = ?) <= ?', context.operationId, DATA_LIMITS.maxMutationRows), 'quota')
	const coveredModels = [...builder.changedModels.keys()]
	builder.statements.push(assertion(
		sql(
			`NOT EXISTS (SELECT 1 FROM data_changes c JOIN data_receipts r ON r.operation_id = c.operation_id
		WHERE ${receiptKey.text.split(' AND ').map(part => `r.${part}`).join(' AND ')}${
				coveredModels.length ? ` AND c.entity_id NOT IN (${sqlUuidList(coveredModels)})` : ''
			})`,
			...receiptKey.values,
		),
		context.operationId,
		'forbidden',
	))
	for (const model of builder.changedModels.values()) {
		let readable: SqlPlanStatement
		try {
			readable = rowPolicy(context, model, 'e', 'read', true)
		} catch (error) {
			if (!(error instanceof DataKernelError) || error.code !== 'forbidden') throw error
			readable = sql('1 = 0')
		}
		builder.statements.push(
			assertion(
				sql(
					`NOT EXISTS (SELECT 1 FROM data_changes c JOIN data_receipts r ON r.operation_id = c.operation_id WHERE ${
						receiptKey.text.split(' AND ').map(part => `r.${part}`).join(' AND ')
					} AND c.entity_id = ? AND NOT EXISTS (SELECT 1 FROM ${tableName(model.id)} e WHERE e.row_id = c.row_id AND ${readable.text}))`,
					...receiptKey.values,
					model.id,
					...readable.values,
				),
				context.operationId,
				'forbidden',
			),
		)
	}
	for (const effect of context.authorizedOutboxEffects ?? []) {
		builder.statements.push(sql(
			`INSERT INTO data_outbox_events (id, dataset_id, revision_id, action_id, actor_id, invocation_id, operation_id,
			integration_id, target_id, payload_json, payload_digest, authority_ref, authority_generation, policy_generation,
			expires_at, max_attempts, status, attempts, fence, owner_token, cancel_requested)
			SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${builder.fresh.text}`,
			effect.id,
			context.access.datasetId,
			context.access.revisionId,
			context.access.actionId,
			context.access.actorId,
			context.fence.invocationId,
			context.operationId,
			effect.integrationId,
			effect.targetId,
			canonicalJson(effect.payload),
			effect.payloadDigest,
			effect.authorityRef,
			effect.authorityGeneration,
			context.access.generation,
			effect.expiresAt,
			effect.maxAttempts,
			'pending',
			0,
			0,
			null,
			0,
			...builder.fresh.values,
		))
	}
	builder.statements.push(sql(
		`INSERT INTO data_audit (id, dataset_id, invocation_id, actor_id, action_id, operation_id, kind, created_at)
		SELECT ?, ?, ?, ?, ?, r.operation_id, CASE WHEN r.claim_token = ? THEN ? ELSE ? END, ? FROM data_receipts r
		WHERE ${receiptKey.text.split(' AND ').map(part => `r.${part}`).join(' AND ')}`,
		context.uuid(),
		context.access.datasetId,
		context.fence.invocationId,
		context.access.actorId,
		context.access.actionId,
		builder.claimToken,
		command.type,
		'replay',
		context.fence.nowSeconds,
		...receiptKey.values,
	))
	const receiptIndex = builder.statements.length
	builder.statements.push(sql(`SELECT operation_id, request_digest FROM data_receipts WHERE ${receiptKey.text}`, ...receiptKey.values))
	const changesIndex = builder.statements.length
	builder.statements.push(
		sql(
			`SELECT c.entity_id, c.row_id, c.version, c.create_key FROM data_changes c JOIN data_receipts r ON r.operation_id = c.operation_id WHERE ${
				receiptKey.text.split(' AND ').map(part => `r.${part}`).join(' AND ')
			} ORDER BY c.step_id, c.entity_id, c.row_id`,
			...receiptKey.values,
		),
	)
	const outboxIndex = command.effects === undefined ? null : builder.statements.length
	if (outboxIndex !== null) {
		builder.statements.push(
			sql(
				`SELECT e.id FROM data_outbox_events e JOIN data_receipts r ON r.operation_id = e.operation_id WHERE ${
					receiptKey.text.split(' AND ').map(part => `r.${part}`).join(' AND ')
				} ORDER BY e.id`,
				...receiptKey.values,
			),
		)
	}
	builder.statements.push(...finishStatements(context))
	enforcePlanLimits(builder.statements)
	return { type: 'mutation', statements: builder.statements, result: { receiptIndex, changesIndex, outboxIndex } }
}
