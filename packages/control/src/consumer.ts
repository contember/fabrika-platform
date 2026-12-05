// The control CONSUMER's body — what happens to one queued message, shared by both entrypoints.
//
// The two runtimes disagree about the shape of a consumer, not about the work. On Workers the platform
// delivers a batch to an exported `queue()` handler and owns retries, batching and the ack protocol; in
// a process fabrika owns the loop, the visibility timeout and the retry policy (see the header of
// `@fabrika/platform-node`'s `job-queue-postgres.ts` for why the port models only `send()`). What is
// identical is everything below.
//
// ONE QUEUE CARRIES THREE KINDS OF WORK. A deploy job points at a run; a namespace job points at a
// deployment namespace whose provider mutation takes minutes and therefore cannot run inside the
// request that asked for it (backlog 74); a pull request access job reads a pull request head and posts
// its access check. A payload WITHOUT `kind` is a deploy job, which is what keeps messages enqueued
// before namespace jobs existed working across the upgrade.
//
// THE CONTRACT WITH THE CALLER, and both callers keep it:
//   * a NORMAL return means the message is handled — ACK it. That includes `failed`: `executeDeploy`
//     records an assembly/relay failure as a `failed` run and `runNamespaceJob` records a provider
//     refusal as a `failed` namespace, neither of which throws, because retrying an unrecoverable error
//     just burns the retry budget and re-fails.
//   * a `deferred` return is also handled and also acked — the re-enqueue already happened HERE (see
//     below), so a caller that retried instead would double-schedule the work. A pull request check defers
//     when its connection's check slot is taken (`CHECK_SLOT_COOLDOWN_MS`).
//   * a `restarted` deploy is acked too: its run is pending again, and HERE queues it with its restart count.
//   * a THROW means something unexpected happened before/around the lifecycle — retry it.

import type { ControlProvider } from '@fabrika/provider-contract'
import { z } from 'zod'
import { type NamespaceJobDeps, type NamespaceJobResult, runNamespaceJob } from './api/namespaces'
import { CHECK_MAX_DEFERRALS, CHECK_SLOT_WAIT_S, type PullRequestCheckResult, runPullRequestAccessJob } from './approval/pull-request-check'
import type { Env } from './env'
import { vaultChecks } from './github/connections/checks'
import { controlPublicOrigin } from './iam'
import {
	type ControlJobMessage,
	type DeployJobMessage,
	executeDeploy,
	MAX_RUN_RESTARTS,
	type NamespaceJobMessage,
	type PullRequestAccessJobMessage,
} from './run-lifecycle'
import { buildRunDeps, DEPLOY_LOCK_REQUEUE_DELAY_S, installationBrandDeps, locks, proxySecretDeps, repositories } from './services'

/** The lifecycle's terminal answer for one message — what the caller logs, and nothing it must act on. */
export type DeployJobResult = Awaited<ReturnType<typeof executeDeploy>>

/** The same answer for either kind of message, tagged so a caller can log it without re-deriving which. */
export type ControlJobResult =
	| ({ kind: 'deploy' } & DeployJobResult)
	| ({ kind: 'namespace' } & NamespaceJobResult)
	| ({ kind: 'pull_request_access'; readonly appId: string; readonly pullNumber: number } & PullRequestCheckResult)

/** Namespace jobs take the same generic lease deploys do, keyed by namespace instead of by app-env. */
export function namespaceJobDeps(env: Env, provider: ControlProvider): NamespaceJobDeps {
	return { repositories: repositories(env), provider, lock: locks(env), ...proxySecretDeps(env), ...installationBrandDeps(env) }
}

/**
 * Execute one queued message end to end, whichever kind it is.
 *
 * The re-enqueue on `deferred` lives here rather than in either caller because it is the same decision
 * on both platforms and for both kinds: someone else holds the lease, so the work stays where it is and
 * is re-delivered as a FRESH message after a short delay. Fresh, not a retry: lock contention is normal
 * and must not spend the retry budget reserved for genuine errors.
 */
export async function runControlJob(env: Env, provider: ControlProvider, message: ControlJobMessage): Promise<ControlJobResult> {
	if (message.kind === 'namespace') {
		const result = await runNamespaceJob(namespaceJobDeps(env, provider), message)
		if (result.status === 'deferred') {
			await env.DEPLOY_QUEUE.send(message, { delaySeconds: DEPLOY_LOCK_REQUEUE_DELAY_S })
		}
		return { kind: 'namespace', ...result }
	}
	if (message.kind === 'pull_request_access') {
		const result = await runPullRequestJob(env, provider, message)
		// The connection's check slot is taken: the check waits at the queue's tail, behind the deploys.
		if (result.status === 'deferred') {
			await env.DEPLOY_QUEUE.send({ ...message, deferrals: (message.deferrals ?? 0) + 1 }, { delaySeconds: CHECK_SLOT_WAIT_S })
		}
		return { kind: 'pull_request_access', appId: message.appId, pullNumber: message.pullNumber, ...result }
	}
	return { kind: 'deploy', ...(await runDeployJob(env, provider, message)) }
}

/** Without a commit source there is nothing to read the head with; the check is skipped, as on a connection that is off. */
async function runPullRequestJob(env: Env, provider: ControlProvider, message: PullRequestAccessJobMessage): Promise<PullRequestCheckResult> {
	if (env.COMMITS === undefined) return { status: 'skipped', posted: 0 }
	const consoleOrigin = controlPublicOrigin(env)
	return await runPullRequestAccessJob({
		repositories: repositories(env),
		provider,
		commits: env.COMMITS,
		openChecks: vaultChecks(env),
		slots: locks(env),
		...(consoleOrigin === undefined ? {} : { consoleOrigin }),
	}, message)
}

/** One line an operator can read, identical on both entrypoints. */
export function controlJobLogLine(result: ControlJobResult): string {
	if (result.kind === 'namespace') return `namespace ${result.namespaceId}: ${result.status}`
	if (result.kind === 'pull_request_access') return `access check ${result.appId} #${result.pullNumber}: ${result.status}, ${result.posted} posted`
	return `deploy run ${result.runId}: ${result.status}`
}

/** Execute one queued DEPLOY message end to end. */
export async function runDeployJob(
	env: Env,
	provider: ControlProvider,
	message: DeployJobMessage,
): Promise<DeployJobResult> {
	const deps = await buildRunDeps(env, provider)
	const result = await executeDeploy(deps, message)
	if (result.status === 'deferred') {
		const next = result.waitingOn === undefined ? message : { ...message, waitingOn: result.waitingOn }
		await env.DEPLOY_QUEUE.send(next, { delaySeconds: result.delaySeconds ?? DEPLOY_LOCK_REQUEUE_DELAY_S })
	}
	// The run is pending again; a failed send throws, and the redelivery of this message runs the pending run. That
	// redelivery carries the old count, so the count can lag, but the queue's retry limit still bounds the restarts.
	if (result.status === 'restarted') await env.DEPLOY_QUEUE.send({ ...message, restarts: result.restarts })
	return result
}

/**
 * Narrow a queue payload back to a `ControlJobMessage`. Needed only off Cloudflare, where the message
 * comes back as JSON text from a table rather than as a typed batch — decoding at that boundary is what
 * keeps a row this consumer cannot understand from reaching the lifecycle as a half-typed object.
 *
 * A payload with no `kind` is a deploy job. That is the compatibility path, not a default: it is what
 * every message already in flight looks like when namespace jobs are deployed.
 */
export function decodeControlJobMessage(payload: unknown): ControlJobMessage {
	if (typeof payload !== 'object' || payload === null) {
		throw new Error('control job payload is not an object')
	}
	const kind: unknown = Reflect.get(payload, 'kind')
	if (kind === undefined) {
		return decodeDeployJobMessage(payload)
	}
	if (kind === 'pull_request_access') {
		const parsed = pullRequestAccessJobSchema.safeParse(payload)
		if (!parsed.success) throw new Error('pull request access job payload is invalid')
		return parsed.data
	}
	if (kind !== 'namespace') {
		throw new Error('control job payload has an unknown kind')
	}
	return decodeNamespaceJobMessage(payload)
}

/** Narrow a queue payload back to a `DeployJobMessage`. */
export function decodeDeployJobMessage(payload: unknown): DeployJobMessage {
	if (typeof payload !== 'object' || payload === null) {
		throw new Error('deploy job payload is not an object')
	}
	const parsed = deployJobSchema.safeParse(payload)
	if (!parsed.success) {
		throw new Error('deploy job payload has no runId')
	}
	return parsed.data
}

const deployJobSchema = z.object({
	runId: z.string().min(1),
	dryRun: z.unknown(),
	waitingOn: z.unknown(),
	restarts: z.unknown(),
}).transform(({ runId, dryRun, waitingOn, restarts }): DeployJobMessage => {
	// Only a log line reads it, so a malformed one is dropped rather than losing the run's delivery.
	const operation = z.string().uuid().safeParse(waitingOn)
	// A malformed count restarts nothing more, rather than losing the run's delivery.
	const restarted = restarts === undefined ? undefined : z.number().int().positive().max(MAX_RUN_RESTARTS).catch(MAX_RUN_RESTARTS).parse(restarts)
	return {
		runId,
		...(dryRun === true ? { dryRun: true } : {}),
		...(operation.success ? { waitingOn: operation.data } : {}),
		...(restarted === undefined ? {} : { restarts: restarted }),
	}
})

const namespaceJobSchema = z.object({
	namespaceId: z.string().min(1),
	mutation: z.enum(['provision', 'reconcile']),
}).transform((value): NamespaceJobMessage => ({ kind: 'namespace', ...value }))

const pullRequestAccessJobSchema = z.object({
	kind: z.literal('pull_request_access'),
	connectionId: z.string().min(1),
	installationId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
	appId: z.string().min(1),
	pullNumber: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
	headSha: z.string().regex(/^[0-9a-f]{40}$/),
	baseRef: z.string().min(1).max(255),
	rerequested: z.literal(true).optional(),
	deferrals: z.number().int().positive().max(CHECK_MAX_DEFERRALS).optional(),
}).strict()

function decodeNamespaceJobMessage(payload: object): NamespaceJobMessage {
	const parsed = namespaceJobSchema.safeParse(payload)
	if (!parsed.success) {
		throw new Error(
			parsed.error.issues.some(issue => issue.path[0] === 'namespaceId')
				? 'namespace job payload has no namespaceId'
				: 'namespace job payload has no mutation',
		)
	}
	return parsed.data
}
