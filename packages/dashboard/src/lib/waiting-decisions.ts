import { requesterPersonId } from '@fabrika/control-contract'
import type { GrantRequestDto } from '@fabrika/iam-contract'
import type { ApprovalDto, ApprovalRequestDto } from './api'
import { requesterBlocks } from './environment-protection'
import { forgetGrantRequests } from './grant-requests-read'

/**
 * What waits for the viewer's own decision, by kind: the rail's count beside Approvals and the overview's first tile.
 * Control lists only the items at coordinates where the viewer holds `access.approve`, and IAM only the grant requests
 * the viewer administers or made; this drops the ones the viewer cannot move on (their own first approval of two is
 * given, or they asked and may not approve their own). The console decides nothing: the decision is asked again.
 */
export interface WaitingDecisions {
	deploys: number
	requests: number
	plans: number
	/** Null when IAM did not answer: the grant requests are then not counted, and not claimed to be none. */
	grants: number | null
	total: number
}

/** What the rules read of a deploy waiting for approval. */
export type WaitingDeploy = Pick<ApprovalDto, 'partialApproval' | 'requesterMayApprove'> & {
	run: Pick<ApprovalDto['run'], 'status'>
	request?: Pick<NonNullable<ApprovalDto['request']>, 'principal'>
}
/** What the rules read of a request or a plan: both carry the same fields for it. */
export type WaitingItem = Pick<ApprovalRequestDto, 'requesterMayApprove'> & {
	state: string
	partialApproval?: { principalId: string }
	requester: { personId: string | null }
}
export type WaitingGrant = Pick<GrantRequestDto, 'status' | 'expiresAt' | 'requestedBy'>

/**
 * A deploy whose access change waits for a person, and not for someone other than the viewer: not one whose first
 * approval of two the viewer gave, and not one asked for on the viewer's behalf where the requester's person may not
 * approve (the rule the deploy's page applies, `requesterBlocks`).
 */
export function mayDecideDeploy(approval: WaitingDeploy, viewer: string | null): boolean {
	if (approval.run.status !== 'awaiting_approval') return false
	if (viewer === null) return true
	if (approval.partialApproval?.principalId === viewer) return false
	return approval.request === undefined
		|| requesterBlocks(approval.requesterMayApprove, requesterPersonId(approval.request.principal), viewer) !== 'you'
}

/**
 * A pending request or plan the viewer has not given the first approval of, and did not ask for when its requester may
 * not approve. An approved plan on the list waits for nobody.
 */
export function mayDecideItem(item: WaitingItem, viewer: string | null): boolean {
	if (item.state !== 'pending') return false
	if (viewer === null) return true
	if (item.partialApproval?.principalId === viewer) return false
	return item.requesterMayApprove || item.requester.personId !== viewer
}

/**
 * A grant request still open that another administrator made: the requester may only withdraw their own. IAM lists only
 * open, unexpired ones; the expiry is checked again for a list read some minutes ago.
 */
export function mayDecideGrant(request: WaitingGrant, viewer: string | null, now: number): boolean {
	return request.status === 'pending' && request.expiresAt > now && request.requestedBy !== viewer
}

export function waitingDecisions(
	lists: {
		approvals: readonly WaitingDeploy[]
		requests: readonly WaitingItem[]
		plans: readonly WaitingItem[]
		grants: readonly WaitingGrant[] | null
	},
	viewer: string | null,
	now: number,
): WaitingDecisions {
	const deploys = lists.approvals.filter((approval) => mayDecideDeploy(approval, viewer)).length
	const requests = lists.requests.filter((request) => mayDecideItem(request, viewer)).length
	const plans = lists.plans.filter((plan) => mayDecideItem(plan, viewer)).length
	const grants = lists.grants === null ? null : lists.grants.filter((request) => mayDecideGrant(request, viewer, now)).length
	return { deploys, requests, plans, grants, total: deploys + requests + plans + (grants ?? 0) }
}

const DECIDED_EVENT = 'fabrika:decided'

/**
 * A decision was made in this tab: the rail's count reads again at once rather than at its next minute, and a grant's
 * decision drops the shared grant-request read so that read asks IAM.
 */
export function announceDecision(kind: 'deploy' | 'request' | 'plan' | 'grant'): void {
	if (kind === 'grant') forgetGrantRequests()
	window.dispatchEvent(new Event(DECIDED_EVENT))
}

/** Calls `listener` after each `announceDecision`; returns the unsubscribe. */
export function onDecision(listener: () => void): () => void {
	window.addEventListener(DECIDED_EVENT, listener)
	return () => window.removeEventListener(DECIDED_EVENT, listener)
}

/** "2 deploys · 1 request · 1 grant": the kinds that hold something, in the order the Approvals page lists them. */
export function waitingBreakdown(waiting: WaitingDecisions): string {
	const parts: [number | null, string, string][] = [
		[waiting.deploys, 'deploy', 'deploys'],
		[waiting.plans, 'plan', 'plans'],
		[waiting.requests, 'request', 'requests'],
		[waiting.grants, 'grant', 'grants'],
	]
	return parts
		.filter((part): part is [number, string, string] => part[0] !== null && part[0] > 0)
		.map(([count, one, many]) => `${count} ${count === 1 ? one : many}`)
		.join(' · ')
}
