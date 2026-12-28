// 0067 on an installation that already has 0068: the release before it shipped 0068 first and left 0067 free. Both
// ledgers name files, not a last number, so the file is applied once, whatever was applied before it. An installation
// upgraded this way ends with the schema a new one has, keeps its rows, and records the next departure.
//
// The Postgres half skips when FABRIKA_TEST_POSTGRES_URL is unset (helpers/postgres.ts).

import type { SqlDatabase } from '@fabrika/platform'
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { createIamRepositories, createPostgresIamRepositories, type IamRepositories } from '../db'
import { applyMigrations, postgresMigrations } from '../node/migrate'
import { TestSqlDatabase } from './helpers/harness'
import { allMigrations, migrationFile, migrationsBefore } from './helpers/migrations'
import { createPostgres, hasPostgres, type PostgresFixture, skipReason } from './helpers/postgres'

if (!hasPostgres) {
	console.warn(`access-changes-migration.test.ts ${skipReason}`)
}

const LATE = '0067_app_access_changes.sql'
const EARLY = '0068_principal_sign_in_revision.sql'
const T = 1_782_896_400

async function seed(db: SqlDatabase): Promise<void> {
	await db.prepare(
		"INSERT INTO principals (id, type, email, label, activated_at, created_at, sign_in_revision) VALUES ('p1', 'user', 'eva@example.test', 'Eva', ?, ?, 7)",
	)
		.bind(T, T).run()
	await db.prepare("INSERT INTO app_sign_ins (app, principal_id, signed_in_at) VALUES ('notes', 'p1', ?)").bind(T).run()
}

/** The rows are where they were, and disabling the person now records it for the application. */
async function records(db: SqlDatabase, repositories: IamRepositories): Promise<void> {
	expect(await db.prepare("SELECT sign_in_revision FROM principals WHERE id = 'p1'").first<{ sign_in_revision: number }>()).toEqual({
		sign_in_revision: 7,
	})
	expect((await db.prepare('SELECT app FROM app_access_changes').all()).results).toEqual([])
	expect(await repositories.principals.disablePrincipal('p1')).toBe(true)
	expect((await db.prepare('SELECT app, principal_id FROM app_access_changes').all()).results).toEqual([{ app: 'notes', principal_id: 'p1' }])
}

test('SQLite: 0067 applied after 0068 leaves the schema of a new installation', async () => {
	const sqlite = new Database(':memory:')
	sqlite.exec('PRAGMA foreign_keys = ON')
	sqlite.exec(migrationsBefore(LATE))
	sqlite.exec(migrationFile(EARLY))
	const db = new TestSqlDatabase(sqlite)
	await seed(db)
	sqlite.exec(migrationFile(LATE))

	const fresh = new Database(':memory:')
	fresh.exec('PRAGMA foreign_keys = ON')
	fresh.exec(allMigrations())
	const objects = 'SELECT type, name, sql FROM sqlite_master ORDER BY type, name'
	expect(sqlite.query(objects).all()).toEqual(fresh.query(objects).all())
	await records(db, createIamRepositories(db))
})

test.skipIf(!hasPostgres)('Postgres: the shipped runner applies 0067 alone to an installation that has 0068', async () => {
	const fixtures: PostgresFixture[] = []
	try {
		const upgraded = await createPostgres('iam_late_migration', { before: LATE })
		fixtures.push(upgraded)
		await applyMigrations(upgraded.db, postgresMigrations().filter(({ name }) => name !== LATE))
		await seed(upgraded.db)
		expect(await applyMigrations(upgraded.db)).toEqual([LATE])
		expect(await applyMigrations(upgraded.db)).toEqual([])

		const fresh = await createPostgres('iam_new_installation')
		fixtures.push(fresh)
		const columns = async (fixture: PostgresFixture) =>
			(await fixture.db.prepare(
				'SELECT table_name, column_name, data_type, column_default, is_nullable FROM information_schema.columns WHERE table_schema = ? ORDER BY 1, 2',
			).bind(fixture.schema).all()).results
		const indexes = async (fixture: PostgresFixture) =>
			(await fixture.db.prepare('SELECT tablename, indexname FROM pg_catalog.pg_indexes WHERE schemaname = ? ORDER BY 1, 2').bind(fixture.schema).all())
				.results
		expect(await columns(upgraded)).toEqual(await columns(fresh))
		expect(await indexes(upgraded)).toEqual(await indexes(fresh))
		await records(upgraded.db, createPostgresIamRepositories(upgraded.db))
	} finally {
		for (const fixture of fixtures) await fixture.close()
	}
})
