// The probe row `sampleInsert` writes is rolled back, never deleted: an application may refuse a DELETE by a trigger (a
// period of an open ledger is kept), and the probe must not depend on it. The database still judges the probe row by
// every constraint, a deferred one included, as it judged a row inserted outside a transaction. On SQLite always, on
// Postgres when FABRIKA_TEST_POSTGRES_URL is set (it skips cleanly otherwise).

import { SQL } from 'bun'
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod/v4'
import { defineTables } from '../policy'
import { testDatabase as postgresDatabase } from '../testing'
import { SeedLimitError } from '../testing-shared'
import { testDatabase as sqliteDatabase } from '../testing-sqlite'
import type { TypedColumnList } from '../vocabulary-tables'

const url = process.env['FABRIKA_TEST_POSTGRES_URL'] ?? ''

interface DB {
	ledgers: { id: string; name: string }
	periods: { id: string; ledger_id: string; number: number }
	owners: { id: string }
	claims: { id: string; owner_id: string }
}

// The claims' key to owners is left undeclared, so the fixture writes a sample there that the deferred key refuses.
const columns: TypedColumnList<DB> = {
	ledgers: { columns: ['id', 'name'], foreignKeys: [] },
	periods: { columns: ['id', 'ledger_id', 'number'], foreignKeys: [{ columns: ['ledger_id'], table: 'ledgers', references: ['id'] }] },
	owners: { columns: ['id'], foreignKeys: [] },
	claims: { columns: ['id', 'owner_id'], foreignKeys: [] },
}
const vocabulary = {
	dimensions: { ledger: {}, period: { in: 'ledger' }, owner: {}, claim: {} },
	actions: { 'ledgers.read': 'Read ledgers', 'ledgers.write': 'Write ledgers' },
} as const

const tables = defineTables(vocabulary, columns)({
	ledgers: { scope: { dimension: 'ledger', key: 'id' }, actions: { read: 'ledgers.read' } },
	periods: {
		scope: { dimension: 'period', key: 'id', in: { dimension: 'ledger', column: 'ledger_id' } },
		actions: { read: 'ledgers.read', insert: 'ledgers.write' },
		insert: ['number'],
	},
	owners: { scope: { dimension: 'owner', key: 'id' }, actions: { read: 'ledgers.read' } },
	claims: { scope: { dimension: 'claim', key: 'id' }, actions: { read: 'ledgers.read', insert: 'ledgers.write' }, insert: ['owner_id'] },
})

/**
 * Postgres keeps a period while its ledger exists, by a BEFORE DELETE trigger that names the ledgers table without its
 * schema. SQLite has the same tables without the trigger: its test kit's migration runner takes the `END` that closes a
 * trigger's body for a transaction statement.
 */
const migrations = {
	postgres: `
CREATE TABLE ledgers (id TEXT PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE periods (
	id TEXT PRIMARY KEY,
	ledger_id TEXT NOT NULL REFERENCES ledgers (id),
	number INTEGER NOT NULL,
	UNIQUE (ledger_id, number)
);
CREATE FUNCTION keep_periods() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
	IF EXISTS (SELECT 1 FROM ledgers WHERE id = OLD.ledger_id) THEN
		RAISE EXCEPTION 'a period of an open ledger is never deleted';
	END IF;
	RETURN OLD;
END
$body$;
CREATE TRIGGER keep_periods BEFORE DELETE ON periods FOR EACH ROW EXECUTE FUNCTION keep_periods();
CREATE TABLE owners (id TEXT PRIMARY KEY);
CREATE TABLE claims (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES owners (id) DEFERRABLE INITIALLY DEFERRED);
`,
	sqlite: `
create table ledgers (id text primary key, name text not null);
create table periods (
	id text primary key,
	ledger_id text not null references ledgers (id),
	number integer not null,
	unique (ledger_id, number)
);
create table owners (id text primary key);
create table claims (id text primary key, owner_id text not null references owners (id) deferrable initially deferred);
`,
}

const directory = mkdtempSync(join(tmpdir(), 'fabrika-db-seeding-probe-'))
for (const dialect of ['postgres', 'sqlite'] as const) {
	mkdirSync(join(directory, dialect))
	writeFileSync(join(directory, dialect, '20261208120000_ledgers.sql'), migrations[dialect])
}
const label = 'seeding-probe.test.ts'
const sqlite = await sqliteDatabase({ migrations: join(directory, 'sqlite'), label })
const postgres = await postgresDatabase({ migrations: join(directory, 'postgres'), label })

afterAll(async () => {
	await sqlite.close()
	await postgres?.close()
	rmSync(directory, { recursive: true, force: true })
})

for (const [dialect, database] of [['SQLite', sqlite], ['Postgres', postgres]] as const) {
	describe.skipIf(database === null)(`the probe row of a sample, on ${dialect}`, () => {
		test('leaves the sample to the insert: taken again, it answers the same number', async () => {
			if (database === null) return
			const worlds = await database.seedWorlds(tables, 'periods')
			expect(await database.sampleInsert(tables, 'periods', worlds.own)).toEqual({ number: 2 })
			expect(await database.sampleInsert(tables, 'periods', worlds.own)).toEqual({ number: 2 })
		})

		test('is judged by a deferred foreign key, as a row inserted outside a transaction is', async () => {
			if (database === null) return
			const sampled = database.sampleInsert(tables, 'claims')
			await expect(sampled).rejects.toThrow(SeedLimitError)
			await expect(sampled).rejects.toThrow(/the isolation fixture's row of claims breaks the foreign key/)
			// SQLite names no foreign key; its refusal names the table the key references.
			if (dialect === 'SQLite') await expect(sampled).rejects.toThrow('breaks the foreign key (to owners)')
		})
	})
}

const counts = z.array(z.object({ count: z.coerce.number() }))

describe.skipIf(postgres === null)('the probe row of a sample, on Postgres only', () => {
	/** The rows of `table` that hold `where`, read past the kit on a connection of the test's own. */
	async function count(schema: string, table: string, where = 'TRUE', bindings: string[] = []): Promise<number> {
		const sql = new SQL({ url, adapter: 'postgres', max: 1 })
		try {
			const [row] = counts.parse(await sql.unsafe(`SELECT count(*) AS count FROM ${schema}.${table} WHERE ${where}`, bindings))
			return row?.count ?? 0
		} finally {
			await sql.close()
		}
	}

	test('beside a row whose table refuses to delete it while its ledger exists, the probe is rolled back and none stays', async () => {
		if (postgres === null) return
		const worlds = await postgres.seedWorlds(tables, 'periods')
		expect(await postgres.sampleInsert(tables, 'periods', worlds.own)).toEqual({ number: 2 })
		expect(await count(postgres.schema, 'periods', 'ledger_id = $1', [worlds.own.scope])).toBe(1)
	})

	test('the fresh ledger a probe lies in is removed after it', async () => {
		if (postgres === null) return
		const ledgers = await count(postgres.schema, 'ledgers')
		const periods = await count(postgres.schema, 'periods')
		expect(await postgres.sampleInsert(tables, 'periods')).toEqual({ number: expect.any(Number) })
		expect([await count(postgres.schema, 'ledgers'), await count(postgres.schema, 'periods')]).toEqual([ledgers, periods])
	})
})
