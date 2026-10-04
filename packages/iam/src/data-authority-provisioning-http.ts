import { type EnrollDataAuthorityTargetResult, parseDataAuthorityProvisioningCaller, parseEnrollDataAuthorityTargetInput } from '@fabrika/auth-core'
import { readDataAuthorityBody } from './data-authority-http'
import { authenticateDataAuthorityProvisioner, createIamDataAuthorityProvisioningRpc } from './data-authority-provisioning'
import type { Env } from './env'
import { buildServices } from './services'

export const DATA_AUTHORITY_PROVISIONING_PATH = '/data-authority-provisioning/enrollTarget'
export const DATA_AUTHORITY_PROVISIONING_REGISTRATION_HEADER = 'X-Fabrika-Data-Provisioning-Registration'
function response(result: EnrollDataAuthorityTargetResult): Response {
	const status = result.ok ? 200 : result.code === 'unauthenticated' ? 401 : result.code === 'forbidden'
		? 403
		: result.code === 'conflict'
		? 409
		: result.code === 'too_large'
		? 413
		: result.code === 'quota'
		? 429
		: result.code === 'unavailable'
		? 503
		: 400
	return Response.json(result, { status, headers: { 'cache-control': 'no-store' } })
}
export async function handleDataAuthorityProvisioningHttp(request: Request, env: Env): Promise<Response> {
	try {
		const services = buildServices(env)
		if ((services.config.dataAuthorityProvisioning?.length ?? 0) === 0) return new Response(null, { status: 404 })
		if (new URL(request.url).pathname !== DATA_AUTHORITY_PROVISIONING_PATH) return new Response(null, { status: 404 })
		if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST', 'cache-control': 'no-store' } })
		const secret = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1]
		const caller = parseDataAuthorityProvisioningCaller({
			registrationId: request.headers.get(DATA_AUTHORITY_PROVISIONING_REGISTRATION_HEADER),
			secret,
		})
		if (caller === null || await authenticateDataAuthorityProvisioner(services, caller) === null) {
			return response({ ok: false, code: 'unauthenticated' })
		}
		const body = await readDataAuthorityBody(request)
		if (!body.ok) return response(body)
		const input = parseEnrollDataAuthorityTargetInput(body.value)
		return response(
			input === null ? { ok: false, code: 'invalid_input' } : await createIamDataAuthorityProvisioningRpc(env).enrollTarget(caller, input),
		)
	} catch {
		return response({ ok: false, code: 'unavailable' })
	}
}
