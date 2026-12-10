// A queue oblaka has just created is found by name only some seconds later. `wrangler deploy` would create it again then,
// and fail on the taken name; the deploy waits for the lookup first, a bounded time.

import { describe, expect, test } from 'bun:test'
import { awaitQueuesListed, QUEUE_LOOKUP_WAIT_MS, type QueueWait } from '../queue-visibility'
import type { CloudflareApiFetch } from '../worker-secrets'
import { fakeCloudflareApi } from './helpers/cloudflare-api'

const options = (fetch: CloudflareApiFetch) => ({ accountId: 'account-1', apiToken: 'token', fetch })

const waiting = (queueLookupLag: Record<string, number>) => {
	const seen: string[] = []
	const pauses: number[] = []
	const logs: string[] = []
	// The account holds other queues: a lookup that finds one counts all of them, as Cloudflare's does.
	const fetch = fakeCloudflareApi({ queueLookupLag, seen, queues: [{ queue_name: 'stg-prod-other' }, { queue_name: 'stg-prod-more' }] })
	const lookups = (queue: string): number => seen.filter((url) => new URL(url).searchParams.get('name') === queue).length
	const wait = (queues: readonly string[]) =>
		awaitQueuesListed(options(fetch), queues, new AbortController().signal, (line) => logs.push(line), {
			pause: async (ms) => {
				pauses.push(ms)
			},
			timeoutMs: QUEUE_LOOKUP_WAIT_MS,
		})
	return { wait, pauses, lookups, logs }
}

/** A Cloudflare that never answers: each request ends only when its signal aborts. */
const hanging: CloudflareApiFetch = (_url, init) =>
	new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }))

/** A pause that lasts until its signal aborts. */
const endless: QueueWait['pause'] = (_ms, signal) =>
	new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))

describe('waiting until a provisioned queue is found by name', () => {
	test('looks a found queue up once, without a pause, though the answer counts every queue of the account', async () => {
		const { wait, pauses, lookups, logs } = waiting({})
		await wait(['stg-prod-app-jobs'])
		expect(lookups('stg-prod-app-jobs')).toBe(1)
		expect(pauses).toEqual([])
		expect(logs).toEqual([])
	})

	test('looks a queue up again, with growing pauses, until the lookup finds it', async () => {
		const { wait, pauses, lookups, logs } = waiting({ 'stg-prod-app-jobs': 5, 'stg-prod-app-mail': 1 })
		await wait(['stg-prod-app-jobs', 'stg-prod-app-mail'])
		expect(lookups('stg-prod-app-jobs')).toBe(6)
		expect(lookups('stg-prod-app-mail')).toBe(2)
		expect(pauses).toEqual([250, 500, 1000, 2000, 2000, 250])
		expect(logs).toEqual([
			'  waiting until Cloudflare finds queue stg-prod-app-jobs by name',
			'  waiting until Cloudflare finds queue stg-prod-app-mail by name',
		])
	})

	test('fails a queue the lookup does not find within the bound, pauses and requests alike', async () => {
		const refusal = 'cloudflare: queue stg-prod-app-jobs is not found by name 0.05 s after provisioning; deploy again'
		const never = options(fakeCloudflareApi({ queueLookupLag: { 'stg-prod-app-jobs': Number.POSITIVE_INFINITY } }))
		const signal = new AbortController().signal
		await expect(awaitQueuesListed(never, ['stg-prod-app-jobs'], signal, () => {}, { pause: endless, timeoutMs: 50 })).rejects.toThrow(refusal)
		await expect(awaitQueuesListed(options(hanging), ['stg-prod-app-jobs'], signal, () => {}, { pause: endless, timeoutMs: 50 })).rejects
			.toThrow(refusal)
	})

	test("stops when the run is cancelled, with the run's reason", async () => {
		const run = new AbortController()
		const waited = awaitQueuesListed(options(hanging), ['stg-prod-app-jobs'], run.signal, () => {}, {
			pause: endless,
			timeoutMs: QUEUE_LOOKUP_WAIT_MS,
		})
		run.abort(new Error('the run was cancelled'))
		await expect(waited).rejects.toThrow('the run was cancelled')
	})
})
