// Where the installation keeps the passwords and keys of its own services on Azure: Key Vault, as part of the platform's
// group (`platform-template.ts`). An application's secrets are not here: Control writes those into the application's
// container app (`../control.ts`).
//
// - **A vault for each service**, and one for the job that sets the database up, whose identity alone reads it. A vault
//   is the unit Microsoft advises to assign a role on, not a single secret, and one vault for all would show IAM's
//   signing keys to every service. A key that two services share is therefore written into both vaults, as it is under
//   both services' paths on AWS.
// - **Not the container apps' own secrets.** A value written there is gone with its app, Control's vault key among them,
//   and every change of an app sends its whole set of secrets again, so each deploy would have to carry every value.
//   The services name a secret of their vault instead, so no template holds a value (ADR-0092).
// - **Roles alone open it.** Access policies are off, and the list of them that the reference asks for is empty. Each
//   service's identity reads (`Key Vault Secrets User`) and writes nothing; who writes is the operator, with a role they
//   give themselves. `Contributor` on the group reads no secret by itself, but it may write one through Resource
//   Manager, which asks for no role on the vault's data, and run a container as a service's identity, which reads: the
//   group stays the operator's.
// - **Its endpoint is public**, as the storage account's is: every request has to carry a token of an identity with a
//   role.
// - **A deleted vault or secret can be brought back for 90 days, and nobody can purge it sooner.** Without Control's
//   vault key every application's stored secret is lost. The price is a removed installation's: its vaults' names stay
//   taken for those days, so another one of the same registry's name names another prefix (`keyVaultPrefix`). A vault
//   brought back has its secrets and not its role assignment, which has to be made again.
// - **No lock of its own**, for the storage account's reason: a delete lock refuses to remove the role assignments too.
//
// UNVERIFIED, from Microsoft's reference and none deployed: the API version; that an assignment on a vault takes the
// relative scope; that Container Apps reads a secret with the user-assigned identity within minutes of the deployment.
// Nor does Microsoft say where Container Apps reads it from: the endpoint is public because closing it to the platform's
// network might close it to the services.

import { ROLE_ASSIGNMENT_API_VERSION } from '../azure/placement'
import type { TemplateResource } from './group-template'
import type { AzureInstallationModel } from './model'
import { PLATFORM_IDENTITIES, platformIdentities, type PlatformIdentity, platformIdentityId, platformPrincipalId } from './platform-storage'

export const KEY_VAULT_API_VERSION = '2026-05-15'
/** `Key Vault Secrets User`: reads the values of a vault's secrets and changes nothing. */
export const VAULT_READER_ROLE = '4633458b-17de-408a-b874-0445c86b69e6'
/** How long a deleted vault or secret can be brought back: the most Azure takes, and fixed once a vault is made. */
export const VAULT_SOFT_DELETE_DAYS = 90

/** What follows the prefix in each vault's name. The longest of them leaves a prefix 16 of a name's 24 characters. */
const VAULT_SUFFIXES: Readonly<Record<PlatformIdentity, string>> = {
	control: 'control',
	iam: 'iam',
	operations: 'ops',
	proxy: 'proxy',
	setup: 'setup',
}

/** The vault one service reads; `keyVaultPrefix` is the model's or the coordinates'. */
export const platformVaultName = (keyVaultPrefix: string, service: PlatformIdentity): string => `${keyVaultPrefix}-${VAULT_SUFFIXES[service]}`

/** The five vaults, each with its one reader, for the platform's group. */
export function platformVaultResources(model: AzureInstallationModel): readonly TemplateResource[] {
	const names = platformIdentities(model)
	return PLATFORM_IDENTITIES.flatMap((service): readonly TemplateResource[] => {
		const name = platformVaultName(model.keyVaultPrefix, service)
		const vaultId = `resourceId('Microsoft.KeyVault/vaults', '${name}')`
		return [
			{
				type: 'Microsoft.KeyVault/vaults',
				apiVersion: KEY_VAULT_API_VERSION,
				name,
				location: model.location,
				properties: {
					tenantId: '[subscription().tenantId]',
					sku: { family: 'A', name: 'standard' },
					enableRbacAuthorization: true,
					accessPolicies: [],
					enableSoftDelete: true,
					softDeleteRetentionInDays: VAULT_SOFT_DELETE_DAYS,
					enablePurgeProtection: true,
					enabledForDeployment: false,
					enabledForDiskEncryption: false,
					enabledForTemplateDeployment: false,
					publicNetworkAccess: 'Enabled',
				},
			},
			{
				type: 'Microsoft.Authorization/roleAssignments',
				apiVersion: ROLE_ASSIGNMENT_API_VERSION,
				name: `[guid(${vaultId}, '${names[service]}', '${VAULT_READER_ROLE}')]`,
				scope: `Microsoft.KeyVault/vaults/${name}`,
				dependsOn: [`[${vaultId}]`, `[${platformIdentityId(names[service])}]`],
				properties: {
					roleDefinitionId: `[subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '${VAULT_READER_ROLE}')]`,
					principalId: `[${platformPrincipalId(names[service])}]`,
					principalType: 'ServicePrincipal',
				},
			},
		]
	})
}
