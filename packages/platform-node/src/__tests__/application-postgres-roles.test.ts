// The application's database role family (ADR-0017, backlog 110 shipped): a migration role that owns `app_<id>` and
// nothing else, and a runtime role with DML on its tables and no DDL. Run once with a superuser and once with a
// CREATEROLE role that only owns what a managed service's own user owns, as the provisioning credential. Skips cleanly
// without FABRIKA_TEST_POSTGRES_URL, which must be a superuser's; no URL is ever printed.

import { SQL } from 'bun'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	applicationDatabaseRoles,
	applicationMigrationLockKey,
	applicationRuntimeUrl,
	definePostgresApplicationMigrations,
	dropApplicationDatabase,
	environmentDatabaseRoles,
	environmentRuntimeUrl,
} from '../application-postgres-migrations.js'
import {
	applicationRuntimeCredential,
	provisionApplicationDatabase,
	type ProvisionedApplicationDatabase,
	readApplicationMigrationFiles,
	retireApplicationStandby,
} from '../application-postgres-provisioning.js'
import { environmentMarker, postgresRoleUrl, quotedIdentifier } from '../application-postgres-roles.js'
import { environmentDatabaseRoleNames } from '../application-schema.js'
import type { PostgresMigration } from '../postgres-migrations.js'
import { PostgresDatabase } from '../sql-postgres.js'
import { hasPostgres, postgresUrl, skipReason } from './helpers/postgres.js'

if (!hasPostgres) console.warn(`application-postgres-roles.test.ts ${skipReason}`)

const superuserUrl = postgresUrl ?? ''
const hex = (): string => crypto.randomUUID().replaceAll('-', '').slice(0, 12)

const NOTES: readonly PostgresMigration[] = [
	{ name: '20261011120000_init.sql', sql: 'CREATE TABLE notes (id TEXT PRIMARY KEY, title TEXT NOT NULL, n INTEGER GENERATED ALWAYS AS IDENTITY)' },
]

const withCredential = (url: string, user: string, password: string): string => {
	const parsed = new URL(url)
	parsed.username = user
	parsed.password = password
	return parsed.toString()
}

/** The answer of a provisioning that was not refused. */
function provisioned(answer: ProvisionedApplicationDatabase): Extract<ProvisionedApplicationDatabase, { state: 'provisioned' }> {
	if (answer.state !== 'provisioned') throw new Error(`the provisioning was refused: ${answer.reason}`)
	return answer
}

/** Runs `work` on one connection of `url`, then closes it. */
async function as<T>(url: string, work: (sql: SQL) => Promise<T>): Promise<T> {
	const sql = new SQL({ url, adapter: 'postgres', max: 1, prepare: false })
	try {
		return await work(sql)
	} finally {
		await sql.close()
	}
}

/** A role's comment, where the retirement records when the pooler moved to it. */
async function note(role: string): Promise<string | null> {
	const [row] = await as(
		superuserUrl,
		(sql) => sql.unsafe("SELECT shobj_description(oid, 'pg_authid') AS note FROM pg_roles WHERE rolname = $1", [role]),
	)
	const value: unknown = typeof row === 'object' && row !== null ? Reflect.get(row, 'note') : null
	return typeof value === 'string' ? value : null
}

/** The server's `server_version_num`. */
async function serverVersion(): Promise<number> {
	const [row] = await as(superuserUrl, (sql) => sql.unsafe("SELECT current_setting('server_version_num')::int AS v"))
	const version: unknown = typeof row === 'object' && row !== null ? Reflect.get(row, 'v') : undefined
	if (typeof version !== 'number') throw new Error('the server answers no version')
	return version
}

/** The server's message when `statement` fails as `url`; the test fails when it succeeds. */
async function refusal(url: string, statement: string): Promise<string> {
	try {
		await as(url, (sql) => sql.unsafe(statement))
	} catch (error) {
		return error instanceof Error ? error.message : String(error)
	}
	throw new Error(`${statement} succeeded`)
}

interface Provisioner {
	readonly label: string
	url(): string
	setUp(): Promise<void>
	tearDown(): Promise<void>
}

/** The test URL's own superuser. */
const superuser: Provisioner = {
	label: 'a superuser',
	url: () => superuserUrl,
	setUp: () => Promise.resolve(),
	tearDown: () => Promise.resolve(),
}

/** A role with CREATEROLE and CREATE on the database, as a managed service's own user holds: not a superuser. */
function createRoleOnly(): Provisioner {
	const name = `fabrika_provisioner_${hex()}`
	const password = `pw${hex()}`
	return {
		label: 'a CREATEROLE role that is not a superuser',
		url: () => withCredential(superuserUrl, name, password),
		setUp: () =>
			as(superuserUrl, async (sql) => {
				await sql.unsafe(`CREATE ROLE ${name} LOGIN CREATEROLE PASSWORD '${password}'`)
				await changeCreate('grant', name)
			}),
		tearDown: async () => {
			await changeCreate('revoke', name)
			await as(superuserUrl, (sql) => sql.unsafe(`DROP ROLE ${name}`))
		},
	}
}

/**
 * Every grant or revoke on a database changes its one `pg_database` row, and two concurrent changes of that row fail with
 * `tuple concurrently updated`, so each change waits for this transaction-level lock first.
 */
const DATABASE_GRANT_LOCK_KEY: number = createHash('sha256').update('fabrika-db:database-grants', 'utf8').digest().readUIntBE(0, 6) + 1

/** CREATE on the test database for `role`, through the lock every run that changes the database's row takes. */
async function changeCreate(change: 'grant' | 'revoke', role: string): Promise<void> {
	const admin = PostgresDatabase.connect(superuserUrl, { max: 1 })
	try {
		const database = await admin.prepare('SELECT current_database() AS name').first<{ name: string }>()
		if (database === null) throw new Error('the test database has no name')
		const statement = change === 'grant'
			? `GRANT CREATE ON DATABASE ${quotedIdentifier(database.name)} TO ${quotedIdentifier(role)}`
			: `REVOKE CREATE ON DATABASE ${quotedIdentifier(database.name)} FROM ${quotedIdentifier(role)}`
		await admin.batch([admin.prepare(`SELECT pg_catalog.pg_advisory_xact_lock(${DATABASE_GRANT_LOCK_KEY})`), admin.prepare(statement)])
	} finally {
		await admin.close()
	}
}

interface Application {
	readonly appId: string
	readonly migrations: ReturnType<typeof definePostgresApplicationMigrations>
}

describe.skipIf(!hasPostgres)('the application role family', () => {
	for (const provisioner of [superuser, createRoleOnly()]) {
		describe(`provisioned by ${provisioner.label}`, () => {
			const created: string[] = []
			const application = (options: { readonly advisoryLockTimeoutMs?: number } = {}): Application => {
				const appId = `roles-${hex()}`
				created.push(appId)
				return { appId, migrations: definePostgresApplicationMigrations({ appId, directory: '/unused', ...options }) }
			}
			let notes: Application
			let other: Application

			beforeAll(async () => {
				await provisioner.setUp()
				notes = application()
				other = application()
				await notes.migrations.migrate(provisioner.url(), NOTES)
				await other.migrations.migrate(provisioner.url(), NOTES)
			})

			afterAll(async () => {
				for (const appId of created) await dropApplicationDatabase(provisioner.url(), appId)
				await provisioner.tearDown()
				const leftover = await as(superuserUrl, (sql) =>
					sql.unsafe(`SELECT rolname FROM pg_roles WHERE rolname = ANY(string_to_array($1, ','))`, [
						created.flatMap((appId) => [applicationDatabaseRoles(appId).migration, applicationDatabaseRoles(appId).runtime]).join(','),
					]))
				expect([...leftover]).toEqual([])
			})

			const migrationUrl = (app: Application): string => postgresRoleUrl(provisioner.url(), applicationDatabaseRoles(app.appId).migration)
			const runtimeUrl = (app: Application): string => applicationRuntimeUrl(provisioner.url(), app.appId)

			test('the migration role owns the schema and every object the migrations created; neither role holds more', async () => {
				const roles = applicationDatabaseRoles(notes.appId)
				expect(roles).toEqual({ schema: notes.migrations.schema, migration: notes.migrations.schema, runtime: `run_${notes.migrations.schema.slice(4)}` })
				const owners = await as(superuserUrl, (sql) =>
					sql.unsafe(
						`SELECT (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = $1) AS schema,
							(SELECT array_agg(DISTINCT pg_get_userbyid(relowner)) FROM pg_class WHERE relnamespace = to_regnamespace($1)) AS objects`,
						[roles.schema],
					))
				expect([...owners]).toEqual([{ schema: roles.migration, objects: [roles.migration] }])
				const attributes = await as(superuserUrl, (sql) =>
					sql.unsafe(
						`SELECT rolname, rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls, rolcanlogin,
							(SELECT count(*)::int FROM pg_auth_members WHERE member = r.oid) AS memberships
						FROM pg_roles r WHERE rolname IN ($1, $2) ORDER BY rolname`,
						[roles.migration, roles.runtime],
					))
				const least = {
					rolsuper: false,
					rolcreaterole: false,
					rolcreatedb: false,
					rolreplication: false,
					rolbypassrls: false,
					rolcanlogin: true,
					memberships: 0,
				}
				expect([...attributes]).toEqual([{ rolname: roles.migration, ...least }, { rolname: roles.runtime, ...least }])
			})

			test('the runtime role reads and writes the tables, and cannot touch the ledger or run DDL', async () => {
				await as(runtimeUrl(notes), async (sql) => {
					await sql.unsafe(`SET search_path TO ${notes.migrations.schema}`)
					await sql.unsafe("INSERT INTO notes (id, title) VALUES ('n1', 'First')")
					await sql.unsafe("UPDATE notes SET title = 'Renamed' WHERE id = 'n1'")
					expect([...await sql.unsafe('SELECT id, title FROM notes')]).toEqual([{ id: 'n1', title: 'Renamed' }])
					await sql.unsafe("DELETE FROM notes WHERE id = 'n1'")
				})
				const schema = notes.migrations.schema
				const runtime = runtimeUrl(notes)
				expect(await refusal(runtime, `UPDATE ${schema}.fabrika_migrations SET checksum = checksum`)).toContain(
					'permission denied for table fabrika_migrations',
				)
				expect(await refusal(runtime, `DELETE FROM ${schema}.fabrika_migrations`)).toContain('permission denied for table fabrika_migrations')
				expect(await refusal(runtime, `SELECT * FROM ${schema}.fabrika_migrations`)).toContain('permission denied for table fabrika_migrations')
				expect(
					await refusal(
						runtime,
						`CREATE TRIGGER later BEFORE UPDATE ON ${schema}.notes FOR EACH ROW EXECUTE FUNCTION suppress_redundant_updates_trigger()`,
					),
				)
					.toContain('permission denied for table notes')
				expect(await refusal(runtime, `CREATE TABLE ${schema}.extra (id TEXT)`)).toContain(`permission denied for schema ${schema}`)
				expect(await refusal(runtime, `CREATE FUNCTION ${schema}.f() RETURNS int LANGUAGE sql AS 'SELECT 1'`)).toContain(
					`permission denied for schema ${schema}`,
				)
				expect(await refusal(runtime, `ALTER TABLE ${schema}.notes ADD COLUMN body TEXT`)).toContain('must be owner of table notes')
				expect(await refusal(runtime, `TRUNCATE ${schema}.notes`)).toContain('permission denied for table notes')
			})

			test('the runtime role reads a view and writes through none, and a write grant on one does not survive the next migrate', async () => {
				const app = application()
				const withView = [...NOTES, { name: '20261011130000_titles.sql', sql: 'CREATE VIEW note_titles AS SELECT id, title FROM notes' }]
				await app.migrations.migrate(provisioner.url(), withView)
				const { schema, runtime: runtimeRole } = applicationDatabaseRoles(app.appId)
				const runtime = applicationRuntimeUrl(provisioner.url(), app.appId)
				await as(runtime, (sql) => sql.unsafe(`INSERT INTO ${schema}.notes (id, title) VALUES ('n1', 'First')`))
				expect([...await as(runtime, (sql) => sql.unsafe(`SELECT id, title FROM ${schema}.note_titles`))]).toEqual([{ id: 'n1', title: 'First' }])
				const writes = [
					`INSERT INTO ${schema}.note_titles (id, title) VALUES ('n2', 'Second')`,
					`UPDATE ${schema}.note_titles SET title = 'Renamed'`,
					`DELETE FROM ${schema}.note_titles`,
				]
				for (const write of writes) expect(await refusal(runtime, write)).toContain('permission denied for view note_titles')
				await as(superuserUrl, async (sql) => {
					await sql.unsafe(`GRANT INSERT, UPDATE, DELETE ON ${schema}.note_titles TO ${runtimeRole}, PUBLIC`)
					await sql.unsafe(`GRANT UPDATE (title) ON ${schema}.note_titles TO ${runtimeRole}`)
				})
				await app.migrations.migrate(provisioner.url(), withView)
				for (const write of writes) expect(await refusal(runtime, write)).toContain('permission denied for view note_titles')
				expect([...await as(runtime, (sql) => sql.unsafe(`SELECT id, title FROM ${schema}.notes`))]).toEqual([{ id: 'n1', title: 'First' }])
				// Another grantor's grant to PUBLIC survives the reset, so the check after it stops the migrate.
				const grantor = `fabrika_grantor_${hex()}`
				await as(superuserUrl, async (sql) => {
					await sql.unsafe(`CREATE ROLE ${grantor}`)
					await sql.unsafe(`GRANT USAGE ON SCHEMA ${schema} TO ${grantor}`)
					await sql.unsafe(`GRANT INSERT, UPDATE (title) ON ${schema}.note_titles TO ${grantor} WITH GRANT OPTION`)
					await sql.unsafe(`SET ROLE ${grantor}`)
					await sql.unsafe(`GRANT INSERT, UPDATE (title) ON ${schema}.note_titles TO PUBLIC`)
					await sql.unsafe('RESET ROLE')
					await sql.unsafe(`REVOKE USAGE ON SCHEMA ${schema} FROM ${grantor}`)
				})
				try {
					const stopped = app.migrations.migrate(provisioner.url(), withView)
					await expect(stopped).rejects.toThrow(new RegExp(`${runtimeRole} may INSERT \\S*note_titles, which is not a table`))
					await expect(app.migrations.migrate(provisioner.url(), withView)).rejects.toThrow(
						new RegExp(`${runtimeRole} may UPDATE \\S*note_titles, which is not a table`),
					)
				} finally {
					await as(superuserUrl, async (sql) => {
						await sql.unsafe(`REVOKE INSERT, UPDATE ON ${schema}.note_titles FROM ${grantor} CASCADE`)
						await sql.unsafe(`DROP ROLE ${grantor}`)
					})
				}
			})

			test('neither role can write the catalog, unlink a large object it does not own, create outside its schema or run a program', async () => {
				const object = await as(superuserUrl, async (sql) => {
					const [row] = await sql.unsafe('SELECT lo_create(0) AS oid')
					return String(row?.oid)
				})
				try {
					for (const url of [migrationUrl(notes), runtimeUrl(notes)]) {
						expect(await refusal(url, "UPDATE pg_catalog.pg_class SET relname = relname WHERE relname = 'notes'")).toContain(
							'permission denied for table pg_class',
						)
						expect(await refusal(url, `SELECT lo_unlink(${object})`)).toContain('must be owner of large object')
						expect(await refusal(url, "CREATE FUNCTION public.f() RETURNS int LANGUAGE sql AS 'SELECT 1'")).toContain('permission denied for schema public')
						expect(await refusal(url, 'CREATE SCHEMA elsewhere')).toContain('permission denied for database')
						expect(await refusal(url, "COPY (SELECT 1) TO PROGRAM 'true'")).toMatch(
							/permission denied to COPY to or from an external program|must be superuser or have privileges of the pg_execute_server_program role/,
						)
						expect(await refusal(url, "SELECT pg_read_file('/etc/hostname')")).toContain('permission denied for function pg_read_file')
						expect(await refusal(url, `SELECT * FROM ${other.migrations.schema}.notes`)).toContain(
							`permission denied for schema ${other.migrations.schema}`,
						)
					}
				} finally {
					await as(superuserUrl, (sql) => sql.unsafe(`SELECT lo_unlink(${object})`))
				}
			})

			test('a later migrate applies new files as the migration role, grants the runtime role their tables and resets its settings', async () => {
				await as(runtimeUrl(notes), (sql) => sql.unsafe('ALTER ROLE CURRENT_USER SET statement_timeout = 1'))
				const later = [...NOTES, { name: '20261011130000_tags.sql', sql: 'CREATE TABLE tags (id TEXT PRIMARY KEY)' }]
				expect(await notes.migrations.migrate(provisioner.url(), later)).toEqual(['app/20261011130000_tags.sql'])
				// A session default the runtime role set on itself does not survive the next deploy.
				expect([...await as(runtimeUrl(notes), (sql) => sql.unsafe('SHOW statement_timeout'))]).toEqual([{ statement_timeout: '0' }])
				expect(await notes.migrations.migrate(provisioner.url(), later)).toEqual([])
				await as(runtimeUrl(notes), (sql) => sql.unsafe(`INSERT INTO ${notes.migrations.schema}.tags (id) VALUES ('t1')`))
			})

			test("the runtime role's one session default is its schema, kept by every migrate; the migration role has none", async () => {
				const roles = applicationDatabaseRoles(notes.appId)
				const settings = (): Promise<unknown[]> =>
					as(superuserUrl, async (sql) => [
						...await sql.unsafe(
							`SELECT r.rolname, s.setconfig FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
							WHERE r.rolname IN ($1, $2) ORDER BY r.rolname`,
							[roles.migration, roles.runtime],
						),
					])
				const expected = [{ rolname: roles.runtime, setconfig: [`search_path=${roles.schema}`] }]
				expect(await settings()).toEqual(expected)
				// No startup parameter, as none goes through Hyperdrive: the role's default names the schema.
				expect([...await as(runtimeUrl(notes), (sql) => sql.unsafe('SELECT current_schema() AS schema'))]).toEqual([{ schema: roles.schema }])
				await as(runtimeUrl(notes), (sql) => sql.unsafe('ALTER ROLE CURRENT_USER SET search_path TO public'))
				await as(migrationUrl(notes), (sql) => sql.unsafe('ALTER ROLE CURRENT_USER SET search_path TO public'))
				await notes.migrations.migrate(provisioner.url(), NOTES)
				expect(await settings()).toEqual(expected)
				// A setting for this database alone overrides the role's own, so the migrate clears it too.
				const inDatabase =
					'DO $$ BEGIN EXECUTE format($f$ALTER ROLE CURRENT_USER IN DATABASE %I SET search_path TO public$f$, current_database()); END $$'
				await as(runtimeUrl(notes), (sql) => sql.unsafe(inDatabase))
				await as(migrationUrl(notes), (sql) => sql.unsafe(inDatabase))
				expect([...await as(runtimeUrl(notes), (sql) => sql.unsafe('SELECT current_schema() AS schema'))]).toEqual([{ schema: 'public' }])
				await notes.migrations.migrate(provisioner.url(), NOTES)
				expect(await settings()).toEqual(expected)
				expect([...await as(runtimeUrl(notes), (sql) => sql.unsafe('SELECT current_schema() AS schema'))]).toEqual([{ schema: roles.schema }])
			})

			describe('the environment marker', () => {
				const identity = { installation: 'acme', app: 'notes', environment: 'production' }
				const marker = environmentMarker(identity)
				const commentOf = async (schema: string): Promise<unknown> =>
					as(superuserUrl, async (sql) => {
						const [row] = await sql.unsafe(`SELECT obj_description(to_regnamespace($1), 'pg_namespace') AS marker`, [schema])
						return row?.marker
					})

				test('is written with the schema and matches on every later provisioning, the first one retried included', async () => {
					const app = application()
					await app.migrations.migrate(provisioner.url(), NOTES, { environment: { marker, first: true } })
					expect(await commentOf(app.migrations.schema)).toBe('acme/notes@production')
					expect(await app.migrations.migrate(provisioner.url(), NOTES, { environment: { marker, first: true } })).toEqual([])
					expect(await app.migrations.migrate(provisioner.url(), NOTES, { environment: { marker, first: false } })).toEqual([])
					// A caller without an identity (Zerops) neither checks nor touches it.
					expect(await app.migrations.migrate(provisioner.url(), NOTES)).toEqual([])
					expect(await commentOf(app.migrations.schema)).toBe(marker)
				})

				test("another environment's marker is refused before either role is changed", async () => {
					const app = application()
					await app.migrations.migrate(provisioner.url(), NOTES, { environment: { marker, first: true } })
					await as(applicationRuntimeUrl(provisioner.url(), app.appId), (sql) => sql.unsafe('ALTER ROLE CURRENT_USER SET statement_timeout = 7'))
					const staging = environmentMarker({ ...identity, environment: 'staging' })
					for (const first of [true, false]) {
						await expect(app.migrations.migrate(provisioner.url(), NOTES, { environment: { marker: staging, first } })).rejects.toThrow(
							`schema ${app.migrations.schema} belongs to "acme/notes@production", not to acme/notes@staging`,
						)
					}
					expect([...await as(applicationRuntimeUrl(provisioner.url(), app.appId), (sql) => sql.unsafe('SHOW statement_timeout'))]).toEqual([{
						statement_timeout: '7ms',
					}])
					expect(await commentOf(app.migrations.schema)).toBe(marker)
				})

				test('an existing schema without a marker is refused on the first provisioning and marked on a later one', async () => {
					const app = application()
					await app.migrations.migrate(provisioner.url(), NOTES)
					expect(await commentOf(app.migrations.schema)).toBeNull()
					await expect(app.migrations.migrate(provisioner.url(), NOTES, { environment: { marker, first: true } })).rejects.toThrow(
						`schema ${app.migrations.schema} already exists without an environment marker, and this is the first provisioning of acme/notes@production`,
					)
					expect(await commentOf(app.migrations.schema)).toBeNull()
					expect(await app.migrations.migrate(provisioner.url(), NOTES, { environment: { marker, first: false } })).toEqual([])
					expect(await commentOf(app.migrations.schema)).toBe(marker)
				})

				test('a marker whose installation is a 253-character host is written whole and matches on a later provisioning', async () => {
					const app = application()
					const host = [`${'a'.repeat(49)}`, ...Array.from({ length: 4 }, () => 'b'.repeat(49)), 'com'].join('.')
					const long = environmentMarker({ ...identity, installation: host })
					expect(long).toHaveLength(253 + '/notes@production'.length)
					await app.migrations.migrate(provisioner.url(), NOTES, { environment: { marker: long, first: true } })
					expect(await commentOf(app.migrations.schema)).toBe(long)
					expect(await app.migrations.migrate(provisioner.url(), NOTES, { environment: { marker: long, first: false } })).toEqual([])
					await expect(app.migrations.migrate(provisioner.url(), NOTES, { environment: { marker, first: false } })).rejects.toThrow(
						`schema ${app.migrations.schema} belongs to "${long}"`,
					)
				})

				test('a comment that is not a marker is refused like a foreign one', async () => {
					const app = application()
					await app.migrations.migrate(provisioner.url(), NOTES)
					await as(superuserUrl, (sql) => sql.unsafe(`COMMENT ON SCHEMA ${app.migrations.schema} IS 'made by hand'`))
					await expect(app.migrations.migrate(provisioner.url(), NOTES, { environment: { marker, first: false } })).rejects.toThrow(
						'belongs to "made by hand"',
					)
				})
			})

			describe("the deployer's entry point", () => {
				const bundles: string[] = []
				const scoped: { readonly appId: string; readonly scope: string }[] = []
				const rotations: string[] = []
				afterAll(async () => {
					for (const directory of bundles) rmSync(directory, { recursive: true, force: true })
					for (const { appId, scope } of scoped) await dropApplicationDatabase(provisioner.url(), appId, scope)
					for (const name of rotations) {
						if (provisioner !== superuser) await changeCreate('revoke', name)
						await as(superuserUrl, (sql) => sql.unsafe(`DROP ROLE ${name}`))
					}
				})
				/**
				 * A new provisioning credential of the same kind, another role with its own password: what an operator rotates
				 * to. A CREATEROLE role is granted ADMIN on `roles` when given, as the operator grants it.
				 */
				const rotatedProvisioner = async (roles?: ReturnType<typeof environmentDatabaseRoles>): Promise<string> => {
					const name = `fabrika_rotated_${hex()}`
					const password = `pw${hex()}${hex()}`
					rotations.push(name)
					await as(
						superuserUrl,
						(sql) => sql.unsafe(`CREATE ROLE ${name} LOGIN ${provisioner === superuser ? 'SUPERUSER' : 'CREATEROLE'} PASSWORD '${password}'`),
					)
					if (provisioner !== superuser) {
						await changeCreate('grant', name)
						if (roles !== undefined) {
							await as(superuserUrl, (sql) => sql.unsafe(`GRANT ${roles.migration}, ${roles.runtime}, ${roles.standby} TO ${name} WITH ADMIN OPTION`))
						}
					}
					return withCredential(superuserUrl, name, password)
				}
				const bundle = (files: Record<string, string>): string => {
					const directory = mkdtempSync(join(tmpdir(), 'fabrika-bundle-'))
					bundles.push(directory)
					for (const [name, sql] of Object.entries(files)) writeFileSync(join(directory, name), sql)
					return directory
				}
				const environment = { app: 'notes', environment: 'production' }
				const SCOPE = 'production'
				const scopedApp = (): string => {
					const appId = `roles-${hex()}`
					scoped.push({ appId, scope: SCOPE })
					return appId
				}

				test('applies the bundle files once, marks the schema, and hands back a credential whose fresh session finds the tables', async () => {
					const appId = scopedApp()
					const directory = bundle({ '20261011120000_init.sql': NOTES[0]?.sql ?? '', 'README.md': 'not a migration' })
					const input = {
						provisioningUrl: provisioner.url(),
						provisioningSecret: 'DATABASE_URL',
						appId,
						environment,
						roleScope: SCOPE,
						firstProvisioning: true,
						migrationsDirectory: directory,
						runtimePassword: 'reset' as const,
					}
					const first = provisioned(await provisionApplicationDatabase(input))
					const roles = environmentDatabaseRoles(appId, SCOPE)
					expect({ schema: first.schema, applied: first.applied, rotated: first.rotated }).toEqual({
						schema: roles.schema,
						applied: ['app/20261011120000_init.sql'],
						rotated: false,
					})
					expect(first.runtime).toEqual(applicationRuntimeCredential(provisioner.url(), appId, SCOPE))
					expect(first.runtime.user).toBe(roles.runtime)
					// The environment's roles, never the application's family: no `app_`/`run_` role was created for it.
					const family = applicationDatabaseRoles(appId)
					expect([
						...await as(superuserUrl, (sql) => sql.unsafe('SELECT rolname FROM pg_roles WHERE rolname IN ($1, $2)', [family.runtime, family.schema])),
					])
						.toEqual([])
					expect(provisioned(await provisionApplicationDatabase(input)).applied).toEqual([])
					// The second runtime slot exists from the start, granted as the first, and may not log in.
					const standby = [...await as(superuserUrl, (sql) => sql.unsafe('SELECT rolcanlogin FROM pg_roles WHERE rolname = $1', [roles.standby]))]
					expect(standby).toEqual([{ rolcanlogin: false }])
					// Only host, port, database, user and password, as a pooler's origin holds them: no startup parameter.
					const { host, port, database, user, password } = first.runtime
					const sql = new SQL({ hostname: host, port, database, username: user, password, adapter: 'postgres', max: 1, prepare: false })
					try {
						await sql.unsafe("INSERT INTO notes (id, title) VALUES ('n1', 'Unqualified')")
						expect([...await sql.unsafe('SELECT current_schema() AS schema, count(*)::int AS n FROM notes')]).toEqual([{
							schema: roles.schema,
							n: 1,
						}])
					} finally {
						await sql.close()
					}
				})

				test('`keep` hands back the slot that logs in, and refuses a password changed in the database or a disabled login before any write', async () => {
					const appId = scopedApp()
					const absent = {
						provisioningUrl: provisioner.url(),
						provisioningSecret: 'DATABASE_URL',
						appId,
						environment,
						roleScope: SCOPE,
						firstProvisioning: true,
						migrationsDirectory: join(tmpdir(), `fabrika-absent-${hex()}`),
						runtimePassword: 'keep' as const,
					}
					// An absent directory is an application without migrations, which the plan refuses before it connects.
					await expect(provisionApplicationDatabase(absent)).rejects.toThrow('Postgres migration bundle app is empty')
					const directory = bundle({ '20261011120000_init.sql': NOTES[0]?.sql ?? '' })
					const input = { ...absent, migrationsDirectory: directory }
					const roles = environmentDatabaseRoles(appId, SCOPE)
					// No runtime role yet: it is created with its derived password, as the first time.
					expect(await provisionApplicationDatabase(input)).toMatchObject({
						state: 'provisioned',
						applied: ['app/20261011120000_init.sql'],
						rotated: false,
						runtime: { user: roles.runtime },
					})
					expect(await provisionApplicationDatabase({ ...input, firstProvisioning: false })).toMatchObject({
						state: 'provisioned',
						applied: [],
						rotated: false,
						runtime: { user: roles.runtime },
					})
					// The role changes its own password in the database: the migration role still logs in with its derived one,
					// so the credential did not change, and nothing tells the pooler's password apart from an attacker's.
					const previous = withCredential(superuserUrl, roles.runtime, `old${hex()}`)
					await as(superuserUrl, (sql) => sql.unsafe(`ALTER ROLE ${roles.runtime} PASSWORD '${new URL(previous).password}'`))
					const pending = bundle({ '20261011120000_init.sql': NOTES[0]?.sql ?? '', '20261012120000_more.sql': 'CREATE TABLE more (id TEXT PRIMARY KEY)' })
					const later = { ...input, migrationsDirectory: pending, firstProvisioning: false }
					expect(await provisionApplicationDatabase(later)).toEqual({ state: 'refused', reason: 'password-changed', roles: [roles.runtime] })
					expect([...await as(superuserUrl, (sql) => sql.unsafe('SELECT to_regclass($1) AS more', [`${roles.schema}.more`]))]).toEqual([{ more: null }])
					expect([...await as(previous, (sql) => sql.unsafe('SELECT current_user AS who'))]).toEqual([{ who: roles.runtime }])
					// Both slots unable to log in: someone took the environment offline in the database.
					await as(superuserUrl, (sql) => sql.unsafe(`ALTER ROLE ${roles.runtime} NOLOGIN`))
					expect(await provisionApplicationDatabase(later)).toEqual({
						state: 'refused',
						reason: 'login-disabled',
						roles: [roles.runtime, roles.standby],
					})
					expect([...await as(superuserUrl, (sql) => sql.unsafe('SELECT to_regclass($1) AS more', [`${roles.schema}.more`]))]).toEqual([{ more: null }])
				})

				test('a login disabled while the provisioning waits for the migration lock is not turned on again', async () => {
					const appId = scopedApp()
					const roles = environmentDatabaseRoles(appId, SCOPE)
					const key = applicationMigrationLockKey(appId)
					const input = {
						provisioningUrl: provisioner.url(),
						provisioningSecret: 'DATABASE_URL',
						appId,
						environment,
						roleScope: SCOPE,
						firstProvisioning: true,
						migrationsDirectory: bundle({ '20261011120000_init.sql': NOTES[0]?.sql ?? '' }),
						runtimePassword: 'keep' as const,
					}
					await provisionApplicationDatabase(input)
					const rotation = { ...input, provisioningUrl: await rotatedProvisioner(roles), firstProvisioning: false, pooledRole: roles.runtime }
					const holder = new SQL(superuserUrl, { max: 1 })
					try {
						await holder.unsafe(`SELECT pg_advisory_lock(${key})`)
						const deploy = provisionApplicationDatabase(rotation).then(() => 'provisioned', (error: unknown) => String(error))
						// It chooses the slot before it asks for the lock, so once it waits, the choice is made.
						const waiting = async () =>
							(await as(
								superuserUrl,
								(sql) => sql.unsafe("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objid = $1::bigint::oid", [key % 2 ** 32]),
							))
								.length > 0
						for (let tries = 0; tries < 200 && !(await waiting()); tries++) await Bun.sleep(20)
						await as(superuserUrl, (sql) => sql.unsafe(`ALTER ROLE ${roles.runtime} NOLOGIN`))
						await holder.unsafe(`SELECT pg_advisory_unlock(${key})`)
						expect(await deploy).toContain(`${roles.runtime} could log in when this provisioning started and may not any more`)
					} finally {
						await holder.close()
					}
					const logins = await as(
						superuserUrl,
						(sql) => sql.unsafe('SELECT rolname FROM pg_roles WHERE rolcanlogin AND rolname IN ($1, $2)', [roles.runtime, roles.standby]),
					)
					expect([...logins]).toEqual([])
				})

				test('a rotated credential moves to the other slot with the same grants, leaves the pooled slot logging in until it is retired, and converges on retry', async () => {
					const appId = scopedApp()
					const roles = environmentDatabaseRoles(appId, SCOPE)
					const input = {
						provisioningUrl: provisioner.url(),
						provisioningSecret: 'DATABASE_URL',
						appId,
						environment,
						roleScope: SCOPE,
						firstProvisioning: true,
						migrationsDirectory: bundle({ '20261011120000_init.sql': NOTES[0]?.sql ?? '' }),
						runtimePassword: 'reset' as const,
					}
					const first = provisioned(await provisionApplicationDatabase(input))
					// What the running pooler holds.
					const pooled = withCredential(superuserUrl, first.runtime.user, first.runtime.password)
					await as(pooled, (sql) => sql.unsafe("INSERT INTO notes (id, title) VALUES ('kept', 'Before the rotation')"))
					const rotatedUrl = await rotatedProvisioner()
					const keep = {
						...input,
						provisioningUrl: rotatedUrl,
						firstProvisioning: false,
						runtimePassword: 'keep' as const,
						migrationsDirectory: bundle({
							'20261011120000_init.sql': NOTES[0]?.sql ?? '',
							'20261012120000_more.sql': 'CREATE TABLE more (id TEXT PRIMARY KEY)',
						}),
					}
					if (provisioner !== superuser && await serverVersion() >= 160000) {
						// From Postgres 16 a CREATEROLE role administers only the roles it created: another one is refused before
						// any write. Before 16 it administers every role that is not a superuser, so nothing is refused there.
						await expect(provisionApplicationDatabase(keep)).rejects.toThrow(
							`holds no ADMIN option on the environment's database roles ${[roles.runtime, roles.standby, roles.migration].sort().join(', ')}`,
						)
						expect([...await as(superuserUrl, (sql) => sql.unsafe('SELECT to_regclass($1) AS more', [`${roles.schema}.more`]))]).toEqual([{ more: null }])
						await as(
							superuserUrl,
							(sql) => sql.unsafe(`GRANT ${roles.migration}, ${roles.runtime}, ${roles.standby} TO ${new URL(rotatedUrl).username} WITH ADMIN OPTION`),
						)
					}
					const rotated = provisioned(await provisionApplicationDatabase(keep))
					expect({ user: rotated.runtime.user, rotated: rotated.rotated, applied: rotated.applied }).toEqual({
						user: roles.standby,
						rotated: true,
						applied: ['app/20261012120000_more.sql'],
					})
					expect(rotated.runtime.password).not.toBe(first.runtime.password)
					// Both slots reach the data now, the pooled one untouched and the new one with the same grants.
					const moved = withCredential(superuserUrl, rotated.runtime.user, rotated.runtime.password)
					for (const [url, id] of [[pooled, 'a'], [moved, 'b']] as const) {
						expect([...await as(url, (sql) => sql.unsafe("SELECT title FROM notes WHERE id = 'kept'"))]).toEqual([{ title: 'Before the rotation' }])
						await as(url, (sql) => sql.unsafe(`INSERT INTO more (id) VALUES ('${id}')`))
						expect(await refusal(url, 'CREATE TABLE elsewhere (id TEXT)')).toContain('permission denied')
					}
					// A retry (the Hyperdrive write or the Worker failed) finds the moved slot current and changes nothing.
					expect(provisioned(await provisionApplicationDatabase(keep))).toMatchObject({ runtime: { user: roles.standby }, rotated: false, applied: [] })
					expect([...await as(pooled, (sql) => sql.unsafe('SELECT 1 AS one'))]).toEqual([{ one: 1 }])
					// The deploy that moved the pooler retires nothing: it records the move on the slot it moved to.
					const retire = {
						provisioningUrl: rotatedUrl,
						provisioningSecret: 'DATABASE_URL',
						appId,
						roleScope: SCOPE,
						runtimeRole: roles.standby,
						moved: true,
					}
					expect(await retireApplicationStandby(retire)).toMatchObject({ state: 'waiting', role: roles.runtime, reason: 'recorded', afterMs: 15 * 60_000 })
					expect(await note(roles.standby)).toMatch(/^fabrika-pooler-since:\d+$/)
					// A later deploy within the wait retires nothing either, and keeps the record.
					const later = { ...retire, moved: false }
					const recent = await retireApplicationStandby(later)
					expect(recent).toMatchObject({ state: 'waiting', role: roles.runtime, reason: 'recent' })
					expect([...await as(pooled, (sql) => sql.unsafe('SELECT 1 AS one'))]).toEqual([{ one: 1 }])
					// A session of the old slot that started after the move says an edge still connects with it: no retirement,
					// when the provisioning role may read its start (a superuser, or a member with the slot's privileges, as the
					// grant above makes it; a CREATEROLE role sees no backend_start of a role it only administers).
					const lingering = new SQL({ url: pooled, adapter: 'postgres', max: 1, prepare: false })
					let seen = false
					try {
						await lingering.unsafe('SELECT 1')
						const [visible] = await as(
							rotatedUrl,
							(sql) => sql.unsafe('SELECT count(backend_start)::int AS n FROM pg_stat_activity WHERE usename = $1', [roles.runtime]),
						)
						seen = typeof visible === 'object' && visible !== null && Reflect.get(visible, 'n') === 1
						const waited = await retireApplicationStandby({ ...later, retireAfterMs: 0 })
						expect(waited).toMatchObject(seen ? { state: 'waiting', reason: 'sessions', sessions: 1 } : { state: 'retired', role: roles.runtime })
					} finally {
						await lingering.close()
					}
					// A superuser reads every start; a CREATEROLE role does from Postgres 16, where its ADMIN grant above inherits the
					// slot's privileges, and does not on 15, which grants it no membership at all.
					expect(seen).toBe(provisioner === superuser || await serverVersion() >= 160000)
					// The confirming deploy, once the wait has passed: the slot the pooler left stops logging in, once.
					if (seen) {
						await as(superuserUrl, (sql) => sql.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1`, [roles.runtime]))
						await Bun.sleep(100)
						expect(await retireApplicationStandby({ ...later, retireAfterMs: 0 })).toEqual({ state: 'retired', role: roles.runtime })
					}
					expect([await note(roles.runtime), await note(roles.standby)]).toEqual([null, null])
					// No password and no login: the old derived password opens nothing, and `LOGIN` alone would not revive it.
					expect(await refusal(pooled, 'SELECT 1')).toContain('password authentication failed')
					expect([
						...await as(
							superuserUrl,
							(sql) => sql.unsafe('SELECT rolcanlogin, rolpassword IS NULL AS none FROM pg_authid WHERE rolname = $1', [roles.runtime]),
						),
					])
						.toEqual([{ rolcanlogin: false, none: true }])
					expect(await retireApplicationStandby(later)).toEqual({ state: 'none' })
					expect([...await as(moved, (sql) => sql.unsafe('SELECT count(*)::int AS n FROM more'))]).toEqual([{ n: 2 }])
					// A record of the pooler's move on a slot that may not log in says the operator cut off the slot the pooler holds
					// (no deploy writes one on a retired slot, and a retirement clears both): the deploy refuses, whatever the credential.
					await as(superuserUrl, (sql) => sql.unsafe(`COMMENT ON ROLE ${roles.runtime} IS 'fabrika-pooler-since:1'`))
					expect(await provisionApplicationDatabase({ ...keep, provisioningUrl: provisioner.url() })).toEqual({
						state: 'refused',
						reason: 'login-disabled',
						roles: [roles.runtime],
					})
					expect(await note(roles.runtime)).toBe('fabrika-pooler-since:1')
					await as(superuserUrl, (sql) => sql.unsafe(`COMMENT ON ROLE ${roles.runtime} IS NULL`))
					// Rotating back to the first credential moves to the first slot again, with a password of its own.
					const back = provisioned(await provisionApplicationDatabase({ ...keep, provisioningUrl: provisioner.url() }))
					expect({ user: back.runtime.user, rotated: back.rotated }).toEqual({ user: roles.runtime, rotated: true })
					expect(await note(roles.runtime)).toBe('fabrika-prepared')
					expect([
						...await as(
							withCredential(superuserUrl, back.runtime.user, back.runtime.password),
							(sql) => sql.unsafe('SELECT count(*)::int AS n FROM notes'),
						),
					])
						.toEqual([{ n: 1 }])
				})

				test('a rotation interrupted at any point converges when retried, and one overtaken by another credential is refused', async () => {
					const appId = scopedApp()
					const roles = environmentDatabaseRoles(appId, SCOPE)
					const input = {
						provisioningUrl: provisioner.url(),
						provisioningSecret: 'DATABASE_URL',
						appId,
						environment,
						roleScope: SCOPE,
						firstProvisioning: true,
						migrationsDirectory: bundle({ '20261011120000_init.sql': NOTES[0]?.sql ?? '' }),
						runtimePassword: 'reset' as const,
					}
					const first = provisioned(await provisionApplicationDatabase(input))
					const pooled = withCredential(superuserUrl, first.runtime.user, first.runtime.password)
					const rotatedUrl = await rotatedProvisioner(roles)
					// The rotation stops in its migration, after it prepared the new slot and before the migration role's reset.
					const broken = {
						...input,
						provisioningUrl: rotatedUrl,
						firstProvisioning: false,
						runtimePassword: 'keep' as const,
						migrationsDirectory: bundle({
							'20261011120000_init.sql': NOTES[0]?.sql ?? '',
							'20261012120000_more.sql': 'CREATE TABLE more (id INTEGER PRIMARY KEY); INSERT INTO more (id) VALUES (1), (1)',
						}),
					}
					await expect(provisionApplicationDatabase(broken)).rejects.toThrow('Postgres migration app/20261012120000_more.sql failed')
					expect([...await as(pooled, (sql) => sql.unsafe('SELECT 1 AS one'))]).toEqual([{ one: 1 }])
					// Retried with the migration fixed: the prepared slot logs in with the new credential, so it is chosen again.
					const fixed = {
						...broken,
						migrationsDirectory: bundle({
							'20261011120000_init.sql': NOTES[0]?.sql ?? '',
							'20261012120000_more.sql': 'CREATE TABLE more (id TEXT PRIMARY KEY)',
						}),
					}
					expect(provisioned(await provisionApplicationDatabase(fixed))).toMatchObject({
						runtime: { user: roles.standby },
						rotated: false,
						applied: ['app/20261012120000_more.sql'],
					})
					// A third credential before the rotation was confirmed: both slots log in, neither with it.
					const third = await rotatedProvisioner(roles)
					expect(await provisionApplicationDatabase({ ...fixed, provisioningUrl: third })).toEqual({
						state: 'refused',
						reason: 'rotation-interrupted',
						roles: [roles.runtime, roles.standby],
					})
					expect([...await as(pooled, (sql) => sql.unsafe('SELECT 1 AS one'))]).toEqual([{ one: 1 }])
					// Back to the rotation's credential, which finishes it.
					expect(provisioned(await provisionApplicationDatabase(fixed)).runtime.user).toBe(roles.standby)
					const finish = {
						provisioningUrl: rotatedUrl,
						provisioningSecret: 'DATABASE_URL',
						appId,
						roleScope: SCOPE,
						runtimeRole: roles.standby,
						retireAfterMs: 0,
					}
					// The deploy that finished the move records it; the next one retires the slot it left.
					expect(await retireApplicationStandby({ ...finish, moved: false })).toMatchObject({ state: 'waiting', reason: 'recorded' })
					await as(superuserUrl, (sql) => sql.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1`, [roles.runtime]))
					await Bun.sleep(100)
					expect(await retireApplicationStandby({ ...finish, moved: false })).toEqual({ state: 'retired', role: roles.runtime })
				})

				test('a second rotation before the first is retired waits for it, or retires it first once its record qualifies; an ordinary deploy retires before its migrations', async () => {
					const appId = scopedApp()
					const roles = environmentDatabaseRoles(appId, SCOPE)
					const login = async (role: string) =>
						[
							...await as(
								superuserUrl,
								(sql) => sql.unsafe('SELECT rolcanlogin AS login, rolpassword IS NULL AS none FROM pg_authid WHERE rolname = $1', [role]),
							),
						][0]
					const input = {
						provisioningUrl: provisioner.url(),
						provisioningSecret: 'DATABASE_URL',
						appId,
						environment,
						roleScope: SCOPE,
						firstProvisioning: true,
						migrationsDirectory: bundle({ '20261011120000_init.sql': NOTES[0]?.sql ?? '' }),
						runtimePassword: 'reset' as const,
					}
					const first = provisioned(await provisionApplicationDatabase(input))
					const second = await rotatedProvisioner(roles)
					const keep = { ...input, provisioningUrl: second, firstProvisioning: false, runtimePassword: 'keep' as const }
					const moved = provisioned(await provisionApplicationDatabase(keep))
					expect({ user: moved.runtime.user, rotated: moved.rotated, retired: moved.retired }).toEqual({
						user: roles.standby,
						rotated: true,
						retired: null,
					})
					// The deploy that moved the pooler records the move after its write.
					const retire = { provisioningUrl: second, provisioningSecret: 'DATABASE_URL', appId, roleScope: SCOPE, runtimeRole: roles.standby }
					expect(await retireApplicationStandby({ ...retire, moved: true })).toMatchObject({ state: 'waiting', reason: 'recorded' })
					// The credential leaks again, before the first rotation is retired: the record names the slot the pooler holds,
					// and the deploy tells the operator what finishes the first rotation, changing nothing.
					const third = await rotatedProvisioner(roles)
					const refused = await provisionApplicationDatabase({ ...keep, provisioningUrl: third })
					expect(refused).toMatchObject({
						state: 'refused',
						reason: 'retirement-pending',
						roles: [roles.runtime, roles.standby],
						pending: { active: roles.standby, standby: roles.runtime, wait: { state: 'waiting', role: roles.runtime, reason: 'recent' } },
					})
					const wait = refused.state === 'refused' ? refused.pending?.wait : undefined
					expect(wait?.reason === 'recent' ? wait.retireAt - Date.now() : 0).toBeGreaterThan(14 * 60_000)
					expect(await login(roles.runtime)).toEqual({ login: true, none: false })
					expect([...await as(withCredential(superuserUrl, first.runtime.user, first.runtime.password), (sql) => sql.unsafe('SELECT 1 AS one'))]).toEqual([
						{ one: 1 },
					])
					await Bun.sleep(100)
					// Once the record qualifies, the same deploy retires the slot the first rotation left and rotates onto it.
					const heard: string[] = []
					const rotatedAgain = provisioned(
						await provisionApplicationDatabase({ ...keep, provisioningUrl: third, retireAfterMs: 0, onRetired: (role) => heard.push(role) }),
					)
					expect({ user: rotatedAgain.runtime.user, rotated: rotatedAgain.rotated, retired: rotatedAgain.retired, heard }).toEqual({
						user: roles.runtime,
						rotated: true,
						retired: roles.runtime,
						heard: [roles.runtime],
					})
					expect(await refusal(withCredential(superuserUrl, first.runtime.user, first.runtime.password), 'SELECT 1')).toContain(
						'password authentication failed',
					)
					expect([
						...await as(
							withCredential(superuserUrl, rotatedAgain.runtime.user, rotatedAgain.runtime.password),
							(sql) => sql.unsafe('SELECT count(*)::int AS n FROM notes'),
						),
					])
						.toEqual([{ n: 0 }])
					// The slot the pooler held until now still logs in, and holds no record any more: this deploy's write moves it.
					expect(await login(roles.standby)).toEqual({ login: true, none: false })
					expect([await note(roles.runtime), await note(roles.standby)]).toEqual(['fabrika-prepared', null])
					expect(await retireApplicationStandby({ ...retire, provisioningUrl: third, runtimeRole: roles.runtime, moved: true })).toMatchObject({
						state: 'waiting',
						reason: 'recorded',
					})
					expect(await note(roles.standby)).toBeNull()
					// An ordinary deploy whose record qualifies retires the other slot before its migrations, so a migration that
					// fails does not hold the retirement back.
					const broken = {
						...keep,
						provisioningUrl: third,
						retireAfterMs: 0,
						migrationsDirectory: bundle({
							'20261011120000_init.sql': NOTES[0]?.sql ?? '',
							'20261012120000_more.sql': 'CREATE TABLE more (id INTEGER PRIMARY KEY); INSERT INTO more (id) VALUES (1), (1)',
						}),
					}
					const told: string[] = []
					await expect(provisionApplicationDatabase({ ...broken, onRetired: (role) => told.push(role) })).rejects.toThrow(
						'Postgres migration app/20261012120000_more.sql failed',
					)
					// The caller heard of the retirement when it happened, though no result came back.
					expect(told).toEqual([roles.standby])
					expect(await login(roles.standby)).toEqual({ login: false, none: true })
					expect([await note(roles.runtime), await note(roles.standby)]).toEqual([null, null])
				})

				test('the slot the pooler says it holds decides where the records in the database say nothing or something else', async () => {
					const appId = scopedApp()
					const roles = environmentDatabaseRoles(appId, SCOPE)
					const set = (statement: string) => as(superuserUrl, (sql) => sql.unsafe(statement))
					const slots = async () => [
						...await as(
							superuserUrl,
							(sql) =>
								sql.unsafe('SELECT rolname, rolcanlogin AS login, rolpassword AS password FROM pg_authid WHERE rolname IN ($1, $2) ORDER BY 1', [
									roles.runtime,
									roles.standby,
								]),
						),
					]
					const input = {
						provisioningUrl: provisioner.url(),
						provisioningSecret: 'DATABASE_URL',
						appId,
						environment,
						roleScope: SCOPE,
						firstProvisioning: true,
						migrationsDirectory: bundle({ '20261011120000_init.sql': NOTES[0]?.sql ?? '' }),
						runtimePassword: 'reset' as const,
					}
					expect(provisioned(await provisionApplicationDatabase(input)).runtimeRole).toBe(roles.runtime)
					const second = await rotatedProvisioner(roles)
					const silent = { ...input, provisioningUrl: second, firstProvisioning: false, runtimePassword: 'keep' as const }
					const keep = { ...silent, pooledRole: roles.runtime }
					await expect(provisionApplicationDatabase({ ...keep, pooledRole: roles.migration })).rejects.toThrow('is no runtime slot of')
					// The rotation prepares the other slot, and the pooler's write fails: the pooler still holds the first.
					expect(provisioned(await provisionApplicationDatabase(keep))).toMatchObject({ runtimeRole: roles.standby, rotated: true })
					expect(await note(roles.standby)).toBe('fabrika-prepared')
					const unfinished = (logsIn: boolean) => ({
						state: 'refused' as const,
						reason: 'rotation-unfinished' as const,
						roles: [roles.standby],
						unfinished: { prepared: roles.standby, logsIn },
					})
					// The prepared slot disabled: with or without the pooler's word, its login is what is missing.
					await set(`ALTER ROLE ${roles.standby} NOLOGIN`)
					const disabled = await slots()
					expect(await provisionApplicationDatabase(keep)).toEqual(unfinished(false))
					expect(await provisionApplicationDatabase(silent)).toEqual(unfinished(false))
					expect(await slots()).toEqual(disabled)
					// Enabled with another password: only the pooler's word tells that it is not the pooler's slot that changed.
					await set(`ALTER ROLE ${roles.standby} LOGIN PASSWORD 'changed-by-hand-0123456789'`)
					expect(await provisionApplicationDatabase(keep)).toEqual(unfinished(true))
					// The pooler on the prepared slot, cut off before any deploy recorded the move: no credential brings it back,
					// a third one, the one it was prepared for, or the one before it, with which the other slot still logs in.
					await set(`ALTER ROLE ${roles.standby} NOLOGIN`)
					const cutOff = await slots()
					for (const provisioningUrl of [await rotatedProvisioner(roles), second, provisioner.url()]) {
						expect(await provisionApplicationDatabase({ ...keep, provisioningUrl, pooledRole: roles.standby })).toEqual({
							state: 'refused',
							reason: 'login-disabled',
							roles: [roles.standby],
						})
					}
					expect(await slots()).toEqual(cutOff)
					// The pooler moved back by hand while the other slot carries an old record of it: that record retires nothing.
					await set(`ALTER ROLE ${roles.standby} LOGIN PASSWORD '${decodeURIComponent(new URL(postgresRoleUrl(second, roles.standby)).password)}'`)
					await set(`COMMENT ON ROLE ${roles.standby} IS 'fabrika-pooler-since:1'`)
					expect(provisioned(await provisionApplicationDatabase(keep))).toMatchObject({ runtimeRole: roles.standby, rotated: false, retired: null })
					expect((await slots()).map((slot) => Reflect.get(Object(slot), 'login'))).toEqual([true, true])
					// Both slots in the deployer's reach again: the pooler stays on its own, and its record and login are left alone.
					expect(await note(roles.standby)).toBe('fabrika-prepared')
				})

				test('a session of the old slot opened before the move holds its retirement back while it is busy, whenever it started', async () => {
					const appId = scopedApp()
					const roles = environmentDatabaseRoles(appId, SCOPE)
					const input = {
						provisioningUrl: provisioner.url(),
						provisioningSecret: 'DATABASE_URL',
						appId,
						environment,
						roleScope: SCOPE,
						firstProvisioning: true,
						migrationsDirectory: bundle({ '20261011120000_init.sql': NOTES[0]?.sql ?? '' }),
						runtimePassword: 'reset' as const,
					}
					const first = provisioned(await provisionApplicationDatabase(input))
					// An edge's pooled connection, opened with the old config before the pooler moves.
					const early = new SQL({
						url: withCredential(superuserUrl, first.runtime.user, first.runtime.password),
						adapter: 'postgres',
						max: 1,
						prepare: false,
					})
					try {
						await early.unsafe('SELECT 1')
						const second = await rotatedProvisioner(roles)
						provisioned(await provisionApplicationDatabase({ ...input, provisioningUrl: second, firstProvisioning: false, runtimePassword: 'keep' }))
						const retire = { provisioningUrl: second, provisioningSecret: 'DATABASE_URL', appId, roleScope: SCOPE, runtimeRole: roles.standby }
						expect(await retireApplicationStandby({ ...retire, moved: true })).toMatchObject({ state: 'waiting', reason: 'recorded' })
						const later = { ...retire, moved: false, retireAfterMs: 0 }
						// The provisioning role reads the slot's sessions: a superuser, or a member with the slot's privileges, as the
						// ADMIN grant makes it here (on 15 that grant is a membership too).
						const [visible] = await as(
							second,
							(sql) => sql.unsafe('SELECT count(state)::int AS n FROM pg_stat_activity WHERE usename = $1', [roles.runtime]),
						)
						expect(visible).toEqual({ n: 1 })
						// The connection opened before the record keeps serving queries: it holds the retirement back.
						await early.unsafe('SELECT 1')
						expect(await retireApplicationStandby({ ...later, activityWindowMs: 60_000 })).toMatchObject({
							state: 'waiting',
							reason: 'sessions',
							sessions: 1,
						})
						// A query that has run for longer than the window still counts: the session is not idle.
						const running = early.unsafe('SELECT pg_sleep(30)').then(() => 'finished', () => 'cancelled')
						const state = async () => {
							const [row] = await as(superuserUrl, (sql) => sql.unsafe('SELECT state FROM pg_stat_activity WHERE usename = $1', [roles.runtime]))
							return typeof row === 'object' && row !== null ? Reflect.get(row, 'state') : null
						}
						for (let tries = 0; tries < 50 && await state() !== 'active'; tries++) await Bun.sleep(20)
						expect(await state()).toBe('active')
						await Bun.sleep(200)
						expect(await retireApplicationStandby({ ...later, activityWindowMs: 100 })).toMatchObject({ state: 'waiting', reason: 'sessions', sessions: 1 })
						await as(superuserUrl, (sql) => sql.unsafe('SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE usename = $1', [roles.runtime]))
						expect(await running).toBe('cancelled')
						// Idle for longer than the window, it carries no traffic: the slot is retired.
						await Bun.sleep(200)
						expect(await retireApplicationStandby({ ...later, activityWindowMs: 100 })).toEqual({ state: 'retired', role: roles.runtime })
					} finally {
						await early.close()
					}
				})

				test('an idle session of the old slot does not hold its retirement back, and a standby set NOLOGIN by hand loses its password', async () => {
					const appId = scopedApp()
					const roles = environmentDatabaseRoles(appId, SCOPE)
					const input = {
						provisioningUrl: provisioner.url(),
						provisioningSecret: 'DATABASE_URL',
						appId,
						environment,
						roleScope: SCOPE,
						firstProvisioning: true,
						migrationsDirectory: bundle({ '20261011120000_init.sql': NOTES[0]?.sql ?? '' }),
						runtimePassword: 'reset' as const,
					}
					const first = provisioned(await provisionApplicationDatabase(input))
					const pooled = withCredential(superuserUrl, first.runtime.user, first.runtime.password)
					const second = await rotatedProvisioner(roles)
					provisioned(await provisionApplicationDatabase({ ...input, provisioningUrl: second, firstProvisioning: false, runtimePassword: 'keep' }))
					const retire = { provisioningUrl: second, provisioningSecret: 'DATABASE_URL', appId, roleScope: SCOPE, runtimeRole: roles.standby }
					expect(await retireApplicationStandby({ ...retire, moved: true })).toMatchObject({ state: 'waiting', reason: 'recorded' })
					// A pooled connection of the old slot opened after the move and left idle.
					const idle = new SQL({ url: pooled, adapter: 'postgres', max: 1, prepare: false })
					try {
						await idle.unsafe('SELECT 1')
						await Bun.sleep(200)
						const seen = provisioner === superuser || await serverVersion() >= 160000
						// Active within the window, it holds the retirement back where the provisioning role can see it.
						if (seen) {
							expect(await retireApplicationStandby({ ...retire, moved: false, retireAfterMs: 0 })).toMatchObject({
								state: 'waiting',
								reason: 'sessions',
								sessions: 1,
							})
						}
						// Idle for longer than the window, it carries no traffic: the slot is retired, and the session runs on.
						expect(await retireApplicationStandby({ ...retire, moved: false, retireAfterMs: 0, activityWindowMs: 100 })).toEqual({
							state: 'retired',
							role: roles.runtime,
						})
						expect([...await idle.unsafe('SELECT 1 AS one')]).toEqual([{ one: 1 }])
					} finally {
						await idle.close()
					}
					// The cut-off of an offline environment sets a slot NOLOGIN by hand and keeps its password; the next
					// retirement removes the password too, so a later LOGIN alone does not revive it.
					await as(superuserUrl, (sql) => sql.unsafe(`ALTER ROLE ${roles.runtime} PASSWORD 'kept-by-hand-1234567890'`))
					expect(await retireApplicationStandby({ ...retire, moved: false })).toEqual({ state: 'none' })
					expect([
						...await as(
							superuserUrl,
							(sql) => sql.unsafe('SELECT rolcanlogin, rolpassword IS NULL AS none FROM pg_authid WHERE rolname = $1', [roles.runtime]),
						),
					]).toEqual([{ rolcanlogin: false, none: true }])
				})
			})

			test('a role widened outside the platform is refused at the next migrate, before any migration runs', async () => {
				const app = application()
				await app.migrations.migrate(provisioner.url(), NOTES)
				const { runtime } = applicationDatabaseRoles(app.appId)
				await as(superuserUrl, (sql) => sql.unsafe(`GRANT pg_read_server_files TO ${runtime}`))
				await expect(app.migrations.migrate(provisioner.url(), [...NOTES, { name: '20261011130000_tags.sql', sql: 'CREATE TABLE tags (id TEXT)' }]))
					.rejects.toThrow(`the database role ${runtime} is a member of pg_read_server_files`)
				await as(superuserUrl, async (sql) => {
					await sql.unsafe(`REVOKE pg_read_server_files FROM ${runtime}`)
					expect([...await sql.unsafe('SELECT to_regclass($1) AS tags', [`${app.migrations.schema}.tags`])]).toEqual([{ tags: null }])
				})
			})

			test('PUBLIC defaults and grants do not reach the runtime role: the next migrate revokes them', async () => {
				const app = application()
				await app.migrations.migrate(provisioner.url(), NOTES)
				const { schema, migration } = applicationDatabaseRoles(app.appId)
				await as(superuserUrl, async (sql) => {
					await sql.unsafe(`ALTER DEFAULT PRIVILEGES FOR ROLE ${migration} GRANT ALL ON TABLES TO PUBLIC`)
					await sql.unsafe(`ALTER DEFAULT PRIVILEGES FOR ROLE ${migration} IN SCHEMA ${schema} GRANT ALL ON TABLES TO PUBLIC`)
					await sql.unsafe(`GRANT ALL ON ALL TABLES IN SCHEMA ${schema} TO PUBLIC`)
					await sql.unsafe(`GRANT UPDATE (checksum) ON ${schema}.fabrika_migrations TO PUBLIC`)
				})
				const later = [...NOTES, { name: '20261011130000_tags.sql', sql: 'CREATE TABLE tags (id TEXT PRIMARY KEY)' }]
				await app.migrations.migrate(provisioner.url(), later)
				const runtime = applicationRuntimeUrl(provisioner.url(), app.appId)
				expect(await refusal(runtime, `UPDATE ${schema}.fabrika_migrations SET checksum = checksum`)).toContain(
					'permission denied for table fabrika_migrations',
				)
				for (const table of ['notes', 'tags']) {
					expect(await refusal(runtime, `TRUNCATE ${schema}.${table}`)).toContain(`permission denied for table ${table}`)
					expect(
						await refusal(
							runtime,
							`CREATE TRIGGER later BEFORE UPDATE ON ${schema}.${table} FOR EACH ROW EXECUTE FUNCTION suppress_redundant_updates_trigger()`,
						),
					)
						.toContain(`permission denied for table ${table}`)
				}
				expect(await refusal(runtime, `CREATE TABLE ${schema}.extra (id TEXT)`)).toContain(`permission denied for schema ${schema}`)
				const defaults = await as(superuserUrl, (sql) =>
					sql.unsafe(
						`SELECT count(*)::int AS public FROM pg_default_acl, aclexplode(defaclacl) WHERE defaclrole = to_regrole($1) AND grantee = 0`,
						[migration],
					))
				expect([...defaults]).toEqual([{ public: 0 }])
				// CREATE on the schema for PUBLIC reaches the runtime role before any migration could run: refused, not repaired.
				await as(superuserUrl, (sql) => sql.unsafe(`GRANT CREATE ON SCHEMA ${schema} TO PUBLIC`))
				await expect(app.migrations.migrate(provisioner.url(), later)).rejects.toThrow(
					`the database role ${applicationDatabaseRoles(app.appId).runtime} may create objects in ${schema} (allowed: none)`,
				)
				await as(superuserUrl, (sql) => sql.unsafe(`REVOKE CREATE ON SCHEMA ${schema} FROM PUBLIC`))
			})

			test("a grant on another application's objects is refused at the next migrate, naming the object", async () => {
				const app = application()
				await app.migrations.migrate(provisioner.url(), NOTES)
				const { runtime } = applicationDatabaseRoles(app.appId)
				const foreign = other.migrations.schema
				const widen = [`GRANT USAGE ON SCHEMA ${foreign} TO ${runtime}`, `GRANT SELECT, UPDATE ON ${foreign}.notes TO ${runtime}`]
				await as(superuserUrl, async (sql) => {
					for (const statement of widen) await sql.unsafe(statement)
				})
				await expect(app.migrations.migrate(provisioner.url(), NOTES)).rejects.toThrow(
					`the database role ${runtime} holds privileges outside its schema: schema ${foreign} (USAGE), table ${foreign}.notes (SELECT, UPDATE)`,
				)
				await as(superuserUrl, async (sql) => {
					await sql.unsafe(`REVOKE ALL ON ${foreign}.notes FROM ${runtime}`)
					await sql.unsafe(`GRANT UPDATE (title) ON ${foreign}.notes TO ${runtime}`)
				})
				await expect(app.migrations.migrate(provisioner.url(), NOTES)).rejects.toThrow(`column ${foreign}.notes.title (UPDATE)`)
				await as(superuserUrl, async (sql) => {
					await sql.unsafe(`REVOKE ALL ON ${foreign}.notes FROM ${runtime}`)
					await sql.unsafe(`REVOKE ALL ON SCHEMA ${foreign} FROM ${runtime}`)
				})
				expect(await app.migrations.migrate(provisioner.url(), NOTES)).toEqual([])
			})

			test('a SECURITY DEFINER function the roles may call is refused at the next migrate, naming it', async () => {
				const app = application()
				await app.migrations.migrate(provisioner.url(), NOTES)
				const name = `escalate_${hex()}`
				await as(superuserUrl, (sql) => sql.unsafe(`CREATE FUNCTION public.${name}() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'`))
				try {
					await expect(app.migrations.migrate(provisioner.url(), NOTES)).rejects.toThrow(`SECURITY DEFINER function public.${name}()`)
					await as(superuserUrl, (sql) => sql.unsafe(`REVOKE EXECUTE ON FUNCTION public.${name}() FROM PUBLIC`))
					expect(await app.migrations.migrate(provisioner.url(), NOTES)).toEqual([])
				} finally {
					await as(superuserUrl, (sql) => sql.unsafe(`DROP FUNCTION public.${name}()`))
				}
			})

			test('a runtime that holds the migration lock fails the next migrate within its lock timeout', async () => {
				const app = application({ advisoryLockTimeoutMs: 500 })
				await app.migrations.migrate(provisioner.url(), NOTES)
				const holder = new SQL({ url: applicationRuntimeUrl(provisioner.url(), app.appId), adapter: 'postgres', max: 1, prepare: false })
				try {
					await holder.unsafe(`SELECT pg_advisory_lock(${applicationMigrationLockKey(app.appId)})`)
					const started = Date.now()
					await expect(app.migrations.migrate(provisioner.url(), NOTES)).rejects.toThrow(
						`the migration lock of ${app.migrations.schema} was not free within 500 ms`,
					)
					expect(Date.now() - started).toBeLessThan(5_000)
				} finally {
					await holder.close()
				}
			})

			test('a schema that predates the role family is refused, not adopted', async () => {
				const app = application()
				await as(provisioner.url(), (sql) => sql.unsafe(`CREATE SCHEMA ${app.migrations.schema}`))
				await expect(app.migrations.migrate(provisioner.url(), NOTES)).rejects.toThrow(
					`schema ${app.migrations.schema} is owned by ${new URL(provisioner.url()).username}, not by its migration role ${app.migrations.schema}`,
				)
				await as(superuserUrl, (sql) => sql.unsafe(`DROP SCHEMA ${app.migrations.schema}`))
			})
		})
	}

	// A Zerops service whose `db` user was once granted CREATEROLE by hand, now provisioned by the service's superuser.
	test('a family a CREATEROLE role created is taken over by a superuser: the passwords follow the new credential', async () => {
		const previous = createRoleOnly()
		await previous.setUp()
		const appId = `roles-${hex()}`
		const migrations = definePostgresApplicationMigrations({ appId, directory: '/unused' })
		try {
			await migrations.migrate(previous.url(), NOTES)
			const before = applicationRuntimeUrl(previous.url(), appId)
			await as(before, (sql) => sql.unsafe(`INSERT INTO ${migrations.schema}.notes (id, title) VALUES ('n1', 'Kept')`))
			expect(await migrations.migrate(superuserUrl, NOTES)).toEqual([])
			expect(await migrations.migrate(superuserUrl, NOTES)).toEqual([])
			const runtime = applicationRuntimeUrl(superuserUrl, appId)
			expect([...await as(runtime, (sql) => sql.unsafe(`SELECT id, title FROM ${migrations.schema}.notes`))]).toEqual([{ id: 'n1', title: 'Kept' }])
			expect(await refusal(before, 'SELECT 1')).toContain('password authentication failed')
		} finally {
			await dropApplicationDatabase(superuserUrl, appId)
			await previous.tearDown()
		}
	})

	test('a provisioning credential that cannot create roles is refused, and nothing runs as it', async () => {
		const name = `fabrika_plain_${hex()}`
		const password = `pw${hex()}`
		await as(superuserUrl, async (sql) => {
			await sql.unsafe(`CREATE ROLE ${name} LOGIN PASSWORD '${password}'`)
		})
		await changeCreate('grant', name)
		const appId = `roles-${hex()}`
		const migrations = definePostgresApplicationMigrations({ appId, directory: '/unused' })
		try {
			await expect(migrations.migrate(withCredential(superuserUrl, name, password), NOTES)).rejects.toThrow(
				`the provisioning credential connects as ${name}, which is neither a superuser nor holds CREATEROLE`,
			)
			const schemas = await as(superuserUrl, (sql) => sql.unsafe('SELECT nspname FROM pg_namespace WHERE nspname = $1', [migrations.schema]))
			expect([...schemas]).toEqual([])
		} finally {
			await changeCreate('revoke', name)
			await as(superuserUrl, (sql) => sql.unsafe(`DROP ROLE ${name}`))
		}
	})

	test('a provisioning credential without a password is refused before it connects', async () => {
		const migrations = definePostgresApplicationMigrations({ appId: `roles-${hex()}`, directory: '/unused' })
		await expect(migrations.migrate('postgres://postgres@127.0.0.1:1/postgres', NOTES)).rejects.toThrow(
			"the provisioning credential has no password; the application's database roles derive theirs from it",
		)
	})
})

// Two databases of one cluster, as two environments of one application on one Postgres server use them: the roles are
// the cluster's, so each environment's must be its own.
describe.skipIf(!hasPostgres)('environments in two databases of one cluster', () => {
	const databases: string[] = []
	const scoped: { readonly url: string; readonly appId: string; readonly scope: string }[] = []
	const bundles: string[] = []
	const inDatabase = (name: string): string => {
		const parsed = new URL(superuserUrl)
		parsed.pathname = `/${name}`
		return parsed.toString()
	}
	const newDatabase = async (): Promise<string> => {
		const name = `fabrika_envs_${hex()}`
		await as(superuserUrl, (sql) => sql.unsafe(`CREATE DATABASE ${name}`))
		databases.push(name)
		return inDatabase(name)
	}
	const bundle = (): string => {
		const directory = mkdtempSync(join(tmpdir(), 'fabrika-bundle-'))
		bundles.push(directory)
		writeFileSync(join(directory, '20261011120000_init.sql'), NOTES[0]?.sql ?? '')
		return directory
	}
	const provision = async (url: string, appId: string, scope: string, environment: string, first = true) => {
		scoped.push({ url, appId, scope })
		return provisioned(
			await provisionApplicationDatabase({
				provisioningUrl: url,
				provisioningSecret: 'DATABASE_URL',
				appId,
				environment: { installation: 'acme', app: appId, environment },
				roleScope: scope,
				firstProvisioning: first,
				migrationsDirectory: bundle(),
				runtimePassword: first ? 'reset' : 'keep',
			}),
		)
	}

	afterAll(async () => {
		for (const { url, appId, scope } of scoped.reverse()) {
			try {
				await dropApplicationDatabase(url, appId, scope)
			} catch {
				// A role the other database still uses is dropped with that database's turn.
			}
		}
		for (const name of databases) await as(superuserUrl, (sql) => sql.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`))
		for (const directory of bundles) rmSync(directory, { recursive: true, force: true })
	})

	test('two environments get independent roles and passwords; a deploy of one leaves the other logging in', async () => {
		const appId = `envs-${hex()}`
		const stagingUrl = await newDatabase()
		const productionUrl = await newDatabase()
		const staging = await provision(stagingUrl, appId, 'staging', 'staging')
		const production = await provision(productionUrl, appId, 'production', 'production')
		expect(staging.schema).toBe(production.schema)
		expect(staging.runtime.user).not.toBe(production.runtime.user)
		expect(staging.runtime.password).not.toBe(production.runtime.password)
		const login = (runtime: typeof staging.runtime) =>
			as(
				withCredential(inDatabase(runtime.database), runtime.user, runtime.password),
				(sql) => sql.unsafe('SELECT current_user AS who, current_schema() AS schema'),
			)
		// Each runtime role reaches its own database only: CONNECT is PUBLIC's, but its schema and grants are not there.
		expect([...await login(production.runtime)]).toEqual([{ who: production.runtime.user, schema: production.schema }])
		// Staging's next deploys (`reset` and `keep`) change nothing of production's.
		await provision(stagingUrl, appId, 'staging', 'staging')
		expect(await provision(stagingUrl, appId, 'staging', 'staging', false)).toMatchObject({ rotated: false, applied: [] })
		expect([...await login(production.runtime)]).toEqual([{ who: production.runtime.user, schema: production.schema }])
		expect([...await login(staging.runtime)]).toEqual([{ who: staging.runtime.user, schema: staging.schema }])
	})

	test('an environment whose roles another database already uses is refused before either role changes', async () => {
		const appId = `envs-${hex()}`
		const firstUrl = await newDatabase()
		const secondUrl = await newDatabase()
		const first = await provision(firstUrl, appId, 'production', 'production')
		// Another installation with the same name prefix deploys `production` of the same application into another database.
		for (const firstProvisioning of [true, false]) {
			await expect(provision(secondUrl, appId, 'production', 'production', firstProvisioning)).rejects.toThrow(
				`the database roles of this environment are used in another database of the cluster (`,
			)
		}
		const roles = environmentDatabaseRoles(appId, 'production')
		const firstName = new URL(firstUrl).pathname.slice(1)
		await expect(provision(secondUrl, appId, 'production', 'production')).rejects.toThrow(`${roles.migration} in database ${firstName}`)
		// Nothing changed: the first environment's runtime role still logs in, and the second database got no schema.
		expect([...await as(withCredential(firstUrl, first.runtime.user, first.runtime.password), (sql) => sql.unsafe('SELECT 1 AS one'))]).toEqual([{
			one: 1,
		}])
		expect([...await as(secondUrl, (sql) => sql.unsafe('SELECT to_regnamespace($1) AS schema', [first.schema]))]).toEqual([{ schema: null }])
	})
})

describe("reading a bundle's migrations", () => {
	test('reads the sorted *.sql regular files and refuses a link or a directory in their place', () => {
		const directory = mkdtempSync(join(tmpdir(), 'fabrika-bundle-'))
		try {
			writeFileSync(join(directory, '20261011130000_b.sql'), 'SELECT 2')
			writeFileSync(join(directory, '20261011120000_a.sql'), 'SELECT 1')
			writeFileSync(join(directory, 'notes.txt'), 'ignored')
			expect(readApplicationMigrationFiles(directory)).toEqual([
				{ name: '20261011120000_a.sql', sql: 'SELECT 1' },
				{ name: '20261011130000_b.sql', sql: 'SELECT 2' },
			])
			symlinkSync('/etc/hosts', join(directory, '20261011140000_c.sql'))
			expect(() => readApplicationMigrationFiles(directory)).toThrow('bundle migration 20261011140000_c.sql is not a regular file')
			rmSync(join(directory, '20261011140000_c.sql'))
			mkdirSync(join(directory, '20261011140000_d.sql'))
			expect(() => readApplicationMigrationFiles(directory)).toThrow('bundle migration 20261011140000_d.sql is not a regular file')
			rmSync(join(directory, '20261011140000_d.sql'), { recursive: true })
			const linked = `${directory}-link`
			symlinkSync(directory, linked)
			try {
				expect(() => readApplicationMigrationFiles(linked)).toThrow('the bundle migrations path is not a directory')
			} finally {
				rmSync(linked)
			}
		} finally {
			rmSync(directory, { recursive: true, force: true })
		}
	})
})

describe('the environment marker', () => {
	test('renders <installation>/<app>@<environment>, or <app>@<environment>, and refuses anything that would need quoting', () => {
		expect(environmentMarker({ installation: 'acme', app: 'notes', environment: 'production' })).toBe('acme/notes@production')
		expect(environmentMarker({ app: 'notes', environment: 'pr-12' })).toBe('notes@pr-12')
		for (const environment of ["it's", 'a b', '', 'x@y', 'a/b']) {
			expect(() => environmentMarker({ app: 'notes', environment })).toThrow('Invalid environment marker')
		}
	})

	test('the installation is a host name of up to 253 characters; the application and environment stay within 63', () => {
		// Five labels and `.com`: the first label's length sets the total, 253 with 49 characters.
		const host = (length: number): string => [`${'a'.repeat(length - 204)}`, ...Array.from({ length: 4 }, () => 'a'.repeat(49)), 'com'].join('.')
		expect([host(253).length, host(254).length]).toEqual([253, 254])
		expect(environmentMarker({ installation: host(253), app: 'notes', environment: 'production' })).toBe(`${host(253)}/notes@production`)
		expect(() => environmentMarker({ installation: host(254), app: 'notes', environment: 'production' })).toThrow('Invalid environment marker')
		expect(() => environmentMarker({ installation: 'acme', app: 'a'.repeat(64), environment: 'production' })).toThrow('Invalid environment marker')
		expect(() => environmentMarker({ installation: 'acme', app: 'notes', environment: 'a'.repeat(64) })).toThrow('Invalid environment marker')
	})

	test('a runtime credential splits the derived URL, with the default port when the URL names none', () => {
		expect(applicationRuntimeCredential('postgresql://db:s3cret@db.example:6432/main?sslmode=require', 'notes', 'production')).toEqual({
			host: 'db.example',
			port: 6432,
			database: 'main',
			user: environmentDatabaseRoles('notes', 'production').runtime,
			password: new URL(environmentRuntimeUrl('postgresql://db:s3cret@db.example:6432/main', 'notes', 'production')).password,
		})
		expect(applicationRuntimeCredential('postgresql://db:s3cret@db.example/main', 'notes', 'production').port).toBe(5432)
	})
})

describe('the role family names', () => {
	test('the migration role is named like the schema, the runtime role run_<id>, both within 63 bytes', () => {
		expect(applicationDatabaseRoles('my-app')).toEqual({ schema: 'app_my_app', migration: 'app_my_app', runtime: 'run_my_app' })
		expect(applicationDatabaseRoles('a'.repeat(59)).runtime).toHaveLength(63)
	})

	test("an environment's roles: mig_/dml_ with the application id and a hash of the scope, within 63 bytes, distinct per scope", () => {
		const production = environmentDatabaseRoles('my-app', 'production')
		expect(production.schema).toBe('app_my_app')
		expect(production.migration).toMatch(/^mig_my_app_[0-9a-f]{10}$/)
		expect(production.runtime).toBe(`dml_${production.migration.slice('mig_'.length)}`)
		expect(production.standby).toBe(`dm2_${production.migration.slice('mig_'.length)}`)
		expect(environmentDatabaseRoles('my-app', 'production')).toEqual(production)
		const staging = environmentDatabaseRoles('my-app', 'staging')
		expect(staging.schema).toBe(production.schema)
		expect(staging.migration).not.toBe(production.migration)
		expect(staging.runtime).not.toBe(production.runtime)
		const long = environmentDatabaseRoles('a'.repeat(59), 'production')
		expect(long.migration).toHaveLength(63)
		expect(long.runtime).toHaveLength(63)
		// The hash covers the whole id, so two long ids that share the cut part still differ.
		expect(environmentDatabaseRoles(`${'a'.repeat(58)}b`, 'production').migration).not.toBe(long.migration)
		expect(() => environmentDatabaseRoles('my-app', '')).toThrow('Invalid environment role scope')
		const password = (scope: string) => new URL(environmentRuntimeUrl('postgresql://db:s3cret@db:6432/db', 'notes', scope)).password
		expect(password('production')).not.toBe(password('staging'))
	})

	test("Web Crypto names an environment's roles as the runner does, for a Worker that names what a removal leaves", async () => {
		for (const [appId, scope] of [['my-app', 'production'], ['a'.repeat(59), 'acme-stage'], ['notes', 'x'.repeat(255)]] as const) {
			expect(await environmentDatabaseRoleNames(appId, scope)).toEqual(environmentDatabaseRoles(appId, scope))
		}
		await expect(environmentDatabaseRoleNames('notes', '')).rejects.toThrow('Invalid environment role scope')
	})

	test('a role URL keeps the host, the database and the options, with the role and its derived password', () => {
		const provisioning = 'postgresql://db:s3cret@db:6432/db?sslmode=require'
		const runtime = new URL(applicationRuntimeUrl(provisioning, 'notes'))
		expect({ user: runtime.username, host: runtime.host, path: runtime.pathname, search: runtime.search }).toEqual({
			user: 'run_notes',
			host: 'db:6432',
			path: '/db',
			search: '?sslmode=require',
		})
		expect(runtime.password).not.toContain('s3cret')
		expect(applicationRuntimeUrl(provisioning, 'notes')).toBe(runtime.toString())
		expect(new URL(applicationRuntimeUrl('postgresql://db:other@db:6432/db', 'notes')).password).not.toBe(runtime.password)
		expect(new URL(postgresRoleUrl(provisioning, 'app_notes')).password).not.toBe(runtime.password)
	})
})
