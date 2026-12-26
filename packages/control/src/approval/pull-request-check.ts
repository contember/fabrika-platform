// The access check of a pull request head (the spec `docs/specs/access-diff-as-a-github-check.md`): the head read as a
// deploy reads its commit, classified against each compared environment's published snapshot, and posted as one GitHub
// check run per environment. It writes nothing to `runs` or `app_envs`; information only, never the gate (ADR-0022).

import { gate, type PullRequestAccessResultDto } from '@fabrika/control-contract'
import type { GitHubCheckRunInput, GitHubChecksClient } from '@fabrika/github-app'
import { type DeployLocks, type JobQueue, uuidv7 } from '@fabrika/platform'
import type { ControlProvider } from '@fabrika/provider-contract'
import type { AppEnvRow, AppRow, ControlRepositories } from '../db'
import type { PullRequestAccessCheckRow } from '../db/pull-request-checks'
import type { OpenChecks } from '../github/connections/checks'
import type { CommitFiles, CommitSource } from '../github/source/commit-files'
import { SourceFailure } from '../github/source/failure'
import { normalizeRepoUrl, parseGitHubRepo } from '../github/triggers/push-event'
import { refMatches } from '../ref-match'
import type { PullRequestAccessJobMessage } from '../run-lifecycle'
import { appEnvPolicy } from './categories'
import { type CheckRunEnvironment, type CheckRunResult, renderAccessCheck } from './check-run'
import { classifyAccess } from './diff'
import { runningSnapshot, storageChangeRefusal } from './publish'
import { AppliedMigrationsChanged, ContractMissing, readAccessSnapshot, snapshotReads, SnapshotRefused } from './read'
import { FrameworkReleaseRefused } from './readers'
import { type ActiveSnapshot, approvedSnapshot, snapshotDigest } from './snapshot'

export interface PullRequestCheckDeps {
	readonly repositories: ControlRepositories
	readonly provider: Pick<ControlProvider, 'applicationRoot' | 'applicationDialect' | 'source'>
	readonly commits: CommitSource
	readonly openChecks: OpenChecks
	/** The console's public origin: each check links to its environment's access page there. */
	readonly consoleOrigin?: string
	/** The connection's check slots, leases in the deploy lock table: a check reads its head only while holding one. */
	readonly slots: DeployLocks
	readonly log?: (line: string) => void
}

export interface PullRequestCheckResult {
	/**
	 * `not_accepted`: GitHub refused the Checks token, and the connection now reads `awaiting_acceptance`.
	 * `deferred`: the connection's check slot is taken; the caller queues the job again.
	 * `dropped`: the slot was taken and the job has already been deferred `CHECK_MAX_DEFERRALS` times.
	 */
	readonly status: 'checked' | 'skipped' | 'not_accepted' | 'deferred' | 'dropped'
	readonly posted: number
}

/**
 * One access check of a GitHub connection reads its head at a time: it holds the connection's slot, which stays taken
 * for `CHECK_SLOT_COOLDOWN_MS` after the check ends, however long the check took. So a consumer that runs one job at a
 * time (the Bun process) defers the rest of a burst to the queue's tail, behind the deploys queued meanwhile, and a
 * deploy waits for at most one check per connection. The cool-down outlasts a retry's delay (at most 8 s on Bun,
 * the queue's 30 s `retry_delay` on Cloudflare), so a check that threw is retried in its own slot, not deferred.
 */
export const CHECK_SLOT_COOLDOWN_MS = 45_000
/** Frees the slot of a check whose process died mid-run; well past the read and post deadlines. */
const CHECK_SLOT_TTL_MS = 10 * 60_000
/** A deferred check is queued again after this long. */
export const CHECK_SLOT_WAIT_S = 30
/**
 * A check deferred this many times, a day of waiting, is dropped: the backstop against a check that never gets the slot.
 * The job decoder refuses a larger count, so lowering it drops the checks queued above the new value.
 */
export const CHECK_MAX_DEFERRALS = 2880

export const checkSlotKey = (connectionId: string): string => `pull-request-check:${connectionId}`

const READ_TIMEOUT_MS = 60_000
/** Each GitHub call (the token, each post) has its own deadline, so a slow read never leaves a post without time. */
const GITHUB_TIMEOUT_MS = 15_000

/** Compare one app's environments with the head and post a check run for each that has none for its baseline yet. */
export async function runPullRequestAccessJob(deps: PullRequestCheckDeps, message: PullRequestAccessJobMessage): Promise<PullRequestCheckResult> {
	const log = deps.log ?? ((line: string) => console.info(line))
	const skipped: PullRequestCheckResult = { status: 'skipped', posted: 0 }
	const connection = await deps.repositories.githubConnections.getConnectionByBinding(message.connectionId, message.installationId)
	if (connection === null || connection.checkRuns === 'off') return skipped
	// The app may have been rebound or deleted since the delivery; it is checked only under the connection that sent it.
	const app = await deps.repositories.registry.getApp(message.appId)
	if (app === null || app.github_connection_id !== message.connectionId || app.github_installation_id !== message.installationId) return skipped
	const repository = parseGitHubRepo(app.repo_url)
	if (repository === null) return skipped

	const pending: Pending[] = []
	for (const appEnv of comparedEnvironments(await deps.repositories.registry.listAppEnvs(app.id), message.baseRef)) {
		const active = approvedSnapshot(appEnv)
		const baselineDigest = snapshotDigest(active.snapshot)
		const rows = await deps.repositories.pullRequestAccessChecks.listForHead(app.id, appEnv.env, message.headSha)
		const checks = deps.repositories.pullRequestAccessChecks
		const held = rows.find((row) => row.baseline_digest === baselineDigest && checks.holds(row))
		// A re-run computes a posted check again and replaces its run; a claim still in flight is left to its job. So does a
		// check another post replaced since, as when the environment returns to an earlier baseline: GitHub shows the other.
		const replaced = held !== undefined && held.shown_until !== null
		const rerun = (message.rerequested === true || replaced) && held !== undefined && held.check_run_id !== null ? held : null
		if (held !== undefined && rerun === null) continue
		// The run GitHub shows now: the newest posted, which a re-post of a replaced check updates rather than adding a second.
		const previous = rows.find((row) => row.check_run_id !== null)?.check_run_id ?? null
		pending.push({ appEnv, active, baselineDigest, previous: previous === null ? null : Number(previous), rerun })
	}
	if (pending.length === 0) return skipped

	const slot = await takeCheckSlot(deps.slots, message)
	if (slot === null) {
		const deferrals = message.deferrals ?? 0
		if (deferrals >= CHECK_MAX_DEFERRALS) {
			log(`access check ${app.id} #${message.pullNumber}: dropped after ${deferrals} deferrals; the next delivery checks the head`)
			return { status: 'dropped', posted: 0 }
		}
		log(`access check ${app.id} #${message.pullNumber}: deferred, the connection's check slot is taken`)
		return { status: 'deferred', posted: 0 }
	}
	try {
		return await checkPending(deps, message, { app, repository, checksOn: connection.checkRuns === 'on', pending }, log)
	} finally {
		await slot.free(log)
	}
}

/** The posting half of a check, run inside its connection's slot. */
async function checkPending(
	deps: PullRequestCheckDeps,
	message: PullRequestAccessJobMessage,
	target: {
		readonly app: AppRow
		readonly repository: { readonly owner: string; readonly repo: string }
		readonly checksOn: boolean
		readonly pending: readonly Pending[]
	},
	log: (line: string) => void,
): Promise<PullRequestCheckResult> {
	const { app, repository, pending } = target
	const access = await deps.openChecks({
		connectionId: message.connectionId,
		installationId: message.installationId,
		repository: { owner: repository.owner, name: repository.repo },
		signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
	})
	if (access.kind === 'not_accepted') {
		await deps.repositories.githubConnections.setCheckRuns(message.connectionId, 'awaiting_acceptance')
		log(`access check ${app.id} #${message.pullNumber}: Checks not accepted by the installation`)
		return { status: 'not_accepted', posted: 0 }
	}
	if (!target.checksOn) await deps.repositories.githubConnections.setCheckRuns(message.connectionId, 'on')

	const head = await openHead(deps, app, message.headSha, AbortSignal.timeout(READ_TIMEOUT_MS))
	let posted = 0
	let contended = false
	for (const entry of pending) {
		const result = head.kind === 'open' ? await classifyHead(deps, head, app.id, entry) : head
		const environment = await checkEnvironment(deps, entry, message.baseRef)
		const output = renderAccessCheck(environment, result)
		const input: GitHubCheckRunInput = {
			...output,
			headSha: message.headSha,
			...(deps.consoleOrigin === undefined ? {} : { detailsUrl: detailsUrl(deps.consoleOrigin, app.id, entry.appEnv.env, message.headSha, result) }),
		}
		const logged = `access check ${app.id}/${entry.appEnv.env} #${message.pullNumber}`
		const lease = await takePostLease(deps.slots, app, entry.appEnv.env, message.headSha)
		if (lease === null) {
			log(`${logged}: deferred, another check of this head posts on it now`)
			contended = true
			continue
		}
		try {
			if (await postEntry(deps, access.client, message, { app, entry, result, environment, input, logged, lease }, log)) posted++
		} finally {
			await lease.release(log)
		}
	}
	if (!contended) return { status: 'checked', posted }
	const deferrals = message.deferrals ?? 0
	if (deferrals >= CHECK_MAX_DEFERRALS) {
		log(`access check ${app.id} #${message.pullNumber}: dropped after ${deferrals} deferrals; the next delivery checks the head`)
		return { status: 'dropped', posted }
	}
	return { status: 'deferred', posted }
}

/** Longer than one post and its record take, so a check whose process died frees the head's post at this TTL. */
const POST_LEASE_TTL_MS = 2 * 60_000

/** The post lease's key: per check run name on a head, so every application of the repository with the environment shares it. */
export const checkPostKey = (app: Pick<AppRow, 'repo_url'>, env: string, headSha: string): string =>
	`pull-request-check-post:${normalizeRepoUrl(app.repo_url).toLowerCase()}:${env}:${headSha}`

interface PostLease {
	/** Whether the lease is still this job's, extended for the record that follows; a post that outran it records nothing as shown. */
	held(): Promise<boolean>
	release(log: (line: string) => void): Promise<void>
}

/**
 * The post of one head's check run name, held by one job at a time: what the check run shows and what the rows record it
 * showed (`replaceShown` before the post, `shown_from` after it) must come from the same writer.
 */
async function takePostLease(locks: DeployLocks, app: AppRow, env: string, headSha: string): Promise<PostLease | null> {
	const key = checkPostKey(app, env, headSha)
	const holder = uuidv7()
	if (!(await locks.acquire(key, holder, POST_LEASE_TTL_MS))) return null
	return {
		held: () => locks.renew(key, holder, POST_LEASE_TTL_MS),
		release: async (log) => {
			try {
				await locks.release(key, holder)
			} catch {
				// Never thrown over the post's own outcome; the lease then frees at its TTL.
				log(`access check post lease of ${env}: not released`)
			}
		},
	}
}

/**
 * The other applications of the repository with an environment of this name: their check runs carry this one's name
 * (`checkRunName`), and GitHub shows one run per name on a head, so none of them can tell which one a reviewer saw.
 */
export async function otherAppsWithEnv(repositories: Pick<ControlRepositories, 'registry'>, app: AppRow, env: string): Promise<string[]> {
	const repository = normalizeRepoUrl(app.repo_url).toLowerCase()
	const others: string[] = []
	for (const other of await repositories.registry.listApps()) {
		if (other.id === app.id || normalizeRepoUrl(other.repo_url).toLowerCase() !== repository) continue
		if ((await repositories.registry.listAppEnvs(other.id)).some((appEnv) => appEnv.env === env)) others.push(other.id)
	}
	return others
}

/**
 * Post one environment's check, under its post lease; whether it posted. Every post first marks what the head's check run
 * showed as replaced, for every application whose check carries the same name, and records its own row as shown only
 * when no other application shares the name.
 */
async function postEntry(
	deps: PullRequestCheckDeps,
	client: GitHubChecksClient,
	message: PullRequestAccessJobMessage,
	c: {
		readonly app: AppRow
		readonly entry: Pending
		readonly result: CheckRunResult
		readonly environment: CheckRunEnvironment
		readonly input: GitHubCheckRunInput
		readonly logged: string
		readonly lease: PostLease
	},
	log: (line: string) => void,
): Promise<boolean> {
	const { app, entry, result, environment, input, logged, lease } = c
	const checks = deps.repositories.pullRequestAccessChecks
	const sharing = await otherAppsWithEnv(deps.repositories, app, entry.appEnv.env)
	const shown = sharing.length === 0
	const replaceShown = () => checks.replaceShown([app.id, ...sharing], entry.appEnv.env, message.headSha)
	if (result.kind === 'unreadable') {
		// A re-run keeps the check it has; a later re-run or push reads the head again.
		if (entry.rerun !== null) {
			log(`${logged}: kept (${outcomeCode(result)})`)
			return false
		}
		log(`${logged}: ${input.conclusion} (${outcomeCode(result)})`)
		// Posted without a row, so the next delivery of the same head reads it again.
		await replaceShown()
		await postCheck(client, entry.previous, input)
		return true
	}
	log(`${logged}: ${input.conclusion} (${outcomeCode(result)})`)
	const computed = {
		candidate_digest: result.kind === 'classified' ? result.candidateDigest : null,
		outcome: result.kind === 'refused' ? 'refused' as const : result.outcome,
		result: JSON.stringify(storedResult(result, entry, environment)),
	}
	if (entry.rerun !== null) {
		const stored = await checks.storeResult(computed.result)
		await replaceShown()
		const checkRunId = await postCheck(client, entry.previous, input)
		await checks.recordRerun(entry.rerun.id, String(checkRunId), { ...computed, result_json: stored }, shown && await lease.held())
		return true
	}
	const id = uuidv7()
	const claimed = await checks.claim({
		id,
		app_id: app.id,
		env: entry.appEnv.env,
		head_sha: message.headSha,
		baseline_digest: entry.baselineDigest,
		pull_number: message.pullNumber,
		...computed,
	})
	if (!claimed) return false
	await replaceShown()
	let checkRunId: number
	try {
		checkRunId = await postCheck(client, entry.previous, input)
	} catch (error) {
		await checks.release(id)
		throw error
	}
	await checks.recordCheckRun(id, String(checkRunId), shown && await lease.held())
	return true
}

/** Take a free slot of the connection, or `null` when all are taken. */
/**
 * Take the connection's slot, or `null` while another check holds it. The holder is the check itself, so its retry after a
 * throw takes back the slot its failed attempt left cooling: a retry spends the queue's retry budget, never a deferral.
 * Two queued copies of one check (a redelivery, a double re-run) share the holder, so they may run side by side.
 */
async function takeCheckSlot(
	slots: DeployLocks,
	message: PullRequestAccessJobMessage,
): Promise<{ free(log: (line: string) => void): Promise<void> } | null> {
	const key = checkSlotKey(message.connectionId)
	const holder = `${message.appId}:${message.pullNumber}:${message.headSha}${message.rerequested === true ? ':rerun' : ''}`
	const taken = await slots.acquire(key, holder, CHECK_SLOT_TTL_MS) || await slots.renew(key, holder, CHECK_SLOT_TTL_MS)
	if (!taken) return null
	const connectionId = message.connectionId
	return {
		free: async (log) => {
			try {
				// A check that outran its TTL takes the slot again for the cool-down, unless another check holds it now.
				if (!(await slots.renew(key, holder, CHECK_SLOT_COOLDOWN_MS))) await slots.acquire(key, holder, CHECK_SLOT_COOLDOWN_MS)
			} catch {
				// Never thrown over the check's own outcome; the slot then frees at its TTL.
				log(`access check slot of ${connectionId}: cool-down not recorded`)
			}
		},
	}
}

interface Pending {
	readonly appEnv: AppEnvRow
	readonly active: ActiveSnapshot
	readonly baselineDigest: string
	/** The check run this head already has on the environment: posted against an older baseline, or the one re-run. */
	readonly previous: number | null
	/** The row of the posted check a person asked to re-run, at the same baseline; null for a first check. */
	readonly rerun: PullRequestAccessCheckRow | null
}

/** At most this many open pull requests are checked again after one publication, the most recently moved first. */
export const REFRESHED_PULL_REQUESTS = 20
/** How many of a repository's open pull requests one publication reads to find those. */
const OPEN_PULL_REQUEST_SCAN = 200

/**
 * After an environment publishes, the checks of open pull requests name the baseline it replaced: queue the check again
 * for those whose compared set holds the environment. Control knows a pull request only from its deliveries
 * (`open_pull_requests`), so one opened before it remembered them is refreshed after its next delivery.
 */
export async function queuePullRequestRefresh(
	deps: { readonly repositories: ControlRepositories; readonly queue: Pick<JobQueue<PullRequestAccessJobMessage>, 'send'> },
	appId: string,
	env: string,
): Promise<number> {
	const app = await deps.repositories.registry.getApp(appId)
	if (app === null || app.github_connection_id === null || app.github_installation_id === null) return 0
	const connectionId = app.github_connection_id
	const installationId = app.github_installation_id
	const connection = await deps.repositories.githubConnections.getConnectionByBinding(connectionId, installationId)
	if (connection === null || connection.checkRuns === 'off') return 0
	const envs = await deps.repositories.registry.listAppEnvs(app.id)
	const open = await deps.repositories.openPullRequests.newest(connectionId, normalizeRepoUrl(app.repo_url), OPEN_PULL_REQUEST_SCAN)
	const stale = open
		.filter((pull) => pull.installation_id === installationId && comparedEnvironments(envs, pull.base_ref).some((compared) => compared.env === env))
		.slice(0, REFRESHED_PULL_REQUESTS)
	for (const pull of stale) {
		await deps.queue.send({
			kind: 'pull_request_access',
			connectionId,
			installationId,
			appId: app.id,
			pullNumber: pull.pull_number,
			headSha: pull.head_sha,
			baseRef: pull.base_ref,
		})
	}
	return stale.length
}

/**
 * Every non-`dev` environment the merge deploys to (its trigger ref matches the base branch, the push rule), and every
 * protected one, which is compared with what it runs now. A `dev` environment runs unreviewed heads and is never protected.
 */
export function comparedEnvironments(envs: readonly AppEnvRow[], baseRef: string): AppEnvRow[] {
	const ref = `refs/heads/${baseRef}`
	return envs.filter((appEnv) =>
		appEnv.kind !== 'dev' && ((appEnv.trigger_ref !== null && refMatches(appEnv.trigger_ref, ref)) || appEnv.protected === 1)
	)
}

type Head = { readonly kind: 'open'; readonly commit: CommitFiles; readonly root: string } | Exclude<CheckRunResult, { kind: 'classified' }>

/** The head's files, opened once for every environment, at the root the deploy executes from (as `planCommitReader`). */
async function openHead(deps: PullRequestCheckDeps, app: AppRow, headSha: string, signal: AbortSignal): Promise<Head> {
	const root = deps.provider.applicationRoot === undefined ? '' : deps.provider.applicationRoot({
		repoUrl: app.repo_url,
		ref: headSha,
		...(app.worker_dir === null ? {} : { workerDir: app.worker_dir }),
		...(app.build_cmd === null ? {} : { buildCommand: app.build_cmd }),
		...(app.config_path === null ? {} : { configPath: app.config_path }),
	})
	if (root === null) return { kind: 'refused', reason: snapshotRefusal(new SnapshotRefused('root-invalid')) }
	const binding = deps.provider.source === undefined ? null : await deps.repositories.registry.getSourceBinding(app.id)
	try {
		const commit = await deps.commits.open({
			repoUrl: app.repo_url,
			commitSha: headSha,
			wanted: snapshotReads(root),
			...(binding === null ? {} : { sourceBinding: binding }),
			signal,
		})
		return { kind: 'open', commit, root }
	} catch (error) {
		if (error instanceof SourceFailure) return { kind: 'unreadable', code: error.code }
		throw error
	}
}

async function classifyHead(
	deps: PullRequestCheckDeps,
	head: Extract<Head, { kind: 'open' }>,
	appId: string,
	entry: Pending,
): Promise<CheckRunResult> {
	const { appEnv, active } = entry
	try {
		const running = await deps.repositories.runs.getLatestSucceededRunWithSnapshot({ appId: appEnv.app_id, env: appEnv.env })
		const applied = running === null ? [] : (await runningSnapshot(deps.repositories.runs, running))?.migrations ?? []
		const candidate = await readAccessSnapshot(head.commit, head.root, appId, {
			settled: active.snapshot.migrations,
			applied,
			dialect: deps.provider.applicationDialect ?? 'postgres',
		})
		// The deploy refuses it before it classifies anything, so the check does not show it as a change to approve.
		const storage = await storageChangeRefusal(candidate, active, appEnv, deps.repositories.runs)
		if (storage !== null) return { kind: 'refused', reason: storage }
		const classification = classifyAccess(active.snapshot, candidate)
		const waits = appEnv.protected === 1 && gate({ lines: classification.changes }, appEnvPolicy(appEnv)).kind !== 'pass'
		return { kind: 'classified', outcome: classification.outcome, changes: classification.changes, waits, candidateDigest: snapshotDigest(candidate) }
	} catch (error) {
		if (error instanceof SourceFailure) return { kind: 'unreadable', code: error.code }
		const reason = refusal(error)
		if (reason === null) throw error
		return { kind: 'refused', reason }
	}
}

/** A refusal in the words a deploy logs: codes, counts and fixed names, never the checkout's text (as `planCommitReader`). */
function refusal(error: unknown): string | null {
	if (error instanceof ContractMissing || error instanceof FrameworkReleaseRefused) return error.message
	if (error instanceof SnapshotRefused) return snapshotRefusal(error)
	if (error instanceof AppliedMigrationsChanged) return error.lines.join('; ')
	return null
}

function snapshotRefusal(error: SnapshotRefused): string {
	return `${error.message}; \`fabrika-check\` names the problems`
}

async function checkEnvironment(deps: PullRequestCheckDeps, entry: Pending, baseRef: string): Promise<CheckRunEnvironment> {
	const published = entry.active.runId === null ? null : await deps.repositories.runs.getRun(entry.active.runId)
	return {
		env: entry.appEnv.env,
		deployedByMerge: entry.appEnv.trigger_ref !== null && refMatches(entry.appEnv.trigger_ref, `refs/heads/${baseRef}`),
		protected: entry.appEnv.protected === 1,
		publishedAt: published === null ? null : published.started_at ?? published.created_at,
	}
}

/** Replace the head's earlier check run on the environment, or create one when there is none or GitHub lost it. */
async function postCheck(client: GitHubChecksClient, previous: number | null, input: GitHubCheckRunInput): Promise<number> {
	if (previous !== null) {
		const updated = await client.updateCheckRun(previous, { ...input, signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) })
		if (updated !== null) return updated.id
	}
	return (await client.createCheckRun({ ...input, signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) })).id
}

/**
 * The console page of the check (`pullRequestAccess.get`), which `deploy.read` at the coordinates opens. An unread head
 * keeps no result to show there, so its check links to the environment's access instead.
 */
function detailsUrl(origin: string, appId: string, env: string, headSha: string, result: CheckRunResult): string {
	const app = encodeURIComponent(appId)
	const environment = encodeURIComponent(env)
	if (result.kind === 'unreadable') return `${origin}/apps/${app}/access/${environment}`
	return `${origin}/access-checks/${app}/${environment}/${headSha}`
}

/** What the console page shows: the classification as the approval page reads it, or the refusal. */
function storedResult(
	result: Exclude<CheckRunResult, { kind: 'unreadable' }>,
	entry: Pending,
	environment: CheckRunEnvironment,
): PullRequestAccessResultDto {
	if (result.kind === 'refused') return { kind: 'refused', reason: result.reason }
	return {
		kind: 'classified',
		outcome: result.outcome,
		changes: [...result.changes],
		candidateDigest: result.candidateDigest,
		baselineRunId: entry.active.runId,
		protected: environment.protected,
		waits: result.waits,
		deployedByMerge: environment.deployedByMerge,
	}
}

function outcomeCode(result: CheckRunResult): string {
	if (result.kind === 'classified') return `${result.outcome}, ${result.changes.length} lines`
	return result.kind === 'refused' ? 'refused' : `unreadable: ${result.code}`
}
