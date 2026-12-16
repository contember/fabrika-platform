import { Link } from '@buzola/router'
import { useState } from 'react'
import type { createControlClient, DeploymentNamespaceClaimsDto, ReleaseNamespaceClaimsResponse } from '../lib/api'
import { ConfirmDialog } from './ConfirmDialog'
import { Icon } from './Icon'
import { Table } from './Table'

type ControlClient = ReturnType<typeof createControlClient>

/** Control frees the names only once the provider confirms each resource gone, and answers the keys it freed. */
export function releaseNamespaceClaims(
	client: ControlClient,
	namespaceId: string,
	owner: Pick<DeploymentNamespaceClaimsDto, 'appId' | 'env'>,
): Promise<ReleaseNamespaceClaimsResponse> {
	return client.namespaces.releaseClaims({ namespaceId, appId: owner.appId, env: owner.env })
}

/**
 * The resource names each application environment reserves in a namespace, each with its Release action. The page that
 * shows it is behind `namespace.manage`, the permission the release takes, so the action needs no gate of its own.
 */
export function NamespaceClaimsSection(
	{ client, namespaceId, claims, onReleased }: {
		client: ControlClient
		namespaceId: string
		claims: readonly DeploymentNamespaceClaimsDto[]
		onReleased: () => void
	},
) {
	const [confirming, setConfirming] = useState<DeploymentNamespaceClaimsDto | null>(null)
	const [released, setReleased] = useState<{ owner: string; keys: readonly string[] } | null>(null)

	async function release(owner: DeploymentNamespaceClaimsDto) {
		const result = await releaseNamespaceClaims(client, namespaceId, owner)
		setReleased({ owner: `${owner.appId}/${owner.env}`, keys: result.released })
		onReleased()
	}

	if (claims.length === 0 && released === null) return null
	return (
		<section>
			<div className="section-head">
				<Icon name="lock" size={15} />
				<h2>Reserved resource names</h2>
			</div>
			<p className="hint">
				Each environment reserves the names of its resources at the provider, so no other application takes them over. Deleting the environment releases
				them once its resources are gone; release them here only for an environment that stays.
			</p>
			{released !== null && (
				<p className="notice" role="status">
					Released {released.keys.length === 0 ? 'nothing' : released.keys.join(', ')} of {released.owner}.
				</p>
			)}
			{claims.length > 0 && (
				<Table
					colSpan={3}
					head={
						<tr>
							<th>Environment</th>
							<th className="grow">Resource names</th>
							<th>
								<span className="sr-only">Action</span>
							</th>
						</tr>
					}
				>
					{claims.map((owner) => (
						<tr key={`${owner.appId}/${owner.env}`}>
							<td>
								<Link to="apps/detail" params={{ id: owner.appId }}>{owner.appId}/{owner.env}</Link>
							</td>
							<td>
								<code>{owner.resourceKeys.join(', ')}</code>
							</td>
							<td>
								<button type="button" className="small" onClick={() => setConfirming(owner)} aria-haspopup="dialog">
									Release
									<span className="sr-only">{` ${owner.appId}/${owner.env}`}</span>
								</button>
							</td>
						</tr>
					))}
				</Table>
			)}
			{confirming !== null && (
				<ReleaseClaimsDialog
					namespaceId={namespaceId}
					owner={confirming}
					onConfirm={() => release(confirming)}
					onClose={() => setConfirming(null)}
				/>
			)}
		</section>
	)
}

export function ReleaseClaimsDialog(
	{ namespaceId, owner, onConfirm, onClose }: {
		namespaceId: string
		owner: DeploymentNamespaceClaimsDto
		onConfirm: () => Promise<void>
		onClose: () => void
	},
) {
	return (
		<ConfirmDialog
			title="Release resource names"
			confirmLabel="Release names"
			body={
				<>
					<p>
						Release the names <strong>{owner.appId}/{owner.env}</strong> reserves in <strong>{namespaceId}</strong>: {owner.resourceKeys.join(', ')}?
					</p>
					<p>
						The platform first checks at the provider that each of these resources is gone, and refuses, naming it, while any still exists. It deletes
						nothing at the provider: remove the resources there first.
					</p>
				</>
			}
			onConfirm={onConfirm}
			onClose={onClose}
		/>
	)
}
