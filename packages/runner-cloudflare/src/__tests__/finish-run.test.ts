import type { SqlDatabase, SqlStatement } from '@fabrika/platform'
import type { RunnerStatus } from '@fabrika/runner-contract'
import { describe, expect, test } from 'bun:test'
import {
	type BackstopAction,
	backstopDecision,
	finishRun,
	isRunFinished,
	type ReportedRunnerStatus,
	type TerminalRecord,
	terminalRecord,
} from '../finish-run'

// finishRun is vozka-runner's single database write — a guarded UPDATE that records a run's terminal
// status. These tests drive it (and the backstop's pure decision) against fakes — no real database.

interface Recorded {
	query: string
	values: unknown[]
}

/** Re-read a fixture as the caller's row type (a JSON round-trip keeps the fake honest without an `as`). */
function asRow<T>(value: unknown): T {
	const box: { v: T } = JSON.parse(JSON.stringify({ v: value }))
	return box.v
}

function emptyRows<T>(): T[] {
	const box: { v: T[] } = JSON.parse('{"v":[]}')
	return box.v
}

/** A fake `SqlDatabase`: `run()` reports a fixed `changes`; `first()` returns a fixed row (isRunFinished). */
const makeDb = (changes: number, rec: Recorded[], firstRow: unknown = null): SqlDatabase => {
	const statement = (query: string, values: unknown[]): SqlStatement => ({
		bind: (...next: unknown[]) => statement(query, next),
		run: () => {
			rec.push({ query, values })
			return Promise.resolve({ meta: { changes } })
		},
		first: <T>() => Promise.resolve(firstRow === null ? null : asRow<T>(firstRow)),
		all: <T>() => Promise.resolve({ results: emptyRows<T>() }),
	})
	return {
		prepare: (query: string) => statement(query, []),
		batch: () => Promise.reject(new Error('batch() is not used by finish-run')),
	}
}

/** Fixed clock (unix SECONDS) — `finished_at` is stamped caller-side, so pin it to assert the bind. */
const NOW = 1_700_000_000
const clock = (): number => NOW

const succeeded: TerminalRecord = { state: 'succeeded', exitCode: 0, iamReconcileJson: null }

describe('finishRun', () => {
	test('writes the terminal status guarded on pending|running and reports the transition', async () => {
		const rec: Recorded[] = []
		const did = await finishRun(makeDb(1, rec), 'run-1', succeeded, clock)

		expect(did).toBe(true)
		expect(rec).toHaveLength(1)
		// The guard makes a double-write (control plane + vozka-runner) idempotent.
		expect(rec[0]?.query).toContain("status IN ('pending','running')")
		expect(rec[0]?.query).toContain('cancel_requested_at IS NULL')
		// `unixepoch()` is SQLite-only; the timestamp is bound, so the statement stays portable.
		expect(rec[0]?.query).not.toContain('unixepoch')
		expect(rec[0]?.query).toContain('finished_at = ?')
		// Bound in order: status, exit code, finished_at, reconcile, run id — the SAME order as Db.markRunFinished.
		expect(rec[0]?.values).toEqual(['succeeded', 0, NOW, null, 'run-1'])
	})

	test('records the reported IAM reconcile beside the terminal status', async () => {
		const rec: Recorded[] = []
		const reconcileJson = JSON.stringify({ app: 'api', schemaJson: '{"actions":[]}' })
		await finishRun(makeDb(1, rec), 'run-1', { state: 'succeeded', exitCode: 0, iamReconcileJson: reconcileJson }, clock)
		expect(rec[0]?.query).toContain('iam_reconcile_json = ?')
		expect(rec[0]?.values).toEqual(['succeeded', 0, NOW, reconcileJson, 'run-1'])
	})

	test('a no-op (already terminal — the control plane beat us to it) reports false, never throws', async () => {
		const did = await finishRun(makeDb(0, []), 'run-1', { state: 'failed', exitCode: 1, iamReconcileJson: null }, clock)
		expect(did).toBe(false)
	})

	test('a failed run with no exit code binds null', async () => {
		const rec: Recorded[] = []
		await finishRun(makeDb(1, rec), 'run-2', { state: 'failed', exitCode: null, iamReconcileJson: null }, clock)
		expect(rec[0]?.values).toEqual(['failed', null, NOW, null, 'run-2'])
	})

	test('defaults to the real clock in whole unix seconds when no clock is injected', async () => {
		const rec: Recorded[] = []
		const before = Math.floor(Date.now() / 1000)
		await finishRun(makeDb(1, rec), 'run-3', succeeded)

		const stamped = rec[0]?.values[2]
		if (typeof stamped !== 'number') {
			throw new Error('expected a numeric finished_at bind')
		}
		// Seconds, not milliseconds — the column's unit (a `Date.now()` default would be ~1000× off).
		expect(Number.isInteger(stamped)).toBe(true)
		expect(stamped).toBeGreaterThanOrEqual(before)
		expect(stamped).toBeLessThan(before + 60)
	})
})

describe('isRunFinished', () => {
	test('true when a terminal row exists, false when none', async () => {
		expect(await isRunFinished(makeDb(0, [], { status: 'succeeded' }), 'run-1')).toBe(true)
		expect(await isRunFinished(makeDb(0, [], null), 'run-1')).toBe(false)
	})
})

describe('backstopDecision', () => {
	const status = (state: RunnerStatus['state'], exitCode?: number): RunnerStatus => ({
		runId: 'r',
		state,
		startedAt: 1,
		...(exitCode !== undefined ? { exitCode } : {}),
	})

	test('already finished → noop (the relay/control-plane recorded it)', () => {
		expect(backstopDecision({ alreadyFinished: true, status: status('deploying'), expired: false, dryRun: false })).toEqual({ kind: 'noop' })
	})

	test('container terminal → finish with its state + exit code', () => {
		expect(backstopDecision({ alreadyFinished: false, status: status('succeeded', 0), expired: false, dryRun: false })).toEqual({
			kind: 'finish',
			record: { state: 'succeeded', exitCode: 0, iamReconcileJson: null },
		})
		expect(backstopDecision({ alreadyFinished: false, status: status('failed', 1), expired: false, dryRun: false })).toEqual({
			kind: 'finish',
			record: { state: 'failed', exitCode: 1, iamReconcileJson: null },
		})
	})

	test('still in flight before the deadline → reschedule', () => {
		expect(backstopDecision({ alreadyFinished: false, status: status('deploying'), expired: false, dryRun: false })).toEqual({ kind: 'reschedule' })
	})

	test('unreachable container before the deadline → reschedule (transient)', () => {
		expect(backstopDecision({ alreadyFinished: false, status: null, expired: false, dryRun: false })).toEqual({ kind: 'reschedule' })
	})

	test('past the deadline (in flight OR unreachable) → record failed rather than dangle forever', () => {
		const failed: BackstopAction = { kind: 'finish', record: { state: 'failed', exitCode: null, iamReconcileJson: null } }
		expect(backstopDecision({ alreadyFinished: false, status: status('deploying'), expired: true, dryRun: false })).toEqual(failed)
		expect(backstopDecision({ alreadyFinished: false, status: null, expired: true, dryRun: false })).toEqual(failed)
	})

	test('a backstop that finds the run succeeded records its reported reconcile — the self-deploy path', () => {
		const reported: RunnerStatus = { ...status('succeeded', 0), iamReconcile: { app: 'api', schemaJson: '{}' } }
		expect(backstopDecision({ alreadyFinished: false, status: reported, expired: false, dryRun: false })).toEqual({
			kind: 'finish',
			record: { state: 'succeeded', exitCode: 0, iamReconcileJson: JSON.stringify({ app: 'api', schemaJson: '{}' }) },
		})
	})
})

describe('terminalRecord', () => {
	const succeededWith = (iamReconcile: unknown): ReportedRunnerStatus => ({ runId: 'r', state: 'succeeded', exitCode: 0, startedAt: 1, iamReconcile })

	test('keeps only the two reconcile fields, as JSON', () => {
		const record = terminalRecord(succeededWith({ app: 'api', schemaJson: '{"a":1}', extra: 'dropped' }), { dryRun: false })
		expect(record).toEqual({ state: 'succeeded', exitCode: 0, iamReconcileJson: '{"app":"api","schemaJson":"{\\"a\\":1}"}' })
	})

	test('a dry run records no reconcile — it has nothing to apply', () => {
		expect(terminalRecord(succeededWith({ app: 'api', schemaJson: '{}' }), { dryRun: true })).toEqual({
			state: 'succeeded',
			exitCode: 0,
			iamReconcileJson: null,
		})
	})

	test('a failed run records no reconcile', () => {
		const failed: RunnerStatus = { runId: 'r', state: 'failed', exitCode: 1, startedAt: 1, iamReconcile: { app: 'api', schemaJson: '{}' } }
		expect(terminalRecord(failed, { dryRun: false })).toEqual({ state: 'failed', exitCode: 1, iamReconcileJson: null })
	})

	test('a reconcile the row cannot carry fails the run instead of reading green', () => {
		const unusable: TerminalRecord = { state: 'failed', exitCode: 0, iamReconcileJson: null }
		expect(terminalRecord(succeededWith({ app: 42, schemaJson: '{}' }), { dryRun: false })).toEqual(unusable)
		expect(terminalRecord(succeededWith({ app: 'api' }), { dryRun: false })).toEqual(unusable)
		expect(terminalRecord(succeededWith('api'), { dryRun: false })).toEqual(unusable)
		expect(terminalRecord(succeededWith({ app: 'api', schemaJson: 'x'.repeat(1024 * 1024) }), { dryRun: false })).toEqual(unusable)
	})
})
