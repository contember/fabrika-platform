// An application whose open pages learn of changes (ADR-0106): letters in rooms, whom a clerk reads by a membership and
// somebody from outside by what is out. For the kit's page and audit, and for a page of the real client.

import { attachment, defineApp, defineVocabulary } from '@fabrika/app/contract'
import type { TypedColumnList } from '@fabrika/db'
import { contractLiveTables, defineTables } from '@fabrika/db/tables'
import { testDatabase as postgresDatabase } from '@fabrika/db/testing'
import { testDatabase as sqliteDatabase } from '@fabrika/db/testing-sqlite'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod/v4'
import { compileContract } from '../../contract/compile'

interface DB {
	rooms: { id: string; name: string }
	members: { id: string; room_id: string; who: string }
	letters: { id: string; room_id: string; title: string; note: string; state: string }
	stamps: { id: string; room_id: string; worth: string }
}

const inRoom = { foreignKeys: [{ columns: ['room_id'], table: 'rooms', references: ['id'] }] } as const
const columns: TypedColumnList<DB> = {
	rooms: { columns: ['id', 'name'], foreignKeys: [] },
	members: { columns: ['id', 'room_id', 'who'], ...inRoom },
	letters: { columns: ['id', 'room_id', 'title', 'note', 'state'], ...inRoom },
	stamps: { columns: ['id', 'room_id', 'worth'], ...inRoom },
}

const vocabulary = defineVocabulary({
	app: 'post',
	dimensions: { room: { members: { manage: 'post.write', list: 'post.read' } } },
	actions: { 'post.read': 'Read', 'post.write': 'Write', 'post.shown': 'See what is out' },
	relations: { works: { dimension: 'room' } },
	roles: {
		clerk: { grants: [], via: { works: ['post.read', 'post.write'] } },
		host: { grants: ['post.read', 'post.write'], member: { scope: 'room', assignableBy: ['host'] } },
		guest: { grants: ['post.shown'], member: { scope: 'room', assignableBy: ['host'] }, external: true },
	},
	realtime: true,
})
const writes = { read: 'post.read', insert: 'post.write', update: 'post.write', delete: 'post.write' } as const
export const tables = defineTables(vocabulary, columns)({
	rooms: { scope: { dimension: 'room' }, actions: { read: 'post.read', update: 'post.write' }, update: ['name'], live: false },
	members: {
		scope: { child: 'rooms' },
		actions: { read: 'post.read', delete: 'post.write' },
		confers: { works: { principal: 'who' } },
	},
	letters: {
		scope: { child: 'rooms' },
		actions: writes,
		insert: ['title', 'note', 'state'],
		update: ['title', 'note', 'state'],
		live: { published: { when: { state: { eq: 'out' } }, columns: ['title'] } },
	},
	stamps: { scope: { child: 'rooms' }, actions: writes, insert: ['worth'] },
})

const app = defineApp(vocabulary, tables)
/** For how long the answer of `soon` may be told of: long enough for a write on a slow machine. */
export const SOON_MS = 1_500

const Room = z.strictObject({ room: z.string() })
const Titles = z.strictObject({ titles: z.array(z.string()) })
const Title = z.strictObject({ title: z.string() })
const None = z.strictObject({})
const reads = { action: 'post.read', in: 'room', from: 'room' } as const
const write = { action: 'post.write', in: 'room', from: 'room' } as const
const shown = { action: 'post.shown', in: 'room', from: 'room' } as const
const titled = (rows: readonly { readonly title: string }[]) => ({ titles: rows.map(({ title }) => title).sort() })

/** What `asOf` answers. */
export const clock = { says: () => '' }

const letters = app.group({ callers: ['human'] }, (r) => ({
	list: r.query({ input: Room, output: Titles, access: reads }).handle(async ({ ctx }) => titled((await ctx.db.target.letters.list()).items)),
	/** Reads the stamps too and does not say so. */
	worth: r.query({ input: Room, output: Titles, access: reads, sql: 'read', live: { reads: ['letters'] } }).handle(async ({ ctx }) =>
		titled(await ctx.sql(Title)`select worth as title from stamps where room_id = ${ctx.target.value}`)
	),
	worthSaid: r.query({ input: Room, output: Titles, access: reads, sql: 'read', live: { reads: ['stamps'] } }).handle(async ({ ctx }) =>
		titled(await ctx.sql(Title)`select worth as title from stamps where room_id = ${ctx.target.value}`)
	),
	/** The same by a GET. */
	worthGot: r.query({ input: Room, output: Titles, access: reads, http: { method: 'GET' }, sql: 'read', live: { reads: ['letters'] } })
		.handle(async ({ ctx }) => titled(await ctx.sql(Title)`select worth as title from stamps where room_id = ${ctx.target.value}`)),
	/** Its answer is over by then, whoever asks. */
	soon: r.query({ input: Room, output: Titles, access: reads }).handle(async ({ ctx }) => {
		ctx.live.until(new Date(Date.now() + SOON_MS))
		return titled((await ctx.db.target.letters.list()).items)
	}),
	sheet: r.query({
		input: Room,
		output: attachment({ format: 'csv', filename: 'letters.csv', row: Title, maxBytes: 1_000 }),
		access: reads,
		http: { method: 'POST' },
	}).handle(async ({ ctx }) => (await ctx.db.target.letters.list()).items.map(({ title }) => ({ title }))),
	/** Of the room itself, which says `live: false`, and its letters. */
	named: r.query({ input: Room, output: Titles, access: reads }).handle(async ({ ctx }) => {
		const { name } = await ctx.db.target.get()
		return { titles: [name, ...titled((await ctx.db.target.letters.list()).items).titles] }
	}),
	/** Another answer each time, or whenever `clock` says so. */
	asOf: r.query({ input: Room, output: Titles, access: reads, live: { reads: ['letters'] } }).handle(() => ({ titles: [clock.says()] })),
	out: r.query({ input: Room, output: Titles, access: shown, sql: 'read', live: { reads: ['letters.published'] } }).handle(async ({ ctx }) =>
		titled(await ctx.sql(Title)`select title from letters where state = 'out' and room_id = ${ctx.target.value}`)
	),
	add: r.mutation({ input: z.strictObject({ room: z.string(), title: z.string(), state: z.enum(['draft', 'out']) }), output: None, access: write })
		.handle(async ({ input, ctx }) => {
			await ctx.db.target.letters.insert({ title: input.title, note: '', state: input.state })
			return {}
		}),
	remark: r.mutation({ input: z.strictObject({ room: z.string(), letter: z.string(), note: z.string() }), output: None, access: write })
		.handle(async ({ input, ctx }) => {
			await ctx.db.target.letters.update(input.letter, { note: input.note })
			return {}
		}),
	stamp: r.mutation({ input: z.strictObject({ room: z.string(), worth: z.string() }), output: None, access: write })
		.handle(async ({ input, ctx }) => {
			await ctx.db.target.stamps.insert({ worth: input.worth })
			return {}
		}),
	rename: r.mutation({
		input: z.strictObject({ room: z.string(), name: z.string() }),
		output: None,
		access: { action: 'post.write', on: 'room', from: 'room' },
	})
		.handle(async ({ input, ctx }) => {
			await ctx.db.target.update({ name: input.name })
			return {}
		}),
	dismiss: r.mutation({ input: z.strictObject({ room: z.string(), member: z.string() }), output: None, access: write })
		.handle(async ({ input, ctx }) => {
			await ctx.db.target.members.remove(input.member)
			return {}
		}),
}))
const reprint = app.cron('0 3 * * *', { actions: ['post.read', 'post.write'], sql: 'write' }).handle(async ({ ctx }) => {
	await ctx.transaction((tx) => tx.sql(None)`update stamps set worth = 'job'`)
})
export const contract = app.contract((c) => ({
	web: c.spa('/', { dir: 'dist/web', access: { member: true } }),
	api: c.rpc('/api', { letters }),
	jobs: { reprint },
}))

const migration = (strict: string) => `
CREATE TABLE rooms (id TEXT PRIMARY KEY, name TEXT NOT NULL)${strict};
CREATE TABLE members (id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms (id), who TEXT NOT NULL)${strict};
CREATE TABLE letters (id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms (id), title TEXT NOT NULL, note TEXT NOT NULL, state TEXT NOT NULL)${strict};
CREATE TABLE stamps (id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms (id), worth TEXT NOT NULL)${strict};
`

/** The databases of one test file, with the triggers a deploy puts in place, and how each is emptied and filled again. */
export async function postDatabases(label: string) {
	const directory = mkdtempSync(join(tmpdir(), 'fabrika-live-post-'))
	for (const [name, strict] of [['sqlite', ' STRICT'], ['postgres', '']] as const) {
		mkdirSync(join(directory, name))
		writeFileSync(join(directory, name, '20261225120000_rooms.sql'), migration(strict))
	}
	const live = contractLiveTables(compileContract(contract, tables))
	const sqlite = await sqliteDatabase({ migrations: join(directory, 'sqlite'), label, live })
	const postgres = await postgresDatabase({ migrations: join(directory, 'postgres'), label, live })
	return {
		sqlite: sqlite.database,
		postgres: postgres?.database ?? null,
		async close() {
			await sqlite.close()
			await postgres?.close()
			rmSync(directory, { recursive: true })
		},
	}
}

/** Two rooms: Ann works in one, Bob in both. */
export const FILLED = [
	'delete from stamps',
	'delete from letters',
	'delete from members',
	'delete from rooms',
	"insert into rooms values ('a', 'A'), ('b', 'B')",
	"insert into members values ('1', 'a', 'ann'), ('2', 'a', 'bob'), ('3', 'b', 'bob')",
	"insert into letters values ('l1', 'a', 'first', '', 'out'), ('l2', 'b', 'second', '', 'draft')",
	"insert into stamps values ('s1', 'a', 'one')",
	"delete from fabrika_live_changes where topic not like '!%'",
]
