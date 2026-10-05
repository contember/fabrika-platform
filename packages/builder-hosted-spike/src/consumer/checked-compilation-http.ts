import {
	parseZeropsCheckedCompilationReadRequest,
	type ZeropsCheckedCompilation,
	type ZeropsCheckedCompilationReadRequest,
} from '@fabrika/source-zerops/prepared-artifact'
import { timingSafeEqual } from 'node:crypto'
import { withPrivateRpcDeadline } from '../../../auth/src/private-rpc-http'
import { normalizeDataError } from '../../../data-core/src/authority-port'
import { readBoundedBody } from '../../../data-core/src/data-http'
import { hostedCompilerKeySchema } from './hosted-config'

export const CHECKED_COMPILATION_PATH = '/private/checked-compilation'

export function createCheckedCompilationHttp(options: {
	key: string
	load(request: ZeropsCheckedCompilationReadRequest, signal: AbortSignal): Promise<ZeropsCheckedCompilation>
}) {
	const expected = new TextEncoder().encode(`Bearer ${hostedCompilerKeySchema.parse(options.key)}`)
	const reply = (error: string, status: number) => Response.json({ error }, { status, headers: { 'cache-control': 'no-store' } })
	return {
		async fetch(request: Request): Promise<Response> {
			const url = new URL(request.url)
			if (url.pathname !== CHECKED_COMPILATION_PATH || url.search) return reply('not_found', 404)
			const supplied = new TextEncoder().encode(request.headers.get('authorization') ?? '')
			if (supplied.byteLength !== expected.byteLength || !timingSafeEqual(supplied, expected)) return reply('forbidden', 403)
			if (request.method !== 'POST') return reply('method_not_allowed', 405)
			if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return reply('invalid_input', 400)
			try {
				return await withPrivateRpcDeadline(30_000, request.signal, async signal => {
					const bytes = await readBoundedBody(request.body, 16_384, signal)
					let input: ZeropsCheckedCompilationReadRequest
					try {
						const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
						input = parseZeropsCheckedCompilationReadRequest(value)
					} catch {
						return reply('invalid_input', 400)
					}
					const result = await options.load(input, signal)
					const body = JSON.stringify({ result })
					if (new TextEncoder().encode(body).byteLength > 1_048_576) return reply('too_large', 413)
					return new Response(body, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
				})
			} catch (error) {
				return normalizeDataError(error).code === 'too_large' ? reply('too_large', 413) : reply('unavailable', 503)
			}
		},
	}
}
