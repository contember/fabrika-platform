// Who else is there (ADR-0112), without React: the rooms this page is in, over the page's one live connection. A page that
// shows nobody imports none of it. Every window has a place of its own, and a page one for all that asks for the same
// room: the application decides whether it may be there, and the hub whom it is shown.

import { LIVE_JOIN_PATH } from '@fabrika/auth-core'
import type { z } from 'zod/v4'
import { LIVE_LIMITS, LIVE_PING } from '../live/protocol'
import { type Other, ROOM_WIRE, type RoomClientFrame, roomFrameSchema, type RoomTicket, roomTicketSchema } from '../live/room-protocol'
import type { LiveClient, LivePorts } from './live'

declare const roomState: unique symbol

/** A room of a contract as the page names it (`roomOf`): its name, and the types of its key and state. */
export interface Room<K, S> {
	readonly room: string
	readonly [roomState]?: { readonly key: K; readonly state: S }
}

type RoomsOf<C> = C extends { readonly surface: { readonly rooms: infer R } } ? R extends { readonly kind: string } ? never : R : never
/** The rooms the contract `C` declares. */
export type RoomName<C> = keyof RoomsOf<C> & string
type RoomIn<C, N> = N extends keyof RoomsOf<C> ? RoomsOf<C>[N] : never
type KeyIn<R> = R extends { readonly on: infer D extends string } ? { readonly [K in `${D}Id`]: string } : never
type StateIn<R> = R extends { readonly state: infer S extends z.ZodType } ? z.output<S> : never

/**
 * A room of the contract whose type is `C`: `const thread = roomOf<typeof contract>()('thread')` beside
 * `import type { contract } from '../fabrika.contract'`. It holds no value of the contract, so it bundles none of it.
 */
export function roomOf<C>(): <const N extends RoomName<C>>(name: N) => Room<KeyIn<RoomIn<C, N>>, StateIn<RoomIn<C, N>>> {
	return (name) => Object.freeze({ room: name })
}

/** Somebody else in a room: whose id it is, what they say of themselves, and since when they are there (ms since the epoch). */
export interface Present<S> {
	readonly principal: string
	readonly state: S
	readonly since: number
}

export interface PresenceOptions {
	/** The others are not told that this person is there: a support or an administration view. */
	readonly hidden?: boolean
}

/** One view's hold on a room. */
export interface RoomView<S> {
	/** The others, each person once; another array whenever something of it changed. Nobody while the page is not connected. */
	readonly others: readonly Present<S>[]
	/** Calls `listener` after every change of `others`, until the answered function is called. */
	readonly subscribe: (listener: () => void) => () => void
	/**
	 * Says of this person what the state is now, whole. It is sent once a second at most, the last one always; a field that
	 * expires lasts from the last time it was said, so a page says it again while it is so. What is said while the page is
	 * not connected is sent once it is, but for the fields that expire.
	 */
	readonly set: (state: S) => void
	/** Leaves, unless another view of the page is in the room. */
	readonly leave: () => void
}

/** Whoever has the application open, or had it a minute ago; this person too, unless they are hidden. */
export type Online = Omit<Present<never>, 'state'>
export type OnlineView = Pick<RoomView<never>, 'subscribe' | 'leave'> & { readonly online: readonly Online[] }

type State = Readonly<Record<string, unknown>>
type Asked = { readonly room: string; readonly key: Readonly<Record<string, string>> } | { readonly online: true }

/** The wait after a try in a row that brought no way in. */
const WAITS_MS: readonly number[] = [5_000, 15_000, 30_000]
const LATER_MS = 60_000
/** The hub that has just started, or ended somebody's access, lets nobody in until the difference of two clocks is over. */
const TAKEN_BACK_MS = LIVE_LIMITS.clocksMs + 500
/** At a random moment within this more, so that the pages of a room do not all ask at once. */
const SPREAD_MS = 3_000
/** The next grant is asked for this long before the last one ends. */
const RENEW_MS = 30_000
/** A view that goes and comes back, as one that React mounts again, stays. */
const LEAVE_MS = 100
const ANSWER_MS = 10_000
export const NOBODY: readonly Other[] = Object.freeze([])
const NOTHING = (): void => {}

interface Said {
	readonly value: State
	readonly at: number
	readonly connection: string | null
}

class Place {
	others: readonly Other[] = NOBODY
	readonly #views = new Set<{ readonly hidden: boolean; readonly listener: () => void }>()
	/** The room's id and grant once the application let the page in; the connection it was shown to. */
	#ticket: RoomTicket | null = null
	#joined: string | null = null
	#asking = false
	#failures = 0
	#cancelAsk = NOTHING
	/** What the person said last, when, and over which connection. */
	#state: Said | null = null
	/** When the page said a state last, and what will say the next. */
	#saidAt = Number.NEGATIVE_INFINITY
	#cancelSay: (() => void) | null = null
	#cancelLeave = NOTHING
	/** What the hub was last told of whether the others are to see this person. */
	#shownHidden = false
	/** Whether a view hides them, or the last one did until the page has left. */
	hides = false

	constructor(private readonly presence: Presence, private readonly asked: Asked, private readonly over: () => void) {}

	get room(): string | null {
		return this.#joined === null ? null : this.#ticket?.room ?? null
	}

	enter(hidden: boolean, listener: () => void): () => void {
		const view = { hidden, listener }
		this.#cancelLeave()
		this.#views.add(view)
		this.#hide(this.#hidden)
		if (this.#joined !== null && this.#shownHidden !== this.#hidden) this.#show()
		this.connected()
		return () => {
			if (!this.#views.delete(view)) return
			if (this.#views.size === 0) this.#cancelLeave = this.presence.after(LEAVE_MS, () => this.#leave())
			else {
				if (this.#joined !== null && this.#shownHidden !== this.#hidden) this.#show()
				this.#hide(this.#hidden)
			}
		}
	}

	/** Said before the way into the room is asked for: whoever hides is not online for that long either. */
	#hide(hides: boolean): void {
		if (this.hides === hides) return
		this.hides = hides
		this.presence.hide()
	}

	get #hidden(): boolean {
		return [...this.#views].some((view) => view.hidden)
	}

	/** The page has a connection, another one, or none any more. */
	connected(): void {
		const { connection } = this.presence
		if (this.#joined !== null && this.#joined !== connection) {
			this.#out()
		}
		if (connection !== null && this.#joined === null) this.#ask()
	}

	heard(others: readonly Other[]): void {
		if (this.others === others) return
		this.others = others
		for (const { listener } of [...this.#views]) listener()
	}

	/** The hub says that the page is not in the room: each time in a row that it does, the page waits longer. */
	left(): void {
		this.#out()
		const longer = this.#failures === 0 ? 0 : WAITS_MS[this.#failures] ?? LATER_MS
		this.#failures++
		this.#askLater(Math.max(TAKEN_BACK_MS, longer) + this.presence.random() * SPREAD_MS)
	}

	/** The page may be another person's: whom the one before saw goes, and the way in is asked for anew. */
	wiped(): void {
		if (this.#joined === null) return
		this.#refused()
		this.#askLater(this.presence.random() * SPREAD_MS)
	}

	/** The hub said who is there, so the page is in the room. */
	seated(others: readonly Other[]): void {
		this.#failures = 0
		this.heard(others)
	}

	set(value: State): void {
		this.#state = { value, at: this.presence.now(), connection: this.presence.connection }
		if (this.#joined === null || this.#cancelSay !== null) return
		const wait = this.#saidAt + ROOM_WIRE.changeMs - this.presence.now()
		if (wait <= 0) this.#say()
		else this.#cancelSay = this.presence.after(wait, () => this.#say())
	}

	#say(): void {
		this.#cancelSay = null
		if (this.#ticket === null || this.#state === null) return
		this.#saidAt = this.presence.now()
		this.presence.say({ type: 'room', op: 'set', room: this.#ticket.room, state: this.#current(this.#state) })
	}

	/** What the person said, without what turned off since. What they did while nobody could hear of it is over. */
	#current({ value, at, connection }: Said): State {
		const heard = connection !== null && connection === this.presence.connection
		const expires = this.#ticket?.expires ?? {}
		return Object.fromEntries(
			Object.entries(value).flatMap(([field, given]) => {
				const seconds = Object.hasOwn(expires, field) ? expires[field] : undefined
				if (seconds === undefined || (heard && this.presence.now() - at < seconds * 1_000)) return [[field, given]]
				return typeof given === 'boolean' ? [[field, false]] : []
			}),
		)
	}

	/** The hub is heard again: it says who is there to whoever joins. */
	again(): void {
		if (this.#joined !== null) this.#show()
	}

	#show(): void {
		if (this.#ticket === null) return
		const { room, grant } = this.#ticket
		this.#shownHidden = this.#hidden
		this.presence.say({ type: 'room', op: 'join', room, grant, ...(this.#shownHidden ? { hidden: true } : {}) })
	}

	#askLater(ms: number): void {
		this.#cancelAsk()
		this.#cancelAsk = this.presence.after(ms, () => this.#ask())
	}

	#ask(): void {
		if (this.#asking || this.#views.size === 0 || this.presence.connection === null) return
		this.#cancelAsk()
		this.#asking = true
		void this.presence.ticket(this.asked).then((ticket) => {
			this.#asking = false
			if (this.#views.size === 0) return
			if (ticket === null || ticket === 'refused') {
				if (ticket === 'refused') this.#refused()
				this.#askLater(ticket === 'refused' ? LATER_MS : WAITS_MS[this.#failures++] ?? LATER_MS)
				return
			}
			this.#ticket = ticket
			const { connection } = this.presence
			// Asked for again once there is one.
			if (connection === null) return
			const again = this.#joined === connection
			// The hub, which says nothing to somebody who is alone there, did not put the page out since the last one.
			if (again) this.#failures = 0
			this.#joined = connection
			this.#show()
			if (!again) this.#say()
			this.#askLater(Math.max(ticket.for - RENEW_MS, ticket.for / 2))
		})
	}

	#refused(): void {
		// Also where the page is offline: its connection may outlive that, and then takes this along.
		if (this.#ticket !== null) this.presence.say({ type: 'room', op: 'leave', room: this.#ticket.room })
		this.#ticket = null
		this.#out()
	}

	#out(): void {
		this.#joined = null
		this.#cancelSay?.()
		this.#cancelSay = null
		this.heard(NOBODY)
	}

	#leave(): void {
		this.#refused()
		this.#cancelAsk()
		this.#hide(false)
		this.over()
	}
}

/** The rooms of one page. */
class Presence {
	readonly #live: LiveClient
	readonly #places = new Map<string, Place>()
	#connection: string | null = null
	#cancelPing = NOTHING
	/** The first ping that the hub has not answered. */
	#unansweredAt: number | null = null
	/** It answered none for so long that nobody knows who is there; the connection itself may outlast that. */
	#silent = false

	constructor(live: LiveClient) {
		this.#live = live
		live.others = (text) => this.#heard(text)
		live.wiped = () => {
			for (const place of [...this.#places.values()]) place.wiped()
		}
		live.subscribe(() => this.#told())
		this.#told()
	}

	get connection(): string | null {
		return this.#connection
	}

	place(asked: Asked): Place {
		const key = JSON.stringify(asked)
		const place = this.#places.get(key) ?? new Place(this, asked, () => this.#places.delete(key))
		this.#places.set(key, place)
		return place
	}

	get #ports(): LivePorts | null {
		return this.#live.run?.ports ?? null
	}

	now(): number {
		return this.#ports?.clock.now() ?? 0
	}

	random(): number {
		return this.#ports?.random() ?? 0
	}

	after(ms: number, run: () => void): () => void {
		const { clock } = this.#ports ?? {}
		if (clock !== undefined) return clock.after(ms, run)
		// The connection was ended for good.
		run()
		return NOTHING
	}

	say(frame: RoomClientFrame): void {
		this.#live.run?.say(JSON.stringify(frame))
	}

	hide(): void {
		this.#live.hides = [...this.#places.values()].some((place) => place.hides)
		this.#live.run?.seen()
	}

	/** `refused` where the person may not be there; `null` where nobody could say. */
	async ticket(asked: Asked): Promise<RoomTicket | 'refused' | null> {
		try {
			const response = await this.#ports?.fetch(LIVE_JOIN_PATH, {
				method: 'POST',
				credentials: 'same-origin',
				headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
				body: JSON.stringify(asked),
				signal: AbortSignal.timeout(ANSWER_MS),
			})
			if (response === undefined) return null
			if (response.ok) return roomTicketSchema.parse(await response.json())
			return response.status >= 400 && response.status < 500 && response.status !== 429 ? 'refused' : null
		} catch {
			return null
		}
	}

	#told(): void {
		const { state, connection } = this.#live.status
		const next = state === 'live' ? connection : null
		if (next === this.#connection) return
		this.#connection = next
		this.#cancelPing()
		this.#unansweredAt = null
		this.#silent = false
		if (next !== null) this.#ping()
		for (const place of [...this.#places.values()]) place.connected()
	}

	/** By which the hub knows that somebody in a room is still there. A page nobody looks at says that instead. */
	#ping(): void {
		this.#cancelPing = this.after(ROOM_WIRE.pingMs, () => {
			if (this.#connection === null) return
			this.#listen()
			if (this.#ports?.page.visible() === true && [...this.#places.values()].some((place) => place.room !== null)) {
				this.#unansweredAt ??= this.now()
				this.#live.run?.say(LIVE_PING)
			} else this.#unansweredAt = null
			this.#ping()
		})
	}

	/** Shows nobody while the hub answers no ping, as the hub does with a page that sends none, and asks again once it does. */
	#listen(): void {
		if (this.#unansweredAt === null) return
		const answered = (this.#live.run?.heardAt ?? 0) >= this.#unansweredAt
		if (answered) this.#unansweredAt = null
		const silent = this.#unansweredAt !== null && this.now() - this.#unansweredAt >= ROOM_WIRE.silentMs
		if (silent === this.#silent) return
		this.#silent = silent
		for (const place of [...this.#places.values()]) {
			if (silent) place.heard(NOBODY)
			else place.again()
		}
	}

	#heard(text: string): void {
		let json: unknown
		try {
			json = JSON.parse(text)
		} catch {
			return
		}
		const frame = roomFrameSchema.safeParse(json).data
		if (frame === undefined) return
		for (const place of [...this.#places.values()]) {
			if (place.room !== frame.room) continue
			if (frame.op === 'left') place.left()
			else place.seated(frame.others)
		}
	}
}

/** One for each connection: two would ask for the same places twice. */
const presences = new WeakMap<LiveClient, Presence>()

/** A view's hold on what `asked` names; the page asks for it once, however many views it has. */
export function placeOf(live: LiveClient, asked: Asked): Place {
	const presence = presences.get(live) ?? new Presence(live)
	presences.set(live, presence)
	return presence.place(asked)
}

/** `connectLive`'s connection, as far as presence needs it. */
export interface WithLine {
	readonly line: LiveClient
}

/**
 * Enters a room over the connection of `connectLive`: `joinRoom(connection, thread, { threadId })`. Nothing says when the
 * person may not be there, or while there is no connection: then nobody else is.
 */
export function joinRoom<K extends Readonly<Record<string, string>>, S extends Readonly<Record<string, unknown>>>(
	{ line }: WithLine,
	{ room }: Room<K, S>,
	key: K,
	options: PresenceOptions = {},
): RoomView<S> {
	const place = placeOf(line, { room, key })
	const view = viewOf(place, options)
	return {
		get others() {
			return ofRoom<S>(place.others) ? place.others : []
		},
		subscribe: view.subscribe,
		set: (state) => place.set(state),
		leave: view.leave,
	}
}

/** Who is online, over the connection of `connectLive`, for whoever holds the action that the contract's `online` names. */
export function watchOnline({ line }: WithLine, options: PresenceOptions = {}): OnlineView {
	const place = placeOf(line, { online: true })
	const { subscribe, leave } = viewOf(place, options)
	return {
		get online() {
			return place.others
		},
		subscribe,
		leave,
	}
}

/** The hub lets a state into a room only as the contract's schema of it says. */
export function ofRoom<S>(others: readonly unknown[]): others is readonly Present<S>[] {
	return Array.isArray(others)
}

function viewOf(place: Place, { hidden = false }: PresenceOptions): Pick<RoomView<never>, 'subscribe' | 'leave'> {
	const listeners = new Set<() => void>()
	const leave = place.enter(hidden, () => {
		for (const listener of [...listeners]) listener()
	})
	return {
		subscribe: (listener) => {
			listeners.add(listener)
			return () => listeners.delete(listener)
		},
		leave,
	}
}
