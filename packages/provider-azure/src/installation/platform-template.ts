// The platform's resource group of an Azure installation as a Resource Manager template: what the platform's own
// services run in and as. `template.ts` nests it into the foundation; Control's role does not reach this group.
//
// - A user-assigned identity for each platform service, Control among them (`platform-storage.ts`). Here and not in the
//   applications' group, so Control's role, which covers every identity of that group, reaches neither its own
//   identity nor another service's.
// - A network of the platform's own, apart from the applications' and not peered with it: no namespace's subnet has a
//   route to a platform service or its database.
// - The Container Apps managed environment the platform's services run in, in its own subnet of that network. It is
//   external, as a namespace's is: the platform's proxy is the one app with a public ingress.
// - The Log Analytics workspace, and the diagnostic setting that sends the environment's logs there. The environment
//   hands its logs to Azure Monitor and holds no workspace key, and the workspace takes no key either.
// - The database the services share, in a second subnet of the network (`platform-database.ts`).
// - The storage account with Control's run logs and Operations' objects (`platform-storage.ts`).
// - The key vaults with the services' passwords and keys, one for each identity (`platform-vaults.ts`).
//
// The resources' names are fixed, since the group is the platform's alone, but the database server's, the storage
// account's and the vaults', which are unique in Azure, and Control's identity's: those the operator may name.
//
// UNVERIFIED, from Microsoft's template reference and none deployed: the workspace's API version and its
// `disableLocalAuth`; the diagnostic setting's form and its two categories; that a diagnostic setting still delivers
// to a workspace without local authentication; and `defaultOutboundAccess`, which is written out because its default
// changed with newer API versions.

import {
	ENVIRONMENT_DELEGATION,
	IDENTITY_API_VERSION,
	MANAGED_ENVIRONMENT_API_VERSION,
	managedEnvironmentProperties,
	NETWORK_API_VERSION,
} from '../azure/placement'
import { type AzureGroupTemplate, GROUP_SCHEMA } from './group-template'
import { type AzureInstallationModel, platformSubnetPrefix } from './model'
import { DATABASE_PASSWORD_PARAMETER, DATABASE_PASSWORD_PARAMETER_TYPE, platformDatabaseResources, platformDatabaseSubnet } from './platform-database'
import {
	PLATFORM_IDENTITIES,
	platformIdentities,
	platformIdentityId,
	platformIdentityResources,
	platformPrincipalId,
	platformPrincipalName,
	platformStorageResources,
} from './platform-storage'
import { platformVaultResources } from './platform-vaults'

export const WORKSPACE_API_VERSION = '2023-09-01'
export const DIAGNOSTIC_SETTING_API_VERSION = '2021-05-01-preview'

/** The name of the platform's network, managed environment, workspace and diagnostic setting, each its kind's only one. */
export const AZURE_PLATFORM_RESOURCE = 'fabrika-platform'
export const PLATFORM_ENVIRONMENT_SUBNET = 'environment'
/** The environment's log categories: what the services print, and what the environment says of them. */
export const PLATFORM_LOG_CATEGORIES = ['ContainerAppConsoleLogs', 'ContainerAppSystemLogs'] as const
/** A workspace's default; the first 31 days are part of the ingestion price. */
export const PLATFORM_LOG_RETENTION_DAYS = 30

/**
 * The platform's group. Its outputs are what the subscription's template and the applications' group read of it.
 * `model` is one `azureInstallationModel` checked, so every name is in its one form.
 */
export function azurePlatformGroupTemplate(model: AzureInstallationModel): AzureGroupTemplate {
	const names = platformIdentities(model)
	const controlId = platformIdentityId(names.control)
	const networkId = `[resourceId('Microsoft.Network/virtualNetworks', '${AZURE_PLATFORM_RESOURCE}')]`
	const environmentSubnetId =
		`[resourceId('Microsoft.Network/virtualNetworks/subnets', '${AZURE_PLATFORM_RESOURCE}', '${PLATFORM_ENVIRONMENT_SUBNET}')]`
	const environmentId = `[resourceId('Microsoft.App/managedEnvironments', '${AZURE_PLATFORM_RESOURCE}')]`
	const workspaceId = `[resourceId('Microsoft.OperationalInsights/workspaces', '${AZURE_PLATFORM_RESOURCE}')]`
	return {
		$schema: GROUP_SCHEMA,
		contentVersion: '1.0.0.0',
		parameters: { [DATABASE_PASSWORD_PARAMETER]: DATABASE_PASSWORD_PARAMETER_TYPE },
		resources: [
			...platformIdentityResources(model),
			{
				type: 'Microsoft.Network/virtualNetworks',
				apiVersion: NETWORK_API_VERSION,
				name: AZURE_PLATFORM_RESOURCE,
				location: model.location,
				properties: {
					addressSpace: { addressPrefixes: [model.platformAddressSpace] },
					// Every subnet of this network is the template's, so they are written in it: nothing else makes one here.
					subnets: [
						{
							name: PLATFORM_ENVIRONMENT_SUBNET,
							properties: {
								addressPrefix: platformSubnetPrefix(model, 'environment'),
								defaultOutboundAccess: true,
								delegations: [{ name: 'fabrika-environment', properties: { serviceName: ENVIRONMENT_DELEGATION } }],
							},
						},
						platformDatabaseSubnet(platformSubnetPrefix(model, 'database')),
					],
				},
			},
			{
				type: 'Microsoft.OperationalInsights/workspaces',
				apiVersion: WORKSPACE_API_VERSION,
				name: AZURE_PLATFORM_RESOURCE,
				location: model.location,
				properties: {
					sku: { name: 'PerGB2018' },
					retentionInDays: PLATFORM_LOG_RETENTION_DAYS,
					features: { disableLocalAuth: true },
				},
			},
			{
				type: 'Microsoft.App/managedEnvironments',
				apiVersion: MANAGED_ENVIRONMENT_API_VERSION,
				name: AZURE_PLATFORM_RESOURCE,
				location: model.location,
				dependsOn: [networkId],
				properties: managedEnvironmentProperties(environmentSubnetId),
			},
			{
				type: 'Microsoft.Insights/diagnosticSettings',
				apiVersion: DIAGNOSTIC_SETTING_API_VERSION,
				name: AZURE_PLATFORM_RESOURCE,
				scope: `Microsoft.App/managedEnvironments/${AZURE_PLATFORM_RESOURCE}`,
				dependsOn: [environmentId, workspaceId],
				properties: { workspaceId, logs: PLATFORM_LOG_CATEGORIES.map((category) => ({ category, enabled: true })) },
			},
			...platformDatabaseResources(model, AZURE_PLATFORM_RESOURCE),
			...platformStorageResources(model),
			...platformVaultResources(model),
		],
		outputs: {
			...Object.fromEntries(PLATFORM_IDENTITIES.map((service) => [
				platformPrincipalName(service),
				{ type: 'string', value: `[${platformPrincipalId(names[service])}]` },
			])),
			controlClientId: { type: 'string', value: `[reference(${controlId}, '${IDENTITY_API_VERSION}').clientId]` },
			controlIdentityId: { type: 'string', value: `[${controlId}]` },
		},
	}
}
