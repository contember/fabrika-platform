import { expect, test } from 'bun:test'
import { compileDefinitionInstall } from '../sql-schema.js'
import { columnName, tableName } from '../storage.js'
import { equipmentDefinition, fixture, id } from './sql-harness.js'

test('initial installation refuses existing domain tables instead of silently adopting a different schema', async () => {
	const f = await fixture()
	try {
		const definition = equipmentDefinition()
		const field = definition.entities[0]?.fields[0]
		if (field === undefined) throw new Error('Missing fixture field')
		field.scalar = { type: 'integer', min: 0, max: 10 }
		const plan = await compileDefinitionInstall({
			definition,
			dialect: 'sqlite',
			datasetId: id(500),
			revisionId: id(501),
			generation: f.access.generation,
			executionFence: 1,
		})
		await expect(f.database.batch(plan.statements.map(statement => f.database.prepare(statement.text).bind(...statement.values)))).rejects.toThrow()
		expect(f.sqlite.query('SELECT COUNT(*) AS n FROM data_dataset_state').get()).toEqual({ n: 1 })
		expect(f.sqlite.query('SELECT COUNT(*) AS n FROM data_definitions').get()).toEqual({ n: 1 })
		expect(
			f.sqlite.query<{ type: string }, [string]>(`SELECT type FROM pragma_table_info('${tableName(id(10))}') WHERE name = ?`).get(columnName(id(11)))
				?.type,
		).toBe('TEXT')
	} finally {
		f.sqlite.close()
	}
})
