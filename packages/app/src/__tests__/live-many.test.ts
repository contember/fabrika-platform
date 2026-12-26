// Many rows changed at once, as by an import (ADR-0106): their pages are told by one word for each node that holds them,
// and somebody from outside is told only of what is shown to them. On SQLite always, on Postgres when
// FABRIKA_TEST_POSTGRES_URL is set.

import { createClient } from '@fabrika/app/client'
import { defineApp, defineVocabulary } from '@fabrika/app/contract'
import { serve } from '@fabrika/app/implement'
import { type PersonTestCaller, testKit } from '@fabrika/app/testing'
import { type Database, scoped, type TypedColumnList } from '@fabrika/db'
import { contractLiveTables, defineTables } from '@fabrika/db/tables'
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { z } from 'zod/v4'
import { runFixedStatement, sessionOf } from '../../../db/src/database'
import { compileContract } from '../contract/compile'
import { LIVE_CONNECTION_HEADER, LIVE_NO_CONNECTION, liveTicketSchema } from '../live/protocol'
import { bootTestKit, kitContractDigest } from '../testing/kit'
import { liveDatabases } from './fixtures/live-databases'
import { Environment, KEY, keysUnder } from './fixtures/live-environment'

interface DB {
	rooms: { id: string }
	members: { id: string; room_id: string; who: string }
	letters: { id: string; room_id: string; title: string; note: string; state: string }
}

const inRoom = { foreignKeys: [{ columns: ['room_id'], table: 'rooms', references: ['id'] }] } as const
const columns: TypedColumnList<DB> = {
	rooms: { columns: ['id'], foreignKeys: [] },
	members: { columns: ['id', 'room_id', 'who'], ...inRoom },
	letters: { columns: ['id', 'room_id', 'title', 'note', 'state'], ...inRoom },
}
const vocabulary = defineVocabulary({
	app: 'archive',
	dimensions: {
		room: { members: { manage: 'post.write', list: 'post.read' } },
		letter: { in: 'room', members: { manage: 'post.write', list: 'post.read' } },
	},
	actions: { 'post.read': 'Read', 'post.write': 'Write', 'post.shown': 'See what is out' },
	relations: { works: { dimension: 'room' } },
	roles: {
		clerk: { grants: [], via: { works: ['post.read', 'post.write'] } },
		host: { grants: ['post.read', 'post.write'], member: { scope: 'room', assignableBy: ['host'] } },
		reader: { grants: ['post.read'], member: { scope: 'letter', assignableBy: ['reader'] } },
		guest: { grants: ['post.shown'], member: { scope: 'room', assignableBy: ['host'] }, external: true },
	},
	realtime: true,
})
const tables = defineTables(vocabulary, columns)({
	rooms: { scope: { dimension: 'room' }, actions: { read: 'post.read' } },
	members: { scope: { child: 'rooms' }, actions: { read: 'post.read' }, confers: { works: { principal: 'who' } } },
	letters: {
		scope: { dimension: 'letter' },
		actions: { read: 'post.read', update: 'post.write' },
		update: ['note'],
		live: { published: { when: { state: { eq: 'out' } }, columns: ['title'] } },
	},
})

const app = defineApp(vocabulary, tables)
const Letter = z.strictObject({ letter: z.string() })
const Text = z.strictObject({ text: z.string() })
const letters = app.group({ callers: ['human'] }, (r) => ({
	read: r.query({ input: Letter, output: Text, access: { action: 'post.read', on: 'letter', from: 'letter' } }).handle(async ({ ctx }) => {
		const { title, note } = await ctx.db.target.get()
		return { text: `${title}: ${note}` }
	}),
	shown: r.query({
		input: z.strictObject({ room: z.string(), letter: z.string() }),
		output: Text,
		access: { action: 'post.shown', in: 'room', from: 'room' },
		sql: 'read',
		live: { reads: ['letters.published'] },
	}).handle(async ({ input, ctx }) => {
		ctx.live.nodes('letter', [input.letter])
		const [found] = await ctx.sql(
			Text,
		)`select title as text from letters where state = 'out' and id = ${input.letter} and room_id = ${ctx.target.value}`
		return found ?? { text: '' }
	}),
}))
/** Notes every letter, renames `out` that are shown, and moves `moved` to the other room. */
let out: readonly string[] = []
let moved: readonly string[] = []
const sort = app.cron('0 3 * * *', { actions: ['post.read', 'post.write'], sql: 'write' }).handle(async ({ ctx }) => {
	await ctx.transaction(async (tx) => {
		await tx.sql(z.strictObject({}))`update letters set note = note || '.'`
		for (const id of out) await tx.sql(z.strictObject({}))`update letters set title = title || '.' where id = ${id}`
		for (const id of moved) await tx.sql(z.strictObject({}))`update letters set room_id = 'b' where id = ${id}`
	})
})
const contract = app.contract((c) => ({
	web: c.spa('/', { dir: 'dist/web', access: { member: true } }),
	api: c.rpc('/api', { letters }),
	jobs: { sort },
}))
const { sqlite, postgres, close } = await liveDatabases('live-many.test.ts', contractLiveTables(compileContract(contract, tables)), (strict) => `
CREATE TABLE rooms (id TEXT PRIMARY KEY)${strict};
CREATE TABLE members (id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms (id), who TEXT NOT NULL)${strict};
CREATE TABLE letters (id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms (id), title TEXT NOT NULL, note TEXT NOT NULL, state TEXT NOT NULL)${strict};
`)
afterAll(close)

/** What waits to be told is dropped, and the deploy's own row stays. */
const NOBODY_WAITS = "delete from fabrika_live_changes where topic not like '!%'"

function suite(name: string, database: Database | null): void {
	describe.skipIf(database === null)(`on ${name}`, () => {
		if (database === null) return
		const run = (sql: string) => runFixedStatement(sessionOf({ database }), sql, [])
		const numbers = 'with recursive t (n) as (select 1 union all select n + 1 from t where n < 1000) select'
		const start = () => {
			const kit = testKit(serve(contract, { database: scoped(tables) }), { database })
			const show = (person: PersonTestCaller) => ({
				page: kit.live(person),
				api: createClient(contract, 'api', { fetch: kit.browser(person) }).letters,
			})
			return { kit, show }
		}

		beforeEach(async () => {
			;[out, moved] = [[], []]
			for (
				const sql of [
					'delete from letters',
					'delete from members',
					'delete from rooms',
					"insert into rooms values ('a'), ('b')",
					"insert into members values ('1', 'a', 'ann')",
					// Two rooms of five hundred letters, two of each shown to the room's guest.
					`insert into letters (id, room_id, title, note, state) ${numbers}
'l' || n, case when n <= 500 then 'a' else 'b' end, 'T', 'N', case when n in (1, 2, 501, 502) then 'out' else 'draft' end from t`,
					NOBODY_WAITS,
				]
			) await run(sql)
		})

		test('one word reaches whoever reads the whole room, by a relation or by a role, and nobody who reads one letter of it', async () => {
			const { kit, show } = start()
			const ann = show(kit.testCaller([{ role: 'clerk' }], { id: 'ann' }))
			const host = show(kit.testCaller([{ role: 'host', scope: { type: 'room', value: 'a' } }], { id: 'host' }))
			const reader = show(kit.testCaller([{ role: 'reader', scope: { type: 'letter', value: 'l7' } }], { id: 'reader' }))
			for (const { page, api } of [ann, host, reader]) expect(await page.watch(api.read, { letter: 'l7' })).toEqual({ text: 'T: N' })
			await kit.runJob('sort')
			await ann.page.changed(ann.api.read)
			await host.page.changed(host.api.read)
			// Theirs says so with the next grant: a word now would be one of the other letters as well.
			await reader.page.quiet()
			// Nor is it a fault of the application.
			kit.live.audit()
			expect(await reader.api.read({ letter: 'l7' })).toEqual({ text: 'T: N.' })
			await kit.runJob('sort')
			// Nor where the same write took the letter to another room, whose letters were left alone.
			await run("delete from letters where room_id = 'b'")
			await run(NOBODY_WAITS)
			moved = ['l7']
			await kit.runJob('sort')
			expect(await reader.api.read({ letter: 'l7' })).toEqual({ text: 'T: N...' })
		})

		test('of two people from outside hears the one whose letter changed, once, and the other nothing', async () => {
			const { kit, show } = start()
			const guest = (room: string) => show(kit.testCaller([{ role: 'guest', scope: { type: 'room', value: room } }], { affiliation: 'external' }))
			const [one, other] = [guest('a'), guest('b')]
			expect(await one.page.watch(one.api.shown, { room: 'a', letter: 'l1' })).toEqual({ text: 'T' })
			expect(await other.page.watch(other.api.shown, { room: 'b', letter: 'l501' })).toEqual({ text: 'T' })
			await kit.runJob('sort')
			await one.page.quiet()
			await other.page.quiet()
			out = ['l1']
			await kit.runJob('sort')
			await one.page.changed(one.api.shown)
			await other.page.quiet()
			// Another letter shown to the same guest is not the one on their page.
			out = ['l2']
			await kit.runJob('sort')
			await one.page.quiet()
		})

		test('of a thousand letters changed inside not one message goes out, and of one that is shown one goes to whoever sees it', async () => {
			const environment = new Environment(undefined, keysUnder(kitContractDigest(compileContract(contract, tables))))
			const { kit } = bootTestKit(serve(contract, { database: scoped(tables) }), { database }, { live: environment.port(), liveKeys: KEY })
			const open = async (id: string, room: string, letter: string) => {
				const person = kit.testCaller([{ role: 'guest', scope: { type: 'room', value: room } }], { id, affiliation: 'external' })
				const answer = await kit.browser(person)('/api/letters.shown', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json', [LIVE_CONNECTION_HEADER]: LIVE_NO_CONNECTION },
					body: JSON.stringify({ room, letter }),
				})
				const { live } = z.object({ live: liveTicketSchema }).parse(await answer.json())
				const page = environment.page(id, [], undefined, true)
				environment.show(page, live.grant ?? '')
				return {
					page,
					again: () => {
						const back = environment.page(id, [], undefined, true)
						environment.show(back, live.grant ?? '')
						return back
					},
				}
			}
			const [one, other] = [await open('one', 'a', 'l1'), await open('other', 'b', 'l501')]
			await kit.runJob('sort')
			await kit.drain()
			// Neither now nor once they come back, and no word that there was something.
			expect([one.page, other.page, one.again(), other.again()].map((page) => page.heard())).toEqual([[], [], [], []])
			out = ['l1']
			await kit.runJob('sort')
			await kit.drain()
			expect(one.page.heard()).toEqual([expect.objectContaining({ type: 'changed' })])
			expect([other.page, other.again()].map((page) => page.heard())).toEqual([[], []])
		})
	})
}

suite('SQLite', sqlite)
suite('Postgres', postgres)
