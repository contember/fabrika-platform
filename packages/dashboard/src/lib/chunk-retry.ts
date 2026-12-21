/**
 * A page's code chunk failed to load: the browser's dynamic import rejected. Each engine words it differently
 * (Chromium "Failed to fetch dynamically imported module", Firefox "error loading dynamically imported module",
 * WebKit "Importing a module script failed"), and Vite's preload helper says "Unable to preload CSS".
 */
export function isChunkLoadError(error: Error): boolean {
	return /dynamically imported module|Importing a module script failed|Unable to preload CSS/i.test(error.message)
}

const RETRY_KEY = 'fabrika:chunk-retry'
/** A retry this recent already ran for the page: its failure is not retried again, so a dead network shows the error. */
const RETRY_WINDOW_MS = 60_000

/**
 * Reload the page once after a failed chunk load: a deploy replaced the chunk, or the network dropped one request.
 * Answers whether it reloads; false when a reload of the same page already ran within the window, or nothing is stored.
 */
export function retryChunkLoadOnce(storage: () => Storage, page: string, now: number, reload: () => void): boolean {
	let store: Storage
	try {
		store = storage()
		// `<epoch ms> <page>`: the page may hold spaces, the time never does.
		const last = store.getItem(RETRY_KEY) ?? ''
		const space = last.indexOf(' ')
		const at = Number(last.slice(0, space))
		if (space > 0 && last.slice(space + 1) === page && Number.isFinite(at) && now - at < RETRY_WINDOW_MS) return false
		store.setItem(RETRY_KEY, `${now} ${page}`)
	} catch {
		// Storage refused (private mode, quota): without a record a reload could repeat forever, so none runs.
		return false
	}
	reload()
	return true
}
