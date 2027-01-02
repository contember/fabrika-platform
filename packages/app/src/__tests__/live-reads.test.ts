// What a page shows and what it is told of it (ADR-0106): over the real hub and grants, with a clock, a network and a
// server of the test's own. The random worlds ask one thing: once everything arrived, whatever the page shows and does
// not read by the clock is what the server has. FABRIKA_TEST_SEED sets the first world, LIVE_WORLDS how many there are.

import { afterAll, describe, expect, mock, spyOn, test } from 'bun:test'
import { firstSeed, randomOf } from '../../../db/src/__tests__/fixtures/live-writes'
import { LiveClient, type LiveSocketEvents, POLL_MS } from '../client/live'
import { type LiveCall, LiveReads, READ_MS } from '../client/live-reads'
import { LiveKeys } from '../live/grant'
import { type HubSocket, type LiveConnection, LiveHub } from '../live/hub'
import { MemoryChangeLog } from '../live/log'
import { type ClientFrame, LIVE_LIMITS, LIVE_NO_CONNECTION, type LiveTicket, parseClientFrame } from '../live/protocol'

const answered = async (): Promise<void> => {
	for (let turn = 0; turn < 12; turn++) await Promise.resolve()
}

class Clock {
	time = 1_800_000_000_000
	readonly #timers = new Set<{ readonly at: number; readonly run: () => void }>()

	after = (ms: number, run: () => void): () => void => {
		const timer = { at: this.time + Math.max(0, ms), run }
		this.#timers.add(timer)
		return () => this.#timers.delete(timer)
	}

	async pass(ms: number): Promise<void> {
		const end = this.time + ms
		for (;;) {
			await answered()
			let next: { readonly at: number; readonly run: () => void } | null = null
			for (const timer of this.#timers) if (timer.at <= end && (next === null || timer.at < next.at)) next = timer
			if (next === null) break
			this.#timers.delete(next)
			this.time = Math.max(this.time, next.at)
			next.run()
		}
		this.time = end
	}
}

interface Link {
	connection: LiveConnection | null
	open: boolean
	readonly events: LiveSocketEvents
	readonly socket: HubSocket
}

interface Reading {
	readonly key: string
	readonly at: number
}

const keys = new LiveKeys([Buffer.alloc(32, 5)], '')

/** What a key reads: its topics, and what else its answer says. */
interface Query {
	readonly topics: readonly string[]
	readonly says?: LiveTicket
	/** When the person's access to what it reads ends, by the server's clock. */
	readonly ends?: number
	/** The answer says nothing of its freshness. */
	readonly silent?: boolean
}

class World {
	readonly clock = new Clock()
	readonly versions = new Map<string, number>()
	readonly queries = new Map<string, Query>()
	/** What the page shows: the version of each topic of the key when it was read. */
	readonly shown = new Map<string, readonly number[]>()
	readonly readings: Reading[] = []
	readonly dropped: string[] = []
	readonly client: LiveClient
	wipes = 0
	external = false
	/** The proxy admits the person. */
	admitted = true
	/** Requests get no answer. */
	down = false
	hubDown = false
	/** How long a message takes: to the server or to the page, of a request or of the connection. */
	delay: () => number = () => 10
	/** What a query takes the server on top of that. */
	works = 0
	/** What the hub told the page, by type. */
	readonly frames: string[] = []
	/** When the queries were read whose grants the page showed the hub. */
	readonly granted: number[] = []
	/** What each request said of the page's connection. */
	readonly named: (string | null)[] = []
	/** When the page heard the hub last. */
	heardAt = 0
	readonly #page = { online: true, visible: true, changed: (_restored: boolean): void => {} }
	readonly #shows = new Map<string, number>()
	#sequence = 0
	#links: Link[] = []
	#hub: LiveHub
	#log: MemoryChangeLog
	#changes = 0

	constructor(random: () => number = () => 0.5, ahead = 0) {
		const { clock } = this
		// The hub asks for a renewal at a time of its choice.
		spyOn(Math, 'random').mockImplementation(random)
		this.#log = new MemoryChangeLog(clock.time - LIVE_LIMITS.changesMs)
		this.#hub = this.#newHub()
		this.client = new LiveClient({
			refresh: async (_again, due) => {
				const reads = [...this.#shows.keys()].filter((key) => due(key)).map((key) => this.read(key))
				return (await Promise.all(reads)).every((whole) => whole)
			},
			wipe: () => {
				this.wipes++
				this.#reset([...this.#shows.keys()])
			},
			drop: (key) => {
				this.dropped.push(key)
				this.#reset([key])
			},
		})
		this.client.start({ live: 'socket', release: 'v1' }, {
			clock: { now: () => clock.time + ahead, after: clock.after },
			random,
			page: {
				online: () => this.#page.online,
				visible: () => this.#page.visible,
				listen: (changed) => {
					this.#page.changed = changed
					return () => {}
				},
			},
			connect: (_path, events) => this.#connect(events),
			fetch: async (_input, init) => {
				const { connection }: { connection?: unknown } = JSON.parse(String(init?.body))
				const link = this.#links.find((one) => one.connection?.id === connection)
				await this.#travel()
				if (this.down) throw new TypeError('no answer')
				if (!this.admitted) return new Response(null, { status: 401 })
				const renewed = link !== undefined && this.#hub.renew(String(connection), this.#caller())
				await this.#travel()
				return new Response(null, { status: renewed ? 200 : 404 })
			},
		})
	}

	#caller() {
		return { principal: 'ann', external: this.external, askedAt: this.clock.time, validUntil: this.clock.time + 3_600_000 }
	}

	#newHub(): LiveHub {
		const hub: LiveHub = new LiveHub({
			sockets: () => this.#links.filter(({ open, connection }) => open && connection !== null).map(({ socket }) => socket),
			socket: (id) => this.#links.find(({ open, connection }) => open && connection?.id === id)?.socket ?? null,
			log: this.#log,
			wake: (at) => void this.clock.after(at - this.clock.time, () => hub === this.#hub ? hub.tick() : undefined),
			keys,
			now: () => this.clock.time,
			release: 'v1',
			rules: () => null,
		})
		return hub
	}

	#travel(): Promise<void> {
		return this.#takes(this.delay())
	}

	#takes(ms: number): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>()
		this.clock.after(ms, resolve)
		return promise
	}

	/** Runs things in the order they were given, each after its own time on the way. */
	#lane(): (run: () => void) => void {
		let last = 0
		return (run) => {
			last = Math.max(last, this.clock.time + this.delay())
			this.clock.after(last - this.clock.time, run)
		}
	}

	#connect(events: LiveSocketEvents) {
		const [toPage, toHub] = [this.#lane(), this.#lane()]
		const link: Link = {
			connection: null,
			open: true,
			events,
			socket: {
				get open() {
					return link.open
				},
				connection: () => {
					if (link.connection === null) throw new Error('not accepted yet')
					return link.connection
				},
				heardAt: () => null,
				keep: (connection) => {
					link.connection = connection
				},
				send: (text) => {
					const { type }: { type?: unknown } = JSON.parse(text)
					this.frames.push(String(type))
					toPage(() => {
						this.heardAt = this.clock.time
						events.message(text)
					})
				},
				close: (code) => {
					link.open = false
					toPage(() => events.close(code))
				},
			},
		}
		this.#links.push(link)
		toHub(() => {
			if (!link.open) return
			if (!this.admitted || this.down || this.hubDown) {
				link.open = false
				toPage(() => events.close(1006))
				return
			}
			events.open()
			this.#hub.open(this.#caller(), '1', (connection) => {
				link.connection = connection
				return link.socket
			})
		})
		return {
			send: (text: string) =>
				toHub(() => {
					if (!link.open || link.connection === null) return
					const frame = parseClientFrame(text)
					if (frame.kind === 'frame' && frame.frame.type === 'sub') {
						this.granted.push(...frame.frame.grants.map((grant) => keys.read(grant)?.startedAt ?? 0))
					}
					if (text === 'ping') toPage(() => events.message('pong'))
					else this.#hub.message(link.socket, text)
				}),
			close: () => {
				link.open = false
			},
		}
	}

	#reset(all: readonly string[]): void {
		for (const key of all) {
			this.shown.delete(key)
			void this.read(key)
		}
	}

	/** The page shows `key` from now on. */
	show(key: string, query: Query): void {
		this.queries.set(key, query)
		this.#shows.set(key, 0)
		void this.read(key)
	}

	hide(key: string): void {
		this.#shows.delete(key)
		this.shown.delete(key)
	}

	/** One request under a key, as a store sends it: only the answer of its last one is shown. */
	async read(key: string, more?: LiveCall): Promise<boolean> {
		const query = this.queries.get(key)
		if (query === undefined) throw new Error(`${key} reads nothing`)
		const sequence = ++this.#sequence
		this.#shows.set(key, sequence)
		this.readings.push({ key, at: this.clock.time })
		const live = more ?? this.client.reading(key).live
		const sent = live?.()
		this.named.push(sent?.connection ?? null)
		await this.#travel()
		const startedAt = this.clock.time
		const values = query.topics.map((topic) => this.versions.get(topic) ?? 0)
		const refused = this.down
		if (this.works > 0) await this.#takes(this.works)
		await this.#travel()
		if (refused || this.down) {
			sent?.answered(null)
			return false
		}
		const now = this.clock.time
		const until = Math.min(startedAt + LIVE_LIMITS.grantMs, query.ends ?? Number.POSITIVE_INFINITY)
		const grant = keys.sign({ principal: 'ann', external: this.external, startedAt, until, topics: keys.topics(query.topics) })
		const ticket: LiveTicket = { grant, for: until - startedAt, ...(query.ends === undefined ? {} : { ends: true }), ...query.says }
		const says = query.silent === true || (sent?.connection ?? null) === null || until <= now ? {} : { live: ticket }
		sent?.answered(says)
		if (this.#shows.get(key) !== sequence) return false
		this.shown.set(key, values)
		return true
	}

	/** Commits a change of `topics` and tells the hub a moment later. */
	commit(topics: readonly string[], origin: string | null = null): void {
		for (const topic of topics) this.versions.set(topic, (this.versions.get(topic) ?? 0) + 1)
		const at = this.clock.time
		const id = `${++this.#changes}`
		this.clock.after(this.delay(), () => this.#hub.publish({ ids: [id], topics: keys.published(topics), at, origin }))
	}

	/** The page's own write, and what the store reads after it. */
	async write(topics: readonly string[], after: readonly string[] = []): Promise<void> {
		const sent = this.client.writing().live?.()
		await this.#travel()
		if (this.down) {
			await this.#travel()
			sent?.answered(null)
			return
		}
		const connection = sent?.connection ?? null
		this.commit(topics, connection === LIVE_NO_CONNECTION ? null : connection)
		const lost = this.delay() > 1_500
		await this.#travel()
		sent?.answered(lost ? null : {})
		if (!lost) await Promise.all(after.map((key) => this.read(key)))
	}

	/** The connection breaks, without a word to the hub. */
	cut(): void {
		for (const link of this.#links) {
			if (link.open) link.events.close(1006)
			link.open = false
		}
	}

	/** Another hub takes over, which knows nothing. */
	replaceHub(): void {
		this.cut()
		this.#log = new MemoryChangeLog(this.clock.time)
		this.#hub = this.#newHub()
	}

	/** The application takes the person's access away. */
	remove(): void {
		this.#hub.remove([{ principal: 'ann' }], this.clock.time)
	}

	turn(change: { readonly online?: boolean; readonly visible?: boolean }): void {
		Object.assign(this.#page, change)
		this.#page.changed(false)
	}

	/** The keys that show something else than the server has. */
	behind(): readonly string[] {
		return [...this.shown].filter(([key, values]) =>
			this.queries.get(key)?.topics.some((topic, index) => (this.versions.get(topic) ?? 0) !== values[index]) === true
		).map(([key]) => key)
	}

	/** How often `key` was read since `at`. */
	reads(key: string, at = 0): number {
		return this.readings.filter((reading) => reading.key === key && reading.at >= at).length
	}
}

afterAll(() => mock.restore())

const letters: Query = { topics: ['letters@*'] }

/** A page that is connected and shows its letters. */
async function connected(): Promise<World> {
	const world = new World()
	await world.clock.pass(100)
	world.show('letters', letters)
	await world.clock.pass(500)
	expect(world.client.status.state).toBe('live')
	return world
}

describe('what the page shows', () => {
	test('is read again when it changes, and not by the clock', async () => {
		const world = await connected()
		await world.clock.pass(4 * POLL_MS)
		expect(world.reads('letters')).toBe(1)
		world.commit(['letters@*'])
		await world.clock.pass(200)
		expect([world.behind(), world.reads('letters')]).toEqual([[], 2])
		world.commit(['rooms@*'])
		await world.clock.pass(4 * POLL_MS)
		expect(world.reads('letters')).toBe(2)
	})

	test('is as old as the hub was heard last, though nothing was read', async () => {
		const world = await connected()
		const before = world.clock.time
		// Just after a round, and the hub speaks every 20 s or so.
		await world.clock.pass(3 * POLL_MS - 590)
		const { syncedAt } = world.client.status
		expect(syncedAt).toBeGreaterThan(before)
		expect(syncedAt).toBe(world.heardAt)
		expect(syncedAt).toBeLessThan(world.clock.time - 100)
	})

	test('is not as new as the clock while a request for it is under way', async () => {
		const world = await connected()
		await world.clock.pass(POLL_MS)
		const { syncedAt } = world.client.status
		world.delay = () => 20_000
		void world.read('letters')
		await world.clock.pass(POLL_MS + 1_000)
		expect(world.client.status.syncedAt).toBe(syncedAt)
	})

	test('is asked for without a word of the connection where the hub cannot be reached', async () => {
		const world = await connected()
		expect(world.named).toEqual([expect.stringMatching(/^[A-Za-z0-9_-]{22}$/)])
		world.hubDown = true
		world.cut()
		await world.clock.pass(90_000)
		expect(world.client.status.state).toBe('polling')
		expect(world.named.at(-1)).toBeNull()
		world.hubDown = false
		await world.clock.pass(90_000)
		const since = world.clock.time
		await world.clock.pass(4 * POLL_MS)
		expect(world.reads('letters', since)).toBe(0)
	})

	test('is granted anew before a grant ends', async () => {
		const world = await connected()
		// The first one is just over, and the next round of the clock is not there yet.
		await world.clock.pass(LIVE_LIMITS.grantMs + 1_000)
		expect(world.reads('letters')).toBe(2)
		world.commit(['letters@*'])
		await world.clock.pass(200)
		expect(world.behind()).toEqual([])
	})

	test('is read at once by a page that slept: nobody knows what it did not hear', async () => {
		const world = await connected()
		world.turn({ visible: false })
		world.clock.time += 120_000
		const since = world.clock.time
		world.turn({ visible: true })
		await world.clock.pass(100)
		expect(world.reads('letters', since)).toBe(1)
	})

	test('is read by the clock where its answer says so, or says nothing, or was read before the page knew how', async () => {
		const world = new World()
		world.show('all', { topics: ['letters@*'], says: { poll: true } })
		world.show('old', { topics: ['letters@*'], silent: true })
		await world.clock.pass(500)
		const since = world.clock.time
		await world.clock.pass(2 * POLL_MS)
		expect([world.reads('all', since), world.reads('old', since)]).toEqual([2, 2])
	})

	test('goes on being read by the clock while there is no connection, and no longer once there is', async () => {
		const world = await connected()
		world.down = true
		world.cut()
		await world.clock.pass(60_000)
		world.down = false
		await world.clock.pass(90_000)
		expect(world.client.status.state).toBe('live')
		const since = world.clock.time
		await world.clock.pass(4 * POLL_MS)
		expect([world.behind(), world.reads('letters', since)]).toEqual([[], 0])
	})

	test('that changes all the time is read once a second', async () => {
		const world = await connected()
		const since = world.clock.time
		for (let index = 0; index < 100; index++) {
			world.commit(['letters@*'])
			await world.clock.pass(100)
		}
		await world.clock.pass(1_200)
		expect(world.reads('letters', since)).toBeLessThanOrEqual(11)
		expect(world.behind()).toEqual([])
	})

	test('waits while nobody looks at the page, and is read when they come back', async () => {
		const world = await connected()
		world.turn({ visible: false })
		const since = world.clock.time
		world.commit(['letters@*'])
		await world.clock.pass(60_000)
		expect(world.reads('letters', since)).toBe(0)
		world.turn({ visible: true })
		await world.clock.pass(200)
		expect([world.reads('letters', since), world.behind()]).toEqual([1, []])
	})

	test('and shows no more holds no topic: the hub tells nothing of it', async () => {
		const world = await connected()
		world.show('rooms', { topics: ['rooms@*'] })
		await world.clock.pass(500)
		world.hide('rooms')
		await world.clock.pass(POLL_MS + 1_000)
		const before = world.frames.filter((type) => type === 'changed').length
		world.commit(['rooms@*'])
		await world.clock.pass(1_000)
		expect(world.frames.filter((type) => type === 'changed').length).toBe(before)
	})

	test('is read twice at most for one change, however many keys show it', async () => {
		const world = await connected()
		for (let index = 0; index < 5; index++) world.show(`letters ${index}`, letters)
		await world.clock.pass(6_000)
		const since = world.clock.time
		world.commit(['letters@*'])
		await world.clock.pass(3_000)
		expect(world.readings.filter(({ at }) => at >= since)).toHaveLength(6)
	})
})

describe("the page's own write", () => {
	test('is not read once more than the store reads it', async () => {
		const world = await connected()
		await world.clock.pass(6_000)
		const since = world.clock.time
		void world.write(['letters@*'], ['letters'])
		await world.clock.pass(3_000)
		expect([world.reads('letters', since), world.behind()]).toEqual([1, []])
	})

	test('brings what it changed elsewhere on the page', async () => {
		const world = await connected()
		world.show('count', letters)
		await world.clock.pass(6_000)
		const since = world.clock.time
		void world.write(['letters@*'], ['letters'])
		await world.clock.pass(3_000)
		expect([world.reads('letters', since), world.reads('count', since), world.behind()]).toEqual([1, 1, []])
	})

	test('of somebody else at the same time is read', async () => {
		const world = await connected()
		await world.clock.pass(6_000)
		void world.write(['letters@*'], ['letters'])
		await world.clock.pass(35)
		world.commit(['letters@*'])
		await world.clock.pass(3_000)
		expect(world.behind()).toEqual([])
	})
})

describe('the end of an access', () => {
	test('that ends by itself takes away what was read with it, within a second and without a request', async () => {
		const world = await connected()
		world.show('guest', { topics: ['notes@*'], ends: world.clock.time + 20_000 })
		await world.clock.pass(19_000)
		expect([world.shown.has('guest'), world.dropped]).toEqual([true, []])
		world.down = true
		await world.clock.pass(2_000)
		expect([world.shown.has('guest'), world.dropped, world.shown.has('letters')]).toEqual([false, ['guest'], true])
	})

	test('also where the page was put to sleep: what is over goes before anything else when it wakes', async () => {
		const world = await connected()
		world.show('guest', { topics: ['notes@*'], ends: world.clock.time + 20_000 })
		await world.clock.pass(1_000)
		world.turn({ visible: false })
		// Its timers stood still.
		world.clock.time += 60_000
		world.turn({ visible: true })
		expect(world.dropped).toEqual(['guest'])
	})

	test('drops everything once, and what a request brings from before is told of no more', async () => {
		const world = await connected()
		world.delay = () => 300
		void world.read('letters')
		await world.clock.pass(400)
		world.delay = () => 10
		// What was granted before would still be there when the hub says hello.
		world.works = 20_000
		world.remove()
		const since = world.clock.time
		await world.clock.pass(100)
		expect(world.wipes).toBe(1)
		// The first answer is of a read that began too soon after the end for the hub, so a second one follows.
		await world.clock.pass(60_000)
		world.works = 0
		expect(world.client.status.state).toBe('live')
		expect(world.granted.slice(1).every((at) => at >= since)).toBe(true)
		world.commit(['letters@*'])
		await world.clock.pass(500)
		expect(world.behind()).toEqual([])
	})
})

/** After a round of the clock, and long enough that the page comes back 1.5 s after its connection broke. */
const BETWEEN_ROUNDS_MS = 3 * POLL_MS + 1_000

describe('a page that comes back', () => {
	test('hears what changed meanwhile, and reads nothing else', async () => {
		const world = await connected()
		world.show('rooms', { topics: ['rooms@*'] })
		await world.clock.pass(BETWEEN_ROUNDS_MS)
		world.cut()
		world.commit(['letters@*'])
		const since = world.clock.time
		const { syncedAt } = world.client.status
		while (world.client.status.state !== 'live' || world.heardAt < since) await world.clock.pass(10)
		await world.clock.pass(20)
		// The hub was not shown a grant yet, so its word says nothing of what the page shows.
		expect(world.client.status.syncedAt).toBe(syncedAt)
		await world.clock.pass(6_000)
		expect([world.behind(), world.reads('letters', since), world.reads('rooms', since)]).toEqual([[], 1, 0])
	})

	test('to a hub that knows nothing reads once more, when that takes a grant again', async () => {
		const world = await connected()
		await world.clock.pass(BETWEEN_ROUNDS_MS)
		const since = world.clock.time
		world.replaceHub()
		world.commit(['letters@*'])
		await world.clock.pass(10_000)
		expect([world.behind(), world.reads('letters', since)]).toEqual([[], 1])
		world.commit(['letters@*'])
		await world.clock.pass(300)
		expect(world.behind()).toEqual([])
	})

	test('of an external person reads everything anew, and brings no grant from before', async () => {
		const world = new World()
		world.external = true
		await world.clock.pass(100)
		world.show('letters', letters)
		world.show('rooms', { topics: ['rooms@*'] })
		await world.clock.pass(BETWEEN_ROUNDS_MS)
		const since = world.clock.time
		world.cut()
		// Slow enough that the old grants would be shown before anything is answered.
		world.delay = () => 200
		await world.clock.pass(6_000)
		// Nothing changed, and the hub does not say so either: that is not theirs to know.
		expect([world.reads('letters', since), world.reads('rooms', since)]).toEqual([1, 1])
		expect(world.granted.filter((at) => at < since)).toHaveLength(2)
		expect(world.granted.filter((at) => at >= since)).toHaveLength(2)
	})
})

/** The reads of a page alone: `ask` sends a request, and `answer` is what comes back for `topics`. */
function alone(drops: (keys: readonly string[]) => void = () => {}) {
	const clock = Object.assign(new Clock(), { behind: 0 })
	let waiting = 0
	const [frames, read, dropped]: [ClientFrame[], string[], string[]] = [[], [], []]
	const reads = new LiveReads({
		clock: {
			now: () => clock.time - clock.behind,
			after(ms, run) {
				waiting++
				let over = false
				const end = (): void => {
					if (!over) waiting--
					over = true
				}
				const cancel = clock.after(ms, () => {
					end()
					run()
				})
				return () => {
					end()
					cancel()
				}
			},
		},
		random: () => 0,
		hears: () => true,
		asks: () => true,
		send: (frame) => frames.push(frame),
		read: (keys) => read.push(...keys),
		another() {
			reads.clear()
			dropped.push('all')
		},
		drop(keys) {
			dropped.push(...keys)
			drops(keys)
		},
	})
	reads.connected('me')
	const names = keys.topics(['a', 'b', 'c'])
	const [a = '', b = '', c = ''] = names
	return {
		clock,
		timers: () => waiting,
		reads,
		frames,
		read,
		dropped,
		topics: { a, b, c },
		answer: (topics: readonly string[], says: LiveTicket = {}, principal = 'ann'): { readonly live: LiveTicket } => ({
			live: {
				grant: keys.sign({ principal, external: false, startedAt: clock.time, until: clock.time + LIVE_LIMITS.grantMs, topics: [...topics] }),
				for: LIVE_LIMITS.grantMs,
				...says,
			},
		}),
	}
}

describe('a list of several pages', () => {
	test('hears of each of them, and of the next one it adds', async () => {
		const { reads, answer, topics: { a, b, c }, clock, read } = alone()
		const list = reads.reading('list', false)
		list().answered(answer([a]))
		list().answered(answer([b]))
		reads.reading('list', true)().answered(answer([c]))
		expect(reads.state('list')).toBe('told')
		for (const topic of [a, b, c]) {
			await clock.pass(1_000)
			reads.changed([topic])
			await clock.pass(0)
			expect(read.splice(0)).toEqual(['list'])
			const again = reads.reading('list', false)
			for (const each of [[a], [b], [c]]) again().answered(answer(each))
		}
	})

	test('that gets its next page while all of it is read again is read once more: a store keeps the last answer only', async () => {
		const { reads, answer, topics: { a, b }, clock, read } = alone()
		reads.reading('list', false)().answered(answer([a]))
		await clock.pass(1_000)
		const whole = reads.reading('list', false)()
		reads.reading('list', true)().answered(answer([b]))
		whole.answered(answer([a]))
		await clock.pass(0)
		expect(read).toEqual(['list'])
	})

	test('that adds a page while only the first of all its pages is here again is read once more, and keeps the end it had', async () => {
		const { reads, answer, topics: { a, b }, clock, read, dropped } = alone()
		const list = reads.reading('list', false)
		for (const topic of [a, b]) list().answered(answer([topic], { for: 20_000, ends: true }))
		await clock.pass(1_000)
		const again = reads.reading('list', false)
		again().answered(answer([a]))
		const second = again()
		const more = reads.reading('list', true)()
		// The store shows the rows of before and the new page: of the second page it has nothing new.
		more.answered(answer([a]))
		second.answered(answer([b]))
		expect(reads.state('list')).toBe('due')
		await clock.pass(1_000)
		expect(read).toEqual(['list'])
		await clock.pass(18_000)
		expect(dropped).toEqual(['list'])
	})

	test('whose second page got no answer goes on showing what it did, until that ends', async () => {
		const { reads, answer, topics: { a, b }, clock, dropped } = alone()
		reads.reading('list', false)().answered(answer([a], { for: 20_000, ends: true }))
		const again = reads.reading('list', false)
		again().answered(answer([a]))
		again().answered(null)
		expect(reads.state('list')).toBe('due')
		await clock.pass(20_000)
		expect(dropped).toEqual(['list'])
		reads.reading('other', false)().answered(answer([b]))
		expect(reads.state('other')).toBe('told')
	})

	test('that is read again in part goes on showing what it did, until that ends', async () => {
		const { reads, answer, topics: { a }, clock, dropped } = alone()
		reads.reading('list', false)().answered(answer([a], { for: 20_000, ends: true }))
		const again = reads.reading('list', false)
		again().answered(answer([a]))
		again()
		await clock.pass(19_999)
		expect(dropped).toEqual([])
		await clock.pass(1)
		expect(dropped).toEqual(['list'])
	})

	test('that was read again in full is over when the new answers say, also while it adds its next page', async () => {
		const { reads, answer, topics: { a, b }, clock, dropped } = alone()
		reads.reading('list', false)().answered(answer([a], { for: 20_000, ends: true }))
		const again = reads.reading('list', false)
		for (const topic of [a, b]) again().answered(answer([topic]))
		reads.reading('list', true)()
		await clock.pass(30_000)
		expect(dropped).toEqual([])
	})

	test('that adds a page long after it was read is left to that request when something changes', async () => {
		const { reads, answer, topics: { a, b }, clock, read } = alone()
		reads.reading('list', false)().answered(answer([a]))
		await clock.pass(63_000)
		const more = reads.reading('list', true)()
		reads.changed([a])
		await clock.pass(500)
		expect([read, reads.state('list')]).toEqual([[], 'under way'])
		more.answered(answer([b]))
		await clock.pass(500)
		expect(read).toEqual(['list'])
	})

	test('goes at its end though the clock was set back, whoever looks at the clock meanwhile', async () => {
		const { reads, answer, topics: { a, b }, clock, dropped } = alone()
		reads.reading('list', false)().answered(answer([a], { for: 20_000, ends: true }))
		clock.behind = 3_600_000
		await clock.pass(5_000)
		reads.over()
		reads.reading('other', false)().answered(answer([b]))
		await clock.pass(14_999)
		expect(dropped).toEqual([])
		await clock.pass(1)
		expect(dropped).toEqual(['list'])
	})

	test('whose grants the hub says are over is read again, though the page counts otherwise', async () => {
		const { reads, answer, topics: { a, b }, clock, read } = alone()
		reads.reading('list', false)().answered(answer([a]))
		reads.reading('other', false)().answered(answer([b]))
		await clock.pass(1_000)
		reads.expired([a])
		expect([reads.state('list'), reads.state('other')]).toEqual(['due', 'told'])
		await clock.pass(0)
		expect(read).toEqual(['list'])
	})

	test('leaves no timer behind, also where the store asks at once for what ended', async () => {
		const { reads, answer, topics: { a, b }, clock, timers } = alone((keys) => {
			for (const key of keys) reads.reading(key, false)()
		})
		reads.reading('list', false)().answered(answer([a], { for: 10_000, ends: true }))
		reads.reading('other', false)().answered(answer([b], { for: 20_000, ends: true }))
		await clock.pass(10_000)
		// One that ends sooner than what the page counts to.
		reads.reading('soon', false)().answered(answer([b], { for: 5_000, ends: true }))
		reads.stop()
		expect(timers()).toBe(0)
	})

	test('goes when the first of its pages is over', async () => {
		const { reads, answer, topics: { a }, clock, dropped } = alone()
		const list = reads.reading('list', false)
		list().answered(answer([a], { for: 10_000, ends: true }))
		list().answered(answer([a], { for: 20_000, ends: true }))
		await clock.pass(10_000)
		expect(dropped).toEqual(['list'])
	})
})

describe('a request', () => {
	test('that is under way when something changes is asked again, once it is answered', async () => {
		const { reads, answer, topics: { a }, clock, read } = alone()
		const first = reads.reading('letters', false)()
		await clock.pass(2_000)
		reads.changed([a])
		await clock.pass(2_000)
		expect([read, reads.state('letters')]).toEqual([[], 'under way'])
		first.answered(answer([a]))
		await clock.pass(0)
		expect(read).toEqual(['letters'])
	})

	test('is not doubled by a change while it is under way, and what it missed is not forgotten with another answer', async () => {
		const { reads, answer, topics: { a, b }, clock, read } = alone()
		reads.reading('letters', false)().answered(answer([a]))
		await clock.pass(2_000)
		const [letters, rooms] = [reads.reading('letters', false)(), reads.reading('rooms', false)()]
		await clock.pass(2_000)
		reads.changed([a, b])
		await clock.pass(2_000)
		expect(read).toEqual([])
		letters.answered(answer([a]))
		await clock.pass(0)
		expect(read.splice(0)).toEqual(['letters'])
		rooms.answered(answer([b]))
		await clock.pass(0)
		expect(read).toContain('rooms')
	})

	test('that never settles does not keep what it was for from being read', async () => {
		const { reads, answer, topics: { a }, clock } = alone()
		reads.reading('letters', false)().answered(answer([a]))
		reads.reading('letters', false)()
		expect(reads.state('letters')).toBe('under way')
		await clock.pass(READ_MS)
		expect(reads.state('letters')).toBe('due')
	})

	test('that was refused, or says nothing of its end, leaves what the page may go on showing to the end it had', async () => {
		for (const said of [{}, { live: { poll: true } }]) {
			const { reads, answer, topics: { a }, clock, dropped } = alone()
			reads.reading('letters', false)().answered(answer([a], { for: 20_000, ends: true }))
			for (let round = 0; round < 2; round++) reads.reading('letters', false)().answered(said)
			await clock.pass(19_999)
			expect(dropped).toEqual([])
			await clock.pass(1)
			expect(dropped).toEqual(['letters'])
		}
	})

	test('that is named and not sent yet, or sent where the timers are late, leaves the end that counted', async () => {
		const { reads, answer, topics: { a }, clock, dropped } = alone()
		reads.reading('letters', false)().answered(answer([a], { for: 20_000, ends: true }))
		reads.reading('letters', false)
		await clock.pass(20_000)
		expect(dropped).toEqual(['letters'])
		reads.reading('list', false)().answered(answer([a], { for: 20_000, ends: true }))
		const list = reads.reading('list', false)
		const first = list()
		clock.time += 20_000
		first.answered(answer([a]))
		list()
		expect(dropped).toEqual(['letters', 'list'])
	})

	test('of what the page asks for no more is over when it said, since the page may go on showing a copy, and no one else is told', async () => {
		const { reads, answer, topics: { a, b }, clock, dropped, read, frames } = alone()
		reads.reading('list 1', false)().answered(answer([a], { for: 20_000, ends: true }))
		reads.reading('list 2', false)().answered(answer([b]))
		await clock.pass(1_000)
		for (let round = 0; round < 3; round++) {
			reads.only(new Set(['list 3']), clock.time)
			await clock.pass(1_000)
		}
		reads.changed([a, b])
		expect(frames.at(-1)).toEqual({ type: 'unsub', topics: [a, b] })
		await clock.pass(15_999)
		expect(dropped).toEqual([])
		await clock.pass(1)
		expect([dropped, read]).toEqual([['list 1'], []])
	})

	test('that a later one overtook says nothing any more, neither of what it read nor of when that ends', async () => {
		const { reads, answer, topics: { a, b }, clock, read, dropped } = alone()
		const slow = reads.reading('letters', false)()
		reads.reading('letters', false)().answered(answer([a]))
		slow.answered(answer([b], { for: 1_000, ends: true }))
		await clock.pass(2_000)
		reads.changed([b])
		await clock.pass(2_000)
		expect([read, dropped, reads.state('letters')]).toEqual([[], [], 'told'])
	})

	test('that is answered to another person than the ones before drops everything, before the store shows it', async () => {
		const { reads, answer, topics: { a, b }, dropped } = alone()
		reads.reading('letters', false)().answered(answer([a]))
		const late = reads.reading('list', false)()
		// One that says nothing of a person changes nothing.
		reads.reading('other', false)().answered({ live: { poll: true } })
		expect(dropped).toEqual([])
		reads.reading('other', false)().answered(answer([b], {}, 'bob'))
		expect([dropped, reads.state('letters'), reads.state('other')]).toEqual([['all'], 'due', 'due'])
		reads.reading('other', false)().answered(answer([b], {}, 'bob'))
		// Sent by the person before, and shown by nobody.
		late.answered(answer([a]))
		expect([dropped, reads.state('other'), reads.state('list')]).toEqual([['all'], 'told', 'due'])
	})

	test('from before everything was dropped brings nothing back', async () => {
		const { reads, answer, topics: { a }, clock, frames } = alone()
		const before = reads.reading('letters', false)()
		reads.clear()
		reads.reading('letters', false)
		before.answered(answer([a]))
		await clock.pass(1_000)
		expect([frames, reads.state('letters')]).toEqual([[], 'due'])
	})

	test('that got no answer leaves its key to the clock, however much changes meanwhile', async () => {
		const { reads, answer, topics: { a }, clock, read } = alone()
		reads.reading('letters', false)().answered(answer([a]))
		await clock.pass(2_000)
		reads.changed([a], 'other')
		await clock.pass(200)
		expect(read.splice(0)).toEqual(['letters'])
		// A 429 or a 5xx: the server has too much to do.
		reads.reading('letters', false)().answered(null)
		for (let second = 0; second < 10; second++) {
			reads.changed([a], 'other')
			await clock.pass(1_000)
		}
		expect([read, reads.state('letters')]).toEqual([[], 'due'])
		// Once it is answered again, the changes have it read again.
		reads.reading('letters', false)().answered(answer([a]))
		await clock.pass(2_000)
		expect([read, reads.state('letters')]).toEqual([[], 'told'])
		reads.changed([a], 'other')
		await clock.pass(200)
		expect(read).toEqual(['letters'])
	})

	test("of the page's own that got no answer may be committed at any time, so its change is read", async () => {
		const { reads, answer, topics: { a }, clock, read } = alone()
		reads.writing()().answered({})
		reads.reading('letters', false)().answered(answer([a]))
		await clock.pass(1_000)
		reads.changed([a], 'me')
		await clock.pass(0)
		expect(read).toEqual([])
		reads.writing()().answered(null)
		reads.reading('letters', false)().answered(answer([a]))
		await clock.pass(1_000)
		reads.changed([a], 'me')
		await clock.pass(0)
		expect(read).toEqual(['letters'])
	})

	test("that began while a write of the page's own was under way may lack it", async () => {
		const { reads, answer, topics: { a }, clock, read } = alone()
		const write = reads.writing()()
		reads.reading('letters', false)().answered(answer([a]))
		write.answered({})
		await clock.pass(2_000)
		reads.changed([a], 'me')
		await clock.pass(0)
		expect(read).toEqual(['letters'])
	})

	test("of the page's own holds back what it changes, for a second at most", async () => {
		const { reads, answer, topics: { a }, clock, read } = alone()
		reads.reading('letters', false)().answered(answer([a]))
		await clock.pass(2_000)
		const write = reads.writing()()
		reads.changed([a], 'me')
		await clock.pass(900)
		expect(read).toEqual([])
		await clock.pass(100)
		expect(read.splice(0)).toEqual(['letters'])
		write.answered({})
	})
})

describe('the hub', () => {
	test('is shown many grants in few frames, and none twice', async () => {
		const { reads, answer, clock, frames } = alone()
		for (let index = 0; index < 250; index++) reads.reading(`${index}`, false)().answered(answer(keys.topics([`t${index}`])))
		await clock.pass(150)
		expect([frames.length, reads.complete]).toEqual([1, false])
		await clock.pass(1_000)
		expect(frames.map((frame) => frame.type === 'sub' ? frame.grants.length : 0)).toEqual([100, 100, 50])
		await clock.pass(10_000)
		expect(frames).toHaveLength(3)
		expect(reads.complete).toBe(true)
	})

	test('that is new holds nothing, so it is shown everything and given nothing back', async () => {
		const { reads, answer, topics: { a, b }, clock, frames } = alone()
		reads.reading('letters', false)().answered(answer([a]))
		reads.reading('rooms', false)().answered(answer([b]))
		await clock.pass(200)
		frames.splice(0)
		reads.connected('another')
		reads.reading('rooms', false)().answered(answer([a]))
		await clock.pass(1_000)
		expect(frames.map(({ type }) => type)).toEqual(['sub'])
	})

	test('goes on hearing for a key that is read while the page is asked what it shows', async () => {
		const { reads, answer, topics: { a, b }, clock } = alone()
		reads.reading('letters', false)().answered(answer([a]))
		await clock.pass(1_000)
		const since = clock.time
		reads.reading('rooms', false)().answered(answer([b]))
		reads.only(new Set(['letters']), since)
		expect(reads.state('rooms')).toBe('told')
		await clock.pass(1_000)
		reads.only(new Set(['letters']), clock.time)
		expect(reads.state('rooms')).toBe('due')
	})

	test('is shown no frame it would refuse, however long the grants are', async () => {
		const { reads, answer, clock, frames } = alone()
		for (let index = 0; index < 20; index++) {
			reads.reading(`${index}`, false)().answered(answer(keys.topics(Array.from({ length: 500 }, (_, topic) => `t${index}.${topic}`))))
		}
		await clock.pass(2_000)
		expect(frames.length).toBeGreaterThan(1)
		for (const frame of frames) expect(JSON.stringify(frame).length).toBeLessThanOrEqual(LIVE_LIMITS.frameBytes)
	})

	test('that takes a grant no more has its key read by the clock', async () => {
		const { reads, answer, topics: { a }, clock, frames } = alone()
		reads.reading('letters', false)().answered(answer([a]))
		await clock.pass(200)
		const [frame] = frames
		reads.refused(frame?.type === 'sub' ? frame.grants : [])
		expect(reads.state('letters')).toBe('due')
	})
})

test('in random worlds nothing the page shows stays behind', async () => {
	const first = firstSeed()
	const count = Number(process.env['LIVE_WORLDS'] ?? 1_000)
	for (let seed = first; seed < first + count; seed++) {
		const random = randomOf(seed)
		const pick = <T>(all: readonly T[]): T => {
			const one = all[Math.floor(random() * all.length)]
			if (one === undefined) throw new Error('nothing to pick from')
			return one
		}
		const world = new World(random, Math.round((random() - 0.5) * 7_200_000))
		world.external = random() < 0.2
		// Mostly quick, now and then slower than anything the page waits for.
		world.delay = () => random() < 0.9 ? random() * 60 : random() < 0.8 ? random() * 1_500 : 1_500 + random() * 3_000
		const topics = ['a', 'b', 'c', 'd']
		const story: string[] = []
		const note = (what: string): void => void story.push(`${world.clock.time - 1_800_000_000_000} ${what}`)
		for (let index = 0; index < 4; index++) {
			world.show(`k${index}`, { topics: topics.filter(() => random() < 0.5), ...(random() < 0.1 ? { silent: true } : {}) })
		}
		const kept = [...world.queries.keys()]
		const steps = 1 + Math.floor(random() * 25)
		for (let step = 0; step < steps; step++) {
			const chance = random()
			const what = topics.filter(() => random() < 0.4)
			if (chance < 0.35) {
				note(`somebody writes ${what}`)
				world.commit(what)
			} else if (chance < 0.55) {
				const after = kept.filter(() => random() < 0.4)
				note(`the page writes ${what}, then reads ${after}`)
				void world.write(what, after)
			} else if (chance < 0.7) {
				const key = pick(kept)
				// What a query reads may follow from what it finds, so its next answer may cover something else.
				const query = world.queries.get(key)
				if (random() < 0.4) world.queries.set(key, { ...query, topics: topics.filter(() => random() < 0.5) })
				note(`reads ${key}, which is now ${world.queries.get(key)?.topics}`)
				void world.read(key)
			} else if (chance < 0.76) {
				note('the connection breaks')
				world.cut()
			} else if (chance < 0.78) {
				note('another hub')
				world.replaceHub()
			} else if (chance < 0.8) {
				note('the access ends')
				world.remove()
			} else if (chance < 0.86) {
				const visible = random() < 0.5
				note(visible ? 'visible' : 'hidden')
				world.turn({ visible })
			} else if (chance < 0.89) {
				world.down = !world.down
				note(world.down ? 'the server is away' : 'the server is back')
			}
			await world.clock.pass(random() < 0.7 ? random() * 80 : random() * 4_000)
		}
		note('calm')
		world.down = false
		world.delay = () => 10
		world.turn({ visible: true })
		// Every message arrives, and a connection that was given up comes back; then one change more.
		await world.clock.pass(100_000)
		const early = world.behind()
		world.commit(topics)
		await world.clock.pass(2_500)
		const told = world.behind().filter((key) => world.queries.get(key)?.silent !== true)
		if (early.length > 0 || told.length > 0 || world.shown.size !== kept.length || world.client.status.state !== 'live') {
			throw new Error(
				`FABRIKA_TEST_SEED=${seed} LIVE_WORLDS=1: behind ${early} and ${told}, shows ${world.shown.size}, ${world.client.status.state}\n${
					story.join('\n')
				}`,
			)
		}
	}
	expect(count).toBeGreaterThan(0)
}, 60_000)

test('what a page needs no more goes back in frames that the hub takes', async () => {
	const { reads, answer, clock, frames } = alone()
	const many = keys.topics(Array.from({ length: 10 * 500 }, (_, index) => `letters@${index}`))
	for (let page = 0; page < 10; page++) reads.reading(`list ${page}`, false)().answered(answer(many.slice(page * 500, (page + 1) * 500)))
	await clock.pass(5_000)
	reads.clear()
	await clock.pass(5_000)
	const given = frames.flatMap((frame) => frame.type === 'unsub' ? frame.topics : [])
	expect([...given].sort()).toEqual([...many].sort())
	expect(Math.max(...frames.map((frame) => JSON.stringify(frame).length))).toBeLessThan(LIVE_LIMITS.frameBytes)
})

test('in random worlds nothing is shown longer than its person may see it, and nothing goes sooner', async () => {
	const first = firstSeed()
	for (let seed = first; seed < first + Number(process.env['LIVE_WORLDS'] ?? 1_000); seed++) {
		const random = randomOf(seed)
		const { reads, answer, topics: { a }, clock, dropped } = alone()
		const story: string[] = []
		const fails = (what: string) => new Error(`FABRIKA_TEST_SEED=${seed} LIVE_WORLDS=1: ${what} at ${clock.time}\n${story.join('\n')}`)
		// As a store keeps it: what it shows is over at `shown`, and an answer counts if it is of the last read. `heard` is the
		// first end that any answer named since it shows that: another store may show a list page by page.
		let [shown, last, heard] = [Number.POSITIVE_INFINITY, 0, Number.POSITIVE_INFINITY]
		const drops = () => {
			if (dropped.splice(0).length > 0) {
				if (Math.min(shown, heard) > clock.time) throw fails('went too soon')
				last++
				;[shown, heard] = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY]
			}
		}
		const check = () => {
			drops()
			if (shown <= clock.time) throw fails(`still shows what ended at ${shown}`)
		}
		const read = async (pages: number) => {
			const [mine, call] = [++last, reads.reading('list', false)]
			let own = Number.POSITIVE_INFINITY
			for (let page = 0; page < pages; page++) {
				const sent = call()
				// On a way that takes longer the page counts from a second after it asked, so it lets go sooner.
				const [took, chance] = [Math.ceil(random() * 1_000), random()]
				if (chance < 0.1) return void story.push(`${clock.time} page ${page} of ${mine} hangs`)
				await new Promise<void>((resolve) => void clock.after(took, resolve))
				drops()
				if (chance < 0.35) {
					story.push(`${clock.time} ${mine} is refused, or gets no answer`)
					return sent.answered(chance < 0.2 ? null : {})
				}
				const left = chance < 0.6 ? null : Math.ceil(random() * 8_000)
				story.push(`${clock.time} page ${page} of ${mine} ends in ${left}`)
				if (mine === last && left !== null) {
					own = Math.min(own, clock.time + left)
					heard = Math.min(heard, own)
				}
				sent.answered(answer([a], left === null ? {} : { for: left, ends: true }))
				if (mine !== last) return
				// With the last page the store shows the new answer, whose end counts from then.
				if (page === pages - 1) [shown, heard] = [own, Number.POSITIVE_INFINITY]
				check()
			}
		}
		for (let step = 0; step < 12; step++) {
			if (random() < 0.6) void read(1 + Math.floor(random() * 3))
			for (let ms = Math.ceil(random() * 4_000); ms > 0; ms -= 50) {
				await clock.pass(50)
				check()
			}
		}
	}
}, 60_000)
