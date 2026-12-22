// The deployer: the identity the operator's sidecar workflow signs in as, through GitHub's OIDC tokens, to run
// `fabrika platform upgrade` with no key anywhere. `platform init` deploys it into the platform's group with the
// operator's own sign-in; it is not in the foundation, because an installation without a sidecar needs none.
//
// - **Who may take it.** Only a GitHub Actions job of one repository running in one Environment: the federated credential
//   compares the token's whole `sub`, which carries GitHub's numeric ids (`installation-init`'s `github-oidc.ts`). Which
//   branches may use the Environment, and a person approving each run, are GitHub's settings on it.
// - **What it holds is what an upgrade calls, and no more.** A custom role on the platform's group (`DEPLOYER_ACTIONS`:
//   the deployments, the apps, the jobs, the certificates; `DEPLOYER_DATA_ACTIONS`: a secret read and set, never deleted
//   or backed up, which the built-in `Key Vault Secrets Officer` would add), and in the registry a build and the
//   platform's own repositories. No delete, no network, database, storage or vault setting, no role assignment, and no
//   federated credential, so it cannot widen itself.
// - **It gives an app the identities of the platform's five services, never its own.** Attaching an identity
//   (`userAssignedIdentities/assign/action`) is a role of its own, assigned on each of the five and not on the group: an
//   app that carried the deployer's identity would hold its rights with no GitHub job and no reviewer.
// - **What remains.** It writes the platform's services and their secrets, so whoever takes it can run code as any of
//   those five, Control's among them, and read what they read. The Environment's reviewer is what stands in front of
//   that, and the sidecar's README says so.
// - **Out of Control's reach**: Control's role covers the applications' group only.
//
// An upgrade that needs a new action is refused by Azure: the operator then runs `init` again, or that one upgrade
// themselves.
//
// UNVERIFIED, from Microsoft's documentation and none deployed: each action's name (a wrong one refuses an upgrade, it
// grants nothing more), the federated credential's resource, that a nested deployment of a group's template goes into
// another group by `resourceGroup`, and that Azure accepts GitHub's customized `sub`.

import { z } from 'zod'
import type { ArmClientOptions, ArmScope } from '../azure/arm'
import { armClient, armResourcePath, isNotFound } from '../azure/arm'
import { IDENTITY_API_VERSION, ROLE_ASSIGNMENT_API_VERSION } from '../azure/placement'
import type { AzureCoordinates } from './coordinates'
import { type AzureGroupTemplate, GROUP_SCHEMA, type TemplateResource } from './group-template'
import { platformIdentities, platformIdentityId, platformPrincipalId } from './platform-storage'
import { platformWriteCondition, REGISTRY_BUILD_ACTIONS, REPOSITORY_WRITER_ROLE, RESOURCES_API_VERSION } from './template'

export const AZURE_DEPLOYER_IDENTITY = 'fabrika-deployer'
/** The deployment in the platform's group, and the one it nests into the applications'. */
export const AZURE_DEPLOYER_DEPLOYMENT = 'fabrika-deployer'
export const GITHUB_OIDC_ISSUER = 'https://token.actions.githubusercontent.com'
/** The audience `azure/login` asks GitHub for, and Azure's own name for the exchange. */
export const AZURE_FEDERATION_AUDIENCE = 'api://AzureADTokenExchange'
const FEDERATED_CREDENTIAL = 'github'
const PRINCIPAL_PARAMETER = 'deployerPrincipalId'

/** What an upgrade calls in the platform's group: `apply.ts` through its clients, and the resources of its templates. */
export const DEPLOYER_ACTIONS: readonly string[] = [
	'Microsoft.Resources/subscriptions/resourceGroups/read',
	'Microsoft.Resources/deployments/read',
	'Microsoft.Resources/deployments/write',
	'Microsoft.Resources/deployments/operationStatuses/read',
	'Microsoft.App/containerApps/read',
	'Microsoft.App/containerApps/write',
	'Microsoft.App/jobs/read',
	'Microsoft.App/jobs/write',
	'Microsoft.App/jobs/start/action',
	'Microsoft.App/jobs/executions/read',
	'Microsoft.App/jobs/execution/read',
	'Microsoft.App/managedEnvironments/read',
	'Microsoft.App/managedEnvironments/join/action',
	'Microsoft.App/managedEnvironments/managedCertificates/read',
	'Microsoft.App/managedEnvironments/managedCertificates/write',
	'Microsoft.ManagedIdentity/userAssignedIdentities/read',
]
/** What an upgrade calls in the group's vaults (`azure/key-vault.ts`): one secret read, and one set. */
export const DEPLOYER_DATA_ACTIONS: readonly string[] = [
	'Microsoft.KeyVault/vaults/secrets/getSecret/action',
	'Microsoft.KeyVault/vaults/secrets/setSecret/action',
]
/** What attaches an identity to an app or a job, held on the five services' identities only. */
export const DEPLOYER_IDENTITY_ACTIONS: readonly string[] = ['Microsoft.ManagedIdentity/userAssignedIdentities/assign/action']

type Coordinates = Pick<AzureCoordinates, 'location' | 'resourceGroup' | 'registry' | 'control'>

const customRole = (
	nameExpression: string,
	title: string,
	description: string,
	actions: readonly string[],
	dataActions: readonly string[] = [],
): TemplateResource => ({
	type: 'Microsoft.Authorization/roleDefinitions',
	apiVersion: ROLE_ASSIGNMENT_API_VERSION,
	name: `[${nameExpression}]`,
	properties: {
		// Unique in its directory, as Control's role's name is (`template.ts`).
		roleName: `[concat('${title} of ', resourceGroup().name, ' in ', subscription().subscriptionId)]`,
		description,
		type: 'CustomRole',
		permissions: [{ actions, notActions: [], dataActions, notDataActions: [] }],
		assignableScopes: ['[resourceGroup().id]'],
	},
})

/** The deployer's rights in the applications' group: a build in the registry, and the platform's own repositories. */
function registryRights(registry: string): AzureGroupTemplate {
	const registryId = `resourceId('Microsoft.ContainerRegistry/registries', '${registry}')`
	const roleName = `guid(resourceGroup().id, '${AZURE_DEPLOYER_IDENTITY}', 'role')`
	const roleId = `resourceId('Microsoft.Authorization/roleDefinitions', ${roleName})`
	const assigned = {
		type: 'Microsoft.Authorization/roleAssignments',
		apiVersion: ROLE_ASSIGNMENT_API_VERSION,
		scope: `Microsoft.ContainerRegistry/registries/${registry}`,
	}
	const principal = { principalId: `[parameters('${PRINCIPAL_PARAMETER}')]`, principalType: 'ServicePrincipal' }
	return {
		$schema: GROUP_SCHEMA,
		contentVersion: '1.0.0.0',
		parameters: { [PRINCIPAL_PARAMETER]: { type: 'string' } },
		resources: [
			customRole(
				roleName,
				'fabrika deployer builds',
				"What an upgrade from fabrika's sidecar calls to build the platform's images.",
				REGISTRY_BUILD_ACTIONS,
			),
			{
				...assigned,
				name: `[guid(${registryId}, '${AZURE_DEPLOYER_IDENTITY}', 'build')]`,
				dependsOn: [`[${roleId}]`],
				properties: { roleDefinitionId: `[${roleId}]`, ...principal },
			},
			{
				...assigned,
				name: `[guid(${registryId}, '${AZURE_DEPLOYER_IDENTITY}', '${REPOSITORY_WRITER_ROLE}')]`,
				properties: {
					roleDefinitionId: `[subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '${REPOSITORY_WRITER_ROLE}')]`,
					...principal,
					condition: platformWriteCondition(),
					conditionVersion: '2.0',
				},
			},
		],
		outputs: {},
	}
}

/** The deployer's template, for the platform's group. `subject` is the workflow's `sub`, whole (`githubJobSubject`). */
export function azureDeployerTemplate(coordinates: Coordinates, subject: string): AzureGroupTemplate {
	const identityId = `[${platformIdentityId(AZURE_DEPLOYER_IDENTITY)}]`
	const principalId = `[${platformPrincipalId(AZURE_DEPLOYER_IDENTITY)}]`
	const role = (name: string) => {
		const nameExpression = `guid(resourceGroup().id, '${AZURE_DEPLOYER_IDENTITY}', '${name}')`
		return { nameExpression, id: `[resourceId('Microsoft.Authorization/roleDefinitions', ${nameExpression})]` }
	}
	const upgrade = role('role')
	const attach = role('identities-role')
	/** `scope` is a resource of the group; the group itself without one. */
	const assignment = (name: string, roleDefinitionId: string, scope?: string): TemplateResource => ({
		type: 'Microsoft.Authorization/roleAssignments',
		apiVersion: ROLE_ASSIGNMENT_API_VERSION,
		name: `[guid(resourceGroup().id, '${AZURE_DEPLOYER_IDENTITY}', '${name}')]`,
		...(scope === undefined ? {} : { scope }),
		dependsOn: [identityId, roleDefinitionId],
		properties: { roleDefinitionId, principalId, principalType: 'ServicePrincipal' },
	})
	// The coordinates are checked to name an identity of the platform's group (`parseAzureCoordinates`).
	const controlIdentity = coordinates.control.identityId.split('/').at(-1) ?? ''
	const services = platformIdentities({ controlIdentity })
	if (controlIdentity.toLowerCase() === AZURE_DEPLOYER_IDENTITY) {
		throw new Error(`azure: Control's identity is named ${AZURE_DEPLOYER_IDENTITY}, which is the sidecar's: Control would hold its rights`)
	}
	return {
		$schema: GROUP_SCHEMA,
		contentVersion: '1.0.0.0',
		parameters: {},
		resources: [
			{
				type: 'Microsoft.ManagedIdentity/userAssignedIdentities',
				apiVersion: IDENTITY_API_VERSION,
				name: AZURE_DEPLOYER_IDENTITY,
				location: coordinates.location,
			},
			{
				type: 'Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials',
				apiVersion: IDENTITY_API_VERSION,
				name: `${AZURE_DEPLOYER_IDENTITY}/${FEDERATED_CREDENTIAL}`,
				dependsOn: [identityId],
				properties: { issuer: GITHUB_OIDC_ISSUER, subject, audiences: [AZURE_FEDERATION_AUDIENCE] },
			},
			customRole(
				upgrade.nameExpression,
				'fabrika deployer',
				"What an upgrade from fabrika's sidecar calls in its installation's platform group.",
				DEPLOYER_ACTIONS,
				DEPLOYER_DATA_ACTIONS,
			),
			assignment('upgrade', upgrade.id),
			customRole(
				attach.nameExpression,
				'fabrika deployer identities',
				"Attaches an identity of the platform's services to its app or job. Assigned on those identities only.",
				DEPLOYER_IDENTITY_ACTIONS,
			),
			...Object.values(services).map((name) => assignment(`identity-${name}`, attach.id, `Microsoft.ManagedIdentity/userAssignedIdentities/${name}`)),
			{
				type: 'Microsoft.Resources/deployments',
				apiVersion: RESOURCES_API_VERSION,
				name: AZURE_DEPLOYER_DEPLOYMENT,
				resourceGroup: coordinates.resourceGroup,
				dependsOn: [identityId],
				properties: {
					mode: 'Incremental',
					expressionEvaluationOptions: { scope: 'inner' },
					template: registryRights(coordinates.registry),
					parameters: { [PRINCIPAL_PARAMETER]: { value: principalId } },
				},
			},
		],
		outputs: {},
	}
}

/** What `azure/login` signs in with: two ids, neither of them a secret. */
export interface AzureDeployerSignIn {
	readonly clientId: string
	readonly tenantId: string
}

const ID = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
const identitySchema = z.object({ properties: z.object({ clientId: ID, tenantId: ID }) })

/** The deployer's ids in the platform's group (`scope`), or `null` where there is no deployer. */
export async function readAzureDeployer(options: ArmClientOptions, scope: ArmScope, signal?: AbortSignal): Promise<AzureDeployerSignIn | null> {
	const path = armResourcePath(scope, 'Microsoft.ManagedIdentity', ['userAssignedIdentities', AZURE_DEPLOYER_IDENTITY])
	try {
		const { value } = await armClient(options).call('Identities.Get', { method: 'GET', path, apiVersion: IDENTITY_API_VERSION }, identitySchema, signal)
		return { clientId: value.properties.clientId, tenantId: value.properties.tenantId }
	} catch (error) {
		if (isNotFound(error)) return null
		throw error
	}
}
