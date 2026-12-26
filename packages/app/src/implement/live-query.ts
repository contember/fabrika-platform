// What a page that shows a query's answer is told of (ADR-0106): the query is watched while it reads, and once its
// transaction is over the policy says which topics tell of what it read. The answer then carries a grant for them, which
// the page shows the hub. A page gets one only for its own request, and never a reason why something is not told: a
// reason names a table. Nothing here fails a query. Where it cannot tell, the page asks again by the clock.

import type { CapabilityGrant, ContainerGrant } from '@fabrika/db/capability'
import type { DataAccess, LiveAnswer, LiveChanges, ReadLog, SiteRead } from '@fabrika/db/framework'
import type { LiveDeclaration } from '../contract/live'
import type { LiveKeys, RoomGrant } from '../live/grant'
import { LIVE_LIMITS, type LiveTicket } from '../live/protocol'
import { ROOM_WIRE, type RoomTicket } from '../live/room-protocol'
import { gainTopic } from '../live/telling'
import { CapabilityRefusedError } from './capability'
import { ServerFault } from './faults'

/** Why the page of an answer also asks by the clock: for the application's author, never for the page. */
export interface LiveGapReport {
	/** The table, or what else the query read. */
	readonly read: string
	readonly gap:
		| LiveAnswer['gaps'][number]['gap']
		/** `live: false`. */
		| 'declared_off'
		/** The database did not say, or not in time. */
		| 'no_answer'
		/** Another application, a service, an address outside or IAM answered a part of it. */
		| 'outside'
		/** It answered a file that waits for its scan, whose verdict changes no row of the table. */
		| 'scanned'
		/** More topics than one answer may have. */
		| 'too_many_topics'
		/** The triggers in the database are not this release's, or were put there while the query ran: its page is told of nothing. */
		| 'other_triggers'
}

/** What one answer's page is told of, as the test kit and `fabrika app dev` show it. */
export interface LiveReport {
	readonly endpoint: string
	readonly topics: readonly string[]
	readonly gaps: readonly LiveGapReport[]
}

/** What the endpoint says of all its answers. */
export interface LiveEndpoint {
	readonly id: string
	/** `live`; `null` for a query that does not declare it. */
	readonly declared: LiveDeclaration | null
	/** Whether it declares another application or an address outside, where no table says that something changed. */
	readonly outside: boolean
	/** Whether it declares a service, which may follow from tables that `live.reads` names. */
	readonly service: boolean
	/** What `ctx.caller` is read from, where nobody is told of a change: a view, or a table that says `live: false`. */
	readonly caller: string | null
}

export interface LiveReader {
	readonly principal: string
	readonly external: boolean
	/** Whether the token holds an action in the whole of a node. */
	readonly holds: (action: string, dimension: string, value: string) => boolean
	/** Epoch milliseconds: the end of the token the query was answered by. */
	readonly validUntil: number
}

/** One query being answered. `check` refuses `ctx.live` outside its handler. */
export class LiveQuery implements ReadLog {
	/** Before the first read, so whatever is committed from here on the answer may lack. */
	readonly startedAt = Date.now()
	readonly context: { readonly live: { readonly until: (at: unknown) => void; readonly nodes: (dimension: unknown, ids: unknown) => void } }
	readonly #held: CapabilityGrant[] = []
	readonly #reads = new Map<string, SiteRead>()
	readonly #inside = new Map<string, Set<string>>()
	readonly #scanned = new Set<string>()
	#until: number | null = null

	constructor(site: string, dimensions: ReadonlySet<string>, check: () => void) {
		const refused = (message: string) => new CapabilityRefusedError('refused_live', `${site}: ctx.live.${message}`)
		this.context = {
			live: Object.freeze({
				until: (at: unknown) => {
					check()
					const until = at instanceof Date ? at.getTime() : Number.NaN
					if (Number.isNaN(until)) throw refused('until: it takes a valid Date')
					this.#until = Math.min(until, this.#until ?? until)
				},
				nodes: (dimension: unknown, ids: unknown) => {
					check()
					if (typeof dimension !== 'string' || !dimensions.has(dimension)) throw refused(`nodes: ${String(dimension)} is no dimension`)
					const values = Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string' && id !== '') : []
					if (!Array.isArray(ids) || values.length !== ids.length) throw refused('nodes: it takes the ids of nodes')
					this.#inside.set(dimension, new Set([...this.#inside.get(dimension) ?? [], ...values]))
				},
			}),
		}
	}

	held(grant: CapabilityGrant): void {
		if (!this.#held.includes(grant)) this.#held.push(grant)
	}

	read(table: string, grant: CapabilityGrant | null, statement = false): void {
		const key = `${table} ${grant === null ? '' : this.#held.indexOf(grant)} ${statement}`
		if (!this.#reads.has(key)) this.#reads.set(key, { table, grant, statement })
	}

	/** It answered a file of `table` that waits for its scan. */
	awaitsScan(table: string): void {
		this.#scanned.add(table)
	}

	/** What the query said and read. */
	get seen() {
		const inside = [...this.#inside].map(([dimension, values]): ContainerGrant => ({ dimension, values: [...values] }))
		return { held: this.#held, reads: [...this.#reads.values()], inside, scanned: [...this.#scanned], until: this.#until }
	}
}

export interface LiveAnswersParts {
	readonly keys: LiveKeys
	readonly data: Pick<DataAccess, 'live' | 'direct'>
	readonly changes: LiveChanges
	/** Names the triggers that the deploy of this release put in place (`LiveChanges.standing`). */
	readonly standing: string
	/** Hears of every answer, asked for by a page or not; `null` in a deployed application. */
	readonly report: ((report: LiveReport) => void) | null
}

const POLL: LiveTicket = Object.freeze({ poll: true })
/** How long the question what a page may be told of may take, when its answer is there already. */
const ASKED_MS = 2_000
/** For how long nobody asks after one took longer: each that waits for a lock holds a connection. */
const AFTER_LATE_MS = 5_000

/** The answers of one `boot`. */
export class LiveAnswers {
	readonly #parts: LiveAnswersParts
	#quietUntil = 0

	constructor(parts: LiveAnswersParts) {
		this.#parts = parts
	}

	/** Whether every answer is looked at, also one that no page waits for. */
	get reports(): boolean {
		return this.#parts.report !== null
	}

	/** What the page of an answer gets with it. The query's transaction is over by now, so it holds no second connection. */
	async ticket(endpoint: LiveEndpoint, query: LiveQuery, readOutside: boolean, reader: LiveReader): Promise<LiveTicket> {
		let answer: { readonly topics: readonly string[]; readonly gaps: readonly LiveGapReport[]; readonly endsAt: number | null } | null
		try {
			answer = await this.#inTime(() => this.#answer(endpoint, query, readOutside, reader))
		} catch {
			// The driver's message may name a row.
			console.error(`fabrika: '${endpoint.id}': what its page may be told of is not known, so it asks by the clock: live_answer_failed`)
			this.#parts.report?.({ endpoint: endpoint.id, topics: [], gaps: [{ read: 'the database', gap: 'no_answer' }] })
			return POLL
		}
		if (answer === null) {
			this.#parts.report?.({ endpoint: endpoint.id, topics: [], gaps: [{ read: 'the live triggers', gap: 'other_triggers' }] })
			return POLL
		}
		const { principal, external } = reader
		// Whoever gains access to something more reads everything again, whatever they look at: also who is told of nothing else.
		const gain = gainTopic(principal)
		const wide = answer.topics.length >= LIVE_LIMITS.topicsPerGrant
		const topics = wide ? [] : answer.topics
		const gaps: readonly LiveGapReport[] = wide ? [...answer.gaps, { read: `${answer.topics.length} topics`, gap: 'too_many_topics' }] : answer.gaps
		this.#parts.report?.({ endpoint: endpoint.id, topics, gaps })
		const { startedAt } = query
		const ends = Math.min(answer.endsAt ?? Number.POSITIVE_INFINITY, query.seen.until ?? Number.POSITIVE_INFINITY)
		const until = Math.min(startedAt + LIVE_LIMITS.grantMs, reader.validUntil, ends)
		const left = until - Date.now()
		// Over already: a grant would have the page ask at once, and again.
		if (left <= 0) return POLL
		const signed = this.#parts.keys.sign({ principal, external, startedAt, until, topics: this.#parts.keys.topics([gain, ...topics]) })
		return { grant: signed, for: left, ...(until === ends ? { ends: true } : {}), ...(gaps.length > 0 ? { poll: true } : {}) }
	}

	/**
	 * What lets the page of `reader` into a room (ADR-0112), by the capability it was decided on: until the first relation
	 * that rests on ends by itself. `null` where nobody would say that the access was taken away, or it is over already.
	 */
	async admission(
		held: CapabilityGrant | null,
		startedAt: number,
		{ principal, external, holds, validUntil }: LiveReader,
		{ room, name }: Pick<RoomGrant, 'room' | 'name'>,
	): Promise<RoomTicket | null> {
		const { changes, data, keys, standing } = this.#parts
		if (!await changes.stoodSince(data.direct(), standing, startedAt)) return null
		const question = { principal, at: startedAt, external, holds, held: held === null ? [] : [held], reads: [], declared: [], inside: [] }
		const { endsAt, gaps } = await data.live(question, () => Promise.resolve(data.direct()))
		if (gaps.length > 0) return null
		const until = Math.min(startedAt + ROOM_WIRE.grantMs, validUntil, endsAt ?? Number.POSITIVE_INFINITY)
		const left = until - Date.now()
		return left <= 0 ? null : { room, grant: keys.admit({ principal, external, startedAt, until, room, name }), for: left }
	}

	/** What `ask` answers, or a rejection when it takes too long, or another one just did. */
	async #inTime<T>(ask: () => Promise<T>): Promise<T> {
		if (Date.now() < this.#quietUntil) throw new Error('live_answer_late')
		const { promise, resolve, reject } = Promise.withResolvers<T>()
		const timer = setTimeout(() => {
			this.#quietUntil = Date.now() + AFTER_LATE_MS
			reject(new Error('live_answer_late'))
		}, ASKED_MS)
		ask().then(resolve, reject)
		return await promise.finally(() => clearTimeout(timer))
	}

	/** `null` where the page may be granted nothing at all. */
	async #answer(
		{ declared, outside, service, caller }: LiveEndpoint,
		query: LiveQuery,
		readOutside: boolean,
		{ principal, external, holds }: LiveReader,
	) {
		const { data, changes, standing } = this.#parts
		// A deploy ends everybody's access once, with the first thing it changes. A query that began after that and before the
		// triggers stood again may have read what a later migration took away, and nothing would take its grant back.
		if (!await changes.stoodSince(data.direct(), standing, query.startedAt)) return null
		const { held, inside, reads, scanned } = query.seen
		// With `live: false` the clock looks for changes, and the right to ask still ends when it does.
		const off = declared === false
		const named = off || declared === null ? null : declared.reads
		const { topics, gaps, endsAt } = await data.live(
			{
				principal,
				at: query.startedAt,
				external,
				holds,
				held,
				reads: off ? [] : [...reads, ...(caller === null ? [] : [{ table: caller, grant: null, statement: false }])],
				declared: named,
				inside,
			},
			() => Promise.resolve(data.direct()),
		)
		if (off) return { topics: [], gaps: [{ read: 'live: false', gap: 'declared_off' } as const], endsAt }
		return {
			topics,
			gaps: [
				...gaps.map(({ table, gap }) => ({ read: table, gap })),
				...scanned.map((table) => ({ read: table, gap: 'scanned' as const })),
				// A service follows from tables that the query can name; another application and whom IAM knows do not.
				...(outside || readOutside || (service && named === null) ? [{ read: 'outside the database', gap: 'outside' } as const] : []),
			],
			endsAt,
		}
	}
}

/** A query whose answers must be live and are not, as a test wants to hear it. */
export const tooWide = (report: LiveReport): ServerFault | null => {
	const wide = report.gaps.find(({ gap }) => gap === 'too_many_topics' || gap === 'too_many_nodes')
	return wide === undefined
		? null
		: new ServerFault(
			'live_scope_too_wide',
			`'${report.endpoint}' reads at more places than a page can be told of (${wide.read}); narrow it by ctx.live.nodes`,
		)
}
