// The framework release and the storage of an environment's published snapshot: what `0068_fleet_overview.sql` and
// `0069_published_storage.sql` take out of the snapshots an installation already holds, on both dialects, and what an
// environment's own answer says of them. The Postgres halves skip when FABRIKA_TEST_POSTGRES_URL is unset.

import { PostgresDatabase } from '@fabrika/platform-node'
import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { toAppEnvDto } from '../api/registry/registration'
import { EMPTY_SNAPSHOT, serializeSnapshot } from '../approval/snapshot'
import { applyMigrations, postgresMigrations } from '../bun/migrate'
import { createHarness, migrationsText } from './helpers/harness'
import { hasPostgres, POSTGRES_SETUP_TIMEOUT_MS, postgresUrl, skipReason } from './helpers/postgres'
import { providerEnvironment } from './helpers/provider'

if (!hasPostgres) console.warn(`published-framework.test.ts Postgres half ${skipReason}`)

test("an environment's own answer names the framework of its published snapshot, and leaves an unknown one out", async () => {
	const { db, sqlite } = createHarness()
	await db.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes' })
	const row = await db.registry.upsertAppEnv(providerEnvironment('notes', 'stage'))
	expect(toAppEnvDto(row)).not.toHaveProperty('framework')
	const snapshot = { ...EMPTY_SNAPSHOT, contract: notesArtifact }
	const publish = async (framework?: string) => {
		const json = serializeSnapshot({ ...snapshot, ...(framework === undefined ? {} : { framework }) })
		sqlite.query('UPDATE app_envs SET published_run_id = ?, published_snapshot_json = ?').run('run-1', json)
		const stored = await db.registry.getAppEnv('notes', 'stage')
		if (stored === null) throw new Error('the environment is missing')
		return toAppEnvDto(stored)
	}
	expect(await publish()).not.toHaveProperty('framework')
	expect((await publish('0.8.1')).framework).toBe('0.8.1')
})

test("an environment's own answer names a published storage other than the provider's default, and nothing else", async () => {
	const { db, sqlite } = createHarness()
	await db.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes' })
	await db.registry.upsertAppEnv(providerEnvironment('notes', 'stage'))
	const publish = async (storage?: 'postgres') => {
		const json = serializeSnapshot({ ...EMPTY_SNAPSHOT, contract: notesArtifact, ...(storage === undefined ? {} : { storage }) })
		sqlite.query('UPDATE app_envs SET published_run_id = ?, published_snapshot_json = ?').run('run-1', json)
		const stored = await db.registry.getAppEnv('notes', 'stage')
		if (stored === null) throw new Error('the environment is missing')
		return toAppEnvDto(stored)
	}
	expect(await publish()).not.toHaveProperty('storage')
	expect((await publish('postgres')).storage).toBe('postgres')
})

const MIGRATION = '0068_fleet_overview.sql'

describe(`${MIGRATION} takes the framework out of each published snapshot`, () => {
	const text = (name: string) => ({ version: 1, contract: { description: name }, migrations: [], checker: '0.8.1' })
	const SEEDED: [string, string | null, string | null][] = [
		['named', JSON.stringify({ ...text('Notes'), framework: '0.8.1' }), '0.8.1'],
		['nested', JSON.stringify({ ...text('Notes'), contract: { framework: '0.1.0' } }), null],
		['unnamed', JSON.stringify(text('Notes')), null],
		['unpublished', null, null],
		// Postgres reads no field of a document with either escape; `\\u0000` is a backslash and text.
		['nul', JSON.stringify({ ...text('a\u0000b \\u0000 \\'), framework: '0.8.1-dev.2' }), '0.8.1-dev.2'],
		['surrogate', JSON.stringify({ ...text('a\ud800b é "\\"'), framework: '0.8.0' }), '0.8.0'],
	]
	const expected = Object.fromEntries(SEEDED.map(([env, snapshot, framework]) => [env, [framework, snapshot === null ? null : 'run-1']]))
	const SEED_APP = "INSERT INTO apps (id, repo_url) VALUES ('notes', 'github.com/acme/notes')"
	const SEED_ENV =
		`INSERT INTO app_envs (app_id, env, provider, provider_target_json, provider_artifact_json, published_run_id, published_snapshot_json)
		VALUES ('notes', ?, 'harbor', '{}', '{}', ?, ?)`
	const READ = 'SELECT env, published_framework, published_framework_run_id FROM app_envs'
	interface Read {
		env: string
		published_framework: string | null
		published_framework_run_id: string | null
	}
	const byEnv = (rows: Read[]) => Object.fromEntries(rows.map((row) => [row.env, [row.published_framework, row.published_framework_run_id]]))

	test('on SQLite', () => {
		const sqlite = new Database(':memory:')
		sqlite.exec('PRAGMA foreign_keys = ON')
		sqlite.exec(migrationsText((name) => name < MIGRATION))
		sqlite.exec(SEED_APP)
		for (const [env, snapshot] of SEEDED) sqlite.query(SEED_ENV).run(env, snapshot === null ? null : 'run-1', snapshot)
		sqlite.exec(migrationsText((name) => name === MIGRATION))
		expect(byEnv(sqlite.query<Read, []>(READ).all())).toEqual(expected)
		expect(sqlite.query<{ owner_id: string | null }, []>('SELECT owner_id FROM apps').all()).toEqual([{ owner_id: null }])
		sqlite.close()
	})

	test.skipIf(!hasPostgres)('on Postgres', async () => {
		if (postgresUrl === null) throw new Error('unreachable: the test is skipped')
		const schema = `control_fleet_migration_${Math.random().toString(36).slice(2, 10)}`
		const admin = PostgresDatabase.connect(postgresUrl)
		await admin.prepare(`CREATE SCHEMA ${schema}`).run()
		const db = PostgresDatabase.connect(postgresUrl, { connection: { search_path: schema }, max: 1 })
		try {
			const migrations = postgresMigrations()
			await applyMigrations(db, migrations.filter(({ name }) => name < MIGRATION))
			await db.prepare(SEED_APP).run()
			for (const [env, snapshot] of SEEDED) await db.prepare(SEED_ENV).bind(env, snapshot === null ? null : 'run-1', snapshot).run()
			await applyMigrations(db)
			const { results } = await db.prepare(READ).all<Read>()
			expect(byEnv(results)).toEqual(expected)
		} finally {
			await db.close()
			await admin.prepare(`DROP SCHEMA ${schema} CASCADE`).run()
			await admin.close()
		}
	}, POSTGRES_SETUP_TIMEOUT_MS)
})

const STORAGE_MIGRATION = '0069_published_storage.sql'

describe(`${STORAGE_MIGRATION} takes the storage out of each published snapshot`, () => {
	const text = (name: string) => ({ version: 1, contract: { description: name }, migrations: [], checker: '0.8.1', framework: '0.9.0' })
	const SEEDED: [string, string | null, string | null][] = [
		['postgres', JSON.stringify({ ...text('Notes'), storage: 'postgres', provisioningSecret: 'NOTES_DATABASE_URL' }), 'postgres'],
		['nested', JSON.stringify({ ...text('Notes'), contract: { storage: 'postgres' } }), null],
		['default', JSON.stringify(text('Notes')), null],
		['unpublished', null, null],
		// Postgres reads no field of a document with either escape; `\\u0000` is a backslash and text.
		['nul', JSON.stringify({ ...text('a\u0000b \\u0000 \\'), storage: 'postgres' }), 'postgres'],
		['surrogate', JSON.stringify({ ...text('a\ud800b é "\\"'), storage: 'postgres' }), 'postgres'],
		['nul-default', JSON.stringify(text('a\u0000b')), null],
	]
	const expected = Object.fromEntries(SEEDED.map(([env, , storage]) => [env, storage]))
	const SEED_APP = "INSERT INTO apps (id, repo_url) VALUES ('notes', 'github.com/acme/notes')"
	const SEED_ENV =
		`INSERT INTO app_envs (app_id, env, provider, provider_target_json, provider_artifact_json, published_run_id, published_snapshot_json)
		VALUES ('notes', ?, 'harbor', '{}', '{}', ?, ?)`
	const READ = 'SELECT env, published_storage FROM app_envs'
	interface Read {
		env: string
		published_storage: string | null
	}
	const byEnv = (rows: Read[]) => Object.fromEntries(rows.map((row) => [row.env, row.published_storage]))

	test('on SQLite', () => {
		const sqlite = new Database(':memory:')
		sqlite.exec('PRAGMA foreign_keys = ON')
		sqlite.exec(migrationsText((name) => name < STORAGE_MIGRATION))
		sqlite.exec(SEED_APP)
		for (const [env, snapshot] of SEEDED) sqlite.query(SEED_ENV).run(env, snapshot === null ? null : 'run-1', snapshot)
		sqlite.exec(migrationsText((name) => name === STORAGE_MIGRATION))
		expect(byEnv(sqlite.query<Read, []>(READ).all())).toEqual(expected)
		sqlite.close()
	})

	test.skipIf(!hasPostgres)('on Postgres', async () => {
		if (postgresUrl === null) throw new Error('unreachable: the test is skipped')
		const schema = `control_storage_migration_${Math.random().toString(36).slice(2, 10)}`
		const admin = PostgresDatabase.connect(postgresUrl)
		await admin.prepare(`CREATE SCHEMA ${schema}`).run()
		const db = PostgresDatabase.connect(postgresUrl, { connection: { search_path: schema }, max: 1 })
		try {
			const migrations = postgresMigrations()
			await applyMigrations(db, migrations.filter(({ name }) => name < STORAGE_MIGRATION))
			await db.prepare(SEED_APP).run()
			for (const [env, snapshot] of SEEDED) await db.prepare(SEED_ENV).bind(env, snapshot === null ? null : 'run-1', snapshot).run()
			await applyMigrations(db)
			const { results } = await db.prepare(READ).all<Read>()
			expect(byEnv(results)).toEqual(expected)
		} finally {
			await db.close()
			await admin.prepare(`DROP SCHEMA ${schema} CASCADE`).run()
			await admin.close()
		}
	}, POSTGRES_SETUP_TIMEOUT_MS)
})
