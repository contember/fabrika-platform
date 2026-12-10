// `cloudflareList`: a paged Cloudflare list read completely, or refused. A check over the list reads a missing item as
// absent, so an answer that does not account for every counted item fails instead of passing short.

import { describe, expect, test } from 'bun:test'
import { type CloudflareApiFetch, cloudflareList } from '../worker-secrets'

interface Page {
	readonly rows: readonly string[]
	readonly info?: { readonly page: number; readonly per_page: number; readonly total_count: number }
}

const list = (pages: readonly Page[]): { readonly items: Promise<unknown[]>; readonly read: number[] } => {
	const read: number[] = []
	const fetch: CloudflareApiFetch = async url => {
		const page = Number(new URL(url).searchParams.get('page'))
		read.push(page)
		const answer = pages[page - 1]
		if (answer === undefined) throw new Error(`page ${page} was not expected`)
		return Response.json({ success: true, errors: [], result: answer.rows, ...(answer.info === undefined ? {} : { result_info: answer.info }) })
	}
	const items = cloudflareList(
		{ accountId: 'account-1', apiToken: 'token', fetch },
		'listing queues',
		'https://api.test/queues',
		new AbortController().signal,
	)
	return { items, read }
}

const rows = (prefix: string, count: number): string[] => Array.from({ length: count }, (_, index) => `${prefix}${index}`)

describe('a paged Cloudflare list', () => {
	test('follows the pages result_info describes, at the page size the API answers', async () => {
		const { items, read } = list([
			{ rows: ['a', 'b'], info: { page: 1, per_page: 2, total_count: 3 } },
			{ rows: ['c'], info: { page: 2, per_page: 2, total_count: 3 } },
		])
		expect(await items).toEqual(['a', 'b', 'c'])
		expect(read).toEqual([1, 2])
	})

	test('refuses a last page that holds fewer items than the list counts', async () => {
		const empty = list([
			{ rows: rows('q', 100), info: { page: 1, per_page: 100, total_count: 101 } },
			{ rows: [], info: { page: 2, per_page: 100, total_count: 101 } },
		])
		await expect(empty.items).rejects.toThrow('cloudflare: listing queues: the list counts 101 items, its pages hold 100')

		const short = list([
			{ rows: ['a', 'b'], info: { page: 1, per_page: 2, total_count: 4 } },
			{ rows: ['c'], info: { page: 2, per_page: 2, total_count: 4 } },
		])
		await expect(short.items).rejects.toThrow('cloudflare: listing queues: the list counts 4 items, its pages hold 3')
	})

	test('refuses an empty page in the middle of the list', async () => {
		const { items, read } = list([
			{ rows: ['a', 'b'], info: { page: 1, per_page: 2, total_count: 6 } },
			{ rows: [], info: { page: 2, per_page: 2, total_count: 6 } },
		])
		await expect(items).rejects.toThrow('cloudflare: listing queues: page 2 is empty, though the list counts more items')
		expect(read).toEqual([1, 2])
	})

	test('refuses an answer for another page than the one asked for', async () => {
		const { items } = list([
			{ rows: ['a', 'b'], info: { page: 1, per_page: 2, total_count: 4 } },
			{ rows: ['a', 'b'], info: { page: 1, per_page: 2, total_count: 4 } },
		])
		await expect(items).rejects.toThrow('cloudflare: listing queues: unexpected response (page 2 of the list)')
	})

	test('without result_info, a short page is the last and a full one is refused', async () => {
		const short = list([{ rows: ['a'] }])
		expect(await short.items).toEqual(['a'])

		const full = list([{ rows: rows('q', 100) }])
		await expect(full.items).rejects.toThrow('cloudflare: listing queues: page 1 of the list is full and does not say whether another page follows')
	})
})
