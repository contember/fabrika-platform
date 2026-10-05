import { HttpZeropsPreparedArtifactClient } from '@fabrika/source-zerops/prepared-transport'

export function zeropsRuntimeSourceClient(source: Record<string, string | undefined>): HttpZeropsPreparedArtifactClient | undefined {
	const key = source.FABRIKA_ZEROPS_SOURCE_PREPARED_ARTIFACT_KEY
	if (key === undefined) return undefined
	const baseUrl = source.FABRIKA_ZEROPS_SOURCE_URL
	if (baseUrl === undefined) throw new Error('prepared runtime Source URL is required')
	const forbiddenKeys = [
		source.FABRIKA_ZEROPS_SOURCE_RPC_KEY,
		source.FABRIKA_ZEROPS_SOURCE_PROVISIONING_KEY,
		source.FABRIKA_CONTROL_REVISION_PROVISIONING_KEY,
		source.FABRIKA_DELIVERY_COMPILER_KEY,
		source.FABRIKA_CONTROL_DELEGATION_REFRESH_SECRET,
		source.FABRIKA_IAM_DATA_PROVISIONING_KEY,
		source.FABRIKA_IAM_PROVISIONING_KEY,
		source.FABRIKA_IAM_RPC_KEY,
		source.FABRIKA_ZEROPS_PROXY_IAM_KEY,
		source.FABRIKA_ZEROPS_SOURCE_PUBLISHED_ARTIFACT_KEY,
	]
	if (forbiddenKeys.includes(key)) throw new Error('prepared runtime Source requires a separate credential')
	return new HttpZeropsPreparedArtifactClient({ baseUrl, provisioningKey: key })
}
