// `wrangler deploy` provisions a queue binding it cannot find by name (`GET /queues?name=`) and fails with code 11009
// when the queue already exists. That lookup lags behind a queue oblaka has just created, by up to half a minute, so a
// first deploy failed until it was run again. Before wrangler runs, the deploy waits until the lookup answers every queue.

import { z } from 'zod'
import { accountUrl } from './oblaka-state'
import { cloudflareList, type WorkerSecretsOptions } from './worker-secrets'

const lookupSchema = z.array(z.object({ queue_name: z.string() }).passthrough())

/** The pauses between lookups, in milliseconds: short first, as a queue that existed before answers at once. */
const PAUSES = [250, 500, 1000, 2000]
const LONGEST_PAUSE = 2000
/** How long the deploy waits for one queue in all, past the longest lag seen (28 s). */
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

const listedByName = async (options: WorkerSecretsOptions, queue: string, signal: AbortSignal): Promise<boolean> => {
	const what = `looking up queue ${queue}`
	const url = `${accountUrl(options)}/queues?name=${encodeURIComponent(queue)}`
	const parsed = lookupSchema.safeParse(await cloudflareList(options, what, url, signal))
	if (!parsed.success) throw new Error(`cloudflare: ${what}: unexpected response`)
	return parsed.data.some((item) => item.queue_name === queue)
}

/** Wait until Cloudflare's lookup by name answers each of `queues`, or fail once `QUEUE_LOOKUP_WAIT_MS` has passed for one. */
export async function awaitQueuesListed(
	options: WorkerSecretsOptions,
	queues: readonly string[],
	signal: AbortSignal,
	pause: Sleep = sleep,
): Promise<void> {
	for (const queue of queues) {
		let waited = 0
		for (let attempt = 0; !(await listedByName(options, queue, signal)); attempt++) {
			if (waited >= QUEUE_LOOKUP_WAIT_MS) {
				throw new Error(`cloudflare: queue ${queue} is not found by name ${QUEUE_LOOKUP_WAIT_MS / 1000} s after provisioning; deploy again`)
			}
			const ms = PAUSES[attempt] ?? LONGEST_PAUSE
			await pause(ms, signal)
			waited += ms
		}
	}
}
