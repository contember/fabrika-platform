const MAX_BODY_BYTES = 65_536
const DEFAULT_TIMEOUT_MS = 5_000

export function privateRpcOrigin(value: string, invalidMessage: string): string {
	try {
		if (!/^https?:\/\/[^/?#\s\\@]+\/?$/i.test(value)) throw new Error()
		const url = new URL(value)
		if (url.username !== '' || url.password !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== '') throw new Error()
		return url.origin
	} catch {
		throw new TypeError(invalidMessage)
	}
}

export function privateRpcTimeout(value: number | undefined, invalidMessage: string): number {
	const timeoutMs = value ?? DEFAULT_TIMEOUT_MS
	if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) throw new TypeError(invalidMessage)
	return timeoutMs
}

export function privateRpcHeaderToken(value: string): boolean {
	return value.length > 0 && value.length <= 8192 && /^[\x21-\x7e]+$/.test(value)
}

export function privateRpcJsonBody(value: unknown): string {
	const body = JSON.stringify(value)
	if (body === undefined || new TextEncoder().encode(body).byteLength > MAX_BODY_BYTES) throw new Error()
	return body
}

export async function withPrivateRpcDeadline<T>(
	timeoutMs: number,
	callerSignal: AbortSignal | undefined,
	exchange: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	const deadline = new AbortController()
	const signal = callerSignal === undefined ? deadline.signal : AbortSignal.any([deadline.signal, callerSignal])
	signal.throwIfAborted()
	let onAbort: (() => void) | undefined
	const timer = setTimeout(() => deadline.abort(), timeoutMs)
	try {
		const aborted = new Promise<never>((_resolve, reject) => {
			onAbort = () => reject(new Error())
			signal.addEventListener('abort', onAbort, { once: true })
		})
		return await Promise.race([exchange(signal), aborted])
	} finally {
		clearTimeout(timer)
		if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
	}
}

export async function readPrivateRpcResponse(response: Response, signal: AbortSignal): Promise<unknown> {
	try {
		signal.throwIfAborted()
		if (
			response.redirected || response.status >= 300 && response.status < 400
			|| response.body === null || Number(response.headers.get('content-length')) > MAX_BODY_BYTES
			|| response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json'
		) throw new Error()
		const reader = response.body.getReader()
		const cancel = () => {
			void reader.cancel().catch(() => {})
		}
		signal.addEventListener('abort', cancel, { once: true })
		try {
			const decoder = new TextDecoder('utf-8', { fatal: true })
			let size = 0
			let body = ''
			while (true) {
				signal.throwIfAborted()
				const chunk = await reader.read()
				if (chunk.done) break
				size += chunk.value.byteLength
				if (size > MAX_BODY_BYTES) throw new Error()
				body += decoder.decode(chunk.value, { stream: true })
			}
			signal.throwIfAborted()
			const value: unknown = JSON.parse(body + decoder.decode())
			return value
		} finally {
			signal.removeEventListener('abort', cancel)
			cancel()
			reader.releaseLock()
		}
	} finally {
		if (!response.body?.locked) void response.body?.cancel().catch(() => {})
	}
}
