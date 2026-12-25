// From the commit to the open pages (ADR-0106): what a transaction wrote down of its changes is read right before its
// commit, told to the hub after it and only then deleted. The hub hears fingerprints, never a name. Whoever lost access to
// something holds nothing any more before anybody hears of a change: right before each change is told, every end that the
// table still holds is told and taken out of it, whoever wrote it down, and while one cannot be told, nothing is told at
// all. Nothing here fails a request: what was not told stays in the table, and the next transaction or the next page that
// renews tells it.

import type { DataAccess, LiveBatch, LiveChanges, Session, Told } from '@fabrika/db/framework'
import type { LiveTables } from '@fabrika/db/tables'
import type { LiveKeys } from './grant'
import { LIVE_ENDS, type LivePort } from './port'

/** How often one process looks for what nobody told, at most. */
const LOOK_AGAIN_MS = 5_000
/** A principal's id is a UUID, so a longer text is nobody's. An end too large for the way to the hub would hold up every change. */
const PRINCIPAL_LENGTH = 1_000
/** How many transactions a process remembers that a view did not answer about. */
const UNANSWERED = 1_000

export interface LiveTellerParts {
	/** `null` where the environment runs no hub: nobody is there to be told, and nothing is kept for them. */
	readonly to: { readonly hub: LivePort; readonly keys: LiveKeys } | null
	readonly tables: LiveTables
	readonly changes: LiveChanges
	readonly data: DataAccess
	/** A view of `live.readers` that did not answer who reads `table`: its readers' pages find out by the clock. */
	readonly unanswered: (table: string, view: string, error: unknown) => Promise<void>
}

/** The one topic that is of no table: this person has access to something more, and reads again what they look at. */
export const gainTopic = (principal: string): string => `+#${principal}`

/** One transaction being told of. Neither promise rejects. */
export interface Telling {
	readonly told: Promise<void>
	/** Settles once whoever lost access holds nothing any more, or nobody could be asked; `null` where nobody lost any. */
	readonly ended: Promise<void> | null
}

interface ReadBatch extends LiveBatch, Told {}

export class LiveTeller {
	readonly #parts: LiveTellerParts
	// What it remembers only spares work and words: a Worker's isolate may be gone after each request.
	/** When it last looked for what others left. Forgotten each time, every write and renewal looks. */
	#looked = Number.NEGATIVE_INFINITY
	/** The transactions a view did not answer about once. Forgotten each time, every look asks it again for ten minutes. */
	readonly #unanswered = new Set<string>()
	/** Whether the log says already that an end waits for another release. Forgotten each time, every look says so. */
	#silent = false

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
		const read = this.#read(batch)
		const { promise: ended, resolve } = Promise.withResolvers<void>()
		const told = async (): Promise<void> => {
			try {
				await Promise.all([closed, this.#end(read)])
				resolve()
				await this.#publish(read, origin)
			} catch (error) {
				failed(error)
			}
			resolve()
			await this.rest()
		}
		return { told: told(), ended: read.lost === null && closed === null ? null : ended }
	}

	#read(batch: LiveBatch): ReadBatch {
		return { ...batch, ...this.#parts.changes.told(this.#parts.tables, batch) }
	}

	/**
	 * Tells what others committed and did not tell; `null` where this process looked a moment ago. It never rejects. Nobody
	 * waits for a look that another request began: on Workers that one may end with its request.
	 */
	rest(): Promise<void> | null {
		const now = Date.now()
		if (this.#parts.to === null || now - this.#looked < LOOK_AGAIN_MS) return null
		this.#looked = now
		return this.#rest()
	}

	async #rest(): Promise<void> {
		const { changes, data } = this.#parts
		try {
			await this.#ends()
			let after: string | null = null
			do {
				const left: readonly LiveBatch[] = await changes.left(data.direct(), after)
				// Each by itself: the hub knows one that it was told before, and nobody hears of that a second time.
				for (const batch of left) await this.#publish(this.#read(batch), null)
				after = left.at(-1)?.key ?? null
			} while (after !== null)
		} catch (error) {
			failed(error)
		}
	}

	/**
	 * Tells the hub whose access `batch` ended, and takes that out of the table: no later attempt ends anything again. It
	 * rejects while the hub does not take one, and answers whether all were told: one may be of somebody whom only another
	 * release can name.
	 */
	async #end(batch: ReadBatch): Promise<boolean> {
		const { to, changes, data } = this.#parts
		if (to === null || batch.lost === null) return true
		const session = data.direct()
		const people = (await batch.lost(session)).filter((principal) => principal.length <= PRINCIPAL_LENGTH).map((principal) => ({ principal }))
		// Up to now, also where the change is an older one that nobody told: nothing says when it was committed, and until then
		// a connection was admitted by what it took away. Where that was long ago, a page connects once more than it had to.
		for (const ends of chunks(people, LIVE_ENDS)) await to.hub.remove(ends, Date.now())
		return await changes.ended(session, batch, batch.unknown)
	}

	/** Tells every end that waits, of this process or another, however old, and rejects where one waits still. */
	async #ends(): Promise<void> {
		const { changes, data } = this.#parts
		/** The last that waits for another release. It keeps nobody waiting whom this one can name. */
		let waits: string | null = null
		for (;;) {
			const ends = await changes.ends(data.direct(), waits)
			if (ends.length === 0) break
			for (const batch of ends) if (!(await this.#end(this.#read(batch)))) waits = batch.key
		}
		if (waits !== null && !this.#silent) {
			console.error(
				'fabrika: live_end_unknown: access ended by a relation this release does not know; until a release that does says whose it was, or ten minutes have passed, open pages are told of no change',
			)
		}
		this.#silent = waits !== null
		if (waits !== null) throw new EndWaits()
	}

	/**
	 * Tells the hub what changed, asks the views who reads the marked rows, and deletes what was told. The marks of a view
	 * that did not answer stay, for one more try. It rejects while the hub does not take an end that waits: whoever lost
	 * access would hear of what changed since.
	 */
	async #publish(batch: ReadBatch, origin: string | null): Promise<void> {
		const { to, changes, data } = this.#parts
		if (to === null) return
		/** Before the views are asked: whoever loses access from here on is told nothing of what they answer. */
		const at = Date.now()
		// One question after another, so that telling holds one connection of the few there are.
		const session = data.direct()
		const topics = new Set([...batch.topics, ...(await batch.gained?.(session) ?? []).map(gainTopic)])
		// The hub passes over a change it knows by all its names, so what a view answers has one of its own: told later, by
		// itself or with the rest again because the process died in between, it is news still.
		const ids = topics.size === 0 ? [] : [batch.id]
		const kept: string[] = []
		const reports: Promise<void>[] = []
		for (const { table, view, name, marks, topics: ask } of batch.marked) {
			try {
				for (const topic of await ask(session)) topics.add(topic)
				ids.push(`${batch.id}%${to.keys.topics([name]).join()}`)
			} catch (error) {
				kept.push(...marks)
				reports.push(this.#parts.unanswered(table, view, error))
			}
		}
		try {
			if (topics.size > 0) {
				// The last thing before it, after the views: whose access ended before this began is told of it, or the change waits.
				await this.#ends()
				await to.hub.publish({ ids, topics: to.keys.published(topics), at, origin })
			}
			const again = kept.length > 0 && this.#firstTry(batch.key)
			await changes.forget(session, batch, again ? kept : [])
		} finally {
			await Promise.all(reports)
		}
	}

	/** Whether this process asked about `key` for the first time. Another one may have the second try, so the oldest go. */
	#firstTry(key: string): boolean {
		if (this.#unanswered.delete(key)) return false
		for (const oldest of this.#unanswered) if (this.#unanswered.size >= UNANSWERED) this.#unanswered.delete(oldest)
		this.#unanswered.add(key)
		return true
	}
}

function chunks<T>(all: readonly T[], size: number): readonly (readonly T[])[] {
	return Array.from({ length: Math.ceil(all.length / size) }, (_, index) => all.slice(index * size, (index + 1) * size))
}

/** Nothing is told while an end waits for a release that knows whose it is. The log said so once. */
class EndWaits extends Error {}

/** The driver's or the hub's message may name a row, so the line does not carry it. */
function failed(error: unknown): void {
	if (error instanceof EndWaits) return
	console.error('fabrika: open pages were not told of a change yet: live_publish_failed; a later transaction or renewal tells it')
}
