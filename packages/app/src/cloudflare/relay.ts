// A relay on Cloudflare (ADR-0100): the application's Worker answers a request that selects a relay row itself, before
// the object, and calls each step in the environment's object with the proxy secret and `RELAY_STEP_HEADER`; the object
// runs the step in a transaction of its own (`serveStep`). The object never sees a relay's body.

import { planEndpoint, PROXY_SECRET_HEADER, rawRequestTarget, RELAY_STEP_HEADER } from '@fabrika/auth-core'
import { BadRequestError, toErrorResponse } from '../errors.js'
import type { RequestExecutionContext } from '../fetch.js'
import { bindWorkerRelays, type ContractApp, relayFailures, type WorkerRelays, type WorkerSelection } from '../implement/boot.js'
import { readBoundedBytes } from '../implement/bounded.js'
import { errorResponse, maintenanceRefusal, REQUEST_ID_HEADER } from '../implement/dispatch.js'
import type { FailureReports } from '../implement/failures.js'
import { ServerFault } from '../implement/faults.js'
import { withHeaderPolicy } from '../implement/headers.js'
import { serverError } from '../implement/hop.js'
import {
	answerRelay,
	decodeStepCall,
	decodeStepOutcome,
	encodeStepCall,
	INTERNAL_STEP_OUTCOME,
	isMaintenanceStepRefusal,
	STEP_WIRE_MAX_BYTES,
	type StepCall,
	type StepCallReport,
	type StepOutcome,
	stepOutcomeResponse,
} from '../implement/relay.js'
import { checkEndpointDecision } from '../implement/request-checks.js'
import type { ContractWorkerOptions, ImplementationLoader } from './application.js'

/**
 * Where the Worker sends a step's call: no row of any table lies here, since no authored path lies under `/__fabrika`
 * and the framework's own rows there are its challenge, push and connect paths. The object takes the call only here.
 */
export const RELAY_STEP_PATH = '/__fabrika/relay-step'

/** The environment's object, as a fetch, and the proxy secret every call to it carries. */
export interface ObjectHop {
	readonly send: (request: Request) => Promise<Response>
	readonly secret: string
}

/** Where a step call's wire failures go: one report each, under the step's endpoint, with no request data. */
export interface StepWireReports {
	readonly failures: FailureReports
	readonly exec: RequestExecutionContext
	/** The proxy's `X-Request-Id` of the relay request. */
	readonly proxyRequestId: string | null
}

/**
 * `ctx.run` in the Worker: each step a `POST` to the environment's object, its answer read under the wire's bound and
 * the relay's signal. An input JSON cannot represent or past the bound, a call the transport fails or the signal
 * aborts, and an answer past the bound or off the wire are the fixed 500, reported here as `step_wire`; a 500 the
 * object answered was reported where the step ran.
 */
function objectStepCall(hop: ObjectHop, mount: string, reports: StepWireReports): StepCall {
	return async (step, input, { signal, requestId }): Promise<StepOutcome> => {
		const where = `${mount}.steps.${step}`
		const wireFailure = (message: string): StepOutcome => {
			reportStepCall(reports, mount)(step, new ServerFault('step_wire', message))
			return INTERNAL_STEP_OUTCOME
		}
		let body: Uint8Array<ArrayBuffer>
		try {
			body = new TextEncoder().encode(encodeStepCall(input, requestId))
		} catch {
			return wireFailure(`the input of '${where}' is no value JSON represents`)
		}
		if (body.byteLength > STEP_WIRE_MAX_BYTES) {
			return wireFailure(`the call of '${where}' is larger than ${STEP_WIRE_MAX_BYTES} bytes`)
		}
		const headers = new Headers({
			[PROXY_SECRET_HEADER]: hop.secret,
			[RELAY_STEP_HEADER]: `${mount}.${step}`,
			'Content-Type': 'application/json',
		})
		if (reports.proxyRequestId !== null) {
			headers.set(REQUEST_ID_HEADER, reports.proxyRequestId)
		}
		let response: Response
		try {
			response = await hop.send(
				new Request(`https://application.invalid${RELAY_STEP_PATH}`, { method: 'POST', headers, body, signal, redirect: 'manual' }),
			)
		} catch {
			return wireFailure(`the call of '${where}' failed or was aborted`)
		}
		let text: string | null
		try {
			const bytes = await readBoundedBytes(response.body, {
				maxBytes: STEP_WIRE_MAX_BYTES,
				declaredLength: response.headers.get('Content-Length'),
				signal,
			})
			text = bytes === null ? null : new TextDecoder('utf-8', { fatal: true }).decode(bytes)
		} catch {
			return wireFailure(`the answer of '${where}' could not be read`)
		}
		if (text === null) {
			return wireFailure(`the answer of '${where}' is larger than ${STEP_WIRE_MAX_BYTES} bytes`)
		}
		const outcome = decodeStepOutcome(response.status, text)
		if (outcome === INTERNAL_STEP_OUTCOME && !objectReported(response.status, text)) {
			return wireFailure(`the answer of '${where}' is off the wire (status ${response.status})`)
		}
		return outcome
	}
}

/** Records a step call's failure outside the step, under `<mount>.steps.<step>`, with the proxy's request id only. */
function reportStepCall(reports: StepWireReports, mount: string): StepCallReport {
	return (step, fault) => {
		reports.exec.waitUntil(reports.failures.record({
			endpoint: `${mount}.steps.${step}`,
			selected: true,
			requestId: reports.proxyRequestId,
			status: 500,
			error: fault,
		}))
	}
}

/** Whether the object answered the fixed 500 of a failed step (`stepOutcomeResponse`), which it reported where the step ran. */
function objectReported(status: number, text: string): boolean {
	return status === 500 && text === STEP_FAILURE_BODY
}

const STEP_FAILURE_BODY = JSON.stringify({ error: { type: 'internal', message: 'Internal error' } })

/**
 * The isolate's one log line for a relay request the Worker could not serve, answered with the fixed 503. A fixed text,
 * so no value of the environment or the request reaches the log.
 */
function unboundWarning(): () => void {
	let warned = false
	return () => {
		if (!warned) {
			warned = true
			console.warn("fabrika: the Worker's relays did not bind; it answers every relay request 503: relay_unbound")
		}
	}
}

export interface RelayWorker {
	/**
	 * The answer of a request that selects a relay row of `selection`; `null` for any other request, which goes on to
	 * the object.
	 */
	answer(
		request: Request,
		selection: WorkerSelection,
		env: Readonly<Record<string, unknown>>,
		exec: RequestExecutionContext,
		hop: () => ObjectHop,
	): Promise<Response | null>
}

/**
 * The Worker's relays, per environment object: where their failures go, from the selection, and the relays bound on
 * the environment's first relay request its endpoint check admitted, with the application loaded through `load`.
 */
export function relayWorker(load: ImplementationLoader, options: ContractWorkerOptions): RelayWorker {
	const bound = new WeakMap<object, Promise<WorkerRelays | null>>()
	const reports = new WeakMap<object, FailureReports>()
	const unbound = unboundWarning()

	const failuresOf = (env: object, selection: WorkerSelection): FailureReports => {
		const cached = reports.get(env)
		if (cached !== undefined) {
			return cached
		}
		const failures = relayFailures(selection, options.operationsFetch === undefined ? {} : { operationsFetch: options.operationsFetch })
		reports.set(env, failures)
		return failures
	}

	const relaysOf = (env: object, selection: WorkerSelection): Promise<WorkerRelays | null> => {
		const cached = bound.get(env)
		if (cached !== undefined) {
			return cached
		}
		// The environment was captured with the selection, before the application's module loads.
		const binding = (async () => {
			try {
				const { default: implementation } = await load()
				return bindWorkerRelays(implementation, selection)
			} catch {
				return null
			}
		})()
		bound.set(env, binding)
		return binding
	}

	return {
		async answer(request, selection, env, exec, hop) {
			if (!selection.relays) {
				return null
			}
			const plan = planEndpoint(selection.table, request.method, rawRequestTarget(request.url).pathname)
			if (plan.outcome !== 'endpoint' || plan.endpoint.kind !== 'relay') {
				return null
			}
			const row = plan.endpoint
			const failures = failuresOf(env, selection)
			const proxyRequestId = request.headers.get(REQUEST_ID_HEADER)
			const failed = (error: unknown): Response => {
				const response = errorResponse(error, row.id)
				if (response.status >= 500) {
					exec.waitUntil(failures.record({ endpoint: row.id, selected: true, requestId: proxyRequestId, status: response.status, error }))
				}
				return withHeaderPolicy(response, selection.policy)
			}
			try {
				// Before the application loads: a request the proxy did not front never loads it.
				checkEndpointDecision({ kind: 'relay', row }, request, selection.digests)
			} catch (error) {
				return failed(error)
			}
			const served = (await relaysOf(env, selection))?.get(row.id)
			if (served === undefined) {
				unbound()
				return withHeaderPolicy(serverError(503), selection.policy)
			}
			try {
				const reports = { failures, exec, proxyRequestId }
				const call = objectStepCall(hop(), served.relay.mount, reports)
				return withHeaderPolicy(
					await answerRelay(served.relay, served.row, request, call, reportStepCall(reports, served.relay.mount)),
					selection.policy,
				)
			} catch (error) {
				if (isMaintenanceStepRefusal(error)) {
					// An expected refusal, not a failure: the step kept nothing, and the caller retries.
					return withHeaderPolicy(maintenanceRefusal(), selection.policy)
				}
				return failed(error)
			}
		},
	}
}

function badStep(message: string): Response {
	return toErrorResponse(new BadRequestError(message))
}

/**
 * The object's answer to its Worker's step call, after the proxy secret: only a `POST` to `RELAY_STEP_PATH` naming
 * `<mount>.<step>`, its body read under the wire's bound and decoded strictly with the relay request's id. The step
 * runs through `ContractApp.runStep`, admitted as a write by the event's barrier. A malformed call is a 400; an unknown
 * mount or step is the step's 404 outcome.
 */
export async function serveStep(app: ContractApp, request: Request, exec: RequestExecutionContext): Promise<Response> {
	const named = request.headers.get(RELAY_STEP_HEADER) ?? ''
	const dot = named.lastIndexOf('.')
	if (request.method !== 'POST' || rawRequestTarget(request.url).pathname !== RELAY_STEP_PATH || dot <= 0 || dot === named.length - 1) {
		return badStep('A step call is a POST to the step path naming <mount>.<step>')
	}
	let text: string | null
	try {
		const bytes = await readBoundedBytes(request.body, {
			maxBytes: STEP_WIRE_MAX_BYTES,
			declaredLength: request.headers.get('Content-Length'),
			signal: request.signal,
		})
		text = bytes === null ? null : new TextDecoder('utf-8', { fatal: true }).decode(bytes)
	} catch {
		text = null
	}
	const call = text === null ? null : decodeStepCall(text)
	if (call === null) {
		return badStep("A step call's body is { input, requestId }")
	}
	const outcome = await app.runStep(named.slice(0, dot), named.slice(dot + 1), call.input, {
		signal: request.signal,
		requestId: call.requestId,
		proxyRequestId: request.headers.get(REQUEST_ID_HEADER),
		exec,
		// The answer crosses the wire back: a larger output rolls back here, before the Worker could refuse what committed.
		maxOutputBytes: STEP_WIRE_MAX_BYTES,
	})
	return stepOutcomeResponse(outcome)
}
