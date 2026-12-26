import { describe, expect, test } from 'bun:test'
import { ConnectionWebhookVerifier, normalizeRepoUrl } from '../github/triggers/push-event'
import { handleWebhook, type WebhookDeps } from '../github/triggers/webhook'
import type { DeployJobMessage, PullRequestAccessJobMessage } from '../run-lifecycle'
import { createHarness, pushWebhookRequest, signWebhook } from './helpers/harness'
import { providerEnvironment } from './helpers/provider'

// The webhook is the one unauthenticated route, authenticated by HMAC with the route's connection secret. These tests
// exercise: (1) signature verification (good/bad), (2) repo+ref → (app, env) mapping driving run
// creation + enqueue, (3) the verified-but-unsubscribed no-op. The real verifier runs the HMAC check.

const SECRET = 'webhook-test-secret'
const CONNECTION_ID = 'connection-a'
const verifier = new ConnectionWebhookVerifier({ getSecret: () => Promise.resolve(SECRET) })

/** A tiny in-memory queue capturing enqueued messages. */
type QueuedMessage = DeployJobMessage | PullRequestAccessJobMessage

function makeQueue(): { sent: QueuedMessage[]; send(message: QueuedMessage): Promise<void> } {
	const sent: QueuedMessage[] = []
	return {
		sent,
		send(m: QueuedMessage): Promise<void> {
			sent.push(m)
			return Promise.resolve()
		},
	}
}

function insertConnection(
	sqlite: ReturnType<typeof createHarness>['sqlite'],
	connectionId: string,
	owner: string,
	installationId: number,
): void {
	sqlite.query(`INSERT INTO github_source_connections_keyed (
		connection_id, app_id, app_slug, app_html_url, app_owner, app_name, app_public,
		app_credential_ref, webhook_url, webhook_secret_ref, installation_id,
		installation_account_login, installation_selection, verified_repositories_json,
		requested_repositories_json, connected_by, connected_at, verified_at, version
	) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 'all', '[]', '[]', 'test', 1, 1, 1)`)
		.run(
			connectionId,
			`${connectionId}-app-id`,
			`${connectionId}-app`,
			`https://github.com/apps/${connectionId}-app`,
			owner,
			`${connectionId}-app`,
			`vault:${connectionId}-credential`,
			`https://control.test/webhooks/github/${connectionId}`,
			`vault:${connectionId}-webhook`,
			installationId,
			owner,
		)
}

async function seedZeropsApp(
	db: ReturnType<typeof createHarness>['db'],
	input: { id: string; repoUrl: string; connectionId: string; installationId: number },
): Promise<void> {
	await db.registry.createApp({
		id: input.id,
		repoUrl: normalizeRepoUrl(input.repoUrl),
		githubConnectionId: input.connectionId,
		githubInstallationId: input.installationId,
	})
	await db.registry.upsertAppEnv({
		appId: input.id,
		env: 'prod',
		namespaceId: null,
		provider: 'zerops',
		providerTargetJson: '{}',
		providerArtifactJson: '{}',
		triggerRef: 'refs/heads/deploy/prod',
	})
}

/**
 * Seed a connection + app + app_env with a trigger ref pointing at `prod`. Stores the NORMALIZED repo
 * URL (the handlers normalize on write; here we seed the Db directly, so we normalize explicitly).
 */
async function seedRegistry({ db, sqlite }: ReturnType<typeof createHarness>, cloneUrl: string): Promise<void> {
	insertConnection(sqlite, CONNECTION_ID, 'acme', 42)
	await db.registry.createApp({ id: 'app', repoUrl: normalizeRepoUrl(cloneUrl), githubConnectionId: CONNECTION_ID, githubInstallationId: 42 })
	await db.registry.upsertAppEnv(providerEnvironment('app', 'prod', { triggerRef: 'refs/heads/deploy/prod' }))
}

describe('handleWebhook (HMAC + ref→env)', () => {
	test('a valid signature on a subscribed ref creates a pending run + enqueues it', async () => {
		const harness = createHarness()
		const { db } = harness
		const cloneUrl = 'https://github.com/acme/app.git'
		await seedRegistry(harness, cloneUrl)
		const queue = makeQueue()
		const request = await pushWebhookRequest({ ref: 'refs/heads/deploy/prod', cloneUrl, after: 'sha-1', installationId: 42, secret: SECRET })

		const response = await handleWebhook(request, {
			repositories: db,
			verifier,
			queue,
			connectionId: CONNECTION_ID,
		})

		expect(response.status).toBe(200)
		const body = (await response.json()) as { triggered: string[] }
		expect(body.triggered).toHaveLength(1)

		// The run row exists, pending, trigger=webhook, with the pushed commit.
		const run = await db.runs.getRun(body.triggered[0]!)
		expect(run).not.toBeNull()
		expect(run?.status).toBe('pending')
		expect(run?.trigger).toBe('webhook')
		expect(run?.env).toBe('prod')
		expect(run?.commit_sha).toBe('sha-1')
		// And it was enqueued.
		expect(queue.sent).toEqual([{ runId: body.triggered[0]! }])
	})

	test('a push reaches an app registered in another letter case', async () => {
		const harness = createHarness()
		await seedRegistry(harness, 'https://github.com/Acme/App.git')
		const queue = makeQueue()
		const request = await pushWebhookRequest({
			ref: 'refs/heads/deploy/prod',
			cloneUrl: 'https://github.com/acme/app.git',
			after: 'sha-1',
			installationId: 42,
			secret: SECRET,
		})

		const response = await handleWebhook(request, { repositories: harness.db, verifier, queue, connectionId: CONNECTION_ID })

		expect(response.status).toBe(200)
		expect(queue.sent).toHaveLength(1)
	})

	test('a bad signature is rejected (401) and creates no run', async () => {
		const harness = createHarness()
		const { db } = harness
		const cloneUrl = 'https://github.com/acme/app.git'
		await seedRegistry(harness, cloneUrl)
		const queue = makeQueue()
		const request = await pushWebhookRequest({
			ref: 'refs/heads/deploy/prod',
			cloneUrl,
			installationId: 42,
			secret: SECRET,
			signatureOverride: 'sha256=deadbeef',
		})

		const response = await handleWebhook(request, {
			repositories: db,
			verifier,
			queue,
			connectionId: CONNECTION_ID,
		})

		expect(response.status).toBe(401)
		expect(queue.sent).toHaveLength(0)
		expect(await db.runs.listRuns({ limit: 10 })).toHaveLength(0)
	})

	test('a signature for the WRONG secret is rejected (401)', async () => {
		const harness = createHarness()
		const { db } = harness
		const cloneUrl = 'https://github.com/acme/app.git'
		await seedRegistry(harness, cloneUrl)
		const queue = makeQueue()
		// Sign with a different secret than the source verifies against.
		const signatureOverride = await signWebhook(JSON.stringify({ ref: 'x', repository: { clone_url: cloneUrl } }), 'other-secret')
		const request = await pushWebhookRequest({ ref: 'refs/heads/deploy/prod', cloneUrl, installationId: 42, secret: SECRET, signatureOverride })

		const response = await handleWebhook(request, {
			repositories: db,
			verifier,
			queue,
			connectionId: CONNECTION_ID,
		})
		expect(response.status).toBe(401)
	})

	test('a verified push on an UNSUBSCRIBED ref is a 204 no-op (no run, no enqueue)', async () => {
		const harness = createHarness()
		const { db } = harness
		const cloneUrl = 'https://github.com/acme/app.git'
		await seedRegistry(harness, cloneUrl) // only refs/heads/deploy/prod is subscribed
		const queue = makeQueue()
		const request = await pushWebhookRequest({ ref: 'refs/heads/main', cloneUrl, installationId: 42, secret: SECRET })

		const response = await handleWebhook(request, {
			repositories: db,
			verifier,
			queue,
			connectionId: CONNECTION_ID,
		})

		expect(response.status).toBe(204)
		expect(queue.sent).toHaveLength(0)
		expect(await db.runs.listRuns({ limit: 10 })).toHaveLength(0)
	})

	test('a push for an UNREGISTERED repo is a 204 no-op', async () => {
		const harness = createHarness()
		const { db } = harness
		await seedRegistry(harness, 'https://github.com/acme/app.git')
		const queue = makeQueue()
		const request = await pushWebhookRequest({
			ref: 'refs/heads/deploy/prod',
			cloneUrl: 'https://github.com/other/repo.git',
			installationId: 42,
			secret: SECRET,
		})

		const response = await handleWebhook(request, {
			repositories: db,
			verifier,
			queue,
			connectionId: CONNECTION_ID,
		})
		expect(response.status).toBe(204)
		expect(queue.sent).toHaveLength(0)
	})

	test('a v* tag pattern env triggers on a matching tag push; the DEPLOYED ref is the concrete tag', async () => {
		const { db, sqlite } = createHarness()
		const cloneUrl = 'https://github.com/acme/app.git'
		insertConnection(sqlite, CONNECTION_ID, 'acme', 42)
		await db.registry.createApp({ id: 'app', repoUrl: normalizeRepoUrl(cloneUrl), githubConnectionId: CONNECTION_ID, githubInstallationId: 42 })
		await db.registry.upsertAppEnv(providerEnvironment('app', 'release', { triggerRef: 'refs/tags/v*' }))
		const queue = makeQueue()
		const request = await pushWebhookRequest({ ref: 'refs/tags/v1.2.3', cloneUrl, after: 'sha-tag', installationId: 42, secret: SECRET })

		const response = await handleWebhook(request, {
			repositories: db,
			verifier,
			queue,
			connectionId: CONNECTION_ID,
		})

		expect(response.status).toBe(200)
		const body = (await response.json()) as { triggered: string[] }
		expect(body.triggered).toHaveLength(1)
		const run = await db.runs.getRun(body.triggered[0]!)
		expect(run?.env).toBe('release')
		expect(run?.ref).toBe('refs/tags/v1.2.3') // the concrete pushed ref, not the pattern
		expect(queue.sent).toHaveLength(1)
	})

	test('a tag push NOT matching the v* pattern is a 204 no-op', async () => {
		const { db, sqlite } = createHarness()
		const cloneUrl = 'https://github.com/acme/app.git'
		insertConnection(sqlite, CONNECTION_ID, 'acme', 42)
		await db.registry.createApp({ id: 'app', repoUrl: normalizeRepoUrl(cloneUrl), githubConnectionId: CONNECTION_ID, githubInstallationId: 42 })
		await db.registry.upsertAppEnv(providerEnvironment('app', 'release', { triggerRef: 'refs/tags/v*' }))
		const queue = makeQueue()
		const request = await pushWebhookRequest({ ref: 'refs/tags/release-1', cloneUrl, installationId: 42, secret: SECRET })

		const response = await handleWebhook(request, {
			repositories: db,
			verifier,
			queue,
			connectionId: CONNECTION_ID,
		})
		expect(response.status).toBe(204)
		expect(queue.sent).toHaveLength(0)
	})

	test('a push to a workspace branch triggers no environment, whatever its glob; another branch still does', async () => {
		const { db, sqlite } = createHarness()
		const cloneUrl = 'https://github.com/acme/app.git'
		insertConnection(sqlite, CONNECTION_ID, 'acme', 42)
		await db.registry.createApp({ id: 'app', repoUrl: normalizeRepoUrl(cloneUrl), githubConnectionId: CONNECTION_ID, githubInstallationId: 42 })
		await db.registry.upsertAppEnv(providerEnvironment('app', 'preview', { triggerRef: 'refs/heads/*' }))
		// Stored directly: `canonicalTriggerRef` refuses this ref on every write path now.
		await db.registry.upsertAppEnv(providerEnvironment('app', 'legacy', { triggerRef: 'refs/heads/fabrika/*' }))
		const queue = makeQueue()
		const push = async (ref: string) =>
			handleWebhook(await pushWebhookRequest({ ref, cloneUrl, after: 'sha-ws', installationId: 42, secret: SECRET }), {
				repositories: db,
				verifier,
				queue,
				connectionId: CONNECTION_ID,
			})

		expect((await push('refs/heads/fabrika/0190a1b2-7c3d-7e4f-8a9b-0c1d2e3f4a5b')).status).toBe(204)
		expect(queue.sent).toHaveLength(0)
		expect(await db.runs.listRuns({ appId: 'app', limit: 10 })).toEqual([])

		expect((await push('refs/heads/main')).status).toBe(200)
		expect(await db.runs.listRuns({ appId: 'app', limit: 10 })).toEqual([
			expect.objectContaining({ env: 'preview', ref: 'refs/heads/main', trigger: 'webhook' }),
		])
		expect(queue.sent).toHaveLength(1)
	})

	test('repo URL matching is normalized (registered https vs pushed .git/scp form both match)', async () => {
		const { db, sqlite } = createHarness()
		insertConnection(sqlite, CONNECTION_ID, 'acme', 42)
		// Registered WITHOUT .git; pushed WITH .git and mixed case host — must still match.
		await db.registry.createApp({ id: 'app', repoUrl: 'github.com/acme/App', githubConnectionId: CONNECTION_ID, githubInstallationId: 42 })
		await db.registry.upsertAppEnv(providerEnvironment('app', 'prod', { triggerRef: 'refs/heads/deploy/prod' }))
		const queue = makeQueue()
		const request = await pushWebhookRequest({
			ref: 'refs/heads/deploy/prod',
			cloneUrl: 'https://GitHub.com/acme/App.git',
			installationId: 42,
			secret: SECRET,
		})

		const response = await handleWebhook(request, {
			repositories: db,
			verifier,
			queue,
			connectionId: CONNECTION_ID,
		})
		expect(response.status).toBe(200)
		expect(queue.sent).toHaveLength(1)
	})

	test("requires the payload installation id and the connection's installation", async () => {
		const harness = createHarness()
		const { db } = harness
		const cloneUrl = 'https://github.com/acme/app.git'
		await seedRegistry(harness, cloneUrl)
		const queue = makeQueue()
		const missingInstallation = await pushWebhookRequest({ ref: 'refs/heads/deploy/prod', cloneUrl, secret: SECRET })
		const swappedInstallation = await pushWebhookRequest({ ref: 'refs/heads/deploy/prod', cloneUrl, installationId: 43, secret: SECRET })
		const deps: WebhookDeps = {
			repositories: db,
			verifier,
			queue,
			connectionId: CONNECTION_ID,
		}

		expect((await handleWebhook(missingInstallation, deps)).status).toBe(204)
		expect((await handleWebhook(swappedInstallation, deps)).status).toBe(204)
		expect(queue.sent).toHaveLength(0)
	})

	test('a scoped delivery triggers only the exact connection, installation, repository owner, and Zerops environment', async () => {
		const { db, sqlite } = createHarness()
		insertConnection(sqlite, 'connection-a', 'acme', 42)
		insertConnection(sqlite, 'connection-b', 'beta', 43)
		await seedZeropsApp(db, { id: 'app-a', repoUrl: 'github.com/acme/app', connectionId: 'connection-a', installationId: 42 })
		await seedZeropsApp(db, { id: 'app-b', repoUrl: 'github.com/beta/app', connectionId: 'connection-b', installationId: 43 })
		const queue = makeQueue()
		const exact = await pushWebhookRequest({
			ref: 'refs/heads/deploy/prod',
			cloneUrl: 'https://github.com/acme/app.git',
			installationId: 42,
			secret: SECRET,
		})
		const swappedInstallation = await pushWebhookRequest({
			ref: 'refs/heads/deploy/prod',
			cloneUrl: 'https://github.com/acme/app.git',
			installationId: 43,
			secret: SECRET,
		})
		const swappedRepository = await pushWebhookRequest({
			ref: 'refs/heads/deploy/prod',
			cloneUrl: 'https://github.com/beta/app.git',
			installationId: 42,
			secret: SECRET,
		})
		const deps: WebhookDeps = {
			repositories: db,
			verifier,
			queue,
			connectionId: 'connection-a',
		}

		expect((await handleWebhook(exact, deps)).status).toBe(200)
		expect((await handleWebhook(swappedInstallation, deps)).status).toBe(204)
		expect((await handleWebhook(swappedRepository, deps)).status).toBe(204)
		const runs = await db.runs.listRuns({ limit: 10 })
		expect(runs).toHaveLength(1)
		expect(runs[0]?.app_id).toBe('app-a')
		expect(runs[0]?.env).toBe('prod')
		expect(queue.sent).toHaveLength(1)
	})

	test.each(['ping', 'installation', 'check_suite'])('a verified %s delivery is a 204 no-op, never a run', async (event) => {
		const harness = createHarness()
		const cloneUrl = 'https://github.com/acme/app.git'
		await seedRegistry(harness, cloneUrl)
		const queue = makeQueue()
		const request = await pushWebhookRequest({ ref: 'refs/heads/deploy/prod', cloneUrl, installationId: 42, secret: SECRET, event })

		const response = await handleWebhook(request, { repositories: harness.db, verifier, queue, connectionId: CONNECTION_ID })

		expect(response.status).toBe(204)
		expect(queue.sent).toEqual([])
		expect(await harness.db.runs.listRuns({ limit: 10 })).toEqual([])
	})

	test('an unsigned ping is still refused before its event is read', async () => {
		const harness = createHarness()
		const cloneUrl = 'https://github.com/acme/app.git'
		await seedRegistry(harness, cloneUrl)
		const request = await pushWebhookRequest({
			ref: 'refs/heads/deploy/prod',
			cloneUrl,
			installationId: 42,
			secret: SECRET,
			event: 'ping',
			signatureOverride: await signWebhook('{}', SECRET),
		})

		const response = await handleWebhook(request, { repositories: harness.db, verifier, queue: makeQueue(), connectionId: CONNECTION_ID })

		expect(response.status).toBe(401)
	})

	test.each([
		['deleted: true', { deleted: true, after: '0'.repeat(40) }],
		['an all-zero after', { after: '0'.repeat(40) }],
	])('a ref deletion (%s) on a subscribed ref is a 204 no-op', async (_name, deletion) => {
		const harness = createHarness()
		const cloneUrl = 'https://github.com/acme/app.git'
		await seedRegistry(harness, cloneUrl)
		const queue = makeQueue()
		const request = await pushWebhookRequest({ ref: 'refs/heads/deploy/prod', cloneUrl, installationId: 42, secret: SECRET, ...deletion })

		const response = await handleWebhook(request, { repositories: harness.db, verifier, queue, connectionId: CONNECTION_ID })

		expect(response.status).toBe(204)
		expect(queue.sent).toEqual([])
		expect(await harness.db.runs.listRuns({ limit: 10 })).toEqual([])
	})

	test('an annotated tag push records the tagged commit, not the tag object `after` names', async () => {
		const { db, sqlite } = createHarness()
		const cloneUrl = 'https://github.com/acme/app.git'
		insertConnection(sqlite, CONNECTION_ID, 'acme', 42)
		await db.registry.createApp({ id: 'app', repoUrl: normalizeRepoUrl(cloneUrl), githubConnectionId: CONNECTION_ID, githubInstallationId: 42 })
		await db.registry.upsertAppEnv(providerEnvironment('app', 'release', { triggerRef: 'refs/tags/v*' }))
		const tagObject = 'a'.repeat(40)
		const commit = 'b'.repeat(40)
		const request = await pushWebhookRequest({
			ref: 'refs/tags/v1.2.3',
			cloneUrl,
			after: tagObject,
			headCommitId: commit,
			installationId: 42,
			secret: SECRET,
		})

		const response = await handleWebhook(request, { repositories: db, verifier, queue: makeQueue(), connectionId: CONNECTION_ID })

		expect(response.status).toBe(200)
		const [run] = await db.runs.listRuns({ limit: 10 })
		expect(run?.commit_sha).toBe(commit)
	})

	test('does not misreport a post-verification queue failure as an authentication failure', async () => {
		const harness = createHarness()
		const { db } = harness
		const cloneUrl = 'https://github.com/acme/app.git'
		await seedRegistry(harness, cloneUrl)
		const request = await pushWebhookRequest({
			ref: 'refs/heads/deploy/prod',
			cloneUrl,
			installationId: 42,
			secret: SECRET,
		})

		await expect(handleWebhook(request, {
			repositories: db,
			verifier,
			queue: { send: () => Promise.reject(new Error('queue unavailable')) },
			connectionId: CONNECTION_ID,
		})).rejects.toThrow('queue unavailable')
	})

	describe('pull_request', () => {
		const HEAD = 'a'.repeat(40)

		async function pullRequestRequest(options: {
			action: string
			repoUrl?: string
			installationId?: number | null
			head?: string
			fork?: boolean
			baseChanged?: boolean
			secret?: string
			signatureOverride?: string
		}): Promise<Request> {
			const body = JSON.stringify({
				action: options.action,
				number: 7,
				pull_request: {
					head: { sha: options.head ?? HEAD, repo: { id: options.fork === true ? 2 : 1 } },
					base: { ref: 'main' },
				},
				repository: { id: 1, clone_url: options.repoUrl ?? 'https://github.com/acme/app.git' },
				...(options.installationId === null ? {} : { installation: { id: options.installationId ?? 42 } }),
				...(options.baseChanged === true ? { changes: { base: { ref: { from: 'develop' } } } } : {}),
			})
			const signature = options.signatureOverride ?? (await signWebhook(body, options.secret ?? SECRET))
			return new Request('https://control.example/webhooks/github', {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'X-Hub-Signature-256': signature, 'X-GitHub-Event': 'pull_request' },
				body,
			})
		}

		async function seeded(checkRuns: 'on' | 'off' | 'awaiting_acceptance' = 'on') {
			const harness = createHarness()
			await seedRegistry(harness, 'https://github.com/acme/app.git')
			harness.sqlite.query('UPDATE github_source_connections_keyed SET check_runs = ? WHERE connection_id = ?').run(checkRuns, CONNECTION_ID)
			const queue = makeQueue()
			const deps: WebhookDeps = { repositories: harness.db, verifier, queue, connectionId: CONNECTION_ID }
			return { harness, queue, deps }
		}

		const job: PullRequestAccessJobMessage = {
			kind: 'pull_request_access',
			connectionId: CONNECTION_ID,
			installationId: 42,
			appId: 'app',
			pullNumber: 7,
			headSha: HEAD,
			baseRef: 'main',
		}

		test.each(['opened', 'synchronize', 'reopened'])('a signed %s delivery queues one access check per app, 202, and no run', async (action) => {
			const { harness, queue, deps } = await seeded()

			const response = await handleWebhook(await pullRequestRequest({ action }), deps)

			expect(response.status).toBe(202)
			expect(await response.json()).toEqual({ queued: 1 })
			expect(queue.sent).toEqual([job])
			expect(await harness.db.runs.listRuns({ limit: 10 })).toEqual([])
		})

		test('an edit queues a check only when it changed the base', async () => {
			const { queue, deps } = await seeded()

			expect((await handleWebhook(await pullRequestRequest({ action: 'edited' }), deps)).status).toBe(204)
			expect(queue.sent).toEqual([])
			expect((await handleWebhook(await pullRequestRequest({ action: 'edited', baseChanged: true }), deps)).status).toBe(202)
			expect(queue.sent).toEqual([job])
		})

		test('a fork head is checked through the base repository like any other head', async () => {
			const { queue, deps } = await seeded()

			expect((await handleWebhook(await pullRequestRequest({ action: 'opened', fork: true }), deps)).status).toBe(202)
			expect(queue.sent).toEqual([job])
		})

		test('an open pull request is remembered with its head and base; a close from its installation forgets it', async () => {
			const { harness, deps } = await seeded()
			const remembered = () => harness.db.openPullRequests.newest(CONNECTION_ID, normalizeRepoUrl('https://github.com/acme/app.git'), 10)

			expect((await handleWebhook(await pullRequestRequest({ action: 'opened' }), deps)).status).toBe(202)
			expect(await remembered()).toMatchObject([{ connection_id: CONNECTION_ID, pull_number: 7, installation_id: 42, head_sha: HEAD, base_ref: 'main' }])

			expect((await handleWebhook(await pullRequestRequest({ action: 'closed', installationId: 43 }), deps)).status).toBe(204)
			expect(await remembered()).toHaveLength(1)
			expect((await handleWebhook(await pullRequestRequest({ action: 'closed' }), deps)).status).toBe(204)
			expect(await remembered()).toEqual([])
		})

		test("an open pull request is found and forgotten whatever the letter case of its repository's URL", async () => {
			const { harness, queue, deps } = await seeded()
			const remembered = () => harness.db.openPullRequests.newest(CONNECTION_ID, 'github.com/Acme/App', 10)

			expect((await handleWebhook(await pullRequestRequest({ action: 'opened', repoUrl: 'https://github.com/ACME/app.git' }), deps)).status).toBe(202)
			expect(queue.sent).toEqual([job])
			expect(await remembered()).toMatchObject([{ pull_number: 7, head_sha: HEAD }])
			const moved = 'b'.repeat(40)
			expect((await handleWebhook(await pullRequestRequest({ action: 'synchronize', head: moved }), deps)).status).toBe(202)
			expect(await remembered()).toMatchObject([{ pull_number: 7, head_sha: moved, repo_url: 'github.com/acme/app' }])
			expect(await remembered()).toHaveLength(1)
			expect((await handleWebhook(await pullRequestRequest({ action: 'closed', repoUrl: 'https://github.com/ACME/App.git' }), deps)).status).toBe(204)
			expect(await remembered()).toEqual([])
		})

		test('a pull request that cannot be remembered is still checked', async () => {
			const { harness, queue, deps } = await seeded()
			harness.sqlite.query('DROP TABLE open_pull_requests').run()

			expect((await handleWebhook(await pullRequestRequest({ action: 'opened' }), deps)).status).toBe(202)
			expect(queue.sent).toEqual([job])
		})

		test('a pull request of a connection whose check state is off is not remembered', async () => {
			const { harness, deps } = await seeded('off')

			await handleWebhook(await pullRequestRequest({ action: 'opened' }), deps)
			expect(await harness.db.openPullRequests.newest(CONNECTION_ID, normalizeRepoUrl('https://github.com/acme/app.git'), 10)).toEqual([])
		})

		test.each(['closed', 'labeled', 'assigned'])('a %s delivery queues nothing (204)', async (action) => {
			const { queue, deps } = await seeded()

			expect((await handleWebhook(await pullRequestRequest({ action }), deps)).status).toBe(204)
			expect(queue.sent).toEqual([])
		})

		test('an unsigned or wrongly signed delivery is refused (401) before anything is queued', async () => {
			const { queue, deps } = await seeded()

			expect((await handleWebhook(await pullRequestRequest({ action: 'opened', signatureOverride: '' }), deps)).status).toBe(401)
			expect((await handleWebhook(await pullRequestRequest({ action: 'opened', secret: 'another-secret' }), deps)).status).toBe(401)
			expect(queue.sent).toEqual([])
		})

		test('a repository bound to another connection, or another installation, queues nothing (204)', async () => {
			const { harness, queue, deps } = await seeded()
			insertConnection(harness.sqlite, 'connection-b', 'beta', 43)
			await seedZeropsApp(harness.db, { id: 'app-b', repoUrl: 'github.com/beta/app', connectionId: 'connection-b', installationId: 43 })

			expect((await handleWebhook(await pullRequestRequest({ action: 'opened', repoUrl: 'https://github.com/beta/app.git' }), deps)).status).toBe(204)
			expect((await handleWebhook(await pullRequestRequest({ action: 'opened', installationId: 43 }), deps)).status).toBe(204)
			expect((await handleWebhook(await pullRequestRequest({ action: 'opened', installationId: null }), deps)).status).toBe(204)
			expect(queue.sent).toEqual([])
		})

		test('a connection whose check state is off queues nothing; one awaiting acceptance still queues', async () => {
			const off = await seeded('off')
			expect((await handleWebhook(await pullRequestRequest({ action: 'opened' }), off.deps)).status).toBe(204)
			expect(off.queue.sent).toEqual([])

			const awaiting = await seeded('awaiting_acceptance')
			expect((await handleWebhook(await pullRequestRequest({ action: 'opened' }), awaiting.deps)).status).toBe(202)
			expect(awaiting.queue.sent).toEqual([job])
		})

		async function signed(event: string, payload: unknown, signature?: string): Promise<Request> {
			const body = JSON.stringify(payload)
			return new Request('https://control.example/webhooks/github', {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'X-Hub-Signature-256': signature ?? (await signWebhook(body, SECRET)), 'X-GitHub-Event': event },
				body,
			})
		}

		const rerequest = (overrides: { action?: string; appId?: number; name?: string; pullRequests?: unknown[] } = {}) => ({
			action: overrides.action ?? 'rerequested',
			check_run: {
				name: overrides.name ?? 'fabrika access (stage)',
				head_sha: HEAD,
				app: { id: overrides.appId ?? 11 },
				pull_requests: overrides.pullRequests ?? [{ number: 7, base: { ref: 'main', repo: { id: 1 } } }],
			},
			repository: { id: 1, clone_url: 'https://github.com/acme/app.git' },
			installation: { id: 42 },
		})

		async function withApp(checkRuns: 'on' | 'off' | 'awaiting_acceptance' = 'on') {
			const world = await seeded(checkRuns)
			world.harness.sqlite.query(
				`UPDATE github_source_connections_keyed SET app_id = '11', app_events_json = '["push","pull_request","check_run"]', app_checks = 1
				WHERE connection_id = ?`,
			).run(CONNECTION_ID)
			return world
		}

		test('a re-run of an access check this App posted queues the head again, marked as a re-run', async () => {
			const { queue, deps } = await withApp()

			const response = await handleWebhook(await signed('check_run', rerequest()), deps)

			expect(response.status).toBe(202)
			const rerun: PullRequestAccessJobMessage = { ...job, rerequested: true }
			expect(queue.sent).toEqual([rerun])
		})

		test("a re-run of another App's run, of another check, of a fork's head, or another action queues nothing", async () => {
			const { queue, deps } = await withApp()

			for (
				const payload of [
					rerequest({ appId: 99 }),
					rerequest({ name: 'ci / test' }),
					rerequest({ pullRequests: [] }),
					rerequest({ action: 'created' }),
					rerequest({ action: 'requested_action' }),
				]
			) {
				expect((await handleWebhook(await signed('check_run', payload), deps)).status).toBe(204)
			}
			expect(queue.sent).toEqual([])
			expect((await handleWebhook(await signed('check_run', rerequest(), 'sha256=00'), deps)).status).toBe(401)
		})

		const accepted = (installationId = 42, action = 'new_permissions_accepted') => ({
			action,
			installation: {
				id: installationId,
				account: { login: 'acme' },
				permissions: { contents: 'write', checks: 'write', metadata: 'read' },
				events: ['push', 'pull_request', 'check_run'],
			},
		})

		test("an owner's acceptance of the new permissions turns a connection awaiting acceptance on", async () => {
			const { harness, deps } = await withApp('awaiting_acceptance')

			expect((await handleWebhook(await signed('installation', accepted()), deps)).status).toBe(204)

			expect(await harness.db.githubConnections.getConnectionById(CONNECTION_ID)).toMatchObject({ checkRuns: 'on' })
		})

		test("another installation's acceptance, another action, or an App without the check changes nothing", async () => {
			const { harness, deps } = await withApp('awaiting_acceptance')
			const state = async () => (await harness.db.githubConnections.getConnectionById(CONNECTION_ID))?.checkRuns

			expect((await handleWebhook(await signed('installation', accepted(43)), deps)).status).toBe(204)
			expect((await handleWebhook(await signed('installation', accepted(42, 'suspend')), deps)).status).toBe(204)
			expect(await state()).toBe('awaiting_acceptance')

			harness.sqlite.query(`UPDATE github_source_connections_keyed SET app_checks = 0 WHERE connection_id = ?`).run(CONNECTION_ID)
			expect((await handleWebhook(await signed('installation', accepted()), deps)).status).toBe(204)
			expect(await state()).toBe('off')
		})

		test('an acceptance computed from an App a reconcile has since replaced writes nothing', async () => {
			const { harness } = await withApp('awaiting_acceptance')
			const connections = harness.db.githubConnections

			expect(await connections.recordAcceptedCheckRuns(CONNECTION_ID, { appEvents: ['push'], appChecks: false }, 'off')).toBe(false)
			expect((await connections.getConnectionById(CONNECTION_ID))?.checkRuns).toBe('awaiting_acceptance')
			expect(
				await connections.recordAcceptedCheckRuns(CONNECTION_ID, { appEvents: ['push', 'pull_request', 'check_run'], appChecks: true }, 'on'),
			).toBe(true)
			expect((await connections.getConnectionById(CONNECTION_ID))?.checkRuns).toBe('on')
		})

		test('an uninstall or a suspension marks the installation; an unsuspend lifts only a suspension', async () => {
			const { harness, deps } = await withApp('on')
			const state = async () => (await harness.db.githubConnections.getConnectionById(CONNECTION_ID))?.installationState
			const deliver = async (action: string, installationId = 42) =>
				(await handleWebhook(await signed('installation', { action, installation: { id: installationId } }), deps)).status

			expect(await state()).toBe('active')
			expect(await deliver('suspend', 43)).toBe(204)
			expect(await state()).toBe('active')
			expect(await deliver('suspend')).toBe(204)
			expect(await state()).toBe('suspended')
			expect(await deliver('unsuspend')).toBe(204)
			expect(await state()).toBe('active')
			expect(await deliver('deleted', 43)).toBe(204)
			expect(await state()).toBe('active')
			expect(await deliver('suspend')).toBe(204)
			expect(await state()).toBe('suspended')
			expect(await deliver('deleted')).toBe(204)
			expect(await state()).toBe('deleted')
			// No installation that replaces a deleted one is this connection's: neither notice brings it back.
			expect(await deliver('unsuspend')).toBe(204)
			expect(await deliver('suspend')).toBe(204)
			expect(await state()).toBe('deleted')
		})

		test('an installation action Control does not act on is ignored, an inherited name included', async () => {
			const { harness, deps } = await withApp('on')
			for (const action of ['created', 'constructor', 'toString', '__proto__']) {
				expect((await handleWebhook(await signed('installation', { action, installation: { id: 42 } }), deps)).status).toBe(204)
			}
			expect((await harness.db.githubConnections.getConnectionById(CONNECTION_ID))?.installationState).toBe('active')
		})

		test('an installation notice without its installation id does not verify', async () => {
			const { harness, deps } = await withApp('on')
			for (const action of ['deleted', 'suspend', 'unsuspend']) {
				expect((await handleWebhook(await signed('installation', { action }), deps)).status).toBe(401)
			}
			expect((await harness.db.githubConnections.getConnectionById(CONNECTION_ID))?.installationState).toBe('active')
		})
	})
})
