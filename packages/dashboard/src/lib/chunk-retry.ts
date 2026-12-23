import { useEffect } from 'react'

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
 * For an error screen: when `error` is a failed chunk load, reloads the page once while the screen shows. Answers
 * whether it is one.
 */
export function useChunkRetry(error: Error): boolean {
	const chunk = isChunkLoadError(error)
	useEffect(() => {
		if (chunk) retryChunkLoadOnce(() => window.sessionStorage, location.pathname, Date.now(), () => location.reload())
	}, [chunk])
	return chunk
}
