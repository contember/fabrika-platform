import { useEffect, useState } from 'react'
import { quietIamClient } from '../../lib/iam'
import { type OwnerRead, readOwner } from '../../lib/owner'
import { consoleSession } from '../../lib/session'

// IAM audits every read of a person, and each tab of an application names its owner: one read per person and console
// load, unless it failed.
const reads = new Map<string, Promise<OwnerRead>>()

function sharedOwner(id: string): Promise<OwnerRead> {
	const held = reads.get(id)
	if (held !== undefined) return held
	const read = consoleSession().then((session) => readOwner(session, id, (principalId) => quietIamClient(fetch).principals.get({ principalId })))
	reads.set(id, read)
	void read.then((owner) => {
		if (owner.kind === 'unread') reads.delete(id)
	})
	return read
}

/** Who IAM says the owner is, read after the page; null while nobody is named or IAM has not answered yet. */
export function useOwner(ownerId: string | null): OwnerRead | null {
	const [read, setRead] = useState<{ id: string; owner: OwnerRead } | null>(null)
	useEffect(() => {
		if (ownerId === null) return
		let live = true
		void sharedOwner(ownerId).then((owner) => {
			if (live) setRead({ id: ownerId, owner })
		})
		return () => {
			live = false
		}
	}, [ownerId])
	return read !== null && read.id === ownerId ? read.owner : null
}

/** The owner in a page's head, with the words a person who cannot be named takes. */
export function OwnerName({ ownerId }: { ownerId: string | null }) {
	return <OwnerLabel ownerId={ownerId} owner={useOwner(ownerId)} />
}

export function OwnerLabel({ ownerId, owner }: { ownerId: string | null; owner: OwnerRead | null }) {
	if (ownerId === null) return <>no owner</>
	if (owner?.kind === 'person') {
		return (
			<>
				owner <span title={owner.email ?? undefined}>{owner.label}</span>
				{owner.disabled && ' (account disabled)'}
			</>
		)
	}
	return <span title={ownerId}>{owner === null ? 'owner…' : owner.kind === 'gone' ? 'owner’s account is gone' : 'owner’s name not readable'}</span>
}
