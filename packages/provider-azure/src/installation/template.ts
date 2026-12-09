// The foundation of an Azure installation as a Resource Manager template, rendered from its model alone: what the
// namespace capability and a deploy need to exist before Control runs, and Control's rights over it. It is deployed
// into the installation's own resource group by the operator (`az deployment group create`); nothing here calls Azure.
//
// - The virtual network, with no subnet of its own: every namespace's subnet is made in it by Control.
// - The registry, with no admin user and no anonymous pull, in the role assignment mode that honours a role under a
//   condition on a repository (`AbacRepositoryPermissions`): an environment's identity reads its own repository only.
// - Control's user-assigned identity, and two role assignments for it: `Contributor` on the resource group (the
//   registry's runs, container apps and jobs, subnets, managed environments, identities), and `Role Based Access
//   Control Administrator` on the registry under a condition that lets it assign and remove one role only, the
//   repository reader, to service principals only. `Contributor` assigns no role, so that condition is the whole of
//   what Control can grant.
//
// NOT IN IT YET: the platform's own services (IAM, Control, Operations and their database, storage and container
// apps), so this template makes no running installation.
//
// UNVERIFIED, from Microsoft's template reference and none deployed: the registry's API version and the mode's value;
// that `Contributor` on the group is enough to schedule a registry run that pushes in that mode; the condition's text
// (Microsoft's own example for one role and one principal type); and that deploying this template again leaves the
// subnets Control made in place (a virtual network sent without `subnets` has removed them in older API versions).
// Until that last one is seen, the template is deployed once and not again.

import { IDENTITY_API_VERSION, NETWORK_API_VERSION, REPOSITORY_READER_ROLE, ROLE_ASSIGNMENT_API_VERSION } from '../azure/placement'
import type { AzureInstallationModel } from './model'

export const REGISTRY_TEMPLATE_API_VERSION = '2026-11-01'
/** `Contributor`: everything in its scope but role assignments. */
export const CONTRIBUTOR_ROLE = 'b24988ac-6180-42a0-ab88-20f7382dd24c'
/** `Role Based Access Control Administrator`: role assignments, here under a condition. */
export const ROLE_ASSIGNER_ROLE = 'f58310d9-a9f6-439a-9e8d-f62e7b41a168'

type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json }

export interface AzureFoundationTemplate {
	readonly $schema: string
	readonly contentVersion: string
	readonly resources: readonly { readonly [key: string]: Json }[]
	readonly outputs: { readonly [name: string]: { readonly type: string; readonly value: string } }
}

/**
 * The condition of Control's right to assign roles: a write or a delete of a role assignment is allowed only for the
 * repository reader role and a service principal. Microsoft's form for "constrain roles and principal types".
 */
export function roleAssignerCondition(): string {
	const constrained = (attribute: '@Request' | '@Resource'): string => {
		const of = `${attribute}[Microsoft.Authorization/roleAssignments`
		const role = `${of}:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${REPOSITORY_READER_ROLE}}`
		const principal = `${of}:PrincipalType] ForAnyOfAnyValues:StringEqualsIgnoreCase {'ServicePrincipal'}`
		return `(${role} AND ${principal})`
	}
	const write = `((!(ActionMatches{'Microsoft.Authorization/roleAssignments/write'})) OR ${constrained('@Request')})`
	const remove = `((!(ActionMatches{'Microsoft.Authorization/roleAssignments/delete'})) OR ${constrained('@Resource')})`
	return `${write} AND ${remove}`
}

/** The foundation's template. `model` is one `azureInstallationModel` checked, so every name is in its one form. */
export function azureFoundationTemplate(model: AzureInstallationModel): AzureFoundationTemplate {
	const identityId = `resourceId('Microsoft.ManagedIdentity/userAssignedIdentities', '${model.controlIdentity}')`
	const registryId = `resourceId('Microsoft.ContainerRegistry/registries', '${model.registry}')`
	const principal = `[reference(${identityId}, '${IDENTITY_API_VERSION}').principalId]`
	const role = (id: string): string => `[subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '${id}')]`
	return {
		$schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
		contentVersion: '1.0.0.0',
		resources: [
			{
				type: 'Microsoft.Network/virtualNetworks',
				apiVersion: NETWORK_API_VERSION,
				name: model.virtualNetwork,
				location: model.location,
				properties: { addressSpace: { addressPrefixes: [model.addressSpace] } },
			},
			{
				type: 'Microsoft.ContainerRegistry/registries',
				apiVersion: REGISTRY_TEMPLATE_API_VERSION,
				name: model.registry,
				location: model.location,
				sku: { name: 'Basic' },
				properties: { adminUserEnabled: false, anonymousPullEnabled: false, roleAssignmentMode: 'AbacRepositoryPermissions' },
			},
			{
				type: 'Microsoft.ManagedIdentity/userAssignedIdentities',
				apiVersion: IDENTITY_API_VERSION,
				name: model.controlIdentity,
				location: model.location,
			},
			{
				type: 'Microsoft.Authorization/roleAssignments',
				apiVersion: ROLE_ASSIGNMENT_API_VERSION,
				name: `[guid(resourceGroup().id, '${model.controlIdentity}', '${CONTRIBUTOR_ROLE}')]`,
				dependsOn: [`[${identityId}]`],
				properties: { roleDefinitionId: role(CONTRIBUTOR_ROLE), principalId: principal, principalType: 'ServicePrincipal' },
			},
			{
				type: 'Microsoft.Authorization/roleAssignments',
				apiVersion: ROLE_ASSIGNMENT_API_VERSION,
				name: `[guid(${registryId}, '${model.controlIdentity}', '${ROLE_ASSIGNER_ROLE}')]`,
				scope: `[${registryId}]`,
				dependsOn: [`[${identityId}]`, `[${registryId}]`],
				properties: {
					roleDefinitionId: role(ROLE_ASSIGNER_ROLE),
					principalId: principal,
					principalType: 'ServicePrincipal',
					condition: roleAssignerCondition(),
					conditionVersion: '2.0',
				},
			},
		],
		outputs: {
			// Control's `FABRIKA_AZURE_CLIENT_ID`, and the identity's id its container app is given.
			controlClientId: { type: 'string', value: `[reference(${identityId}, '${IDENTITY_API_VERSION}').clientId]` },
			controlIdentityId: { type: 'string', value: `[${identityId}]` },
		},
	}
}
