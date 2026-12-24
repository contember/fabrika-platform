// The cron jobs under `fabrika app dev`: each runs in the UTC minute its schedule names, through the kit.
// A minute this machine slept through is gone: nobody waits for what it would have done here.

import type { JobRunResult } from '@fabrika/app/implement'
import type { DevCronJob, KickedRuns } from '@fabrika/app/testing'

/** The scheduler's time, which a test moves by hand. */
export interface AppDevClock {
	/** Epoch milliseconds. */
	now(): number
	/** Resolves after `ms`, or as soon as `signal` aborts. */
	wait(ms: number, signal: AbortSignal): Promise<void>
}

export const systemClock: AppDevClock = {
	now: () => Date.now(),
	wait: (ms, signal) =>
		new Promise((resolve) => {
			if (signal.aborted) return resolve()
			const done = (): void => {
				clearTimeout(timer)
				signal.removeEventListener('abort', done)
				resolve()
			}
			const timer = setTimeout(done, ms)
			signal.addEventListener('abort', done)
		}),
}

const MINUTE_MS = 60_000
const MAX_RUNNING = 2
/** How long a stop waits for the running jobs before it cancels them. */
const STOP_GRACE_MS = 5_000
/** How long a cancelled run has to end; one that cannot is left behind, since its process ends. */
const CANCEL_GRACE_MS = 500
/** The successful runs in a row an every-minute job prints; after them only a run that ends another way is. */
const PRINTED_SUCCESSES = 3
/** A clock corrected back by less than this runs no minute twice; one set back further is a new time to follow. */
const CORRECTED_BACK_MINUTES = 60

export interface CronOptions {
	readonly jobs: readonly DevCronJob[]
	/** The runs a kick started: a stop waits for them and cancels them, as those of `jobs`. */
	readonly kicked: KickedRuns
	readonly clock: AppDevClock
	print(line: string): void
}

export interface Cron {
	/** Starts no more runs, waits a few seconds for the running ones, then cancels them; without jobs, does nothing. Never rejects. */
	stop(): Promise<void>
}

const minuteAt = (time: number): number => Math.floor(time / MINUTE_MS)

/** Runs `jobs` on their schedules from the next minute on, until `stop`. */
export function startCron({ jobs, kicked, clock, print }: CronOptions): Cron {
	const stopping = new AbortController()
	const cancelling = new AbortController()
	const running = new Map<string, Promise<void>>()
	let queue: { readonly job: DevCronJob; readonly minute: number }[] = []
	/** The jobs whose skipped minute was printed since they last ran. */
	const skipPrinted = new Set<string>()
	/** The successful runs in a row of each job. */
	const successes = new Map<string, number>()

	const skipped = (job: DevCronJob, why: string): void => {
		successes.set(job.name, 0)
		if (skipPrinted.has(job.name)) return
		skipPrinted.add(job.name)
		print(`cron ${job.name} skipped: ${why}`)
	}

	const ended = (job: DevCronJob, result: JobRunResult, started: number): void => {
		const took = `${(Math.max(0, clock.now() - started) / 1000).toFixed(1)} s`
		// `skipped` when the cancelled run had not taken its lease yet.
		if (cancelling.signal.aborted && (result.status === 'skipped' || (result.status === 'failed' && result.code === 'stopped'))) {
			print(`cron ${job.name} cancelled ${took}`)
			return
		}
		if (result.status === 'skipped') {
			skipped(job, 'another run holds its lease')
			return
		}
		skipPrinted.delete(job.name)
		if (result.status === 'failed') {
			successes.set(job.name, 0)
			print(`cron ${job.name} failed ${took}: ${result.code}`)
			return
		}
		const inARow = (successes.get(job.name) ?? 0) + 1
		successes.set(job.name, inARow)
		if (!job.everyMinute || inARow < PRINTED_SUCCESSES) print(`cron ${job.name} ok ${took}`)
		else if (inARow === PRINTED_SUCCESSES) print(`cron ${job.name} ok ${took} (further successful runs are not printed)`)
	}

	const start = (job: DevCronJob): void => {
		const started = clock.now()
		const ran = job.run(cancelling.signal)
			// A rejection is the framework's own, and its message may quote the database URL.
			.catch((): JobRunResult => ({ status: 'failed', attempts: 0, code: 'driver_failed' }))
			.then((result) => {
				running.delete(job.name)
				ended(job, result, started)
				startQueued()
			})
		running.set(job.name, ran)
	}

	/** Starts what waits for a free place, and drops what waited past the end of its minute. */
	const startQueued = (): void => {
		const now = minuteAt(clock.now())
		const waiting = queue
		queue = []
		for (const entry of waiting) {
			if (entry.minute !== now) skipped(entry.job, `${MAX_RUNNING} other jobs ran through its minute`)
			else if (running.size < MAX_RUNNING) start(entry.job)
			else queue.push(entry)
		}
	}

	const tick = (minute: number): void => {
		// First, so a job still waiting from the last minute is not queued twice.
		startQueued()
		const at = new Date(minute * MINUTE_MS)
		for (const job of jobs) {
			if (!job.isDueAt(at)) continue
			if (running.has(job.name)) skipped(job, 'its previous run is still going')
			else queue.push({ job, minute })
		}
		startQueued()
	}

	const loop = async (): Promise<void> => {
		let last = minuteAt(clock.now())
		while (!stopping.signal.aborted) {
			const now = clock.now()
			await clock.wait((minuteAt(now) + 1) * MINUTE_MS - now, stopping.signal)
			const minute = minuteAt(clock.now())
			// Still in a minute that already ran: a timer fired a moment early, or the clock was corrected a little back.
			if (stopping.signal.aborted || (minute <= last && last - minute < CORRECTED_BACK_MINUTES)) continue
			last = minute
			tick(minute)
		}
	}

	/** Whether every run ended within `ms`. */
	const endedWithin = async (ms: number): Promise<boolean> => {
		const ended = Promise.all([...running.values(), kicked.ended()]).then(() => true)
		const waited = new AbortController()
		const inTime = await Promise.race([ended, clock.wait(ms, waited.signal).then(() => false)])
		waited.abort()
		return inTime
	}

	if (jobs.length > 0) void loop()
	return {
		async stop() {
			stopping.abort()
			queue = []
			if (jobs.length === 0) return
			const going = [...running.keys(), ...(kicked.running() ? ['a kicked run'] : [])]
			if (going.length > 0) print(`cron: waiting up to ${STOP_GRACE_MS / 1000} s for ${going.join(', ')}`)
			if (await endedWithin(STOP_GRACE_MS)) return
			cancelling.abort()
			kicked.stop()
			await endedWithin(CANCEL_GRACE_MS)
		},
	}
}
