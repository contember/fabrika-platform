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

export function planTurn(plan: ApprovalPlanDto, viewerId: string | null) {
	return waitingTurn({
		requesterMayApprove: plan.requesterMayApprove,
		requesterPersonId: plan.requester.personId,
		firstApproverId: plan.partialApproval?.principalId ?? null,
	}, viewerId)
}
