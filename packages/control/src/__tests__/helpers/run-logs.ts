import type { BlobStore } from '@fabrika/platform'

/** A run-log store over `objects` (key → text), which a run reads and appends as it does R2. */
export function mapRunLogs(objects: Map<string, string> = new Map()): Pick<BlobStore, 'get' | 'put'> {
	return {
		get: (key) => {
			const text = objects.get(key)
			if (text === undefined) return Promise.resolve(null)
			return Promise.resolve({ body: new Response(text).body ?? new ReadableStream(), text: () => Promise.resolve(text) })
		},
		put: (key, value) => {
			if (typeof value === 'string') objects.set(key, value)
			return Promise.resolve()
		},
	}
}

/** A run-log store that keeps nothing. */
export const noRunLogs: Pick<BlobStore, 'get' | 'put'> = {
	get: () => Promise.resolve(null),
	put: () => Promise.resolve(),
}
