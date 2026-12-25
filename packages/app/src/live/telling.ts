// From the commit to the open pages (ADR-0106): what a transaction wrote down of its changes is read right before its
// commit, told to the hub after it and only then deleted. The hub hears fingerprints, never a name. Whoever lost access to
// something holds nothing any more before anybody hears of a change. Nothing here fails a request: what was not told stays
// in the table, and the next transaction or the next page that renews tells it.

import type { DataAccess, LiveBatch, LiveChanges, Session, Told } from '@fabrika/db/framework'
import type { LiveTables } from '@fabrika/db/tables'
import type { LiveKeys } from './grant'
import { LIVE_ENDS, type LivePort } from './port'

/** How often one process looks for what nobody told, at most. */
const LOOK_AGAIN_MS = 5_000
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
	#looked = Number.NEGATIVE_INFINITY
	/** The transactions being told by the requests that made them. */
	readonly #telling = new Set<string>()
	/** The look under way. */
	#resting: Promise<void> | null = null
	/** The transactions a view did not answer about once. */
	readonly #unanswered = new Set<string>()

	constructor(parts: LiveTellerParts) {
		this.#parts = parts
	}

	/** What the transaction of `session` changed, as its last statement. */
	async written(session: Session): Promise<LiveBatch | null> {
		if (this.#parts.to !== null) return await this.#parts.changes.written(session)
		await this.#parts.changes.drop(session)
		return null
	}

	/** After the commit. `origin` is the connection whose page asked for the change. */
	tell(batch: LiveBatch, origin: string | null): Telling {
		const read = this.#read(batch)
		const { promise: ended, resolve } = Promise.withResolvers<void>()
		this.#telling.add(batch.key)
		const told = async (): Promise<void> => {
			try {
				await this.#end(read)
				resolve()
				// Whose access ended before, and could not be told then, hears nothing of what changed since.
				await this.rest()
				await this.#publish(read, origin)
			} catch {
				failed()
			}
			this.#telling.delete(batch.key)
			resolve()
		}
		return { told: told(), ended: read.lost === null ? null : ended }
	}

	#read(batch: LiveBatch): ReadBatch {
		return { ...batch, ...this.#parts.changes.told(this.#parts.tables, batch) }
	}

	/** Tells what others committed and did not tell; `null` where this process looked a moment ago. It never rejects. */
	rest(): Promise<void> | null {
		const now = Date.now()
		if (this.#parts.to !== null && this.#resting === null && now - this.#looked >= LOOK_AGAIN_MS) {
			this.#looked = now
			this.#resting = this.#rest().finally(() => {
				this.#resting = null
			})
		}
		return this.#resting
	}

	async #rest(): Promise<void> {
		const { changes, data } = this.#parts
		try {
			let after: string | null = null
			do {
				const left: readonly LiveBatch[] = await changes.left(data.direct(), after)
				const found = left.filter(({ key }) => !this.#telling.has(key)).map((batch) => this.#read(batch))
				for (const batch of found) await this.#end(batch)
				// Each by itself: the hub knows one that it was told before, and nobody hears of that a second time.
				for (const batch of found) await this.#publish(batch, null)
				after = left.at(-1)?.key ?? null
			} while (after !== null)
		} catch {
			failed()
		}
	}

	/** Tells the hub who lost access to something, before anybody hears what changed. */
	async #end({ lost }: ReadBatch): Promise<void> {
		const { to, data } = this.#parts
		if (to === null || lost === null) return
		const people = (await lost(data.direct())).map((principal) => ({ principal }))
		// Up to now, also where the change is an older one that nobody told: nothing says when it was committed, and until then
		// a connection was admitted by what it took away. Where that was long ago, a page connects once more than it had to.
		for (const ends of chunks(people, LIVE_ENDS)) await to.hub.remove(ends, Date.now())
	}

	/**
	 * Tells the hub what changed, asks the views who reads the marked rows, and deletes what was told. The marks of a view
	 * that did not answer stay, for one more try.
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
		for (const { table, view, marks, topics: ask } of batch.marked) {
			try {
				for (const topic of await ask(session)) topics.add(topic)
				ids.push(`${batch.id}%${to.keys.topics([`${table}%${view}`]).join()}`)
			} catch (error) {
				kept.push(...marks)
				reports.push(this.#parts.unanswered(table, view, error))
			}
		}
		if (topics.size > 0) await to.hub.publish({ ids, topics: to.keys.published(topics), at, origin })
		const again = kept.length > 0 && this.#firstTry(batch.key)
		await changes.forget(session, batch, again ? kept : [])
		await Promise.all(reports)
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

/** The driver's or the hub's message may name a row, so the line does not carry it. */
function failed(): void {
	console.error('fabrika: open pages were not told of a change yet: live_publish_failed; a later transaction or renewal tells it')
}
