// The GitHub webhook handler — the ONE unauthenticated route. It is HMAC-gated instead: the
// RepoSource verifies the `X-Hub-Signature-256` over the raw body before anything touches D1. On a
// verified push it maps repo+ref → (app, env) via the registry, creates a `pending` run, and enqueues
// the deploy. A push that no env subscribes to is a 204 no-op (acknowledged, nothing deployed).
//
// Decoupled from the Worker (takes repositories + RepoSource + queue) so it's unit-testable with FakeRepoSource
// and an in-memory queue — no GitHub, no Cloudflare.

import type { DeliveryDecisionDto } from '@fabrika/control-contract'
import type { JobQueue } from '@fabrika/platform'
import type { ControlRepositories } from './db'
import { uuidv7 } from './db'
import { deliveryRegistrationIdentity } from './delivery-registration'
import { authorizeAutomaticDelivery } from './delivery-trigger-authorization'
import { error, json } from './http'
import { refMatches } from './ref-match'
import { normalizeRepoUrl, parseGitHubRepo, type PushEvent, type RepoEvents } from './repo-source'
import type { DeployJobMessage } from './run-lifecycle'

export interface WebhookDeps {
	authorizeDelivery?: (decision: DeliveryDecisionDto) => Promise<void>
	repositories: ControlRepositories
	repoSource: RepoEvents
	queue: JobQueue<DeployJobMessage>
	binding: WebhookBinding
}

export type WebhookBinding =
	| { readonly kind: 'installation-only' }
	| { readonly kind: 'connection'; readonly connectionId: string }

/**
 * Handle `POST /webhooks/github`. Verify the HMAC, decode the push, and for every (app, env) whose
 * `trigger_ref` matches the pushed ref, create + enqueue a run. Returns:
 *   - 401 when the signature is missing/invalid (HMAC gate — the only auth on this route),
 *   - 204 when verified but no env subscribes to the ref (acknowledged no-op),
 *   - 200 with the created run ids when one or more deploys were triggered.
 */
export async function handleWebhook(request: Request, deps: WebhookDeps): Promise<Response> {
	let push: PushEvent | null
	try {
		push = await deps.repoSource.verifyWebhook(request)
	} catch {
		return error(401, 'invalid webhook signature')
	}
	if (push === null) {
		// Either a bad signature or an undecodable body — both are 401 on this HMAC-gated route (we do
		// not distinguish, to avoid leaking which check failed).
		return error(401, 'invalid webhook signature')
	}
	if (push.installationId === null || push.commitSha === null || push.commitSha === '0'.repeat(40)) return new Response(null, { status: 204 })

	const normalized = normalizeRepoUrl(push.repoUrl)
	const apps = deps.binding.kind === 'installation-only'
		? (await deps.repositories.registry.getAppsByRepoUrl(normalized)).filter((app) => app.github_installation_id === push.installationId)
		: await getConnectionApps(normalized, push.installationId, deps.binding.connectionId, deps.repositories)
	if (apps.length === 0) {
		// No app registered for this repo — acknowledge so GitHub doesn't retry.
		return new Response(null, { status: 204 })
	}

	const triggered: string[] = []
	for (const app of apps) {
		// Match the pushed ref against every env's trigger_ref (exact or glob, e.g. `refs/tags/v*`). More
		// than one env can subscribe (different patterns) — trigger each. The DEPLOYED ref is always the
		// concrete pushed ref, never the pattern.
		const envs = await deps.repositories.registry.listTriggerEnvs(app.id)
		for (const appEnv of envs) {
			if (deps.binding.kind === 'connection' && appEnv.provider !== 'zerops') continue
			if (appEnv.trigger_ref === null || !refMatches(appEnv.trigger_ref, push.ref)) {
				continue
			}
			const authorization = await authorizeAutomaticDelivery({
				repositories: deps.repositories,
				appId: app.id,
				env: appEnv.env,
				trigger: 'webhook',
				ref: push.ref,
				commitSha: push.commitSha,
				...(deps.authorizeDelivery === undefined ? {} : { authorizeDelivery: deps.authorizeDelivery }),
			})
			if (authorization.kind === 'blocked') continue
			const run = await deps.repositories.runs.createRun({
				...(authorization.kind === 'allowed' ? { decisionId: authorization.decision.decisionId } : {}),
				id: uuidv7(),
				appId: app.id,
				env: appEnv.env,
				ref: push.ref,
				commitSha: push.commitSha,
				registrationSha256: (await deliveryRegistrationIdentity(deps.repositories, app.id, appEnv.env)).sha256,
				trigger: 'webhook',
			})
			await deps.queue.send({ runId: run.id })
			triggered.push(run.id)
		}
	}

	if (triggered.length === 0) {
		return new Response(null, { status: 204 })
	}
	return json({ triggered })
}

async function getConnectionApps(
	repoUrl: string,
	installationId: number,
	connectionId: string,
	repositories: ControlRepositories,
) {
	const connection = await repositories.githubConnections.getConnectionById(connectionId)
	if (connection === null || connection.installationId !== installationId) return []
	const repository = parseGitHubRepo(repoUrl)
	if (repository === null || repository.owner.toLowerCase() !== connection.appOwner.toLowerCase()) return []
	return repositories.registry.getZeropsAppsByRepoUrlAndSourceBinding(repoUrl, connectionId, installationId)
}
