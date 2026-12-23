// The foundation of an Azure installation as a Resource Manager template, rendered from its model alone: what the
// namespace capability and a deploy need to exist before Control runs, and Control's rights over it. The operator
// deploys it at the subscription (`az deployment sub create`); nothing here calls Azure. It makes the installation's
// two resource groups (`model.ts` says why two) and deploys one nested template into each, the platform's first.
//
// The platform's group (`azurePlatformGroupTemplate`, in `platform-template.ts`): the identities, the network, the
// managed environment, the logs, the database, the storage and the key vaults of the platform's own services.
//
// The applications' group (`azureApplicationsGroupTemplate`), given the services' principals by the platform's
// deployment:
// - The virtual network, with no subnet of its own: every namespace's subnet is made in it by Control.
// - The registry, with no admin user and no anonymous pull, in the role assignment mode that honours a role under a
//   condition on a repository (`AbacRepositoryPermissions`): an environment's identity reads its own repository only.
// - Three role assignments for Control's identity, and a fourth on the files' account below. The first is a custom role
//   of the group, made here, with the actions the provider's clients call and no other (`CONTROL_ACTIONS`): no built-in
//   `Contributor`, which would let Control rewrite the registry (its role assignment mode, its admin user, its tokens)
//   and own everything else that is ever put into the group. The second is `Role Based Access Control Administrator` on the registry under a condition that lets
//   it assign and remove one role only, the repository reader, to service principals only. The custom role holds no
//   role assignment action, so that condition and the fourth's are the whole of what Control can grant. The third is
//   `Container Registry Repository Writer` on the registry under a condition that holds its reads and writes to the
//   applications' repositories (`fabrika/apps/`): a build's run reaches the registry as its caller, Control
//   (`azure/acr.ts`), because a registry in this mode gives a run no access to itself of its own.
// - The storage account of the applications' files, empty, with the platform's account's settings: no key opens it. Control
//   makes a container in it for each application environment with files. A second assigner role, on this account, lets
//   Control give `Storage Blob Data Contributor` and nothing else, again to no platform service, itself included: so
//   Control's own identity never reads a file. It could still make an identity, give that one the role and run code
//   as it, as it can with a database it holds the password of.
// - One role assignment for each identity of the platform's, Control's and the database setup's included:
//   `Container Registry Repository Reader` on the registry under a condition that holds it to the platform's
//   repositories (`fabrika/platform/`), whose images they run from.
//
// NOT IN IT YET: the platform's own services (IAM, Control, Operations and the proxy as container apps), so this
// template makes no running installation. They go into the platform's group.
//
// UNVERIFIED, from Microsoft's template reference and none deployed: the resource groups' and deployments' API version,
// that a nested deployment's outputs are read at the subscription by the deployment's resource id, and that an
// identity of one group may hold role assignments in another (Azure's documentation says a principal is not bound to a
// group); the registry's API version and the mode's value;
// each action's name in the custom role (a wrong one refuses a call of Control's, it grants nothing more); that a
// role definition deploys into a resource group and is assigned by that id; the conditions' text (Microsoft's own
// examples for one role and one principal type, and for a repository prefix; the ABAC page lists the writer among the
// "ABAC-enabled built-in roles" and says to select all its actions to hold them to the prefix, which the writer's
// condition does); that a run scheduled as its caller pushes with the
// caller's repository roles; and that deploying this template again leaves the subnets Control made in place (a
// virtual network sent without `subnets` has removed them in older API versions). Until that last one is seen, the
// template is deployed once and not again.

import { APPLICATIONS_WORKSPACE, NETWORK_API_VERSION, REPOSITORY_READER_ROLE, ROLE_ASSIGNMENT_API_VERSION } from '../azure/placement'
import { AZURE_COORDINATES_OUTPUT, AZURE_COORDINATES_VERSION } from './coordinates'
import {
	type AzureGroupTemplate,
	GROUP_SCHEMA,
	type Json,
	type TemplateOutputs,
	type TemplateParameters,
	type TemplateResource,
} from './group-template'
import type { AzureInstallationModel } from './model'
import { DATABASE_PASSWORD_PARAMETER, DATABASE_PASSWORD_PARAMETER_TYPE, namespaceDatabaseResources } from './platform-database'
import { BLOB_CONTRIBUTOR_ROLE, PLATFORM_IDENTITIES, platformIdentities, platformPrincipalName, storageAccountResources } from './platform-storage'
import { azurePlatformGroupTemplate, workspaceResource } from './platform-template'

export const REGISTRY_TEMPLATE_API_VERSION = '2026-11-01'
/** `Microsoft.Resources`: the resource groups and the nested deployments. */
export const RESOURCES_API_VERSION = '2024-03-01'
/** The nested deployment of each group, named the same in every installation: each lives in its own group. */
export const AZURE_PLATFORM_DEPLOYMENT = 'fabrika-platform'
export const AZURE_APPLICATIONS_DEPLOYMENT = 'fabrika-applications'
/** `Role Based Access Control Administrator`: role assignments, here under a condition. */
export const ROLE_ASSIGNER_ROLE = 'f58310d9-a9f6-439a-9e8d-f62e7b41a168'
/** `Container Registry Repository Writer`: reads and writes images, tags and metadata of repositories, under a condition. */
export const REPOSITORY_WRITER_ROLE = '2a1e307c-b015-4ebd-883e-5b7698a07328'
/** The repositories Control's builds push to: every application environment's (`resources.ts`), and no other. */
export const CONTROL_REPOSITORY_PREFIX = 'fabrika/apps/'
/** The repositories of the platform's own images. Control's writer role does not reach them, so no build replaces one. */
export const PLATFORM_REPOSITORY_PREFIX = 'fabrika/platform/'
/** The writer role's data actions, each of which its condition holds to `CONTROL_REPOSITORY_PREFIX`. */
const REPOSITORY_WRITER_ACTIONS = ['content/read', 'metadata/read', 'content/write', 'metadata/write'] as const
/** A build (`azure/acr.ts`): the source's upload URL, the run, its state and its log. Control's, and the deployer's. */
export const REGISTRY_BUILD_ACTIONS: readonly string[] = [
	'Microsoft.ContainerRegistry/registries/read',
	'Microsoft.ContainerRegistry/registries/listBuildSourceUploadUrl/action',
	'Microsoft.ContainerRegistry/registries/scheduleRun/action',
	'Microsoft.ContainerRegistry/registries/runs/read',
	'Microsoft.ContainerRegistry/registries/runs/cancel/action',
	'Microsoft.ContainerRegistry/registries/runs/listLogSasUrl/action',
]
/**
 * What Control's identity may do in the applications' resource group: one line per call a client of this package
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
	// A job's executions, and one of them: Microsoft lists the two apart.
	'Microsoft.App/jobs/executions/read',
	'Microsoft.App/jobs/execution/read',
	// A namespace's managed environment in its subnet, and an environment's pull identity (`azure/placement.ts`).
	'Microsoft.App/managedEnvironments/read',
	'Microsoft.App/managedEnvironments/write',
	'Microsoft.App/managedEnvironments/join/action',
	// The certificates of its applications' hosts (`azure/platform-edge.ts`).
	'Microsoft.App/managedEnvironments/managedCertificates/read',
	'Microsoft.App/managedEnvironments/managedCertificates/write',
	// Its logs into the group's one workspace. Azure asks for the last action of whoever names a workspace in a setting; the
	// keys it reads open nothing, because the workspace takes none.
	'Microsoft.Insights/diagnosticSettings/read',
	'Microsoft.Insights/diagnosticSettings/write',
	'Microsoft.OperationalInsights/workspaces/read',
	'Microsoft.OperationalInsights/workspaces/sharedKeys/action',
	'Microsoft.Network/virtualNetworks/read',
	'Microsoft.Network/virtualNetworks/subnets/read',
	'Microsoft.Network/virtualNetworks/subnets/write',
	'Microsoft.Network/virtualNetworks/subnets/join/action',
	// A namespace's database server, in the foundation's subnet and zone (`azure/postgres.ts`).
	'Microsoft.DBforPostgreSQL/flexibleServers/read',
	'Microsoft.DBforPostgreSQL/flexibleServers/write',
	'Microsoft.Network/privateDnsZones/read',
	'Microsoft.Network/privateDnsZones/join/action',
	// An environment's container in the account of the applications' files (`azure/blob-containers.ts`): the container, never
	// a blob in it, and no key of the account, which takes none.
	'Microsoft.Storage/storageAccounts/blobServices/containers/read',
	'Microsoft.Storage/storageAccounts/blobServices/containers/write',
	'Microsoft.ManagedIdentity/userAssignedIdentities/read',
	'Microsoft.ManagedIdentity/userAssignedIdentities/write',
	'Microsoft.ManagedIdentity/userAssignedIdentities/assign/action',
	...REGISTRY_BUILD_ACTIONS,
]

/** The template the operator deploys at the subscription: the two groups and a deployment into each. */
export type AzureFoundationTemplate = {
	readonly $schema: string
	readonly contentVersion: string
	readonly parameters: TemplateParameters
	readonly resources: readonly TemplateResource[]
	readonly outputs: TemplateOutputs
}

const SUBSCRIPTION_SCHEMA = 'https://schema.management.azure.com/schemas/2018-05-01/subscriptionDeploymentTemplate.json#'

/**
 * What stands for the platform services' principals in the assigner's condition until Azure has made them. The template
 * replaces it at the deployment, and the OpenTofu module at the plan.
 */
export const PLATFORM_PRINCIPALS_PLACEHOLDER = 'PLATFORM_PRINCIPALS'

/**
 * The condition of Control's right to assign roles: a write or a delete of a role assignment is allowed only for
 * `assignable`, one role, and a service principal that is none of `platformPrincipals`. Without the last part Control
 * could take a platform service's right to pull its image, by deleting the assignment or by writing another condition
 * over it, or give itself the applications' files. Microsoft's forms for "constrain roles and principal types" and
 * "allow all except specific".
 */
export function roleAssignerCondition(assignable: string, platformPrincipals: readonly string[]): string {
	const constrained = (attribute: '@Request' | '@Resource'): string => {
		const of = `${attribute}[Microsoft.Authorization/roleAssignments`
		const role = `${of}:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${assignable}}`
		const type = `${of}:PrincipalType] ForAnyOfAnyValues:StringEqualsIgnoreCase {'ServicePrincipal'}`
		const principal = `${of}:PrincipalId] ForAnyOfAllValues:GuidNotEquals {${platformPrincipals.join(', ')}}`
		return `(${role} AND ${type} AND ${principal})`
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
export const repositoryWriteCondition = (): string => repositoryPrefixCondition(REPOSITORY_WRITER_ACTIONS, CONTROL_REPOSITORY_PREFIX)

function repositoryPrefixCondition(actions: readonly string[], prefix: string): string {
	const others = actions.map((action) => `!(ActionMatches{'Microsoft.ContainerRegistry/registries/repositories/${action}'})`)
	const named = `@Request[Microsoft.ContainerRegistry/registries/repositories:name] StringStartsWithIgnoreCase '${prefix}'`
	return `((${others.join(' AND ')}) OR (${named}))`
}

/**
 * The condition of a platform service's reader role: outside the role's two data actions it changes nothing, and for
 * them the repository's name starts with the platform's prefix. So no service reads an application's image.
 */
export const platformReadCondition = (): string => repositoryPrefixCondition(['content/read', 'metadata/read'], PLATFORM_REPOSITORY_PREFIX)

/** The condition of the deployer's writer role (`deployer.ts`): the platform's repositories, and no application's. */
export const platformWriteCondition = (): string => repositoryPrefixCondition(REPOSITORY_WRITER_ACTIONS, PLATFORM_REPOSITORY_PREFIX)

/** The assigner's condition as the applications' template holds it: an expression over the principals it is given. */
function roleAssignerConditionExpression(assignable: string): string {
	// A quote inside a string of the template language is doubled.
	const condition = roleAssignerCondition(assignable, [PLATFORM_PRINCIPALS_PLACEHOLDER]).replaceAll("'", "''")
	const principals = PLATFORM_IDENTITIES.map((service) => `parameters('${platformPrincipalName(service)}')`)
	return `[replace('${condition}', '${PLATFORM_PRINCIPALS_PLACEHOLDER}', join(createArray(${principals.join(', ')}), ', '))]`
}

/** The parameter of the applications' group's template that carries Control's principal, from the platform's deployment. */
export const CONTROL_PRINCIPAL_PARAMETER = platformPrincipalName('control')

/**
 * The applications' group: the network, the registry, the account of the applications' files, Control's rights, and the
 * platform's services' right to read the platform's images. The principals are its parameters.
 */
export function azureApplicationsGroupTemplate(model: AzureInstallationModel): AzureGroupTemplate {
	const identities = platformIdentities(model)
	const registryId = `resourceId('Microsoft.ContainerRegistry/registries', '${model.registry}')`
	const principal = `[parameters('${CONTROL_PRINCIPAL_PARAMETER}')]`
	const role = (id: string): string => `[subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '${id}')]`
	// The custom role's name is derived from the group, so two installations in one subscription hold two roles.
	const controlRoleName = `guid(resourceGroup().id, '${model.controlIdentity}', 'role')`
	const controlRoleId = `resourceId('Microsoft.Authorization/roleDefinitions', ${controlRoleName})`
	const filesAccountId = `resourceId('Microsoft.Storage/storageAccounts', '${model.filesAccount}')`
	/** Control's right to assign `assignable`, and no other role, on the resource `id` and what is in it. */
	const assigner = (id: string, scope: string, assignable: string): TemplateResource => ({
		type: 'Microsoft.Authorization/roleAssignments',
		apiVersion: ROLE_ASSIGNMENT_API_VERSION,
		name: `[guid(${id}, '${model.controlIdentity}', '${ROLE_ASSIGNER_ROLE}')]`,
		// An extension resource's scope in the relative form Microsoft's template reference shows.
		scope,
		dependsOn: [`[${id}]`],
		properties: {
			roleDefinitionId: role(ROLE_ASSIGNER_ROLE),
			principalId: principal,
			principalType: 'ServicePrincipal',
			condition: roleAssignerConditionExpression(assignable),
			conditionVersion: '2.0',
		},
	})
	return {
		$schema: GROUP_SCHEMA,
		contentVersion: '1.0.0.0',
		parameters: Object.fromEntries(PLATFORM_IDENTITIES.map((service) => [platformPrincipalName(service), { type: 'string' }])),
		resources: [
			{
				type: 'Microsoft.Network/virtualNetworks',
				apiVersion: NETWORK_API_VERSION,
				name: model.virtualNetwork,
				location: model.location,
				properties: { addressSpace: { addressPrefixes: [model.addressSpace] } },
			},
			...namespaceDatabaseResources(model),
			// Every namespace's logs; Control makes the setting that sends them (`namespace.ts`).
			workspaceResource(APPLICATIONS_WORKSPACE, model.location),
			{
				type: 'Microsoft.ContainerRegistry/registries',
				apiVersion: REGISTRY_TEMPLATE_API_VERSION,
				name: model.registry,
				location: model.location,
				sku: { name: 'Basic' },
				properties: { adminUserEnabled: false, anonymousPullEnabled: false, roleAssignmentMode: 'AbacRepositoryPermissions' },
			},
			{
				type: 'Microsoft.Authorization/roleDefinitions',
				apiVersion: ROLE_ASSIGNMENT_API_VERSION,
				name: `[${controlRoleName}]`,
				properties: {
					// It is unique in its directory, and a group's name repeats across subscriptions: the subscription is in it too.
					roleName: `[concat('fabrika Control of ', resourceGroup().name, ' in ', subscription().subscriptionId)]`,
					description: "What fabrika's Control calls in its installation's applications' resource group.",
					type: 'CustomRole',
					permissions: [{ actions: CONTROL_ACTIONS, notActions: [], dataActions: [], notDataActions: [] }],
					assignableScopes: ['[resourceGroup().id]'],
				},
			},
			{
				type: 'Microsoft.Authorization/roleAssignments',
				apiVersion: ROLE_ASSIGNMENT_API_VERSION,
				name: `[guid(resourceGroup().id, '${model.controlIdentity}', 'control')]`,
				dependsOn: [`[${controlRoleId}]`],
				properties: { roleDefinitionId: `[${controlRoleId}]`, principalId: principal, principalType: 'ServicePrincipal' },
			},
			assigner(registryId, `Microsoft.ContainerRegistry/registries/${model.registry}`, REPOSITORY_READER_ROLE),
			{
				type: 'Microsoft.Authorization/roleAssignments',
				apiVersion: ROLE_ASSIGNMENT_API_VERSION,
				name: `[guid(${registryId}, '${model.controlIdentity}', '${REPOSITORY_WRITER_ROLE}')]`,
				scope: `Microsoft.ContainerRegistry/registries/${model.registry}`,
				dependsOn: [`[${registryId}]`],
				properties: {
					roleDefinitionId: role(REPOSITORY_WRITER_ROLE),
					principalId: principal,
					principalType: 'ServicePrincipal',
					condition: repositoryWriteCondition(),
					conditionVersion: '2.0',
				},
			},
			...PLATFORM_IDENTITIES.map((service) => ({
				type: 'Microsoft.Authorization/roleAssignments',
				apiVersion: ROLE_ASSIGNMENT_API_VERSION,
				name: `[guid(${registryId}, '${identities[service]}', '${REPOSITORY_READER_ROLE}')]`,
				scope: `Microsoft.ContainerRegistry/registries/${model.registry}`,
				dependsOn: [`[${registryId}]`],
				properties: {
					roleDefinitionId: role(REPOSITORY_READER_ROLE),
					principalId: `[parameters('${platformPrincipalName(service)}')]`,
					principalType: 'ServicePrincipal',
					condition: platformReadCondition(),
					conditionVersion: '2.0',
				},
			})),
			...storageAccountResources(model.filesAccount, model.location),
			assigner(filesAccountId, `Microsoft.Storage/storageAccounts/${model.filesAccount}`, BLOB_CONTRIBUTOR_ROLE),
		],
		outputs: {},
	}
}

/**
 * The foundation's template, deployed at the subscription: the two groups, the platform's deployment, then the
 * applications' with the principal the platform's answered.
 */
export function azureFoundationTemplate(model: AzureInstallationModel): AzureFoundationTemplate {
	const group = (name: string): TemplateResource => ({
		type: 'Microsoft.Resources/resourceGroups',
		apiVersion: RESOURCES_API_VERSION,
		name,
		location: model.location,
	})
	const groupId = (name: string): string => `[subscriptionResourceId('Microsoft.Resources/resourceGroups', '${name}')]`
	// Not `resourceId('<group>', …)`: Microsoft's reference takes a group's name there only in a deployment into a group,
	// and this one is at the subscription. The group's own id as the base is documented at every scope.
	const platformGroup = `format('/subscriptions/{0}/resourceGroups/{1}', subscription().subscriptionId, '${model.platformResourceGroup}')`
	const platformDeployment = `extensionResourceId(${platformGroup}, 'Microsoft.Resources/deployments', '${AZURE_PLATFORM_DEPLOYMENT}')`
	const platform = (output: string): string => `[reference(${platformDeployment}, '${RESOURCES_API_VERSION}').outputs.${output}.value]`
	const deployment = (
		name: string,
		into: string,
		template: AzureGroupTemplate,
		dependsOn: readonly string[],
		parameters: Json,
	): TemplateResource => ({
		type: 'Microsoft.Resources/deployments',
		apiVersion: RESOURCES_API_VERSION,
		name,
		resourceGroup: into,
		dependsOn,
		properties: {
			mode: 'Incremental',
			// The nested template's expressions are its own: `resourceGroup()` is the group it is deployed into.
			expressionEvaluationOptions: { scope: 'inner' },
			template,
			parameters,
		},
	})
	return {
		$schema: SUBSCRIPTION_SCHEMA,
		contentVersion: '1.0.0.0',
		// The one value the operator gives at the deployment and not at the plan: it is a secret, so no printed template has it.
		parameters: { [DATABASE_PASSWORD_PARAMETER]: DATABASE_PASSWORD_PARAMETER_TYPE },
		resources: [
			group(model.resourceGroup),
			group(model.platformResourceGroup),
			deployment(
				AZURE_PLATFORM_DEPLOYMENT,
				model.platformResourceGroup,
				azurePlatformGroupTemplate(model),
				[groupId(model.platformResourceGroup)],
				{ [DATABASE_PASSWORD_PARAMETER]: { value: `[parameters('${DATABASE_PASSWORD_PARAMETER}')]` } },
			),
			deployment(
				AZURE_APPLICATIONS_DEPLOYMENT,
				model.resourceGroup,
				azureApplicationsGroupTemplate(model),
				[groupId(model.resourceGroup), `[${platformDeployment}]`],
				Object.fromEntries(PLATFORM_IDENTITIES.map((service) => {
					const name = platformPrincipalName(service)
					return [name, { value: platform(name) }]
				})),
			),
		],
		outputs: {
			// Each of Control's `FABRIKA_AZURE_*` variables, answered by the deployment: the subscription is where the
			// template was deployed, never what a plan was told.
			FABRIKA_AZURE_CLIENT_ID: { type: 'string', value: platform('controlClientId') },
			FABRIKA_AZURE_SUBSCRIPTION_ID: { type: 'string', value: '[subscription().subscriptionId]' },
			FABRIKA_AZURE_RESOURCE_GROUP: { type: 'string', value: model.resourceGroup },
			FABRIKA_AZURE_LOCATION: { type: 'string', value: model.location },
			FABRIKA_AZURE_REGISTRY: { type: 'string', value: model.registry },
			FABRIKA_AZURE_VIRTUAL_NETWORK: { type: 'string', value: model.virtualNetwork },
			FABRIKA_AZURE_FILES_ACCOUNT: { type: 'string', value: model.filesAccount },
			// The identity Control's container app is given.
			controlIdentityId: { type: 'string', value: platform('controlIdentityId') },
			// The same, as the one envelope the OpenTofu module answers too (`coordinates.ts`, ADR-0092 §3).
			[AZURE_COORDINATES_OUTPUT]: {
				type: 'object',
				value: {
					provider: 'azure',
					version: AZURE_COORDINATES_VERSION,
					payload: {
						subscriptionId: '[subscription().subscriptionId]',
						resourceGroup: model.resourceGroup,
						platformResourceGroup: model.platformResourceGroup,
						location: model.location,
						registry: model.registry,
						virtualNetwork: model.virtualNetwork,
						databaseServer: model.databaseServer,
						storageAccount: model.storageAccount,
						filesAccount: model.filesAccount,
						keyVaultPrefix: model.keyVaultPrefix,
						control: { clientId: platform('controlClientId'), identityId: platform('controlIdentityId') },
					},
				},
			},
		},
	}
}
