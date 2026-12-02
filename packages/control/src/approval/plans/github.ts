// GitHub reviews as plan evidence (ADR-0050 §5, ADR-0083 §3): when a protected environment counts them (`planEvidence:
// console+github`) and a deploy carries lines no entry covers, Control reads the merged pull requests of the deployed
// range and imports each one's approving review of a linked person as an approved plan: exactly the plan Control's access
// check showed on the reviewed commit, against what the environment publishes now. Every doubt counts for nothing, so the
// lines wait (fail closed).

import { permits } from '@fabrika/auth-core'
import { CONTROL_ACTIONS } from '@fabrika/control-contract'
import type { GitHubMergedPullRequest, GitHubPullRequestReview, GitHubPullRequestReviewsClient } from '@fabrika/github-app'
import type { GitHubReviewerDto } from '@fabrika/iam-contract'
import { uuidv7 } from '@fabrika/platform'
import { z } from 'zod'
import { ControlApiError } from '../../api/domain'
import type { AppEnvRow, AppRow, ControlRepositories } from '../../db'
import type { PullRequestAccessCheckRow } from '../../db/pull-request-checks'
import type { OpenPullRequestReviews } from '../../github/connections/reviews'
import { normalizeRepoUrl, parseGitHubRepo } from '../../github/triggers/push-event'
import { appScope, envScope } from '../../iam'
import { appEnvPolicy, appEnvSettings, countsGitHubReviews } from '../categories'
import { showsEveryLine } from '../check-run'
import { classifyAccess } from '../diff'
import { changeSchema } from '../publish'
import { parsePullRequestResult } from '../pull-request-access'
import { type AccessSnapshot, approvedSnapshot, snapshotDigest } from '../snapshot'
import { lineMode, MAX_CHANGES_BYTES, planDeciders } from './api'
import { fragmentSource, plannedEntries } from './coverage'
import type { PlanCommitReader } from './read'

/** The newest commits of the deployed range's first-parent chain whose pull requests are read; older ones are not. */
export const MAX_RANGE_MERGES = 30
/** The pull requests whose reviews one deploy reads, newest first. */
export const MAX_PULL_REQUESTS = 10
/** The GitHub accounts IAM resolves in one call. */
const MAX_ACCOUNTS_PER_LOOKUP = 100

export interface GitHubReviewImportDeps {
	readonly repositories: Pick<ControlRepositories, 'approvalPlans' | 'pullRequestAccessChecks' | 'registry' | 'runs'>
	readonly openReviews: OpenPullRequestReviews
	/** IAM's linked people behind GitHub accounts, with their permissions at the console's app. */
	readonly reviewers: (githubUserIds: readonly number[]) => Promise<readonly GitHubReviewerDto[]>
	readonly readCommit: PlanCommitReader
	/** Unix seconds; the repositories' own clock in a test. */
	readonly now?: () => number
}

export interface GitHubReviewImportInput {
	/** The environment as the publication read it: what it publishes now is the baseline of every plan. */
	readonly appEnv: AppEnvRow
	readonly candidateCommit: string
	readonly signal: AbortSignal
	readonly log: (line: string) => void
}

/** Imports the approving reviews a deploy's range carries; how many plans it imported. */
export type ImportGitHubReviews = (input: GitHubReviewImportInput) => Promise<number>

export function gitHubReviewImporter(deps: GitHubReviewImportDeps): ImportGitHubReviews {
	return (input) => importGitHubReviews(deps, input)
}

export async function importGitHubReviews(deps: GitHubReviewImportDeps, input: GitHubReviewImportInput): Promise<number> {
	const { appEnv, log } = input
	if (!countsGitHubReviews(appEnv)) return 0
	const app = await deps.repositories.registry.getApp(appEnv.app_id)
	const binding = await deps.repositories.registry.getSourceBinding(appEnv.app_id)
	const parsed = app === null ? null : parseGitHubRepo(app.repo_url)
	if (app === null || binding === null || parsed === null) {
		log('access: GitHub reviews count only for a repository behind a GitHub App connection; none was read')
		return 0
	}
	if (await sharesCheckName(deps, app, appEnv.env)) {
		log(
			`access: another application of this repository has an environment \`${appEnv.env}\`, whose access check carries the same name on GitHub, so no review counts`,
		)
		return 0
	}
	const active = approvedSnapshot(appEnv)
	const baseline = active.runId === null ? null : await deps.repositories.runs.getRun(active.runId)
	if (baseline === null || baseline.commit_sha === null) {
		log('access: nothing published names a commit, so the deploy has no range of pull requests to read reviews from')
		return 0
	}
	const github = await deps.openReviews({ ...binding, repository: { owner: parsed.owner, name: parsed.repo }, signal: input.signal })
	const pulls = await mergedPullRequests(github, baseline.commit_sha, input.candidateCommit, input.signal, log)
	if (pulls.length === 0) return 0
	const reviewed = await approvingReviews(github, pulls, input.signal, log)
	const imported = await deps.repositories.approvalPlans.importedReviews(
		appEnv.app_id,
		appEnv.env,
		reviewed.flatMap(({ reviews }) => reviews.map((review) => String(review.id))),
	)
	const fresh = reviewed.map(({ pull, reviews }) => ({ pull, reviews: reviews.filter((review) => !imported.has(String(review.id))) }))
	const reviewerIds = fresh.flatMap(({ reviews }) => reviews.map((review) => review.reviewer.id))
	if (reviewerIds.length === 0) return 0
	// The authors too: a category that keeps the requester from approving needs the author's person.
	const people = await linkedPeople(deps, [...new Set([...reviewerIds, ...fresh.map(({ pull }) => pull.authorId)])])
	const published = { runId: active.runId, snapshot: active.snapshot, digest: snapshotDigest(active.snapshot) }
	let count = 0
	for (const { pull, reviews } of fresh) {
		const eligible = reviews.flatMap((review) => {
			const person = people.get(review.reviewer.id)
			return person !== undefined && mayApprove(person, appEnv) ? [{ review, person }] : []
		})
		if (eligible.length === 0) {
			if (reviews.length > 0) {
				log(`access: pull request #${pull.number} has no approving review of a linked person with access.approve on \`${appEnv.env}\``)
			}
			continue
		}
		const author = people.get(pull.authorId) ?? null
		if (await importPullRequest(deps, { app, appEnv, published, pull, author, eligible, log })) count++
	}
	return count
}

/**
 * Whether another application of the same repository has an environment of this name: its check run is named as this
 * one's (`checkRunName`), and GitHub shows one run per name on a head, so a reviewer may have seen the other's lines.
 */
async function sharesCheckName(deps: GitHubReviewImportDeps, app: AppRow, env: string): Promise<boolean> {
	const repository = normalizeRepoUrl(app.repo_url).toLowerCase()
	for (const other of await deps.repositories.registry.listApps()) {
		if (other.id === app.id || normalizeRepoUrl(other.repo_url).toLowerCase() !== repository) continue
		if ((await deps.repositories.registry.listAppEnvs(other.id)).some((appEnv) => appEnv.env === env)) return true
	}
	return false
}

async function linkedPeople(deps: GitHubReviewImportDeps, githubUserIds: readonly number[]): Promise<Map<number, GitHubReviewerDto>> {
	const people = new Map<number, GitHubReviewerDto>()
	for (let from = 0; from < githubUserIds.length; from += MAX_ACCOUNTS_PER_LOOKUP) {
		for (const person of await deps.reviewers(githubUserIds.slice(from, from + MAX_ACCOUNTS_PER_LOOKUP))) people.set(person.githubUserId, person)
	}
	return people
}

/**
 * The pull requests merged into the deployed range, newest first: each commit of the range's first-parent chain whose
 * merge commit it is. A range that is not a plain advance has none. GitHub associates a commit with its pull request
 * some time after the merge, so a commit it names none for is asked by the number its subject gives (`Merge pull
 * request #N` or a squash's `(#N)`); only a pull request whose merge commit it is counts, so the subject decides nothing.
 */
async function mergedPullRequests(
	github: GitHubPullRequestReviewsClient,
	baselineSha: string,
	candidateSha: string,
	signal: AbortSignal,
	log: (line: string) => void,
): Promise<GitHubMergedPullRequest[]> {
	const range = await github.compareRange(baselineSha, candidateSha, signal)
	if (range.status !== 'ahead') {
		log(`access: the deployed commit is ${range.status} of the published one, so no pull request's review counts`)
		return []
	}
	if (range.totalCommits > range.commits.length) {
		log(`access: the deployed range holds ${range.totalCommits} commits, more than Control reads, so no pull request's review counts`)
		return []
	}
	const bySha = new Map(range.commits.map((commit) => [commit.sha, commit]))
	const chain: string[] = []
	for (let sha: string | undefined = candidateSha; sha !== undefined && chain.length < MAX_RANGE_MERGES;) {
		const commit = bySha.get(sha)
		if (commit === undefined) break
		chain.push(sha)
		sha = commit.parents[0]
		if (chain.length === MAX_RANGE_MERGES && sha !== undefined && bySha.has(sha)) {
			log(`access: only the newest ${MAX_RANGE_MERGES} commits of the deployed range are read for pull requests`)
		}
	}
	const pulls = new Map<number, GitHubMergedPullRequest>()
	for (const [index, sha] of chain.entries()) {
		const commit = bySha.get(sha)
		if (commit === undefined) continue
		let merged = (await github.mergedPullRequestsOf(sha, signal)).filter((pull) => pull.mergeCommitSha === sha)
		const named = merged.length === 0 ? subjectPullNumber(commit.subject) : null
		if (named !== null) {
			const pull = await github.mergedPullRequest(named, signal)
			merged = pull !== null && pull.mergeCommitSha === sha ? [pull] : []
		}
		for (const pull of merged) {
			if (!pulls.has(pull.number)) pulls.set(pull.number, pull)
		}
		if (pulls.size >= MAX_PULL_REQUESTS) {
			if (pulls.size > MAX_PULL_REQUESTS || index < chain.length - 1) {
				log(`access: only the newest ${MAX_PULL_REQUESTS} pull requests of the deployed range are read for reviews`)
			}
			break
		}
	}
	return [...pulls.values()].slice(0, MAX_PULL_REQUESTS)
}

/** The pull request a merge commit's subject (`Merge pull request #N from …`) or a squash commit's (`… (#N)`) names. */
function subjectPullNumber(subject: string): number | null {
	const match = /^Merge pull request #([1-9]\d{0,8}) from /.exec(subject) ?? /\(#([1-9]\d{0,8})\)$/.exec(subject)
	return match?.[1] === undefined ? null : Number(match[1])
}

/**
 * Each pull request's approving reviews: per reviewer the latest review that set a state (approved, changes requested or
 * dismissed), when it approves; never by a bot or App account, nor by the pull request's author.
 */
async function approvingReviews(
	github: GitHubPullRequestReviewsClient,
	pulls: readonly GitHubMergedPullRequest[],
	signal: AbortSignal,
	log: (line: string) => void,
): Promise<{ readonly pull: GitHubMergedPullRequest; readonly reviews: GitHubPullRequestReview[] }[]> {
	const result: { pull: GitHubMergedPullRequest; reviews: GitHubPullRequestReview[] }[] = []
	for (const pull of pulls) {
		const { reviews, truncated } = await github.reviews(pull.number, signal)
		if (truncated) {
			log(`access: pull request #${pull.number} has more reviews than Control reads, so none of them counts`)
			continue
		}
		const latest = new Map<number, GitHubPullRequestReview>()
		for (const review of reviews) {
			if (review.state === 'APPROVED' || review.state === 'CHANGES_REQUESTED' || review.state === 'DISMISSED') latest.set(review.reviewer.id, review)
		}
		const approving = [...latest.values()].filter((review) =>
			review.state === 'APPROVED' && review.reviewer.type === 'User' && review.reviewer.id !== pull.authorId
			&& review.commitSha !== null && review.submittedAt !== null
		)
		result.push({ pull, reviews: approving })
	}
	return result
}

function mayApprove(person: GitHubReviewerDto, appEnv: AppEnvRow): boolean {
	return permits(person.permissions, CONTROL_ACTIONS.ACCESS_APPROVE, appScope(appEnv.app_id))
		|| permits(person.permissions, CONTROL_ACTIONS.ACCESS_APPROVE, envScope(appEnv.env))
}

interface PullRequestImport {
	readonly app: AppRow
	readonly appEnv: AppEnvRow
	/** What the environment publishes now: the run, its snapshot and the snapshot's digest. */
	readonly published: { readonly runId: string | null; readonly snapshot: AccessSnapshot; readonly digest: string }
	readonly pull: GitHubMergedPullRequest
	/** The person the author's GitHub account is linked to; null for an unlinked one or a bot. */
	readonly author: GitHubReviewerDto | null
	readonly eligible: readonly { readonly review: GitHubPullRequestReview; readonly person: GitHubReviewerDto }[]
	readonly log: (line: string) => void
}

/** The reviews of one pull request tried in turn, each a plan of its own reviewed commit; the first imported counts. */
const MAX_REVIEW_ATTEMPTS = 3

/**
 * One pull request's plan, from its eligible reviews in turn: a review of the head first, then another person's before
 * the author's own person's (whom the requester rule may refuse), then the newest.
 */
async function importPullRequest(deps: GitHubReviewImportDeps, c: PullRequestImport): Promise<boolean> {
	const rank = ({ review, person }: PullRequestImport['eligible'][number]): readonly [number, number, number] => [
		review.commitSha === c.pull.headSha ? 0 : 1,
		c.author !== null && person.principalId === c.author.principalId ? 1 : 0,
		-(review.submittedAt ?? 0),
	]
	const ranked = [...c.eligible].sort((a, b) => {
		const [headA, ownA, timeA] = rank(a)
		const [headB, ownB, timeB] = rank(b)
		return headA - headB || ownA - ownB || timeA - timeB
	})
	for (const candidate of ranked.slice(0, MAX_REVIEW_ATTEMPTS)) {
		if (await importReview(deps, c, candidate)) return true
	}
	return false
}

/**
 * The access check whose plan the reviewer was shown: the one the reviewed commit's check run showed for this environment
 * when the review was submitted, which must compare with what the environment publishes now. A check posted later, or
 * one a later post had replaced, was not what the reviewer saw.
 */
async function shownCheck(
	deps: GitHubReviewImportDeps,
	c: PullRequestImport,
	reviewedSha: string,
	reviewedAt: number,
): Promise<PullRequestAccessCheckRow | string> {
	const row = await deps.repositories.pullRequestAccessChecks.shownAt(c.appEnv.app_id, c.appEnv.env, reviewedSha, reviewedAt)
	if (row === null) return `the reviewed commit's access check on \`${c.appEnv.env}\` showed no plan when the review was submitted`
	if (row.baseline_digest !== c.published.digest) {
		return `the access check it saw compared with another publication of \`${c.appEnv.env}\` than the one published now`
	}
	return row
}

/**
 * One review's plan: exactly the plan Control's access check showed on the reviewed commit, which the reviewer approved.
 * The commit is read and classified again, and must give the check's snapshot and the check's lines. Imported only when
 * one person's review may decide it, as a console approval would: one approver, and no passkey, which a GitHub review
 * cannot carry.
 */
async function importReview(
	deps: GitHubReviewImportDeps,
	c: PullRequestImport,
	chosen: PullRequestImport['eligible'][number],
): Promise<boolean> {
	const { app, appEnv, pull, log } = c
	const reviewedSha = chosen.review.commitSha
	const reviewedAt = chosen.review.submittedAt
	if (reviewedSha === null || reviewedAt === null) return false
	const refuse = (reason: string) => {
		log(`access: ${chosen.review.reviewer.login}'s review of pull request #${pull.number} does not count: ${reason}`)
		return false
	}
	const check = await shownCheck(deps, c, reviewedSha, reviewedAt)
	if (typeof check === 'string') return refuse(check)
	const result = await deps.repositories.pullRequestAccessChecks.result(check)
	const shown = result === null ? null : parsePullRequestResult(result)
	if (shown === null || shown.kind !== 'classified' || check.candidate_digest === null) {
		return refuse('the access check of the reviewed commit holds no plan')
	}
	if (!showsEveryLine(shown.changes)) return refuse('the access check could not show every line of the plan on GitHub')
	const before = c.published.snapshot
	let after
	try {
		after = await deps.readCommit(app, appEnv, reviewedSha)
	} catch (error) {
		if (!(error instanceof ControlApiError)) throw error
		return refuse(error.message)
	}
	if (snapshotDigest(after) !== check.candidate_digest) return refuse('the reviewed commit reads otherwise now than when Control checked it')
	const classification = classifyAccess(before, after)
	// Both through the stored form, so a line computed now compares by value with one the check stored.
	const storedLines = z.array(changeSchema)
	if (JSON.stringify(storedLines.parse(classification.changes)) !== JSON.stringify(storedLines.parse(shown.changes))) {
		return refuse('Control classifies the reviewed commit otherwise now than its access check showed')
	}
	const policy = appEnvPolicy(appEnv)
	const settings = appEnvSettings(appEnv)
	const changes = [...classification.changes]
	const planned = changes.filter((change) => lineMode(change, policy) === 'plan')
	const entries = plannedEntries(fragmentSource(before), fragmentSource(after), planned)
	if (entries.length === 0) return false
	const deciders = planDeciders(settings, changes, entries.map((entry) => ({ id: entry.subject, ...entry, lines: new Set(entry.lines) })))
	if (deciders.stepUp !== 'none') {
		log(`access: deciding pull request #${pull.number}'s plan on \`${appEnv.env}\` takes a passkey, which a GitHub review does not carry`)
		return false
	}
	if (deciders.approvers !== 1) {
		log(`access: pull request #${pull.number}'s plan on \`${appEnv.env}\` takes two approvers; a GitHub review counts for none of them`)
		return false
	}
	// As in the console: the requester's person may not approve, and when that person is unknown nobody may.
	if (!deciders.requesterMayApprove && (c.author === null || c.author.principalId === chosen.person.principalId)) {
		log(
			c.author === null
				? `access: pull request #${pull.number}'s plan on \`${appEnv.env}\` is not the requester's to approve, and its author is linked to no person, so no review counts`
				: `access: pull request #${pull.number}'s plan on \`${appEnv.env}\` is not the requester's to approve, and ${chosen.review.reviewer.login} is the author's person`,
		)
		return false
	}
	const changesJson = JSON.stringify(changes)
	if (new TextEncoder().encode(changesJson).length > MAX_CHANGES_BYTES) {
		log(`access: pull request #${pull.number}'s change is too large to plan`)
		return false
	}
	const now = (deps.now ?? (() => Math.floor(Date.now() / 1000)))()
	const id = uuidv7()
	const stored = await deps.repositories.approvalPlans.importGitHubReview({
		id,
		appId: appEnv.app_id,
		env: appEnv.env,
		requester: { id: `github:${pull.authorId}`, type: 'github', label: pull.authorLogin },
		reviewer: { id: chosen.person.principalId, label: chosen.person.label },
		outcome: classification.outcome,
		changesJson,
		candidateDigest: snapshotDigest(after),
		baselineDigest: c.published.digest,
		baselineRunId: c.published.runId,
		expiresAt: now + settings.planTtlDays * 86_400,
		entries: entries.map((entry) => ({ id: uuidv7(), ...entry })),
		review: {
			review_id: String(chosen.review.id),
			repository_id: String(pull.repositoryId),
			pull_number: pull.number,
			check_id: check.id,
			reviewed_sha: reviewedSha,
			reviewer_github_user_id: String(chosen.review.reviewer.id),
			reviewer_login: chosen.review.reviewer.login,
			reviewed_at: reviewedAt,
		},
	})
	if (stored) {
		log(
			`access: imported ${chosen.review.reviewer.login}'s approving review of pull request #${pull.number} as plan ${id} (${entries.length} entr${
				entries.length === 1 ? 'y' : 'ies'
			})`,
		)
	}
	return stored
}
