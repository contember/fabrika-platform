export interface GitHubRef {
	readonly branch: string
	readonly sha: string
}

export interface GitHubCommit {
	readonly sha: string
	readonly treeSha: string
	readonly parents: readonly string[]
	readonly message: string
}

export interface GitHubFileChange {
	readonly path: string
	/** UTF-8 regular-file contents. Deletion and executable/symlink writes are not supported. */
	readonly content: string
}

export interface GitHubMutationDispatchGuard {
	beforeDispatch(): undefined
}

export interface GitHubMutationBoundary {
	prepare(): Promise<GitHubMutationDispatchGuard>
}

export interface GitHubMutationOptions {
	readonly mutationBoundary?: GitHubMutationBoundary
}

export interface GitHubCreateCommitInput extends GitHubMutationOptions {
	readonly parentSha: string
	readonly message: string
	readonly files: readonly GitHubFileChange[]
	/** Persist this identity and ISO timestamp with the intent so retries produce the same immutable commit. */
	readonly author: { readonly name: string; readonly email: string; readonly date: string }
	readonly signal?: AbortSignal
}

export interface GitHubCreateBranchInput extends GitHubMutationOptions {
	readonly branch: string
	readonly baseBranch: string
	readonly expectedBaseSha: string
	readonly commitSha: string
	readonly signal?: AbortSignal
}

export interface GitHubUpdateBranchInput extends GitHubMutationOptions {
	readonly branch: string
	readonly expectedHeadSha: string
	readonly commitSha: string
	readonly signal?: AbortSignal
}

export interface GitHubPullRequest {
	readonly number: number
	readonly url: string
	readonly state: 'open' | 'closed'
	readonly draft: boolean
	readonly merged: boolean
	readonly mergeable: boolean | null
	readonly mergeableState: 'clean' | 'dirty' | 'blocked' | 'behind' | 'unstable' | 'has_hooks' | 'draft' | 'unknown'
	readonly mergeCommitSha: string | null
	readonly head: GitHubRef
	readonly base: GitHubRef
}

export interface GitHubPullRequestIdentity {
	readonly headBranch: string
	readonly baseBranch: string
	readonly expectedHeadSha: string
	readonly signal?: AbortSignal
}

export interface GitHubCreatePullRequestInput extends GitHubPullRequestIdentity, GitHubMutationOptions {
	readonly expectedBaseSha: string
	readonly title: string
	readonly body: string
}

export type GitHubRequiredCheck = { readonly kind: 'check-run'; readonly name: string; readonly appId: number } | {
	readonly kind: 'status'
	readonly context: string
}

export interface GitHubCheckEvidence {
	readonly sha: string
	readonly checks: readonly {
		readonly name: string
		readonly appId: number
		readonly status: 'queued' | 'in_progress' | 'completed' | 'waiting' | 'requested' | 'pending'
		readonly conclusion: string | null
	}[]
	readonly statuses: readonly { readonly context: string; readonly state: 'pending' | 'success' | 'failure' | 'error' }[]
}

export interface GitHubMergePullRequestInput extends GitHubMutationOptions {
	readonly number: number
	readonly expectedHeadSha: string
	readonly expectedBaseSha: string
	readonly requiredChecks: readonly GitHubRequiredCheck[]
	readonly method: 'merge' | 'squash' | 'rebase'
	readonly signal?: AbortSignal
}

export type GitHubMergeReconciliation = { readonly outcome: 'merged'; readonly pullRequest: GitHubPullRequest } | {
	readonly outcome: 'open' | 'closed' | 'stale'
	readonly pullRequest: GitHubPullRequest
}

/** The source owner authorizes the actor and persists intent before invoking these repository-bound operations. */
export interface GitHubBuilderRepositoryClient {
	readRef(branch: string, signal?: AbortSignal): Promise<GitHubRef | null>
	readCommit(sha: string, signal?: AbortSignal): Promise<GitHubCommit>
	readCheckEvidence(sha: string, signal?: AbortSignal): Promise<GitHubCheckEvidence>
	readPullRequest(number: number, signal?: AbortSignal): Promise<GitHubPullRequest>
	createCommit(input: GitHubCreateCommitInput): Promise<GitHubCommit>
	createBranch(input: GitHubCreateBranchInput): Promise<GitHubRef>
	updateBranch(input: GitHubUpdateBranchInput): Promise<GitHubRef>
	reconcilePullRequest(input: GitHubPullRequestIdentity): Promise<GitHubPullRequest | null>
	createPullRequest(input: GitHubCreatePullRequestInput): Promise<GitHubPullRequest>
	mergePullRequest(input: GitHubMergePullRequestInput): Promise<GitHubPullRequest>
	reconcileMerge(number: number, expectedHeadSha: string, signal?: AbortSignal): Promise<GitHubMergeReconciliation>
}
