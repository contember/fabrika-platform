export type BrowserStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

const memory = new Map<string, string>()

/** Kept for the page's lifetime only: what the shell persists where the page has no localStorage. */
const memoryStorage: BrowserStorage = {
	getItem: (key) => memory.get(key) ?? null,
	setItem: (key, value) => {
		memory.set(key, String(value))
	},
	removeItem: (key) => {
		memory.delete(key)
	},
}

/**
 * The page's localStorage, or a store in memory where reading `localStorage` throws: a shared canvas runs in an opaque
 * origin (a CSP sandbox), which has no storage. One module instance per page, so every caller sees the same fallback.
 */
export function browserStorage(): BrowserStorage {
	try {
		return globalThis.localStorage
	} catch {
		return memoryStorage
	}
}

/** Whether what the page stores survives a reload: false where it falls back to memory. */
export function storageOutlivesPage(): boolean {
	return browserStorage() !== memoryStorage
}
