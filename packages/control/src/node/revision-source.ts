import { HttpSourceRevisionEnrollmentClient } from '@fabrika/source-zerops/revision-binding-transport'
import type { Env } from '../env'

export function revisionSourceProvisioningConfig(source: Record<string, string | undefined>): Pick<Env, 'DELIVERY_SOURCE_REVISION_ENROLLMENT'> {
	const { FABRIKA_ZEROPS_SOURCE_URL: baseUrl, FABRIKA_ZEROPS_SOURCE_PROVISIONING_KEY: provisioningKey } = source
	if (provisioningKey === undefined) return {}
	if (
		baseUrl === undefined || provisioningKey === source.FABRIKA_ZEROPS_SOURCE_RPC_KEY
		|| provisioningKey === source.FABRIKA_CONTROL_REVISION_PROVISIONING_KEY || provisioningKey === source.FABRIKA_IAM_DATA_PROVISIONING_KEY
	) throw new Error('Source revision provisioning requires its private origin and separate key')
	return { DELIVERY_SOURCE_REVISION_ENROLLMENT: new HttpSourceRevisionEnrollmentClient({ baseUrl, provisioningKey }) }
}
