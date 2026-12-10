// A queue oblaka has just created is found by name only some seconds later. `wrangler deploy` would create it again then,
// and fail on the taken name; the deploy waits for the lookup first, a bounded time.

import { describe, expect, test } from 'bun:test'
import { awaitQueuesListed, QUEUE_LOOKUP_WAIT_MS } from '../queue-visibility'
import { fakeCloudflareApi } from './helpers/cloudflare-api'

const signal = new AbortController().signal

const waiting = (queueLookupLag: Record<string, number>) => {
	const seen: string[] = []
	const pauses: number[] = []
	const api = { accountId: 'account-1', apiToken: 'token', fetch: fakeCloudflareApi({ queueLookupLag, seen }) }
	const lookups = (queue: string): number => seen.filter((url) => new URL(url).searchParams.get('name') === queue).length
	const wait = (queues: readonly string[]) =>
		awaitQueuesListed(api, queues, signal, async (ms) => {
			pauses.push(ms)
		})
	return { wait, pauses, lookups }
}

describe('waiting until a provisioned queue is found by name', () => {
	test('looks a found queue up once, without a pause', async () => {
		const { wait, pauses, lookups } = waiting({})
		await wait(['stg-prod-app-jobs'])
		expect(lookups('stg-prod-app-jobs')).toBe(1)
		expect(pauses).toEqual([])
	})

	test('looks a queue up again, with growing pauses, until the lookup finds it', async () => {
		const { wait, pauses, lookups } = waiting({ 'stg-prod-app-jobs': 5, 'stg-prod-app-mail': 1 })
		await wait(['stg-prod-app-jobs', 'stg-prod-app-mail'])
		expect(lookups('stg-prod-app-jobs')).toBe(6)
		expect(lookups('stg-prod-app-mail')).toBe(2)
		expect(pauses).toEqual([250, 500, 1000, 2000, 2000, 250])
	})

	test('fails a queue the lookup does not find within the bound', async () => {
		const { wait, pauses } = waiting({ 'stg-prod-app-jobs': Number.POSITIVE_INFINITY })
		await expect(wait(['stg-prod-app-jobs'])).rejects.toThrow(
			'cloudflare: queue stg-prod-app-jobs is not found by name 120 s after provisioning; deploy again',
		)
		const waited = pauses.reduce((sum, ms) => sum + ms, 0)
		expect(waited).toBeGreaterThanOrEqual(QUEUE_LOOKUP_WAIT_MS)
		expect(waited - (pauses.at(-1) ?? 0)).toBeLessThan(QUEUE_LOOKUP_WAIT_MS)
	})
})
