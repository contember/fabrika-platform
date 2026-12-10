// The oblaka state is found in the account's KV namespace list however many pages it spans: a namespace on a later page
// read as absent would make a deploy treat its own recorded resources as foreign.

import { describe, expect, test } from 'bun:test'
import { recordedResources } from '../oblaka-state'
import type { CloudflareApiFetch } from '../worker-secrets'

const envelope = (result: unknown, info?: { page: number; per_page: number; total_count: number }): Response =>
	Response.json({ success: true, errors: [], result, ...(info === undefined ? {} : { result_info: info }) })

describe('the oblaka state of a deployment', () => {
	test('is read from a KV namespace on a later page of the account list', async () => {
		const others = Array.from({ length: 100 }, (_, index) => ({ id: `other-${index}`, title: `other-${index}` }))
		const pages: number[] = []
		const bulkRead: string[] = []
		const fetch: CloudflareApiFetch = async (url) => {
			const parsed = new URL(url)
			if (parsed.pathname.endsWith('/storage/kv/namespaces')) {
				const page = Number(parsed.searchParams.get('page') ?? '1')
				pages.push(page)
				return page === 1
					? envelope(others, { page: 1, per_page: 100, total_count: 101 })
					: envelope([{ id: 'state-id', title: 'stg-example-state' }], { page: 2, per_page: 100, total_count: 101 })
			}
			if (parsed.pathname.endsWith('/storage/kv/namespaces/state-id/bulk/get')) {
				bulkRead.push(parsed.pathname)
				return envelope({ values: { 'stg-prod': JSON.stringify({ resources: { 'd1_database:db': { id: 'd1-1' } } }) } })
			}
			throw new Error(`unexpected request ${url}`)
		}

		const resources = await recordedResources(
			{ accountId: 'account-1', apiToken: 'token', fetch },
			{ namespace: 'stg-example-state', env: 'stg-prod' },
			new AbortController().signal,
		)

		expect(pages).toEqual([1, 2])
		expect(bulkRead).toHaveLength(1)
		expect([...resources.keys()]).toEqual(['d1_database:db'])
	})
})
