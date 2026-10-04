import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { SharedSqlDataEngine } from '../sql-engine.js'
import { tableName } from '../storage.js'
import { changedId, cursorKey, equipmentCreate, equipmentDefinition, id, KernelFixture, SqliteTestDatabase } from './sql-harness.js'

test('two SQLite sessions cannot both commit the same expected version', async () => {
	const directory = await mkdtemp('/tmp/opencode/data-core-sql-')
	const firstDatabase = new SqliteTestDatabase(`${directory}/data.sqlite`)
	const secondDatabase = new SqliteTestDatabase(`${directory}/data.sqlite`)
	try {
		const definition = equipmentDefinition()
		const key = await cursorKey()
		const f = new KernelFixture(definition, firstDatabase, key)
		await f.install()
		const second = new SharedSqlDataEngine({ database: secondDatabase, definition, operatorPolicy: f.policy, cursorKey: key, nowSeconds: () => 100 })
		const rowId = changedId(await f.execute(equipmentCreate()), 'item')
		const results = await Promise.allSettled([f.engine, second].map((engine, index) =>
			engine.execute({
				access: f.access,
				fence: f.fence,
				command: {
					type: 'mutate',
					idempotencyKey: `session-${index}`,
					steps: [
						{ type: 'update', entityId: id(10), rowId, expectedVersion: 1, values: [{ fieldId: id(12), value: index + 2 }], links: [] },
					],
				},
			})
		))
		expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
		const failed = results.find(result => result.status === 'rejected')
		if (failed?.status !== 'rejected') throw new Error('Missing failed CAS')
		expect(failed.reason).toMatchObject({ code: 'conflict' })
		expect(firstDatabase.sqlite.query(`SELECT version FROM ${tableName(id(10))}`).get()).toEqual({ version: 2 })
		expect(firstDatabase.sqlite.query('SELECT calls_remaining FROM data_invocations').get()).toEqual({ calls_remaining: 30 })
		expect(firstDatabase.sqlite.query('SELECT COUNT(*) AS n FROM data_receipts').get()).toEqual({ n: 2 })
	} finally {
		firstDatabase.sqlite.close()
		secondDatabase.sqlite.close()
		await rm(directory, { recursive: true })
	}
})
