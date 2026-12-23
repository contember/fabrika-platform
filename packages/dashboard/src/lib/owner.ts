import { RpcError, type RpcFetch } from '@fabrika/app'
import type { PrincipalListItem } from '@fabrika/iam-contract'
import type { createControlClient } from './api'
import type { ConsoleCaller } from './console-access'
import { quietIamClient } from './iam'

/**
 * What IAM says of the person an application names as its owner (`AppDto.ownerId`). Control keeps the id alone and never
 * checks it, so a person deleted since is `gone`; `unread` is a refusal or an outage and says nothing about the person.
 */
export type OwnerRead =
	| { readonly kind: 'person'; readonly label: string; readonly email: string | null; readonly disabled: boolean }
	| { readonly kind: 'gone' }
	| { readonly kind: 'unread'; readonly problem: 'forbidden' | 'unavailable' }

/** One audited read of IAM, and none for the caller themselves or for a caller who administers no people. */
export async function readOwner(
	caller: Pick<ConsoleCaller, 'access' | 'iam'>,
	id: string,
	getPrincipal: (principalId: string) => Promise<PrincipalListItem>,
): Promise<OwnerRead> {
	const viewer = caller.access?.principal ?? null
	if (viewer?.id === id) return { kind: 'person', label: viewer.label, email: null, disabled: false }
	if (caller.iam === false) return { kind: 'unread', problem: 'forbidden' }
	try {
		const { label, email, status } = await getPrincipal(id)
		return { kind: 'person', label, email, disabled: status === 'disabled' }
	} catch (cause) {
		if (!(cause instanceof RpcError)) return { kind: 'unread', problem: 'unavailable' }
		// IAM's own answer about this id; a 404 of anything on the way to IAM carries another type.
		if (cause.httpStatus === 404 && cause.type === 'not_found') return { kind: 'gone' }
		return { kind: 'unread', problem: cause.httpStatus === 403 ? 'forbidden' : 'unavailable' }
	}
}

/** The people the picker offers for a search. `limited` says IAM holds more matches than it returned. */
export interface OwnerCandidates {
	readonly people: readonly PrincipalListItem[]
	readonly limited: boolean
}

const CANDIDATES_PAGE = 20

/**
 * Active people whose name or email holds the words, the current owner left out: that is no change. IAM filters by
 * status, so disabled accounts take no place of the page. Null when IAM refuses or cannot be reached.
 */
export async function findOwnerCandidates(query: string, ownerId: string | null, fetcher: RpcFetch = fetch): Promise<OwnerCandidates | null> {
	try {
		const page = await quietIamClient(fetcher).principals.list({ type: 'user', status: 'active', q: query, limit: CANDIDATES_PAGE })
		return { people: page.items.filter((person) => person.id !== ownerId), limited: page.nextCursor !== null }
	} catch {
		return null
	}
}

/**
 * Names the owner, or removes it with null. Answers null once saved, else why not: Control's message as it is, which
 * for a change that waits for an approval says so and holds its link.
 */
export async function saveOwner(client: ReturnType<typeof createControlClient>, appId: string, ownerId: string | null): Promise<string | null> {
	try {
		await client.apps.update({ appId, app: { ownerId } })
		return null
	} catch (cause) {
		return cause instanceof RpcError ? cause.message : 'Saving the owner failed.'
	}
}
