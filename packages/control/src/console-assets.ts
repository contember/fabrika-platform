import type { AssetServer } from '@fabrika/platform'

/** Where Vite writes the console's files whose names carry a hash of their content: a browser keeps one for a year. */
export const HASHED_ASSETS_PREFIX = '/assets/'

/**
 * The console's files behind a Worker's `ASSETS` binding, which has no SPA fallback (`not_found_handling: 'none'`).
 * A path with no file gets the SPA's document, except under `HASHED_ASSETS_PREFIX`: the year of caching that the
 * dashboard's `_headers` sets there also marks the binding's own 404, so a missing file is answered here, uncached.
 */
export function workerConsoleAssets(assets: AssetServer): AssetServer {
	return {
		async fetch(request) {
			const response = await assets.fetch(request)
			if (response.status !== 404) return response
			await response.body?.cancel()
			const url = new URL(request.url)
			if (decoded(url.pathname).startsWith(HASHED_ASSETS_PREFIX)) {
				return new Response('not found', { status: 404, headers: { 'cache-control': 'no-store' } })
			}
			return await assets.fetch(new Request(new URL('/', url), request))
		},
	}
}

/** A path as Workers Assets looks a file up by; one it cannot decode names none. */
function decoded(pathname: string): string {
	try {
		return decodeURIComponent(pathname)
	} catch {
		return pathname
	}
}
