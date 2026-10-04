import type { DataDefinition, Field } from '@fabrika/data-contract'
import { digest } from './cursor.js'
import { validateDataDefinition } from './model.js'
import { fail, sql, type SqlPlanStatement } from './sql-seam.js'
import { canonicalStorageId, columnName, relationName, tableName } from './storage.js'

export const kernelDdl: readonly string[] = [
	'CREATE TABLE IF NOT EXISTS data_dataset_state (dataset_id TEXT PRIMARY KEY, active_revision TEXT NOT NULL, generation TEXT NOT NULL, execution_fence INTEGER NOT NULL, lock_token TEXT)',
	'CREATE TABLE IF NOT EXISTS data_invocations (id TEXT PRIMARY KEY, dataset_id TEXT NOT NULL REFERENCES data_dataset_state(dataset_id), revision_id TEXT NOT NULL, action_id TEXT NOT NULL, actor_id TEXT NOT NULL, generation TEXT NOT NULL, authority_generation TEXT NOT NULL, execution_fence INTEGER NOT NULL, state TEXT NOT NULL, expires_at INTEGER NOT NULL, calls_remaining INTEGER NOT NULL CHECK (calls_remaining >= 0), lock_token TEXT)',
	'CREATE TABLE IF NOT EXISTS data_assertions (token TEXT NOT NULL, forbidden_ok INTEGER NOT NULL DEFAULT 1 CONSTRAINT data_guard_forbidden CHECK (forbidden_ok = 1), not_found_ok INTEGER NOT NULL DEFAULT 1 CONSTRAINT data_guard_not_found CHECK (not_found_ok = 1), conflict_ok INTEGER NOT NULL DEFAULT 1 CONSTRAINT data_guard_conflict CHECK (conflict_ok = 1), quota_ok INTEGER NOT NULL DEFAULT 1 CONSTRAINT data_guard_quota CHECK (quota_ok = 1), too_large_ok INTEGER NOT NULL DEFAULT 1 CONSTRAINT data_guard_too_large CHECK (too_large_ok = 1))',
	'CREATE TABLE IF NOT EXISTS data_definitions (dataset_id TEXT NOT NULL, revision_id TEXT NOT NULL, generation TEXT NOT NULL, definition_digest TEXT NOT NULL, PRIMARY KEY (dataset_id, revision_id), FOREIGN KEY (dataset_id) REFERENCES data_dataset_state(dataset_id))',
	'CREATE TABLE IF NOT EXISTS data_receipts (dataset_id TEXT NOT NULL, actor_id TEXT NOT NULL, action_id TEXT NOT NULL, request_key TEXT NOT NULL, request_digest TEXT NOT NULL, operation_id TEXT NOT NULL UNIQUE, revision_id TEXT NOT NULL, generation TEXT NOT NULL, claim_token TEXT NOT NULL, PRIMARY KEY (dataset_id, actor_id, action_id, request_key))',
	'CREATE TABLE IF NOT EXISTS data_changes (operation_id TEXT NOT NULL REFERENCES data_receipts(operation_id), step_id TEXT NOT NULL, entity_id TEXT NOT NULL, row_id TEXT NOT NULL, version BIGINT NOT NULL, create_key TEXT, kind TEXT NOT NULL, PRIMARY KEY (operation_id, step_id, entity_id, row_id))',
	'CREATE TABLE IF NOT EXISTS data_audit (id TEXT PRIMARY KEY, dataset_id TEXT NOT NULL, invocation_id TEXT NOT NULL, actor_id TEXT NOT NULL, action_id TEXT NOT NULL, operation_id TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL)',
]

export interface DefinitionInstall {
	definition: DataDefinition
	dialect: 'sqlite' | 'postgres'
	datasetId: string
	revisionId: string
	generation: string
	executionFence: number
}

export interface DefinitionInstallPlan {
	type: 'install'
	statements: readonly SqlPlanStatement[]
	definitionDigest: string
}

function literal(value: string): string {
	return `'${value.replaceAll("'", "''")}'`
}

function fieldDdl(field: Field, dialect: DefinitionInstall['dialect']): string {
	const name = columnName(field.id)
	const scalar = field.scalar
	const numeric = scalar.type === 'integer' || scalar.type === 'decimal' || scalar.type === 'boolean'
	const type = numeric ? dialect === 'postgres' ? 'BIGINT' : 'INTEGER' : 'TEXT'
	const checks: string[] = []
	if (numeric && dialect === 'sqlite') checks.push(`typeof(${name}) = 'integer'`)
	if (scalar.type === 'integer') checks.push(`${name} >= ${scalar.min} AND ${name} <= ${scalar.max}`)
	if (scalar.type === 'boolean') checks.push(`${name} IN (0, 1)`)
	if (scalar.type === 'decimal') {
		const maximum = (10n ** BigInt(scalar.precision) - 1n).toString()
		checks.push(`${name} >= -${maximum} AND ${name} <= ${maximum}`)
	}
	if (scalar.type === 'enum') checks.push(`${name} IN (${scalar.values.map(literal).join(', ')})`)
	if (scalar.type === 'text') checks.push(`length(${name}) <= ${scalar.maxLength}`)
	return `${name} ${type}${!numeric && dialect === 'postgres' ? ' COLLATE "C"' : ''}${field.nullable ? '' : ' NOT NULL'}${
		checks.map(check => ` CHECK (${name} IS NULL OR (${check}))`).join('')
	}`
}

export async function compileDefinitionInstall(input: DefinitionInstall): Promise<DefinitionInstallPlan> {
	const definition = validateDataDefinition(input.definition)
	canonicalStorageId(input.datasetId)
	canonicalStorageId(input.revisionId)
	if (!Number.isSafeInteger(input.executionFence) || input.executionFence < 0 || input.executionFence > 2147483647 || input.generation.length === 0) {
		return fail('invalid_input')
	}
	const definitionDigest = await digest(definition)
	const statements: SqlPlanStatement[] = kernelDdl.map(text => sql(text))
	const foreignKeys: SqlPlanStatement[] = []
	statements.push(
		sql(
			'INSERT INTO data_dataset_state (dataset_id, active_revision, generation, execution_fence) VALUES (?, ?, ?, ?)',
			input.datasetId,
			input.revisionId,
			input.generation,
			input.executionFence,
		),
	)
	for (const model of definition.entities) {
		const columns = [
			'dataset_id TEXT NOT NULL',
			'row_id TEXT NOT NULL',
			'owner_id TEXT NOT NULL',
			'scope_type TEXT',
			'scope_value TEXT',
			'version BIGINT NOT NULL CHECK (version > 0 AND version <= 9007199254740991)',
			'operation_id TEXT NOT NULL',
			'step_id TEXT NOT NULL',
			'deleted_at INTEGER',
			...model.fields.map(field => fieldDdl(field, input.dialect)),
		]
		const constraints = ['CHECK ((scope_type IS NULL AND scope_value IS NULL) OR (scope_type IS NOT NULL AND scope_value IS NOT NULL))']
		for (const relation of definition.relations.filter(item => item.sourceEntityId === model.id && item.join === null)) {
			const reference = relationName(relation.id)
			// Required references are asserted after all creates, so cyclic create keys can resolve in one batch.
			columns.push(`${reference} TEXT`)
			const foreignKey = `FOREIGN KEY (dataset_id, ${reference}) REFERENCES ${
				tableName(relation.targetEntityId)
			}(dataset_id, row_id) DEFERRABLE INITIALLY DEFERRED`
			if (input.dialect === 'sqlite') constraints.push(foreignKey)
			else foreignKeys.push(sql(`ALTER TABLE ${tableName(model.id)} ADD CONSTRAINT fk_${canonicalStorageId(relation.id)} ${foreignKey}`))
		}
		columns.push(...constraints, 'PRIMARY KEY (dataset_id, row_id)', 'FOREIGN KEY (dataset_id) REFERENCES data_dataset_state(dataset_id)')
		statements.push(sql(`CREATE TABLE ${tableName(model.id)} (${columns.join(', ')})`))
		for (const set of model.unique) {
			statements.push(
				sql(
					`CREATE UNIQUE INDEX u_${canonicalStorageId(set.id)} ON ${tableName(model.id)} (dataset_id, ${
						set.fieldIds.map(columnName).join(', ')
					}) WHERE deleted_at IS NULL`,
				),
			)
		}
		for (const set of model.indexes) {
			statements.push(
				sql(`CREATE INDEX i_${canonicalStorageId(set.id)} ON ${tableName(model.id)} (dataset_id, ${set.fieldIds.map(columnName).join(', ')})`),
			)
		}
	}
	statements.push(...foreignKeys)
	for (const relation of definition.relations) {
		if (relation.cardinality === 'oneToOne') {
			statements.push(
				sql(
					`CREATE UNIQUE INDEX u_${canonicalStorageId(relation.id)} ON ${tableName(relation.sourceEntityId)} (dataset_id, ${
						relationName(relation.id)
					}) WHERE deleted_at IS NULL`,
				),
			)
		}
		if (relation.join !== null) {
			statements.push(
				sql(
					`CREATE UNIQUE INDEX u_${canonicalStorageId(relation.id)} ON ${tableName(relation.join.entityId)} (dataset_id, ${
						relationName(relation.join.leftRelationId)
					}, ${relationName(relation.join.rightRelationId)}) WHERE deleted_at IS NULL`,
				),
			)
		}
	}
	statements.push(
		sql(
			'INSERT INTO data_definitions (dataset_id, revision_id, generation, definition_digest) VALUES (?, ?, ?, ?)',
			input.datasetId,
			input.revisionId,
			input.generation,
			definitionDigest,
		),
	)
	return { type: 'install', statements, definitionDigest }
}
