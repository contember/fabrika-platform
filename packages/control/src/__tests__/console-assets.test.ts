// The console's files on Cloudflare: a hashed file is cached for a year, and a missing one never becomes the SPA's HTML.

import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { HASHED_ASSETS_PREFIX, workerConsoleAssets } from '../console-assets'

const YEAR = 'private, max-age=31536000, immutable'

/** The `ASSETS` binding without an SPA fallback. Workers Assets puts the rules of `_headers` on every answer, a 404 included. */
const binding = {
	fetch(request: Request): Promise<Response> {
		const { pathname } = new URL(request.url)
		const files = new Map([['/', '<!doctype html>'], ['/assets/main-abc123.js', 'console.log(1)'], ['/favicon.svg', '<svg/>']])
		const headers = new Headers({ 'cache-control': pathname.startsWith('/assets/') ? YEAR : 'public, max-age=0, must-revalidate' })
		const file = files.get(pathname)
		return Promise.resolve(new Response(file ?? null, { status: file === undefined ? 404 : 200, headers }))
	},
}

const get = (path: string): Promise<Response> =>
	workerConsoleAssets(binding).fetch(new Request(`https://console.test${path}`, { headers: { accept: 'text/html' } }))

describe("a Worker's console files", () => {
	test("the dashboard's _headers caches its hashed files for a year, and no other path", async () => {
		const rules = (await Bun.file(join(import.meta.dir, '../../../dashboard/public/_headers')).text())
			.split('\n').filter((line) => line !== '' && !line.startsWith('#'))
		expect(rules).toEqual([`${HASHED_ASSETS_PREFIX}*`, `  Cache-Control: ${YEAR}`])
	})

	test('a missing hashed file is an uncached 404, never the document', async () => {
		for (const path of ['/assets/main-deadbeef.js', '/assets/main-deadbeef.css', '/assets/gone', '/%61ssets/main-deadbeef.js']) {
			const response = await get(path)
			expect(response.status).toBe(404)
			expect(response.headers.get('cache-control')).toBe('no-store')
			expect(await response.text()).toBe('not found')
		}
	})

	test("a page's path gets the document, which a browser asks for again each time", async () => {
		for (const path of ['/', '/apps/my-app/runs/42', '/assets']) {
			const response = await get(path)
			expect(response.status).toBe(200)
			expect(await response.text()).toBe('<!doctype html>')
			expect(response.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate')
		}
	})

	test('a file passes as it is', async () => {
		const response = await get('/assets/main-abc123.js')
		expect(response.headers.get('cache-control')).toBe(YEAR)
		expect(await response.text()).toBe('console.log(1)')
	})
})
