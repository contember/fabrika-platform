// The schedule of an application's jobs (ADR-0080): its serving process keeps it, because no crontab runs in a pod, and
// one pod always runs. The application's database remembers the highest generation as soon as that version's first pod
// starts, and only a version of that generation or a higher one keeps the schedule: under a lower one, a job that another
// version added, changed or dropped would not run right until the next deploy. So whatever is written has to outrank
// every version before it:
//
// - A deploy takes its run's id, a UUIDv7. A run may deploy after one made later than it (it waited for an approval while
//   the later one failed), and then takes the generation just above the highest one kept (`deployGeneration`).
// - The version a failed rollout puts back gets the one just above the highest too (`gcpRunAttempt`).
//
// Known limits. A rollout given up at the run's deadline is not put back, so until the next deploy such a job may not
// run. The version put back is a rollout of its own, which the ended run does not follow: when its pod does not start
// (no capacity), the earlier pod serves on under its old generation, and the same holds.

import type { ContractArtifact } from '@fabrika/auth-core'
import { contractHasFiles } from './application-files'

/** The first framework release whose serving process keeps the jobs' schedule (`FABRIKA_JOBS_SCHEDULE=process`). */
export const KEEPS_JOB_SCHEDULE_SINCE = '0.9.0-dev.34'

/** Which deploy owns the schedule: the highest one the application's database has seen. */
export const JOB_SCHEDULE_GENERATION = 'FABRIKA_JOBS_SCHEDULE_GENERATION'

/**
 * What the serving process of an application with jobs is told; nothing for one without. One with files has a job of the
 * framework's, which deletes the objects of removed files.
 */
export const gcpJobSchedule = (contract: Pick<ContractArtifact, 'jobs' | 'files' | 'fileKinds'>, runId: string): Readonly<Record<string, string>> =>
	Object.keys(contract.jobs).length === 0 && !contractHasFiles(contract) ? {} : { FABRIKA_JOBS_SCHEDULE: 'process', [JOB_SCHEDULE_GENERATION]: runId }

/** The generation a deploy writes: its run's own, or the one just above the `highest` kept where that one is higher. */
export const deployGeneration = (own: string, highest: string | undefined): string =>
	highest !== undefined && highest > own ? nextJobGeneration(highest) : own

/** The generation just above `generation`: its UUID as one number, plus one. */
export function nextJobGeneration(generation: string): string {
	const next = (BigInt(`0x${generation.replaceAll('-', '')}`) + 1n).toString(16).padStart(32, '0')
	return [next.slice(0, 8), next.slice(8, 12), next.slice(12, 16), next.slice(16, 20), next.slice(20)].join('-')
}
