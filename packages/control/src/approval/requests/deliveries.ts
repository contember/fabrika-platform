// The keys approved requests issued, waiting for the agent that asked (ADR-0083 §8). A key nobody fetched by its
// deadline, or whose request closed other than executed, is dropped from Control and revoked in IAM, so a key nobody
// holds does not stay valid until it expires.

import type { IssuedRequestedApiKey } from '@fabrika/iam-contract'
import type { ControlRepositories } from '../../db'
import type { IamRequestedKeys } from './iam'

/** The kind whose requests issue keys (`kinds/keys.ts`). */
export const KEY_REQUEST_KIND = 'iam.apiKeys.provision'

/** How long the requester has to fetch a key at least: the request's own deadline, or this long after it was issued. */
export const KEY_DELIVERY_MIN_SECONDS = 3600

/** When an issued key stops waiting for its requester. */
export function keyDeliveryDeadline(requestDeadline: number, now: number): number {
	return Math.max(requestDeadline, now + KEY_DELIVERY_MIN_SECONDS)
}

/** What the sweep did with unfetched keys. */
export interface UnfetchedKeySweepSummary {
	/**
	 * Waiting keys past their deadline or of a request that closed otherwise, dropped from Control, and keys IAM issued
	 * for a failed request that recorded none.
	 */
	expired: number
	/** Expired keys revoked in IAM, this pass or left from an earlier one. */
	revoked: number
}

/** IAM commits a late key only while it still handles the call Control gave up on: minutes, so a day is ample. */
export const LATE_ISSUANCE_WINDOW_SECONDS = 24 * 60 * 60

export interface UnfetchedKeySweepDeps {
	readonly repositories: Pick<ControlRepositories, 'approvalRequestDeliveries'>
	/** IAM, where an expired key is revoked; absent, it stays expired until a pass that reaches IAM. */
	readonly iamKeys?: IamRequestedKeys
}

/**
 * Drop every waiting key past its deadline or of a request that closed other than executed, then revoke each expired
 * one in IAM. A failed request that recorded no key is asked of IAM by its id for `LATE_ISSUANCE_WINDOW_SECONDS` after
 * it closed: Control gave up on the call, which IAM may have answered after the request closed. A revocation that fails is
 * tried again on the next pass; it is logged without the error, which may carry the credentialed request.
 */
export async function sweepUnfetchedKeys(deps: UnfetchedKeySweepDeps): Promise<UnfetchedKeySweepSummary> {
	const deliveries = deps.repositories.approvalRequestDeliveries
	let expired = (await deliveries.expireUnfetched()).length
	let revoked = 0
	if (deps.iamKeys === undefined) return { expired, revoked }
	for (const request of await deliveries.listFailedUndelivered(KEY_REQUEST_KIND, LATE_ISSUANCE_WINDOW_SECONDS)) {
		let issued: IssuedRequestedApiKey | null
		try {
			issued = await deps.iamKeys.requested(request.id)
		} catch {
			console.warn(`approval request ${request.id}: Control could not ask IAM for a key the failed request may have issued; the next sweep asks again`)
			continue
		}
		if (issued !== null && (await deliveries.putExpired({ requestId: request.id, principalId: issued.principalId }))) expired++
	}
	for (const delivery of await deliveries.listExpired()) {
		try {
			await deps.iamKeys.revoke(delivery.principal_id)
		} catch {
			console.warn(`approval request ${delivery.request_id}: Control could not revoke the unfetched key in IAM; the next sweep tries again`)
			continue
		}
		if (await deliveries.markRevoked(delivery.request_id)) revoked++
	}
	return { expired, revoked }
}
