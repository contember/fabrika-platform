// From the commit to the open pages (ADR-0106): what a transaction wrote down of its changes is read right before its
// commit, told to the hub after it and only then deleted. The hub hears fingerprints, never a name. Whoever lost access to
// something holds nothing any more before anybody hears of a change: right before each change is told, every end that the
// table still holds is told and taken out of it, whoever wrote it down, and while one cannot be told, nothing is told at
// all. A release whose triggers do not stand tells ends and nothing else, and says so to the operator. Nothing here fails a
// request: what was not told stays in the table, and the next transaction or the next page that renews tells it.

import { type DataAccess, LIVE_MOST, type LiveBatch, type LiveChanges, type LiveSilence, type Session, type Told } from '@fabrika/db/framework'
import type { LiveTables } from '@fabrika/db/tables'
import type { LiveKeys } from './grant'
import { LIVE_ENDS, type LivePort } from './port'

/** How often one process looks for what nobody told, at most, and how long one look goes on. */
const LOOK_AGAIN_MS = 5_000
/** How many marks the views are asked about in one round, which `LIVE_MARKS.rows` of `@fabrika/db` allows for each, and how many wait at most. */
const MARKS = { asked: 100, waiting: 1_000 }
/** From when on a round that did not end is taken for dead: a Worker's request may be gone with it. */
const ASKING_MS = 30_000
/** How often whoever waits for a round looks whether it is over. */
export const ASK_AGAIN_MS = 100
/** How long the triggers of another release are nobody's fault: a deploy puts its own in place before it takes over. */
const DEPLOYING_MS = 10 * 60_000
/** How often one process says that it tells nothing. */
const SILENT_AGAIN_MS = 60 * 60_000

export interface LiveTellerParts {
	/** `null` where the environment runs no hub: nobody is there to be told, and nothing is kept for them. */
	readonly to: { readonly hub: LivePort; readonly keys: LiveKeys } | null
	readonly tables: LiveTables
	/** Names the triggers that the deploy of this release put in place (`LiveChanges.standing`). */
	readonly standing: string
	readonly changes: LiveChanges
	readonly data: DataAccess
	/** Other triggers stand than those of this release's deploy, and not because one is just under way. */
	readonly silent: (why: LiveSilence) => Promise<void>
	/** A view of `live.readers` that did not answer who reads `table`: its readers' pages find out by the clock. */
	readonly unanswered: (table: string, view: string, error: unknown) => Promise<void>
}

/** The one topic that is of no table: this person has access to something more, and reads again what they look at. */
export const gainTopic = (principal: string): string => `+#${principal}`

/** One transaction being told of. None of the promises rejects. */
export interface Telling {
	readonly told: Promise<void>
	/** Settles once whoever lost access holds nothing any more, or nobody could be asked; `null` where nobody lost any. */
	readonly ended: Promise<void> | null
	/** What is done besides, once it was told: the views are asked who reads its rows, and what others left is told. */
	readonly after: Promise<void>
}

interface ReadBatch extends LiveBatch, Told {}

export class LiveTeller {
	readonly #parts: LiveTellerParts
	// What it remembers may be gone after each request, with a Worker's isolate.
	/** When it last looked for what others left. Forgotten each time, every write and renewal looks. */
	#looked = Number.NEGATIVE_INFINITY
	/** The marks no view was asked about yet, and the connection whose page made the change. Forgotten, their readers find out by the clock. */
	readonly #marks = new Map<string, string | null>()
	/** Until when a round is under way. Forgotten each time, a view is asked by more requests at once. */
	#askingUntil = 0
	/** When it last said that it tells nothing. Forgotten each time, it says so at every look. */
	#said = Number.NEGATIVE_INFINITY

	constructor(parts: LiveTellerParts) {
		this.#parts = parts
	}

	/** What the transaction of `session` changed, as its last statement; it takes access from the people `closed` too. */
	async written(session: Session, closed: readonly string[]): Promise<LiveBatch | null> {
		if (this.#parts.to !== null) {
			await this.#parts.changes.take(session, closed)
			return await this.#parts.changes.written(session)
		}
		await this.#parts.changes.drop(session)
		return null
	}

	/**
	 * After the commit. `origin` is the connection whose page asked for the change, and `closed` settles once single
	 * connections that the transaction closed are gone.
	 */
	tell(batch: LiveBatch, origin: string | null, closed: Promise<void> | null): Telling {
		const read = this.#readable(batch)
		const { promise: ended, resolve } = Promise.withResolvers<void>()
		const told = async (): Promise<void> => {
			try {
				// Nobody knows whose access one ended that cannot be read, so whoever's still waits in the table is told of it.
				await Promise.all([closed, read === null ? this.#ends() : this.#end(read)])
				resolve()
				if (read === null) failed()
				else await this.#publish(read, origin)
			} catch {
				failed()
			}
			resolve()
		}
		const done = told()
		const after = async (): Promise<void> => {
			await done
			if (read !== null) await this.#ask(marksOf(read))
			await this.rest()
		}
		return { told: done, ended: read !== null && read.lost === null && closed === null ? null : ended, after: after() }
	}

	#read(batch: LiveBatch): ReadBatch {
		return { ...batch, ...this.#parts.changes.told(this.#parts.tables, batch) }
	}

	/** `null` for one that cannot be read: its change was committed, so no request fails for it, and no other batch waits for it. */
	#readable(batch: LiveBatch): ReadBatch | null {
		try {
			return this.#read(batch)
		} catch {
			return null
		}
	}

	/**
	 * Tells what others committed and did not tell; `null` where this process looked a moment ago. It never rejects. Nobody
	 * waits for a look that another request began: on Workers that one may end with its request.
	 */
	rest(): Promise<void> | null {
		const now = Date.now()
		if (this.#parts.to === null || now - this.#looked < LOOK_AGAIN_MS) return null
		this.#looked = now
		return this.#rest(now + LOOK_AGAIN_MS)
	}

	async #rest(until: number): Promise<void> {
		const { changes, data } = this.#parts
		const marks: string[] = []
		let whole = true
		try {
			// First, so that nothing here keeps the table from being cleared: no hub that does not answer, no other's triggers.
			await changes.forgetOld(data.direct())
			if (!await this.#ends()) return
			let after: string | null = null
			do {
				const left: readonly LiveBatch[] = await changes.left(data.direct(), after)
				for (const batch of left) {
					if (Date.now() >= until) break
					const read = this.#readable(batch)
					if (read === null) {
						whole = false
						continue
					}
					marks.push(...marksOf(read))
					// Each by itself: the hub knows one that it was told before, and one that it does not take holds up no other.
					await this.#publish(read, null).catch(() => {
						whole = false
					})
				}
				after = Date.now() >= until ? null : left.at(-1)?.key ?? null
			} while (after !== null)
		} catch {
			whole = false
		}
		if (!whole) failed()
		await this.#ask(marks)
	}

	/**
	 * Tells the hub whose access `batch` ended, and takes that out of the table: no later attempt ends anything again. It
	 * rejects while the hub does not take one.
	 */
	async #end(batch: ReadBatch): Promise<void> {
		const { to, changes, data } = this.#parts
		if (to === null || batch.lost === null) return
		const session = data.direct()
		const people = await batch.lost(session)
		const ends = (people ?? [null]).map((principal) => ({ principal }))
		// Up to now, also where the change is an older one that nobody told: nothing says when it was committed, and until then
		// a connection was admitted by what it took away. Where that was long ago, a page connects once more than it had to.
		for (const some of chunks(ends, LIVE_ENDS)) await to.hub.remove(some, Date.now())
		await changes.ended(session, batch)
	}

	/**
	 * Tells every end that waits, of this process or another, however old, and rejects where one waits still. Answers whether
	 * a change may be told then: only what the triggers of this release's deploy wrote down means what it takes it for.
	 */
	async #ends(): Promise<boolean> {
		const { changes, data, standing, tables } = this.#parts
		let last: string | null = null
		for (;;) {
			const { end, silent } = await changes.waiting(data.direct(), standing)
			if (end !== null) {
				// Told and there still: to look again would find it for ever, and to go on would tell a change before it.
				if (end.key === last) throw new Error('an end that was told is still in the table')
				last = end.key
				await this.#end(this.#read(end))
				continue
			}
			// A contract that tells of no table has no triggers to miss.
			if (silent === null || Object.keys(tables).length === 0) return true
			const now = Date.now()
			if (silent.ms >= DEPLOYING_MS && now - this.#said >= SILENT_AGAIN_MS) {
				this.#said = now
				await this.#parts.silent(silent.why)
			}
			return false
		}
	}

	/**
	 * Tells the hub what changed, and deletes what was told. It rejects while the hub does not take an end that waits: whoever
	 * lost access would hear of what changed since. The marked rows wait for `#ask`.
	 */
	async #publish(batch: ReadBatch, origin: string | null): Promise<void> {
		const { to, changes, data } = this.#parts
		if (to === null) return
		const session = data.direct()
		const at = Date.now()
		const gained = await batch.gained?.(session) ?? []
		// Counted together: where that is more than one transaction may take of what the hub remembers, whoever gained
		// something finds out when their grant ends.
		const topics = batch.topics.length + gained.length > LIVE_MOST ? batch.topics : [...batch.topics, ...gained.map(gainTopic)]
		// The last thing before it: whose access ended before this began is told of it, or the change waits.
		if (!await this.#ends()) return
		if (topics.length > 0) await to.hub.publish({ ids: [batch.id], topics: to.keys.published(topics), at, origin })
		await changes.forget(session, batch)
		for (const mark of marksOf(batch)) {
			const known = this.#marks.get(mark)
			// Changed for two pages, it is news to both.
			if (known !== undefined || this.#marks.size < MARKS.waiting) this.#marks.set(mark, known === undefined || known === origin ? origin : null)
		}
	}

	/**
	 * Sees to it that the views are asked about `marks`: waits until somebody's round has taken them, and is the next where
	 * nobody's has. One round at a time in a process, with all that came meanwhile in the next one: however slow a view is,
	 * it takes one connection. Each waits by a clock of its own: on Workers the round of another request may end with it. Nor
	 * longer than a round may take: a row written all the time is marked anew by writes that wait for it themselves.
	 */
	async #ask(marks: readonly string[]): Promise<void> {
		const until = Date.now() + ASKING_MS
		while (Date.now() < until && marks.some((mark) => this.#marks.has(mark))) {
			if (Date.now() >= this.#askingUntil) await this.#round()
			else await new Promise<void>((resolve) => setTimeout(resolve, ASK_AGAIN_MS))
		}
	}

	/** Asks the views who reads the oldest marked rows, and tells them. Nobody asks again about what one did not answer. It never rejects. */
	async #round(): Promise<void> {
		const { to, tables, changes, data } = this.#parts
		if (to === null) return
		const until = Date.now() + ASKING_MS
		this.#askingUntil = until
		const asked = [...this.#marks].slice(0, MARKS.asked)
		for (const [mark] of asked) this.#marks.delete(mark)
		const origins = new Set(asked.map(([, origin]) => origin))
		/** Before the views are asked: whoever loses access from here on is told nothing of what they answer. */
		const at = Date.now()
		const topics = new Set<string>()
		const reports: Promise<void>[] = []
		try {
			for (const { table, view, topics: ask } of changes.told(tables, { key: '', id: '', written: asked.map(([mark]) => mark) }).marked) {
				try {
					for (const topic of await ask(data.direct())) topics.add(topic)
				} catch (error) {
					reports.push(this.#parts.unanswered(table, view, error))
				}
			}
			if (topics.size > 0 && await this.#ends()) {
				const [origin = null] = origins
				await to.hub.publish({ ids: [], topics: to.keys.published(topics), at, origin: origins.size === 1 ? origin : null })
			}
		} catch {
			failed()
		} finally {
			if (this.#askingUntil === until) this.#askingUntil = 0
		}
		await Promise.all(reports)
	}
}

/** The rows of `batch` that a view is asked about. */
const marksOf = (batch: Told): readonly string[] => batch.marked.flatMap(({ marks }) => marks)

function chunks<T>(all: readonly T[], size: number): readonly (readonly T[])[] {
	return Array.from({ length: Math.ceil(all.length / size) }, (_, index) => all.slice(index * size, (index + 1) * size))
}

/** The driver's or the hub's message may name a row, so the line does not carry it. */
function failed(): void {
	console.error('fabrika: open pages were not told of a change yet: live_publish_failed; a later transaction or renewal tells it')
}
