// A request that answered 5xx: one server log line and, with an Operations DSN, one error event. The log line carries
// fixed codes and bounded identifiers only, never an error's name or message: application code, drivers and even the
// framework's own refusals can put request data there. The event adds what was thrown as its cause chain, scrubbed of
// the environment's secrets and of credential patterns, a framework failure's message replaced by its catalog text
// (ADR-0059). A writing invocation that held its Durable Object's transaction too long is an event on the same budget.
// The author's own run (`fabrika app dev`, a test that passes `revealHandlerErrors`) also sees what was thrown, whole,
// beside the log line; no deployed application sets that sink.

import { CAPABILITY_ERRORS, CapabilityError, type LiveSilence, QUERY_REFUSALS, QueryRefusedError } from '@fabrika/db/framework'
import { isStructuralError } from '../errors'
import type { OperationsReporter } from '../jobs/report'
import { CAPABILITY_REFUSALS, CapabilityRefusedError } from './capability'
import { SERVER_FAULTS, ServerFault } from './faults'

export type RequestFailureCode =
	| 'framework_fault'
	| 'unavailable'
	| 'capability_refused'
	| 'query_refused'
	| 'handler_status'
	| 'handler_failed'

/**
 * Where the author's own run shows what a request's 5xx or a job attempt threw, whole, with where it happened:
 * `fabrika app dev` sets one, and a test may pass one to the kit. No deployed application has one.
 */
export type HandlerErrorSink = (where: string, error: unknown) => void

/**
 * Hands `error` to the author's sink, if there is one. A sink that throws (a test's `expect` inside it) changes nothing
 * of the failure it was shown: the failure is classified, logged and reported as without it.
 */
export function reveal(sink: HandlerErrorSink | null, where: string, error: unknown): void {
	if (sink === null) {
		return
	}
	try {
		sink(where, error)
	} catch {
		console.error(`fabrika: revealHandlerErrors threw while it showed ${where}; the failure stands as it was`)
	}
}

/** At most this many request failures per process and minute become Operations events; every one is logged. */
export const MAX_FAILURE_REPORTS_PER_MINUTE = 30

const MINUTE_MS = 60_000
/** The proxy's request id is a UUID; anything else is left out of a report rather than echoed. */
const REQUEST_ID = /^[0-9A-Za-z-]{1,64}$/

/** Chosen by `instanceof` against the framework's own classes, never by `name`, which any thrown value can set. */
export function failureCode(error: unknown): RequestFailureCode {
	if (error instanceof ServerFault) {
		return error.status === 503 ? 'unavailable' : 'framework_fault'
	}
	if (error instanceof CapabilityRefusedError || error instanceof CapabilityError) {
		return 'capability_refused'
	}
	if (error instanceof QueryRefusedError) {
		return 'query_refused'
	}
	return isStructuralError(error) ? 'handler_status' : 'handler_failed'
}

/** What a log may say of a framework failure: the reason its catalog keys it by, and that reason's fixed text. */
export interface FailureReason {
	readonly reason: string
	readonly text: string
}

/** A framework failure's reason and the fixed text its catalog gives it; `null` for any other thrown value. */
export function failureReason(error: unknown): FailureReason | null {
	if (error instanceof ServerFault) {
		return { reason: error.reason, text: SERVER_FAULTS[error.reason] }
	}
	if (error instanceof CapabilityRefusedError) {
		return { reason: error.reason, text: CAPABILITY_REFUSALS[error.reason] }
	}
	if (error instanceof CapabilityError) {
		return { reason: error.reason, text: CAPABILITY_ERRORS[error.reason] }
	}
	if (error instanceof QueryRefusedError) {
		return { reason: error.reason, text: QUERY_REFUSALS[error.reason] }
	}
	return null
}

/** Why no open page is told of a change, and what the operator does about it (ADR-0106). */
const LIVE_SILENCES: Readonly<Record<LiveSilence, string>> = {
	none: 'no deploy put live triggers into its database; deploy it again with a platform that knows `realtime`',
	unfinished:
		'the last deploy left no live triggers in its database: it failed, or it went back to a version that the tables no longer fit, and its log says which; deploy it again, or a version that fits them',
	form: "the live triggers in its database are of another release of the framework than its own; bring the platform's and the application's together",
	other:
		'the live triggers in its database are of another deploy; deploy the version that is to serve again, or stop the process that is left of an older one',
}

export interface RequestFailure {
	/** The endpoint id the request selected, or `request` before one was selected. */
	readonly endpoint: string
	/** Whether the request selected an endpoint, so `endpoint` is its id and not the fallback. */
	readonly selected: boolean
	/** The proxy's `X-Request-Id`. */
	readonly requestId: string | null
	readonly status: number
	readonly error: unknown
}

/** At most `limit` admissions per minute of `now`; the next minute starts again. */
export class MinuteBudget {
	readonly #limit: number
	readonly #now: () => number
	#window = -1
	#admitted = 0

	constructor(limit: number, now: () => number = Date.now) {
		this.#limit = limit
		this.#now = now
	}

	admit(): boolean {
		const window = Math.floor(this.#now() / MINUTE_MS)
		if (window !== this.#window) {
			this.#window = window
			this.#admitted = 0
		}
		this.#admitted++
		return this.#admitted <= this.#limit
	}
}

export interface FailureReportsOptions {
	readonly now?: () => number
	readonly reveal?: HandlerErrorSink | null
}

export class FailureReports {
	readonly #reporter: OperationsReporter | null
	readonly #budget: MinuteBudget
	readonly #reveal: HandlerErrorSink | null

	/**
	 * `reporter` is `null` without an Operations DSN: the log line is then the only record. `reveal` is `boot`'s
	 * `revealHandlerErrors`, set on the author's own run only; `now` is the budget's clock.
	 */
	constructor(reporter: OperationsReporter | null, options: FailureReportsOptions = {}) {
		this.#reporter = reporter
		this.#budget = new MinuteBudget(MAX_FAILURE_REPORTS_PER_MINUTE, options.now ?? Date.now)
		this.#reveal = options.reveal ?? null
	}

	/** Never rejects. The returned delivery may outlive the response; a runtime with `waitUntil` keeps it alive. */
	record(failure: RequestFailure): Promise<void> {
		const code = failureCode(failure.error)
		const why = failureReason(failure.error)
		console.error(`fabrika: ${failure.endpoint}: ${code}${why === null ? '' : `: ${why.reason}: ${why.text}`}`)
		if (this.#reveal !== null) {
			// What the line withholds (a refusal's message names the place: a column, a line of ctx.sql) on the author's own run.
			reveal(this.#reveal, failure.selected ? `endpoint '${failure.endpoint}'` : 'a request', failure.error)
		}
		if (this.#reporter === null || !this.#budget.admit()) {
			return Promise.resolve()
		}
		const tags: Record<string, string> = { endpoint: failure.endpoint, code, status: String(failure.status) }
		if (why !== null) {
			tags['reason'] = why.reason
		}
		if (failure.requestId !== null && REQUEST_ID.test(failure.requestId)) {
			tags['request'] = failure.requestId
		}
		return this.#reporter.report({
			fingerprint: ['fabrika-request-failed', failure.endpoint, code],
			type: 'RequestFailed',
			message: `endpoint '${failure.endpoint}' answered ${failure.status}: ${code}`,
			tags,
			error: failure.error,
		})
	}

	/** A view of `live.readers` (ADR-0106) that did not answer: the write it was asked about stands. Never rejects. */
	unanswered(table: string, view: string, error: unknown): Promise<void> {
		console.error(`fabrika: ${view} did not answer who reads the changed rows of ${table}: live_readers_failed; their pages ask by the clock`)
		if (this.#reporter === null || !this.#budget.admit()) return Promise.resolve()
		return this.#reporter.report({
			fingerprint: ['fabrika-live-readers-failed', table, view],
			type: 'LiveReadersFailed',
			message: `${view} did not answer who reads the changed rows of ${table}`,
			tags: { table, view, code: 'live_readers_failed' },
			error,
		})
	}

	/** Open pages are told of no change and ask by the clock, as the live triggers in the database are not this version's. Never rejects. */
	silent(why: LiveSilence): Promise<void> {
		const what = `open pages are told of no change: ${LIVE_SILENCES[why]}`
		console.error(`fabrika: ${what}: live_triggers_not_ours`)
		if (this.#reporter === null || !this.#budget.admit()) return Promise.resolve()
		return this.#reporter.report({
			fingerprint: ['fabrika-live-triggers-not-ours', why],
			type: 'LiveTriggersNotOurs',
			message: what,
			tags: { why, code: 'live_triggers_not_ours' },
		})
	}

	/**
	 * A writing invocation that held its object's transaction past `@fabrika/db`'s report threshold, which already
	 * logged it. Never rejects; the delivery may outlive the response like a failure's.
	 */
	held(endpoint: string, heldMs: number): Promise<void> {
		if (this.#reporter === null || !this.#budget.admit()) {
			return Promise.resolve()
		}
		return this.#reporter.report({
			fingerprint: ['fabrika-transaction-held', endpoint],
			type: 'TransactionHeld',
			message: `endpoint '${endpoint}' held its object's transaction for ${heldMs} ms`,
			tags: { endpoint, code: 'transaction_held', held_ms: String(heldMs) },
		})
	}
}
