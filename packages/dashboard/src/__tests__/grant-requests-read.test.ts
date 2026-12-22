import type { RpcFetch } from '@fabrika/app'
import { describe, expect, test } from 'bun:test'
import { forgetGrantRequests, sharedGrantRequests } from '../lib/grant-requests-read'

const fetcher: RpcFetch = async () => new Response(null)
const otherFetcher: RpcFetch = async () => new Response(null)

describe('the grant-request read the overview and the rail share', () => {
	test('one read answers every caller for the same viewer while it is young enough', async () => {
		forgetGrantRequests()
		let reads = 0
		const read = async () => {
			reads += 1
			return []
		}
		await sharedGrantRequests('person-a', fetcher, 60_000, read)
		await sharedGrantRequests('person-a', fetcher, 60_000, read)
		expect(reads).toBe(1)
		await sharedGrantRequests('person-a', fetcher, 0, read)
		expect(reads).toBe(2)
	})

	test("another viewer or another fetch never gets the last one's list", async () => {
		forgetGrantRequests()
		let reads = 0
		const read = async () => {
			reads += 1
			return []
		}
		await sharedGrantRequests('person-a', fetcher, 60_000, read)
		await sharedGrantRequests('person-b', fetcher, 60_000, read)
		await sharedGrantRequests('person-b', otherFetcher, 60_000, read)
		expect(reads).toBe(3)
	})

	test('a failed read is not kept, and a decision drops the kept one', async () => {
		forgetGrantRequests()
		let reads = 0
		const failing = async () => {
			reads += 1
			throw new Error('unavailable')
		}
		const read = async () => {
			reads += 1
			return []
		}
		await expect(sharedGrantRequests('person-a', fetcher, 60_000, failing)).rejects.toThrow('unavailable')
		await sharedGrantRequests('person-a', fetcher, 60_000, read)
		expect(reads).toBe(2)
		forgetGrantRequests()
		await sharedGrantRequests('person-a', fetcher, 60_000, read)
		expect(reads).toBe(3)
	})
})
