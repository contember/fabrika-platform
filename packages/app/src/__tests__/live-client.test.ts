// The page's side of a live connection (ADR-0105) over a hub, a clock and a page of the test's own: when it connects,
// what it answers, and what it does with what it shows when the proxy or the application ends its access.

import { describe, expect, test } from 'bun:test'
import type { WhosePage } from '../client/caller'
import { LiveClient, type LivePorts, type LiveQueries, type LiveSocketEvents, type LiveStatus, POLL_MS, steadyClock } from '../client/live'
import { LIVE_CLOSE, LIVE_LIMITS, LIVE_PING, LIVE_PONG, type ServerFrame } from '../live/protocol'
import { keys } from './fixtures/live-pages'

class Clock {
	time = 1_000_000
	/** How long the computer slept, while its timers stood still. */
	slept = 0
	#timers = new Set<{ readonly at: number; readonly run: () => void }>()
	now = (): number => this.time + this.slept
	/** How far the person's clock was set back. */
	back = 100_000
	date = (at: number): number => at - this.back

	after = (ms: number, run: () => void): () => void => {
		const timer = { at: this.time + ms, run }
		this.#timers.add(timer)
		return () => this.#timers.delete(timer)
	}

	get waiting(): number {
		return this.#timers.size
	}

	/** Lets `ms` pass, timer by timer, and the answers of the requests each started. */
	async pass(ms: number): Promise<void> {
		const end = this.time + ms
		for (;;) {
			await answered()
			const next = [...this.#timers].filter(({ at }) => at <= end).sort((left, right) => left.at - right.at)[0]
			if (next === undefined) break
			this.#timers.delete(next)
			this.time = Math.max(this.time, next.at)
			next.run()
		}
		this.time = end
	}
}

const answered = async (): Promise<void> => {
	for (let turn = 0; turn < 10; turn++) await Promise.resolve()
}

/** One connection as the hub sees it. */
class Side {
	readonly heard: string[] = []
	dropped = false
	constructor(readonly path: string, readonly at: number, readonly events: LiveSocketEvents) {}

	say(frame: ServerFrame): void {
		this.events.message(JSON.stringify(frame))
	}

	hello(more: Partial<Extract<ServerFrame, { type: 'hello' }>> = {}): void {
		this.events.open()
		this.say({ type: 'hello', v: 1, epoch: 'e', connection: 'c1', version: 'v1', cursor: 'x', ...more })
	}
}

function world(
	options: {
		readonly live?: 'socket' | 'poll'
		readonly blocked?: boolean
		readonly random?: number
		readonly waits?: boolean
		readonly queries?: Partial<LiveQueries>
	} = {},
) {
	const clock = new Clock()
	const page = { online: true, visible: true, changed: (_restored: boolean): void => {} }
	const sides: Side[] = []
	const renewals: unknown[] = []
	const seen = { reads: 0, again: 0, wipes: 0, whole: true, unanswered: false, due: (_due: (key: string) => boolean): unknown => null }
	const state = { renewal: 200, blocked: options.blocked ?? false }
	const statuses: LiveStatus[] = []
	const client = new LiveClient({
		async refresh(again, due) {
			seen.due(due)
			seen.reads++
			if (again) seen.again++
			if (seen.unanswered) await new Promise(() => undefined)
			return seen.whole
		},
		wipe: () => void seen.wipes++,
		...options.queries,
	})
	client.subscribe(() => statuses.push(client.status))
	const ports: LivePorts = {
		clock,
		random: () => options.random ?? 0.5,
		page: {
			online: () => page.online,
			visible: () => page.visible,
			listen(changed) {
				page.changed = changed
				return () => {
					page.changed = () => {}
				}
			},
		},
		connect(path, events) {
			if (state.blocked) throw new Error('the page may not connect')
			const side = new Side(path, clock.time, events)
			sides.push(side)
			return { send: (text) => side.heard.push(text), close: () => void (side.dropped = true) }
		},
		async fetch(input, init) {
			renewals.push([String(input), init?.method, JSON.parse(String(init?.body))])
			if (state.renewal === 0) throw new TypeError('no answer')
			return new Response(null, { status: state.renewal })
		},
	}
	const start = { ports, now: () => client.start({ live: options.live ?? 'socket', release: 'v1' }, ports) }
	const stop = options.waits === true ? () => {} : start.now()
	const last = (): Side => {
		const side = sides.at(-1)
		if (side === undefined) throw new Error('nothing connected')
		return side
	}
	return {
		clock,
		client,
		page,
		start,
		sides,
		last,
		renewals,
		seen,
		state,
		statuses,
		stop,
		/** The page becomes or stops being visible or online. */
		turn(change: { readonly online?: boolean; readonly visible?: boolean }, restored = false) {
			Object.assign(page, change)
			page.changed(restored)
		},
	}
}

describe('the connection', () => {
	test('opens, speaks at once, and is live from the hello', () => {
		const { client, last, sides } = world()
		expect(client.status).toEqual({ state: 'connecting', syncedAt: null, newVersion: false, connection: null })
		expect(last().path).toBe('/__fabrika/live/socket?v=1')
		last().hello()
		expect(last().heard).toEqual([LIVE_PING])
		expect(client.status).toMatchObject({ state: 'live', connection: 'c1', newVersion: false })
		expect(sides).toHaveLength(1)
	})

	test('renews when it is asked, one request at a time, hidden or not', async () => {
		const { last, renewals, clock, turn, client } = world()
		last().hello()
		turn({ visible: false })
		last().say({ type: 'renew' })
		last().say({ type: 'renew' })
		await clock.pass(0)
		last().say({ type: 'renew' })
		await clock.pass(0)
		expect(renewals).toEqual([
			['/__fabrika/live/renew', 'POST', { connection: 'c1' }],
			['/__fabrika/live/renew', 'POST', { connection: 'c1' }],
		])
		expect(client.status.state).toBe('live')
	})

	test('a proxy that does not answer, or is in trouble, costs nothing: the hub asks again', async () => {
		const { last, clock, state, client, seen } = world()
		last().hello()
		for (const status of [0, 429, 502, 503]) {
			state.renewal = status
			last().say({ type: 'renew' })
			await clock.pass(5_000)
		}
		expect([client.status.state, seen.wipes, last().dropped]).toEqual(['live', 0, false])
	})

	test('comes back at a random moment within 3 s after one that lasted, then after 5, 15 and 30 s, then each minute', async () => {
		const { sides, last, clock, client, state } = world()
		last().hello()
		await clock.pass(31_000)
		state.renewal = 404
		const times: number[] = []
		let at = clock.time
		for (let round = 0; round < 6; round++) {
			last().events.close(1006)
			const count = sides.length
			while (sides.length === count) await clock.pass(100)
			times.push(last().at - at)
			at = last().at
		}
		// The test's random is its middle, so the waits are what they are around.
		expect(times).toEqual([1_500, 5_000, 15_000, 30_000, 60_000, 60_000])
		expect(client.status.state).toBe('polling')
		last().hello()
		expect(client.status.state).toBe('live')
	})

	test('one that keeps ending right after its hello is not opened in a circle', async () => {
		const { sides, last, clock } = world()
		for (let round = 0; round < 4; round++) {
			const count = sides.length
			last().hello()
			last().events.close(1012)
			while (sides.length === count) await clock.pass(1_000)
		}
		expect(last().at - (sides[0]?.at ?? 0)).toBeGreaterThanOrEqual(5_000 + 15_000 + 30_000)
	})

	test('a blocked WebSocket: the page says that it polls, keeps trying, and is live once it is let through', async () => {
		const { clock, client, state, last, sides } = world({ blocked: true })
		state.renewal = 404
		await clock.pass(25_000)
		expect([client.status.state, sides.length]).toEqual(['polling', 0])
		state.blocked = false
		while (sides.length === 0) await clock.pass(1_000)
		last().hello()
		expect(client.status.state).toBe('live')
	})

	test('a hub that never says hello, and one that fell silent, are given up', async () => {
		const { sides, last, clock, client } = world()
		await clock.pass(10_000)
		expect(sides[0]?.dropped).toBe(true)
		await clock.pass(6_000)
		last().hello()
		const open = last()
		await clock.pass(LIVE_LIMITS.admittedMs + 10_000 + POLL_MS)
		expect(open.dropped).toBe(true)
		expect(client.status.connection).toBeNull()
	})

	test('a page that comes back asks the hub for a word, and connects anew when none comes', async () => {
		const { sides, last, clock, turn } = world()
		last().hello()
		turn({ visible: false })
		await clock.pass(31_000)
		turn({ visible: true })
		expect(last().heard).toEqual([LIVE_PING, LIVE_PING])
		last().events.message(LIVE_PONG)
		await clock.pass(6_000)
		expect(sides).toHaveLength(1)
		turn({}, true)
		await clock.pass(8_000)
		expect([sides[0]?.dropped, sides.length]).toEqual([true, 2])
	})

	test('a page that was offline says so, reads nothing, and connects as soon as the network is back', async () => {
		const { sides, last, clock, turn, client, seen } = world()
		last().hello()
		turn({ online: false })
		last().events.close(1006)
		expect(client.status.state).toBe('offline')
		await clock.pass(120_000)
		expect([sides.length, seen.reads]).toEqual([1, 0])
		turn({ online: true })
		expect([sides.length, seen.reads]).toEqual([2, 1])
	})

	test('a newer version is told by the next hello, and a protocol this page does not speak ends the trying', async () => {
		const { last, sides, clock, client, turn } = world()
		last().hello({ version: 'v2' })
		expect(client.status.newVersion).toBe(true)
		last().events.close(LIVE_CLOSE.version)
		await clock.pass(300_000)
		turn({ visible: false })
		turn({ visible: true })
		expect([sides.length, client.status.state, client.status.newVersion]).toEqual([1, 'polling', true])
	})

	test('the oldest page of a person with too many polls until they come back to it', async () => {
		const { last, sides, clock, client, turn } = world()
		last().hello()
		last().events.close(LIVE_CLOSE.superseded)
		await clock.pass(300_000)
		expect([sides.length, client.status.state]).toEqual([1, 'polling'])
		turn({ visible: false })
		// The network coming back is not the person coming back.
		turn({ online: false })
		turn({ online: true })
		expect(sides).toHaveLength(1)
		turn({ visible: true })
		expect(sides).toHaveLength(2)
	})
})

describe('an access that ends', () => {
	for (const status of [401, 403]) {
		test(`a renewal the proxy refuses with ${status} takes away what the page shows, once, and the page tries again slowly`, async () => {
			const { last, sides, clock, client, state, seen } = world()
			last().hello()
			state.renewal = status
			last().say({ type: 'renew' })
			await clock.pass(0)
			expect([seen.wipes, last().dropped, client.status.state, client.status.connection]).toEqual([1, true, 'off', null])
			await clock.pass(59_000)
			expect(sides).toHaveLength(1)
			await clock.pass(1_000)
			last().events.close(1006)
			await clock.pass(0)
			expect([sides.length, seen.wipes, client.status.state]).toEqual([2, 1, 'off'])
			// Signed in again, in another window.
			state.renewal = 200
			await clock.pass(60_000)
			const reads = seen.again
			last().hello()
			expect([client.status.state, seen.again]).toEqual(['live', reads + 1])
		})

		test(`a handshake the proxy refused, which a browser only calls failed, is asked about: ${status}`, async () => {
			const { last, clock, client, state, seen, renewals } = world()
			state.renewal = status
			last().events.close(1006)
			await clock.pass(0)
			expect(renewals).toEqual([['/__fabrika/live/renew', 'POST', { connection: 'none' }]])
			expect([seen.wipes, client.status.state]).toEqual([1, 'off'])
		})
	}

	test('the application ends the connection: everything goes, and the page asks the proxy again once the hub may take it', async () => {
		const { last, sides, clock, seen, renewals } = world()
		last().hello()
		const at = clock.time
		last().events.close(LIVE_CLOSE.removed)
		expect(seen.wipes).toBe(1)
		await clock.pass(LIVE_LIMITS.clocksMs)
		expect(sides).toHaveLength(1)
		await clock.pass(3_000)
		expect([sides.length, last().at - at]).toEqual([2, LIVE_LIMITS.clocksMs + 1_500])
		// Refused again, as when the clocks differ by more: the page is not emptied anew each time, only read, and it waits longer.
		for (const longer of [5_000, 15_000, 30_000, 60_000, 60_000]) {
			const [tries, reads] = [sides.length, seen.reads]
			last().events.open()
			last().events.close(LIVE_CLOSE.removed)
			expect([seen.wipes, seen.reads, renewals]).toEqual([1, reads + 1, []])
			await clock.pass(LIVE_LIMITS.clocksMs + longer)
			expect(sides).toHaveLength(tries)
			await clock.pass(3_000)
			expect(sides).toHaveLength(tries + 1)
		}
		// Once it was taken back, an access that ends is the first one again.
		last().hello()
		last().events.close(LIVE_CLOSE.removed)
		expect(seen.wipes).toBe(2)
	})

	test('a page that has its connection back reads at once: nobody told it what changed meanwhile', async () => {
		const { last, sides, clock, seen, client } = world()
		last().hello()
		expect(seen.reads).toBe(0)
		last().events.close(LIVE_CLOSE.restart)
		while (sides.length === 1) await clock.pass(100)
		const { reads, again } = seen
		last().hello()
		await clock.pass(0)
		expect([seen.reads, seen.again, seen.wipes]).toEqual([reads + 1, again, 0])
		expect(client.status).toMatchObject({ state: 'live', syncedAt: clock.date(clock.time) })
	})

	test('pages that a deploy ended all at once come back one after another, none before the hub may take it, and read then', async () => {
		const pages = Array.from({ length: 60 }, (_, index) => world({ random: index / 60 }))
		const back: number[] = []
		for (const { last, sides, clock, seen } of pages) {
			last().hello()
			await clock.pass(35_000)
			const at = clock.time
			last().events.close(LIVE_CLOSE.restart)
			expect(seen.wipes).toBe(0)
			while (sides.length === 1) await clock.pass(10)
			back.push(last().at - at)
		}
		expect(Math.min(...back)).toBe(LIVE_LIMITS.clocksMs)
		const perSecond = [5, 6, 7].map((second) => back.filter((ms) => ms >= second * 1_000 && ms < (second + 1) * 1_000).length)
		expect(perSecond).toEqual([20, 20, 20])
	})

	test('a connection that is no longer this person’s goes with what the page shows', async () => {
		const { last, sides, clock, seen, state } = world()
		last().hello()
		state.renewal = 404
		last().say({ type: 'renew' })
		await clock.pass(0)
		expect([seen.wipes, sides[0]?.dropped]).toEqual([1, true])
	})

	test('`access` drops everything and keeps the connection; `reset` only reads again', async () => {
		const { last, seen, clock, client } = world()
		last().hello()
		last().say({ type: 'access' })
		expect(seen.wipes).toBe(1)
		last().say({ type: 'reset', cursor: 'y' })
		await clock.pass(0)
		expect([seen.wipes, seen.reads, client.status.state]).toEqual([1, 1, 'live'])
	})
})

describe('the visible queries', () => {
	for (const live of ['socket', 'poll'] as const) {
		test(`${live}: every 15 s while the page is visible, and when it comes back`, async () => {
			const { seen, clock, client, turn, sides } = world({ live })
			if (live === 'socket') sides[0]?.hello()
			await clock.pass(45_000)
			expect(seen.reads).toBe(3)
			expect(client.status).toMatchObject({ state: live === 'socket' ? 'live' : 'polling', syncedAt: clock.date(clock.time) })
			turn({ visible: false })
			await clock.pass(30_000)
			expect(seen.reads).toBe(3)
			turn({ visible: true })
			expect([seen.reads, seen.again]).toEqual([4, 1])
		})
	}

	test('a round that was not all answered moves no time, and one that never ends does not stop the next', async () => {
		const { seen, clock, client } = world({ live: 'poll' })
		await clock.pass(15_000)
		const synced = client.status.syncedAt
		seen.whole = false
		await clock.pass(15_000)
		expect([seen.reads, client.status.syncedAt]).toEqual([2, synced])
		seen.unanswered = true
		await clock.pass(60_000)
		expect(seen.reads).toBe(3)
		seen.unanswered = false
		seen.whole = true
		await clock.pass(15_000)
		expect([seen.reads, client.status.syncedAt]).toEqual([4, clock.date(clock.time)])
	})
})

describe('whose page it is', () => {
	test('a person whom no document named is asked for with each round of the clock, while nobody else may have come', async () => {
		const named: boolean[] = []
		let whose: WhosePage = 'same'
		const { clock, last, turn } = world({
			queries: {
				whose: async () => whose,
				named: async (again) => void named.push(again),
			},
		})
		last().hello()
		await clock.pass(45_000)
		expect(named).toEqual([false, false, false])
		// Nobody says whose the page is since its person came back, and a document that only names one would settle nothing.
		whose = null
		turn({ visible: false })
		turn({ visible: true })
		await clock.pass(30_000)
		expect(named).toHaveLength(3)
		whose = 'same'
		await clock.pass(15_000)
		expect(named.length).toBeGreaterThan(3)
	})

	/** A page whose person a test changes; `log` is what happened, in its order. */
	const someone = (live: 'socket' | 'poll' = 'socket') => {
		const log: string[] = []
		const state: { whose: WhosePage; answers: Promise<void> } = { whose: 'same', answers: Promise.resolve() }
		const made = world({
			live,
			queries: {
				async whose() {
					log.push('who')
					const { whose } = state
					await state.answers
					if (whose !== null) state.whose = 'same'
					return whose
				},
				async refresh(again, due) {
					log.push(again ? 'read again' : 'read')
					due('list')
					return true
				},
				wipe: () => void log.push('wipe'),
			},
		})
		return { ...made, log, person: state }
	}
	const restart = async ({ last, sides, clock }: ReturnType<typeof someone>): Promise<void> => {
		const count = sides.length
		last().events.close(LIVE_CLOSE.restart)
		while (sides.length === count) await clock.pass(100)
	}

	test('is asked once a connection is back, and nothing is read before the answer', async () => {
		const page = someone()
		const { last, log, person, clock } = page
		last().hello()
		await clock.pass(0)
		expect(log.splice(0)).toEqual([])
		await restart(page)
		log.length = 0
		const { promise, resolve } = Promise.withResolvers<void>()
		Object.assign(person, { whose: 'another', answers: promise })
		last().hello()
		await clock.pass(1_000)
		expect(log).toEqual(['who'])
		resolve()
		await clock.pass(0)
		expect(log).toEqual(['who', 'wipe', 'read'])
	})

	test('is asked after a new sign-in too, and before what the hub says changed is read', async () => {
		const { last, log, person, clock, state, client } = someone()
		last().hello()
		client.reading('list').live?.().answered({
			live: { grant: keys.sign({ principal: 'ann', external: false, startedAt: 0, until: 9_000_000, topics: keys.topics(['a']) }), for: 300_000 },
		})
		state.renewal = 401
		last().say({ type: 'renew' })
		await clock.pass(0)
		expect(log.splice(0)).toEqual(['wipe'])
		state.renewal = 200
		await clock.pass(60_000)
		log.length = 0
		const { promise, resolve } = Promise.withResolvers<void>()
		Object.assign(person, { whose: 'another', answers: promise })
		client.reading('list').live?.().answered({
			live: { grant: keys.sign({ principal: 'ann', external: false, startedAt: 0, until: 9_000_000, topics: keys.topics(['a']) }), for: 300_000 },
		})
		last().hello()
		last().say({ type: 'changed', cursor: 'y', topics: keys.topics(['a']) })
		await clock.pass(5_000)
		expect(log).toEqual(['who'])
		resolve()
		await clock.pass(0)
		expect(log).toEqual(['who', 'wipe', 'read again'])
	})

	test('is asked in every round of a page without a connection, and in none of one that has it', async () => {
		const polls = someone('poll')
		await polls.clock.pass(POLL_MS)
		polls.person.whose = 'another'
		await polls.clock.pass(POLL_MS)
		expect(polls.log).toEqual(['who', 'read', 'who', 'wipe', 'read'])
		const live = someone()
		live.last().hello()
		await live.clock.pass(2 * POLL_MS)
		expect(live.log).toEqual(['read', 'read'])
	})

	test('is asked with the first connection too, where it took more than one try', async () => {
		const { last, sides, log, person, clock } = someone()
		last().events.close(1006)
		while (sides.length === 1) await clock.pass(1_000)
		log.length = 0
		person.whose = 'another'
		last().hello()
		await clock.pass(0)
		expect(log).toEqual(['who', 'wipe', 'read'])
	})

	test('is asked by whoever comes back to the page, though its connection is open', async () => {
		const { last, log, person, clock, turn } = someone()
		last().hello()
		turn({ visible: false })
		person.whose = 'another'
		turn({ visible: true })
		await clock.pass(0)
		expect(log).toEqual(['who', 'wipe', 'read again'])
	})

	test('is waited for no longer than ten seconds, and then asked again with the next round', async () => {
		const { clock, log, person, stop } = someone('poll')
		const first = Promise.withResolvers<void>()
		person.answers = first.promise
		await clock.pass(POLL_MS + 5_000)
		person.answers = new Promise(() => {})
		await clock.pass(4_999)
		expect(log).toEqual(['who'])
		await clock.pass(1)
		expect(log.splice(0)).toEqual(['who', 'read'])
		// The answer that comes after all leaves the next question its own time.
		first.resolve()
		await clock.pass(14_999)
		expect(log.splice(0)).toEqual(['who'])
		await clock.pass(1)
		expect(log.splice(0)).toEqual(['read'])
		await clock.pass(5_000)
		stop()
		expect(clock.waiting).toBe(0)
	})

	test('is read by nobody who looked away before the answer', async () => {
		const { clock, log, person, turn } = someone('poll')
		const { promise, resolve } = Promise.withResolvers<void>()
		person.answers = promise
		await clock.pass(POLL_MS)
		turn({ visible: false })
		resolve()
		await clock.pass(POLL_MS)
		expect(log).toEqual(['who'])
	})

	test('and whose it is after a sign-in where nobody was: what was refused is read too, once', async () => {
		const { clock, log, person } = someone('poll')
		person.whose = 'signed in'
		await clock.pass(2 * POLL_MS)
		expect(log).toEqual(['who', 'read again', 'who', 'read'])
	})

	test('so is what was still under way then, with the round that finds it answered', async () => {
		const { client, clock, log, person } = someone('poll')
		person.whose = 'signed in'
		await clock.pass(POLL_MS - 1_000)
		const slow = client.reading('list').live?.()
		await clock.pass(2_000)
		slow?.answered({})
		await clock.pass(2 * POLL_MS)
		expect(log.filter((entry) => entry !== 'who')).toEqual(['read again', 'read again', 'read'])
	})

	test('is asked again in the next round where nobody answered, and a page that the browser brought back asks', async () => {
		const page = someone()
		const { last, log, person, clock, turn } = page
		last().hello()
		person.whose = null
		turn({}, true)
		await clock.pass(0)
		person.whose = 'another'
		last().events.message(LIVE_PONG)
		await clock.pass(POLL_MS)
		expect(log).toEqual(['who', 'read again', 'who', 'wipe', 'read'])
	})
})

test('a request that never ends holds up neither what else is due nor the person who comes back', async () => {
	const { client, clock, turn, seen } = world({ live: 'poll', queries: {} })
	const read: string[][] = []
	seen.due = (due) => {
		const keys = ['slow', 'list'].filter(due)
		read.push(keys)
		for (const key of keys) if (key === 'list') client.reading(key).live?.().answered({})
		seen.unanswered = true
	}
	client.reading('slow').live?.()
	await clock.pass(2 * POLL_MS)
	turn({ visible: false })
	turn({ visible: true })
	expect(read).toEqual([['list'], ['list'], ['list']])
})

test('a page that cannot ask for each key is read again when the person comes back, also while it still reads', async () => {
	const { clock, turn, seen } = world({ live: 'poll' })
	seen.unanswered = true
	await clock.pass(2 * POLL_MS)
	expect(seen.reads).toBe(1)
	turn({ visible: false })
	turn({ visible: true })
	expect([seen.reads, seen.again]).toEqual([2, 1])
})

test('what ended while the page slept goes though there is no network, and once however much ended', async () => {
	const { client, clock, turn, seen, last } = world()
	last().hello()
	const grant = keys.sign({ principal: 'ann', external: false, startedAt: clock.time, until: clock.time + 60_000, topics: keys.topics(['a']) })
	for (const key of ['one', 'two', 'three']) client.reading(key).live?.().answered({ live: { grant, for: 60_000, ends: true } })
	turn({ online: false })
	clock.slept = 70_000
	await clock.pass(POLL_MS)
	expect(seen.wipes).toBe(1)
})

test('what the hub counted to its end is read again', async () => {
	const { client, clock, seen, last } = world()
	const keysRead: string[] = []
	seen.due = (due) => due('list') && keysRead.push('list')
	last().hello()
	const topics = keys.topics(['a'])
	const grant = keys.sign({ principal: 'ann', external: false, startedAt: clock.time, until: clock.time + 300_000, topics })
	client.reading('list').live?.().answered({ live: { grant, for: 300_000 } })
	await clock.pass(2_000)
	last().say({ type: 'expired', topics })
	await clock.pass(100)
	expect(keysRead).toEqual(['list'])
})

test('a round that ends after a later one does not make what the page shows older', async () => {
	const { client, clock, last, turn } = world({
		queries: {
			async refresh(_again, due) {
				due('list')
				await answers.shift()
				return true
			},
		},
	})
	const slow = Promise.withResolvers<void>()
	const answers = [slow.promise]
	last().hello()
	await clock.pass(POLL_MS + 5_000)
	turn({ visible: false })
	turn({ visible: true })
	await clock.pass(1_000)
	const { syncedAt } = client.status
	expect(syncedAt).toBe(clock.date(clock.time - 1_000))
	slow.resolve()
	await clock.pass(0)
	expect(client.status.syncedAt).toBe(syncedAt)
	// Set back once more, it says the same of the next round.
	clock.back = 700_000
	await clock.pass(POLL_MS)
	expect(client.status.syncedAt).toBe(clock.date(clock.time - 6_000))
})

test('time passes as the clock says, also while the computer sleeps, and goes on where the clock is set back', () => {
	let [date, ran] = [1_000_000, 0]
	const clock = steadyClock(() => date, () => ran)
	const steps: [date: number, ran: number][] = [[5_000, 5_000], [3_600_000, 10], [-3_600_000 + 2_000, 2_000], [1_000, 1_000]]
	const times = steps.map(([dates, runs]) => {
		date += dates
		ran += runs
		return clock.now() - 1_000_000
	})
	expect(times).toEqual([5_000, 3_605_000, 3_607_000, 3_608_000])
	expect(clock.date(clock.now())).toBe(date)
})

test('a page that asks by the clock leaves a request alone that is under way', async () => {
	const { client, clock, seen } = world({ live: 'poll' })
	const asked: boolean[] = []
	seen.due = (due) => asked.push(due('list'))
	const sent = client.reading('list').live?.()
	expect(sent?.connection).toBe(null)
	sent?.answered({})
	await clock.pass(POLL_MS - 100)
	const more = client.reading('list', true).live?.()
	await clock.pass(200)
	more?.answered({})
	await clock.pass(POLL_MS)
	expect(asked).toEqual([false, true])
})

test('what the page asks for before its config is here changes nothing of what it is then, nor does it outlive a stop', async () => {
	const { client, clock, page, start, sides, seen } = world({ waits: true })
	Object.assign(page, { online: false, visible: false })
	client.expect(start.ports)
	Object.assign(page, { online: true, visible: true })
	start.now()
	sides[0]?.hello()
	await clock.pass(POLL_MS)
	expect([client.status.state, seen.reads]).toEqual(['live', 1])
	const other = world({ waits: true })
	other.client.expect(other.start.ports)
	const grant = keys.sign({ principal: 'ann', external: false, startedAt: clock.time, until: clock.time + 100, topics: keys.topics(['a']) })
	other.client.reading('list').live?.().answered({ live: { grant, for: 100, ends: true } })
	other.client.stop()
	await other.clock.pass(1_000)
	expect([other.clock.waiting, other.seen.wipes, other.client.reading('list')]).toEqual([0, 0, {}])
})

test('stopped, it leaves nothing behind: no timer, no socket, no answer to a late frame', async () => {
	const { last, clock, stop, client, renewals, sides } = world()
	last().hello()
	stop()
	expect([last().dropped, client.status.state, clock.waiting]).toEqual([true, 'off', 0])
	last().say({ type: 'renew' })
	last().events.close(1006)
	await clock.pass(120_000)
	expect([renewals.length, sides.length, clock.waiting]).toEqual([0, 1, 0])
})

test('a page whose mount says nothing of it starts nothing', () => {
	const client = new LiveClient({ refresh: async () => true, wipe() {} })
	const refuse = (): never => {
		throw new Error('nothing to ask')
	}
	const stop = client.start({ live: undefined, release: 'v1' }, {
		clock: { now: refuse, after: refuse },
		random: refuse,
		page: { online: refuse, visible: refuse, listen: refuse },
		connect: refuse,
		fetch: refuse,
	})
	expect(client.status.state).toBe('off')
	stop()
})
