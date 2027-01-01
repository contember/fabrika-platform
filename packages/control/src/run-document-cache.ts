// Where a Worker keeps copies of run documents: a stored one is read from R2 in 0.2 to 0.6 s when its bucket is far away.

import type { RunDocumentCache } from './db'

/** What one isolate keeps, at most two bytes each, of the 128 MB it may use. A document holds at most 2,000,000 bytes. */
export const ISOLATE_DOCUMENT_CHARS = 8_000_000

/** Documents in memory, up to `maxChars` in all; the one read longest ago goes first. */
export class MemoryDocuments implements RunDocumentCache {
	readonly #texts = new Map<string, string>()
	#chars = 0

	constructor(private readonly maxChars: number) {}

	get(hex: string): Promise<string | null> {
		const text = this.#texts.get(hex)
		if (text === undefined) return Promise.resolve(null)
		this.#texts.delete(hex)
		this.#texts.set(hex, text)
		return Promise.resolve(text)
	}

	put(hex: string, text: string): Promise<void> {
		// Replaces what is held: the data center's copy is checked only after it was put here.
		this.#chars -= this.#texts.get(hex)?.length ?? 0
		this.#texts.delete(hex)
		if (text.length > this.maxChars) return Promise.resolve()
		this.#texts.set(hex, text)
		this.#chars += text.length
		for (const [oldest, { length }] of this.#texts) {
			if (this.#chars <= this.maxChars) break
			this.#texts.delete(oldest)
			this.#chars -= length
		}
		return Promise.resolve()
	}
}

const YEAR_S = 31_536_000

/**
 * Documents in the data center's cache. Every Worker of a zone may share that cache, an application's included, so an
 * address is a MAC under `secret` and not the digest: a Worker that knows a document's digest cannot ask for it. Its
 * host is no real one, so no request from outside reaches an entry. A failure reads as a miss.
 */
export function dataCenterDocuments(
	open: () => Promise<Pick<Cache, 'match' | 'put'>>,
	secret: string,
	waitUntil: (promise: Promise<unknown>) => void,
): RunDocumentCache {
	const address = async (hex: string): Promise<string> => {
		const encoder = new TextEncoder()
		const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
		const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`fabrika:run-document-cache:v1:${hex}`)))
		return `https://run-documents.fabrika.internal/${Array.from(mac, (byte) => byte.toString(16).padStart(2, '0')).join('')}`
	}
	return {
		async get(hex) {
			try {
				return await (await (await open()).match(await address(hex)))?.text() ?? null
			} catch {
				return null
			}
		},
		async put(hex, text) {
			const write = async (): Promise<void> => {
				await (await open()).put(await address(hex), new Response(text, { headers: { 'cache-control': `public, max-age=${YEAR_S}` } }))
			}
			waitUntil(write().catch(() => undefined))
		},
	}
}

/** `near` first, then `shared`, whose answers `near` keeps. */
export function layeredDocuments(near: RunDocumentCache, shared: RunDocumentCache | null): RunDocumentCache {
	return {
		async get(hex) {
			const held = await near.get(hex)
			if (held !== null || shared === null) return held
			const text = await shared.get(hex)
			if (text !== null) await near.put(hex, text)
			return text
		},
		async put(hex, text) {
			await Promise.all([near.put(hex, text), shared?.put(hex, text)])
		},
	}
}
