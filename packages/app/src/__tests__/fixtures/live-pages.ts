// Pages of a test that hold a live connection (ADR-0105) over a real socket, and what every place a hub runs in must do
// for them: `hubSuite` runs over a Bun process and over a Durable Object in workerd.

import { LIVE_SOCKET_PATH } from '@fabrika/auth-core'
import { afterEach, describe, expect, test } from 'bun:test'
import { type LiveGrant, LiveKeys } from '../../live/grant'
import type { LiveCaller } from '../../live/hub'
import type { LivePort } from '../../live/port'
import { LIVE_CLOSE, LIVE_LIMITS, LIVE_PING, LIVE_PONG, parseServerFrame, type ServerFrame } from '../../live/protocol'
import { openSocket } from '../workerd-server'
import { decidedSince } from './live-admitted'

export { decidedSince }

export const liveKey = (fill: number) => Buffer.alloc(32, fill)
export const keys = new LiveKeys([liveKey(7)], '')

export const caller = (principal: string, more: Partial<LiveCaller> = {}): LiveCaller => ({
	principal,
	external: false,
	askedAt: decidedSince(),
	validUntil: Date.now() + 300_000,
	...more,
})

const cleanup: (() => unknown)[] = []
/** Runs when the test ends, in the reverse order. */
export const after = (undo: () => unknown): void => void cleanup.push(undo)
export const cleaned = async (): Promise<void> => {
	for (const undo of cleanup.splice(0).reverse()) await undo()
}

/** Where a page connects; `admitted` reads it. */
export const address = (origin: string, person: string, more = 'v=1'): string => `${origin}${LIVE_SOCKET_PATH}?person=${person}&${more}`

export class Page {
	readonly frames: ServerFrame[] = []
	/** Everything it was sent but the answers to its pings. */
	readonly texts: string[] = []
	#pongs = 0
	closed: number | null = null
	readonly socket: WebSocket

	constructor(target: string, headers: Record<string, string> = {}) {
		this.socket = openSocket(`ws://${target}`, headers)
		this.socket.addEventListener('message', (event) => {
			const text = String(event.data)
			if (text === LIVE_PONG) {
				this.#pongs++
				return
			}
			this.texts.push(text)
			const parsed = parseServerFrame(text)
			if (parsed.kind === 'frame') this.frames.push(parsed.frame)
		})
		this.socket.addEventListener('close', (event) => {
			this.closed = event.code
		})
		// As the browser client does: workerd ends the connection of a page that never spoke only when the object sleeps.
		this.socket.addEventListener('open', () => this.send(LIVE_PING))
		after(() => this.socket.close())
	}

	async next<T extends ServerFrame['type']>(type: T, ms?: number): Promise<Extract<ServerFrame, { type: T }>> {
		const is = (frame: ServerFrame): frame is Extract<ServerFrame, { type: T }> => frame.type === type
		return await until(() => {
			const at = this.frames.findIndex(is)
			const found = this.frames[at]
			if (found === undefined || !is(found)) return null
			this.frames.splice(0, at + 1)
			return found
		}, ms)
	}

	async ended(ms?: number): Promise<number> {
		return await until(() => this.closed, ms)
	}

	/** The hub ended it before it could say a word. */
	async refused(): Promise<void> {
		await until(() => this.socket.readyState === WebSocket.CLOSING || this.socket.readyState === WebSocket.CLOSED)
		expect(this.frames).toEqual([])
	}

	send(frame: object | string): void {
		this.socket.send(typeof frame === 'string' ? frame : JSON.stringify(frame))
	}

	/** Resolves once the hub answered everything sent before. */
	async settled(): Promise<void> {
		await until(() => this.#pongs > 0)
		const before = this.#pongs
		this.send(LIVE_PING)
		await until(() => this.#pongs > before)
	}
}

export async function until<T>(look: () => T | null | undefined | false | Promise<T | false>, ms = 5_000): Promise<T> {
	const end = Date.now() + ms
	for (;;) {
		const found = await look()
		if (found !== null && found !== undefined && found !== false) return found
		if (Date.now() > end) throw new Error('it did not happen in time')
		await Bun.sleep(5)
	}
}

// A hub refuses a grant older than its log less the clocks' difference, and these have only just started.
export const grantOf = (principal: string, names: readonly string[], more: Partial<LiveGrant> = {}, held = keys): string =>
	held.sign({
		principal,
		external: false,
		startedAt: Date.now() + LIVE_LIMITS.clocksMs + 1,
		until: Date.now() + 300_000,
		topics: held.topics(names),
		...more,
	})
export const changed = (id: string, names: readonly string[], held = keys) => ({
	ids: [id],
	topics: held.published(names),
	at: Date.now(),
	origin: null,
})

/** The first connection a place takes: a process serves nobody until it hears itself on its line. */
export async function connected(open: () => Page): Promise<Page> {
	let page = open()
	await until(() => {
		if (page.closed !== null) page = open()
		return page.frames.length > 0
	}, 20_000)
	return page
}

/** A page connected and listening to `names`. */
export async function listening(origin: string, person: string, names: readonly string[], held = keys) {
	const page = await connected(() => new Page(address(origin, person)))
	const hello = await page.next('hello')
	page.send({ type: 'sub', grants: [grantOf(person, names, {}, held)] })
	await page.settled()
	return { page, hello }
}

/** A place a hub runs in: it admits a handshake as `admitted` says. */
export interface Place {
	readonly origin: string
	readonly live: Pick<LivePort, 'renew' | 'remove' | 'publish'>
}

export function hubSuite(name: string, place: () => Place | Promise<Place>): void {
	describe(name, () => {
		afterEach(cleaned)

		test('serves a page: hello, what its grants cover and nothing else, and a ping', async () => {
			const { live, origin } = await place()
			const { page, hello } = await listening(origin, 'ada', ['tasks@project:1'])
			expect(hello).toMatchObject({ v: 1, version: 'v1' })
			await live.publish(changed(Bun.randomUUIDv7(), ['tasks@project:2']))
			await live.publish(changed(Bun.randomUUIDv7(), ['tasks@project:1']))
			expect(await page.next('changed')).toMatchObject({ topics: keys.topics(['tasks@project:1']) })
			await page.settled()
			expect(page.texts).toHaveLength(2)
		})

		test('ends a connection as the hub says, and counts it no more', async () => {
			const { live, origin } = await place()
			const { page, hello } = await listening(origin, 'ada', ['a'])
			const { page: second, hello: named } = await listening(origin, 'ada', ['a'])
			const { page: other } = await listening(origin, 'bob', ['a'])
			expect(await live.renew(hello.connection, caller('bob'))).toBe(false)
			expect(await live.renew(hello.connection, caller('ada'))).toBe(true)
			await live.remove([{ principal: 'bob', connection: named.connection }, { principal: 'ada', connection: named.connection }], Date.now())
			expect(await second.ended()).toBe(LIVE_CLOSE.removed)
			expect(page.closed).toBeNull()
			await live.remove([{ principal: 'ada' }], Date.now())
			expect(await page.ended()).toBe(LIVE_CLOSE.removed)
			expect(await live.renew(hello.connection, caller('ada'))).toBe(false)
			await live.publish(changed(Bun.randomUUIDv7(), ['a']))
			await other.next('changed')
			expect(page.frames.map((frame) => frame.type)).toEqual(['cursor'])
		})

		test('takes no handshake that was decided before its person was sent away', async () => {
			const { live, origin } = await place()
			await listening(origin, 'ada', ['a'])
			await Bun.sleep(5)
			const at = Date.now()
			await live.remove([{ principal: 'eva' }], at)
			// The clock that decided it may be ahead of the one that ended the person.
			for (const ahead of [0, LIVE_LIMITS.clocksMs]) await new Page(address(origin, 'eva', `v=1&asked=${at + ahead}`)).refused()
			const { page } = await listening(origin, 'eva', ['a'])
			// One that comes late is about nothing the proxy admitted since.
			await live.remove([{ principal: 'eva' }], at - LIVE_LIMITS.clocksMs)
			await page.settled()
			expect(page.closed).toBeNull()
		})

		test('ends one that breaks the protocol, speaks another, or sends more than a frame may hold', async () => {
			const { origin } = await place()
			const { page } = await listening(origin, 'ada', ['a'])
			page.send('{')
			expect(await page.ended()).toBe(LIVE_CLOSE.protocol)
			await new Page(address(origin, 'ada', 'v=0')).refused()
			const { page: large } = await listening(origin, 'ada', ['a'])
			large.send('x'.repeat(LIVE_LIMITS.frameBytes + 1))
			await large.ended()
		})

		test('ends a connection whose token ended, with nobody asking', async () => {
			const { origin } = await place()
			const page = new Page(address(origin, 'ada', 'v=1&lives=300'))
			await page.next('hello')
			expect(await page.ended()).toBe(LIVE_CLOSE.expired)
		})

		test('closes the oldest connection of a person who opens one too many', async () => {
			const { origin } = await place()
			const pages: Page[] = []
			for (let index = 0; index < LIVE_LIMITS.connectionsPerPerson; index++) {
				const page = await connected(() => new Page(address(origin, 'ada')))
				pages.push(page)
			}
			const last = await connected(() => new Page(address(origin, 'ada')))
			expect(await pages[0]?.ended()).toBe(LIVE_CLOSE.superseded)
			await last.settled()
			expect(pages.filter((page) => page.closed !== null)).toHaveLength(1)
		})

		test('keeps the most a connection may hold, and tells it of any of it', async () => {
			const { live, origin } = await place()
			const page = await connected(() => new Page(address(origin, 'ada')))
			const each = LIVE_LIMITS.topicsPerConnection / LIVE_LIMITS.grantsPerConnection
			const names = (grant: number) => Array.from({ length: each }, (_, topic) => `t${grant}.${topic}`)
			// Each at a time of its own, so that no two are kept as one.
			const until = Date.now() + 300_000
			const grants = Array.from({ length: LIVE_LIMITS.grantsPerConnection }, (_, grant) => grantOf('ada', names(grant), { until: until + grant }))
			for (let at = 0; at < grants.length; at += 25) page.send({ type: 'sub', grants: grants.slice(at, at + 25) })
			await page.settled()
			await live.publish(changed(Bun.randomUUIDv7(), names(LIVE_LIMITS.grantsPerConnection - 1)))
			expect((await page.next('changed')).topics).toHaveLength(each)
			page.send({ type: 'sub', grants: [grantOf('ada', ['one more'])] })
			expect((await page.next('full')).grants).toHaveLength(1)
		})

		test('answers a request that is no handshake 426', async () => {
			const { origin } = await place()
			expect((await fetch(`http://${address(origin, 'ada')}`)).status).toBe(426)
		})
	})
}
