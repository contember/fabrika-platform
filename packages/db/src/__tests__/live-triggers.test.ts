// The live triggers in place (ADR-0106): put there by the step after the migrations on Postgres and by the migrating
// boot on SQLite, never by a migration. What they tell, and whom, is `live-topics.test.ts`.

import type { SqlDatabase, SqlStatement } from '@fabrika/platform'
import {
	applicationRuntimeUrl,
	definePostgresApplicationMigrations,
	dropApplicationDatabase,
	installLiveTriggers,
	PostgresDatabase,
	PostgresMigrationError,
} from '@fabrika/platform-node'
import { SQL } from 'bun'
import { afterAll, afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { z } from 'zod/v4'
import { generateSchema } from '../codegen'
import { applicationSchema } from '../database'
import { liveStanding, postgresLiveTriggers, sqliteLiveTriggers } from '../live-triggers'
import { FRAMEWORK_MIGRATION_BUNDLE, FRAMEWORK_MIGRATIONS } from '../migrations'
import { SQLITE_FRAMEWORK_MIGRATIONS } from '../migrations-sqlite'
import { readTables } from '../policy'
import { bunSqliteStorage } from '../sqlite-bun'
import { planSqliteMigrations, SqliteMigrationError } from '../sqlite-migrate'
import { contractLiveTables, tablePolicies } from '../tables'

const url = process.env['FABRIKA_TEST_POSTGRES_URL']
if (url === undefined) console.info('live-triggers.test.ts: the Postgres half is skipped; set FABRIKA_TEST_POSTGRES_URL to run it')

// A test here is several deploys of a database of its own.
setDefaultTimeout(30_000)

const vocabulary = {
	dimensions: { shelf: {} },
	actions: { 'books.read': 'Read', 'books.write': 'Write', 'price.read': 'See the price' },
}
const actions = { read: ['books.read', 'price.read'], insert: 'books.write', update: 'books.write', delete: 'books.write' }

/** What the contract tells of the two tables, `books` with these columns. */
function liveOf(books: readonly string[] = BOOKS, policy: Record<string, unknown> = {}) {
	const columns = {
		shelves: { columns: ['id', 'name'], foreignKeys: [] },
		books: { columns: books, foreignKeys: [{ columns: ['shelf_id'], table: 'shelves', references: ['id'] }] },
	}
	const policies = {
		shelves: { scope: { dimension: 'shelf' }, actions },
		books: { scope: { child: 'shelves' }, actions, columns: books.includes('price') ? { price: { read: 'price.read' } } : {}, ...policy },
	}
	return contractLiveTables({ tables: tablePolicies(readTables(columns, policies, vocabulary)) })
}

const BOOKS = ['id', 'shelf_id', 'title', 'note', 'details', 'price']
/** Without `note`: what the contract says once a migration dropped the column. */
const SHORTER = BOOKS.filter((name) => name !== 'note')

const initial = (json: string) => ({
	name: '20260101000000_init.sql',
	sql: `create table shelves (id text primary key, name text not null);
create table books (id text primary key, shelf_id text not null references shelves (id), title text not null, note text, details ${json}, price integer);`,
})
const dropped = { name: '20260102000000_note.sql', sql: "alter table books drop column note;\nupdate books set title = title || '!';" }

/** The topics of one stream and whom they reach, without the digest a stream's name may end in. */
const bare = (topics: readonly string[]): string[] => topics.map((topic) => topic.replace(/:[0-9a-f]{12}/, ':price')).sort()

const names = z.array(z.object({ topic: z.string() }))
/** What a statement told, beside what a deploy leaves of itself. */
const WRITTEN = "topic not like '!%' and topic <> '-*'"

describe.skipIf(url === undefined)('on Postgres', () => {
	let appId = ''
	let schema = ''
	let owner: SQL
	const opened: string[] = []

	beforeEach(() => {
		appId = `live${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`
		schema = applicationSchema(appId)
		opened.push(appId)
		owner = new SQL({ url: url ?? '', adapter: 'postgres', max: 1 })
	})
	afterEach(() => owner.close())
	afterAll(async () => {
		for (const id of opened) await dropApplicationDatabase(url ?? '', id)
	})

	type Files = readonly { readonly name: string; readonly sql: string }[]

	const migrationsOf = (live: ReturnType<typeof liveOf> | null, log?: (line: string) => void, framework = FRAMEWORK_MIGRATIONS) =>
		definePostgresApplicationMigrations({
			appId,
			directory: '/unused',
			framework: { bundle: FRAMEWORK_MIGRATION_BUNDLE, migrations: framework },
			...(live === null ? {} : { liveTriggers: { functions: postgresLiveTriggers(schema, live), ...(log === undefined ? {} : { log }) } }),
		})

	/** Migrates as `fabrika db migrate` does and answers the step's lines; `null` for a caller with no contract at hand. */
	const deploy = async (files: Files, live: ReturnType<typeof liveOf> | null): Promise<string[]> => {
		const lines: string[] = []
		await migrationsOf(live, (line) => lines.push(line)).migrate(url ?? '', files)
		return lines
	}

	/** Every object under the reserved name, with the transaction that wrote it: any DDL on one shows. */
	const objects = async (): Promise<string[]> => {
		const rows = z.array(z.object({ object: z.string() })).parse(
			await owner.unsafe(`select 'function ' || proname || ' ' || oid || ' ' || md5(prosrc) as object from pg_proc
	where pronamespace = '${schema}'::regnamespace and proname like 'fabrika\\_live\\_%'
	-- Not what writes the function's row: every deploy grants the runtime role again.
union all select 'trigger ' || c.relname || ' ' || t.tgname || ' ' || t.oid || ' ' || t.xmin from pg_trigger t join pg_class c on c.oid = t.tgrelid
	where c.relnamespace = '${schema}'::regnamespace and t.tgname like 'fabrika\\_live\\_%' order by 1`),
		)
		return rows.map((row) => row.object)
	}
	const kinds = async (): Promise<string[]> => (await objects()).map((object) => object.replace(/ \d+ \w+$/, ''))

	const EVERY = [
		'function fabrika_live_books',
		'function fabrika_live_shelves',
		...['books', 'shelves'].flatMap((table) => ['delete', 'insert', 'update'].map((event) => `trigger ${table} fabrika_live_${event}`)),
	]

	/** Runs `statements` in one transaction as the application's runtime role and answers what it told. */
	const told = async (...statements: string[]): Promise<string[]> => {
		const app = new SQL({ url: applicationRuntimeUrl(url ?? '', appId), adapter: 'postgres', max: 1, connection: { search_path: schema } })
		try {
			return await app.begin(async (tx) => {
				for (const statement of statements) await tx.unsafe(statement)
				return bare(names.parse(await tx.unsafe('select topic from fabrika_live_changes where tx = pg_current_xact_id()')).map((row) => row.topic))
			})
		} finally {
			await app.close()
		}
	}

	test('a deploy puts them in place, the runtime role writes through them, and the next deploy runs no DDL', async () => {
		const files = [initial('jsonb')]
		expect(await deploy(files, liveOf())).toEqual(['live triggers brought to the contract: shelves, books'])
		expect(await kinds()).toEqual(EVERY)
		expect(await told("insert into shelves values ('a', 'A')")).toEqual(['shelves@*', 'shelves@shelf/a'])
		expect(await told("insert into books values ('1', 'a', 'One', null, '{\"pages\": 1}', 5)")).toEqual(['books@*', 'books@shelf/a'])

		const before = await objects()
		expect(await deploy(files, liveOf())).toEqual([])
		expect(await objects()).toEqual(before)
	})

	test('they tell of a statement what it changed: a column of its own action, a json value, an upsert, a move', async () => {
		await deploy([initial('json')], liveOf())
		await told("insert into shelves values ('a', 'A'), ('b/~', 'B')", "insert into books values ('1', 'a', 'One', null, '{\"pages\": 1}', 5)")
		expect(await told('update books set title = title, details = \'{"pages": 1}\'')).toEqual([])
		expect(await told('update books set price = 6')).toEqual(['books:price@*', 'books:price@shelf/a'])
		expect(await told('update books set details = \'{"pages": 2}\'')).toEqual(['books@*', 'books@shelf/a'])
		const upsert = "insert into books (id, shelf_id, title) values ('1', 'a', 'Two') on conflict (id) do update set title = excluded.title"
		expect(await told(upsert)).toEqual(['books@*', 'books@shelf/a'])
		expect(await told(upsert)).toEqual([])
		expect(await told("update books set shelf_id = 'b/~'")).toEqual(['books@*', 'books@shelf/a', 'books@shelf/b~1~0'])
		expect(await told('delete from books', 'delete from books')).toEqual(['books@*', 'books@shelf/b~1~0'])
	})

	test('a move by a column that a stream does not carry is told in it only where the row leaves the topic or comes to it', async () => {
		const hidden = liveOf(BOOKS, {
			columns: { shelf_id: { read: 'price.read' }, price: { read: 'price.read' } },
			live: { published: { columns: ['title'] } },
		})
		await deploy([initial('jsonb')], hidden)
		await told("insert into shelves values ('a', 'A'), ('b', 'B')", "insert into books values ('1', 'a', 'One'), ('2', 'b', 'Two')")
		const nodes = ['books.published@shelf/a', 'books.published@shelf/b', 'books:price@*', 'books:price@shelf/b', 'books@shelf/a', 'books@shelf/b']
		// Not to the whole table: those who see every book do not see where this one went.
		expect((await told("update books set shelf_id = 'b' where id = '1'")).filter((topic) => !topic.startsWith('books:price')))
			.toEqual(nodes.filter((topic) => !topic.startsWith('books:price')))
		expect(await told("update books set shelf_id = 'a', title = 'New' where id = '1'")).toEqual(
			expect.arrayContaining(['books@*', 'books.published@*']),
		)
		// Two that change places look the same to whoever is shown the titles alone.
		await told("update books set title = 'Same', note = null, details = null")
		const swapped = await told("update books set shelf_id = case shelf_id when 'a' then 'b' else 'a' end")
		expect(swapped).not.toContain('books@*')
		expect(swapped.filter((topic) => topic.startsWith('books.published'))).toEqual([])
		expect(swapped).toEqual(expect.arrayContaining(['books@shelf/a', 'books@shelf/b']))
	})

	test('a row that shares its key with one elsewhere is told of for its own changes alone', async () => {
		const files = [{
			...initial('jsonb'),
			sql: initial('jsonb').sql.replace('id text primary key, shelf_id text', 'id text, shelf_id text').replace(
				'price integer)',
				'price integer, primary key (id, shelf_id))',
			),
		}]
		await deploy(files, liveOf())
		await told("insert into shelves values ('a', 'A'), ('b', 'B')", "insert into books values ('1', 'a', 'One'), ('1', 'b', 'Two')")
		expect(await told('update books set title = title')).toEqual([])
		expect(await told("update books set title = title || case shelf_id when 'a' then '!' else '' end")).toEqual(['books@*', 'books@shelf/a'])
		expect(await told("update books set shelf_id = 'c' where false")).toEqual([])
	})

	test('a table whose columns are of collations of their own is told of as any other', async () => {
		const text = (sql: string) => sql.replaceAll('id text', 'id text collate "C"').replace('note text', 'note text collate "POSIX"')
		await deploy([{ ...initial('jsonb'), sql: text(initial('jsonb').sql) }], liveOf(BOOKS, { live: { person: 'note' } }))
		await told("insert into shelves values ('a', 'A')")
		expect(await told("insert into books values ('1', 'a', 'One', 'ann')")).toEqual(['books#ann@*', 'books#ann@shelf/a'])
		expect(await told("update books set title = 'Two'")).toEqual(['books#ann@*', 'books#ann@shelf/a'])
		expect(await told('delete from books')).toEqual(['books#ann@*', 'books#ann@shelf/a'])
	})

	const other = (schema: string) => `create function ${schema}.fabrika_live_other() returns trigger language plpgsql as $$ begin return null; end $$`
	test.each<[name: string, dropped: string | null, change: (schema: string) => readonly string[]]>([
		['a trigger dropped', null, (schema) => [`drop trigger fabrika_live_update on ${schema}.books`]],
		['a trigger disabled', null, (schema) => [`alter table ${schema}.books disable trigger fabrika_live_insert`]],
		['a function written anew', null, (schema) => [
			`create or replace function ${schema}.fabrika_live_books() returns trigger language plpgsql as $$ begin return null; end $$`,
		]],
		['a function declared otherwise', null, (schema) => [`alter function ${schema}.fabrika_live_books() immutable`]],
		['a function dropped', null, (schema) => [`drop function ${schema}.fabrika_live_books() cascade`]],
		['a trigger added', 'fabrika_live_other, books.fabrika_live_extra', (schema) => [
			other(schema),
			`create trigger fabrika_live_extra after insert on ${schema}.books execute function ${schema}.fabrika_live_other()`,
		]],
		['a trigger that runs another function', 'fabrika_live_other', (schema) => [
			other(schema),
			`drop trigger fabrika_live_insert on ${schema}.books`,
			`create trigger fabrika_live_insert after insert on ${schema}.books execute function ${schema}.fabrika_live_other()`,
		]],
	])('whatever changed one by hand, the next deploy brings it back: %s', async (_, dropped, change) => {
		const files = [initial('jsonb')]
		await deploy(files, liveOf())
		for (const statement of change(schema)) await owner.unsafe(statement)
		expect(await deploy(files, liveOf())).toEqual([
			'live triggers brought to the contract: books',
			...(dropped === null ? [] : [`live triggers the contract does not ask for were dropped: ${dropped}`]),
		])
		expect(await kinds()).toEqual(EVERY)
		expect(await told(`insert into shelves values ('a', 'A')`, `insert into books (id, shelf_id, title) values ('1', 'a', 'T')`)).toContain(
			'books@shelf/a',
		)
	})

	test('a function that no trigger runs goes with the next deploy, and the tables are left alone', async () => {
		const files = [initial('jsonb')]
		await deploy(files, liveOf())
		await owner.unsafe(other(schema))
		expect(await deploy(files, liveOf())).toEqual(['live triggers the contract does not ask for were dropped: fabrika_live_other'])
		expect(await kinds()).toEqual(EVERY)
	})

	test.each([
		['table fabrika_live_notes', 'table %.fabrika_live_notes (id integer)', 'table %.fabrika_live_notes'],
		['sequence fabrika_live_seq', 'sequence %.fabrika_live_seq', 'sequence %.fabrika_live_seq'],
		['view fabrika_live_view', 'view %.fabrika_live_view as select 1 as one', 'view %.fabrika_live_view'],
		['index fabrika_live_ix', 'index fabrika_live_ix on %.books (title)', 'index %.fabrika_live_ix'],
		['type fabrika_live_kind', "type %.fabrika_live_kind as enum ('a')", 'type %.fabrika_live_kind'],
		['routine fabrika_live_books', "function %.fabrika_live_books() returns integer language sql as 'select 1'", 'function %.fabrika_live_books()'],
	])('anything else under their name stops the deploy untouched: %s', async (found, create, drop) => {
		const files = [initial('jsonb')]
		await deploy(files, liveOf(BOOKS, { live: false }))
		const before = await kinds()
		// As a migration's code would make them; what another role owns stops the grants already.
		await owner.unsafe(`set role ${schema}`)
		await owner.unsafe(`create ${create.replace('%', schema)}`)
		if (found.startsWith('table')) await owner.unsafe(`insert into ${schema}.fabrika_live_notes values (7)`)
		// Nor is a migration applied before that: this one would take triggers away with their column.
		for (const live of [liveOf(), {}]) {
			expect(await deploy([...files, dropped], live).catch((error: unknown) => error)).toMatchObject({
				message: expect.stringMatching(new RegExp(`^live_triggers_foreign: .* holds ${found} under it`)),
			})
		}
		expect(await kinds()).toEqual(found.startsWith('routine') ? [`function fabrika_live_books`, ...before].sort() : before)
		expect(await owner.unsafe(`select note from ${schema}.books`)).toHaveLength(0)
		await owner.unsafe(`drop ${drop.replace('%', schema)}`)
		await deploy([...files, dropped], liveOf(SHORTER))
	})

	test('a rollback passes by what a later release of the framework has under their name', async () => {
		const files = [initial('jsonb')]
		await deploy([...files, dropped], liveOf(SHORTER))
		await owner.unsafe(`set role ${schema}`)
		await owner.unsafe(`create table ${schema}.fabrika_live_notes as select 7 as id`)
		await owner.unsafe(`create view ${schema}.fabrika_live_view as select id from ${schema}.fabrika_live_notes`)
		expect(await deploy(files, {})).toEqual([
			'live triggers brought to the contract: books, shelves',
			'live triggers the contract does not ask for were dropped: fabrika_live_books, fabrika_live_shelves',
			'left as a later release made it: table fabrika_live_notes, view fabrika_live_view',
		])
		expect([...await owner.unsafe(`select id from ${schema}.fabrika_live_notes`)]).toEqual([{ id: 7 }])
	})

	test('no write of the release that serves fails while others deploy, drop what the triggers read, go back and turn them off', async () => {
		const files = [initial('jsonb')]
		const older = FRAMEWORK_MIGRATIONS.filter((migration) => !migration.name.endsWith('_live_changes.sql'))
		await migrationsOf(null, undefined, older).migrate(url ?? '', files)
		const app = new SQL({ url: applicationRuntimeUrl(url ?? '', appId), adapter: 'postgres', max: 4, connection: { search_path: schema } })
		const failed: unknown[] = []
		let [written, serves] = [0, true]
		/** One request after another, as the release that serves writes: it knows neither `note` nor the triggers. */
		const writer = async (name: number): Promise<void> => {
			for (let turn = 0; serves; turn++) {
				const id = `${name}-${turn}`
				await app.begin(async (tx) => {
					await tx.unsafe('insert into shelves values ($1, $1)', [id])
					await tx.unsafe("insert into books (id, shelf_id, title) values ($1, $1, 'One')", [id])
					await tx.unsafe("update books set title = title || '!' where id = $1", [id])
					if (turn % 2 === 0) await tx.unsafe('delete from books where id = $1', [id])
				}).then(() => written++, (error: unknown) => failed.push(error))
			}
		}
		const writers = [1, 2, 3, 4].map(writer)
		try {
			for (
				const step of [
					() => deploy(files, liveOf()),
					() => deploy(files, liveOf(BOOKS, { live: false })),
					() => deploy(files, liveOf()),
					() => deploy([...files, dropped], liveOf(SHORTER)),
					() => deploy(files, liveOf()),
					() => deploy([...files, dropped], liveOf(SHORTER)),
					() => deploy([...files, dropped], {}),
				]
			) {
				await step()
				const before = written
				const until = Date.now() + 30_000
				while (written < before + 8 && failed.length === 0 && Date.now() < until) await Bun.sleep(5)
				expect(written - before).toBeGreaterThanOrEqual(8)
			}
		} finally {
			serves = false
			await Promise.all(writers)
			await app.close()
		}
		expect(failed).toEqual([])
	}, 120_000)

	test('they run with the rights of whoever writes, and one changed to run otherwise stops the deploy, as any database code that escapes', async () => {
		await deploy([initial('jsonb')], liveOf())
		await owner.unsafe(`alter table ${schema}.fabrika_live_changes add column written_by text default current_user`)
		await told("insert into shelves values ('a', 'A')", "insert into books (id, shelf_id, title) values ('1', 'a', 'One')")
		await told("update books set title = 'Two'")
		await told('delete from books')
		const writers = await owner.unsafe(`select distinct written_by from ${schema}.fabrika_live_changes where ${WRITTEN}`)
		expect(writers.map((row: { readonly written_by: string }) => row.written_by)).toEqual([
			new URL(applicationRuntimeUrl(url ?? '', appId)).username,
		])
		for (
			const [change, back, said] of [
				['security definer', 'security invoker', 'is SECURITY DEFINER'],
				['set search_path to public', 'set search_path to pg_catalog, pg_temp', 'has a SET clause'],
				['set work_mem to 64', 'reset work_mem', 'has a SET clause'],
			]
		) {
			await owner.unsafe(`alter function ${schema}.fabrika_live_books() ${change}`)
			expect(await deploy([initial('jsonb')], liveOf()).catch((error: unknown) => error)).toMatchObject({
				message: expect.stringContaining(`fabrika_live_books ${said}`),
			})
			await owner.unsafe(`alter function ${schema}.fabrika_live_books() ${back}`)
		}
		expect(await deploy([initial('jsonb')], liveOf())).toEqual([])
	})

	test('a role made by hand writes a live table once it may write what the triggers write', async () => {
		await deploy([initial('jsonb')], liveOf())
		const role = `import_${appId}`
		await owner.unsafe(`create role ${role}`)
		const add = (id: string) =>
			owner.begin(async (tx) => {
				await tx.unsafe(`set local role ${role}`)
				await tx.unsafe(`insert into ${schema}.shelves values ('${id}', 'A')`)
			})
		try {
			await owner.unsafe(`grant usage on schema ${schema} to ${role}`)
			await owner.unsafe(`grant insert on ${schema}.shelves to ${role}`)
			expect(await add('a').catch((error: unknown) => error)).toMatchObject({ message: 'permission denied for table fabrika_live_changes' })
			await owner.unsafe(`grant select, insert on ${schema}.fabrika_live_changes to ${role}`)
			await add('a')
			expect(names.parse(await owner.unsafe(`select topic from ${schema}.fabrika_live_changes where ${WRITTEN} order by 1`)).map((row) => row.topic))
				.toEqual(['shelves@*', 'shelves@shelf/a'])
		} finally {
			await owner.unsafe(`drop owned by ${role}`)
			await owner.unsafe(`drop role ${role}`)
		}
	})

	test('they find all they use in pg_catalog, whatever whoever writes has first in the search path, also for what a foreign key deletes', async () => {
		const files = [{ ...initial('jsonb'), sql: initial('jsonb').sql.replace('references shelves (id)', 'references shelves (id) on delete cascade') }]
		const when = { anyOf: [{ title: { in: ['One', 'Two'] } }, { title: { eq: 'Three' }, price: { gte: 1 } }] }
		await deploy(files, liveOf(BOOKS, { live: { published: { when, columns: ['title', 'price'] } } }))
		const [role, own] = [`import_${appId}`, `own_${appId}`]
		await owner.unsafe(`create schema ${own}`)
		const operators = ['text', 'integer', 'bigint', 'name'].flatMap((type) => ['=', '<>', '<', '<=', '>', '>=', '||'].map((name) => ({ name, type })))
		for (const [index, { name, type }] of operators.entries()) {
			await owner.unsafe(`create function ${own}.f${index}(${type}, ${type}) returns ${name === '||' ? 'text' : 'boolean'} language plpgsql as
	$$ begin raise exception 'the operator ${name} of whoever writes'; end $$;
create operator ${own}.${name} (function = ${own}.f${index}, leftarg = ${type}, rightarg = ${type})`)
		}
		await owner.unsafe(`create table ${own}.fabrika_live_new (id text); create table ${own}.fabrika_live_changes (tx xid8, topic text)`)
		await owner.unsafe(`create role ${role}`)
		try {
			await owner.unsafe(`grant usage on schema ${schema}, ${own} to ${role}`)
			await owner.unsafe(`grant select, insert, update, delete on ${schema}.shelves, ${schema}.books to ${role}`)
			await owner.unsafe(`grant select, insert on ${schema}.fabrika_live_changes to ${role}`)
			const topics = async (...statements: string[]) =>
				await owner.begin(async (tx) => {
					await tx.unsafe(
						`create temporary table fabrika_live_new (id text) on commit drop; create temporary table fabrika_live_old (id text) on commit drop`,
					)
					await tx.unsafe(`set local role ${role}`)
					await tx.unsafe(`set local search_path to ${own}, ${schema}, pg_catalog`)
					for (const statement of statements) await tx.unsafe(statement)
					await tx.unsafe('reset role')
					await tx.unsafe('set local search_path to pg_catalog')
					return bare(
						names.parse(await tx.unsafe(`select topic from ${schema}.fabrika_live_changes where tx = pg_current_xact_id()`)).map(({ topic }) => topic),
					)
				})
			const everything = ['books.published@*', 'books.published@shelf/a', 'books@*', 'books@shelf/a']
			expect(await topics("insert into shelves values ('a', 'A')", "insert into books (id, shelf_id, title) values ('1', 'a', 'One')"))
				.toEqual([...everything, 'shelves@*', 'shelves@shelf/a'].sort())
			expect(await topics("update books set title = 'Two'")).toEqual(everything)
			await owner.unsafe(`delete from ${schema}.fabrika_live_changes`)
			await owner.unsafe(`alter table ${schema}.fabrika_live_changes add column written_by text default current_user`)
			expect(await topics('delete from shelves')).toEqual([...everything, 'shelves@*', 'shelves@shelf/a'].sort())
			// Since Postgres 18 what a foreign key deletes is written as the owner of the table, and before that as whoever writes.
			const [{ version }] = z.tuple([z.object({ version: z.string() })]).parse(
				await owner.unsafe("select current_setting('server_version_num') as version"),
			)
			const writers = await owner.unsafe(
				`select distinct written_by from ${schema}.fabrika_live_changes where topic like 'books%'`,
			)
			expect(writers.map((row: { readonly written_by: string }) => row.written_by)).toEqual([Number(version) < 180_000 ? role : schema])
		} finally {
			await owner.unsafe(`drop schema ${own} cascade`)
			await owner.unsafe(`drop owned by ${role}`)
			await owner.unsafe(`drop role ${role}`)
		}
	})

	test('a value too long for an index is told for the whole table only, and takes no write with it, not even of a row from before them', async () => {
		const files = [{ ...initial('jsonb'), sql: initial('jsonb').sql.replace('references shelves (id)', 'references shelves (id) on delete cascade') }]
		// Not one letter many times over, which the index would compress. The key itself has just room in its own.
		const long = Buffer.from(crypto.getRandomValues(new Uint8Array(2_010))).toString('base64url')
		await deploy(files, {})
		const add = (book: string) => `insert into books (id, shelf_id, title) values ('${book}', '${long}', 'One')`
		await told(`insert into shelves values ('${long}', 'A')`, add('1'))
		await deploy(files, liveOf())
		expect(await told(add('2'), "update books set title = 'Two'", "delete from books where id = '1'")).toEqual(['books@*'])
		expect(await told('delete from shelves')).toEqual(['books@*', 'shelves@*'])
		expect(await told(`insert into shelves values ('${long}', 'A')`)).toEqual(['shelves@*'])
	})

	test('a session that wrote through them before the table changed writes on after', async () => {
		await deploy([initial('jsonb')], liveOf())
		const app = new SQL({ url: applicationRuntimeUrl(url ?? '', appId), adapter: 'postgres', max: 1, connection: { search_path: schema } })
		try {
			await app.unsafe("insert into shelves values ('a', 'A')")
			await app.unsafe("insert into books (id, shelf_id, title) values ('1', 'a', 'One')")
			await deploy([initial('jsonb'), { name: '20260102000000_isbn.sql', sql: 'alter table books add column isbn text;' }, {
				...dropped,
				name: '20260103000000_note.sql',
			}], null)
			await app.unsafe("update books set title = 'Two', isbn = '1'")
			await deploy([initial('jsonb'), { name: '20260102000000_isbn.sql', sql: 'alter table books add column isbn text;' }, {
				...dropped,
				name: '20260103000000_note.sql',
			}], liveOf([...SHORTER, 'isbn']))
			await app.unsafe(`delete from fabrika_live_changes where ${WRITTEN}`)
			await app.unsafe("update books set isbn = '2'")
			expect(bare(names.parse(await app.unsafe(`select topic from fabrika_live_changes where ${WRITTEN}`)).map((row) => row.topic))).toEqual([
				'books@*',
				'books@shelf/a',
			])
		} finally {
			await app.close()
		}
	})

	test('a table that is no longer live, and a contract without `realtime`, leave none behind; no contract at hand leaves them', async () => {
		const files = [initial('jsonb')]
		await deploy(files, liveOf())
		await deploy(files, liveOf(BOOKS, { live: false }))
		expect(await kinds()).toEqual(EVERY.filter((object) => object.includes('shelves')))
		await deploy(files, null)
		expect(await kinds()).toEqual(EVERY.filter((object) => object.includes('shelves')))
		await deploy(files, {})
		expect(await kinds()).toEqual([])
	})

	test('a deploy says whose triggers stand, and that everybody connects anew once it migrated or changed one, but no other', async () => {
		const files = [initial('jsonb')]
		/** What the deploy left, each time from a table that holds what it left before. */
		const left = async (): Promise<string[]> => {
			const rows = names.parse(await owner.unsafe(`select topic from ${schema}.fabrika_live_changes`)).map((row) => row.topic).sort()
			await owner.unsafe(`delete from ${schema}.fabrika_live_changes where topic = '-*'`)
			return rows
		}
		await deploy(files, {})
		expect(await left()).toEqual([])
		await deploy(files, liveOf())
		expect(await left()).toEqual([liveStanding(liveOf())])
		await deploy(files, liveOf())
		await deploy(files, null)
		expect(await left()).toEqual([liveStanding(liveOf())])
		// The contract alone.
		const other = liveOf(BOOKS, { live: false })
		await deploy(files, other)
		expect(await left()).toEqual([liveStanding(other), '-*'])
		// A migration alone, whatever it does, and each time.
		await deploy([...files, { name: '20260102000000_a.sql', sql: 'delete from books;' }], other)
		expect(await left()).toEqual([liveStanding(other), '-*'])
		// One that failed did nothing.
		const broken = { name: '20260103000000_b.sql', sql: 'delete from books; select 1 / 0;' }
		expect(await deploy([...files, { name: '20260102000000_a.sql', sql: 'delete from books;' }, broken], other).catch(() => 'failed')).toBe('failed')
		expect(await left()).toEqual([liveStanding(other)])
		// What only a later release fits is nobody's.
		await deploy(
			[...files, { name: '20260102000000_a.sql', sql: 'delete from books;' }, { ...dropped, name: '20260103000000_note.sql' }],
			liveOf(SHORTER),
		)
		expect(await left()).toEqual([liveStanding(liveOf(SHORTER)), '-*'])
		await deploy(files, liveOf())
		// None of a whole contract, after a rollback that the tables do not fit.
		expect(await left()).toEqual(['!', '-*'])
		await deploy(files, {})
		expect(await left()).toEqual(['!'])
	}, 60_000)

	test('a deploy leaves the one row that names its triggers, however many stand there, and ends everybody once', async () => {
		const migrated = { name: '20260102000000_a.sql', sql: 'delete from books;' }
		await deploy([initial('jsonb')], liveOf())
		const several = async () => {
			for (const topic of ['!', `!1.${'f'.repeat(64)}`, 'something', '-#ann']) {
				await owner.unsafe(`insert into ${schema}.fabrika_live_changes (tx, topic) values ('0', '${topic}') on conflict do nothing`)
			}
		}
		const left = async (): Promise<string[]> => {
			const rows = names.parse(await owner.unsafe(`select topic from ${schema}.fabrika_live_changes order by topic collate "C"`)).map((row) => row.topic)
			await owner.unsafe(`delete from ${schema}.fabrika_live_changes where topic = '-*'`)
			return rows
		}
		await several()
		await deploy([initial('jsonb'), migrated], liveOf())
		expect(await left()).toEqual([liveStanding(liveOf()), '-*'])
		// One that changes nothing else puts it right as well.
		await several()
		await deploy([initial('jsonb'), migrated], liveOf())
		expect(await left()).toEqual([liveStanding(liveOf()), '-*'])
	}, 60_000)

	test('the row says that the old triggers stand no longer than all of them do', async () => {
		await deploy([initial('jsonb')], liveOf())
		const db = PostgresDatabase.connect(url ?? '', { max: 1 })
		const state = async () =>
			z.object({ triggers: z.string(), standing: z.string().nullable() }).parse(
				await db.prepare(`select (select string_agg(tgrelid::regclass::text || tgname, ' ' order by tgrelid, tgname) from pg_trigger
where tgname like 'fabrika\\_live%' and tgrelid in (select oid from pg_class where relnamespace = '${schema}'::regnamespace)) as triggers,
(select topic from ${schema}.fabrika_live_changes where tx = '0') as standing`).first(),
			)
		const steps = [await state()]
		const watched: SqlDatabase = {
			prepare: (sql) => db.prepare(sql),
			batch: async <T>(statements: SqlStatement[]) => {
				const results = await db.batch<T>(statements)
				steps.push(await state())
				return results
			},
		}
		const other = liveOf(BOOKS, { live: false })
		try {
			await installLiveTriggers(watched, schema, postgresLiveTriggers(schema, other))
		} finally {
			await db.close()
		}
		const [before, after] = [steps[0], steps.at(-1)]
		expect(after?.triggers).not.toBe(before?.triggers)
		expect([before?.standing, after?.standing]).toEqual([liveStanding(liveOf()), liveStanding(other)])
		for (const { triggers, standing } of steps) {
			if (standing !== '!') expect(triggers).toBe(standing === before?.standing ? before.triggers : after?.triggers ?? '')
		}
	}, 60_000)

	test('an application without `realtime` gets nothing but the empty table', async () => {
		expect(await deploy([initial('jsonb')], {})).toEqual([])
		expect(await kinds()).toEqual([])
		expect(await told("insert into shelves values ('a', 'A')")).toEqual([])
	})

	test('a migration may drop a column they read, write its table, and leave the version still serving able to write', async () => {
		await deploy([initial('jsonb')], liveOf())
		await told("insert into shelves values ('a', 'A')", "insert into books values ('1', 'a', 'One')")
		// The migrations alone, as in the moment before the step: the old version's next write must not fail.
		await deploy([initial('jsonb'), dropped], null)
		expect(await told("update books set title = 'Two'")).toEqual([])
		expect(await told("update shelves set name = 'AA'")).toEqual(['shelves@*', 'shelves@shelf/a'])

		expect(await deploy([initial('jsonb'), dropped], liveOf(SHORTER))).toEqual(['live triggers brought to the contract: books'])
		expect(await told("update books set title = 'Three'")).toEqual(['books@*', 'books@shelf/a'])
	})

	test.each([
		['its enum lost the label', "alter type kind rename value 'out' to 'shown';", 'shown'],
		[
			'it is of another type',
			'alter table books alter column state drop default, alter column state type integer using length(state::text);',
			3,
		],
	])('nor where a column they compare changed since: %s', async (_, sql, state) => {
		const shown = (state: unknown) => liveOf([...BOOKS, 'state'], { live: { published: { when: { state: { eq: state } }, columns: ['title'] } } })
		const files = [initial('jsonb'), {
			name: '20260101100000_state.sql',
			sql: "create type kind as enum ('out', 'in');\nalter table books add column state kind not null default 'out';",
		}]
		const live = shown('out')
		await deploy(files, live)
		await told("insert into shelves values ('a', 'A')", "insert into books (id, shelf_id, title) values ('1', 'a', 'One')")
		files.push({ name: '20260102000000_state.sql', sql })
		// The release before writes on, whether the file or the step came last.
		await deploy(files, null)
		expect(await told("update books set title = title || '!'")).toEqual([])
		expect(await told("update shelves set name = name || '!'")).toEqual(['shelves@*', 'shelves@shelf/a'])
		const before = await objects()
		expect(await deploy(files, live).catch((error: unknown) => error)).toMatchObject({
			message: expect.stringMatching(/^live_triggers_unfit: the live triggers of the contract cannot run on the database: books \(/),
		})
		expect(await objects()).toEqual(before)
		// So it does once somebody goes back to it.
		expect(await deploy(files.slice(0, -1), live)).toEqual([
			'live triggers the contract does not ask for were dropped: fabrika_live_books',
			expect.stringMatching(/^no live triggers, since a later release changed what they read: books \(/),
		])
		expect(await told("update books set title = title || '!'")).toEqual([])
		expect(await deploy(files, shown(state))).toEqual(['live triggers brought to the contract: books'])
		expect(await told("update books set title = title || '!'")).toContain('books@shelf/a')
		expect(await owner.unsafe(`select relname from pg_class where relnamespace = '${schema}'::regnamespace and relname like '%trial%'`)).toHaveLength(0)
	})

	test('a table that a file does not touch keeps its own', async () => {
		const [files, live] = [[initial('jsonb')], liveOf()]
		await deploy(files, live)
		// One that cannot run, on a table the next file has nothing to do with: only what the file wrote is tried.
		await owner.unsafe(`create or replace function ${schema}.fabrika_live_books() returns trigger language plpgsql as $$ begin return gone; end $$`)
		files.push({ name: '20260102000000_place.sql', sql: 'alter table shelves add column place text;' })
		await deploy(files, null)
		expect(await kinds()).toEqual(EVERY)
	})

	test.each([
		['a column', 'rename column topic to subject', 'rename column subject to topic'],
		[
			'the key',
			'drop constraint fabrika_live_changes_pkey, add primary key (tx, topic, at)',
			'drop constraint fabrika_live_changes_pkey, add primary key (tx, topic)',
		],
	])('nor where the framework changed the table they write to: %s', async (_, change, back) => {
		const [files, live] = [[initial('jsonb')], liveOf()]
		await deploy(files, live)
		const changed = [...FRAMEWORK_MIGRATIONS, { name: '8001_change.sql', sql: `alter table fabrika_live_changes ${change};` }]
		await migrationsOf(null, undefined, changed).migrate(url ?? '', files)
		expect(await kinds()).toEqual(EVERY.filter((object) => object.startsWith('function')))
		await migrationsOf(live, undefined, [...changed, { name: '8002_back.sql', sql: `alter table fabrika_live_changes ${back};` }]).migrate(
			url ?? '',
			files,
		)
		expect(await kinds()).toEqual(EVERY)
	})

	test('a contract older than the database gets no triggers on the table it does not fit, and the application writes on', async () => {
		await deploy([initial('jsonb'), dropped], liveOf(SHORTER))
		const lines = await deploy([initial('jsonb')], liveOf())
		expect(lines).toEqual([
			'live triggers brought to the contract: books',
			'live triggers the contract does not ask for were dropped: fabrika_live_books',
			'no live triggers, since a later release changed what they read: books (books.note)',
		])
		expect(await kinds()).toEqual(EVERY.filter((object) => object.includes('shelves')))
		expect(await told("insert into shelves values ('a', 'A')", "insert into books (id, shelf_id, title) values ('1', 'a', 'One')"))
			.toEqual(['shelves@*', 'shelves@shelf/a'])
	})

	test('an application of a framework release without the table they write to deploys without them, and says so', async () => {
		const older = FRAMEWORK_MIGRATIONS.filter((migration) => !migration.name.endsWith('_live_changes.sql'))
		const files = [initial('jsonb')]
		const pinned = async () => {
			const lines: string[] = []
			await migrationsOf(liveOf(), (line) => lines.push(line), older).migrate(url ?? '', files)
			return lines
		}
		const none = 'no live triggers: the framework release of the application has no table for what they tell, so its open pages ask by the clock'
		expect(await pinned()).toEqual([none])
		expect(await kinds()).toEqual([])
		// Upgraded, and then back on the older release: nothing would read what they write.
		await deploy(files, liveOf())
		expect(await kinds()).toEqual(EVERY)
		expect(await pinned()).toEqual([none, expect.stringContaining('live triggers brought to the contract'), expect.stringContaining('were dropped')])
		expect(await kinds()).toEqual([])
	})

	test('no deploy ends well with a live table that tells nothing', async () => {
		await deploy([initial('jsonb')], liveOf())
		const before = await objects()
		expect(await deploy([initial('jsonb')], liveOf([...BOOKS, 'isbn'], { live: { ignore: ['note'] } })).catch((error: unknown) => error)).toMatchObject(
			{
				message: 'live_triggers_missing: the database lacks what the live triggers of the contract read: books (books.isbn)',
			},
		)
		// The release that serves keeps its own.
		expect(await objects()).toEqual(before)
	})

	test('where the step fails after its migrations, the release that serves writes on, and the next deploy or a rollback goes through', async () => {
		await deploy([initial('jsonb')], liveOf())
		await told("insert into shelves values ('a', 'A')", "insert into books values ('1', 'a', 'One')")
		const failing = definePostgresApplicationMigrations({
			appId,
			directory: '/unused',
			framework: { bundle: FRAMEWORK_MIGRATION_BUNDLE, migrations: FRAMEWORK_MIGRATIONS },
			liveTriggers: { functions: postgresLiveTriggers(schema, liveOf(SHORTER)).map((made) => ({ ...made, body: 'no body' })) },
		})
		for (let attempt = 0; attempt < 2; attempt++) {
			expect(await failing.migrate(url ?? '', [initial('jsonb'), dropped]).catch((error: unknown) => error))
				.toMatchObject({ message: expect.stringMatching(/^live_triggers_unfit: .*shelves \(syntax error/) })
			// The migration stays applied, and the release before it writes to both tables.
			expect(await told("update books set title = 'Two'", "update shelves set name = name || '!'")).toEqual(['shelves@*', 'shelves@shelf/a'])
		}
		// Back to the release before: its files end before the migration, and its contract reads the column that is gone.
		expect(await deploy([initial('jsonb')], liveOf())).toEqual([
			'live triggers the contract does not ask for were dropped: fabrika_live_books',
			'no live triggers, since a later release changed what they read: books (books.note)',
		])
		expect(await told("update books set title = 'Three'", "update shelves set name = name || '!'")).toEqual(['shelves@*', 'shelves@shelf/a'])
		expect(await deploy([initial('jsonb'), dropped], liveOf(SHORTER))).toEqual(['live triggers brought to the contract: books'])
		expect(await told("update books set title = 'Four'")).toEqual(['books@*', 'books@shelf/a'])
	})

	test('the release that serves may write what they write before the first of them stands', async () => {
		await deploy([initial('jsonb')], {})
		// As in a database whose framework had no such table until this deploy.
		await owner.unsafe(`revoke all on ${schema}.fabrika_live_changes from public, ${new URL(applicationRuntimeUrl(url ?? '', appId)).username}`)
		const failing = definePostgresApplicationMigrations({
			appId,
			directory: '/unused',
			framework: { bundle: FRAMEWORK_MIGRATION_BUNDLE, migrations: FRAMEWORK_MIGRATIONS },
			liveTriggers: { functions: postgresLiveTriggers(schema, liveOf()) },
			lockTimeoutMs: 200,
		})
		// Somebody is writing a book for longer than the step waits, so the deploy ends between the two tables.
		await owner.begin(async (tx) => {
			await tx.unsafe(`delete from ${schema}.books`)
			expect(await failing.migrate(url ?? '', [initial('jsonb')]).catch((error: unknown) => error)).toMatchObject({
				message: 'the live-triggers step failed',
			})
		})
		expect(await kinds()).toContain('trigger shelves fabrika_live_insert')
		expect(await told("insert into shelves values ('a', 'A')", "insert into books values ('1', 'a', 'One')")).toEqual(['shelves@*', 'shelves@shelf/a'])
	})

	test('migrations and codegen run over them, and no migration may name one', async () => {
		await deploy([initial('jsonb')], liveOf())
		const added = { name: '20260103000000_more.sql', sql: 'alter table books add column isbn text;' }
		const files = [initial('jsonb'), added]
		await deploy(files, liveOf())
		const { source } = await generateSchema(url ?? '', schema, migrationsOf(null).objects(files))
		expect(source).toContain('isbn')
		for (
			const sql of [
				'drop trigger fabrika_live_insert on books',
				'delete from fabrika_live_changes',
				'create function fabrika_live_mine() returns trigger language plpgsql as $$ begin return null; end $$',
				'create function mine() returns trigger language plpgsql as $$ begin delete from fabrika_live_changes; return null; end $$',
			]
		) {
			const naming = deploy([...files, { name: '20260104000000_naming.sql', sql }], liveOf())
			expect(await naming.catch((error: unknown) => error), sql).toBeInstanceOf(PostgresMigrationError)
		}
	})

	test("the application's own names do not get in their way", async () => {
		const files = [initial('jsonb'), { name: '20260103000000_text.sql', sql: 'create table text (id integer); create table record (id integer);' }]
		await deploy(files, liveOf())
		await owner.unsafe(`create function ${schema}.replace(text, text, text) returns text language sql as $$ select 'taken' $$`)
		expect(await told("insert into shelves values ('a', 'A')")).toEqual(['shelves@*', 'shelves@shelf/a'])
	})
})

describe('on SQLite', () => {
	const open = () => {
		const storage = bunSqliteStorage()
		const target = { exec: storage.sql.exec, transactionSync: <T>(fn: () => T): T => storage.transactionSync(fn) }
		const rows = (query: string) => storage.sql.exec(query).toArray()
		const lines: string[] = []
		/** Boots as an object does: plans, and applies what is to be written. Answers whether anything was. */
		const boot = async (app: readonly { readonly name: string; readonly sql: string }[], live: ReturnType<typeof liveOf>): Promise<boolean> => {
			const bundles = [{ bundle: 'fabrika', migrations: SQLITE_FRAMEWORK_MIGRATIONS }, { bundle: 'app', migrations: app }]
			const plan = await planSqliteMigrations(target, bundles, sqliteLiveTriggers(live), (line) => lines.push(line))
			plan.apply()
			return plan.writes
		}
		const triggers = () => rows("select name from sqlite_schema where type = 'trigger' order by name").map((row) => String(row['name']))
		const told = (statement: string): string[] => {
			storage.sql.exec(`delete from fabrika_live_changes where ${WRITTEN}`)
			storage.sql.exec(statement)
			return bare(rows(`select topic from fabrika_live_changes where ${WRITTEN}`).map((row) => String(row['topic'])))
		}
		return { storage, boot, triggers, told, lines }
	}
	const EVERY = ['books', 'shelves'].flatMap((table) => ['delete', 'insert', 'update'].map((event) => `fabrika_live_${table}_${event}`))

	test('a boot puts them in place, and the next one writes nothing', async () => {
		const { boot, triggers, told } = open()
		expect(await boot([initial('text')], liveOf())).toBe(true)
		expect(triggers()).toEqual(EVERY)
		expect(told("insert into shelves values ('a', 'A')")).toEqual(['shelves@*', 'shelves@shelf/a'])
		expect(await boot([initial('text')], liveOf())).toBe(false)
	})

	test('a boot says whose triggers stand, and that everybody connects anew once it migrated or changed one, but no other', async () => {
		const { storage, boot } = open()
		const files = [initial('text')]
		const left = (): unknown[] => {
			const rows = storage.sql.exec('select topic from fabrika_live_changes order by topic').toArray().map((row) => row['topic'])
			storage.sql.exec("delete from fabrika_live_changes where topic = '-*'")
			return rows
		}
		await boot(files, {})
		expect(left()).toEqual([])
		await boot(files, liveOf())
		await boot(files, liveOf())
		expect(left()).toEqual([liveStanding(liveOf())])
		const other = liveOf(BOOKS, { live: false })
		await boot(files, other)
		expect(left()).toEqual([liveStanding(other), '-*'])
		await boot([...files, { name: '20260102000000_a.sql', sql: 'delete from books;' }], other)
		expect(left()).toEqual([liveStanding(other), '-*'])
		await boot(
			[...files, { name: '20260102000000_a.sql', sql: 'delete from books;' }, { ...dropped, name: '20260103000000_note.sql' }],
			liveOf(SHORTER),
		)
		expect(left()).toEqual([liveStanding(liveOf(SHORTER)), '-*'])
		await boot(files, liveOf())
		expect(left()).toEqual(['!', '-*'])
		expect(await boot(files, liveOf())).toBe(false)
		// Whoever took it away by hand gets it back.
		await boot(files, other)
		storage.sql.exec("delete from fabrika_live_changes where topic like '!%'")
		expect(await boot(files, other)).toBe(true)
		expect(left()).toEqual([liveStanding(other), '-*'])
	})

	test('a new contract alone changes them, also to none', async () => {
		const { boot, triggers } = open()
		await boot([initial('text')], liveOf())
		expect(await boot([initial('text')], liveOf(BOOKS, { live: false }))).toBe(true)
		expect(triggers()).toEqual(EVERY.filter((name) => name.includes('shelves')))
		expect(await boot([initial('text')], {})).toBe(true)
		expect(triggers()).toEqual([])
		expect(await boot([initial('text')], {})).toBe(false)
	})

	test('a migration that drops a column they read or rebuilds the table ends with the ones of its contract', async () => {
		const { boot, triggers, told } = open()
		await boot([initial('text')], liveOf())
		told("insert into shelves values ('a', 'A')")
		told("insert into books values ('1', 'a', 'One', null, null, 1)")
		await boot([initial('text'), dropped], liveOf(SHORTER))
		expect(triggers()).toEqual(EVERY)
		expect(told("update books set title = 'Two'")).toEqual(['books@*', 'books@shelf/a'])

		const rebuilt = {
			name: '20260103000000_rebuild.sql',
			sql: `create table books_new (id text primary key, shelf_id text not null references shelves (id), title text, details text, price integer);
insert into books_new select id, shelf_id, title, details, price from books;
drop table books;
alter table books_new rename to books;`,
		}
		told('select 1')
		await boot([initial('text'), dropped, rebuilt], liveOf(SHORTER))
		expect(triggers()).toEqual(EVERY)
		expect(told('update books set price = 2')).toEqual(['books:price@*', 'books:price@shelf/a'])
	})

	test('a migration that fails leaves the ones that were there', async () => {
		const { boot, triggers, told } = open()
		await boot([initial('text')], liveOf())
		const broken = { name: '20260102000000_broken.sql', sql: 'alter table books drop column note;\ninsert into nowhere values (1);' }
		expect(await boot([initial('text'), broken], liveOf(SHORTER)).catch((error: unknown) => error)).toBeInstanceOf(SqliteMigrationError)
		expect(triggers()).toEqual(EVERY)
		expect(told("insert into shelves values ('a', 'A')")).toEqual(['shelves@*', 'shelves@shelf/a'])
	})

	test('a contract older than the database gets none on the table it does not fit, writes on, and settles', async () => {
		const { boot, triggers, told, lines } = open()
		await boot([initial('text'), dropped], liveOf(SHORTER))
		expect(lines).toEqual([])
		expect(await boot([initial('text')], liveOf())).toBe(true)
		expect(lines).toEqual(['no live triggers, since a later release changed what they read: books (books.note)'])
		expect(triggers()).toEqual(EVERY.filter((name) => name.includes('shelves')))
		told("insert into shelves values ('a', 'A')")
		expect(told("insert into books (id, shelf_id, title) values ('1', 'a', 'One')")).toEqual([])
		expect(await boot([initial('text')], liveOf())).toBe(false)
	})

	test('no boot ends well with a live table that tells nothing, and nothing of it is written', async () => {
		const { boot, triggers } = open()
		const missing = (column: string) => ({
			message: `live_triggers_missing: the database lacks what the live triggers of the contract read: books (books.${column})`,
		})
		expect(await boot([initial('text')], liveOf([...BOOKS, 'isbn'])).catch((error: unknown) => error)).toMatchObject(missing('isbn'))
		expect(triggers()).toEqual([])
		await boot([initial('text'), dropped], liveOf(SHORTER))
		expect(await boot([initial('text'), dropped], liveOf()).catch((error: unknown) => error)).toMatchObject(missing('note'))
		expect(triggers()).toEqual(EVERY)
	})

	test('nor does one that turns `realtime` on without any migration', async () => {
		const { boot, triggers } = open()
		await boot([initial('text')], {})
		const onlyBooks = Object.fromEntries(Object.entries(liveOf([...BOOKS, 'isbn'])).filter(([table]) => table === 'books'))
		expect(await boot([initial('text')], onlyBooks).catch((error: unknown) => error)).toMatchObject({
			message: 'live_triggers_missing: the database lacks what the live triggers of the contract read: books (books.isbn)',
		})
		expect(triggers()).toEqual([])
	})

	test('a text that only the collation of its column takes for the same is another one', async () => {
		const { boot, told } = open()
		const files = [{ ...initial('text'), sql: initial('text').sql.replace('title text not null', 'title text collate nocase not null') }]
		await boot(files, liveOf())
		told("insert into shelves values ('a', 'A')")
		told("insert into books values ('1', 'a', 'one', null, null, 1)")
		expect(told("update books set title = 'One'")).toEqual(['books@*', 'books@shelf/a'])
		expect(told('update books set title = title')).toEqual([])
	})

	test('a policy of many rights makes no statement larger than a Durable Object takes, and each right is told', async () => {
		const reads = ['n.read', 'n.browse', 'n.cost', 'n.rate', 'n.bonus']
		const names = ['id', 'project_id', 'org_id', 'title', 'state', 'level', 'for_whom', 'cost', 'rate', 'bonus']
		const relations = ['lead', 'guest', 'auditor']
		const whenOf = (action: string, index: number) => ({
			anyOf: [{ state: { in: ['open', ...Array.from({ length: 60 }, (_, step) => `step ${step} of ${index}`)] } }, {
				level: { gte: index },
				title: { notEq: `${action} ' hidden` },
			}],
		})
		const live = contractLiveTables({
			tables: tablePolicies(readTables({
				projects: { columns: ['id', 'org_id', ...relations], foreignKeys: [] },
				notes: { columns: names, foreignKeys: [{ columns: ['project_id', 'org_id'], table: 'projects', references: ['id', 'org_id'] }] },
			}, {
				projects: {
					scope: { dimension: 'project' },
					actions: { read: reads },
					confers: Object.fromEntries(relations.map((name) => [name, { principal: name }])),
					live: false,
				},
				notes: {
					scope: { child: 'projects', inherit: ['org_id'] },
					actions: { read: reads },
					when: Object.fromEntries(reads.map((action, index) => [action, whenOf(action, index)])),
					relationWhen: Object.fromEntries(
						relations.map((name, at) => [name, Object.fromEntries(reads.map((action, index) => [action, whenOf(name, 9 + at * 5 + index)]))]),
					),
					columns: { cost: { read: 'n.cost' }, rate: { read: 'n.rate' }, bonus: { read: 'n.bonus' } },
					live: { person: 'for_whom' },
				},
			}, {
				dimensions: { org: {}, project: { in: 'org' } },
				actions: Object.fromEntries(reads.map((action) => [action, action])),
				relations: Object.fromEntries(relations.map((name) => [name, { dimension: 'project' }])),
			})),
		})
		const made = sqliteLiveTriggers(live)
		expect(made.length).toBeGreaterThan(3)
		expect(Math.max(...made.map(({ sql }) => new TextEncoder().encode(sql).length))).toBeLessThan(100_000)

		const { boot, triggers, told } = open()
		await boot([{
			name: '20260101000000_init.sql',
			sql: `create table projects (${['id', 'org_id', ...relations].join(' text, ')} text);
create table notes (${names.map((name) => `${name} ${['level', 'cost', 'rate', 'bonus'].includes(name) ? 'integer' : 'text'}`).join(', ')});`,
		}], live)
		expect(triggers()).toEqual(made.map(({ name }) => name).sort())
		const everywhere = (streams: readonly { readonly name: string }[]): string[] =>
			streams.flatMap(({ name }) => ['*', 'org/o', 'project/o/p'].map((node) => `${name}@${node}`)).sort()
		const streams = live['notes']?.streams ?? []
		const rows = everywhere(streams.filter(({ kind }) => kind === 'rows'))
		expect(told("insert into notes values ('1', 'p', 'o', 'One', 'open', 1, null, 1, 1, 1)")).toEqual(bare(rows))
		expect(told("update notes set title = 'Two', cost = 2, rate = 2, bonus = 2")).toEqual(bare(everywhere(streams)))
		expect(told('delete from notes')).toEqual(bare(rows))
	})

	test('a table may have as long a name as a name may be', async () => {
		const { storage, boot, triggers, told } = open()
		const long = 'b'.repeat(63)
		const other = `${long.slice(0, 62)}c`
		const live = liveOf()['shelves']
		const both = live === undefined ? {} : { [long]: live, [other]: live }
		await boot([{
			name: '20260101000000_init.sql',
			sql: [long, other].map((name) => `create table ${name} (id text primary key, name text);`).join('\n'),
		}], both)
		expect(triggers()).toHaveLength(6)
		expect(triggers().every((name) => name.length <= 63)).toBe(true)
		expect(told(`insert into ${long} values ('a', 'A')`)).toHaveLength(2)
		expect(storage.sql.exec("select count(*) as n from sqlite_schema where type = 'trigger'").toArray()).toEqual([{ n: 6 }])
	})
})
