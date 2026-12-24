// How a deployment updates the code of a Worker's active Durable Objects. Every application deploy pins it deferred at
// `APPLICATION_CODE_UPDATE_DELAY_S`, so the failed version's instance of a rollback would keep answering that long; the
// rollback's immediate code update (`ProviderDeployInput.rollback`, ADR-0069 §3) creates a deployment with
// `code_update_strategy: immediate`, which resets every active object of the Worker onto the version it deploys at once.
// The strategy belongs to that deployment alone. A later `wrangler deploy` without the flag gets wrangler's own default
// (deferred 300 s in 4.170); a deployment the API creates without one (a secret write) gets Cloudflare's.

import { z } from 'zod'
import { applicationScript, cloudflareResult, scriptUrl, type WorkerSecretsOptions } from './worker-secrets'

/**
 * How long the runner Worker's objects keep a replaced version, in seconds: its container's rollout grace, so a deploy of
 * the runner neither resets nor stops a run in flight (a run's deadline is 18 minutes).
 */
export const RUNNER_ROLLOUT_GRACE_S = 1_200

/** The `wrangler deploy` arguments that pin the deployment's Durable Object code update deferred, at most `seconds` late. */
export const deferredCodeUpdateArgs = (seconds: number): readonly string[] => ['--durable-objects-code-update-mode', `deferred ${seconds}s`]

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
	return await deployServingNow(options, await applicationScript(options, environment, signal), signal)
}

/** `updateObjectsNow` of the Worker `script` by its remote name. */
export async function deployServingNow(options: WorkerSecretsOptions, script: string, signal: AbortSignal): Promise<string> {
	const serving = await servingVersion(options, script, signal)
	await cloudflareResult(options, `deploying ${script} with an immediate code update`, deploymentsUrl(options, script), {
		method: 'POST',
		json: {
			strategy: 'percentage',
			versions: [{ version_id: serving, percentage: 100 }],
			annotations: { 'workers/message': IMMEDIATE_UPDATE_MESSAGE },
			code_update_strategy: { mode: 'immediate' },
		},
		codesOnly: true,
		signal,
	})
	return serving
}

const deploymentsUrl = (options: WorkerSecretsOptions, script: string): string => `${scriptUrl(options, script)}/deployments`

/** The one version that serves `script` at 100%, from its deployments; refuses a split, which the platform never deploys. */
export async function servingVersion(options: WorkerSecretsOptions, script: string, signal: AbortSignal): Promise<string> {
	const url = deploymentsUrl(options, script)
	const listed = deploymentsSchema.safeParse(
		await cloudflareResult(options, `reading the deployments of ${script}`, url, { method: 'GET', codesOnly: true, signal }),
	)
	if (!listed.success) throw new Error(`cloudflare: reading the deployments of ${script}: unexpected response`)
	// The first deployment is the one serving traffic.
	const versions = listed.data.deployments[0]?.versions ?? []
	const serving = versions[0]
	if (versions.length !== 1 || serving === undefined || serving.percentage !== 100) {
		throw new Error(`cloudflare: ${script} serves no single version at 100%`)
	}
	return serving.version_id
}
