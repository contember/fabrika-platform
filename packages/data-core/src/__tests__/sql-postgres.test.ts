import { describe, expect, test } from 'bun:test'
import { PostgresDatabase } from '../../../platform-node/src/sql-postgres.js'
import { columnName, tableName } from '../storage.js'
import { changedId, cursorKey, equipmentCreate, equipmentDefinition, id, KernelFixture, query, trainingDefinition } from './sql-harness.js'

const { FABRIKA_TEST_POSTGRES_URL: url } = process.env
if (url === undefined) console.warn('SQL kernel Postgres tests skipped: set FABRIKA_TEST_POSTGRES_URL to run real backend witnesses')

async function withPostgres(training: boolean, run: (fixture: KernelFixture) => Promise<void>): Promise<void> {
	if (url === undefined) throw new Error('Missing Postgres test configuration')
	const schema = `kernel_${crypto.randomUUID().replaceAll('-', '')}`
	const admin = PostgresDatabase.connect(url)
	let database: PostgresDatabase | null = null
	try {
		await admin.prepare(`CREATE SCHEMA ${schema}`).run()
		database = PostgresDatabase.connect(url, { connection: { search_path: schema }, max: 4 })
		const fixture = new KernelFixture(training ? trainingDefinition() : equipmentDefinition(), database, await cursorKey())
		await fixture.install('postgres')
		await run(fixture)
	} finally {
		await database?.close()
		await admin.prepare(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).run()
		await admin.close()
	}
}

describe.skipIf(url === undefined)('SQL kernel on real Postgres', () => {
	test('guarded batch rollback includes domain data, receipt, audit and quota', async () => {
		await withPostgres(false, async f => {
			const rowId = changedId(await f.execute(equipmentCreate()), 'item')
			await expect(f.execute({
				type: 'mutate',
				idempotencyKey: 'failed',
				steps: [
					{ type: 'update', entityId: id(10), rowId, expectedVersion: 1, values: [{ fieldId: id(12), value: 2 }], links: [] },
					{ type: 'update', entityId: id(10), rowId, expectedVersion: 1, values: [], links: [] },
				],
			})).rejects.toMatchObject({ code: 'conflict' })
			expect(await f.database.prepare(`SELECT version FROM ${tableName(id(10))}`).first<Record<string, unknown>>()).toEqual({ version: '1' })
			expect(await f.database.prepare('SELECT calls_remaining FROM data_invocations').first<Record<string, unknown>>()).toEqual({ calls_remaining: 31 })
			expect(await f.database.prepare('SELECT COUNT(*) AS n FROM data_receipts').first<Record<string, unknown>>()).toEqual({ n: '1' })
			expect(await f.database.prepare('SELECT COUNT(*) AS n FROM data_audit').first<Record<string, unknown>>()).toEqual({ n: '1' })
		})
	})

	test('simultaneous CAS calls serialize on the dataset row and only one commits', async () => {
		await withPostgres(false, async f => {
			const rowId = changedId(await f.execute(equipmentCreate()), 'item')
			const attempts = await Promise.allSettled([2, 3].map(value =>
				f.execute({
					type: 'mutate',
					idempotencyKey: `race-${value}`,
					steps: [
						{ type: 'update', entityId: id(10), rowId, expectedVersion: 1, values: [{ fieldId: id(12), value }], links: [] },
					],
				})
			))
			expect(attempts.filter(result => result.status === 'fulfilled')).toHaveLength(1)
			expect(attempts.filter(result => result.status === 'rejected')).toHaveLength(1)
			expect(await f.database.prepare(`SELECT version FROM ${tableName(id(10))}`).first<Record<string, unknown>>()).toEqual({ version: '2' })
			expect(await f.database.prepare('SELECT calls_remaining FROM data_invocations').first<Record<string, unknown>>()).toEqual({ calls_remaining: 30 })
		})
	})

	test('custom decimal joins decode BIGINT losslessly and support native relation queries', async () => {
		await withPostgres(true, async f => {
			await f.execute({
				type: 'mutate',
				idempotencyKey: 'join',
				steps: [
					{ type: 'create', key: 'course', entityId: id(90), values: [{ fieldId: id(91), value: 'SQL' }], links: [] },
					{ type: 'create', key: 'learner', entityId: id(110), values: [{ fieldId: id(111), value: 'Alice' }], links: [] },
					{
						type: 'create',
						key: 'enrollment',
						entityId: id(100),
						values: [{ fieldId: id(102), value: '90.00' }],
						links: [
							{ relationId: id(120), targets: [{ createdKey: 'course' }] },
							{ relationId: id(121), targets: [{ createdKey: 'learner' }] },
						],
					},
				],
			})
			expect(await f.database.prepare(`SELECT ${columnName(id(102))} AS score FROM ${tableName(id(100))}`).first<Record<string, unknown>>()).toEqual({
				score: '9000',
			})
			const selected = query(id(90), [id(91)])
			selected.relations = [{ relationId: id(122), direction: 'forward', query: { ...query(id(110), [id(111)]), relations: [] } }]
			const result = await f.execute({ type: 'query', query: selected })
			if (result.type !== 'query') throw new Error('Expected query')
			expect(result.page.rows[0]?.relations[0]?.count).toBe(1)
		})
	})
})
