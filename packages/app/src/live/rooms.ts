// Who is in the rooms of an environment (ADR-0112). A person's place in a room lives with their connection, as its grants
// do, so a hub that slept still knows it, and it is written down nowhere else. After each thing that happened the hub works
// out anew what each person in a room that changed may see there, and says so only to those for whom that is not what it
// said last: a person from outside gets no frame, not even an empty one, that would tell them of somebody they may not see.

import type { ContractArtifact, RoomArtifact } from '@fabrika/auth-core'
import { createHash } from 'node:crypto'
import { z } from 'zod/v4'
import type { LiveKeys } from './grant'
import type { HubSocket, LiveConnection } from './hub'
import { ONLINE_ROOM, type Other, ROOM_ID, ROOM_WIRE, type RoomFrame } from './room-protocol'
import { activeOf, activeState, blankState, currentState, readState, type RoomState } from './room-state'

/** What the contract says of who sees whom. */
export type RoomRules = Pick<ContractArtifact, 'rooms' | 'online'>

const stateSchema = z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
/** The fields of `expires` that are on: since when, and until when. */
const activeSchema = z.record(z.string(), z.tuple([z.number(), z.number()]))

/** One page's place in a room, kept with its connection. */
export const seatSchema = z.object({
	room: z.string(),
	/** The room of the contract; `null` for who is online. */
	name: z.string().nullable(),
	since: z.number(),
	until: z.number(),
	/** The others are not told that this person is there. */
	hidden: z.boolean(),
	state: stateSchema,
	/** When the person said their state; 0 for one who said nothing. */
	saidAt: z.number(),
	active: activeSchema,
	/** A hash of whom the page was last shown; empty for nobody. */
	shown: z.string(),
})
export type Seat = z.output<typeof seatSchema>

/** Who is in a room at one of the hub's places, as the others hear of it. It never reaches a page as it is. */
export const presentSchema = z.object({
	principal: z.string(),
	hidden: z.boolean(),
	state: stateSchema,
	since: z.number(),
	saidAt: z.number(),
	active: activeSchema,
})
export type Present = z.output<typeof presentSchema>

/** The rules of a contract, without the rest of it. */
export const roomRules = ({ rooms, online }: RoomRules): RoomRules => ({
	...(rooms === undefined ? {} : { rooms }),
	...(online === undefined ? {} : { online }),
})

const saidSchema = z.record(z.string(), z.unknown())

/** What a page may say. Another `op` is one of a later release. */
const clientFrameSchema = z.discriminatedUnion('type', [
	z.object({ type: z.literal('page'), visible: z.boolean(), hidden: z.boolean().optional() }),
	z.object({
		type: z.literal('room'),
		op: z.enum(['join', 'leave', 'set']).nullable().catch(null),
		room: z.string().regex(ROOM_ID),
		grant: z.string().optional(),
		hidden: z.boolean().optional(),
		state: z.unknown(),
	}),
])

export interface RoomPorts {
	now(): number
	rules(): RoomRules | null
	/** Every open socket whose connection has not ended. */
	sockets(now: number): readonly HubSocket[]
	readonly keys: Pick<LiveKeys, 'admitted'>
	/** Whether something read or decided at `at` says what `principal` may do since the application last took something away. */
	stands(principal: string, at: number): boolean
	/** Whether the connection has room for what `keep` would hold beside its grants. */
	fits(connection: LiveConnection): boolean
	tell(socket: HubSocket, now: number, frame: RoomFrame): void
	wake(at: number): void
	/** Tells the hub's other places who of a room is here; absent where there are none. */
	readonly told?: (room: string, present: readonly Present[]) => void
}

interface Member {
	readonly socket: HubSocket
	/** Its place when the round began. */
	readonly seat: Seat
}

/** One person of a room, whatever number of windows they have it open in. */
interface Person {
	readonly principal: string
	readonly state: RoomState
	readonly since: number
	/** What is on of `expires`, and since when. */
	readonly on: readonly (readonly [field: string, since: number])[]
}

/** How much too early a change may come: the page's timer keeps to one in `changeMs`, and the network brings two closer together. */
const EARLY_MS = ROOM_WIRE.changeMs
/** How many who left are kept beside a socket, the last ones, and beside how many, since those may be closed as well. */
const LEFT_KEPT = 40
const LEFT_KEEPERS = 3
/** Between two times that a page hears who is online: a deploy brings everybody back at once. */
const ONLINE_PACE_MS = 2_000
/** What the names and numbers of a place take beside its text, at most. */
const SEAT_BYTES = 200

export const roomIdOf = (name: string, on: string, value: string): string =>
	createHash('sha256').update(JSON.stringify([name, on, value])).digest('base64url').slice(0, 22)

/** What the places of a connection take beside its socket, where a text with a letter outside Latin-1 takes two bytes for each. */
export function seatsBytes(seats: readonly Seat[], left: Readonly<Record<string, number>>): number {
	const texts = seats.map((seat) => JSON.stringify([seat.name, seat.state, seat.active]))
	return seats.length * SEAT_BYTES
		+ [...texts, ...(Object.keys(left).length === 0 ? [] : [JSON.stringify(left)])].reduce(
			(bytes, text) => bytes + text.length * ([...text].some((letter) => letter > '\u00ff') ? 2 : 1),
			0,
		)
}

const seatsOf = (connection: LiveConnection): readonly Seat[] => connection.rooms ?? []
const isHidden = (connection: LiveConnection): boolean => connection.hidden === true || seatsOf(connection).some((seat) => seat.hidden)
/** A page says at once whether it hides its person. Until it did, nobody is told of them. */
const isKnown = (connection: LiveConnection): boolean => connection.visible !== undefined

export class Rooms {
	readonly #ports: RoomPorts
	readonly #changed = new Set<string>()
	/** When the next change of a page's state is due, by connection and room. A hub that slept had none for as long. */
	readonly #changes = new Map<string, Map<string, number>>()
	/** When a page last said something but a ping, by connection. */
	readonly #spoke = new Map<string, number>()
	/** Who closed the application a moment ago, and when. `null` until it is read from beside the sockets, after a sleep. */
	#leftNow: Map<string, number> | null = null
	/** What was last told of each room to the other places, and what they told. */
	readonly #told = new Map<string, string>()
	readonly #elsewhere = new Map<string, { readonly heardAt: number; readonly rooms: Map<string, readonly Present[]> }>()
	#onlineAt = Number.NEGATIVE_INFINITY

	constructor(ports: RoomPorts) {
		this.#ports = ports
	}

	get #left(): Map<string, number> {
		if (this.#leftNow === null) {
			const kept = this.#ports.sockets(this.#ports.now()).flatMap((socket) => Object.entries(socket.connection().left ?? {}))
			this.#leftNow = new Map(kept)
		}
		return this.#leftNow
	}

	/** A frame that is none of the change feed's: `false` for one that breaks the protocol. */
	message(socket: HubSocket, data: string, now: number): boolean {
		const rules = this.#ports.rules()
		// Said by nobody's page: a contract without rooms answers none of it, as before there were any.
		if (rules === null) return true
		const parsed = clientFrameSchema.safeParse(JSON.parse(data))
		if (!parsed.success) return parsed.error.issues.every((issue) => issue.code === 'invalid_union')
		const frame = parsed.data
		const connection = socket.connection()
		this.#spoke.set(connection.id, now)
		if (frame.type === 'page') {
			socket.keep({ ...connection, visible: frame.visible, hidden: frame.hidden === true ? true : undefined })
			// An external person is not among those online.
			if (!connection.external && (!isKnown(connection) || (connection.hidden === true) !== (frame.hidden === true))) {
				if (frame.hidden === true) this.#left.delete(connection.principal)
				this.#changed.add(ONLINE_ROOM)
			}
			// Whether anybody has to ask when it was last heard may be another answer now.
			for (const seat of seatsOf(connection)) this.#changed.add(seat.room)
			return true
		}
		switch (frame.op) {
			case 'join':
				if (!this.#join(socket, frame.room, frame.grant ?? '', frame.hidden === true, now)) {
					this.#ports.tell(socket, now, { type: 'room', op: 'left', room: frame.room })
				}
				break
			case 'leave':
				this.#leave(socket, (seat) => seat.room === frame.room)
				break
			case 'set':
				this.#set(socket, frame.room, frame.state, now)
				break
			case null:
				break
		}
		return true
	}

	/** Takes the page into the room of `text`, or goes on with it by a newer grant; `false` for one that lets it in nowhere. */
	#join(socket: HubSocket, room: string, text: string, hidden: boolean, now: number): boolean {
		const connection = socket.connection()
		const grant = this.#ports.keys.admitted(text)
		const mine = grant !== null && grant.principal === connection.principal && grant.external === connection.external
		const seats = seatsOf(connection)
		const others = seats.filter((seat) => seat.room !== room)
		const before = seats.find((seat) => seat.room === room)
		const good = mine && grant.room === room && grant.until > now && this.#ports.stands(grant.principal, grant.startedAt)
		const { rooms = {}, online } = this.#ports.rules() ?? {}
		const rule = grant?.name == null ? undefined : ruleOf(rooms, grant.name)
		// Who is online is for the organisation's own people, whatever a grant says.
		const known = grant?.name === null ? online !== undefined && !connection.external : rule !== undefined
		if (!good || !known) {
			// The older grant held until now, and the newer one says that it should not.
			this.#leave(socket, (seat) => seat.room === room)
			return false
		}
		const seat: Seat = {
			state: rule === undefined ? {} : blankState(rule),
			saidAt: 0,
			active: {},
			since: now,
			...before,
			room,
			name: grant.name,
			until: grant.until,
			hidden,
			// A page that lost its network for a moment shows nobody, and asks by joining again.
			shown: before === undefined || before.shown === '' ? '' : SHOW_AGAIN,
		}
		if (others.length >= ROOM_WIRE.roomsPerConnection || !this.#keep(socket, [...others, seat])) {
			this.#leave(socket, (one) => one.room === room)
			return false
		}
		this.#changed.add(room)
		if (before?.hidden !== hidden) {
			if (hidden) this.#left.delete(connection.principal)
			this.#changed.add(ONLINE_ROOM)
		}
		return true
	}

	#leave(socket: HubSocket, which: (seat: Seat) => boolean): void {
		const connection = socket.connection()
		const gone = seatsOf(connection).filter(which)
		if (gone.length === 0) return
		socket.keep({ ...connection, rooms: seatsOf(connection).filter((seat) => !which(seat)) })
		for (const seat of gone) this.#changed.add(seat.room)
		if (gone.some((seat) => seat.hidden)) this.#changed.add(ONLINE_ROOM)
	}

	/** What a person says of themselves. One that is no state of the room, or comes too often, was not said. */
	#set(socket: HubSocket, room: string, value: unknown, now: number): void {
		const connection = socket.connection()
		const before = seatsOf(connection).find((seat) => seat.room === room)
		const rule = before?.name == null ? undefined : ruleOf(this.#ports.rules()?.rooms ?? {}, before.name)
		const said = saidSchema.safeParse(value)
		const state = rule === undefined || !said.success ? null : readState(rule, said.data)
		if (before === undefined || rule === undefined || state === null || !this.#paced(connection.id, room, now)) return
		const after = { ...before, state, saidAt: now, active: activeOf(rule, state, before.active, now) }
		if (this.#keep(socket, seatsOf(connection).map((seat) => seat === before ? after : seat))) this.#changed.add(room)
	}

	/** One change in `changeMs` for as long as it lasts, however the network spaces them. */
	#paced(id: string, room: string, now: number): boolean {
		const rooms = this.#changes.get(id) ?? new Map<string, number>()
		const dueAt = rooms.get(room) ?? now
		if (dueAt - now > EARLY_MS) return false
		this.#changes.set(id, rooms.set(room, Math.max(dueAt, now) + ROOM_WIRE.changeMs))
		return true
	}

	#keep(socket: HubSocket, rooms: readonly Seat[]): boolean {
		const connection = { ...socket.connection(), rooms }
		if (!this.#ports.fits(connection)) return false
		socket.keep(connection)
		return true
	}

	/** The connection is over; `closed` where the page itself closed it, and may be back in a moment. */
	went(connection: LiveConnection, now: number, closed: boolean): void {
		this.#changes.delete(connection.id)
		this.#spoke.delete(connection.id)
		for (const seat of seatsOf(connection)) this.#changed.add(seat.room)
		if (connection.external) return
		this.#changed.add(ONLINE_ROOM)
		if (isHidden(connection)) this.#left.delete(connection.principal)
		else if (closed && isKnown(connection) && this.#ports.rules()?.online !== undefined) this.#left.set(connection.principal, now)
	}

	/** The application or IAM took the person's access away: they are not about to be back. */
	removed(principal: string | null): void {
		if (principal === null) this.#left.clear()
		else this.#left.delete(principal)
		this.#changed.add(ONLINE_ROOM)
	}

	/** Out of every room, as after a person became one from outside, or stopped to be. */
	leaveAll(socket: HubSocket, now: number): void {
		const seats = seatsOf(socket.connection())
		this.#leave(socket, () => true)
		for (const { room } of seats) this.#ports.tell(socket, now, { type: 'room', op: 'left', room })
		this.#changed.add(ONLINE_ROOM)
	}

	/** Who of `principals` has a window open that they look at. */
	visible(principals: ReadonlySet<string>, now: number): string[] {
		const looking = this.#ports.sockets(now).filter((socket) => {
			const connection = socket.connection()
			// Only a page in a room pings often enough to be missed.
			return connection.visible === true && principals.has(connection.principal)
				&& (seatsOf(connection).length === 0 || this.#heardAt(socket, now) + ROOM_WIRE.silentMs > now)
		})
		return [...new Set(looking.map((socket) => socket.connection().principal))]
	}

	// The hub's other places.

	/** `from` is still there. */
	heard(from: string, now: number): void {
		const place = this.#elsewhere.get(from)
		if (place !== undefined) this.#elsewhere.set(from, { ...place, heardAt: now })
	}

	/** Who of `room` is at `from` now, all of them. */
	elsewhere(from: string, room: string, present: readonly Present[], now: number): void {
		const place = { heardAt: now, rooms: this.#elsewhere.get(from)?.rooms ?? new Map<string, readonly Present[]>() }
		if (present.length === 0) place.rooms.delete(room)
		else place.rooms.set(room, present)
		if (place.rooms.size === 0) this.#elsewhere.delete(from)
		else this.#elsewhere.set(from, place)
		this.#changed.add(room)
	}

	/** Nobody is at `from` any more. */
	forget(from: string): void {
		for (const room of this.#elsewhere.get(from)?.rooms.keys() ?? []) this.#changed.add(room)
		this.#elsewhere.delete(from)
	}

	/** Tells the other places of everybody here again. */
	tellAll(): void {
		for (const room of this.#told.keys()) this.#changed.add(room)
		this.#told.clear()
	}

	/** What the other places said may have been missed. */
	forgetAll(): void {
		for (const from of [...this.#elsewhere.keys()]) this.forget(from)
	}

	/** Everything that is over by now, in every room. */
	tick(now: number): void {
		if (this.#ports.rules() === null) return
		for (const socket of this.#ports.sockets(now)) {
			for (const seat of seatsOf(socket.connection())) {
				this.#changed.add(seat.room)
				if (seat.until > now) continue
				this.#leave(socket, (one) => one.room === seat.room)
				this.#ports.tell(socket, now, { type: 'room', op: 'left', room: seat.room })
			}
		}
		for (const [from, { heardAt }] of this.#elsewhere) if (heardAt + PLACE_SILENT_MS <= now) this.forget(from)
		for (const [principal, at] of this.#left) if (at + ROOM_WIRE.onlineMs <= now) this.#left.delete(principal)
		this.#changed.add(ONLINE_ROOM)
	}

	/** Shows everybody in a room that changed who is there now, where that is news to them. */
	refresh(now: number): void {
		const rules = this.#ports.rules()
		if (rules === null) {
			this.#changed.clear()
			return
		}
		while (this.#changed.size > 0) {
			const rooms = new Map([...this.#changed].map((room): [string, Member[]] => [room, []]))
			this.#changed.clear()
			const sockets = this.#ports.sockets(now)
			for (const socket of sockets) for (const seat of seatsOf(socket.connection())) rooms.get(seat.room)?.push({ socket, seat })
			for (const [room, members] of rooms) {
				if (room === ONLINE_ROOM) this.#refreshOnline(rules, sockets, members, now)
				else this.#refreshRoom(rules, room, members, now)
			}
		}
	}

	#refreshRoom({ rooms = {} }: RoomRules, room: string, members: readonly Member[], now: number): void {
		const name = members[0]?.seat.name ?? null
		const rule = name === null ? undefined : ruleOf(rooms, name)
		for (const { seat } of members) this.#ports.wake(seat.until)
		// Nobody here looks, or a deploy took the room out of the contract.
		if (rule === undefined) {
			this.#tellPlaces(room, [])
			return
		}
		// Another place may run another release, whose contract has another state.
		const others = this.#present(room).map((one) => readState(rule, one.state) === null ? { ...one, ...NOTHING, hidden: one.hidden } : one)
		const inRoom = new Set([...members.map(({ socket }) => socket.connection().principal), ...others.map(({ principal }) => principal)])
		// With nobody else in the room it is all the same whether a page is still there, and the hub sleeps.
		const here = members.filter(({ socket, seat }) => seat.hidden || inRoom.size < 2 || !this.#isSilent(socket, now))
			.map(({ socket, seat }) => presentOf(socket.connection().principal, seat))
		this.#tellPlaces(room, here)
		const present = [...here, ...others]
		const people = peopleOf(rule, present, now)
		for (const until of present.flatMap(({ active }) => Object.values(active).map(([, at]) => at))) if (until > now) this.#ports.wake(until)
		const outside = rule.showToExternal === 'active'
			? people.filter(({ on }) => on.length > 0).map((person) => activeView(rule, person)).sort(byTime)
			: []
		const inside = people.map(({ on: _on, ...person }): Other => person)
		for (const { socket } of members) {
			const { principal, external } = socket.connection()
			this.#show(socket, room, (external ? outside : inside).filter((person) => person.principal !== principal), now)
		}
	}

	/**
	 * Whether a page that is looked at stopped to ping: it lost its network, and its person is not shown until it pings
	 * again. Its connection goes on for as long as it would with nobody else there, so nobody learns from it that somebody is.
	 */
	#isSilent(socket: HubSocket, now: number): boolean {
		// A browser slows the timers of a page nobody looks at. Its connection ends with the renewal it does not make.
		if (socket.connection().visible !== true) return false
		const silentAt = this.#heardAt(socket, now) + ROOM_WIRE.silentMs
		this.#ports.wake(silentAt > now ? silentAt : now + ROOM_WIRE.pingMs)
		return silentAt <= now
	}

	/** When the page last pinged or said something; from now on for one of which a hub that slept knows neither. */
	#heardAt(socket: HubSocket, now: number): number {
		const connection = socket.connection()
		const { id } = connection
		// A hub that slept knows only what the page said that is kept beside its socket.
		const kept = seatsOf(connection).flatMap(({ since, saidAt }) => [since, saidAt])
		const spokeAt = this.#spoke.get(id) ?? (kept.length === 0 ? now : Math.max(...kept))
		const heardAt = Math.max(socket.heardAt() ?? 0, spokeAt)
		if (!this.#spoke.has(id)) this.#spoke.set(id, heardAt)
		return heardAt
	}

	#refreshOnline({ online }: RoomRules, sockets: readonly HubSocket[], members: readonly Member[], now: number): void {
		if (online === undefined) return
		for (const [principal, at] of this.#left) if (at + ROOM_WIRE.onlineMs <= now) this.#left.delete(principal)
		const here = sockets.map((socket) => socket.connection()).filter((connection) => !connection.external && isKnown(connection))
			.map((connection): Present => ({ ...NOTHING, principal: connection.principal, since: connection.openedAt, hidden: isHidden(connection) }))
		// Hidden in one window is hidden, also for the time after another one was closed.
		for (const { principal } of [...here, ...this.#present(ONLINE_ROOM)].filter(({ hidden }) => hidden)) this.#left.delete(principal)
		this.#keepLeft(sockets)
		const left = [...this.#left].map(([principal, since]): Present => ({ ...NOTHING, principal, since }))
		this.#tellPlaces(ONLINE_ROOM, onePerPerson([...here, ...left]))
		if (members.length > 0 || this.#ports.told !== undefined) { for (const [, at] of this.#left) this.#ports.wake(at + ROOM_WIRE.onlineMs) }
		if (members.length === 0) return
		for (const { seat } of members) this.#ports.wake(seat.until)
		const due = now >= this.#onlineAt + ONLINE_PACE_MS
		if (due) this.#onlineAt = now
		else this.#ports.wake(this.#onlineAt + ONLINE_PACE_MS)
		const people = onePerPerson([...here, ...left, ...this.#present(ONLINE_ROOM)]).filter(({ hidden }) => !hidden)
			.map(({ principal, since }): Other => ({ principal, state: {}, since })).sort(byTime)
		for (const { socket, seat } of members) if (due || seat.shown === '' || seat.shown === SHOW_AGAIN) this.#show(socket, ONLINE_ROOM, people, now)
	}

	/** Beside the sockets that are open the longest, where a hub that slept finds it again. */
	#keepLeft(sockets: readonly HubSocket[]): void {
		const left = Object.fromEntries([...this.#left].sort(([, one], [, other]) => other - one).slice(0, LEFT_KEPT))
		const text = JSON.stringify(left)
		const keepers = sockets.filter((socket) => socket.open && !socket.connection().external)
			.sort((one, other) => one.connection().openedAt - other.connection().openedAt).slice(0, LEFT_KEEPERS)
		for (const socket of keepers) {
			const connection = socket.connection()
			if (JSON.stringify(connection.left ?? {}) === text) continue
			const kept = { ...connection, left }
			// Where it does not fit, what is there now is too old to be kept either.
			socket.keep(this.#ports.fits(kept) ? kept : { ...connection, left: undefined })
		}
	}

	/** One frame where it says something else than the last one. What that was is kept with the socket, also while the hub sleeps. */
	#show(socket: HubSocket, room: string, others: readonly Other[], now: number): void {
		// Ended meanwhile, so nothing is to be kept beside it any more.
		if (!socket.open) return
		const connection = socket.connection()
		const shown = others.length === 0 ? '' : createHash('sha256').update(JSON.stringify(others)).digest('base64url').slice(0, 11)
		if (seatsOf(connection).find((seat) => seat.room === room)?.shown === shown) return
		socket.keep({ ...connection, rooms: seatsOf(connection).map((seat) => seat.room === room ? { ...seat, shown } : seat) })
		this.#ports.tell(socket, now, { type: 'room', op: 'state', room, others: [...others] })
	}

	#tellPlaces(room: string, present: readonly Present[]): void {
		const { told } = this.#ports
		if (told === undefined) return
		const text = present.length === 0 ? '' : JSON.stringify(present)
		if ((this.#told.get(room) ?? '') === text) return
		if (text === '') this.#told.delete(room)
		else this.#told.set(room, text)
		told(room, present)
	}

	#present(room: string): readonly Present[] {
		return [...this.#elsewhere.values()].flatMap(({ rooms }) => rooms.get(room) ?? [])
	}
}

/** Above two beats of the live line: a place that fell silent for longer serves nobody any more. */
export const PLACE_SILENT_MS = 35_000

/** Is no hash, so whatever the page may see is another. */
const SHOW_AGAIN = 'again'

const NOTHING = { hidden: false, state: {}, saidAt: 0, active: {} } as const

const ruleOf = (rooms: Readonly<Record<string, RoomArtifact>>, name: string): RoomArtifact | undefined =>
	Object.hasOwn(rooms, name) ? rooms[name] : undefined

const presentOf = (principal: string, { hidden, state, since, saidAt, active }: Seat): Present => ({
	principal,
	hidden,
	state: { ...state },
	since,
	saidAt,
	active: Object.fromEntries(Object.entries(active).map(([field, [from, until]]) => [field, [from, until]])),
})

const byTime = (one: Other | Person, other: Other | Person): number => one.since - other.since || (one.principal < other.principal ? -1 : 1)

/** Each person once: with the state they said last, there since the first of their windows, and hidden where any of them is. */
function onePerPerson(present: readonly Present[]): Present[] {
	const people = new Map<string, Present>()
	for (const one of present) {
		const other = people.get(one.principal)
		const last = other === undefined || one.saidAt > other.saidAt ? one : other
		people.set(one.principal, { ...last, since: Math.min(one.since, other?.since ?? one.since), hidden: one.hidden || other?.hidden === true })
	}
	return [...people.values()]
}

function peopleOf(rule: RoomArtifact, present: readonly Present[], now: number): Person[] {
	return onePerPerson(present).filter(({ hidden }) => !hidden).map(({ principal, state, since, active }) => ({
		principal,
		state: { ...blankState(rule), ...currentState(rule, state, active, now) },
		since,
		on: Object.entries(active).filter(([, [, until]]) => until > now).map(([field, [from]]) => [field, from] as const),
	})).sort(byTime)
}

/** An active person as one from outside is shown them: since they became active, which says nothing of how long they are there. */
function activeView(rule: RoomArtifact, { principal, state, on }: Person): Other {
	return { principal, state: { ...activeState(rule, state, on.map(([field]) => field)) }, since: Math.min(...on.map(([, since]) => since)) }
}
