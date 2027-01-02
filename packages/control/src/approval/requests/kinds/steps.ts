// What the kinds that carry out several things under one approval share (ADR-0083 §8): the walk over their steps, which
// stops at the first that fails and takes nothing back, and a step that writes several values one by one.

import type { JsonValue } from '@fabrika/provider-contract'
import type { RequestOutcome } from '../kind'
import { outcomeOf } from './shared'

/** One step's outcome: what it answered, or why it failed with what it had written by then. */
export type StepOutcome = { readonly done: true; readonly runId?: string } | {
	readonly done: false
	readonly error: string
	readonly set?: readonly string[]
	/** Set when nothing of the step was begun. */
	readonly untouched?: true
}

/** Write the values one by one; the first refusal stops. `finished` runs once each is written. */
export async function writeEach<T extends { readonly name: string }>(
	values: readonly T[],
	write: (value: T) => Promise<unknown>,
	finished?: () => Promise<void>,
): Promise<StepOutcome> {
	const set: string[] = []
	for (const value of values) {
		const outcome = await outcomeOf(async () => {
			await write(value)
			return null
		})
		if (outcome.state === 'failed') return { done: false, error: `${value.name}: ${outcome.error}`, set }
		set.push(value.name)
		await finished?.()
	}
	return { done: true }
}

/** What an interrupted step that writes several values left, by their names. */
export function splitStep(names: readonly string[], set: readonly string[]): StepOutcome {
	return set.length === names.length ? { done: true } : { done: false, error: 'Control stopped before every value was set', set }
}

/** Walk the steps in order until one is not done; `reached` answers one, or null where its outcome cannot be told yet. */
export async function walkSteps<Step extends string>(
	steps: readonly Step[],
	reached: (step: Step) => Promise<StepOutcome | null>,
	failure: (step: Step, error: string) => string,
): Promise<RequestOutcome | { readonly state: 'unknown' }> {
	const walked: JsonValue[] = []
	let error: string | null = null
	let runId: string | undefined
	for (const step of steps) {
		if (error !== null) {
			walked.push({ step, outcome: 'not-started' })
			continue
		}
		const outcome = await reached(step)
		if (outcome === null) return { state: 'unknown' }
		if (outcome.done) {
			walked.push({ step, outcome: 'done' })
			if (outcome.runId !== undefined) runId = outcome.runId
			continue
		}
		error = outcome.untouched === true ? outcome.error : failure(step, outcome.error)
		walked.push({
			step,
			outcome: outcome.untouched === true ? 'not-started' : 'failed',
			...(outcome.set === undefined ? {} : { set: [...outcome.set] }),
		})
	}
	const result: JsonValue = { steps: walked, ...(runId === undefined ? {} : { runId }) }
	return error === null ? { state: 'executed', result } : { state: 'failed', error, result }
}
