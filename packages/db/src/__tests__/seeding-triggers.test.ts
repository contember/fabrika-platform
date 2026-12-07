// The isolation fixture's seed over a table whose trigger writes another table of the application by its plain name,
// as the runtime runs it: the trigger resolves that name through the session's search_path, which the migration runner
// and the data layer both set to the application's schema. Needs FABRIKA_TEST_POSTGRES_URL; skips without it.

import { SQL } from 'bun'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineTables } from '../policy'
import { type TestDatabase, testDatabase } from '../testing'
import type { TypedColumnList } from '../vocabulary-tables'

const URL_VAR = 'FABRIKA_TEST_POSTGRES_URL'
const url = process.env[URL_VAR] ?? ''
const hasPostgres = url !== ''

if (!hasPostgres) {
	console.warn(`seeding-triggers.test.ts skipped: set ${URL_VAR} to run the Postgres-backed tests`)
}

// The trigger names `task_events` without its schema, which an application migration cannot pin on the function
// (the runner refuses SET in a migration, and the classifier a function's own search_path).
const migration = `
CREATE TABLE tasks (
	id UUID PRIMARY KEY,
	project_id TEXT NOT NULL,
	title TEXT NOT NULL,
	version INTEGER NOT NULL
);
CREATE TABLE task_events (
	task_id UUID PRIMARY KEY,
	project_id TEXT NOT NULL,
	title TEXT NOT NULL
);
CREATE FUNCTION record_task() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
	INSERT INTO task_events (task_id, project_id, title) VALUES (NEW.id, NEW.project_id, NEW.title);
	RETURN NEW;
END
$body$;
CREATE TRIGGER record_task AFTER INSERT ON tasks FOR EACH ROW EXECUTE FUNCTION record_task();
`

interface DB {
	tasks: { id: string; project_id: string; title: string; version: number }
	task_events: { task_id: string; project_id: string; title: string }
}

const columns: TypedColumnList<DB> = {
	tasks: { columns: ['id', 'project_id', 'title', 'version'], foreignKeys: [] },
	task_events: { columns: ['task_id', 'project_id', 'title'], foreignKeys: [] },
}
const vocabulary = {
	dimensions: { project: {}, task: { in: 'project' }, event: { in: 'project' } },
	actions: { 'tasks.read': 'Read tasks', 'tasks.write': 'Write tasks' },
} as const

const tables = defineTables(vocabulary, columns)({
	tasks: {
		scope: { dimension: 'task', key: 'id', in: { dimension: 'project', column: 'project_id' } },
		actions: { read: 'tasks.read', insert: 'tasks.write', update: 'tasks.write', delete: 'tasks.write' },
		insert: ['title'],
		update: ['title'],
		version: 'version',
	},
	task_events: {
		scope: { dimension: 'event', key: 'task_id', in: { dimension: 'project', column: 'project_id' } },
		actions: { read: 'tasks.read' },
	},
})

const migrations = mkdtempSync(join(tmpdir(), 'fabrika-db-seeding-triggers-'))
writeFileSync(join(migrations, '20261207120000_tasks.sql'), migration)

afterAll(() => {
	rmSync(migrations, { recursive: true, force: true })
})

describe.skipIf(!hasPostgres)('the isolation seed of a table with a trigger', () => {
	let postgres: TestDatabase

	beforeAll(async () => {
		const opened = await testDatabase({ migrations, label: 'seeding-triggers.test.ts' })
		if (opened === null) {
			throw new Error('a test database was expected')
		}
		postgres = opened
	})

	afterAll(() => postgres.close())

	test('fires the trigger with the application schema on the search_path, so a plain table name resolves', async () => {
		const worlds = await postgres.seedWorlds(tables, 'tasks')
		const sql = new SQL({ url, adapter: 'postgres', max: 1 })
		try {
			const rows: unknown = await sql.unsafe(`SELECT task_id FROM ${postgres.schema}.task_events WHERE task_id = $1`, [worlds.own.key])
			expect(rows).toEqual([{ task_id: worlds.own.key }])
		} finally {
			await sql.close()
		}
	})
})
