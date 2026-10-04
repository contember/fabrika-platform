import type { Query } from '@fabrika/data-contract'
import type { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import { SharedSqlDataEngine } from '../sql-engine.js'
import { columnName, tableName } from '../storage.js'
import { changedId, cursorKey, equipmentCreate, equipmentDefinition, fixture, id, query } from './sql-harness.js'

const databases: Database[] = []
afterEach(() => {
	for (const database of databases.splice(0)) database.close()
})

test('operator field ceilings reject projections, filters and ordering rather than masking data', async () => {
	const f = await fixture()
	databases.push(f.sqlite)
	await f.execute(equipmentCreate())
	const policy = structuredClone(f.policy)
	const access = policy.entityAccess[0]
	if (access === undefined) throw new Error('Missing fixture access')
	access.readFields = [id(11)]
	access.filterFields = [id(11)]
	access.orderFields = [id(11)]
	const engine = new SharedSqlDataEngine({
		database: f.database,
		definition: f.definition,
		operatorPolicy: policy,
		cursorKey: await cursorKey(),
		nowSeconds: () => 100,
	})
	const candidates: Query[] = [query(), { ...query(id(10), [id(11)]), orderBy: [{ fieldId: id(12), direction: 'asc' }] }, {
		...query(id(10), [id(11)]),
		where: { all: [{ fieldId: id(12), op: 'eq', value: { type: 'literal', value: 1 } }] },
	}]
	for (const selected of candidates) {
		await expect(engine.execute({ command: { type: 'query', query: selected }, access: f.access, fence: f.fence })).rejects.toMatchObject({
			code: 'forbidden',
		})
	}
	expect(f.sqlite.query('SELECT calls_remaining FROM data_invocations').get()).toEqual({ calls_remaining: 31 })
})

test('dataset, owner and exact IAM scope clauses intersect query selectors and counts', async () => {
	const f = await fixture()
	databases.push(f.sqlite)
	const rowId = changedId(await f.execute(equipmentCreate()), 'item')
	f.access.scope = { type: 'team', value: 'north' }
	f.access.permissions = [{ action: 'equipment.*', scope: f.access.scope, source: 'grant' }]
	f.sqlite.query(`UPDATE ${tableName(id(10))} SET scope_type = ?, scope_value = ?`).run('team', 'south')
	const result = await f.execute({ type: 'query', query: { ...query(), byIds: [rowId] } })
	if (result.type !== 'query') throw new Error('Expected query')
	expect(result.page).toEqual({ rows: [], count: 0, next: null })
	f.sqlite.query(`UPDATE ${tableName(id(10))} SET scope_value = ?`).run('north')
	const permitted = await f.execute({ type: 'query', query: query() })
	if (permitted.type !== 'query') throw new Error('Expected query')
	expect(permitted.page.count).toBe(1)
	delete f.access.scope
	await expect(f.execute({ type: 'query', query: query() })).rejects.toMatchObject({ code: 'forbidden' })
})

test('read actions cannot mutate even with global wildcard IAM permission', async () => {
	const definition = equipmentDefinition()
	definition.workflows = []
	const declared = definition.actions[0]
	if (declared === undefined) throw new Error('Missing fixture action')
	declared.mode = 'read'
	declared.transitionIds = []
	for (const access of declared.access) {
		access.operations = ['read']
		access.writeFields = []
	}
	const f = await fixture(definition)
	databases.push(f.sqlite)
	f.access.permissions = [{ action: '*', scope: null, source: 'grant' }]
	await expect(f.execute(equipmentCreate())).rejects.toMatchObject({ code: 'forbidden' })
	expect(f.sqlite.query('SELECT calls_remaining FROM data_invocations').get()).toEqual({ calls_remaining: 32 })
})

test('ordering cursors handle nullable values and counts remain before pagination', async () => {
	const definition = equipmentDefinition()
	const name = definition.entities[0]?.fields[0]
	if (name === undefined) throw new Error('Missing fixture field')
	name.nullable = true
	const f = await fixture(definition)
	databases.push(f.sqlite)
	const create = (key: string, value: string | null) =>
		f.execute({
			type: 'mutate',
			idempotencyKey: key,
			steps: [{ type: 'create', key, entityId: id(10), values: [{ fieldId: id(11), value }, { fieldId: id(12), value: 1 }], links: [] }],
		})
	await create('null', null)
	await create('a', 'A')
	await create('b', 'B')
	const selected = query()
	selected.orderBy = [{ fieldId: id(11), direction: 'desc' }]
	selected.page.limit = 1
	const values: unknown[] = []
	do {
		const result = await f.execute({ type: 'query', query: selected })
		if (result.type !== 'query') throw new Error('Expected query')
		expect(result.page.count).toBe(3)
		values.push(result.page.rows[0]?.values[0]?.value)
		selected.page.cursor = result.page.next
	} while (selected.page.cursor !== null)
	expect(values).toEqual([null, 'B', 'A'])
})

test('SQL names reject injection and known UUIDs never become raw user literals', async () => {
	const f = await fixture()
	databases.push(f.sqlite)
	await expect(f.execute({ type: 'query', query: { ...query(), entityId: 'items; DROP TABLE data_invocations' } })).rejects.toMatchObject({
		code: 'invalid_input',
	})
	await f.execute(equipmentCreate('injection', "'); DROP TABLE data_invocations; --"))
	expect(f.sqlite.query(`SELECT ${columnName(id(11))} AS value FROM ${tableName(id(10))}`).get()).toEqual({
		value: "'); DROP TABLE data_invocations; --",
	})
})

test('dataset predicates isolate rows and relation endpoints sharing the same physical tables', async () => {
	const f = await fixture()
	databases.push(f.sqlite)
	await f.execute(equipmentCreate())
	f.sqlite.query('INSERT INTO data_dataset_state (dataset_id, active_revision, generation, execution_fence) VALUES (?, ?, ?, ?)').run(
		id(500),
		f.access.revisionId,
		f.access.generation,
		1,
	)
	f.sqlite.query(
		`INSERT INTO ${tableName(id(10))} (dataset_id, row_id, owner_id, version, operation_id, step_id, ${columnName(id(11))}, ${
			columnName(id(12))
		}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
	)
		.run(id(500), id(501), f.access.actorId, 1, id(502), id(503), 'Foreign dataset', 1)
	const result = await f.execute({ type: 'query', query: query() })
	if (result.type !== 'query') throw new Error('Expected query')
	expect(result.page.count).toBe(1)
	const narrowed = await f.execute({ type: 'query', query: { ...query(), byIds: [id(501)] } })
	if (narrowed.type !== 'query') throw new Error('Expected query')
	expect(narrowed.page.rows).toEqual([])
	await expect(
		f.execute({
			type: 'mutate',
			idempotencyKey: 'cross-dataset-link',
			steps: [{
				type: 'create',
				entityId: id(20),
				key: 'loan',
				values: [],
				links: [
					{ relationId: id(30), targets: [{ rowId: id(501), expectedVersion: 1 }] },
				],
			}],
		}),
	).rejects.toMatchObject({ code: 'not_found' })
})
