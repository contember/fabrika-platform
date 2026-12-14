// The backstop of the push webhook (webhook.ts): GitHub does not redeliver a lost push, and a repository off the App's
// installation gets none. A branch head no run names, seen at two passes in a row, gets the `poll` run poll.ts starts;
// the second sighting lets a delivery that arrives within one cron interval land first.

import { type JobQueue, uuidv7 } from '@fabrika/platform'
import type { AppRow, ControlRepositories } from '../../db'
import { isWorkspaceRef } from '../../ref-match'
import type { DeployJobMessage } from '../../run-lifecycle'
import type { CommitSource } from '../source/commit-files'
import { SourceFailure } from '../source/failure'
import { parseGitHubRepo } from './push-event'

/** One branch read, the installation token's mint included. A stuck GitHub delays the pass by this per environment. */
const HEAD_CHECK_TIMEOUT_MS = 15_000

export interface HeadCheckDeps {
	repositories: ControlRepositories
	/** Reads the branch head through the app's bound connection. */
	commits: Pick<CommitSource, 'branchHead'>
	queue: JobQueue<DeployJobMessage>
	/** Unix seconds. */
	now: () => number
}

/** Counts only, for the maintenance log line and the tests. */
export interface HeadCheckSummary {
	/** Environments whose branch head was read, or whose read failed. */
	checked: number
	/** Heads a run already names, or of an environment that never ran: nothing to do. */
	unchanged: number
	/** Heads no run named at two passes in a row: a `poll` run was created and queued. */
	triggered: number
	/** Heads seen for the first time, or while a run of the environment is still pending or running: decided next pass. */
	waiting: number
	/** Repositories the bound installation does not include, or whose connection is gone: warned. */
	outsideInstallation: number
	/** Any other failed read, recorded as the state's `last_error`, or a failed database or queue write. */
	errored: number
	/** Trigger refs that are not one exact branch (a tag, a glob, a workspace branch): not checked. */
	skipped: number
}

export const NO_HEAD_CHECK: HeadCheckSummary = { checked: 0, unchanged: 0, triggered: 0, waiting: 0, outsideInstallation: 0, errored: 0, skipped: 0 }

/** The branch of an exact `refs/heads/<branch>` trigger ref; null for a tag, a glob or anything else. */
export function exactBranch(triggerRef: string): string | null {
	if (!triggerRef.startsWith('refs/heads/') || triggerRef.includes('*')) return null
	const branch = triggerRef.slice('refs/heads/'.length)
	return branch === '' ? null : branch
}

/**
 * Check every App-installed (app, env) with an exact branch trigger once. An environment with no run yet is never
 * deployed by this check: it has no deployed commit to compare with, and its first deploy is a person's or a push's.
 */
export async function checkInstalledHeads(deps: HeadCheckDeps): Promise<HeadCheckSummary> {
	const summary: HeadCheckSummary = { ...NO_HEAD_CHECK }
	const installed = await deps.repositories.polling.getInstalledTriggerEnvs()
	for (const { app, appEnv } of installed) {
		const triggerRef = appEnv.trigger_ref
		const branch = triggerRef === null || isWorkspaceRef(triggerRef) ? null : exactBranch(triggerRef)
		if (triggerRef === null || branch === null || app.github_connection_id === null || app.github_installation_id === null) {
			summary.skipped++
			continue
		}
		summary.checked++
		const target: CheckedEnvironment = {
			app,
			env: appEnv.env,
			triggerRef,
			branch,
			connectionId: app.github_connection_id,
			installationId: app.github_installation_id,
		}
		try {
			summary[await checkEnvironment(deps, target)]++
		} catch (error) {
			// One environment's database or queue failure never stops the rest of the pass, as in poll.ts.
			summary.errored++
			const message = error instanceof Error ? error.message.slice(0, 200) : 'push check failed'
			console.error(`push check: ${app.id}/${appEnv.env}: ${message}`)
		}
	}
	return summary
}

interface CheckedEnvironment {
	readonly app: AppRow
	readonly env: string
	readonly triggerRef: string
	readonly branch: string
	readonly connectionId: string
	readonly installationId: number
}

type HeadCheckOutcome = 'unchanged' | 'triggered' | 'waiting' | 'outsideInstallation' | 'errored'

async function checkEnvironment(deps: HeadCheckDeps, target: CheckedEnvironment): Promise<HeadCheckOutcome> {
	const { app, env } = target
	const prior = await deps.repositories.polling.getRepoPollState(app.id, env)
	const record = async (lastSeenSha: string | null, lastError: string | null): Promise<void> => {
		await deps.repositories.polling.upsertRepoPollState({ appId: app.id, env, etag: null, lastSeenSha, lastPolledAt: deps.now(), lastError })
	}

	let head: string
	try {
		head = (await deps.commits.branchHead({
			repoUrl: app.repo_url,
			branch: target.branch,
			sourceBinding: { connectionId: target.connectionId, installationId: target.installationId },
			signal: AbortSignal.timeout(HEAD_CHECK_TIMEOUT_MS),
		})).toLowerCase()
	} catch (error) {
		// A SourceFailure's message names its stage and class, or the repository and the remedy; never a token or a URL.
		const failure = error instanceof SourceFailure ? error : null
		if (failure?.code === 'installation_not_found') {
			const repository = parseGitHubRepo(app.repo_url)
			const name = repository === null ? app.repo_url : `${repository.owner}/${repository.repo}`
			console.warn(
				`push check: ${app.id}/${env}: GitHub connection ${target.connectionId} (installation ${target.installationId}) `
					+ `cannot read ${name}, so no push to it reaches fabrika: ${failure.message}`,
			)
			await record(prior?.last_seen_sha ?? null, 'repository outside the GitHub App installation')
			return 'outsideInstallation'
		}
		await record(prior?.last_seen_sha ?? null, failure === null ? 'branch head read failed' : failure.message.slice(0, 200))
		return 'errored'
	}

	const runs = await deps.repositories.polling.headRunState({ appId: app.id, env, commitSha: head })
	if (!runs.anyRun || runs.atCommit) {
		await record(head, null)
		return 'unchanged'
	}
	if (runs.inFlight || prior?.last_seen_sha !== head) {
		await record(head, null)
		return 'waiting'
	}
	console.warn(`push check: ${app.id}/${env}: ${target.triggerRef} is at ${head}, which no run names and no webhook delivered; deploying it`)
	const run = await deps.repositories.runs.createAutomaticRun({
		id: uuidv7(),
		appId: app.id,
		env,
		ref: target.triggerRef,
		commitSha: head,
		trigger: 'poll',
		actor: 'poll',
	})
	// Null: an overlapping pass, or a webhook that landed since the read, already holds the head.
	if (run !== null) await deps.queue.send({ runId: run.id })
	await record(head, null)
	return run === null ? 'unchanged' : 'triggered'
}
