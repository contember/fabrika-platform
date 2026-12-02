import { z } from 'zod'
import { configurationError, GitHubNotFoundError, requestStatusError, responseError } from './errors'
import type { RepositoryClientConfig } from './repository'
import { validateSha } from './repository-validation'
import { createCancellation, GITHUB_ACCEPT, GITHUB_API_VERSION, GITHUB_USER_AGENT, readBoundedJson } from './transport'
import { isPositiveSafeInteger } from './validation'

/** The most commits of one range the client reads; a longer range comes back cut, with GitHub's total beside it. */
export const MAX_RANGE_COMMITS = 250
/** The most pages of one pull request's reviews the client reads, 100 reviews each. */
export const MAX_REVIEW_PAGES = 3
/** The most base changes of one pull request the client reads. */
export const MAX_BASE_CHANGES = 100

const PAGE_SIZE = 100
// Page 1 of a comparison also carries every changed file with its patch.
const MAX_COMPARE_PAGE_BYTES = 8 * 1024 * 1024
// Each pull request echoes its body and full head and base repository objects.
const MAX_PULL_REQUESTS_RESPONSE_BYTES = 4 * 1024 * 1024
// Each review echoes its body, which GitHub bounds at 65,536 characters.
const MAX_REVIEWS_PAGE_BYTES = 8 * 1024 * 1024
// At most MAX_BASE_CHANGES events, each a type name and a timestamp.
const MAX_BASE_CHANGES_RESPONSE_BYTES = 256 * 1024

export interface GitHubRangeCommit {
	readonly sha: string
	readonly parents: readonly string[]
	/** The commit message's first line, which names the pull request a merge or squash commit came from. */
	readonly subject: string
}

export interface GitHubCommitRange {
	/** GitHub's compare status of head against base. */
	readonly status: 'ahead' | 'identical' | 'behind' | 'diverged'
	readonly mergeBaseSha: string
	/** Commits on head that are not on base, as GitHub lists them (oldest first), at most MAX_RANGE_COMMITS. */
	readonly commits: readonly GitHubRangeCommit[]
	/** GitHub's total_commits; more than commits.length means the list was cut. */
	readonly totalCommits: number
}

export interface GitHubMergedPullRequest {
	readonly number: number
	/** `base.repo.id` */
	readonly repositoryId: number
	/** `user.id` and `user.login` */
	readonly authorId: number
	readonly authorLogin: string
	/** `base.ref`: the branch name the pull request merged into, without `refs/heads/`. */
	readonly baseRef: string
	readonly baseSha: string
	readonly headSha: string
	readonly mergeCommitSha: string
	/** `merged_at` as unix seconds. */
	readonly mergedAt: number
}

export type GitHubReviewState = 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | 'PENDING'

export interface GitHubPullRequestReview {
	readonly id: number
	/** `type` is GitHub's account type: 'User', 'Bot', 'Organization', … */
	readonly reviewer: { readonly id: number; readonly login: string; readonly type: string }
	readonly state: GitHubReviewState
	/** `commit_id` */
	readonly commitSha: string | null
	/** `submitted_at` as unix seconds; a pending review has none. */
	readonly submittedAt: number | null
}

export interface GitHubPullRequestReviews {
	readonly reviews: readonly GitHubPullRequestReview[]
	/** The last page read was full and the page bound stopped the read: more reviews may exist. */
	readonly truncated: boolean
}

export interface GitHubBaseChanges {
	/** When the pull request's base branch was changed or force-pushed, as unix seconds, in the timeline's order. */
	readonly at: readonly number[]
	/** GitHub holds more than MAX_BASE_CHANGES of them. */
	readonly truncated: boolean
}

/** A client bound to one repository's read token for contents and pull requests; it reads and never writes. */
export interface GitHubPullRequestReviewsClient {
	/** The commits on `headSha` that are not on `baseSha`. An unknown commit is `GitHubNotFoundError`. */
	compareRange(baseSha: string, headSha: string, signal?: AbortSignal): Promise<GitHubCommitRange>
	/**
	 * The merged pull requests GitHub associates with a commit (first 100 associations). A pull request whose author
	 * account is gone is left out. An unknown commit is `GitHubNotFoundError`.
	 */
	mergedPullRequestsOf(commitSha: string, signal?: AbortSignal): Promise<GitHubMergedPullRequest[]>
	/** One pull request when it is merged into this repository and its author account exists; otherwise null. */
	mergedPullRequest(pullNumber: number, signal?: AbortSignal): Promise<GitHubMergedPullRequest | null>
	/** A pull request's reviews in GitHub's (chronological) order. A review whose reviewer account is gone is left out. */
	reviews(pullNumber: number, signal?: AbortSignal): Promise<GitHubPullRequestReviews>
	/**
	 * When the pull request's base moved: a change, a force-push, GitHub's automatic retarget or a deletion of its base
	 * branch (`BASE_CHANGE_TYPES`). Only GraphQL lists them all; the REST timeline lists none of the first two.
	 */
	baseChanges(pullNumber: number, signal?: AbortSignal): Promise<GitHubBaseChanges>
}

const SHA_PATTERN = /^[a-f0-9]{40}$/
const shaSchema = z.string().regex(SHA_PATTERN)
const idSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const timestampSchema = z.string().datetime({ offset: true })

const comparePageSchema = z.object({
	status: z.enum(['ahead', 'identical', 'behind', 'diverged']),
	merge_base_commit: z.object({ sha: shaSchema }),
	total_commits: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
	commits: z.array(z.object({ sha: shaSchema, parents: z.array(z.object({ sha: shaSchema })).max(100), commit: z.object({ message: z.string() }) }))
		.max(PAGE_SIZE),
})

const pullRequestSchema = z.object({
	number: idSchema,
	user: z.object({ id: idSchema, login: z.string().min(1).max(255) }).nullable(),
	base: z.object({ sha: shaSchema, ref: z.string().min(1).max(255), repo: z.object({ id: idSchema, full_name: z.string().min(3).max(255) }) }),
	head: z.object({ sha: shaSchema }),
	merge_commit_sha: shaSchema.nullable(),
	merged_at: timestampSchema.nullable(),
})

const pullRequestListSchema = z.array(pullRequestSchema).max(PAGE_SIZE)

const reviewSchema = z.object({
	id: idSchema,
	user: z.object({ id: idSchema, login: z.string().min(1).max(255), type: z.string().min(1).max(64) }).nullable(),
	state: z.enum(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED', 'PENDING']),
	commit_id: shaSchema.nullable(),
	submitted_at: timestampSchema.nullable().optional(),
})

const reviewPageSchema = z.array(reviewSchema).max(PAGE_SIZE)

/**
 * Every timeline event that moves or removes a pull request's base, as GraphQL's item type and object type. A retarget
 * GitHub makes itself when a stacked pull request's base branch is deleted is only `AutomaticBaseChangeSucceededEvent`.
 */
const BASE_CHANGE_TYPES: readonly (readonly [itemType: string, objectType: string])[] = [
	['BASE_REF_CHANGED_EVENT', 'BaseRefChangedEvent'],
	['BASE_REF_FORCE_PUSHED_EVENT', 'BaseRefForcePushedEvent'],
	['AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT', 'AutomaticBaseChangeSucceededEvent'],
	['BASE_REF_DELETED_EVENT', 'BaseRefDeletedEvent'],
]

const BASE_CHANGES_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      timelineItems(itemTypes: [${BASE_CHANGE_TYPES.map(([item]) => item).join(', ')}], first: ${MAX_BASE_CHANGES}) {
        pageInfo { hasNextPage }
        nodes { ${BASE_CHANGE_TYPES.map(([, type]) => `... on ${type} { createdAt }`).join(' ')} }
      }
    }
  }
}`

// An answer with `errors` has no `data` this schema accepts, so a GraphQL error is refused as an invalid response.
const baseChangesSchema = z.object({
	data: z.object({
		repository: z.object({
			pullRequest: z.object({
				timelineItems: z.object({
					// Not `totalCount`, which counts the whole timeline whatever `itemTypes` filters.
					pageInfo: z.object({ hasNextPage: z.boolean() }),
					nodes: z.array(z.object({ createdAt: timestampSchema })).max(MAX_BASE_CHANGES),
				}),
			}),
		}),
	}),
})

/** GitHub's GraphQL endpoint beside a REST base: `/graphql` on github.com, `/api/graphql` beside an Enterprise Server's `/api/v3`. */
function graphqlUrl(apiBaseUrl: string): string {
	return apiBaseUrl.endsWith('/api/v3') ? `${apiBaseUrl.slice(0, -'/v3'.length)}/graphql` : `${apiBaseUrl}/graphql`
}

type RequestResult = { readonly ok: true; readonly body: unknown } | { readonly ok: false; readonly status: number }

export function createPullRequestReviewsClient(config: RepositoryClientConfig): GitHubPullRequestReviewsClient {
	const request = (path: string, maxResponseBytes: number, signal: AbortSignal | undefined, expectedFailures: readonly number[]) =>
		send(`${config.apiBaseUrl}/repos/${config.owner}/${config.repository}${path}`, undefined, maxResponseBytes, signal, expectedFailures)

	/** A GET without a body, or a POST of this JSON body. */
	const send = async (
		url: string,
		body: string | undefined,
		maxResponseBytes: number,
		signal: AbortSignal | undefined,
		expectedFailures: readonly number[],
	): Promise<RequestResult> => {
		if (config.token.expiresAt <= config.now()) throw new Error('GitHub pull request token expired')
		const cancellation = createCancellation(signal, config.timeoutMs)
		try {
			cancellation.throwIfCancelled()
			let response: Response
			try {
				response = await config.fetch(url, {
					method: body === undefined ? 'GET' : 'POST',
					headers: {
						authorization: `Bearer ${config.token.token}`,
						accept: GITHUB_ACCEPT,
						'x-github-api-version': GITHUB_API_VERSION,
						'user-agent': GITHUB_USER_AGENT,
						...(body === undefined ? {} : { 'content-type': 'application/json' }),
					},
					...(body === undefined ? {} : { body }),
					// Workers refuse `redirect: 'error'`; a redirect is a response that is not `ok` and fails below.
					redirect: 'manual',
					signal: cancellation.signal,
				})
			} catch {
				cancellation.throwIfCancelled()
				throw new Error('GitHub pull request read failed')
			}
			cancellation.throwIfCancelled()
			if (!response.ok) {
				void response.body?.cancel().catch(() => {})
				if (expectedFailures.includes(response.status)) return { ok: false, status: response.status }
				throw requestStatusError(response.status)
			}
			return { ok: true, body: await readBoundedJson(response, cancellation, maxResponseBytes) }
		} finally {
			cancellation.dispose()
		}
	}

	/** A merged pull request of this repository with a known author. A list may name one of another repository of the fork network. */
	const mergedHere = (pull: z.infer<typeof pullRequestSchema>): GitHubMergedPullRequest | null => {
		if (pull.merged_at === null || pull.merge_commit_sha === null || pull.user === null) return null
		if (pull.base.repo.full_name.toLowerCase() !== `${config.owner}/${config.repository}`.toLowerCase()) return null
		return {
			number: pull.number,
			repositoryId: pull.base.repo.id,
			authorId: pull.user.id,
			authorLogin: pull.user.login,
			baseRef: pull.base.ref,
			baseSha: pull.base.sha,
			headSha: pull.head.sha,
			mergeCommitSha: pull.merge_commit_sha,
			mergedAt: unixSeconds(pull.merged_at),
		}
	}

	/** GitHub answers 404 or 422 for a commit the repository does not have. */
	const readCommitScoped = async (path: string, maxResponseBytes: number, signal: AbortSignal | undefined): Promise<unknown> => {
		const result = await request(path, maxResponseBytes, signal, [404, 422])
		if (!result.ok) throw new GitHubNotFoundError()
		return result.body
	}

	return {
		async compareRange(baseSha, headSha, signal) {
			validateSha(baseSha)
			validateSha(headSha)
			const commits: GitHubRangeCommit[] = []
			let first: z.infer<typeof comparePageSchema> | undefined
			for (let page = 1;; page++) {
				const parsed = comparePageSchema.safeParse(
					await readCommitScoped(`/compare/${baseSha}...${headSha}?per_page=${PAGE_SIZE}&page=${page}`, MAX_COMPARE_PAGE_BYTES, signal),
				)
				if (!parsed.success) throw responseError()
				const current = parsed.data
				// The range names immutable commits, so every page must describe the same comparison.
				if (
					first !== undefined
					&& (current.status !== first.status || current.merge_base_commit.sha !== first.merge_base_commit.sha
						|| current.total_commits !== first.total_commits)
				) throw responseError()
				first ??= current
				for (const commit of current.commits) {
					commits.push({ sha: commit.sha, parents: commit.parents.map((parent) => parent.sha), subject: commit.commit.message.split('\n', 1)[0] ?? '' })
				}
				if (current.commits.length < PAGE_SIZE || commits.length >= MAX_RANGE_COMMITS || commits.length >= current.total_commits) break
			}
			if (commits.length > first.total_commits) throw responseError()
			return {
				status: first.status,
				mergeBaseSha: first.merge_base_commit.sha,
				commits: commits.slice(0, MAX_RANGE_COMMITS),
				totalCommits: first.total_commits,
			}
		},

		async mergedPullRequestsOf(commitSha, signal) {
			validateSha(commitSha)
			const parsed = pullRequestListSchema.safeParse(
				await readCommitScoped(`/commits/${commitSha}/pulls?per_page=${PAGE_SIZE}`, MAX_PULL_REQUESTS_RESPONSE_BYTES, signal),
			)
			if (!parsed.success) throw responseError()
			return parsed.data.flatMap((pull) => mergedHere(pull) ?? [])
		},

		async mergedPullRequest(pullNumber, signal) {
			if (!isPositiveSafeInteger(pullNumber)) throw configurationError()
			const result = await request(`/pulls/${pullNumber}`, MAX_PULL_REQUESTS_RESPONSE_BYTES, signal, [404])
			if (!result.ok) return null
			const parsed = pullRequestSchema.safeParse(result.body)
			if (!parsed.success) throw responseError()
			return mergedHere(parsed.data)
		},

		async reviews(pullNumber, signal) {
			if (!isPositiveSafeInteger(pullNumber)) throw configurationError()
			const reviews: GitHubPullRequestReview[] = []
			for (let page = 1; page <= MAX_REVIEW_PAGES; page++) {
				const result = await request(`/pulls/${pullNumber}/reviews?per_page=${PAGE_SIZE}&page=${page}`, MAX_REVIEWS_PAGE_BYTES, signal, [])
				if (!result.ok) throw requestStatusError(result.status)
				const parsed = reviewPageSchema.safeParse(result.body)
				if (!parsed.success) throw responseError()
				for (const review of parsed.data) {
					if (review.user === null) continue
					reviews.push({
						id: review.id,
						reviewer: { id: review.user.id, login: review.user.login, type: review.user.type },
						state: review.state,
						commitSha: review.commit_id,
						submittedAt: review.submitted_at === undefined || review.submitted_at === null ? null : unixSeconds(review.submitted_at),
					})
				}
				if (parsed.data.length < PAGE_SIZE) return { reviews, truncated: false }
			}
			return { reviews, truncated: true }
		},

		async baseChanges(pullNumber, signal) {
			// GraphQL's `Int` is 32-bit.
			if (!isPositiveSafeInteger(pullNumber) || pullNumber > 2_147_483_647) throw configurationError()
			const body = JSON.stringify({
				query: BASE_CHANGES_QUERY,
				variables: { owner: config.owner, name: config.repository, number: pullNumber },
			})
			const result = await send(graphqlUrl(config.apiBaseUrl), body, MAX_BASE_CHANGES_RESPONSE_BYTES, signal, [])
			if (!result.ok) throw requestStatusError(result.status)
			const parsed = baseChangesSchema.safeParse(result.body)
			if (!parsed.success) throw responseError()
			const items = parsed.data.data.repository.pullRequest.timelineItems
			return { at: items.nodes.map((node) => unixSeconds(node.createdAt)), truncated: items.pageInfo.hasNextPage }
		},
	}
}

function unixSeconds(timestamp: string): number {
	const milliseconds = Date.parse(timestamp)
	if (!Number.isFinite(milliseconds)) throw responseError()
	return Math.floor(milliseconds / 1000)
}
