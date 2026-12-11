// The push check of App-installed repositories — the backstop of the push webhook (src/github/triggers/webhook.ts).
//
// A private app deploys only when GitHub delivers its push. A failed delivery, or a repository left off the App's
// installation, deploys nothing and tells no one. On every maintenance pass this reads the head of each subscribed
// branch through the app's own connection and compares it with the environment's runs: a head no run names, seen at
// two passes in a row, is a push whose webhook was lost, and it gets the same `poll` run a public repository's feed
// starts (poll.ts). The second sighting leaves a delivery still in flight its pass. A repository the installation does
// not include is a warning every pass.

import { type JobQueue, uuidv7 } from '@fabrika/platform'
import type { ControlRepositories } from '../../db'
import { isWorkspaceRef } from '../../ref-match'
import type { DeployJobMessage } from '../../run-lifecycle'
import type { CommitSource } from '../source/commit-files'
import { SourceFailure } from '../source/failure'
import { parseGitHubRepo } from './push-event'

/** One branch read, the installation token's mint included. A stuck GitHub delays the pass by this per environment. */
export const HEAD_CHECK_TIMEOUT_MS = 15_000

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
	/** Heads no run named at two passes in a row: a `poll` run was created and queued. */
	triggered: number
	/** Heads seen for the first time, or while a run of the environment is still pending or running: decided next pass. */
	waiting: number
	/** Repositories the bound installation does not include, or whose connection is gone: warned. */
	outsideInstallation: number
	/** Any other failed read, recorded as the state's `last_error`. */
	errored: number
	/** Trigger refs that are not one exact branch (a tag, a glob, a workspace branch): not checked. */
	skipped: number
}

export const NO_HEAD_CHECK: HeadCheckSummary = { checked: 0, triggered: 0, waiting: 0, outsideInstallation: 0, errored: 0, skipped: 0 }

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
		const prior = await deps.repositories.polling.getRepoPollState(app.id, appEnv.env)
		const record = async (lastSeenSha: string | null, lastError: string | null): Promise<void> => {
			await deps.repositories.polling.upsertRepoPollState({
				appId: app.id,
				env: appEnv.env,
				etag: null,
				lastSeenSha,
				lastPolledAt: deps.now(),
				lastError,
			})
		}

		let head: string
		try {
			head = (await deps.commits.branchHead({
				repoUrl: app.repo_url,
				branch,
				sourceBinding: { connectionId: app.github_connection_id, installationId: app.github_installation_id },
				signal: AbortSignal.timeout(HEAD_CHECK_TIMEOUT_MS),
			})).toLowerCase()
		} catch (error) {
			// A SourceFailure's message names its stage and class, or the repository and the remedy; never a token or a URL.
			const failure = error instanceof SourceFailure ? error : null
			if (failure?.code === 'installation_not_found') {
				const repository = parseGitHubRepo(app.repo_url)
				const name = repository === null ? app.repo_url : `${repository.owner}/${repository.repo}`
				console.warn(
					`push check: ${app.id}/${appEnv.env}: GitHub connection ${app.github_connection_id} (installation ${app.github_installation_id}) `
						+ `cannot read ${name}, so no push to it reaches fabrika: ${failure.message}`,
				)
				summary.outsideInstallation++
				await record(prior?.last_seen_sha ?? null, 'repository outside the GitHub App installation')
				continue
			}
			summary.errored++
			await record(prior?.last_seen_sha ?? null, failure === null ? 'branch head read failed' : failure.message.slice(0, 200))
			continue
		}

		const runs = await deps.repositories.polling.headRunState({ appId: app.id, env: appEnv.env, commitSha: head })
		if (!runs.anyRun || runs.atCommit) {
			await record(head, null)
			continue
		}
		if (runs.inFlight || prior?.last_seen_sha !== head) {
			await record(head, null)
			summary.waiting++
			continue
		}
		console.warn(
			`push check: ${app.id}/${appEnv.env}: ${triggerRef} is at ${head}, which no run names and no webhook delivered; deploying it`,
		)
		const run = await deps.repositories.runs.createRun({
			id: uuidv7(),
			appId: app.id,
			env: appEnv.env,
			ref: triggerRef,
			commitSha: head,
			trigger: 'poll',
			actor: 'poll',
		})
		await deps.queue.send({ runId: run.id })
		await record(head, null)
		summary.triggered++
	}
	return summary
}
