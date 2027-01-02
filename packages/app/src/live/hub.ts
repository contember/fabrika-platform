// The hub of an environment's live connections (ADR-0105). It knows no provider: an adapter gives it the sockets, a
// change log, a wake-up and a clock. It never sends content, only that a topic changed, and only to a connection that
// presented a grant for it. What a connection is lives with its socket (`HubSocket.keep`), so a hub that slept and lost
// its memory still knows whom it serves.

import { ClockWatch } from './clocks'
import type { LiveKeys } from './grant'
import { type ChangeLog, type LoggedChange, randomId } from './log'
import { LIVE_CLOSE, LIVE_LIMITS, LIVE_PROTOCOL, LIVE_TOPIC, parseClientFrame, type ServerFrame } from './protocol'
import type { RoomFrame } from './room-protocol'
import { type Present, type RoomRules, Rooms, type Seat, seatsBytes } from './rooms'

/** Whom the proxy admitted, as the token of the handshake or of a renewal says. */
export interface LiveCaller {
	readonly principal: string
	readonly external: boolean
	/** When the proxy decided them, in epoch milliseconds: an end asked for since then is about them too. */
	readonly askedAt: number
	/** Epoch milliseconds of the token's `exp`: no request is admitted with it any longer, and neither is a connection. */
	readonly validUntil: number
}

/** One connection, small enough to be kept beside its socket while the hub sleeps. */
export interface LiveConnection {
	readonly principal: string
	readonly external: boolean
	readonly id: string
	/** When the proxy decided its handshake. */
	readonly openedAt: number
	/** `LiveCaller.askedAt` of the decision it lives on. */
	readonly askedAt: number
	/** When the hub next asks it to renew. */
	readonly renewAt: number
	/** From when on it is told nothing: unless it is renewed, and never past the token it was admitted with. */
	readonly endsAt: number
	readonly held: readonly HeldGrant[]
	/** Whether the person looks at the page, as it said last; absent for a page that shows nobody who else is there. */
	readonly visible?: boolean | undefined
	/** The page said that the others are not to see its person, before it is in any room. */
	readonly hidden?: true | undefined
	/** The rooms it is in (ADR-0112). */
	readonly rooms?: readonly Seat[] | undefined
	/** Who closed the application a moment ago, and when, for a hub that slept meanwhile; beside a few connections of colleagues. */
	readonly left?: Readonly<Record<string, number>> | undefined
}

/** Topics a connection's grants cover, in groups of the same times; each topic is in one group. */
export interface HeldGrant {
	/** The page was told of every change of these topics since then. */
	readonly from: number
	/** When the last grant that covers them ends. */
	readonly until: number
	readonly topics: readonly string[]
}

export interface HubSocket {
	/** Whether nobody closed it yet, neither the hub nor the page. */
	readonly open: boolean
	connection(): LiveConnection
	keep(connection: LiveConnection): void
	/** When the page's last ping was answered, in epoch milliseconds; `null` where the adapter does not know of any. */
	heardAt(): number | null
	/** Neither throws on a socket that is going away. */
	send(text: string): void
	close(code: number, reason: string): void
}

export interface HubPorts {
	/** The open sockets, of one person or all. */
	sockets(principal?: string): readonly HubSocket[]
	/** The open socket of a connection. */
	socket(connection: string): HubSocket | null
	readonly log: ChangeLog
	/** Calls `tick` at `at` or earlier; an earlier wake-up asked for before stays. */
	wake(at: number): void
	/** The environment's: they read a grant, and hide from a page what its cursor says. */
	readonly keys: Pick<LiveKeys, 'read' | 'hide' | 'reveal' | 'admitted'>
	now(): number
	/** The deployed release, which a page compares with its own. */
	readonly release: string | null
	/** The rooms of the contract; `null` for one where nobody sees who else is there. */
	rules(): RoomRules | null
	/** Tells the hub's other places who of a room is here; absent where there are none. */
	readonly told?: (room: string, present: readonly Present[]) => void
}

/** Whose connections the application ends: every one of the person, or only the named one if it is theirs; everybody's for `null`. */
export interface LiveEnd {
	readonly principal: string | null
	readonly connection?: string | undefined
}

export interface LiveChange {
	/** Names of the change itself, so telling it twice is telling it once. */
	readonly ids: readonly string[]
	/** `LiveKeys.published` of what changed, never the names. */
	readonly topics: readonly string[]
	/**
	 * When whoever tells it knew that it is committed and whom it is for. Whose access ended since then is told nothing of
	 * it: whatever they may read now, they read after it.
	 */
	readonly at: number
	/** The connection whose request made the change. */
	readonly origin: string | null
}

/**
 * Everything one call does happens at one time, the one it began at: a grant or a connection that ends while a message is
 * being handled may still be told what that message says, which is never more than that something changed.
 */
export class LiveHub {
	readonly #ports: HubPorts
	/** When the frames of the last second came, by connection. A hub that slept had none. */
	readonly #rate = new Map<string, readonly number[]>()
	readonly #clocks = new ClockWatch()
	readonly #rooms: Rooms
	/** Something is being handled, and who sees whom is worked out once it is done. */
	#busy = false

	constructor(ports: HubPorts) {
		this.#ports = ports
		const { told } = ports
		this.#rooms = new Rooms({
			now: () => ports.now(),
			rules: () => ports.rules(),
			sockets: (now) => ports.sockets().filter((socket) => socket.open && !this.#ended(socket, now)),
			keys: ports.keys,
			// A hub knows of no end from before it began, so what was decided then may be about what the person lost.
			stands: (principal, at) => at - LIVE_LIMITS.clocksMs > ports.log.startedAt && !isBefore(at, this.#endedAt(principal)),
			fits: (connection) => bytesOf(connection) <= CONNECTION_BYTES,
			tell: (socket, now, frame) => this.#tell(socket, now, frame),
			wake: (at) => ports.wake(at),
			...(told === undefined ? {} : { told: (room, present) => told(room, present) }),
		})
	}

	/** Does `work` at one time, and then shows the people in a room who of it came or went. */
	#at<T>(work: (now: number) => T): T {
		const now = this.#ports.now()
		if (this.#busy) return work(now)
		this.#busy = true
		try {
			const result = work(now)
			this.#rooms.refresh(now)
			return result
		} finally {
			this.#busy = false
		}
	}

	/** A person the proxy admitted. `accept` takes the socket, with the connection it carries from now on. */
	open(caller: LiveCaller, protocol: string | null, accept: (connection: LiveConnection) => HubSocket): void {
		this.#at((now) => this.#open(caller, protocol, accept, now))
	}

	#open(caller: LiveCaller, protocol: string | null, accept: (connection: LiveConnection) => HubSocket, now: number): void {
		const others = this.#ports.sockets(caller.principal).filter((socket) => !this.#ended(socket, now))
			.sort((a, b) => a.connection().openedAt - b.connection().openedAt)
		const { principal, external, askedAt } = caller
		const connection: LiveConnection = { principal, external, id: randomId(), openedAt: Math.min(now, askedAt), ...admission(caller, now), held: [] }
		const socket = accept(connection)
		if (protocol !== String(LIVE_PROTOCOL)) {
			socket.close(LIVE_CLOSE.version, 'reload the page')
			return
		}
		// It may have been decided on what the application took away since, and overtaken by the end on its way.
		if (isBefore(askedAt, this.#endedAt(principal))) {
			this.#remove(socket, isBefore(askedAt, this.#ports.log.endedAt(principal)) ? principal : null)
			return
		}
		// On its way for longer than the decision holds: it takes nobody's place.
		if (this.#ended(socket, now)) return
		for (const superseded of others.slice(0, Math.max(0, others.length + 1 - LIVE_LIMITS.connectionsPerPerson))) {
			this.#end(superseded, LIVE_CLOSE.superseded, 'too many connections')
		}
		this.#tell(socket, now, {
			type: 'hello',
			v: LIVE_PROTOCOL,
			epoch: this.#ports.log.epoch,
			connection: connection.id,
			version: this.#ports.release,
			...this.#cursor(connection, now),
		})
		this.#ports.wake(deadline(connection))
	}

	message(socket: HubSocket, data: unknown): void {
		this.#at((now) => this.#message(socket, data, now))
	}

	#message(socket: HubSocket, data: unknown, now: number): void {
		if (typeof data !== 'string' || Buffer.byteLength(data) > LIVE_LIMITS.frameBytes || !this.#admits(socket.connection().id, now)) {
			this.#end(socket, LIVE_CLOSE.protocol, 'protocol')
			return
		}
		const parsed = parseClientFrame(data)
		if (parsed.kind === 'malformed') {
			this.#end(socket, LIVE_CLOSE.protocol, 'protocol')
			return
		}
		if (this.#ended(socket, now)) return
		if (parsed.kind === 'unknown') {
			if (!this.#rooms.message(socket, data, now)) this.#end(socket, LIVE_CLOSE.protocol, 'protocol')
			return
		}
		const { frame } = parsed
		switch (frame.type) {
			case 'sub':
				this.#subscribe(socket, frame.grants, now)
				return
			case 'unsub':
				this.#unsubscribe(socket, new Set(frame.topics))
				return
			case 'resume':
				this.#resume(socket, frame.epoch, frame.cursor, frame.grants, now)
				return
		}
	}

	/** The proxy decided this person again; `false` when the connection is not theirs, or not here. */
	renew(id: string, caller: LiveCaller): boolean {
		return this.#at((now) => this.#renew(id, caller, now))
	}

	#renew(id: string, caller: LiveCaller, now: number): boolean {
		const socket = this.#ports.socket(id)
		if (socket === null || socket.connection().principal !== caller.principal || this.#ended(socket, now)) return false
		const before = socket.connection()
		// Told twice, or overtaken on its way by the one the connection lives on: it says nothing new, so it adds no time.
		if (caller.askedAt <= before.askedAt) return true
		const { external } = caller
		const after: LiveConnection = { ...before, external, ...admission(caller, now), held: before.external === external ? before.held : [] }
		socket.keep(after)
		if (this.#ended(socket, now)) return false
		if (before.external !== after.external) {
			this.#rooms.leaveAll(socket, now)
			this.#tell(socket, now, { type: 'access' })
		} // What the page need not be told again if it has to come back.
		else if (!after.external) this.#tell(socket, now, { type: 'cursor', cursor: this.#place(now) })
		this.#ports.wake(deadline(after))
		return true
	}

	/**
	 * The application ended these at `at`, after it had taken the access away. What the proxy admitted later is about what
	 * the person may do since, so an end that comes late, or twice, leaves it alone. A renewal decided later does not save a
	 * connection: what it was granted may be from before. `at` counts as it was said, also when it is later than now: cut to
	 * when it arrives, the same end told twice would be two.
	 */
	remove(ends: readonly LiveEnd[], at: number): void {
		this.#at((now) => this.#removeAll(ends, at, now))
	}

	#removeAll(ends: readonly LiveEnd[], at: number, now: number): void {
		this.#clocks.compare('the process that ended live connections', at, now)
		for (const { principal, connection } of ends) {
			if (connection === undefined) {
				this.#ports.log.end(principal, at, now)
				this.#rooms.removed(principal)
			}
			for (const socket of this.#ports.sockets(principal ?? undefined)) {
				const { id, openedAt } = socket.connection()
				if (connection === undefined ? isBefore(openedAt, at) : id === connection) this.#remove(socket, principal)
			}
		}
	}

	publish(change: LiveChange): void {
		// A name that slipped through here would reach every page that listens.
		if (!change.topics.every((topic) => LIVE_TOPIC.test(topic))) throw new Error('a topic is published by its fingerprint')
		const now = this.#ports.now()
		const topics = new Set(change.topics)
		const logged = this.#ports.log.append(change.ids, [...topics], change.at, now)
		if (logged === null) return
		for (const socket of this.#ports.sockets()) {
			const connection = socket.connection()
			const heard = connection.held.filter((group) => group.until > now).flatMap((group) => group.topics.filter((topic) => topics.has(topic)))
			if (heard.length === 0 || isKnownBefore(change.at, this.#endedAt(connection.principal))) continue
			this.#tell(socket, now, {
				type: 'changed',
				topics: heard,
				...(connection.external ? {} : { cursor: this.#place(now, logged.cursor) }),
				...(change.origin === connection.id ? { origin: connection.id } : {}),
			})
		}
	}

	/** Changes may have been missed: every page connects again, and finds out from the new log's epoch. */
	restart(): void {
		this.#at(() => {
			for (const socket of this.#ports.sockets()) this.#end(socket, LIVE_CLOSE.restart, 'restart')
		})
	}

	/** The page closed the socket, or its network did; not told of one that the hub ended. */
	closed(connection: LiveConnection): void {
		this.#at((now) => {
			this.#rate.delete(connection.id)
			this.#rooms.went(connection, now, true)
		})
	}

	/** Who of `principals` has a page open here that they look at now. */
	visible(principals: readonly string[]): string[] {
		return this.#rooms.visible(new Set(principals), this.#ports.now())
	}

	/** Another place of the hub said who of `room` is there. */
	elsewhere(from: string, room: string, present: readonly Present[]): void {
		this.#at((now) => this.#rooms.elsewhere(from, room, present, now))
	}

	/** Another place of the hub is still there. */
	beat(from: string): void {
		this.#rooms.heard(from, this.#ports.now())
	}

	/** Another place hears the others only from now on, or this one does for `null`: what was said before is told again. */
	began(from: string | null): void {
		this.#at(() => {
			if (from === null) this.#rooms.forgetAll()
			// What it said before was of people whose connections it ended.
			else this.#rooms.forget(from)
			this.#rooms.tellAll()
		})
	}

	/** What is due: connections and grants that end, and connections that are to renew. */
	tick(): void {
		this.#at((now) => this.#tick(now))
	}

	#tick(now: number): void {
		const exact = this.#ports.rules() !== null
		for (const socket of this.#ports.sockets()) {
			if (this.#ended(socket, now)) continue
			this.#expire(socket, now)
			// What is due within a second is due now, so a hub of many connections wakes once a second at most. Not for a person
			// from outside where there are rooms: their page would learn from a word that comes early that somebody else is there.
			if (socket.connection().renewAt <= now + (exact && socket.connection().external ? 0 : 1_000)) {
				socket.keep({ ...socket.connection(), renewAt: now + LIVE_LIMITS.renewAgainMs })
				this.#tell(socket, now, { type: 'renew' })
			}
			this.#ports.wake(deadline(socket.connection()))
		}
		this.#rooms.tick(now)
	}

	/** Lets go of what the grants that ended by `now` covered. */
	#expire(socket: HubSocket, now: number): void {
		const connection = socket.connection()
		const topics = connection.held.filter((group) => group.until <= now).flatMap((group) => group.topics)
		if (topics.length === 0) return
		socket.keep({ ...connection, held: connection.held.filter((group) => group.until > now) })
		this.#tell(socket, now, { type: 'expired', topics })
	}

	/** The page's `sub`: what changed while the queries of these grants were being read is told at once. */
	#subscribe(socket: HubSocket, grants: readonly string[], now: number): void {
		this.#catchUp(socket, this.#take(socket, grants, null, now), now)
	}

	#unsubscribe(socket: HubSocket, topics: ReadonlySet<string>): void {
		const connection = socket.connection()
		const held = connection.held
			.map((group) => ({ ...group, topics: group.topics.filter((topic) => !topics.has(topic)) }))
			.filter((group) => group.topics.length > 0)
		socket.keep({ ...connection, held })
	}

	/**
	 * A page that came back. An external person's page reads everything again on its own, so this answers it nothing about
	 * the gap: that there was a change they may not see is not theirs to know.
	 */
	#resume(socket: HubSocket, epoch: string, cursor: string, grants: readonly string[], now: number): void {
		const { external } = socket.connection()
		const gap = external ? null : this.#since(epoch, cursor, now)
		const missed = this.#take(socket, grants, gap, now)
		if (!external && gap === null) this.#tell(socket, now, { type: 'reset', cursor: this.#place(now) })
		else if (!this.#catchUp(socket, missed, now) && !external) this.#tell(socket, now, { type: 'cursor', cursor: this.#place(now) })
	}

	/**
	 * What came after `cursor`, or `null` when that cannot be told. Told by the time that passed: whether the log still knows
	 * the place would depend on what changed since, which may be nothing the page is to know of.
	 */
	#since(epoch: string, cursor: string, now: number): readonly LoggedChange[] | null {
		const { log, keys } = this.#ports
		const [at, place] = keys.reveal(cursor)?.split(' ') ?? []
		if (place === undefined || epoch !== log.epoch || Number(at) <= now - LIVE_LIMITS.changesMs) return null
		return log.after(place, now)
	}

	/** Tells of `topics`; whether there was anything to tell. */
	#catchUp(socket: HubSocket, topics: ReadonlySet<string>, now: number): boolean {
		if (topics.size === 0) return false
		this.#tell(socket, now, { type: 'changed', topics: [...topics], ...this.#cursor(socket.connection(), now) })
		return true
	}

	/**
	 * Adds what the grants cover to the connection, and answers the topics of theirs that changed since they were read
	 * without the page being told: on this connection, because a grant it holds covered them already, or on the one it
	 * lost, which told it everything but `gap`. The history is read once for all of them, and the log bounds it.
	 */
	#take(socket: HubSocket, texts: readonly string[], gap: readonly LoggedChange[] | null, now: number): ReadonlySet<string> {
		const { log } = this.#ports
		// What ended takes no room from what comes.
		this.#expire(socket, now)
		const { principal, external } = socket.connection()
		const endedAt = this.#endedAt(principal)
		// That so much changed since then that some of it is forgotten is not for an external person to know: they are told what
		// is not, and read again when the grant ends.
		const known = external ? log.startedAt : log.reach(now)
		const reach = gap === null ? Math.max(known, now - LIVE_LIMITS.changesMs) : Number.NEGATIVE_INFINITY
		const taken: { readonly text: string; readonly from: number; readonly until: number; readonly topics: readonly string[] }[] = []
		const stale: string[] = []
		for (const text of texts) {
			const grant = this.#ports.keys.read(text)
			const from = (grant?.startedAt ?? now) - LIVE_LIMITS.clocksMs
			// Read before the application took something away from its person, it may cover what they lost.
			const own = grant !== null && grant.principal === principal && grant.external === external && !isBefore(grant.startedAt, endedAt)
			if (own && grant.until > now && from > reach) taken.push({ text, from, until: grant.until, topics: grant.topics })
			else stale.push(text)
		}
		// Closed meanwhile: what a connection held is not to come back.
		if (!socket.open) return new Set()

		const changedAt = new Map(taken.flatMap(({ topics }) => topics.map((topic): [string, number[]] => [topic, []])))
		const history = gap ?? (taken.length === 0 ? [] : log.since(Math.min(...taken.map(({ from }) => from))))
		for (const { at, knownAt, topics } of history) {
			if (!isKnownBefore(knownAt, endedAt)) { for (const topic of topics) changedAt.get(topic)?.push(at) }
		}

		const missed = new Set<string>()
		const full: string[] = []
		const holds = new Holds(socket.connection())
		for (const { text, from, until, topics } of taken) {
			const before = topics.map((topic) => [topic, holds.get(topic)] as const)
			for (const [topic, held] of before) holds.set(topic, { from: Math.min(from, held?.from ?? from), until: Math.max(until, held?.until ?? until) })
			if (!holds.fits) {
				for (const [topic, held] of before) holds.set(topic, held)
				full.push(text)
				continue
			}
			for (const [topic, held] of before) {
				/** Since when the page is told of it already. */
				const told = held?.from ?? Number.POSITIVE_INFINITY
				if (from < told && changedAt.get(topic)?.some((at) => at >= from && at < told) === true) missed.add(topic)
			}
		}
		socket.keep({ ...socket.connection(), held: holds.groups() })
		this.#refuse(socket, 'stale', stale, now)
		this.#refuse(socket, 'full', full, now)
		this.#ports.wake(deadline(socket.connection()))
		return missed
	}

	/** Names grants back to the page, in as many frames as they need. */
	#refuse(socket: HubSocket, type: 'stale' | 'full', grants: readonly string[], now: number): void {
		let part: string[] = []
		let length = 0
		for (const [index, grant] of grants.entries()) {
			part.push(grant)
			length += grant.length
			const next = grants[index + 1]
			if (next !== undefined && length + next.length <= LIVE_LIMITS.frameBytes / 2) continue
			this.#tell(socket, now, { type, grants: part })
			part = []
			length = 0
		}
	}

	/** The one way a frame leaves: a connection that is closed or past its end is told nothing. */
	#tell(socket: HubSocket, now: number, frame: ServerFrame | RoomFrame): void {
		if (socket.open && !this.#ended(socket, now)) socket.send(JSON.stringify(frame))
	}

	#cursor(connection: LiveConnection, now: number): { readonly cursor?: string } {
		return connection.external ? {} : { cursor: this.#place(now) }
	}

	/** Where the log is, for a page to come back with. Hidden: one that stays the same says that nobody did anything. */
	#place(now: number, at: string = this.#ports.log.head()): string {
		return this.#ports.keys.hide(`${now} ${at}`)
	}

	/** When the application last ended what this person holds, alone or with everybody's; `null` for never. */
	#endedAt(principal: string): number | null {
		const { log } = this.#ports
		const [own, all] = [log.endedAt(principal), log.endedAt(null)]
		return own === null || all === null ? own ?? all : Math.max(own, all)
	}

	/** The page of one whose access ended drops what it shows. Where everybody's may have, most lost nothing, and it only reads again. */
	#remove(socket: HubSocket, principal: string | null): void {
		if (principal === null) this.#end(socket, LIVE_CLOSE.restart, 'restart')
		else this.#end(socket, LIVE_CLOSE.removed, 'removed')
	}

	/** Closes a connection that is past its time. Asked before every frame, because the wake-up that ends it may be late. */
	#ended(socket: HubSocket, now: number): boolean {
		if (now < socket.connection().endsAt) return false
		this.#end(socket, LIVE_CLOSE.expired, 'not renewed')
		return true
	}

	#end(socket: HubSocket, code: number, reason: string): void {
		if (!socket.open) return
		const connection = socket.connection()
		this.#rate.delete(connection.id)
		socket.close(code, reason)
		this.#rooms.went(connection, this.#ports.now(), false)
	}

	#admits(id: string, now: number): boolean {
		const recent = [...(this.#rate.get(id) ?? []).filter((at) => at > now - 1_000), now]
		this.#rate.set(id, recent)
		return recent.length <= LIVE_LIMITS.framesPerSecond
	}
}

/**
 * Whether a change was known at `at`, before the person's access ended at `endedAt`. Nothing is added for two clocks that
 * differ: what they hold now was read more than that after the end, so a change left out here is one they have seen.
 */
function isKnownBefore(at: number, endedAt: number | null): boolean {
	return endedAt !== null && at <= endedAt
}

/**
 * Whether what was decided or read at `at` may be from before the end at `endedAt`. Two machines tell the two times, so
 * what is close counts as before: ended once too often, a page connects again, and the proxy decides it anew.
 */
function isBefore(at: number, endedAt: number | null): boolean {
	return endedAt !== null && at <= endedAt + LIVE_LIMITS.clocksMs
}

/** When something about the connection ends next. */
function deadline(connection: LiveConnection): number {
	return Math.min(connection.renewAt, connection.endsAt, ...connection.held.map((group) => group.until))
}

/** How long an admission lasts from its decision, however late it arrives, and when the next one is to be asked for. */
function admission({ askedAt, validUntil }: LiveCaller, now: number): Pick<LiveConnection, 'askedAt' | 'renewAt' | 'endsAt'> {
	const { least, most } = LIVE_LIMITS.renewBeforeMs
	const endsAt = Math.min(Math.min(now, askedAt) + LIVE_LIMITS.admittedMs, validUntil)
	// A token about to end is replaced by one that may be as short, so there is a pause between two renewals at least.
	return { askedAt, renewAt: Math.max(now + LIVE_LIMITS.renewAgainMs, endsAt - least - Math.random() * (most - least)), endsAt }
}

/** What its topics, its grants and its rooms take together, of what an adapter keeps beside a socket: the most of the first two. */
const CONNECTION_BYTES = 14_000

/** What a connection takes beside its socket: 11 bytes for a topic, 30 for a group of them, and its rooms. */
const heldBytes = (topics: number, groups: number): number => topics * 11 + groups * 30
const bytesOf = ({ held, rooms = [], left = {} }: LiveConnection): number =>
	heldBytes(held.reduce((topics, group) => topics + group.topics.length, 0), held.length) + seatsBytes(rooms, left)

type Times = Omit<HeldGrant, 'topics'>

/** The topics of a connection while grants are added to it, and in how many groups of the same times they are. */
class Holds {
	readonly #topics = new Map<string, Times>()
	readonly #groups = new Map<string, number>()

	/** What is left of the connection beside its rooms. */
	readonly #bytes: number

	constructor({ held, rooms = [], left = {} }: LiveConnection) {
		this.#bytes = CONNECTION_BYTES - seatsBytes(rooms, left)
		for (const { from, until, topics } of held) for (const topic of topics) this.set(topic, { from, until })
	}

	get(topic: string): Times | undefined {
		return this.#topics.get(topic)
	}

	set(topic: string, times: Times | undefined): void {
		const before = this.#topics.get(topic)
		if (before !== undefined) this.#count(before, -1)
		if (times === undefined) {
			this.#topics.delete(topic)
			return
		}
		this.#topics.set(topic, times)
		this.#count(times, 1)
	}

	get fits(): boolean {
		return this.#topics.size <= LIVE_LIMITS.topicsPerConnection && this.#groups.size <= LIVE_LIMITS.grantsPerConnection
			&& heldBytes(this.#topics.size, this.#groups.size) <= this.#bytes
	}

	groups(): readonly HeldGrant[] {
		const groups = new Map<string, HeldGrant & { readonly topics: string[] }>()
		for (const [topic, times] of this.#topics) {
			const group = groups.get(keyOf(times))
			if (group === undefined) groups.set(keyOf(times), { ...times, topics: [topic] })
			else group.topics.push(topic)
		}
		return [...groups.values()]
	}

	#count(times: Times, change: number): void {
		const count = (this.#groups.get(keyOf(times)) ?? 0) + change
		if (count === 0) this.#groups.delete(keyOf(times))
		else this.#groups.set(keyOf(times), count)
	}
}

const keyOf = ({ from, until }: Times): string => `${from} ${until}`
