// A platform upgrade replaces the runner's containers gradually, after the Workers already run the new release. A
// container of an older release than Control refuses the job before anything runs (`platformRelease`), and the run waits
// here for a new one.

import type { RunLogLine } from '@fabrika/control-contract'
import type { CloudflareRunnerJob, RunnerStatus } from '@fabrika/provider-cloudflare/runner'
import { stampDryRun } from './protocol'
import { type ContainerLike, logsKey, type R2Like, type RelayOptions, type RelayResult, relayRun, RunnerReleaseRefused, statusKey } from './relay'

export const REPEAT_INTERVAL_MS = 30_000
/** Control awaits the run in a queue consumer, which Cloudflare ends after 15 minutes. A run still going then is settled through `recoverRun`. */
export const REPEAT_FOR_MS = 10 * 60_000

export interface RepeatOptions extends RelayOptions {
	/** Injectable for tests. */
	sleep?: (ms: number) => Promise<void>
}

/** `relayRun`, repeated while the container is of an older release. `open` answers the run's container for one attempt. */
export const relayUntilAccepted = async (
	open: () => ContainerLike,
	bucket: R2Like,
	job: CloudflareRunnerJob,
	options: RepeatOptions = {},
): Promise<RelayResult> => {
	const { sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)), ...relayOptions } = options
	const now = options.now ?? (() => Date.now())
	const startedAt = now()
	const earlierLines: RunLogLine[] = []
	const log = (text: string): Promise<unknown> => {
		earlierLines.push({ ts: now(), stream: 'meta', text })
		return bucket.put(logsKey(job.runId), earlierLines.map((line) => JSON.stringify(line)).join('\n'))
	}
	for (;;) {
		try {
			return await relayRun(open(), bucket, job, { ...relayOptions, earlierLines })
		} catch (error) {
			if (!(error instanceof RunnerReleaseRefused)) throw error
			if (now() - startedAt < REPEAT_FOR_MS) {
				// The next attempt writes the line again, so a failed write does not end the run.
				await log(`${error.reason}. A platform upgrade is under way; trying again in ${REPEAT_INTERVAL_MS / 1000} s`).catch(() => {})
				await sleep(REPEAT_INTERVAL_MS)
				continue
			}
			await log(
				`${error.reason}. Gave up after ${REPEAT_FOR_MS / 60_000} minutes; nothing was deployed. Deploy again once the platform upgrade has ended`,
			)
			const failed: RunnerStatus = { runId: job.runId, state: 'failed', error: error.reason, untouched: true, startedAt, finishedAt: now() }
			const status = stampDryRun(failed, job.dryRun === true)
			await bucket.put(statusKey(job.runId), JSON.stringify(status))
			return { status, lineCount: earlierLines.length }
		}
	}
}
