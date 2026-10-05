// Runner-owned completion survives control-plane replacement. Keep the transition guard and bind
// order aligned with control's markRunFinished; confirmed completion also discharges its effect fence
// atomically. A local failure or timeout alone is not proof that provider effects have stopped.

import type { SqlDatabase, SqlStatement } from '@fabrika/platform'
import type { RunnerStatus } from '@fabrika/runner-contract'

/**
 * Record a run's terminal outcome. Returns true if THIS call performed the transition (the run was
 * still pending|running), false if it was already terminal. Confirmed effects may still release its fence.
 * Never throws on a no-op; a thrown database error propagates to the caller (logged as a short message).
 *
 * `now` is injectable so the stamp is deterministic in tests; it returns unix SECONDS, the unit
 * `runs.finished_at` uses (the control plane's `Db` carries the same clock on its constructor).
 * Set `effectsFinished` to false for inferred failures without observed completion or successful destruction.
 */
export const finishRun = async (
	db: SqlDatabase,
	runId: string,
	status: 'succeeded' | 'failed',
	exitCode: number | null,
	now: () => number = () => Math.floor(Date.now() / 1000),
	effectsFinished = true,
): Promise<boolean> => {
	const statements: SqlStatement[] = []
	if (effectsFinished) {
		// Confirmed completion also resolves a fence retained by an earlier inferred failure.
		statements.push(
			db.prepare(`DELETE FROM run_effect_fences WHERE run_id = ?
			AND EXISTS (SELECT 1 FROM runs WHERE id = run_effect_fences.run_id
				AND app_id = run_effect_fences.app_id AND env = run_effect_fences.env
				AND status IN ('pending','running','succeeded','failed') AND cancel_requested_at IS NULL)`).bind(runId),
		)
	}
	// RETURNING keeps the transition result available through the portable batch contract.
	statements.push(
		db.prepare(`UPDATE runs SET status = ?, exit_code = ?, finished_at = ?
		WHERE id = ? AND status IN ('pending','running') AND cancel_requested_at IS NULL RETURNING id`)
			.bind(status, exitCode, now(), runId),
	)
	const results = await db.batch(statements)
	return (results.at(-1)?.results.length ?? 0) > 0
}

/** Only a matching terminal observation can resolve an inferred failure's remaining effect fence. */
export const finishObservedRun = async (db: SqlDatabase, runId: string, observed: RunnerStatus): Promise<boolean> => {
	if (observed.runId !== runId || (observed.state !== 'succeeded' && observed.state !== 'failed')) return false
	return finishRun(db, runId, observed.state, observed.exitCode ?? null)
}

/** The backstop may stop only once the run is terminal and its effect fence is resolved. */
export const isRunFinished = async (db: SqlDatabase, runId: string): Promise<boolean> => {
	const row = await db
		.prepare(`SELECT status FROM runs WHERE id = ? AND status IN ('succeeded','failed')
			AND NOT EXISTS (SELECT 1 FROM run_effect_fences WHERE run_id = runs.id
				AND app_id = runs.app_id AND env = runs.env)`)
		.bind(runId)
		.first<{ status: string }>()
	return row !== null
}

/** What the backstop should do this tick — extracted as a pure function so the decision is unit-tested. */
export type BackstopAction =
	| { kind: 'noop' } // the relay/control-plane already recorded the run
	| { kind: 'finish'; state: 'succeeded' | 'failed'; exitCode: number | null }
	| { kind: 'reschedule' } // still in flight — poll again later

/**
 * Decide the backstop action from what it observed: whether the run is already finished, the container's
 * status (null = unreachable), and whether the backstop deadline has passed. The backstop writes the
 * terminal status to D1 when the relay (which runs inside the control-plane RPC) was cut off before it
 * could — e.g. a fabrika self-deploy resets fabrika and aborts the RPC, but the container (this DO, in
 * vozka-runner) survives and finishes the deploy. Past the deadline an unfinished/unreachable run is
 * recorded as failed rather than left dangling forever.
 */
export const backstopDecision = (input: { alreadyFinished: boolean; status: RunnerStatus | null; expired: boolean }): BackstopAction => {
	if (input.alreadyFinished) {
		return { kind: 'noop' }
	}
	if (input.status === null) {
		// Expiry records a local failure, not proof that provider effects have stopped.
		return input.expired ? { kind: 'finish', state: 'failed', exitCode: null } : { kind: 'reschedule' }
	}
	if (input.status.state === 'succeeded' || input.status.state === 'failed') {
		return { kind: 'finish', state: input.status.state, exitCode: input.status.exitCode ?? null }
	}
	// Still cloning/installing/deploying — keep polling until terminal or the deadline passes.
	return input.expired ? { kind: 'finish', state: 'failed', exitCode: null } : { kind: 'reschedule' }
}
