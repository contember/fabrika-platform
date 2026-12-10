import { afterEach, expect, test } from 'bun:test'
import { browserStorage } from './browserStorage'

const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
afterEach(() => {
	if (original) Object.defineProperty(globalThis, 'localStorage', original)
	else Reflect.deleteProperty(globalThis, 'localStorage')
})

function pageLocalStorage(get: () => Storage): void {
	Object.defineProperty(globalThis, 'localStorage', { get, configurable: true })
}

test('a sandboxed page, whose localStorage throws, keeps values in memory for every caller', () => {
	pageLocalStorage(() => {
		throw new DOMException('The document is sandboxed and lacks the allow-same-origin flag.', 'SecurityError')
	})
	browserStorage().setItem('canvas-theme', 'dark')
	expect(browserStorage().getItem('canvas-theme')).toBe('dark')
	browserStorage().removeItem('canvas-theme')
	expect(browserStorage().getItem('canvas-theme')).toBeNull()
})

test('a page with localStorage uses it', () => {
	const stored = new Map<string, string>()
	const storage: Storage = {
		length: 0,
		clear: () => stored.clear(),
		key: () => null,
		getItem: (key) => stored.get(key) ?? null,
		setItem: (key, value) => {
			stored.set(key, value)
		},
		removeItem: (key) => {
			stored.delete(key)
		},
	}
	pageLocalStorage(() => storage)
	browserStorage().setItem('canvas-sidebar-width', '400')
	expect(stored.get('canvas-sidebar-width')).toBe('400')
})
