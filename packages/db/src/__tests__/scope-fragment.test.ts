// `ctx.sql.scope` on a read says what `ctx.db` says: for every way a capability reaches a table, a hand-written read under
// the fragment answers the rows `ctx.db` lists, or both refuse. Then what only hand-written SQL can do to a predicate:
// name an alias or a CTE like the table that hands out access, use it twice, keep it past the end of a grant. Every
// case runs on SQLite and, with FABRIKA_TEST_POSTGRES_URL, on Postgres:
//
//   docker run --rm -d --network host --tmpfs /var/lib/postgresql/data -e PGPORT=55433 -e POSTGRES_PASSWORD=postgres -e POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 postgres:17 -c listen_addresses=127.0.0.1
//   FABRIKA_TEST_POSTGRES_URL=postgres://postgres:postgres@127.0.0.1:55433/postgres bun test packages/db
//
// The URL is a credential: it is never logged.

import type { TypedColumnList } from '@fabrika/db'
import { openTestPostgres } from '@fabrika/db/testing'
import { SQL } from 'bun'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import type { ColumnType } from 'kysely'
import { z } from 'zod/v4'
import type { ContainerGrant } from '../capability'
import { Database } from '../database'
import { CapabilityError, NotFoundError, QueryRefusedError } from '../errors'
import { bindScopedDatabaseProvisionally, type DataAccess, dataAccessOf, type DataHandles, type DataSite, type SqlTag } from '../framework'
import { defineTables } from '../policy'
import type { SqlMode, SqlScope } from '../sql'
import { openSqlite } from '../sqlite'
import { bunSqliteStorage } from '../sqlite-bun'
import { scoped } from '../store'
import { TestAuthority } from './fixtures/authority'
import { RecordingDialect } from './fixtures/recording-dialect'

const URL_VAR = 'FABRIKA_TEST_POSTGRES_URL'
const url = process.env[URL_VAR]
const hasPostgres = url !== undefined && url !== ''

if (!hasPostgres) {
	console.warn(`scope-fragment.test.ts: the Postgres half is skipped; set ${URL_VAR} to run it`)
}

const migration = (timestamp: string) => `
create table orgs (id text not null primary key);
create table categories (id text not null primary key, public text not null);
create table projects (id text not null primary key, org_id text not null references orgs (id), name text not null, unique (id, org_id));
create table teams (id text not null primary key, org_id text not null references orgs (id), unique (id, org_id));
create table project_people (
	id text not null primary key,
	project_id text not null,
	org_id text not null,
	principal_id text not null,
	valid_until ${timestamp},
	foreign key (project_id, org_id) references projects (id, org_id)
);
create table team_people (
	id text not null primary key,
	team_id text not null,
	org_id text not null,
	principal_id text not null,
	foreign key (team_id, org_id) references teams (id, org_id)
);
create table tasks (
	id text not null primary key,
	project_id text not null,
	org_id text not null,
	team_id text,
	open boolean not null,
	title text not null,
	unique (id, project_id, org_id),
	foreign key (project_id, org_id) references projects (id, org_id),
	foreign key (team_id, org_id) references teams (id, org_id)
);
create table notes (
	id text not null primary key,
	project_id text not null,
	org_id text not null,
	category_id text references categories (id),
	draft boolean not null,
	foreign key (project_id, org_id) references projects (id, org_id)
);
create table settings (id text not null primary key, public boolean not null);
create view task_lines as select t.id, t.project_id, t.title from tasks t;
create view same_lines as select cast('line' as text) as id, t.project_id, t.title from tasks t;
`

const seed = `
delete from settings;
delete from notes;
delete from tasks;
delete from team_people;
delete from project_people;
delete from teams;
delete from projects;
delete from categories;
delete from orgs;
insert into orgs (id) values ('o1'), ('o2');
insert into categories (id, public) values ('open', 'yes'), ('closed', 'no');
insert into projects (id, org_id, name) values ('p1', 'o1', 'one'), ('p2', 'o1', 'two'), ('p3', 'o2', 'three');
insert into teams (id, org_id) values ('t1', 'o1'), ('t2', 'o1'), ('t3', 'o2');
insert into project_people (id, project_id, org_id, principal_id, valid_until) values
	('m1', 'p1', 'o1', 'user:alice', null),
	('m2', 'p2', 'o1', 'user:alice', '2020-01-01T00:00:00.000Z'),
	('m3', 'p3', 'o2', 'user:bob', null);
insert into team_people (id, team_id, org_id, principal_id) values ('s1', 't2', 'o1', 'user:alice');
insert into tasks (id, project_id, org_id, team_id, open, title) values
	('k1', 'p1', 'o1', 't1', true, 'one'),
	('k2', 'p2', 'o1', 't2', true, 'two'),
	('k3', 'p3', 'o2', 't3', true, 'three'),
	('k4', 'p2', 'o1', null, false, 'four'),
	('k5', 'p1', 'o1', null, false, 'five');
insert into notes (id, project_id, org_id, category_id, draft) values
	('n1', 'p1', 'o1', 'open', false),
	('n2', 'p1', 'o1', 'open', true),
	('n3', 'p1', 'o1', 'closed', false),
	('n4', 'p2', 'o1', 'open', false),
	('n5', 'p3', 'o2', 'open', false),
	('n6', 'p1', 'o1', null, false);
insert into settings (id, public) values ('s-public', true), ('s-private', false);
`

type Flag = ColumnType<boolean, boolean, boolean>

interface DB {
	orgs: { id: string }
	categories: { id: string; public: string }
	projects: { id: string; org_id: string; name: string }
	teams: { id: string; org_id: string }
	project_people: {
		id: string
		project_id: string
		org_id: string
		principal_id: string
		valid_until: ColumnType<Date | null, Date | null, Date | null>
	}
	team_people: { id: string; team_id: string; org_id: string; principal_id: string }
	tasks: { id: string; project_id: string; org_id: string; team_id: string | null; open: Flag; title: string }
	notes: { id: string; project_id: string; org_id: string; category_id: string | null; draft: Flag }
	settings: { id: string; public: Flag }
	task_lines: { id: string | null; project_id: string | null; title: string | null }
	same_lines: { id: string | null; project_id: string | null; title: string | null }
}

const inProject = { columns: ['project_id', 'org_id'], table: 'projects', references: ['id', 'org_id'] } as const
const inTeam = { columns: ['team_id', 'org_id'], table: 'teams', references: ['id', 'org_id'] } as const
const inOrg = { columns: ['org_id'], table: 'orgs', references: ['id'] } as const

const columns: TypedColumnList<DB, 'task_lines' | 'same_lines'> = {
	orgs: { columns: ['id'], foreignKeys: [], notNull: ['id'] },
	categories: { columns: ['id', 'public'], foreignKeys: [], notNull: ['id', 'public'] },
	projects: { columns: ['id', 'org_id', 'name'], foreignKeys: [inOrg], notNull: ['id', 'org_id', 'name'] },
	teams: { columns: ['id', 'org_id'], foreignKeys: [inOrg], notNull: ['id', 'org_id'] },
	project_people: {
		columns: ['id', 'project_id', 'org_id', 'principal_id', 'valid_until'],
		foreignKeys: [inProject],
		timestamps: ['valid_until'],
		notNull: ['id', 'project_id', 'org_id', 'principal_id'],
	},
	team_people: {
		columns: ['id', 'team_id', 'org_id', 'principal_id'],
		foreignKeys: [inTeam],
		notNull: ['id', 'team_id', 'org_id', 'principal_id'],
	},
	tasks: {
		columns: ['id', 'project_id', 'org_id', 'team_id', 'open', 'title'],
		foreignKeys: [inProject, inTeam],
		booleans: ['open'],
		notNull: ['id', 'project_id', 'org_id', 'open', 'title'],
	},
	notes: {
		columns: ['id', 'project_id', 'org_id', 'category_id', 'draft'],
		foreignKeys: [inProject, { columns: ['category_id'], table: 'categories', references: ['id'] }],
		booleans: ['draft'],
		notNull: ['id', 'project_id', 'org_id', 'draft'],
	},
	settings: { columns: ['id', 'public'], foreignKeys: [], booleans: ['public'], notNull: ['id', 'public'] },
	task_lines: { columns: ['id', 'project_id', 'title'], foreignKeys: [], view: true },
	same_lines: { columns: ['id', 'project_id', 'title'], foreignKeys: [], view: true },
}

const vocabulary = {
	app: 'scope-fragment',
	dimensions: { org: {}, project: { in: 'org' }, team: { in: 'org' }, task: { in: 'project' } },
	actions: {
		'projects.read': 'Read projects',
		'teams.read': 'Read teams',
		'tasks.read': 'Read tasks',
		'tasks.write': 'Write tasks',
		'notes.read': 'Read notes',
		'settings.read': 'Read public settings',
		'settings.audit': 'Read every setting',
		'settings.add': 'Add a setting',
	},
	relations: { member: { dimension: 'project' }, teammate: { dimension: 'team' } },
	roles: {},
} as const

const tables = defineTables(vocabulary, columns)({
	orgs: { scope: { dimension: 'org' }, actions: { read: 'projects.read' } },
	categories: { scope: { reference: 'shared note categories' }, actions: { read: 'notes.read' } },
	projects: { scope: { dimension: 'project' }, actions: { read: 'projects.read' } },
	teams: { scope: { dimension: 'team' }, actions: { read: 'teams.read' } },
	project_people: {
		scope: { child: 'projects' },
		actions: { read: 'projects.read' },
		confers: { member: { principal: 'principal_id', expires: 'valid_until' } },
	},
	team_people: { scope: { child: 'teams' }, actions: { read: 'teams.read' }, confers: { teammate: { principal: 'principal_id' } } },
	tasks: {
		scope: { dimension: 'task' },
		actions: { read: 'tasks.read', update: 'tasks.write', delete: 'tasks.write' },
		update: ['title'],
		readThrough: { team: 'team_id' },
		writeThrough: { team: ['tasks.read'] },
		reveals: { teammate: { to: 'project', actions: ['projects.read'], when: { open: { eq: true } } } },
		memberReveals: { task: { to: 'project', actions: ['projects.read'], when: { open: { eq: true } } } },
	},
	notes: {
		scope: { child: 'projects' },
		actions: { read: 'notes.read' },
		when: { 'notes.read': { draft: { eq: false }, 'category_id.public': { eq: 'yes' } } },
	},
	settings: {
		scope: { app: 'the settings of the whole desk' },
		actions: { read: ['settings.read', 'settings.audit'], insert: 'settings.add' },
		insert: ['public'],
		when: { 'settings.read': { public: { eq: true } } },
	},
	task_lines: { scope: { child: 'projects', key: 'id' }, actions: { read: 'tasks.read' } },
	same_lines: { scope: { child: 'projects', key: 'id' }, actions: { read: 'tasks.read' } },
})

const alice = new TestAuthority('user:alice')
const carol = new TestAuthority('user:carol')

/** The handles of a capability bind no such table or method: the layer's way to say `ctx.db` does not read it. */
class NoHandleError extends Error {}

async function call(handle: unknown, path: string, ...args: unknown[]): Promise<unknown> {
	const parts = path.split('.')
	const name = parts.pop() ?? ''
	const target = parts.reduce<unknown>((node, part) => (typeof node === 'object' && node !== null ? Reflect.get(node, part) : undefined), handle)
	const method: unknown = typeof target === 'object' && target !== null ? Reflect.get(target, name) : undefined
	if (typeof method !== 'function') throw new NoHandleError(`${path} is not a method of the handle`)
	return Reflect.apply(method, target, args)
}

function ids(page: unknown): string[] {
	const items: unknown = typeof page === 'object' && page !== null ? Reflect.get(page, 'items') : undefined
	return Array.isArray(items) ? items.map((row: unknown) => String(typeof row === 'object' && row !== null ? Reflect.get(row, 'id') : '')).sort() : []
}

const Id = z.strictObject({ id: z.string() })

/** One hand-written read per table: a table's name is part of a statement's text, never a value. */
const READS = {
	projects: (sql: SqlTag, scope: SqlScope) => sql(Id)`select x.id from projects x where ${scope} order by x.id`,
	tasks: (sql: SqlTag, scope: SqlScope) => sql(Id)`select x.id from tasks x where ${scope} order by x.id`,
	notes: (sql: SqlTag, scope: SqlScope) => sql(Id)`select x.id from notes x where ${scope} order by x.id`,
	task_lines: (sql: SqlTag, scope: SqlScope) => sql(Id)`select x.id from task_lines x where ${scope} order by x.id`,
	same_lines: (sql: SqlTag, scope: SqlScope) => sql(Id)`select x.id from same_lines x where ${scope} order by x.id`,
	settings: (sql: SqlTag, scope: SqlScope) => sql(Id)`select x.id from settings x where ${scope} order by x.id`,
}
type Read = keyof typeof READS
const READABLE: readonly Read[] = ['projects', 'tasks', 'notes', 'task_lines', 'same_lines', 'settings']

interface Backend {
	readonly database: Database
	exec(text: string): Promise<void>
	/** The texts of the statements sent since the last call, where the backend records them. */
	readonly sent?: () => readonly string[]
}

async function postgresAdmin<T>(work: (sql: SQL) => Promise<T>): Promise<T> {
	const sql = new SQL({ url, adapter: 'postgres', max: 1 })
	try {
		return await work(sql)
	} finally {
		await sql.close()
	}
}

const at = (dimension: string, ...values: string[]): ContainerGrant[] => [{ dimension, values }]

function suite(dialect: 'sqlite' | 'postgres', open: () => Promise<Backend>, close: () => Promise<void>): void {
	describe.skipIf(dialect === 'postgres' && !hasPostgres)(`on ${dialect}`, () => {
		let backend: Backend
		let release: () => void = () => {}

		beforeAll(async () => {
			backend = await open()
		})

		afterAll(async () => {
			release()
			await close()
		})

		beforeEach(async () => {
			await backend.exec(seed)
			release()
			release = () => {}
		})

		/** Runs `work` in one read-only invocation of `authority`'s request, with its `ctx.db` and its `ctx.sql`. */
		async function invoke<T>(authority: TestAuthority, work: (db: DataHandles, sql: SqlTag) => Promise<T>, mode: SqlMode = 'read'): Promise<T> {
			const layer = scoped(tables)
			const binding = bindScopedDatabaseProvisionally(layer, { database: backend.database, capabilities: authority })
			const data: DataAccess = dataAccessOf(layer)
			const transaction = data.invocation(mode === 'read')
			const site: DataSite = {
				kind: mode === 'read' ? 'query' : 'mutation',
				unscoped: {},
				principal: 'user:alice',
				check() {
					if (transaction.ended) throw new QueryRefusedError('ended', 'this invocation has ended')
				},
				session: () => transaction.session(),
			}
			const sql = data.sql({ mode, check() {}, session: () => transaction.session(), fail: () => {} })
			try {
				return await work(data.handles(site), sql)
			} finally {
				await transaction.rollback()
				binding.release()
			}
		}

		/** Only what says the capability does not read the table: a refusal of the guard or of the renderer is a fault here. */
		const refusedAs = (error: unknown): string => {
			if (error instanceof NoHandleError) return 'refused'
			if (error instanceof CapabilityError && (error.reason === 'out_of_reach' || error.reason === 'wrong_action')) return 'refused'
			throw error
		}

		/** What `ctx.db` lists of `table` under `capability`, by the handle its kind binds. */
		async function throughDb(db: DataHandles, authority: TestAuthority, capability: unknown, table: Read): Promise<readonly string[] | string> {
			const grant = authority.resolve(capability)
			try {
				if (grant.kind === 'app') return ids(await call(db.app(capability), `${table}.list`))
				if (grant.kind === 'within') return ids(await call(db.within(capability), `${table}.list`))
				if (grant.kind !== 'ref') throw new TypeError('the cases mint no row capability')
				const target = db.target(capability, 'on')
				if (table === `${grant.dimension}s`) {
					const row = await call(target, 'get').catch((error: unknown) => {
						if (error instanceof NotFoundError) return undefined
						throw error
					})
					return row === undefined ? [] : [grant.id]
				}
				return ids(await call(target, `${table}.list`))
			} catch (error) {
				return refusedAs(error)
			}
		}

		async function throughSql(sql: SqlTag, capability: unknown, table: Read): Promise<readonly string[] | string> {
			try {
				return (await READS[table](sql, sql.scope(capability, table, { alias: 'x' }))).map((row) => row.id)
			} catch (error) {
				return refusedAs(error)
			}
		}

		const both = (capability: unknown, authority = alice) =>
			invoke(authority, async (db, sql) => {
				const db_: Record<string, unknown> = {}
				const sql_: Record<string, unknown> = {}
				for (const table of READABLE) {
					db_[table] = await throughDb(db, authority, capability, table)
					sql_[table] = await throughSql(sql, capability, table)
				}
				return { db: db_, sql: sql_ }
			})

		const chain = { org: 'o1' }
		const forms: readonly (readonly [form: string, capability: () => unknown, expected: Partial<Record<Read, readonly string[]>>])[] = [
			['a role at the organization', () => alice.within('org', 'tasks.read', ['o1']), {
				tasks: ['k1', 'k2', 'k4', 'k5'],
				task_lines: ['k1', 'k2', 'k4', 'k5'],
			}],
			['a role everywhere', () => alice.within('project', 'tasks.read', 'all'), { tasks: ['k1', 'k2', 'k3', 'k4', 'k5'] }],
			['a role at projects and at the organization above', () => alice.within('project', 'tasks.read', ['p3'], at('org', 'o1')), {
				tasks: ['k1', 'k2', 'k3', 'k4', 'k5'],
			}],
			['a relation, one of its rows past its end', () => alice.within('project', 'tasks.read', [], [], [], ['member']), {
				tasks: ['k1', 'k5'],
				task_lines: ['k1', 'k5'],
				same_lines: ['line', 'line'],
			}],
			[
				'a relation inside one organization',
				() => alice.within('project', 'tasks.read', [], [], [], [{ relation: 'member', inside: { dimension: 'org', values: ['o2'] } }]),
				{
					tasks: [],
				},
			],
			['a role and a relation', () => alice.within('project', 'projects.read', ['p3'], [], [], ['member']), { projects: ['p1', 'p3'] }],
			['a relation whose rows reveal their project', () => alice.within('project', 'projects.read', [], [], [], ['teammate']), { projects: ['p2'] }],
			['a grant at tasks, which reveal their project', () => alice.within('project', 'projects.read', [], [], [], [], at('task', 'k1', 'k4')), {
				projects: ['p1'],
			}],
			['a grant at a team, which tasks name', () => alice.within('team', 'tasks.read', ['t1']), { tasks: ['k1'] }],
			['a relation at a team, which tasks name', () => alice.within('team', 'tasks.read', [], [], [], ['teammate']), { tasks: ['k2'] }],
			['a condition on a column and along a foreign key', () => alice.within('project', 'notes.read', ['p1', 'p3']), { notes: ['n1', 'n5'] }],
			['a relation under a condition', () => alice.within('project', 'notes.read', [], [], [], ['member']), { notes: ['n1'] }],
			['nothing', () => alice.within('project', 'tasks.read', []), { tasks: [], task_lines: [], same_lines: [] }],
			['one project', () => alice.ref('project', 'tasks.read', 'p2', chain), { tasks: ['k2', 'k4'], task_lines: ['k2', 'k4'] }],
			['one project by a relation', () => alice.ref('project', 'tasks.read', 'p1', chain, ['member']), {
				tasks: ['k1', 'k5'],
				task_lines: ['k1', 'k5'],
			}],
			['one project by a relation past its end', () => alice.ref('project', 'tasks.read', 'p2', chain, ['member']), { tasks: [], task_lines: [] }],
			['one project by a member reveal', () => alice.ref('project', 'projects.read', 'p1', chain, [], at('task', 'k1')), { projects: ['p1'] }],
			['one project by a member reveal that admits nothing', () => alice.ref('project', 'projects.read', 'p2', chain, [], at('task', 'k4')), {
				projects: [],
			}],
			['one task by the team it names', () => alice.ref('task', 'tasks.read', 'k1', { ...chain, project: 'p1' }, [], [], at('team', 't1')), {
				tasks: ['k1'],
			}],
			['one task by a team it does not name', () => alice.ref('task', 'tasks.read', 'k1', { ...chain, project: 'p1' }, [], [], at('team', 't2')), {
				tasks: [],
			}],
			['one project under a condition', () => alice.ref('project', 'notes.read', 'p1', chain), { notes: ['n1'] }],
			['an application action under a condition', () => alice.app('settings.read'), { settings: ['s-public'] }],
			['any of two application actions, one without a condition', () => alice.anyOf(['settings.read', 'settings.audit']), {
				settings: ['s-private', 's-public'],
			}],
			['an application action that only inserts', () => alice.app('settings.add'), {}],
			['an application action that only inserts beside one that reads', () => alice.anyOf(['settings.add', 'settings.read']), {
				settings: ['s-public'],
			}],
			['any of two application actions over records', () => alice.anyOf(['notes.read', 'tasks.read']), {
				notes: ['n1', 'n4', 'n5'],
				tasks: ['k1', 'k2', 'k3', 'k4', 'k5'],
			}],
		]

		test.each(forms)('%s reads through ctx.sql what ctx.db lists, of every table', async (_, capability, expected) => {
			const read = await both(capability())
			expect(read.sql).toEqual(read.db)
			expect(read.sql).toMatchObject(expected)
		})

		test('an application table is read with its read action only, on a site that writes too', async () => {
			for (const mode of ['read', 'write'] as const) {
				await invoke(alice, async (_, sql) => {
					expect(() => sql.scope(alice.app('settings.add'), 'settings')).toThrow('read on settings requires settings.read or settings.audit')
					expect(await READS.settings(sql, sql.scope(alice.app('settings.audit'), 'settings', { alias: 'x' }))).toHaveLength(2)
				}, mode)
			}
		})

		test('a stranger gets no row and a count of zero, not an error', async () => {
			const within = carol.within('project', 'tasks.read', [], [], [], ['member'])
			expect((await both(within, carol)).sql).toMatchObject({ tasks: [], task_lines: [], same_lines: [] })
			const Count = z.strictObject({ n: z.coerce.number() })
			const counted = await invoke(carol, (_, sql) => sql(Count)`select count(*) as n from tasks t where ${sql.scope(within, 'tasks', { alias: 't' })}`)
			expect(counted).toEqual([{ n: 0 }])
		})

		const byRelation = (action: string) => alice.within('project', action, [], [], [], ['member'])

		test('a statement cannot put rows of its own in the place of the table that hands out access', async () => {
			const own = await invoke(alice, async (_, sql) => {
				const scope = sql.scope(byRelation('tasks.read'), 'tasks', { alias: 't' })
				return [
					await sql(Id)`with project_people as (select 'm9' as id, 'p3' as project_id, 'o2' as org_id, 'user:alice' as principal_id, null as valid_until)
						select t.id from tasks t where ${scope} order by t.id`,
					await sql(Id)`with projects as (select 'p3' as id, 'o2' as org_id, 'mine' as name)
						select t.id from task_lines t where ${sql.scope(byRelation('tasks.read'), 'task_lines', { alias: 't' })} order by t.id`,
				].map((rows) => rows.map((row) => row.id))
			})
			expect(own).toEqual([['k1', 'k5'], ['k1', 'k5']])
		})

		test("an alias named like the table that hands out access binds neither of the two to the other's columns", async () => {
			const own = await invoke(alice, async (_, sql) => {
				const people = { alias: 'project_people' }
				return [
					await sql(Id)`select project_people.id from tasks project_people where ${
						sql.scope(byRelation('tasks.read'), 'tasks', people)
					} order by project_people.id`,
					await sql(Id)`select project_people.id from projects project_people where ${
						sql.scope(byRelation('projects.read'), 'projects', people)
					} order by project_people.id`,
					// The table itself, under its own name: its rows are read by the relation its other rows confer.
					await sql(Id)`select project_people.id from project_people where ${
						sql.scope(byRelation('projects.read'), 'project_people')
					} order by project_people.id`,
					await sql(Id)`select projects.id from task_lines projects where ${
						sql.scope(byRelation('tasks.read'), 'task_lines', { alias: 'projects' })
					} order by projects.id`,
				].map((rows) => rows.map((row) => row.id))
			})
			expect(own).toEqual([['k1', 'k5'], ['p1'], ['m1'], ['k1', 'k5']])
		})

		test('two rows of a view under one key are judged each by itself', async () => {
			const Line = z.strictObject({ id: z.string(), title: z.string() })
			const lines = await invoke(
				alice,
				(_, sql) =>
					sql(Line)`select l.id, l.title from same_lines l where ${sql.scope(byRelation('tasks.read'), 'same_lines', { alias: 'l' })} order by l.title`,
			)
			expect(lines).toEqual([{ id: 'line', title: 'five' }, { id: 'line', title: 'one' }])
		})

		test('fragments of one statement keep their own alias and values, between the values its author binds', async () => {
			const Hit = z.strictObject({ kind: z.string(), id: z.string() })
			const found = await invoke(alice, (_, sql) =>
				sql(Hit)`with wanted as (select ${'one'} as word)
					select 'project' as kind, p.id from projects p, wanted w where p.name = w.word and ${
					sql.scope(byRelation('projects.read'), 'projects', { alias: 'p' })
				}
					union all
					select 'task' as kind, t.id from tasks t join projects p on p.id = t.project_id where t.title <> ${'five'} and ${
					sql.scope(byRelation('tasks.read'), 'tasks', { alias: 't' })
				} and ${sql.scope(byRelation('projects.read'), 'projects', { alias: 'p' })}
					union all
					select 'note' as kind, n.id from notes n where ${sql.scope(alice.within('project', 'notes.read', ['p2']), 'notes', { alias: 'n' })}
					order by kind, id`)
			expect(found).toEqual([{ kind: 'note', id: 'n4' }, { kind: 'project', id: 'p1' }, { kind: 'task', id: 'k1' }])
		})

		test('the next statement of a request reads a relation again: a row deleted or ended meanwhile reaches nothing', async () => {
			await invoke(alice, async (_, sql) => {
				const scope = sql.scope(byRelation('tasks.read'), 'tasks', { alias: 'x' })
				expect(await READS.tasks(sql, scope)).toHaveLength(2)
				await backend.exec("delete from project_people where id = 'm1'")
				expect(await READS.tasks(sql, scope)).toEqual([])
			})
			await backend.exec(seed)
			await invoke(alice, async (_, sql) => {
				// The fragment is kept across the end of the grant: the clock is the statement's, not the fragment's.
				const ends = new Date(Date.now() + 400)
				await backend.exec(`update project_people set valid_until = '${ends.toISOString()}' where id = 'm1'`)
				const scope = sql.scope(byRelation('tasks.read'), 'tasks', { alias: 'x' })
				expect(await READS.tasks(sql, scope)).toHaveLength(2)
				await Bun.sleep(ends.getTime() - Date.now() + 20)
				expect(await READS.tasks(sql, scope)).toEqual([])
			})
		})

		test('a site that writes gets no such fragment, neither for its target nor for a read', async () => {
			await invoke(alice, async (_, sql) => {
				const writer = alice.ref('task', 'tasks.write', 'k1', { ...chain, project: 'p1' }, ['member'])
				const refused = "only for a read on a site that declares sql: 'read'"
				expect(() => sql.scope(writer, 'tasks', { use: 'update' })).toThrow(refused)
				expect(() => sql.scope(writer, 'tasks', { use: 'delete' })).toThrow(refused)
				expect(() => sql.scope(byRelation('tasks.read'), 'tasks')).toThrow(refused)
				expect(() => sql.scope(alice.within('project', 'notes.read', ['p1']), 'notes')).toThrow(refused)
				expect(() => sql.scope(byRelation('tasks.read'), 'task_lines')).toThrow(refused)
				// A path is no column of the table's own dimension chain, by a grant there as by a relation.
				expect(() => sql.scope(alice.within('team', 'tasks.read', ['t1']), 'tasks')).toThrow(refused)
				expect(() => sql.scope(alice.within('team', 'tasks.read', [], [], [], ['teammate']), 'tasks')).toThrow(refused)
				// A dimension that reaches the table by nothing at all is told so.
				expect(() => sql.scope(alice.within('team', 'projects.read', ['t1']), 'projects')).toThrow('a Within of team does not reach projects')
				// A grant whose own node reveals a container was never refused: its columns' rows are rendered, the revealed ones left out.
				const revealed = alice.within('project', 'projects.read', ['p3'], [], [], [], at('task', 'k1'))
				expect(ids({ items: await READS.projects(sql, sql.scope(revealed, 'projects', { alias: 'x' })) })).toEqual(['p3'])
			}, 'write')
		})
	})
}

suite('sqlite', async () => {
	const storage = bunSqliteStorage()
	storage.sql.exec(migration('text'))
	return {
		database: openSqlite(storage),
		exec: async (text) => {
			storage.sql.exec(text)
		},
	}
}, async () => {})

const schema = `db_${Bun.randomUUIDv7().replaceAll('-', '').slice(-12)}`
let postgres: Database | undefined

suite('postgres', async () => {
	await postgresAdmin((sql) => sql.unsafe(`create schema ${schema}; set search_path to ${schema}; ${migration('timestamptz')}`))
	postgres = openTestPostgres({ url: url ?? '', schema, max: 2 })
	return {
		database: postgres,
		exec: (text) =>
			postgresAdmin(async (sql) => {
				await sql.unsafe(`set search_path to ${schema}; ${text}`)
			}),
	}
}, async () => {
	await postgres?.close()
	await postgresAdmin((sql) => sql.unsafe(`drop schema if exists ${schema} cascade`))
})

test('a connection that names no schema renders what needs none, and refuses what reads another table', () => {
	const dialect = new RecordingDialect()
	const layer = scoped(tables)
	const binding = bindScopedDatabaseProvisionally(layer, { database: Database.fromDialect(dialect), capabilities: alice })
	try {
		const sql = dataAccessOf(layer).sql({ mode: 'read', check() {}, session: () => Promise.reject(new Error('nothing is sent')), fail() {} })
		expect(() => sql.scope(alice.app('settings.read'), 'settings', { alias: 's' })).not.toThrow()
		expect(() => sql.scope(alice.within('project', 'tasks.read', [], [], [], ['member']), 'tasks')).toThrow('and this connection has none')
	} finally {
		binding.release()
	}
	expect(dialect.log).toEqual([])
})
