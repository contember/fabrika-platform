import { uuidv7 } from '@fabrika/platform'
import type { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import type { GitHubSourceCredentials } from '../github/connections/credentials'
import { gitHubCommitSource } from '../github/source/commit-files'
import { SourceFailure } from '../github/source/failure'
import { GitHubMetadataClient } from '../github/source/metadata'
import { checkInstalledHeads, exactBranch, type HeadCheckDeps } from '../github/triggers/head-check'
import type { DeployJobMessage } from '../run-lifecycle'
import { createHarness } from './helpers/harness'
import { providerEnvironment } from './helpers/provider'

// The push check of App-installed repositories: a branch head no run names is a push whose webhook never arrived.

const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)
const NOW = 1_700_000_000
// Run ids are UUIDv7: the check orders runs by id. These are older than every run a test creates.
const RUN_A = uuidv7()
const ENV_RUNS = { prod: uuidv7(), stage: uuidv7() }
const BINDING = { githubConnectionId: 'conn-acme', githubInstallationId: 42 }

function makeQueue(): { sent: DeployJobMessage[]; send(message: DeployJobMessage): Promise<void> } {
	const sent: DeployJobMessage[] = []
	return {
		sent,
		send(message) {
			sent.push(message)
			return Promise.resolve()
		},
	}
}

/** GitHub's exact-ref endpoint for `acme/app`, whose branches point where `heads` says, behind a bound token. */
function githubHeads(heads: Map<string, string>): { metadata: GitHubMetadataClient; calls: Array<[string, string | null]> } {
	const calls: Array<[string, string | null]> = []
	const metadata = new GitHubMetadataClient({
		fetch: (input, init) => {
			const url = String(input)
			calls.push([url, new Headers(init?.headers).get('authorization')])
			const prefix = 'https://api.github.com/repos/acme/app/git/ref/heads/'
			const branch = url.startsWith(prefix) ? url.slice(prefix.length).split('/').map(decodeURIComponent).join('/') : ''
			const sha = heads.get(branch)
			if (sha === undefined) return Promise.resolve(new Response(null, { status: 404 }))
			return Promise.resolve(Response.json({ ref: `refs/heads/${branch}`, object: { type: 'commit', sha } }))
		},
	})
	return { metadata, calls }
}

const boundToken: GitHubSourceCredentials = {
	repositoryToken: () => Promise.resolve('ghs_bound'),
	ownerConnectionToken: () => Promise.reject(new Error('a bound read names its connection')),
}

/** A run's terminal status, written directly: the lifecycle's own writes need a lease this check never takes. */
function settle(sqlite: Database, id: string, status: 'succeeded' | 'failed'): void {
	sqlite.query('UPDATE runs SET status = ? WHERE id = ?').run(status, id)
}

/** The connection the app is bound to; the registry refuses a binding it does not hold. */
function insertConnection(sqlite: Database): void {
	sqlite.query(`INSERT INTO github_source_connections_keyed (
		connection_id, app_id, app_slug, app_html_url, app_owner, app_name, app_public,
		app_credential_ref, webhook_url, webhook_secret_ref, installation_id,
		installation_account_login, installation_selection, verified_repositories_json,
		requested_repositories_json, connected_by, connected_at, verified_at, version
	) VALUES ('conn-acme', '1001', 'acme-app', 'https://github.com/apps/acme-app', 'acme', 'acme-app', 0,
		'vault:conn-acme-credential', 'https://control.test/webhooks/github/conn-acme', 'vault:conn-acme-webhook', 42,
		'acme', 'all', '[]', '[]', 'test', 1, 1, 1)`).run()
}

async function privateApp(triggerRef = 'refs/heads/main') {
	const harness = createHarness()
	insertConnection(harness.sqlite)
	await harness.db.registry.createApp({ id: 'app', repoUrl: 'github.com/acme/app', ...BINDING })
	await harness.db.registry.upsertAppEnv(providerEnvironment('app', 'prod', { triggerRef }))
	return harness
}

describe('checkInstalledHeads', () => {
	test('a push whose webhook was lost deploys from the branch-head comparison, once', async () => {
		const { db, sqlite } = await privateApp()
		// The webhook delivered the push of A: its run names A.
		await db.runs.createRun({
			id: RUN_A,
			appId: 'app',
			env: 'prod',
			ref: 'refs/heads/main',
			commitSha: SHA_A,
			trigger: 'webhook',
			actor: 'webhook:conn-acme',
		})
		settle(sqlite, RUN_A, 'succeeded')
		const heads = new Map([['main', SHA_A]])
		const github = githubHeads(heads)
		const queue = makeQueue()
		const deps: HeadCheckDeps = { repositories: db, commits: gitHubCommitSource(github.metadata, boundToken), queue, now: () => NOW }

		// A tick while the head is the deployed commit does nothing.
		expect(await checkInstalledHeads(deps)).toMatchObject({ checked: 1, triggered: 0, waiting: 0 })
		expect(github.calls).toEqual([['https://api.github.com/repos/acme/app/git/ref/heads/main', 'Bearer ghs_bound']])

		// B is pushed and its delivery is lost: no run names B.
		heads.set('main', SHA_B)
		// The first tick that sees B leaves a delivery still in flight its chance.
		expect(await checkInstalledHeads(deps)).toMatchObject({ checked: 1, triggered: 0, waiting: 1 })
		expect(queue.sent).toEqual([])

		// The next tick deploys B with the run a public repository's poll starts.
		expect(await checkInstalledHeads(deps)).toMatchObject({ checked: 1, triggered: 1, waiting: 0 })
		const [run] = await db.runs.listRuns({ appId: 'app', env: 'prod', statuses: ['pending'], limit: 10 })
		if (run === undefined) throw new Error('the check created no run')
		expect(run).toMatchObject({ ref: 'refs/heads/main', commit_sha: SHA_B, trigger: 'poll', actor: 'poll' })
		expect(queue.sent).toEqual([{ runId: run.id }])

		// That run names B, so no later tick starts another.
		settle(sqlite, run.id, 'failed')
		expect(await checkInstalledHeads(deps)).toMatchObject({ triggered: 0, waiting: 0 })
		expect(queue.sent).toHaveLength(1)
	})

	test('a branch reset to a commit deployed earlier, whose push was lost, deploys that commit again', async () => {
		const { db, sqlite } = await privateApp()
		for (const commitSha of [SHA_A, SHA_B]) {
			const id = uuidv7()
			await db.runs.createRun({ id, appId: 'app', env: 'prod', ref: 'refs/heads/main', commitSha, trigger: 'webhook', actor: 'webhook:conn-acme' })
			settle(sqlite, id, 'succeeded')
		}
		await db.polling.upsertRepoPollState({ appId: 'app', env: 'prod', lastSeenSha: SHA_A, lastPolledAt: NOW - 300 })
		const queue = makeQueue()
		const deps: HeadCheckDeps = {
			repositories: db,
			commits: gitHubCommitSource(githubHeads(new Map([['main', SHA_A]])).metadata, boundToken),
			queue,
			now: () => NOW,
		}

		expect(await checkInstalledHeads(deps)).toMatchObject({ triggered: 1 })
		expect(queue.sent).toHaveLength(1)
		// The check's own run is the newest push run and names A: no further deploy.
		expect(await checkInstalledHeads(deps)).toMatchObject({ triggered: 0, unchanged: 1 })
		expect(queue.sent).toHaveLength(1)
	})

	test("a person's deploy of a head whose push was lost covers it", async () => {
		const { db, sqlite } = await privateApp()
		const pushed = uuidv7()
		await db.runs.createRun({
			id: pushed,
			appId: 'app',
			env: 'prod',
			ref: 'refs/heads/main',
			commitSha: SHA_A,
			trigger: 'webhook',
			actor: 'webhook:conn-acme',
		})
		settle(sqlite, pushed, 'succeeded')
		const manual = uuidv7()
		await db.runs.createRun({ id: manual, appId: 'app', env: 'prod', ref: 'refs/heads/main', commitSha: SHA_B, trigger: 'manual', actor: 'user:u' })
		settle(sqlite, manual, 'succeeded')
		await db.polling.upsertRepoPollState({ appId: 'app', env: 'prod', lastSeenSha: SHA_B, lastPolledAt: NOW - 300 })
		const queue = makeQueue()
		const deps: HeadCheckDeps = {
			repositories: db,
			commits: gitHubCommitSource(githubHeads(new Map([['main', SHA_B]])).metadata, boundToken),
			queue,
			now: () => NOW,
		}

		expect(await checkInstalledHeads(deps)).toMatchObject({ unchanged: 1, triggered: 0 })
		expect(queue.sent).toEqual([])
	})

	test("a person's rollback to an older commit is not undone", async () => {
		const { db, sqlite } = await privateApp()
		const pushed = uuidv7()
		await db.runs.createRun({
			id: pushed,
			appId: 'app',
			env: 'prod',
			ref: 'refs/heads/main',
			commitSha: SHA_B,
			trigger: 'webhook',
			actor: 'webhook:conn-acme',
		})
		settle(sqlite, pushed, 'succeeded')
		const rollback = uuidv7()
		await db.runs.createRun({ id: rollback, appId: 'app', env: 'prod', ref: SHA_A, commitSha: SHA_A, trigger: 'manual', actor: 'user:u' })
		settle(sqlite, rollback, 'succeeded')
		await db.polling.upsertRepoPollState({ appId: 'app', env: 'prod', lastSeenSha: SHA_B, lastPolledAt: NOW - 300 })
		const queue = makeQueue()
		const deps: HeadCheckDeps = {
			repositories: db,
			commits: gitHubCommitSource(githubHeads(new Map([['main', SHA_B]])).metadata, boundToken),
			queue,
			now: () => NOW,
		}

		expect(await checkInstalledHeads(deps)).toMatchObject({ unchanged: 1, triggered: 0 })
		expect(queue.sent).toEqual([])
	})

	test('a delivered push is never deployed twice', async () => {
		const { db, sqlite } = await privateApp()
		await db.runs.createRun({ id: RUN_A, appId: 'app', env: 'prod', ref: 'refs/heads/main', commitSha: SHA_A, trigger: 'manual', actor: 'user:u' })
		settle(sqlite, RUN_A, 'succeeded')
		const heads = new Map([['main', SHA_B]])
		const queue = makeQueue()
		const deps: HeadCheckDeps = { repositories: db, commits: gitHubCommitSource(githubHeads(heads).metadata, boundToken), queue, now: () => NOW }

		// The tick reads B before the webhook's run exists; the webhook lands before the next tick.
		expect(await checkInstalledHeads(deps)).toMatchObject({ waiting: 1 })
		await db.runs.createRun({
			id: uuidv7(),
			appId: 'app',
			env: 'prod',
			ref: 'refs/heads/main',
			commitSha: SHA_B,
			trigger: 'webhook',
			actor: 'webhook:conn-acme',
		})
		expect(await checkInstalledHeads(deps)).toMatchObject({ triggered: 0, waiting: 0 })
		expect(queue.sent).toEqual([])
	})

	test('two overlapping passes deploy a lost push once', async () => {
		const { db, sqlite } = await privateApp()
		await db.runs.createRun({
			id: RUN_A,
			appId: 'app',
			env: 'prod',
			ref: 'refs/heads/main',
			commitSha: SHA_A,
			trigger: 'webhook',
			actor: 'webhook:conn-acme',
		})
		settle(sqlite, RUN_A, 'succeeded')
		await db.polling.upsertRepoPollState({ appId: 'app', env: 'prod', lastSeenSha: SHA_B, lastPolledAt: NOW - 300 })
		const queue = makeQueue()
		const deps: HeadCheckDeps = {
			repositories: db,
			commits: gitHubCommitSource(githubHeads(new Map([['main', SHA_B]])).metadata, boundToken),
			queue,
			now: () => NOW,
		}

		// A rolling deploy runs two maintenance processes; both read B before either has created its run.
		await Promise.all([checkInstalledHeads(deps), checkInstalledHeads(deps)])

		expect(await db.runs.listRuns({ appId: 'app', env: 'prod', statuses: ['pending'], limit: 10 })).toHaveLength(1)
		expect(queue.sent).toHaveLength(1)
	})

	test('a head seen while a run is still pending waits for it to settle', async () => {
		const { db } = await privateApp()
		await db.runs.createRun({
			id: RUN_A,
			appId: 'app',
			env: 'prod',
			ref: 'refs/heads/main',
			commitSha: SHA_A,
			trigger: 'webhook',
			actor: 'webhook:conn-acme',
		})
		await db.polling.upsertRepoPollState({ appId: 'app', env: 'prod', lastSeenSha: SHA_B, lastPolledAt: NOW - 300 })
		const queue = makeQueue()
		const deps: HeadCheckDeps = {
			repositories: db,
			commits: gitHubCommitSource(githubHeads(new Map([['main', SHA_B]])).metadata, boundToken),
			queue,
			now: () => NOW,
		}

		expect(await checkInstalledHeads(deps)).toMatchObject({ triggered: 0, waiting: 1 })
		expect(queue.sent).toEqual([])
	})

	test('an environment that never ran is not deployed by the check', async () => {
		const { db } = await privateApp()
		await db.polling.upsertRepoPollState({ appId: 'app', env: 'prod', lastSeenSha: SHA_B, lastPolledAt: NOW - 300 })
		const queue = makeQueue()
		const deps: HeadCheckDeps = {
			repositories: db,
			commits: gitHubCommitSource(githubHeads(new Map([['main', SHA_B]])).metadata, boundToken),
			queue,
			now: () => NOW,
		}

		expect(await checkInstalledHeads(deps)).toMatchObject({ checked: 1, triggered: 0, waiting: 0 })
		expect(await db.runs.listRuns({ limit: 10 })).toHaveLength(0)
	})

	test('a repository outside the GitHub App installation is warned of, and nothing deploys', async () => {
		const { db, sqlite } = await privateApp()
		await db.runs.createRun({
			id: RUN_A,
			appId: 'app',
			env: 'prod',
			ref: 'refs/heads/main',
			commitSha: SHA_A,
			trigger: 'webhook',
			actor: 'webhook:conn-acme',
		})
		settle(sqlite, RUN_A, 'succeeded')
		await db.polling.upsertRepoPollState({ appId: 'app', env: 'prod', lastSeenSha: SHA_B, lastPolledAt: NOW - 300 })
		const github = githubHeads(new Map([['main', SHA_B]]))
		// What the vault credentials raise when GitHub answers 422 to the repository-scoped token.
		const refused = new SourceFailure(
			'installation_not_found',
			'credentials',
			'the GitHub App installation of acme does not include acme/app, or does not grant it Contents read: '
				+ 'add the repository to that installation on GitHub, or accept the permission',
		)
		const credentials: GitHubSourceCredentials = { ...boundToken, repositoryToken: () => Promise.reject(refused) }
		const queue = makeQueue()
		const deps: HeadCheckDeps = { repositories: db, commits: gitHubCommitSource(github.metadata, credentials), queue, now: () => NOW }

		const warned: string[] = []
		const original = console.warn
		console.warn = (message: string) => warned.push(message)
		try {
			expect(await checkInstalledHeads(deps)).toMatchObject({ checked: 1, outsideInstallation: 1, triggered: 0 })
		} finally {
			console.warn = original
		}

		expect(warned).toEqual([
			'push check: app/prod: GitHub connection conn-acme (installation 42) cannot read acme/app, so no push to it reaches fabrika: '
			+ 'the GitHub App installation of acme does not include acme/app, or does not grant it Contents read: '
			+ 'add the repository to that installation on GitHub, or accept the permission',
		])
		expect(github.calls).toEqual([])
		expect(queue.sent).toEqual([])
		expect((await db.polling.getRepoPollState('app', 'prod'))?.last_error).toBe('repository outside the GitHub App installation')
	})

	test('a failed read is recorded and the other environments are still checked', async () => {
		const { db, sqlite } = await privateApp('refs/heads/gone')
		await db.registry.upsertAppEnv(providerEnvironment('app', 'stage', { triggerRef: 'refs/heads/main' }))
		await db.runs.createRun({
			id: RUN_A,
			appId: 'app',
			env: 'stage',
			ref: 'refs/heads/main',
			commitSha: SHA_A,
			trigger: 'webhook',
			actor: 'webhook:conn-acme',
		})
		settle(sqlite, RUN_A, 'succeeded')
		await db.polling.upsertRepoPollState({ appId: 'app', env: 'stage', lastSeenSha: SHA_B, lastPolledAt: NOW - 300 })
		const queue = makeQueue()
		const deps: HeadCheckDeps = {
			repositories: db,
			commits: gitHubCommitSource(githubHeads(new Map([['main', SHA_B]])).metadata, boundToken),
			queue,
			now: () => NOW,
		}

		expect(await checkInstalledHeads(deps)).toMatchObject({ checked: 2, errored: 1, triggered: 1 })
		expect((await db.polling.getRepoPollState('app', 'prod'))?.last_error).toBe('source resolve failed (ref_not_found)')
	})

	test('a queue that refuses one environment fails only that environment, and the pass goes on', async () => {
		const { db, sqlite } = await privateApp()
		await db.registry.upsertAppEnv(providerEnvironment('app', 'stage', { triggerRef: 'refs/heads/stage' }))
		for (const [env, id] of Object.entries(ENV_RUNS)) {
			await db.runs.createRun({
				id,
				appId: 'app',
				env,
				ref: 'refs/heads/x',
				commitSha: SHA_A,
				trigger: 'webhook',
				actor: 'webhook:conn-acme',
			})
			settle(sqlite, id, 'succeeded')
			await db.polling.upsertRepoPollState({ appId: 'app', env, lastSeenSha: SHA_B, lastPolledAt: NOW - 300 })
		}
		const sent: DeployJobMessage[] = []
		let refused = false
		const queue = {
			send(message: DeployJobMessage): Promise<void> {
				if (!refused) {
					refused = true
					return Promise.reject(new Error('queue unavailable'))
				}
				sent.push(message)
				return Promise.resolve()
			},
		}
		const deps: HeadCheckDeps = {
			repositories: db,
			commits: gitHubCommitSource(githubHeads(new Map([['main', SHA_B], ['stage', SHA_B]])).metadata, boundToken),
			queue,
			now: () => NOW,
		}

		const errors: string[] = []
		const original = console.error
		console.error = (message: string) => errors.push(message)
		try {
			expect(await checkInstalledHeads(deps)).toMatchObject({ checked: 2, errored: 1, triggered: 1 })
		} finally {
			console.error = original
		}
		expect(errors).toEqual(['push check: app/prod: queue unavailable'])
		expect(sent).toHaveLength(1)
	})

	test('a public app, a tag and a glob are not checked', async () => {
		const { db, sqlite } = createHarness()
		insertConnection(sqlite)
		await db.registry.createApp({ id: 'public', repoUrl: 'github.com/acme/public' })
		await db.registry.upsertAppEnv(providerEnvironment('public', 'prod', { triggerRef: 'refs/heads/main' }))
		await db.registry.createApp({ id: 'app', repoUrl: 'github.com/acme/app', ...BINDING })
		await db.registry.upsertAppEnv(providerEnvironment('app', 'prod', { triggerRef: 'refs/tags/v*' }))
		await db.registry.upsertAppEnv(providerEnvironment('app', 'stage', { triggerRef: 'refs/heads/release-*' }))
		const github = githubHeads(new Map())
		const deps: HeadCheckDeps = { repositories: db, commits: gitHubCommitSource(github.metadata, boundToken), queue: makeQueue(), now: () => NOW }

		expect(await checkInstalledHeads(deps)).toMatchObject({ checked: 0, skipped: 2 })
		expect(github.calls).toEqual([])
		expect(exactBranch('refs/heads/deploy/prod')).toBe('deploy/prod')
		expect(exactBranch('refs/heads/fabrika/ws-1')).toBe('fabrika/ws-1')
		expect(exactBranch('refs/tags/v1')).toBeNull()
	})
})
