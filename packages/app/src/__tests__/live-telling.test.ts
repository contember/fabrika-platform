// From the commit to the hub (ADR-0106): whatever part of the application wrote, the hub hears of it once, after the
// commit and by fingerprints only, and nothing is lost when the hub, a view or the process does not make it. On SQLite
// always, and on Postgres when FABRIKA_TEST_POSTGRES_URL is set.

import { defineApp, defineVocabulary } from '@fabrika/app/contract'
import { serve } from '@fabrika/app/implement'
import { FABRIKA_LIVE_KEYS, FABRIKA_LIVE_TRIGGERS, LIVE_RENEW_PATH, PROXY_TOKEN_HEADER } from '@fabrika/auth-core'
import { type Database, scoped, type TypedColumnList } from '@fabrika/db'
import type { LiveBatch, LiveSilence } from '@fabrika/db/framework'
import { contractLiveTables, defineTables } from '@fabrika/db/tables'
import { testDatabase as postgresDatabase } from '@fabrika/db/testing'
import { testDatabase as sqliteDatabase } from '@fabrika/db/testing-sqlite'
import { afterAll, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import type { ColumnType, Generated } from 'kysely'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod/v4'
import { runFixedStatement, sessionOf } from '../../../db/src/database'
import { EVERYWHERE, topicNode, topicOf } from '../../../db/src/live-tables'
import { liveStanding } from '../../../db/src/live-triggers'
import { compileContract } from '../contract/compile'
import { LiveKeys } from '../live/grant'
import type { LiveChange, LiveEnd } from '../live/hub'
import type { LivePort } from '../live/port'
import { LIVE_CONNECTION_HEADER } from '../live/protocol'
import { LiveTeller } from '../live/telling'
import { bootTestKit } from '../testing/kit'
import { bootApp, environment, frameworkEnvFor, grant, ORIGIN, send, token } from './fixtures/implement/harness'

interface LettersTable {
	id: string
	room_id: string
	title: string
	attempts: Generated<number>
	due: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>
	version: number
}

interface DB {
	rooms: { id: string; name: string }
	letters: LettersTable
	letter_readers: { letter: string; who: string }
	visits: { id: string; by: string }
}

const columns: TypedColumnList<DB, 'letter_readers'> = {
	rooms: { columns: ['id', 'name'], foreignKeys: [] },
	letters: {
		columns: ['id', 'room_id', 'title', 'attempts', 'due', 'version'],
		foreignKeys: [{ columns: ['room_id'], table: 'rooms', references: ['id'] }],
		timestamps: ['due'],
	},
	letter_readers: { columns: ['letter', 'who'], foreignKeys: [], view: true },
	visits: { columns: ['id', 'by'], foreignKeys: [] },
}

const vocabulary = defineVocabulary({
	app: 'notes',
	dimensions: { room: {} },
	actions: { 'letters.read': 'Read letters', 'letters.write': 'Write letters', 'letters.send': 'Send letters' },
	relations: { copied: { dimension: 'room' } },
	roles: { clerk: { grants: ['letters.read', 'letters.write'] } },
	realtime: true,
})

const tables = defineTables(vocabulary, columns)({
	rooms: { scope: { dimension: 'room' }, actions: { read: 'letters.read' } },
	letters: {
		scope: { child: 'rooms' },
		actions: { read: 'letters.read', insert: 'letters.write', update: ['letters.write', 'letters.send'] },
		insert: ['title'],
		update: ['title'],
		queue: { attempts: 'attempts', due: 'due' },
		version: 'version',
		access: { copied: { view: 'letter_readers', row: 'letter', principal: 'who' } },
		live: { readers: ['copied'] },
	},
	visits: { scope: { app: 'who came by' }, actions: { read: 'letters.read', insert: 'letters.write' }, insert: ['by'] },
})

const app = defineApp(vocabulary, tables)
const Room = z.strictObject({ room: z.string(), title: z.string() })
const Nothing = z.strictObject({})
const inRoom = { action: 'letters.write', in: 'room', from: 'room' } as const

const letters = app.group({ callers: ['human'] }, (r) => ({
	add: r.mutation({ input: Room, output: Nothing, access: inRoom }).handle(async ({ input, ctx }) => {
		await ctx.db.target.letters.insert({ title: input.title })
		return {}
	}),
	thrown: r.mutation({ input: Room, output: Nothing, access: inRoom }).handle(async ({ input, ctx }) => {
		await ctx.db.target.letters.insert({ title: input.title })
		throw new Error('after the write')
	}),
	swallowed: r.mutation({ input: Room, output: Nothing, access: inRoom, sql: 'write' }).handle(async ({ input, ctx }) => {
		await ctx.db.target.letters.insert({ title: input.title })
		await ctx.sql(Nothing)`update letters set title = null`.catch(() => {})
		return {}
	}),
	idle: r.mutation({ input: Room, output: Nothing, access: inRoom }).handle(() => ({})),
	renamed: r.mutation({ input: Nothing, output: Nothing, access: { action: 'letters.write', app: true }, sql: 'write' })
		.handle(async ({ ctx }) => {
			await ctx.sql(Nothing)`update letters set title = 'again'`
			return {}
		}),
	nothing: r.mutation({ input: Nothing, output: Nothing, access: { action: 'letters.write', app: true }, sql: 'write' })
		.handle(async ({ ctx }) => {
			await ctx.sql(Nothing)`update letters set title = 'again' where id = 'none'`
			return {}
		}),
	bind: r.mutation({
		input: Nothing,
		output: z.strictObject({ url: z.string(), secret: z.string() }),
		access: { action: 'letters.write', app: true },
		binds: 'post',
	}).handle(async ({ ctx }) => {
		const { url, secret } = await ctx.webhooks('post').bind(ctx.app, 'the post')
		return { url, secret }
	}),
}))

const visitors = app.group({}, (r) => ({
	leave: r.mutation({ input: Nothing, output: Nothing, access: { public: true }, actions: ['letters.write'] }).handle(async ({ ctx }) => {
		await ctx.db.app('letters.write').visits.insert({ by: 'a visitor' })
		return {}
	}),
}))

const post = app.webhook('/hooks/post', {
	boundTo: 'app',
	actions: ['letters.write'],
	scheme: { bearer: true },
	input: Nothing,
	sql: 'write',
}).handle(async ({ ctx }) => {
	await ctx.sql(Nothing)`update letters set title = 'by post'`
})

const touch = app.step({ input: Nothing, output: Nothing }).handle(async ({ ctx }) => {
	await ctx.db.app('letters.write').visits.insert({ by: 'a wire' })
	return {}
})

const wire = app.relay('/wire', { methods: ['POST'], actions: ['letters.write'], steps: { touch } }).handle(async ({ ctx }) => {
	await ctx.run.touch({})
	return Response.json({})
})

const mail = app.cron('*/5 * * * *', { actions: ['letters.send'] }).handle(async ({ ctx }) => {
	for (const row of await ctx.db.over(ctx.within('letters.send', 'room')).letters.claim({ limit: 5 })) {
		await ctx.transaction((tx) => tx.db.on(row.ref).update({ title: 'sent' }, { expectVersion: row.version, done: true }))
	}
})

const contract = app.contract((c) => ({
	web: c.spa('/', { dir: 'dist/web', access: { member: true } }),
	api: c.rpc('/api', { letters, visitors }),
	post,
	wire,
	jobs: { mail },
}))

const [SQLITE, POSTGRES] = [
	{ due: "TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))", strict: ' STRICT', fails: 'abs(-9223372036854775807 - 1)' },
	{ due: 'timestamptz DEFAULT now()', strict: '', fails: '1 / (length(who) - 6)' },
]
/** The view fails while it lists somebody called `broken`. */
const migration = ({ due, strict, fails }: typeof SQLITE) => `
CREATE TABLE rooms (id TEXT PRIMARY KEY, name TEXT NOT NULL)${strict};
CREATE TABLE letters (
	id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms (id), title TEXT NOT NULL,
	attempts INTEGER NOT NULL DEFAULT 0, due ${due}, version INTEGER NOT NULL
)${strict};
CREATE TABLE copies (letter TEXT NOT NULL, who TEXT NOT NULL)${strict};
CREATE VIEW letter_readers AS SELECT letter, who FROM copies WHERE CASE WHEN who = 'broken' THEN ${fails} ELSE 1 END = 1;
CREATE TABLE visits (id TEXT PRIMARY KEY, by TEXT NOT NULL)${strict};
`

/** Postgres runs it at the commit, after every statement of the transaction. */
const DEFERRED = `
CREATE FUNCTION at_last() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
	IF NEW.title = 'refused' THEN RAISE EXCEPTION 'no' USING ERRCODE = '23514'; END IF;
	IF NEW.title = 'last' THEN INSERT INTO visits VALUES (NEW.id, 'at the commit'); END IF;
	RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER at_last AFTER INSERT ON letters DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION at_last();
`

const directory = mkdtempSync(join(tmpdir(), 'fabrika-live-telling-'))
for (const [name, text] of [['sqlite', migration(SQLITE)], ['postgres', migration(POSTGRES) + DEFERRED]] as const) {
	mkdirSync(join(directory, name))
	writeFileSync(join(directory, name, '20261225120000_desk.sql'), text)
}
const live = contractLiveTables(compileContract(contract, tables))
const label = 'live-telling.test.ts'
const sqlite = await sqliteDatabase({ migrations: join(directory, 'sqlite'), label, live })
const postgres = await postgresDatabase({ migrations: join(directory, 'postgres'), label, live })
afterAll(async () => {
	await sqlite.close()
	await postgres?.close()
	rmSync(directory, { recursive: true })
})

const none = () => {
	throw new Error('a teller asks for no such thing')
}
const unused = { invocation: none, transaction: none, handles: none, sql: none, live: none, isLiveRead: none }

const KEY = Buffer.alloc(32, 5).toString('base64url')
const [MINE, ANN] = ['m'.repeat(22), 'ann']
/** Each name a test may hear, by its fingerprint. */
const names = new Map(
	Object.values(live).flatMap(({ streams }) => streams.map(({ name }) => name))
		.flatMap((stream) => [EVERYWHERE, topicNode('room', ['a'])].flatMap((node) => [topicOf(stream, node), topicOf(stream, node, ANN)]))
		.map((name) => [new LiveKeys([Buffer.from(KEY, 'base64url')], '').topics([name])[0] ?? '', name] as const),
)

/** A hub that keeps what it is told, and can be away. */
class Hub implements LivePort {
	readonly told: LiveChange[] = []
	/** What it was ever told, by the names of the changes. */
	readonly names: string[] = []
	/** Whose connections ended, in the order it heard so. */
	readonly ended: (string | null)[] = []
	away = false
	/** It ends nobody's connection. */
	keeps = false
	/** It hears what it is told, and whoever tells it dies before it is done. */
	lost = false
	/** What was committed by the time the hub was told. */
	during: (change: LiveChange) => Promise<void> = async () => {}
	open = () => Promise.resolve(new Response(null, { status: 204 }))
	renew = () => Promise.resolve(true)
	async remove(ends: readonly LiveEnd[]): Promise<void> {
		if (this.keeps) throw new Error('the hub is away')
		this.ended.push(...ends.map(({ principal }) => principal))
	}
	visible(): Promise<readonly string[]> {
		return Promise.resolve([])
	}

	async publish(change: LiveChange): Promise<void> {
		await this.during(change)
		if (this.away) throw new Error('the hub is away')
		this.told.push(change)
		this.names.push(...change.ids)
		if (this.lost) throw new Error('nobody is there any more')
	}

	/** The names of each change, and who made it, the oldest first. */
	heard(): { readonly names: readonly string[]; readonly origin: string | null }[] {
		return this.told.splice(0).map(({ topics, origin }) => ({ names: topics.map((topic) => names.get(topic) ?? `unknown ${topic}`).sort(), origin }))
	}
}

/** All that waits, but for what says whose triggers stand. */
const CLEAR = "delete from fabrika_live_changes where topic not like '!%'"
const LETTER = ['letters@*', 'letters@room/a']
const COPY = [`letters%copied#${ANN}@*`, `letters%copied#${ANN}@room/a`]
const VISIT = ['visits@*']

function suite(name: string, database: Database | null): void {
	describe.skipIf(database === null)(`on ${name}`, () => {
		if (database === null) return
		/** One more process of the application over the same database, which has not looked for what was left yet. */
		const start = (hub: Hub) => {
			const { kit } = bootTestKit(serve(contract, { database: scoped(tables) }), { database }, { live: hub, liveKeys: KEY })
			const clerk = kit.browser(kit.testCaller([{ action: 'letters.read' }, { action: 'letters.write' }]))
			const renew = async () => {
				const headers = { 'Content-Type': 'application/json' }
				expect((await clerk(LIVE_RENEW_PATH, { method: 'POST', body: JSON.stringify({ connection: MINE }), headers })).status).toBe(200)
				await kit.drain()
			}
			return { kit, clerk, renew }
		}
		const hub = new Hub()
		const { kit, clerk } = start(hub)
		const run = async (sql: string) => await runFixedStatement(sessionOf({ database }), sql, [])
		const left = async (): Promise<number> => (await run("select topic from fabrika_live_changes where topic not like '!%'")).length
		const call = async (path: string, body: unknown = {}, headers: Record<string, string> = {}): Promise<number> => {
			const answer = await clerk(`/api/${path}`, {
				method: 'POST',
				body: JSON.stringify(body),
				headers: { 'Content-Type': 'application/json', ...headers },
			})
			await answer.body?.cancel()
			return answer.status
		}
		const add = (headers: Record<string, string> = {}) => call('letters.add', { room: 'a', title: 'Hello' }, headers)

		/** A process looks for what waits only so often. */
		const later = (ms: number) => void setSystemTime(Date.now() + ms)
		/** What waits was written `ms` earlier. */
		const age = async (ms: number) => await run(`update fabrika_live_changes set at = at - ${name === 'SQLite' ? ms : `interval '${ms} milliseconds'`}`)
		/** The transaction that wrote what waits also took away the access of Ann. */
		const ended = async () =>
			await run(
				name === 'SQLite'
					? "insert into fabrika_live_changes (topic, at) select '-#ann', max(at) from fabrika_live_changes where topic not like '!%'"
					: "insert into fabrika_live_changes (tx, topic, at) select tx, '-#ann', max(at) from fabrika_live_changes where topic not like '!%' group by tx",
			)
		const logged = async (work: () => Promise<void>): Promise<string> => {
			const log = spyOn(console, 'error').mockImplementation(() => {})
			try {
				await work()
				return log.mock.calls.flat().join('\n')
			} finally {
				log.mockRestore()
			}
		}

		/** What says whose triggers stand is `topic`, `minutes` old, or nothing does. */
		const stands = async (topic: string | null, minutes = 0) => {
			await run("delete from fabrika_live_changes where topic like '!%'")
			if (topic === null) return
			await run(
				name === 'SQLite'
					? `insert into fabrika_live_changes (batch, topic, at) values ('', '${topic}', ${Date.now() - minutes * 60_000})`
					: `insert into fabrika_live_changes (tx, topic, at) values ('0', '${topic}', now() - interval '${minutes} minutes')`,
			)
		}
		/** The application as it is deployed, to an environment that names the triggers it put in place `named`; and what the operator reads. */
		const deployed = (to: Hub, named?: string) => {
			const reports: string[] = []
			const waits: Promise<unknown>[] = []
			const served = serve(contract, { database: scoped(tables) })
			const runtime = bootApp(served, {
				database,
				live: to,
				environment: environment({
					...frameworkEnvFor(served),
					[FABRIKA_LIVE_KEYS]: KEY,
					FABRIKA_OPERATIONS_DSN: 'https://0123456789abcdef0123456789abcdef@operations.test/42',
					...(named === undefined ? {} : { [FABRIKA_LIVE_TRIGGERS]: named }),
				}),
				operationsFetch: async (request) => {
					reports.push(await request.text())
					return new Response(null, { status: 202 })
				},
			})
			const write = async () => {
				const headers = {
					'Sec-Fetch-Site': 'same-origin',
					'Content-Type': 'application/json',
					[PROXY_TOKEN_HEADER]: await token('user', [grant('letters.write', { type: 'room', value: 'a' })]),
				}
				const asked = new Request(`${ORIGIN}/api/letters.add`, { method: 'POST', headers, body: JSON.stringify({ room: 'a', title: 'Hello' }) })
				expect((await runtime.fetch(asked, { waitUntil: (work) => void waits.push(work) })).status).toBe(200)
				while (waits.length > 0) await Promise.all(waits.splice(0))
			}
			return { write, reports }
		}

		beforeEach(async () => {
			setSystemTime()
			await kit.drain()
			Object.assign(hub, { away: false, during: async () => {} })
			for (
				const sql of ['delete from letters', 'delete from copies', 'delete from visits', 'delete from rooms', "insert into rooms values ('a', 'A')"]
			) await run(sql)
			await run(CLEAR)
			await stands(liveStanding(live))
			hub.told.length = 0
		})

		test('a request that wrote tells it once, with the connection of its page, and the table is empty again', async () => {
			expect(await add({ [LIVE_CONNECTION_HEADER]: MINE })).toBe(200)
			await kit.drain()
			expect(hub.heard()).toEqual([{ names: LETTER, origin: MINE }])
			expect(await left()).toBe(0)
			expect(await add({ [LIVE_CONNECTION_HEADER]: 'not a connection' })).toBe(200)
			await kit.drain()
			expect(hub.heard()).toEqual([{ names: LETTER, origin: null }])
		})

		test('it is told only once the change can be read, and the answer does not wait for the hub', async () => {
			const reached = Promise.withResolvers<void>()
			const release = Promise.withResolvers<void>()
			let seen = 0
			hub.during = async () => {
				seen = (await run('select id from letters')).length
				reached.resolve()
				await release.promise
			}
			expect(await add()).toBe(200)
			await reached.promise
			expect(seen).toBe(1)
			release.resolve()
			await kit.drain()
			expect(hub.heard()).toHaveLength(1)
		})

		test('what was rolled back, and a request that changed nothing, tell nothing', async () => {
			const log = spyOn(console, 'error').mockImplementation(() => {})
			try {
				expect(await call('letters.thrown', { room: 'a', title: 'Hello' })).toBe(500)
				expect(await call('letters.swallowed', { room: 'a', title: 'Hello' })).toBe(500)
				expect(log.mock.calls.flat().join()).toContain('statement_failed')
			} finally {
				log.mockRestore()
			}
			expect(await call('letters.idle', { room: 'a', title: 'Hello' })).toBe(200)
			expect(await call('letters.renamed')).toBe(200)
			await kit.drain()
			expect(hub.heard()).toEqual([])
			expect(await left()).toBe(0)
		})

		test.skipIf(name === 'SQLite')('what a deferred trigger writes at the commit is told with the rest', async () => {
			expect(await call('letters.add', { room: 'a', title: 'last' })).toBe(200)
			await kit.drain()
			expect(hub.heard()).toEqual([{ names: [...LETTER, ...VISIT], origin: null }])
			expect(await left()).toBe(0)
			// Nobody would ever delete it where no hub runs.
			const runtime = bootApp(serve(contract, { database: scoped(tables) }), { database })
			const write = grant('letters.write', { type: 'room', value: 'a' })
			const body = { room: 'a', title: 'last' }
			expect((await send(runtime, '/api/letters.add', { token: await token('user', [write]), body })).status).toBe(200)
			expect(await left()).toBe(0)
		})

		test.skipIf(name === 'SQLite')('what a deferred constraint refuses at the commit fails as it always did', async () => {
			const refused = await logged(async () => expect(await call('letters.add', { room: 'a', title: 'refused' })).toBe(500))
			expect(refused).toBe('fabrika: api.letters.add: handler_failed')
			expect([await run('select id from letters'), hub.heard(), await left()]).toEqual([[], [], 0])
		})

		test('every other site tells what it wrote: a statement of its own, a visitor, a webhook, a relay and a job with its claim', async () => {
			await run("insert into letters (id, room_id, title, version) values ('l', 'a', 'Hello', 1)")
			await run(CLEAR)
			const heard = async () => {
				await kit.drain()
				return hub.heard()
			}
			expect(await call('letters.renamed')).toBe(200)
			expect(await heard()).toEqual([{ names: LETTER, origin: null }])
			expect(await call('visitors.leave')).toBe(200)
			expect(await heard()).toEqual([{ names: VISIT, origin: null }])
			const bound = await clerk('/api/letters.bind', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } })
			const { result } = z.object({ result: z.object({ url: z.string(), secret: z.string() }) }).parse(await bound.json())
			const authorization = `Bearer ${result.secret}`
			const delivered = { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json', authorization } }
			expect((await kit.fetch(result.url, delivered)).status).toBe(200)
			expect(await heard()).toEqual([{ names: LETTER, origin: null }])
			expect((await kit.fetch('/wire/x', { method: 'POST' })).status).toBe(200)
			expect(await heard()).toEqual([{ names: VISIT, origin: null }])
			// The claim is a transaction of its own, before the one that sends the letter.
			expect(await kit.runJob('mail')).toMatchObject({ status: 'succeeded' })
			expect(await heard()).toEqual([{ names: LETTER, origin: null }, { names: LETTER, origin: null }])
			expect(await left()).toBe(0)
		})

		test('whoever the view lists hears of it by name', async () => {
			await run(`insert into copies select 'l', '${ANN}'`)
			await run("insert into letters (id, room_id, title, version) values ('l', 'a', 'Hello', 1)")
			await run(CLEAR)
			expect(await call('letters.renamed')).toBe(200)
			await kit.drain()
			// By themselves, once the others know: they wait for no view.
			expect(hub.heard()).toEqual([{ names: LETTER, origin: null }, { names: COPY, origin: null }])
			await run("update letters set title = 'Hello'")
			await run(CLEAR)
			await call('letters.renamed', {}, { [LIVE_CONNECTION_HEADER]: MINE })
			await kit.drain()
			expect(hub.heard()).toEqual([{ names: LETTER, origin: MINE }, { names: COPY, origin: MINE }])
		})

		test('a hub that is away hears of it once it is back, from whoever renews next', async () => {
			hub.away = true
			const log = await logged(async () => {
				expect(await add({ [LIVE_CONNECTION_HEADER]: MINE })).toBe(200)
				await kit.drain()
			})
			expect(log).toMatch(/live_publish_failed/)
			// The topics, and the mark of the row that a view is asked about.
			expect(await left()).toBe(LETTER.length + 1)
			const other = new Hub()
			await start(other).renew()
			// It may still be on its way.
			expect(other.heard()).toEqual([])
			await age(6_000)
			await start(other).renew()
			expect(other.heard()).toEqual([{ names: LETTER, origin: null }])
			expect(await left()).toBe(0)
		})

		test('what a process did not live to tell, the next one that commits tells after its own', async () => {
			await run("insert into letters (id, room_id, title, version) values ('l', 'a', 'Hello', 1)")
			await age(6_000)
			const other = new Hub()
			const next = start(other)
			expect((await next.clerk('/api/visitors.leave', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } })).status).toBe(200)
			await next.kit.drain()
			expect(other.heard()).toEqual(
				// SQLite does not tell apart who wrote what waits, and it is no less told.
				name === 'SQLite' ? [{ names: [...LETTER, ...VISIT], origin: null }] : [{ names: VISIT, origin: null }, { names: LETTER, origin: null }],
			)
			expect(await left()).toBe(0)
		})

		test('and so does the next one that commits, though it changed nothing itself', async () => {
			await run("insert into letters (id, room_id, title, version) values ('l', 'a', 'Hello', 1)")
			await age(6_000)
			const other = new Hub()
			const next = start(other)
			const headers = { 'Content-Type': 'application/json' }
			expect((await next.clerk('/api/letters.nothing', { method: 'POST', body: '{}', headers })).status).toBe(200)
			await next.kit.drain()
			expect(other.heard()).toEqual([{ names: LETTER, origin: null }])
			expect(await left()).toBe(0)
		})

		test('what is told again comes by itself, so the hub knows it and nobody hears of it beside something new', async () => {
			for (const id of ['1', '2']) {
				await run(`insert into rooms values ('${id}', 'B')`)
				await run(`insert into visits values ('${id}', 'x')`)
				// On SQLite whoever reads next names what waits.
				await run(name === 'SQLite' ? `update fabrika_live_changes set batch = 'batch ${id}' where batch is null` : 'select 1')
			}
			await age(6_000)
			const other = new Hub()
			await start(other).renew()
			const ids = other.told.map(({ ids }) => ids)
			expect(ids.every((names) => names.length === 1)).toBe(true)
			expect(new Set(ids.flat()).size).toBe(ids.length)
			expect(ids.length).toBeGreaterThan(1)
		})

		test('a request that ran out of time while its changes were read keeps nothing and tells nothing', async () => {
			const clock = performance.now.bind(performance)
			let ahead = 0
			const now = spyOn(performance, 'now').mockImplementation(() => clock() + ahead)
			const read = spyOn(LiveTeller.prototype, 'written').mockImplementation(async () => {
				ahead = 60_000
				return null
			})
			try {
				const log = await logged(async () => expect(await add()).toBe(500))
				expect(log).toContain('request_cancelled')
			} finally {
				now.mockRestore()
				read.mockRestore()
			}
			await kit.drain()
			expect([await run('select id from letters'), hub.heard(), await left()]).toEqual([[], [], 0])
		})

		test('two who tell the same change name it alike, so the hub counts one', async () => {
			const release = Promise.withResolvers<void>()
			const reached = Promise.withResolvers<void>()
			hub.during = async () => {
				reached.resolve()
				await release.promise
			}
			expect(await add()).toBe(200)
			await reached.promise
			await age(6_000)
			const other = new Hub()
			await start(other).renew()
			release.resolve()
			await kit.drain()
			const [[first] = [], [again] = []] = [hub, other].map(({ told }) => told.flatMap(({ ids }) => ids))
			// On Postgres the time of the transaction is a part of its name, and this test changed it.
			const named = /^(\d+)\.(\d+)$/.exec(first ?? '')
			expect(again).toBe(name === 'SQLite' ? first : `${named?.[1]}.${BigInt(named?.[2] ?? 0) - 6_000_000n}`)
			expect([hub.told, other.told].map((told) => told.length)).toEqual([1, 1])
			expect(await left()).toBe(0)
		})

		test('nobody hears of what is ten minutes old, since whoever listens read the rows later; but of whose access ended', async () => {
			await run("insert into letters (id, room_id, title, version) values ('l', 'a', 'Hello', 1)")
			await age(11 * 60_000)
			const other = new Hub()
			await start(other).renew()
			expect(other.heard()).toEqual([])
			expect(await left()).toBe(0)
			// A transaction takes as long before it commits: as old as its last row is what it changed, not as its first.
			await run("insert into letters (id, room_id, title, version) values ('m', 'a', 'Hello', 1)")
			await ended()
			await age(6_000)
			await run(`update fabrika_live_changes set at = at - ${name === 'SQLite' ? 3_600_000 : "interval '1 hour'"} where topic like 'letters@%'`)
			await start(other).renew()
			expect([other.ended.splice(0), other.heard()]).toEqual([['ann'], [{ names: LETTER, origin: null }]])
			await run("insert into letters (id, room_id, title, version) values ('n', 'a', 'Hello', 1)")
			await ended()
			await age(11 * 60_000)
			await start(other).renew()
			expect([other.ended, other.heard(), await left()]).toEqual([['ann'], [], 0])
		})

		test('one change that the hub does not take holds up no other, and is told with the next look', async () => {
			for (const id of ['1', '2', '3']) {
				await run(`insert into visits values ('${id}', 'x')`)
				// On SQLite whoever reads next names what waits.
				if (name === 'SQLite') await run(`update fabrika_live_changes set batch = 'batch ${id}' where batch is null`)
			}
			await age(6_000)
			const other = new Hub()
			const next = start(other)
			let refused = 0
			other.during = async () => {
				if (++refused === 1) throw new Error('too large')
			}
			expect(await logged(next.renew)).toMatch(/^fabrika: .*live_publish_failed.*$/)
			expect([other.heard().length, await left()]).toEqual([2, 1])
			later(6_000)
			await next.renew()
			expect([other.heard().length, await left()]).toEqual([1, 0])
		})

		test('whoever a view names hears of it too where the process died right after it told the others alone', async () => {
			await run(`insert into copies values ('l', '${ANN}')`)
			await run("insert into letters (id, room_id, title, version) values ('l', 'a', 'Hello', 1)")
			await age(6_000)
			const other = new Hub()
			other.lost = true
			await logged(start(other).renew)
			other.lost = false
			const [first] = other.told.splice(0)
			await start(other).renew()
			// The hub passes over what it knows by all its names, and what a view answered has none.
			expect(other.told.map(({ ids }) => ids)).toEqual([first?.ids ?? [], []])
			expect([other.heard(), await left()]).toEqual([[{ names: LETTER, origin: null }, { names: COPY, origin: null }], 0])
		})

		test('a view that fails is in the log and keeps nobody else waiting, and nobody asks it again about the same change', async () => {
			await run(`insert into copies values ('l', '${ANN}'), ('l', 'broken')`)
			await run("insert into letters (id, room_id, title, version) values ('l', 'a', 'Hello', 1)")
			await run(CLEAR)
			const log = await logged(async () => {
				expect(await call('letters.renamed')).toBe(200)
				await kit.drain()
			})
			expect(log).toMatch(/^fabrika: letter_readers did not answer who reads the changed rows of letters: live_readers_failed.*$/)
			expect(log).not.toContain('broken')
			expect([hub.heard(), await left()]).toEqual([[{ names: LETTER, origin: null }], 0])
			await run("delete from copies where who = 'broken'")
			later(6_000)
			await start(hub).renew()
			expect(hub.heard()).toEqual([])
		})

		test('the triggers that its deploy put in place are its own, whichever release of the platform made them of its contract', async () => {
			const [older, foreign] = [`!1.${'0'.repeat(64)}`, `!2.${'0'.repeat(64)}`]
			await stands(older)
			const [named, alone] = [new Hub(), new Hub()]
			await deployed(alone).write()
			expect([alone.heard(), await left() > 0]).toEqual([[], true])
			await deployed(named, older).write()
			await age(6_000)
			later(6_000)
			await deployed(named, older).write()
			expect([new Set(named.heard().flatMap(({ names }) => names)), await left()]).toEqual([new Set(LETTER), 0])
			// It does not know what one of another form means, whoever says that it is its own.
			await stands(foreign, 60)
			const told = deployed(named, foreign)
			expect(await logged(told.write)).toMatch(/of another release of the framework than its own.*: live_triggers_not_ours$/)
			expect([named.heard(), told.reports.length]).toEqual([[], 1])
		})

		test.each([`!1.${'f'.repeat(64)}`, '!', '-#ann', ' '])(
			'a row beside the one that names its triggers (%s) holds nothing up and hides nobody',
			async (topic) => {
				const to = new Hub()
				const other = start(to)
				// The kit has put its own triggers in place by then, as a deploy does, which takes every such row away.
				await other.renew()
				await run("insert into letters (id, room_id, title, version) values ('l', 'a', 'Hello', 1)")
				await ended()
				await age(6_000)
				// Before its own, so that what counts is not which one the database answers first.
				await stands(null)
				for (const row of [topic, liveStanding(live)]) {
					await run(
						name === 'SQLite'
							? `insert into fabrika_live_changes (batch, topic, at) values ('', '${row}', 0)`
							: `insert into fabrika_live_changes (tx, topic) values ('0', '${row}')`,
					)
				}
				later(6_000)
				try {
					await other.renew()
					expect([to.ended, to.heard().map(({ names }) => names)]).toEqual([['ann'], [LETTER]])
				} finally {
					await stands(liveStanding(live))
					await run("delete from fabrika_live_changes where topic not like '!%'")
				}
			},
			10_000,
		)

		test.each(
			[
				['none', null, 'no deploy put live triggers into its database'],
				['unfinished', '!', 'the last deploy left no live triggers in its database: it failed, or it went back to a version'],
				['other', `!1.${'0'.repeat(64)}`, 'the live triggers in its database are of another deploy'],
			] as const,
		)('while its triggers do not stand (%s) it tells ends alone, and says why once a deploy would long be over', async (why, topic, text) => {
			const to = new Hub()
			const told = deployed(to)
			if (topic !== null) {
				await stands(topic, 9)
				expect([await logged(told.write), told.reports]).toEqual(['', []])
			}
			await stands(topic, 11)
			later(6_000)
			const log = await logged(async () => {
				for (let write = 0; write < 3; write++) {
					await told.write()
					later(6_000)
				}
			})
			expect(log).toBe(`${log.split('\n')[0]}`)
			expect(log).toMatch(new RegExp(`^fabrika: open pages are told of no change: ${text}.*: live_triggers_not_ours$`))
			expect(told.reports).toHaveLength(1)
			expect(told.reports[0]).toContain(JSON.stringify(['fabrika-live-triggers-not-ours', why]))
			await ended()
			later(6_000)
			await told.write()
			expect([to.heard(), new Set(to.ended), await left() > 0]).toEqual([[], new Set(['ann']), true])
			// It is still so an hour later. What nobody told by then nobody needs.
			await age(60 * 60_000)
			later(60 * 60_000)
			expect((await logged(told.write)).split('\n')).toHaveLength(1)
			// But for its own: SQLite's triggers do not know what time this test says it is.
			expect([told.reports.length, await left()]).toEqual([2, name === 'SQLite' ? 0 : LETTER.length + 1])
			setSystemTime()
			await stands(liveStanding(live))
			await told.write()
			expect([...new Set(to.heard().flatMap(({ names }) => names))].sort()).toEqual(LETTER)
		})

		test('what is ten minutes old is gone also while the hub ends nobody, but not whose access ended', async () => {
			await run("insert into letters (id, room_id, title, version) values ('l', 'a', 'Hello', 1)")
			await ended()
			await age(11 * 60_000)
			const other = new Hub()
			other.keeps = true
			expect(await logged(start(other).renew)).toContain('live_publish_failed')
			expect(await run("select topic from fabrika_live_changes where topic not like '!%'")).toEqual([{ topic: '-#ann' }])
			other.keeps = false
			await start(other).renew()
			expect([other.ended, other.heard(), await left()]).toEqual([['ann'], [], 0])
		})

		test('no run of a job waits until the views are asked who reads what another one wrote, nor does the next one after a kick', async () => {
			const asked = Promise.withResolvers<void>()
			const letter = async (id: string) => await run(`insert into letters (id, room_id, title, version) values ('${id}', 'a', 'Hello', 1)`)
			const unsent = async (): Promise<number> => (await run("select id from letters where title = 'Hello'")).length
			const to = new Hub()
			let kicked = false
			let written = false
			/** The claim and the letter it sends are two transactions; the job is kicked while it tells of the first. */
			to.during = async ({ ids }) => {
				// What a view answered has no name of its own. The view, or what is told of its answer, takes as long as it likes.
				if (ids.length === 0) return await asked.promise
				if (kicked) return
				kicked = true
				await letter('2')
				await run("insert into fabrika_job_kicks (job, pending) values ('mail', true) on conflict (job) do update set pending = true")
				written = true
			}
			await run("insert into copies values ('1', 'ann'), ('2', 'ann')")
			await letter('1')
			let over = false
			const both = start(to).kit.runJob('mail').finally(() => {
				over = true
			})
			for (let turn = 0; turn < 400 && !(written && await unsent() === 0); turn++) await Bun.sleep(5)
			expect([written, await unsent()]).toEqual([true, 0])
			// The process itself does wait, or the views would not be asked where it ends with the run.
			expect(over).toBe(false)
			asked.resolve()
			expect(await both).toMatchObject({ status: 'succeeded' })
			expect(new Set(to.heard().flatMap(({ names }) => names))).toEqual(new Set([...LETTER, ...COPY]))
		})

		test('where no hub runs, nothing is kept', async () => {
			const runtime = bootApp(serve(contract, { database: scoped(tables) }), { database })
			const write = grant('letters.write', { type: 'room', value: 'a' })
			expect((await send(runtime, '/api/letters.add', { token: await token('user', [write]), body: { room: 'a', title: 'Hello' } })).status).toBe(200)
			expect((await run('select id from letters')).length).toBe(1)
			expect(await left()).toBe(0)
		})
	})
}
/** A teller whose views are `ask`, over changes that a test makes up. */
function telling(
	ask: (rows: readonly string[]) => Promise<readonly string[]>,
	tables = live,
	silent: LiveSilence | null = null,
	/** The end that waits once so many were told and taken out. */
	waits: (gone: number) => LiveBatch | null = () => null,
	others: LiveBatch[] = [],
) {
	const hub = new Hub()
	const said: LiveSilence[] = []
	const unanswered: string[] = []
	let gone = 0
	const teller = new LiveTeller({
		to: { hub, keys: new LiveKeys([Buffer.from(KEY, 'base64url')], '') },
		tables,
		standing: 'mine',
		data: { ...unused, direct: () => sessionOf(sqlite) },
		silent: async (why) => void said.push(why),
		unanswered: async (_table, view) => void unanswered.push(view),
		changes: {
			standing: () => 'mine',
			stoodSince: async () => true,
			take: async () => {},
			written: async () => null,
			drop: async () => {},
			forgetOld: async () => {},
			left: async () => others.splice(0),
			waiting: async () => ({ end: waits(gone), silent: silent === null ? null : { why: silent, ms: Number.POSITIVE_INFINITY } }),
			ended: async () => void gone++,
			forget: async () => {},
			told(_tables, { written }) {
				if (written.includes('unreadable')) throw new RangeError('too many')
				return {
					topics: written.filter((name) => name.startsWith('letters#')),
					lost: written.includes('-#ann') ? async () => ['ann'] : null,
					gained: written.some((name) => name.startsWith('+#')) ? async () => written.filter((name) => name.startsWith('+#')) : null,
					marked: written.length === 0 ? [] : [{ table: 'letters', view: 'letter_readers', name: 'v', marks: written, topics: () => ask(written) }],
				}
			},
		},
	})
	const change = (row: string, origin: string | null = null) => teller.tell({ key: row, id: row, written: [row] }, origin, null).after
	return { hub, change, unanswered, said, teller }
}

test('one that cannot be read fails nobody and holds up no other, and whose access it ended is told all the same', async () => {
	const waits: LiveBatch = { key: '7', id: '7', written: ['-#ann'] }
	const others = ['unreadable', 'letters#1'].map((name): LiveBatch => ({ key: name, id: name, written: [name] }))
	const { hub, teller } = telling(async () => [], live, null, (gone) => gone === 0 ? waits : null, others)
	const log = spyOn(console, 'error').mockImplementation(() => {})
	try {
		const { told, ended, after } = teller.tell({ key: '8', id: '8', written: ['unreadable', '-#ann'] }, null, null)
		expect(ended).not.toBeNull()
		await Promise.all([told, ended])
		expect([hub.ended, hub.told]).toEqual([['ann'], []])
		await after
		expect(hub.told.flatMap(({ ids }) => ids)).toEqual(['letters#1'])
		expect(log.mock.calls.flat().join('\n')).toContain('live_publish_failed')
	} finally {
		log.mockRestore()
	}
})

test('people who gained access count into what one transaction may tell, and past that none of them is told', async () => {
	const { hub, teller } = telling(async () => [])
	const tell = async (letters: number, people: number) => {
		const written = [
			...Array.from({ length: letters }, (_, index) => `letters#${index}`),
			...Array.from({ length: people }, (_, index) => `+#p${index}`),
		]
		await teller.tell({ key: '8', id: '8', written }, null, null).told
		return hub.told.splice(0).map(({ topics }) => topics.length)
	}
	expect(await tell(100, 9_900)).toEqual([10_000])
	expect(await tell(100, 9_901)).toEqual([100])
	expect(await tell(1, 100_000)).toEqual([1])
})

test('an end that does not go out of the table once it was told holds up every change, and nobody looks for it for ever', async () => {
	const stuck: LiveBatch = { key: '7', id: '7', written: ['-#ann'] }
	const { hub, change } = telling(async () => [], live, null, () => stuck)
	const log = spyOn(console, 'error').mockImplementation(() => {})
	try {
		expect(await Promise.race([change('1').then(() => 'over'), Bun.sleep(5_000)])).toBe('over')
		expect(log.mock.calls.flat().join('\n')).toContain('live_publish_failed')
	} finally {
		log.mockRestore()
	}
	expect([new Set(hub.ended), hub.told]).toEqual([new Set(['ann']), []])
}, 10_000)

test('a contract that tells of no table misses no triggers', async () => {
	const { change, said } = telling(async () => [], {}, 'none')
	await change('1')
	expect(said).toEqual([])
	const other = telling(async () => [], live, 'none')
	await other.change('1')
	expect(other.said).toEqual(['none'])
})

test('one round of questions at a time, however many write and however slow the view is, and nobody is left out', async () => {
	const rounds: (readonly string[])[] = []
	let [running, most] = [0, 0]
	const { hub, change } = telling(async (rows) => {
		most = Math.max(most, ++running)
		rounds.push(rows)
		await Bun.sleep(20)
		running--
		return rows.map((row) => `letters%copied#${row}@*`)
	})
	await Promise.all(Array.from({ length: 250 }, (_, index) => change(`${index}`)))
	expect(most).toBe(1)
	// Whoever came while others were asked about is asked about together, a hundred at a time.
	expect([rounds.length <= 4, Math.max(...rounds.map((rows) => rows.length))]).toEqual([true, 100])
	expect(new Set(rounds.flat()).size).toBe(250)
	expect(hub.told.flatMap(({ topics }) => topics)).toHaveLength(250)
})

test('whoever asks waits for the round that takes its row, and not for those that come after', async () => {
	const { change } = telling(async () => {
		await Bun.sleep(20)
		return []
	})
	const more = [change('under way')]
	await Bun.sleep(1)
	const mine = change('mine').then(() => 'over')
	let writing = true
	// More than a round takes, so there is always somebody left.
	const others = (async () => {
		for (let row = 0; writing; row++) {
			more.push(...Array.from({ length: 50 }, (_, index) => change(`${row}.${index}`)))
			await Bun.sleep(2)
		}
	})()
	expect(await Promise.race([mine, Bun.sleep(10_000)])).toBe('over')
	writing = false
	await others
	await Promise.all(more)
}, 60_000)

test('a row that is written all the time keeps nobody who wrote it for longer than a round may take', async () => {
	let writing = true
	const others: Promise<void>[] = []
	const { change } = telling(async () => {
		// Marked anew before the round is over, so it is never seen as asked about.
		if (writing) others.push(change('busy'))
		await Bun.sleep(5)
		return []
	})
	const mine = change('busy').then(() => 'over')
	expect(await Promise.race([mine, Bun.sleep(500)])).toBeUndefined()
	setSystemTime(Date.now() + 31_000)
	try {
		expect(await Promise.race([mine, Bun.sleep(5_000)])).toBe('over')
	} finally {
		writing = false
		setSystemTime()
	}
	await Promise.all(others)
}, 20_000)

test('a row that two pages changed is news to both, and one that one page changed says so', async () => {
	const [asked, first] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
	const { hub, change } = telling(async (rows) => {
		asked.resolve()
		await first.promise
		return rows.map((row) => `letters%copied#${row}@*`)
	})
	const work = [change('a', MINE)]
	await asked.promise
	work.push(change('b', MINE), change('b', 'x'.repeat(22)), change('b', 'x'.repeat(22)))
	await Bun.sleep(5)
	const answered = Date.now()
	first.resolve()
	await Promise.all(work)
	await change('c', MINE)
	expect(hub.told.map(({ origin }) => origin)).toEqual([MINE, null, MINE])
	// Known since before the view was asked: whoever lost access while it answered hears nothing of it.
	expect(hub.told[0]?.at).toBeLessThan(answered)
})

test('a round that never ends is taken for dead, and the next one is asked', async () => {
	const { hub, change } = telling((rows) =>
		rows.includes('dead') ? new Promise(() => {}) : Promise.resolve(rows.map((row) => `letters%copied#${row}@*`))
	)
	void change('dead')
	await Bun.sleep(1)
	const early = change('early')
	await Bun.sleep(250)
	expect(hub.told).toEqual([])
	setSystemTime(Date.now() + 31_000)
	try {
		await Promise.all([early, change('late')])
	} finally {
		setSystemTime()
	}
	expect(hub.told.map(({ topics }) => topics.length)).toEqual([2])
})

suite('SQLite', sqlite.database)
suite('Postgres', postgres?.database ?? null)
