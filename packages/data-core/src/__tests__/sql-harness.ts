import type { DataCommand, DataDefinition, DataResult, EntityAccess, Query } from '@fabrika/data-contract'
import type { SqlDatabase, SqlQueryResult, SqlStatement } from '@fabrika/platform'
import { Database, type SQLQueryBindings } from 'bun:sqlite'
import { SharedSqlDataEngine } from '../sql-engine.js'
import { compileDefinitionInstall } from '../sql-schema.js'
import type { AccessContext, InvocationSqlFence, TrustedOperatorPolicy } from '../sql-seam.js'

function binding(value: unknown): SQLQueryBindings {
	if (value === null || typeof value === 'string' || typeof value === 'number') return value
	throw new Error('Invalid test SQL binding')
}

class Statement implements SqlStatement {
	constructor(readonly database: Database, readonly text: string, readonly values: SQLQueryBindings[] = []) {}
	bind(...values: unknown[]): SqlStatement {
		return new Statement(this.database, this.text, values.map(binding))
	}
	async first<T>(): Promise<T | null> {
		return this.database.query<T, SQLQueryBindings[]>(this.text).get(...this.values)
	}
	allSync<T>(): SqlQueryResult<T> {
		return { results: this.database.query<T, SQLQueryBindings[]>(this.text).all(...this.values) }
	}
	async all<T>(): Promise<SqlQueryResult<T>> {
		return this.allSync<T>()
	}
	async run() {
		return { meta: { changes: this.database.query(this.text).run(...this.values).changes } }
	}
}

export class SqliteTestDatabase implements SqlDatabase {
	readonly sqlite: Database
	constructor(path = ':memory:') {
		this.sqlite = new Database(path)
		this.sqlite.exec('PRAGMA foreign_keys = ON')
		this.sqlite.exec('PRAGMA busy_timeout = 10000')
	}
	prepare(text: string): SqlStatement {
		return new Statement(this.sqlite, text)
	}
	async batch<T>(statements: SqlStatement[]): Promise<SqlQueryResult<T>[]> {
		return this.sqlite.transaction(() =>
			statements.map(statement => {
				if (!(statement instanceof Statement) || statement.database !== this.sqlite) throw new Error('Foreign test SQL statement')
				return statement.allSync<T>()
			})
		)()
	}
}

export function id(number: number): string {
	return `00000000-0000-4000-8000-${number.toString(16).padStart(12, '0')}`
}

export function modelAccess(entityId: string, fields: string[]): EntityAccess {
	return {
		entityId,
		operations: ['read', 'create', 'update', 'delete'],
		readFields: fields,
		writeFields: fields,
		filterFields: fields,
		orderFields: fields,
		where: { all: [] },
	}
}

export function equipmentDefinition(): DataDefinition {
	return {
		formatVersion: 1,
		kernelVersion: 1,
		schemaRevisionId: id(1),
		entities: [
			{
				id: id(10),
				name: 'Equipment',
				fields: [
					{ id: id(11), name: 'Name', scalar: { type: 'text', maxLength: 200 }, nullable: false },
					{ id: id(12), name: 'Quantity', scalar: { type: 'integer', min: 0, max: 1000 }, nullable: false },
				],
				unique: [],
				indexes: [],
			},
			{
				id: id(20),
				name: 'Loan',
				fields: [
					{ id: id(21), name: 'Status', scalar: { type: 'enum', values: ['requested', 'lent'] }, nullable: false },
					{ id: id(22), name: 'Details', scalar: { type: 'json', maxBytes: 4096, maxDepth: 4 }, nullable: true },
				],
				unique: [],
				indexes: [],
			},
		],
		relations: [{
			id: id(30),
			name: 'Item',
			sourceEntityId: id(20),
			targetEntityId: id(10),
			cardinality: 'manyToOne',
			required: false,
			onDelete: 'unlink',
			join: null,
		}],
		actions: [{
			id: id(40),
			name: 'Manage',
			permission: 'equipment.manage',
			mode: 'write',
			input: [],
			access: [modelAccess(id(10), [id(11), id(12)]), { ...modelAccess(id(20), [id(21), id(22)]), filterFields: [id(21)], orderFields: [id(21)] }],
			transitionIds: [id(51)],
			integrationIds: [],
		}],
		workflows: [{
			id: id(50),
			entityId: id(20),
			stateFieldId: id(21),
			initialState: 'requested',
			states: ['requested', 'lent'],
			transitions: [{ id: id(51), name: 'Lend', actionId: id(40), from: 'requested', to: 'lent', guard: { all: [] }, assignments: [] }],
		}],
	}
}

export function trainingDefinition(): DataDefinition {
	const definition = equipmentDefinition()
	definition.entities = [
		{
			id: id(90),
			name: 'Course',
			fields: [{ id: id(91), name: 'Title', scalar: { type: 'text', maxLength: 200 }, nullable: false }],
			unique: [],
			indexes: [],
		},
		{
			id: id(110),
			name: 'Learner',
			fields: [{ id: id(111), name: 'Name', scalar: { type: 'text', maxLength: 200 }, nullable: false }],
			unique: [],
			indexes: [],
		},
		{
			id: id(100),
			name: 'Enrollment',
			fields: [
				{ id: id(101), name: 'Progress', scalar: { type: 'enum', values: ['enrolled', 'complete'] }, nullable: false },
				{ id: id(102), name: 'Score', scalar: { type: 'decimal', scale: 2, precision: 5 }, nullable: true },
			],
			unique: [],
			indexes: [],
		},
	]
	definition.relations = [
		{
			id: id(120),
			name: 'Course',
			sourceEntityId: id(100),
			targetEntityId: id(90),
			cardinality: 'manyToOne',
			required: true,
			onDelete: 'restrict',
			join: null,
		},
		{
			id: id(121),
			name: 'Learner',
			sourceEntityId: id(100),
			targetEntityId: id(110),
			cardinality: 'manyToOne',
			required: true,
			onDelete: 'restrict',
			join: null,
		},
		{
			id: id(122),
			name: 'Learners',
			sourceEntityId: id(90),
			targetEntityId: id(110),
			cardinality: 'manyToMany',
			required: false,
			onDelete: 'unlink',
			join: { entityId: id(100), leftRelationId: id(120), rightRelationId: id(121) },
		},
	]
	const declared = definition.actions[0]
	if (declared === undefined) throw new Error('Missing fixture action')
	declared.permission = 'training.manage'
	declared.access = [modelAccess(id(90), [id(91)]), modelAccess(id(110), [id(111)]), modelAccess(id(100), [id(101), id(102)])]
	definition.workflows = [{
		id: id(50),
		entityId: id(100),
		stateFieldId: id(101),
		initialState: 'enrolled',
		states: ['enrolled', 'complete'],
		transitions: [{ id: id(51), name: 'Complete', actionId: id(40), from: 'enrolled', to: 'complete', guard: { all: [] }, assignments: [] }],
	}]
	return definition
}

export function query(entityId = id(10), fields = [id(11), id(12)]): Query {
	return { entityId, fields, where: { all: [] }, orderBy: [], page: { limit: 25, cursor: null }, count: true, relations: [] }
}

export async function cursorKey(): Promise<CryptoKey> {
	return crypto.subtle.importKey('raw', new Uint8Array(32).fill(17), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}

export class KernelFixture {
	readonly access: AccessContext
	readonly fence: InvocationSqlFence
	readonly policy: TrustedOperatorPolicy
	readonly database: SqlDatabase
	readonly engine: SharedSqlDataEngine

	constructor(readonly definition: DataDefinition, database: SqlDatabase, key: CryptoKey, actor = 'alice') {
		this.database = database
		const permission = definition.actions[0]?.permission
		if (permission === undefined) throw new Error('Missing fixture permission')
		this.access = {
			actorId: actor,
			projectId: 'project',
			appId: 'app',
			environment: 'preview',
			datasetId: id(200),
			revisionId: id(201),
			actionId: id(40),
			generation: 'a'.repeat(64),
			authorityGeneration: 'b'.repeat(64),
			permissions: [{ action: permission, scope: null, source: 'grant' }],
			input: {},
		}
		this.fence = {
			invocationId: id(202),
			datasetId: this.access.datasetId,
			revisionId: this.access.revisionId,
			actionId: this.access.actionId,
			actorId: actor,
			generation: this.access.generation,
			authorityGeneration: this.access.authorityGeneration,
			executionFence: 1,
			nowSeconds: 100,
		}
		this.policy = { owner: 'actor', scopes: null, entityAccess: structuredClone(definition.actions[0]?.access ?? []) }
		this.engine = new SharedSqlDataEngine({ database, definition, operatorPolicy: this.policy, cursorKey: key, nowSeconds: () => 100 })
	}

	async install(dialect: 'sqlite' | 'postgres' = 'sqlite'): Promise<void> {
		const plan = await compileDefinitionInstall({
			definition: this.definition,
			dialect,
			datasetId: this.access.datasetId,
			revisionId: this.access.revisionId,
			generation: this.access.generation,
			executionFence: 1,
		})
		await this.database.batch(plan.statements.map(statement => this.database.prepare(statement.text).bind(...statement.values)))
		await this.database.prepare(
			'INSERT INTO data_invocations (id, dataset_id, revision_id, action_id, actor_id, generation, authority_generation, execution_fence, state, expires_at, calls_remaining) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
		)
			.bind(
				this.fence.invocationId,
				this.access.datasetId,
				this.access.revisionId,
				this.access.actionId,
				this.access.actorId,
				this.access.generation,
				this.access.authorityGeneration,
				1,
				'active',
				200,
				32,
			).run()
	}

	async execute(command: DataCommand): Promise<DataResult> {
		return this.engine.execute({ command, access: this.access, fence: this.fence })
	}
}

export async function fixture(definition = equipmentDefinition()): Promise<KernelFixture & { sqlite: Database }> {
	const database = new SqliteTestDatabase()
	const result = new KernelFixture(definition, database, await cursorKey())
	await result.install()
	return Object.assign(result, { sqlite: database.sqlite })
}

export function equipmentCreate(key = 'item', name = 'Drill'): DataCommand {
	return {
		type: 'mutate',
		idempotencyKey: key,
		steps: [{ type: 'create', key, entityId: id(10), values: [{ fieldId: id(11), value: name }, { fieldId: id(12), value: 1 }], links: [] }],
	}
}

export function changedId(result: DataResult, key: string): string {
	if (result.type !== 'mutation') throw new Error('Not a mutation')
	const change = result.receipt.changes.find(item => item.key === key)
	if (change === undefined) throw new Error('Missing fixture change')
	return change.rowId
}
