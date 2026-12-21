import { describe, expect, test } from 'bun:test'
import { isChunkLoadError, retryChunkLoadOnce } from '../lib/chunk-retry'

class MemoryStorage implements Storage {
	readonly #items = new Map<string, string>()
	get length() {
		return this.#items.size
	}
	clear() {
		this.#items.clear()
	}
	getItem(key: string) {
		return this.#items.get(key) ?? null
	}
	key(index: number) {
		return [...this.#items.keys()][index] ?? null
	}
	removeItem(key: string) {
		this.#items.delete(key)
	}
	setItem(key: string, value: string) {
		this.#items.set(key, value)
	}
}

describe('chunk load failure', () => {
	test.each([
		'Failed to fetch dynamically imported module: https://console.example/assets/source-abc.js',
		'error loading dynamically imported module: https://console.example/assets/source-abc.js',
		'Importing a module script failed.',
		'Unable to preload CSS for /assets/source-abc.css',
	])('is recognized: %s', (message) => {
		expect(isChunkLoadError(new TypeError(message))).toBe(true)
	})

	test('another error is not one', () => {
		expect(isChunkLoadError(new Error('boom'))).toBe(false)
	})

	test('reloads a page once; a second failure within the window shows the error', () => {
		const storage = new MemoryStorage()
		let reloads = 0
		const reload = () => {
			reloads += 1
		}
		expect(retryChunkLoadOnce(() => storage, '/settings/source', 1_000, reload)).toBe(true)
		expect(retryChunkLoadOnce(() => storage, '/settings/source', 2_000, reload)).toBe(false)
		expect(reloads).toBe(1)
		// Another page, or the same one a minute later, gets its own retry.
		expect(retryChunkLoadOnce(() => storage, '/runs', 3_000, reload)).toBe(true)
		// Back on the first page, whose retry already ran: no second reload, whatever another page did meanwhile.
		expect(retryChunkLoadOnce(() => storage, '/settings/source', 4_000, reload)).toBe(false)
		expect(retryChunkLoadOnce(() => storage, '/settings/source', 70_000, reload)).toBe(true)
		expect(reloads).toBe(3)
	})

	test('without storage nothing reloads, so a reload cannot repeat forever', () => {
		let reloads = 0
		const refused = (): Storage => {
			throw new Error('SecurityError')
		}
		expect(retryChunkLoadOnce(refused, '/runs', 1_000, () => reloads++)).toBe(false)
		expect(reloads).toBe(0)
	})
})
