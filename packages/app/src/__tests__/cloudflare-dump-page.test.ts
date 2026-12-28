import { type OpsDumpTablePlan, planOpsDump } from '@fabrika/auth-core'
import type { SqliteStorage } from '@fabrika/db/sqlite'
import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { bunSqliteStorage } from '../../../db/src/sqlite-bun'
import { readPage } from '../cloudflare/dump-page'
import { describeDumpSchema } from '../cloudflare/import'

function open(schema: string): { readonly database: Database; readonly storage: SqliteStorage; readonly table: OpsDumpTablePlan } {
	const database = new Database(':memory:')
	database.run(schema)
	const storage = bunSqliteStorage(database)
	const plan = planOpsDump(describeDumpSchema(storage))
	const table = 'refused' in plan ? undefined : plan.tables[0]
	if (table === undefined) throw new Error('the test schema has no table a dump reads')
	return { database, storage, table }
}

/** At least how deep SQLite parses the sums of `query`: a sum is one deeper with each term, within the sums around it. */
function sumDepth(query: string): number {
	const open = [1]
	let deepest = 1
	for (const [token] of query.matchAll(/[()]| \+ /g)) {
		if (token === '(') open.push(1)
		else if (token === ')') open.pop()
		else open.push((open.pop() ?? 0) + 1)
		deepest = Math.max(deepest, open.reduce((sum, terms) => sum + terms, 0))
	}
	return deepest
}

describe('a page of a dump', () => {
	test("a table at workerd's 100 columns reads within its expression depth of 100", () => {
		const columns = Array.from({ length: 100 }, (_, index) => `c${index}`)
		const { database, storage, table } = open(`CREATE TABLE wide (${columns.join(', ')})`)
		database.run(`INSERT INTO wide VALUES (${columns.map(() => `'x'`).join(', ')})`)
		const queries: string[] = []
		const page = readPage(
			{
				sql: {
					exec: (query, ...bindings) => {
						queries.push(query)
						return storage.sql.exec(query, ...bindings)
					},
				},
			},
			table,
			null,
		)
		expect(page).toMatchObject({ rows: [{ rowid: '1' }], last: true })
		expect(page.rows[0]?.values).toHaveLength(101)
		// Every column counts: its two bytes of hex, and what its value adds to the line, the rowid's too.
		expect(page.bytes).toBe('{"table":"wide","row":[]}\n'.length + 100 * 2 + 101 * 8 + 32)
		expect(Math.max(...queries.map(sumDepth))).toBeLessThan(50)
	})

	for (const rows of [0, 1, 999, 1000, 1001, 2000]) {
		test(`a table of ${rows} rows reads to its end, each row once`, () => {
			const { database, storage, table } = open('CREATE TABLE t (id INTEGER PRIMARY KEY, a)')
			database.run(
				`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i <= ${rows}) INSERT INTO t (id) SELECT i FROM n WHERE i <= ${rows}`,
			)
			const read: string[] = []
			for (let page = readPage(storage, table, null);; page = readPage(storage, table, read.at(-1) ?? null)) {
				read.push(...page.rows.map((row) => row.rowid))
				if (page.last) break
			}
			expect(read).toEqual(Array.from({ length: rows }, (_, index) => String(index + 1)))
		})
	}
})
