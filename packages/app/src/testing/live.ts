// The live connection in the test kit (ADR-0105, ADR-0106). No socket is opened: a page here is the grant that a query's
// answer brought, and whoever tells the hub of a change tells it instead. The hub has tests of its own.

import { manyOf } from '@fabrika/db/testing-live'
import { type CallOptions, clientNodeOf } from '../client/contract'
import { RpcError } from '../client/transport'
import { ServerFault } from '../implement/faults'
import type { LiveGapReport, LiveReport } from '../implement/live-query'
import type { LiveKeys } from '../live/grant'
import type { LiveChange, LiveEnd } from '../live/hub'
import type { LivePort } from '../live/port'
import { LIVE_CONNECTION_HEADER, LIVE_NO_CONNECTION, liveTicketSchema } from '../live/protocol'
import type { PersonTestCaller } from './caller'

/** One `ctx.live.close` of the application: the person whose connections end, and the one connection when it named one. */
export interface TestLiveEnd {
	readonly person: string
	readonly connection?: string
}

/** What the hub was told and when: that topics changed, by their fingerprints, or whose access ended, `null` for everybody's. */
type LiveNews = { readonly at: number } & ({ readonly topics: ReadonlySet<string> } | { readonly ended: string | null })

/** The kit's stand-in for the hub of live connections. */
export class RecordingLive implements LivePort {
	readonly closed: TestLiveEnd[] = []
	/** All it was told, the oldest first. */
	readonly news: LiveNews[] = []

	open(): Promise<Response> {
		return Promise.reject(new ServerFault('live_unavailable', 'the test kit serves no live connection; `fabrika app dev` does', 503))
	}

	async renew(): Promise<boolean> {
		return false
	}

	async remove(ends: readonly LiveEnd[]): Promise<void> {
		for (const { principal: person, connection } of ends) {
			if (connection === undefined) this.news.push({ at: Date.now(), ended: person })
			// Everybody's end is a deploy's, not the application's.
			if (person === null) continue
			this.closed.push(Object.freeze({ person, ...(connection === undefined ? {} : { connection }) }))
		}
	}

	/** Nobody holds a connection here. */
	async visible(): Promise<readonly string[]> {
		return []
	}

	async publish({ topics }: LiveChange): Promise<void> {
		this.news.push({ at: Date.now(), topics: new Set(topics) })
	}
}

/** One reason why the page of a query asks again every 15 seconds beside what it is told of (ADR-0106). */
export interface TestLivePoll extends LiveGapReport {
	/** The query's id: `api.rooms.list`. */
	readonly query: string
}

const POLLS: Readonly<Record<LiveGapReport['gap'], string>> = {
	other_rows: 'a condition of its policy reads another row or the clock',
	listed: 'a view lists its rows, and nobody is told of one it stops listing',
	revealed: 'its rows are reached through a row of another table',
	view: 'it is a view: name the tables under it in live.reads',
	unscoped: 'no capability says whose rows they are: name what the query reads in live.reads',
	counted: 'the caller may count rows they do not read',
	written: 'the action writes an application table and does not read it',
	unread: 'the action does not read it',
	unplaced: 'the caller reads nothing at the node, the database does not know it, or it lies below the rows',
	table_off: 'the table says live: false',
	nodes: 'a person from outside was shown it without a target: say where by ctx.live.nodes',
	too_many_nodes: 'the caller reads at more places than one answer may name: narrow it by ctx.live.nodes',
	declared_off: 'the query says live: false',
	no_answer: 'it did not say where the caller stands: see live_answer_failed above',
	outside: 'nothing tells of a change there; a service follows from tables, which live.reads names',
	scanned: 'a file it answered waits for its scan, whose verdict changes no row of the table',
	too_many_topics: 'more than one answer may be told of: narrow it by ctx.live.nodes',
	other_triggers: "they are not this release's, or a deploy put them there while the query ran",
}

/** What the test run already printed, once for a query and a reason however many kits serve it. */
const printed = new Set<string>()

/** Which queries of one kit are not live all the way, and why: printed as they come up, so nobody learns it from a slow page. */
export class LivePolls {
	readonly found: TestLivePoll[] = []
	readonly #known = new Set<string>()

	constructor(private readonly app: string) {}

	add({ endpoint, gaps }: LiveReport): void {
		for (const { read, gap } of gaps) {
			const key = `${endpoint} ${gap} ${read}`
			if (this.#known.has(key)) continue
			this.#known.add(key)
			this.found.push(Object.freeze({ query: endpoint, read, gap }))
			const line = `${this.app} ${key}`
			// Said on purpose, so nothing to print.
			if (gap === 'declared_off' || printed.has(line)) continue
			printed.add(line)
			console.info(`fabrika: '${endpoint}' is not live all the way, so its page asks again every 15 s: ${read}: ${POLLS[gap]}`)
		}
	}
}

/** What a page was granted with one answer: whose it is, and what it is told of. */
interface Granted {
	readonly principal: string
	readonly topics: readonly string[]
	/** Epoch milliseconds. The hub tells of nothing after that. */
	readonly until: number
	/** Not every change is told, so the page asks by the clock as well. */
	readonly poll: boolean
}

/** What the kit's pages and its audit ask the kit for. */
export interface LiveKitParts {
	readonly hub: RecordingLive
	readonly keys: LiveKeys
	/** Waits for what requests and jobs left running, a second at most: a test may hold it up itself. */
	readonly settle: () => Promise<void>
	/** Every topic that a change of a live table is told under wherever its row lies, by the table. */
	readonly whole: () => readonly { readonly table: string; readonly topic: string }[]
	/** Sends a request as it is, past the audit. */
	readonly send: (request: Request) => Promise<Response>
}

/** How long a page waits to be told of a change. */
const TOLD_MS = 1_000
/** The kit's pages and its audit look this often whether something was told. */
const LOOK_MS = 5
/** How many queries the audit asks again beside each write: the last that people asked. */
const AUDITED = 25

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** What the kit knows of the topics, for a message to the author. A name never leaves the kit. */
export class LiveNames {
	readonly #reports = new Map<string, readonly string[]>()

	constructor(private readonly parts: LiveKitParts) {}

	report({ endpoint, topics }: LiveReport): void {
		this.#reports.set(endpoint, topics)
	}

	/** What the last answer of `query` is told of. */
	of(query: string): string {
		const topics = this.#reports.get(query) ?? []
		return topics.length === 0 ? 'nothing' : `${topics.slice(0, 10).join(', ')}${topics.length > 10 ? ` and ${topics.length - 10} more` : ''}`
	}

	/** What says that many rows changed at once beside those that the last answer of `query` shows, which its reader alone is not told. */
	beside(query: string): readonly string[] {
		return this.parts.keys.published((this.#reports.get(query) ?? []).map(manyOf))
	}

	/** The tables of which something was told in `news`. */
	changed(news: readonly LiveNews[]): string {
		const told = new Set(news.flatMap((one) => 'topics' in one ? [...one.topics] : []))
		const tables = this.parts.whole().filter(({ topic }) => this.parts.keys.published([topic]).some((one) => told.has(one)))
		return tables.length === 0 ? 'no live table' : [...new Set(tables.map(({ table }) => table))].join(', ')
	}
}

/** Whether a page that was granted `grant` hears any of `news`. */
const hears = ({ principal, topics, until }: Granted, news: readonly LiveNews[]): boolean =>
	news.some((one) => 'topics' in one ? one.at < until && topics.some((topic) => one.topics.has(topic)) : one.ended === null || one.ended === principal)

function granted(keys: LiveKeys, live: unknown): Granted | null {
	const ticket = liveTicketSchema.safeParse(live)
	const grant = !ticket.success || ticket.data.grant === undefined ? null : keys.read(ticket.data.grant)
	return grant === null ? null : { principal: grant.principal, topics: grant.topics, until: grant.until, poll: ticket.data?.poll === true }
}

/** What a person's open page shows, and what it is told: `kit.live(person)`. */
export interface TestLivePage {
	/**
	 * Asks `query`, a query of a client of this person (`createClient(contract, 'api', { fetch: kit.browser(person) })`),
	 * as a page that shows its answer and waits for changes of it.
	 */
	watch<R>(query: (input?: Record<never, never>, options?: CallOptions) => Promise<R>): Promise<R>
	watch<I, R>(query: (input: I, options?: CallOptions) => Promise<R>, input: I): Promise<R>
	/**
	 * Waits until the page is told that the answer of the watched `query` changed, since it was read last, and reads it
	 * again as a page does. Rejects when a second passes without a word. Takes the input too where the page watches the
	 * query with several.
	 */
	changed(query: object, input?: unknown): Promise<void>
	/** Rejects when the page was told anything at all since it read last, of any query it watches. */
	quiet(): Promise<void>
}

interface Watched {
	readonly query: object
	readonly input: string
	readonly id: string
	/** Asks again, and says from which news on it counts. */
	readonly read: () => Promise<void>
	grant: Granted | null
	since: number
}

export class KitLivePage implements TestLivePage {
	#watched: readonly Watched[] = []

	constructor(private readonly person: PersonTestCaller, private readonly parts: LiveKitParts, private readonly names: LiveNames) {}

	watch<R>(query: (input?: Record<never, never>, options?: CallOptions) => Promise<R>): Promise<R>
	watch<I, R>(query: (input: I, options?: CallOptions) => Promise<R>, input: I): Promise<R>
	async watch<I, R>(query: (input: I | undefined, options?: CallOptions) => Promise<R>, input?: I): Promise<R> {
		const node = clientNodeOf(query)
		if (node?.procedure?.type !== 'query') throw new Error('kit.live(person).watch takes a query of a client: watch(api.rooms.list, input)')
		const id = `${node.mount}.${node.path}`
		const ask = async (): Promise<R> => {
			// What was told before this read is no news to it.
			await this.parts.settle()
			watched.since = this.parts.hub.news.length
			let live: unknown
			const answer = await query(input, {
				live: () => ({
					connection: LIVE_NO_CONNECTION,
					answered: (said) => {
						live = said?.live
					},
				}),
			})
			watched.grant = granted(this.parts.keys, live)
			return answer
		}
		const watched: Watched = { query, input: JSON.stringify(input ?? null), id, read: async () => void await ask(), grant: null, since: 0 }
		const answer = await ask()
		if (watched.grant === null) {
			throw new Error(`'${id}' tells ${this.person.label}'s page of nothing, so it asks again by the clock: see kit.live.polls, and whose client asked`)
		}
		if (watched.grant.principal !== this.person.id) {
			throw new Error(`'${id}' was asked by a client of ${watched.grant.principal}, not of ${this.person.id}: { fetch: kit.browser(person) }`)
		}
		this.#watched = [...this.#watched.filter((one) => one.query !== query || one.input !== watched.input), watched]
		return answer
	}

	async changed(query: object, input?: unknown): Promise<void> {
		const [watched, ...others] = this.#watched.filter((one) => one.query === query && (input === undefined || one.input === JSON.stringify(input)))
		if (watched === undefined) throw new Error(`${this.person.label}'s page does not show this query: await live.watch(query, input) first`)
		if (others.length > 0) {
			throw new Error(`${this.person.label}'s page shows '${watched.id}' with ${others.length + 1} inputs: say which, await live.changed(query, input)`)
		}
		const until = performance.now() + TOLD_MS
		while (!this.#told(watched)) {
			if (performance.now() > until) {
				throw new Error(
					`nobody told ${this.person.label}'s page within a second that '${watched.id}' changed. Changed: ${
						this.names.changed(this.parts.hub.news.slice(watched.since))
					}. It is told of: ${this.names.of(watched.id)}`,
				)
			}
			await sleep(LOOK_MS)
		}
		try {
			await watched.read()
		} catch (error) {
			// Refused, the page shows it no longer.
			if (!(error instanceof RpcError) || error.httpStatus === undefined || error.httpStatus < 400 || error.httpStatus >= 500) throw error
			this.#watched = this.#watched.filter((one) => one !== watched)
		}
	}

	async quiet(): Promise<void> {
		await this.parts.settle()
		for (const watched of this.#watched) {
			if (!this.#told(watched)) continue
			throw new Error(
				`${this.person.label}'s page was told that '${watched.id}' changed. Changed: ${
					this.names.changed(this.parts.hub.news.slice(watched.since))
				}. It is told of: ${this.names.of(watched.id)}`,
			)
		}
	}

	#told({ grant, since }: Watched): boolean {
		return grant !== null && hears(grant, this.parts.hub.news.slice(since))
	}
}

/** One query a person asked, as the audit asks it again. */
interface Asked {
	readonly id: string
	readonly url: string
	readonly headers: Headers
	/** `null` for a GET, which has its input in the URL. */
	readonly body: string | null
}

interface Answer {
	readonly status: number
	readonly text: string
	readonly grant: Granted | null
	/** `LiveNames.beside` */
	readonly beside: readonly string[]
}

/**
 * Whether everybody was told whose answers a write changed (`kit.live.audit`): it asks the queries that people asked before
 * once more right before each write, and those of them whose page was told nothing right after it.
 */
export class LiveAudit {
	readonly #asked = new Map<string, Asked>()
	#open: { readonly before: Promise<ReadonlyMap<Asked, Answer>>; readonly since: number; readonly names: string[] } | null = null
	/** The writes that run. */
	#running = 0
	/** How many began. */
	#writes = 0

	constructor(private readonly parts: LiveKitParts, private readonly names: LiveNames) {}

	/** A person's page showed this query. */
	shows(asked: Asked): void {
		const key = JSON.stringify([asked.url, asked.headers.get('Cookie'), asked.body])
		this.#asked.delete(key)
		this.#asked.set(key, asked)
		const [oldest] = this.#asked.keys()
		if (this.#asked.size > AUDITED && oldest !== undefined) this.#asked.delete(oldest)
	}

	/** Runs a write, and answers with it what changed for somebody who was not told, or `null`. Writes at once are one. */
	async write<T>(name: string, run: () => Promise<T>): Promise<{ readonly result: T; readonly missed: string | null }> {
		this.#writes++
		this.#running++
		const open = this.#open ??= { before: this.#answers(), since: this.parts.hub.news.length, names: [] }
		open.names.push(name)
		let result: T
		try {
			await open.before
			result = await run()
		} finally {
			this.#running--
		}
		// The last one looks for all of them. Where another begins meanwhile, that one looks once more.
		const missed = this.#running === 0 ? await this.#missed(await open.before, open.since, open.names) : null
		if (this.#running === 0 && this.#open === open) this.#open = null
		return { result, missed }
	}

	async #answers(): Promise<ReadonlyMap<Asked, Answer>> {
		const answers = new Map<Asked, Answer>()
		for (const asked of this.#asked.values()) answers.set(asked, await this.#ask(asked))
		return answers
	}

	async #ask({ id, url, headers, body }: Asked): Promise<Answer> {
		const response = await this.parts.send(new Request(url, body === null ? { headers } : { method: 'POST', headers, body }))
		const beside = this.names.beside(id)
		if (response.status !== 200) return { status: response.status, text: await response.text(), grant: null, beside }
		const { live, ...answer }: Record<string, unknown> = await response.json()
		return { status: 200, text: JSON.stringify(answer), grant: granted(this.parts.keys, live), beside }
	}

	async #missed(before: ReadonlyMap<Asked, Answer>, since: number, writes: readonly string[]): Promise<string | null> {
		await this.parts.settle()
		const [news, count] = [this.parts.hub.news.slice(since), this.#writes]
		for (const [asked, { text, grant, beside }] of before) {
			if (grant === null || grant.poll || hears(grant, news)) continue
			const after = await this.#ask(asked)
			if (after.text === text || await this.#restless(asked, after.text)) continue
			// Whoever may read one row alone hears nothing of an import, and reads when the grant ends (`LIVE_MANY`).
			if (news.some((one) => 'topics' in one && beside.some((topic) => one.topics.has(topic)))) continue
			// Another write began meanwhile, which may have changed it, and looks itself.
			if (count !== this.#writes) return null
			const what = after.status === 200 ? 'something else than' : 'a refusal, and no longer what it said'
			return `live_change_untold: after ${
				writes.join(', ')
			} the query '${asked.id}' answers ${grant.principal} ${what} before, and nobody told their page. Changed: ${
				this.names.changed(news)
			}. The page is told of: ${this.names.of(asked.id)}. ${
				after.status === 200
					? 'Name what else the query reads in live.reads, or say live: false'
					: 'Name the row that gave them access in live.access of its table'
			}`
		}
		return null
	}

	/** Whether the answer is another one each time, or each second: what depends on the clock no write has changed. */
	async #restless(asked: Asked, text: string): Promise<boolean> {
		if ((await this.#ask(asked)).text !== text) return true
		await sleep(1_050 - Date.now() % 1_000)
		return (await this.#ask(asked)).text !== text
	}
}

/** What the audit asks a query with again: as the page did, and as one that waits for changes. */
export function askedBy(id: string, request: Request, body: string | null): Asked {
	const headers = new Headers(request.headers)
	headers.set(LIVE_CONNECTION_HEADER, LIVE_NO_CONNECTION)
	headers.delete('Content-Length')
	return { id, url: request.url, headers, body }
}

/** The live connection of one kit. */
export interface TestLive {
	/**
	 * One open page of `person`: it shows what it watches, and a test asks what it was told of it.
	 *
	 *     const live = kit.live(ann)
	 *     await live.watch(annsApi.rooms.list, {})
	 *     await bobsApi.rooms.rename({ id, name })
	 *     await live.changed(annsApi.rooms.list)
	 */
	(person: PersonTestCaller): TestLivePage
	/**
	 * What the application ended through `ctx.live.close`, each after its site committed, the oldest first. The hub is told
	 * in the background, so `await kit.drain()` comes before the look.
	 */
	readonly closed: readonly TestLiveEnd[]
	/**
	 * Which queries people called are not live all the way and why, each reason once: their pages ask again every 15 seconds.
	 * The kit prints each as it comes up. A query that reads at more places than one answer may be told of fails here
	 * (`live_scope_too_wide`), where a deployed one is asked again by the clock.
	 */
	readonly polls: readonly TestLivePoll[]
	/**
	 * From now on a mutation, a webhook or a job fails (`live_change_untold`) when it changed what a query answers a person
	 * who asked it before, and nobody told their page: the query reads something it does not name in `live.reads`. Each
	 * write asks the last 25 such queries again, so turn it on where the suite makes its kit, and not in a test that counts
	 * requests. A query that says `live: false`, or is asked by the clock anyway, is left out.
	 */
	audit(): void
}
