// The access check of a pull request head (the spec `docs/specs/access-diff-as-a-github-check.md`, slice 2): the head
// is classified against each compared environment's published snapshot and posted as one check run per environment,
// once per head and baseline. Runs on the in-memory harness with a fake GitHub Checks API.

import type { GitHubCheckRunInput, GitHubChecksClient } from '@fabrika/github-app'
import { SqlDeployLocks, uuidv7 } from '@fabrika/platform'
import type { ControlProvider } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { getPullRequestAccessUseCase } from '../approval/pull-request-access'
import {
	CHECK_MAX_DEFERRALS,
	CHECK_SLOT_COOLDOWN_MS,
	CHECK_SLOT_WAIT_S,
	checkPostKey,
	checkSlotKey,
	REFRESHED_PULL_REQUESTS,
	runPullRequestAccessJob,
} from '../approval/pull-request-check'
import { approvedSnapshot, snapshotDigest } from '../approval/snapshot'
import { DEPLOY_MAX_ATTEMPTS } from '../bun/runtime'
import { decodeControlJobMessage, runControlJob } from '../consumer'
import type { ControlRepositories } from '../db'
import type { Env } from '../env'
import type { ChecksAccess, ChecksOpenInput } from '../github/connections/checks'
import type { CommitSource } from '../github/source/commit-files'
import { SourceFailure } from '../github/source/failure'
import { appScope, envScope } from '../iam'
import { type ControlJobMessage, executeDeploy, type PullRequestAccessJobMessage } from '../run-lifecycle'
import { VaultSecretResolver } from '../secret-resolver'
import { memoryCommits } from './helpers/commits'
import { BASE, edited, WITH_EXPORT } from './helpers/contracts'
import { createHarness, harnessDatabase } from './helpers/harness'
import { authWithPermissions } from './helpers/iam'
import { makeFakeLock } from './helpers/lock'
import { noRunLogs } from './helpers/run-logs'

const ENVELOPE = JSON.stringify({ provider: 'harbor', version: 1, payload: {} })
const CONSOLE = 'https://console.example.test'
const UNCHANGED = 'a'.repeat(40)
const WIDENS = 'b'.repeat(40)
const NO_CONTRACT = 'c'.repeat(40)
const LEAKS = 'd'.repeat(40)
const EXPORTS = 'e'.repeat(40)
const SECRET = 'ghp_0123456789abcdefLEAKEDTOKEN'

const MEMBER_SPA = "app: c.spa('/', { dir: 'dist/app', access: { member: true } }),"
/** `BASE` with a public page: a widening the default categories hold for a person on a protected environment. */
const WITH_PUBLIC_SITE = edited(MEMBER_SPA, `${MEMBER_SPA}\n\tsite: c.spa('/site', { dir: 'dist/site', access: { public: true } }),`)

/** A contract that names a secret-shaped string where the reader refuses it: the refusal must carry only its code. */
const LEAKING = edited("app: 'notes',", `app: 'notes', token: '${SECRET}',`)

interface PostedCheck {
	readonly method: 'create' | 'update'
	readonly id: number
	readonly input: GitHubCheckRunInput
}

interface World {
	readonly db: ControlRepositories
	readonly sqlite: ReturnType<typeof createHarness>['sqlite']
	/** The contract each commit holds; null: the commit holds none. */
	readonly contracts: Map<string, string | null>
	readonly posted: PostedCheck[]
	readonly logs: string[]
	accepted: boolean
	unreadable: boolean
	nextCheckRunId: number
	/** The next create fails, as a GitHub that does not answer. */
	failNextPost: boolean
	/** Every create fails. */
	failPosts: boolean
	/** Runs inside each create, while GitHub has the post. */
	duringPost: ((input: GitHubCheckRunInput) => Promise<void>) | null
	/** How long reading a head takes on the slot clock. */
	readMs: number
	readonly clock: { now: number }
	/** The check slots' clock, in unix millis. */
	readonly slotClock: { now: number }
	/** What deploys queued: the access checks a publication refreshes. */
	readonly queued: ControlJobMessage[]
	/** The queue refuses every message. */
	queueDown: boolean
}

async function world(): Promise<World> {
	const clock = { now: Math.floor(Date.now() / 1000) }
	const { db, sqlite } = createHarness(() => clock.now)
	const w: World = {
		db,
		sqlite,
		contracts: new Map<string, string | null>([[UNCHANGED, BASE], [WIDENS, WITH_PUBLIC_SITE], [EXPORTS, WITH_EXPORT], [NO_CONTRACT, null], [
			LEAKS,
			LEAKING,
		]]),
		posted: [],
		logs: [],
		accepted: true,
		unreadable: false,
		nextCheckRunId: 5_000_000_001,
		failNextPost: false,
		failPosts: false,
		duringPost: null,
		readMs: 0,
		clock,
		slotClock: { now: clock.now * 1000 },
		queued: [],
		queueDown: false,
	}
	sqlite.query(`INSERT INTO github_source_connections_keyed (
		connection_id, app_id, app_slug, app_html_url, app_owner, app_name, app_public,
		app_credential_ref, webhook_url, webhook_secret_ref, installation_id,
		installation_account_login, installation_selection, verified_repositories_json,
		requested_repositories_json, connected_by, connected_at, verified_at, version,
		app_events_json, app_checks, check_runs
	) VALUES ('connection-a', '11', 'acme-fabrika', 'https://github.com/apps/acme-fabrika', 'acme', 'acme-fabrika', 0,
		'vault:credential', 'https://control.test/webhooks/github/connection-a', 'vault:webhook', 42,
		'acme', 'all', '[]', '[]', 'test', 1, 1, 1, '["push","pull_request","check_run"]', 1, 'awaiting_acceptance')`).run()
	await db.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes', githubConnectionId: 'connection-a', githubInstallationId: 42 })
	const envs: readonly (readonly [string, string | null])[] = [
		['stage', 'refs/heads/main'],
		['live', 'refs/tags/v*'],
		['preview', 'refs/heads/preview'],
	]
	for (const [env, triggerRef] of envs) {
		await db.registry.upsertAppEnv({
			appId: 'notes',
			env,
			triggerRef,
			namespaceId: null,
			provider: 'harbor',
			providerTargetJson: ENVELOPE,
			providerArtifactJson: ENVELOPE,
		})
	}
	// Every environment runs `BASE`, published before `live` became protected.
	for (const env of ['stage', 'live', 'preview']) expect(await deploy(w, env, UNCHANGED)).toBe('succeeded')
	sqlite.query(`UPDATE app_envs SET protected = 1 WHERE app_id = 'notes' AND env = 'live'`).run()
	return w
}

function commits(w: World): CommitSource {
	return {
		...memoryCommits(),
		open: (input) => {
			w.slotClock.now += w.readMs
			if (w.unreadable) return Promise.reject(new SourceFailure('ref_not_found', 'archive'))
			const contract = w.contracts.get(input.commitSha)
			return memoryCommits(contract === null || contract === undefined ? {} : { 'fabrika.contract.ts': contract }).open(input)
		},
	}
}

const provider = (sha: string): ControlProvider => ({
	id: 'harbor',
	source: { binding: 'connection' },
	normalizeRegistration: (input) => input,
	applicationRoot: () => '',
	resolveSource: () => Promise.resolve({ commitSha: sha }),
	deploy: () => Promise.resolve({ state: 'succeeded' }),
})

async function deploy(w: World, env: string, sha: string): Promise<string> {
	const run = await w.db.runs.createRun({ id: uuidv7(), appId: 'notes', env, ref: sha, trigger: 'webhook', actor: 'github' })
	const logs = noRunLogs
	const result = await executeDeploy({
		repositories: w.db,
		provider: provider(sha),
		secrets: new VaultSecretResolver({}),
		lock: makeFakeLock(w.db),
		queue: {
			send: (message) => {
				if (w.queueDown) return Promise.reject(new Error('queue unavailable'))
				w.queued.push(message)
				return Promise.resolve()
			},
		},
		logs,
		runLogs: { put: logs.put, get: () => Promise.resolve(null) },
		commits: commits(w),
	}, { runId: run.id })
	return result.status
}

function checksClient(w: World): GitHubChecksClient {
	return {
		createCheckRun: async (input) => {
			if (w.failNextPost || w.failPosts) {
				w.failNextPost = false
				throw new Error('GitHub App request failed')
			}
			if (w.duringPost !== null) await w.duringPost(input)
			const id = w.nextCheckRunId++
			w.posted.push({ method: 'create', id, input })
			return { id }
		},
		updateCheckRun: (id, input) => {
			w.posted.push({ method: 'update', id, input })
			return Promise.resolve({ id })
		},
	}
}

/** The connection's check slots in the harness database, on the world's slot clock. */
const slots = (w: World) => new SqlDeployLocks(harnessDatabase(w.db), { now: () => w.slotClock.now })

/** One delivery's job, a cool-down after the previous one, so a slot is always free unless a test holds them. */
function job(w: World, headSha: string, rerequested = false) {
	w.slotClock.now += CHECK_SLOT_COOLDOWN_MS
	return checkJob(w, rerequested ? { ...message(headSha), rerequested: true } : message(headSha))
}

function checkJob(w: World, queued: PullRequestAccessJobMessage) {
	const opened: ChecksOpenInput[] = []
	return runPullRequestAccessJob({
		repositories: w.db,
		provider: provider(queued.headSha),
		commits: commits(w),
		openChecks: (input): Promise<ChecksAccess> => {
			opened.push(input)
			return Promise.resolve(w.accepted ? { kind: 'open', client: checksClient(w) } : { kind: 'not_accepted' })
		},
		consoleOrigin: CONSOLE,
		slots: slots(w),
		log: (line) => w.logs.push(line),
	}, queued)
}

/** A claim's result, never read: its job has not posted the check. */
const IN_FLIGHT = JSON.stringify({ kind: 'refused', reason: 'in flight' })

const message = (headSha: string): PullRequestAccessJobMessage => ({
	kind: 'pull_request_access',
	connectionId: 'connection-a',
	installationId: 42,
	appId: 'notes',
	pullNumber: 7,
	headSha,
	baseRef: 'main',
})

const checkRuns = async (w: World) => (await w.db.githubConnections.getConnectionById('connection-a'))?.checkRuns

describe('the access check of a pull request head', () => {
	test('a widening head is neutral on the environment the merge deploys and on the protected one, with its line', async () => {
		const w = await world()

		expect(await job(w, WIDENS)).toEqual({ status: 'checked', posted: 2 })

		const byName = new Map(w.posted.map((check) => [check.input.name, check]))
		// `preview` is neither deployed by a merge to `main` nor protected.
		expect([...byName.keys()].sort()).toEqual(['fabrika access (live)', 'fabrika access (stage)'])
		const stage = byName.get('fabrika access (stage)')
		expect(stage).toMatchObject({
			method: 'create',
			input: { headSha: WIDENS, conclusion: 'neutral', detailsUrl: `${CONSOLE}/access-checks/notes/stage/${WIDENS}` },
		})
		expect(stage?.input.title).toStartWith('Widens access on stage: applies at deploy (')
		expect(stage?.input.summary).toContain('/site')
		const live = byName.get('fabrika access (live)')
		expect(live?.input.conclusion).toBe('neutral')
		expect(live?.input.title).toBe('Widens access on live: needs approval at deploy (compared with what live runs now)')
		expect(live?.input.summary).toContain('This merge does not deploy `live`')
		// The first Checks token proves the installation accepted them.
		expect(await checkRuns(w)).toBe('on')
		expect(await w.db.runs.listRuns({ limit: 10 })).toHaveLength(3)
	})

	test('a widening the protected environment lets through without a person applies at deploy there too', async () => {
		const w = await world()

		await job(w, EXPORTS)

		const live = w.posted.find((check) => check.input.name === 'fabrika access (live)')
		expect(live?.input.conclusion).toBe('neutral')
		expect(live?.input.title).toStartWith('Widens access on live: applies at deploy (')
		expect(live?.input.summary).toContain('api.export')
	})

	test('an unchanged head is a success on each compared environment', async () => {
		const w = await world()

		expect(await job(w, UNCHANGED)).toEqual({ status: 'checked', posted: 2 })

		expect(w.posted.map((check) => [check.input.conclusion, check.input.title]).sort()).toEqual([
			['success', 'No access change on live (compared with what live runs now)'],
			['success', 'No access change on stage'],
		])
	})

	test('a head without fabrika.contract.ts is a failure with the fixed line', async () => {
		const w = await world()

		await job(w, NO_CONTRACT)

		expect(w.posted).toHaveLength(2)
		for (const check of w.posted) {
			expect(check.input).toMatchObject({ conclusion: 'failure', title: 'The deploy would refuse this commit' })
			expect(check.input.summary).toContain('fabrika.contract.ts')
		}
	})

	test('a head whose storage differs from the publication is a failure in the words the deploy refuses it with', async () => {
		const w = await world()
		// `stage` published on Postgres through Hyperdrive; the head names no storage, as a SQLite config reads.
		const row = await w.db.registry.getAppEnv('notes', 'stage')
		const published: unknown = JSON.parse(row?.published_snapshot_json ?? 'null')
		if (typeof published !== 'object' || published === null) throw new Error('stage is not published')
		w.sqlite.query(`UPDATE app_envs SET published_snapshot_json = ? WHERE app_id = 'notes' AND env = 'stage'`).run(
			JSON.stringify({ ...published, storage: 'postgres' }),
		)

		await job(w, UNCHANGED)

		const stage = w.posted.find((check) => check.input.name.includes('stage'))
		expect(stage?.input).toMatchObject({ conclusion: 'failure', title: 'The deploy would refuse this commit' })
		expect(stage?.input.summary).toContain(
			"environment `stage` keeps its data in `postgres` storage, and this commit's snapshot names its provider's default storage",
		)
		const live = w.posted.find((check) => check.input.name.includes('live'))
		expect(live?.input.conclusion).toBe('success')

		// The same publication by a run that never deployed: the deploy takes the change, so the check shows the diff.
		w.posted.splice(0)
		w.sqlite.query("UPDATE runs SET status = 'failed', deployed_at = NULL WHERE app_id = 'notes' AND env = 'stage'").run()
		w.sqlite.query('DELETE FROM pull_request_access_checks').run()
		await job(w, UNCHANGED)
		expect(w.posted.find((check) => check.input.name.includes('stage'))?.input.conclusion).toBe('success')
	})

	test('a second delivery of the same head posts nothing; a new baseline replaces the check run the head has', async () => {
		const w = await world()
		await job(w, WIDENS)
		const first = w.posted.splice(0)

		expect(await job(w, WIDENS)).toEqual({ status: 'skipped', posted: 0 })
		expect(w.posted).toEqual([])

		// `stage` publishes the widening: the head now compares with a new baseline there, and only there.
		expect(await deploy(w, 'stage', WIDENS)).toBe('succeeded')
		expect(await job(w, WIDENS)).toEqual({ status: 'checked', posted: 1 })
		const stageBefore = first.find((check) => check.input.name === 'fabrika access (stage)')
		expect(w.posted).toMatchObject([{ method: 'update', id: stageBefore?.id, input: { conclusion: 'success', title: 'No access change on stage' } }])
	})

	test('each row records when the check run showed it: a new baseline replaces it, and a return to it posts it again', async () => {
		const w = await world()
		const shown = () =>
			w.sqlite.query<{ id: string; shown_from: number | null; shown_until: number | null }, []>(
				"SELECT id, shown_from, shown_until FROM pull_request_access_checks WHERE env = 'stage' ORDER BY shown_from, id",
			).all()
		await job(w, WIDENS)
		const [first] = shown()
		if (first === undefined) throw new Error('stage was not checked')
		expect(first).toMatchObject({ shown_from: w.clock.now, shown_until: null })

		w.clock.now += 60
		expect(await deploy(w, 'stage', WIDENS)).toBe('succeeded')
		expect(await job(w, WIDENS)).toEqual({ status: 'checked', posted: 1 })
		const replacedAt = w.clock.now
		expect(shown()).toEqual([{ ...first, shown_until: replacedAt }, { id: expect.any(String), shown_from: replacedAt, shown_until: null }])

		// stage returns to `BASE`: the first row is held, but GitHub shows the second, so the job posts the first again.
		w.clock.now += 60
		expect(await deploy(w, 'stage', UNCHANGED)).toBe('succeeded')
		w.posted.splice(0)
		expect(await job(w, WIDENS)).toEqual({ status: 'checked', posted: 1 })
		expect(w.posted).toMatchObject([{ method: 'update', input: { name: 'fabrika access (stage)' } }])
		expect(shown()).toEqual([
			{ id: expect.not.stringMatching(first.id), shown_from: replacedAt, shown_until: w.clock.now },
			{ id: first.id, shown_from: w.clock.now, shown_until: null },
		])
	})

	test('a head that cannot be read is posted over the check run, so the row it replaced is no longer shown', async () => {
		const w = await world()
		await job(w, WIDENS)
		w.clock.now += 60
		expect(await deploy(w, 'stage', WIDENS)).toBe('succeeded')
		w.unreadable = true
		await job(w, WIDENS)
		const rows = w.sqlite.query<{ shown_until: number | null }, []>("SELECT shown_until FROM pull_request_access_checks WHERE env = 'stage'").all()
		expect(rows).toEqual([{ shown_until: w.clock.now }])
	})

	test('one job at a time posts on a head and environment: a second one defers rather than race the record of what GitHub shows', async () => {
		const w = await world()
		// Keyed by the repository, not the application: every application with a `stage` posts the same check run name.
		const key = checkPostKey({ repo_url: 'https://github.com/Acme/notes.git' }, 'stage', WIDENS)
		expect(await slots(w).acquire(key, 'another-job', 60_000)).toBe(true)
		expect(await job(w, WIDENS)).toEqual({ status: 'deferred', posted: 1 })
		expect(w.posted.map((check) => check.input.name)).toEqual(['fabrika access (live)'])
		expect(w.logs).toContainEqual(expect.stringContaining('stage #7: deferred, another check of this head posts on it now'))
		await slots(w).release(key, 'another-job')
		w.slotClock.now += 60_000
		expect(await job(w, WIDENS)).toEqual({ status: 'checked', posted: 1 })
	})

	test('a post that outran its lease records nothing as shown: another job may have posted over it meanwhile', async () => {
		const w = await world()
		w.duringPost = async (input) => {
			if (input.name !== 'fabrika access (stage)') return
			w.duringPost = null
			w.slotClock.now += 3 * 60_000
			expect(await slots(w).acquire(checkPostKey({ repo_url: 'github.com/acme/notes' }, 'stage', WIDENS), 'another-job', 60_000)).toBe(true)
		}
		expect(await job(w, WIDENS)).toEqual({ status: 'checked', posted: 2 })
		const rows = w.sqlite.query<{ env: string; shown_from: number | null }, []>(
			'SELECT env, shown_from FROM pull_request_access_checks WHERE check_run_id IS NOT NULL ORDER BY env',
		).all()
		expect(rows).toEqual([{ env: 'live', shown_from: w.clock.now }, { env: 'stage', shown_from: null }])
	})

	test('a check whose post lease stays taken is dropped after its deferrals', async () => {
		const w = await world()
		expect(await slots(w).acquire(checkPostKey({ repo_url: 'github.com/acme/notes' }, 'stage', WIDENS), 'another-job', 60 * 60_000)).toBe(true)
		const result = await checkJob(w, { ...message(WIDENS), deferrals: CHECK_MAX_DEFERRALS })
		expect(result).toEqual({ status: 'dropped', posted: 1 })
	})

	test('a check whose name another application of the repository shares is posted, but never recorded as shown', async () => {
		const w = await world()
		await job(w, WIDENS)
		const shownFrom = () =>
			w.sqlite.query<{ shown_from: number | null; shown_until: number | null }, []>(
				"SELECT shown_from, shown_until FROM pull_request_access_checks WHERE app_id = 'notes' AND env = 'stage' ORDER BY created_at, id",
			).all()
		expect(shownFrom()).toEqual([{ shown_from: w.clock.now, shown_until: null }])
		// Another application of the repository gains a `stage`: its check run would carry the same name.
		await w.db.registry.createApp({
			id: 'notes-admin',
			repoUrl: 'github.com/acme/Notes.git',
			githubConnectionId: 'connection-a',
			githubInstallationId: 42,
		})
		await w.db.registry.upsertAppEnv({
			appId: 'notes-admin',
			env: 'stage',
			triggerRef: 'refs/heads/admin',
			namespaceId: null,
			provider: 'harbor',
			providerTargetJson: ENVELOPE,
			providerArtifactJson: ENVELOPE,
		})
		w.clock.now += 60
		w.slotClock.now += 60_000
		expect(await deploy(w, 'stage', WIDENS)).toBe('succeeded')
		expect(await job(w, WIDENS)).toEqual({ status: 'checked', posted: 1 })
		expect(shownFrom()).toEqual([{ shown_from: w.clock.now - 60, shown_until: w.clock.now }, { shown_from: null, shown_until: null }])
	})

	test('a post that fails releases its claim, so the retried job posts it', async () => {
		const w = await world()
		w.failNextPost = true

		await expect(job(w, WIDENS)).rejects.toThrow('GitHub App request failed')
		expect(await job(w, WIDENS)).toEqual({ status: 'checked', posted: 2 })
		expect(w.posted.map((check) => check.input.name).sort()).toEqual(['fabrika access (live)', 'fabrika access (stage)'])
	})

	test('a claim its job never posted is taken over once it is stale, not before', async () => {
		const w = await world()
		const stage = await w.db.registry.getAppEnv('notes', 'stage')
		if (stage === null) throw new Error('no stage')
		expect(
			await w.db.pullRequestAccessChecks.claim({
				id: 'claim-1',
				app_id: 'notes',
				env: 'stage',
				head_sha: WIDENS,
				baseline_digest: snapshotDigest(approvedSnapshot(stage).snapshot),
				candidate_digest: null,
				outcome: 'widening',
				pull_number: 7,
				result: IN_FLIGHT,
			}),
		).toBe(true)

		await job(w, WIDENS)
		expect(w.posted.map((check) => check.input.name)).toEqual(['fabrika access (live)'])

		w.clock.now += 16 * 60
		w.posted.length = 0
		expect(await job(w, WIDENS)).toEqual({ status: 'checked', posted: 1 })
		expect(w.posted.map((check) => check.input.name)).toEqual(['fabrika access (stage)'])
	})

	test('a re-run computes the head again and replaces its check run, at the same baseline or a new one', async () => {
		const w = await world()
		await job(w, WIDENS)
		const first = w.posted.splice(0)
		const runOf = (name: string, posted: readonly PostedCheck[]) => posted.find((check) => check.input.name === name)

		// Same baseline: a plain redelivery posts nothing, a re-run replaces both runs.
		expect(await job(w, WIDENS)).toEqual({ status: 'skipped', posted: 0 })
		expect(await job(w, WIDENS, true)).toEqual({ status: 'checked', posted: 2 })
		expect(w.posted.every((check) => check.method === 'update')).toBe(true)
		expect(runOf('fabrika access (stage)', w.posted)?.id).toBe(runOf('fabrika access (stage)', first)?.id)
		w.posted.length = 0

		// A new baseline on `stage`: the re-run reads it.
		expect(await deploy(w, 'stage', WIDENS)).toBe('succeeded')
		expect(await job(w, WIDENS, true)).toEqual({ status: 'checked', posted: 2 })
		expect(runOf('fabrika access (stage)', w.posted)).toMatchObject({
			method: 'update',
			id: runOf('fabrika access (stage)', first)?.id,
			input: { conclusion: 'success', title: 'No access change on stage' },
		})
	})

	test('a re-run of a head that cannot be read now keeps the check it has and its row', async () => {
		const w = await world()
		await job(w, WIDENS)
		w.posted.length = 0
		const before = await w.db.pullRequestAccessChecks.listForHead('notes', 'stage', WIDENS)

		w.unreadable = true
		expect(await job(w, WIDENS, true)).toEqual({ status: 'checked', posted: 0 })
		expect(w.posted).toEqual([])
		expect(await w.db.pullRequestAccessChecks.listForHead('notes', 'stage', WIDENS)).toEqual(before)
	})

	test('a re-run records what it computed again on the row it replaces', async () => {
		const w = await world()
		await job(w, WIDENS)
		const [row] = await w.db.pullRequestAccessChecks.listForHead('notes', 'stage', WIDENS)
		if (row === undefined) throw new Error('no row')
		w.sqlite.query(`UPDATE pull_request_access_checks SET outcome = 'none', candidate_digest = 'sha256:old' WHERE id = ?`).run(row.id)

		await job(w, WIDENS, true)
		expect(await w.db.pullRequestAccessChecks.listForHead('notes', 'stage', WIDENS)).toEqual([
			{ ...row, outcome: 'widening', candidate_digest: row.candidate_digest },
		])
	})

	test('a re-run while a claim is in flight leaves that environment to the claiming job', async () => {
		const w = await world()
		const stage = await w.db.registry.getAppEnv('notes', 'stage')
		if (stage === null) throw new Error('no stage')
		await w.db.pullRequestAccessChecks.claim({
			id: 'claim-1',
			app_id: 'notes',
			env: 'stage',
			head_sha: WIDENS,
			baseline_digest: snapshotDigest(approvedSnapshot(stage).snapshot),
			candidate_digest: null,
			outcome: 'widening',
			pull_number: 7,
			result: IN_FLIGHT,
		})

		expect(await job(w, WIDENS, true)).toEqual({ status: 'checked', posted: 1 })
		expect(w.posted.map((check) => check.input.name)).toEqual(['fabrika access (live)'])
	})

	test('a refused head whose files carry a secret-shaped string shows and logs only the code', async () => {
		const w = await world()

		await job(w, LEAKS)

		expect(w.posted.length).toBeGreaterThan(0)
		for (const check of w.posted) {
			expect(check.input.conclusion).toBe('failure')
			expect(JSON.stringify(check.input)).not.toContain(SECRET)
		}
		expect(w.logs.join('\n')).not.toContain(SECRET)
	})

	test('a head that cannot be read is neutral "not checked", and the next delivery reads it again', async () => {
		const w = await world()
		w.unreadable = true

		expect(await job(w, WIDENS)).toEqual({ status: 'checked', posted: 2 })
		for (const check of w.posted) {
			expect(check.input).toMatchObject({ conclusion: 'neutral', title: 'Access not checked: the commit could not be read' })
			// No result is kept for an unread head, so its link opens the environment's access rather than an empty page.
			expect(check.input.detailsUrl).toStartWith(`${CONSOLE}/apps/notes/access/`)
		}
		const unread = w.posted.splice(0)

		w.unreadable = false
		expect(await job(w, WIDENS)).toEqual({ status: 'checked', posted: 2 })
		// No row was kept for an unread head, so it is created again rather than replaced.
		expect(w.posted.map((check) => check.input.conclusion)).toEqual(['neutral', 'neutral'])
		expect(w.posted.every((check) => check.method === 'create' && !unread.some((before) => before.id === check.id))).toBe(true)
	})

	test('a Checks token GitHub refuses records awaiting acceptance and posts nothing; the deploy still succeeds', async () => {
		const w = await world()
		w.sqlite.query(`UPDATE github_source_connections_keyed SET check_runs = 'on'`).run()
		w.accepted = false

		expect(await job(w, WIDENS)).toEqual({ status: 'not_accepted', posted: 0 })

		expect(w.posted).toEqual([])
		expect(await checkRuns(w)).toBe('awaiting_acceptance')
		expect(await w.db.pullRequestAccessChecks.listForHead('notes', 'stage', WIDENS)).toEqual([])
		expect(await deploy(w, 'stage', WIDENS)).toBe('succeeded')
	})

	test('a connection turned off, or an app bound elsewhere since the delivery, is skipped without a token', async () => {
		const w = await world()
		w.sqlite.query(`UPDATE github_source_connections_keyed SET check_runs = 'off'`).run()
		expect(await job(w, WIDENS)).toEqual({ status: 'skipped', posted: 0 })
		expect(await checkRuns(w)).toBe('off')

		w.sqlite.query(`UPDATE github_source_connections_keyed SET check_runs = 'on'`).run()
		w.sqlite.query(`UPDATE apps SET github_installation_id = 43 WHERE id = 'notes'`).run()
		expect(await job(w, WIDENS)).toEqual({ status: 'skipped', posted: 0 })
		expect(w.posted).toEqual([])
	})
})

describe('the console page of an access check', () => {
	const readerOf = (scope: ReturnType<typeof appScope>) => authWithPermissions([{ action: 'deploy.read', scope }])
	const page = (w: World, env: string, headSha: string, auth = readerOf(appScope('notes'))) =>
		getPullRequestAccessUseCase({ repositories: w.db, auth }, { appId: 'notes', env, headSha })

	test('answers the classification the check posted, on each compared environment', async () => {
		const w = await world()
		await job(w, WIDENS)

		const stage = await page(w, 'stage', WIDENS)
		expect(stage).toMatchObject({ appId: 'notes', env: 'stage', headSha: WIDENS, pullNumber: 7 })
		expect(stage.result).toMatchObject({ kind: 'classified', outcome: 'widening', protected: false, waits: false, deployedByMerge: true })
		expect(stage.result?.kind === 'classified' ? stage.result.changes.map((change) => change.line) : []).toContain(
			'New endpoint `site` (GET /site/*) for anyone, without signing in',
		)
		const live = await page(w, 'live', WIDENS, readerOf(envScope('live')))
		expect(live.result).toMatchObject({ kind: 'classified', outcome: 'widening', protected: true, deployedByMerge: false })
	})

	test('a refused head reads as its refusal; a re-run replaces what the page reads', async () => {
		const w = await world()
		await job(w, NO_CONTRACT)
		expect((await page(w, 'stage', NO_CONTRACT)).result).toMatchObject({ kind: 'refused' })

		await job(w, WIDENS)
		expect(await deploy(w, 'stage', WIDENS)).toBe('succeeded')
		await job(w, WIDENS, true)
		expect((await page(w, 'stage', WIDENS)).result).toMatchObject({ kind: 'classified', outcome: 'none', changes: [] })
	})

	test('is the same 404 without deploy.read at the coordinates, and for a head with no posted check', async () => {
		const w = await world()
		await job(w, WIDENS)

		for (
			const auth of [
				readerOf(appScope('other')),
				readerOf(envScope('preview')),
				authWithPermissions([{ action: 'app.manage', scope: appScope('notes') }]),
			]
		) {
			await expect(page(w, 'stage', WIDENS, auth)).rejects.toMatchObject({ httpStatus: 404, message: 'access check not found' })
		}
		await expect(page(w, 'stage', UNCHANGED)).rejects.toMatchObject({ httpStatus: 404, message: 'access check not found' })
		await expect(page(w, 'preview', WIDENS)).rejects.toMatchObject({ httpStatus: 404, message: 'access check not found' })
	})
})

describe('the access checks a publication refreshes', () => {
	const open = async (w: World, pullNumber: number, baseRef: string, headSha = WIDENS) => {
		w.clock.now += 1
		await w.db.openPullRequests.record({
			connection_id: 'connection-a',
			repo_url: 'github.com/acme/notes',
			pull_number: pullNumber,
			installation_id: 42,
			head_sha: headSha,
			base_ref: baseRef,
		})
	}
	const refreshed = (w: World) => w.queued.flatMap((queued) => ('kind' in queued && queued.kind === 'pull_request_access' ? [queued] : []))

	test('a publication of the environment a merge deploys re-posts the stale check of a pull request into its branch', async () => {
		const w = await world()
		await open(w, 7, 'main')
		await open(w, 8, 'preview', UNCHANGED)
		await job(w, WIDENS)
		const stale = w.posted.find((check) => check.input.name === 'fabrika access (stage)')
		w.posted.length = 0

		expect(await deploy(w, 'stage', WIDENS)).toBe('succeeded')

		// #8 merges into `preview`, whose environment did not publish, and `stage` is not protected.
		expect(refreshed(w)).toEqual([message(WIDENS)])
		expect(await job(w, WIDENS)).toEqual({ status: 'checked', posted: 1 })
		expect(w.posted).toMatchObject([{ method: 'update', id: stale?.id, input: { name: 'fabrika access (stage)', conclusion: 'success' } }])
	})

	test('a tag publication of the protected environment refreshes every open pull request, the newest first, at most 20', async () => {
		const w = await world()
		for (let pullNumber = 1; pullNumber <= REFRESHED_PULL_REQUESTS + 5; pullNumber++) {
			await open(w, pullNumber, pullNumber % 2 === 0 ? 'main' : 'feature')
		}

		// `live` deploys on `refs/tags/v*`: a pull request into `main` is compared with it only because it is protected.
		expect(await deploy(w, 'live', UNCHANGED)).toBe('succeeded')

		const numbers = refreshed(w).map((queued) => queued.pullNumber)
		expect(numbers).toHaveLength(REFRESHED_PULL_REQUESTS)
		expect(numbers).toEqual(Array.from({ length: REFRESHED_PULL_REQUESTS }, (_, index) => REFRESHED_PULL_REQUESTS + 5 - index))
	})

	test('a closed pull request, or a connection whose check is off, is not refreshed', async () => {
		const w = await world()
		await open(w, 7, 'main')
		await w.db.openPullRequests.close('connection-a', 'github.com/acme/notes', 7)
		expect(await deploy(w, 'stage', WIDENS)).toBe('succeeded')
		expect(refreshed(w)).toEqual([])

		await open(w, 9, 'main')
		w.sqlite.query(`UPDATE github_source_connections_keyed SET check_runs = 'off' WHERE connection_id = 'connection-a'`).run()
		expect(await deploy(w, 'stage', UNCHANGED)).toBe('succeeded')
		expect(refreshed(w)).toEqual([])
	})

	test('a queue that refuses the refresh does not fail the deploy', async () => {
		const w = await world()
		await open(w, 7, 'main')
		w.queueDown = true

		expect(await deploy(w, 'stage', WIDENS)).toBe('succeeded')
	})
})

type Queued = { visibleAt: number; attempts: number; job: PullRequestAccessJobMessage | 'deploy' }

/**
 * The Bun consumer over one queue: one job at a time, the earliest visible first. A throw is retried after
 * `PostgresJobConsumer`'s backoff until Control's four attempts (`DEPLOY_MAX_ATTEMPTS`) are spent; a deferred check is queued again as a fresh
 * message, as `runControlJob` does. Returns what ran, in order.
 */
async function drain(w: World, queue: Queued[]): Promise<string[]> {
	const order: string[] = []
	while (queue.length > 0) {
		queue.sort((left, right) => left.visibleAt - right.visibleAt)
		const next = queue.shift()
		if (next === undefined) break
		w.slotClock.now = Math.max(w.slotClock.now, next.visibleAt)
		if (next.job === 'deploy') {
			order.push('deploy')
			continue
		}
		const attempts = next.attempts + 1
		const result = await checkJob(w, next.job).catch(() => null)
		if (result === null) {
			order.push(`#${next.job.pullNumber} threw`)
			if (attempts < DEPLOY_MAX_ATTEMPTS) queue.push({ ...next, attempts, visibleAt: w.slotClock.now + Math.min(60_000, 1_000 * 2 ** attempts) })
			continue
		}
		if (result.status === 'deferred') {
			const deferred = { ...next.job, deferrals: (next.job.deferrals ?? 0) + 1 }
			queue.push({ visibleAt: w.slotClock.now + CHECK_SLOT_WAIT_S * 1000, attempts: 0, job: deferred })
			continue
		}
		order.push(`#${next.job.pullNumber} ${result.status}`)
	}
	return order
}

describe('the per-connection cap on running checks', () => {
	const burst = (w: World, size: number): Queued[] => [
		...Array.from({ length: size }, (_, index) => ({
			visibleAt: w.slotClock.now,
			attempts: 0,
			job: { ...message((index + 1).toString(16).padStart(40, '0')), pullNumber: index + 1 },
		})),
		{ visibleAt: w.slotClock.now, attempts: 0, job: 'deploy' as const },
	]

	for (const readMs of [0, 5 * 60_000]) {
		test(`a deploy queued behind a burst of checks waits for one of them, when a check takes ${readMs / 1000} s`, async () => {
			const w = await world()
			w.readMs = readMs

			const order = await drain(w, burst(w, 20))

			expect(order.slice(0, 2)).toEqual(['#1 checked', 'deploy'])
			// Every check of the burst is posted in the end, each head once, on both compared environments.
			expect(order.filter((entry) => entry.endsWith('checked'))).toHaveLength(20)
			expect(new Set(w.posted.map((check) => check.input.headSha)).size).toBe(20)
			expect(w.posted).toHaveLength(40)
		})
	}

	test('a check that always throws is retried in its own slot and abandoned with its retry budget, not deferred', async () => {
		const w = await world()
		w.failPosts = true

		const order = await drain(w, [{ visibleAt: w.slotClock.now, attempts: 0, job: message(WIDENS) }])

		expect(order).toEqual(Array.from({ length: DEPLOY_MAX_ATTEMPTS }, () => '#7 threw'))
	})

	test('a check whose connection slot stays taken is dropped after its deferrals, without reading the head', async () => {
		const w = await world()
		expect(await slots(w).acquire(checkSlotKey('connection-a'), 'another-check', 2 * 24 * 60 * 60_000)).toBe(true)

		const order = await drain(w, [{ visibleAt: w.slotClock.now, attempts: 0, job: { ...message(WIDENS), deferrals: CHECK_MAX_DEFERRALS - 1 } }])

		expect(order).toEqual(['#7 dropped'])
		expect(w.logs).toContain(`access check notes #7: dropped after ${CHECK_MAX_DEFERRALS} deferrals; the next delivery checks the head`)
		expect(w.posted).toEqual([])
	})

	test('a check whose connection slot is taken reads nothing and is queued again, counted, after the wait', async () => {
		const w = await world()
		const locks = new SqlDeployLocks(harnessDatabase(w.db))
		expect(await locks.acquire(checkSlotKey('connection-a'), 'another-check', 60_000)).toBe(true)
		const sent: { message: ControlJobMessage; delaySeconds: number | undefined }[] = []
		const env: Env = {
			DB: harnessDatabase(w.db),
			REPOSITORIES: w.db,
			ASSETS: { fetch: () => Promise.resolve(new Response('dashboard')) },
			RUN_LOGS: { put: () => Promise.resolve(), get: () => Promise.resolve(null), delete: () => Promise.resolve() },
			DEPLOY_QUEUE: {
				send(queued, options) {
					sent.push({ message: queued, delaySeconds: options?.delaySeconds })
					return Promise.resolve()
				},
			},
			COMMITS: {
				...commits(w),
				open: () => Promise.reject(new Error('a deferred check must not read its head')),
			},
			WAIT_UNTIL: () => {},
			ENVIRONMENT: 'local',
		}

		const result = await runControlJob(env, provider(WIDENS), { ...message(WIDENS), deferrals: 2 })

		expect(result).toEqual({ kind: 'pull_request_access', appId: 'notes', pullNumber: 7, status: 'deferred', posted: 0 })
		expect(sent).toEqual([{ message: { ...message(WIDENS), deferrals: 3 }, delaySeconds: CHECK_SLOT_WAIT_S }])
		expect(w.posted).toEqual([])
		// Another connection's checks are not held back by this one's.
		expect(await locks.acquire(checkSlotKey('connection-b'), 'its-check', 60_000)).toBe(true)
	})

	test('the job decoder carries the deferral count up to the cap, and refuses one outside it', () => {
		for (const deferrals of [1, CHECK_MAX_DEFERRALS]) {
			expect(decodeControlJobMessage({ ...message(WIDENS), deferrals })).toEqual({ ...message(WIDENS), deferrals })
		}
		for (const deferrals of [0, CHECK_MAX_DEFERRALS + 1, 1.5]) {
			expect(() => decodeControlJobMessage({ ...message(WIDENS), deferrals })).toThrow('pull request access job payload is invalid')
		}
	})

	test('a check that throws keeps the slot for the cool-down from another check, and frees it after', async () => {
		const w = await world()
		w.failNextPost = true

		await expect(job(w, WIDENS)).rejects.toThrow('GitHub App request failed')
		expect(await checkJob(w, { ...message(EXPORTS), pullNumber: 9 })).toEqual({ status: 'deferred', posted: 0 })

		w.slotClock.now += CHECK_SLOT_COOLDOWN_MS
		expect(await checkJob(w, { ...message(EXPORTS), pullNumber: 9 })).toEqual({ status: 'checked', posted: 2 })
	})
})
