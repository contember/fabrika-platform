import { HttpSourcePublishedArtifactClient } from '@fabrika/source-zerops/published-artifact-transport'
import type { Env } from '../env'
import { parsePublishedDeploymentCallers } from '../published-deployment-transport'

export function publishedDeploymentConfig(
	source: Record<string, string | undefined>,
): Pick<Env, 'FABRIKA_CONTROL_PUBLISHED_DEPLOYMENT_CALLERS' | 'DELIVERY_PUBLISHED_ARTIFACT_SOURCE'> {
	const callers = source.FABRIKA_CONTROL_PUBLISHED_DEPLOYMENT_CALLERS
	const readKey = source.FABRIKA_ZEROPS_SOURCE_PUBLISHED_ARTIFACT_KEY
	if (callers === undefined && readKey === undefined) return {}
	const baseUrl = source.FABRIKA_ZEROPS_SOURCE_URL
	if (callers === undefined || readKey === undefined || baseUrl === undefined) {
		throw new Error('incomplete private published deployment reader configuration')
	}
	const forbidden = [
		source.FABRIKA_ZEROPS_SOURCE_RPC_KEY,
		source.FABRIKA_ZEROPS_SOURCE_PROVISIONING_KEY,
		source.FABRIKA_ZEROPS_SOURCE_PREPARED_ARTIFACT_KEY,
		source.FABRIKA_CONTROL_REVISION_PROVISIONING_KEY,
		source.FABRIKA_DELIVERY_COMPILER_KEY,
		source.FABRIKA_CONTROL_DELEGATION_REFRESH_SECRET,
		source.FABRIKA_IAM_DATA_PROVISIONING_KEY,
		source.FABRIKA_IAM_PROVISIONING_KEY,
		source.FABRIKA_IAM_RPC_KEY,
		source.FABRIKA_ZEROPS_PROXY_IAM_KEY,
	].filter((value): value is string => value !== undefined)
	if (forbidden.includes(readKey)) throw new Error('published Source reader requires a separate credential')
	parsePublishedDeploymentCallers(callers, [...forbidden, readKey])
	return {
		FABRIKA_CONTROL_PUBLISHED_DEPLOYMENT_CALLERS: callers,
		DELIVERY_PUBLISHED_ARTIFACT_SOURCE: new HttpSourcePublishedArtifactClient({ baseUrl, readKey }),
	}
}
