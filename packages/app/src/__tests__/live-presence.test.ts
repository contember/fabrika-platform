// Who else is there, all the way (ADR-0112): the page's own client over the real kit, whose application decides who may be
// in a room, and the real hub. On SQLite always, on Postgres when FABRIKA_TEST_POSTGRES_URL is set.

import { defineApp, defineVocabulary } from '@fabrika/app/contract'
import { serve } from '@fabrika/app/implement'
import { LIVE_JOIN_PATH } from '@fabrika/auth-core'
import { type Database, scoped, type TypedColumnList } from '@fabrika/db'
import { contractLiveTables, defineTables } from '@fabrika/db/tables'
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { z } from 'zod/v4'
import { runFixedStatement, sessionOf } from '../../../db/src/database'
import { LiveClient } from '../client/live'
import { joinRoom, roomOf, type RoomView, watchOnline } from '../client/presence'
import type { RpcFetch } from '../client/transport'
import { compileContract } from '../contract/compile'
import type { PersonTestCaller } from '../testing/caller'
import { bootTestKit, kitContractDigest } from '../testing/kit'
import { liveDatabases } from './fixtures/live-databases'
import { Environment, KEY, keysUnder } from './fixtures/live-environment'
import { until } from './fixtures/live-pages'

interface DB {
	rooms: { id: string; name: string; state: string }
	members: { id: string; room_id: string; who: string; until: Date | null }
}
const columns: TypedColumnList<DB> = {
	rooms: { columns: ['id', 'name', 'state'], foreignKeys: [] },
	members: {
		columns: ['id', 'room_id', 'who', 'until'],
		timestamps: ['until'],
		foreignKeys: [{ columns: ['room_id'], table: 'rooms', references: ['id'] }],
	},
}
const vocabulary = defineVocabulary({
	app: 'post',
	dimensions: { room: { members: { manage: 'post.write', list: 'post.read' } } },
	actions: { 'post.read': 'Read', 'post.write': 'Write', 'post.shown': 'See what is out', 'people.list': 'See the people' },
	relations: { works: { dimension: 'room' } },
	roles: {
		clerk: { grants: [], via: { works: ['post.read', 'post.write', 'post.shown'] } },
		host: { grants: ['post.read', 'post.write', 'post.shown'], member: { scope: 'room', assignableBy: ['host'] } },
		head: { grants: ['post.read', 'post.write', 'people.list'] },
		guest: { grants: ['post.shown'], member: { scope: 'room', assignableBy: ['host'] }, external: true },
	},
	realtime: true,
})
const tables = defineTables(vocabulary, columns)({
	rooms: {
		scope: { dimension: 'room' },
		actions: { read: 'post.read' },
		when: { 'post.read': { state: { eq: 'open' } } },
		relationWhen: { works: { 'post.read': { name: { notEq: 'Closed to clerks' } } } },
	},
	members: {
		scope: { child: 'rooms' },
		actions: { read: 'post.read', delete: 'post.write' },
		confers: { works: { principal: 'who', expires: 'until' } },
	},
})
const app = defineApp(vocabulary, tables)
const None = z.strictObject({})
const members = app.group({ callers: ['human'] }, (r) => ({
	dismiss: r.mutation({
		input: z.strictObject({ room: z.string(), member: z.string() }),
		output: None,
		access: { action: 'post.write', in: 'room', from: 'room' },
	}).handle(async ({ input, ctx }) => {
		await ctx.db.target.members.remove(input.member)
		return {}
	}),
	/** For access that no row gives. */
	shut: r.mutation({
		input: z.strictObject({ room: z.string(), person: z.string() }),
		output: None,
		access: { action: 'post.write', in: 'room', from: 'room' },
	})
		.handle(({ input, ctx }) => {
			ctx.live.close(input.person)
			return {}
		}),
}))
let looked: readonly string[] = []
const remind = app.cron('0 3 * * *', { actions: ['post.read'] }).handle(async ({ ctx }) => {
	looked = await ctx.live.visible(['ann', 'bob', 'bob', 'cyd'])
})
const contract = app.contract((c) => ({
	web: c.spa('/', { dir: 'dist/web', access: { member: true } }),
	api: c.rpc('/api', { members }),
	jobs: { remind },
	rooms: {
		desk: {
			on: 'room',
			action: 'post.read',
			state: z.strictObject({ typing: z.boolean(), at: z.enum(['list', 'chat']).optional() }),
			expires: { typing: 5 },
		},
		counter: { on: 'room', action: 'post.shown', state: z.strictObject({ typing: z.boolean() }), expires: { typing: 5 }, showToExternal: 'active' },
	},
	online: { action: 'people.list' },
}))
const desk = roomOf<typeof contract>()('desk')
const counter = roomOf<typeof contract>()('counter')

const migration = (strict: string) => `
CREATE TABLE rooms (id TEXT PRIMARY KEY, name TEXT NOT NULL, state TEXT NOT NULL)${strict};
CREATE TABLE members (id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms (id), who TEXT NOT NULL, until ${
	strict === '' ? 'TIMESTAMPTZ' : 'TEXT'
})${strict};
`
const compiled = compileContract(contract, tables)
const { sqlite, postgres, close } = await liveDatabases('live-presence.test.ts', contractLiveTables(compiled), migration)
afterAll(close)

const FILLED = [
	'delete from members',
	'delete from rooms',
	"insert into rooms values ('a', 'A', 'open'), ('b', 'B', 'open')",
	"insert into members (id, room_id, who) values ('1', 'a', 'ann'), ('2', 'a', 'bob'), ('3', 'b', 'bob')",
	"delete from fabrika_live_changes where topic not like '!%'",
]

function suite(name: string, database: Database | null): void {
	describe.skipIf(database === null)(`on ${name}`, () => {
		if (database === null) return
		const run = (sql: string) => runFixedStatement(sessionOf({ database }), sql, [])
		const stops: (() => void)[] = []
		const stopped = () => {
			for (const stop of stops.splice(0)) stop()
		}
		beforeEach(async () => {
			looked = []
			for (const sql of FILLED) await run(sql)
		})
		afterEach(stopped)

		const start = () => {
			const environment = new Environment(undefined, keysUnder(kitContractDigest(compiled)), compiled)
			const { kit } = bootTestKit(serve(contract, { database: scoped(tables) }), { database }, { live: environment.port(), liveKeys: KEY })
			const page = (person: PersonTestCaller, visible = true, browser: RpcFetch = kit.browser(person)) => {
				const line = new LiveClient({ refresh: async () => true, wipe: () => {} })
				const joins: number[] = []
				stops.push(line.start({ live: 'socket', looks: true, release: null }, {
					fetch: async (input, init) => {
						const answer = await browser(input, init)
						if (String(input).endsWith('/join')) joins.push(answer.status)
						return answer
					},
					connect: (_path, events) => environment.connect(person.id, person.affiliation === 'external', events),
					page: { online: () => true, visible: () => visible, listen: () => () => {} },
					clock: {
						now: Date.now,
						after(ms, act) {
							const timer = setTimeout(act, ms)
							return () => clearTimeout(timer)
						},
					},
					random: () => 0,
				}))
				return { line, joins }
			}
			const clerk = (id: string) => kit.testCaller([{ role: 'clerk' }], { id })
			return { environment, kit, page, clerk }
		}
		const names = (view: Pick<RoomView<object>, 'others'>) => view.others.map(({ principal }) => principal)

		test('two people of one object see each other, what each says, and that one went', async () => {
			const { page, clerk } = start()
			const ann = joinRoom(page(clerk('ann')), desk, { roomId: 'a' })
			const bob = joinRoom(page(clerk('bob')), desk, { roomId: 'a' })
			const elsewhere = joinRoom(page(clerk('bob')), desk, { roomId: 'b' })
			await until(() => names(ann)[0] === 'bob' && names(bob)[0] === 'ann')
			bob.set({ typing: true, at: 'chat' })
			await until(() => ann.others[0]?.state.typing === true)
			expect(ann.others[0]?.state).toEqual({ typing: true, at: 'chat' })
			bob.leave()
			await until(() => ann.others.length === 0, 1_000)
			expect(names(elsewhere)).toEqual([])
		})

		test('somebody who may not see the object is in no room of it, and is told nothing', async () => {
			const { page, clerk, environment } = start()
			const ann = joinRoom(page(clerk('ann')), desk, { roomId: 'a' })
			const other = page(clerk('ann'))
			const view = joinRoom(other, desk, { roomId: 'b' })
			await until(() => other.joins.length > 0)
			const cyd = page(clerk('cyd'))
			joinRoom(cyd, desk, { roomId: 'a' })
			watchOnline(cyd)
			await until(() => cyd.joins.length === 2)
			await Bun.sleep(50)
			expect([other.joins, cyd.joins]).toEqual([[404], [404, 404]])
			expect([names(ann), names(view)]).toEqual([[], []])
			expect(environment.wire.filter((text) => text.includes('"room"'))).toEqual([])
		})

		test('an object whose row a condition hides has no room, from the start or once it is hidden while somebody is there', async () => {
			const { kit, clerk } = start()
			const asked = async (person: PersonTestCaller, room: string) => {
				const answer = await kit.browser(person)(LIVE_JOIN_PATH, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ room: 'desk', key: { roomId: room } }),
				})
				return [answer.status, answer.ok ? null : await answer.text()] as const
			}
			const [bob, gus, head] = [
				clerk('bob'),
				kit.testCaller([{ role: 'host', scope: { type: 'room', value: 'b' } }], { id: 'gus' }),
				kit.testCaller([{ role: 'head' }], { id: 'head' }),
			]
			const everybody = (room: string) => Promise.all([bob, gus, head].map((person) => asked(person, room)))
			expect((await everybody('b')).map(([status]) => status)).toEqual([200, 200, 200])
			const missing = await asked(head, 'none')
			expect(missing[0]).toBe(404)
			// The next grant the page asks for is refused, as the first one is: they are in the same room until the last one ends.
			await run("update rooms set state = 'shut' where id = 'b'")
			expect(await everybody('b')).toEqual([missing, missing, missing])
			// One for those who come by a relation only.
			await run("update rooms set state = 'open', name = 'Closed to clerks' where id = 'b'")
			expect((await everybody('b')).map(([status]) => status)).toEqual([404, 200, 200])
		})

		test('an access that is taken away puts the person out, and one that ends by itself does at its time', async () => {
			const { kit, page, clerk } = start()
			const ann = joinRoom(page(clerk('ann')), desk, { roomId: 'a' })
			const second = page(clerk('bob'))
			joinRoom(second, desk, { roomId: 'a' })
			await until(() => names(ann)[0] === 'bob')
			const head = kit.testCaller([{ role: 'head' }], { id: 'head' })
			const gone = await kit.browser(head)('/api/members.dismiss', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ room: 'a', member: '2' }),
			})
			expect(gone.status).toBe(200)
			await until(() => names(ann).length === 0)

			const ends = Date.now() + 1_500
			await run(`insert into members (id, room_id, who, until) values ('9', 'a', 'eva', '${new Date(ends).toISOString()}')`)
			joinRoom(page(clerk('eva')), desk, { roomId: 'a' })
			await until(() => names(ann)[0] === 'eva')
			await until(() => names(ann).length === 0)
			expect(Date.now()).toBeGreaterThanOrEqual(ends - 5)
			expect(Date.now()).toBeLessThan(ends + 1_000)
		}, 15_000)

		test('a role that is gone leaves a person in the room until the grant ends, unless the application closes', async () => {
			const { kit, page, clerk } = start()
			const ann = joinRoom(page(clerk('ann')), desk, { roomId: 'a' })
			const held = (room: string) => kit.testCaller([{ role: 'host', scope: { type: 'room', value: room } }], { id: 'gus' })
			let now = held('a')
			const gus = page({ ...now, id: 'gus' }, true, (input, init) => kit.browser(now)(input, init))
			const view = joinRoom(gus, desk, { roomId: 'a' })
			await until(() => names(ann)[0] === 'gus')
			now = held('b')
			await Bun.sleep(300)
			expect([names(ann), names(view)]).toEqual([['gus'], ['ann']])
			const shut = await kit.browser(kit.testCaller([{ role: 'head' }], { id: 'head' }))('/api/members.shut', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ room: 'a', person: 'gus' }),
			})
			expect(shut.status).toBe(200)
			await until(() => names(ann).length === 0 && names(view).length === 0)
			// The page connects again, and asks to be let in as before.
			await until(() => gus.joins.length === 2, 20_000)
			expect(gus.joins).toEqual([200, 404])
			await Bun.sleep(100)
			expect([names(ann), names(view)]).toEqual([[], []])
		}, 30_000)

		test('a guest from outside sees a colleague only while they type, and gets no word of anybody before', async () => {
			const { kit, page, clerk, environment } = start()
			const guest = kit.testCaller([{ role: 'guest', scope: { type: 'room', value: 'a' } }], { id: 'guest', affiliation: 'external' })
			const wire: string[] = []
			const connect = environment.connect.bind(environment)
			environment.connect = (principal, external, events) =>
				connect(
					principal,
					external,
					principal !== 'guest' ? events : {
						...events,
						message: (text) => {
							wire.push(text)
							events.message(text)
						},
					},
				)
			const outside = joinRoom(page(guest), counter, { roomId: 'a' })
			const ann = joinRoom(page(clerk('ann')), counter, { roomId: 'a' })
			await until(() => names(ann)[0] === 'guest')
			ann.set({ typing: false })
			await Bun.sleep(100)
			expect(wire.filter((text) => text.includes('room'))).toEqual([])
			await Bun.sleep(1_000)
			ann.set({ typing: true })
			await until(() => names(outside)[0] === 'ann')
			await Bun.sleep(1_000)
			ann.set({ typing: false })
			await until(() => names(outside).length === 0)
			expect(wire.filter((text) => text.includes('room'))).toHaveLength(2)
		}, 15_000)

		test('who is online is for whom the action is, and a job learns who looks', async () => {
			const { kit, page, clerk } = start()
			const head = kit.testCaller([{ role: 'head' }], { id: 'head' })
			const all = watchOnline(page(head))
			page(clerk('ann'))
			page(clerk('bob'), false)
			await until(() => all.online.length === 3)
			expect(all.online.map(({ principal }) => principal).sort()).toEqual(['ann', 'bob', 'head'])
			expect(await kit.runJob('remind')).toMatchObject({ status: 'succeeded' })
			expect(looked).toEqual(['ann'])
		})

		test('a job goes on as if nobody looked when the hub does not say so in time, or not at all', async () => {
			const environment = new Environment(undefined, keysUnder(kitContractDigest(compiled)), compiled)
			const never = new Promise<readonly string[]>(() => {})
			const late = () => Bun.sleep(1_050).then(() => ['ann'])
			for (const visible of [() => never, late, () => Promise.reject(new Error('the hub is away'))]) {
				looked = ['before']
				const live = Object.assign(environment.port(), { visible })
				const { kit } = bootTestKit(serve(contract, { database: scoped(tables) }), { database }, { live, liveKeys: KEY })
				expect(await kit.runJob('remind')).toMatchObject({ status: 'succeeded' })
				expect(looked).toEqual([])
			}
		}, 15_000)

		test('a job of a contract that shows nobody is told why it cannot ask', async () => {
			const plain = app.contract((c) => ({
				web: c.spa('/', { dir: 'dist/web', access: { member: true } }),
				api: c.rpc('/api', { members }),
				jobs: { remind },
			}))
			const { kit } = bootTestKit(serve(plain, { database: scoped(tables) }), { database }, { live: new Environment().port(), liveKeys: KEY })
			const log = spyOn(console, 'error').mockImplementation(() => {})
			try {
				expect(await kit.runJob('remind')).toMatchObject({ status: 'failed' })
				expect(JSON.stringify(log.mock.calls)).toContain('in a contract without rooms and online')
			} finally {
				log.mockRestore()
			}
		})
	})
}
suite('sqlite', sqlite)
suite('postgres', postgres)
