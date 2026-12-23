// One namespace with one approved member, for the tests of its proxy.

import { contractDigest } from '@fabrika/auth-core'
import type {
	ProviderApprovedAccess,
	ProviderDeploymentNamespace,
	ProviderNamespaceEvents,
	ProviderNamespaceMember,
} from '@fabrika/provider-contract'
import { schemaFromContract } from '../../../../app/src/contract/platform'
import { notesArtifact } from '../../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { azureAppArtifactCodec, type AzureAppTarget, type AzureNamespaceTarget, azureNamespaceTargetCodec } from '../../codecs'
import { azureNamespaceTargetEnvelope, type AzureProxySource } from '../../namespace'

export const INSTALLATION: AzureAppTarget = {
	subscriptionId: '0f1e2d3c-4b5a-4968-8776-655443322110',
	resourceGroup: 'fabrika-prod',
	location: 'germanywestcentral',
	registry: 'fabrikaprod',
}
export const PROXY_SOURCE: AzureProxySource = { repository: 'contember/fabrika-platform', commitSha: 'd'.repeat(40) }
export const PROXY_REPOSITORY = 'fabrika/apps/namespace_proxy/n6-shared-prod'

/** The target of a provisioned namespace whose proxy nothing is built of. */
export const PLANNED: AzureNamespaceTarget = {
	subscriptionId: INSTALLATION.subscriptionId,
	resourceGroup: INSTALLATION.resourceGroup,
	location: INSTALLATION.location,
	managedEnvironment: 'n6-shared-prod',
	sizing: 'cheap',
	subnetPrefix: '10.20.1.0/27',
	proxyRepository: PROXY_SOURCE.repository,
	proxyCommitSha: PROXY_SOURCE.commitSha,
}

export const namespaceOf = (target: AzureNamespaceTarget): ProviderDeploymentNamespace => ({
	id: 'shared',
	env: 'prod',
	target: azureNamespaceTargetEnvelope(target),
})
export const targetOf = (namespace: ProviderDeploymentNamespace): AzureNamespaceTarget => azureNamespaceTargetCodec.decode(namespace.target.payload)

/** The notes contract without what needs a database (its tables, job and webhook mount) and without files. */
const { github: _, ...mounts } = notesArtifact.mounts
const contract = { ...notesArtifact, tables: {}, jobs: {}, files: {}, fileKinds: {}, mounts }
const access: ProviderApprovedAccess = { contract, contractDigest: contractDigest(contract), schema: schemaFromContract(contract), checker: '0.9.1' }
const payload = azureAppArtifactCodec.encode({ contractDigest: contractDigest(contract), healthPath: '/healthz' })

export const member = (change: Partial<ProviderNamespaceMember> = {}): ProviderNamespaceMember => ({
	appId: 'notes',
	env: 'prod',
	domain: 'notes.example.com',
	artifact: { provider: 'azure', version: azureAppArtifactCodec.version, payload },
	access,
	proxySecret: 'member-secret-not-to-leak',
	...change,
})

/** Events that keep every target recorded, and say in `calls` that it was. */
export function recorder(calls: string[]): ProviderNamespaceEvents & { readonly targets: AzureNamespaceTarget[] } {
	const targets: AzureNamespaceTarget[] = []
	return {
		targets,
		checkpoint: async (namespace) => {
			calls.push('checkpoint')
			targets.push(targetOf(namespace))
		},
		boundary: async () => {
			calls.push('boundary')
		},
	}
}
