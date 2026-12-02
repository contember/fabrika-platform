// An approval plan (ADR-0050 §5, the `plan` mode of ADR-0083 §2): the access change of a commit that is not deployed,
// compared with what an environment publishes now, approved ahead of the deploy in the console. Each approved plan holds
// one entry per subject the change touches; a later deploy whose `plan` lines those entries cover publishes without a
// second click. These are its wire shapes; `<console>/approvals/plans/<id>` is where a person decides it.

import type { ApprovalMode, StepUpMode } from './approval-policy.js'
import type { ApprovalRequesterDto } from './approval-requests.js'
import type { ApprovalDecision, ApprovalStepUp } from './approval-step-up.js'
import type { AccessChangeDto, ListResponse } from './index.js'

/**
 * `pending` waits for a decision until its deadline, then reads `expired`. `approved` covers deploys until its entries
 * expire, are consumed or are revoked; `revoked` ends it early. `rejected` approved nothing.
 */
export const APPROVAL_PLAN_STATES = ['pending', 'approved', 'rejected', 'expired', 'revoked'] as const

export type ApprovalPlanState = (typeof APPROVAL_PLAN_STATES)[number]

/**
 * One entry of a plan: a subject of the access snapshot (a role, an endpoint, a migration file, a SQL statement) and the lines the
 * approver saw for it. `pending` until the plan is approved; `active` covers a deploy; `consumed` names the run that
 * published under it; `revoked` and `expired` cover nothing.
 */
export const APPROVAL_PLAN_ENTRY_STATES = ['pending', 'active', 'consumed', 'revoked', 'expired'] as const

export type ApprovalPlanEntryState = (typeof APPROVAL_PLAN_ENTRY_STATES)[number]

export interface ApprovalPlanEntryDto {
	/**
	 * The subject as a change line names it, `<kind>:<name>` (`role:sales`, `migration:0042_add_index.sql`), or a SQL
	 * statement by its file and the SHA-256 of its text, `sql-statement:<file>@<digest>`.
	 */
	subject: string
	state: ApprovalPlanEntryState
	/** The run that published under it, once it is consumed. */
	consumedByRunId?: string
}

/** One line of the plan's access change: whether an entry of the plan holds it, and what it waits for now. */
export interface ApprovalPlanLineDto {
	change: AccessChangeDto
	/**
	 * An entry of the plan holds the line: approving lets it through at a deploy while its categories wait for a plan.
	 * Fixed when the plan is made; the approval's rules come from the categories of these lines.
	 */
	held: boolean
	/** The subject of the entry that holds the line, as `ApprovalPlanEntryDto.subject`; absent when none holds it. */
	entry?: string
	/**
	 * An entry held the line under a binding Control no longer reads: a SQL statement planned before each statement had an
	 * entry of its own (by file and text). No entry holds it now, so a deploy of it waits for a person unless the commit is
	 * planned again.
	 */
	superseded?: true
	/**
	 * The strictest mode among the line's categories under the environment's policy now: `plan` lets a held line through,
	 * `person` waits for a person at the deploy whatever the plan holds, `off` waits for nothing.
	 */
	mode: Exclude<ApprovalMode, 'refuse'>
}

/**
 * Who asked for the plan: as an approval request's requester, `console` for a person who made it there, or `github` for a
 * plan Control imported from a GitHub review, whose requester is the pull request's author on GitHub.
 */
export type ApprovalPlanRequesterDto = Omit<ApprovalRequesterDto, 'credential'> & { credential: 'oauth' | 'key' | 'console' | 'github' }

/** The GitHub review an imported plan stands for: the change from the pull request's base to the reviewed commit. */
export interface ApprovalPlanGitHubReviewDto {
	/** GitHub's ids, as decimal text. */
	repositoryId: string
	reviewId: string
	pullNumber: number
	/** The merge base of the pull request's base and the reviewed commit: the state the reviewer saw the change from. */
	baseSha: string
	reviewedSha: string
	/** The reviewer's linked person, and their GitHub login when the review was imported. */
	reviewer: { principalId: string; githubUserId: string; login: string }
	reviewedAt: number
}

export interface ApprovalPlanDto {
	id: string
	appId: string
	env: string
	/** The commit whose access change it plans. */
	commitSha: string
	state: ApprovalPlanState
	/** Where a person decides it; absent where Control knows no console origin. */
	url?: string
	requester: ApprovalPlanRequesterDto
	/** The GitHub review that approved it, for a plan imported from one. */
	githubReview?: ApprovalPlanGitHubReviewDto
	/** `widening` when a line widens, as a deploy's classification says it. */
	outcome: 'none' | 'no-widening' | 'widening'
	lines: ApprovalPlanLineDto[]
	/** The digests of the commit's snapshot and of the one the environment published when the plan was made. */
	candidateDigest: string
	baselineDigest: string
	/** The published run the change was compared with; null when nothing was published. */
	baselineRunId: string | null
	/**
	 * How many people decide it, whether the requester's person may, and what deciding takes: the environment's settings
	 * now, for the categories of its held lines.
	 */
	approvers: 1 | 2
	requesterMayApprove: boolean
	stepUp: StepUpMode
	/** The first of two approvals, while the second is awaited. */
	partialApproval?: { principalId: string; label: string; at: number }
	/** Who approved, refused or revoked it. */
	decision?: { principalId: string; label: string; at: number }
	/** When it expires unless decided (unix seconds). */
	deadline: number
	/** Until when an approved plan's entries cover a deploy (unix seconds). */
	expiresAt?: number
	entries: ApprovalPlanEntryDto[]
	createdAt: number
}

/**
 * What the environment's approved plans cover of a waiting run's lines, read when the run is read: the lines a deploy of
 * the same change would let through by a plan now, so the person approving the run reads only the rest (ADR-0050 §5).
 * Approving the run itself consumes no entry.
 */
export interface ApprovalPlanCoverageDto {
	/** The positions in `ApprovalDto.changes` of the lines an active entry covers, ascending. */
	lines: number[]
	/** The plans whose entries cover them, newest first. */
	plans: string[]
	/** Whether a new deploy of the same change would publish now: every line that waits under the policy now is covered. */
	publishes: boolean
}

/** A plan of the commit's access change on one environment. */
export interface CreateApprovalPlanInput {
	appId: string
	env: string
	/** A full 40-hex commit id; the plan reads the commit itself, never a branch that may move. */
	commitSha: string
}

export interface ApprovalPlanIdInput {
	id: string
}

/** One decision of a pending plan, on the digests the page showed. */
export interface DecideApprovalPlanInput {
	id: string
	decision: ApprovalDecision
	candidateDigest: string
	baselineDigest: string
	/** The challenge answered on IAM's page, when deciding takes a step-up. */
	stepUp?: ApprovalStepUp
}

/** A passkey challenge for one decision of a pending plan. */
export type ApprovalPlanChallengeInput = Omit<DecideApprovalPlanInput, 'stepUp'>

export type ApprovalPlanListResponse = ListResponse<ApprovalPlanDto>
