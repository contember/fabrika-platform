import { PROXY_TOKEN_HEADER } from '@fabrika/auth'
import { BuilderError } from '../model'

export const MAX_REQUEST_BODY_BYTES = 160_000

export function requireBrowserOrigin(request: Request, origin: string): void {
	if (request.headers.get('origin') !== origin) {
		throw new BuilderError('This mutation must come from the builder interface.', 403)
	}
}

export function admitRequestOrigin(request: Request, origin: string): void {
	const supplied = request.headers.get('origin')
	if (supplied !== null && supplied !== origin) throw new BuilderError('Cross-origin requests are not admitted.', 403)
}

export async function readJsonBody(request: Request, limit = MAX_REQUEST_BODY_BYTES): Promise<unknown> {
	if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json' || !request.body) {
		throw new BuilderError('A JSON request body is required.', 400)
	}
	const declared = request.headers.get('content-length')
	if (declared !== null) {
		if (!/^\d+$/.test(declared)) throw new BuilderError('Invalid request length.', 400)
		if (Number(declared) > limit) throw new BuilderError('Request body is too large.', 413)
	}
	const reader = request.body.getReader()
	const decoder = new TextDecoder('utf-8', { fatal: true })
	let bytes = 0
	let text = ''
	try {
		for (;;) {
			const chunk = await reader.read()
			if (chunk.done) break
			bytes += chunk.value.byteLength
			if (bytes > limit) {
				await reader.cancel()
				throw new BuilderError('Request body is too large.', 413)
			}
			text += decoder.decode(chunk.value, { stream: true })
		}
		return JSON.parse(text + decoder.decode())
	} catch (error) {
		if (error instanceof BuilderError) throw error
		throw new BuilderError('Invalid JSON request body.', 400)
	} finally {
		reader.releaseLock()
	}
}

export function previewRequestHeaders(request: Request): Headers {
	const headers = new Headers()
	for (const name of ['accept', 'accept-language', 'content-type', 'if-none-match', 'if-modified-since', 'range', 'if-range']) {
		const value = request.headers.get(name)
		if (value !== null) headers.set(name, value)
	}
	return headers
}

export function previewResponseHeaders(response: Response): Headers {
	const headers = new Headers(response.headers)
	for (const name of ['set-cookie', 'authorization', PROXY_TOKEN_HEADER, 'www-authenticate', 'proxy-authenticate', 'clear-site-data', 'refresh']) {
		headers.delete(name)
	}
	headers.set('cache-control', 'no-store')
	headers.set('referrer-policy', 'no-referrer')
	headers.set('x-content-type-options', 'nosniff')
	headers.set('cross-origin-resource-policy', 'same-origin')
	headers.append('content-security-policy', "frame-ancestors 'none'; base-uri 'none'")
	return headers
}
