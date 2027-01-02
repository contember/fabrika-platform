// The one hub of an environment for tests of what reaches a page (ADR-0106): real, with pages that keep the frames they
// were sent and one way to the hub for each process of the application, which a test may hold up.

import { expect } from 'bun:test'
import type { LiveSocket, LiveSocketEvents } from '../../client/live'
import { LiveKeys } from '../../live/grant'
import { type HubSocket, type LiveCaller, type LiveChange, type LiveConnection, type LiveEnd, LiveHub } from '../../live/hub'
import { type ChangeLog, MemoryChangeLog } from '../../live/log'
import type { LivePort } from '../../live/port'
import { LIVE_PING, parseServerFrame, type ServerFrame } from '../../live/protocol'
import type { RoomRules } from '../../live/rooms'

/** `FABRIKA_LIVE_KEYS` of the environment. */
export const KEY = Buffer.alloc(32, 5).toString('base64url')
/** They of the application whose contract has this digest: a grant is good only under the one it was decided by. */
export const keysUnder = (contract: string): LiveKeys => new LiveKeys([Buffer.from(KEY, 'base64url')], contract)
export const keys = keysUnder('')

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

	heardAt(): number | null {
		return null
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
	readonly #sockets: HubSocket[] = []
	readonly #log: () => ChangeLog
	#hub: LiveHub
	ahead = 0

	/** `log` opens the hub's memory, as it does whenever it starts. `own` are the keys of the deployed release. */
	constructor(
		log: () => ChangeLog = () => new MemoryChangeLog(Date.now() - 60_000),
		private own = keys,
		private readonly rules: RoomRules | null = null,
	) {
		this.#log = log
		this.#hub = this.#started()
	}

	#open(): HubSocket[] {
		return [...this.#pages, ...this.#sockets].filter(({ open }) => open)
	}

	#started(): LiveHub {
		return new LiveHub({
			sockets: (principal) => this.#open().filter((one) => principal === undefined || one.connection().principal === principal),
			socket: (connection) => this.#open().find((one) => one.connection().id === connection) ?? null,
			log: this.#log(),
			// A page's change is told at once; only what a room waits for comes by itself.
			wake: (at) => {
				if (this.rules !== null) setTimeout(() => this.#hub.tick(), Math.max(0, at - Date.now())).unref()
			},
			keys: this.own,
			now: () => this.now(),
			release: null,
			rules: () => this.rules,
		})
	}

	/** It slept, and knows of its pages by what is kept beside each. A deploy starts it anew over the memory it had, with keys of its own. */
	restart(own = this.own): void {
		this.own = own
		this.#hub = this.#started()
	}

	now(): number {
		return Date.now() + this.ahead
	}

	/** A page of `principal` that shows what `topics` are of, or shows `grant` once more. */
	page(principal: string, topics: readonly string[], grant?: string, external = false): Page {
		const now = this.now()
		let page: Page | null = null
		this.#hub.open({ principal, external, askedAt: now, validUntil: now + 300_000 }, '1', (connection) => {
			page = new Page(connection, this.wire)
			this.#pages.push(page)
			return page
		})
		const opened = this.#pages.at(-1)
		if (page === null || opened === undefined) throw new Error('not accepted')
		opened.grant = grant ?? this.own.sign({ principal, external, startedAt: now, until: now + 300_000, topics: this.own.topics(topics) })
		if (grant !== undefined || topics.length > 0) this.show(opened, opened.grant)
		expect(opened.heard()).toMatchObject([{ type: 'hello' }, ...(grant === undefined ? [] : [{ type: 'stale' }])])
		return opened
	}

	/** The socket of a page of the client's own, as its browser opens it: the hub's words come a moment later. */
	connect(principal: string, external: boolean, events: LiveSocketEvents): LiveSocket {
		const soon = (run: () => void): void => void setTimeout(run, 1)
		let open = true
		let kept: LiveConnection | null = null
		const socket: HubSocket = {
			get open() {
				return open
			},
			connection: () => {
				if (kept === null) throw new Error('not accepted')
				return kept
			},
			keep: (connection) => {
				kept = connection
			},
			heardAt: () => null,
			send: (text) => {
				this.wire.push(text)
				soon(() => events.message(text))
			},
			close: (code) => {
				open = false
				soon(() => events.close(code))
			},
		}
		soon(() => {
			const now = this.now()
			events.open()
			this.#hub.open({ principal, external, askedAt: now, validUntil: now + 300_000 }, '1', (connection) => {
				kept = connection
				this.#sockets.push(socket)
				return socket
			})
		})
		return {
			send: (text) => void soon(() => open && kept !== null && text !== LIVE_PING && this.#hub.message(socket, text)),
			close: () => {
				open = false
			},
		}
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

	visible = async (principals: readonly string[]) => this.hub().visible(principals)

	async publish(change: LiveChange): Promise<void> {
		this.calls.push('publish')
		await this.before('publish')
		this.hub().publish(change)
	}
}
