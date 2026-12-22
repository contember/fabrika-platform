// How the package reads an answer of Google's: up to a bound, and never past it. One home for the token source and the
// transport.

/** The body, read up to `max` bytes; `null` past it, the rest of the stream cancelled. */
export async function boundedBytes(response: Response, max: number): Promise<Uint8Array | null> {
	if (response.body === null) return new Uint8Array()
	const reader = response.body.getReader()
	const chunks: Uint8Array[] = []
	let size = 0
	for (;;) {
		const { done, value } = await reader.read()
		if (done) break
		size += value.byteLength
		if (size > max) {
			await reader.cancel().catch(() => {})
			return null
		}
		chunks.push(value)
	}
	const joined = new Uint8Array(size)
	let offset = 0
	for (const chunk of chunks) {
		joined.set(chunk, offset)
		offset += chunk.byteLength
	}
	return joined
}

/** The body as text, under the same bound. */
export async function boundedText(response: Response, max: number): Promise<string | null> {
	const bytes = await boundedBytes(response, max)
	return bytes === null ? null : new TextDecoder().decode(bytes)
}

export type ParsedJson = { readonly valid: true; readonly value: unknown } | { readonly valid: false }

/** The parsed JSON of `text`, or `valid: false` when it is none. */
export function parsedJson(text: string): ParsedJson {
	try {
		const value: unknown = JSON.parse(text)
		return { valid: true, value }
	} catch {
		return { valid: false }
	}
}

/** The property `name` of `value`, `undefined` when `value` is no object. */
export function property(value: unknown, name: string): unknown {
	return typeof value === 'object' && value !== null ? Reflect.get(value, name) : undefined
}
