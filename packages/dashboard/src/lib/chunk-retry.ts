import { useRouter } from '@buzola/router'
import { useCallback, useEffect } from 'react'

/**
 * A page's code chunk failed to load: the browser's dynamic import rejected. Each engine words it differently
 * (Chromium "Failed to fetch dynamically imported module", Firefox "error loading dynamically imported module",
 * WebKit "Importing a module script failed"), and Vite's preload helper says "Unable to preload CSS".
 */
export function isChunkLoadError(error: Error): boolean {
	return /dynamically imported module|Importing a module script failed|Unable to preload CSS/i.test(error.message)
}

const RETRY_KEY_PREFIX = 'fabrika:chunk-retry:'
/** A retry this recent already ran for the page: its failure is not retried again, so a dead network shows the error. */
const RETRY_WINDOW_MS = 60_000

/**
 * Reload the page once after a failed chunk load: a deploy replaced the chunk, or the network dropped one request.
 * Answers whether it reloads; false when a reload of the same page already ran within the window, or nothing is stored.
 */
export function retryChunkLoadOnce(storage: () => Storage, page: string, now: number, reload: () => void): boolean {
	try {
		const store = storage()
		const key = `${RETRY_KEY_PREFIX}${page}`
		const at = Number(store.getItem(key))
		if (at > 0 && now - at < RETRY_WINDOW_MS) return false
		store.setItem(key, String(now))
	} catch {
		// Storage refused (private mode, quota): without a record a reload could repeat forever, so none runs.
		return false
	}
	reload()
	return true
}

/**
 * For an error screen: when `error` is a failed chunk load, reloads the page once while the screen shows and answers the
 * same reload for its Retry button; null for another error. The router takes `location.reload()` for a navigation and
 * only reads the page's data again, which never asks for the chunk, so the document is loaded past the router.
 */
export function useChunkRetry(error: Error): (() => void) | null {
	const router = useRouter()
	const chunk = isChunkLoadError(error)
	// Without the hash: the browser scrolls to the same address with one, and loads nothing.
	const reload = useCallback(() => router.leaveApp(location.pathname + location.search), [router])
	useEffect(() => {
		if (chunk) retryChunkLoadOnce(() => window.sessionStorage, location.pathname, Date.now(), reload)
	}, [chunk, reload])
	return chunk ? reload : null
}
