// `fabrika db` for an application on Cloudflare, whose `fabrika.config.ts` is `@fabrika/provider-cloudflare`'s: its
// data layer is SQLite in its Durable Object (ADR-0065), so no command needs a database URL, unless its config chooses
// Postgres through Hyperdrive.

import { generateSqliteSchema } from '@fabrika/db/codegen-sqlite'
import { SQLITE_FRAMEWORK_MIGRATIONS } from '@fabrika/db/migrations-sqlite'
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runDbCommand } from '../db'

const CLOUDFLARE_CONFIG =
	"import { defineApp } from '@fabrika/provider-cloudflare'\n\nexport default defineApp({ id: 'notes', resources: () => [] })\n"
const ZEROPS_CONFIG =
	"import { defineApp } from '@fabrika/provider-zerops'\n\nexport default defineApp({ id: 'notes', target: { platform: 'zerops' } })\n"
const SCHEMA = 'src/db/schema.generated.ts'

const roots: string[] = []
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true })
})

const appRoot = (config: string): string => {
	const root = mkdtempSync(join(tmpdir(), 'fabrika-db-cloudflare-'))
	roots.push(root)
	writeFileSync(join(root, 'fabrika.config.ts'), config)
	return root
}

const run = async (root: string, command: string, argv: readonly string[] = [], source: Record<string, string | undefined> = {}): Promise<string> => {
	const output: string[] = []
	await runDbCommand(command, argv, { cwd: root, source, now: () => new Date('2026-10-22T12:00:00.000Z'), write: (line) => output.push(line) })
	return output.join('')
}

const failure = async (work: Promise<unknown>): Promise<string> => {
	try {
		await work
	} catch (error) {
		return error instanceof Error ? error.message : String(error)
	}
	throw new Error('the command did not fail')
}

const writeMigration = (root: string, name: string, sql: string): void => {
	mkdirSync(join(root, 'db', 'migrations'), { recursive: true })
	writeFileSync(join(root, 'db', 'migrations', name), sql)
}

const NOTES = 'create table notes (id text primary key, title text not null, pinned integer not null) strict;\n'

describe('fabrika db on Cloudflare', () => {
	test('codegen writes the schema module of the SQLite migrations with no database URL, and --verify fails once it is stale', async () => {
		const root = appRoot(CLOUDFLARE_CONFIG)
		writeMigration(root, '20261022120000_notes.sql', NOTES)
		expect(await run(root, 'codegen')).toBe(`${SCHEMA}\n`)
		const written = readFileSync(join(root, SCHEMA), 'utf8')
		expect(written).toBe(
			(await generateSqliteSchema([
				{ bundle: 'fabrika', migrations: SQLITE_FRAMEWORK_MIGRATIONS },
				{ bundle: 'app', migrations: [{ name: '20261022120000_notes.sql', sql: NOTES }] },
			])).source,
		)
		expect(written).toContain('export interface NotesTable {\n\tid: string\n\ttitle: string\n\tpinned: number\n}')
		expect(written).not.toContain('fabrika_')
		expect(await run(root, 'codegen', ['--verify'])).toBe(`${SCHEMA} is current\n`)
		writeMigration(root, '20261022120100_tags.sql', 'create table tags (id text primary key) strict;\n')
		expect(await failure(run(root, 'codegen', ['--verify']))).toBe(`${SCHEMA} is stale; run fabrika db codegen and commit the result`)
	})

	test('codegen names each generated column it leaves out, on --verify too', async () => {
		const root = appRoot(CLOUDFLARE_CONFIG)
		writeMigration(
			root,
			'20261022120000_notes.sql',
			"create table notes (id text primary key not null, meta json generated always as (json_object('id', id)));\n",
		)
		const named = 'notes.meta (json, generated) is left out: the data layer does not read it; ctx.sql does\n'
		expect(await run(root, 'codegen')).toBe(`${named}${SCHEMA}\n`)
		expect(readFileSync(join(root, SCHEMA), 'utf8')).toContain(
			'\t// meta (json, generated) is left out: the data layer does not read it; ctx.sql does\n',
		)
		expect(await run(root, 'codegen', ['--verify'])).toBe(`${named}${SCHEMA} is current\n`)
	})

	test('migrate refuses: the Durable Object migrates its own database when it boots', async () => {
		const root = appRoot(CLOUDFLARE_CONFIG)
		writeMigration(root, '20261022120000_notes.sql', NOTES)
		expect(await failure(run(root, 'migrate'))).toBe(
			'db migrate: an application on Cloudflare migrates its own SQLite database when its Durable Object boots (ADR-0065); there is nothing to run',
		)
	})

	test('--config names a config of another name, whose provider decides the dialect, as `fabrika app build` takes it', async () => {
		const root = appRoot(ZEROPS_CONFIG)
		writeFileSync(join(root, 'cloudflare.config.ts'), CLOUDFLARE_CONFIG)
		writeMigration(root, '20261022120000_notes.sql', NOTES)
		expect(await run(root, 'codegen', ['--config=cloudflare.config.ts'])).toBe(`${SCHEMA}\n`)
		expect(await run(root, 'codegen', ['--verify', '--config=cloudflare.config.ts'])).toBe(`${SCHEMA} is current\n`)
		// Without it, `fabrika.config.ts` is read: here a Zerops application, on Postgres.
		expect(await failure(run(root, 'codegen', ['--verify']))).toBe('FABRIKA_APP_ID is required')
		expect(await failure(run(root, 'codegen', ['--config=a.ts', '--config=b.ts']))).toStartWith('db: --config names one config file')
	})

	test('an application on Postgres through Hyperdrive is a Postgres application, as on Zerops', async () => {
		const root = appRoot(
			"import { defineApp } from '@fabrika/provider-cloudflare'\n\nexport default defineApp({ id: 'notes', database: { kind: 'postgres', provisioningSecret: 'NOTES_DB' } })\n",
		)
		writeMigration(root, '20261022120000_notes.sql', NOTES)
		expect(await failure(run(root, 'migrate'))).toBe('FABRIKA_APP_ID is required')
		expect(await failure(run(root, 'codegen'))).toBe('FABRIKA_APP_ID is required')
		expect(await failure(run(root, 'migrate', [], { FABRIKA_APP_ID: 'notes' }))).toBe('FABRIKA_APP_DATABASE_URL is required')
	})

	test("migrate refuses an environment's database: the deploy migrates it, with roles and a marker of its own", async () => {
		const root = appRoot(
			"import { defineApp } from '@fabrika/provider-cloudflare'\n\nexport default defineApp({ id: 'notes', database: { kind: 'postgres', provisioningSecret: 'NOTES_DB' } })\n",
		)
		writeMigration(root, '20261022120000_notes.sql', NOTES)
		const url = 'postgres://owner:s3cret-password-value@db.example.com:5432/notes?sslmode=require'
		const refused = await failure(run(root, 'migrate', [], { FABRIKA_APP_ID: 'notes', FABRIKA_APP_DATABASE_URL: url }))
		expect(refused).toStartWith('db migrate: this application runs on Postgres through Hyperdrive on Cloudflare')
		expect(refused).toContain('DROP SCHEMA app_<id> CASCADE')
		expect(refused).not.toContain('s3cret')
		expect(refused).not.toContain('db.example.com')
		expect(await failure(run(root, 'migrate', [], { FABRIKA_APP_ID: 'notes', FABRIKA_APP_DATABASE_URL: 'not a url' }))).toBe(
			'db migrate: FABRIKA_APP_DATABASE_URL is not a connection URL',
		)
		// A loopback database passes the check and reaches the connection: here nothing listens on the port.
		for (const host of ['localhost', '127.0.0.1', '[::1]']) {
			const local = await failure(run(root, 'migrate', [], { FABRIKA_APP_ID: 'notes', FABRIKA_APP_DATABASE_URL: `postgres://p:p@${host}:1/notes` }))
			expect(local).not.toStartWith('db migrate: this application')
		}
	})

	test('a Zerops application may migrate any database it is given', async () => {
		const root = appRoot(ZEROPS_CONFIG)
		writeMigration(root, '20261022120000_notes.sql', NOTES)
		const answer = await failure(run(root, 'migrate', [], { FABRIKA_APP_ID: 'notes', FABRIKA_APP_DATABASE_URL: 'postgres://p:p@db.invalid:1/notes' }))
		expect(answer).not.toStartWith('db migrate: this application')
	})

	test('a database the static read cannot settle is refused, before any database is touched', async () => {
		const root = appRoot(
			"import { defineApp } from '@fabrika/provider-cloudflare'\n\nexport default defineApp({ id: 'notes', database: { kind: 'postgres', provisioningSecret: process.env.DB } })\n",
		)
		expect(await failure(run(root, 'migrate'))).toStartWith('db: fabrika.config.ts: ')
		expect(await failure(run(root, 'codegen'))).toStartWith('db: fabrika.config.ts: ')
	})

	test('a Zerops application still needs the Postgres environment for migrate and codegen', async () => {
		const root = appRoot(ZEROPS_CONFIG)
		expect(await failure(run(root, 'migrate'))).toBe('FABRIKA_APP_ID is required')
		expect(await failure(run(root, 'codegen'))).toBe('FABRIKA_APP_ID is required')
	})
})
