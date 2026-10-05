import {
	type EnrollDataAuthorityInspectionTargetResult,
	type EnrollDataAuthorityTargetResult,
	type InspectDataAuthorityEnrollmentResult,
	parseDataAuthorityProvisioningCaller,
	parseEnrollDataAuthorityInspectionTargetInput,
	parseEnrollDataAuthorityTargetInput,
	parseInspectDataAuthorityEnrollmentInput,
} from '@fabrika/auth-core'
import { readDataAuthorityBody } from './data-authority-http'
import {
	authenticateDataAuthorityInspector,
	authenticateDataAuthorityProvisioner,
	createIamDataAuthorityProvisioningRpc,
} from './data-authority-provisioning'
import type { Env } from './env'
import { buildServices } from './services'

export const DATA_AUTHORITY_PROVISIONING_PATH = '/data-authority-provisioning/enrollTarget'
export const DATA_AUTHORITY_INSPECTION_PATH = '/data-authority-provisioning/inspectEnrollment'
export const DATA_AUTHORITY_INSPECTION_ENROLLMENT_PATH = '/data-authority-provisioning/enrollInspectionTarget'
export const DATA_AUTHORITY_PROVISIONING_REGISTRATION_HEADER = 'X-Fabrika-Data-Provisioning-Registration'
function response(
	result: EnrollDataAuthorityTargetResult | InspectDataAuthorityEnrollmentResult | EnrollDataAuthorityInspectionTargetResult,
): Response {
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
		const path = new URL(request.url).pathname, narrow = path === '/data-authority-inspection/inspectEnrollment'
		const inspect = path === DATA_AUTHORITY_INSPECTION_PATH || narrow
		if (path !== DATA_AUTHORITY_PROVISIONING_PATH && path !== DATA_AUTHORITY_INSPECTION_ENROLLMENT_PATH && !inspect) {
			return new Response(null, { status: 404 })
		}
		if ((inspect ? services.config.dataAuthorityInspection?.length ?? 0 : services.config.dataAuthorityProvisioning?.length ?? 0) === 0) {
			return new Response(null, { status: 404 })
		}
		if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST', 'cache-control': 'no-store' } })
		const secret = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1]
		const caller = parseDataAuthorityProvisioningCaller({
			registrationId: request.headers.get(narrow ? 'X-Fabrika-Data-Inspection-Registration' : DATA_AUTHORITY_PROVISIONING_REGISTRATION_HEADER),
			secret,
		})
		if (
			caller === null
			|| (inspect ? await authenticateDataAuthorityInspector(services, caller) : await authenticateDataAuthorityProvisioner(services, caller))
				=== null
		) {
			return response({ ok: false, code: 'unauthenticated' })
		}
		const body = await readDataAuthorityBody(request)
		if (!body.ok) return response(body)
		if (inspect) {
			const input = parseInspectDataAuthorityEnrollmentInput(body.value)
			return response(
				input === null ? { ok: false, code: 'invalid_input' } : await createIamDataAuthorityProvisioningRpc(env).inspectEnrollment(caller, input),
			)
		}
		if (path === DATA_AUTHORITY_INSPECTION_ENROLLMENT_PATH) {
			const input = parseEnrollDataAuthorityInspectionTargetInput(body.value)
			return response(
				input === null ? { ok: false, code: 'invalid_input' } : await createIamDataAuthorityProvisioningRpc(env).enrollInspectionTarget(caller, input),
			)
		}
		const input = parseEnrollDataAuthorityTargetInput(body.value)
		return response(
			input === null ? { ok: false, code: 'invalid_input' } : await createIamDataAuthorityProvisioningRpc(env).enrollTarget(caller, input),
		)
	} catch {
		return response({ ok: false, code: 'unavailable' })
	}
}
