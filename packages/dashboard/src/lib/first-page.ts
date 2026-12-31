import { matchRoutes, type RouteTree } from '@buzola/router'

/**
 * Starts loading the code of the page at `url`, before the console renders. The router does this on every later
 * navigation, not on the first page, and the root layout renders no page until the session has answered: without this
 * the page's code is asked for only then, one round trip later. It loads code only, never the page's data, so a page
 * the caller may not open reads nothing. The page's own render shares the request, and reports its failure.
 */
export function preloadFirstPage(routes: RouteTree, url: URL): void {
	for (const { node } of matchRoutes(routes, url) ?? []) {
		// A failure here is dropped: the render asks again.
		node.preload?.()?.catch(() => undefined)
	}
}
