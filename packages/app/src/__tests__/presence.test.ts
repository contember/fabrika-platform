// The page's side of presence (ADR-0112) over a hub, a clock and an application of the test's own: when it asks to be let
// into a room, what it says there, and that a page which is not connected shows nobody.

import { defineApp, defineVocabulary } from '@fabrika/app/contract'
import { describe, expect, test } from 'bun:test'
import { z } from 'zod/v4'
import { LiveClient, type LiveSocketEvents } from '../client/live'
import { joinRoom, type PresenceOptions, type Room, roomOf, type RoomView, watchOnline } from '../client/presence'
import { LIVE_PING, LIVE_PONG } from '../live/protocol'
import type { Other } from '../live/room-protocol'
import { answered, Clock } from './fixtures/live-clock'

const vocabulary = defineVocabulary({
	app: 'talk',
	dimensions: { thread: {} },
	actions: { 'talk.read': 'Read' },
	roles: { member: { grants: ['talk.read'] } },
	realtime: true,
})
const contract = defineApp(vocabulary).contract((c) => ({
	web: c.spa('/', { dir: 'dist/web', access: { member: true } }),
	rooms: {
		thread: {
			on: 'thread',
			action: 'talk.read',
			state: z.strictObject({ typing: z.boolean(), at: z.enum(['top', 'end']).optional() }),
			expires: { typing: 5 },
		},
	},
}))
const thread = roomOf<typeof contract>()('thread')

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false
const typed: Equal<typeof thread, Room<{ readonly threadId: string }, { typing: boolean; at?: 'top' | 'end' | undefined }>> = true
// @ts-expect-error a room there is not
void (() => roomOf<typeof contract>()('elsewhere'))

const KEY = { threadId: 't1' }
const OPENED: readonly Other[] = [{ principal: 'bob', state: { typing: false }, since: 1 }]

function world() {
	const clock = new Clock()
	const page = { visible: true, online: true, changed: (_restored: boolean): void => {} }
	const sides: { readonly events: LiveSocketEvents; readonly heard: string[] }[] = []
	const asked: { readonly at: number; readonly body: unknown }[] = []
	const state = { status: 200, for: 300_000, wait: null as Promise<void> | null, silent: false }
	const line = new LiveClient({ refresh: async () => true, wipe: () => {} })
	const start = (looks = true) =>
		line.start({ live: 'socket', looks, release: null }, {
			clock,
			random: () => 0,
			page: {
				online: () => page.online,
				visible: () => page.visible,
				listen(changed) {
					page.changed = changed
					return () => {}
				},
			},
			connect(_path, events) {
				const heard: string[] = []
				sides.push({ events, heard })
				return {
					send(text) {
						heard.push(text)
						if (text === LIVE_PING && !state.silent) queueMicrotask(() => events.message(LIVE_PONG))
					},
					close: () => {},
				}
			},
			async fetch(input, init) {
				if (String(input) !== '/__fabrika/live/join') return new Response(null, { status: 200 })
				const body: unknown = JSON.parse(String(init?.body))
				asked.push({ at: clock.now(), body })
				await state.wait
				if (state.status === 0) throw new TypeError('no answer')
				if (state.status !== 200) return new Response(null, { status: state.status })
				return Response.json({ room: JSON.stringify(body), grant: `g${asked.length}`, for: state.for, expires: { typing: 5 } })
			},
		})
	const stop = start()
	const side = () => {
		const last = sides.at(-1)
		if (last === undefined) throw new Error('nothing connected')
		return last
	}
	const say = (frame: Record<string, unknown>): void => side().events.message(JSON.stringify(frame))
	/** The hub is heard of now and then, as it is while it renews the connection. */
	const lives = (): void =>
		void clock.after(30_000, () => {
			if (!state.silent) say({ type: 'renew' })
			lives()
		})
	lives()
	return {
		clock,
		connection: { line },
		asked,
		state,
		page,
		side,
		stop,
		start,
		hello(id = 'c1') {
			side().events.open()
			say({ type: 'hello', v: 1, epoch: 'e', connection: id, version: null, cursor: 'x' })
		},
		shows: (others: readonly Other[], about: unknown = { room: 'thread', key: KEY }) =>
			say({ type: 'room', op: 'state', room: JSON.stringify(about), others }),
		left: () => say({ type: 'room', op: 'left', room: JSON.stringify({ room: 'thread', key: KEY }) }),
		/** What the page said of its rooms since the last look. */
		said: () =>
			side().heard.splice(0).filter((text) => text !== LIVE_PING).map((text): Record<string, unknown> => ({ ...JSON.parse(text) })).filter((frame) =>
				'op' in frame
			),
	}
}
type World = ReturnType<typeof world>

const ROOM = JSON.stringify({ room: 'thread', key: KEY })
const joins = (grant: string, more: object = {}) => ({ type: 'room', op: 'join', room: ROOM, grant, ...more })
const sets = (state: object) => ({ type: 'room', op: 'set', room: ROOM, state })
async function inside(options?: PresenceOptions): Promise<World & { readonly view: RoomView<{ typing: boolean; at?: 'top' | 'end' | undefined }> }> {
	const it = world()
	const view = joinRoom(it.connection, thread, KEY, options)
	it.hello()
	await it.clock.pass(0)
	it.said()
	return { ...it, view }
}

describe('a page in a room', () => {
	test('asks the application once it is connected, shows the hub the grant, and sees the others', async () => {
		expect(typed).toBe(true)
		const it = world()
		const view = joinRoom(it.connection, thread, KEY)
		await it.clock.pass(1_000)
		expect(it.asked).toEqual([])
		it.hello()
		await it.clock.pass(0)
		expect(it.asked.map(({ body }) => body)).toEqual([{ room: 'thread', key: KEY }])
		expect(it.said()).toEqual([joins('g1')])
		let told = 0
		const quiet = view.subscribe(() => void told++)
		it.shows(OPENED)
		it.shows([], { room: 'thread', key: { threadId: 't2' } })
		expect([view.others, told]).toEqual([[{ principal: 'bob', state: { typing: false }, since: 1 }], 1])
		quiet()
		it.shows([])
		expect([view.others, told]).toEqual([[], 1])
	})

	test('two views are in it once, and it leaves with the last one, a moment later', async () => {
		const it = await inside()
		const second = joinRoom(it.connection, thread, { threadId: 't1' })
		it.shows(OPENED)
		expect(second.others).toHaveLength(1)
		it.view.leave()
		await it.clock.pass(1_000)
		second.leave()
		const third = joinRoom(it.connection, thread, KEY)
		await it.clock.pass(1_000)
		expect([it.asked.length, it.said()]).toEqual([1, []])
		third.leave()
		third.leave()
		await it.clock.pass(1_000)
		expect(it.said()).toEqual([{ type: 'room', op: 'leave', room: ROOM }])
		// Nothing asks for the way in any more.
		await it.clock.pass(400_000)
		expect(it.asked).toHaveLength(1)
	})

	test('says one state a second, the last one always, and nothing it did not say', async () => {
		const { view, clock, said } = await inside()
		view.set({ typing: true })
		view.set({ typing: false })
		view.set({ typing: true })
		expect(said()).toEqual([sets({ typing: true })])
		await clock.pass(999)
		expect(said()).toEqual([])
		view.set({ typing: false })
		await clock.pass(1)
		expect(said()).toEqual([sets({ typing: false })])
		await clock.pass(5_000)
		expect(said()).toEqual([])
	})

	test('says again on a new connection what lasts, and nothing of a field that expires', async () => {
		const it = await inside()
		it.view.set({ typing: true, at: 'end' })
		it.shows(OPENED)
		it.said()
		it.side().events.close(1006)
		expect(it.view.others).toEqual([])
		// Nor what was typed while nobody heard it.
		it.view.set({ typing: true, at: 'top' })
		await it.clock.pass(4_000)
		it.hello('c2')
		await it.clock.pass(0)
		expect(it.said()).toEqual([joins('g2'), sets({ typing: false, at: 'top' })])
	})

	test('says what was typed while the way in was asked for', async () => {
		const it = world()
		it.hello()
		const view = joinRoom(it.connection, thread, KEY)
		view.set({ typing: true })
		await it.clock.pass(0)
		expect(it.said()).toEqual([joins('g1'), sets({ typing: true })])
	})

	test('leaves also while it is offline, for a connection that outlives that', async () => {
		const it = await inside()
		it.page.online = false
		it.page.changed(false)
		it.view.leave()
		await it.clock.pass(200)
		it.page.online = true
		it.page.changed(false)
		await it.clock.pass(1_000)
		expect(it.said()).toEqual([{ type: 'room', op: 'leave', room: ROOM }])
	})

	test('shows a new grant before the last one ends, and stays', async () => {
		const it = await inside()
		it.shows(OPENED)
		await it.clock.pass(269_999)
		expect(it.asked).toHaveLength(1)
		await it.clock.pass(1)
		expect([it.asked.length, it.said(), it.view.others.length]).toEqual([2, [joins('g2')], 1])
		// One that ends soon is not asked for all the time.
		it.state.for = 2_000
		await it.clock.pass(270_000)
		const before = it.asked.length
		await it.clock.pass(10_000)
		expect(it.asked.length - before).toBe(10)
	})

	test('that is refused shows nobody and asks a minute later; one without an answer asks sooner', async () => {
		for (
			const [status, waits] of [[404, [60_000, 60_000]], [403, [60_000]], [0, [5_000, 15_000, 30_000, 60_000]], [503, [5_000]], [429, [5_000]]] as const
		) {
			const it = await inside()
			it.shows(OPENED)
			it.state.status = status
			await it.clock.pass(270_000)
			// Refused is out at once; what nobody could say changes nothing.
			expect([it.view.others.length, it.said()]).toEqual(waits[0] === 60_000 ? [0, [{ type: 'room', op: 'leave', room: ROOM }]] : [1, []])
			for (const wait of waits) {
				const before = it.asked.length
				await it.clock.pass(wait - 1)
				expect(it.asked).toHaveLength(before)
				await it.clock.pass(1)
				expect(it.asked).toHaveLength(before + 1)
			}
		}
	})

	test('that the hub put out shows nobody, and asks again once two clocks agree', async () => {
		const it = await inside()
		it.shows(OPENED)
		it.left()
		expect(it.view.others).toEqual([])
		await it.clock.pass(5_499)
		expect(it.asked).toHaveLength(1)
		await it.clock.pass(1)
		expect([it.asked.length, it.said()]).toEqual([2, [joins('g2')]])
	})

	test('that the hub puts out again and again asks less and less, until it is let in', async () => {
		const it = await inside()
		for (const wait of [5_500, 15_000, 30_000, 60_000, 60_000]) {
			const before = it.asked.length
			it.left()
			await it.clock.pass(wait - 1)
			expect(it.asked).toHaveLength(before)
			await it.clock.pass(1)
			expect(it.asked).toHaveLength(before + 1)
		}
		it.shows(OPENED)
		const before = it.asked.length
		it.left()
		await it.clock.pass(5_500)
		expect(it.asked).toHaveLength(before + 1)
		// Nobody else there is no word of the hub, but a page that is still in the room at its next grant was let in.
		await it.clock.pass(270_000)
		it.left()
		const after = it.asked.length
		await it.clock.pass(5_500)
		expect(it.asked).toHaveLength(after + 1)
	})

	test('says that it hides its person as soon as it is connected, before it is let in', async () => {
		const it = world()
		const pages = () => it.side().heard.filter((text) => text.includes('"page"')).map((text): unknown => JSON.parse(text))
		const view = joinRoom(it.connection, thread, KEY, { hidden: true })
		it.hello()
		expect([pages(), it.asked.length]).toEqual([[{ type: 'page', visible: true, hidden: true }], 1])
		await it.clock.pass(0)
		view.leave()
		await it.clock.pass(200)
		expect(pages().at(-1)).toEqual({ type: 'page', visible: true })
		joinRoom(it.connection, thread, KEY, { hidden: true })
		expect(pages().at(-1)).toEqual({ type: 'page', visible: true, hidden: true })
	})

	test('shows nobody once the page may be the page of another person, and asks for them anew', async () => {
		const it = await inside()
		it.shows(OPENED)
		it.side().events.message(JSON.stringify({ type: 'access' }))
		expect([it.view.others, it.said()]).toEqual([[], [{ type: 'room', op: 'leave', room: ROOM }]])
		// What the hub said before it heard that.
		it.shows(OPENED)
		expect(it.view.others).toEqual([])
		await it.clock.pass(0)
		expect(it.said()).toEqual([joins('g2')])
	})

	test('asks nothing of an answer that comes after it left or lost its connection', async () => {
		const it = world()
		let answer = () => {}
		it.state.wait = new Promise((resolve) => {
			answer = resolve
		})
		const view = joinRoom(it.connection, thread, KEY)
		it.hello()
		await it.clock.pass(0)
		view.leave()
		await it.clock.pass(200)
		answer()
		await answered()
		expect(it.said().filter((frame) => JSON.stringify(frame).includes('"join"'))).toEqual([])
	})

	test('is hidden while any view of the room is, and says so when that changes', async () => {
		const it = await inside({ hidden: true })
		const plain = joinRoom(it.connection, thread, KEY)
		expect(it.said()).toEqual([])
		it.view.leave()
		expect(it.said()).toEqual([joins('g1')])
		joinRoom(it.connection, thread, KEY, { hidden: true })
		expect(it.said()).toEqual([joins('g1', { hidden: true })])
		plain.leave()
	})

	test('pings while it is in a room and somebody looks at it, and says when nobody does', async () => {
		const it = await inside()
		const pings = async () => {
			it.side().heard.length = 0
			await it.clock.pass(10_000)
			return it.side().heard.filter((text) => text === LIVE_PING).length
		}
		expect(await pings()).toBe(2)
		it.side().heard.length = 0
		it.page.visible = false
		it.page.changed(false)
		expect(it.side().heard).toContain(JSON.stringify({ type: 'page', visible: false }))
		expect(await pings()).toBe(0)
	})

	test('shows nobody while the hub answers no ping, and asks who is there once it does', async () => {
		const it = await inside()
		it.shows(OPENED)
		await it.clock.pass(10_000)
		it.state.silent = true
		await it.clock.pass(15_000)
		expect(it.view.others).toHaveLength(1)
		await it.clock.pass(10_000)
		expect(it.view.others).toEqual([])
		it.said()
		it.state.silent = false
		await it.clock.pass(10_000)
		expect(it.said()).toEqual([joins('g1')])
		it.shows(OPENED)
		expect(it.view.others).toHaveLength(1)
		// One that nobody looked at for a while sent no ping that could have been answered.
		it.page.visible = false
		await it.clock.pass(60_000)
		it.page.visible = true
		await it.clock.pass(10_000)
		expect(it.view.others).toHaveLength(1)
	})

	test('ignores what is no frame of a room', async () => {
		const it = await inside()
		it.shows(OPENED)
		for (const text of ['x', '{}', '{"type":"room","op":"state"}', '{"type":"room","op":"left","room":7}']) it.side().events.message(text)
		expect(it.view.others).toHaveLength(1)
	})

	test('shows nobody once the page has no connection for good', async () => {
		const it = await inside()
		it.shows(OPENED)
		it.stop()
		expect(it.view.others).toEqual([])
		it.view.leave()
		expect(joinRoom(it.connection, thread, KEY).others).toEqual([])
	})
})

test('who is online is asked for once, by its own way in', async () => {
	const it = world()
	const view = watchOnline(it.connection)
	watchOnline(it.connection)
	it.hello()
	await it.clock.pass(0)
	expect(it.asked.map(({ body }) => body)).toEqual([{ online: true }])
	it.shows([{ principal: 'ann', state: {}, since: 2 }], { online: true })
	expect(view.online.map(({ principal }) => principal)).toEqual(['ann'])
})

test('a page whose application shows nobody says nothing of being looked at', async () => {
	const it = world()
	it.stop()
	it.start(false)
	it.hello()
	it.page.visible = false
	it.page.changed(false)
	expect(it.side().heard).toEqual([LIVE_PING])
})
