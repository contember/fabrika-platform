// Access taken away, from the statement that takes it to the frames of the person's page (ADR-0106): once whoever took it
// away sees it done, nothing reaches them any more, not even of a write that was under way. Two processes of an
// application over one database and the real hub. On SQLite always, on Postgres when FABRIKA_TEST_POSTGRES_URL is set.

import { defineApp, defineVocabulary } from '@fabrika/app/contract'
import { serve } from '@fabrika/app/implement'
import { LIVE_RENEW_PATH } from '@fabrika/auth-core'
import { type Database, scoped, type TypedColumnList } from '@fabrika/db'
import { contractLiveTables, defineTables } from '@fabrika/db/tables'
import { testDatabase as postgresDatabase } from '@fabrika/db/testing'
import { testDatabase as sqliteDatabase } from '@fabrika/db/testing-sqlite'
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod/v4'
import { runFixedStatement, sessionOf } from '../../../db/src/database'
import { LIVE_LEFT_AT_ONCE, liveChanges } from '../../../db/src/live-changes'
import { compileContract } from '../contract/compile'
import { LiveKeys } from '../live/grant'
import { type HubSocket, type LiveCaller, type LiveChange, type LiveConnection, type LiveEnd, LiveHub } from '../live/hub'
import { MemoryChangeLog } from '../live/log'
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
	ahead = 0
	readonly #hub = new LiveHub({
		sockets: (principal) => this.#pages.filter((page) => page.open && (principal === undefined || page.connection().principal === principal)),
		socket: (connection) => this.#pages.find((page) => page.open && page.id === connection) ?? null,
		log: new MemoryChangeLog(Date.now() - 60_000),
		wake: () => {},
		keys,
		now: () => this.now(),
		release: null,
	})

	now(): number {
		return Date.now() + this.ahead
	}

	/** A page of `principal` that shows what `topics` are of. */
	page(principal: string, topics: readonly string[]): Page {
		const now = this.now()
		let page: Page | null = null
		this.#hub.open({ principal, external: false, askedAt: now, validUntil: now + 300_000 }, '1', (connection) => {
			page = new Page(connection, this.wire)
			this.#pages.push(page)
			return page
		})
		const opened = this.#pages.at(-1)
		if (page === null || opened === undefined) throw new Error('not accepted')
		const grant = keys.sign({ principal, external: false, startedAt: now, until: now + 300_000, topics: keys.topics(topics) })
		this.#hub.message(opened, JSON.stringify({ type: 'sub', grants: [grant] }))
		expect(opened.heard()).toMatchObject([{ type: 'hello' }])
		return opened
	}

	/** What one process of the application tells the hub through. */
	port(): Line {
		return new Line(this.#hub)
	}
}

/** One process's way to the hub, which may be slow. */
class Line implements LivePort {
	readonly calls: string[] = []
	/** Settles when a call may reach the hub. */
	before: (call: 'remove' | 'publish') => Promise<void> = async () => {}

	constructor(private readonly hub: LiveHub) {}

	open = () => Promise.resolve(new Response(null, { status: 204 }))
	renew = (connection: string, caller: LiveCaller) => Promise.resolve(this.hub.renew(connection, caller))

	async remove(ends: readonly LiveEnd[], at: number): Promise<void> {
		this.calls.push(`remove ${ends.length}`)
		await this.before('remove')
		this.hub.remove(ends, at)
	}

	async publish(change: LiveChange): Promise<void> {
		this.calls.push('publish')
		await this.before('publish')
		this.hub.publish(change)
	}
}

const ROOM = ['letters@room/a', 'members@room/a']

function suite(name: string, database: Database | null): void {
	describe.skipIf(database === null)(`on ${name}`, () => {
		if (database === null) return
		const run = async (sql: string) => await runFixedStatement(sessionOf({ database }), sql, [])
		const start = (hub: LivePort) => {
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
					'delete from fabrika_live_changes',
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
			await run('delete from fabrika_live_changes')
			near.calls.length = 0
			await one.call('write', 'x')
			await one.kit.drain()
			expect(near.calls).toEqual(['publish'])
			await run(`insert into members (id, room_id, who) ${numbered(LIVE_ENDS + 2)}`)
			await run('delete from fabrika_live_changes')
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
			expect(await run('select topic from fabrika_live_changes')).toEqual([])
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
			expect(await run('select topic from fabrika_live_changes')).toEqual([])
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
			await run(`update members set who = '${'x'.repeat(1_001)}'`)
			await run('delete from fabrika_live_changes')
			await one.call('empty', 'x')
			await one.kit.drain()
			expect([near.calls, ann.closed, await run('select topic from fabrika_live_changes')]).toEqual([['publish'], null, []])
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
			expect(await changes.ended(sessionOf({ database }), written, [])).toBe(true)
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
			expect([ann.closed, await run('select topic from fabrika_live_changes')]).toEqual([null, [{ topic: '-#ann' }]])
			await other.call('write', 'y')
			await other.kit.drain()
			expect([ann.closed, ann.heard()]).toEqual([LIVE_CLOSE.removed, []])
		})

		test('an end by a relation of another release waits for that one, or for ten minutes, and the log says so once', async () => {
			const { environment, near, one, other } = setup()
			const [ann, bob] = [environment.page('ann', ROOM), environment.page('bob', ROOM)]
			const unknown = { topic: '-guests.id.account=1' }
			const byHand = name === 'SQLite' ? '(topic, at) values' : '(tx, topic, at) select pg_current_xact_id(), * from (values'
			const leave = () =>
				run(
					`insert into fabrika_live_changes ${byHand} ('${unknown.topic}', ${name === 'SQLite' ? Date.now() : 'now()'})${name === 'SQLite' ? '' : ') t'}`,
				)
			const work = async () => {
				for (const text of ['x', 'y', 'z']) await one.call('write', text)
				await one.kit.drain()
			}
			const log = spyOn(console, 'error').mockImplementation(() => {})
			try {
				await leave()
				await run('delete from members')
				await work()
				// It keeps nobody waiting whom this one knows.
				expect([near.calls, ann.closed, bob.heard()]).toEqual([['remove 1'], LIVE_CLOSE.removed, []])
				expect(await run("select topic from fabrika_live_changes where topic like '-%'")).toEqual([unknown])
				expect(log.mock.calls).toEqual([[expect.stringMatching(/^fabrika: live_end_unknown: /)]])
				// A release that was rolled back to: nobody is left who knows whose it was.
				await run(`update fabrika_live_changes set at = at - ${name === 'SQLite' ? 601_000 : "interval '601 seconds'"}`)
				await work()
				expect(bob.heard().filter(({ type }) => type === 'changed').length).toBeGreaterThanOrEqual(3)
				// What waited as long is news to nobody.
				await other.renew(bob)
				expect([log.mock.calls.length, await run('select topic from fabrika_live_changes')]).toEqual([1, []])
				await leave()
				await work()
				expect(log.mock.calls).toHaveLength(2)
			} finally {
				log.mockRestore()
			}
		})

		test('many ends of another release hold up no end that this one can tell', async () => {
			const { environment, one } = setup()
			const ann = environment.page('ann', ROOM)
			const byHand = name === 'SQLite' ? '(batch, topic, at) values' : '(tx, topic, at) select pg_current_xact_id(), * from (values'
			for (let index = 0; index < 2 * LIVE_LEFT_AT_ONCE + 1; index++) {
				const row = name === 'SQLite' ? `('${1_000 + index}', '-guests.id.account=1', ${Date.now()})` : `('-guests.id.account=1', now())) t`
				await run(`insert into fabrika_live_changes ${byHand} ${row}`)
			}
			await run('delete from members')
			// Another transaction's: the next writer would take what has no batch for its own.
			if (name === 'SQLite') await run("update fabrika_live_changes set batch = '2000' where batch is null")
			const log = spyOn(console, 'error').mockImplementation(() => {})
			try {
				await one.call('write', 'x')
				await one.kit.drain()
			} finally {
				log.mockRestore()
			}
			expect([ann.closed, ann.heard()]).toEqual([LIVE_CLOSE.removed, []])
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

suite('SQLite', sqlite.database)
suite('Postgres', postgres?.database ?? null)
