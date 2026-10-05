import { handleDataAuthorityProvisioningHttp } from './data-authority-provisioning-http'
import type { Env } from './env'

export const DATA_AUTHORITY_READ_INSPECTION_PATH = '/data-authority-inspection/inspectEnrollment'
export const DATA_AUTHORITY_READ_INSPECTION_REGISTRATION_HEADER = 'X-Fabrika-Data-Inspection-Registration'

export function handleDataAuthorityInspectionHttp(request: Request, env: Env): Promise<Response> {
	if (new URL(request.url).pathname !== DATA_AUTHORITY_READ_INSPECTION_PATH) return Promise.resolve(new Response(null, { status: 404 }))
	return handleDataAuthorityProvisioningHttp(request, env)
}
