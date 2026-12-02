// GitHub reviews as plan evidence (ADR-0050 §5, D5): when a protected environment counts them (`planEvidence:
// console+github`) and a deploy carries lines no entry covers, Control reads the merged pull requests of the deployed
// range and imports each one's approving review of a linked person as an approved plan of the change from the pull
// request's merge base to the reviewed commit. Every doubt counts for nothing, so the lines wait (fail closed).

import { permits } from '@fabrika/auth-core'
import { CONTROL_ACTIONS, type PlanEvidence } from '@fabrika/control-contract'
import type { GitHubMergedPullRequest, GitHubPullRequestReview, GitHubPullRequestReviewsClient } from '@fabrika/github-app'
import type { GitHubReviewerDto } from '@fabrika/iam-contract'
import { uuidv7 } from '@fabrika/platform'
import { ControlApiError } from '../../api/domain'
import type { AppEnvRow, AppRow, ControlRepositories } from '../../db'
import type { OpenPullRequestReviews } from '../../github/connections/reviews'
import { parseGitHubRepo } from '../../github/triggers/push-event'
import { appScope, envScope } from '../../iam'
import { appEnvPolicy, appEnvSettings } from '../categories'
import { classifyAccess } from '../diff'
import { mergeTarget } from '../request'
import { snapshotDigest } from '../snapshot'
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
	readonly repositories: Pick<ControlRepositories, 'approvalPlans' | 'registry' | 'runs'>
	readonly openReviews: OpenPullRequestReviews
	/** IAM's linked people behind GitHub accounts, with their permissions at the console's app. */
	readonly reviewers: (githubUserIds: readonly number[]) => Promise<readonly GitHubReviewerDto[]>
	readonly readCommit: PlanCommitReader
	/** Unix seconds; the repositories' own clock in a test. */
	readonly now?: () => number
}

export interface GitHubReviewImportInput {
	readonly appEnv: AppEnvRow
	/** The run the environment publishes now; null when nothing is published, and then there is no range. */
	readonly baselineRunId: string | null
	readonly candidateCommit: string
	readonly signal: AbortSignal
	readonly log: (line: string) => void
}

/** Imports the approving reviews a deploy's range carries; how many plans it imported. */
export type ImportGitHubReviews = (input: GitHubReviewImportInput) => Promise<number>

/** Whether an environment counts GitHub reviews: only a protected one that chose to. */
export function countsGitHubReviews(appEnv: AppEnvRow): boolean {
	const evidence: PlanEvidence = appEnvSettings(appEnv).planEvidence
	return appEnv.protected === 1 && evidence === 'console+github'
}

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
	const baseline = input.baselineRunId === null ? null : await deps.repositories.runs.getRun(input.baselineRunId)
	if (baseline === null || baseline.commit_sha === null) {
		log('access: nothing published names a commit, so the deploy has no range of pull requests to read reviews from')
		return 0
	}
	const github = await deps.openReviews({ ...binding, repository: { owner: parsed.owner, name: parsed.repo }, signal: input.signal })
	const { pulls, mergeParents } = await mergedPullRequests(github, baseline.commit_sha, input.candidateCommit, input.signal, log)
	if (pulls.length === 0) return 0
	const target = mergeTarget(appEnv, app)
	const intoTarget = pulls.filter((pull) => {
		if (`refs/heads/${pull.baseRef}` === target) return true
		log(`access: pull request #${pull.number} merged into \`${pull.baseRef}\`, not \`${target}\`, so its reviews do not count`)
		return false
	})
	const reviewed = await approvingReviews(github, intoTarget, input.signal, log)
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
		const mergeParent = mergeParents.get(pull.number)
		if (mergeParent === undefined) continue
		if (await importPullRequest(deps, { app, appEnv, github, pull, mergeParent, author, eligible, signal: input.signal, log })) count++
	}
	return count
}

async function linkedPeople(deps: GitHubReviewImportDeps, githubUserIds: readonly number[]): Promise<Map<number, GitHubReviewerDto>> {
	const people = new Map<number, GitHubReviewerDto>()
	for (let from = 0; from < githubUserIds.length; from += MAX_ACCOUNTS_PER_LOOKUP) {
		for (const person of await deps.reviewers(githubUserIds.slice(from, from + MAX_ACCOUNTS_PER_LOOKUP))) people.set(person.githubUserId, person)
	}
	return people
}

interface RangePullRequests {
	/** Newest first. */
	readonly pulls: readonly GitHubMergedPullRequest[]
	/** Each pull request's merge commit's first parent: the base branch as it merged. */
	readonly mergeParents: ReadonlyMap<number, string>
}

const NO_PULL_REQUESTS: RangePullRequests = { pulls: [], mergeParents: new Map() }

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
): Promise<RangePullRequests> {
	const range = await github.compareRange(baselineSha, candidateSha, signal)
	if (range.status !== 'ahead') {
		log(`access: the deployed commit is ${range.status} of the published one, so no pull request's review counts`)
		return NO_PULL_REQUESTS
	}
	if (range.totalCommits > range.commits.length) {
		log(`access: the deployed range holds ${range.totalCommits} commits, more than Control reads, so no pull request's review counts`)
		return NO_PULL_REQUESTS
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
	const mergeParents = new Map<number, string>()
	for (const [index, sha] of chain.entries()) {
		const commit = bySha.get(sha)
		const parent = commit?.parents[0]
		if (commit === undefined || parent === undefined) continue
		let merged = (await github.mergedPullRequestsOf(sha, signal)).filter((pull) => pull.mergeCommitSha === sha)
		const named = merged.length === 0 ? subjectPullNumber(commit.subject) : null
		if (named !== null) {
			const pull = await github.mergedPullRequest(named, signal)
			merged = pull !== null && pull.mergeCommitSha === sha ? [pull] : []
		}
		for (const pull of merged) {
			if (pulls.has(pull.number)) continue
			pulls.set(pull.number, pull)
			mergeParents.set(pull.number, parent)
		}
		if (pulls.size >= MAX_PULL_REQUESTS) {
			if (pulls.size > MAX_PULL_REQUESTS || index < chain.length - 1) {
				log(`access: only the newest ${MAX_PULL_REQUESTS} pull requests of the deployed range are read for reviews`)
			}
			break
		}
	}
	return { pulls: [...pulls.values()].slice(0, MAX_PULL_REQUESTS), mergeParents }
}

/** The pull request a merge commit's subject (`Merge pull request #N from …`) or a squash commit's (`… (#N)`) names. */
function subjectPullNumber(subject: string): number | null {
	const match = /^Merge pull request #([1-9]\d{0,8}) from /.exec(subject) ?? /\(#([1-9]\d{0,8})\)$/.exec(subject)
	return match?.[1] === undefined ? null : Number(match[1])
}

/**
 * Each pull request's approving reviews: per reviewer the latest review that set a state (approved, changes requested or
 * dismissed), when it approves; never by a bot or App account, nor by the pull request's author, nor one submitted before
 * the pull request's base branch was changed or force-pushed, which moves the merge base off what the reviewer saw.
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
		if (approving.length === 0) {
			result.push({ pull, reviews: [] })
			continue
		}
		const moved = await github.baseChanges(pull.number, signal)
		if (moved.truncated) {
			log(`access: pull request #${pull.number}'s base branch moved more often than Control reads, so none of its reviews counts`)
			continue
		}
		const lastMove = Math.max(0, ...moved.at)
		const standing = approving.filter((review) => (review.submittedAt ?? 0) > lastMove)
		if (standing.length < approving.length) {
			log(`access: pull request #${pull.number}'s base branch moved after ${approving.length - standing.length} approving review(s), which do not count`)
		}
		result.push({ pull, reviews: standing })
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
	readonly github: GitHubPullRequestReviewsClient
	readonly pull: GitHubMergedPullRequest
	/** The merge commit's first parent. */
	readonly mergeParent: string
	/** The person the author's GitHub account is linked to; null for an unlinked one or a bot. */
	readonly author: GitHubReviewerDto | null
	readonly eligible: readonly { readonly review: GitHubPullRequestReview; readonly person: GitHubReviewerDto }[]
	readonly signal: AbortSignal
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
 * Where the reviewer's diff started: the merge base of `base.sha` with the reviewed commit, as GitHub showed it. The merge
 * base with the merge commit's first parent replaces it only when it provably descends from it: `base.sha` can be older
 * than the base the reviewer saw, but a merge commit pushed by hand names its own parents, and two commits may have
 * several merge bases of which GitHub names one. So the plan never starts earlier than what the diff showed.
 */
async function reviewedFrom(c: PullRequestImport, reviewedSha: string): Promise<string> {
	const shown = (await c.github.compareRange(c.pull.baseSha, reviewedSha, c.signal)).mergeBaseSha
	const merged = (await c.github.compareRange(c.mergeParent, reviewedSha, c.signal)).mergeBaseSha
	if (merged === shown) return shown
	const { status } = await c.github.compareRange(shown, merged, c.signal)
	return status === 'ahead' ? merged : shown
}

/**
 * One review's plan: the change from where its diff started to the commit it approved. Imported only when one person's
 * review may decide it, as a console approval would: one approver, and no passkey, which a GitHub review cannot carry.
 */
async function importReview(
	deps: GitHubReviewImportDeps,
	c: PullRequestImport,
	chosen: PullRequestImport['eligible'][number],
): Promise<boolean> {
	const { app, appEnv, pull, log } = c
	const reviewedSha = chosen.review.commitSha
	if (reviewedSha === null || chosen.review.submittedAt === null) return false
	const base = await reviewedFrom(c, reviewedSha)
	let before
	let after
	try {
		before = await deps.readCommit(app, appEnv, base)
		after = await deps.readCommit(app, appEnv, reviewedSha)
	} catch (error) {
		if (!(error instanceof ControlApiError)) throw error
		log(`access: pull request #${pull.number}'s review does not count: ${error.message}`)
		return false
	}
	const policy = appEnvPolicy(appEnv)
	const settings = appEnvSettings(appEnv)
	const classification = classifyAccess(before, after)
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
		baselineDigest: snapshotDigest(before),
		expiresAt: now + settings.planTtlDays * 86_400,
		entries: entries.map((entry) => ({ id: uuidv7(), ...entry })),
		review: {
			review_id: String(chosen.review.id),
			repository_id: String(pull.repositoryId),
			pull_number: pull.number,
			base_sha: base,
			reviewed_sha: reviewedSha,
			reviewer_github_user_id: String(chosen.review.reviewer.id),
			reviewer_login: chosen.review.reviewer.login,
			reviewed_at: chosen.review.submittedAt,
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
