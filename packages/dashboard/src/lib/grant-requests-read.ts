import type { RpcFetch } from '@fabrika/app'
import type { GrantRequestDto } from '@fabrika/iam-contract'

/**
 * IAM audits every read of the grant requests, so the overview's Access half and the rail's count share one read: a
 * read for the same viewer through the same fetch, younger than what the caller accepts, answers both, one still in
 * flight included. A failed read is forgotten at once, so the next caller reads again. Keyed by viewer, so a sign-out
 * and another person's sign-in in the same tab never see the last person's list.
 */
let last: { viewer: string | null; fetcher: RpcFetch; at: number; items: Promise<GrantRequestDto[]> } | null = null

export function sharedGrantRequests(
	viewer: string | null,
	fetcher: RpcFetch,
	maxAgeMs: number,
	read: () => Promise<GrantRequestDto[]>,
): Promise<GrantRequestDto[]> {
	const now = Date.now()
	if (last !== null && last.viewer === viewer && last.fetcher === fetcher && now - last.at < maxAgeMs) return last.items
	const entry = { viewer, fetcher, at: now, items: read() }
	last = entry
	entry.items.catch(() => {
		if (last === entry) last = null
	})
	return entry.items
}

/** A grant request was decided here: the next read asks IAM again. */
export function forgetGrantRequests(): void {
	last = null
}
