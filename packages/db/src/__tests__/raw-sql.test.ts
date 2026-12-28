// `ctx.sql`: the classifier and the binding need no database; the rest runs on a REAL Postgres as the runtime role
// `run_<id>` (`testDatabase`), and skips cleanly (with a reason) when FABRIKA_TEST_POSTGRES_URL is unset:
//
//   docker run --rm -d --network host --tmpfs /var/lib/postgresql/data -e PGPORT=55433 -e POSTGRES_PASSWORD=postgres -e POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 postgres:17 -c listen_addresses=127.0.0.1
//   FABRIKA_TEST_POSTGRES_URL=postgres://postgres:postgres@127.0.0.1:55433/postgres bun test packages/db/src/__tests__/raw-sql.test.ts

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod/v4'
import { Database, type InvocationTransaction, runApplicationStatement, type Session } from '../database'
import { CapabilityError, DatabaseError, QueryRefusedError, SqlRowError } from '../errors'
import { bindScopedDatabase, type DataAccess, dataAccessOf, type DataSite } from '../framework'
import { classifySql, type ScopeRows, type ScopeTerms, type SqlDatabase, type SqlMode, type SqlTag, sqlTag } from '../sql'
import { scoped } from '../store'
import { type TestDatabase, testDatabase } from '../testing'
import { TestAuthority } from './fixtures/authority'
import { RecordingDialect } from './fixtures/recording-dialect'
import { migration } from './fixtures/schema'
import { tables } from './fixtures/tables'

const SCHEMA = 'app_notes'
const PG: SqlDatabase = { dialect: 'postgres', schema: SCHEMA }
const LITE: SqlDatabase = { dialect: 'sqlite' }

/** The parts of a tagged template, as the engine hands them to a tag. */
function parts(text: TemplateStringsArray, ..._values: unknown[]): readonly string[] {
	return [...text]
}

/** The refusal `classifySql` gives the template, or `undefined` when it admits it. */
function refusal(text: readonly string[], mode: SqlMode = 'write', dialect: SqlDatabase = PG): string | undefined {
	try {
		classifySql(text, mode, dialect)
		return undefined
	} catch (error) {
		if (error instanceof QueryRefusedError) {
			return error.message
		}
		throw error
	}
}

/** A tag over a session that is never reached: what a refused statement must not do. */
function unsentTag(mode: SqlMode): { sql: SqlTag; sent: () => number } {
	let sent = 0
	const site = {
		mode,
		check() {},
		fail() {},
		session(): Promise<Session> {
			sent++
			return Promise.reject(new Error('the statement reached the session'))
		},
	}
	return {
		sql: sqlTag(
			site,
			PG,
			() => {
				throw new QueryRefusedError('unknown_table', 'no table reaches this tag')
			},
			['grants'],
		),
		sent: () => sent,
	}
}

/** The template object the engine hands a tag. */
function template(text: TemplateStringsArray, ..._values: unknown[]): TemplateStringsArray {
	return text
}

/** Calls `tag` with `undefined` as its one value, as a handler whose types were defeated would. */
function withUndefined(tag: unknown, text: TemplateStringsArray): Promise<unknown> {
	return Promise.resolve().then(() => (typeof tag === 'function' ? Reflect.apply(tag, undefined, [text, undefined]) : undefined))
}

const Row = z.object({ v: z.string() })
const Title = z.object({ title: z.string() })

describe('the static text', () => {
	test('a query, a join report and a write are admitted, with each value a $n placeholder', () => {
		const org = 'o1'
		const report = (text: TemplateStringsArray, ..._values: unknown[]) => classifySql(parts(text), 'read', PG)
		expect(
			report`select w.name, count(*)::int as notes from notes n join workspaces w on w.id = n.workspace_id where n.organization_id = ${org} group by w.name`,
		).toBe(
			'select w.name, count(*)::int as notes from notes n join workspaces w on w.id = n.workspace_id where n.organization_id = $1 group by w.name',
		)
		expect(refusal(parts`with recent as (select * from notes where created_at > ${'x'}) select count(*) from recent`, 'read')).toBeUndefined()
		expect(refusal(parts`select * from app_notes.notes where id = any(${'x'})`, 'read')).toBeUndefined()
		expect(refusal(parts`update notes set title = ${'t'} where id = ${'i'} returning id`)).toBeUndefined()
		expect(refusal(parts`insert into notes (id) select id from workspaces where name = lower(${'n'})`)).toBeUndefined()
		expect(refusal(parts`select * from notes where title = 'costs: 1 $' || ${'x'}`, 'read')).toBeUndefined()
	})

	test('each refused statement kind', () => {
		const refused: readonly [readonly string[], string][] = [
			[parts`create table t (id int)`, 'CREATE TABLE is refused'],
			[parts`drop table notes`, 'DROP TABLE is refused'],
			[parts`alter table notes add column x int`, 'ALTER TABLE is refused'],
			[parts`truncate notes`, 'TRUNCATE is refused'],
			[parts`begin`, 'BEGIN is refused'],
			[parts`commit`, 'COMMIT is refused'],
			[parts`rollback`, 'ROLLBACK is refused'],
			[parts`savepoint s`, 'SAVEPOINT is refused'],
			[parts`set role postgres`, 'SET is refused'],
			[parts`set local statement_timeout = 0`, 'SET is refused'],
			[parts`reset all`, 'RESET is refused'],
			[parts`copy notes to program 'id'`, 'COPY is refused'],
			[parts`copy (select 1) to stdout`, 'COPY is refused'],
			[parts`listen jobs`, 'LISTEN is refused'],
			[parts`notify jobs`, 'NOTIFY is refused'],
			[parts`lock notes`, 'LOCK is refused'],
			[parts`call p()`, 'CALL is refused'],
			[parts`do $$ begin end $$`, 'DO is refused'],
			[parts`explain analyze delete from notes`, 'EXPLAIN is refused'],
			[parts`merge into notes using workspaces on true when matched then delete`, 'MERGE is refused'],
			[parts`grant select on notes to public`, 'GRANT is refused'],
			[parts`select 1; select 2`, 'it runs one statement, and the template holds 2'],
			[parts`  `, 'the template holds no statement'],
			[parts`with x as (copy notes to stdout) select 1`, 'COPY at line 1 is refused inside another statement'],
			[parts`delete from (notes)`, 'DELETE at line 1 is refused inside another statement'],
			[parts`select * into copied from notes`, 'SELECT … INTO at line 1 creates a table'],
		]
		for (const [text, expected] of refused) {
			expect({ text: text.join('${…}'), refused: refusal(text) }).toEqual({ text: text.join('${…}'), refused: expect.stringContaining(expected) })
		}
	})

	test("a 'read' site runs queries only: no write, no data-modifying CTE, no lock", () => {
		expect(refusal(parts`insert into notes (id) values (${'x'})`, 'read')).toContain("sql: 'read' runs queries only, and the statement holds INSERT")
		expect(refusal(parts`with gone as (delete from notes returning id) select count(*) from gone`, 'read')).toContain('holds DELETE at line 1')
		expect(refusal(parts`select * from notes for update`, 'read')).toContain('a locking clause (FOR UPDATE)')
		expect(refusal(parts`select * from notes for key share`, 'read')).toContain('a locking clause (FOR KEY')
		expect(refusal(parts`select * from notes for update`, 'write')).toBeUndefined()
	})

	test('names outside the schema, framework tables and catalog relations', () => {
		const refused: readonly [readonly string[], string][] = [
			[parts`select * from app_other.notes`, "the schema 'app_other' is outside the application's"],
			[parts`select * from information_schema.tables`, "the schema 'information_schema'"],
			[parts`select * from pg_catalog.pg_class`, "'pg_class' at line 1 is a catalog name"],
			[parts`select rolpassword from pg_authid`, "'pg_authid' at line 1 is a catalog name"],
			[parts`select * from "pg_roles"`, "'pg_roles' at line 1 is a catalog name"],
			[parts`select 1::pg_catalog.int4`, "the schema 'pg_catalog'"],
			[parts`select * from fabrika_job_leases`, "'fabrika_job_leases' at line 1 is the framework's"],
			[parts`delete from fabrika_migrations`, "'fabrika_migrations' at line 1 is the framework's"],
			[parts`insert into fabrika_sign_outs (id) values ('r')`, "'fabrika_sign_outs' at line 1 is the framework's"],
			[parts`select * from notes n join "FABRIKA_webhook_bindings" b on true`, "'FABRIKA_webhook_bindings' at line 1 is the framework's"],
			[parts`select * from U&"pg_\\0061uthid"`, 'a U&"…" name is refused'],
		]
		for (const [text, expected] of refused) {
			expect({ text: text.join('${…}'), refused: refusal(text) }).toEqual({ text: text.join('${…}'), refused: expect.stringContaining(expected) })
		}
	})

	test('a function outside the reviewed built-ins', () => {
		for (
			const name of [
				'query_to_xml',
				'cursor_to_xml',
				'pg_read_file',
				'lo_import',
				'lo_unlink',
				'dblink',
				'set_config',
				'pg_advisory_lock',
				'nextval',
				'my_fn',
			]
		) {
			expect(refusal([`select ${name}('x')`])).toContain(`${name}(…) at line 1 is not a reviewed built-in function`)
		}
		expect(refusal(parts`select app_notes.my_fn(1)`)).toContain('app_notes.my_fn(…) at line 1 is not a reviewed built-in function')
		expect(refusal(parts`select (notes).f(1) from notes`)).toContain('is not a reviewed built-in function')
		expect(refusal(parts`select lower(title), count(*), coalesce(body, ''), date_trunc('day', created_at) from notes group by 1, 4`)).toBeUndefined()
	})

	test("a CTE's column list is no call; a call in its body, or after a comma outside a CTE list, still is", () => {
		for (
			const text of [
				parts`with recursive n(i) as (select 1 union all select i + 1 from n where i < ${5}) select i from n`,
				parts`WITH RECURSIVE tree (id, parent_id, depth) AS (
					select n.id, n.workspace_id, 0 from notes n where n.id = ${'x'}
					union all
					select n.id, n.workspace_id, t.depth + 1 from notes n join tree t on n.workspace_id = t.id
				) select * from tree`,
				parts`with a (x) as (select 1), b (y) as materialized (select 2), "C" (z) as not materialized (select 3) select * from a, b, "C"`,
				parts`with a as (select 1 as x), b (y) as (select x from a) select y from b`,
				parts`select * from (with t (a) as (select 1) select a from t) s`,
				parts`with recursive t (a) as (select 1 union all select a + 1 from t where a < 3) search depth first by a set o, u (b) as (select 1)
					select * from t, u`,
				parts`with recursive t (a) as (select 1 union all select a + 1 from t where a < 3) search breadth first by a set o
					cycle a set seen to true default false using path, u (b) as (select 1) select * from t, u`,
				parts`with recursive t (a) as (select 1 union all select a + 1 from t where a < 3) cycle a set seen using path, u (b) as (select 1)
					select * from t, u`,
				parts`with recursive t (a) as (select 1) cycle a set c to U&'Y' default 'N' using p, u (b) as (select 1) select * from t, u`,
				parts`with recursive t (a) as (select 1) cycle a set c to U&'Y' uescape '!' default null using p, u (b) as (select 1) select * from u`,
				parts`with recursive t (a) as (select 1) cycle a set c to 1 default 0 using p, u (b) as (select 1) select * from u`,
				parts`with recursive t (a) as (select 1) cycle a set c to 1.5 default 0.5 using p, u (b) as (select 1) select * from u`,
				parts`with recursive t (a) as (select 1) cycle a set c to interval '1' day default interval '1:30' hour to minute using p, u (b) as (select 1)
					select * from u`,
				parts`with recursive t (a) as (select 1) cycle a set c to double precision '1' default character varying(3) 'N' using p, u (b) as (select 1)
					select * from u`,
				parts`with recursive t (a) as (select 1) cycle a set c to varchar(1) 'Y' default varchar(1) 'N' using p, u (b) as (select 1) select * from u`,
				parts`with recursive t (a) as (select 1) cycle a set c to timestamp with time zone '2026-01-01' default 'epoch' using p, u (b) as (select 1)
					select * from u`,
				// A CTE may be named `recursive`, an unreserved word.
				parts`with recursive as (select 1 as a) select a from recursive`,
				parts`with recursive (a) as (select 1) select a from recursive`,
				parts`with recursive recursive (a) as (select 1 union all select a + 1 from recursive where a < 2) select a from recursive`,
				// A WITH that begins no query is another clause, and is not read as a CTE list.
				parts`select * from unnest(array[1]) with ordinality as t`,
				parts`select ${'x'}::timestamp with time zone as at`,
			]
		) {
			expect({ text: text.join('${…}'), refused: refusal(text, 'read') }).toEqual({ text: text.join('${…}'), refused: undefined })
		}
		expect(refusal(parts`insert into notes (id) with t (a) as (select ${'x'}) select a from t`)).toBeUndefined()
		const refused: readonly [readonly string[], string][] = [
			[parts`with t (a) as (select pg_read_file('x')) select * from t`, 'pg_read_file(…) at line 1'],
			[parts`with t (a) as (select 1), u (b) as (select my_fn(a) from t) select * from u`, 'my_fn(…) at line 1'],
			[parts`with t as (select 1) select a, my_fn(b) from t`, 'my_fn(…) at line 1'],
			[parts`with t (a) as (select 1) values (1, my_fn(2))`, 'my_fn(…) at line 1'],
			[parts`with t (a) as (select 1) select * from t, my_fn(1)`, 'my_fn(…) at line 1'],
			[parts`select x from notes window w as (order by id), my_fn (x) as (order by id)`, 'my_fn(…) at line 1'],
			[parts`select * from unnest(${['a']}::text[]) with ordinality as my_fn(a, n), lateral my_fn(1)`, 'my_fn(…) at line 1'],
			// `WITH ORDINALITY AS materialized (a, n)` aliases a table function; it begins no CTE list.
			[parts`select * from unnest(array[1]) with ordinality as materialized (a, n), dblink('h','select 1') as (x int)`, 'dblink(…) at line 1'],
			[parts`select * from rows from (unnest(array[1])) with ordinality as materialized (a, n), my_fn(1) as (x int)`, 'my_fn(…) at line 1'],
			[parts`select 1 from notes fetch first 1 rows with ties as (select 1), my_fn (x) as (select 1)`, 'my_fn(…) at line 1'],
			[parts`select ${'x'}::timestamp(3) with my_fn (x) as (select 1) select 1`, 'my_fn(…) at line 1'],
			[
				parts`with recursive t (a) as (select 1) cycle a set c to my_fn(1) 'Y' default 'N' using p, u (b) as (select 1) select * from u`,
				'my_fn(…) at line 1',
			],
			// A CYCLE mark is one constant: no other word stands between TO, DEFAULT and USING.
			[
				parts`with recursive t (a) as (select 1) cycle a set c to 1 default 0 delete from notes using p select 1`,
				'begins a CTE list that cannot be read',
			],
			[parts`with recursive t (a) as (select 1) cycle a set c to 'Y' 'Z' default 'N' using p select 1`, 'begins a CTE list that cannot be read'],
			[parts`with recursive t (a) as (select 1) cycle a set c to select 'Y' default 'N' using p select 1`, 'begins a CTE list that cannot be read'],
			[
				parts`with recursive t as (select 1 as a) cycle a set c to varchar(1) 'Y' default varchar(1) 'N' using p merge into notes n using t on true when matched then delete`,
				'MERGE at line 1 is refused inside another statement',
			],
			// A WITH where a query begins, whose list does not read, is refused as such: never skipped.
			[parts`with verbose (a) as (select 1) select * from verbose`, 'the WITH at line 1 begins a CTE list that cannot be read'],
			[
				parts`with recursive t as (select 1 as a) cycle a set c default 'N' using p merge into notes n using t on true when matched then delete`,
				'the WITH at line 1 begins a CTE list that cannot be read',
			],
			[parts`select * from notes where id in (with t as select 1)`, 'the WITH at line 1 begins a CTE list that cannot be read'],
			[parts`insert into notes (id) with t (a) select 1`, 'the WITH at line 1 begins a CTE list that cannot be read'],
			[
				parts`with recursive t (a) as (select 1) cycle a set c to 'Y' using p select 1`,
				'[CYCLE columns SET column [TO constant DEFAULT constant] USING column]',
			],
			[
				parts`with t (a) as (select 1) cycle a set c to ${'Y'} default 'N' using p select * from t`,
				'a CYCLE mark a constant and never an interpolated value',
			],
		]
		for (const [text, expected] of refused) {
			expect({ text: text.join('${…}'), refused: refusal(text) }).toEqual({ text: text.join('${…}'), refused: expect.stringContaining(expected) })
		}
	})

	test('a value lands only where it is bound', () => {
		const inside = 'is not bound; interpolate a whole value'
		expect(refusal(parts`select * from notes where title = '${'x'}'`)).toContain(inside)
		expect(refusal(parts`select * from notes where title = $q$${'x'}$q$`)).toContain(inside)
		expect(refusal(parts`select * from "notes${'x'}"`)).toContain(inside)
		expect(refusal(parts`select 1 -- ${'x'}`)).toContain(inside)
		expect(refusal(parts`select 1 /* ${'x'} */`)).toContain(inside)
		expect(refusal(parts`select title${'x'} from notes`)).toContain(inside)
		expect(refusal(parts`select $${'x'}`)).toContain('never closes')
		expect(refusal(parts`select ${'x'}0`)).toContain('a digit right after the value ${…} number 1')
		expect(refusal(parts`select $1, ${'x'}`)).toContain('reads as a positional parameter')
		expect(refusal(parts`select 'open`)).toContain('at line 1 never closes')
	})
})

describe("the static text on SQLite: SQLite's lexical rules, the hard rules, and nothing of Postgres's", () => {
	const lite = (text: readonly string[], mode: SqlMode = 'write') => refusal(text, mode, LITE)

	test('a query and a write are admitted, with each value a ?n placeholder', () => {
		const report = (text: TemplateStringsArray, ..._values: unknown[]) => classifySql(parts(text), 'read', LITE)
		expect(report`select n.title from notes n where n.workspace_id = ${'w1'} and n.title like ${'a%'}`).toBe(
			'select n.title from notes n where n.workspace_id = ?1 and n.title like ?2',
		)
		expect(lite(parts`with recent as (select * from notes) select count(*) from recent where id in (select value from json_each(${'[]'}))`, 'read'))
			.toBeUndefined()
		expect(lite(parts`insert or replace into notes (id, title) values (${'n1'}, ${'t'}) returning id`)).toBeUndefined()
		expect(lite(parts`update notes set title = ${'x'} where id = ${'n1'}`)).toBeUndefined()
		// No function allowlist and no schema rule: workerd's authorizer bounds functions, and a Durable Object has one database.
		expect(lite(parts`select upper(title), strftime('%Y', created_at) from notes`, 'read')).toBeUndefined()
	})

	test("SQLite's quoting is read as SQLite reads it: a second statement it would run is refused, a name it reads as one is not", () => {
		const two = 'it runs one statement, and the template holds'
		expect(lite(parts`select E'\'; drop table notes; --'`)).toContain(two)
		expect(lite(parts`select 1 /* /* */ ; drop table notes */`)).toContain(two)
		expect(lite(parts`select 1 -- a comment\n; drop table notes`)).toContain(two)
		expect(refusal(parts`select \`a;b\` from notes`)).toContain(two)
		expect(lite(parts`select \`a;b\`, [c;d], "e;f" from notes`)).toBeUndefined()
		// A carriage return does not end SQLite's comment, so what follows it is comment.
		expect(lite(['select 1 -- a comment\r; drop table notes'])).toBeUndefined()
		expect(lite(parts`select 'open`)).toContain('at line 1 never closes')
		expect(lite(parts`select [open`)).toContain('at line 1 never closes')
		expect(lite(parts`select 1 /* open`)).toContain('at line 1 never closes')
	})

	test('framework and catalog names in every form SQLite reads one: plain, any case, quoted, bracketed, as a string, past a byte-order mark', () => {
		const refused: readonly [readonly string[], string][] = [
			[parts`select * from fabrika_webhook_bindings`, "'fabrika_webhook_bindings' at line 1 is the framework's"],
			[parts`select * from FABRIKA_Job_Leases`, "'fabrika_job_leases' at line 1 is the framework's"],
			[parts`select * from "fabrika_migrations"`, "'fabrika_migrations' at line 1 is the framework's"],
			[parts`select * from \`fabrika_wakes\``, "'fabrika_wakes' at line 1 is the framework's"],
			[parts`select * from [fabrika_files]`, "'fabrika_files' at line 1 is the framework's"],
			[parts`select * from 'fabrika_webhook_bindings'`, "'fabrika_webhook_bindings' at line 1 is the framework's"],
			[['select * from ﻿fabrika_wakes'], "'fabrika_wakes' at line 1 is the framework's"],
			[parts`select * from main.fabrika_wakes`, "'fabrika_wakes' at line 1 is the framework's"],
			[parts`select sql from sqlite_master`, "'sqlite_master' at line 1 is SQLite's catalog"],
			[parts`select * from "SQLITE_SCHEMA"`, "'SQLITE_SCHEMA' at line 1 is SQLite's catalog"],
			[parts`select * from [sqlite_sequence]`, "'sqlite_sequence' at line 1 is SQLite's catalog"],
			[parts`select * from 'sqlite_temp_master'`, "'sqlite_temp_master' at line 1 is SQLite's catalog"],
		]
		for (const [text, expected] of refused) {
			expect({ text: text.join('${…}'), refused: lite(text) }).toEqual({ text: text.join('${…}'), refused: expect.stringContaining(expected) })
		}
	})

	test('every statement but a query, an INSERT, an UPDATE or a DELETE is refused: DDL, PRAGMA, ATTACH, a transaction', () => {
		const refused: readonly [readonly string[], string][] = [
			[parts`create table t (id int)`, 'CREATE TABLE is refused'],
			[parts`create trigger t after insert on notes begin delete from notes; end`, 'the template holds 2'],
			[parts`create temp trigger t after insert on notes begin select 1 end`, 'CREATE TEMP is refused'],
			[parts`create view v as select * from notes`, 'CREATE VIEW is refused'],
			[parts`drop table notes`, 'DROP TABLE is refused'],
			[parts`alter table notes add column x int`, 'ALTER TABLE is refused'],
			[parts`pragma foreign_keys = off`, 'PRAGMA is refused'],
			[parts`attach database 'x' as y`, 'ATTACH is refused'],
			[parts`begin`, 'BEGIN is refused'],
			[parts`commit`, 'COMMIT is refused'],
			[parts`savepoint s`, 'SAVEPOINT is refused'],
			[parts`replace into notes (id) values (${'x'})`, 'REPLACE is refused'],
			[parts`vacuum`, 'VACUUM is refused'],
			[parts`table notes`, 'TABLE is refused; it runs SELECT, WITH or VALUES'],
			[parts`select 1; select 2`, 'it runs one statement, and the template holds 2'],
		]
		for (const [text, expected] of refused) {
			expect({ text: text.join('${…}'), refused: lite(text) }).toEqual({ text: text.join('${…}'), refused: expect.stringContaining(expected) })
		}
	})

	test("a 'read' statement writes nothing; a value is only a parameter the tag binds", () => {
		expect(lite(parts`insert into notes (id) values (${'x'})`, 'read')).toContain("sql: 'read' runs queries only, and the statement holds INSERT")
		expect(lite(parts`with x as (select 1) delete from notes`, 'read')).toContain('holds DELETE at line 1')
		const written = 'starts a parameter the text writes, which nothing binds'
		expect(lite(parts`select * from notes where id = ?`)).toContain(`? at line 1 ${written}`)
		expect(lite(parts`select * from notes where id = :id`)).toContain(`: at line 1 ${written}`)
		expect(lite(parts`select * from notes where id = @id`)).toContain(`@ at line 1 ${written}`)
		expect(lite(parts`select * from notes where id = $id`)).toContain(`$ at line 1 ${written}`)
		expect(lite(parts`select * from notes where id = #id`)).toContain(`# at line 1 ${written}`)
		expect(lite(parts`select * from notes where id = ?1`)).toContain('the text holds ? and a digit')
		expect(lite(parts`select * from notes where id = ':id' and title = '?'`)).toBeUndefined()
		expect(lite(parts`select * from notes where title = '${'x'}'`)).toContain('is not bound; interpolate a whole value')
		expect(lite(parts`select * from notes where title = [${'x'}]`)).toContain('is not bound; interpolate a whole value')
	})
})

/** A tag whose scopes answer `terms` for every capability and table, over a session that is never reached. */
function scopedTag(terms: ScopeTerms | ScopeRows): { sql: SqlTag; sent: () => number } {
	let sent = 0
	const mode: SqlMode = 'read'
	const site = {
		mode,
		check() {},
		fail() {},
		session(): Promise<Session> {
			sent++
			return Promise.reject(new Error('the statement reached the session'))
		},
	}
	return { sql: sqlTag(site, PG, () => terms, []), sent: () => sent }
}

const REACHED = 'the statement reached the session'
const ONE: ScopeTerms = [[{ column: 'organization_id', value: 'o1' }]]

describe('ctx.sql.scope, before anything is sent', () => {
	test('a fragment is a frozen object without a prototype, and nothing an application builds or patches passes for one', async () => {
		const { sql, sent } = scopedTag('all')
		const fragment = sql.scope({}, 'notes', { alias: 'n' })
		expect(Object.getPrototypeOf(fragment)).toBeNull()
		expect(Object.isFrozen(fragment)).toBe(true)
		expect(Reflect.set(fragment, 'kind', 'other')).toBe(false)
		await expect(sql(Row)`select n.id as v from notes n where ${{ kind: 'sql-scope' }}`).rejects.toThrow('is an object')
		const get = Object.getOwnPropertyDescriptor(WeakMap.prototype, 'get')
		Object.defineProperty(WeakMap.prototype, 'get', { value: () => ({ site: {}, parts: ['(true)'], values: [] }), configurable: true, writable: true })
		try {
			await expect(sql(Row)`select n.id as v from notes n where ${{ kind: 'sql-scope' }}`).rejects.toThrow('is an object')
		} finally {
			if (get !== undefined) Object.defineProperty(WeakMap.prototype, 'get', get)
		}
		expect(sent()).toBe(0)
	})

	test('a fragment of another site is refused, whether that site still runs or ended', async () => {
		const own = scopedTag(ONE)
		const other = scopedTag('all')
		await expect(own.sql(Row)`select n.id as v from notes n where ${other.sql.scope({}, 'notes', { alias: 'n' })}`).rejects.toThrow(
			'a ctx.sql.scope(…) of another invocation or site is refused',
		)
		expect(own.sent()).toBe(0)
	})

	test('a fragment inside a literal, a quoted name, a dollar body or a comment is refused, also one with no value', async () => {
		for (const terms of ['all', [], ONE] satisfies ScopeTerms[]) {
			const { sql, sent } = scopedTag(terms)
			const scope = sql.scope({}, 'notes', { alias: 'n' })
			const refused = [
				() => sql(Row)`select n.id as v from notes n where '${scope}' <> ''`,
				() => sql(Row)`select n.id as v from notes n where "${scope}" is null`,
				() => sql(Row)`select n.id as v from notes n where true -- ${scope}`,
				() => sql(Row)`select n.id as v from notes n where true /* ${scope} */`,
				() => sql(Row)`select n.id as v from notes n where $$ ${scope} $$ <> ''`,
			]
			for (const statement of refused) await expect(statement()).rejects.toThrow('is not bound; interpolate a whole value')
			expect(sent()).toBe(0)
		}
	})

	test('a scope read as rows is built anew for each statement, and every fragment of one statement by one clock', async () => {
		const built: { readonly alias: string; readonly now: Date }[] = []
		const { sql } = scopedTag({
			rows: (alias, now) => {
				built.push({ alias, now })
				return { parts: ['(true)'], values: [] }
			},
		})
		const scopes = [sql.scope({}, 'notes', { alias: 'n' }), sql.scope({}, 'notes', { alias: 'm' })] as const
		// `scope()` renders each once and drops it, so what cannot be said is refused there; no statement carries that text.
		expect(built.map((one) => one.alias)).toEqual(['n', 'm'])
		built.length = 0
		const statement = () => sql(Row)`select n.id as v from notes n join notes m on m.id = n.id where ${scopes[0]} and ${scopes[1]}`
		await expect(statement()).rejects.toThrow(REACHED)
		await expect(statement()).rejects.toThrow(REACHED)
		expect(built.map((one) => one.alias)).toEqual(['n', 'm', 'n', 'm'])
		expect(built[1]?.now).toBe(built[0]?.now)
		expect(built[3]?.now).toBe(built[2]?.now)
		expect(built[2]?.now).not.toBe(built[0]?.now)
	})

	test("where a fragment stands in the statement is its author's and its approver's: no placement is policed", async () => {
		const { sql } = scopedTag(ONE)
		const scope = () => sql.scope({}, 'notes', { alias: 'n' })
		const admitted = [
			() => sql(Row)`select n.id as v from notes n where ${scope()}`,
			() => sql(Row)`select w.id as v from workspaces w join notes n on n.workspace_id = w.id and ${scope()} where w.name = ${'x'}`,
			() => sql(Row)`select n.id as v from notes n where n.title = ${'public'} or ${scope()}`,
			() => sql(Row)`select n.id as v from notes n where not ${scope()}`,
			() => sql(Row)`select ${scope()} as v from notes n`,
		]
		for (const statement of admitted) await expect(statement()).rejects.toThrow(REACHED)
	})

	test('the options are { alias, use }: the alias as a bare string, another key and an accessor are refused', () => {
		const { sql } = scopedTag(ONE)
		expect(() => Reflect.apply(sql.scope, undefined, [{}, 'notes', 'n'])).toThrow("write ctx.sql.scope(capability, table, { alias: 'n' })")
		expect(() => Reflect.apply(sql.scope, undefined, [{}, 'notes', { as: 'n' }])).toThrow("use 'read', 'update' or 'delete'")
		expect(() => Reflect.apply(sql.scope, undefined, [{}, 'notes', { use: 'insert' }])).toThrow("use 'read', 'update' or 'delete'")
		expect(() =>
			Reflect.apply(sql.scope, undefined, [{}, 'notes', {
				get alias() {
					return 'n'
				},
			}])
		).toThrow("use 'read', 'update' or 'delete'")
		expect(() => sql.scope({}, 'notes', { use: 'update' })).toThrow("sql: 'read' runs queries only, and ctx.sql.scope(…, { use: 'update' })")
	})
})

describe('the tag, before anything is sent', () => {
	test('a refused statement, a refused value and a plain-string call never reach the session', async () => {
		const { sql, sent } = unsentTag('write')
		await expect(sql(Row)`drop table notes`).rejects.toThrow('DROP TABLE is refused')
		await expect(sql(Row)`select query_to_xml(${'select 1'}, true, true, '')`).rejects.toThrow('query_to_xml(…) at line 1')
		await expect(withUndefined(sql(Row), template`select * from notes where id = ${0}`)).rejects.toThrow('the value ${…} number 1 is undefined')
		await expect(sql(Row)`select * from notes where id = ${Number.NaN}`).rejects.toThrow('is not a finite number')
		await expect(sql(Row)`select * from notes where created_at = ${new Date(Number.NaN)}`).rejects.toThrow('is an invalid Date')
		await expect(Reflect.apply(sql(Row), undefined, [['select 1']])).rejects.toThrow('it is a tagged template')
		await expect(Reflect.apply(sql(Row), undefined, [Object.freeze(Object.assign(['select 1'], { raw: ['select 1'] }))])).rejects.toThrow(
			'it is a tagged template',
		)
		expect(() => Reflect.apply(sql, undefined, [{ parse: () => [] }])).toThrow('ctx.sql(Row) takes the zod schema of one row')
		expect(sent()).toBe(0)
	})

	test("a 'read' tag refuses a write before it is sent", async () => {
		const { sql, sent } = unsentTag('read')
		await expect(sql(Row)`update notes set title = ${'x'}`).rejects.toThrow("sql: 'read' runs queries only")
		expect(sent()).toBe(0)
	})
})

describe('ctx.sql.scope of an app capability reaches what ctx.db.app reaches', () => {
	const dialect = new RecordingDialect()
	const authority = new TestAuthority('user:alice')
	const layer = scoped(tables)
	bindScopedDatabase(layer, { database: Database.fromDialect(dialect), capabilities: authority })
	const access = dataAccessOf(layer)
	const session = access.direct()
	const sql = access.sql({ mode: 'read', check() {}, session: async () => session, fail: () => session.fail() })

	test('a dimension or child table by its read action: every row', async () => {
		dialect.log.length = 0
		await sql(z.object({}))`select n.id from notes n where ${sql.scope(authority.app('notes.read'), 'notes', { alias: 'n' })}`
		await sql(z.object({}))`select c.id from note_comments c where ${sql.scope(authority.app('notes.read'), 'note_comments', { alias: 'c' })}`
		await sql(z.object({}))`select f.id from note_flags f where ${sql.scope(authority.app('notes.delete'), 'note_flags', { alias: 'f' })}`
		expect(dialect.log.map((statement) => statement.sql)).toEqual([
			'select n.id from notes n where (true)',
			'select c.id from note_comments c where (true)',
			'select f.id from note_flags f where (true)',
		])
	})

	test('a dimension or child table by any other action is refused, as ctx.db.app does not list it', () => {
		expect(() => sql.scope(authority.app('secrets.admin'), 'notes')).toThrow(
			'an app capability of secrets.admin does not reach notes: ctx.db.app lists it for its read action notes.read or one of its appRead (notes.export) only',
		)
		expect(() => sql.scope(authority.app('notes.write'), 'notes')).toThrow(
			'ctx.db.app lists it for its read action notes.read or one of its appRead (notes.export) only',
		)
		expect(() => sql.scope(authority.app('notes.read'), 'note_flags')).toThrow('ctx.db.app lists it for its read action notes.delete only')
		expect(() => sql.scope(authority.app('notes.read'), 'secrets')).toThrow(CapabilityError)
	})

	test('an action of the appRead of a dimension table reads every row; one of its appCount reads none, so it is refused', async () => {
		dialect.log.length = 0
		await sql(z.object({}))`select n.id from notes n where ${sql.scope(authority.app('notes.export'), 'notes', { alias: 'n' })}`
		expect(dialect.log.map((statement) => statement.sql)).toEqual(['select n.id from notes n where (true)'])
		expect(() => sql.scope(authority.app('notes.count'), 'notes')).toThrow(
			'an app capability of notes.count only counts notes (its appCount): it reads no row, so list, aggregate and a scope fragment need its read action notes.read',
		)
	})

	test('an application table by its read action, and by no other', async () => {
		dialect.log.length = 0
		await sql(z.object({}))`select s.id from settings s where ${sql.scope(authority.app('settings.read'), 'settings', { alias: 's' })}`
		expect(dialect.log.map((statement) => statement.sql)).toEqual(['select s.id from settings s where (true)'])
		expect(() => sql.scope(authority.app('settings.edit'), 'settings')).toThrow(
			'read on settings requires settings.read; the capability holds settings.edit',
		)
		expect(() => sql.scope(authority.app('notes.read'), 'settings')).toThrow(
			'an app capability of notes.read does not reach settings: settings does not name the action',
		)
	})

	test('a reference table is refused, whatever its read action', () => {
		expect(() => sql.scope(authority.app('notes.read'), 'countries')).toThrow(
			'an app capability does not reach countries: ctx.db.app lists application, dimension and child tables only',
		)
	})
})

describe("ctx.sql.scope takes the operation its author states: a fragment marked use: 'update' or 'delete' needs that operation's action", () => {
	const dialect = new RecordingDialect()
	const authority = new TestAuthority('user:alice')
	const layer = scoped(tables)
	bindScopedDatabase(layer, { database: Database.fromDialect(dialect), capabilities: authority })
	const access = dataAccessOf(layer)
	const session = access.direct()
	const sql = access.sql({ mode: 'write', check() {}, session: async () => session, fail: () => session.fail() })
	const reader = access.sql({ mode: 'read', check() {}, session: async () => session, fail: () => session.fail() })
	const Row = z.object({})
	const note = <const A extends string>(action: A) => authority.ref('note', action, 'n1', { workspace: 'w1', organization: 'o1' })
	const sent = () => dialect.log.map((statement) => statement.sql)

	test('a write target under a read action is refused when the fragment is built, whatever the grant kind', () => {
		const update = { use: 'update' } as const
		expect(() => sql.scope(authority.app('notes.read'), 'notes', update)).toThrow('an app capability writes application tables only: UPDATE of notes')
		expect(() => sql.scope(note('notes.read'), 'notes', update)).toThrow(
			'UPDATE of notes needs its update action notes.write; the capability holds notes.read',
		)
		expect(() => sql.scope(note('notes.write'), 'notes', { use: 'delete' })).toThrow(
			'DELETE of notes needs its delete action notes.delete; the capability holds notes.write',
		)
		expect(() => sql.scope(authority.within('workspace', 'notes.read', ['w1']), 'notes', update)).toThrow(
			'UPDATE of notes needs its update action notes.write; the capability holds notes.read',
		)
		// Without a `use` the fragment reads, on this site too: the types pass an action that updates the table here.
		expect(() => sql.scope(authority.app('settings.edit'), 'settings')).toThrow('read on settings requires settings.read')
		expect(() => sql.scope(authority.app('settings.read'), 'settings', update)).toThrow(
			'UPDATE of settings needs its update action settings.edit; the capability holds settings.read',
		)
		expect(() => sql.scope(authority.within('workspace', 'settings.read', ['w1']), 'settings', update)).toThrow(
			'a scoped site writes no application table: UPDATE of settings',
		)
		expect(() => sql.scope(authority.app('notes.read'), 'countries', update)).toThrow(CapabilityError)
	})

	test("the operation's own action writes its rows; the statement is not read for which fragment it writes", async () => {
		dialect.log.length = 0
		await sql(Row)`update notes set title = ${'x'} where ${sql.scope(note('notes.write'), 'notes', { use: 'update' })}`
		await sql(Row)`delete from notes n where ${sql.scope(note('notes.delete'), 'notes', { alias: 'n', use: 'delete' })}`
		await sql(Row)`update settings set value = ${'x'} where ${sql.scope(authority.app('settings.edit'), 'settings', { use: 'update' })}`
		// A read fragment on the written table is admitted: using the fragment as its author marked it is the approver's to check.
		await sql(Row)`update notes set title = ${'x'} where ${sql.scope(note('notes.read'), 'notes')}`
		await sql(Row)`update countries set name = ${'x'} where code = ${'CZ'}`
		expect(sent()).toHaveLength(5)
		expect(sent()[2]).toBe('update settings set value = $1 where (true)')
	})

	test('a read under an action the table does not name, or a list under one its Within does not read with, is refused', async () => {
		expect(() => reader.scope(note('secrets.admin'), 'notes')).toThrow('notes does not name the action secrets.admin')
		expect(() => reader.scope(authority.within('workspace', 'notes.write', ['w1']), 'notes')).toThrow(
			'a Within of notes.write does not read notes: it reads with its read action notes.read',
		)
		expect(() => sql.scope(authority.within('workspace', 'notes.write', ['w1']), 'notes', { alias: 'n' })).toThrow(
			'a Within of notes.write does not read notes: it reads with its read action notes.read',
		)
	})

	test('a scoped site reads an application table with its read action, as ctx.db.app does', async () => {
		dialect.log.length = 0
		await reader(Row)`select s.id from settings s where ${
			reader.scope(authority.within('workspace', 'settings.read', ['w1']), 'settings', { alias: 's' })
		}`
		expect(sent()).toEqual(['select s.id from settings s where (true)'])
		expect(() => reader.scope(note('notes.read'), 'settings')).toThrow('a scoped site reads settings with its read action settings.read only')
	})
})

const label = 'raw-sql.test.ts'
const migrations = mkdtempSync(join(tmpdir(), 'fabrika-db-raw-sql-'))
writeFileSync(join(migrations, '20261012120000_init.sql'), migration)
const opened: TestDatabase | null = await testDatabase({ migrations, label })
const alice = new TestAuthority('user:alice')
let data: DataAccess

beforeAll(() => {
	if (opened === null) {
		return
	}
	const layer = scoped(tables)
	bindScopedDatabase(layer, { database: opened.database, capabilities: alice })
	data = dataAccessOf(layer)
})

afterAll(async () => {
	await opened?.close()
})

/** One invocation, its `ctx.sql` and its `ctx.db` handles, bound to it as the framework binds them. */
function invocation(mode: SqlMode, readOnly = false) {
	const transaction: InvocationTransaction = data.invocation(readOnly)
	const check = () => {
		if (transaction.ended) {
			throw new QueryRefusedError('ended', 'ctx.sql was used after its invocation ended')
		}
	}
	const site: DataSite = { kind: readOnly ? 'query' : 'mutation', unscoped: {}, principal: 'user:alice', check, session: () => transaction.session() }
	const sql = data.sql({ mode, check, session: () => transaction.session(), fail: () => transaction.fail() })
	return { transaction, sql, handles: data.handles(site) }
}

const Count = z.object({ n: z.number() })

async function notesTitled(title: string): Promise<number> {
	const reader = invocation('read', true)
	try {
		const [row] = await reader.sql(Count)`select count(*)::int as n from notes where title = ${title}`
		return row?.n ?? -1
	} finally {
		await reader.transaction.rollback()
	}
}

async function seed(): Promise<void> {
	const writer = invocation('write')
	await writer.sql(z.object({}))`insert into organizations (id, name) values ('o1', 'One'), ('o2', 'Two')`
	await writer.sql(
		z.object({}),
	)`insert into workspaces (id, organization_id, name, created_by) values ('w1', 'o1', 'Alpha', 'u'), ('w2', 'o1', 'Beta', 'u'), ('w3', 'o2', 'Gamma', 'u')`
	await writer.transaction.commit()
}

describe.skipIf(opened === null)('ctx.sql on Postgres, as the runtime role', () => {
	beforeAll(seed)

	test("a join report answers in the invocation's transaction, with the handles' writes, and rolls back with it", async () => {
		const work = invocation('write')
		const note = Bun.randomUUIDv7()
		await work.sql(z.object({}))`insert into notes (id, workspace_id, organization_id, title, created_by, version)
			values (${note}, 'w1', 'o1', 'report me', 'u', 1)`
		const own = await work.handles.target(alice.ref('note', 'notes.read', note, { workspace: 'w1', organization: 'o1' }), 'on')
		expect(await Reflect.apply(Reflect.get(own, 'get'), own, [])).toMatchObject({ id: note, title: 'report me' })
		const Report = z.object({ workspace: z.string(), organizationName: z.string(), notes: z.number() })
		const rows = await work.sql(Report)`select w.name as workspace, o.name as organization_name, count(n.id)::int as notes
			from workspaces w join organizations o on o.id = w.organization_id left join notes n on n.workspace_id = w.id
			where w.organization_id = ${'o1'} group by w.name, o.name order by w.name`
		expect(rows).toEqual([
			{ workspace: 'Alpha', organizationName: 'One', notes: 1 },
			{ workspace: 'Beta', organizationName: 'One', notes: 0 },
		])
		expect(await notesTitled('report me')).toBe(0)
		await work.transaction.rollback()
		expect(await notesTitled('report me')).toBe(0)

		const kept = invocation('write')
		await kept.sql(z.object({}))`insert into notes (id, workspace_id, organization_id, title, created_by, version)
			values (${Bun.randomUUIDv7()}, 'w2', 'o1', 'kept', 'u', 1)`
		await kept.transaction.commit()
		expect(await notesTitled('kept')).toBe(1)
	})

	test('an interpolated value is a parameter, of every bindable type', async () => {
		const work = invocation('read', true)
		const hostile = "x'); drop table notes; --"
		const at = new Date('2026-10-12T08:30:00.000Z')
		const Bound = z.object({
			text: z.string(),
			flag: z.boolean(),
			big: z.string(),
			at: z.string(),
			none: z.null(),
			listed: z.boolean(),
			count: z.number(),
		})
		const [row] = await work.sql(Bound)`select ${hostile}::text as text, ${true}::bool as flag, ${9007199254740993n}::int8 as big,
			${at}::timestamptz as at, ${null}::text as none, 'b' = any(${['a', 'b"', 'b']}::text[]) as listed, cardinality(${[1, 2, 3]}::int[]) as count`
		expect(row).toEqual({ text: hostile, flag: true, big: '9007199254740993', at: at.toISOString(), none: null, listed: true, count: 3 })
		await work.transaction.rollback()
		expect(await notesTitled(hostile)).toBe(0)
	})

	test('a recursive CTE that names its columns walks a tree, as the runtime role', async () => {
		const work = invocation('read', true)
		const Depth = z.object({ i: z.number(), depth: z.number() })
		expect(
			await work.sql(
				Depth,
			)`with recursive n (i, depth) as (select 1, 0 union all select i + 1, depth + 1 from n where i < ${3}) select i, depth from n order by i`,
		).toEqual([
			{ i: 1, depth: 0 },
			{ i: 2, depth: 1 },
			{ i: 3, depth: 2 },
		])
		const Ordered = z.object({ i: z.number(), j: z.number() })
		expect(
			await work.sql(Ordered)`with recursive n (i) as (select 1 union all select i + 1 from n where i < 2) search depth first by i set ord
				cycle i set seen to true default false using path, m (j) as (select 7) select i, j from n, m order by ord`,
		).toEqual([
			{ i: 1, j: 7 },
			{ i: 2, j: 7 },
		])
		await work.transaction.commit()
	})

	test("a 'read' site cannot write: refused in the text, and a query's transaction is READ ONLY under it", async () => {
		const mutation = invocation('read')
		await expect(mutation.sql(z.object({}))`delete from notes`).rejects.toThrow("sql: 'read' runs queries only")
		expect(mutation.transaction.opened).toBe(false)
		await mutation.transaction.rollback()

		const query = invocation('read', true)
		const session = await query.transaction.session()
		const write = runApplicationStatement(session, "insert into organizations (id, name) values ('o9', 'Nine')", [], 'write')
		await expect(write).rejects.toBeInstanceOf(DatabaseError)
		await expect(write).rejects.toMatchObject({ sqlState: '25006' })
		await expect(query.transaction.commit()).rejects.toThrow('a statement of this invocation failed')
	})

	test('a captured ctx.sql is refused once its invocation ended', async () => {
		const work = invocation('read', true)
		const kept = work.sql(Count)
		await kept`select 1::int as n`
		await work.transaction.commit()
		await expect(kept`select 1::int as n`).rejects.toThrow('after its invocation ended')
	})

	test('rows: snake_case to camelCase, Date to ISO, and a bigint column named with its fix', async () => {
		const work = invocation('read', true)
		const Stamped = z.object({ createdAt: z.iso.datetime(), wordCount: z.number() })
		const note = invocation('write')
		await note.sql(z.object({}))`insert into notes (id, workspace_id, organization_id, title, created_by, version, word_count)
			values (${Bun.randomUUIDv7()}, 'w3', 'o2', 'stamped', 'u', 1, 7)`
		await note.transaction.commit()
		expect(await work.sql(Stamped)`select created_at, word_count from notes where title = 'stamped'`).toEqual([
			{ createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/), wordCount: 7 },
		])
		const counted = work.sql(z.object({ notes: z.number() }))`select count(*) as notes from notes`
		await expect(counted).rejects.toBeInstanceOf(SqlRowError)
		await expect(work.sql(z.object({ notes: z.number() }))`select count(*) as notes from notes`).rejects.toThrow(
			"ctx.sql: the column 'notes' arrives as text (Postgres sends bigint and numeric as text); cast it in the SQL (count(*)::int, ::float8) or read it with z.coerce.number()",
		)
		expect(await work.sql(z.object({ notes: z.coerce.number() }))`select count(*) as notes from notes where title = 'stamped'`).toEqual([{ notes: 1 }])
		await expect(work.sql(z.object({ title: z.number() }))`select title from notes where title = 'stamped'`).rejects.toThrow(
			"ctx.sql: row 1 does not match the row schema at 'title': invalid_type (expected number)",
		)
		await expect(work.sql(Row)`select 'a' as v_x, 'b' as "vX"`).rejects.toThrow("the columns 'v_x' and 'vX' both become the field 'vX'")
		await expect(work.transaction.commit()).rejects.toThrow('a statement of this invocation failed')
	})

	test('a generated column codegen leaves out is read here: a search ranks by the stored vector', async () => {
		const work = invocation('write')
		await work.sql(z.object({}))`insert into notes (id, workspace_id, organization_id, title, body, created_by, version)
			values (${Bun.randomUUIDv7()}, 'w1', 'o1', 'ranked', 'the quarterly budget review', 'u', 1)`
		const Hit = z.object({ title: z.string(), rank: z.number() })
		const query = 'budget review'
		expect(
			await work.sql(Hit)`select title, ts_rank(search, websearch_to_tsquery('simple', ${query}))::float8 as rank
				from notes where search @@ websearch_to_tsquery('simple', ${query}) order by rank desc`,
		).toEqual([{ title: 'ranked', rank: expect.any(Number) }])
		await work.transaction.rollback()
		expect(await notesTitled('ranked')).toBe(0)
	})

	test('a statement the database refuses fails the invocation: nothing it wrote commits', async () => {
		const work = invocation('write')
		await work.sql(z.object({}))`insert into organizations (id, name) values ('o5', 'Five')`
		await expect(work.sql(z.object({}))`insert into organizations (id, name) values ('o1', 'Again')`).rejects.toMatchObject({ sqlState: '23505' })
		await expect(work.transaction.commit()).rejects.toThrow('a statement of this invocation failed')
		const reader = invocation('read', true)
		expect(await reader.sql(Count)`select count(*)::int as n from organizations where id = 'o5'`).toEqual([{ n: 0 }])
		await reader.transaction.rollback()
	})

	test("the migration ledger: refused by name, and the runtime role's permission denied past the name rule", async () => {
		const work = invocation('write')
		await expect(work.sql(z.object({}))`delete from fabrika_migrations`).rejects.toThrow("'fabrika_migrations' at line 1 is the framework's")
		const session = await work.transaction.session()
		await expect(runApplicationStatement(session, 'delete from fabrika_migrations', [], 'write')).rejects.toMatchObject({ sqlState: '42501' })
		await expect(work.transaction.commit()).rejects.toThrow('a statement of this invocation failed')
	})
	test('a caught refusal still fails the invocation: a refused statement after a write, a refused value before any', async () => {
		const work = invocation('write')
		await work.sql(z.object({}))`insert into organizations (id, name) values ('o6', 'Six')`
		await work.sql(z.object({}))`drop table notes`.catch(() => undefined)
		await expect(work.transaction.commit()).rejects.toThrow('a statement of this invocation failed')

		const unopened = invocation('write')
		await withUndefined(unopened.sql(z.object({})), template`select ${0}`).catch(() => undefined)
		await unopened.sql(z.object({}))`insert into organizations (id, name) values ('o7', 'Seven')`
		await expect(unopened.transaction.commit()).rejects.toThrow('a statement of this invocation failed')

		const reader = invocation('read', true)
		expect(await reader.sql(Count)`select count(*)::int as n from organizations where id in ('o6', 'o7')`).toEqual([{ n: 0 }])
		await reader.transaction.rollback()
	})

	test('a caught row mismatch of UPDATE … RETURNING fails the invocation, and the update is not kept', async () => {
		const work = invocation('write')
		await work.sql(z.object({ name: z.number() }))`update workspaces set name = 'Renamed' where id = 'w1' returning name`.catch(() => undefined)
		await expect(work.transaction.commit()).rejects.toThrow('a statement of this invocation failed')
		const reader = invocation('read', true)
		expect(await reader.sql(Title)`select name as title from workspaces where id = 'w1'`).toEqual([{ title: 'Alpha' }])
		await reader.transaction.rollback()
	})

	test("a caught refusal fails a job's fenced transaction too", async () => {
		const committed = data.transaction(async (session) => {
			const sql = data.sql({ mode: 'write', check() {}, session: async () => session, fail: () => session.fail() })
			await sql(z.object({}))`insert into organizations (id, name) values ('o8', 'Eight')`
			await sql(z.object({}))`truncate notes`.catch(() => undefined)
		})
		await expect(committed).rejects.toThrow('a statement of this transaction failed')
		const reader = invocation('read', true)
		expect(await reader.sql(Count)`select count(*)::int as n from organizations where id = 'o8'`).toEqual([{ n: 0 }])
		await reader.transaction.rollback()
	})

	test("a row error names the column and the issue's kind, never a value nor the schema's own message", async () => {
		const work = invocation('read', true)
		const Rejecting = z.object({ name: z.string().refine(() => false, { error: (issue) => `Rejected value: ${String(issue.input)}` }) })
		const refused = work.sql(Rejecting)`select name from workspaces where id = 'w2'`
		await expect(refused).rejects.toThrow("ctx.sql: row 1 does not match the row schema at 'name': custom")
		await expect(work.sql(Rejecting)`select name from workspaces where id = 'w2'`).rejects.not.toThrow('Beta')
		const Nested = z.object({ data: z.record(z.string(), z.number()) })
		await expect(work.sql(Nested)`select jsonb_build_object('private-key', 'x') as data`).rejects.toThrow(
			"ctx.sql: row 1 does not match the row schema at 'data': invalid_type (expected number)",
		)
		await expect(work.sql(Nested)`select jsonb_build_object('private-key', 'x') as data`).rejects.not.toThrow('private-key')
		await work.transaction.rollback()
	})
})

describe.skipIf(opened === null)("ctx.sql.scope: the capability's whole predicate, as bound values", () => {
	const Id = z.object({ id: z.string() })
	const ids = async (scopeOf: (sql: SqlTag) => ReturnType<SqlTag['scope']>): Promise<string[]> => {
		const work = invocation('read', true)
		try {
			const rows = await work.sql(Id)`select n.id from notes n where ${scopeOf(work.sql)} and n.title = 'scoped' order by n.id`
			return rows.map((row) => row.id)
		} finally {
			await work.transaction.rollback()
		}
	}

	beforeAll(async () => {
		const writer = invocation('write')
		await writer.sql(z.object({}))`insert into notes (id, workspace_id, organization_id, title, created_by, version)
			values ('scope-1', 'w1', 'o1', 'scoped', 'u', 1), ('scope-2', 'w2', 'o1', 'scoped', 'u', 1), ('scope-3', 'w3', 'o2', 'scoped', 'u', 1)`
		await writer.transaction.commit()
	})

	test("a Ref matches its object's column and every link of its chain, so a moved container is out", async () => {
		const w1 = alice.ref('workspace', 'notes.read', 'w1', { organization: 'o1' })
		expect(await ids((sql) => sql.scope(w1, 'notes', { alias: 'n' }))).toEqual(['scope-1'])
		const stale = alice.ref('workspace', 'notes.read', 'w1', { organization: 'o2' })
		expect(await ids((sql) => sql.scope(stale, 'notes', { alias: 'n' }))).toEqual([])
		const note = alice.ref('note', 'notes.write', 'scope-2', { workspace: 'w2', organization: 'o1' })
		expect(await ids((sql) => sql.scope(note, 'notes', { alias: 'n' }))).toEqual(['scope-2'])
		const organization = alice.ref('organization', 'notes.read', 'o1')
		expect(await ids((sql) => sql.scope(organization, 'notes', { alias: 'n' }))).toEqual(['scope-1', 'scope-2'])
	})

	test("a Within matches its values, each container grant on its own column, every row for 'all' and none when empty", async () => {
		const mixed = alice.within('workspace', 'notes.read', ['w2'], [{ dimension: 'organization', values: ['o2'] }])
		expect(await ids((sql) => sql.scope(mixed, 'notes', { alias: 'n' }))).toEqual(['scope-2', 'scope-3'])
		expect(await ids((sql) => sql.scope(alice.within('organization', 'notes.read', 'all'), 'notes', { alias: 'n' }))).toEqual([
			'scope-1',
			'scope-2',
			'scope-3',
		])
		expect(await ids((sql) => sql.scope(alice.within('workspace', 'notes.read', []), 'notes', { alias: 'n' }))).toEqual([])
	})

	test('an app capability matches every row of a table ctx.db.app lists for its action, and is refused any other', async () => {
		expect(await ids((sql) => sql.scope(alice.app('notes.read'), 'notes', { alias: 'n' }))).toEqual(['scope-1', 'scope-2', 'scope-3'])
		const writer = invocation('write')
		await writer.sql(z.object({}))`insert into settings (id, value) values ('setting-1', 'a'), ('setting-2', 'b')`
		await writer.transaction.commit()
		const work = invocation('read', true)
		try {
			const settings = async (action: string) =>
				(await work.sql(Id)`select s.id from settings s where ${work.sql.scope(alice.app(action), 'settings', { alias: 's' })} order by s.id`).map((
					row,
				) => row.id)
			expect(await settings('settings.read')).toEqual(['setting-1', 'setting-2'])
			expect(() => work.sql.scope(alice.app('settings.edit'), 'settings')).toThrow('read on settings requires settings.read')
			expect(() => work.sql.scope(alice.app('notes.read'), 'settings')).toThrow('settings does not name the action')
			expect(() => work.sql.scope(alice.app('secrets.admin'), 'notes')).toThrow(
				'ctx.db.app lists it for its read action notes.read or one of its appRead (notes.export) only',
			)
			expect(() => work.sql.scope(alice.app('notes.read'), 'countries')).toThrow('an app capability does not reach countries')
		} finally {
			await work.transaction.rollback()
		}
	})

	test('the values are parameters: a value that would be SQL matches nothing', async () => {
		const hostile = alice.ref('workspace', 'notes.read', "w1' or true --", { organization: 'o1' })
		expect(await ids((sql) => sql.scope(hostile, 'notes', { alias: 'n' }))).toEqual([])
	})

	test('a table the capability does not reach, an unknown table, a bad alias and a foreign scope are refused', async () => {
		const work = invocation('read', true)
		const note = alice.ref('note', 'notes.read', 'scope-1', { workspace: 'w1', organization: 'o1' })
		expect(() => work.sql.scope(note, 'workspaces')).toThrow('a Ref of note does not reach workspaces')
		expect(() => work.sql.scope(alice.within('workspace', 'notes.read', ['w1']), 'secrets')).toThrow('a Within of workspace does not reach secrets')
		expect(() => work.sql.scope(note, 'invoices')).toThrow('invoices is not a table of src/db/tables.ts')
		expect(() => work.sql.scope(note, 'notes', { alias: 'n; drop' })).toThrow('an alias of lowercase letters')
		await work.transaction.rollback()
		const other = invocation('read', true)
		const foreign = other.sql.scope(note, 'notes', { alias: 'n' })
		const mine = invocation('read', true)
		await expect(mine.sql(Id)`select n.id from notes n where ${foreign}`).rejects.toThrow('a ctx.sql.scope(…) of another invocation or site is refused')
		await other.transaction.rollback()
		await mine.transaction.rollback()
	})
})

describe.skipIf(opened === null)("ctx.sql.scope on Postgres: a fragment marked use: 'update' or 'delete' writes under that action", () => {
	const Id = z.object({ id: z.string() })
	const Title = z.object({ id: z.string(), title: z.string() })
	const inW1 = <const A extends string>(action: A) => alice.within('workspace', action, ['w1'])
	const noteRef = <const A extends string>(action: A, id: string) => alice.ref('note', action, id, { workspace: 'w1', organization: 'o1' })
	const titles = async (work: ReturnType<typeof invocation>, prefix: string) =>
		(await work.sql(Title)`select id, title from notes where id like ${`${prefix}%`} order by id`).map((row) => `${row.id}:${row.title}`)
	const seedBlock = async (prefix: string) => {
		const writer = invocation('write')
		await writer.sql(z.object({}))`insert into notes (id, workspace_id, organization_id, title, created_by, version)
			values (${`${prefix}-a`}, 'w1', 'o1', 'before', 'u', 1), (${`${prefix}-b`}, 'w1', 'o1', 'before', 'u', 1)`
		await writer.sql(z.object({}))`insert into settings (id, value) values (${prefix}, 'before')`
		await writer.transaction.commit()
	}

	test('ON CONFLICT … DO UPDATE under the update action writes the conflicting row', async () => {
		await seedBlock('upsert')
		const work = invocation('write')
		await work.sql(Id)`insert into settings as s (id, value) values ('upsert', 'changed')
			on conflict (id) do update set value = excluded.value where ${
			work.sql.scope(alice.app('settings.edit'), 'settings', { alias: 's', use: 'update' })
		} returning id`
		await work.sql(Id)`insert into notes (id, workspace_id, organization_id, title, created_by, version)
			values ('upsert-a', 'w1', 'o1', 'changed', 'u', 1)
			on conflict (id) do update set title = excluded.title where ${
			work.sql.scope(noteRef('notes.write', 'upsert-a'), 'notes', { use: 'update' })
		} returning id`
		expect(await work.sql(z.object({ value: z.string() }))`select value from settings where id = 'upsert'`).toEqual([{ value: 'changed' }])
		expect(await titles(work, 'upsert')).toEqual(['upsert-a:changed', 'upsert-b:before'])
		await work.transaction.rollback()
	})

	test('each block of a data-modifying CTE carries its own capability, and the wrong one fails before anything is sent', async () => {
		await seedBlock('cte')
		const work = invocation('write')
		await work.sql(Id)`with changed as (
				update notes set title = 'updated' where id = 'cte-a' and ${work.sql.scope(inW1('notes.write'), 'notes', { use: 'update' })} returning id
			)
			delete from notes where id = 'cte-b' and ${work.sql.scope(inW1('notes.delete'), 'notes', { use: 'delete' })} returning id`
		expect(await titles(work, 'cte')).toEqual(['cte-a:updated'])
		await work.transaction.rollback()
		const swapped = invocation('write')
		expect(() => swapped.sql.scope(inW1('notes.delete'), 'notes', { use: 'update' })).toThrow(
			'UPDATE of notes needs its update action notes.write; the capability holds notes.delete',
		)
		await expect(swapped.transaction.commit()).rejects.toThrow('a statement of this invocation failed')
	})

	test('a read fragment and a write fragment of one table side by side: a subquery or a self-join', async () => {
		await seedBlock('self')
		const work = invocation('write')
		await work.sql(Id)`update notes set title = 'from-subquery'
			where id in (select m.id from notes m where m.id = 'self-a' and ${work.sql.scope(inW1('notes.read'), 'notes', { alias: 'm' })})
				and ${work.sql.scope(inW1('notes.write'), 'notes', { use: 'update' })} returning id`
		await work.sql(Id)`update notes set title = 'from-join' from notes m
			where notes.id = m.id and m.id = 'self-b' and ${work.sql.scope(inW1('notes.read'), 'notes', { alias: 'm' })}
				and ${work.sql.scope(inW1('notes.write'), 'notes', { use: 'update' })} returning notes.id`
		expect(await titles(work, 'self')).toEqual(['self-a:from-subquery', 'self-b:from-join'])
		await work.transaction.rollback()
	})
})

describe('a table whose rows hand out access is written only through its handles', () => {
	const sources = ['note_members']
	const refused = (text: readonly string[], mode: SqlMode = 'write', dialect: SqlDatabase = PG): string | undefined => {
		try {
			classifySql(text, mode, dialect, sources)
			return undefined
		} catch (error) {
			if (error instanceof QueryRefusedError) return error.message
			throw error
		}
	}

	test('a write naming it in any spelling is refused, on both dialects', () => {
		for (const dialect of [PG, LITE]) {
			expect(refused(parts`insert into note_members (id) values (${'m'})`, 'write', dialect)).toContain('hands out access')
			expect(refused(parts`update "NOTE_MEMBERS" set principal_id = ${'x'}`, 'write', dialect)).toContain('hands out access')
			expect(refused(parts`delete from notes where id in (select note_id from Note_Members)`, 'write', dialect)).toContain('hands out access')
			// A writing site's statement is never trusted to be a read: SQLite runs `WITH … REPLACE` as a write.
			expect(refused(parts`select note_id from note_members where principal_id = ${'x'}`, 'write', dialect)).toContain('hands out access')
		}
		expect(refused(parts`with x as (select 1) replace into note_members (id) values (${'m'})`, 'write', LITE)).toContain('hands out access')
	})

	test('a read of it on a reading site, and a write of another table, pass', () => {
		expect(refused(parts`select note_id from note_members where principal_id = ${'x'}`, 'read')).toBeUndefined()
		expect(refused(parts`update notes set title = ${'t'} where id = ${'n'}`)).toBeUndefined()
	})
})
