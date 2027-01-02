import { requesterPersonId } from '@fabrika/control-contract'
import type { Lamp } from '../components/Status'
import type { ApprovalDto, ApprovalPlanDto, ApprovalRequestDto } from './api'

/** What of a waiting item says whether its next decision is the viewer's. */
export interface WaitingTurn {
	/** Whether the person who asked may approve it too. */
	readonly requesterMayApprove: boolean
	/** The person who asked; null when nobody can be named, a service key's request. */
	readonly requesterPersonId: string | null
	/** Who gave the first of two approvals, while the second is awaited. */
	readonly firstApproverId: string | null
}

/**
 * Whose turn a waiting item is, worded for the viewer. The list holds only items at coordinates where the viewer may
 * decide, so the item waits for the viewer unless the viewer already gave the first of two approvals or asked for it
 * where the asker may not approve; then it waits for somebody else, and its lamp stays quiet. Control still decides who
 * may act: the words only say where the next move lies.
 */
export function waitingTurn(item: WaitingTurn, viewerId: string | null): { readonly lamp: Lamp; readonly text: string } {
	if (viewerId !== null && item.firstApproverId === viewerId) return { lamp: 'idle', text: 'You approved, a second person decides' }
	if (viewerId !== null && !item.requesterMayApprove && item.requesterPersonId === viewerId) {
		return { lamp: 'idle', text: 'You asked, another person decides' }
	}
	return { lamp: 'wait', text: 'Needs your decision' }
}

/** A parked deploy's turn; its requester is the person the asking credential acts for, by Control's own rule. */
export function deployTurn(approval: ApprovalDto, viewerId: string | null) {
	return waitingTurn({
		requesterMayApprove: approval.requesterMayApprove,
		requesterPersonId: approval.request === undefined ? null : requesterPersonId(approval.request.principal),
		firstApproverId: approval.partialApproval?.principalId ?? null,
	}, viewerId)
}

export function requestTurn(request: ApprovalRequestDto, viewerId: string | null) {
	return waitingTurn({
		requesterMayApprove: request.requesterMayApprove,
		requesterPersonId: request.requester.personId,
		firstApproverId: request.partialApproval?.principalId ?? null,
	}, viewerId)
}

/**
 * A request's turn on its own page. Unlike the list, the page is open to its requester too, who may read it without the
 * right to decide. Control's requester is the same principal through the same OAuth client, and a console session has
 * none, so only a request asked with a key the reader holds, or in the console, lets the reader in as its requester; an agent's request reaches the console only through the right to
 * decide. That requester is never told it is their turn: the plate still offers what the environment allows, and
 * Control answers it. One who asked in the console and may decide is told so: on an installation with one
 * administrator nobody else can.
 */
export function requestPageTurn(request: ApprovalRequestDto, viewerId: string | null): { readonly lamp: Lamp; readonly text: string } {
	const turn = requestTurn(request, viewerId)
	const { credential, principal } = request.requester
	const mayOnlyAsk = credential === 'key' || (credential === 'console' && request.decideRefusal !== undefined)
	if (turn.lamp === 'wait' && viewerId !== null && mayOnlyAsk && principal.id === viewerId) {
		return { lamp: 'idle', text: 'You asked, an approver decides' }
	}
	return turn
}

/** The decision plate's anchor on a detail page, which the folded head's `Decide` scrolls to. */
export const DECISION_PLATE_ID = 'decision'

/**
 * How a decision made on a detail page ended, read from the item as the page holds it after the decision, never from
 * what it held before: another person may have given the first of two approvals meanwhile, so this one completed it.
 * `recorded` is the moment before the refetch lands, when the page cannot tell yet.
 */
export type DecidedOutcome = 'refused' | 'approved' | 'first' | 'recorded'

export function decidedOutcome(
	decision: 'approve' | 'reject',
	item: { readonly stillWaiting: boolean; readonly firstApproverId: string | null },
	viewerId: string | null,
): DecidedOutcome {
	if (decision === 'reject') return 'refused'
	if (!item.stillWaiting) return 'approved'
	if (viewerId !== null && item.firstApproverId === viewerId) return 'first'
	return 'recorded'
}

export function planTurn(plan: ApprovalPlanDto, viewerId: string | null) {
	return waitingTurn({
		requesterMayApprove: plan.requesterMayApprove,
		requesterPersonId: plan.requester.personId,
		firstApproverId: plan.partialApproval?.principalId ?? null,
	}, viewerId)
}
