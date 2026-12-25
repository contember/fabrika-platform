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
		const told = async (): Promise<void> => {
			try {
				await this.#publish([read], origin, 'keep', resolve)
			} catch {
				failed()
			}
			resolve()
			await this.rest()
		}
		return { told: told(), ended: read.lost === null ? null : ended }
	}

	#read(batch: LiveBatch): ReadBatch {
		return { ...batch, ...this.#parts.changes.told(this.#parts.tables, batch) }
	}

	/** What others committed and did not tell, unless this process looked a moment ago. It never rejects. */
	async rest(): Promise<void> {
		const now = Date.now()
		if (this.#parts.to === null || now - this.#looked < LOOK_AGAIN_MS) return
		this.#looked = now
		const { changes, data } = this.#parts
		try {
			for (let left = await changes.left(data.direct()); left.length > 0; left = await changes.left(data.direct())) {
				await this.#publish(left.map((batch) => this.#read(batch)), null, 'forget')
			}
		} catch {
			failed()
		}
	}

	/**
	 * Asks the views who reads the marked rows, tells the hub, and deletes what it told. The hub counts a change whose ids
	 * it all knows as told. So a batch whose view did not answer goes under another name and stays for one more try.
	 */
	async #publish(batches: readonly ReadBatch[], origin: string | null, unanswered: 'keep' | 'forget', ended = () => {}): Promise<void> {
		const { to, changes, data } = this.#parts
		if (to === null) return
		/** Before the views are asked: whoever loses access from here on is told nothing of what they answer. */
		const at = Date.now()
		const lost = new Set((await Promise.all(batches.map(({ lost }) => lost?.(data.direct()) ?? []))).flat())
		for (const ends of chunks([...lost].map((principal) => ({ principal })), LIVE_ENDS)) await to.hub.remove(ends, Date.now())
		ended()
		const reports: Promise<void>[] = []
		const told = await Promise.all(batches.map(async ({ key, id, topics, marked, gained }) => {
			const gains = (await gained?.(data.direct()) ?? []).map(gainTopic)
			const asked = await Promise.all(marked.map(async ({ table, view, topics }) => {
				try {
					return await topics(data.direct())
				} catch (error) {
					reports.push(this.#parts.unanswered(table, view, error))
					return null
				}
			}))
			const whole = asked.every((answer) => answer !== null)
			return { key, id: whole ? id : `${id}?`, topics: [...topics, ...gains, ...asked.flatMap((answer) => answer ?? [])], whole }
		}))
		const topics = new Set(told.flatMap((batch) => batch.topics))
		if (topics.size > 0) await to.hub.publish({ ids: told.map(({ id }) => id), topics: to.keys.published(topics), at, origin })
		await changes.forget(data.direct(), told.filter(({ whole }) => whole || unanswered === 'forget').map(({ key }) => key))
		await Promise.all(reports)
	}
}

function chunks<T>(all: readonly T[], size: number): readonly (readonly T[])[] {
	return Array.from({ length: Math.ceil(all.length / size) }, (_, index) => all.slice(index * size, (index + 1) * size))
}

/** The driver's or the hub's message may name a row, so the line does not carry it. */
function failed(): void {
	console.error('fabrika: open pages were not told of a change yet: live_publish_failed; a later transaction or renewal tells it')
}
