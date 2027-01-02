// Migration 0078 rebuilds `approval_requests` on SQLite, whose CHECK cannot change in place: every stored request keeps
// each of its columns, and a request a person made in the console fits beside them.

import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const MIGRATION = '0078_console_approval_requests.sql'

describe(`${MIGRATION} on SQLite`, () => {
	const directory = join(import.meta.dir, '..', '..', 'migrations')
	const files = readdirSync(directory).filter((file) => file.endsWith('.sql')).sort()
	const sql = (file: string): string => readFileSync(join(directory, file), 'utf8')

	test('keeps every column of a stored request and lets a console request in', () => {
		const sqlite = new Database(':memory:')
		sqlite.exec('PRAGMA foreign_keys = ON')
		for (const file of files.filter((name) => name < MIGRATION)) sqlite.exec(sql(file))
		const columns = sqlite.query<{ name: string; type: string }, []>("SELECT name, type FROM pragma_table_info('approval_requests')").all()
		const named = columns.map(({ name }) => name)
		const insert = `INSERT INTO approval_requests (${named.join(', ')}) VALUES (${named.map(() => '?').join(', ')})`
		// A value of its own in every column, so one that lands in another's place shows.
		const row = (credential: string, id: string) =>
			columns.map(({ name, type }, index) =>
				name === 'requester_credential' ? credential : name === 'state' ? 'executed' : type === 'INTEGER' ? index + 1 : `${id}-${name}`
			)
		sqlite.query(insert).run(...row('oauth', 'a'))
		expect(() => sqlite.query(insert).run(...row('console', 'b'))).toThrow('CHECK')
		const read = () => sqlite.query("SELECT * FROM approval_requests WHERE id = 'a-id'").get()
		const indexes = () =>
			sqlite.query("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'approval_requests' AND sql IS NOT NULL ORDER BY name").all()
		const before = { row: read(), indexes: indexes() }

		sqlite.exec(sql(MIGRATION))

		expect({ row: read(), indexes: indexes() }).toEqual(before)
		expect(before.indexes).toHaveLength(2)
		sqlite.query(insert).run(...row('console', 'b'))
		expect(() => sqlite.query(insert).run(...row('other', 'c'))).toThrow('CHECK')
	})
})
