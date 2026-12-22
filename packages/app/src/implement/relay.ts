// A relay (ADR-0100): every request below its prefix, answered by a handler outside any transaction that reaches the
// data only through its steps, each in a transaction of its own. What answers a relay request (the handler's request,
// its signal and `ctx`), the error `ctx.run` rejects with, and a step's call and outcome as a transport carries them.
// The dispatcher runs the handler with its steps in process (Bun, the test kit); on Cloudflare the Worker runs it, and
// each step crosses to the environment's object with the same wire.

import { type EndpointRow, FABRIKA_HOP_HEADERS, type RelayStepArtifact } from '@fabrika/auth-core'
import { z } from 'zod/v4'
import { PROCEDURE_LIMITS } from '../contract/defaults'
import type { Schema } from '../contract/define'
import { HttpError, jsonResponse } from '../errors'
import { boundedStream, type Deadline, deadline } from './bounded'
import { runAsSite, type SiteEgress } from './egress'
import { ServerFault } from './faults'
import { boundVerify, type IssuerVerifier } from './issuers'
import type { WorkloadCredential } from './workload'

/** One step of a served relay: the application's schemas, the approved step, and its handler. */
export interface ServedStep {
	readonly name: string
	readonly input: Schema
	readonly output: Schema
	/** The step the approved mount holds: the shapes its schemas must have, and its time in its transaction. */
	readonly approved: RelayStepArtifact
	readonly handler: (args: { readonly input: Readonly<Record<string, unknown>>; readonly ctx: object }) => unknown
}

/**
 * What runs a relay's handler: its mount, time, handler, egress and the names of its steps. The Cloudflare Worker binds
 * only this, so it holds no step's handler, no workload credential and no `deps`.
 */
export interface RelayHandler {
	readonly mount: string
	/** How long the handler runs, the body's streaming included. */
	readonly timeoutMs: number
	readonly handler: (args: { readonly request: Request; readonly ctx: object }) => unknown
	/** What the global `fetch` reaches while the handler runs: the relay's declared egress. */
	readonly egress: SiteEgress
	/** The step names `ctx.run` holds. */
	readonly stepNames: readonly string[]
	/** `ctx.verify`'s verifiers by issuer name, from the approved mount's `issuers`; `null` when it declares none. */
	readonly verifiers: Readonly<Record<string, IssuerVerifier>> | null
}

/** A relay as `boot` bound it from the approved artifact: one per mount, shared by the rows of its methods. */
export interface ServedRelay extends RelayHandler {
	readonly steps: ReadonlyMap<string, ServedStep>
	/** The workload's declared actions: a step mints only these, and only those its token carries. */
	readonly actions: readonly string[]
	/** The workload `<mount>.relay`, of the kind `public`, every step runs as. */
	readonly credential: WorkloadCredential
}

/** What a step's call carries besides its input: the relay request's signal and its id. */
export interface StepCallContext {
	readonly signal: AbortSignal
	readonly requestId: string
}

/** Runs one step of the relay by name: in process on Bun, across to the environment's object on Cloudflare. */
export type StepCall = (step: string, input: unknown, context: StepCallContext) => Promise<StepOutcome>

/** Reports a step call `ctx.run` refused before calling the step (the endpoint `<mount>.steps.<step>`, no request data). */
export type StepCallReport = (step: string, fault: ServerFault) => void

/**
 * What a step answered: its validated output, or a refusal. A client error (4xx) keeps its status, type and message;
 * every other failure is the fixed 500, its cause reported where the step ran.
 */
export type StepOutcome =
	| {
		readonly ok: true
		readonly result: unknown
		/** `{ result }` as the wire carries it: serialized once, before the step's commit, and answered as it is. */
		readonly body: string
	}
	| { readonly ok: false; readonly status: number; readonly type: string; readonly message: string }

/** The outcome of every step failure that is not the caller's: what failed stays where the step ran. */
export const INTERNAL_STEP_OUTCOME: StepOutcome = Object.freeze({ ok: false, status: 500, type: 'internal', message: 'Internal error' })

/** A step maintenance refused (ADR-0069 §3): no failure, and the relay request answers the maintenance 503. */
export const MAINTENANCE_STEP_OUTCOME: StepOutcome = Object.freeze({ ok: false, status: 503, type: 'unavailable', message: 'Service unavailable' })

const MAINTENANCE_STATUS = 503

function isMaintenanceOutcome(outcome: StepOutcome): boolean {
	return !outcome.ok && outcome.status === MAINTENANCE_STATUS && outcome.type === 'unavailable'
}

// The rejections `stepResult` made of a maintenance outcome, so a handler cannot forge one by constructing it.
const maintenanceRefusals = new WeakSet<RelayStepError>()

/** Whether `error` is a step's maintenance refusal left to propagate: answered `maintenanceRefusal()`, not reported. */
export function isMaintenanceStepRefusal(error: unknown): boolean {
	return error instanceof RelayStepError && maintenanceRefusals.has(error)
}

/**
 * What `ctx.run.<step>(input)` rejects with when the step refused: its `status`, `type` and `message`, read
 * structurally (`httpStatus` too). Left to propagate, a 4xx answers the relay request as that refusal.
 */
export class RelayStepError extends HttpError {
	readonly status: number

	constructor(status: number, type: string, message: string) {
		super(status, type, message)
		this.status = status
	}
}

/** The step's result, or its refusal thrown as a `RelayStepError`. */
export function stepResult(outcome: StepOutcome): unknown {
	if (outcome.ok) {
		return outcome.result
	}
	const error = new RelayStepError(outcome.status, outcome.type, outcome.message)
	if (isMaintenanceOutcome(outcome)) {
		maintenanceRefusals.add(error)
	}
	throw error
}

/** The refusal an answer of the error envelope carries; a 5xx or anything else is the fixed 500. */
export function stepRefusal(status: number, body: unknown): StepOutcome {
	if (status < 400 || status >= 500) {
		return INTERNAL_STEP_OUTCOME
	}
	const parsed = refusalEnvelope.safeParse(body)
	return parsed.success ? { ok: false, status, type: parsed.data.error.type, message: parsed.data.error.message } : INTERNAL_STEP_OUTCOME
}

// The framework's own error envelope, which may carry more than a step answers (issues): read leniently.
const refusalEnvelope = z.object({ error: z.object({ type: z.string().min(1), message: z.string() }) })

// ─── The wire of a step's call (the Cloudflare Worker to its object) ─────

/** The most a step's call or its answer carries across the wire: a procedure's largest body. */
export const STEP_WIRE_MAX_BYTES = PROCEDURE_LIMITS.maxMaxBytes

/** The relay request's id, as `answerRelay` makes it: a UUID. */
const STEP_REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** A step's call across to the object: its input and the relay request's id, the step's `ctx.requestId`. */
export interface StepCallBody {
	readonly input: unknown
	readonly requestId: string
}

/**
 * The body of a step's call: `{ input, requestId }`. Throws unless `input` is a plain JSON value (`isPlainJson`), so
 * JSON never changes what the step validates (`NaN` would arrive as `null`, an `undefined` field not at all).
 */
export function encodeStepCall(input: unknown, requestId: string): string {
	if (!isPlainJson(input)) {
		throw new TypeError("a step's input is no plain JSON value")
	}
	return JSON.stringify({ input, requestId })
}

/**
 * Whether JSON carries `value` unchanged: a string, a finite number other than -0, a boolean, `null`, a dense array of such values,
 * or a plain object whose own properties are all enumerable string-keyed data properties holding such values. Not
 * `undefined`, a `toJSON` method, a `Date`, a `Map`, a class instance, a bigint or a cycle.
 */
export function isPlainJson(value: unknown): boolean {
	return plainJson(value, new Set())
}

const ARRAY_INDEX = /^(?:0|[1-9][0-9]*)$/

function plainJson(value: unknown, ancestors: Set<object>): boolean {
	if (value === null || typeof value === 'string' || typeof value === 'boolean') {
		return true
	}
	if (typeof value === 'number') {
		// JSON writes -0 as 0.
		return Number.isFinite(value) && !Object.is(value, -0)
	}
	if (typeof value !== 'object' || ancestors.has(value)) {
		return false
	}
	const array = Array.isArray(value)
	const prototype = Object.getPrototypeOf(value)
	if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
		return false
	}
	ancestors.add(value)
	const keys = Reflect.ownKeys(value)
	const plain = (!array || keys.length === value.length + 1) && keys.every((key) => {
		if (array && key === 'length') {
			return true
		}
		const property = Object.getOwnPropertyDescriptor(value, key)
		return typeof key === 'string' && (!array || (ARRAY_INDEX.test(key) && Number(key) < value.length)) && property !== undefined
			&& property.enumerable === true
			&& 'value' in property && plainJson(property.value, ancestors)
	})
	ancestors.delete(value)
	return plain
}

/**
 * A step's success as the wire carries it: `{ result }` serialized, and the result as it arrives, parsed back from that
 * text. `null` when the result does not survive it: `undefined`, or anything `JSON.stringify` refuses.
 */
export function wireResult(result: unknown): { readonly body: string; readonly result: unknown } | null {
	let body: string
	try {
		body = JSON.stringify({ result })
	} catch {
		return null
	}
	const parsed = parseJson(body)
	return isRecord(parsed) && Object.hasOwn(parsed, 'result') ? { body, result: parsed['result'] } : null
}

/** A step call's body, strictly: a JSON object holding exactly `input` and a `requestId` that is a UUID; `null` for anything else. */
export function decodeStepCall(text: string): StepCallBody | null {
	const value = parseJson(text)
	if (
		!isRecord(value) || !Object.hasOwn(value, 'input') || !Object.hasOwn(value, 'requestId')
		|| !Object.keys(value).every((key) => key === 'input' || key === 'requestId')
	) {
		return null
	}
	const requestId = value['requestId']
	return typeof requestId === 'string' && STEP_REQUEST_ID.test(requestId) ? { input: value['input'], requestId } : null
}

/** A step's outcome as its call's answer: `200 { result }`, or the refusal's status and `{ error: { type, message } }`. */
export function stepOutcomeResponse(outcome: StepOutcome): Response {
	return outcome.ok
		? new Response(outcome.body, { status: 200, headers: { 'content-type': 'application/json' } })
		: jsonResponse({ error: { type: outcome.type, message: outcome.message } }, outcome.status)
}

const wireRefusal = z.strictObject({ error: z.strictObject({ type: z.string().min(1), message: z.string() }) })

/**
 * A step call's answer, strictly: `200` with exactly `{ result }`, a 4xx with exactly the envelope
 * `stepOutcomeResponse` writes, or the maintenance 503 with its own. Any other answer, another 5xx included, is the fixed 500.
 */
export function decodeStepOutcome(status: number, text: string): StepOutcome {
	const value = parseJson(text)
	if (status === 200) {
		return isRecord(value) && Object.keys(value).length === 1 && Object.hasOwn(value, 'result')
			? { ok: true, result: value['result'], body: text }
			: INTERNAL_STEP_OUTCOME
	}
	const parsed = wireRefusal.safeParse(value)
	if (status === MAINTENANCE_STATUS && parsed.success) {
		const outcome: StepOutcome = { ok: false, status, type: parsed.data.error.type, message: parsed.data.error.message }
		return isMaintenanceOutcome(outcome) ? MAINTENANCE_STEP_OUTCOME : INTERNAL_STEP_OUTCOME
	}
	if (status < 400 || status >= 500) {
		return INTERNAL_STEP_OUTCOME
	}
	return parsed.success ? { ok: false, status, type: parsed.data.error.type, message: parsed.data.error.message } : INTERNAL_STEP_OUTCOME
}

// ─── The handler's request ───────────────────────────────────────────

/**
 * The request a relay's handler gets: the client's method, raw URL and headers without the proxy's hop headers (the
 * proxy secret among them), `Authorization` kept, and the body as a stream that fails once it passes `maxBytes`, never
 * buffered. A declared `Content-Length` above it is a 413 before the handler runs.
 */
export function relayRequest(request: Request, maxBytes: number): { readonly request: Request; exceeded(): boolean } {
	const declared = Number(request.headers.get('Content-Length') ?? '')
	if (Number.isFinite(declared) && declared > maxBytes) {
		throw tooLarge(maxBytes)
	}
	const headers = new Headers(request.headers)
	for (const name of FABRIKA_HOP_HEADERS) {
		headers.delete(name)
	}
	const body = request.body === null ? null : boundedStream(request.body, maxBytes)
	return {
		request: new Request(request.url, { method: request.method, headers, body: body?.stream ?? null, signal: request.signal }),
		exceeded: () => body?.exceeded() ?? false,
	}
}

function tooLarge(maxBytes: number): HttpError {
	return new HttpError(413, 'too_large', `The body is larger than the ${maxBytes} bytes this relay admits`)
}

/**
 * Answers a request a relay row selected, after the hop's checks: its handler runs outside any transaction, under the
 * relay's egress, with `ctx.run` calling each step through `call`. A handler that failed while its body passed the
 * bound is the 413; any other throw goes to the dispatcher's envelope. It answers the handler's `Response` as it is.
 */
export async function answerRelay(
	relay: RelayHandler,
	row: EndpointRow,
	request: Request,
	call: StepCall,
	report: StepCallReport,
): Promise<Response> {
	const maxBytes = row.admission?.maxBytes
	if (maxBytes === null || maxBytes === undefined) {
		throw new ServerFault('contract_inconsistent', `'${row.id}' declares no body limit`)
	}
	const bounded = relayRequest(request, maxBytes)
	// The relay's time covers the answer's streaming too, so its timer is cleared only once the answer's body ended.
	const budget = deadline(relay.timeoutMs, request.signal)
	const { signal } = budget
	const requestId = crypto.randomUUID()
	const run = Object.freeze(Object.fromEntries(
		relay.stepNames.map((step) => [step, async (input: unknown) => {
			// One rule on every runtime: what the Cloudflare wire could not carry unchanged never reaches a step.
			if (!isPlainJson(input)) {
				report(step, new ServerFault('step_wire', `the input of '${relay.mount}.steps.${step}' is no plain JSON value`))
				return stepResult(INTERNAL_STEP_OUTCOME)
			}
			return stepResult(await call(step, input, { signal, requestId }))
		}]),
	))
	const ctx = Object.freeze({ run, signal, requestId, ...(relay.verifiers === null ? {} : { verify: boundVerify(relay.verifiers, signal) }) })
	let answer: unknown
	try {
		answer = await runAsSite(`relay '${relay.mount}'`, relay.egress, async () => await relay.handler({ request: bounded.request, ctx }))
	} catch (error) {
		budget.clear()
		if (bounded.exceeded()) {
			throw tooLarge(maxBytes)
		}
		throw error
	}
	if (!(answer instanceof Response)) {
		budget.clear()
		throw new ServerFault('relay_answer', `relay '${relay.mount}' answered something other than a Response`)
	}
	return clearingAtEnd(answer, budget)
}

/**
 * `answer` with the budget cleared once its body ended, failed or was cancelled, and its body failed when the budget
 * aborts first, so the relay's time bounds the answer's streaming. Its headers are kept, a known `Content-Length` included.
 */
function clearingAtEnd(answer: Response, budget: Deadline): Response {
	const body = answer.body
	if (body === null) {
		budget.clear()
		return answer
	}
	const reader = body.getReader()
	let ended = false
	let abort = (): void => {}
	const end = (): void => {
		ended = true
		budget.signal.removeEventListener('abort', abort)
		budget.clear()
	}
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			abort = () => {
				if (ended) {
					return
				}
				end()
				controller.error(budget.signal.reason)
				reader.cancel(budget.signal.reason).catch(() => {})
			}
			if (budget.signal.aborted) {
				abort()
			} else {
				budget.signal.addEventListener('abort', abort, { once: true })
			}
		},
		async pull(controller) {
			try {
				const { done, value } = await reader.read()
				if (ended) {
					return
				}
				if (done) {
					end()
					controller.close()
				} else {
					controller.enqueue(value)
				}
			} catch (error) {
				if (!ended) {
					end()
					controller.error(error)
				}
			}
		},
		async cancel(reason) {
			end()
			await reader.cancel(reason)
		},
	})
	return new Response(stream, { status: answer.status, statusText: answer.statusText, headers: answer.headers })
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text)
	} catch {
		return undefined
	}
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}
