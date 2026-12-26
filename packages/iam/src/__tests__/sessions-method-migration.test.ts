// 0058 and 0059 on an installation with data. On SQLite 0059 rebuilds `sessions`, because a CHECK cannot change there,
// and dropping a table cascades into every table that references it: a dependent table the file forgets loses its rows
// without an error. So every such table is found from the schema, not from a list here, and its rows are compared whole.
//
// The SQLite half applies the files one statement at a time, as `wrangler d1 migrations apply` does. The Postgres half
// skips when FABRIKA_TEST_POSTGRES_URL is unset (helpers/postgres.ts).

import type { SqlDatabase } from '@fabrika/platform'
import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { applyMigrations, postgresMigrations } from '../node/migrate'
import { TestSqlDatabase } from './helpers/harness'
import { allMigrations, migrationsBefore, migrationStatements } from './helpers/migrations'
import { createPostgres, hasPostgres, type PostgresFixture, skipReason } from './helpers/postgres'

if (!hasPostgres) {
	console.warn(`sessions-method-migration.test.ts ${skipReason}`)
}

const FIRST = '0058_email_sign_in.sql'
const REBUILD = '0059_sessions_method.sql'
const T = 1_782_896_400

/** Every table whose rows go when a session's do, at any distance, with `sessions` first. */
const DEPENDENT_TABLES = [
	'sessions',
	'auth_codes',
	'oauth_codes',
	'oauth_device_authorizations',
	'oauth_grants',
	'oauth_refresh_tokens',
]

type Row = Record<string, string | number | null>

/** Enough rows of every kind that a lost branch of the copy shows: logins, app sessions, revoked and terminal ones. */
async function seed(db: SqlDatabase): Promise<void> {
	const run = (sql: string, ...values: unknown[]) => db.prepare(sql).bind(...values).run()
	const insert = (table: string, row: Row) =>
		run(`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`, ...Object.values(row))
	await insert('principals', { id: 'p1', type: 'user', external_id: 'sub-1', email: 'eva@example.test', label: 'Eva', activated_at: T, created_at: T })
	await insert('principals', { id: 't1', type: 'service', label: 'Entrance', activated_at: T, created_at: T })
	await insert('terminals', { principal_id: 't1', label: 'Entrance', token_hash: 'terminal', session_ttl: 300, created_at: T })
	for (let n = 0; n < 24; n += 1) {
		const method = n % 3 === 0 ? 'password' : n % 3 === 1 ? 'oidc' : 'local_dev'
		await insert('sessions', {
			id: `login-${n}`,
			token_hash: `h-login-${n}`,
			principal_id: 'p1',
			idp_sub: method === 'password' ? null : 'sub-1',
			email: n % 2 === 0 ? 'eva@example.test' : null,
			authentication_method: method,
			created_at: T + n,
			expires_at: T + 3600 + n,
			revoked_at: n % 5 === 0 ? T + 60 : null,
		})
		await insert('sessions', {
			id: `child-${n}`,
			token_hash: `h-child-${n}`,
			principal_id: 'p1',
			idp_sub: method === 'password' ? null : 'sub-1',
			authentication_method: method,
			created_at: T + n,
			expires_at: T + 3600 + n,
			app: 'notes',
			parent_session_id: `login-${n}`,
		})
		await insert('auth_codes', {
			id: `code-${n}`,
			code_hash: `h-code-${n}`,
			app: 'notes',
			parent_session_id: `login-${n}`,
			return_url: `https://notes.example.test/${n}`,
			expires_at: T + 120,
			consumed_at: n % 2 === 0 ? T + 1 : null,
			created_at: T,
		})
	}
	await insert('sessions', {
		id: 'at-terminal',
		token_hash: 'h-at-terminal',
		principal_id: 'p1',
		authentication_method: 'terminal_assertion',
		created_at: T,
		expires_at: T + 300,
		terminal_id: 't1',
		asserted_by: 'notes',
		terminal_generation: 3,
	})
	for (let n = 0; n < 6; n += 1) {
		const agent = n % 2 === 0
		await insert('oauth_grants', {
			id: `grant-${n}`,
			principal_id: 'p1',
			session_id: `login-${n}`,
			client_id: agent ? 'agent-cli' : 'https://client.example.test',
			app: 'notes',
			resource: 'https://notes.example.test/mcp',
			scopes: '["read"]',
			created_at: T,
			expires_at: T + 3600,
			revoked_at: n === 5 ? T + 9 : null,
			resources: agent ? '["https://notes.example.test/mcp"]' : null,
			agent_label: agent ? 'Desk' : null,
			passkey_confirmed_at: agent ? T + 2 : null,
			passkey_credential_id: agent ? 'credential-1' : null,
			named_actions: null,
			withheld_actions: null,
		})
		await insert('oauth_codes', {
			token_hash: `h-oauth-${n}`,
			grant_id: `grant-${n}`,
			redirect_uri: 'http://127.0.0.1/callback',
			challenge: 'challenge',
			expires_at: T + 60,
			used_at: agent ? T + 5 : null,
		})
		await insert('oauth_refresh_tokens', { token_hash: `h-refresh-${n}`, grant_id: `grant-${n}`, expires_at: T + 3600, used_at: agent ? null : T + 8 })
		await insert('oauth_device_authorizations', {
			device_code_hash: `h-device-${n}`,
			user_code_hash: `h-user-${n}`,
			client_id: 'agent-cli',
			app: 'notes',
			resources: '["https://notes.example.test/mcp"]',
			scopes: '["read"]',
			interval_seconds: 5,
			next_poll_at: T + 5,
			created_at: T,
			expires_at: T + 300,
			status: agent ? 'approved' : 'pending',
			principal_id: agent ? 'p1' : null,
			session_id: agent ? `login-${n}` : null,
			grant_expires_at: agent ? T + 3600 : null,
			grant_id: agent ? `grant-${n}` : null,
			agent_label: agent ? 'Desk' : null,
			passkey_confirmed_at: agent ? T + 2 : null,
			passkey_credential_id: agent ? 'credential-1' : null,
			named_actions: null,
			withheld_actions: null,
			requested_lifetime_seconds: agent ? 3600 : null,
		})
	}
}

async function rowsOf(db: SqlDatabase): Promise<Record<string, Row[]>> {
	const out: Record<string, Row[]> = {}
	for (const table of DEPENDENT_TABLES) {
		const { results } = await db.prepare(`SELECT * FROM ${table}`).all<Row>()
		// Each table's rows by its first column, which is its key.
		out[table] = results.sort((a, b) => (JSON.stringify(Object.values(a)) < JSON.stringify(Object.values(b)) ? -1 : 1))
	}
	return out
}

/** What the upgrade must leave: the same rows, `sessions` with its new columns empty. */
function upgraded(before: Record<string, Row[]>): Record<string, Row[]> {
	const sessions = before['sessions'] ?? []
	return { ...before, sessions: sessions.map((row) => ({ ...row, last_used_at: null, client_label: null, client_country: null, ephemeral: 0 })) }
}

/**
 * A release before 0058 still inserts with its own column list while the new schema is already there, and after a
 * rollback. Its statement, spelled as that release ships it.
 */
const OLDER_RELEASE_INSERT =
	`INSERT INTO sessions (id, token_hash, principal_id, idp_sub, email, authentication_method, expires_at, created_at, app, parent_session_id,
		terminal_id, asserted_by, terminal_generation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`

async function acceptsAnOlderRelease(db: SqlDatabase): Promise<void> {
	await db.prepare(OLDER_RELEASE_INSERT)
		.bind('older', 'h-older', 'p1', null, null, 'password', T + 60, T, null, null, null, null, null)
		.run()
	expect(await db.prepare("SELECT last_used_at, client_label, client_country, ephemeral FROM sessions WHERE id = 'older'").first<Row>())
		.toEqual({ last_used_at: null, client_label: null, client_country: null, ephemeral: 0 })
}

/** The shapes the CHECKs keep, now that they name no method: refused and admitted alike on both engines. */
async function checksShapes(db: SqlDatabase): Promise<void> {
	const insert = async (id: string, method: string, subject: string | null, terminal: string | null) => {
		await db.prepare(
			`INSERT INTO sessions (id, token_hash, principal_id, idp_sub, authentication_method, created_at, expires_at, terminal_id, asserted_by)
			VALUES (?, ?, 'p1', ?, ?, ?, ?, ?, ?)`,
		)
			.bind(id, id, subject, method, T, T + 60, terminal, terminal === null ? null : 'notes')
			.run()
	}
	const refused: [string, string, string | null, string | null][] = [
		['oidc-without-subject', 'oidc', null, null],
		['password-with-subject', 'password', 'sub-1', null],
		['later-with-subject', 'later_method', 'sub-1', null],
		['terminal-without-terminal', 'terminal_assertion', null, null],
		['password-at-terminal', 'password', null, 't1'],
	]
	for (const [id, method, subject, terminal] of refused) {
		const outcome = await insert(id, method, subject, terminal).then(() => 'admitted', () => 'refused')
		expect(`${id}: ${outcome}`).toBe(`${id}: refused`)
	}
	await insert('later', 'later_method', null, null)
}

const foreignKeys = (db: Database, table: string) => db.query<{ table: string; on_delete: string }, []>(`PRAGMA foreign_key_list(${table})`).all()

const tablesOf = (db: Database) =>
	db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((row) => row.name)

/** Everything that references `sessions`, directly or through another such table. */
function dependentsOf(db: Database): string[] {
	const found = new Set(['sessions'])
	for (let size = 0; size !== found.size;) {
		size = found.size
		for (const table of tablesOf(db)) {
			if (foreignKeys(db, table).some((key) => found.has(key.table))) found.add(table)
		}
	}
	return ['sessions', ...[...found].filter((table) => table !== 'sessions').sort()]
}

const schemaObjects = (db: Database) =>
	db.query<{ type: string; name: string; tbl_name: string; sql: string | null }, []>(
		"SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type <> 'table' AND sql IS NOT NULL ORDER BY name",
	).all().filter((object) => DEPENDENT_TABLES.includes(object.tbl_name))

/** What a table enforces by an index, whichever wrote it: a UNIQUE or a PRIMARY KEY of the table has no `sql` of its own. */
const indexedColumns = (db: Database, table: string) =>
	db.query<{ name: string; unique: number; origin: string; partial: number }, []>(`PRAGMA index_list(${table})`).all()
		.map(({ name, unique, origin, partial }) => {
			const columns = db.query<{ name: string | null }, []>(`PRAGMA index_info(${name})`).all().map((column) => column.name)
			return `${origin} ${unique === 1 ? 'unique ' : ''}${partial === 1 ? 'partial ' : ''}(${columns.join(', ')})`
		}).sort()

/** The columns of a table. SQLite admits a NULL primary key unless the column says otherwise, which the rebuilt tables say. */
const columnsOf = (db: Database, table: string) =>
	db.query<{ name: string; type: string; required: number; dflt_value: string | null; pk: number }, []>(
		`SELECT name, type, max("notnull", pk) AS required, dflt_value, pk FROM pragma_table_info('${table}')`,
	).all()

describe('0059 on an existing SQLite installation', () => {
	async function existing(): Promise<{ sqlite: Database; db: SqlDatabase }> {
		const sqlite = new Database(':memory:')
		sqlite.exec('PRAGMA foreign_keys = ON')
		sqlite.exec(migrationsBefore(FIRST))
		const db = new TestSqlDatabase(sqlite)
		await seed(db)
		return { sqlite, db }
	}

	const apply = (sqlite: Database, file: string) => {
		for (const statement of migrationStatements(file)) sqlite.run(statement)
	}

	test('the rebuild knows every table a dropped session takes with it', async () => {
		const { sqlite } = await existing()
		expect(dependentsOf(sqlite)).toEqual(DEPENDENT_TABLES)
		// 0058 adds none: a table between the two files would have to be kept aside too.
		apply(sqlite, FIRST)
		expect(dependentsOf(sqlite)).toEqual(DEPENDENT_TABLES)
	})

	test('keeps every row, index and reference', async () => {
		const { sqlite, db } = await existing()
		const before = await rowsOf(db)
		for (const table of DEPENDENT_TABLES) expect(before[table]?.length ?? 0).toBeGreaterThan(5)
		const indexes = schemaObjects(sqlite)
		const references = DEPENDENT_TABLES.map((table) => foreignKeys(sqlite, table))
		const enforced = DEPENDENT_TABLES.map((table) => indexedColumns(sqlite, table))
		expect(enforced[0]).toContain('u unique (token_hash)')
		const columns = DEPENDENT_TABLES.map((table) => columnsOf(sqlite, table))

		apply(sqlite, FIRST)
		apply(sqlite, REBUILD)

		expect(await rowsOf(db)).toEqual(upgraded(before))
		expect(schemaObjects(sqlite)).toEqual(indexes)
		expect(DEPENDENT_TABLES.map((table) => indexedColumns(sqlite, table))).toEqual(enforced)
		// The rebuilt table only adds to its columns; a dependent one is the same.
		for (const [index, table] of DEPENDENT_TABLES.entries()) {
			const known = new Set(columns[index]?.map((column) => column.name))
			const kept = columnsOf(sqlite, table)
			expect(kept.filter((column) => known.has(column.name))).toEqual(columns[index] ?? [])
			if (table !== 'sessions') expect(kept).toHaveLength(known.size)
		}
		expect(DEPENDENT_TABLES.map((table) => foreignKeys(sqlite, table))).toEqual(references)
		expect(sqlite.query('PRAGMA foreign_key_check').all()).toEqual([])
		expect(sqlite.query("SELECT name FROM sqlite_master WHERE name LIKE '%_kept' OR name LIKE '%_rebuilt'").all()).toEqual([])
		await acceptsAnOlderRelease(db)
	})

	test('refuses a session that does not fit its method, and lists no methods', async () => {
		const { sqlite, db } = await existing()
		apply(sqlite, FIRST)
		apply(sqlite, REBUILD)
		await checksShapes(db)
	})
})

/** The two sets, migrated from nothing: the same columns and the same refusals. */
async function comparesShapes({ db, schema }: PostgresFixture): Promise<void> {
	const sqlite = new Database(':memory:')
	sqlite.exec('PRAGMA foreign_keys = ON')
	sqlite.exec(allMigrations())
	const written = new Set(['sessions', 'email_sign_in_attempts'])
	for (const table of [...written, 'principals', 'membership_invitations']) {
		const { results } = await db.prepare(`SELECT column_name AS name, is_nullable FROM information_schema.columns
			WHERE table_schema = ? AND table_name = ? ORDER BY column_name`).bind(schema, table).all<{ name: string; is_nullable: string }>()
		const columns = sqlite.query<{ name: string; notnull: number; pk: number }, []>(`PRAGMA table_info(${table})`).all()
			// SQLite admits a NULL primary key unless the column says otherwise; the tables from before this change do not.
			.map((column) => ({ name: column.name, is_nullable: column.notnull === 1 || (column.pk === 1 && !written.has(table)) ? 'NO' : 'YES' }))
		expect(results).toEqual(columns.sort((a, b) => (a.name < b.name ? -1 : 1)))
	}

	const attempt = { id: 'a', email_hash: 'e', token_hash: 't', browser_hash: 'b', created_at: T, expires_at: T + 900 }
	const refused: Row[] = [
		// SQLite admits a NULL primary key unless the column says otherwise.
		{ ...attempt, id: null },
		{ ...attempt, consumed_at: T },
		{ ...attempt, consumed_by: 'link' },
		{ ...attempt, consumed_at: T, consumed_by: 'guess' },
		{ ...attempt, ephemeral: 2 },
		{ ...attempt, principal_id: 'nobody' },
	]
	for (const engine of [db, new TestSqlDatabase(sqlite)]) {
		const insert = async (row: Row) => {
			await engine.prepare(`INSERT INTO email_sign_in_attempts (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`)
				.bind(...Object.values(row)).run()
		}
		for (const row of refused) expect(await insert(row).then(() => row, () => 'refused')).toBe('refused')
		await insert(attempt)
		// One token names one attempt.
		expect(await insert({ ...attempt, id: 'another' }).then(() => 'admitted', () => 'refused')).toBe('refused')
	}
}

describe.skipIf(!hasPostgres)('0059 on an existing Postgres installation', () => {
	let fixture: PostgresFixture | null = null
	const database = () => {
		if (fixture === null) throw new Error('postgres')
		return fixture.db
	}

	beforeAll(async () => {
		if (hasPostgres) fixture = await createPostgres('iam_session_method', { before: FIRST })
	})

	afterAll(async () => {
		await fixture?.close()
	})

	test('keeps every row, admits an older release and checks the same shapes', async () => {
		const db = database()
		await seed(db)
		const before = await rowsOf(db)
		// Up to this one: what a later migration does to these tables is that migration's to test.
		expect(await applyMigrations(db, postgresMigrations().filter(({ name }) => name <= REBUILD))).toEqual([FIRST, REBUILD])
		expect(await rowsOf(db)).toEqual(upgraded(before))
		await acceptsAnOlderRelease(db)
		await checksShapes(db)
	})

	test('both sets leave the same columns, and the same guards on an attempt', async () => {
		const migrated = await createPostgres('iam_session_shapes')
		try {
			await comparesShapes(migrated)
		} finally {
			await migrated.close()
		}
	})
})
