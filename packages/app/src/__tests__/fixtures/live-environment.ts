// The one hub of an environment for tests of what reaches a page (ADR-0106): real, with pages that keep the frames they
// were sent and one way to the hub for each process of the application, which a test may hold up.

import { expect } from 'bun:test'
import { LiveKeys } from '../../live/grant'
import { type HubSocket, type LiveCaller, type LiveChange, type LiveConnection, type LiveEnd, LiveHub } from '../../live/hub'
import { type ChangeLog, MemoryChangeLog } from '../../live/log'
import type { LivePort } from '../../live/port'
import { parseServerFrame, type ServerFrame } from '../../live/protocol'

/** `FABRIKA_LIVE_KEYS` of the environment. */
export const KEY = Buffer.alloc(32, 5).toString('base64url')
export const keys = new LiveKeys([Buffer.from(KEY, 'base64url')])

export class Page implements HubSocket {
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
export class Environment {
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
		if (grant !== undefined || topics.length > 0) this.show(opened, opened.grant)
		expect(opened.heard()).toMatchObject([{ type: 'hello' }, ...(grant === undefined ? [] : [{ type: 'stale' }])])
		return opened
	}

	/** `page` shows an answer that carried `grant`. */
	show(page: Page, grant: string): void {
		this.#hub.message(page, JSON.stringify({ type: 'sub', grants: [grant] }))
	}

	/** What one process of the application tells the hub through. */
	port(): Line {
		return new Line(() => this.#hub)
	}
}

/** One process's way to the hub, which may be slow. */
export class Line implements LivePort {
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
