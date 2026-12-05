// Getting a job into its run's container survives one broken Durable Object stub.
//
// A call to the run's `RunnerContainer` can be left unsettled for good when Cloudflare moves or resets the object
// mid-call (seen in production during a slow container start: "object has moved to a different machine"). With
// nothing else pending, workerd then cancels `startRun` as hung, the job never reaches the container, and the run
// is recovered as never dispatched. Until `/run` answers, nothing has run, so each call is bounded by a timer (a
// pending timer also keeps workerd from cancelling the request) and the start is retried once on a fresh stub.
// Once `/run` answers, every later call goes to the stub that answered and nothing is retried: a run in flight is
// settled by the backstop and `recoverRun`. A retried `/run` that finds the dispatch already stored by the object is
// answered 409 by `RunnerContainer.deployFetch`, so a job reaches a container at most once.

import { RUNNER_RUN_PATH } from '@fabrika/provider-cloudflare/runner'
import { TimeoutError, withTimeout } from './bounded'
import type { ContainerLike } from './relay'

/** What the dispatch needs of one stub of the run's `RunnerContainer`. */
export interface RunContainerStub {
	/** Start the container and arm its backstop (`RunnerContainer.startDeploy`); idempotent on a running container. */
	startDeploy(): Promise<void>
	deployFetch(input: string, init?: RequestInit): Promise<Response>
	heartbeat(): Promise<void> | void
}

export interface DispatchOptions {
	/** Bound on `startDeploy`. A cold start has taken 48 s in production; it usually takes 1–3 s. */
	startTimeoutMs?: number
	/** Bound on the `/run` request, which the container answers before it does any work. */
	runTimeoutMs?: number
}

export const START_TIMEOUT_MS = 120_000
export const RUN_REQUEST_TIMEOUT_MS = 30_000
const ATTEMPTS = 2

/**
 * The run's container as the relay sees it. `open` returns a FRESH stub each call. The relay's `/run` request
 * starts the container and posts the job, on a second stub if the first attempt gets no answer.
 */
export const dispatchingContainer = (runId: string, open: () => Promise<RunContainerStub>, options: DispatchOptions = {}): ContainerLike => {
	const startTimeoutMs = options.startTimeoutMs ?? START_TIMEOUT_MS
	const runTimeoutMs = options.runTimeoutMs ?? RUN_REQUEST_TIMEOUT_MS
	let dispatched: RunContainerStub | undefined

	const dispatch = async (input: string, init?: RequestInit): Promise<Response> => {
		let failure: unknown
		for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
			try {
				const stub = await open()
				await withTimeout(stub.startDeploy(), startTimeoutMs)
				const response = await withTimeout(stub.deployFetch(input, init), runTimeoutMs)
				dispatched = stub
				return response
			} catch (error) {
				failure = error
				// Never the error's text or object, which may quote what the call carried.
				const kind = error instanceof TimeoutError ? 'timed out' : 'failed'
				console.error(`runner: run ${runId}: start attempt ${attempt} of ${ATTEMPTS} ${kind} before the container answered`)
			}
		}
		throw failure
	}

	return {
		containerFetch: (input, init) => {
			if (new URL(input).pathname === RUNNER_RUN_PATH) {
				if (dispatched !== undefined) return Promise.reject(new Error('runner: the run was already dispatched'))
				return dispatch(input, init)
			}
			if (dispatched === undefined) return Promise.reject(new Error('runner: the run was not dispatched'))
			return dispatched.deployFetch(input, init)
		},
		heartbeat: () => dispatched?.heartbeat(),
	}
}
