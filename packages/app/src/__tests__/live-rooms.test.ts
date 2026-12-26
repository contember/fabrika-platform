// Who is in a room of the live connection (ADR-0112), over sockets and a clock of the test's own: whom each page is shown,
// and, for a person from outside, everything their page could tell of whom it is not shown: the frames, their number,
// their size and their time.

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { LiveKeys, type RoomGrant } from '../live/grant'
import { type HubSocket, type LiveCaller, type LiveConnection, LiveHub } from '../live/hub'
import { MemoryChangeLog } from '../live/log'
import { LIVE_CLOSE } from '../live/protocol'
import { type Other, ROOM_WIRE, type RoomFrame, roomFrameSchema } from '../live/room-protocol'
import { type Present, roomIdOf, type RoomRules } from '../live/rooms'

const T0 = 1_800_000_000_000
const SECOND = 1_000
const keys = new LiveKeys([Buffer.alloc(32, 7)], 'sha256:c')
const other = new LiveKeys([Buffer.alloc(32, 8)], 'sha256:c')
/** The same key under the contract of the deploy before, or of the next one. */
const anotherContract = new LiveKeys([Buffer.alloc(32, 7)], 'sha256:d')

const typing = { type: 'boolean' } as const
const RULES: RoomRules = {
	rooms: {
		thread: {
			on: 'thread',
			action: 'chat.open',
			state: {
				type: 'object',
				fields: {
					typing,
					at: {
						type: 'optional',
						inner: { type: 'string', format: null, minLength: null, maxLength: null, pattern: null, startsWith: null, endsWith: null, includes: null },
					},
				},
			},
			expires: { typing: 5 },
		},
		client: {
			on: 'thread',
			action: 'portal.read',
			state: {
				type: 'object',
				fields: { typing, tab: { type: 'optional', inner: { type: 'enum', values: ['files', 'notes'] } } },
			},
			expires: { typing: 5 },
			showToExternal: 'active',
		},
	},
	online: { action: 'people.list' },
}

class Page implements HubSocket {
	closed: number | null = null
	/** Whether the browser still answers for it. */
	alive = true
	pingedAt: number | null = null
	/** What reached the page, and when. */
	readonly wire: { readonly at: number; readonly text: string }[] = []
	#read = 0

	constructor(private kept: LiveConnection, private readonly now: () => number) {}

	get open(): boolean {
		return this.closed === null
	}

	connection(): LiveConnection {
		return this.kept
	}

	heardAt(): number | null {
		return this.pingedAt
	}

	keep(connection: LiveConnection): void {
		this.kept = structuredClone(connection)
	}

	send(text: string): void {
		this.wire.push({ at: this.now(), text })
	}

	close(code: number): void {
		this.closed = code
	}

	/** The room frames since the last look. */
	rooms(): RoomFrame[] {
		const news = this.wire.slice(this.#read)
		this.#read = this.wire.length
		return news.flatMap(({ text }) => roomFrameSchema.safeParse(JSON.parse(text)).data ?? [])
	}

	/** Whom the last frame of the room showed; `null` where there was none since the last look. */
	shown(): readonly Other[] | null {
		const last = this.rooms().at(-1)
		return last?.op === 'state' ? last.others : null
	}
}

function setup(rules: RoomRules | null = RULES, told?: (room: string, present: readonly Present[]) => void) {
	let now = T0
	let wakes: number[] = []
	const pages: Page[] = []
	// Up for a while, so what is decided from now on it can vouch for.
	const log = new MemoryChangeLog(now - 60 * SECOND)
	const open = () => pages.filter((page) => page.open)
	const create = () =>
		new LiveHub({
			sockets: (principal) => open().filter((page) => principal === undefined || page.connection().principal === principal),
			socket: (id) => open().find((page) => page.connection().id === id) ?? null,
			log,
			wake: (at) => void wakes.push(at),
			keys,
			now: () => now,
			release: null,
			rules: () => rules,
			...(told === undefined ? {} : { told }),
		})
	let hub = create()
	const caller = (principal: string, external: boolean): LiveCaller => ({ principal, external, askedAt: now, validUntil: now + 60 * 60 * SECOND })
	const send = (page: Page, frame: object) => hub.message(page, JSON.stringify(frame))
	const roomOf = (name: string, value = '1') => roomIdOf(name, 'thread', value)
	const grant = (page: Page, name: string | null, given: Partial<RoomGrant> = {}) => {
		const { principal, external } = page.connection()
		const room = name === null ? 'online' : roomOf(name)
		return keys.admit({ principal, external, startedAt: now, until: now + 5 * 60 * SECOND, room, name, ...given })
	}
	const world = {
		get hub() {
			return hub
		},
		now: () => now,
		wakes: () => wakes,
		sleep: () => {
			hub = create()
		},
		caller,
		send,
		roomOf,
		grant,
		page(principal: string, external = false, visible: boolean | null = true): Page {
			const kept: Page[] = []
			hub.open(caller(principal, external), '1', (connection) => {
				const page = new Page(connection, () => now)
				pages.push(page)
				kept.push(page)
				return page
			})
			const [page] = kept
			if (page === undefined) throw new Error('not accepted')
			if (visible !== null) send(page, { type: 'page', visible })
			page.rooms()
			return page
		},
		join(page: Page, name: string | null, more: object = {}, given: Partial<RoomGrant> = {}) {
			const text = grant(page, name, given)
			send(page, { type: 'room', op: 'join', room: name === null ? 'online' : roomOf(name), grant: text, ...more })
			return page
		},
		set: (page: Page, name: string, state: object) => send(page, { type: 'room', op: 'set', room: roomOf(name), state }),
		/** The page goes, as a closed window does. */
		leave(page: Page) {
			page.closed = 1000
			hub.closed(page.connection())
		},
		/** Time passes; open pages answer the hub's renewals and ping while they are alive. */
		pass(ms: number, pinging = true) {
			const end = now + ms
			const step = () => {
				for (const page of open()) {
					if (!page.alive || !pinging) continue
					// As the page does: only one in a room pings that often.
					const inRoom = (page.connection().rooms ?? []).length > 0
					if (inRoom && page.connection().visible === true && now - (page.pingedAt ?? 0) >= ROOM_WIRE.pingMs) page.pingedAt = now
					const { principal, external, id, renewAt } = page.connection()
					if (renewAt <= now + SECOND) hub.renew(id, caller(principal, external))
				}
			}
			while (now < end) {
				const due = wakes.filter((at) => at <= now)
				if (due.length > 0) {
					wakes = wakes.filter((at) => at > now)
					hub.tick()
				}
				step()
				now = Math.min(end, now + 250)
			}
			if (wakes.some((at) => at <= now)) {
				wakes = wakes.filter((at) => at > now)
				hub.tick()
			}
		},
	}
	return world
}

const names = (others: readonly Other[] | null) => others?.map(({ principal }) => principal) ?? null

describe('a room', () => {
	test('shows each page the others, and nobody to one who is alone', () => {
		const hub = setup()
		const ann = hub.join(hub.page('ann'), 'thread')
		expect(ann.rooms()).toEqual([])
		const bob = hub.join(hub.page('bob'), 'thread')
		expect(ann.shown()).toEqual([{ principal: 'bob', state: { typing: false }, since: T0 }])
		expect(bob.shown()).toEqual([{ principal: 'ann', state: { typing: false }, since: T0 }])
		// Another room of the same object is another room.
		const cyd = hub.join(hub.page('cyd'), 'client')
		expect([ann.rooms(), bob.rooms(), cyd.rooms()]).toEqual([[], [], []])
	})

	test('shows a state at once, and a field of expires until it was not said for its time', () => {
		const hub = setup()
		const [ann, bob] = [hub.join(hub.page('ann'), 'thread'), hub.join(hub.page('bob'), 'thread')]
		hub.set(bob, 'thread', { typing: true, at: 'line 3' })
		expect(ann.shown()).toMatchObject([{ state: { typing: true, at: 'line 3' } }])
		hub.pass(3 * SECOND)
		hub.set(bob, 'thread', { typing: true, at: 'line 3' })
		hub.pass(4 * SECOND)
		// Said again: it is news to nobody.
		expect(ann.rooms()).toEqual([])
		hub.pass(1.5 * SECOND)
		expect(ann.shown()).toMatchObject([{ state: { typing: false, at: 'line 3' } }])
	})

	test('a page that closes is gone at once, and one that leaves too', () => {
		const hub = setup()
		const [ann, bob, cyd] = [hub.join(hub.page('ann'), 'thread'), hub.join(hub.page('bob'), 'thread'), hub.join(hub.page('cyd'), 'thread')]
		ann.rooms()
		hub.leave(bob)
		expect(names(ann.shown())).toEqual(['cyd'])
		hub.send(cyd, { type: 'room', op: 'leave', room: hub.roomOf('thread') })
		expect(ann.shown()).toEqual([])
	})

	test('a page that lost its network is gone within 15 s of its last ping, and back once it pings again', () => {
		const hub = setup()
		const [ann, bob] = [hub.join(hub.page('ann'), 'thread'), hub.join(hub.page('bob'), 'thread')]
		hub.pass(20 * SECOND)
		ann.rooms()
		bob.alive = false
		hub.pass(9 * SECOND)
		expect(ann.rooms()).toEqual([])
		hub.pass(6 * SECOND)
		expect(ann.shown()).toEqual([])
		bob.alive = true
		hub.pass(6 * SECOND)
		expect(names(ann.shown())).toEqual(['bob'])
	})

	test('a page that nobody looks at is not held to pings, which its browser slows', () => {
		const hub = setup()
		const [ann, bob] = [hub.join(hub.page('ann'), 'thread'), hub.join(hub.page('bob', false, false), 'thread')]
		ann.rooms()
		hub.pass(30 * SECOND)
		expect(ann.rooms()).toEqual([])
		expect(bob.closed).toBeNull()
	})

	test('nobody is asked for pings while they are alone: the hub sleeps', () => {
		const hub = setup({ rooms: RULES.rooms ?? {} })
		const ann = hub.join(hub.page('ann'), 'thread')
		// The next thing due is the connection's own renewal, as without a room.
		expect(Math.min(...hub.wakes())).toBe(ann.connection().renewAt)
		hub.join(hub.page('bob'), 'thread')
		expect(Math.min(...hub.wakes())).toBe(T0 + ROOM_WIRE.silentMs)
	})

	test('one person with two windows is one, with the state said last, until the second window closes', () => {
		const hub = setup()
		const ann = hub.join(hub.page('ann'), 'thread')
		const [one, two] = [hub.join(hub.page('bob'), 'thread'), hub.page('bob')]
		hub.set(one, 'thread', { typing: false, at: 'one' })
		hub.pass(SECOND)
		hub.join(two, 'thread')
		// A window that said nothing yet does not take away what the other one says.
		expect(ann.shown()).toEqual([{ principal: 'bob', state: { typing: false, at: 'one' }, since: T0 }])
		hub.set(two, 'thread', { typing: false, at: 'two' })
		expect(ann.shown()).toEqual([{ principal: 'bob', state: { typing: false, at: 'two' }, since: T0 }])
		expect(one.shown()).toMatchObject([{ principal: 'ann' }])
		hub.leave(two)
		expect(ann.shown()).toMatchObject([{ state: { at: 'one' } }])
		hub.leave(one)
		expect(ann.shown()).toEqual([])
	})

	test('a hidden person sees the others, who are told of them nowhere', () => {
		const hub = setup()
		const ann = hub.join(hub.join(hub.page('ann'), 'thread'), null)
		ann.rooms()
		const eva = hub.join(hub.page('eva', false, null), 'thread', { hidden: true })
		hub.set(eva, 'thread', { typing: true })
		expect(names(eva.shown())).toEqual(['ann'])
		// A second window that hides nothing changes nothing of it in the same room.
		hub.join(hub.page('eva', false, null), 'thread')
		hub.pass(3 * SECOND)
		expect(ann.rooms().flatMap((frame) => frame.op === 'state' && frame.room !== 'online' ? names(frame.others) ?? [] : [])).toEqual([])
		expect(hub.join(hub.page('dan'), null).shown()?.map(({ principal }) => principal)).toEqual(['ann', 'dan'])
	})

	test.each<[string, unknown]>([
		['a field it does not have', { typing: true, secret: 'x' }],
		['a value of another type', { typing: 'yes' }],
		['a missing field', { at: 'x' }],
		['more than 512 bytes', { typing: true, at: 'x'.repeat(ROOM_WIRE.stateBytes) }],
		['more than 512 bytes of letters that take several', { typing: true, at: 'ř'.repeat(ROOM_WIRE.stateBytes / 2) }],
	])('refuses a state with %s, and the connection stays', (_what, state) => {
		const hub = setup()
		const [ann, bob] = [hub.join(hub.page('ann'), 'thread'), hub.join(hub.page('bob'), 'thread')]
		ann.rooms()
		hub.send(bob, { type: 'room', op: 'set', room: hub.roomOf('thread'), state })
		expect([ann.rooms(), bob.closed]).toEqual([[], null])
		hub.set(bob, 'thread', { typing: true })
		expect(ann.shown()).toMatchObject([{ state: { typing: true } }])
	})

	test('takes a change a second for as long as it lasts, and drops what comes faster', () => {
		const hub = setup()
		const [ann, bob] = [hub.join(hub.page('ann'), 'thread'), hub.join(hub.page('bob'), 'thread')]
		ann.rooms()
		for (let n = 0; n < 12; n++) {
			hub.pass(SECOND)
			hub.set(bob, 'thread', { typing: false, at: String(n) })
		}
		expect(ann.rooms()).toHaveLength(12)
		hub.pass(6 * SECOND)
		for (let n = 0; n < 15; n++) hub.set(bob, 'thread', { typing: false, at: `fast ${n}` })
		// The second one may have been late on its way before, so that this one only seems early.
		expect(ann.rooms()).toHaveLength(2)
		hub.pass(SECOND)
		for (let n = 0; n < 15; n++) hub.set(bob, 'thread', { typing: false, at: `faster ${n}` })
		expect(ann.rooms()).toHaveLength(1)
		expect(bob.closed).toBeNull()
	})

	test('a page that joins again is shown the others again, or that there are none any more', () => {
		const hub = setup()
		const [ann, bob] = [hub.join(hub.page('ann'), 'thread'), hub.join(hub.page('bob'), 'thread')]
		expect(names(ann.shown())).toEqual(['bob'])
		hub.join(ann, 'thread')
		expect(names(ann.shown())).toEqual(['bob'])
		hub.pass(3 * SECOND)
		hub.leave(bob)
		ann.rooms()
		hub.join(ann, 'thread')
		// Nor does one that shows nobody hear so again.
		expect(ann.rooms()).toEqual([])
		const client = hub.join(hub.page('client', true), 'client')
		hub.join(hub.page('ann'), 'client')
		hub.join(client, 'client')
		expect(client.rooms()).toEqual([])
	})

	test('takes a change of each room of a page at the same time', () => {
		const hub = setup()
		const bob = hub.page('bob')
		const [ann, client] = [hub.join(hub.page('ann'), 'thread'), hub.join(hub.page('ann'), 'client')]
		for (const name of ['thread', 'client']) hub.join(bob, name)
		for (let n = 0; n < 3; n++) {
			for (const name of ['thread', 'client']) hub.set(bob, name, { typing: n !== 1 })
			hub.pass(SECOND)
			for (const page of [ann, client]) expect(page.shown()?.[0]?.state['typing']).toBe(n !== 1)
		}
	})

	test.each([[null], [[]], [42], ['typing'], [undefined]])('a state of %p is not said, and the connection stays', (state) => {
		const hub = setup()
		const [ann, bob] = [hub.join(hub.page('ann'), 'thread'), hub.join(hub.page('bob'), 'thread')]
		ann.rooms()
		hub.send(bob, { type: 'room', op: 'set', room: hub.roomOf('thread'), state })
		expect([ann.rooms(), bob.closed]).toEqual([[], null])
	})

	test('a page is in eight rooms at most, and is told of the ninth that it is not', () => {
		const hub = setup()
		const ann = hub.page('ann')
		const join = (value: string) => {
			const room = hub.roomOf('thread', value)
			hub.send(ann, { type: 'room', op: 'join', room, grant: hub.grant(ann, 'thread', { room }) })
			return room
		}
		for (let n = 0; n < ROOM_WIRE.roomsPerConnection; n++) join(String(n))
		expect(ann.rooms()).toEqual([])
		const ninth = join('9')
		expect(ann.rooms()).toEqual([{ type: 'room', op: 'left', room: ninth }])
		// A newer grant of one it is in is none more.
		join('3')
		expect(ann.rooms()).toEqual([])
		hub.pass(SECOND)
		expect(ann.connection().rooms).toHaveLength(ROOM_WIRE.roomsPerConnection)
	})

	test('a frame that is none closes the connection, and one of a later release is left alone', () => {
		const hub = setup()
		const [ann, bob] = [hub.page('ann'), hub.page('bob')]
		hub.send(ann, { type: 'room', op: 'wave', room: hub.roomOf('thread') })
		hub.send(ann, { type: 'cursor-of-2030' })
		expect(ann.closed).toBeNull()
		hub.send(bob, { type: 'room', op: 'join', room: 7 })
		expect(bob.closed).toBe(LIVE_CLOSE.protocol)
		// Without rooms in the contract nothing of it is read at all, as before there were any.
		const plain = setup(null)
		const cyd = plain.page('cyd', false, null)
		plain.send(cyd, { type: 'room', op: 'join', room: 7 })
		expect([cyd.closed, cyd.connection().rooms]).toEqual([null, undefined])
	})
})

describe('the way in', () => {
	test.each<[string, (hub: ReturnType<typeof setup>, page: Page) => string]>([
		['of another person', (hub, page) => hub.grant(page, 'thread', { principal: 'bob' })],
		['of another room', (hub, page) => hub.grant(page, 'thread', { room: hub.roomOf('thread', '2') })],
		['of a room of that name the contract does not have', (hub, page) => hub.grant(page, 'thread', { name: 'other' })],
		['named like something every object has', (hub, page) => hub.grant(page, 'thread', { name: 'constructor' })],
		['given to them when they were from outside', (hub, page) => hub.grant(page, 'thread', { external: true })],
		['that is over', (hub, page) => hub.grant(page, 'thread', { until: hub.now() })],
		['from before the hub knew whose access ended', (hub, page) => hub.grant(page, 'thread', { startedAt: T0 - 56 * SECOND })],
		['of another environment', (hub, page) => {
			const { principal, external } = page.connection()
			return other.admit({ principal, external, startedAt: hub.now(), until: hub.now() + 9_000, room: hub.roomOf('thread'), name: 'thread' })
		}],
		['decided under another contract', (hub, page) => {
			const { principal, external } = page.connection()
			const given = { principal, external, startedAt: hub.now(), until: hub.now() + 9_000, room: hub.roomOf('thread'), name: 'thread' }
			return anotherContract.admit(given)
		}],
		[
			'made of a grant of what changed',
			(hub) => keys.sign({ principal: 'ann', external: false, startedAt: hub.now(), until: hub.now() + 9_000, topics: [] }),
		],
		['of nobody', () => ''],
	])('is not by a grant %s', (_what, grantOf) => {
		const hub = setup()
		const bob = hub.join(hub.page('bob'), 'thread')
		const ann = hub.page('ann')
		hub.send(ann, { type: 'room', op: 'join', room: hub.roomOf('thread'), grant: grantOf(hub, ann) })
		expect(ann.rooms()).toEqual([{ type: 'room', op: 'left', room: hub.roomOf('thread') }])
		expect([bob.rooms(), ann.closed]).toEqual([[], null])
	})

	test('a refused grant ends the place the page had by the one before', () => {
		const hub = setup()
		const [ann, bob] = [hub.join(hub.page('ann'), 'thread'), hub.join(hub.page('bob'), 'thread')]
		ann.rooms()
		hub.join(bob, 'thread', {}, { until: T0 })
		expect(ann.shown()).toEqual([])
	})

	test('ends when what it rests on does, without anybody doing anything', () => {
		const hub = setup()
		const ann = hub.join(hub.page('ann'), 'thread')
		const bob = hub.join(hub.page('bob'), 'thread', {}, { until: T0 + 7 * SECOND })
		bob.rooms()
		ann.rooms()
		hub.pass(6 * SECOND)
		expect(ann.rooms()).toEqual([])
		hub.pass(1.5 * SECOND)
		expect(ann.shown()).toEqual([])
		expect(bob.rooms()).toEqual([{ type: 'room', op: 'left', room: hub.roomOf('thread') }])
	})

	test('a newer grant goes on with the place, its state and since when', () => {
		const hub = setup()
		const [ann, bob] = [hub.join(hub.page('ann'), 'thread'), hub.join(hub.page('bob'), 'thread', {}, { until: T0 + 9 * SECOND })]
		hub.set(bob, 'thread', { typing: false, at: 'x' })
		ann.rooms()
		hub.pass(5 * SECOND)
		hub.join(bob, 'thread')
		hub.pass(10 * SECOND)
		expect(ann.rooms()).toEqual([])
	})

	test('an access that ended takes the person out, and a grant from before it does not let them in again', () => {
		const hub = setup()
		const [ann, bob] = [hub.join(hub.page('ann'), 'thread'), hub.page('bob')]
		const old = hub.grant(bob, 'thread')
		hub.join(bob, 'thread')
		ann.rooms()
		hub.pass(SECOND)
		hub.hub.remove([{ principal: 'bob' }], hub.now())
		expect(bob.closed).toBe(LIVE_CLOSE.removed)
		expect(ann.shown()).toEqual([])
		hub.pass(10 * SECOND)
		const again = hub.page('bob')
		hub.send(again, { type: 'room', op: 'join', room: hub.roomOf('thread'), grant: old })
		expect(again.rooms()).toEqual([{ type: 'room', op: 'left', room: hub.roomOf('thread') }])
		expect(ann.rooms()).toEqual([])
		hub.join(again, 'thread')
		expect(names(ann.shown())).toEqual(['bob'])
	})

	test.each([[false, true], [true, false]])(
		'whoever becomes a person from outside, or stops to be one, is out of every room (%p)',
		(before, after) => {
			const hub = setup()
			const ann = hub.join(hub.page('ann'), 'client')
			const bob = hub.join(hub.join(hub.page('bob', before), 'client'), 'thread')
			ann.rooms()
			bob.rooms()
			hub.pass(SECOND)
			hub.hub.renew(bob.connection().id, hub.caller('bob', after))
			expect(ann.shown()).toEqual([])
			expect(bob.rooms().map((frame) => frame.op)).toEqual(['left', 'left'])
			expect(bob.connection().rooms).toEqual([])
		},
	)
})

describe('a person from outside', () => {
	// The hub spreads the renewals of its connections, and two runs are compared to the millisecond here.
	const random = spyOn(Math, 'random')
	beforeAll(() => void random.mockReturnValue(0.5))
	afterAll(() => random.mockRestore())

	/** What their page gets, to the byte and the moment, while `happens` goes on among the others. */
	const wireOf = (name: string, happens: (hub: ReturnType<typeof setup>, step: number) => void, visible: boolean | null = true, dies = false) => {
		const hub = setup()
		const page = hub.join(hub.page('client', true, visible), name)
		for (let step = 0; step < 12; step++) {
			happens(hub, step)
			hub.pass(5 * SECOND)
			if (step === 2 && dies) page.alive = false
		}
		return { wire: page.wire.filter(({ text }) => !text.includes('"hello"')), closed: page.closed }
	}
	test.each(['client', 'thread'])('gets nothing different in %s when colleagues come, look, say what is not on, and go', (name) => {
		const pages: Page[] = []
		const busy = wireOf(name, (hub, step) => {
			if (step === 1) pages.push(hub.join(hub.page('ann'), name), hub.join(hub.page('eva'), name, { hidden: true }))
			if (step === 2) hub.join(hub.join(hub.page('bob'), name), null)
			const [ann, eva] = pages
			if (ann === undefined || eva === undefined) return
			hub.set(ann, name, name === 'client' ? { typing: false, tab: 'files' } : { typing: true, at: 'x' })
			hub.set(eva, name, { typing: true })
			if (step === 9) hub.leave(ann)
			if (step === 10) hub.hub.remove([{ principal: 'eva' }], hub.now())
		})
		const alone = wireOf(name, () => {})
		expect(busy).toEqual(alone)
		expect(alone.wire.every(({ text }) => !text.includes('"room"'))).toBe(true)
	})

	test('whose page stopped to ping learns nothing from when its connection ends', () => {
		const [alone, watched] = [
			wireOf('client', () => {}, true, true),
			wireOf(
				'client',
				(hub, step) => {
					if (step === 0) hub.join(hub.page('ann'), 'client')
				},
				true,
				true,
			),
		]
		expect(alone.closed).toBe(LIVE_CLOSE.expired)
		expect(watched).toEqual(alone)
	})

	test('is asked to renew when that is due, not a moment early because the hub woke for somebody else', () => {
		const askedAt = (wakes: boolean) => {
			const hub = setup()
			const client = hub.join(hub.page('client', true, null), 'client')
			client.alive = false
			const early = client.connection().renewAt - T0 - 0.6 * SECOND
			if (wakes) hub.join(hub.page('ann', false, null), 'thread', {}, { until: T0 + early })
			hub.pass(30 * SECOND)
			return client.wire.filter(({ text }) => text.includes('renew')).map(({ at }) => at)
		}
		expect(askedAt(false)).not.toEqual([])
		expect(askedAt(true)).toEqual(askedAt(false))
	})

	test('is asked to renew with the others where the application has no rooms', () => {
		const askedAt = (rules: RoomRules | null) => {
			const hub = setup(rules)
			const client = hub.page('client', true, null)
			client.alive = false
			hub.pass(client.connection().renewAt - T0 - 0.6 * SECOND)
			hub.hub.tick()
			return client.wire.filter(({ text }) => text.includes('renew')).length
		}
		expect([askedAt(null), askedAt(RULES)]).toEqual([1, 0])
	})

	test('sees a colleague while they type, since they do, and nothing else that they said', () => {
		const hub = setup()
		const client = hub.join(hub.page('client', true), 'client')
		const ann = hub.join(hub.page('ann'), 'client')
		hub.set(ann, 'client', { typing: false, tab: 'notes' })
		hub.pass(20 * SECOND)
		expect(client.rooms()).toEqual([])
		const since = hub.now()
		hub.set(ann, 'client', { typing: true, tab: 'notes' })
		expect(client.shown()).toEqual([{ principal: 'ann', state: { typing: true }, since }])
		hub.pass(3 * SECOND)
		hub.set(ann, 'client', { typing: true, tab: 'files' })
		// What changed is not theirs to know, so there is no frame of it.
		expect(client.rooms()).toEqual([])
		hub.pass(6 * SECOND)
		expect(client.rooms()).toEqual([{ type: 'room', op: 'state', room: hub.roomOf('client'), others: [] }])
	})

	test('sees nobody in a room that says nothing of it, not even who types', () => {
		const hub = setup()
		const client = hub.join(hub.page('client', true), 'thread')
		const ann = hub.join(hub.page('ann'), 'thread')
		hub.set(ann, 'thread', { typing: true })
		hub.pass(10 * SECOND)
		expect(client.rooms()).toEqual([])
		// While the colleague sees them.
		expect(names(ann.shown())).toEqual(['client'])
	})

	test('sees nobody who is hidden, also while they type', () => {
		const hub = setup()
		const client = hub.join(hub.page('client', true), 'client')
		const eva = hub.join(hub.page('eva'), 'client', { hidden: true })
		hub.set(eva, 'client', { typing: true })
		expect(client.rooms()).toEqual([])
	})

	test('is never told who is online, whatever grant they show, and is not among them', () => {
		const hub = setup()
		const ann = hub.join(hub.page('ann'), null)
		expect(names(ann.shown())).toEqual(['ann'])
		const client = hub.join(hub.page('client', true), null)
		expect(client.rooms()).toEqual([{ type: 'room', op: 'left', room: 'online' }])
		hub.pass(3 * SECOND)
		hub.page('bob')
		expect(names(ann.shown())).toEqual(['ann', 'bob'])
		expect(client.rooms()).toEqual([])
	})
})

describe('who is online', () => {
	test('is whoever has a page open, and for a minute whoever closed the last one', () => {
		const hub = setup()
		const ann = hub.join(hub.page('ann'), null)
		const bob = hub.page('bob')
		hub.pass(3 * SECOND)
		expect(names(ann.shown())).toEqual(['ann', 'bob'])
		hub.leave(bob)
		hub.pass(55 * SECOND)
		expect(ann.rooms().every((frame) => frame.op === 'state' && names(frame.others)?.includes('bob') === true)).toBe(true)
		hub.pass(8 * SECOND)
		expect(names(ann.shown())).toEqual(['ann'])
	})

	test('is whoever closed the last page also after the hub slept, but not whoever was shut out since', () => {
		const hub = setup()
		const ann = hub.join(hub.page('ann'), null)
		const [bob, cyd] = [hub.page('bob'), hub.page('cyd')]
		hub.pass(3 * SECOND)
		hub.leave(bob)
		hub.leave(cyd)
		hub.pass(3 * SECOND)
		hub.sleep()
		hub.hub.remove([{ principal: 'cyd' }], hub.now())
		hub.pass(3 * SECOND)
		expect(names(ann.shown())).toEqual(['ann', 'bob'])
		hub.sleep()
		hub.pass(48 * SECOND)
		expect(ann.rooms().every((frame) => frame.op === 'state' && names(frame.others)?.includes('bob') === true)).toBe(true)
		hub.pass(8 * SECOND)
		expect(names(ann.shown())).toEqual(['ann'])
		expect(ann.connection().left).toEqual({})
	})

	test('is known to whoever begins to look after the hub slept, and no longer than a minute', () => {
		for (const [wait, people] of [[12, ['ann', 'bob']], [70, ['ann']]] as const) {
			const hub = setup()
			const ann = hub.page('ann')
			const client = hub.page('client', true)
			hub.leave(hub.page('bob'))
			hub.sleep()
			hub.pass(wait * SECOND)
			hub.join(ann, null)
			hub.pass(3 * SECOND)
			expect(names(ann.shown())).toEqual([...people])
			expect(client.connection().left).toBeUndefined()
		}
	})

	test('is not whoever was shut out, nor for a minute', () => {
		const hub = setup()
		const ann = hub.join(hub.page('ann'), null)
		const bob = hub.page('bob')
		hub.leave(hub.page('bob'))
		hub.pass(3 * SECOND)
		expect(names(ann.shown())).toEqual(['ann', 'bob'])
		hub.hub.remove([{ principal: 'bob' }], hub.now())
		expect(bob.closed).toBe(LIVE_CLOSE.removed)
		hub.pass(3 * SECOND)
		expect(names(ann.shown())).toEqual(['ann'])
	})

	test('is nobody whose page did not say yet whether it hides them, nor whoever it hides before they are in a room', () => {
		const hub = setup()
		const ann = hub.join(hub.page('ann'), null)
		// Connected, and on its way: what the page says comes later than the hub's hello.
		const [eva, bob] = [hub.page('eva', false, null), hub.page('bob', false, null)]
		hub.pass(5 * SECOND)
		hub.send(eva, { type: 'page', visible: true, hidden: true })
		hub.send(bob, { type: 'page', visible: true })
		hub.pass(5 * SECOND)
		hub.sleep()
		hub.join(eva, 'thread', { hidden: true })
		hub.pass(3 * SECOND)
		hub.leave(eva)
		hub.pass(3 * SECOND)
		const shown = ann.rooms().flatMap((frame) => frame.op === 'state' ? [names(frame.others)] : [])
		expect(shown.flat()).not.toContain('eva')
		expect(shown.at(-1)).toEqual(['ann', 'bob'])
		// One that closes before it said anything leaves nobody behind.
		hub.leave(hub.page('eva', false, null))
		hub.pass(3 * SECOND)
		expect(ann.rooms()).toEqual([])
		// Shown again once no view hides them.
		const back = hub.page('eva', false, null)
		hub.send(back, { type: 'page', visible: true, hidden: true })
		hub.pass(3 * SECOND)
		hub.send(back, { type: 'page', visible: true })
		hub.pass(3 * SECOND)
		expect(names(ann.shown())).toEqual(['ann', 'bob', 'eva'])
	})

	test('is not somebody hidden in one window, also once either window is closed', () => {
		const hub = setup()
		const ann = hub.join(hub.page('ann'), null)
		const [open, hidden] = [hub.page('eva'), hub.page('eva')]
		hub.join(hidden, 'thread', { hidden: true })
		ann.rooms()
		hub.pass(3 * SECOND)
		hub.leave(open)
		hub.pass(3 * SECOND)
		hub.leave(hidden)
		hub.pass(3 * SECOND)
		expect(ann.rooms().flatMap((frame) => frame.op === 'state' ? names(frame.others) : [])).not.toContain('eva')
	})

	test('everybody who comes back at once is a frame every two seconds, not one each', () => {
		const hub = setup()
		const ann = hub.join(hub.page('ann'), null)
		hub.pass(3 * SECOND)
		ann.rooms()
		for (let n = 0; n < 40; n++) hub.join(hub.page(`person ${n}`), null)
		hub.pass(3 * SECOND)
		const frames = ann.rooms()
		expect(frames.length).toBeLessThanOrEqual(2)
		expect(frames.at(-1)).toMatchObject({ others: { length: 41 } })
	})

	test('does not exist where the contract does not say who may see it', () => {
		const hub = setup({ rooms: RULES.rooms ?? {} })
		const ann = hub.join(hub.page('ann'), null)
		expect(ann.rooms()).toEqual([{ type: 'room', op: 'left', room: 'online' }])
	})
})

test('a hub that slept knows the same people, and tells nobody again what they see', () => {
	const hub = setup()
	const [ann, bob] = [hub.join(hub.page('ann'), 'thread'), hub.join(hub.page('bob'), 'thread')]
	hub.set(bob, 'thread', { typing: true, at: 'x' })
	ann.rooms()
	hub.sleep()
	hub.pass(SECOND)
	expect(ann.rooms()).toEqual([])
	hub.sleep()
	hub.pass(5 * SECOND)
	expect(ann.shown()).toEqual([{ principal: 'bob', state: { typing: false, at: 'x' }, since: T0 }])
	const cyd = hub.join(hub.page('cyd'), 'thread')
	expect(names(cyd.shown())).toEqual(['ann', 'bob'])
})

test('a hub that slept does not take a page for heard of late that never pinged', () => {
	const hub = setup()
	const [ann, bob] = [hub.join(hub.page('ann'), 'thread'), hub.join(hub.page('bob'), 'thread')]
	bob.alive = false
	hub.pass(10 * SECOND)
	ann.rooms()
	hub.sleep()
	hub.send(ann, { type: 'page', visible: true })
	hub.pass(6 * SECOND)
	expect(ann.shown()).toEqual([])
})

test('who looks at the application is nobody whose page in a room lost its network', () => {
	const hub = setup()
	const [ann, bob] = [hub.join(hub.page('ann'), 'thread'), hub.join(hub.page('bob'), 'thread')]
	hub.page('cyd')
	hub.pass(SECOND)
	bob.alive = false
	hub.pass(16 * SECOND)
	expect(hub.hub.visible(['ann', 'bob', 'cyd'])).toEqual(['ann', 'cyd'])
	expect([ann.closed, bob.closed]).toEqual([null, null])
})

test('who looks at the application is whoever has a page that says so', () => {
	const hub = setup()
	hub.page('ann')
	hub.page('ann', false, false)
	const bob = hub.page('bob')
	hub.page('cyd', false, null)
	expect(hub.hub.visible(['ann', 'bob', 'cyd', 'dan'])).toEqual(['ann', 'bob'])
	hub.send(bob, { type: 'page', visible: false })
	expect(hub.hub.visible(['ann', 'bob'])).toEqual(['ann'])
	expect(hub.hub.visible(['bob'])).toEqual([])
})

describe('two places of one hub', () => {
	test('show each other their people as if they were one, and forget those of one that is gone', () => {
		const [one, two] = [
			setup(RULES, (room, present) => two.hub.elsewhere('one', room, present)),
			setup(RULES, (room, present) => one.hub.elsewhere('two', room, present)),
		]
		const ann = one.join(one.page('ann'), 'client')
		const [bob, client] = [two.join(two.page('bob'), 'client'), two.join(two.page('client', true), 'client')]
		expect(names(ann.shown())).toEqual(['bob', 'client'])
		expect(names(bob.shown())).toEqual(['ann', 'client'])
		expect(client.rooms()).toEqual([])
		one.set(ann, 'client', { typing: true, tab: 'files' })
		expect(client.shown()).toEqual([{ principal: 'ann', state: { typing: true }, since: T0 }])
		expect(bob.shown()).toMatchObject([{ principal: 'ann', state: { typing: true, tab: 'files' } }, { principal: 'client' }])
		const eva = one.join(one.page('eva'), 'client', { hidden: true })
		one.set(eva, 'client', { typing: true })
		expect([bob.rooms(), client.rooms()]).toEqual([[], []])
		// The other place is heard no more.
		two.pass(40 * SECOND)
		expect(names(bob.shown())).toEqual(['client'])
		one.hub.began('two')
		expect(names(bob.shown())).toEqual(['ann', 'client'])
	})

	test('a place of another release, whose state is another one, shows its people without it', () => {
		const hub = setup()
		const ann = hub.join(hub.page('ann'), 'thread')
		const far = {
			principal: 'bob',
			hidden: false,
			state: { mood: 'fine' },
			since: T0,
			saidAt: T0,
			active: { mood: [T0, T0 + 9_000] },
		} satisfies Present
		hub.hub.elsewhere('two', hub.roomOf('thread'), [far])
		expect(ann.shown()).toEqual([{ principal: 'bob', state: { typing: false }, since: T0 }])
	})
})
