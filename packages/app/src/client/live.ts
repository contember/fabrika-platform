// The page's one live connection (ADR-0105), without React: when it connects, what it answers the hub and what it tells
// the page's queries. The hub keeps the clock of the renewals; the page only answers, because a hidden one runs its
// timers once a minute. What the page shows is read again when the hub says that it changed (ADR-0106, `live-reads.ts`),
// and by the clock where nobody would say so.

import { LIVE_RENEW_PATH, LIVE_SOCKET_PATH } from '@fabrika/auth-core'
import { LIVE_CLOSE, LIVE_LIMITS, LIVE_PING, LIVE_PONG, LIVE_PROTOCOL, LIVE_PROTOCOL_PARAM, parseServerFrame } from '../live/protocol'
import type { PageConfig } from './browser-config'
import type { WhosePage } from './caller'
import { type LiveCall, LiveReads } from './live-reads'
import type { RpcFetch } from './transport'

/**
 * How the page learns that something it shows changed. `live`: the connection is open. `connecting`: it is being opened.
 * `polling`: there is none, and the visible queries are read every 15 s. `offline`: the browser has no network. `off`:
 * the page learns of nothing by itself, because its contract has no `realtime`, its visitor is not signed in, or the
 * session is over.
 */
export type LiveState = 'live' | 'connecting' | 'polling' | 'offline' | 'off'

export interface LiveStatus {
	readonly state: LiveState
	/** What the page shows is no older than this (ms since the epoch); `null` until its queries were read again once. */
	readonly syncedAt: number | null
	/** The application was deployed since this page loaded, so a reload brings another version of it. */
	readonly newVersion: boolean
	/** The open connection's id, for `ctx.live.close(person, { connection })`; `null` while none is open. */
	readonly connection: string | null
}

export const POLL_MS = 15_000
/** The first try after a connection is at a random moment within this, so the pages a deploy dropped do not all come at once. */
const SOON_MS = 3_000
/** A hub that ended a connection, or that has just started, takes nobody back until the difference of two clocks is over. */
const TAKEN_BACK_MS = LIVE_LIMITS.clocksMs
/** The wait after the first, second and third failure in a row, and after every later one. */
const WAITS_MS: readonly number[] = [5_000, 15_000, 30_000]
const LATER_MS = 60_000
/** From this failure on the page says that it polls. */
const FAILURES_TO_POLL = 3
/** A connection that lasted this long was no failure. */
const STEADY_MS = 30_000
/** How long the hub may take to say hello. */
const HELLO_MS = 10_000
/** How long the proxy may take to say whose the page is. */
const WHOSE_MS = 10_000
/** How long it may take to answer a ping when the page comes back to a connection that may be dead. */
const ANSWER_MS = 5_000
/** The hub speaks at least once in this time, to ask for a renewal; a connection that says nothing is gone. */
const SILENCE_MS = LIVE_LIMITS.admittedMs + 10_000
/** A round of reads that a sign-in redirect left open does not stop the next one for ever. */
const ROUND_MS = 60_000

export interface LiveSocketEvents {
	open(): void
	message(text: string): void
	close(code: number): void
}

export interface LiveSocket {
	send(text: string): void
	close(): void
}

/** The page the connection belongs to: `window` in a browser. */
export interface LivePage {
	online(): boolean
	visible(): boolean
	/** Calls `changed` when either may have changed, with `true` when the browser brought the whole page back. */
	listen(changed: (restored: boolean) => void): () => void
}

export interface LiveClock {
	/** Counts the time that passes: it is not set back. */
	now(): number
	/** What the person's clock says of a moment of `now`, where that is not the same (ms since the epoch). */
	date?(at: number): number
	/** Runs once after `ms`, unless the answered function is called before. */
	after(ms: number, run: () => void): () => void
}

/** What the page shows, as the connection may touch it. */
export interface LiveQueries {
	/**
	 * Reads what the page shows again, behind the view; true when all of it was answered. A refusal is an answer, and takes
	 * away what it refuses. `again` reads also what a missing sign-in refused. `due` says of a key that `reading` was asked
	 * for whether it is to be read now; the page is told of the others, or they are being read. A store that asks it does so
	 * for everything it shows, and before it answers.
	 */
	refresh(again: boolean, due: (key: string) => boolean): Promise<boolean>
	/**
	 * Like `wipe`, of what `key` shows only: the access it was read with ended by itself. So it may for a key that the store
	 * names no more. Without it everything is wiped.
	 */
	drop?(key: string): void
	/**
	 * Drops everything the page read, and asks again for what it shows. The person may read none of it any more, so an
	 * answer to a request from before must not bring it back.
	 */
	wipe(): void
	/** An answer named another person: called right before the `wipe` that follows from it. */
	another?(): void
	/**
	 * Whose the page is by now: another person may have signed in in the same browser. Asked for when a connection or the
	 * person comes back, and before each round of a page without a connection.
	 */
	whose?(): Promise<WhosePage>
	/**
	 * Learns the person whom no read of the caller document named yet, with each round of the clock while nothing says that
	 * the page may be another person's. `again` where somebody signed in since.
	 */
	named?(again: boolean): Promise<void>
}

export interface LivePorts {
	readonly fetch: RpcFetch
	readonly connect: (path: string, events: LiveSocketEvents) => LiveSocket
	readonly page: LivePage
	readonly clock: LiveClock
	readonly random: () => number
}

interface Link {
	readonly socket: LiveSocket
	/** The hub's id of it, from its hello. */
	id: string | null
	openedAt: number
	heardAt: number
	renewing: boolean
	/** Ends the wait for the hub's next word. */
	heard: () => void
}

/** Why the page does not simply try again. */
type Parked = 'signed-out' | 'superseded' | 'outdated'

const OFF: LiveStatus = Object.freeze({ state: 'off', syncedAt: null, newVersion: false, connection: null })
const NOTHING = (): void => {}

export class LiveClient {
	status: LiveStatus = OFF
	readonly #listeners = new Set<() => void>()
	/** One `start`, until it is stopped: an answer that comes to an older one is dropped. */
	run: Run | null = null

	/** Hears every frame that is about nothing the page read; `presence.ts` sets it, on a page that shows who else is there. */
	others: ((text: string) => void) | null = null
	/** What the page showed of anybody else goes with what it read. */
	wiped: (() => void) | null = null
	/** The person is not to be seen by the others. */
	hides = false

	constructor(private readonly queries: LiveQueries) {}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener)
		return () => this.#listeners.delete(listener)
	}

	/** What a read of what `key` shows hands to its request; `more` for one that adds to it. */
	reading(key: string, more = false): { readonly live?: LiveCall } {
		return this.run?.reading(key, more) ?? {}
	}

	/** What a write of the page hands to its request. */
	writing(): { readonly live?: LiveCall } {
		return this.run?.writing() ?? {}
	}

	/**
	 * The page will learn of changes, though its config did not say yet how: what it reads until then asks for a grant too,
	 * or it would be read a second time for one.
	 */
	expect(ports: LivePorts): void {
		this.run ??= this.#made(ports)
	}

	/** Learns of nothing more, also where the config did not say yet how. */
	stop(): void {
		this.run?.stop()
		this.run = null
	}

	#made(ports: LivePorts): Run {
		return new Run(
			ports,
			this.queries,
			(status) => {
				this.status = status
				for (const listener of [...this.#listeners]) listener()
			},
			(text) => this.others?.(text),
			() => this.wiped?.(),
			() => this.hides,
		)
	}

	/** Learns of changes the way `config` says, until the answered function is called. */
	start(config: Pick<PageConfig, 'live' | 'looks' | 'release'>, ports: LivePorts): () => void {
		const waiting = this.run?.mode === null ? this.run : null
		if (waiting === null || config.live === undefined) this.run?.stop()
		this.run = null
		if (config.live === undefined) return NOTHING
		const run = waiting ?? this.#made(ports)
		this.run = run
		run.begin(config.live, config.release, config.looks)
		return () => {
			if (this.run !== run) return
			this.run = null
			run.stop()
		}
	}
}

class Run {
	/** `null` until the config said how. */
	mode: 'socket' | 'poll' | null = null
	#release: string | null = null
	#stopped = false
	#status = OFF
	#link: Link | null = null
	#failures = 0
	/** How many times in a row the hub refused the page as one whose access ended, without a hello between. */
	#removals = 0
	#parked: Parked | null = null
	/** The hub said hello before, so the next hello is after a gap. */
	#greeted = false
	#newVersion = false
	/** The hub wants to know whether the person looks at the page. */
	#looks = false
	/** By the page's clock. */
	#syncedAt: number | null = null
	/** The round of reads under way that began last, and whether its store asked for the keys one by one. */
	#round: { readonly at: number; asks: boolean } | null = null
	/** The page was without a connection or was not looked at, so it may be another person's by now. */
	#doubt = false
	#asking: Promise<void> | null = null
	/** Somebody signed in where nobody was, and what was refused is to be read again. */
	#signedIn = false
	#cancelAsk = NOTHING
	#online: boolean
	#visible: boolean
	#cancelRetry = NOTHING
	#cancelTick = NOTHING
	#cancelAnew: (() => void) | null = null
	#unlisten = NOTHING
	readonly #reads: LiveReads

	constructor(
		readonly ports: LivePorts,
		private readonly queries: LiveQueries,
		private readonly publish: (status: LiveStatus) => void,
		private readonly others: (text: string) => void,
		private readonly wiped: () => void,
		private readonly hides: () => boolean,
	) {
		this.#online = ports.page.online()
		this.#visible = ports.page.visible()
		this.#reads = new LiveReads({
			clock: ports.clock,
			random: ports.random,
			hears: () => this.#link !== null && this.#link.id !== null && !this.#silent(this.#link),
			asks: () => this.#state() !== 'polling',
			send: (frame) => this.say(JSON.stringify(frame)),
			read: (keys) => {
				// What a page nobody looks at missed is read when they come back.
				if (!this.#visible || !this.#online) return
				if (this.#doubt || this.#asking !== null) void this.#read(false)
				else void queries.refresh(false, (key) => keys.has(key))
			},
			another: () => {
				queries.another?.()
				this.#wipe()
			},
			drop: (keys) => {
				if (queries.drop === undefined) this.#wipe()
				else for (const key of keys) queries.drop(key)
			},
		})
	}

	reading(key: string, more: boolean): { readonly live: LiveCall } {
		return { live: this.#reads.reading(key, more) }
	}

	writing(): { readonly live: LiveCall } {
		return { live: this.#reads.writing() }
	}

	begin(mode: 'socket' | 'poll', release: string | null, looks = false): void {
		this.#looks = looks
		this.mode = mode
		this.#release = release
		this.#online = this.ports.page.online()
		this.#visible = this.ports.page.visible()
		this.#unlisten = this.ports.page.listen((restored) => this.#pageChanged(restored))
		this.#tickLater()
		this.#connect()
		this.#told()
	}

	stop(): void {
		this.#stopped = true
		this.#reads.stop()
		this.#unlisten()
		this.#cancelTick()
		this.#cancelAnew?.()
		this.#cancelRetry()
		this.#cancelAsk()
		const link = this.#link
		this.#link = null
		link?.heard()
		link?.socket.close()
		if (this.mode !== null) this.publish(OFF)
	}

	say(text: string): void {
		this.#link?.socket.send(text)
	}

	/**
	 * Tells the hub, where it wants to know, whether the person looks at the page, and whether the others may see them. One
	 * that did not greet the page yet is told once it does.
	 */
	seen(): void {
		if (this.#looks && this.#link !== null && this.#link.id !== null) {
			this.say(JSON.stringify({ type: 'page', visible: this.#visible, ...(this.hides() ? { hidden: true } : {}) }))
		}
	}

	/** When the hub was last heard, by the page's clock. */
	get heardAt(): number | undefined {
		return this.#link?.heardAt
	}

	#told(): void {
		if (this.#stopped) return
		const next: LiveStatus = {
			state: this.#state(),
			syncedAt: this.#syncedAt === null ? null : this.ports.clock.date?.(this.#syncedAt) ?? this.#syncedAt,
			newVersion: this.#newVersion,
			connection: this.#link?.id ?? null,
		}
		const { state, syncedAt, newVersion, connection } = this.#status
		if (state === next.state && syncedAt === next.syncedAt && newVersion === next.newVersion && connection === next.connection) return
		this.#status = Object.freeze(next)
		this.publish(this.#status)
	}

	#state(): LiveState {
		if (!this.#online) return 'offline'
		if (this.#parked === 'signed-out') return 'off'
		if (this.#link !== null && this.#link.id !== null) return 'live'
		return this.mode === 'poll' || this.#parked !== null || this.#failures >= FAILURES_TO_POLL ? 'polling' : 'connecting'
	}

	// The clock of the visible queries.

	#tickLater(): void {
		this.#cancelTick = this.ports.clock.after(POLL_MS, () => {
			this.#tickLater()
			// Without a network nothing else looks at it, and the timer may have stood still while the page slept.
			this.#reads.over()
			const link = this.#link
			if (link !== null && link.id !== null && this.#silent(link)) this.#lost(link)
			void this.#read(false)
		})
	}

	/**
	 * A round of reads. One that is under way does not stop it where the store asks for each key, since that leaves alone what
	 * is under way; else the next one waits for it, unless the person comes back or a gap may have hidden something (`atOnce`).
	 */
	async #read(again: boolean, atOnce = again): Promise<void> {
		const at = this.ports.clock.now()
		if (!this.#visible || !this.#online) return
		if (!atOnce && this.#round !== null && !this.#round.asks && at - this.#round.at < ROUND_MS) return
		const round = { at, asks: false }
		this.#round = round
		const whose = this.#whose()
		if (whose !== null) {
			await whose
			// Nobody looks at it any more; whoever comes back begins a round of their own.
			if (this.#stopped || !this.#visible || !this.#online) {
				if (this.#round === round) this.#round = null
				return
			}
		}
		const signedIn = this.#signedIn
		this.#signedIn = false
		// Whose page this is stays open where nobody answered; then only `whose` may say it.
		if (!this.#doubt) void this.queries.named?.(again || signedIn)
		const heardAt = this.#link?.heardAt ?? at
		const asked = new Set<string>()
		const [told, underWay] = [new Set<string>(), new Set<string>()]
		const whole = await this.queries.refresh(again || signedIn, (key) => {
			round.asks = true
			asked.add(key)
			const state = this.#reads.state(key)
			if (state === 'told') told.add(key)
			if (state === 'under way') underWay.add(key)
			return state === 'due'
		})
		if (this.#stopped) return
		if (this.#round === round) this.#round = null
		// What was under way may still end in the refusal of before.
		if (signedIn && underWay.size > 0) this.#signedIn = true
		// A store that does not ask reads everything each time, and nobody knows what it shows no more.
		if (asked.size > 0) this.#reads.only(asked, at)
		if (whole && underWay.size === 0 && (told.size === 0 || this.#reads.complete)) {
			const since = told.size === 0 ? at : Math.min(at, heardAt)
			// A round that began before another may end after it.
			this.#syncedAt = Math.max(this.#syncedAt ?? since, since)
		}
		this.#told()
	}

	/**
	 * Nothing more is put on a page that may be another person's before that is known, and then nothing of the one before
	 * stays. An open connection answers for its person: the hub has the proxy asked again, and a renewal finds it gone. Where
	 * nobody answers the page goes on; the next answer with a grant says whose it is too (`live-reads.ts`).
	 */
	#whose(): Promise<void> | null {
		const { whose } = this.queries
		if (whose === undefined || (!this.#doubt && this.#link !== null && this.#link.id !== null)) return this.#asking
		const ask = async (): Promise<void> => {
			do {
				this.#doubt = false
				const answer = await this.#inTime(whose.call(this.queries))
				if (this.#stopped) return
				if (answer === null) {
					this.#doubt = true
					return
				}
				if (answer === 'another') this.#wipe()
				if (answer === 'signed in') this.#signedIn = true
			} while (this.#doubt)
		}
		return this.#asking ??= ask().finally(() => {
			this.#asking = null
		})
	}

	/** `null` where `answer` does not come in time, whatever became of the request. */
	#inTime(answer: Promise<WhosePage>): Promise<WhosePage> {
		return new Promise((resolve) => {
			const cancel = this.ports.clock.after(WHOSE_MS, () => resolve(null))
			this.#cancelAsk = cancel
			const settle = (whose: WhosePage): void => {
				cancel()
				resolve(whose)
			}
			answer.then(settle, () => settle(null))
		})
	}

	/**
	 * A hub that was replaced remembers nothing from before it, and one that ended the person's access takes nothing read
	 * before that; either to the difference of two clocks. So what was refused is read once more after that, and not at once.
	 */
	#readAnew(): void {
		if (this.#cancelAnew !== null) return
		this.#cancelAnew = this.ports.clock.after(LIVE_LIMITS.clocksMs + this.ports.random() * SOON_MS, () => {
			this.#cancelAnew = null
			void this.#read(false)
		})
	}

	/** Whether the hub said nothing for so long that the connection is gone. */
	#silent(link: Link): boolean {
		return this.ports.clock.now() - link.heardAt > SILENCE_MS
	}

	/** Nothing the page read stays, nor what a request brings that is under way. */
	#wipe(): void {
		this.#reads.clear()
		this.queries.wipe()
		this.wiped()
	}

	// The page.

	#pageChanged(restored: boolean): void {
		const online = this.ports.page.online()
		const visible = this.ports.page.visible()
		const back = restored || (online && !this.#online) || (visible && !this.#visible)
		this.#online = online
		this.#visible = visible
		this.seen()
		// Its timers may have stood still.
		if (visible) this.#reads.over()
		if (back && online) {
			const link = this.#link
			// Another person may have signed in meanwhile, and the hub has the proxy asked only once a minute.
			this.#doubt = true
			void this.#read(true)
			// A connection may have died while the page slept, and the browser does not always know.
			if (link === null) this.#connect()
			else if (link.id !== null) this.#ask(link)
		}
		this.#told()
	}

	/** Asks the hub for a word, and gives the connection up when none comes. */
	#ask(link: Link): void {
		link.heard()
		link.heard = this.ports.clock.after(ANSWER_MS, () => this.#lost(link))
		link.socket.send(LIVE_PING)
	}

	// The connection.

	#connect(): void {
		this.#cancelRetry()
		this.#cancelRetry = NOTHING
		if (this.#stopped || this.mode === 'poll' || this.#link !== null || !this.#online || this.#parked === 'outdated') return
		// A person with too many pages open keeps the ones they look at.
		if (this.#parked !== null && !this.#visible) return
		if (this.#parked === 'superseded') this.#parked = null
		const now = this.ports.clock.now()
		let link: Link | null = null
		const mine = (act: (own: Link) => void) => (): void => {
			if (link !== null && link === this.#link) act(link)
		}
		let socket: LiveSocket
		try {
			socket = this.ports.connect(`${LIVE_SOCKET_PATH}?${LIVE_PROTOCOL_PARAM}=${LIVE_PROTOCOL}`, {
				// Spoken at once: the runtime may otherwise hold back the hub's close until its object leaves memory.
				open: mine((own) => own.socket.send(LIVE_PING)),
				message: (text) => mine((own) => this.#heard(own, text))(),
				close: (code) => mine((own) => this.#closed(own, code))(),
			})
		} catch {
			void this.#unreached()
			return
		}
		link = { socket, id: null, openedAt: now, heardAt: now, renewing: false, heard: this.ports.clock.after(HELLO_MS, mine((own) => this.#lost(own))) }
		this.#link = link
	}

	#retry(ms: number): void {
		this.#cancelRetry()
		this.#cancelRetry = this.ports.clock.after(ms, () => {
			this.#connect()
			this.#told()
		})
	}

	#retryByFailures(leastMs = 0): void {
		const wait = this.#failures === 0 ? null : WAITS_MS[this.#failures - 1] ?? LATER_MS
		this.#retry(leastMs + (wait === null ? this.ports.random() * SOON_MS : wait * (0.75 + this.ports.random() / 2)))
		this.#told()
	}

	#heard(link: Link, text: string): void {
		link.heardAt = this.ports.clock.now()
		if (link.id !== null) link.heard()
		if (text === LIVE_PONG) return
		const parsed = parseServerFrame(text)
		if (parsed.kind !== 'frame') {
			this.others(text)
			return
		}
		const frame = parsed.frame
		switch (frame.type) {
			case 'hello': {
				link.heard()
				link.id = frame.connection
				const signedIn = this.#parked === 'signed-out'
				const gap = this.#greeted
				this.#parked = null
				this.#removals = 0
				this.#greeted = true
				this.seen()
				if (frame.version !== null && this.#release !== null && frame.version !== this.#release) this.#newVersion = true
				// An external person is not told that something changed while they were away. The hub tells anybody else what did
				// since each read, once it is shown the grants; what has none is read now.
				if (gap && frame.cursor === undefined) this.#reads.unknown()
				this.#reads.connected(frame.connection)
				if (signedIn || gap || (this.#failures > 0 && this.queries.whose !== undefined)) {
					this.#doubt = true
					void this.#read(signedIn, true)
				}
				break
			}
			case 'renew':
				void this.#renew(link)
				break
			case 'access':
				this.#wipe()
				break
			case 'changed':
				this.#reads.changed(frame.topics, frame.origin)
				break
			case 'stale':
				this.#reads.refused(frame.grants)
				this.#readAnew()
				break
			case 'full':
				this.#reads.refused(frame.grants)
				break
			case 'reset':
				this.#reads.unknown()
				void this.#read(false, true)
				break
			case 'expired':
				this.#reads.expired(frame.topics)
				break
			default:
				// What only the answer to a `resume` brings: this page shows its grants anew instead, which are as many bytes and
				// no second way to miss something.
				break
		}
		this.#told()
	}

	async #renew(link: Link): Promise<void> {
		if (link.renewing || link.id === null) return
		link.renewing = true
		const answer = await this.#renewal(link.id)
		link.renewing = false
		if (link !== this.#link) return
		if (answer === 'refused') this.#signedOut()
		else if (answer === 'gone') {
			// Over, or no longer this person's, as after another sign-in in the same browser.
			this.#wipe()
			this.#lost(link)
		}
	}

	/** The one request a connection lives on, which the proxy decides as it decides any other of the page. */
	async #renewal(connection: string): Promise<'renewed' | 'refused' | 'gone' | 'unanswered'> {
		try {
			const response = await this.ports.fetch(LIVE_RENEW_PATH, {
				method: 'POST',
				credentials: 'same-origin',
				headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
				body: JSON.stringify({ connection }),
				signal: AbortSignal.timeout(HELLO_MS),
			})
			void response.body?.cancel().catch(NOTHING)
			if (response.ok) return 'renewed'
			if (response.status === 401 || response.status === 403) return 'refused'
			return response.status === 404 ? 'gone' : 'unanswered'
		} catch {
			return 'unanswered'
		}
	}

	/** Gives up a connection that the browser still holds. */
	#lost(link: Link): void {
		if (link !== this.#link) return
		this.#closed(link, 1006)
		link.socket.close()
	}

	#closed(link: Link, code: number): void {
		link.heard()
		this.#link = null
		if (code === LIVE_CLOSE.version) {
			this.#parked = 'outdated'
			this.#newVersion = true
			this.#told()
			return
		}
		if (code === LIVE_CLOSE.superseded) {
			// Its place is for the page the person looks at: this one asks for it when they come back to it.
			this.#parked = 'superseded'
			this.#told()
			return
		}
		if (code === LIVE_CLOSE.removed) {
			// Also before a hello: what the page shows may be from before the application took the access away. Refused again, as
			// when the clocks differ by more, the page waits longer each time and only reads: it was emptied once, and every
			// request was decided since.
			if (this.#removals === 0) this.#wipe()
			else void this.#read(false)
			const longer = this.#removals === 0 ? 0 : WAITS_MS[this.#removals - 1] ?? LATER_MS
			this.#removals++
			this.#retry(TAKEN_BACK_MS + longer + this.ports.random() * SOON_MS)
			this.#told()
			return
		}
		if (link.id === null) {
			void this.#unreached()
			return
		}
		this.#failures = this.ports.clock.now() - link.openedAt >= STEADY_MS ? 0 : this.#failures + 1
		this.#retryByFailures(code === LIVE_CLOSE.restart ? TAKEN_BACK_MS : 0)
	}

	/** No hello came. A browser does not say why a handshake failed, so the page asks the proxy with a request. */
	async #unreached(): Promise<void> {
		const answer = await this.#renewal('none')
		if (this.#stopped || this.#link !== null) return
		if (answer === 'refused') {
			this.#signedOut()
			return
		}
		this.#failures++
		this.#retryByFailures()
	}

	/** The proxy admits this page no more: nothing it read stays, and what it shows is asked for again, which offers the sign-in. */
	#signedOut(): void {
		const link = this.#link
		this.#link = null
		link?.heard()
		link?.socket.close()
		if (this.#parked !== 'signed-out') {
			this.#parked = 'signed-out'
			this.#wipe()
		}
		this.#retry(LATER_MS)
		this.#told()
	}
}

/**
 * The time that passes: by the person's clock, which goes on while the computer sleeps, and by how long the page ran where
 * that clock was set back.
 */
export function steadyClock(date: () => number, ran: () => number): Required<Pick<LiveClock, 'now' | 'date'>> {
	let [lastDate, lastRan, ahead] = [date(), ran(), 0]
	return {
		now() {
			const [nextDate, nextRan] = [date(), ran()]
			const back = nextRan - lastRan - (nextDate - lastDate)
			// The two differ by a little at any time.
			if (back > 1_000) ahead += back
			;[lastDate, lastRan] = [nextDate, nextRan]
			return nextDate + ahead
		},
		date: (at) => at - ahead,
	}
}

/** The ports of a browser's page. */
export function browserPorts(page: Window, fetch: RpcFetch): LivePorts {
	return {
		fetch,
		random: Math.random,
		clock: {
			...steadyClock(Date.now, () => performance.now()),
			after(ms, run) {
				const timer = setTimeout(run, ms)
				return () => clearTimeout(timer)
			},
		},
		page: {
			online: () => page.navigator.onLine,
			visible: () => page.document.visibilityState !== 'hidden',
			listen(changed) {
				const any = (): void => changed(false)
				const shown = (event: PageTransitionEvent): void => changed(event.persisted)
				page.addEventListener('online', any)
				page.addEventListener('offline', any)
				page.addEventListener('pageshow', shown)
				page.document.addEventListener('visibilitychange', any)
				return () => {
					page.removeEventListener('online', any)
					page.removeEventListener('offline', any)
					page.removeEventListener('pageshow', shown)
					page.document.removeEventListener('visibilitychange', any)
				}
			},
		},
		connect(path, events) {
			const url = new URL(path, page.location.href)
			url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:'
			const socket = new WebSocket(url)
			socket.addEventListener('open', () => events.open())
			socket.addEventListener('message', (event) => {
				if (typeof event.data === 'string') events.message(event.data)
			})
			socket.addEventListener('close', (event) => events.close(event.code))
			return {
				send(text) {
					if (socket.readyState === WebSocket.OPEN) socket.send(text)
				},
				close: () => socket.close(),
			}
		},
	}
}
