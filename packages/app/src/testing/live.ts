import { ServerFault } from '../implement/faults'
import type { LiveGapReport, LiveReport } from '../implement/live-query'
import type { LiveEnd } from '../live/hub'
import type { LivePort } from '../live/port'

/** One `ctx.live.close` of the application: the person whose connections end, and the one connection when it named one. */
export interface TestLiveEnd {
	readonly person: string
	readonly connection?: string
}

/** The kit's stand-in for the hub of live connections (ADR-0105): a test opens no page, so it only records what the application ends. */
export class RecordingLive implements LivePort {
	readonly closed: TestLiveEnd[] = []

	open(): Promise<Response> {
		return Promise.reject(new ServerFault('live_unavailable', 'the test kit serves no live connection; `fabrika app dev` does', 503))
	}

	async renew(): Promise<boolean> {
		return false
	}

	async remove(ends: readonly LiveEnd[]): Promise<void> {
		for (const { principal: person, connection } of ends) {
			// Everybody's end is a deploy's, not the application's.
			if (person === null) continue
			this.closed.push(Object.freeze({ person, ...(connection === undefined ? {} : { connection }) }))
		}
	}

	async publish(): Promise<void> {}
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
