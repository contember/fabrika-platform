import { parseDelegationRefreshCaller, parseRefreshDelegationInput, type RefreshDelegationResult } from '@fabrika/auth-core'
import { authenticateDelegationRefreshCaller, createIamDelegationRefreshRpc } from './delegation-refresh'
import type { Env } from './env'
import { buildServices } from './services'

export const DELEGATION_REFRESH_PATH = '/delegation-refresh'
export const DELEGATION_REFRESH_REGISTRATION_HEADER = 'X-Fabrika-Delegation-Registration'
export const DELEGATION_REFRESH_BODY_BYTES = 65536
export const DELEGATION_REFRESH_BODY_DEADLINE_MS = 5000

function response(result: RefreshDelegationResult): Response {
	const status = result.ok ? 200 : result.code === 'unauthenticated' ? 401 : result.code === 'forbidden'
		? 403
		: result.code === 'not_configured'
		? 404
		: result.code === 'too_large'
		? 413
		: result.code === 'unavailable'
		? 503
		: 400
	return Response.json(result, { status, headers: { 'cache-control': 'no-store' } })
}

async function readBody(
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
			}, DELEGATION_REFRESH_BODY_DEADLINE_MS)
		})
		const consume = async (): Promise<{ ok: true; value: unknown } | { ok: false; code: 'invalid_input' | 'too_large' }> => {
			try {
				const decoder = new TextDecoder('utf-8', { fatal: true })
				let bytes = 0, body = ''
				while (true) {
					const chunk = await reader.read()
					if (chunk.done) break
					bytes += chunk.value.byteLength
					if (bytes > DELEGATION_REFRESH_BODY_BYTES) {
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

export async function handleDelegationRefreshHttp(request: Request, env: Env): Promise<Response> {
	try {
		if (new URL(request.url).pathname !== DELEGATION_REFRESH_PATH) return new Response(null, { status: 404 })
		const services = buildServices(env)
		if ((services.config.delegationRefresh?.length ?? 0) === 0) return response({ ok: false, code: 'not_configured' })
		if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST', 'cache-control': 'no-store' } })
		const secret = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1]
		const caller = parseDelegationRefreshCaller({ registrationId: request.headers.get(DELEGATION_REFRESH_REGISTRATION_HEADER), secret })
		if (caller === null || await authenticateDelegationRefreshCaller(services, caller) === null) return response({ ok: false, code: 'unauthenticated' })
		const body = await readBody(request)
		if (!body.ok) return response(body)
		const input = parseRefreshDelegationInput(body.value)
		return response(input === null ? { ok: false, code: 'invalid_input' } : await createIamDelegationRefreshRpc(env).refreshDelegation(caller, input))
	} catch {
		return response({ ok: false, code: 'unavailable' })
	}
}
