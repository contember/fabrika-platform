import { DELIVERY_COMPILER_MAX_REQUEST_BYTES } from '@fabrika/control-contract'
import { timingSafeEqual } from 'node:crypto'
import { normalizeDataError } from '../../data-core/src/authority-port'
import { readBoundedBody } from '../../data-core/src/data-http'
import { BuilderError } from './model'
import { parseTrustedCompileRequest, type TrustedCompiler } from './trusted-compiler'

export const TRUSTED_COMPILER_PATH = '/private/compile-publication'
export const TRUSTED_COMPILER_MAX_REQUEST_BYTES = DELIVERY_COMPILER_MAX_REQUEST_BYTES
export const TRUSTED_COMPILER_MAX_RESPONSE_BYTES = 524_288
export const TRUSTED_COMPILER_TIMEOUT_MS = 5_000

export interface TrustedCompilerHttpOptions {
	readonly compiler: Pick<TrustedCompiler, 'compileEvidence'>
	readonly key: string
}

function response(code: string, status: number): Response {
	return Response.json({ code }, { status, headers: { 'cache-control': 'no-store' } })
}

/** Mount only on the private service listener. A missing composition has no privileged fallback. */
export function createTrustedCompilerHttp(options?: TrustedCompilerHttpOptions): { fetch(request: Request): Promise<Response> } {
	if (options && (new TextEncoder().encode(options.key).byteLength < 32 || !/^[\x21-\x7e]+$/.test(options.key))) {
		throw new Error('Invalid private compiler configuration')
	}
	const expected = options ? new TextEncoder().encode(`Bearer ${options.key}`) : null
	return {
		async fetch(request) {
			if (new URL(request.url).pathname !== TRUSTED_COMPILER_PATH) return response('not_found', 404)
			if (!options || !expected) return response('unavailable', 503)
			const supplied = new TextEncoder().encode(request.headers.get('authorization') ?? '')
			if (supplied.byteLength !== expected.byteLength || !timingSafeEqual(supplied, expected)) return response('forbidden', 403)
			if (request.method !== 'POST') return response('invalid_input', 405)
			if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
				return response('invalid_input', 400)
			}
			const controller = new AbortController()
			const signal = AbortSignal.any([request.signal, controller.signal])
			let abort = () => {}
			const timeout = new Promise<never>((_, reject) => {
				abort = () => reject(new BuilderError('Compilation unavailable', 503))
				signal.addEventListener('abort', abort, { once: true })
			})
			const timer = setTimeout(() => controller.abort(), TRUSTED_COMPILER_TIMEOUT_MS)
			try {
				signal.throwIfAborted()
				const contentLength = request.headers.get('content-length')
				if (contentLength !== null && (!/^\d+$/.test(contentLength) || Number(contentLength) > TRUSTED_COMPILER_MAX_REQUEST_BYTES)) {
					return response('too_large', 413)
				}
				const bytes = await Promise.race([readBoundedBody(request.body, TRUSTED_COMPILER_MAX_REQUEST_BYTES, signal), timeout])
				let value: unknown
				try {
					value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
				} catch {
					return response('invalid_input', 400)
				}
				let parsed: ReturnType<typeof parseTrustedCompileRequest>
				try {
					parsed = parseTrustedCompileRequest(value)
				} catch {
					return response('invalid_input', 400)
				}
				const evidence = await Promise.race([options.compiler.compileEvidence({ ...parsed, signal }), timeout])
				const encoded = JSON.stringify(evidence)
				if (new TextEncoder().encode(encoded).byteLength > TRUSTED_COMPILER_MAX_RESPONSE_BYTES) return response('too_large', 413)
				return new Response(encoded, { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })
			} catch (error) {
				if (signal.aborted) return response('unavailable', 503)
				if (normalizeDataError(error).code === 'too_large') return response('too_large', 413)
				if (error instanceof BuilderError && [400, 403, 409, 413].includes(error.status)) {
					return response(error.status === 403 ? 'forbidden' : error.status === 413 ? 'too_large' : 'invalid_revision', error.status)
				}
				return response('unavailable', 503)
			} finally {
				clearTimeout(timer)
				signal.removeEventListener('abort', abort)
				controller.abort()
			}
		},
	}
}
