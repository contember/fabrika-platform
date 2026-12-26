// Who reads a changed row, where an access view says it (`live.readers`, ADR-0106): the trigger marks the row, and the
// view is asked after the commit. Whether the readers named are the right ones, `live-topics.test.ts` judges by random
// writes; here is what a write never pays, what is not asked at all, and what a right taken away in the meantime does.

import { openTestPostgres } from '@fabrika/db/testing'
import { installLiveTriggers, PostgresDatabase } from '@fabrika/platform-node'
import { SQL } from 'bun'
import { afterEach, describe, expect, test } from 'bun:test'
import { z } from 'zod/v4'
import { type Database, runFixedStatement, sessionOf, type SqlDialect } from '../database'
import { DatabaseError } from '../errors'
import { liveChanges } from '../live-changes'
import { LIVE_READERS, LIVE_READERS_MS, type Told, toldOf } from '../live-readers'
import { type LiveTables, liveTables } from '../live-tables'
import { LIVE_MARKS, postgresLiveTriggers, sqliteLiveTriggers } from '../live-triggers'
import { FRAMEWORK_MIGRATIONS } from '../migrations'
import { SQLITE_FRAMEWORK_MIGRATIONS } from '../migrations-sqlite'
import { readTables } from '../policy'
import { openSqlite } from '../sqlite'
import { bunSqliteStorage } from '../sqlite-bun'

const url = process.env['FABRIKA_TEST_POSTGRES_URL']
if (url === undefined) console.info('live-readers.test.ts: the Postgres half is skipped; set FABRIKA_TEST_POSTGRES_URL to run it')

const live = liveTables(readTables(
	{
		shelves: { columns: ['id'], foreignKeys: [] },
		books: {
			columns: ['id', 'shelf_id', 'title', 'price', 'owner', 'state'],
			foreignKeys: [{ columns: ['shelf_id'], table: 'shelves', references: ['id'] }],
		},
		borrowers: { columns: ['book', 'who'], foreignKeys: [], view: true },
		maps: { columns: ['id', 'shelf_id', 'state'], foreignKeys: [{ columns: ['shelf_id'], table: 'shelves', references: ['id'] }] },
		map_makers: { columns: ['map', 'who'], foreignKeys: [], view: true },
		map_users: { columns: ['map', 'who'], foreignKeys: [], view: true },
	},
	{
		shelves: { scope: { dimension: 'shelf' }, actions: { read: 'books.read' } },
		books: {
			scope: { child: 'shelves' },
			actions: { read: ['books.read', 'price.read', 'books.browse'] },
			when: { 'books.browse': { state: { eq: 'open' } } },
			columns: { price: { read: 'price.read' } },
			access: { borrowed: { view: 'borrowers', row: 'book', principal: 'who' } },
			live: { readers: ['borrowed'], person: 'owner' },
		},
		maps: {
			scope: { child: 'shelves' },
			actions: { read: 'books.read' },
			access: { made: { view: 'map_makers', row: 'map', principal: 'who' }, used: { view: 'map_users', row: 'map', principal: 'who' } },
			relationWhen: { used: { 'books.read': { state: { eq: 'open' } } } },
			live: { readers: ['made', 'used'] },
		},
	},
	{
		dimensions: { shelf: {} },
		actions: { 'books.read': 'Read', 'books.browse': 'Browse', 'price.read': 'See the price' },
		relations: { borrowed: { dimension: 'shelf' }, made: { dimension: 'shelf' }, used: { dimension: 'shelf' } },
	},
))

const topicRows = z.array(z.object({ topic: z.string() }))

interface World {
	readonly database: Database
	/** Runs the statements in one transaction and answers what it told, as whoever delivers takes it, and how many marks it wrote. */
	readonly commit: (...statements: readonly string[]) => Promise<Told & { readonly marks: number }>
	readonly close: () => Promise<void>
}

const toldBy = (written: z.infer<typeof topicRows>) => {
	const topics = written.map((row) => row.topic)
	return { ...toldOf(live, topics), marks: topics.filter((topic) => topic.startsWith('books%') && topic.includes('=')).length }
}

const TABLES = (key: string): string =>
	`create table shelves (id text primary key);
create table books (id ${key} not null, shelf_id text not null references shelves (id), title text not null default 'T', price integer, owner text, state text not null default 'closed', unique (id, shelf_id));
create table loans (book_id ${key} not null, who text not null);
create view borrowers as select book_id as book, who from loans where 1 = 1;
create table maps (id text primary key, shelf_id text not null references shelves (id), state text not null);
create view map_makers as select id as map, 'mia' as who from maps;
create view map_users as select id as map, 'uwe' as who from maps;
insert into shelves values ('a'), ('b');`

const frameworkSql = (migrations: readonly { readonly name: string; readonly sql: string }[]): string =>
	migrations.find((migration) => migration.name.endsWith('live_changes.sql'))?.sql ?? ''

function migratedStorage(key: string, tables: LiveTables = live) {
	const storage = bunSqliteStorage()
	for (const sql of [frameworkSql(SQLITE_FRAMEWORK_MIGRATIONS), TABLES(key)]) storage.sql.exec(sql)
	for (const trigger of sqliteLiveTriggers(tables)) storage.sql.exec(trigger.sql)
	return storage
}

async function openWorldOnSqlite(key: string): Promise<World> {
	const storage = migratedStorage(key)
	return {
		database: openSqlite(storage),
		commit: async (...statements) =>
			storage.transactionSync(() => {
				for (const statement of statements) storage.sql.exec(statement)
				const told = topicRows.parse(storage.sql.exec('select topic from fabrika_live_changes').toArray())
				storage.sql.exec('delete from fabrika_live_changes')
				return toldBy(told)
			}),
		close: async () => {},
	}
}

async function openWorldOnPostgres(key: string): Promise<World> {
	const schema = `live_${Bun.randomUUIDv7().replaceAll('-', '').slice(-12)}`
	const sql = new SQL({ url, adapter: 'postgres', max: 4, connection: { search_path: schema } })
	await sql.unsafe(`create schema ${schema}`)
	for (const text of [frameworkSql(FRAMEWORK_MIGRATIONS), TABLES(key)]) await sql.unsafe(text)
	const owner = PostgresDatabase.connect(url ?? '', { max: 1 })
	await installLiveTriggers(owner, schema, postgresLiveTriggers(schema, live))
	await owner.close()
	const database = openTestPostgres({ url: url ?? '', schema, max: 2 })
	return {
		database,
		commit: async (...statements) =>
			await sql.begin(async (tx) => {
				for (const statement of statements) await tx.unsafe(statement)
				const told = topicRows.parse(await tx.unsafe('select topic from fabrika_live_changes where tx = pg_current_xact_id()'))
				return toldBy(told)
			}),
		close: async () => {
			await database.close()
			await sql.unsafe(`drop schema ${schema} cascade`)
			await sql.close()
		},
	}
}

/** `count` rows in one statement, `row` said of the number `n` of each. */
const numbered = (into: string, count: number, row: string): string =>
	`insert into ${into} with recursive c (n) as (select 1 union all select n + 1 from c where n < ${count}) select ${row} from c`
const BOOK = "insert into books (id, shelf_id) values ('1', 'a')"
const stable = (topics: readonly string[]): string[] => topics.map((topic) => topic.replace(/:[0-9a-f]{12}/, ':price')).sort()
/** Every topic of the readers `who` of a book on the shelf `a`. */
const heard = (...who: readonly string[]): string[] =>
	who.flatMap((person) => [`books%borrowed#${person}@*`, `books%borrowed#${person}@shelf/a`]).sort()

function suite(dialect: SqlDialect, open: (key: string) => Promise<World>): void {
	describe.skipIf(dialect === 'postgres' && url === undefined)(`on ${dialect}`, () => {
		const opened: World[] = []
		const worldOf = async (key = 'text'): Promise<World> => {
			const world = await open(key)
			opened.push(world)
			return world
		}
		afterEach(async () => {
			for (const world of opened.splice(0)) await world.close()
		})
		const ask = async (world: World, told: Told): Promise<string[]> =>
			stable((await Promise.all(told.marked.map((rows) => rows.topics(sessionOf(world))))).flat())
		const after = async (world: World, ...statements: readonly string[]): Promise<string[]> => await ask(world, await world.commit(...statements))

		test('each reader is named, and nobody whom the view does not list', async () => {
			const world = await worldOf()
			await world.commit("insert into loans values ('1', 'ann'), ('1', 'b/~=@#b'), ('2', 'cyril')")
			const both = heard('ann', 'b~1~0=@#b')
			expect(await after(world, BOOK)).toEqual(both)
			expect(await after(world, "update books set title = 'Two'")).toEqual(both)
			expect(await after(world, 'update books set title = title')).toEqual([])
			expect(await after(world, 'update books set price = 3')).toEqual(both.map((topic) => topic.replace('borrowed', 'borrowed:price')))
			// Of a row that moved they learn where it is. Where it was, and that it is gone, the view no longer says.
			expect(await after(world, "update books set shelf_id = 'b'")).toEqual(both.map((topic) => topic.replace('shelf/a', 'shelf/b')))
			expect(await after(world, 'delete from books')).toEqual([])
		})

		test.each(['integer', ...(dialect === 'postgres' ? ['uuid', 'bigint'] : [])])('a row is found by a key of type %s', async (type) => {
			const world = await worldOf(type)
			const id = type === 'uuid' ? "'0199f1d2-0000-7000-8000-00000000000a'" : '1234567'
			expect(await after(world, `insert into loans values (${id}, 'ann')`, `insert into books (id, shelf_id) values (${id}, 'a')`)).toEqual(heard('ann'))
		})

		test('a row is found whatever the view makes of its key', async () => {
			const world = await worldOf('integer')
			await world.commit(
				'drop view borrowers',
				"create view borrowers as select book_id + 0 as book, who from loans union select -book_id, 'nobody' from loans",
			)
			expect(await after(world, "insert into loans values (7, 'ann')", "insert into books (id, shelf_id) values (7, 'a')")).toEqual(heard('ann'))
		})

		test('a view is asked once for a transaction, however many rows and statements it had', async () => {
			const world = await worldOf()
			const told = await world.commit(
				numbered('loans', 50, "cast(n as text), 'reader' || (n % 2)"),
				numbered('books (id, shelf_id)', 50, "cast(n as text), 'a'"),
				"update books set price = 1 where id = '1'",
				"update books set title = 'Two' where id = '2'",
			)
			expect(told.marked).toHaveLength(1)
			expect(await ask(world, told)).toEqual(
				[...heard('reader0', 'reader1'), ...heard('reader1').map((topic) => topic.replace('borrowed', 'borrowed:price'))].sort(),
			)
		})

		test('of two rows that share a key, only the one that changed is told of, at its own node', async () => {
			const world = await worldOf()
			await world.commit("insert into loans values ('1', 'ann')", BOOK, "insert into books (id, shelf_id) values ('1', 'b')")
			const there = heard('ann').map((topic) => topic.replace('shelf/a', 'shelf/b'))
			expect(await after(world, "update books set title = 'Two' where shelf_id = 'b'")).toEqual(there)
			expect(await after(world, "update books set title = 'Three' where shelf_id = 'a'")).toEqual(heard('ann'))
			// One that changed twice, and changed its place between, is told of where it is now.
			await world.commit("delete from books where shelf_id = 'b'")
			expect(await after(world, "update books set title = 'Four'", "update books set shelf_id = 'b'")).toEqual(there)
		})

		test('the readers of the one row that a large statement changed hear of it', async () => {
			const world = await worldOf()
			await world.commit("insert into loans values ('1', 'ann')", numbered('books (id, shelf_id)', LIVE_MARKS.rows * 5, "cast(n as text), 'a'"))
			expect(await after(world, "update books set title = case id when '1' then 'Two' else title end")).toEqual(heard('ann'))
		})

		test('nobody is asked about an import, and nobody is named of a crowd', async () => {
			const world = await worldOf()
			const books = (count: number): string => numbered('books (id, shelf_id)', count, "cast(n as text), 'a'")
			await world.commit(numbered('loans', LIVE_READERS, "'1', 'reader' || n"))
			expect((await world.commit(books(LIVE_MARKS.rows))).marked).toHaveLength(1)
			await world.commit('delete from books')
			// The rows are still told to whoever reads them all, so a large write is not lost, only slower to some.
			for (const count of [LIVE_MARKS.rows + 1, LIVE_MARKS.rows * 5]) {
				expect(await world.commit(books(count))).toEqual({
					topics: expect.arrayContaining(['books@*', 'books@shelf/a']),
					marked: [],
					lost: null,
					gained: null,
					// Postgres writes no mark of a large statement at all; SQLite sees one row at a time.
					marks: dialect === 'postgres' ? 0 : count,
				})
				await world.commit('delete from books')
			}

			expect(await after(world, BOOK)).toHaveLength(2 * LIVE_READERS)
			await world.commit("insert into loans values ('1', 'one more')")
			expect(await after(world, "update books set title = 'Two'")).toEqual([])
		})

		test('too many rows for one view take nothing from the readers of another', async () => {
			const world = await worldOf()
			const told = await world.commit(
				numbered('maps', 2 * LIVE_MARKS.rows + 1, "cast(n as text), 'a', case n when 7 then 'open' else 'closed' end"),
			)
			expect(told.marked.map(({ view }) => view)).toEqual(['map_users'])
			expect(await ask(world, told)).toHaveLength(2)
			const later = await world.commit(
				"update maps set state = case state when 'open' then 'closed' else case id when '9' then 'open' else 'shut' end end",
			)
			expect(later.marked.map(({ view }) => view)).toEqual(['map_users'])
		})

		test('nor about a row that such a transaction wrote before the rest of it', async () => {
			const { commit } = await worldOf()
			const { topics, marked, marks } = await commit(BOOK, numbered('shelves (id)', LIVE_MARKS.topics, "'s' || n"))
			expect(marks).toBeGreaterThan(0)
			expect(topics).toContain('books@shelf/a')
			expect(marked).toEqual([])
		})

		test('rows elsewhere that share the key take nothing from the readers of the one that changed', async () => {
			const world = await worldOf()
			await world.commit(numbered('shelves', LIVE_READERS + 1, "'s' || n"), numbered('books (id, shelf_id)', LIVE_READERS + 1, "'1', 's' || n"))
			await world.commit("insert into loans values ('1', 'ann')")
			expect(await after(world, "update books set title = 'Two' where shelf_id = 's7'"))
				.toEqual(heard('ann').map((topic) => topic.replace('shelf/a', 'shelf/s7')))
		})

		test('row by row an import stops being marked too', async () => {
			const world = await worldOf()
			await world.commit(numbered('shelves', LIVE_MARKS.topics, "'s' || n"))
			const told = await world.commit(numbered('books (id, shelf_id)', LIVE_MARKS.topics, "'x' || n, 's' || n"), BOOK)
			expect(told.topics).toContain('books@shelf/a')
			expect(told.marked).toEqual([])
			// On Postgres the import was one statement, and by the last one the transaction had told enough.
			expect(told.marks).toBeLessThan(dialect === 'postgres' ? 1 : LIVE_MARKS.topics)
		})

		test('a row for one person is told to them alone, whomever else the view lists', async () => {
			const world = await worldOf()
			await world.commit("insert into loans values ('1', 'ann'), ('1', 'bob')")
			expect(await after(world, "insert into books (id, shelf_id, owner) values ('1', 'a', 'ann')")).toEqual(heard('ann'))
			expect(await after(world, "update books set owner = 'eva'")).toEqual([])
			expect(await after(world, 'update books set owner = null')).toEqual(heard('ann', 'bob'))
		})

		test('a view that fails takes no write with it, and whoever delivers learns of it', async () => {
			const world = await worldOf()
			const failing = dialect === 'postgres' ? '1 / (length(who) - 3)' : 'abs(-9223372036854775805 - length(who))'
			await world.commit('drop view borrowers', `create view borrowers as select book_id as book, who from loans where ${failing} is not null`)
			const told = await world.commit("insert into loans values ('1', 'ann')", BOOK)
			expect(told.topics).toEqual(expect.arrayContaining(['books@*', 'books@shelf/a']))
			expect(told.marked.map(({ table, view }) => [table, view])).toEqual([['books', 'borrowers']])
			expect(await ask(world, told).catch((error: unknown) => error)).toMatchObject({ name: 'DatabaseError' })
			await world.commit('drop view borrowers')
			expect(await ask(world, await world.commit("update books set title = 'Two'")).catch((error: unknown) => error)).toMatchObject({
				name: 'DatabaseError',
			})
		})

		test.if(dialect === 'postgres')('a view that takes too long is given up, and its connection takes the next question', async () => {
			const world = await worldOf()
			await world.commit("insert into loans values ('1', 'ann')", 'alter view borrowers rename to all_borrowers')
			await world.commit('create view borrowers as select book, who from all_borrowers where pg_sleep(20) is not null')
			const told = await world.commit(BOOK)
			const from = performance.now()
			expect(await ask(world, told).catch((error: unknown) => error)).toMatchObject({ name: 'DatabaseError', sqlState: '57014' })
			expect(performance.now() - from).toBeGreaterThan(LIVE_READERS_MS - 100)
			expect(performance.now() - from).toBeLessThan(15_000)
			for (let turn = 0; turn < 4; turn++) {
				expect(await runFixedStatement(sessionOf(world), "select current_setting('statement_timeout') as most", [])).not.toEqual([{ most: '2s' }])
			}
			await world.commit('drop view borrowers', 'alter view all_borrowers rename to borrowers')
			expect(await ask(world, told)).toEqual(heard('ann'))
		})

		test('a row is told of under a condition only while that still admits it, whatever marked it before', async () => {
			const world = await worldOf()
			await world.commit(BOOK)
			const browsing = async (told: Told): Promise<number> =>
				(await Promise.all(told.marked.map((rows) => rows.topics(sessionOf(world))))).flat().filter((topic) => topic.startsWith('books?')).length
			expect(await browsing(await world.commit("update books set state = 'open'", "insert into loans values ('1', 'ann')"))).toBe(2)
			// The reader never saw it open: neither before the transaction, nor after it.
			await world.commit("update books set state = 'closed'")
			expect(
				await browsing(await world.commit("update books set state = 'open'", "update books set title = 'Two'", "update books set state = 'closed'")),
			)
				.toBe(0)
			const told = await world.commit("update books set state = 'open'")
			await world.commit("update books set state = 'closed'")
			expect(await browsing(told)).toBe(0)
		})

		test('whoever lost the right by the time it is delivered is not named', async () => {
			const world = await worldOf()
			await world.commit("insert into loans values ('1', 'ann'), ('1', 'bob')")
			const told = await world.commit(BOOK)
			await world.commit("delete from loans where who = 'ann'")
			expect(await ask(world, told)).toEqual(heard('bob'))
		})
	})
}

suite('sqlite', openWorldOnSqlite)
suite('postgres', openWorldOnPostgres)

test.skipIf(url === undefined)('nor is one who lost it before the write that marked the row was committed', async () => {
	const world = await openWorldOnPostgres('text')
	const other = new SQL({ url, adapter: 'postgres', max: 1, connection: { search_path: world.database.schema ?? '' } })
	try {
		await world.commit("insert into loans values ('1', 'ann'), ('1', 'bob')")
		const topics = await other.begin(async (tx) => {
			await tx.unsafe(BOOK)
			// Confirmed to whoever took the right away, while the write that began before is still open.
			await world.commit("delete from loans where who = 'ann'")
			return topicRows.parse(await tx.unsafe('select topic from fabrika_live_changes where tx = pg_current_xact_id()')).map((row) => row.topic)
		})
		const named = await Promise.all(toldOf(live, topics).marked.map((rows) => rows.topics(sessionOf(world))))
		expect(stable(named.flat())).toEqual(heard('bob'))
	} finally {
		await other.close()
		await world.close()
	}
})

test.skipIf(url === undefined)('an end told by a key that its column takes no more is the end of everybody, and holds nothing up', async () => {
	const world = await openWorldOnPostgres('integer')
	try {
		await world.commit(BOOK, "insert into loans values (1, 'ann')")
		const loans = live['books']
		if (loans === undefined) throw new Error('no books')
		const access = [{ person: 'loan', through: { table: 'loans', key: 'book_id', column: 'who' }, when: null, columns: [], expires: null }]
		const lost = async (key: string) => await toldOf({ ...live, books: { ...loans, access } }, [`-loans.book_id.who=${key}`]).lost?.(sessionOf(world))
		expect(await lost('1')).toEqual(['ann'])
		// Written while the column was another type.
		expect(await lost('b-1')).toBeNull()
		// What is no fault of the key is tried again.
		await world.commit('drop view borrowers', 'drop table loans')
		expect(await lost('1').catch((error: unknown) => error)).toBeInstanceOf(DatabaseError)
	} finally {
		await world.close()
	}
})

test("a topic whose person or node holds the mark's sign is told as it is, and a mark of another release to nobody", () => {
	const written = ['books#a=b@*', 'books@shelf/a=b', 'books%lent=1', 'books%borrowed=a=b', 'books=1']
	const { topics, marked } = toldOf(live, written)
	expect(topics).toEqual(['books#a=b@*', 'books@shelf/a=b'])
	expect(marked).toHaveLength(1)
})

test('a view that is asked of two columns that name a person is two questions, each with a name of its own', () => {
	const maps = live['maps']
	if (maps === undefined) throw new Error('no maps')
	const [first, second] = maps.streams.flatMap(({ name, readers }) => readers === null ? [] : [{ name, readers }])
	if (first === undefined || second === undefined) throw new Error('maps have two lists of readers')
	const same = { ...first.readers, principal: 'another' }
	const streams = maps.streams.map((stream) => stream.name === second.name ? { ...stream, readers: same } : stream)
	const { marked } = toldOf({ ...live, maps: { ...maps, streams } }, [`${first.name}=1`, `${second.name}=1`])
	expect(marked.map(({ view }) => view)).toEqual([same.view, same.view])
	expect(new Set(marked.map(({ name }) => name)).size).toBe(2)
})

test('on SQLite a row of an import costs the same however much the import has told', () => {
	/** Processor time of one large statement, with the triggers of `tables`. */
	const costOf = (tables: LiveTables): number => {
		const { sql } = migratedStorage('text', tables)
		sql.exec("insert into loans values ('1', 'ann')")
		const from = process.cpuUsage()
		sql.exec(numbered('books (id, shelf_id)', 30_000, "'x' || n, 'a'"))
		const { user, system } = process.cpuUsage(from)
		return user + system
	}
	const told = Object.fromEntries(
		Object.entries(live).map(([name, table]) => [name, { ...table, streams: table.streams.filter(({ readers }) => readers === null) }]),
	)
	// Counting anew for each row makes it some 25 times as much.
	expect(costOf(live)).toBeLessThan(12 * costOf(told))
	const { sql } = migratedStorage('text')
	sql.exec(numbered('books (id, shelf_id)', LIVE_MARKS.topics * 2, "'x' || n, 'a'"))
	expect(toldOf(live, topicRows.parse(sql.exec('select topic from fabrika_live_changes').toArray()).map(({ topic }) => topic)).marked).toEqual([])
})

test('on SQLite what earlier transactions told, and nobody took yet, does not count for this one', () => {
	const { sql } = migratedStorage('text')
	sql.exec(`insert into fabrika_live_changes (topic, at, batch)
with recursive c (n) as (select 1 union all select n + 1 from c where n < ${LIVE_MARKS.topics + 100}) select 't' || n, 0, 'earlier' from c`)
	sql.exec(BOOK)
	expect(sql.exec("select topic from fabrika_live_changes where batch is null and topic = 'books%borrowed=a/1'").toArray()).toHaveLength(1)
})

test('on SQLite a look for ends names what was written by hand and reads it at one moment, so no end is there that it does not see', async () => {
	const storage = migratedStorage('text')
	const byHand = () => storage.sql.exec("insert into fabrika_live_changes (topic, at) values ('-#ann', 0) on conflict do nothing")
	let own = false
	const between: string[] = []
	const database = openSqlite({
		...storage,
		sql: {
			exec: (query, ...bindings) => {
				if (!own) between.push(query)
				return storage.sql.exec(query, ...bindings)
			},
		},
		// Somebody writes as soon as there is no transaction to wait for.
		transaction: async (work) => {
			own = true
			const answer = await storage.transaction(work)
			own = false
			byHand()
			return answer
		},
	})
	byHand()
	const changes = liveChanges()
	expect(await changes.waiting(sessionOf({ database }), changes.standing(live))).toMatchObject({ end: { written: ['-#ann'] } })
	expect(storage.sql.exec('select 1 from fabrika_live_changes where batch is null').toArray()).toHaveLength(1)
	expect(between).toEqual([])
})
