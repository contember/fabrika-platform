// The foundation of an Azure installation as a Resource Manager template, rendered from its model alone: what the
// namespace capability and a deploy need to exist before Control runs, and Control's rights over it. It is deployed
// into the installation's own resource group by the operator (`az deployment group create`); nothing here calls Azure.
//
// - The virtual network, with no subnet of its own: every namespace's subnet is made in it by Control.
// - The registry, with no admin user and no anonymous pull, in the role assignment mode that honours a role under a
//   condition on a repository (`AbacRepositoryPermissions`): an environment's identity reads its own repository only.
// - Control's user-assigned identity, and three role assignments for it. The first is a custom role of the resource
//   group, made here, with the actions the provider's clients call and no other (`CONTROL_ACTIONS`): no built-in
//   `Contributor`, which would let Control rewrite the registry (its role assignment mode, its admin user, its tokens)
//   and own everything else that is ever put into the group. The second is `Role Based Access Control Administrator`
//   on the registry under a condition that lets it assign and remove one role only, the repository reader, to service
//   principals only. The custom role holds no role assignment action, so that condition is the whole of what Control
//   can grant. The third is `Container Registry Repository Writer` on the registry under a condition that holds its
//   reads and writes to the applications' repositories (`fabrika/apps/`): a build's run reaches the registry as its
//   caller, Control (`azure/acr.ts`), because a registry in this mode gives a run no access to itself of its own.
//
// NOT IN IT YET: the platform's own services (IAM, Control, Operations and their database, storage and container
// apps), so this template makes no running installation. The custom role covers every container app, job and identity
// of the group, so those services do not join this group as it stands: they get a group of their own, or the role is
// narrowed to names first.
//
// UNVERIFIED, from Microsoft's template reference and none deployed: the registry's API version and the mode's value;
// each action's name in the custom role (a wrong one refuses a call of Control's, it grants nothing more); that a
// role definition deploys into a resource group and is assigned by that id; the conditions' text (Microsoft's own
// examples for one role and one principal type, and for a repository prefix; the ABAC page lists the writer among the
// "ABAC-enabled built-in roles" and says to select all its actions to hold them to the prefix, which the writer's
// condition does); that a run scheduled as its caller pushes with the
// caller's repository roles; and that deploying this template again leaves the subnets Control made in place (a
// virtual network sent without `subnets` has removed them in older API versions). Until that last one is seen, the
// template is deployed once and not again.

import { IDENTITY_API_VERSION, NETWORK_API_VERSION, REPOSITORY_READER_ROLE, ROLE_ASSIGNMENT_API_VERSION } from '../azure/placement'
import { AZURE_COORDINATES_OUTPUT, AZURE_COORDINATES_VERSION } from './coordinates'
import type { AzureInstallationModel } from './model'

export const REGISTRY_TEMPLATE_API_VERSION = '2026-11-01'
/** `Role Based Access Control Administrator`: role assignments, here under a condition. */
export const ROLE_ASSIGNER_ROLE = 'f58310d9-a9f6-439a-9e8d-f62e7b41a168'
/** `Container Registry Repository Writer`: reads and writes images, tags and metadata of repositories, under a condition. */
export const REPOSITORY_WRITER_ROLE = '2a1e307c-b015-4ebd-883e-5b7698a07328'
/** The repositories Control's builds push to: every application environment's (`resources.ts`), and no other. */
export const CONTROL_REPOSITORY_PREFIX = 'fabrika/apps/'
/** The writer role's data actions, each of which its condition holds to `CONTROL_REPOSITORY_PREFIX`. */
const REPOSITORY_WRITER_ACTIONS = ['content/read', 'metadata/read', 'content/write', 'metadata/write'] as const
/**
 * What Control's identity may do in the installation's resource group: one line per call a client of this package
 * makes. A new call of a client adds its action here, or Azure refuses it.
 */
export const CONTROL_ACTIONS: readonly string[] = [
	// An application's workloads (`azure/container-apps.ts`).
	'Microsoft.App/containerApps/read',
	'Microsoft.App/containerApps/write',
	'Microsoft.App/containerApps/revisions/read',
	'Microsoft.App/jobs/read',
	'Microsoft.App/jobs/write',
	'Microsoft.App/jobs/start/action',
	'Microsoft.App/jobs/stop/action',
	'Microsoft.App/jobs/executions/read',
	// A namespace's managed environment in its subnet, and an environment's pull identity (`azure/placement.ts`).
	'Microsoft.App/managedEnvironments/read',
	'Microsoft.App/managedEnvironments/write',
	'Microsoft.App/managedEnvironments/join/action',
	'Microsoft.Network/virtualNetworks/read',
	'Microsoft.Network/virtualNetworks/subnets/read',
	'Microsoft.Network/virtualNetworks/subnets/write',
	'Microsoft.Network/virtualNetworks/subnets/join/action',
	'Microsoft.ManagedIdentity/userAssignedIdentities/read',
	'Microsoft.ManagedIdentity/userAssignedIdentities/write',
	'Microsoft.ManagedIdentity/userAssignedIdentities/assign/action',
	// The build (`azure/acr.ts`): the source's upload URL, the run, its state and its log.
	'Microsoft.ContainerRegistry/registries/read',
	'Microsoft.ContainerRegistry/registries/listBuildSourceUploadUrl/action',
	'Microsoft.ContainerRegistry/registries/scheduleRun/action',
	'Microsoft.ContainerRegistry/registries/runs/read',
	'Microsoft.ContainerRegistry/registries/runs/cancel/action',
	'Microsoft.ContainerRegistry/registries/runs/listLogSasUrl/action',
]

type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json }

export interface AzureFoundationTemplate {
	readonly $schema: string
	readonly contentVersion: string
	readonly resources: readonly { readonly [key: string]: Json }[]
	readonly outputs: { readonly [name: string]: { readonly type: string; readonly value: Json } }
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

/**
 * The condition of Control's writer role: outside the role's four data actions it changes nothing, and for them the
 * repository's name starts with the applications' prefix, its trailing slash included (without it, `fabrika/apps`
 * would also admit `fabrika/apps-other`). Microsoft's form for a repository prefix, over every action of the role.
 */
export function repositoryWriteCondition(): string {
	const actions = REPOSITORY_WRITER_ACTIONS.map((action) => `!(ActionMatches{'Microsoft.ContainerRegistry/registries/repositories/${action}'})`)
	const named = `@Request[Microsoft.ContainerRegistry/registries/repositories:name] StringStartsWithIgnoreCase '${CONTROL_REPOSITORY_PREFIX}'`
	return `((${actions.join(' AND ')}) OR (${named}))`
}

/** The foundation's template. `model` is one `azureInstallationModel` checked, so every name is in its one form. */
export function azureFoundationTemplate(model: AzureInstallationModel): AzureFoundationTemplate {
	const identityId = `resourceId('Microsoft.ManagedIdentity/userAssignedIdentities', '${model.controlIdentity}')`
	const registryId = `resourceId('Microsoft.ContainerRegistry/registries', '${model.registry}')`
	const principal = `[reference(${identityId}, '${IDENTITY_API_VERSION}').principalId]`
	const role = (id: string): string => `[subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '${id}')]`
	// The custom role's name is derived from the group, so two installations in one subscription hold two roles.
	const controlRoleName = `guid(resourceGroup().id, '${model.controlIdentity}', 'role')`
	const controlRoleId = `resourceId('Microsoft.Authorization/roleDefinitions', ${controlRoleName})`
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
				type: 'Microsoft.Authorization/roleDefinitions',
				apiVersion: ROLE_ASSIGNMENT_API_VERSION,
				name: `[${controlRoleName}]`,
				properties: {
					// It is unique in its directory, and a group's name repeats across subscriptions: the subscription is in it too.
					roleName: `[concat('fabrika Control of ', resourceGroup().name, ' in ', subscription().subscriptionId)]`,
					description: "What fabrika's Control calls in its installation's resource group.",
					type: 'CustomRole',
					permissions: [{ actions: CONTROL_ACTIONS, notActions: [], dataActions: [], notDataActions: [] }],
					assignableScopes: ['[resourceGroup().id]'],
				},
			},
			{
				type: 'Microsoft.Authorization/roleAssignments',
				apiVersion: ROLE_ASSIGNMENT_API_VERSION,
				name: `[guid(resourceGroup().id, '${model.controlIdentity}', 'control')]`,
				dependsOn: [`[${identityId}]`, `[${controlRoleId}]`],
				properties: { roleDefinitionId: `[${controlRoleId}]`, principalId: principal, principalType: 'ServicePrincipal' },
			},
			{
				type: 'Microsoft.Authorization/roleAssignments',
				apiVersion: ROLE_ASSIGNMENT_API_VERSION,
				name: `[guid(${registryId}, '${model.controlIdentity}', '${ROLE_ASSIGNER_ROLE}')]`,
				// An extension resource's scope in the relative form Microsoft's template reference shows.
				scope: `Microsoft.ContainerRegistry/registries/${model.registry}`,
				dependsOn: [`[${identityId}]`, `[${registryId}]`],
				properties: {
					roleDefinitionId: role(ROLE_ASSIGNER_ROLE),
					principalId: principal,
					principalType: 'ServicePrincipal',
					condition: roleAssignerCondition(),
					conditionVersion: '2.0',
				},
			},
			{
				type: 'Microsoft.Authorization/roleAssignments',
				apiVersion: ROLE_ASSIGNMENT_API_VERSION,
				name: `[guid(${registryId}, '${model.controlIdentity}', '${REPOSITORY_WRITER_ROLE}')]`,
				scope: `Microsoft.ContainerRegistry/registries/${model.registry}`,
				dependsOn: [`[${identityId}]`, `[${registryId}]`],
				properties: {
					roleDefinitionId: role(REPOSITORY_WRITER_ROLE),
					principalId: principal,
					principalType: 'ServicePrincipal',
					condition: repositoryWriteCondition(),
					conditionVersion: '2.0',
				},
			},
		],
		outputs: {
			// Each of Control's `FABRIKA_AZURE_*` variables, answered by the deployment itself: the subscription and the
			// group are where the template was deployed, never what a plan was told.
			FABRIKA_AZURE_CLIENT_ID: { type: 'string', value: `[reference(${identityId}, '${IDENTITY_API_VERSION}').clientId]` },
			FABRIKA_AZURE_SUBSCRIPTION_ID: { type: 'string', value: '[subscription().subscriptionId]' },
			FABRIKA_AZURE_RESOURCE_GROUP: { type: 'string', value: '[resourceGroup().name]' },
			FABRIKA_AZURE_LOCATION: { type: 'string', value: model.location },
			FABRIKA_AZURE_REGISTRY: { type: 'string', value: model.registry },
			FABRIKA_AZURE_VIRTUAL_NETWORK: { type: 'string', value: model.virtualNetwork },
			// The identity Control's container app is given.
			controlIdentityId: { type: 'string', value: `[${identityId}]` },
			// The same, as the one envelope the OpenTofu module answers too (`coordinates.ts`, ADR-0092 §3).
			[AZURE_COORDINATES_OUTPUT]: {
				type: 'object',
				value: {
					provider: 'azure',
					version: AZURE_COORDINATES_VERSION,
					payload: {
						subscriptionId: '[subscription().subscriptionId]',
						resourceGroup: '[resourceGroup().name]',
						location: model.location,
						registry: model.registry,
						virtualNetwork: model.virtualNetwork,
						control: { clientId: `[reference(${identityId}, '${IDENTITY_API_VERSION}').clientId]`, identityId: `[${identityId}]` },
					},
				},
			},
		},
	}
}
