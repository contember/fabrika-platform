import { WorkerEntrypoint } from 'cloudflare:workers'
import { fail } from './api/domain'
import { controlEnv, type WorkerBindings } from './platform-cf'
import { resolvePublishedDeployment } from './published-deployment'
import { authenticatePublishedDeploymentCaller, parsePublishedDeploymentCallers } from './published-deployment-transport'

export class ControlPublishedDeployment extends WorkerEntrypoint<WorkerBindings> {
	async resolvePublishedDeployment(caller: unknown, input: unknown) {
		const configuration = this.env.FABRIKA_CONTROL_PUBLISHED_DEPLOYMENT_CALLERS
		if (configuration === undefined) fail(503, 'published deployment reader unavailable')
		const callers = parsePublishedDeploymentCallers(
			configuration,
			[
				this.env.FABRIKA_CONTROL_REVISION_PROVISIONING_KEY,
				this.env.FABRIKA_IAM_DATA_PROVISIONING_KEY,
				this.env.FABRIKA_DELIVERY_COMPILER_KEY,
				this.env.FABRIKA_CONTROL_DELEGATION_REFRESH_SECRET,
				this.env.FABRIKA_IAM_PROVISIONING_KEY,
			].filter((value): value is string => value !== undefined),
		)
		const scopes = await authenticatePublishedDeploymentCaller(callers, caller)
		const env = controlEnv(this.env, promise => this.ctx.waitUntil(promise))
		if (env.DELIVERY_PUBLISHED_ARTIFACT_SOURCE === undefined) fail(503, 'published Source reader unavailable')
		return resolvePublishedDeployment(env, env.DELIVERY_PUBLISHED_ARTIFACT_SOURCE, input, scopes, AbortSignal.timeout(120_000))
	}
}

export default ControlPublishedDeployment
