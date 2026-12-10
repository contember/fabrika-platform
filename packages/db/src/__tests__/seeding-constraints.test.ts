// What the isolation fixture writes where a schema constrains a row past one column: a CHECK over an IN list of numbers,
// a range, two columns tied to each other (`(a IS NULL) = (b IS NULL)`, `a <> b`, a value that requires another), a
// required foreign key to a row that needs its own rows several levels deep or lies in a scope of its own, and a unique
// index over foreign keys, a day or a boolean that rows seeded one after another must not repeat. The fixture tries the
// values a constraint names, null and fresh referenced rows, and the database judges each row; it never asks the schema
// to drop a constraint. On SQLite always, on Postgres when FABRIKA_TEST_POSTGRES_URL is set (it skips cleanly otherwise).

import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bindScopedDatabase } from '../framework'
import { defineTables } from '../policy'
import { scoped } from '../store'
import { tableProbe, type TestDatabase, testDatabase as postgresDatabase } from '../testing'
import { testDatabase as sqliteDatabase } from '../testing-sqlite'
import type { TypedColumnList } from '../vocabulary-tables'
import { TestAuthority } from './fixtures/authority'

const migration = `
CREATE TABLE people (id TEXT PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE groups (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE);
CREATE TABLE memberships (
	id TEXT PRIMARY KEY,
	group_id TEXT NOT NULL REFERENCES groups (id),
	person_id TEXT NOT NULL REFERENCES people (id),
	UNIQUE (group_id, person_id)
);
CREATE TABLE profiles (id TEXT PRIMARY KEY, person_id TEXT NOT NULL UNIQUE REFERENCES people (id));
CREATE TABLE shipments (
	id TEXT PRIMARY KEY,
	kind TEXT NOT NULL CHECK (kind IN ('parcel', 'pallet')),
	tracking INTEGER UNIQUE CHECK (tracking > 0),
	CHECK ((kind = 'parcel') = (tracking IS NOT NULL))
);
CREATE TABLE rates (id TEXT PRIMARY KEY, percent INTEGER NOT NULL CHECK (percent IN (0, 10, 20)));
CREATE TABLE seasons (
	id TEXT PRIMARY KEY,
	year INTEGER NOT NULL CHECK (year BETWEEN 2000 AND 2100),
	week INTEGER NOT NULL CHECK (week >= 3 AND week <= 53)
);
CREATE TABLE claims (
	id TEXT PRIMARY KEY,
	witness_id TEXT REFERENCES people (id),
	witness_name TEXT CHECK (witness_name IS NULL OR length(witness_name) > 2),
	CHECK ((witness_id IS NULL) <> (witness_name IS NULL))
);
CREATE TABLE invoices (
	id TEXT PRIMARY KEY,
	supplier_id TEXT REFERENCES people (id),
	document_id UUID REFERENCES fabrika_files (id),
	CHECK ((supplier_id IS NULL) = (document_id IS NULL))
);
CREATE TABLE retirements (
	id TEXT PRIMARY KEY,
	person_id TEXT NOT NULL REFERENCES people (id),
	ended_at TEXT,
	ended_by_id TEXT REFERENCES people (id),
	CHECK ((ended_at IS NULL) = (ended_by_id IS NULL))
);
CREATE TABLE sites (
	id TEXT PRIMARY KEY,
	owner_id TEXT NOT NULL REFERENCES people (id),
	name TEXT NOT NULL,
	UNIQUE (id, owner_id)
);
CREATE TABLE visits (
	id TEXT PRIMARY KEY,
	owner_id TEXT NOT NULL REFERENCES people (id),
	site_id TEXT NOT NULL,
	FOREIGN KEY (site_id, owner_id) REFERENCES sites (id, owner_id)
);
CREATE TABLE purposes (code TEXT PRIMARY KEY);
CREATE TABLE purpose_directions (
	purpose TEXT NOT NULL REFERENCES purposes (code),
	direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
	PRIMARY KEY (purpose, direction)
);
INSERT INTO purposes (code) VALUES ('stock'), ('repair');
INSERT INTO purpose_directions (purpose, direction) VALUES ('stock', 'in'), ('repair', 'out');
CREATE TABLE moves (
	id TEXT PRIMARY KEY,
	purpose TEXT NOT NULL REFERENCES purposes (code),
	direction TEXT NOT NULL,
	FOREIGN KEY (purpose, direction) REFERENCES purpose_directions (purpose, direction)
);
CREATE TABLE returns (
	id TEXT PRIMARY KEY,
	purpose TEXT NOT NULL,
	direction TEXT NOT NULL DEFAULT 'in',
	FOREIGN KEY (purpose, direction) REFERENCES purpose_directions (purpose, direction)
);
CREATE TABLE plans (
	id TEXT PRIMARY KEY,
	cadence TEXT NOT NULL DEFAULT 'monthly' CHECK (cadence IN ('monthly', 'once')),
	once_on TEXT,
	CHECK ((cadence = 'once') = (once_on IS NOT NULL))
);
CREATE TABLE debts (id TEXT PRIMARY KEY, delta INTEGER NOT NULL CHECK (delta <= -5), level INTEGER NOT NULL CHECK (level IN (-1, 0, 1)));
CREATE TABLE margins (id TEXT PRIMARY KEY, spare INTEGER NOT NULL CHECK (spare - 7 > 0));
CREATE TABLE items (id TEXT PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE variants (
	id TEXT PRIMARY KEY,
	item_id TEXT NOT NULL UNIQUE REFERENCES items (id),
	base_item_id TEXT NOT NULL REFERENCES items (id),
	CHECK (item_id <> base_item_id)
);
CREATE TABLE days (id TEXT PRIMARY KEY, day DATE NOT NULL UNIQUE);
CREATE TABLE flags (id TEXT PRIMARY KEY, flag BOOLEAN NOT NULL UNIQUE);
CREATE TABLE level1 (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE);
CREATE TABLE level2 (id TEXT PRIMARY KEY, up_id TEXT NOT NULL REFERENCES level1 (id), name TEXT NOT NULL, UNIQUE (up_id, name));
CREATE TABLE level3 (id TEXT PRIMARY KEY, up_id TEXT NOT NULL REFERENCES level2 (id));
CREATE TABLE level4 (id TEXT PRIMARY KEY, up_id TEXT NOT NULL REFERENCES level3 (id));
CREATE TABLE level5 (id TEXT PRIMARY KEY, up_id TEXT NOT NULL REFERENCES level4 (id));
CREATE TABLE level6 (id TEXT PRIMARY KEY, up_id TEXT NOT NULL REFERENCES level5 (id));
CREATE TABLE level7 (id TEXT PRIMARY KEY, up_id TEXT NOT NULL REFERENCES level6 (id));
CREATE TABLE boards (id TEXT PRIMARY KEY, title TEXT NOT NULL);
CREATE TABLE notes (id TEXT PRIMARY KEY, board_id TEXT NOT NULL REFERENCES boards (id), body TEXT NOT NULL);
CREATE TABLE receipts (
	id TEXT PRIMARY KEY,
	scan UUID NOT NULL REFERENCES fabrika_files (id),
	copy UUID REFERENCES fabrika_files (id)
);
`

interface DB {
	people: { id: string; name: string }
	groups: { id: string; name: string }
	memberships: { id: string; group_id: string; person_id: string }
	profiles: { id: string; person_id: string }
	shipments: { id: string; kind: string; tracking: number | null }
	rates: { id: string; percent: number }
	seasons: { id: string; year: number; week: number }
	claims: { id: string; witness_id: string | null; witness_name: string | null }
	invoices: { id: string; supplier_id: string | null; document_id: string | null }
	retirements: { id: string; person_id: string; ended_at: string | null; ended_by_id: string | null }
	sites: { id: string; owner_id: string; name: string }
	visits: { id: string; owner_id: string; site_id: string }
	purposes: { code: string }
	purpose_directions: { purpose: string; direction: string }
	moves: { id: string; purpose: string; direction: string }
	returns: { id: string; purpose: string; direction: string }
	plans: { id: string; cadence: string; once_on: string | null }
	debts: { id: string; delta: number; level: number }
	margins: { id: string; spare: number }
	items: { id: string; name: string }
	variants: { id: string; item_id: string; base_item_id: string }
	days: { id: string; day: string }
	flags: { id: string; flag: boolean }
	level1: { id: string; name: string }
	level2: { id: string; up_id: string; name: string }
	level3: { id: string; up_id: string }
	level4: { id: string; up_id: string }
	level5: { id: string; up_id: string }
	level6: { id: string; up_id: string }
	level7: { id: string; up_id: string }
	boards: { id: string; title: string }
	notes: { id: string; board_id: string; body: string }
	receipts: { id: string; scan: string; copy: string | null }
}

const columns: TypedColumnList<DB> = {
	people: { columns: ['id', 'name'], foreignKeys: [] },
	groups: { columns: ['id', 'name'], foreignKeys: [] },
	memberships: {
		columns: ['id', 'group_id', 'person_id'],
		foreignKeys: [{ columns: ['group_id'], table: 'groups', references: ['id'] }, { columns: ['person_id'], table: 'people', references: ['id'] }],
	},
	profiles: { columns: ['id', 'person_id'], foreignKeys: [{ columns: ['person_id'], table: 'people', references: ['id'] }] },
	shipments: { columns: ['id', 'kind', 'tracking'], foreignKeys: [] },
	rates: { columns: ['id', 'percent'], foreignKeys: [] },
	seasons: { columns: ['id', 'year', 'week'], foreignKeys: [] },
	claims: { columns: ['id', 'witness_id', 'witness_name'], foreignKeys: [{ columns: ['witness_id'], table: 'people', references: ['id'] }] },
	invoices: { columns: ['id', 'supplier_id', 'document_id'], foreignKeys: [{ columns: ['supplier_id'], table: 'people', references: ['id'] }] },
	retirements: {
		columns: ['id', 'person_id', 'ended_at', 'ended_by_id'],
		foreignKeys: [{ columns: ['person_id'], table: 'people', references: ['id'] }, { columns: ['ended_by_id'], table: 'people', references: ['id'] }],
	},
	sites: { columns: ['id', 'owner_id', 'name'], foreignKeys: [{ columns: ['owner_id'], table: 'people', references: ['id'] }] },
	// The key of the owner comes first: the site's key reads the owner it fills.
	visits: {
		columns: ['id', 'owner_id', 'site_id'],
		foreignKeys: [
			{ columns: ['owner_id'], table: 'people', references: ['id'] },
			{ columns: ['site_id', 'owner_id'], table: 'sites', references: ['id', 'owner_id'] },
		],
	},
	purposes: { columns: ['code'], foreignKeys: [] },
	purpose_directions: { columns: ['purpose', 'direction'], foreignKeys: [{ columns: ['purpose'], table: 'purposes', references: ['code'] }] },
	moves: {
		columns: ['id', 'purpose', 'direction'],
		foreignKeys: [
			{ columns: ['purpose'], table: 'purposes', references: ['code'] },
			{ columns: ['purpose', 'direction'], table: 'purpose_directions', references: ['purpose', 'direction'] },
		],
	},
	returns: {
		columns: ['id', 'purpose', 'direction'],
		foreignKeys: [{ columns: ['purpose', 'direction'], table: 'purpose_directions', references: ['purpose', 'direction'] }],
	},
	plans: { columns: ['id', 'cadence', 'once_on'], foreignKeys: [] },
	debts: { columns: ['id', 'delta', 'level'], foreignKeys: [] },
	margins: { columns: ['id', 'spare'], foreignKeys: [] },
	items: { columns: ['id', 'name'], foreignKeys: [] },
	variants: {
		columns: ['id', 'item_id', 'base_item_id'],
		foreignKeys: [{ columns: ['item_id'], table: 'items', references: ['id'] }, { columns: ['base_item_id'], table: 'items', references: ['id'] }],
	},
	days: { columns: ['id', 'day'], foreignKeys: [] },
	flags: { columns: ['id', 'flag'], foreignKeys: [] },
	level1: { columns: ['id', 'name'], foreignKeys: [] },
	level2: { columns: ['id', 'up_id', 'name'], foreignKeys: [{ columns: ['up_id'], table: 'level1', references: ['id'] }] },
	level3: { columns: ['id', 'up_id'], foreignKeys: [{ columns: ['up_id'], table: 'level2', references: ['id'] }] },
	level4: { columns: ['id', 'up_id'], foreignKeys: [{ columns: ['up_id'], table: 'level3', references: ['id'] }] },
	level5: { columns: ['id', 'up_id'], foreignKeys: [{ columns: ['up_id'], table: 'level4', references: ['id'] }] },
	level6: { columns: ['id', 'up_id'], foreignKeys: [{ columns: ['up_id'], table: 'level5', references: ['id'] }] },
	level7: { columns: ['id', 'up_id'], foreignKeys: [{ columns: ['up_id'], table: 'level6', references: ['id'] }] },
	boards: { columns: ['id', 'title'], foreignKeys: [] },
	notes: { columns: ['id', 'board_id', 'body'], foreignKeys: [{ columns: ['board_id'], table: 'boards', references: ['id'] }] },
	receipts: { columns: ['id', 'scan', 'copy'], foreignKeys: [] },
}

const vocabulary = {
	dimensions: { board: {}, note: {} },
	actions: { 'rows.read': 'Read', 'rows.write': 'Write' },
} as const

function app<const I extends readonly string[] = []>(why: string, insert?: I) {
	return { scope: { app: why }, actions: { read: 'rows.read', insert: 'rows.write' }, insert: insert ?? [] } as const
}

const tables = defineTables(vocabulary, columns)({
	people: app('people'),
	groups: app('groups'),
	memberships: app('who is in a group', ['group_id', 'person_id']),
	profiles: app('one per person', ['person_id']),
	shipments: app('a kind ties the tracking number', ['kind', 'tracking']),
	rates: app('a rate is one of a list'),
	seasons: app('a year in a range'),
	claims: app('a witness by key or by name'),
	plans: {
		scope: { app: 'a cadence, monthly unless it says otherwise' },
		actions: { read: 'rows.read', update: 'rows.write' },
		update: ['cadence', 'once_on'],
	},
	invoices: app('a supplier with its document'),
	retirements: app('ended by someone, or not ended'),
	sites: app('a site of an owner'),
	visits: app('a visit of an owner at one of its sites'),
	purposes: { scope: { reference: 'the purposes a migration lists' }, actions: { read: 'rows.read' } },
	purpose_directions: { scope: { reference: 'the directions of each purpose' }, actions: { read: 'rows.read' } },
	moves: app('a move for a purpose in one of its directions'),
	returns: app('a return for a purpose, inbound unless it says otherwise'),
	debts: app('a negative delta'),
	margins: app('a spare above seven'),
	items: app('items'),
	variants: app('a variant of another item'),
	days: app('one row a day'),
	flags: app('one row a flag'),
	level1: app('the root of a chain'),
	level2: app('a chain, two deep'),
	level3: app('a chain, three deep'),
	level4: app('a chain, four deep'),
	level5: app('a chain, five deep'),
	level6: app('a chain, six deep'),
	level7: app('a chain, seven deep'),
	boards: { scope: { dimension: 'board' }, actions: { read: 'rows.read' } },
	notes: { scope: { dimension: 'note' }, actions: { read: 'rows.read' } },
	receipts: { scope: { app: 'a scan, with a copy or without one' }, actions: { read: 'rows.read' }, files: { scan: 'scans', copy: 'scans' } },
})

const directory = mkdtempSync(join(tmpdir(), 'fabrika-db-seeding-constraints-'))
writeFileSync(join(directory, '20261120120000_constraints.sql'), migration)
const label = 'seeding-constraints.test.ts'
const sqlite = await sqliteDatabase({ migrations: directory, label })
const postgres = await postgresDatabase({ migrations: directory, label })

afterAll(async () => {
	await sqlite.close()
	await postgres?.close()
	rmSync(directory, { recursive: true, force: true })
})

for (const [dialect, database] of [['SQLite', sqlite], ['Postgres', postgres]] as const) {
	describe.skipIf(database === null)(`the isolation seed over constraints that tie columns and rows, on ${dialect}`, () => {
		const authority = new TestAuthority()
		const layer = scoped(tables)
		const reads = authority.app('rows.read')
		let bound: TestDatabase | undefined
		const seeded = async (table: string, key: string): Promise<Readonly<Record<string, unknown>>> => {
			if (database === null) throw new Error('no database')
			if (bound !== database) {
				bindScopedDatabase(layer, { database: database.database, capabilities: authority })
				bound = database
			}
			return tableProbe(layer, table).get(reads, key)
		}
		const row = async (table: string): Promise<Readonly<Record<string, unknown>>> => {
			if (database === null) throw new Error('no database')
			const { key } = await database.seedRow(tables, table)
			return seeded(table, key)
		}

		test('a CHECK over an IN list of numbers, and a range, take a value they admit', async () => {
			expect([0, 10, 20]).toContain(Number((await row('rates'))['percent']))
			const season = await row('seasons')
			expect(Number(season['year'])).toBeGreaterThanOrEqual(2000)
			expect(Number(season['year'])).toBeLessThanOrEqual(2100)
			expect(Number(season['week'])).toBeGreaterThanOrEqual(3)
		})

		test('a negative bound, a list with negative numbers and a subtraction take values they admit', async () => {
			const debt = await row('debts')
			expect(Number(debt['delta'])).toBeLessThanOrEqual(-5)
			expect([-1, 0, 1]).toContain(Number(debt['level']))
			expect(Number((await row('margins'))['spare'])).toBeGreaterThan(7)
		})

		test('a value that requires another column fills both consistently', async () => {
			for (let round = 0; round < 3; round++) {
				const shipment = await row('shipments')
				expect(String(shipment['kind'])).toMatch(/^(?:parcel|pallet)$/)
				expect(shipment['kind'] === 'parcel').toBe(shipment['tracking'] !== null)
			}
		})

		test('two nullable columns a CHECK ties are both filled or one of them, as it asks', async () => {
			const claim = await row('claims')
			expect(claim['witness_id'] === null).not.toBe(claim['witness_name'] === null)
			// The document is a file column, which the fixture fills: the supplier then has to be there too.
			const invoice = await row('invoices')
			expect(invoice['supplier_id'] === null).toBe(invoice['document_id'] === null)
		})

		test('rows a fixture gives fill the columns a CHECK ties to the ones it names', async () => {
			if (database === null) return
			const open = await database.seedApplicationRows(tables, { retirements: {} })
			const ended = await database.seedApplicationRows(tables, { retirements: { ended_at: '2026-01-01' } })
			const openRow = await seeded('retirements', open.keys['retirements'] ?? '')
			const endedRow = await seeded('retirements', ended.keys['retirements'] ?? '')
			expect([openRow['ended_at'], openRow['ended_by_id']]).toEqual([null, null])
			expect(endedRow['ended_by_id']).toEqual(expect.any(String))
			await open.remove()
			await ended.remove()
		})

		test('a key that shares a column with a key filled before it references a row that holds the same value', async () => {
			const visit = await row('visits')
			expect(visit['site_id']).toEqual(expect.any(String))
			const move = await row('moves')
			expect([['stock', 'in'], ['repair', 'out']]).toContainEqual([String(move['purpose']), String(move['direction'])])
			// A key column with a default the key fills too: the default alone may name no row the other column picks.
			const returned = await row('returns')
			expect([['stock', 'in'], ['repair', 'out']]).toContainEqual([String(returned['purpose']), String(returned['direction'])])
		})

		test('the update values of a seeded row are the values it holds, a default the database filled included', async () => {
			if (database === null) return
			const { key, updates } = await database.seedRow(tables, 'plans')
			expect(updates).toEqual({ cadence: 'monthly', once_on: null })
			await seeded('plans', key)
			await tableProbe(layer, 'plans').update(authority.app('rows.write'), key, updates)
		})

		test('two foreign keys a CHECK keeps apart reference two rows', async () => {
			for (let round = 0; round < 2; round++) {
				const variant = await row('variants')
				expect(variant['item_id']).not.toBe(variant['base_item_id'])
			}
		})

		test('a required foreign key seeds the rows it needs, seven levels deep', async () => {
			expect((await row('level7'))['up_id']).toEqual(expect.any(String))
		})

		test('a unique index over foreign keys, a day or a boolean holds for every row seeded after another', async () => {
			for (let round = 0; round < 3; round++) {
				await row('memberships')
				await row('profiles')
			}
			const days = [await row('days'), await row('days')].map((seededDay) => seededDay['day'])
			expect(new Set(days).size).toBe(2)
			const flags = [await row('flags'), await row('flags')].map((seededFlag) => seededFlag['flag'])
			expect(new Set(flags).size).toBe(2)
		})

		test('a required foreign key to a dimension table seeds a row of it in a scope of its own', async () => {
			if (database === null) return
			const worlds = await database.seedWorlds(tables, 'notes')
			await seeded('people', (await database.seedRow(tables, 'people')).key)
			const own = await tableProbe(layer, 'notes').get(authority.ref('note', 'rows.read', worlds.own.key))
			const other = await tableProbe(layer, 'notes').get(authority.ref('note', 'rows.read', worlds.other.key))
			expect(own['board_id']).toEqual(expect.any(String))
			expect(own['board_id']).not.toBe(other['board_id'])
			await worlds.remove()
		})

		test('a nullable file column takes null; a value, or null for a NOT NULL one, is refused', async () => {
			if (database === null) return
			const before = database.seededObjects().length
			const { key } = await database.seedRow(tables, 'receipts', { copy: null })
			const receipt = await tableProbe(layer, 'receipts').get(reads, key)
			expect(receipt['copy']).toBeNull()
			expect(receipt['scan']).toEqual(expect.any(String))
			expect(database.seededObjects()).toHaveLength(before + 1)
			const given = await database.seedApplicationRows(tables, { receipts: { copy: null } })
			expect((await tableProbe(layer, 'receipts').get(reads, given.keys['receipts'] ?? ''))['copy']).toBeNull()
			await given.remove()
			await expect(database.seedRow(tables, 'receipts', { copy: 'a-file-id' })).rejects.toThrow(
				'receipts.copy is a file column, which the seeding fills with a live, scanned file; it takes only null, where the column is nullable',
			)
			await expect(database.seedRow(tables, 'receipts', { scan: null })).rejects.toThrow('receipts.scan is a NOT NULL file column, so it takes no null')
			await expect(database.seedApplicationRows(tables, { receipts: { scan: null } })).rejects.toThrow('receipts.scan is a NOT NULL file column')
		})

		test('a probe insert takes values the constraints admit, again and again', async () => {
			if (database === null) return
			const write = authority.app('rows.write')
			for (const table of ['shipments', 'memberships', 'profiles']) {
				for (let round = 0; round < 2; round++) {
					await row(table)
					const values = await database.sampleInsert(tables, table)
					expect(await tableProbe(layer, table).insert(write, values)).toEqual(expect.objectContaining({ id: expect.any(String) }))
				}
			}
		})
	})
}
