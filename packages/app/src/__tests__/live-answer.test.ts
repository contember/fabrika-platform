// What a query's answer tells a page of its own freshness (ADR-0106): nothing to a request that does not ask, a grant of
// what the caller reads to a page that does, and the clock wherever a change could go untold. Against the real hub, on
// SQLite always and on Postgres when FABRIKA_TEST_POSTGRES_URL is set.

import { NotFoundError } from '@fabrika/app'
import { createClient } from '@fabrika/app/client'
import { attachment, defineApp, defineVocabulary } from '@fabrika/app/contract'
import { serve } from '@fabrika/app/implement'
import { testKit } from '@fabrika/app/testing'
import { type Database, scoped, type TypedColumnList } from '@fabrika/db'
import { contractLiveTables, defineTables } from '@fabrika/db/tables'
import { testDatabase as postgresDatabase } from '@fabrika/db/testing'
import { testDatabase as sqliteDatabase } from '@fabrika/db/testing-sqlite'
import { MemoryFileObjects } from '@fabrika/platform/testing'
import { afterAll, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod/v4'
import { runFixedStatement, sessionOf } from '../../../db/src/database'
import { liveChanges } from '../../../db/src/live-changes'
import { liveStanding } from '../../../db/src/live-triggers'
import { endLiveStanding } from '../../../platform-node/src/live-triggers'
import { compileContract } from '../contract/compile'
import { LiveAnswers, LiveQuery, type LiveReport } from '../implement/live-query'
import { LIVE_CONNECTION_HEADER, LIVE_LIMITS, LIVE_NO_CONNECTION, liveTicketSchema } from '../live/protocol'
import { gainTopic } from '../live/telling'
import { bootTestKit, kitContractDigest } from '../testing/kit'
import { Environment, KEY, keysUnder } from './fixtures/live-environment'

interface DB {
	rooms: { id: string; name: string }
	members: { id: string; room_id: string; who: string; until: Date | null }
	letters: { id: string; room_id: string; title: string; state: string }
	/** Whoever is a member of a room, a view of `members`. */
	clerks: { id: string; room_id: string; who: string }
}

const inRoom = { foreignKeys: [{ columns: ['room_id'], table: 'rooms', references: ['id'] }] } as const
const columns: TypedColumnList<DB> = {
	rooms: { columns: ['id', 'name'], foreignKeys: [] },
	members: { columns: ['id', 'room_id', 'who', 'until'], timestamps: ['until'], ...inRoom },
	letters: { columns: ['id', 'room_id', 'title', 'state'], ...inRoom },
	clerks: { columns: ['id', 'room_id', 'who'], foreignKeys: [], view: true },
}

const words = {
	app: 'notes',
	dimensions: { room: { members: { manage: 'letters.write', list: 'letters.read' } } },
	actions: { 'letters.read': 'Read letters', 'letters.write': 'Write letters' },
	relations: { works: { dimension: 'room' } },
	roles: {
		clerk: { grants: [], via: { works: ['letters.read', 'letters.write'] } },
		guest: { grants: ['letters.read'], member: { scope: 'room', assignableBy: ['host'] }, external: true },
		host: { grants: ['letters.read', 'letters.write'], member: { scope: 'room', assignableBy: ['host'] } },
	},
} as const

const vocabulary = defineVocabulary({ ...words, realtime: true })
const reads = { read: 'letters.read' } as const
const policies = {
	rooms: { scope: { dimension: 'room' }, actions: reads },
	members: { scope: { child: 'rooms' }, actions: reads, confers: { works: { principal: 'who', expires: 'until' } } },
	letters: {
		scope: { child: 'rooms' },
		actions: { ...reads, insert: 'letters.write' },
		insert: ['title', 'state'],
		live: { published: { when: { state: { eq: 'out' } }, columns: ['title'] } },
	},
	clerks: { scope: { child: 'rooms' }, actions: reads },
} as const
const tables = defineTables(vocabulary, columns)(policies)

const app = defineApp(vocabulary, tables)
const Titles = z.strictObject({ titles: z.array(z.string()) })
const Title = z.strictObject({ title: z.string() })
const Room = z.strictObject({ room: z.string() })
const ofRoom = { action: 'letters.read', in: 'room', from: 'room' } as const
const everywhere = { action: 'letters.read', over: 'room' } as const
const titled = (rows: readonly { readonly title: string }[]) => ({ titles: rows.map(({ title }) => title).sort() })

/** What happens while a query is answered, once it read. */
let meanwhile = (): void | Promise<void> => {}

const letters = app.group({ callers: ['human', 'agent'] }, (r) => ({
	of: r.query({ input: Room, output: Titles, access: ofRoom }).handle(async ({ ctx }) => titled((await ctx.db.target.letters.list()).items)),
	all: r.query({ output: Titles, access: everywhere }).handle(async ({ ctx }) => titled((await ctx.db.within.letters.list()).items)),
	some: r.query({ output: Titles, access: everywhere }).handle(async ({ ctx }) => {
		ctx.live.nodes('room', ['a'])
		return titled((await ctx.db.within.letters.list({ where: [['room_id', '=', 'a']] })).items)
	}),
	picked: r.query({ input: z.strictObject({ rooms: z.array(z.string()) }), output: Titles, access: everywhere })
		.handle(async ({ input: { rooms }, ctx }) => {
			ctx.live.nodes('room', rooms)
			return titled((await ctx.db.within.letters.list({ where: [['room_id', 'in', rooms]] })).items)
		}),
	soon: r.query({ input: Room, output: Titles, access: ofRoom }).handle(async ({ ctx }) => {
		ctx.live.until(new Date(Date.now() + 120_000))
		ctx.live.until(new Date(Date.now() + 60_000))
		return titled((await ctx.db.target.letters.list()).items)
	}),
	over: r.query({ input: Room, output: Titles, access: ofRoom }).handle(async ({ ctx }) => {
		ctx.live.until(new Date(Date.now() - 1))
		return titled((await ctx.db.target.letters.list()).items)
	}),
	never: r.query({ input: Room, output: Titles, access: ofRoom, live: false })
		.handle(async ({ ctx }) => titled((await ctx.db.target.letters.list()).items)),
	twice: r.query({ output: Titles, access: everywhere }).handle(async ({ ctx }) => {
		const titles: { title: string }[] = []
		for (const room of ['a', 'b']) {
			ctx.live.nodes('room', [room])
			titles.push(...(await ctx.db.within.letters.list({ where: [['room_id', '=', room]] })).items)
		}
		return titled(titles)
	}),
	slow: r.query({ input: Room, output: Titles, access: ofRoom }).handle(async ({ ctx }) => {
		const { items } = await ctx.db.target.letters.list()
		await meanwhile()
		return titled(items)
	}),
	people: r.query({ input: Room, output: Titles, access: ofRoom })
		.handle(async ({ ctx }) => titled((await ctx.db.target.clerks.list()).items.map(({ who }) => ({ title: who })))),
	named: r.query({ output: Titles, access: everywhere, sql: 'read', live: { reads: ['letters'] } })
		.handle(async ({ ctx }) => {
			const { id } = ctx.principal
			const theirs = await ctx.sql(Title)`select title from letters
				where room_id in (select room_id from members where who = ${id} union all select 'c' where ${id} = 'host')`
			return titled(theirs)
		}),
	viewed: r.query({ input: Room, output: Titles, access: ofRoom, live: { reads: ['clerks'] } })
		.handle(async ({ ctx }) => titled((await ctx.db.target.letters.list()).items)),
	shown: r.query({ input: Room, output: Titles, access: everywhere, sql: 'read', live: { reads: ['letters.published'] } })
		.handle(async ({ input: { room }, ctx }) => {
			ctx.live.nodes('room', [room])
			const theirs = ctx.sql.scope(ctx.within, 'letters')
			return titled(await ctx.sql(Title)`select title from letters where state = 'out' and room_id = ${room} and ${theirs}`)
		}),
	both: r.query({ output: Titles, access: everywhere, sql: 'read', live: { reads: ['letters.published'] } }).handle(async ({ ctx }) => {
		const out = await ctx.sql(Title)`select title from letters where state = 'out' and ${ctx.sql.scope(ctx.within, 'letters')}`
		const { items } = await ctx.db.within.letters.list({ where: [['room_id', '=', 'b']] })
		return titled([...out, ...items])
	}),
	written: r.query({ input: Room, output: Titles, access: ofRoom, sql: 'read', live: { reads: ['letters'] } }).handle(async ({ ctx }) => {
		const mine = await ctx.sql(Title)`select title from letters where ${ctx.sql.scope(ctx.target, 'letters')}`
		return titled([...mine, ...(await ctx.members.list()).map(({ principalId }) => ({ title: principalId }))])
	}),
	silent: r.query({ input: Room, output: Titles, access: ofRoom, unscoped: { letters: 'read' } })
		.handle(async ({ ctx }) => titled((await ctx.db.unscoped.letters.list({ where: [['room_id', '=', 'a']] })).items)),
	said: r.query({ input: Room, output: Titles, access: ofRoom, unscoped: { letters: 'read' }, live: { reads: ['letters'] } })
		.handle(async ({ ctx }) => titled((await ctx.db.unscoped.letters.list({ where: [['room_id', '=', 'a']] })).items)),
	move: r.query({
		input: z.strictObject({ from: z.string(), to: z.string() }),
		output: Titles,
		access: { capabilities: { from: { ...ofRoom, from: 'from' }, to: { ...ofRoom, from: 'to' } } },
	}).handle(() => ({ titles: [] })),
	sheet: r.query({ output: attachment({ format: 'csv', filename: 'letters.csv', row: Title, maxBytes: 1_000 }), access: everywhere })
		.handle(async ({ ctx }) => {
			ctx.live.nodes('room', ['a'])
			ctx.live.until(new Date())
			return (await ctx.db.within.letters.list()).items.map(({ title }) => ({ title }))
		}),
	/** It says what one of the two tables it reads is. */
	half: r.query({ input: Room, output: Titles, access: ofRoom, unscoped: { letters: 'read', members: 'read' }, live: { reads: ['letters'] } })
		.handle(async ({ ctx }) => {
			const theirs = await ctx.db.unscoped.members.list({ where: [['room_id', '=', 'a']] })
			const { items } = await ctx.db.unscoped.letters.list({ where: [['room_id', '=', 'a']] })
			return titled([...items, ...theirs.items.map(({ who }) => ({ title: who }))])
		}),
	staff: r.query({ input: Room, output: Titles, access: ofRoom })
		.handle(async ({ ctx }) => titled((await ctx.members.list()).map(({ principalId }) => ({ title: principalId })))),
	idle: r.query({ input: Room, output: Titles, access: ofRoom }).handle(() => ({ titles: [] })),
	none: r.query({ input: Room, output: Titles, access: ofRoom }).handle(() => {
		throw new NotFoundError('No letters.')
	}),
	add: r.mutation({
		input: z.strictObject({ room: z.string(), title: z.string() }),
		output: z.strictObject({}),
		access: { ...ofRoom, action: 'letters.write' },
	})
		.handle(async ({ input, ctx }) => {
			await ctx.db.target.letters.insert({ title: input.title, state: 'draft' })
			return {}
		}),
}))
const contract = app.contract((c) => ({
	web: c.spa('/', { dir: 'dist/web', access: { member: true } }),
	api: c.rpc('/api', { letters }),
}))
/** The keys of an application that serves it. */
const keys = keysUnder(kitContractDigest(compileContract(contract, tables)))

/** The same tables where every person's own row is one of a view. */
const byView = (() => {
	const own = defineApp(vocabulary, tables, { caller: { table: 'clerks', principal: 'who', missing: 'No room.' } })
	const group = own.group({ callers: ['human', 'agent'] }, (r) => ({
		of: r.query({ input: Room, output: Titles, access: ofRoom }).handle(async ({ ctx }) => titled((await ctx.db.target.letters.list()).items)),
		plain: r.query({ input: Room, output: Titles, access: ofRoom, caller: false })
			.handle(async ({ ctx }) => titled((await ctx.db.target.letters.list()).items)),
	}))
	return serve(own.contract((c) => ({ web: c.spa('/', { dir: 'dist/web', access: { member: true } }), api: c.rpc('/api', { letters: group }) })), {
		database: scoped(tables),
	})
})()

/** The same tables where every person's own row is one whose changes are told to nobody. */
const quietTables = defineTables(vocabulary, columns)({ ...policies, members: { ...policies.members, live: false } })
const quietly = (() => {
	const own = defineApp(vocabulary, quietTables, { caller: { table: 'members', principal: 'who', missing: 'No room.' } })
	const group = own.group({ callers: ['human', 'agent'] }, (r) => ({
		of: r.query({ input: Room, output: Titles, access: ofRoom }).handle(({ ctx }) => ({ titles: [ctx.caller.id] })),
	}))
	return own.contract((c) => ({ web: c.spa('/', { dir: 'dist/web', access: { member: true } }), api: c.rpc('/api', { letters: group }) }))
})()

/** The same application before it turned `realtime` on. */
const before = (() => {
	const plain = defineVocabulary(words)
	const plainTables = defineTables(plain, columns)({
		rooms: { scope: { dimension: 'room' }, actions: reads },
		members: { scope: { child: 'rooms' }, actions: reads, confers: { works: { principal: 'who', expires: 'until' } } },
		letters: { scope: { child: 'rooms' }, actions: { ...reads, insert: 'letters.write' }, insert: ['title', 'state'] },
		clerks: policies.clerks,
	})
	const old = defineApp(plain, plainTables)
	const group = old.group({ callers: ['human', 'agent'] }, (r) => ({
		of: r.query({ input: Room, output: Titles, access: ofRoom }).handle(async ({ ctx }) => titled((await ctx.db.target.letters.list()).items)),
	}))
	return serve(old.contract((c) => ({ web: c.spa('/', { dir: 'dist/web', access: { member: true } }), api: c.rpc('/api', { letters: group }) })), {
		database: scoped(plainTables),
	})
})()

const migration = (strict: string, time: string) => `
CREATE TABLE rooms (id TEXT PRIMARY KEY, name TEXT NOT NULL)${strict};
CREATE TABLE members (id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms (id), who TEXT NOT NULL, until ${time})${strict};
CREATE TABLE letters (id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms (id), title TEXT NOT NULL, state TEXT NOT NULL)${strict};
CREATE VIEW clerks AS SELECT id, room_id, who FROM members;
`
const directory = mkdtempSync(join(tmpdir(), 'fabrika-live-answer-'))
for (const [name, strict, time] of [['sqlite', ' STRICT', 'TEXT'], ['postgres', '', 'TIMESTAMPTZ']] as const) {
	mkdirSync(join(directory, name))
	writeFileSync(join(directory, name, '20261225120000_rooms.sql'), migration(strict, time))
}
const live = contractLiveTables(compileContract(contract, tables))
const label = 'live-answer.test.ts'
const sqlite = await sqliteDatabase({ migrations: join(directory, 'sqlite'), label, live })
const postgres = await postgresDatabase({ migrations: join(directory, 'postgres'), label, live })
afterAll(async () => {
	await sqlite.close()
	await postgres?.close()
	rmSync(directory, { recursive: true })
})

const jsonBody = { 'Content-Type': 'application/json' }
const envelopeSchema = z.strictObject({ result: Titles, live: liveTicketSchema.optional() })
type Fetch = (url: string, init: RequestInit) => Promise<Response>

/** The answer of `api.letters.<name>`, asked for by a page that waits for changes. */
async function ask(fetch: Fetch, name: string, input: unknown = {}, connection: string | null = LIVE_NO_CONNECTION) {
	const headers = { ...jsonBody, ...(connection === null ? {} : { [LIVE_CONNECTION_HEADER]: connection }) }
	const response = await fetch(`/api/letters.${name}`, { method: 'POST', body: JSON.stringify(input), headers })
	const text = await response.text()
	expect([response.status, text]).toEqual([200, expect.any(String)])
	const { result, live: ticket } = envelopeSchema.parse(JSON.parse(text))
	const grant = ticket?.grant === undefined ? null : keys.read(ticket.grant)
	return { text, titles: result.titles, ticket, grant }
}

/** `names` as a grant of `principal` carries them, which also hears of what they gain. */
const told = (principal: string, ...names: readonly string[]) => keys.topics([gainTopic(principal), ...names]).sort()

function suite(name: string, database: Database | null): void {
	describe.skipIf(database === null)(`on ${name}`, () => {
		if (database === null) return
		const run = async (sql: string) => await runFixedStatement(sessionOf({ database }), sql, [])
		/** What says whose triggers stand is `topic` from now on, or nothing does. */
		const stands = async (topic: string | null) => {
			await run("delete from fabrika_live_changes where topic like '!%'")
			if (topic === null) return
			const row = name === 'SQLite' ? `(batch, topic, at) values ('', '${topic}', ${Date.now()})` : `(tx, topic) values ('0', '${topic}')`
			await run(`insert into fabrika_live_changes ${row}`)
		}
		/** One migration of a deploy, as its runner applies it: it tells of nothing that `statement` does. */
		const migrates = async (statement: string) => {
			await sessionOf({ database }).transaction(async (session) => {
				if (name === 'Postgres') {
					const [{ schema }] = z.tuple([z.object({ schema: z.string() })]).parse(await runFixedStatement(session, 'select current_schema() as schema', []))
					for (const sql of ['set local fabrika.live_off = on', statement, endLiveStanding(schema)]) await runFixedStatement(session, sql, [])
					return
				}
				await runFixedStatement(session, statement, [])
				await runFixedStatement(session, 'delete from fabrika_live_changes where batch is null', [])
				const stood = "update fabrika_live_changes set topic = '!' where batch = '' and topic <> '!' returning topic"
				if ((await runFixedStatement(session, stood, [])).length === 0) return
				await runFixedStatement(session, `insert into fabrika_live_changes (topic, at) values ('-*', ${Date.now()})`, [])
			})
		}
		const start = () => {
			const environment = new Environment(undefined, keys)
			const { kit } = bootTestKit(serve(contract, { database: scoped(tables) }), { database }, { live: environment.port(), liveKeys: KEY })
			const person = (id: string) => kit.browser(kit.testCaller([{ role: 'clerk' }], { id }))
			return { environment, kit, ann: person('ann'), person }
		}

		beforeEach(async () => {
			meanwhile = () => {}
			for (
				const sql of [
					'delete from letters',
					'delete from members',
					'delete from rooms',
					"insert into rooms values ('a', 'A'), ('b', 'B'), ('c', 'C')",
					"insert into members values ('1', 'a', 'ann', null), ('2', 'b', 'ann', null), ('3', 'c', 'bob', null)",
					"insert into letters values ('l1', 'a', 'first', 'out'), ('l2', 'b', 'second', 'draft'), ('l3', 'c', 'third', 'out')",
					"delete from fabrika_live_changes where topic not like '!%'",
				]
			) await run(sql)
		})

		test('a request that names no connection is answered as before `realtime`, byte for byte', async () => {
			const old = testKit(before, { database })
			const { kit, ann } = start()
			const asked = { method: 'POST', body: JSON.stringify({ room: 'a' }), headers: jsonBody }
			const [then, now] = [
				await old.browser(old.testCaller([{ role: 'clerk' }], { id: 'ann' }))('/api/letters.of', asked),
				await ann('/api/letters.of', asked),
			]
			expect([now.status, await now.text()]).toEqual([200, '{"result":{"titles":["first"]}}'])
			expect([then.status, await then.text()]).toEqual([200, '{"result":{"titles":["first"]}}'])
			expect([...now.headers]).toEqual([...then.headers])
			// Anything else in the header is no connection either.
			for (const other of ['', 'not a connection', '--']) {
				expect((await ask(ann, 'of', { room: 'a' }, other)).text).toBe('{"result":{"titles":["first"]}}')
			}
			await kit.drain()
		})

		test('a page gets a grant of what the answer was read from, which names nothing', async () => {
			const { environment, ann, person } = start()
			const asked = Date.now()
			const { titles, ticket, grant, text } = await ask(ann, 'all')
			expect(titles).toEqual(['first', 'second'])
			expect([...grant?.topics ?? []].sort()).toEqual(told('ann', 'letters@room/a', 'letters@room/b'))
			expect(grant).toMatchObject({ principal: 'ann', external: false })
			expect(grant?.startedAt).toBeWithin(asked, Date.now() + 1)
			expect(Object.keys(ticket ?? {}).sort()).toEqual(['for', 'grant'])
			// As long as the token at most, whose end is a whole second, and five minutes in any case.
			expect(ticket?.for).toBeWithin(1, LIVE_LIMITS.grantMs + 1)
			expect((grant?.until ?? 1) % 1_000).toBe(0)
			// A change is one the answer may lack from before its first read on.
			let read = 0
			meanwhile = () => {
				read = Date.now()
				return Bun.sleep(20)
			}
			expect((await ask(ann, 'slow', { room: 'a' })).grant?.startedAt).toBeWithin(asked, read + 1)
			const told_ = text.slice(text.indexOf('"live"'))
			expect(told_ + Buffer.from(ticket?.grant ?? '', 'base64url').toString()).not.toMatch(/letters|members|works|room/)
			// What a page brings back later is its connection's name.
			expect((await ask(ann, 'of', { room: 'a' }, environment.page('ann', []).id)).grant?.topics.length).toBe(2)
			expect((await ask(person('eve'), 'all')).grant?.topics).toEqual(told('eve'))
		})

		test('the hub tells the page of a letter in its rooms and of no other', async () => {
			const { environment, kit, ann, person } = start()
			const [page, stranger] = [environment.page('ann', []), environment.page('bob', [])]
			environment.show(page, (await ask(ann, 'all')).ticket?.grant ?? '')
			environment.show(stranger, (await ask(person('bob'), 'all')).ticket?.grant ?? '')
			const add = async (fetch: Fetch, room: string) => {
				expect((await fetch('/api/letters.add', { method: 'POST', body: JSON.stringify({ room, title: 'new' }), headers: jsonBody })).status).toBe(200)
				await kit.drain()
			}
			await add(ann, 'a')
			expect([page.heard(), stranger.heard()]).toEqual([[expect.objectContaining({ type: 'changed', topics: keys.topics(['letters@room/a']) })], []])
			await add(person('bob'), 'c')
			expect([page.heard(), stranger.heard()]).toMatchObject([[], [{ type: 'changed' }]])
			// One person's grant is nobody else's.
			environment.show(stranger, (await ask(ann, 'all')).ticket?.grant ?? '')
			await add(ann, 'b')
			expect(stranger.heard().filter(({ type }) => type === 'changed')).toEqual([])
		})

		test('a deploy that changes nothing but who may read ends every grant of the release before it', async () => {
			const { environment, kit, ann } = start()
			const page = environment.page('ann', [])
			const { ticket } = await ask(ann, 'all')
			// It writes no migration and the same triggers stand, so nobody's access ends, and the hub remembers what it knew.
			const artifact = compileContract(contract, tables)
			const roles = Object.fromEntries(Object.entries(artifact.roles).filter(([role]) => role !== 'clerk'))
			const narrower = { ...artifact, roles }
			expect(liveStanding(contractLiveTables(narrower))).toBe(liveStanding(live))
			environment.restart(keysUnder(kitContractDigest(narrower)))
			environment.show(page, ticket?.grant ?? '')
			expect(page.heard()).toEqual([{ type: 'stale', grants: [ticket?.grant ?? ''] }])
			await ann('/api/letters.add', { method: 'POST', body: JSON.stringify({ room: 'a', title: 'new' }), headers: jsonBody })
			await kit.drain()
			expect(page.heard()).toEqual([])
		})

		test('an id the database does not know says the same as one the caller may not read', async () => {
			const { ann } = start()
			const picked = async (...rooms: readonly string[]) => {
				const { ticket, grant } = await ask(ann, 'picked', { rooms })
				return { ticket: Object.keys(ticket ?? {}).sort(), topics: [...grant?.topics ?? []].sort() }
			}
			expect(await picked('a', 'b')).toEqual({ ticket: ['for', 'grant'], topics: told('ann', 'letters@room/a', 'letters@room/b') })
			const some = { ticket: ['for', 'grant', 'poll'], topics: told('ann', 'letters@room/a') }
			expect([await picked('a', 'c'), await picked('a', 'nowhere')]).toEqual([some, some])
			const none = { ticket: ['for', 'grant', 'poll'], topics: told('ann') }
			expect([await picked('c'), await picked('nowhere')]).toEqual([none, none])
			// Nor does it say how many of them there are.
			const many = Array.from({ length: 600 }, (_, index) => `nowhere${index}`)
			expect(await picked('a', ...many)).toEqual(none)
		})

		test('somebody else on the way there changes nothing', async () => {
			const { kit, ann } = start()
			// An agent of hers holds no connection; an answer that is no success tells nothing.
			const owner = kit.testCaller([{ role: 'clerk' }], { id: 'ann' })
			const { token } = await kit.agentGrant(owner)
			const agent: Fetch = (url, init) =>
				kit.fetch(url, { ...init, headers: { ...jsonBody, [LIVE_CONNECTION_HEADER]: LIVE_NO_CONNECTION, Authorization: `Bearer ${token}` } })
			expect((await ask(agent, 'of', { room: 'a' })).text).toBe('{"result":{"titles":["first"]}}')
			const headers = { ...jsonBody, [LIVE_CONNECTION_HEADER]: LIVE_NO_CONNECTION }
			for (
				const [path, body, status] of [['none', { room: 'a' }, 404], ['of', { room: 'c' }, 403], ['of', { rom: 'a' }, 400], ['add', {
					room: 'a',
					title: 't',
				}, 200]] as const
			) {
				const answer = await ann(`/api/letters.${path}`, { method: 'POST', body: JSON.stringify(body), headers })
				const text = await answer.text()
				expect([path, answer.status, Object.keys(z.record(z.string(), z.unknown()).parse(JSON.parse(text)))]).toEqual([path, status, [
					status === 200 ? 'result' : 'error',
				]])
			}
			await kit.drain()
		})

		test('it ends with the first relation it rests on, or when the query says', async () => {
			const { ann } = start()
			expect((await ask(ann, 'soon', { room: 'a' })).ticket).toEqual({ grant: expect.any(String), for: expect.any(Number), ends: true })
			expect((await ask(ann, 'soon', { room: 'a' })).ticket?.for).toBeWithin(50_000, 60_001)
			// Over by now: the page has nothing to wait for.
			expect((await ask(ann, 'over', { room: 'a' })).ticket).toEqual({ poll: true })
			const soon = new Date(Date.now() + 30_000).toISOString()
			await run(`update members set until = '${soon}' where id = '2'`)
			const { ticket } = await ask(ann, 'all')
			expect(ticket).toMatchObject({ ends: true })
			expect(ticket?.for).toBeWithin(20_000, 30_001)
			// Also with the right to ask, of which nothing was read.
			await run(`update members set until = '${soon}' where id = '1'`)
			expect((await ask(ann, 'idle', { room: 'a' })).ticket).toMatchObject({ ends: true })
			expect((await ask(ann, 'never', { room: 'a' })).ticket).toMatchObject({ ends: true, poll: true })
			// Any of several it took to ask.
			await run(`update members set until = null where id = '1'`)
			expect((await ask(ann, 'move', { from: 'a', to: 'b' })).ticket).toMatchObject({ ends: true })
			await run(`update members set until = null`)
			expect((await ask(ann, 'move', { from: 'a', to: 'b' })).ticket).not.toHaveProperty('ends')
		})

		test('the clock as well, wherever a change could go untold', async () => {
			const { kit, ann } = start()
			expect((await ask(ann, 'never', { room: 'a' })).ticket).toMatchObject({ poll: true })
			expect((await ask(ann, 'never', { room: 'a' })).grant?.topics).toEqual(told('ann'))
			expect((await ask(ann, 'people', { room: 'a' })).ticket).toMatchObject({ poll: true })
			const { ticket, grant, titles } = await ask(ann, 'named')
			expect([titles, ticket?.poll]).toEqual([['first', 'second'], undefined])
			expect([...grant?.topics ?? []].sort()).toEqual(told('ann', 'letters@room/a', 'letters@room/b'))
			// Of rows read by no capability only the query can say whose they are.
			expect(await ask(ann, 'silent', { room: 'a' })).toMatchObject({ titles: ['first'], ticket: { poll: true }, grant: { topics: told('ann') } })
			const said = await ask(ann, 'said', { room: 'a' })
			expect([said.titles, said.ticket?.poll]).toEqual([['first'], undefined])
			expect([...said.grant?.topics ?? []].sort()).toEqual(told('ann', 'letters@room/a'))
			// What it says of one table says nothing of another.
			const half = await ask(ann, 'half', { room: 'a' })
			expect([half.titles, half.ticket?.poll]).toEqual([['ann', 'first'], true])
			expect([...half.grant?.topics ?? []].sort()).toEqual(told('ann', 'letters@room/a'))
			// Whom IAM gave a room hears of it as well.
			const host = kit.browser(kit.testCaller([{ role: 'host', scope: kit.scope('room', 'c') }], { id: 'host' }))
			expect(await ask(host, 'named')).toMatchObject({
				titles: ['third'],
				ticket: { grant: expect.any(String) },
				grant: { topics: told('host', 'letters@room/c') },
			})
			expect([...(await ask(ann, 'some')).grant?.topics ?? []].sort()).toEqual(told('ann', 'letters@room/a'))
			expect([...(await ask(ann, 'twice')).grant?.topics ?? []].sort()).toEqual(told('ann', 'letters@room/a', 'letters@room/b'))
			// Whatever else the query says it reads, IAM tells nobody of a member.
			const keeper = kit.browser(kit.testCaller([{ role: 'host', scope: kit.scope('room', 'a') }], { id: 'host' }))
			expect(await ask(keeper, 'written', { room: 'a' })).toMatchObject({ titles: ['first', 'host'], ticket: { poll: true } })
		})

		test('an answer read by a relation that ended before it was sent is over: it may show what is theirs no more', async () => {
			const { ann } = start()
			const now = Date.now()
			await run(`update members set until = '${new Date(now + 60_000).toISOString()}' where id = '1'`)
			meanwhile = () => void setSystemTime(new Date(now + 61_000))
			try {
				const { titles, ticket } = await ask(ann, 'slow', { room: 'a' })
				expect([titles, ticket]).toEqual([['first'], { poll: true }])
			} finally {
				meanwhile = () => {}
				setSystemTime()
			}
		})

		test("an answer whose caller's own row is a view's asks by the clock too: nothing says when that row changes", async () => {
			const kit = testKit(byView, { database })
			const bob = kit.browser(kit.testCaller([{ role: 'clerk' }], { id: 'bob' }))
			const of = async (path: string) => (await ask(bob, path, { room: 'c' }, null)).titles
			expect([await of('of'), await of('plain')]).toEqual([['third'], ['third']])
			expect(kit.live.polls).toEqual([{ query: 'api.letters.of', read: 'clerks', gap: 'view' }])
		})

		test("so does one whose caller's own row says `live: false`", async () => {
			await stands(liveStanding(contractLiveTables(compileContract(quietly, quietTables))))
			try {
				const kit = testKit(serve(quietly, { database: scoped(quietTables) }), { database })
				const bob = kit.browser(kit.testCaller([{ role: 'clerk' }], { id: 'bob' }))
				await Bun.sleep(100)
				expect((await ask(bob, 'of', { room: 'c' })).ticket).toMatchObject({ poll: true })
				expect(kit.live.polls).toEqual([{ query: 'api.letters.of', read: 'members', gap: 'table_off' }])
			} finally {
				await stands(liveStanding(live))
			}
		})

		test('a query that answers a file says the same of itself, and nobody waits for it', async () => {
			const { ann } = start()
			const sheet = async (headers: Readonly<Record<string, string>>) => {
				const answer = await ann('/api/letters.sheet', { method: 'POST', body: '{}', headers: { ...jsonBody, ...headers } })
				return [answer.status, answer.headers.get('Content-Type'), await answer.text()]
			}
			const waited = await sheet({ [LIVE_CONNECTION_HEADER]: LIVE_NO_CONNECTION })
			expect(waited).toEqual([200, expect.stringContaining('csv'), expect.stringContaining('first')])
			expect(waited).toEqual(await sheet({}))
		})

		test('a person from outside hears of what is shown to them, where the query says it is', async () => {
			const { kit } = start()
			const guest = kit.browser(kit.testCaller([{ role: 'guest', scope: kit.scope('room', 'a') }], { id: 'gus', affiliation: 'external' }))
			const { titles, ticket, grant } = await ask(guest, 'shown', { room: 'a' })
			expect([titles, ticket?.poll, grant?.external]).toEqual([['first'], undefined, true])
			expect([...grant?.topics ?? []].sort()).toEqual(told('gus', 'letters.published@room/a'))
			// Where they have no business, there is nothing for them to hear.
			expect(await ask(guest, 'shown', { room: 'c' })).toMatchObject({ titles: [], grant: { topics: told('gus') } })
			// Beside what it shows of them, a query may read letters by a handle, and hears of those as they are.
			const host = kit.browser(kit.testCaller(['a', 'b'].map((room) => ({ role: 'host', scope: kit.scope('room', room) })), { id: 'host' }))
			const both = await ask(host, 'both')
			expect(both.titles).toEqual(['first', 'second'])
			expect([...both.grant?.topics ?? []].sort())
				.toEqual(told('host', ...['a', 'b'].flatMap((room) => [`letters@room/${room}`, `letters.published@room/${room}`])))
		})

		test('nobody is granted anything while a deploy runs, nor by a query that ran across one of its migrations', async () => {
			const { ann, person } = start()
			expect((await ask(ann, 'of', { room: 'a' })).grant).not.toBeNull()
			await migrates("update rooms set name = 'X' where id = 'b'")
			// Everybody's access ended with that migration, and nothing the next one does is said. So neither page may count on it.
			expect((await ask(ann, 'of', { room: 'a' })).ticket).toEqual({ poll: true })
			const last = async () => {
				await migrates("delete from members where id = '1'")
				await stands(liveStanding(live))
			}
			// An object migrates before it answers anybody.
			if (name === 'SQLite') await last()
			else {
				meanwhile = last
				expect(await ask(ann, 'slow', { room: 'a' })).toMatchObject({ titles: ['first'], ticket: { poll: true }, grant: null })
			}
			expect((await ann('/api/letters.of', { method: 'POST', body: JSON.stringify({ room: 'a' }), headers: jsonBody })).status).toBe(403)
			// Where they have stood for longer than the database takes to say so.
			await Bun.sleep(100)
			expect([...(await ask(person('bob'), 'of', { room: 'c' })).grant?.topics ?? []].sort()).toEqual(told('bob', 'letters@room/c'))
		})

		test('triggers of another deploy tell of nothing for sure, so its page asks by the clock', async () => {
			const { ann } = start()
			// The kit puts triggers of its own in place before it answers anybody.
			expect((await ask(ann, 'of', { room: 'a' })).grant).not.toBeNull()
			for (const other of [`${liveStanding(live)}0`, '!', null]) {
				await stands(other)
				expect((await ask(ann, 'of', { room: 'a' })).ticket).toEqual({ poll: true })
			}
			await stands(liveStanding(live))
			const info = spyOn(console, 'info').mockImplementation(() => {})
			try {
				const kit = testKit(serve(contract, { database: scoped(tables) }), { database })
				const author = kit.browser(kit.testCaller([{ role: 'clerk' }], { id: 'ann' }))
				await ask(author, 'of', { room: 'a' }, null)
				await stands('!')
				await ask(author, 'never', { room: 'a' }, null)
				expect(kit.live.polls).toEqual([{ query: 'api.letters.never', read: 'the live triggers', gap: 'other_triggers' }])
			} finally {
				info.mockRestore()
				await stands(liveStanding(live))
			}
		})

		test('the author hears which queries are not live all the way and why, each once, and a test fails on one that is too wide', async () => {
			const info = spyOn(console, 'info').mockImplementation(() => {})
			try {
				const kit = testKit(serve(contract, { database: scoped(tables) }), { database })
				const ann = kit.browser(kit.testCaller([{ role: 'clerk' }], { id: 'ann' }))
				for (const path of ['of', 'viewed', 'viewed', 'never']) {
					expect((await ask(ann, path, { room: 'a' }, null)).ticket).toBeUndefined()
				}
				expect(kit.live.polls).toEqual([
					{ query: 'api.letters.viewed', read: 'clerks', gap: 'view' },
					{ query: 'api.letters.never', read: 'live: false', gap: 'declared_off' },
				])
				// IAM tells nobody of a member who came or left.
				const host = kit.browser(kit.testCaller([{ role: 'host', scope: { type: 'room', value: 'a' } }], { id: 'host' }))
				expect((await ask(host, 'staff', { room: 'a' }, null)).titles).toEqual(['host'])
				expect(kit.live.polls.at(-1)).toEqual({ query: 'api.letters.staff', read: 'outside the database', gap: 'outside' })
				const lines = info.mock.calls.flat().map(String).filter((line) => line.includes('not live all the way'))
				if (name === 'SQLite') expect(lines).toEqual([expect.stringContaining("'api.letters.viewed'"), expect.stringContaining("'api.letters.staff'")])
				await run(`insert into rooms (id, name) ${numbered(1, 498, "'r' || n, 'R'")}`)
				await run(`insert into members (id, room_id, who) ${numbered(1, 497, "'m' || n, 'r' || n, 'ann'")}`)
				// 499 rooms are as many as one answer may be told of beside what she gains.
				const page = start().ann
				const all = await ask(page, 'all')
				expect([all.ticket?.poll, all.grant?.topics.length]).toEqual([undefined, 500])
				for (const path of ['some', 'of']) {
					const { ticket, grant } = await ask(page, path, path === 'of' ? { room: 'a' } : {})
					expect([ticket?.poll, [...grant?.topics ?? []].sort()]).toEqual([undefined, told('ann', 'letters@room/a')])
				}
				await run("insert into members (id, room_id, who) values ('m498', 'r498', 'ann')")
				await expect(ask(ann, 'all', {}, null)).rejects.toThrow()
				expect(kit.live.polls.at(-1)).toEqual({ query: 'api.letters.all', read: '500 topics', gap: 'too_many_topics' })
				const many = await ask(page, 'all')
				expect([many.ticket?.poll, many.grant?.topics]).toEqual([true, told('ann')])
				await run(`insert into members (id, room_id, who) ${numbered(499, 600, "'m' || n, 'a', 'ann'")}`)
				const wide = await ann('/api/letters.all', { method: 'POST', body: '{}', headers: jsonBody })
				expect([wide.status, kit.live.polls.at(-1)?.gap]).toEqual([500, 'too_many_nodes'])
			} finally {
				info.mockRestore()
			}
			// A deployed one is asked again by the clock.
			const { ann } = start()
			const deployed = await ask(ann, 'all')
			expect([deployed.titles, deployed.ticket?.poll, deployed.grant?.topics]).toEqual([['first', 'second'], true, told('ann')])
		})

		test('a client that knows nothing of it reads the same answer', async () => {
			const { kit } = start()
			const caller = kit.browser(kit.testCaller([{ role: 'clerk' }], { id: 'ann' }))
			const bodies: string[] = []
			const client = createClient(contract, 'api', {
				fetch: async (url, init) => {
					const headers = new Headers(init?.headers)
					headers.set(LIVE_CONNECTION_HEADER, LIVE_NO_CONNECTION)
					const response = await caller(url, { ...init, headers })
					bodies.push(await response.clone().text())
					return response
				},
			})
			expect(await client.letters.of({ room: 'a' })).toEqual({ titles: ['first'] })
			expect(bodies.join()).toContain('"live":')
		})
	})
}

test('a database that does not answer the question fails no query', async () => {
	let [away, looks] = [true, 0]
	const reported: LiveReport[] = []
	const answers = new LiveAnswers({
		keys,
		standing: 'mine',
		data: {
			direct: () => sessionOf({ database: sqlite.database }),
			live: () => away ? Promise.reject(new Error('row 7 of Ann')) : Promise.resolve({ topics: ['letters@room/a'], gaps: [], endsAt: null }),
		},
		changes: { ...liveChanges(), stoodSince: () => ++looks === 2 ? Promise.reject(new Error('row 8 of Ann')) : Promise.resolve(true) },
		report: (report) => void reported.push(report),
	})
	const answered = () => {
		const query = new LiveQuery('letters', new Set(['room']), () => {})
		query.read('letters', null)
		const reader = { principal: 'ann', external: false, holds: () => false, validUntil: Date.now() + 60_000 }
		return answers.ticket({ id: 'api.letters.of', declared: null, outside: false, service: false, caller: null }, query, false, reader)
	}
	const log = spyOn(console, 'error').mockImplementation(() => {})
	try {
		expect(await answered()).toEqual({ poll: true })
		away = false
		// Nor one whose triggers it could not look at, which it does again the next time.
		expect(await answered()).toEqual({ poll: true })
		expect([await answered(), looks]).toEqual([{ grant: expect.any(String), for: expect.any(Number) }, 3])
		const failed = { endpoint: 'api.letters.of', topics: [], gaps: [{ read: 'the database', gap: 'no_answer' }] } as const
		expect(reported).toEqual([failed, failed, { endpoint: 'api.letters.of', topics: ['letters@room/a'], gaps: [] }])
		expect(log.mock.calls.flat()).toHaveLength(2)
		expect(log.mock.calls.flat().join()).toMatch(/^fabrika: 'api\.letters\.of': .*live_answer_failed,fabrika: .*live_answer_failed$/)
	} finally {
		log.mockRestore()
	}
})

test('nor does one that takes its time: the answer is there already', async () => {
	const waits = () => new Promise<never>(() => {})
	let asked = 0
	const answers = new LiveAnswers({
		keys,
		standing: 'mine',
		data: { direct: () => sessionOf({ database: sqlite.database }), live: waits },
		changes: { ...liveChanges(), stoodSince: async () => ++asked > 0 },
		report: null,
	})
	const answered = async () => {
		const began = Date.now()
		const query = new LiveQuery('letters', new Set(['room']), () => {})
		const endpoint = { id: 'api.letters.of', declared: null, outside: false, service: false, caller: null }
		const ticket = await answers.ticket(endpoint, query, false, { principal: 'ann', external: false, holds: () => false, validUntil: began + 60_000 })
		return { ticket, took: Date.now() - began }
	}
	const log = spyOn(console, 'error').mockImplementation(() => {})
	try {
		const first = await answered()
		expect([first.ticket, first.took >= 1_900]).toEqual([{ poll: true }, true])
		// The next one does not ask behind it for a lock that is still held.
		expect([(await answered()).ticket, asked]).toEqual([{ poll: true }, 1])
	} finally {
		log.mockRestore()
	}
})

test('another application is asked by the clock whatever a query says it reads, a service unless it says so', async () => {
	const gaps = async (outside: boolean, service: boolean, declared: { readonly reads: readonly string[] } | null) => {
		let seen: LiveReport | null = null
		const answers = new LiveAnswers({
			keys,
			standing: 'mine',
			data: { direct: () => sessionOf({ database: sqlite.database }), live: async () => ({ topics: [], gaps: [], endsAt: null }) },
			changes: { ...liveChanges(), stoodSince: async () => true },
			report: (report) => void (seen = report),
		})
		const reader = { principal: 'ann', external: false, holds: () => false, validUntil: Date.now() + 60_000 }
		const { poll } = await answers.ticket(
			{ id: 'api.letters.of', declared, outside, service, caller: null },
			new LiveQuery('letters', new Set(['room']), () => {}),
			false,
			reader,
		)
		expect(seen).toMatchObject({ gaps: poll === true ? [{ gap: 'outside' }] : [] })
		return poll ?? false
	}
	const reads = { reads: ['letters'] }
	expect([await gaps(true, false, null), await gaps(true, false, reads)]).toEqual([true, true])
	expect([await gaps(false, true, null), await gaps(false, true, reads)]).toEqual([true, false])
})

const numbered = (first: number, last: number, row: string): string =>
	`with recursive c (n) as (select ${first} union all select n + 1 from c where n < ${last}) select ${row} from c`

test('a query with SQL of its own says what it reads, or the application does not start', () => {
	const group = app.group({ callers: ['human', 'agent'] }, (r) => {
		const query = { output: Titles, access: everywhere, sql: 'read' } as const
		return {
			unsaid: r.query(query).handle(async ({ ctx }) => titled(await ctx.sql(Title)`select title from letters`)),
			said: r.query({ ...query, live: { reads: ['letters'] } }).handle(async ({ ctx }) => titled(await ctx.sql(Title)`select title from letters`)),
			off: r.query({ ...query, live: false }).handle(async ({ ctx }) => titled(await ctx.sql(Title)`select title from letters`)),
		}
	})
	const agents = app.group({ callers: ['agent'] }, (r) => ({
		unsaid: r.query({ output: Titles, access: everywhere, sql: 'read' })
			.handle(async ({ ctx }) => titled(await ctx.sql(Title)`select title from letters`)),
	}))
	const [options, access] = [{ database: scoped(tables) }, { member: true }] as const
	const unsaid = app.contract((c) => ({ web: c.spa('/', { dir: 'dist/web', access }), api: c.rpc('/api', { group }) }))
	expect(() => testKit(serve(unsaid, options), { database: sqlite.database }))
		.toThrow(/live_reads_missing: procedure 'api\.group\.unsaid'(?!.*live_reads_missing)/s)
	// No page of an agent waits.
	const byAgents = app.contract((c) => ({ web: c.spa('/', { dir: 'dist/web', access }), api: c.rpc('/api', { agents }) }))
	expect(() => testKit(serve(byAgents, options), { database: sqlite.database })).not.toThrow()
})

// No scanner runs beside SQLite, so a kind whose files wait for one is served on Postgres alone.
test.skipIf(postgres === null)('an answer with a file that waits for its scan asks by the clock, until there is a verdict', async () => {
	const paperVocabulary = defineVocabulary({
		app: 'papers',
		dimensions: { room: {} },
		actions: { 'papers.read': 'Read papers', 'papers.write': 'File papers' },
		roles: { clerk: { grants: ['papers.read', 'papers.write'] } },
		realtime: true,
	})
	const paperColumns: TypedColumnList<{ rooms: { id: string }; papers: { id: string; room_id: string; file: string } }> = {
		rooms: { columns: ['id'], foreignKeys: [] },
		papers: { columns: ['id', 'room_id', 'file'], ...inRoom },
	}
	const paperTables = defineTables(paperVocabulary, paperColumns)({
		rooms: { scope: { dimension: 'room' }, actions: { read: 'papers.read' } },
		papers: { scope: { child: 'rooms' }, actions: { read: 'papers.read', insert: 'papers.write' }, insert: ['file'], files: { file: 'papers' } },
	})
	const own = defineApp(paperVocabulary, paperTables)
	const group = own.group({ callers: ['human'] }, (r) => ({
		of: r.query({ input: Room, output: Titles, access: { action: 'papers.read', in: 'room', from: 'room' } })
			.handle(async ({ ctx }) => titled((await ctx.db.target.papers.list()).items.map(({ file }) => ({ title: file.status })))),
	}))
	const filed = own.contract((c) => ({
		web: c.spa('/', { dir: 'dist/web', access: { member: true } }),
		api: c.rpc('/api', { letters: group }),
		files: { papers: c.files({ maxBytes: 1_000, types: ['text/plain'], scan: true }) },
	}))
	const migrations = mkdtempSync(join(tmpdir(), 'fabrika-live-papers-'))
	writeFileSync(
		join(migrations, '20261225120000_papers.sql'),
		`CREATE TABLE rooms (id TEXT PRIMARY KEY);
CREATE TABLE papers (id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms (id), file UUID NOT NULL REFERENCES fabrika_files (id));
`,
	)
	const paperDatabase = await postgresDatabase({
		migrations,
		label: 'live-answer.test.ts, files',
		live: contractLiveTables(compileContract(filed, paperTables)),
	})
	if (paperDatabase === null) throw new Error('no database')
	try {
		const { database } = paperDatabase
		const kit = testKit(serve(filed, { database: scoped(paperTables) }), { database, files: new MemoryFileObjects() })
		const ann = kit.browser(kit.testCaller([{ role: 'clerk' }], { id: 'ann' }))
		const run = (sql: string) => runFixedStatement(sessionOf({ database }), sql, [])
		const file = '01900000-0000-7000-8000-000000000001'
		await run("insert into rooms values ('a')")
		await run(`insert into fabrika_files (id, kind, status, object_key, size, sha256, content_type, name, created_at)
			values ('${file}', 'papers', 'quarantined', 'papers/${file}', 3, '${'a'.repeat(64)}', 'text/plain', 'a.txt', now())`)
		await run(`insert into papers values ('p1', 'a', '${file}')`)
		expect(await ask(ann, 'of', { room: 'a' })).toMatchObject({ titles: ['quarantined'], ticket: { poll: true } })
		await run(`update fabrika_files set status = 'live'`)
		const { titles, ticket } = await ask(ann, 'of', { room: 'a' })
		expect([titles, ticket?.poll]).toEqual([['live'], undefined])
	} finally {
		await paperDatabase.close()
		rmSync(migrations, { recursive: true })
	}
})

suite('SQLite', sqlite.database)
suite('Postgres', postgres?.database ?? null)
