// The identities the platform's services run as on Azure, and the storage account their objects are in, as part of the
// platform's group (`platform-template.ts`).
//
// - **One identity for each service** beside Control's: IAM's, Operations' and the proxy's, and one for the job that sets
//   the database up. Each pulls the platform's images (`template.ts`, since the registry is in the applications' group),
//   reads its own vault (`platform-vaults.ts`) and holds nothing else but what is said here.
// - **One storage account with a container for each service that keeps objects**: Control's run logs and Operations'
//   payloads and artifacts. The service's identity holds `Storage Blob Data Contributor` on its own container alone, so
//   neither reads the other's.
// - **No key opens it.** Shared key access is off, which refuses the account's two keys and every signature made with
//   one; so are local users and anonymous reads. A request carries an Entra token of an identity with a role.
// - **Its endpoint is public**, as the objects' is on AWS: what closes it is that every request has to carry such a token.
// - **A deleted or overwritten blob is kept for a week**, and so is a deleted container. What Operations' retention
//   deletes is therefore gone a week later, not at once, and each rewrite of a growing run log leaves the one before it
//   for as long.
// - **No lock of its own**, unlike the database server: a delete lock also refuses to remove the role assignments under
//   it, so an upgrade could no longer change who reaches a container. The server's lock still keeps the group.
//
// UNVERIFIED, from Microsoft's reference and none deployed: the API version; that an assignment's scope takes a
// container in the relative form; that the role works in a container app within minutes of the deployment (Microsoft
// gives up to ten for an assignment to take effect).

import { IDENTITY_API_VERSION, ROLE_ASSIGNMENT_API_VERSION } from '../azure/placement'
import type { TemplateResource } from './group-template'
import { AZURE_SERVICE_IDENTITIES, type AzureInstallationModel } from './model'

export const STORAGE_API_VERSION = '2026-09-01'
/**
 * `Storage Blob Data Contributor`: reads, writes and deletes blobs, here of one container. It also covers the container
 * itself, so a service can delete its own; the soft delete brings it back for a week.
 */
export const BLOB_CONTRIBUTOR_ROLE = 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'
/** How long a deleted or overwritten blob, and a deleted container, can be brought back. */
export const STORAGE_SOFT_DELETE_DAYS = 7
export const RUN_LOGS_CONTAINER = 'run-logs'
export const OPERATIONS_CONTAINER = 'operations'

/** What of the platform runs as an identity of its own: its services, and the job that sets their database up. */
export const PLATFORM_IDENTITIES = ['control', 'iam', 'operations', 'proxy', 'setup'] as const
export type PlatformIdentity = (typeof PLATFORM_IDENTITIES)[number]

/** Each service's identity by name. Control's is the one whose name an operator chooses. */
export const platformIdentities = (model: Pick<AzureInstallationModel, 'controlIdentity'>): Readonly<Record<PlatformIdentity, string>> => ({
	control: model.controlIdentity,
	...AZURE_SERVICE_IDENTITIES,
})

/** An identity's id in a template of the platform's group, without the brackets of a whole expression. */
export const platformIdentityId = (name: string): string => `resourceId('Microsoft.ManagedIdentity/userAssignedIdentities', '${name}')`

/** The service principal a role is assigned to, in the same form. */
export const platformPrincipalId = (name: string): string => `reference(${platformIdentityId(name)}, '${IDENTITY_API_VERSION}').principalId`

/** The output of the platform's group's template, and the parameter of the applications', that carries a service's principal. */
export const platformPrincipalName = (service: PlatformIdentity): string => `${service}PrincipalId`

/** The identities, for the platform's group. */
export function platformIdentityResources(model: AzureInstallationModel): readonly TemplateResource[] {
	const names = platformIdentities(model)
	return PLATFORM_IDENTITIES.map((service) => ({
		type: 'Microsoft.ManagedIdentity/userAssignedIdentities',
		apiVersion: IDENTITY_API_VERSION,
		name: names[service],
		location: model.location,
	}))
}

/**
 * A storage account no key opens, and how long it keeps what was deleted: the platform's here, and the one of the
 * applications' files in their group (`template.ts`).
 */
export function storageAccountResources(account: string, location: string): readonly TemplateResource[] {
	const kept = { enabled: true, days: STORAGE_SOFT_DELETE_DAYS }
	return [
		{
			type: 'Microsoft.Storage/storageAccounts',
			apiVersion: STORAGE_API_VERSION,
			name: account,
			location,
			kind: 'StorageV2',
			sku: { name: 'Standard_LRS' },
			properties: {
				accessTier: 'Hot',
				allowSharedKeyAccess: false,
				allowBlobPublicAccess: false,
				allowCrossTenantReplication: false,
				isLocalUserEnabled: false,
				minimumTlsVersion: 'TLS1_2',
				supportsHttpsTrafficOnly: true,
				publicNetworkAccess: 'Enabled',
			},
		},
		{
			type: 'Microsoft.Storage/storageAccounts/blobServices',
			apiVersion: STORAGE_API_VERSION,
			name: `${account}/default`,
			dependsOn: [`[resourceId('Microsoft.Storage/storageAccounts', '${account}')]`],
			properties: { deleteRetentionPolicy: kept, containerDeleteRetentionPolicy: kept },
		},
	]
}

/** The storage account, its two containers and each one's role assignment, for the platform's group. */
export function platformStorageResources(model: AzureInstallationModel): readonly TemplateResource[] {
	const account = model.storageAccount
	const names = platformIdentities(model)
	const serviceId = `[resourceId('Microsoft.Storage/storageAccounts/blobServices', '${account}', 'default')]`
	const container = (name: string, identity: string): readonly TemplateResource[] => {
		const containerId = `resourceId('Microsoft.Storage/storageAccounts/blobServices/containers', '${account}', 'default', '${name}')`
		return [
			{
				type: 'Microsoft.Storage/storageAccounts/blobServices/containers',
				apiVersion: STORAGE_API_VERSION,
				name: `${account}/default/${name}`,
				dependsOn: [serviceId],
				properties: { publicAccess: 'None' },
			},
			{
				type: 'Microsoft.Authorization/roleAssignments',
				apiVersion: ROLE_ASSIGNMENT_API_VERSION,
				name: `[guid(${containerId}, '${identity}', '${BLOB_CONTRIBUTOR_ROLE}')]`,
				scope: `Microsoft.Storage/storageAccounts/${account}/blobServices/default/containers/${name}`,
				dependsOn: [`[${containerId}]`, `[${platformIdentityId(identity)}]`],
				properties: {
					roleDefinitionId: `[subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '${BLOB_CONTRIBUTOR_ROLE}')]`,
					principalId: `[${platformPrincipalId(identity)}]`,
					principalType: 'ServicePrincipal',
				},
			},
		]
	}
	return [
		...storageAccountResources(account, model.location),
		...container(RUN_LOGS_CONTAINER, names.control),
		...container(OPERATIONS_CONTAINER, names.operations),
	]
}
