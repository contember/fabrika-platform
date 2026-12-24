// An insert's condition along a foreign key, against a REAL Postgres: until the insert commits, no other transaction
// changes a row its condition read, on any hop of the path, whether the row met the test or not. Skips cleanly (with a
// reason) when FABRIKA_TEST_POSTGRES_URL is unset:
//
//   docker run --rm -d --network host --tmpfs /var/lib/postgresql/data -e PGPORT=55433 -e POSTGRES_PASSWORD=postgres -e POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 postgres:17 -c listen_addresses=127.0.0.1
//   FABRIKA_TEST_POSTGRES_URL=postgres://postgres:postgres@127.0.0.1:55433/postgres bun test packages/db
//
// The URL is a credential: it is never logged.

import type { TypedColumnList } from '@fabrika/db'
import { openTestPostgres } from '@fabrika/db/testing'
import { SQL } from 'bun'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { ColumnType } from 'kysely'
import type { ConditionPolicy } from '../conditions'
import type { Database } from '../database'
import { QueryRefusedError } from '../errors'
import { bindScopedDatabaseProvisionally, dataAccessOf, type DataSite } from '../framework'
import { defineTables } from '../policy'
import { scoped } from '../store'
import { TestAuthority } from './fixtures/authority'
import { call } from './fixtures/harness'

const URL_VAR = 'FABRIKA_TEST_POSTGRES_URL'
const url = process.env[URL_VAR]
const hasPostgres = url !== undefined && url !== ''

if (!hasPostgres) {
	console.warn(`insert-paths.test.ts skipped: set ${URL_VAR} to run the Postgres-backed tests`)
}

const schema = `db_${Bun.randomUUIDv7().replaceAll('-', '').slice(-12)}`
const alice = new TestAuthority('user:alice')
let database: Database

const migration = `
create table projects (id text not null primary key, version integer not null);
create table kinds (id text not null primary key, open boolean not null);
create table labels (
	id text not null primary key,
	project_id text not null references projects (id),
	kind_id text not null references kinds (id),
	public boolean not null,
	unique (id, project_id)
);
create table tasks (
	id text not null primary key,
	project_id text not null references projects (id),
	label_id text not null references labels (id),
	title text not null,
	foreign key (label_id, project_id) references labels (id, project_id)
);
create table stamps (
	id text not null primary key,
	label_id text not null references labels (id),
	project_id text not null references projects (id),
	ok boolean not null,
	foreign key (label_id, project_id) references labels (id, project_id)
);
insert into projects (id, version) values ('p1', 1);
insert into kinds (id, open) values ('k-open', true), ('k-spare', true);
insert into labels (id, project_id, kind_id, public) values ('l-public', 'p1', 'k-open', true), ('l-spare', 'p1', 'k-spare', true);
insert into stamps (id, label_id, project_id, ok) values
	('st-on', 'l-public', 'p1', true), ('st-off', 'l-public', 'p1', false), ('st-spare', 'l-spare', 'p1', true);
`

interface DB {
	projects: { id: string; version: number }
	kinds: { id: string; open: ColumnType<boolean, boolean, boolean> }
	labels: { id: string; project_id: string; kind_id: string; public: ColumnType<boolean, boolean, boolean> }
	tasks: { id: string; project_id: string; label_id: string; title: string }
	stamps: { id: string; label_id: string; project_id: string; ok: ColumnType<boolean, boolean, boolean> }
}

const columns: TypedColumnList<DB> = {
	projects: { columns: ['id', 'version'], foreignKeys: [], notNull: ['id', 'version'] },
	kinds: { columns: ['id', 'open'], foreignKeys: [], booleans: ['open'], notNull: ['id', 'open'] },
	labels: {
		columns: ['id', 'project_id', 'kind_id', 'public'],
		foreignKeys: [
			{ columns: ['project_id'], table: 'projects', references: ['id'] },
			{ columns: ['kind_id'], table: 'kinds', references: ['id'] },
		],
		booleans: ['public'],
		notNull: ['id', 'project_id', 'kind_id', 'public'],
	},
	tasks: {
		columns: ['id', 'project_id', 'label_id', 'title'],
		foreignKeys: [
			{ columns: ['project_id'], table: 'projects', references: ['id'] },
			{ columns: ['label_id'], table: 'labels', references: ['id'] },
			{ columns: ['label_id', 'project_id'], table: 'labels', references: ['id', 'project_id'] },
		],
		notNull: ['id', 'project_id', 'label_id', 'title'],
	},
	stamps: {
		columns: ['id', 'label_id', 'project_id', 'ok'],
		foreignKeys: [
			{ columns: ['project_id'], table: 'projects', references: ['id'] },
			{ columns: ['label_id'], table: 'labels', references: ['id'] },
			{ columns: ['label_id', 'project_id'], table: 'labels', references: ['id', 'project_id'] },
		],
		booleans: ['ok'],
		notNull: ['id', 'label_id', 'project_id', 'ok'],
	},
}

const vocabulary = {
	app: 'inserts',
	dimensions: { project: {} },
	actions: { 'tasks.read': 'Read tasks', 'tasks.write': 'Write tasks' },
	roles: {},
} as const

function tablesWith(when: ConditionPolicy<keyof DB['tasks'] & string>) {
	return defineTables(vocabulary, columns)({
		projects: { scope: { dimension: 'project' }, actions: { read: 'tasks.read' }, version: 'version' },
		kinds: { scope: { reference: 'a fixed list of label kinds' }, actions: { read: 'tasks.read' } },
		labels: { scope: { child: 'projects' }, actions: { read: 'tasks.read' } },
		tasks: {
			scope: { child: 'projects' },
			actions: { read: 'tasks.read', insert: 'tasks.write' },
			insert: ['label_id', 'title'],
			when: { 'tasks.write': when },
		},
		stamps: { scope: { child: 'projects' }, actions: { read: 'tasks.read' } },
	})
}

async function admin<T>(work: (sql: SQL) => Promise<T>): Promise<T> {
	const sql = new SQL({ url, adapter: 'postgres', max: 1 })
	try {
		return await work(sql)
	} finally {
		await sql.close()
	}
}

/** Runs `statement` in a transaction of its own that waits at most 300 ms for a lock: what a concurrent writer gets. */
function concurrently(statement: string): Promise<string> {
	return admin((sql) =>
		sql.begin(async (tx) => {
			await tx.unsafe(`set local search_path to ${schema}; set local lock_timeout = '300ms'`)
			await tx.unsafe(statement)
		})
	).then(() => 'written', () => 'blocked')
}

/** Inserts a task under `when` and keeps its transaction open while `meanwhile` runs; then commits. */
async function whileInserting<T>(
	when: ConditionPolicy<keyof DB['tasks'] & string>,
	values: Record<string, unknown>,
	meanwhile: () => Promise<T>,
): Promise<T> {
	const layer = scoped(tablesWith(when))
	bindScopedDatabaseProvisionally(layer, { database, capabilities: alice })
	const data = dataAccessOf(layer)
	const transaction = data.invocation(false)
	const site: DataSite = {
		kind: 'mutation',
		unscoped: {},
		principal: 'user:alice',
		check() {
			if (transaction.ended) throw new QueryRefusedError('ended', 'this invocation has ended')
		},
		session: () => transaction.session(),
	}
	try {
		await call(Reflect.get(data.handles(site).target(alice.ref('project', 'tasks.write', 'p1'), 'on'), 'tasks'), 'insert', values)
		const result = await meanwhile()
		await transaction.commit()
		return result
	} catch (error) {
		await transaction.rollback()
		throw error
	}
}

beforeAll(async () => {
	if (!hasPostgres) return
	await admin(async (sql) => {
		await sql.unsafe(`create schema ${schema}`)
		await sql.unsafe(`set search_path to ${schema}; ${migration}`)
	})
	database = openTestPostgres({ url: url ?? '', schema, max: 2 })
})

afterAll(async () => {
	if (!hasPostgres) return
	await database.close()
	await admin((sql) => sql.unsafe(`drop schema ${schema} cascade`))
})

describe.skipIf(!hasPostgres)("an insert's condition holds the rows it read until the commit", () => {
	test('a row that the test refused under not, which a read of it would not have locked', async () => {
		const outcome = await whileInserting({ not: { 'label_id.public': { eq: false } } }, { label_id: 'l-public', title: 'one' }, async () => ({
			named: await concurrently("update labels set public = false where id = 'l-public'"),
			other: await concurrently("update labels set public = false where id = 'l-spare'"),
		}))
		expect(outcome).toEqual({ named: 'blocked', other: 'written' })
	})

	test('every hop of a path, not only the first', async () => {
		const outcome = await whileInserting({ 'label_id.kind_id.open': { eq: true } }, { label_id: 'l-public', title: 'two' }, async () => ({
			named: await concurrently("update kinds set open = false where id = 'k-open'"),
			other: await concurrently("update kinds set open = false where id = 'k-spare'"),
		}))
		expect(outcome).toEqual({ named: 'blocked', other: 'written' })
	})

	test('the row a path reached and every row of a some naming it', async () => {
		const outcome = await whileInserting(
			{ label_id: { some: { stamps: { ok: { eq: true } } } } },
			{ label_id: 'l-public', title: 'three' },
			async () => ({
				reached: await concurrently("update labels set public = false where id = 'l-public'"),
				found: await concurrently("update stamps set ok = false where id = 'st-on'"),
				removed: await concurrently("delete from stamps where id = 'st-on'"),
				moved: await concurrently("update stamps set label_id = 'l-spare' where id = 'st-on'"),
				other: await concurrently("update stamps set ok = false where id = 'st-spare'"),
				// A new row can only make a some truer: why an insert's condition takes no none.
				added: await concurrently("insert into stamps (id, label_id, project_id, ok) values ('st-new', 'l-public', 'p1', false)"),
			}),
		)
		expect(outcome).toEqual({
			reached: 'blocked',
			found: 'blocked',
			removed: 'blocked',
			moved: 'blocked',
			other: 'written',
			added: 'written',
		})
	})

	test('a row the some finds no row for is refused', async () => {
		await expect(
			whileInserting({ label_id: { some: { stamps: { id: { eq: 'st-missing' } } } } }, { label_id: 'l-spare', title: 'four' }, async () => undefined),
		).rejects.toThrow('outside what tasks.write inserts into tasks')
	})
})
