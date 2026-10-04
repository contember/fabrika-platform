import type { DataCommand, JsonValue, MutateCommand, QueryRelation } from '@fabrika/data-contract'
import type { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import { SharedSqlDataEngine } from '../sql-engine.js'
import { relationName, tableName } from '../storage.js'
import { changedId, cursorKey, equipmentCreate, fixture, id, type KernelFixture, query, trainingDefinition } from './sql-harness.js'

const databases: Database[] = []
async function setup(training = false): Promise<KernelFixture & { sqlite: Database }> {
	const f = training ? await fixture(trainingDefinition()) : await fixture()
	databases.push(f.sqlite)
	return f
}
afterEach(() => {
	for (const database of databases.splice(0)) database.close()
})

function loan(itemId: string, details: JsonValue = null): MutateCommand {
	return {
		type: 'mutate',
		idempotencyKey: 'loan',
		steps: [{
			type: 'create',
			key: 'loan',
			entityId: id(20),
			values: [{ fieldId: id(22), value: details }],
			links: [{ relationId: id(30), targets: [{ rowId: itemId, expectedVersion: 1 }] }],
		}],
	}
}

test('link endpoint versions guard the batch without incrementing unchanged endpoints', async () => {
	const f = await setup()
	const itemId = changedId(await f.execute(equipmentCreate()), 'item')
	await f.execute(loan(itemId))
	expect(f.sqlite.query(`SELECT version FROM ${tableName(id(10))}`).get()).toEqual({ version: 1 })
	await f.execute({
		type: 'mutate',
		idempotencyKey: 'item-update',
		steps: [{ type: 'update', entityId: id(10), rowId: itemId, expectedVersion: 1, values: [], links: [] }],
	})
	await expect(f.execute({ ...loan(itemId), idempotencyKey: 'stale-link' })).rejects.toMatchObject({ code: 'conflict' })
	expect(f.sqlite.query(`SELECT COUNT(*) AS n FROM ${tableName(id(20))}`).get()).toEqual({ n: 1 })
})

test('unlink increments authorized incoming rows and rolls back on hidden incoming rows', async () => {
	const f = await setup()
	const itemId = changedId(await f.execute(equipmentCreate()), 'item')
	const loanId = changedId(await f.execute(loan(itemId)), 'loan')
	f.sqlite.query(`UPDATE ${tableName(id(20))} SET owner_id = ?`).run('bob')
	const remove: DataCommand = {
		type: 'mutate',
		idempotencyKey: 'delete',
		steps: [{ type: 'delete', entityId: id(10), rowId: itemId, expectedVersion: 1 }],
	}
	await expect(f.execute(remove)).rejects.toMatchObject({ code: 'not_found' })
	expect(f.sqlite.query(`SELECT deleted_at FROM ${tableName(id(10))}`).get()).toEqual({ deleted_at: null })
	f.sqlite.query(`UPDATE ${tableName(id(20))} SET owner_id = ?`).run('alice')
	const deleted = await f.execute(remove)
	if (deleted.type !== 'mutation') throw new Error('Expected mutation')
	expect(deleted.receipt.changes.map(change => change.rowId).sort()).toEqual([itemId, loanId].sort())
	expect(f.sqlite.query(`SELECT version, ${relationName(id(30))} AS reference FROM ${tableName(id(20))}`).get()).toEqual({
		version: 2,
		reference: null,
	})
	expect(await f.execute(remove)).toEqual(deleted)
})

test('workflow state is protected and transition CAS updates it atomically', async () => {
	const f = await setup()
	const itemId = changedId(await f.execute(equipmentCreate()), 'item')
	const loanId = changedId(await f.execute(loan(itemId)), 'loan')
	await expect(
		f.execute({
			type: 'mutate',
			idempotencyKey: 'override',
			steps: [{ type: 'update', entityId: id(20), rowId: loanId, expectedVersion: 1, values: [{ fieldId: id(21), value: 'lent' }], links: [] }],
		}),
	).rejects.toMatchObject({ code: 'forbidden' })
	await f.execute({ type: 'transition', transitionId: id(51), rowId: loanId, expectedVersion: 1, idempotencyKey: 'lend' })
	await expect(f.execute({ type: 'transition', transitionId: id(51), rowId: loanId, expectedVersion: 1, idempotencyKey: 'lend-again' })).rejects
		.toMatchObject({ code: 'conflict' })
})

test('transition guards cannot disclose state hidden by operator field ceilings', async () => {
	const f = await setup()
	const itemId = changedId(await f.execute(equipmentCreate()), 'item')
	const loanId = changedId(await f.execute(loan(itemId)), 'loan')
	const policy = structuredClone(f.policy)
	const access = policy.entityAccess.find(item => item.entityId === id(20))
	if (access === undefined) throw new Error('Missing fixture access')
	access.readFields = [id(22)]
	access.filterFields = []
	access.orderFields = []
	const engine = new SharedSqlDataEngine({
		database: f.database,
		definition: f.definition,
		operatorPolicy: policy,
		cursorKey: await cursorKey(),
		nowSeconds: () => 100,
	})
	await expect(
		engine.execute({
			access: f.access,
			fence: f.fence,
			command: { type: 'transition', transitionId: id(51), rowId: loanId, expectedVersion: 1, idempotencyKey: 'hidden-state' },
		}),
	).rejects.toMatchObject({ code: 'forbidden' })
	expect(f.sqlite.query('SELECT calls_remaining FROM data_invocations').get()).toEqual({ calls_remaining: 30 })
})

test('JSON custom fields retain prototype-like keys through SQL and decoding', async () => {
	const f = await setup()
	const itemId = changedId(await f.execute(equipmentCreate()), 'item')
	const details = { ['__proto__']: { constructor: 'safe' }, constructor: null }
	await f.execute(loan(itemId, details))
	const result = await f.execute({ type: 'query', query: query(id(20), [id(22)]) })
	if (result.type !== 'query') throw new Error('Expected query')
	expect(result.page.rows[0]?.values[0]?.value).toEqual(details)
})

test('attribute-bearing joins support repeated child paths, authorized counts and parent-bound pagination', async () => {
	const f = await setup(true)
	const result = await f.execute({
		type: 'mutate',
		idempotencyKey: 'training',
		steps: [
			{ type: 'create', key: 'course-a', entityId: id(90), values: [{ fieldId: id(91), value: 'A' }], links: [] },
			{ type: 'create', key: 'course-b', entityId: id(90), values: [{ fieldId: id(91), value: 'B' }], links: [] },
			{ type: 'create', key: 'alice', entityId: id(110), values: [{ fieldId: id(111), value: 'Alice' }], links: [] },
			{ type: 'create', key: 'bob', entityId: id(110), values: [{ fieldId: id(111), value: 'Bob' }], links: [] },
			{
				type: 'create',
				key: 'enrollment-a',
				entityId: id(100),
				values: [{ fieldId: id(102), value: '80.00' }],
				links: [
					{ relationId: id(120), targets: [{ createdKey: 'course-a' }] },
					{ relationId: id(121), targets: [{ createdKey: 'alice' }] },
				],
			},
			{
				type: 'create',
				key: 'enrollment-b',
				entityId: id(100),
				values: [{ fieldId: id(102), value: '90.00' }],
				links: [
					{ relationId: id(120), targets: [{ createdKey: 'course-b' }] },
					{ relationId: id(121), targets: [{ createdKey: 'alice' }] },
				],
			},
			{
				type: 'create',
				key: 'enrollment-c',
				entityId: id(100),
				values: [],
				links: [
					{ relationId: id(120), targets: [{ createdKey: 'course-a' }] },
					{ relationId: id(121), targets: [{ createdKey: 'bob' }] },
				],
			},
		],
	})
	const selected = query(id(90), [id(91)])
	const learners: QueryRelation['query'] = {
		...query(id(110), [id(111)]),
		relations: [{ relationId: id(121), direction: 'inverse', query: { ...query(id(100), [id(101), id(102)]), relations: [] } }],
	}
	learners.page.limit = 1
	selected.relations = [{ relationId: id(122), direction: 'forward', query: learners }]
	const page = await f.execute({ type: 'query', query: selected })
	if (page.type !== 'query') throw new Error('Expected query')
	expect(page.page.count).toBe(2)
	const courseA = page.page.rows.find(row => row.rowId === changedId(result, 'course-a'))
	const courseB = page.page.rows.find(row => row.rowId === changedId(result, 'course-b'))
	expect(courseA?.relations[0]?.count).toBe(2)
	expect(courseB?.relations[0]?.count).toBe(1)
	expect(courseA?.relations[0]?.rows[0]?.relations[0]?.count).toBe(2)
	expect(courseB?.relations[0]?.rows[0]?.relations[0]?.count).toBe(2)
	const token = courseA?.relations[0]?.next
	if (token === undefined || token === null) throw new Error('Missing nested cursor')
	learners.page.cursor = token
	const next = await f.execute({ type: 'query', query: selected })
	if (next.type !== 'query') throw new Error('Expected query')
	expect(next.page.rows.map(row => row.rowId)).toEqual([changedId(result, 'course-a')])
	expect(next.page.rows[0]?.relations[0]?.rows[0]?.rowId).toBe(changedId(result, 'bob'))
	selected.byIds = [changedId(result, 'course-a')]
	expect(await f.execute({ type: 'query', query: selected })).toEqual(next)
	selected.byIds = [changedId(result, 'course-b')]
	await expect(f.execute({ type: 'query', query: selected })).rejects.toMatchObject({ code: 'invalid_input' })
})
