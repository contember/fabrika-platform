// GitHub reviews as plan evidence (ADR-0050 §5, D5): a deploy whose lines no entry covers imports the approving review
// of a linked person with `access.approve` as an approved plan of the reviewed change, once; every doubt leaves the run
// parked.

import type { AuthContext } from '@fabrika/auth'
import { permits } from '@fabrika/auth-core'
import { type ApprovalPolicy, type ApprovalSettings, STRICT_POLICY, STRICT_SETTINGS } from '@fabrika/control-contract'
import {
	type GitHubMergedPullRequest,
	type GitHubPullRequestReview,
	type GitHubPullRequestReviewsClient,
	GitHubRequestError,
} from '@fabrika/github-app'
import type { GitHubReviewerDto } from '@fabrika/iam-contract'
import type { BlobStore } from '@fabrika/platform'
import type { ControlProvider } from '@fabrika/provider-contract'
import type { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { type RunsUseCaseContext, triggerDeployUseCase } from '../api/runs'
import { type ApprovalUseCaseContext, completeApprovalUseCase } from '../approval/api'
import { type ApprovalPlanContext, getApprovalPlanUseCase } from '../approval/plans/api'
import { type GitHubReviewImportDeps, gitHubReviewImporter, type GitHubReviewImportInput, importGitHubReviews } from '../approval/plans/github'
import { planCommitReader } from '../approval/plans/read'
import { parseClassification } from '../approval/publish'
import { iamPasskeyStepUp } from '../approval/step-up'
import type { ControlRepositories } from '../db'
import type { CommitSource } from '../github/source/commit-files'
import { executeDeploy, type RunDeps } from '../run-lifecycle'
import { VaultSecretResolver } from '../secret-resolver'
import { memoryCommits } from './helpers/commits'
import { BASE, edited } from './helpers/contracts'
import { createHarness } from './helpers/harness'
import { makeFakeLock } from './helpers/lock'
import { consoleTokenHeaders, type FakePasskeyIam, fakePasskeyIam, protectAsConsole } from './helpers/passkeys'

const ORIGIN = 'https://console.example.test'
const ENVELOPE = JSON.stringify({ provider: 'harbor', version: 1, payload: {} })
const DAY = 86_400
/** What prod runs: `BASE`. */
const RUNNING = 'c'.repeat(40)
/** The merge commit of pull request #7 on main, holding its change. */
const MERGED = 'a'.repeat(40)
/** The pull request's head, which its reviewer approved. */
const HEAD = 'd'.repeat(40)
/** An earlier head of the same pull request, with another change. */
const EARLIER = 'e'.repeat(40)
interface FirstParent {
	readonly parent: string
	/** Its merge base with a reviewed commit. */
	readonly mergeBase: string
	/** Where that merge base lies against `RUNNING`, the merge base the reviewer's diff showed. */
	readonly status: 'ahead' | 'behind' | 'diverged'
}

/** First parents a merge commit may name. */
const PARENTS: { readonly ancient: FirstParent; readonly crossed: FirstParent; readonly later: FirstParent } = {
	/** Older than the pull request's base, as a merge commit pushed by hand may name. */
	ancient: { parent: 'f'.repeat(40), mergeBase: 'f'.repeat(40), status: 'behind' },
	/** A criss-cross: the merge base GitHub names is neither before nor after `RUNNING`. */
	crossed: { parent: '9'.repeat(40), mergeBase: '8'.repeat(40), status: 'diverged' },
	/** The base as it merged moved past `RUNNING`: its merge base descends from it. */
	later: { parent: '7'.repeat(40), mergeBase: '6'.repeat(40), status: 'ahead' },
}
const AUTHOR = 100
const ADA = 200
const BOB = 300

/** `editor` gains `notes.delete`: one `role-actions` line. */
const EDITOR_DELETES = edited("editor: { grants: ['notes.read', 'notes.write']", "editor: { grants: ['notes.read', 'notes.write', 'notes.delete']")
/** `editor` trades `notes.write` for `notes.delete`: the same subject, another result. */
const EDITOR_TRADES = edited("editor: { grants: ['notes.read', 'notes.write']", "editor: { grants: ['notes.read', 'notes.delete']")

const PLAN_ROLES: ApprovalPolicy = { ...STRICT_POLICY, 'role-actions': 'plan' }
const COUNTS_REVIEWS: ApprovalSettings = { ...STRICT_SETTINGS, planEvidence: 'console+github' }

interface World {
	readonly db: ControlRepositories
	readonly sqlite: Database
	readonly iam: FakePasskeyIam
	readonly contracts: Map<string, string>
	/** Each run's log as last written, by key: the writer puts the whole log on every flush. */
	readonly logs: Map<string, string>
	/** GitHub calls made, as `<method> <argument>`. */
	readonly calls: string[]
	reviews: GitHubPullRequestReview[]
	/** IAM's linked people, by GitHub user id. */
	readonly people: Map<number, GitHubReviewerDto>
	/** Pull request #7 as GitHub answers it. */
	pull: GitHubMergedPullRequest
	/** GitHub has more reviews of pull request #7 than Control reads. */
	reviewsTruncated: boolean
	/** IAM's reviewer lookup fails. */
	iamDown: boolean
	/** Whether GitHub associates the merge commit with pull request #7 yet; it does so some time after the merge. */
	associated: boolean
	/** The merge commit's subject. */
	mergeSubject: string
	/** The merge commit's first parent. */
	mergeParent: string
	/** When pull request #7's base branch was changed or force-pushed, as unix seconds. */
	baseMoves: number[]
	/** The deployed range's commit count as GitHub reports it; more than it lists means the list was cut. */
	rangeTotal: number | null
	/** Every GitHub read fails with this status. */
	githubDown: number | null
	now: number
}

async function world(settings: ApprovalSettings = COUNTS_REVIEWS): Promise<World> {
	const clock = { now: Math.floor(Date.now() / 1000) }
	const { db, sqlite } = createHarness(() => clock.now)
	const w: World = {
		db,
		sqlite,
		iam: fakePasskeyIam(['p-ada']),
		contracts: new Map([[MERGED, EDITOR_DELETES], [HEAD, EDITOR_DELETES], [EARLIER, EDITOR_TRADES]]),
		logs: new Map(),
		calls: [],
		reviews: [review(1, ADA, 'APPROVED', HEAD)],
		people: new Map([[ADA, reviewer(ADA, 'p-ada')], [BOB, reviewer(BOB, 'p-bob')], [AUTHOR, reviewer(AUTHOR, 'p-carol')]]),
		pull: PULL,
		associated: true,
		mergeSubject: 'Merge pull request #7 from acme/editor-deletes',
		mergeParent: RUNNING,
		reviewsTruncated: false,
		iamDown: false,
		baseMoves: [],
		rangeTotal: null,
		githubDown: null,
		get now() {
			return clock.now
		},
		set now(value) {
			clock.now = value
		},
	}
	sqlite.query(`INSERT INTO github_source_connections_keyed (
		connection_id, app_id, app_slug, app_html_url, app_owner, app_name, app_public,
		app_credential_ref, webhook_url, webhook_secret_ref, installation_id,
		installation_account_login, installation_selection, verified_repositories_json,
		requested_repositories_json, connected_by, connected_at, verified_at, version,
		app_events_json, app_checks, check_runs
	) VALUES ('connection-a', '11', 'acme-fabrika', 'https://github.com/apps/acme-fabrika', 'acme', 'acme-fabrika', 0,
		'vault:credential', 'https://control.test/webhooks/github/connection-a', 'vault:webhook', 42,
		'acme', 'all', '[]', '[]', 'test', 1, 1, 1, '["push","pull_request"]', 0, 'off')`).run()
	await db.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes', githubConnectionId: 'connection-a', githubInstallationId: 42 })
	await db.registry.upsertAppEnv({
		appId: 'notes',
		env: 'prod',
		domain: 'prod.notes.example.test',
		triggerRef: 'refs/heads/main',
		namespaceId: null,
		provider: 'harbor',
		providerTargetJson: ENVELOPE,
		providerArtifactJson: ENVELOPE,
	})
	await protectAsConsole(approvals(w), { appId: 'notes', env: 'prod', protected: true, policy: PLAN_ROLES, settings }, 'p-ada')
	return w
}

function review(id: number, user: number, state: GitHubPullRequestReview['state'], commitSha: string, type = 'User'): GitHubPullRequestReview {
	return { id: 9_000_000_000 + id, reviewer: { id: user, login: `user-${user}`, type }, state, commitSha, submittedAt: 1_700_000_000 + id }
}

function reviewer(githubUserId: number, principalId: string, approves = true): GitHubReviewerDto {
	return {
		githubUserId,
		principalId,
		label: `${principalId}@example.test`,
		permissions: [
			{ action: 'deploy.*', scope: null, source: 'grant' },
			...(approves ? [{ action: 'access.approve', scope: null, source: 'grant' as const }] : []),
		],
	}
}

const PULL: GitHubMergedPullRequest = {
	number: 7,
	repositoryId: 4242,
	authorId: AUTHOR,
	authorLogin: 'user-100',
	baseRef: 'main',
	baseSha: RUNNING,
	headSha: HEAD,
	mergeCommitSha: MERGED,
	mergedAt: 1_700_000_100,
}

/** GitHub as main holds it: `RUNNING`, then pull request #7 merged as `MERGED`, branched from `RUNNING`. */
function github(w: World): GitHubPullRequestReviewsClient {
	const down = () => {
		if (w.githubDown !== null) throw new GitHubRequestError(w.githubDown)
	}
	return {
		compareRange: (base, head) => {
			w.calls.push(`compare ${base.slice(0, 1)}...${head.slice(0, 1)}`)
			down()
			const known = Object.values(PARENTS)
			const against = known.find(({ mergeBase }) => base === RUNNING && head === mergeBase)
			if (against !== undefined) return Promise.resolve({ status: against.status, mergeBaseSha: RUNNING, commits: [], totalCommits: 0 })
			const commits = head === MERGED
				? [{ sha: MERGED, parents: [w.mergeParent], subject: w.mergeSubject }]
				: [{ sha: head, parents: [RUNNING], subject: 'Change' }]
			return Promise.resolve({
				status: 'ahead',
				mergeBaseSha: known.find(({ parent }) => parent === base)?.mergeBase ?? RUNNING,
				commits,
				totalCommits: w.rangeTotal ?? commits.length,
			})
		},
		mergedPullRequestsOf: (sha) => {
			w.calls.push(`pulls ${sha.slice(0, 1)}`)
			down()
			return Promise.resolve(sha === MERGED && w.associated ? [w.pull] : [])
		},
		mergedPullRequest: (number) => {
			w.calls.push(`pull ${number}`)
			down()
			return Promise.resolve(number === w.pull.number ? w.pull : null)
		},
		reviews: (number) => {
			w.calls.push(`reviews ${number}`)
			down()
			return Promise.resolve({ reviews: w.reviews, truncated: w.reviewsTruncated })
		},
		baseChanges: (number) => {
			w.calls.push(`timeline ${number}`)
			down()
			return Promise.resolve({ at: w.baseMoves, truncated: false })
		},
	}
}

function commits(w: World): CommitSource {
	return {
		...memoryCommits(),
		open: (input) => memoryCommits({ 'fabrika.contract.ts': w.contracts.get(input.commitSha) ?? BASE }).open(input),
		requestedCommit: () => Promise.resolve({ message: 'Change', merged: true }),
	}
}

function provider(commit: { sha: string }): ControlProvider {
	return {
		id: 'harbor',
		normalizeRegistration: (input) => input,
		applicationRoot: () => '',
		source: { binding: 'connection' },
		resolveSource: () => Promise.resolve({ commitSha: commit.sha }),
		deploy: () => Promise.resolve({ state: 'succeeded' }),
	}
}

function importDeps(w: World): GitHubReviewImportDeps {
	return {
		repositories: w.db,
		openReviews: () => Promise.resolve(github(w)),
		reviewers: (ids) => w.iamDown ? Promise.reject(new Error('IAM is down')) : Promise.resolve(ids.flatMap((id) => w.people.get(id) ?? [])),
		readCommit: planCommitReader({ repositories: w.db, provider: provider({ sha: MERGED }), commits: commits(w) }),
		now: () => w.now,
	}
}

function deps(w: World, sha: string): RunDeps {
	const logs: Pick<BlobStore, 'put'> = {
		put: (key, body) => {
			if (typeof body === 'string') w.logs.set(key, body)
			return Promise.resolve()
		},
	}
	return {
		repositories: w.db,
		provider: provider({ sha }),
		secrets: new VaultSecretResolver({}),
		lock: makeFakeLock(w.db),
		queue: { send: () => Promise.resolve() },
		logs,
		runLogs: { put: logs.put, get: () => Promise.resolve(null) },
		commits: commits(w),
		githubReviews: gitHubReviewImporter(importDeps(w)),
	}
}

function person(id = 'p-ada'): AuthContext {
	const grants = [{ action: 'deploy.*', scope: null }, { action: 'access.approve', scope: null }].map((grant) => ({
		...grant,
		source: 'grant' as const,
	}))
	return {
		ok: true,
		principal: { id, type: 'user', label: `${id}@example.test` },
		can: (action, scope) => permits(grants, action, scope),
		scopedTo: () => null,
		audit: () => Promise.resolve(),
	}
}

function consoleRequest(principalId: string): Request {
	return new Request(`${ORIGIN}/api/rpc`, {
		method: 'POST',
		headers: { Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin', ...consoleTokenHeaders(principalId) },
	})
}

function approvals(w: World): ApprovalUseCaseContext {
	const console = consoleRequest('p-ada')
	const stepUp = iamPasskeyStepUp(w.iam.gateway, console)
	return {
		repositories: w.db,
		auth: person(),
		queue: { send: () => Promise.resolve() },
		lock: makeFakeLock(w.db),
		request: console,
		now: () => w.now,
		...(stepUp === null ? {} : { stepUp }),
	}
}

function plans(w: World): ApprovalPlanContext {
	return { repositories: w.db, auth: person(), admission: { request: consoleRequest('p-ada') }, consoleOrigin: ORIGIN, now: () => w.now }
}

function runs(w: World): RunsUseCaseContext {
	return {
		repositories: w.db,
		queue: { send: () => Promise.resolve() },
		logs: { get: () => Promise.resolve(null) },
		cancel: () => Promise.resolve(),
		auth: person(),
		admission: { request: consoleRequest('p-ada') },
		commits: commits(w),
		consoleOrigin: ORIGIN,
	}
}

async function deploy(w: World, sha: string, approve = false): Promise<{ runId: string; status: string }> {
	const created = await triggerDeployUseCase(runs(w), { appId: 'notes', env: 'prod', ref: sha })
	const result = await executeDeploy(deps(w, sha), { runId: created.id })
	if (result.status !== 'awaiting_approval' || !approve) return result
	const row = await w.db.runs.getRun(created.id)
	const classification = parseClassification(await w.db.runs.document(row?.classification_json ?? ''))
	await completeApprovalUseCase(approvals(w), {
		runId: created.id,
		decision: 'approve',
		candidateDigest: classification.candidateDigest,
		baselineDigest: classification.baselineDigest,
	})
	return executeDeploy(deps(w, sha), { runId: created.id })
}

/** prod runs `RUNNING`, approved by a person. */
async function published(w: World): Promise<void> {
	expect((await deploy(w, RUNNING, true)).status).toBe('succeeded')
	w.calls.length = 0
	w.logs.clear()
}

describe('an approving GitHub review of a linked person approves the plan of the change it reviewed', () => {
	test('the deploy of the merge commit imports the review and publishes; the entry is consumed and the review never imported again', async () => {
		const w = await world()
		await published(w)
		// A comment after the approval does not undo it.
		w.reviews = [review(1, ADA, 'APPROVED', HEAD), review(2, ADA, 'COMMENTED', HEAD)]
		const deployed = await deploy(w, MERGED)
		expect(deployed.status).toBe('succeeded')
		expect(logLines(w).some((line) => line.includes("imported user-200's approving review of pull request #7"))).toBe(true)
		const [planId] = githubPlans(w)
		if (planId === undefined) throw new Error('no plan was imported')
		const dto = await getApprovalPlanUseCase(plans(w), planId)
		expect(dto).toMatchObject({
			state: 'approved',
			commitSha: HEAD,
			requester: { principal: { id: `github:${AUTHOR}`, type: 'github', label: 'user-100' }, credential: 'github', personId: null },
			decision: { principalId: 'p-ada' },
			expiresAt: w.now + 30 * DAY,
			githubReview: {
				repositoryId: '4242',
				reviewId: '9000000001',
				pullNumber: 7,
				baseSha: RUNNING,
				reviewedSha: HEAD,
				reviewer: { principalId: 'p-ada', githubUserId: String(ADA), login: 'user-200' },
			},
		})
		expect(dto.entries).toEqual([{ subject: 'role:editor', state: 'consumed', consumedByRunId: deployed.runId }])
		// The tombstone: the same review is not imported again, whatever its entry became.
		expect(await importGitHubReviews(importDeps(w), await importInput(w, deployed.runId))).toBe(0)
		expect(githubPlans(w)).toHaveLength(1)
		// Only for this environment: another one imports the same review once of its own.
		expect(await w.db.approvalPlans.importedReviews('notes', 'prod', ['9000000001'])).toEqual(new Set(['9000000001']))
		expect(await w.db.approvalPlans.importedReviews('notes', 'stage', ['9000000001'])).toEqual(new Set())
	})

	test('a review of the pull request author, a bot, an unlinked account or a person without access.approve counts for nothing', async () => {
		const cases: { readonly name: string; readonly setup: (w: World) => void }[] = [
			{ name: 'author', setup: (w) => (w.reviews = [review(1, AUTHOR, 'APPROVED', HEAD)]) },
			{ name: 'bot', setup: (w) => (w.reviews = [review(1, ADA, 'APPROVED', HEAD, 'Bot')]) },
			{
				name: 'unlinked',
				setup: (w) => {
					w.people.delete(ADA)
				},
			},
			{ name: 'no access.approve', setup: (w) => w.people.set(ADA, reviewer(ADA, 'p-ada', false)) },
			{ name: 'dismissed', setup: (w) => (w.reviews = [{ ...review(1, ADA, 'APPROVED', HEAD), state: 'DISMISSED' }]) },
			{ name: 'later changes requested', setup: (w) => (w.reviews = [review(1, ADA, 'APPROVED', HEAD), review(2, ADA, 'CHANGES_REQUESTED', HEAD)]) },
		]
		for (const { name, setup } of cases) {
			const w = await world()
			await published(w)
			setup(w)
			expect({ name, status: (await deploy(w, MERGED)).status }).toEqual({ name, status: 'awaiting_approval' })
			expect({ name, plans: githubPlans(w) }).toEqual({ name, plans: [] })
		}
	})

	test('a pull request merged into another branch than the environment deploys, or a range longer than Control reads, counts no review', async () => {
		const other = await world()
		await published(other)
		other.pull = { ...PULL, baseRef: 'release' }
		expect((await deploy(other, MERGED)).status).toBe('awaiting_approval')
		expect(logLines(other)).toContainEqual(expect.stringContaining('pull request #7 merged into `release`, not `refs/heads/main`'))
		expect(other.calls).not.toContain('reviews 7')
		const long = await world()
		await published(long)
		long.rangeTotal = 400
		expect((await deploy(long, MERGED)).status).toBe('awaiting_approval')
		expect(logLines(long)).toContainEqual(expect.stringContaining('the deployed range holds 400 commits, more than Control reads'))
		expect(long.calls).not.toContain('pulls a')
	})

	test("a review submitted before the pull request's base branch moved counts for nothing; one after it counts", async () => {
		const moved = await world()
		await published(moved)
		// review(1) was submitted at 1_700_000_001; the base was retargeted or force-pushed after it.
		moved.baseMoves = [1_600_000_000, 1_700_000_050]
		expect((await deploy(moved, MERGED)).status).toBe('awaiting_approval')
		expect(logLines(moved)).toContainEqual(
			expect.stringContaining("pull request #7's base branch moved after 1 approving review(s), which do not count"),
		)
		expect(githubPlans(moved)).toEqual([])
		const before = await world()
		await published(before)
		before.baseMoves = [1_600_000_000]
		expect((await deploy(before, MERGED)).status).toBe('succeeded')
	})

	test('where the requester may not approve, a review counts only when the author is a known other person', async () => {
		const own: ApprovalSettings = { ...COUNTS_REVIEWS, requesterMayApprove: { ...COUNTS_REVIEWS.requesterMayApprove, 'role-actions': false } }
		const other = await world(own)
		await published(other)
		expect((await deploy(other, MERGED)).status).toBe('succeeded')
		const unlinked = await world(own)
		await published(unlinked)
		unlinked.people.delete(AUTHOR)
		expect((await deploy(unlinked, MERGED)).status).toBe('awaiting_approval')
		expect(logLines(unlinked)).toContainEqual(expect.stringContaining('its author is linked to no person, so no review counts'))
		const same = await world(own)
		await published(same)
		same.people.set(AUTHOR, reviewer(AUTHOR, 'p-ada'))
		expect((await deploy(same, MERGED)).status).toBe('awaiting_approval')
		expect(logLines(same)).toContainEqual(expect.stringContaining("user-200 is the author's person"))
		expect([...githubPlans(unlinked), ...githubPlans(same)]).toEqual([])
		// Another person's approval counts although the author's own person approved later.
		const both = await world(own)
		await published(both)
		both.people.set(AUTHOR, reviewer(AUTHOR, 'p-ada'))
		both.reviews = [review(1, BOB, 'APPROVED', HEAD), review(2, ADA, 'APPROVED', HEAD)]
		expect((await deploy(both, MERGED)).status).toBe('succeeded')
		expect(logLines(both)).toContainEqual(expect.stringContaining("imported user-300's approving review of pull request #7"))
		// The author's own person approved the head; another person's earlier review is tried next and imported.
		const fallback = await world(own)
		await published(fallback)
		fallback.people.set(AUTHOR, reviewer(AUTHOR, 'p-ada'))
		fallback.reviews = [review(1, BOB, 'APPROVED', EARLIER), review(2, ADA, 'APPROVED', HEAD)]
		expect((await deploy(fallback, MERGED)).status).toBe('awaiting_approval')
		expect(logLines(fallback)).toContainEqual(expect.stringContaining("user-200 is the author's person"))
		expect(logLines(fallback)).toContainEqual(expect.stringContaining("imported user-300's approving review of pull request #7"))
	})

	test('a merge commit GitHub has not associated yet is read by the pull request its subject names, which must name it back', async () => {
		const late = await world()
		await published(late)
		late.associated = false
		expect((await deploy(late, MERGED)).status).toBe('succeeded')
		expect(late.calls).toContain('pull 7')
		const squash = await world()
		await published(squash)
		squash.associated = false
		squash.mergeSubject = 'Let editors delete notes (#7)'
		expect((await deploy(squash, MERGED)).status).toBe('succeeded')
		// A subject is only a hint: a pull request whose merge commit is another counts for nothing.
		const forged = await world()
		await published(forged)
		forged.associated = false
		forged.pull = { ...PULL, mergeCommitSha: EARLIER }
		expect((await deploy(forged, MERGED)).status).toBe('awaiting_approval')
		expect(forged.calls).not.toContain('reviews 7')
		const silent = await world()
		await published(silent)
		silent.associated = false
		silent.mergeSubject = 'Let editors delete notes'
		expect((await deploy(silent, MERGED)).status).toBe('awaiting_approval')
		expect(silent.calls).not.toContain('pull 7')
		// `#0` names no pull request; it neither reads one nor fails the import.
		const zero = await world()
		await published(zero)
		zero.associated = false
		zero.mergeSubject = 'wip (#0)'
		expect((await deploy(zero, MERGED)).status).toBe('awaiting_approval')
		expect(zero.calls).not.toContain('pull 0')
		expect(logLines(zero).some((line) => line.includes('could not be imported'))).toBe(false)
	})

	test('the plan starts where the diff started, later only when the merge commit provably moved it later', async () => {
		const startOf = async (mergeParent: string): Promise<string | undefined> => {
			const w = await world()
			await published(w)
			w.mergeParent = mergeParent
			expect((await deploy(w, MERGED)).status).toBe('succeeded')
			const [planId] = githubPlans(w)
			return planId === undefined ? undefined : (await w.db.approvalPlans.githubReview(planId))?.base_sha
		}
		// A first parent older than the base (pushed by hand), or a merge base not comparable with the one the diff
		// showed (a criss-cross), would start the plan before what the reviewer saw: the diff's own start is kept.
		expect(await startOf(PARENTS.ancient.parent)).toBe(RUNNING)
		expect(await startOf(PARENTS.crossed.parent)).toBe(RUNNING)
		expect(await startOf(PARENTS.later.parent)).toBe(PARENTS.later.mergeBase)
	})

	test('a review of an earlier head covers only the change it saw: the deploy of the merged change still waits', async () => {
		const w = await world()
		await published(w)
		w.reviews = [review(1, ADA, 'APPROVED', EARLIER)]
		expect((await deploy(w, MERGED)).status).toBe('awaiting_approval')
		// Imported, but its entry binds `editor` trading `notes.write` for `notes.delete`, not the merged result.
		expect(githubPlans(w)).toHaveLength(1)
	})

	test('GitHub failing counts no review: the run parks and the log names the status, nothing else', async () => {
		const w = await world()
		await published(w)
		w.githubDown = 502
		expect((await deploy(w, MERGED)).status).toBe('awaiting_approval')
		expect(logLines(w).filter((line) => line.includes('GitHub reviews could not be read'))).toEqual([
			expect.stringContaining('GitHub reviews could not be read (GitHub answered 502), so no further review counts'),
		])
		expect(githubPlans(w)).toEqual([])
	})

	test('more reviews than Control reads, IAM failing, or a plan that takes two approvers counts no review', async () => {
		const truncated = await world()
		await published(truncated)
		truncated.reviewsTruncated = true
		expect((await deploy(truncated, MERGED)).status).toBe('awaiting_approval')
		expect(logLines(truncated)).toContainEqual(expect.stringContaining('pull request #7 has more reviews than Control reads'))
		const iam = await world()
		await published(iam)
		iam.iamDown = true
		expect((await deploy(iam, MERGED)).status).toBe('awaiting_approval')
		expect(logLines(iam)).toContainEqual(expect.stringContaining('GitHub reviews could not be imported, so no further review counts'))
		expect(logLines(iam).some((line) => line.includes('IAM is down'))).toBe(false)
		const two = await world({ ...COUNTS_REVIEWS, approvers: { ...COUNTS_REVIEWS.approvers, 'role-actions': 2 } })
		await published(two)
		expect((await deploy(two, MERGED)).status).toBe('awaiting_approval')
		expect(logLines(two)).toContainEqual(expect.stringContaining('takes two approvers; a GitHub review counts for none of them'))
		expect([...githubPlans(truncated), ...githubPlans(iam), ...githubPlans(two)]).toEqual([])
	})

	test('an environment that counts console approvals only, or whose plan takes a passkey, reads no review or imports none', async () => {
		const off = await world(STRICT_SETTINGS)
		await published(off)
		expect((await deploy(off, MERGED)).status).toBe('awaiting_approval')
		expect(off.calls).toEqual([])
		const passkey = await world({ ...COUNTS_REVIEWS, stepUp: { ...COUNTS_REVIEWS.stepUp, 'role-actions': 'webauthn' } })
		await published(passkey)
		expect((await deploy(passkey, MERGED)).status).toBe('awaiting_approval')
		expect(logLines(passkey).some((line) => line.includes('takes a passkey, which a GitHub review does not carry'))).toBe(true)
		expect(githubPlans(passkey)).toEqual([])
	})
})

async function importInput(w: World, baselineRunId: string): Promise<GitHubReviewImportInput> {
	const appEnv = await w.db.registry.getAppEnv('notes', 'prod')
	if (appEnv === null) throw new Error('prod is gone')
	return { appEnv, baselineRunId, candidateCommit: MERGED, signal: new AbortController().signal, log: () => {} }
}

/** Every plan imported from a review, whatever its state. */
function githubPlans(w: World): string[] {
	return w.sqlite.query<{ id: string }, []>("SELECT id FROM approval_plans WHERE requester_credential = 'github' ORDER BY id").all().map((row) =>
		row.id
	)
}

function logLines(w: World): string[] {
	return [...w.logs.values()].flatMap((body) => body.split('\n'))
}
