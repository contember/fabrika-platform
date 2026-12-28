// Whose access a write gives or takes away (ADR-0106), however a row says so: a relation, by its own column or by the row
// that holds the person, with an end or a condition, the row that `caller` reads, and what `live.access` declares.

import { openTestPostgres } from '@fabrika/db/testing'
import { installLiveTriggers, PostgresDatabase } from '@fabrika/platform-node'
import { SQL } from 'bun'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { z } from 'zod/v4'
import { type Database, runFixedStatement, type Session, sessionOf, type SqlDialect } from '../database'
import { toldOf } from '../live-readers'
import { LIVE_TOPIC_BYTES, postgresLiveTriggers, sqliteLiveTriggers } from '../live-triggers'
import { FRAMEWORK_MIGRATIONS } from '../migrations'
import { SQLITE_FRAMEWORK_MIGRATIONS } from '../migrations-sqlite'
import { readTables } from '../policy'
import { openSqlite } from '../sqlite'
import { bunSqliteStorage } from '../sqlite-bun'
import { contractLiveTables, tablePolicies, withCallerAccess } from '../tables'
import { randomOf } from './fixtures/live-writes'

const url = process.env['FABRIKA_TEST_POSTGRES_URL']
if (url === undefined) console.info('live-access.test.ts: the Postgres half is skipped; set FABRIKA_TEST_POSTGRES_URL to run it')

const toShop = [{ columns: ['shop_id'], table: 'shops', references: ['id'] }]
const actions = { read: 'shop.read' }
const policies = tablePolicies(readTables(
	{
		shops: { columns: ['id', 'name'], foreignKeys: [] },
		people: { columns: ['id', 'principal_id', 'state', 'name', 'seen_at'], foreignKeys: [] },
		staff: { columns: ['id', 'shop_id', 'who', 'until', 'role', 'note'], foreignKeys: toShop, timestamps: ['until'] },
		helpers: { columns: ['id', 'shop_id', 'person_id'], foreignKeys: [...toShop, { columns: ['person_id'], table: 'people', references: ['id'] }] },
		watchers: {
			columns: ['id', 'shop_id', 'who', 'customer_id'],
			notNull: ['shop_id', 'customer_id'],
			foreignKeys: [...toShop, { columns: ['customer_id'], table: 'customers', references: ['id'] }, {
				columns: ['customer_id', 'shop_id'],
				table: 'customers',
				references: ['id', 'shop_id'],
			}],
		},
		customers: { columns: ['id', 'shop_id', 'principal_id', 'state', 'sections', 'seen_at'], foreignKeys: toShop },
		guests: { columns: ['id', 'shop_id', 'principal_id', 'leaves_at'], foreignKeys: toShop, timestamps: ['leaves_at'] },
		badges: { columns: ['id', 'shop_id', 'who'], foreignKeys: [], view: true },
		accounts: { columns: ['id', 'principal_id', 'state', 'name'], foreignKeys: [] },
		members: { columns: ['id', 'principal_id', 'state'], foreignKeys: [] },
	},
	{
		shops: { scope: { dimension: 'shop' }, actions },
		people: { scope: { app: 'who works here' }, actions, live: { ignore: ['seen_at'] } },
		staff: {
			scope: { child: 'shops' },
			actions,
			confers: { works: { principal: 'who', expires: 'until' }, leads: { principal: 'who', when: { role: { eq: 'lead' } } } },
		},
		helpers: { scope: { child: 'shops' }, actions, confers: { helps: { principal: 'person_id.principal_id' } } },
		watchers: { scope: { child: 'shops' }, actions, confers: { watches: { principal: 'who', when: { 'customer_id.state': { eq: 'active' } } } } },
		customers: {
			scope: { child: 'shops' },
			actions,
			live: { access: { person: 'principal_id', when: { state: { eq: 'active' } }, columns: ['sections'] } },
		},
		// Which rows are read says the clock, so nobody hears of them, and they give access all the same.
		guests: {
			scope: { child: 'shops' },
			actions,
			when: { 'shop.read': { leaves_at: { gt: { now: true } } } },
			live: { access: { person: 'principal_id' } },
		},
		badges: { scope: { child: 'shops' }, actions },
		// Everybody signed in reads the names, by a table that has no key of its own here.
		accounts: { scope: { reference: 'names for everybody' }, actions },
		members: { scope: { app: 'who has a card' }, actions, live: { access: { person: 'principal_id', when: { state: { eq: 'active' } } } } },
	},
	{
		dimensions: { shop: {} },
		actions: { 'shop.read': 'Read' },
		relations: {
			works: { dimension: 'shop' },
			leads: { dimension: 'shop' },
			helps: { dimension: 'shop' },
			watches: { dimension: 'shop' },
		},
	},
))
const stays = { person: 'principal_id', columns: ['state'] } as const
// An application has one of them; here both kinds of table are one.
const live = contractLiveTables({
	tables: withCallerAccess(withCallerAccess(policies, { table: 'people', ...stays }), { table: 'accounts', ...stays }),
})

const TABLES = (time: string, loose: string): string =>
	`create table shops (id text primary key, name text);
create table people (id text primary key, principal_id text, state text ${loose}, name text, seen_at text);
create table accounts (id text primary key, principal_id text, state text, name text);
create table members (id text primary key, principal_id text, state text ${loose});
create table staff (id text primary key, shop_id text not null references shops (id), who text, until ${time}, role text, note text);
create table helpers (id text primary key, shop_id text not null references shops (id), person_id text not null);
create table watchers (id text primary key, shop_id text not null references shops (id), who text not null, customer_id text not null);
create table customers (id text primary key, shop_id text not null references shops (id) on delete cascade, principal_id text, state text not null, sections text, seen_at text);
create table guests (id text primary key, shop_id text not null references shops (id), principal_id text, leaves_at ${time});
insert into shops values ('a', 'A'), ('b', 'B');
insert into people (id, principal_id, state, name) values ('p1', 'ann', null, 'Ann'), ('p2', 'bob', 'here', 'Bob'), ('p3', null, null, 'Nobody yet');`

const topicRows = z.array(z.object({ topic: z.string() }))
const frameworkSql = (migrations: readonly { readonly name: string; readonly sql: string }[]): string =>
	migrations.find((migration) => migration.name.endsWith('live_changes.sql'))?.sql ?? ''

interface World {
	readonly database: Database
	/** Runs the statements in one transaction and answers what was written down. */
	readonly commit: (...statements: readonly string[]) => Promise<string[]>
	readonly close: () => Promise<void>
}

function openOnSqlite(): World {
	const storage = bunSqliteStorage()
	for (const sql of [frameworkSql(SQLITE_FRAMEWORK_MIGRATIONS), TABLES('text', 'collate nocase')]) storage.sql.exec(sql)
	for (const trigger of sqliteLiveTriggers(live)) storage.sql.exec(trigger.sql)
	return {
		database: openSqlite(storage),
		commit: async (...statements) =>
			storage.transactionSync(() => {
				for (const statement of statements) storage.sql.exec(statement)
				const written = topicRows.parse(storage.sql.exec('select topic from fabrika_live_changes').toArray())
				storage.sql.exec('delete from fabrika_live_changes')
				return written.map((row) => row.topic)
			}),
		close: async () => {},
	}
}

async function openOnPostgres(): Promise<World> {
	const schema = `live_${Bun.randomUUIDv7().replaceAll('-', '').slice(-12)}`
	const sql = new SQL({ url, adapter: 'postgres', max: 1, connection: { search_path: schema } })
	await sql.unsafe(`create schema ${schema}`)
	const loose = "create collation loose (provider = icu, locale = 'und-u-ks-level2', deterministic = false)"
	for (const text of [loose, frameworkSql(FRAMEWORK_MIGRATIONS), TABLES('timestamptz', 'collate loose')]) await sql.unsafe(text)
	const owner = PostgresDatabase.connect(url ?? '', { max: 1 })
	await installLiveTriggers(owner, schema, postgresLiveTriggers(schema, live))
	await owner.close()
	const database = openTestPostgres({ url: url ?? '', schema, max: 1 })
	return {
		database,
		commit: async (...statements) =>
			await sql.begin(async (tx) => {
				for (const statement of statements) await tx.unsafe(statement)
				return topicRows.parse(await tx.unsafe('select topic from fabrika_live_changes where tx = pg_current_xact_id()')).map((row) => row.topic)
			}),
		close: async () => {
			await database.close()
			await sql.unsafe(`drop schema ${schema} cascade`)
			await sql.close()
		},
	}
}

const PERSONS = ['ann', 'bob', 'eva', null]
const PLACES = ['a', 'b']
const IDS = ['1', '2', '3', '4']
const ENDS = [null, '2020-01-01T00:00:00.000Z', '2030-01-01T00:00:00.000Z', '2040-01-01T00:00:00.000Z']
const NOTES = [null, 'x', 'y']
/** The tables whose rows give access, and what their columns may hold. */
const ACCESS_TABLES: readonly { readonly table: string; readonly columns: Readonly<Record<string, readonly (string | null)[]>> }[] = [
	{ table: 'staff', columns: { shop_id: PLACES, who: PERSONS, until: ENDS, role: ['lead', 'clerk', null], note: NOTES } },
	{ table: 'helpers', columns: { shop_id: PLACES, person_id: IDS } },
	{ table: 'watchers', columns: { shop_id: PLACES, who: ['ann', 'bob', 'eva'], customer_id: IDS } },
	{ table: 'customers', columns: { shop_id: PLACES, principal_id: PERSONS, state: ['active', 'invited'], sections: NOTES, seen_at: NOTES } },
	{ table: 'guests', columns: { shop_id: PLACES, principal_id: PERSONS, leaves_at: ENDS } },
	{ table: 'people', columns: { principal_id: PERSONS, state: [null, 'left', 'LEFT', 'here'], name: NOTES } },
	{ table: 'accounts', columns: { principal_id: PERSONS, state: [null, 'left', 'here'], name: NOTES } },
	{ table: 'members', columns: { principal_id: PERSONS, state: ['active', 'ACTIVE', 'gone', null] } },
]

function randomWrite(random: () => number): string {
	const one = <T>(all: readonly T[]): T => {
		const [picked = all[0]] = all.slice(Math.floor(random() * all.length))
		if (picked === undefined) throw new Error('nothing to pick from')
		return picked
	}
	const text = (value: string | null): string => value === null ? 'null' : `'${value}'`
	const { table, columns } = one(ACCESS_TABLES)
	const names = Object.keys(columns)
	const value = (name: string): string => text(one(columns[name] ?? []))
	const id = one(IDS)
	const kind = random()
	if (kind < 0.4) {
		const conflict = random() < 0.5 ? 'do nothing' : `(id) do update set ${names.map((name) => `${name} = excluded.${name}`).join(', ')}`
		return `insert into ${table} (id, ${names.join(', ')}) values ('${id}', ${names.map(value).join(', ')}) on conflict ${conflict}`
	}
	if (kind < 0.55) return `delete from ${table} where id = '${id}'`
	if (kind < 0.65) {
		const to = one(IDS)
		return `update ${table} set id = '${to}' where id = '${id}' and not exists (select 1 from ${table} where id = '${to}')`
	}
	const name = one(names)
	return `update ${table} set ${name} = ${value(name)}${random() < 0.8 ? ` where id = '${id}'` : ''}`
}

const heldRows = z.array(z.record(z.string(), z.union([z.string(), z.null()])))

interface Held {
	/** What each person has access to, and until when. */
	readonly access: ReadonlyMap<string, ReadonlyMap<string, string>>
	/** Every row that names them, as it is. */
	readonly rows: ReadonlyMap<string, string>
}

/** Who has access to what, read from the rows as the policies above state it and nothing the triggers are made of. */
async function heldNow(session: Session): Promise<Held> {
	const read = async (table: string): Promise<z.output<typeof heldRows>> => {
		const { columns } = ACCESS_TABLES.find((one) => one.table === table) ?? { columns: {} }
		const texts = ['id', ...Object.keys(columns)].map((name) => `cast(${name} as text) as ${name}`)
		return heldRows.parse(await runFixedStatement(session, `select ${texts.join(', ')} from ${table} order by id`, []))
	}
	const access = new Map<string, Map<string, string>>()
	const rows = new Map<string, string>()
	const give = (person: string | null | undefined, to: string, until: string | null | undefined = null): void => {
		if (typeof person !== 'string' || (typeof until === 'string' && until < '2021')) return
		const held = access.get(person) ?? new Map<string, string>()
		access.set(person, held)
		const [ends, had] = [until ?? 'never', held.get(to)]
		if (had === undefined || had < ends) held.set(to, ends)
	}
	const named = (person: string | null | undefined, row: unknown): void => {
		if (typeof person === 'string') rows.set(person, `${rows.get(person) ?? ''}\n${JSON.stringify(row)}`)
	}
	const people = await read('people')
	for (const row of people) {
		give(row['principal_id'], `people ${row['state']}`)
		named(row['principal_id'], row)
	}
	for (const row of await read('accounts')) {
		give(row['principal_id'], `accounts ${row['state']}`)
		named(row['principal_id'], row)
	}
	for (const row of await read('members')) {
		if (row['state']?.toLowerCase() === 'active') give(row['principal_id'], 'members')
		named(row['principal_id'], row)
	}
	for (const row of await read('staff')) {
		give(row['who'], `works ${row['shop_id']}`, row['until'])
		if (row['role'] === 'lead') give(row['who'], `leads ${row['shop_id']}`)
		named(row['who'], row)
	}
	for (const row of await read('helpers')) {
		const person = people.find((one) => one['id'] === row['person_id'])?.['principal_id']
		give(person, `helps ${row['shop_id']}`)
		named(person, row)
	}
	for (const row of await read('watchers')) {
		give(row['who'], `watches ${row['shop_id']}`)
		named(row['who'], row)
	}
	for (const row of await read('customers')) {
		if (row['state'] === 'active') give(row['principal_id'], `customers ${row['shop_id']} ${row['sections']}`)
		named(row['principal_id'], row)
	}
	for (const row of await read('guests')) {
		give(row['principal_id'], `guests ${row['shop_id']}`)
		named(row['principal_id'], row)
	}
	return { access, rows }
}

/** Who has less now than before, and who has more. */
function comparedHeld(before: Held, now: Held): { readonly less: readonly string[]; readonly more: readonly string[] } {
	const short = (had: Held, has: Held): string[] =>
		[...had.access].filter(([person, held]) => [...held].some(([to, until]) => (has.access.get(person)?.get(to) ?? '') < until)).map(([person]) =>
			person
		)
	return { less: short(before, now), more: short(now, before) }
}

function suite(dialect: SqlDialect, open: () => World | Promise<World>): void {
	describe.skipIf(dialect === 'postgres' && url === undefined)(`on ${dialect}`, () => {
		let world: World
		beforeAll(async () => {
			world = await open()
		})
		afterAll(() => world.close())
		beforeEach(() =>
			world.commit(
				'delete from staff',
				'delete from helpers',
				'delete from watchers',
				'delete from customers',
				'delete from guests',
				'delete from accounts',
				'delete from members',
			)
		)

		/** Who lost access and who gained some, as whoever delivers learns it. */
		const after = async (...statements: readonly string[]): Promise<{ readonly lost: readonly string[]; readonly gained: readonly string[] }> => {
			const written = await world.commit(...statements)
			const { topics, lost, gained } = toldOf(live, written)
			expect(topics.filter((topic) => /^[-+]/.test(topic))).toEqual([])
			expect([lost !== null, gained !== null]).toEqual(['-', '+'].map((sign) => written.some((topic) => topic.startsWith(sign))))
			const session = sessionOf(world)
			return { lost: [...await lost?.(session) ?? []].sort(), gained: [...await gained?.(session) ?? []].sort() }
		}
		const nobody = { lost: [], gained: [] }
		const lost = (...people: readonly string[]) => ({ lost: people, gained: [] })
		const gained = (...people: readonly string[]) => ({ lost: [], gained: people })

		test('a relation: its row comes, says something else, names another person or node, and goes', async () => {
			expect(await after("insert into staff values ('1', 'a', 'ann', null, 'clerk', null), ('2', 'a', null, null, 'clerk', null)")).toEqual(
				gained('ann'),
			)
			expect(await after("update staff set note = 'x'", 'update staff set who = who, shop_id = shop_id')).toEqual(nobody)
			expect(await after("update staff set who = 'bob' where id = '1'")).toEqual({ lost: ['ann'], gained: ['bob'] })
			expect(await after("update staff set who = 'eva' where id = '2'")).toEqual(gained('eva'))
			expect(await after("update staff set shop_id = 'b' where id = '1'")).toEqual({ lost: ['bob'], gained: ['bob'] })
			expect(await after('delete from staff')).toEqual(lost('bob', 'eva'))
		})

		test('a relation that ends by itself: sooner is less, later is more', async () => {
			const [soon, late] = ["'2030-01-01T00:00:00.000Z'", "'2040-01-01T00:00:00.000Z'"]
			await world.commit(`insert into staff values ('1', 'a', 'ann', ${late}, 'clerk', null)`)
			expect(await after(`update staff set until = ${soon}`)).toEqual(lost('ann'))
			expect(await after(`update staff set until = ${late}`)).toEqual(gained('ann'))
			expect(await after('update staff set until = null')).toEqual(gained('ann'))
			expect(await after(`update staff set until = ${soon}`)).toEqual(lost('ann'))
		})

		test('a relation that ended by itself long ago gives nothing and takes nothing', async () => {
			const [past, late] = ["'2020-01-01T00:00:00.000Z'", "'2040-01-01T00:00:00.000Z'"]
			expect(await after(`insert into staff values ('1', 'a', 'ann', ${past}, 'clerk', null), ('2', 'a', 'bob', ${late}, 'clerk', null)`)).toEqual(
				gained('bob'),
			)
			expect(await after("update staff set shop_id = 'b' where id = '1'")).toEqual(nobody)
			expect(await after(`update staff set until = ${late}`)).toEqual(gained('ann'))
			expect(await after(`update staff set until = ${past}`)).toEqual(lost('ann', 'bob'))
			expect(await after('delete from staff')).toEqual(nobody)
			// One that ended a moment ago counts: the clocks of a page's grant and of the database are two.
			const now = `'${new Date().toISOString()}'`
			await world.commit(`insert into staff values ('1', 'a', 'ann', ${now}, 'clerk', null)`)
			expect(await after('delete from staff')).toEqual(lost('ann'))
		})

		test('two relations of one row: the one it stops to confer is lost though it confers the other', async () => {
			await world.commit("insert into staff values ('1', 'a', 'ann', null, 'clerk', null)")
			expect(await after("update staff set role = 'lead'")).toEqual(gained('ann'))
			expect(await after("update staff set role = 'chief'")).toEqual(lost('ann'))
			expect(await after("update staff set role = 'boss'")).toEqual(nobody)
		})

		test('a relation whose person another row holds: that row is asked who it is, and its own change says so too', async () => {
			expect(await after("insert into helpers values ('1', 'a', 'p1'), ('2', 'a', 'p2'), ('3', 'a', 'p3')")).toEqual(gained('ann', 'bob'))
			expect(await after("delete from helpers where id <> '2'")).toEqual(lost('ann'))
			expect(await after("update people set seen_at = 'now' where id = 'p2'")).toEqual(nobody)
			expect(await after("update people set principal_id = 'robert' where id = 'p2'")).toEqual({ lost: ['bob'], gained: ['robert'] })
			// The person and the row that names them go together: by then nothing says who it was but the person's own row.
			expect(await after("insert into people values ('p4', 'dan', null, null, null)", "insert into helpers values ('4', 'a', 'p4')")).toEqual(
				gained('dan'),
			)
			expect(await after("delete from helpers where id = '4'", "delete from people where id = 'p4'")).toEqual(lost('dan'))
			await world.commit("update people set principal_id = 'bob' where id = 'p2'")
		})

		test('a relation whose condition reads another row counts while its own row is there', async () => {
			await world.commit("insert into customers values ('1', 'a', null, 'active', null, null)")
			expect(await after("insert into watchers values ('1', 'a', 'ann', '1')")).toEqual(gained('ann'))
			// Nobody is told of this one: no grant rests on such a relation, and its readers ask by the clock.
			expect(await after("update customers set state = 'revoked'")).toEqual(nobody)
			expect(await after('delete from watchers')).toEqual(lost('ann'))
		})

		test('a person whose row, and what names it, change together with the row that gave them access', async () => {
			await world.commit("insert into helpers values ('1', 'a', 'p1')")
			expect((await after('delete from helpers', "update people set id = 'p9' where id = 'p1'")).lost).toEqual(['ann'])
			await world.commit("update people set id = 'p1' where id = 'p9'")
		})

		test('the row `caller` reads: any other value of what a rule of it compares, as only the application knows how', async () => {
			const both = { lost: ['ann'], gained: ['ann'] }
			// What their pages show may be made of any column of it (`ctx.caller`), which takes nothing away from them.
			expect(await after("update people set name = 'Anna' where id = 'p1'", 'update people set state = state')).toEqual(gained('ann'))
			expect(await after("update people set seen_at = 'now', name = name where id = 'p1'")).toEqual(nobody)
			expect(await after("update people set state = 'LEFT' where id in ('p1', 'p3')")).toEqual(both)
			// The column's collation takes the two for one, and the rule does not.
			expect(await after("update people set state = 'left' where id = 'p1'")).toEqual(both)
			expect(await after("update people set state = null where id = 'p1'")).toEqual(both)
			expect(await after("insert into people values ('p4', 'dan', 'left', null, null)")).toEqual(gained('dan'))
			expect(await after("delete from people where id = 'p4'")).toEqual(lost('dan'))
		})

		test('a declared condition compares as the column does', async () => {
			expect(await after("insert into members values ('1', 'ann', 'ACTIVE')")).toEqual(gained('ann'))
			expect(await after("update members set state = 'Active'")).toEqual(nobody)
			expect(await after("update members set state = 'gone'")).toEqual(lost('ann'))
		})

		test('the row that `caller` reads of a table without a key', async () => {
			expect(await after("insert into accounts values ('1', 'ann', null, 'Ann'), ('2', 'bob', 'left', 'Bob'), ('3', null, null, 'Nobody yet')")).toEqual(
				gained('ann', 'bob'),
			)
			expect(await after("update accounts set name = 'X'")).toEqual(gained('ann', 'bob'))
			expect(await after('update accounts set name = name')).toEqual(nobody)
			expect(await after("update accounts set state = 'left' where id = '1'")).toEqual({ lost: ['ann'], gained: ['ann'] })
			expect(await after("update accounts set state = null where id in ('1', '2')")).toEqual({ lost: ['ann', 'bob'], gained: ['ann', 'bob'] })
			expect(await after("update accounts set principal_id = 'eva' where id = '1'")).toEqual({ lost: ['ann'], gained: ['eva'] })
			expect(await after("delete from accounts where id = '1'")).toEqual(lost('eva'))
			await world.commit('delete from accounts')
			// Of two rows for one person, the one that changes is told.
			await world.commit("insert into accounts values ('1', 'ann', null, 'Ann'), ('2', 'ann', null, 'Ann')")
			expect(await after("update accounts set state = 'left' where id = '1'")).toEqual({ lost: ['ann'], gained: ['ann'] })
			expect(await after("delete from accounts where id = '1'")).toEqual(lost('ann'))
		})

		test('what `live.access` declares: a state, what the access is to, and nothing else of the row', async () => {
			expect(await after("insert into customers values ('1', 'a', 'cyril', 'invited', 'all', null)")).toEqual(nobody)
			expect(await after("update customers set state = 'revoked'", "update customers set sections = 'none'")).toEqual(nobody)
			expect(await after("update customers set state = 'active'")).toEqual(gained('cyril'))
			expect(await after("update customers set seen_at = 'now'")).toEqual(nobody)
			expect(await after("update customers set sections = 'one'")).toEqual({ lost: ['cyril'], gained: ['cyril'] })
			// Nobody has to declare where the row lies: that is what its person reaches by it.
			expect(await after("update customers set shop_id = 'b'")).toEqual({ lost: ['cyril'], gained: ['cyril'] })
			expect(await after("update customers set shop_id = 'a', state = 'revoked'")).toEqual(lost('cyril'))
			expect(await after("update customers set shop_id = 'b'")).toEqual(nobody)
			expect(await after("update customers set shop_id = 'a', state = 'active'")).toEqual(gained('cyril'))
			expect(await after("update customers set state = 'revoked'")).toEqual(lost('cyril'))
			await world.commit("update customers set state = 'active'", "insert into shops values ('c', 'C')", "update customers set shop_id = 'c'")
			// By a foreign key's cascade too.
			expect(await after("delete from shops where id = 'c'")).toEqual(lost('cyril'))
		})

		test('a table whose rows nobody hears of still says whose access its rows give, and where', async () => {
			expect(live['guests']?.streams).toEqual([])
			expect(await after("insert into guests values ('1', 'a', 'dora', null)")).toEqual(gained('dora'))
			expect(await after("update guests set shop_id = 'b'")).toEqual({ lost: ['dora'], gained: ['dora'] })
			expect(await after('update guests set id = id')).toEqual(nobody)
			expect(await after('delete from guests')).toEqual(lost('dora'))
		})

		test("a person's id may hold any sign, and nothing written by hand reaches another table", async () => {
			expect(await after("insert into staff values ('1', 'a', 'a=b/#-~@*', null, null, null)", 'delete from staff')).toEqual({
				lost: ['a=b/#-~@*'],
				gained: ['a=b/#-~@*'],
			})
			const told = toldOf(live, ['-people.id.principal_id=p1', '-#eva', '-#'])
			expect(new Set(await told.lost?.(sessionOf(world)))).toEqual(new Set(['ann', 'eva']))
			const { gained: more } = toldOf(live, ['+people.id.name=p1', '+shops.id.name=a', '+people.id.principal_id=p1', '+'])
			expect(await more?.(sessionOf(world))).toEqual(['ann'])
		})

		test('an end by a way that this release does not know is the end of everybody, and so is what a deploy writes', async () => {
			for (const name of ['-people.id.name=p1', '-shops.id.name=a', '-', '-*']) {
				expect(await toldOf(live, ['-#ann', name]).lost?.(sessionOf(world))).toBeNull()
			}
		})

		test('what is too long to be told is nobody where it is an id, and everybody where it leads to one', async () => {
			// Not one letter many times over, which an index would compress.
			const long = Buffer.from(crypto.getRandomValues(new Uint8Array(LIVE_TOPIC_BYTES))).toString('base64url')
			const changed = async (...statements: readonly string[]) => (await world.commit(...statements)).filter((topic) => /^[-+]/.test(topic)).sort()
			expect(await changed(`insert into staff values ('1', 'a', '${long}', null, null, null)`, 'delete from staff')).toEqual([])
			expect(await changed(`insert into helpers values ('1', 'a', '${long}')`)).toEqual([])
			expect(await changed("update helpers set person_id = 'p1'")).toEqual(['+people.id.principal_id=p1', '-*'])
			expect(await changed(`update helpers set person_id = '${long}'`, 'delete from helpers')).toEqual(['-*', '-people.id.principal_id=p1'])
			// A person's row that holds such an id gives nothing to anybody.
			await world.commit(`insert into people values ('p9', '${long}', null, 'Nobody', null)`)
			expect(await toldOf(live, ['-people.id.principal_id=p9', '-people.id.principal_id=p2']).lost?.(sessionOf(world))).toEqual(['bob'])
			await world.commit("delete from people where id = 'p9'")
		})

		test('whatever is written, whoever has less by it is named, and nobody whose rows stayed as they were', async () => {
			const seed = Number(process.env['FABRIKA_TEST_SEED'] ?? Math.floor(Math.random() * 1e9))
			const random = randomOf(seed)
			await world.commit(...ACCESS_TABLES.map(({ table }) => `delete from ${table}`))
			const session = sessionOf(world)
			let before = await heldNow(session)
			const seen = { lost: 0, gained: 0 }
			for (let round = 0; round < (dialect === 'sqlite' ? 1_500 : 400); round++) {
				const statements = Array.from({ length: 1 + Math.floor(random() * 4) }, () => randomWrite(random))
				const told = await after(...statements)
				const now = await heldNow(session)
				const context = { seed, round, statements }
				const { less, more } = comparedHeld(before, now)
				seen.lost += less.length
				seen.gained += more.length
				expect({ ...context, missing: less.filter((person) => !told.lost.includes(person)) }).toEqual({ ...context, missing: [] })
				expect({ ...context, missing: more.filter((person) => !told.gained.includes(person)) }).toEqual({ ...context, missing: [] })
				const untouched = [...told.lost, ...told.gained].filter((person) => before.rows.get(person) === now.rows.get(person))
				// A row that came and went, or was changed and changed back, by statements of one transaction leaves no trace here.
				if (statements.length === 1) expect({ ...context, untouched }).toEqual({ ...context, untouched: [] })
				before = now
			}
			expect([seen.lost > 100, seen.gained > 100]).toEqual([true, true])
			await world.commit(
				'delete from people',
				"insert into people values ('p1', 'ann', null, 'Ann', null), ('p2', 'bob', 'here', 'Bob', null), ('p3', null, null, 'Nobody yet', null)",
			)
		}, 120_000)

		test('however many lose it at once, each is named', async () => {
			const many = 'insert into staff (id, shop_id, who) with recursive c (n) as (select 1 union all select n + 1 from c where n < 2500)'
			expect((await after(`${many} select 'm' || n, 'a', 'who' || n from c`)).gained).toHaveLength(2500)
			expect((await after('delete from staff')).lost).toHaveLength(2500)
			await world.commit(many.replace('staff (id, shop_id, who)', 'people (id, principal_id)') + " select 'm' || n, 'who' || n from c")
			await world.commit(many.replace('staff (id, shop_id, who)', 'helpers (id, shop_id, person_id)') + " select 'm' || n, 'a', 'm' || n from c")
			expect((await after('delete from helpers')).lost).toHaveLength(2500)
			await world.commit("delete from people where id like 'm%'")
		})
	})
}

test('a view that `caller` reads gets no trigger, which no database would take', () => {
	expect(withCallerAccess(policies, { table: 'badges', person: 'who', columns: [] })).toBe(policies)
})

suite('sqlite', openOnSqlite)
suite('postgres', openOnPostgres)
