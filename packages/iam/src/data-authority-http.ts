import {
	type DataAuthorityResult,
	parseDataAuthorityCaller,
	parseEstablishDataAuthorityInput,
	parsePrepareDispatchAuthorityInput,
	parseRefreshDataAuthorityInput,
} from '@fabrika/auth-core'
import { authenticateDataAuthorityCaller, createIamDataAuthorityRpc } from './data-authority'
import type { Env } from './env'
import { buildServices } from './services'

export const DATA_AUTHORITY_PATH = '/data-authority/'
export const DATA_AUTHORITY_BODY_BYTES = 65536
export const DATA_AUTHORITY_BODY_DEADLINE_MS = 5000
export const DATA_AUTHORITY_REGISTRATION_HEADER = 'X-Fabrika-Data-Registration'

function response(result: DataAuthorityResult, status?: number): Response {
	const codeStatus = result.ok ? 200 : result.code === 'unauthenticated' ? 401 : result.code === 'forbidden'
		? 403
		: result.code === 'not_found'
		? 404
		: result.code === 'conflict'
		? 409
		: result.code === 'too_large'
		? 413
		: result.code === 'quota'
		? 429
		: result.code === 'unavailable'
		? 503
		: 400
	return Response.json(result, { status: status ?? codeStatus, headers: { 'cache-control': 'no-store' } })
}

export async function readDataAuthorityBody(
	request: Request,
): Promise<{ ok: true; value: unknown } | { ok: false; code: 'invalid_input' | 'too_large' | 'unavailable' }> {
	if (request.body === null || request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
		return { ok: false, code: 'invalid_input' }
	}
	const reader = request.body.getReader()
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		const deadline = new Promise<{ ok: false; code: 'unavailable' }>((resolve) => {
			timer = setTimeout(() => {
				resolve({ ok: false, code: 'unavailable' })
				void reader.cancel().catch(() => {})
			}, DATA_AUTHORITY_BODY_DEADLINE_MS)
		})
		const consume = async (): Promise<{ ok: true; value: unknown } | { ok: false; code: 'invalid_input' | 'too_large' }> => {
			try {
				const decoder = new TextDecoder('utf-8', { fatal: true })
				let bytes = 0, body = ''
				while (true) {
					const chunk = await reader.read()
					if (chunk.done) break
					bytes += chunk.value.byteLength
					if (bytes > DATA_AUTHORITY_BODY_BYTES) {
						void reader.cancel().catch(() => {})
						return { ok: false, code: 'too_large' }
					}
					body += decoder.decode(chunk.value, { stream: true })
				}
				const value: unknown = JSON.parse(body + decoder.decode())
				return { ok: true, value }
			} catch {
				return { ok: false, code: 'invalid_input' }
			}
		}
		return await Promise.race([consume(), deadline])
	} finally {
		if (timer !== undefined) clearTimeout(timer)
	}
}

export async function handleDataAuthorityHttp(request: Request, env: Env): Promise<Response> {
	try {
		const services = buildServices(env)
		if ((services.config.dataAuthority?.length ?? 0) === 0) return new Response(null, { status: 404 })
		const method = new URL(request.url).pathname.slice(DATA_AUTHORITY_PATH.length)
		if (!['establish', 'refresh', 'prepareDispatch'].includes(method)) return new Response(null, { status: 404 })
		if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST', 'cache-control': 'no-store' } })
		const secret = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1]
		const caller = parseDataAuthorityCaller({ registrationId: request.headers.get(DATA_AUTHORITY_REGISTRATION_HEADER), secret })
		if (caller === null || await authenticateDataAuthorityCaller(services, caller) === null) return response({ ok: false, code: 'unauthenticated' })
		const body = await readDataAuthorityBody(request)
		if (!body.ok) return response(body)
		const rpc = createIamDataAuthorityRpc(env)
		if (method === 'establish') {
			const input = parseEstablishDataAuthorityInput(body.value)
			return response(input === null ? { ok: false, code: 'invalid_input' } : await rpc.establish(caller, input))
		}
		if (method === 'refresh') {
			const input = parseRefreshDataAuthorityInput(body.value)
			return response(input === null ? { ok: false, code: 'invalid_input' } : await rpc.refresh(caller, input))
		}
		const input = parsePrepareDispatchAuthorityInput(body.value)
		return response(input === null ? { ok: false, code: 'invalid_input' } : await rpc.prepareDispatch(caller, input))
	} catch {
		return response({ ok: false, code: 'unavailable' })
	}
}
