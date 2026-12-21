// The GitHub webhook handler — the ONE unauthenticated route. It authenticates by HMAC instead: the route's
// connection secret verifies the `X-Hub-Signature-256` over the raw body before anything touches the
// database. On a verified push it maps repo+ref → (app, env) through the connection's bound apps, creates
// a `pending` run, and enqueues the deploy. On a verified pull request it enqueues one access check per bound app,
// reading no code. A push that no env subscribes to, a ref deletion, a pull request action that changes no head or base,
// and any other event (GitHub's `ping` among them) are a 204 no-op.

import { type JobQueue, uuidv7 } from '@fabrika/platform'
import type { ControlRepositories } from '../../db'
import { error, json } from '../../http'
import { refMatches } from '../../ref-match'
import type { DeployJobMessage, PullRequestAccessJobMessage } from '../../run-lifecycle'
import { checkRunsState } from '../connections/port'
import {
	type CheckRunRerequest,
	type InstallationAcceptance,
	type InstallationStateChange,
	normalizeRepoUrl,
	parseGitHubRepo,
	type PullRequestClosed,
	type PullRequestEvent,
	type PushWebhookVerifier,
	type VerifiedDelivery,
} from './push-event'

export interface WebhookDeps {
	repositories: ControlRepositories
	verifier: PushWebhookVerifier
	queue: JobQueue<DeployJobMessage | PullRequestAccessJobMessage>
	/** The connection the route names; only apps bound to it and its installation are triggered. */
	connectionId: string
}

/**
 * Handle `POST /webhooks/github/:connectionId`. Verify the HMAC, decode the push, and for every (app, env) whose
 * `trigger_ref` matches the pushed ref, create + enqueue a run. Returns:
 *   - 401 when the signature is missing/invalid (the HMAC check — the only auth on this route),
 *   - 204 when verified but not a push, a deletion, or no env subscribes to the ref (acknowledged no-op),
 *   - 200 with the created run ids when one or more deploys were triggered.
 */
export async function handleWebhook(request: Request, deps: WebhookDeps): Promise<Response> {
	let delivery: VerifiedDelivery | null
	try {
		delivery = await deps.verifier.verifyWebhook(request)
	} catch {
		return error(401, 'invalid webhook signature')
	}
	if (delivery === null) {
		// Either a bad signature or an undecodable body — both are 401 on this HMAC-authenticated route (we do
		// not distinguish, to avoid leaking which check failed).
		return error(401, 'invalid webhook signature')
	}
	if (delivery.kind === 'ignored') return new Response(null, { status: 204 })
	if (delivery.kind === 'pull_request') return enqueueAccessChecks(delivery.pullRequest, deps)
	if (delivery.kind === 'pull_request_closed') return forgetPullRequest(delivery.closed, deps)
	if (delivery.kind === 'check_run') return rerunAccessCheck(delivery.rerequest, deps)
	if (delivery.kind === 'installation') return recordAcceptance(delivery.acceptance, deps)
	if (delivery.kind === 'installation_state') return recordInstallationState(delivery.change, deps)
	const push = delivery.push
	if (push.deleted || push.installationId === null) return new Response(null, { status: 204 })

	const apps = await getConnectionApps(normalizeRepoUrl(push.repoUrl), push.installationId, deps.connectionId, deps.repositories)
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
			if (appEnv.trigger_ref === null || !refMatches(appEnv.trigger_ref, push.ref)) {
				continue
			}
			const run = await deps.repositories.runs.createRun({
				id: uuidv7(),
				appId: app.id,
				env: appEnv.env,
				ref: push.ref,
				commitSha: push.commitSha,
				trigger: 'webhook',
				actor: `webhook:${deps.connectionId}`,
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

/**
 * One access check job per app the connection binds to the pull request's repository; 202 with their count. A
 * connection whose check state is `off` (an App without Checks write, or one its operator opted out) queues nothing.
 */
async function enqueueAccessChecks(pullRequest: PullRequestEvent | CheckRunRerequest, deps: WebhookDeps, rerequested = false): Promise<Response> {
	const connection = await deps.repositories.githubConnections.getConnectionById(deps.connectionId)
	if (connection === null || connection.checkRuns === 'off') return new Response(null, { status: 204 })
	const repoUrl = normalizeRepoUrl(pullRequest.repoUrl)
	const apps = await getConnectionApps(repoUrl, pullRequest.installationId, deps.connectionId, deps.repositories)
	if (apps.length === 0) return new Response(null, { status: 204 })
	for (const app of apps) {
		await deps.queue.send({
			kind: 'pull_request_access',
			connectionId: deps.connectionId,
			installationId: pullRequest.installationId,
			appId: app.id,
			pullNumber: pullRequest.pullNumber,
			headSha: pullRequest.headSha,
			baseRef: pullRequest.baseRef,
			...(rerequested ? { rerequested: true as const } : {}),
		})
	}
	if (!rerequested) await rememberPullRequest(pullRequest, repoUrl, deps)
	return json({ queued: apps.length }, { status: 202 })
}

/**
 * Remembered so that a later publication checks the head again (`queuePullRequestRefresh`). Best-effort, after the
 * checks are queued: a failed write costs a refresh, never the check of this delivery.
 */
async function rememberPullRequest(pullRequest: PullRequestEvent | CheckRunRerequest, repoUrl: string, deps: WebhookDeps): Promise<void> {
	try {
		await deps.repositories.openPullRequests.record({
			connection_id: deps.connectionId,
			repo_url: repoUrl,
			pull_number: pullRequest.pullNumber,
			installation_id: pullRequest.installationId,
			head_sha: pullRequest.headSha,
			base_ref: pullRequest.baseRef,
		})
	} catch {
		console.warn(`webhook ${deps.connectionId}: could not remember pull request #${pullRequest.pullNumber}; a publication will not refresh it`)
	}
}

/** A closed pull request is forgotten, whatever the connection's check state, so no publication checks it again. */
async function forgetPullRequest(closed: PullRequestClosed, deps: WebhookDeps): Promise<Response> {
	const connection = await deps.repositories.githubConnections.getConnectionById(deps.connectionId)
	if (connection === null || connection.installationId !== closed.installationId) return new Response(null, { status: 204 })
	await deps.repositories.openPullRequests.close(deps.connectionId, normalizeRepoUrl(closed.repoUrl), closed.pullNumber)
	return new Response(null, { status: 204 })
}

/** A re-run of a check run the connection's own App created computes the head again; any other App's run is not ours. */
async function rerunAccessCheck(rerequest: CheckRunRerequest, deps: WebhookDeps): Promise<Response> {
	const connection = await deps.repositories.githubConnections.getConnectionById(deps.connectionId)
	if (connection === null || connection.appId !== rerequest.appId) return new Response(null, { status: 204 })
	return enqueueAccessChecks(rerequest, deps, true)
}

/**
 * The owner accepted the App's new permissions: the check state is recomputed from what the signed delivery says the
 * installation holds now, so a connection `awaiting_acceptance` turns `on` without a reconcile.
 */
async function recordAcceptance(acceptance: InstallationAcceptance, deps: WebhookDeps): Promise<Response> {
	const connections = deps.repositories.githubConnections
	const connection = await connections.getConnectionById(deps.connectionId)
	if (connection === null || connection.installationId !== acceptance.installationId) return new Response(null, { status: 204 })
	await connections.recordAcceptedCheckRuns(
		connection.connectionId,
		connection,
		checkRunsState(connection, { status: 'installed', checksWrite: acceptance.checksWrite, events: acceptance.events }),
	)
	return new Response(null, { status: 204 })
}

/**
 * The App was uninstalled, suspended or unsuspended: Settings → Source shows the connection's repair from the recorded
 * state instead of letting its deploys fail later at GitHub. A delivery for another installation changes nothing.
 */
async function recordInstallationState(change: InstallationStateChange, deps: WebhookDeps): Promise<Response> {
	await deps.repositories.githubConnections.recordInstallationState(deps.connectionId, change.installationId, change.state)
	return new Response(null, { status: 204 })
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
	return repositories.registry.getAppsByRepoUrlAndSourceConnection(repoUrl, connectionId, installationId)
}
