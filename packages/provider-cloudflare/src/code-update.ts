// The immediate Durable Object code update of a rollback deploy (`ProviderDeployInput.rollback`, ADR-0069 §3). A deploy
// updates an active object's code deferred, up to 300 s later, so the failed version's instance would keep answering.
// A deployment created with `code_update_strategy: immediate` resets every active object of the Worker onto the version
// it deploys at once; the strategy belongs to that deployment alone, so later deploys keep the default.

import { z } from 'zod'
import { applicationScript, cloudflareResult, scriptUrl, type WorkerSecretsOptions } from './worker-secrets'

const deploymentsSchema = z.object({
	deployments: z.array(
		z.object({
			versions: z.array(z.object({ version_id: z.string().min(1), percentage: z.number() }).passthrough()),
		}).passthrough(),
	),
}).passthrough()

/** What the rollback's code update annotates its deployment with, in the Worker's deployment history. */
export const IMMEDIATE_UPDATE_MESSAGE = 'fabrika rollback: immediate Durable Object code update'

/**
 * Deploy again the version the environment's application Worker serves, alone, with an immediate code update. Answers
 * the version deployed. Refuses a Worker whose serving deployment splits traffic: the platform never deploys a split.
 */
export async function updateObjectsNow(
	options: WorkerSecretsOptions,
	environment: { readonly appId: string; readonly env: string },
	signal: AbortSignal,
): Promise<string> {
	const script = await applicationScript(options, environment, signal)
	const url = `${scriptUrl(options, script)}/deployments`
	const listed = deploymentsSchema.safeParse(await cloudflareResult(options, `reading the deployments of ${script}`, url, { method: 'GET', signal }))
	if (!listed.success) throw new Error(`cloudflare: reading the deployments of ${script}: unexpected response`)
	// The first deployment is the one serving traffic.
	const versions = listed.data.deployments[0]?.versions ?? []
	const serving = versions[0]
	if (versions.length !== 1 || serving === undefined || serving.percentage !== 100) {
		throw new Error(`cloudflare: ${script} serves no single version at 100%`)
	}
	await cloudflareResult(options, `deploying ${script} with an immediate code update`, url, {
		method: 'POST',
		json: {
			strategy: 'percentage',
			versions: [{ version_id: serving.version_id, percentage: 100 }],
			annotations: { 'workers/message': IMMEDIATE_UPDATE_MESSAGE },
			code_update_strategy: { mode: 'immediate' },
		},
		signal,
	})
	return serving.version_id
}
