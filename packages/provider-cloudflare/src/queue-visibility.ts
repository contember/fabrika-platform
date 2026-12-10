// `wrangler deploy` provisions a queue binding it cannot find by name (`GET /queues?name=`) and fails with code 11009
// when the queue already exists. That lookup lags behind a queue oblaka has just created, by up to half a minute, so a
// first deploy failed until it was run again. Before wrangler runs, the deploy waits until the lookup answers every queue
// oblaka provisioned. A raw producer queue no resource declares is left to wrangler, which creates it.

import { z } from 'zod'
import { accountUrl } from './oblaka-state'
import { cloudflareResult, type WorkerSecretsOptions } from './worker-secrets'

const lookupSchema = z.array(z.object({ queue_name: z.string() }).passthrough())

/** The pauses between lookups, in milliseconds: short first, as a queue that existed before answers at once. */
const PAUSES = [250, 500, 1000, 2000]
const LONGEST_PAUSE = 2000
/** How long the deploy waits for one queue in all, requests included, past the longest lag seen (28 s). */
export const QUEUE_LOOKUP_WAIT_MS = 120_000

export type Sleep = (ms: number, signal: AbortSignal) => Promise<void>

const sleep: Sleep = (ms, signal) =>
	new Promise((resolve, reject) => {
		signal.throwIfAborted()
		const abort = (): void => {
			clearTimeout(timer)
			reject(signal.reason)
		}
		const timer = setTimeout(() => {
			signal.removeEventListener('abort', abort)
			resolve()
		}, ms)
		signal.addEventListener('abort', abort, { once: true })
	})

// One page: the filter answers the named queue alone, while `result_info` counts the whole account, which a paged read
// would take for missing items.
const listedByName = async (options: WorkerSecretsOptions, queue: string, signal: AbortSignal): Promise<boolean> => {
	const what = `looking up queue ${queue}`
	const url = `${accountUrl(options)}/queues?name=${encodeURIComponent(queue)}&per_page=100`
	const parsed = lookupSchema.safeParse(await cloudflareResult(options, what, url, { method: 'GET', signal }))
	if (!parsed.success) throw new Error(`cloudflare: ${what}: unexpected response`)
	return parsed.data.some((item) => item.queue_name === queue)
}

export interface QueueWait {
	readonly pause: Sleep
	readonly timeoutMs: number
}

/**
 * Wait until Cloudflare's lookup by name answers each of `queues`, or fail once `timeoutMs` has passed for one. `log`
 * hears once of each queue the first lookup misses, so a wait does not read as a hung run.
 */
export async function awaitQueuesListed(
	options: WorkerSecretsOptions,
	queues: readonly string[],
	signal: AbortSignal,
	log: (line: string) => void,
	{ pause, timeoutMs }: QueueWait = { pause: sleep, timeoutMs: QUEUE_LOOKUP_WAIT_MS },
): Promise<void> {
	for (const queue of queues) {
		const deadline = AbortSignal.timeout(timeoutMs)
		const bounded = AbortSignal.any([signal, deadline])
		try {
			for (let attempt = 0; !(await listedByName(options, queue, bounded)); attempt++) {
				if (attempt === 0) log(`  waiting until Cloudflare finds queue ${queue} by name`)
				await pause(PAUSES[attempt] ?? LONGEST_PAUSE, bounded)
			}
		} catch (error) {
			if (signal.aborted || !deadline.aborted) throw error
			throw new Error(`cloudflare: queue ${queue} is not found by name ${timeoutMs / 1000} s after provisioning; deploy again`)
		}
	}
}
