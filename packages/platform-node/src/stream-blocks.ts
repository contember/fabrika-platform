// A stream cut into blocks of one size, for the object stores that take a write of unknown length in parts (Blob Storage,
// Cloud Storage).

/** The stream in blocks of `size` bytes, the last one shorter; none for an empty stream. Ending early cancels the stream. */
export async function* streamBlocks(stream: ReadableStream, size: number): AsyncGenerator<Uint8Array<ArrayBuffer>> {
	const reader = stream.getReader()
	let block = new Uint8Array(size)
	let filled = 0
	let ended = false
	try {
		for (;;) {
			const next = await reader.read()
			if (next.done) break
			const chunk: unknown = next.value
			if (!(chunk instanceof Uint8Array)) throw new TypeError('an object is written from a stream of bytes, not of another type')
			let offset = 0
			while (offset < chunk.byteLength) {
				const part = chunk.subarray(offset, offset + size - filled)
				block.set(part, filled)
				filled += part.byteLength
				offset += part.byteLength
				if (filled === size) {
					yield block
					block = new Uint8Array(size)
					filled = 0
				}
			}
		}
		ended = true
		if (filled > 0) yield block.slice(0, filled)
	} finally {
		if (!ended) await reader.cancel().catch(() => undefined)
	}
}
