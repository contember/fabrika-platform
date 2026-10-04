import type { MutateCommand } from '@fabrika/data-contract'
import type { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import { columnName, relationName, tableName } from '../storage.js'
import { changedId, equipmentCreate, equipmentDefinition, fixture, id, query, trainingDefinition } from './sql-harness.js'

const databases: Database[] = []
afterEach(() => {
	for (const database of databases.splice(0)) database.close()
})

test('dynamic unlink row quota rolls back all affected sources and the delete', async () => {
	const f = await fixture()
	databases.push(f.sqlite)
	const rowId = changedId(await f.execute(equipmentCreate()), 'item')
	const insert = f.sqlite.query(
		`INSERT INTO ${tableName(id(20))} (dataset_id, row_id, owner_id, version, operation_id, step_id, ${columnName(id(21))}, ${
			relationName(id(30))
		}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
	)
	for (let index = 0; index < 100; index++) insert.run(f.access.datasetId, id(1000 + index), f.access.actorId, 1, id(999), id(998), 'requested', rowId)
	await expect(
		f.execute({ type: 'mutate', idempotencyKey: 'delete-too-many', steps: [{ type: 'delete', entityId: id(10), rowId, expectedVersion: 1 }] }),
	).rejects.toMatchObject({ code: 'quota' })
	expect(f.sqlite.query(`SELECT COUNT(*) AS n FROM ${tableName(id(20))} WHERE version = 1 AND ${relationName(id(30))} IS NOT NULL`).get()).toEqual({
		n: 100,
	})
	expect(f.sqlite.query(`SELECT version, deleted_at FROM ${tableName(id(10))}`).get()).toEqual({ version: 1, deleted_at: null })
	expect(f.sqlite.query('SELECT calls_remaining FROM data_invocations').get()).toEqual({ calls_remaining: 31 })
})

test('statement quota rejects a valid but oversized batch before any calls are consumed', async () => {
	const f = await fixture()
	databases.push(f.sqlite)
	const command: MutateCommand = {
		type: 'mutate',
		idempotencyKey: 'large',
		steps: Array.from({ length: 20 }, (_, index) => ({
			type: 'create',
			key: `item-${index}`,
			entityId: id(10),
			values: [{ fieldId: id(11), value: 'Item' }, { fieldId: id(12), value: 1 }],
			links: [],
		})),
	}
	await expect(f.execute(command)).rejects.toMatchObject({ code: 'quota' })
	expect(f.sqlite.query('SELECT calls_remaining FROM data_invocations').get()).toEqual({ calls_remaining: 32 })
	expect(f.sqlite.query('SELECT COUNT(*) AS n FROM data_receipts').get()).toEqual({ n: 0 })
})

test('response budget is asserted before returning an expanded page', async () => {
	const f = await fixture()
	databases.push(f.sqlite)
	const insert = f.sqlite.query(
		`INSERT INTO ${tableName(id(20))} (dataset_id, row_id, owner_id, version, operation_id, step_id, ${columnName(id(21))}, ${
			columnName(id(22))
		}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
	)
	for (let index = 0; index < 100; index++) {
		insert.run(f.access.datasetId, id(1000 + index), f.access.actorId, 1, id(999), id(998), 'requested', JSON.stringify({ value: 'x'.repeat(4000) }))
	}
	const selected = query(id(20), [id(22)])
	selected.page.limit = 100
	await expect(f.execute({ type: 'query', query: selected })).rejects.toMatchObject({ code: 'too_large' })
	expect(f.sqlite.query('SELECT calls_remaining FROM data_invocations').get()).toEqual({ calls_remaining: 32 })
})

test('deferred cyclic create-key references commit only after complete required links exist', async () => {
	const definition = equipmentDefinition()
	definition.relations.push({
		id: id(80),
		name: 'Peer',
		sourceEntityId: id(10),
		targetEntityId: id(10),
		cardinality: 'oneToOne',
		required: true,
		onDelete: 'restrict',
		join: null,
	})
	const f = await fixture(definition)
	databases.push(f.sqlite)
	const result = await f.execute({
		type: 'mutate',
		idempotencyKey: 'cycle',
		steps: [
			{
				type: 'create',
				key: 'a',
				entityId: id(10),
				values: [{ fieldId: id(11), value: 'A' }, { fieldId: id(12), value: 1 }],
				links: [{ relationId: id(80), targets: [{ createdKey: 'b' }] }],
			},
			{
				type: 'create',
				key: 'b',
				entityId: id(10),
				values: [{ fieldId: id(11), value: 'B' }, { fieldId: id(12), value: 1 }],
				links: [{ relationId: id(80), targets: [{ createdKey: 'a' }] }],
			},
		],
	})
	const a = changedId(result, 'a')
	const b = changedId(result, 'b')
	expect(f.sqlite.query(`SELECT ${relationName(id(80))} AS peer FROM ${tableName(id(10))} WHERE row_id = ?`).get(a)).toEqual({ peer: b })
	await expect(f.execute(equipmentCreate('missing-peer'))).rejects.toMatchObject({ code: 'not_found' })
	expect(f.sqlite.query(`SELECT COUNT(*) AS n FROM ${tableName(id(10))}`).get()).toEqual({ n: 2 })
})

test('hidden uniqueness conflicts use constant not-found guards, not raw SQL failures', async () => {
	const definition = equipmentDefinition()
	definition.entities[0]?.unique.push({ id: id(80), fieldIds: [id(11)] })
	const f = await fixture(definition)
	databases.push(f.sqlite)
	await f.execute(equipmentCreate())
	f.sqlite.query(`UPDATE ${tableName(id(10))} SET owner_id = ?`).run('bob')
	await expect(f.execute(equipmentCreate('duplicate'))).rejects.toMatchObject({ code: 'not_found', message: 'not_found' })
})

test('many-to-many shorthand preserves existing custom values and initializes missing joins', async () => {
	const f = await fixture(trainingDefinition())
	databases.push(f.sqlite)
	const result = await f.execute({
		type: 'mutate',
		idempotencyKey: 'initial',
		steps: [
			{ type: 'create', key: 'course', entityId: id(90), values: [{ fieldId: id(91), value: 'SQL' }], links: [] },
			{ type: 'create', key: 'alice', entityId: id(110), values: [{ fieldId: id(111), value: 'Alice' }], links: [] },
			{ type: 'create', key: 'bob', entityId: id(110), values: [{ fieldId: id(111), value: 'Bob' }], links: [] },
			{
				type: 'create',
				key: 'enrollment',
				entityId: id(100),
				values: [{ fieldId: id(102), value: '90.00' }],
				links: [
					{ relationId: id(120), targets: [{ createdKey: 'course' }] },
					{ relationId: id(121), targets: [{ createdKey: 'alice' }] },
				],
			},
		],
	})
	const course = changedId(result, 'course')
	await f.execute({
		type: 'mutate',
		idempotencyKey: 'replace',
		steps: [{
			type: 'update',
			entityId: id(90),
			rowId: course,
			expectedVersion: 1,
			values: [],
			links: [
				{
					relationId: id(122),
					targets: [{ rowId: changedId(result, 'alice'), expectedVersion: 1 }, { rowId: changedId(result, 'bob'), expectedVersion: 1 }],
				},
			],
		}],
	})
	expect(f.sqlite.query(`SELECT ${columnName(id(102))} AS score FROM ${tableName(id(100))} WHERE row_id = ?`).get(changedId(result, 'enrollment')))
		.toEqual({ score: 9000 })
	expect(f.sqlite.query(`SELECT COUNT(*) AS n FROM ${tableName(id(100))} WHERE deleted_at IS NULL`).get()).toEqual({ n: 2 })
	await f.execute({
		type: 'mutate',
		idempotencyKey: 'clear',
		steps: [{ type: 'update', entityId: id(90), rowId: course, expectedVersion: 2, values: [], links: [{ relationId: id(122), targets: [] }] }],
	})
	expect(f.sqlite.query(`SELECT COUNT(*) AS n FROM ${tableName(id(100))} WHERE deleted_at IS NULL`).get()).toEqual({ n: 0 })
})

test('required many-to-many relations survive explicit join CRUD without losing their last endpoint', async () => {
	const definition = trainingDefinition()
	const relation = definition.relations.find(item => item.id === id(122))
	if (relation === undefined) throw new Error('Missing fixture relation')
	relation.required = true
	relation.onDelete = 'restrict'
	const f = await fixture(definition)
	databases.push(f.sqlite)
	await expect(
		f.execute({
			type: 'mutate',
			idempotencyKey: 'missing-join',
			steps: [{ type: 'create', key: 'course', entityId: id(90), values: [{ fieldId: id(91), value: 'SQL' }], links: [] }],
		}),
	).rejects.toMatchObject({ code: 'not_found' })
	const result = await f.execute({
		type: 'mutate',
		idempotencyKey: 'complete-join',
		steps: [
			{ type: 'create', key: 'course', entityId: id(90), values: [{ fieldId: id(91), value: 'SQL' }], links: [] },
			{ type: 'create', key: 'learner', entityId: id(110), values: [{ fieldId: id(111), value: 'Alice' }], links: [] },
			{
				type: 'create',
				key: 'enrollment',
				entityId: id(100),
				values: [],
				links: [
					{ relationId: id(120), targets: [{ createdKey: 'course' }] },
					{ relationId: id(121), targets: [{ createdKey: 'learner' }] },
				],
			},
		],
	})
	await expect(
		f.execute({
			type: 'mutate',
			idempotencyKey: 'remove-last',
			steps: [{ type: 'delete', entityId: id(100), rowId: changedId(result, 'enrollment'), expectedVersion: 1 }],
		}),
	).rejects.toMatchObject({ code: 'not_found' })
	expect(f.sqlite.query(`SELECT version, deleted_at FROM ${tableName(id(100))}`).get()).toEqual({ version: 1, deleted_at: null })
})
