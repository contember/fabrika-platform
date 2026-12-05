// Time bounds for what a settlement reads from a container that may be wedged: a tick that waits on it
// forever never reaches the deadline's stop.

export class TimeoutError extends Error {
	override readonly name = 'TimeoutError'
}

/** `work`'s result, or a `TimeoutError` once `ms` have passed. The work itself is left to finish or be torn down. */
export const withTimeout = async <T>(work: Promise<T>, ms: number): Promise<T> => {
	let timer: ReturnType<typeof setTimeout> | undefined
	const expired = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new TimeoutError(`timed out after ${ms} ms`)), ms)
	})
	try {
		return await Promise.race([work, expired])
	} finally {
		clearTimeout(timer)
	}
}

/**
 * The complete lines of a newline-delimited body read until it ends or `ms` have passed. The container's
 * `/logs` replays its buffer and then streams until the run is terminal, so a run in flight never ends it.
 */
export const readLinesFor = async (response: Response, ms: number): Promise<string[]> => {
	if (response.body === null) return []
	const reader = response.body.getReader()
	const decoder = new TextDecoder()
	let text = ''
	let ended = false
	const stop = Date.now() + ms
	try {
		for (;;) {
			const left = stop - Date.now()
			if (left <= 0) break
			const chunk = await withTimeout(reader.read(), left).catch(() => undefined)
			if (chunk === undefined) break
			if (chunk.done) {
				ended = true
				text += decoder.decode()
				break
			}
			text += decoder.decode(chunk.value, { stream: true })
		}
	} finally {
		void reader.cancel().catch(() => {})
	}
	const lines = text.split('\n')
	// Without the end of the body the last segment may be half a line.
	if (!ended) lines.pop()
	return lines.filter((line) => line.length > 0)
}
