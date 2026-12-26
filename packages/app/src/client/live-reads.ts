// What the page shows, and what it is told of it (ADR-0106), without React and without a connection. Every read of a key
// says when it began. Its answer brings a grant, which the hub is shown; a change that is told later than the read began
// has the key read again. What nobody tells of, or nobody for certain, is read by the clock. Everything a page may wrongly
// take for fresh ends here in one more read, never in one too few.

import { type ClientFrame, LIVE_LIMITS, LIVE_NO_CONNECTION, type LiveTicket, liveTicketSchema, unpackTopics } from '../live/protocol'
import type { LiveClock } from './live'

/** Called when a request of the page goes out. `connectLive` and `FabrikaProvider` make them; nothing else has to. */
export type LiveCall = () => {
	/** What the request says of the page's connection; `null` for nothing. */
	readonly connection: string | null
	/** Hears the answer, or `null` where the server did not say what became of the request. */
	readonly answered: (answer: { readonly live?: unknown } | null) => void
}

/**
 * Changes that come together are one round of reads, and the pages that hear of one do not all ask at once. It is meant for
 * some hundred pages that show the same thing: a hundred of them ask within this time, a thousand a second.
 */
const TOGETHER_MS = 100
/** A key that changes all the time is read this often. */
const PACE_MS = 1_000
/** How long the page's own write may keep what it changed from being read: the store reads that itself once it is answered. */
const WRITE_MS = 1_000
/** A grant is replaced this long before it ends, so two rounds of the clock may try. */
const RENEW_MS = 30_000
/** One frame of grants in this time, which leaves the other half of what the hub takes to everything else. */
const FRAME_MS = 2_000 / LIVE_LIMITS.framesPerSecond
const FRAME_LENGTH = LIVE_LIMITS.frameBytes - 1_024
/** The topics that fit in a frame, 11 characters each. */
const FRAME_TOPICS = Math.floor(FRAME_LENGTH / 14)
/** A request that never settles, as after a redirect to the sign-in, does not keep its key from being read for ever. */
export const READ_MS = 60_000

const NOTHING = (): void => {}

interface Grant {
	readonly text: string
	readonly topics: readonly string[]
	/** By the page's clock. */
	readonly until: number
	/** The open connection was shown it. */
	shown: boolean
}

/** One reading of a key: one request, or one for each page of a list. */
interface Read {
	/** Its place among the changes and the writes, all counted by one counter. */
	readonly order: number
	readonly at: number
	/** When its last request went out. */
	sentAt: number
	/** No write of this page was under way. */
	readonly calm: boolean
	/** How many of its requests are under way. */
	open: number
	/** Nobody tells of all of it. */
	poll: boolean
	/** Its last request got no answer: the server is in trouble or has too much to do, so only the clock asks again. */
	failed: boolean
	/** What it shows is the person's until then only. */
	ends: number | null
	/** The same of the read before, which the page goes on showing until it has all of this one. */
	before: number | null
	/** What its answers brought, once the page shows them. */
	readonly grants: Grant[]
	/** What changed while its requests are under way: an answer may lack it. */
	missed: Change[]
}

const sooner = (one: number | null, other: number | null): number | null => one === null ? other : other === null ? one : Math.min(one, other)

interface Key {
	/** The last read that was answered, which the page shows. */
	shown: Read | null
	/** The last that began: the store drops the answer of every older one. */
	last: Read
	/** The place of the last change of what either of them read. */
	changed: number
}

/** When what the page shows is the person's no longer: as when the last read began, until all that it asked for is answered. */
const endOf = ({ shown, last }: Key): number | null => shown !== last ? last.before : last.open === 0 ? last.ends : sooner(last.ends, last.before)

interface Change {
	readonly order: number
	readonly topics: ReadonlySet<string>
	readonly own: boolean
}

export interface LiveReadsPorts {
	readonly clock: LiveClock
	readonly random: () => number
	/** Whether the page hears of every change now: the hub was heard lately on the open connection. */
	readonly hears: () => boolean
	/** Whether a grant is of any use: there is a connection, or one may come soon. */
	readonly asks: () => boolean
	readonly send: (frame: ClientFrame) => void
	/** Reads `keys`, which changed. */
	readonly read: (keys: ReadonlySet<string>) => void
	/** An answer is another person's than the ones before it: nothing of either is to be shown. */
	readonly another: () => void
	/** The person may see what `keys` show no longer. */
	readonly drop: (keys: readonly string[]) => void
}

export class LiveReads {
	readonly #ports: LiveReadsPorts
	readonly #keys = new Map<string, Key>()
	#order = 0
	#writes = 0
	#writing = { order: 0, since: 0 }
	/** Whose the answers are that the page shows, as their grants say. The page cannot check one, so it only drops by it. */
	#person: string | null = null
	/** A write got no answer, so nobody knows whether it was committed before a read or will be after it. */
	#unsure = false
	#connection: string | null = null
	/** The topics the open connection was shown grants for. */
	readonly #held = new Set<string>()
	#cancelLook = NOTHING
	#looks = false
	#cancelShow = NOTHING
	#shows = false
	/** When the timer of `over` runs out, by the page's clock. */
	#end = Number.POSITIVE_INFINITY
	#cancelEnd = NOTHING

	constructor(ports: LiveReadsPorts) {
		this.#ports = ports
	}

	/**
	 * A read of what `key` shows, before its first request. `more` adds to what it shows: the next page of a list. A read of
	 * the whole that is under way then does not count, since a store shows one or the other.
	 */
	reading(key: string, more: boolean): LiveCall {
		const found = this.#keys.get(key)
		if (more && found !== undefined && found.shown !== null) {
			// The store gives up what it was reading, also where the first of its pages is here: it goes on with the rows of
			// before, so they are read once more.
			if (found.last !== found.shown || found.shown.open > 0) found.changed = this.#next()
			found.last = found.shown
			if (found.shown.open > 0) found.shown.ends = sooner(found.shown.ends, found.shown.before)
			// Whoever adds to a list has all of it.
			else found.shown.before = null
			return this.#call(key, found.shown)
		}
		const read = this.#read(found)
		this.#keys.set(key, { shown: found?.shown ?? null, last: read, changed: found?.changed ?? 0 })
		return this.#call(key, read)
	}

	/** One that has no request yet, after what `found` shows. */
	#read(found: Key | undefined): Read {
		const at = this.#ports.clock.now()
		return {
			order: this.#next(),
			at,
			sentAt: at,
			calm: this.#writes === 0,
			open: 0,
			poll: false,
			failed: false,
			ends: null,
			before: found === undefined ? null : endOf(found),
			grants: [],
			missed: [],
		}
	}

	/** A write of the page. Its change comes back by the name of the connection; without one it is anybody's. */
	writing(): LiveCall {
		return () => {
			if (this.#writes++ === 0) this.#writing.since = this.#ports.clock.now()
			this.#writing.order = this.#next()
			return {
				connection: this.#connection,
				answered: (answer) => {
					if (answer === null) this.#unsure = true
					if (--this.#writes === 0) this.#lookSoon()
				},
			}
		}
	}

	/**
	 * What the clock is to do with `key`: read it, leave it to a request that is under way, or nothing, because the page
	 * would have been told.
	 */
	state(key: string): 'due' | 'under way' | 'told' {
		const now = this.#ports.clock.now()
		const found = this.#keys.get(key)
		if (found === undefined) return 'due'
		const { shown, last, changed } = found
		if (last.open > 0 && now - last.sentAt < READ_MS) return 'under way'
		const told = shown === last && !shown.poll && changed < shown.order && this.#ports.hears()
			&& shown.grants.every(({ until }) => until - now > RENEW_MS)
		return told ? 'told' : 'due'
	}

	/**
	 * The store named `asked` only when it was asked at `since` for what it shows: the rest is read no more. The page may
	 * still show a copy of it, as a table does while its next page loads, so its end counts on.
	 */
	only(asked: ReadonlySet<string>, since: number): void {
		for (const [key, found] of this.#keys) {
			if (asked.has(key) || found.last.at >= since) continue
			if (endOf(found) === null) this.#keys.delete(key)
			else this.#keys.set(key, { shown: null, last: this.#read(found), changed: 0 })
		}
		this.#showSoon()
	}

	/** Whether the hub was shown the grants of every key the page shows, so that a word of it is worth something. */
	get complete(): boolean {
		return this.#grants().every(({ shown }) => shown)
	}

	/** The hub said hello: it is shown every grant, and tells what of it changed since each was read. */
	connected(connection: string): void {
		this.#connection = connection
		this.#unsure = false
		this.#held.clear()
		for (const grant of this.#grants()) grant.shown = false
		this.#showSoon()
	}

	/** `topics` changed, by a request that named the connection `origin`. */
	changed(topics: readonly string[], origin?: string): void {
		const change: Change = { order: this.#next(), topics: new Set(topics), own: origin !== undefined && origin === this.#connection }
		for (const found of this.#keys.values()) {
			if (found.last.open > 0) found.last.missed.push(change)
			this.#mark(found, change, found.shown?.grants ?? [])
		}
		this.#lookSoon()
	}

	/** Nobody can tell what changed: all of it may have, and what was granted before is worth nothing. */
	unknown(): void {
		const order = this.#next()
		for (const found of this.#keys.values()) {
			found.changed = order
			found.shown?.grants.splice(0)
		}
		this.#lookSoon()
	}

	/** The hub tells of nothing these grants cover. */
	refused(grants: readonly string[]): void {
		const texts = new Set(grants)
		for (const { shown } of this.#keys.values()) if (shown?.grants.some(({ text }) => texts.has(text)) === true) shown.poll = true
	}

	/** The hub counted to the end of the last grants of `topics` and tells of them no more, whatever the page's clock says. */
	expired(topics: readonly string[]): void {
		const change: Change = { order: this.#next(), topics: new Set(topics), own: false }
		for (const found of this.#keys.values()) this.#mark(found, change, found.shown?.grants ?? [])
		this.#lookSoon()
	}

	/** Drops what is no longer the person's by now, which is `at` where a timer for it ran out: a clock may be set back. */
	over(at = Number.NEGATIVE_INFINITY): void {
		if (at === this.#end) this.#end = Number.POSITIVE_INFINITY
		const now = Math.max(this.#ports.clock.now(), at)
		const over = [...this.#keys].filter(([, found]) => (endOf(found) ?? Number.POSITIVE_INFINITY) <= now).map(([key]) => key)
		for (const key of over) this.#keys.delete(key)
		if (over.length > 0) {
			this.#ports.drop(over)
			this.#showSoon()
		}
		const ends = [...this.#keys.values()].flatMap(({ last }) => [last.ends ?? 0, last.before ?? 0]).filter((at) => at > now)
		const next = Math.min(...ends)
		// One that counts to it goes on: asked again, a clock that was set back would have it wait longer.
		if (next === this.#end) return
		this.#cancelEnd()
		this.#end = next
		this.#cancelEnd = Number.isFinite(next) ? this.#ports.clock.after(next - now, () => this.over(next)) : NOTHING
	}

	/** Forgets everything. What a request brings that is under way is of a read nobody knows any more. */
	clear(): void {
		this.#keys.clear()
		this.#person = null
		this.#showSoon()
	}

	stop(): void {
		this.clear()
		this.#connection = null
		this.#cancelLook()
		this.#cancelShow()
		this.#cancelEnd()
	}

	#next(): number {
		return ++this.#order
	}

	#grants(): readonly Grant[] {
		return [...this.#keys.values()].flatMap(({ shown }) => shown?.grants ?? [])
	}

	#call(key: string, read: Read): LiveCall {
		return () => {
			const at = this.#ports.clock.now()
			read.open++
			read.sentAt = at
			// Between two pages nobody knows whether there is another, so the end of before is looked at with each of them.
			this.over()
			const answered = (answer: { readonly live?: unknown } | null): void => {
				const changes = read.missed
				if (--read.open === 0) read.missed = []
				const found = this.#keys.get(key)
				if (found?.last !== read) return
				const parsed = liveTicketSchema.safeParse(answer?.live)
				const ticket: LiveTicket = parsed.success ? parsed.data : {}
				const granted = ticket.grant === undefined ? null : payloadOf(ticket.grant)
				// The store shows an answer after this, and none from before a wipe.
				if (granted !== null && this.#person !== null && granted.person !== this.#person) {
					this.#ports.another()
					return
				}
				this.#person = granted?.person ?? this.#person
				read.failed = answer === null
				if (answer !== null) found.shown = read
				const grant = answer === null ? null : this.#taken(read, ticket, granted?.topics ?? null, at)
				if (grant === null) {
					// No answer, a refusal, or one that does not say when it ends: the page may go on showing the read before.
					read.poll = true
					read.ends = sooner(read.ends, read.before)
				} else {
					for (const change of changes) this.#mark(found, change, [grant])
				}
				this.#showSoon()
				this.over()
				this.#lookSoon()
			}
			return { connection: this.#ports.asks() ? this.#connection ?? LIVE_NO_CONNECTION : null, answered }
		}
	}

	/** Adds what an answer says to its read, and answers its grant. */
	#taken(read: Read, ticket: LiveTicket, topics: readonly string[] | null, at: number): Grant | null {
		// The time runs from when the server answered: not before the request went out, and on a slow way not long after.
		const until = Math.min(this.#ports.clock.now(), at + 1_000) + (ticket.for ?? 0)
		if (ticket.ends === true) read.ends = Math.min(until, read.ends ?? until)
		if (ticket.poll === true) read.poll = true
		if (topics === null || ticket.grant === undefined) return null
		const grant: Grant = { text: ticket.grant, topics, until, shown: false }
		read.grants.push(grant)
		return grant
	}

	#mark(found: Key, change: Change, grants: readonly Grant[]): void {
		// The page's own write was over when the last read began, so that has it.
		const { calm, order } = found.last
		if (change.own && calm && order > this.#writing.order && !this.#unsure) return
		if (grants.some(({ topics }) => topics.some((topic) => change.topics.has(topic)))) found.changed = Math.max(found.changed, change.order)
	}

	// The reads of what changed.

	#lookSoon(): void {
		if (this.#looks) return
		if ([...this.#keys.values()].some(({ last, changed }) => changed > last.order && !last.failed)) this.#lookAfter(this.#ports.random() * TOGETHER_MS)
	}

	#lookAfter(ms: number): void {
		this.#looks = true
		this.#cancelLook = this.#ports.clock.after(ms, () => {
			this.#looks = false
			this.#look()
		})
	}

	#look(): void {
		const now = this.#ports.clock.now()
		const free = this.#writes === 0 ? now : this.#writing.since + WRITE_MS
		const keys = new Set<string>()
		let next = Number.POSITIVE_INFINITY
		for (const [key, { last, changed }] of this.#keys) {
			// What is under way is read again once it is answered: a store shows the answer of its last request only.
			if (changed < last.order || last.failed || (last.open > 0 && now - last.sentAt < READ_MS)) continue
			const from = Math.max(free, last.at + PACE_MS)
			if (from <= now) keys.add(key)
			else next = Math.min(next, from)
		}
		if (Number.isFinite(next)) this.#lookAfter(next - now)
		if (keys.size > 0) this.#ports.read(keys)
	}

	// The grants on their way to the hub.

	#showSoon(): void {
		if (this.#shows || this.#connection === null) return
		this.#shows = true
		this.#cancelShow = this.#ports.clock.after(FRAME_MS, () => {
			this.#shows = false
			if (this.#connection !== null && this.#show()) this.#showSoon()
		})
	}

	/** Shows the hub the next grants, and gives back what nothing on the page needs; whether there is more. */
	#show(): boolean {
		const now = this.#ports.clock.now()
		const grants = this.#grants().filter(({ until }) => until > now)
		const needed = new Set(grants.flatMap(({ topics }) => topics))
		const topics = [...this.#held].filter((topic) => !needed.has(topic)).slice(0, FRAME_TOPICS)
		if (topics.length > 0) {
			for (const topic of topics) this.#held.delete(topic)
			this.#ports.send({ type: 'unsub', topics })
			return true
		}
		const next: string[] = []
		let length = 0
		for (const grant of grants) {
			if (grant.shown) continue
			length += grant.text.length + 3
			if (next.length > 0 && (length > FRAME_LENGTH || next.length === LIVE_LIMITS.grantsPerConnection)) break
			next.push(grant.text)
			grant.shown = true
			for (const topic of grant.topics) this.#held.add(topic)
		}
		if (next.length > 0) this.#ports.send({ type: 'sub', grants: next })
		return grants.some(({ shown }) => !shown)
	}
}

/** Whose a grant is and its topics, which the hub names when they change; `null` for one of another release. */
function payloadOf(grant: string): { readonly person: string; readonly topics: readonly string[] } | null {
	try {
		const [body = ''] = grant.split('.')
		const payload: unknown = JSON.parse(atob(body.replaceAll('-', '+').replaceAll('_', '/')))
		if (typeof payload !== 'object' || payload === null) return null
		const [person, packed]: unknown[] = [Reflect.get(payload, 'p'), Reflect.get(payload, 't')]
		return typeof person === 'string' && typeof packed === 'string' ? { person, topics: unpackTopics(packed) } : null
	} catch {
		return null
	}
}
