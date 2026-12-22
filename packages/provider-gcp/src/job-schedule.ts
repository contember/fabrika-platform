// The schedule of an application's jobs (ADR-0080): its serving process keeps it, because no crontab runs in a pod, and
// one pod always runs. Every deploy is the schedule's newest owner by its run's id, a UUIDv7, which the application's
// database remembers as soon as the first new pod starts. So the version a failed rollout puts back has to outrank the
// failed one: with its old generation it would no longer keep the schedule, and a job the failed version changed or
// dropped would not run again until the next deploy. The version put back therefore gets the generation just above the
// highest one deployed (`gcpRunAttempt`), which is still below every later run's.
//
// A rollout given up at the run's deadline is not put back, so until the next deploy such a job may not run.

import type { ContractArtifact } from '@fabrika/auth-core'

/** The first framework release whose serving process keeps the jobs' schedule (`FABRIKA_JOBS_SCHEDULE=process`). */
export const KEEPS_JOB_SCHEDULE_SINCE = '0.9.0-dev.34'

/** Which deploy owns the schedule: the highest one the application's database has seen. */
export const JOB_SCHEDULE_GENERATION = 'FABRIKA_JOBS_SCHEDULE_GENERATION'

/** What the serving process of an application with jobs is told; nothing for one without. */
export const gcpJobSchedule = ({ jobs }: Pick<ContractArtifact, 'jobs'>, runId: string): Readonly<Record<string, string>> =>
	Object.keys(jobs).length === 0 ? {} : { FABRIKA_JOBS_SCHEDULE: 'process', [JOB_SCHEDULE_GENERATION]: runId }

/** The generation just above `generation`: its UUID as one number, plus one. */
export function nextJobGeneration(generation: string): string {
	const next = (BigInt(`0x${generation.replaceAll('-', '')}`) + 1n).toString(16).padStart(32, '0')
	return [next.slice(0, 8), next.slice(8, 12), next.slice(12, 16), next.slice(16, 20), next.slice(20)].join('-')
}
