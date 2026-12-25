// Access taken away, from the statement that takes it to the frames of the person's page (ADR-0106): once whoever took it
// away sees it done, nothing reaches them any more, not even of a write that was under way. Two processes of an
// application over one database and the real hub. And a deploy, which may take access away without a word, while the
// release before it serves on. On SQLite always, on Postgres when FABRIKA_TEST_POSTGRES_URL is set.

import { defineApp, defineVocabulary } from '@fabrika/app/contract'
import { serve } from '@fabrika/app/implement'
import { LIVE_RENEW_PATH } from '@fabrika/auth-core'
import { type Database, scoped, type TypedColumnList } from '@fabrika/db'
import { SQLITE_FRAMEWORK_MIGRATIONS } from '@fabrika/db/migrations-sqlite'
import { contractLiveTables, defineTables, type LiveTables } from '@fabrika/db/tables'
import { testDatabase as postgresDatabase } from '@fabrika/db/testing'
import { testDatabase as sqliteDatabase } from '@fabrika/db/testing-sqlite'
import { Database as BunDatabase } from 'bun:sqlite'
import { afterAll, afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod/v4'
import { runFixedStatement, sessionOf } from '../../../db/src/database'
import { liveChanges } from '../../../db/src/live-changes'
import { sqliteLiveTriggers } from '../../../db/src/live-triggers'
import { openSqlite } from '../../../db/src/sqlite'
import { bunSqliteStorage } from '../../../db/src/sqlite-bun'
import { planSqliteMigrations } from '../../../db/src/sqlite-migrate'
import { takesLiveTriggers, testLiveTriggers } from '../../../db/src/testing-live'
import { compileContract } from '../contract/compile'
import { LiveKeys } from '../live/grant'
import { type HubSocket, type LiveCaller, type LiveChange, type LiveConnection, type LiveEnd, LiveHub } from '../live/hub'
import { type ChangeLog, MemoryChangeLog, SqlChangeLog } from '../live/log'
import { LIVE_ENDS, LIVE_TELL_MS, type LivePort } from '../live/port'
import { LIVE_CLOSE, LIVE_LIMITS, parseServerFrame, type ServerFrame } from '../live/protocol'
import { gainTopic } from '../live/telling'
import { bootTestKit } from '../testing/kit'

interface DB {
	rooms: { id: string; name: string }
	people: { id: string; account: string; state: string | null }
	members: { id: string; room_id: string; who: string }
	letters: { id: string; room_id: string; title: string }
}

const inRoom = { foreignKeys: [{ columns: ['room_id'], table: 'rooms', references: ['id'] }] } as const
const columns: TypedColumnList<DB> = {
	rooms: { columns: ['id', 'name'], foreignKeys: [] },
	people: { columns: ['id', 'account', 'state'], foreignKeys: [] },
	members: { columns: ['id', 'room_id', 'who'], ...inRoom },
	letters: { columns: ['id', 'room_id', 'title'], ...inRoom },
}

const vocabulary = defineVocabulary({
	app: 'notes',
	dimensions: { room: {} },
	actions: { 'letters.read': 'Read letters', 'letters.write': 'Write letters' },
	relations: { works: { dimension: 'room' } },
	roles: { clerk: { grants: ['letters.read', 'letters.write'] } },
	realtime: true,
})

const tables = defineTables(vocabulary, columns)({
	rooms: { scope: { dimension: 'room' }, actions: { read: 'letters.read' } },
	people: { scope: { app: 'who has an account' }, actions: { read: 'letters.read' }, live: false },
	members: {
		scope: { child: 'rooms' },
		actions: { read: 'letters.read', insert: 'letters.write', delete: 'letters.write' },
		insert: ['who'],
		confers: { works: { principal: 'who', assign: {} } },
	},
	letters: { scope: { child: 'rooms' }, actions: { read: 'letters.read', insert: 'letters.write' }, insert: ['title'] },
})

const app = defineApp(vocabulary, tables, {
	caller: { table: 'people', principal: 'account', missing: 'No account.', refuse: [{ column: 'state', equals: 'left', message: 'Left.' }] },
})
const Nothing = z.strictObject({})
const Room = z.strictObject({ room: z.string(), text: z.string() })
const inside = { action: 'letters.write', in: 'room', from: 'room' } as const

const rooms = app.group({ callers: ['human'] }, (r) => ({
	write: r.mutation({ input: Room, output: Nothing, access: inside, caller: false }).handle(async ({ input, ctx }) => {
		await ctx.db.target.letters.insert({ title: input.text })
		return {}
	}),
	join: r.mutation({ input: Room, output: Nothing, access: inside, caller: false }).handle(async ({ input, ctx }) => {
		await ctx.db.target.members.insert({ who: input.text })
		return {}
	}),
	/** Takes everybody out, and writes about it. */
	empty: r.mutation({ input: Room, output: Nothing, access: inside, caller: false }).handle(async ({ input, ctx }) => {
		await ctx.db.target.letters.insert({ title: input.text })
		const { items } = await ctx.db.target.members.list({ limit: 200 })
		for (const { id } of items) await ctx.db.target.members.remove(id)
		return {}
	}),
	/** Takes away what no row says, of a person or of one connection of theirs, and writes about it. */
	dismiss: r.mutation({ input: Room, output: Nothing, access: inside, caller: false }).handle(async ({ input, ctx }) => {
		await ctx.db.target.letters.insert({ title: 'Dismissed' })
		const [person = '', connection] = input.text.split(' ')
		ctx.live.close(person, connection === undefined ? undefined : { connection })
		return {}
	}),
	/** The same, and it writes nothing. */
	close: r.mutation({ input: Room, output: Nothing, access: inside, caller: false }).handle(({ input, ctx }) => {
		ctx.live.close(input.text)
		return {}
	}),
	leave: r.mutation({ input: Nothing, output: Nothing, access: { action: 'letters.write', app: true }, caller: false, sql: 'write' })
		.handle(async ({ ctx }) => {
			await ctx.sql(Nothing)`update people set state = 'left' where account = 'ann'`
			return {}
		}),
}))

const contract = app.contract((c) => ({ web: c.spa('/', { dir: 'dist/web', access: { member: true } }), api: c.rpc('/api', { rooms }) }))

const migration = (strict: string) => `
CREATE TABLE rooms (id TEXT PRIMARY KEY, name TEXT NOT NULL)${strict};
CREATE TABLE people (id TEXT PRIMARY KEY, account TEXT NOT NULL UNIQUE, state TEXT)${strict};
CREATE TABLE members (id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms (id), who TEXT NOT NULL)${strict};
CREATE TABLE letters (id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms (id), title TEXT NOT NULL)${strict};
`
const directory = mkdtempSync(join(tmpdir(), 'fabrika-live-lost-'))
for (const [name, strict] of [['sqlite', ' STRICT'], ['postgres', '']] as const) {
	mkdirSync(join(directory, name))
	writeFileSync(join(directory, name, '20261225120000_rooms.sql'), migration(strict))
}
const live = contractLiveTables(compileContract(contract, tables))
const label = 'live-lost.test.ts'
const sqlite = await sqliteDatabase({ migrations: join(directory, 'sqlite'), label, live })
const postgres = await postgresDatabase({ migrations: join(directory, 'postgres'), label, live })
afterAll(async () => {
	await sqlite.close()
	await postgres?.close()
	rmSync(directory, { recursive: true })
})

const KEY = Buffer.alloc(32, 5).toString('base64url')
const keys = new LiveKeys([Buffer.from(KEY, 'base64url')])

class Page implements HubSocket {
	closed: number | null = null
	readonly frames: ServerFrame[] = []

	constructor(private kept: LiveConnection, private readonly wire: string[]) {}

	/** What it was granted, which it may show again once it came back. */
	grant = ''

	get id(): string {
		return this.kept.id
	}

	get open(): boolean {
		return this.closed === null
	}

	connection(): LiveConnection {
		return this.kept
	}

	keep(connection: LiveConnection): void {
		this.kept = connection
	}

	send(text: string): void {
		this.wire.push(text)
		const parsed = parseServerFrame(text)
		if (parsed.kind !== 'frame') throw new Error(`the hub sent ${text}`)
		this.frames.push(parsed.frame)
	}

	close(code: number): void {
		this.closed = code
	}

	heard(): ServerFrame[] {
		return this.frames.splice(0)
	}
}

/** The one hub of the environment. Its clock may run ahead, which is time that passed for its pages. */
class Environment {
	readonly wire: string[] = []
	readonly #pages: Page[] = []
	readonly #log: () => ChangeLog
	#hub: LiveHub
	ahead = 0

	/** `log` opens the hub's memory, as it does whenever it starts. */
	constructor(log: () => ChangeLog = () => new MemoryChangeLog(Date.now() - 60_000)) {
		this.#log = log
		this.#hub = this.#started()
	}

	#started(): LiveHub {
		return new LiveHub({
			sockets: (principal) => this.#pages.filter((page) => page.open && (principal === undefined || page.connection().principal === principal)),
			socket: (connection) => this.#pages.find((page) => page.open && page.id === connection) ?? null,
			log: this.#log(),
			wake: () => {},
			keys,
			now: () => this.now(),
			release: null,
		})
	}

	/** It slept, and knows of its pages by what is kept beside each. */
	restart(): void {
		this.#hub = this.#started()
	}

	now(): number {
		return Date.now() + this.ahead
	}

	/** A page of `principal` that shows what `topics` are of, or shows `grant` once more. */
	page(principal: string, topics: readonly string[], grant?: string): Page {
		const now = this.now()
		let page: Page | null = null
		this.#hub.open({ principal, external: false, askedAt: now, validUntil: now + 300_000 }, '1', (connection) => {
			page = new Page(connection, this.wire)
			this.#pages.push(page)
			return page
		})
		const opened = this.#pages.at(-1)
		if (page === null || opened === undefined) throw new Error('not accepted')
		opened.grant = grant ?? keys.sign({ principal, external: false, startedAt: now, until: now + 300_000, topics: keys.topics(topics) })
		this.#hub.message(opened, JSON.stringify({ type: 'sub', grants: [opened.grant] }))
		expect(opened.heard()).toMatchObject([{ type: 'hello' }, ...(grant === undefined ? [] : [{ type: 'stale' }])])
		return opened
	}

	/** What one process of the application tells the hub through. */
	port(): Line {
		return new Line(() => this.#hub)
	}
}

/** One process's way to the hub, which may be slow. */
class Line implements LivePort {
	readonly calls: string[] = []
	/** Settles when a call may reach the hub. */
	before: (call: 'remove' | 'publish') => Promise<void> = async () => {}

	constructor(private readonly hub: () => LiveHub) {}

	open = () => Promise.resolve(new Response(null, { status: 204 }))
	renew = (connection: string, caller: LiveCaller) => Promise.resolve(this.hub().renew(connection, caller))

	async remove(ends: readonly LiveEnd[], at: number): Promise<void> {
		this.calls.push(`remove ${ends.length}`)
		await this.before('remove')
		this.hub().remove(ends, at)
	}

	async publish(change: LiveChange): Promise<void> {
		this.calls.push('publish')
		await this.before('publish')
		this.hub().publish(change)
	}
}

const ROOM = ['letters@room/a', 'members@room/a']
/** What waits to be told, beside what says whose triggers stand. */
const WAITING = "select topic from fabrika_live_changes where topic not like '!%'"
const CLEAR = "delete from fabrika_live_changes where topic not like '!%'"

/** One process of the application over `database`, which reaches the hub by `hub`. */
function processOf(database: Database, hub: LivePort) {
	const { kit } = bootTestKit(serve(contract, { database: scoped(tables) }), { database }, { live: hub, liveKeys: KEY })
	const clerk = kit.browser(kit.testCaller([{ action: 'letters.read' }, { action: 'letters.write' }]))
	const call = async (path: string, text = ''): Promise<void> => {
		const body = JSON.stringify(path === 'leave' ? {} : { room: 'a', text })
		const answer = await clerk(`/api/rooms.${path}`, { method: 'POST', body, headers: { 'Content-Type': 'application/json' } })
		expect([answer.status, await answer.text()]).toMatchObject([200, expect.any(String)])
	}
	/** What `page` asks for twice a minute: to stay connected. */
	const renew = async (page: Page): Promise<number> => {
		const person = kit.browser(kit.testCaller([{ action: 'letters.read' }], { id: page.connection().principal }))
		const body = JSON.stringify({ connection: page.id })
		const { status } = await person(LIVE_RENEW_PATH, { method: 'POST', body, headers: { 'Content-Type': 'application/json' } })
		await kit.drain()
		return status
	}
	return { kit, call, renew }
}

function suite(name: string, database: Database | null): void {
	describe.skipIf(database === null)(`on ${name}`, () => {
		if (database === null) return
		const run = async (sql: string) => await runFixedStatement(sessionOf({ database }), sql, [])
		const start = (hub: LivePort) => processOf(database, hub)
		/** Two processes and the hub they share. */
		const setup = () => {
			const environment = new Environment()
			const [near, far] = [environment.port(), environment.port()]
			return { environment, near, far, one: start(near), other: start(far) }
		}

		beforeEach(async () => {
			for (
				const sql of [
					'delete from letters',
					'delete from members',
					'delete from people',
					'delete from rooms',
					"insert into rooms values ('a', 'A')",
					"insert into people values ('1', 'ann', null)",
					"insert into members values ('1', 'a', 'ann')",
					CLEAR,
				]
			) await run(sql)
		})

		test('nothing comes after the answer, not even of a write that was under way, nor to the page that came back', async () => {
			const { environment, far, one, other } = setup()
			const [ann, bob] = [environment.page('ann', ROOM), environment.page('bob', ROOM)]
			await one.call('write', 'Hello')
			await one.kit.drain()
			expect([ann.heard(), bob.heard()]).toMatchObject([[{ type: 'changed' }], [{ type: 'changed' }]])

			// Another process committed a letter, and is only about to tell of it.
			const told = Promise.withResolvers<void>()
			const release = Promise.withResolvers<void>()
			far.before = async () => {
				told.resolve()
				await release.promise
			}
			await other.call('write', 'On its way')
			await told.promise
			await one.call('empty', 'Nobody is left')
			expect([ann.closed, ann.heard()]).toEqual([LIVE_CLOSE.removed, []])
			await one.kit.drain()
			// She may come back for what is still hers, and even with what was: the hub knows no names.
			environment.ahead = LIVE_LIMITS.clocksMs + 1_000
			const again = environment.page('ann', ROOM)
			release.resolve()
			await other.kit.drain()
			expect([ann.heard(), again.heard()]).toEqual([[], []])
			expect([bob.closed, bob.heard()]).toMatchObject([null, [{ type: 'changed' }, { type: 'changed' }]])
			expect(environment.wire.join('\n')).not.toMatch(/[@#]|letters|members|works|people|"(ann|bob)"/)
		})

		test('she is let go of before anybody hears of the change that did it', async () => {
			const { environment, near, one } = setup()
			environment.page('ann', ROOM)
			await one.call('empty', 'x')
			await one.kit.drain()
			expect(near.calls).toEqual(['remove 1', 'publish'])
			await run(CLEAR)
			near.calls.length = 0
			await one.call('write', 'x')
			await one.kit.drain()
			expect(near.calls).toEqual(['publish'])
			await run(`insert into members (id, room_id, who) ${numbered(LIVE_ENDS + 2)}`)
			await run(CLEAR)
			near.calls.length = 0
			await one.call('empty', 'x')
			await one.kit.drain()
			expect(near.calls).toEqual([`remove ${LIVE_ENDS}`, 'remove 1', 'publish'])
		})

		test('the answer waits for that, and for two seconds at most', async () => {
			const { environment, near, one } = setup()
			const ann = environment.page('ann', ROOM)
			const [asked, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
			near.before = () => {
				asked.resolve()
				return release.promise
			}
			let answered = false
			const work = one.call('empty', 'x').then(() => {
				answered = true
			})
			await asked.promise
			await Bun.sleep(300)
			expect([near.calls, answered]).toEqual([['remove 1'], false])
			await work
			expect(ann.closed).toBeNull()
			release.resolve()
			await one.kit.drain()
			expect(ann.closed).toBe(LIVE_CLOSE.removed)
		})

		test('a hub that does not answer: the write is done after two seconds, and she is let go of when her page renews next', async () => {
			const { environment, near, one } = setup()
			const ann = environment.page('ann', ROOM)
			const silent = Promise.withResolvers<void>()
			near.before = () => silent.promise
			const log = spyOn(console, 'error').mockImplementation(() => {})
			try {
				const asked = performance.now()
				await one.call('empty', 'x')
				// The hub is still being waited for, `LIVE_TELL_MS` in all; the answer did not take that long.
				expect(performance.now() - asked).toBeWithin(1_900, LIVE_TELL_MS)
				expect([near.calls, log.mock.calls]).toEqual([['remove 1'], []])
				expect(await run('select id from members')).toEqual([])
				silent.reject(new Error('no answer'))
				await one.kit.drain()
				expect(log.mock.calls.flat().join()).toContain('live_publish_failed')
			} finally {
				log.mockRestore()
			}
			expect(ann.closed).toBeNull()
			await run(`update fabrika_live_changes set at = at - ${name === 'SQLite' ? 6_000 : "interval '6 seconds'"}`)
			// Any process may get the renewal, which finds the connection gone if that comes second. Where the hub still does not
			// answer, the connection ends for want of one.
			expect([200, 404]).toContain(await start(environment.port()).renew(ann))
			expect(ann.closed).toBe(LIVE_CLOSE.removed)
			expect(await run(WAITING)).toEqual([])
		})

		test('a hub that is away holds up nobody, and hears of it from whoever tells next', async () => {
			const { environment, near, one } = setup()
			const [ann, bob] = [environment.page('ann', ROOM), environment.page('bob', ROOM)]
			near.before = () => Promise.reject(new Error('away'))
			const log = spyOn(console, 'error').mockImplementation(() => {})
			try {
				await one.call('empty', 'x')
				await one.kit.drain()
				expect(log.mock.calls.flat().join()).toContain('live_publish_failed')
			} finally {
				log.mockRestore()
			}
			expect([ann.closed, bob.heard()]).toEqual([null, []])
			await run(`update fabrika_live_changes set at = at - ${name === 'SQLite' ? 6_000 : "interval '6 seconds'"}`)
			const next = start(environment.port())
			await next.call('write', 'y')
			await next.kit.drain()
			// First of all, whatever was written since: she hears nothing of it.
			expect([ann.closed, ann.heard()]).toEqual([LIVE_CLOSE.removed, []])
			expect(bob.heard().length).toBeGreaterThan(0)
		})

		/** Runs `work` while the hub takes nothing of `kind`, and answers the log. */
		const refusing = async (line: Line, kind: 'remove' | 'publish', work: () => Promise<void>): Promise<string> => {
			line.before = (call) => call === kind ? Promise.reject(new Error('away')) : Promise.resolve()
			const log = spyOn(console, 'error').mockImplementation(() => {})
			try {
				await work()
				return log.mock.calls.flat().join()
			} finally {
				log.mockRestore()
				line.before = async () => {}
			}
		}
		const later = () => run(`update fabrika_live_changes set at = at - ${name === 'SQLite' ? 6_000 : "interval '6 seconds'"}`)

		test('while the hub does not take that, the process tells of no change, and once it does, of her end first', async () => {
			const { environment, near, one } = setup()
			const [ann, bob] = [environment.page('ann', ROOM), environment.page('bob', ROOM)]
			const said = await refusing(near, 'remove', async () => {
				await one.call('empty', 'x')
				await one.kit.drain()
				await one.call('write', 'y')
				await one.kit.drain()
			})
			expect(said).toContain('live_publish_failed')
			expect([ann.closed, ann.heard(), bob.heard()]).toEqual([null, [], []])
			// Not only what is old enough for others to look for.
			await one.call('write', 'z')
			await one.kit.drain()
			expect([ann.closed, ann.heard()]).toEqual([LIVE_CLOSE.removed, []])
			expect(bob.heard()).toMatchObject([{ type: 'changed' }])
		})

		test('nor does another process, which finds such an end in the table, however lately it came there', async () => {
			const { environment, near, far, one, other } = setup()
			const [ann, bob] = [environment.page('ann', ROOM), environment.page('bob', ROOM)]
			await refusing(near, 'remove', async () => {
				await one.call('empty', 'x')
				await one.kit.drain()
			})
			await refusing(far, 'remove', async () => {
				await other.call('write', 'y')
				await other.kit.drain()
			})
			expect([ann.closed, ann.heard(), bob.heard()]).toEqual([null, [], []])
			await other.call('write', 'z')
			await other.kit.drain()
			expect([ann.closed, ann.heard()]).toEqual([LIVE_CLOSE.removed, []])
			expect(bob.heard()).toMatchObject([{ type: 'changed' }])
		})

		test('of many changes that nobody told, however old, an end is told first', async () => {
			const { environment, near, far, one, other } = setup()
			const [ann, bob] = [environment.page('ann', ROOM), environment.page('bob', ROOM)]
			await refusing(near, 'publish', async () => {
				for (let index = 0; index < 25; index++) await one.call('write', `${index}`)
				await one.kit.drain()
			})
			await refusing(near, 'remove', async () => {
				await one.call('empty', 'x')
				await one.kit.drain()
			})
			await later()
			await other.call('write', 'y')
			await other.kit.drain()
			expect(far.calls).toEqual(['remove 1', ...Array.from({ length: 27 }, () => 'publish')])
			expect([ann.closed, ann.heard()]).toEqual([LIVE_CLOSE.removed, []])
			expect(bob.heard()).toHaveLength(27)
		})

		test('an end is told once, so a page that came back stays when only the change was not told, whoever tells that', async () => {
			const { environment, near, far, one, other } = setup()
			const ann = environment.page('ann', ROOM)
			await refusing(near, 'publish', async () => {
				await one.call('empty', 'x')
				await one.kit.drain()
			})
			expect(ann.closed).toBe(LIVE_CLOSE.removed)
			environment.ahead = LIVE_LIMITS.clocksMs + 1_000
			const again = environment.page('ann', ROOM)
			await later()
			await other.call('write', 'y')
			await other.kit.drain()
			expect([far.calls, again.closed]).toEqual([['publish', 'publish'], null])
			expect(await run(WAITING)).toEqual([])
		})

		test('an end by a statement somebody runs by hand while older changes are told goes before the rest of them', async () => {
			const { environment, near, far, one, other } = setup()
			const ann = environment.page('ann', ROOM)
			await refusing(near, 'publish', async () => {
				for (let index = 0; index < 21; index++) await one.call('write', `${index}`)
				await one.kit.drain()
			})
			await later()
			// The first is its own, and what comes after the second it has read already.
			far.before = async () => {
				if (far.calls.length === 2) await run('delete from members')
			}
			await other.call('write', 'y')
			await other.kit.drain()
			expect(far.calls.slice(0, 4)).toEqual(['publish', 'publish', 'remove 1', 'publish'])
			expect([ann.closed, ann.heard().length]).toEqual([LIVE_CLOSE.removed, 2])
		})

		test('what can be nobody is no end, so it holds up no change', async () => {
			const { environment, near, one } = setup()
			const ann = environment.page('ann', ROOM)
			await run(`update members set who = '${Buffer.from(crypto.getRandomValues(new Uint8Array(2_000))).toString('base64url')}'`)
			await run(CLEAR)
			await one.call('empty', 'x')
			await one.kit.drain()
			expect([near.calls, ann.closed, await run(WAITING)]).toEqual([['publish'], null, []])
		})

		test('a change whose end was told keeps its name, by which the hub knows it whoever tells it again', async () => {
			const changes = liveChanges()
			const written = await sessionOf({ database }).transaction(async (session) => {
				for (const [age, topic] of [[7, '-#ann'], [6, 'letters@room/a']] as const) {
					const statement = name === 'SQLite'
						? `insert into fabrika_live_changes (topic, at) values ('${topic}', ${Date.now() - age * 1_000})`
						: `insert into fabrika_live_changes (tx, topic, at) values (pg_current_xact_id(), '${topic}', now() - interval '${age} seconds')`
					await runFixedStatement(session, statement, [])
				}
				return await changes.written(session)
			})
			if (written === null) throw new Error('nothing was written')
			await changes.ended(sessionOf({ database }), written)
			expect(await changes.left(sessionOf({ database }), null)).toEqual([{ ...written, written: ['letters@room/a'] }])
		})

		test('whom the handler lets go of itself goes before anybody hears of the change, and is not forgotten when the hub is away', async () => {
			const { environment, near, one } = setup()
			const [ann, bob] = [environment.page('ann', ROOM), environment.page('bob', ROOM)]
			await one.call('dismiss', 'ann')
			expect([ann.closed, ann.heard()]).toEqual([LIVE_CLOSE.removed, []])
			await one.kit.drain()
			expect([near.calls, ann.heard()]).toEqual([['remove 1', 'publish'], []])
			expect(bob.heard()).toMatchObject([{ type: 'changed' }])
			await refusing(near, 'remove', async () => {
				await one.call('dismiss', 'bob')
				await one.kit.drain()
			})
			expect([bob.closed, bob.heard()]).toEqual([null, []])
			await one.call('write', 'z')
			await one.kit.drain()
			expect([bob.closed, bob.heard()]).toEqual([LIVE_CLOSE.removed, []])
		})

		test('nor is she forgotten where the site wrote nothing else', async () => {
			const { environment, near, one, other } = setup()
			const ann = environment.page('ann', ROOM)
			await refusing(near, 'remove', async () => {
				await one.call('close', 'ann')
				await one.kit.drain()
			})
			expect([ann.closed, await run(WAITING)]).toEqual([null, [{ topic: '-#ann' }]])
			await other.call('write', 'y')
			await other.kit.drain()
			expect([ann.closed, ann.heard()]).toEqual([LIVE_CLOSE.removed, []])
		})

		test('an end by a relation of another release is the end of everybody, who all connect anew', async () => {
			const { environment, near, one } = setup()
			const [ann, bob] = [environment.page('ann', ROOM), environment.page('bob', ROOM)]
			await run(
				name === 'SQLite'
					? `insert into fabrika_live_changes (topic, at) values ('-guests.id.account=1', ${Date.now()})`
					: "insert into fabrika_live_changes (tx, topic) values (pg_current_xact_id(), '-guests.id.account=1')",
			)
			await one.call('write', 'x')
			await one.kit.drain()
			expect([near.calls, ann.closed, bob.closed]).toEqual([['remove 1', 'publish'], LIVE_CLOSE.restart, LIVE_CLOSE.restart])
			expect([ann.heard(), bob.heard(), await run(WAITING)]).toEqual([[], [], []])
		})

		test('nor does anybody hear of it before a single connection is gone that the handler let go of', async () => {
			const { environment, near, one } = setup()
			const [ann, second] = [environment.page('ann', ROOM), environment.page('ann', ROOM)]
			const [asked, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
			near.before = (call) => {
				asked.resolve()
				return call === 'remove' ? release.promise : Promise.resolve()
			}
			const work = one.call('dismiss', `ann ${ann.id}`)
			await asked.promise
			await Bun.sleep(50)
			expect(near.calls).toEqual(['remove 1'])
			release.resolve()
			await work
			await one.kit.drain()
			expect([near.calls, ann.closed, ann.heard(), second.closed]).toEqual([['remove 1', 'publish'], LIVE_CLOSE.removed, [], null])
		})

		test('somebody the application no longer admits at all, by the row `caller` reads', async () => {
			const { environment, one } = setup()
			const [ann, bob] = [environment.page('ann', ROOM), environment.page('bob', ROOM)]
			await one.call('leave')
			expect([ann.closed, bob.closed]).toEqual([LIVE_CLOSE.removed, null])
			await one.kit.drain()
			expect(bob.heard()).toEqual([])
		})

		test('whoever has access to something more hears that alone, and nobody else does', async () => {
			const { environment, one } = setup()
			const [ann, dan] = [environment.page('ann', [gainTopic('ann')]), environment.page('dan', [gainTopic('dan')])]
			await one.call('join', 'dan')
			await one.kit.drain()
			expect([ann.heard(), dan.heard()]).toMatchObject([[], [{ type: 'changed', topics: keys.topics([gainTopic('dan')]) }]])
			expect(dan.closed).toBeNull()
		})
	})
}

const numbered = (count: number): string =>
	`with recursive c (n) as (select 2 union all select n + 1 from c where n < ${count}) select 'm' || n, 'a', 'who' || n from c`

/** A database whose schema and triggers a test changes, as a deploy does. */
interface Deployed {
	readonly database: Database
	/** Applies `sql` as a migration, and then puts the triggers of `tables` in place. */
	readonly deploy: (tables: LiveTables, sql?: string) => Promise<void>
	readonly close: () => Promise<void>
}

async function deployedOnSqlite(): Promise<Deployed> {
	const storage = bunSqliteStorage()
	const files = [{ name: '20261225120000_rooms.sql', sql: migration(' STRICT') }]
	const target = { exec: storage.sql.exec, transactionSync: <T>(work: () => T): T => storage.transactionSync(work) }
	const database = openSqlite(storage)
	takesLiveTriggers(database, async (tables) => {
		const bundles = [{ bundle: 'fabrika', migrations: SQLITE_FRAMEWORK_MIGRATIONS }, { bundle: 'application', migrations: [...files] }]
		const plan = await planSqliteMigrations(target, bundles, sqliteLiveTriggers(tables))
		plan.apply()
	})
	await testLiveTriggers(database, live)
	return {
		database,
		deploy: async (tables, sql) => {
			if (sql !== undefined) files.push({ name: `2026122613000${files.length}_later.sql`, sql })
			await testLiveTriggers(database, tables)
		},
		close: () => database.close(),
	}
}

async function deployedOnPostgres(): Promise<Deployed> {
	const files = mkdtempSync(join(directory, 'deployed-'))
	writeFileSync(join(files, '20261225120000_rooms.sql'), migration(''))
	const database = await postgresDatabase({ migrations: files, label, live })
	if (database === null) throw new Error('no Postgres')
	let later = 0
	return {
		...database,
		deploy: async (tables, sql) => {
			if (sql !== undefined) writeFileSync(join(files, `2026122613000${later++}_later.sql`), sql)
			await testLiveTriggers(database.database, tables)
		},
	}
}

/** What the next release says of who gives access: no row of `members` does. */
const { members: gives, ...others } = live
if (gives === undefined) throw new Error('members give access')
const WITHOUT: LiveTables = { ...others, members: { ...gives, access: [] } }

function deploys(name: string, open: () => Promise<Deployed>): void {
	describe(`a deploy on ${name}, while the release before it serves on`, () => {
		const setup = async (log?: () => ChangeLog) => {
			const { database, deploy, close } = await open()
			const run = async (sql: string) => await runFixedStatement(sessionOf({ database }), sql, [])
			const people = "('1', 'a', 'ann'), ('2', 'a', 'bob')"
			for (const sql of ["insert into rooms values ('a', 'A')", `insert into members values ${people}`, CLEAR]) await run(sql)
			const environment = new Environment(log)
			const near = environment.port()
			const old = processOf(database, near)
			const write = async () => {
				await old.call('write', 'x')
				await old.kit.drain()
			}
			const [ann, bob] = [environment.page('ann', ROOM), environment.page('bob', ROOM)]
			await write()
			expect([ann.heard(), bob.heard(), near.calls.splice(0)]).toMatchObject([[{ type: 'changed' }], [{ type: 'changed' }], ['publish']])
			return { close, run, deploy, environment, near, database, write, ann, bob }
		}
		afterEach(() => void setSystemTime())
		/** The hub's memory where it sleeps between two changes. */
		const kept = (): () => ChangeLog => {
			const memory = new BunDatabase(':memory:')
			return () =>
				new SqlChangeLog((sql, ...binds) => z.array(z.record(z.string(), z.unknown())).parse(memory.query(sql).all(...binds)), Date.now() - 60_000)
		}

		test.each([['', undefined], [', with a hub that starts anew', kept()]] as const)(
			'a migration takes her access away: nothing reaches her page any more, nor one that shows what she was granted before%s',
			async (_title, log) => {
				const { close, deploy, environment, near, write, ann, bob } = await setup(log)
				await deploy(live, "delete from members where who = 'ann'")
				if (log !== undefined) environment.restart()
				await write()
				// The migration does not say whose it was, so everybody asks anew, and the end comes before the change.
				expect([near.calls, ann.closed, bob.closed]).toEqual([['remove 1', 'publish'], LIVE_CLOSE.restart, LIVE_CLOSE.restart])
				if (log !== undefined) environment.restart()
				setSystemTime(Date.now() + LIVE_LIMITS.clocksMs + 1_000)
				const again = environment.page('ann', ROOM, ann.grant)
				const back = environment.page('bob', ROOM)
				await write()
				expect([ann.heard(), again.heard(), back.heard()]).toMatchObject([[], [], [{ type: 'changed' }]])
				expect([again.closed, near.calls.slice(2)]).toEqual([null, ['publish']])
				await close()
			},
			30_000,
		)

		test.each([['', undefined], [', with a hub that starts anew', kept()]] as const)(
			'the next contract gives access by no such row: the release before it tells of nothing, which waits for the next%s',
			async (_title, log) => {
				const { close, run, deploy, environment, near, database, write, ann, bob } = await setup(log)
				await deploy(WITHOUT)
				await run("delete from members where who = 'ann'")
				if (log !== undefined) environment.restart()
				await write()
				expect([near.calls, ann.closed, bob.closed]).toEqual([['remove 1'], LIVE_CLOSE.restart, LIVE_CLOSE.restart])
				setSystemTime(Date.now() + LIVE_LIMITS.clocksMs + 1_000)
				// It goes on letting her in by the row that nobody watches.
				const again = environment.page('ann', ROOM)
				await write()
				expect([near.calls, ann.heard(), again.heard()]).toEqual([['remove 1'], [], []])
				const waits = (await run(WAITING)).length
				expect(waits).toBeGreaterThan(0)
				// Back at that release, whose rule holds again: everybody asks anew, and it tells what waited.
				await run(`update fabrika_live_changes set at = at - ${name === 'SQLite' ? 6_000 : "interval '6 seconds'"}`)
				const next = processOf(database, environment.port())
				await next.call('write', 'y')
				await next.kit.drain()
				expect([again.closed, again.heard(), await run(WAITING)]).toEqual([LIVE_CLOSE.restart, [], []])
				await write()
				expect(near.calls.at(-1)).toBe('publish')
				await close()
			},
			30_000,
		)
	})
}

suite('SQLite', sqlite.database)
suite('Postgres', postgres?.database ?? null)
deploys('SQLite', deployedOnSqlite)
if (postgres !== null) deploys('Postgres', deployedOnPostgres)
