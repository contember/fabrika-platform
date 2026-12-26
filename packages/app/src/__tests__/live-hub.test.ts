// The hub of live connections over sockets and a clock of the test's own (ADR-0105), on both change logs: what a page
// hears, what it never hears, and when its connection ends.

import { Database } from 'bun:sqlite'
import { describe, expect, spyOn, test } from 'bun:test'
import { type LiveGrant, LiveKeys } from '../live/grant'
import { type HubSocket, type LiveCaller, type LiveConnection, LiveHub } from '../live/hub'
import { type ChangeLog, MemoryChangeLog, SqlChangeLog } from '../live/log'
import { LIVE_CLOSE, LIVE_LIMITS, parseServerFrame, type ServerFrame } from '../live/protocol'

const T0 = 1_800_000_000_000
const MINUTE = 60_000
const keys = new LiveKeys([Buffer.alloc(32, 7)], 'sha256:c')

class Page implements HubSocket {
	closed: number | null = null
	readonly frames: ServerFrame[] = []

	constructor(private kept: LiveConnection, private readonly read: (text: string) => string) {}

	get id(): string {
		return this.kept.id
	}

	get open(): boolean {
		return this.closed === null
	}

	connection(): LiveConnection {
		return this.kept
	}

	heardAt(): number | null {
		return null
	}

	keep(connection: LiveConnection): void {
		// As an adapter keeps it: a copy that survives the hub.
		this.kept = structuredClone(connection)
	}

	send(text: string): void {
		const parsed = parseServerFrame(this.read(text))
		if (parsed.kind !== 'frame') throw new Error(`the hub sent ${text}`)
		this.frames.push(parsed.frame)
	}

	close(code: number): void {
		this.closed = code
	}

	/** The frames since the last look. */
	heard(): ServerFrame[] {
		return this.frames.splice(0)
	}
}

const logs: Record<string, (at: number) => ChangeLog> = {
	memory: (at) => new MemoryChangeLog(at),
	sqlite: (at) => {
		const db = new Database(':memory:')
		return new SqlChangeLog((sql, ...binds) => {
			const rows: unknown[] = db.query(sql).all(...binds)
			return rows.map((row) => ({ ...(typeof row === 'object' ? row : {}) }))
		}, at)
	},
}

test('a log of the release before `known_at` goes on, and takes what it knew as known when it was heard', () => {
	const db = new Database(':memory:')
	const run = (sql: string, ...binds: (string | number)[]) => {
		const rows: unknown[] = db.query(sql).all(...binds)
		return rows.map((row) => ({ ...(typeof row === 'object' ? row : {}) }))
	}
	const log = new SqlChangeLog(run, T0)
	log.append(['c1'], ['a'], T0, T0)
	run('ALTER TABLE live_changes DROP COLUMN known_at')
	const next = new SqlChangeLog(run, T0 + 1)
	expect(next.append(['c1'], ['a'], T0, T0 + 1)).toBeNull()
	next.append(['c2'], ['b'], T0 + 2, T0 + 3)
	expect(new SqlChangeLog(run, T0 + 4).since(T0)).toMatchObject([{ at: T0, knownAt: T0, topics: ['a'] }, {
		at: T0 + 3,
		knownAt: T0 + 2,
		topics: ['b'],
	}])
})

describe.each(Object.keys(logs))('the hub over the %s log', (kind) => {
	function setup() {
		let now = T0
		let onRead = () => {}
		let wakeAt = Number.POSITIVE_INFINITY
		// The hub has been up for a while: it knows of every change a grant made from now on may lack.
		let log = (logs[kind] ?? logs['memory']!)(now - MINUTE)
		const pages: Page[] = []
		const wire: string[] = []
		const open = () => pages.filter((page) => page.closed === null)
		const create = () =>
			new LiveHub({
				sockets: (principal) => open().filter((page) => principal === undefined || page.connection().principal === principal),
				socket: (id) => open().find((page) => page.id === id) ?? null,
				get log() {
					return log
				},
				wake: (at) => {
					wakeAt = Math.min(wakeAt, at)
				},
				keys: {
					read: (text) => {
						onRead()
						return keys.read(text)
					},
					hide: (text) => keys.hide(text),
					reveal: (hidden) => keys.reveal(hidden),
					admitted: (text) => keys.admitted(text),
				},
				now: () => now,
				release: 'r1',
				rules: () => null,
			})
		let hub = create()
		const caller = (principal: string, external = false, more: Partial<LiveCaller> = {}): LiveCaller => ({
			principal,
			external,
			askedAt: now,
			validUntil: now + 5 * MINUTE,
			...more,
		})
		return {
			hub: () => hub,
			caller,
			now: () => now,
			wire,
			/** The hub loses its memory, as an evicted object does; the sockets and the log stay. */
			sleep() {
				hub = create()
			},
			forget() {
				log = (logs[kind] ?? logs['memory']!)(now)
			},
			open,
			connect(principal: string, external = false, protocol: string | null = '1', more: Partial<LiveCaller> = {}): Page {
				let page: Page | null = null
				hub.open(caller(principal, external, more), protocol, (connection) => {
					page = new Page(connection, (text) => {
						wire.push(text)
						return text
					})
					pages.push(page)
					return page
				})
				if (page === null) throw new Error('not accepted')
				return page
			},
			send: (page: Page, frame: object) => hub.message(page, JSON.stringify(frame)),
			log: () => log,
			grant: (principal: string, names: string[], given: Partial<LiveGrant> = {}) =>
				keys.sign({ principal, external: false, startedAt: now, until: now + 5 * MINUTE, topics: keys.topics(names), ...given }),
			change: (names: string[], ids: string[] = [crypto.randomUUID()], origin: string | null = null, at = now) =>
				hub.publish({ ids, topics: keys.published(names), at, origin }),
			/** What happens whenever the hub reads a grant from now on. */
			reads(happens: () => void) {
				onRead = happens
			},
			/** Time passes, and the wake-ups asked for come late. */
			stall(milliseconds: number) {
				now += milliseconds
			},
			/** Time passes, and every wake-up asked for happens. */
			pass(milliseconds: number) {
				const end = now + milliseconds
				while (wakeAt <= end) {
					now = Math.max(now, wakeAt)
					wakeAt = Number.POSITIVE_INFINITY
					hub.tick()
				}
				now = end
			},
		}
	}

	const topicsOf = (names: string[]) => keys.topics(names)
	const changes = (page: Page) => page.heard().flatMap((frame) => (frame.type === 'changed' ? [frame] : []))

	test('a page hears that a topic it was granted changed, and nobody else does', () => {
		const s = setup()
		const [eva, petr] = [s.connect('eva'), s.connect('petr')]
		expect(eva.heard()).toMatchObject([{ type: 'hello', v: 1, connection: eva.id, version: 'r1' }])
		petr.heard()
		s.send(eva, { type: 'sub', grants: [s.grant('eva', ['tasks@1', 'tasks@2'])] })
		s.send(petr, { type: 'sub', grants: [s.grant('petr', ['tasks@3'])] })
		expect([eva.heard(), petr.heard()]).toEqual([[], []])

		s.change(['tasks@1', 'tasks@9'])
		expect(changes(eva)).toMatchObject([{ topics: topicsOf(['tasks@1']) }])
		expect(petr.heard()).toEqual([])

		s.send(eva, { type: 'unsub', topics: topicsOf(['tasks@1']) })
		s.change(['tasks@1'])
		expect(eva.heard()).toEqual([])
		s.change(['tasks@2'])
		expect(changes(eva)).toHaveLength(1)
	})

	test('no frame names a table or an id, and a name is refused before it could', () => {
		const s = setup()
		const eva = s.connect('eva')
		s.send(eva, { type: 'sub', grants: [s.grant('eva', ['tasks@project:apollo'])] })
		s.change(['tasks@project:apollo'], ['change-1'])
		expect(s.wire.join('')).not.toMatch(/tasks|project|apollo|change-1/)
		expect(() => s.hub().publish({ ids: ['x'], topics: ['tasks@project:apollo'], at: 0, origin: null })).toThrow('fingerprint')
	})

	test('a change told twice is heard once, and its origin only by the connection that made it', () => {
		const s = setup()
		const [mine, other] = [s.connect('eva'), s.connect('eva')]
		for (const page of [mine, other]) {
			s.send(page, { type: 'sub', grants: [s.grant('eva', ['tasks@1'])] })
			page.heard()
		}
		s.change(['tasks@1'], ['c1', 'c2'], mine.id)
		s.change(['tasks@1'], ['c1'], mine.id)
		expect(changes(mine)).toMatchObject([{ origin: mine.id }])
		const [heard, ...more] = changes(other)
		expect([heard?.origin, more]).toEqual([undefined, []])
		// A known change that arrives with a new one is told: what the new one changed is in the same list.
		s.change(['tasks@1'], ['c1', 'c3'])
		expect(changes(mine)).toHaveLength(1)
	})

	test('a change told twice is still known when an earlier one that shares a name with it is forgotten', () => {
		const s = setup()
		s.change(['tasks@1'], ['c1'])
		s.stall(LIVE_LIMITS.changesMs - 10_000)
		s.change(['tasks@1'], ['c1', 'c2'])
		s.stall(20_000)
		s.change(['tasks@2'])
		const eva = s.connect('eva')
		s.send(eva, { type: 'sub', grants: [s.grant('eva', ['tasks@1'], { startedAt: s.now() + LIVE_LIMITS.clocksMs })] })
		s.change(['tasks@1'], ['c1', 'c2'])
		expect(changes(eva)).toEqual([])
	})

	test("another person's grant, a forged, an ended one and one of the other affiliation cover nothing", () => {
		const s = setup()
		const eva = s.connect('eva')
		eva.heard()
		const good = s.grant('eva', ['tasks@1'])
		const [body = '', signature = ''] = good.split('.')
		const bad = [
			s.grant('petr', ['tasks@1']),
			s.grant('eva', ['tasks@1'], { until: s.now() }),
			s.grant('eva', ['tasks@1'], { external: true }),
			new LiveKeys([Buffer.alloc(32, 8)], 'sha256:c').sign({
				principal: 'eva',
				external: false,
				startedAt: s.now(),
				until: s.now() + MINUTE,
				topics: topicsOf(['tasks@1']),
			}),
			`${body}x.${signature}`,
			`${body}.`,
			'nonsense',
			'',
		]
		s.send(eva, { type: 'sub', grants: bad })
		expect(eva.heard()).toEqual([{ type: 'stale', grants: bad }])
		s.change(['tasks@1'])
		expect(eva.heard()).toEqual([])
	})

	test('a change committed while the query was being read is told on subscribing', () => {
		const s = setup()
		s.pass(MINUTE)
		const eva = s.connect('eva')
		eva.heard()
		s.pass(10_000)
		const reading = s.grant('eva', ['tasks@1', 'tasks@2'])
		s.pass(500)
		s.change(['tasks@1', 'tasks@7'])
		s.pass(500)
		s.send(eva, { type: 'sub', grants: [reading] })
		expect(changes(eva)).toMatchObject([{ topics: topicsOf(['tasks@1']) }])
	})

	test('a change is told to a query that began up to five seconds later, by however different clocks', () => {
		const s = setup()
		s.pass(MINUTE)
		const eva = s.connect('eva')
		eva.heard()
		s.change(['tasks@1'])
		s.pass(LIVE_LIMITS.clocksMs)
		const near = s.grant('eva', ['tasks@1'])
		s.pass(1)
		s.change(['tasks@2'])
		s.pass(LIVE_LIMITS.clocksMs + 1)
		const [far, late] = [s.grant('eva', ['tasks@1']), s.grant('eva', ['tasks@2'])]
		// Each is judged by its own time, although the history is read once.
		s.send(eva, { type: 'sub', grants: [late, near] })
		expect(changes(eva)).toMatchObject([{ topics: topicsOf(['tasks@1']) }])
		const petr = s.connect('eva')
		petr.heard()
		s.send(petr, { type: 'sub', grants: [far] })
		expect(petr.heard()).toEqual([])
	})

	test('a grant older than the hub remembers is read again, not trusted', () => {
		const s = setup()
		s.pass(MINUTE)
		const readings = [false, true].map((external) => s.grant('eva', ['tasks@1'], { external }))
		s.pass(1000)
		s.forget()
		for (const [index, reading] of readings.entries()) {
			const eva = s.connect('eva', index === 1)
			eva.heard()
			s.send(eva, { type: 'sub', grants: [reading] })
			expect(eva.heard()).toEqual([{ type: 'stale', grants: [reading] }])
		}
	})

	test('a hub that slept still tells the page what it was granted, and only that', () => {
		const s = setup()
		const [eva, petr] = [s.connect('eva'), s.connect('petr')]
		s.send(eva, { type: 'sub', grants: [s.grant('eva', ['tasks@1'])] })
		eva.heard()
		petr.heard()
		s.sleep()
		s.change(['tasks@1'])
		expect(changes(eva)).toHaveLength(1)
		expect(petr.heard()).toEqual([])
	})

	test('a change known before the access of its reader ended reaches nothing they hold since, however late it comes', () => {
		const s = setup()
		s.connect('eva')
		s.connect('petr')
		const known = s.now()
		s.stall(1_000)
		s.hub().remove([{ principal: 'eva' }], s.now())
		const ended = s.now()
		s.pass(LIVE_LIMITS.clocksMs + 1)
		const [eva, petr] = [s.connect('eva'), s.connect('petr')]
		for (const [page, principal] of [[eva, 'eva'], [petr, 'petr']] as const) {
			s.send(page, { type: 'sub', grants: [s.grant(principal, ['tasks@1', 'tasks@2', 'tasks@3'])] })
			page.heard()
		}
		s.change(['tasks@1'], undefined, null, known)
		s.change(['tasks@2'], undefined, null, ended)
		expect([eva.heard(), changes(petr)]).toMatchObject([[], [{ topics: topicsOf(['tasks@1']) }, { topics: topicsOf(['tasks@2']) }]])
		// Nor from what the hub remembers, by a grant older than the change's arrival or on coming back.
		const read = s.grant('eva', ['tasks@1', 'tasks@4'])
		s.pass(1_000)
		s.change(['tasks@4'], undefined, null, known)
		s.send(eva, { type: 'sub', grants: [read] })
		expect(eva.heard()).toEqual([])
		s.sleep()
		s.change(['tasks@3'], undefined, null, ended + 1)
		expect(changes(eva)).toMatchObject([{ topics: topicsOf(['tasks@3']) }])
	})

	describe('a page that comes back', () => {
		test('hears exactly the topics it missed', () => {
			const s = setup()
			s.pass(MINUTE)
			const before = s.connect('eva')
			const [hello] = before.heard()
			if (hello?.type !== 'hello') throw new Error('no hello')
			const grant = s.grant('eva', ['tasks@1', 'tasks@2', 'tasks@3'])
			s.send(before, { type: 'sub', grants: [grant] })
			s.change(['tasks@1'])
			const [seen] = changes(before)
			before.close(1006)
			// The page comes back with what it had: the grant is older than the change it was told already.
			s.pass(10_000)
			s.change(['tasks@2'])
			s.change(['tasks@9'])
			s.change(['tasks@2'])
			const after = s.connect('eva')
			after.heard()
			s.send(after, { type: 'resume', epoch: hello.epoch, cursor: seen?.cursor ?? '', grants: [grant] })
			const [caught, ...more] = after.heard()
			expect([caught, more]).toEqual([{ type: 'changed', topics: topicsOf(['tasks@2']), cursor: expect.any(String) }, []])

			// Back once more with nothing missed: only the place it is at.
			const again = s.connect('eva')
			again.heard()
			const cursor = caught?.type === 'changed' ? caught.cursor : ''
			s.pass(5_000)
			s.send(again, { type: 'resume', epoch: hello.epoch, cursor, grants: [grant] })
			expect(again.heard()).toEqual([{ type: 'cursor', cursor: expect.any(String) }])
			// A query read again meanwhile knows what changed before it; one the lost connection never took is told of all.
			s.change(['tasks@1', 'tasks@4'])
			s.pass(10_000)
			const third = s.connect('eva')
			third.heard()
			s.send(third, { type: 'resume', epoch: hello.epoch, cursor, grants: [s.grant('eva', ['tasks@1'])] })
			expect(third.heard()).toMatchObject([{ type: 'cursor' }])
			s.send(third, { type: 'sub', grants: [s.grant('eva', ['tasks@4'], { startedAt: s.now() - 11_000 })] })
			expect(changes(third)).toMatchObject([{ topics: topicsOf(['tasks@4']) }])
		})

		test('is told what the hub forgot only as a reset, however long nothing happened', () => {
			const s = setup()
			const eva = s.connect('eva')
			const [hello] = eva.heard()
			if (hello?.type !== 'hello') throw new Error('no hello')
			const old = s.grant('eva', ['tasks@1'], { until: s.now() + 60 * MINUTE })
			s.change(['tasks@1'])
			s.stall(LIVE_LIMITS.changesMs)
			const back = s.connect('eva')
			back.heard()
			s.send(back, { type: 'resume', epoch: hello.epoch, cursor: hello.cursor ?? '', grants: [old] })
			const [stale, reset, ...more] = back.heard()
			expect([stale, reset?.type, more]).toEqual([{ type: 'stale', grants: [old] }, 'reset', []])
			s.send(back, { type: 'resume', epoch: hello.epoch, cursor: reset?.type === 'reset' ? reset.cursor : '', grants: [] })
			expect(back.heard()).toMatchObject([{ type: 'cursor' }])
		})

		test('gets a cursor nobody else gets, not even with the same change', () => {
			const s = setup()
			const pages = ['eva', 'eva', 'petr'].map((principal) => {
				const page = s.connect(principal)
				s.send(page, { type: 'sub', grants: [s.grant(principal, ['tasks@1'])] })
				return page
			})
			s.change(['tasks@1'])
			const cursors = pages.flatMap((page) => page.heard().flatMap((frame) => 'cursor' in frame && frame.cursor !== undefined ? [frame.cursor] : []))
			expect([cursors.length, new Set(cursors).size]).toEqual([6, 6])
		})

		test('cannot tell whether anything happened where it may not look', () => {
			/** Every frame of a page that listens to one topic, comes and goes, while others may work on something else. */
			const lived = (others: (s: ReturnType<typeof setup>) => void) => {
				const s = setup()
				const frames: ServerFrame[] = []
				const cursors: string[] = []
				const note = (page: Page) => {
					for (const frame of page.heard()) {
						frames.push({ ...frame, ...('cursor' in frame ? { cursor: 'a cursor' } : {}), ...('connection' in frame ? { connection: 'an id' } : {}) })
						if ('cursor' in frame && frame.cursor !== undefined) cursors.push(frame.cursor)
					}
				}
				const listening = () => {
					const page = s.connect('petr')
					note(page)
					return page
				}
				let page = listening()
				const topics = () => [s.grant('petr', ['tasks@1'])]
				s.send(page, { type: 'sub', grants: topics() })
				for (const away of [5_000, MINUTE, LIVE_LIMITS.changesMs - MINUTE, LIVE_LIMITS.changesMs, 3 * LIVE_LIMITS.changesMs]) {
					others(s)
					s.stall(20_000)
					expect(s.hub().renew(page.id, s.caller('petr'))).toBe(true)
					note(page)
					page.close(1006)
					others(s)
					s.stall(away)
					others(s)
					page = listening()
					s.send(page, { type: 'resume', epoch: s.log().epoch, cursor: cursors.at(-2) ?? '', grants: topics() })
					note(page)
				}
				expect(new Set(cursors).size).toBe(cursors.length)
				return frames.map((frame) => frame.type === 'hello' ? { ...frame, epoch: 'an epoch' } : frame)
			}
			const alone = lived(() => {})
			expect(lived((s) => s.change(['mail@secret']))).toEqual(alone)
			expect(alone.filter((frame) => frame.type === 'reset')).toHaveLength(2)
		})

		test('reads everything again when the hub cannot tell what it missed', () => {
			const s = setup()
			const eva = s.connect('eva')
			const [hello] = eva.heard()
			if (hello?.type !== 'hello') throw new Error('no hello')
			s.send(eva, { type: 'resume', epoch: 'another', cursor: hello.cursor ?? '', grants: [] })
			expect(eva.heard()).toMatchObject([{ type: 'reset' }])
			s.send(eva, { type: 'resume', epoch: hello.epoch, cursor: 'unknown', grants: [] })
			expect(eva.heard()).toMatchObject([{ type: 'reset' }])

			// The place a page left is forgotten once enough newer changes came, and not a change earlier.
			s.change(['tasks@0'])
			for (let index = 1; index < LIVE_LIMITS.changes; index++) s.change(['tasks@0'])
			s.send(eva, { type: 'resume', epoch: hello.epoch, cursor: hello.cursor ?? '', grants: [] })
			expect(eva.heard()).toMatchObject([{ type: 'cursor' }])
			s.pass(1_500)
			s.change(['tasks@0'])
			s.send(eva, { type: 'resume', epoch: hello.epoch, cursor: hello.cursor ?? '', grants: [] })
			expect(eva.heard()).toMatchObject([{ type: 'reset' }])
		})

		test('also when the changes it missed were few and very large', () => {
			const s = setup()
			const eva = s.connect('eva')
			const [hello] = eva.heard()
			if (hello?.type !== 'hello') throw new Error('no hello')
			const back = { type: 'resume', epoch: hello.epoch, cursor: hello.cursor ?? '', grants: [] }
			const topics = Array.from({ length: LIVE_LIMITS.changedTopics / 10 }, (_, index) => String(index).padStart(11, '0'))
			const large = () => s.hub().publish({ ids: [crypto.randomUUID()], topics, at: s.now(), origin: null })
			for (let index = 0; index < 10; index++) large()
			s.send(eva, back)
			expect(eva.heard()).toMatchObject([{ type: 'cursor' }])
			large()
			s.send(eva, back)
			expect(eva.heard()).toMatchObject([{ type: 'reset' }])
		})

		test('and an external person is told nothing about the gap', () => {
			const s = setup()
			s.pass(MINUTE)
			const klara = s.connect('klara', true)
			const [hello] = klara.heard()
			if (hello?.type !== 'hello') throw new Error('no hello')
			expect(hello.cursor).toBeUndefined()
			for (const epoch of [hello.epoch, 'another']) {
				s.change(['tasks@secret'])
				s.send(klara, { type: 'resume', epoch, cursor: 'anything', grants: [s.grant('klara', ['tasks@public'], { external: true })] })
				expect(klara.heard()).toEqual([])
			}
			s.change(['tasks@public'])
			expect(klara.heard()).toEqual([{ type: 'changed', topics: topicsOf(['tasks@public']) }])
			expect(s.hub().renew(klara.id, s.caller('klara', true))).toBe(true)
			expect(klara.heard()).toEqual([])
		})

		test('nor that others changed so much that the hub forgot what was before, and hears what it still knows', () => {
			const s = setup()
			s.pass(MINUTE)
			const read = s.grant('klara', ['tasks@public'], { external: true })
			const topics = Array.from({ length: LIVE_LIMITS.changedTopics }, (_, index) => String(index).padStart(11, '0'))
			for (let index = 0; index < 2; index++) s.hub().publish({ ids: [crypto.randomUUID()], topics, at: s.now(), origin: null })
			const [again, eva] = [s.connect('klara', true), s.connect('eva')]
			for (const page of [again, eva]) page.heard()
			s.send(again, { type: 'sub', grants: [read] })
			expect(again.heard()).toEqual([])
			const own = s.grant('eva', ['tasks@public'], { startedAt: s.now() })
			s.send(eva, { type: 'sub', grants: [own] })
			expect(eva.heard()).toEqual([{ type: 'stale', grants: [own] }])
			s.change(['tasks@public'])
			const third = s.connect('klara', true)
			third.heard()
			s.send(third, { type: 'sub', grants: [read] })
			expect(third.heard()).toEqual([{ type: 'changed', topics: topicsOf(['tasks@public']) }])
		})
	})

	describe('a grant', () => {
		test('ends on time, although the hub sleeps', () => {
			const s = setup()
			const eva = s.connect('eva')
			s.send(eva, { type: 'sub', grants: [s.grant('eva', ['a', 'b'], { until: s.now() + 5_000 }), s.grant('eva', ['c'])] })
			eva.heard()
			s.sleep()
			s.pass(4_999)
			expect(eva.heard()).toEqual([])
			s.pass(1)
			expect(eva.heard()).toEqual([{ type: 'expired', topics: topicsOf(['a', 'b']) }])
			s.change(['a', 'c'])
			expect(changes(eva)).toMatchObject([{ topics: topicsOf(['c']) }])
		})

		test('of a query read again because of a change does not bring that change once more', () => {
			const s = setup()
			const eva = s.connect('eva')
			s.send(eva, { type: 'sub', grants: [s.grant('eva', ['a', 'b'])] })
			s.pass(10_000)
			s.change(['a'])
			s.pass(100)
			s.send(eva, { type: 'sub', grants: [s.grant('eva', ['a', 'b', 'c'])] })
			expect(changes(eva)).toHaveLength(1)
			// Nor a second query on the same topic; one on a topic nobody was telling of hears it.
			s.change(['b', 'd'])
			expect(changes(eva)).toHaveLength(1)
			s.send(eva, { type: 'sub', grants: [s.grant('eva', ['b', 'e']), s.grant('eva', ['b', 'd'])] })
			expect(changes(eva)).toMatchObject([{ topics: topicsOf(['d']) }])
			// What an ended grant did not tell is missed, although no wake-up came yet to drop it.
			s.send(eva, { type: 'sub', grants: [s.grant('eva', ['z'], { until: s.now() + 1_000 })] })
			s.stall(1_000)
			s.change(['z'])
			s.send(eva, { type: 'sub', grants: [s.grant('eva', ['z'])] })
			expect(changes(eva)).toMatchObject([{ topics: topicsOf(['z']) }])
		})

		test('of the same query read again takes the place of the old one', () => {
			const s = setup()
			const eva = s.connect('eva')
			s.send(eva, { type: 'sub', grants: [s.grant('eva', ['a', 'b'], { until: s.now() + 5_000 })] })
			s.send(eva, { type: 'sub', grants: [s.grant('eva', ['a', 'b', 'c'])] })
			eva.heard()
			s.pass(6_000)
			expect(eva.heard()).toEqual([])
			expect(eva.connection().held).toHaveLength(1)
		})

		test('that ends sooner takes no place of one that holds longer, and its end is told only of what nothing covers', () => {
			const s = setup()
			const eva = s.connect('eva')
			s.send(eva, { type: 'sub', grants: [s.grant('eva', ['a'], { until: s.now() + 30_000 })] })
			s.send(eva, { type: 'sub', grants: [s.grant('eva', ['a', 'b'], { until: s.now() + 5_000 })] })
			eva.heard()
			s.pass(6_000)
			expect(eva.heard()).toEqual([{ type: 'expired', topics: topicsOf(['b']) }])
			s.change(['a', 'b'])
			expect(changes(eva)).toMatchObject([{ topics: topicsOf(['a']) }])
		})

		test('whose answer was overtaken by a newer one of the same query brings no change twice', () => {
			const s = setup()
			const eva = s.connect('eva')
			s.send(eva, { type: 'sub', grants: [s.grant('eva', ['a', 'b'])] })
			s.pass(10_000)
			const slow = s.grant('eva', ['a', 'b'])
			s.pass(100)
			s.change(['a'])
			s.pass(10_000)
			s.send(eva, { type: 'sub', grants: [s.grant('eva', ['a', 'b'])] })
			expect(changes(eva)).toHaveLength(1)
			s.send(eva, { type: 'sub', grants: [slow] })
			expect(changes(eva)).toEqual([])
			// A grant that also covers what the page heard of for longer does not vouch for the rest of it.
			const older = s.grant('eva', ['d'])
			s.pass(100)
			s.change(['d'])
			s.pass(10_000)
			s.send(eva, { type: 'sub', grants: [s.grant('eva', ['a', 'b', 'd'])] })
			expect(changes(eva)).toEqual([])
			s.send(eva, { type: 'sub', grants: [older] })
			expect(changes(eva)).toMatchObject([{ topics: topicsOf(['d']) }])
			// What the page was never told of is told, by whichever answer comes last.
			const late = s.grant('eva', ['a', 'c'])
			s.pass(100)
			s.change(['c'])
			s.send(eva, { type: 'sub', grants: [late] })
			expect(changes(eva)).toMatchObject([{ topics: topicsOf(['c']) }])
		})

		test('that covers more than an older one forgets nothing of what the page was told since', () => {
			const s = setup()
			const eva = s.connect('eva')
			s.send(eva, { type: 'sub', grants: [s.grant('eva', ['a'])] })
			s.pass(10_000)
			const slow = s.grant('eva', ['a'])
			s.pass(100)
			s.change(['a'])
			expect(changes(eva)).toHaveLength(1)
			s.pass(5_000)
			s.send(eva, { type: 'sub', grants: [s.grant('eva', ['a', 'b'])] })
			// Its connection sleeps and wakes in between: what it was told is kept beside the socket.
			s.sleep()
			s.send(eva, { type: 'sub', grants: [slow] })
			expect(changes(eva)).toEqual([])
		})

		test('that does not fit is refused by name, and the ones before it stay', () => {
			const s = setup()
			const eva = s.connect('eva')
			eva.heard()
			const names = (from: number, count: number) => Array.from({ length: count }, (_, index) => `t${from + index}`)
			const [fits, tooMany] = [s.grant('eva', names(0, LIVE_LIMITS.topicsPerConnection - 1)), s.grant('eva', names(5000, 2))]
			s.send(eva, { type: 'sub', grants: [fits, tooMany] })
			expect(eva.heard()).toEqual([{ type: 'full', grants: [tooMany] }])
			s.change(['t0', 't5000'])
			expect(changes(eva)).toMatchObject([{ topics: topicsOf(['t0']) }])

			const petr = s.connect('petr')
			petr.heard()
			const small = Array.from(
				{ length: LIVE_LIMITS.grantsPerConnection + 1 },
				(_, index) => s.grant('petr', [`g${index}`], { until: s.now() + 5 * MINUTE + index }),
			)
			s.send(petr, { type: 'sub', grants: small.slice(0, 60) })
			s.send(petr, { type: 'sub', grants: small.slice(60) })
			expect(petr.heard()).toEqual([{ type: 'full', grants: small.slice(-1) }])
		})

		test('that ends together with a hundred others is refused rather than kept with less than the page was told', () => {
			const s = setup()
			const eva = s.connect('eva')
			eva.heard()
			const until = s.now() + 5 * MINUTE
			s.send(eva, { type: 'sub', grants: [s.grant('eva', ['a'], { until })] })
			s.pass(3_000)
			const slow = s.grant('eva', ['a'], { until })
			s.pass(100)
			s.change(['a'])
			expect(changes(eva)).toHaveLength(1)
			s.pass(3_000)
			const others = Array.from(
				{ length: LIVE_LIMITS.grantsPerConnection },
				(_, index) => s.grant('eva', [`g${index}`], { until, startedAt: s.now() + index }),
			)
			s.send(eva, { type: 'sub', grants: others })
			expect(eva.heard()).toEqual([{ type: 'full', grants: others.slice(-1) }])
			s.send(eva, { type: 'sub', grants: [slow] })
			expect(changes(eva)).toEqual([])
		})

		test('that ended takes no room, and covers nothing by the time it is read', () => {
			const s = setup()
			const eva = s.connect('eva')
			eva.heard()
			const names = Array.from({ length: LIVE_LIMITS.topicsPerConnection }, (_, index) => `t${index}`)
			s.send(eva, { type: 'sub', grants: [s.grant('eva', names, { until: s.now() + 1_000 })] })
			// No wake-up came yet to let go of them.
			s.stall(1_000)
			s.send(eva, { type: 'sub', grants: [s.grant('eva', ['a'])] })
			expect(eva.heard()).toEqual([{ type: 'expired', topics: topicsOf(names) }])
			s.change(['a'])
			expect(changes(eva)).toHaveLength(1)
			const brief = s.grant('eva', ['b'], { until: s.now() + 100 })
			s.pass(100)
			s.send(eva, { type: 'sub', grants: [brief] })
			expect(eva.heard()).toEqual([{ type: 'stale', grants: [brief] }])
		})

		test('is judged by when the message that brings it began, however long that takes', () => {
			const s = setup()
			const eva = s.connect('eva')
			eva.heard()
			const [brief, lasting] = [s.grant('eva', ['a'], { until: s.now() + 1_000 }), s.grant('eva', ['b'])]
			s.pass(900)
			s.change(['a', 'b'])
			s.reads(() => s.stall(100))
			s.send(eva, { type: 'sub', grants: [brief, lasting] })
			expect(changes(eva)).toMatchObject([{ topics: topicsOf(['a', 'b']) }])
			// Over by now, for what comes next.
			s.change(['a'])
			expect(eva.heard()).toEqual([])
			s.reads(() => {})
			s.pass(1)
			expect(eva.heard()).toEqual([{ type: 'expired', topics: topicsOf(['a']) }])
		})

		test('costs one look at what happened, however many come together', () => {
			const s = setup()
			const eva = s.connect('eva')
			eva.heard()
			const { grantsPerConnection } = LIVE_LIMITS
			const grants = Array.from({ length: grantsPerConnection }, (_, index) => s.grant('eva', [`t${index}`], { until: s.now() + MINUTE + index }))
			s.stall(1)
			for (let index = 0; index < 500; index++) s.change([`t${index}`])
			const since = spyOn(s.log(), 'since')
			s.send(eva, { type: 'sub', grants })
			expect(changes(eva)[0]?.topics).toHaveLength(grantsPerConnection)
			expect(since).toHaveBeenCalledTimes(1)
			// And reads back no further than the oldest of them.
			s.stall(10_000)
			since.mockClear()
			s.send(eva, { type: 'sub', grants: [s.grant('eva', ['a'])] })
			expect(since.mock.results.map(({ value }) => value)).toEqual([[]])
		})

		test('that is refused is named in frames a page may read, and a frame has no more of them than a connection may hold', () => {
			const s = setup()
			const eva = s.connect('eva')
			eva.heard()
			const most = LIVE_LIMITS.grantsPerConnection
			const frame = (grants: readonly string[]) => JSON.stringify({ type: 'sub', grants })
			const old = Array.from({ length: most }, (_, index) => 'x'.repeat(index === 0 ? 3 : 0))
			for (let index = 1; index < most; index++) old[index] = 'x'.repeat(Math.floor((LIVE_LIMITS.frameBytes - frame(old).length) / (most - index)))
			expect(frame(old)).toHaveLength(LIVE_LIMITS.frameBytes)
			s.wire.length = 0
			s.send(eva, { type: 'sub', grants: old })
			expect(eva.heard().flatMap((answer) => answer.type === 'stale' ? answer.grants : [answer.type])).toEqual(old)
			for (const text of s.wire) expect(text.length).toBeLessThanOrEqual(LIVE_LIMITS.frameBytes)
			// One no hub ever signed is no grant, and too long to be named back.
			for (const grants of [['x'.repeat(LIVE_LIMITS.frameBytes / 2 + 1)], Array.from({ length: most + 1 }, () => '')]) {
				const page = s.connect('petr')
				s.send(page, { type: 'sub', grants })
				expect(page.closed).toBe(LIVE_CLOSE.protocol)
			}
		})
	})

	describe('a connection', () => {
		/** What the page hears second by second, until its connection ends: the seconds of each `renew`, and of the end. */
		function watched(s: ReturnType<typeof setup>, page: Page, answer: (second: number) => void = () => {}) {
			const asked: number[] = []
			for (let second = 1; second <= 120; second++) {
				s.pass(1_000)
				if (page.heard().some((frame) => frame.type === 'renew')) {
					asked.push(second)
					answer(second)
				}
				if (page.closed !== null) return { asked, end: second }
			}
			return { asked, end: null }
		}

		test('is asked to renew in time, again while nothing comes, and ends 40 s after it was admitted', () => {
			for (let turn = 0; turn < 20; turn++) {
				const s = setup()
				const eva = s.connect('eva')
				s.send(eva, { type: 'sub', grants: [s.grant('eva', ['a'], { until: s.now() + 60 * MINUTE })] })
				// The hub loses its memory in between, and asks and ends all the same.
				s.sleep()
				const { asked, end } = watched(s, eva)
				expect([eva.closed, end]).toEqual([LIVE_CLOSE.expired, 40])
				const [first = 0, ...again] = asked
				expect(first).toBeGreaterThanOrEqual(20)
				expect(first).toBeLessThanOrEqual(25)
				expect(again.slice(0, 2)).toEqual([first + 5, first + 10])
				s.change(['a'])
				expect(eva.heard()).toEqual([])
			}
		})

		test('past its end is told nothing, although no wake-up came to end it', () => {
			const over = (late: (s: ReturnType<typeof setup>, page: Page) => void) => {
				const s = setup()
				const eva = s.connect('eva')
				const lasting = { until: s.now() + 60 * MINUTE }
				s.send(eva, { type: 'sub', grants: [s.grant('eva', ['a'], lasting)] })
				eva.heard()
				s.stall(LIVE_LIMITS.admittedMs - 1)
				s.change(['a'])
				expect(changes(eva)).toHaveLength(1)
				s.stall(1)
				late(s, eva)
				expect([eva.heard(), eva.closed]).toEqual([[], LIVE_CLOSE.expired])
			}
			over((s) => s.change(['a']))
			over((s, eva) => s.send(eva, { type: 'sub', grants: [s.grant('eva', ['a'], { startedAt: s.now() - MINUTE })] }))
			over((s, eva) => s.send(eva, { type: 'resume', epoch: 'another', cursor: '0', grants: [] }))
			over((s) => s.hub().tick())
			// The proxy decided it again, too late: the page connects anew, and catches up there.
			over((s, eva) => expect(s.hub().renew(eva.id, s.caller('eva'))).toBe(false))
		})

		test('whose end comes while a message is handled may still hear that something changed, one that is closed meanwhile no more', () => {
			const handled = (meanwhile: (s: ReturnType<typeof setup>, page: Page) => void, type = 'sub') => {
				const s = setup()
				const eva = s.connect('eva')
				const lasting = { until: s.now() + 60 * MINUTE }
				const [missing, stale] = [s.grant('eva', ['a'], lasting), s.grant('eva', ['b'], { external: true })]
				s.pass(100)
				s.change(['a'])
				s.stall(LIVE_LIMITS.admittedMs - 101)
				eva.heard()
				s.reads(() => meanwhile(s, eva))
				s.send(eva, { type, epoch: s.log().epoch, cursor: '', grants: [missing, stale] })
				return { s, eva }
			}
			const { s, eva } = handled((s) => s.stall(5))
			expect([eva.heard().map((frame) => frame.type), eva.closed]).toEqual([['stale', 'changed'], null])
			s.change(['a'])
			expect([eva.heard(), eva.closed]).toEqual([[], LIVE_CLOSE.expired])

			for (const type of ['sub', 'resume']) {
				const { eva: removed } = handled((s) => s.hub().remove([{ principal: 'eva' }], s.now()), type)
				expect([removed.heard(), removed.closed, removed.connection().held]).toEqual([[], LIVE_CLOSE.removed, []])
			}
		})

		test('that its page renews goes on, through a proxy that does not answer for ten seconds', () => {
			for (let turn = 0; turn < 20; turn++) {
				const s = setup()
				const eva = s.connect('eva')
				s.send(eva, { type: 'sub', grants: [s.grant('eva', ['a'], { until: s.now() + 60 * MINUTE })] })
				let refused = 0
				const { end } = watched(s, eva, () => {
					// Two calls in three fail; the page keeps no clock, so the hub's next frame is what brings another.
					if (++refused % 3 === 0) expect(s.hub().renew(eva.id, s.caller('eva'))).toBe(true)
				})
				expect(end).toBeNull()
				s.change(['a'])
				expect(changes(eva)).toHaveLength(1)
			}
		})

		test('ends by itself: what one tab of a person renews is that tab', () => {
			const s = setup()
			const [one, two] = [s.connect('eva'), s.connect('eva')]
			const { end } = watched(s, two, () => expect(s.hub().renew(two.id, s.caller('eva'))).toBe(true))
			expect([one.closed, two.closed, end]).toEqual([LIVE_CLOSE.expired, null, null])
		})

		test('lives on the newest decision about its person, whichever arrives last, and from when that was made', () => {
			const s = setup()
			const eva = s.connect('eva')
			const first = s.now()
			s.stall(5_000)
			const older = s.caller('eva')
			s.stall(5_000)
			const newer = s.caller('eva')
			s.stall(10_000)
			expect(s.hub().renew(eva.id, newer)).toBe(true)
			expect(eva.connection().endsAt).toBe(first + 10_000 + LIVE_LIMITS.admittedMs)
			eva.heard()
			// Overtaken, or told once more: it is the person's, and it goes on; nothing about it changes.
			for (const again of [older, newer]) {
				const kept = eva.connection()
				expect(s.hub().renew(eva.id, { ...again, external: true })).toBe(true)
				expect([eva.connection(), eva.heard()]).toEqual([kept, []])
			}
			// The token ended on the way.
			expect(s.hub().renew(eva.id, s.caller('eva', false, { validUntil: s.now() }))).toBe(false)
			expect(eva.closed).toBe(LIVE_CLOSE.expired)
		})

		test('ends 40 s after its last new decision reached the hub, and with its token, also when the proxy is an hour ahead', () => {
			const HOUR = 60 * MINUTE
			const s = setup()
			const ahead = (more: Partial<LiveCaller> = {}) => s.caller('eva', false, { askedAt: s.now() + HOUR, validUntil: s.now() + HOUR, ...more })
			const [eva, short] = [s.connect('eva', false, '1', ahead()), s.connect('eva', false, '1', ahead({ validUntil: s.now() + 25_000 }))]
			s.stall(20_000)
			const renewal = ahead()
			expect(s.hub().renew(eva.id, renewal)).toBe(true)
			for (const page of [eva, short]) page.heard()
			for (let again = 0; again < 39; again++) {
				s.pass(1_000)
				expect(s.hub().renew(eva.id, renewal)).toBe(true)
			}
			expect([eva.closed, short.closed, eva.heard().filter((frame) => frame.type === 'cursor')]).toEqual([null, LIVE_CLOSE.expired, []])
			s.pass(1_000)
			expect(eva.closed).toBe(LIVE_CLOSE.expired)
		})

		test('parts from those that opened at the same moment', () => {
			const s = setup()
			const pages = Array.from({ length: 100 }, (_, index) => s.connect(`p${index}`))
			for (let round = 0; round < 3; round++) {
				const inSecond = new Map<number, number>()
				for (let second = 0; second < 25; second++) {
					s.pass(1_000)
					for (const page of pages) {
						if (!page.heard().some((frame) => frame.type === 'renew')) continue
						inSecond.set(second, (inSecond.get(second) ?? 0) + 1)
						s.hub().renew(page.id, s.caller(page.connection().principal))
					}
				}
				expect(Math.max(...inSecond.values())).toBeLessThan(50)
			}
			expect(pages.every((page) => page.closed === null)).toBe(true)
		})

		test('ends with a token that ends sooner, and is not asked without a pause for tokens that short', () => {
			const s = setup()
			const eva = s.connect('eva', false, '1', { validUntil: s.now() + 12_000 })
			expect(watched(s, eva)).toEqual({ asked: [5, 10], end: 12 })
			const petr = s.connect('petr', false, '1', { validUntil: s.now() + 9_000 })
			const { asked, end } = watched(s, petr, () => s.hub().renew(petr.id, s.caller('petr', false, { validUntil: s.now() + 9_000 })))
			expect(end).toBeNull()
			expect(asked.every((second, index) => index === 0 || second - (asked[index - 1] ?? 0) >= 4)).toBe(true)
		})

		test("is renewed only by its own person, and another's id is as unknown as one that never was", () => {
			const s = setup()
			const eva = s.connect('eva')
			expect(s.hub().renew(eva.id, s.caller('petr'))).toBe(false)
			expect(s.hub().renew('nobody', s.caller('petr'))).toBe(false)
			eva.close(1000)
			expect(s.hub().renew(eva.id, s.caller('eva'))).toBe(false)
		})

		test('whose person became external, or stopped being, loses what it was granted', () => {
			const s = setup()
			const eva = s.connect('eva')
			s.send(eva, { type: 'sub', grants: [s.grant('eva', ['a'])] })
			eva.heard()
			s.stall(1)
			expect(s.hub().renew(eva.id, s.caller('eva', true))).toBe(true)
			expect(eva.heard()).toEqual([{ type: 'access' }])
			s.change(['a'])
			expect(eva.heard()).toEqual([])
			// The grant of an internal answer is worth nothing to an external person.
			const old = s.grant('eva', ['a'])
			s.send(eva, { type: 'sub', grants: [old] })
			expect(eva.heard()).toEqual([{ type: 'stale', grants: [old] }])
		})

		test('of a removed person is closed at once, every one of theirs', () => {
			const s = setup()
			const [one, two, petr] = [s.connect('eva'), s.connect('eva'), s.connect('petr')]
			s.hub().remove([{ principal: 'eva' }, { principal: 'nobody' }], s.now())
			expect([one.closed, two.closed, petr.closed]).toEqual([LIVE_CLOSE.removed, LIVE_CLOSE.removed, null])
		})

		test('of a removed person does not open either when it was decided before and arrives after', () => {
			const s = setup()
			const decided = { askedAt: s.now() }
			s.stall(200)
			s.hub().remove([{ principal: 'eva' }], s.now())
			s.stall(200)
			expect(s.connect('eva', false, '1', decided).closed).toBe(LIVE_CLOSE.removed)
			// Not even when the hub slept meanwhile, and somebody else's end is not theirs.
			s.sleep()
			s.stall(LIVE_LIMITS.admittedMs - 1_000)
			s.hub().remove([{ principal: 'ada' }], s.now())
			expect(s.connect('eva', false, '1', decided).closed).toBe(LIVE_CLOSE.removed)
			expect([s.connect('petr', false, '1', decided).closed, s.connect('eva').closed]).toEqual([null, null])
		})

		test('of a removed person is one that opened up to then: an end that comes late, or once more, leaves later ones alone', () => {
			const s = setup()
			const before = s.connect('eva')
			// Decided on what the application was still taking away, which its commit ended.
			s.stall(1_000)
			const during = s.connect('eva')
			s.stall(1_000)
			const at = s.now()
			s.stall(LIVE_LIMITS.clocksMs + 1)
			const after = s.connect('eva')
			s.stall(1_000)
			// It is asked for from two places, the first of which said it last.
			s.hub().remove([{ principal: 'eva' }], at)
			s.hub().remove([{ principal: 'eva' }], at)
			s.hub().remove([{ principal: 'eva' }], at - 1_000)
			expect([before.closed, during.closed, after.closed]).toEqual([LIVE_CLOSE.removed, LIVE_CLOSE.removed, null])
			// Nor does the later of the two times get lost.
			s.sleep()
			expect(s.connect('eva', false, '1', { askedAt: at + LIVE_LIMITS.clocksMs }).closed).toBe(LIVE_CLOSE.removed)
			expect(s.connect('eva', false, '1', { askedAt: at + LIVE_LIMITS.clocksMs + 1 }).closed).toBeNull()
			// A renewal is of what it held already, so it saves no connection, however long after the end it was decided.
			const second = s.now()
			s.stall(LIVE_LIMITS.clocksMs + 1)
			expect(s.hub().renew(after.id, s.caller('eva'))).toBe(true)
			s.stall(1_000)
			s.hub().remove([{ principal: 'eva' }], second)
			expect(after.closed).toBe(LIVE_CLOSE.removed)
		})

		test('of a removed person counts from its decision, not from when it arrived, and never from later than that', () => {
			const s = setup()
			const decided = { askedAt: s.now() }
			s.stall(100)
			const at = s.now()
			// On its way for so long that it opens well after the end, which is later still.
			s.stall(LIVE_LIMITS.clocksMs + 1_000)
			const slow = s.connect('eva', false, '1', decided)
			expect(slow.closed).toBeNull()
			s.hub().remove([{ principal: 'eva' }], at)
			expect(slow.closed).toBe(LIVE_CLOSE.removed)
			// The clock of the proxy is far ahead of the hub's: the connection is open since it arrived.
			s.stall(LIVE_LIMITS.clocksMs + 1)
			const ahead = s.connect('eva', false, '1', { askedAt: s.now() + MINUTE })
			s.hub().remove([{ principal: 'eva' }], s.now())
			expect(ahead.closed).toBe(LIVE_CLOSE.removed)
		})

		test('of a removed person is the same one however often the end is told, by a clock three seconds ahead too', () => {
			for (const apart of [-3_000, 0, 3_000]) {
				const s = setup()
				const before = s.connect('eva')
				const at = s.now() + apart
				const told = () => s.hub().remove([{ principal: 'eva' }], at)
				told()
				expect(before.closed).toBe(LIVE_CLOSE.removed)
				// What decides about it is the two times alone, so an end told again finds nothing new to end.
				const opened: Page[] = []
				for (let second = 0; second < 20; second++) {
					s.stall(1_000)
					const page = s.connect('eva')
					expect(page.closed === null).toBe(s.now() > at + LIVE_LIMITS.clocksMs)
					if (page.closed === null) opened.push(page)
					told()
					s.hub().remove([{ principal: 'eva' }], at - 1_000)
				}
				expect(opened.length).toBeGreaterThan(10)
				expect(opened.every((page) => page.closed === null)).toBe(true)
			}
		})

		test('of a removed person whose end is told by a clock a minute behind ends with its admission, and the log says why', () => {
			const log = spyOn(console, 'error').mockImplementation(() => {})
			try {
				const s = setup()
				const eva = s.connect('eva')
				s.stall(10_000)
				const told = () => s.hub().remove([{ principal: 'eva' }], s.now() - MINUTE)
				told()
				expect(eva.closed).toBeNull()
				// The proxy, or the application's own rule, refuses to renew it.
				for (let second = 10; second < 40; second++) {
					expect(eva.closed).toBeNull()
					s.pass(1_000)
					told()
				}
				expect(eva.closed).toBe(LIVE_CLOSE.expired)
				expect(log.mock.calls).toEqual([[expect.stringMatching(/60 s behind this one.*live_clocks_apart/)]])
				// Once a minute, and not at all about less than half of one.
				s.stall(MINUTE)
				told()
				s.stall(MINUTE)
				s.hub().remove([{ principal: 'eva' }], s.now() - 30_000)
				expect(log).toHaveBeenCalledTimes(2)
			} finally {
				log.mockRestore()
			}
		})

		test('of a removed person whose end is told by a clock an hour ahead opens again only then, and the log says why', () => {
			const log = spyOn(console, 'error').mockImplementation(() => {})
			try {
				const s = setup()
				const eva = s.connect('eva')
				const at = s.now() + 60 * MINUTE
				s.hub().remove([{ principal: 'eva' }], at)
				expect(eva.closed).toBe(LIVE_CLOSE.removed)
				s.stall(60 * MINUTE)
				// Somebody else's end does not make the hub forget it.
				s.hub().remove([{ principal: 'petr' }], s.now())
				expect(s.connect('eva').closed).toBe(LIVE_CLOSE.removed)
				s.stall(LIVE_LIMITS.clocksMs + 1)
				expect(s.connect('eva').closed).toBeNull()
				expect(log.mock.calls).toEqual([[expect.stringMatching(/3600 s ahead of this one.*live_clocks_apart/)]])
			} finally {
				log.mockRestore()
			}
		})

		test('of a removed person ends although the clocks of who admitted it and who removed them are three seconds off', () => {
			for (const [apart, sender] of [[-3_000, 0], [0, 0], [3_000, 0], [0, -3_000], [0, 3_000], [-3_000, 3_000], [3_000, -3_000]] as const) {
				for (const late of [false, true]) {
					const s = setup()
					const proxy = (more = 0) => ({ askedAt: s.now() + apart + more })
					const open = s.connect('eva', false, '1', proxy())
					s.stall(1_000)
					const under = proxy()
					// A second after it was decided, by the clock of the one that removes.
					s.stall(1_000)
					const at = s.now() + sender
					const onTheWay = late ? s.connect('eva', false, '1', under) : null
					s.hub().remove([{ principal: 'eva' }], at)
					const arrived = onTheWay ?? s.connect('eva', false, '1', under)
					expect([open.closed, arrived.closed]).toEqual([LIVE_CLOSE.removed, LIVE_CLOSE.removed])
					// Whoever is let in again stays, once this much later.
					s.stall(LIVE_LIMITS.clocksMs + 6_001)
					const again = s.connect('eva', false, '1', proxy())
					s.hub().remove([{ principal: 'eva' }], at)
					expect(again.closed).toBeNull()
				}
			}
		})

		test('of a removed person comes back with nothing that was read before', () => {
			const s = setup()
			const held = s.grant('eva', ['a'], { until: s.now() + 60 * MINUTE })
			s.stall(1_000)
			s.hub().remove([{ principal: 'eva' }], s.now())
			const read = (after: number) => s.grant('eva', ['a'], { startedAt: s.now() + after, until: s.now() + 60 * MINUTE })
			const [near, later] = [read(LIVE_LIMITS.clocksMs), read(LIVE_LIMITS.clocksMs + 1)]
			s.stall(MINUTE)
			const eva = s.connect('eva')
			eva.heard()
			s.send(eva, { type: 'sub', grants: [held, near, later] })
			expect(eva.heard()).toEqual([{ type: 'stale', grants: [held, near] }])
			// Nobody else's are any older for it, nor those of one whose single connection ended.
			const petr = s.connect('petr')
			s.hub().remove([{ principal: 'petr', connection: 'another' }], s.now())
			petr.heard()
			s.send(petr, { type: 'sub', grants: [s.grant('petr', ['a'])] })
			expect(petr.heard()).toEqual([])
		})

		test('ends with everybody’s, comes back with nothing that was read before, and is told of nothing that was known by then', () => {
			const s = setup()
			const held = s.grant('eva', ['a'], { until: s.now() + 60 * MINUTE })
			const decided = { askedAt: s.now() }
			const [eva, petr, guest] = [s.connect('eva'), s.connect('petr'), s.connect('gita', true)]
			s.stall(1_000)
			const known = s.now()
			s.hub().remove([{ principal: null }], known)
			// Most of them lost nothing, so their pages only read again.
			expect([eva.closed, petr.closed, guest.closed]).toEqual([LIVE_CLOSE.restart, LIVE_CLOSE.restart, LIVE_CLOSE.restart])
			s.sleep()
			expect(s.connect('eva', false, '1', decided).closed).toBe(LIVE_CLOSE.restart)
			// Whose own access ended too drops what they show, whichever came last.
			s.hub().remove([{ principal: 'petr' }], known - 500)
			expect(s.connect('petr', false, '1', decided).closed).toBe(LIVE_CLOSE.removed)
			s.stall(LIVE_LIMITS.clocksMs + 1)
			const again = s.connect('eva')
			again.heard()
			const read = s.grant('eva', ['b'])
			s.send(again, { type: 'sub', grants: [held, read] })
			expect(again.heard()).toEqual([{ type: 'stale', grants: [held] }])
			s.change(['b'], undefined, null, known)
			expect(again.heard()).toEqual([])
			s.change(['b'], undefined, null, known + 1)
			expect(changes(again)).toHaveLength(1)
			// Told twice, it is the same end.
			s.hub().remove([{ principal: null }], known)
			expect(again.closed).toBeNull()
		})

		test('named alone is the only one that ends, and only for its own person', () => {
			const s = setup()
			const [one, two] = [s.connect('eva'), s.connect('eva')]
			s.hub().remove([{ principal: 'petr', connection: one.id }], s.now())
			expect(one.closed).toBeNull()
			s.hub().remove([{ principal: 'eva', connection: one.id }], s.now())
			expect([one.closed, two.closed]).toEqual([LIVE_CLOSE.removed, null])
		})

		test('is the twenty-first of a person: the one the proxy admitted first ends', () => {
			const s = setup()
			const pages: Page[] = []
			for (let index = 0; index < LIVE_LIMITS.connectionsPerPerson; index++) {
				pages.push(s.connect('eva'))
				s.pass(1)
			}
			const petr = s.connect('petr')
			expect(pages.every((page) => page.closed === null)).toBe(true)
			const last = s.connect('eva')
			expect(pages.map((page) => page.closed)).toEqual([LIVE_CLOSE.superseded, ...pages.slice(1).map(() => null)])
			expect([last.closed, petr.closed]).toEqual([null, null])
			// One that is over, though no wake-up came to close it, holds no place.
			const [renewed] = pages.slice(1)
			s.stall(LIVE_LIMITS.admittedMs - 5_000)
			expect(s.hub().renew(renewed?.id ?? '', s.caller('eva'))).toBe(true)
			s.stall(6_000)
			expect([s.connect('eva').closed, renewed?.closed, s.open().filter((page) => page.connection().principal === 'eva').length]).toEqual([
				null,
				null,
				2,
			])
			for (let index = 2; index < LIVE_LIMITS.connectionsPerPerson; index++) s.connect('eva')
			// One that was on its way for longer than its decision holds takes nobody's place.
			const late = s.connect('eva', false, '1', { askedAt: s.now() - LIVE_LIMITS.admittedMs })
			expect([late.closed, late.heard(), s.open().length]).toEqual([LIVE_CLOSE.expired, [], LIVE_LIMITS.connectionsPerPerson + 1])
		})

		test('is one too many by when it was admitted, not by when it arrived', () => {
			const s = setup()
			const first = { askedAt: s.now() }
			s.stall(500)
			const arrived = s.connect('eva')
			s.stall(100)
			const slower = s.connect('eva', false, '1', first)
			for (let index = 2; index <= LIVE_LIMITS.connectionsPerPerson; index++) {
				s.stall(1)
				s.connect('eva')
			}
			expect([arrived.closed, slower.closed]).toEqual([null, LIVE_CLOSE.superseded])
		})

		test('that speaks another protocol is told to reload', () => {
			const s = setup()
			for (const protocol of ['2', '', null]) {
				const page = s.connect('eva', false, protocol)
				expect([page.closed, page.heard()]).toEqual([LIVE_CLOSE.version, []])
			}
		})

		test('ends on a broken frame, a frame too large, a binary one and the twenty-first in a second', () => {
			const s = setup()
			const broken = [
				'{',
				'[]',
				'{"type":"sub"}',
				'{"type":"unsub","topics":["tasks@1"]}',
				`{"type":"sub","grants":["${'x'.repeat(LIVE_LIMITS.frameBytes)}"]}`,
				new Uint8Array(3),
			]
			for (const data of broken) {
				const page = s.connect('eva')
				s.hub().message(page, data)
				expect(page.closed).toBe(LIVE_CLOSE.protocol)
			}
			const page = s.connect('petr')
			for (let index = 0; index < LIVE_LIMITS.framesPerSecond; index++) s.send(page, { type: 'from-a-later-release', topics: 7 })
			expect(page.closed).toBeNull()
			s.pass(1_000)
			for (let index = 0; index < LIVE_LIMITS.framesPerSecond; index++) s.send(page, { type: 'unsub', topics: [] })
			expect(page.closed).toBeNull()
			// In any second, not in one of the clock's.
			s.pass(999)
			s.send(page, { type: 'unsub', topics: [] })
			expect(page.closed).toBe(LIVE_CLOSE.protocol)
		})

		test('is dropped when changes may have been missed', () => {
			const s = setup()
			const eva = s.connect('eva')
			s.hub().restart()
			expect(eva.closed).toBe(LIVE_CLOSE.restart)
		})
	})
})
