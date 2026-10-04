import type { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import { SharedSqlDataEngine } from '../sql-engine.js'
import { tableName } from '../storage.js'
import { changedId, cursorKey, equipmentCreate, fixture, id, type KernelFixture, query } from './sql-harness.js'

const databases: Database[] = []
async function setup(): Promise<KernelFixture & { sqlite: Database }> {
	const result = await fixture()
	databases.push(result.sqlite)
	return result
}
afterEach(() => {
	for (const database of databases.splice(0)) database.close()
})

test('creates, reads, updates and replays a normalized receipt', async () => {
	const f = await setup()
	const first = await f.execute(equipmentCreate())
	expect(await f.execute(equipmentCreate())).toEqual(first)
	const rowId = changedId(first, 'item')
	const page = await f.execute({ type: 'query', query: query() })
	if (page.type !== 'query') throw new Error('Expected query')
	expect(page.page.count).toBe(1)
	expect(page.page.rows[0]?.values[0]?.value).toBe('Drill')
	await f.execute({
		type: 'mutate',
		idempotencyKey: 'update',
		steps: [{ type: 'update', entityId: id(10), rowId, expectedVersion: 1, values: [{ fieldId: id(12), value: 2 }], links: [] }],
	})
	expect(f.sqlite.query(`SELECT version FROM ${tableName(id(10))}`).get()).toEqual({ version: 2 })
	expect(f.sqlite.query('SELECT COUNT(*) AS n FROM data_audit').get()).toEqual({ n: 4 })
})

test('a late CAS failure rolls back earlier domain writes, receipt, audit and call quota', async () => {
	const f = await setup()
	const rowId = changedId(await f.execute(equipmentCreate()), 'item')
	await expect(f.execute({
		type: 'mutate',
		idempotencyKey: 'failed',
		steps: [
			{ type: 'update', entityId: id(10), rowId, expectedVersion: 1, values: [{ fieldId: id(12), value: 3 }], links: [] },
			{ type: 'update', entityId: id(10), rowId, expectedVersion: 1, values: [{ fieldId: id(12), value: 4 }], links: [] },
		],
	})).rejects.toMatchObject({ code: 'conflict', message: 'conflict' })
	expect(f.sqlite.query(`SELECT version FROM ${tableName(id(10))}`).get()).toEqual({ version: 1 })
	expect(f.sqlite.query('SELECT calls_remaining FROM data_invocations').get()).toEqual({ calls_remaining: 31 })
	expect(f.sqlite.query('SELECT COUNT(*) AS n FROM data_receipts').get()).toEqual({ n: 1 })
	expect(f.sqlite.query('SELECT COUNT(*) AS n FROM data_audit').get()).toEqual({ n: 1 })
	expect(f.sqlite.query('SELECT COUNT(*) AS n FROM data_assertions').get()).toEqual({ n: 0 })
})

test('hidden and absent objects have the same refusal; visible stale versions conflict', async () => {
	const f = await setup()
	const rowId = changedId(await f.execute(equipmentCreate()), 'item')
	f.sqlite.query(`UPDATE ${tableName(id(10))} SET owner_id = ?`).run('bob')
	for (const target of [rowId, id(999)]) {
		await expect(
			f.execute({
				type: 'mutate',
				idempotencyKey: target,
				steps: [{ type: 'update', entityId: id(10), rowId: target, expectedVersion: 1, values: [], links: [] }],
			}),
		).rejects.toMatchObject({ code: 'not_found' })
	}
	const result = await f.execute({ type: 'query', query: query() })
	if (result.type !== 'query') throw new Error('Expected query')
	expect(result.page).toEqual({ rows: [], count: 0, next: null })
})

test('fence changes and exhausted calls fail atomically', async () => {
	const f = await setup()
	f.sqlite.query('UPDATE data_dataset_state SET execution_fence = 2').run()
	await expect(f.execute(equipmentCreate())).rejects.toMatchObject({ code: 'forbidden' })
	expect(f.sqlite.query('SELECT calls_remaining FROM data_invocations').get()).toEqual({ calls_remaining: 32 })
	f.sqlite.query('UPDATE data_dataset_state SET execution_fence = 1').run()
	f.sqlite.query('UPDATE data_invocations SET calls_remaining = 0').run()
	await expect(f.execute(equipmentCreate())).rejects.toMatchObject({ code: 'quota' })
	expect(f.sqlite.query('SELECT COUNT(*) AS n FROM data_receipts').get()).toEqual({ n: 0 })
})

test('idempotency binds the full command and rechecks disclosure', async () => {
	const f = await setup()
	await f.execute(equipmentCreate())
	await expect(f.execute(equipmentCreate('item', 'Saw'))).rejects.toMatchObject({ code: 'conflict' })
	f.sqlite.query(`UPDATE ${tableName(id(10))} SET owner_id = ?`).run('bob')
	await expect(f.execute(equipmentCreate())).rejects.toMatchObject({ code: 'forbidden' })
})

test('reusing an explicit operation ID cannot bypass replay suppression or exhausted quota', async () => {
	const f = await setup()
	const input = { command: equipmentCreate(), access: f.access, fence: f.fence, operationId: id(350) }
	const first = await f.engine.execute(input)
	expect(await f.engine.execute(input)).toEqual(first)
	expect(f.sqlite.query(`SELECT COUNT(*) AS n FROM ${tableName(id(10))}`).get()).toEqual({ n: 1 })
	f.sqlite.query('UPDATE data_invocations SET calls_remaining = 0').run()
	await expect(f.engine.execute(input)).rejects.toMatchObject({ code: 'quota' })
	expect(f.sqlite.query('SELECT COUNT(*) AS n FROM data_audit').get()).toEqual({ n: 2 })
})

test('unknown SQL failures are redacted and cannot become fabricated business conflicts', async () => {
	const f = await setup()
	f.sqlite.exec(`CREATE TRIGGER deny_insert BEFORE INSERT ON ${tableName(id(10))} BEGIN SELECT RAISE(ABORT, 'internal fixture detail'); END`)
	await expect(f.execute(equipmentCreate())).rejects.toMatchObject({ code: 'unavailable', message: 'unavailable' })
	expect(f.sqlite.query('SELECT calls_remaining FROM data_invocations').get()).toEqual({ calls_remaining: 32 })
	expect(f.sqlite.query('SELECT COUNT(*) AS n FROM data_receipts').get()).toEqual({ n: 0 })
})

test('invalid internally generated row IDs fail before quota or receipt commits', async () => {
	const f = await setup()
	let generated = 0
	const engine = new SharedSqlDataEngine({
		database: f.database,
		definition: f.definition,
		operatorPolicy: f.policy,
		cursorKey: await cursorKey(),
		nowSeconds: () => 100,
		uuid: () => ++generated < 4 ? id(600 + generated) : 'invalid-internal-id',
	})
	await expect(engine.execute({ command: equipmentCreate(), access: f.access, fence: f.fence })).rejects.toMatchObject({ code: 'unavailable' })
	expect(f.sqlite.query('SELECT calls_remaining FROM data_invocations').get()).toEqual({ calls_remaining: 32 })
	expect(f.sqlite.query('SELECT COUNT(*) AS n FROM data_receipts').get()).toEqual({ n: 0 })
})
