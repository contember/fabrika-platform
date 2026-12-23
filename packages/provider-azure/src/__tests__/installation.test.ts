// The installation's foundation: the model's forms, the template rendered from it, and the two commands, neither of
// which calls anything.

import { describe, expect, test } from 'bun:test'
import { REPOSITORY_READER_ROLE } from '../azure/placement'
import { azurePlanOutput, installationCli, parseAzurePlanArgs, readAzureInstallationGuide } from '../installation'
import type { AzureGroupTemplate } from '../installation/group-template'
import { type AzureInstallationChoices, azureInstallationModel, platformSubnetPrefix } from '../installation/model'
import { azureDatabaseHost } from '../installation/platform-database'
import { BLOB_CONTRIBUTOR_ROLE, PLATFORM_IDENTITIES } from '../installation/platform-storage'
import { azurePlatformGroupTemplate } from '../installation/platform-template'
import { platformVaultName, VAULT_READER_ROLE } from '../installation/platform-vaults'
import {
	AZURE_APPLICATIONS_DEPLOYMENT,
	AZURE_PLATFORM_DEPLOYMENT,
	azureApplicationsGroupTemplate,
	type AzureFoundationTemplate,
	azureFoundationTemplate,
	CONTROL_ACTIONS,
	CONTROL_PRINCIPAL_PARAMETER,
	CONTROL_REPOSITORY_PREFIX,
	PLATFORM_REPOSITORY_PREFIX,
	platformReadCondition,
	REPOSITORY_WRITER_ROLE,
	repositoryWriteCondition,
	RESOURCES_API_VERSION,
	ROLE_ASSIGNER_ROLE,
	roleAssignerCondition,
} from '../installation/template'
import { azureEnvironmentResources } from '../resources'

const choices: AzureInstallationChoices = { location: 'germanywestcentral', resourceGroup: 'fabrika-prod', registry: 'fabrikaprod' }
const ARGV = ['--location=germanywestcentral', '--resource-group=fabrika-prod']

describe('the installation model', () => {
	test('fills the defaults', () => {
		const model = azureInstallationModel(choices)
		expect(model).toEqual({
			...choices,
			platformResourceGroup: 'fabrika-prod-platform',
			virtualNetwork: 'fabrika',
			addressSpace: '10.80.0.0/16',
			platformAddressSpace: '10.81.0.0/16',
			databaseServer: 'fabrikaprod-platform',
			databaseGeoBackup: false,
			storageAccount: 'fabrikaprod',
			filesAccount: 'fabrikaprodfiles',
			keyVaultPrefix: 'fabrikaprod',
			controlIdentity: 'fabrika-control',
		})
		expect(azureInstallationModel({ ...choices, platformResourceGroup: 'fabrika-core' }).platformResourceGroup).toBe('fabrika-core')
	})

	test('refuses a choice outside its form, naming the choice and never its value', () => {
		const cases: readonly (readonly [Partial<AzureInstallationChoices>, string])[] = [
			[{ location: 'Germany West' }, 'location'],
			[{ resourceGroup: 'group/../other' }, "applications' resource group"],
			[{ platformResourceGroup: 'group.' }, "platform's resource group"],
			// One name for both, told apart by case alone, is one group to Resource Manager.
			[{ platformResourceGroup: 'FABRIKA-PROD' }, "the platform's resource group is the applications' group"],
			[{ registry: 'with-dash' }, 'registry'],
			[{ virtualNetwork: "net'); drop" }, 'virtual network'],
			[{ addressSpace: '10.80.0.0/8' }, 'address space'],
			[{ addressSpace: '10.80.1.0/16' }, 'address space'],
			[{ addressSpace: '300.80.0.0/16' }, 'address space'],
			[{ platformAddressSpace: '10.81.0.0/23' }, "the platform's address space is not"],
			[{ platformAddressSpace: '10.81.1.0/22' }, "the platform's address space is not"],
			// The same range, one inside the other either way round, and the applications' moved onto the platform's default.
			[{ platformAddressSpace: '10.80.0.0/16' }, 'overlaps'],
			[{ platformAddressSpace: '10.80.252.0/22' }, 'overlaps'],
			[{ addressSpace: '10.81.252.0/22' }, 'overlaps'],
			[{ databaseServer: 'Fabrika_DB' }, 'database server'],
			[{ databaseServer: 'db--one' }, 'database server'],
			[{ databaseServer: 'd'.repeat(64) }, 'database server'],
			[{ storageAccount: 'fabrika-storage' }, 'the storage account is not'],
			[{ storageAccount: 's'.repeat(25) }, 'the storage account is not'],
			// A registry's name may be longer than an account's, which then has no default.
			[{ registry: 'r'.repeat(25) }, 'over 24 characters: name it'],
			// Good for the platform's account, too long with `files`.
			[{ registry: 'r'.repeat(20) }, "the registry's name with files, is over 24 characters"],
			[{ filesAccount: 'fabrika-files' }, "the account of the applications' files is not"],
			[{ filesAccount: 'fabrikaprod' }, 'they are two'],
			// Good for a registry and an account, too long before `-control` or not a vault's first character.
			[{ registry: 'r'.repeat(17) }, "the key vaults' prefix, the registry's name"],
			[{ registry: '1fabrika' }, "the key vaults' prefix, the registry's name"],
			[{ keyVaultPrefix: 'v'.repeat(17) }, "the key vaults' prefix is not"],
			[{ keyVaultPrefix: 'vault--one' }, "the key vaults' prefix is not"],
			[{ keyVaultPrefix: 'Vault' }, "the key vaults' prefix is not"],
			[{ controlIdentity: 'fabrika-setup' }, "another platform service's"],
			[{ controlIdentity: "id']" }, "Control's identity"],
			// One identity for two services would join their rights, however its case is written.
			[{ controlIdentity: 'Fabrika-IAM' }, "another platform service's"],
		]
		for (const [change, named] of cases) {
			let message = 'no refusal'
			try {
				azureInstallationModel({ ...choices, ...change })
			} catch (error) {
				message = error instanceof Error ? error.message : ''
			}
			expect(message).toContain(named)
			for (const value of Object.values(change)) expect(message).not.toContain(value)
		}
		expect(azureInstallationModel({ ...choices, addressSpace: '10.80.4.0/22' }).addressSpace).toBe('10.80.4.0/22')
	})

	test("takes neighbouring ranges and gives the platform's subnet the first /24 of its own", () => {
		const model = azureInstallationModel({ ...choices, addressSpace: '10.80.0.0/22', platformAddressSpace: '10.80.4.0/22' })
		expect(platformSubnetPrefix(model, 'environment')).toBe('10.80.4.0/24')
		expect(platformSubnetPrefix(azureInstallationModel(choices), 'environment')).toBe('10.81.0.0/24')
	})

	test("asks for the platform's group by name when the default would be too long", () => {
		const long = 'g'.repeat(85)
		expect(() => azureInstallationModel({ ...choices, resourceGroup: long })).toThrow('too long: name it')
		expect(azureInstallationModel({ ...choices, resourceGroup: long, platformResourceGroup: 'fabrika-core' }).resourceGroup).toBe(long)
	})
})

describe('the foundation template', () => {
	const model = azureInstallationModel(choices)
	const foundation = azureFoundationTemplate(model)
	const template = azureApplicationsGroupTemplate(model)
	const platform = azurePlatformGroupTemplate(model)
	const ofType = (type: string, from: AzureGroupTemplate | AzureFoundationTemplate = template) =>
		from.resources.filter((resource) => resource['type'] === type)

	test('is deployed at the subscription: two groups, the platform deployed first, Control given to the applications', () => {
		expect(foundation.$schema).toContain('subscriptionDeploymentTemplate.json')
		expect(ofType('Microsoft.Resources/resourceGroups', foundation)).toMatchObject([
			{ name: 'fabrika-prod', location: 'germanywestcentral' },
			{ name: 'fabrika-prod-platform', location: 'germanywestcentral' },
		])
		const [first, second] = ofType('Microsoft.Resources/deployments', foundation)
		expect(first).toMatchObject({
			name: AZURE_PLATFORM_DEPLOYMENT,
			resourceGroup: 'fabrika-prod-platform',
			dependsOn: ["[subscriptionResourceId('Microsoft.Resources/resourceGroups', 'fabrika-prod-platform')]"],
			properties: { mode: 'Incremental', expressionEvaluationOptions: { scope: 'inner' } },
		})
		expect(JSON.stringify(first?.['properties'])).toContain(JSON.stringify(platform))
		const platformGroup = "format('/subscriptions/{0}/resourceGroups/{1}', subscription().subscriptionId, 'fabrika-prod-platform')"
		const platformDeployment = `extensionResourceId(${platformGroup}, 'Microsoft.Resources/deployments', '${AZURE_PLATFORM_DEPLOYMENT}')`
		// A group's name as `resourceId`'s argument is documented only for a deployment into a group.
		expect(JSON.stringify([foundation.outputs, second?.['dependsOn'], second?.['properties']])).not.toContain("resourceId('fabrika-prod-platform'")
		const answered = (output: string): string => `[reference(${platformDeployment}, '${RESOURCES_API_VERSION}').outputs.${output}.value]`
		expect(second).toMatchObject({
			name: AZURE_APPLICATIONS_DEPLOYMENT,
			resourceGroup: 'fabrika-prod',
			dependsOn: ["[subscriptionResourceId('Microsoft.Resources/resourceGroups', 'fabrika-prod')]", `[${platformDeployment}]`],
			properties: {
				expressionEvaluationOptions: { scope: 'inner' },
				parameters: {
					controlPrincipalId: { value: answered('controlPrincipalId') },
					iamPrincipalId: { value: answered('iamPrincipalId') },
					operationsPrincipalId: { value: answered('operationsPrincipalId') },
					proxyPrincipalId: { value: answered('proxyPrincipalId') },
					setupPrincipalId: { value: answered('setupPrincipalId') },
				},
			},
		})
		expect(JSON.stringify(second?.['properties'])).toContain(JSON.stringify(template))
		// Every variable of Control's is answered by the deployment: the subscription is where it ran.
		expect(foundation.outputs).toMatchObject({
			FABRIKA_AZURE_CLIENT_ID: { value: answered('controlClientId') },
			FABRIKA_AZURE_SUBSCRIPTION_ID: { value: '[subscription().subscriptionId]' },
			FABRIKA_AZURE_RESOURCE_GROUP: { value: 'fabrika-prod' },
			FABRIKA_AZURE_LOCATION: { value: 'germanywestcentral' },
			FABRIKA_AZURE_REGISTRY: { value: 'fabrikaprod' },
			FABRIKA_AZURE_VIRTUAL_NETWORK: { value: 'fabrika' },
			FABRIKA_AZURE_FILES_ACCOUNT: { value: 'fabrikaprodfiles' },
			controlIdentityId: { value: answered('controlIdentityId') },
		})
	})

	test("holds each service's identity in the platform's group, out of the applications' group", () => {
		expect(platform.resources).toHaveLength(29)
		expect(ofType('Microsoft.ManagedIdentity/userAssignedIdentities', platform).map((identity) => identity['name'])).toEqual([
			'fabrika-control',
			'fabrika-iam',
			'fabrika-operations',
			'fabrika-proxy',
			'fabrika-setup',
		])
		expect(ofType('Microsoft.ManagedIdentity/userAssignedIdentities')).toEqual([])
		expect(Object.keys(platform.outputs).sort()).toEqual([
			'controlClientId',
			'controlIdentityId',
			'controlPrincipalId',
			'iamPrincipalId',
			'operationsPrincipalId',
			'proxyPrincipalId',
			'setupPrincipalId',
		])
	})

	test('holds the objects in an account no key opens, each container reached by one service', () => {
		expect(ofType('Microsoft.Storage/storageAccounts', platform)).toMatchObject([
			{
				name: 'fabrikaprod',
				properties: { allowSharedKeyAccess: false, allowBlobPublicAccess: false, isLocalUserEnabled: false, supportsHttpsTrafficOnly: true },
			},
		])
		const kept = { enabled: true, days: 7 }
		expect(ofType('Microsoft.Storage/storageAccounts/blobServices', platform)).toMatchObject([
			{ name: 'fabrikaprod/default', properties: { deleteRetentionPolicy: kept, containerDeleteRetentionPolicy: kept } },
		])
		expect(ofType('Microsoft.Storage/storageAccounts/blobServices/containers', platform)).toMatchObject([
			{ name: 'fabrikaprod/default/run-logs', properties: { publicAccess: 'None' } },
			{ name: 'fabrikaprod/default/operations', properties: { publicAccess: 'None' } },
		])
		const held = (container: string, identity: string) => {
			const identityId = `resourceId('Microsoft.ManagedIdentity/userAssignedIdentities', '${identity}')`
			return {
				scope: `Microsoft.Storage/storageAccounts/fabrikaprod/blobServices/default/containers/${container}`,
				dependsOn: [
					`[resourceId('Microsoft.Storage/storageAccounts/blobServices/containers', 'fabrikaprod', 'default', '${container}')]`,
					`[${identityId}]`,
				],
				properties: {
					roleDefinitionId: `[subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '${BLOB_CONTRIBUTOR_ROLE}')]`,
					principalId: `[reference(${identityId}, '2024-11-30').principalId]`,
					principalType: 'ServicePrincipal',
				},
			}
		}
		// Beside these two the platform's group assigns the vaults' readers alone (below).
		const assignments = ofType('Microsoft.Authorization/roleAssignments', platform).filter((entry) => !String(entry['scope']).includes('KeyVault'))
		expect(assignments).toHaveLength(2)
		expect(assignments).toMatchObject([held('run-logs', 'fabrika-control'), held('operations', 'fabrika-operations')])
		expect(new Set(assignments.map((assignment) => assignment['name'])).size).toBe(2)
	})

	test("holds the applications' files in an account of their own group, empty, with the platform's account's settings", () => {
		const settings = (from: AzureGroupTemplate, type: string): unknown[] => ofType(type, from).map(({ name: _, dependsOn: __, ...rest }) => rest)
		for (const type of ['Microsoft.Storage/storageAccounts', 'Microsoft.Storage/storageAccounts/blobServices']) {
			expect(settings(template, type)).toHaveLength(1)
			expect(settings(template, type)).toEqual(settings(platform, type))
		}
		expect(ofType('Microsoft.Storage/storageAccounts').map((account) => account['name'])).toEqual(['fabrikaprodfiles'])
		expect(ofType('Microsoft.Storage/storageAccounts/blobServices').map((service) => service['name'])).toEqual(['fabrikaprodfiles/default'])
		// Control makes the containers, one for each application environment with files.
		expect(ofType('Microsoft.Storage/storageAccounts/blobServices/containers')).toEqual([])
	})

	test('keeps the passwords and keys in a vault for each identity, which it alone reads', () => {
		const vaults = ofType('Microsoft.KeyVault/vaults', platform)
		expect(vaults.map((vault) => vault['name'])).toEqual([
			'fabrikaprod-control',
			'fabrikaprod-iam',
			'fabrikaprod-ops',
			'fabrikaprod-proxy',
			'fabrikaprod-setup',
		])
		for (const vault of vaults) {
			// Roles alone, no access policy, and nothing deleted is gone for 90 days, whoever deletes it.
			expect(vault['properties']).toEqual({
				tenantId: '[subscription().tenantId]',
				sku: { family: 'A', name: 'standard' },
				enableRbacAuthorization: true,
				accessPolicies: [],
				enableSoftDelete: true,
				softDeleteRetentionInDays: 90,
				enablePurgeProtection: true,
				enabledForDeployment: false,
				enabledForDiskEncryption: false,
				enabledForTemplateDeployment: false,
				publicNetworkAccess: 'Enabled',
			})
		}
		const readers = ofType('Microsoft.Authorization/roleAssignments', platform).filter((entry) => String(entry['scope']).includes('KeyVault'))
		const read = (vault: string, identity: string) => {
			const identityId = `resourceId('Microsoft.ManagedIdentity/userAssignedIdentities', '${identity}')`
			return {
				scope: `Microsoft.KeyVault/vaults/${vault}`,
				dependsOn: [`[resourceId('Microsoft.KeyVault/vaults', '${vault}')]`, `[${identityId}]`],
				properties: {
					roleDefinitionId: `[subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '${VAULT_READER_ROLE}')]`,
					principalId: `[reference(${identityId}, '2024-11-30').principalId]`,
					principalType: 'ServicePrincipal',
				},
			}
		}
		expect(readers).toHaveLength(5)
		expect(readers).toMatchObject([
			read('fabrikaprod-control', 'fabrika-control'),
			read('fabrikaprod-iam', 'fabrika-iam'),
			read('fabrikaprod-ops', 'fabrika-operations'),
			read('fabrikaprod-proxy', 'fabrika-proxy'),
			read('fabrikaprod-setup', 'fabrika-setup'),
		])
		expect(new Set(readers.map((reader) => reader['name'])).size).toBe(5)
		// The longest prefix still makes every name a vault's.
		for (const service of PLATFORM_IDENTITIES) expect(platformVaultName('v'.repeat(16), service).length).toBeLessThanOrEqual(24)
	})

	test("lets every platform identity read the platform's images, and none an application's", () => {
		const readers = ofType('Microsoft.Authorization/roleAssignments').slice(3, 8)
		const named = "@Request[Microsoft.ContainerRegistry/registries/repositories:name] StringStartsWithIgnoreCase 'fabrika/platform/'"
		expect(platformReadCondition()).toEndWith(`OR (${named}))`)
		expect(readers).toHaveLength(5)
		for (const [index, service] of ['control', 'iam', 'operations', 'proxy', 'setup'].entries()) {
			expect(readers[index]).toMatchObject({
				scope: 'Microsoft.ContainerRegistry/registries/fabrikaprod',
				properties: {
					roleDefinitionId: `[subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '${REPOSITORY_READER_ROLE}')]`,
					principalId: `[parameters('${service}PrincipalId')]`,
					principalType: 'ServicePrincipal',
					condition: platformReadCondition(),
					conditionVersion: '2.0',
				},
			})
		}
		expect(new Set(readers.map((reader) => reader['name'])).size).toBe(5)
		// Control's writer role ends where the platform's images begin.
		expect(PLATFORM_REPOSITORY_PREFIX.startsWith(CONTROL_REPOSITORY_PREFIX)).toBe(false)
	})

	test("holds the platform's environment in a network of its own and sends its logs to a workspace without a key", () => {
		const network = "resourceId('Microsoft.Network/virtualNetworks', 'fabrika-platform')"
		const environment = "resourceId('Microsoft.App/managedEnvironments', 'fabrika-platform')"
		const workspace = "resourceId('Microsoft.OperationalInsights/workspaces', 'fabrika-platform')"
		expect(ofType('Microsoft.Network/virtualNetworks', platform)).toMatchObject([
			{
				name: 'fabrika-platform',
				properties: {
					addressSpace: { addressPrefixes: ['10.81.0.0/16'] },
					subnets: [
						{
							name: 'environment',
							properties: { addressPrefix: '10.81.0.0/24', delegations: [{ properties: { serviceName: 'Microsoft.App/environments' } }] },
						},
						{
							name: 'database',
							properties: {
								addressPrefix: '10.81.1.0/24',
								serviceEndpoints: [{ service: 'Microsoft.Storage' }],
								delegations: [{ properties: { serviceName: 'Microsoft.DBforPostgreSQL/flexibleServers' } }],
							},
						},
					],
				},
			},
		])
		expect(ofType('Microsoft.App/managedEnvironments', platform)).toMatchObject([
			{
				dependsOn: [`[${network}]`],
				properties: {
					vnetConfiguration: {
						infrastructureSubnetId: "[resourceId('Microsoft.Network/virtualNetworks/subnets', 'fabrika-platform', 'environment')]",
						internal: false,
					},
					appLogsConfiguration: { destination: 'azure-monitor' },
				},
			},
		])
		expect(ofType('Microsoft.OperationalInsights/workspaces', platform)).toMatchObject([
			{ properties: { retentionInDays: 30, features: { disableLocalAuth: true } } },
		])
		expect(ofType('Microsoft.Insights/diagnosticSettings', platform)).toMatchObject([
			{
				scope: 'Microsoft.App/managedEnvironments/fabrika-platform',
				dependsOn: [`[${environment}]`, `[${workspace}]`],
				properties: {
					workspaceId: `[${workspace}]`,
					logs: [{ category: 'ContainerAppConsoleLogs', enabled: true }, { category: 'ContainerAppSystemLogs', enabled: true }],
				},
			},
		])
		// No key, of a workspace or the storage account, is read anywhere in the template; one setting turns keys off. The
		// one mention is Control's action for the applications' workspace, which takes none either.
		const action = 'Microsoft.OperationalInsights/workspaces/sharedKeys/action'
		expect(CONTROL_ACTIONS).toContain(action)
		expect(JSON.stringify(foundation).replace(action, '')).not.toMatch(/listKeys|sharedKey(?!Access)/i)
	})

	test("holds the database in the platform's network, with its zone linked first", () => {
		const zone = 'fabrika-platform.private.postgres.database.azure.com'
		const network = "[resourceId('Microsoft.Network/virtualNetworks', 'fabrika-platform')]"
		const link = `[resourceId('Microsoft.Network/privateDnsZones/virtualNetworkLinks', '${zone}', 'fabrika-platform')]`
		expect(ofType('Microsoft.Network/privateDnsZones', platform)).toMatchObject([{ name: zone, location: 'global' }])
		expect(ofType('Microsoft.Network/privateDnsZones/virtualNetworkLinks', platform)).toMatchObject([
			{ name: `${zone}/fabrika-platform`, properties: { registrationEnabled: false, virtualNetwork: { id: network } } },
		])
		const [server] = ofType('Microsoft.DBforPostgreSQL/flexibleServers', platform)
		expect(server).toMatchObject({
			name: 'fabrikaprod-platform',
			dependsOn: [network, link],
			properties: {
				backup: { backupRetentionDays: 7, geoRedundantBackup: 'Disabled' },
				network: {
					delegatedSubnetResourceId: "[resourceId('Microsoft.Network/virtualNetworks/subnets', 'fabrika-platform', 'database')]",
					privateDnsZoneArmResourceId: `[resourceId('Microsoft.Network/privateDnsZones', '${zone}')]`,
				},
			},
		})
		const copied = azurePlatformGroupTemplate(azureInstallationModel({ ...choices, databaseGeoBackup: true }))
		expect(ofType('Microsoft.DBforPostgreSQL/flexibleServers', copied)).toMatchObject([
			{ properties: { backup: { backupRetentionDays: 7, geoRedundantBackup: 'Enabled' } } },
		])
		// One lock, against a deletion alone, on the server and nothing its network or zone would inherit it from.
		expect(ofType('Microsoft.Authorization/locks', platform)).toMatchObject([
			{
				scope: 'Microsoft.DBforPostgreSQL/flexibleServers/fabrikaprod-platform',
				dependsOn: ["[resourceId('Microsoft.DBforPostgreSQL/flexibleServers', 'fabrikaprod-platform')]"],
				properties: { level: 'CanNotDelete' },
			},
		])
		// Azure refuses a zone named as its server, and no server's name has a dot.
		expect(zone).toBe(`fabrika-platform.${azureDatabaseHost('private')}`)
	})

	test("takes the database administrator's password as a secure parameter alone, and answers it nowhere", () => {
		const parameter: AzureGroupTemplate['parameters'] = { databaseAdminPassword: { type: 'securestring', minLength: 32, maxLength: 128 } }
		expect(foundation.parameters).toEqual(parameter)
		expect(platform.parameters).toEqual(parameter)
		const passed = "[parameters('databaseAdminPassword')]"
		const [first, second] = ofType('Microsoft.Resources/deployments', foundation)
		expect(first).toMatchObject({ properties: { parameters: { databaseAdminPassword: { value: passed } } } })
		expect(ofType('Microsoft.DBforPostgreSQL/flexibleServers', platform)).toMatchObject([{ properties: { administratorLoginPassword: passed } }])
		// Neither the applications' deployment nor any output names it: a secure value in an output is readable afterwards.
		for (const place of [second, foundation.outputs, platform.outputs]) expect(JSON.stringify(place)).not.toContain('databaseAdminPassword')
	})

	test('holds the network without a subnet and the registry in the conditioned mode', () => {
		expect(template.resources).toHaveLength(18)
		// The namespaces' database servers: a subnet beside the network, never inside it, and their zone.
		const network = "[resourceId('Microsoft.Network/virtualNetworks', 'fabrika')]"
		expect(ofType('Microsoft.Network/virtualNetworks/subnets')).toMatchObject([{
			name: 'fabrika/databases',
			dependsOn: [network],
			properties: {
				addressPrefix: '10.80.0.0/24',
				delegations: [{ properties: { serviceName: 'Microsoft.DBforPostgreSQL/flexibleServers' } }],
			},
		}])
		expect(ofType('Microsoft.Network/virtualNetworks')[0]?.['properties']).not.toHaveProperty('subnets')
		expect(ofType('Microsoft.Network/privateDnsZones/virtualNetworkLinks')).toMatchObject([{
			name: 'fabrika-applications.private.postgres.database.azure.com/fabrika',
			properties: { virtualNetwork: { id: network } },
		}])
		expect(template.parameters).toEqual({
			controlPrincipalId: { type: 'string' },
			iamPrincipalId: { type: 'string' },
			operationsPrincipalId: { type: 'string' },
			proxyPrincipalId: { type: 'string' },
			setupPrincipalId: { type: 'string' },
		})
		expect(ofType('Microsoft.Network/virtualNetworks')).toMatchObject([
			{ name: 'fabrika', location: 'germanywestcentral', properties: { addressSpace: { addressPrefixes: ['10.80.0.0/16'] } } },
		])
		// Every namespace's logs. Control may read its keys, so it must take none.
		expect(ofType('Microsoft.OperationalInsights/workspaces')).toMatchObject([
			{ name: 'fabrika-applications', properties: { retentionInDays: 30, features: { disableLocalAuth: true } } },
		])
		expect(ofType('Microsoft.ContainerRegistry/registries')).toMatchObject([
			{
				name: 'fabrikaprod',
				sku: { name: 'Basic' },
				properties: { adminUserEnabled: false, anonymousPullEnabled: false, roleAssignmentMode: 'AbacRepositoryPermissions' },
			},
		])
	})

	test('gives Control a role of its own calls in the group, and the right to assign one role only', () => {
		const [definition] = ofType('Microsoft.Authorization/roleDefinitions')
		expect(definition).toMatchObject({
			properties: { type: 'CustomRole', permissions: [{ actions: CONTROL_ACTIONS, dataActions: [] }], assignableScopes: ['[resourceGroup().id]'] },
		})
		// No wildcard, no role assignment, and nothing that writes the registry itself or reads a credential of it.
		for (const action of CONTROL_ACTIONS) {
			expect(action).not.toContain('*')
			expect(action).not.toContain('Microsoft.Authorization')
			expect(action).not.toMatch(/registries\/(write|delete|listCredentials|regenerateCredential|tokens|scopeMaps|generateCredentials)/)
			expect(action).not.toMatch(/(listSecrets|listKeys|delete)/i)
		}
		const [contributor, assigner, writer] = ofType('Microsoft.Authorization/roleAssignments')
		const roleName = "guid(resourceGroup().id, 'fabrika-control', 'role')"
		expect(definition?.['name']).toBe(`[${roleName}]`)
		const principal = `[parameters('${CONTROL_PRINCIPAL_PARAMETER}')]`
		expect(contributor).toMatchObject({
			properties: {
				roleDefinitionId: `[resourceId('Microsoft.Authorization/roleDefinitions', ${roleName})]`,
				principalId: principal,
				principalType: 'ServicePrincipal',
			},
		})
		// The group's role carries no condition and no scope of its own; the registry's carries both.
		expect(contributor).not.toHaveProperty('scope')
		expect(contributor?.['properties']).not.toHaveProperty('condition')
		expect(assigner).toMatchObject({
			scope: 'Microsoft.ContainerRegistry/registries/fabrikaprod',
			properties: {
				roleDefinitionId: `[subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '${ROLE_ASSIGNER_ROLE}')]`,
				principalId: principal,
				principalType: 'ServicePrincipal',
				conditionVersion: '2.0',
			},
		})
		// The condition is an expression that puts the principals into the text, whose quotes are doubled in it.
		const services = ['controlPrincipalId', 'iamPrincipalId', 'operationsPrincipalId', 'proxyPrincipalId', 'setupPrincipalId']
		const conditionOf = (role: string): string => {
			const text = roleAssignerCondition(role, ['PLATFORM_PRINCIPALS']).replaceAll("'", "''")
			return `[replace('${text}', 'PLATFORM_PRINCIPALS', join(createArray(${services.map((name) => `parameters('${name}')`).join(', ')}), ', '))]`
		}
		expect(assigner).toHaveProperty(['properties', 'condition'], conditionOf(REPOSITORY_READER_ROLE))
		// The same right on the applications' files, for the role on a container's blobs alone; Control reads none itself.
		const onFiles = ofType('Microsoft.Authorization/roleAssignments').filter((entry) => String(entry['scope']).includes('Microsoft.Storage'))
		expect(onFiles).toMatchObject([
			{
				scope: 'Microsoft.Storage/storageAccounts/fabrikaprodfiles',
				dependsOn: ["[resourceId('Microsoft.Storage/storageAccounts', 'fabrikaprodfiles')]"],
				properties: {
					roleDefinitionId: `[subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '${ROLE_ASSIGNER_ROLE}')]`,
					principalId: principal,
					principalType: 'ServicePrincipal',
					condition: conditionOf(BLOB_CONTRIBUTOR_ROLE),
					conditionVersion: '2.0',
				},
			},
		])
		// A build's run pushes as Control: the writer role on the registry, held to the applications' repositories.
		expect(writer).toMatchObject({
			scope: 'Microsoft.ContainerRegistry/registries/fabrikaprod',
			properties: {
				roleDefinitionId: `[subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '${REPOSITORY_WRITER_ROLE}')]`,
				principalId: principal,
				principalType: 'ServicePrincipal',
				condition: repositoryWriteCondition(),
				conditionVersion: '2.0',
			},
		})
		// No two assignments share a name, and the same model names them the same again.
		expect(new Set([contributor, assigner, writer, ...onFiles].map((assignment) => assignment?.['name'])).size).toBe(4)
		expect(JSON.stringify(azureFoundationTemplate(azureInstallationModel(choices)))).toBe(JSON.stringify(foundation))
	})

	test("the writer's condition holds each of its reads and writes to the applications' repositories", () => {
		const action = (name: string): string => `!(ActionMatches{'Microsoft.ContainerRegistry/registries/repositories/${name}'})`
		const actions = ['content/read', 'metadata/read', 'content/write', 'metadata/write'].map(action).join(' AND ')
		const named = "@Request[Microsoft.ContainerRegistry/registries/repositories:name] StringStartsWithIgnoreCase 'fabrika/apps/'"
		expect(repositoryWriteCondition()).toBe(`((${actions}) OR (${named}))`)
		// The prefix is the one every environment's repository is named under, with its trailing slash.
		expect(azureEnvironmentResources('notes', 'prod').repository.startsWith(CONTROL_REPOSITORY_PREFIX)).toBe(true)
		expect(CONTROL_REPOSITORY_PREFIX.endsWith('/')).toBe(true)
	})

	test("the condition admits a write and a delete for the repository reader and a service principal that is no platform service's", () => {
		const principals = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002']
		const condition = roleAssignerCondition(REPOSITORY_READER_ROLE, principals)
		const constrained = (attribute: string): string =>
			`(${attribute}[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${REPOSITORY_READER_ROLE}} AND ${attribute}[Microsoft.Authorization/roleAssignments:PrincipalType] ForAnyOfAnyValues:StringEqualsIgnoreCase {'ServicePrincipal'} AND ${attribute}[Microsoft.Authorization/roleAssignments:PrincipalId] ForAnyOfAllValues:GuidNotEquals {${
				principals[0]
			}, ${principals[1]}})`
		const guarded = (action: string, attribute: string): string =>
			`((!(ActionMatches{'Microsoft.Authorization/roleAssignments/${action}'})) OR ${constrained(attribute)})`
		expect(condition).toBe([guarded('write', '@Request'), guarded('delete', '@Resource')].join(' AND '))
	})
})

describe('the commands', () => {
	test('plan prints the template as JSON, from its options or their variables, and calls nothing', () => {
		const printed = azurePlanOutput([...ARGV, '--registry=fabrikaprod'], {})
		expect(JSON.parse(printed)).toEqual(JSON.parse(JSON.stringify(azureFoundationTemplate(azureInstallationModel(choices)))))
		expect(azurePlanOutput(ARGV, { FABRIKA_AZURE_REGISTRY: 'fabrikaprod' })).toBe(printed)
		// An option wins over its variable.
		const variables = { FABRIKA_AZURE_REGISTRY: 'fabrikaprod', FABRIKA_AZURE_ADDRESS_SPACE: '10.99.0.0/16' }
		expect(parseAzurePlanArgs(ARGV, variables).addressSpace).toBe('10.99.0.0/16')
		expect(parseAzurePlanArgs([...ARGV, '--address-space=10.90.0.0/16'], variables).addressSpace).toBe('10.90.0.0/16')
		expect(parseAzurePlanArgs([...ARGV, '--platform-resource-group=fabrika-core'], variables).platformResourceGroup).toBe('fabrika-core')
		expect(parseAzurePlanArgs(ARGV, { ...variables, FABRIKA_AZURE_PLATFORM_RESOURCE_GROUP: 'core' }).platformResourceGroup).toBe('core')
		expect(parseAzurePlanArgs([...ARGV, '--platform-address-space=10.91.0.0/16'], variables).platformAddressSpace).toBe('10.91.0.0/16')
		expect(parseAzurePlanArgs([...ARGV, '--database-server=fabrika-db'], variables).databaseServer).toBe('fabrika-db')
		expect(parseAzurePlanArgs([...ARGV, '--storage-account=fabrikaobjects'], variables).storageAccount).toBe('fabrikaobjects')
		expect(parseAzurePlanArgs([...ARGV, '--files-account=fabrikauploads'], variables).filesAccount).toBe('fabrikauploads')
		expect(parseAzurePlanArgs([...ARGV, '--key-vault-prefix=fabrika-prod'], variables).keyVaultPrefix).toBe('fabrika-prod')
		expect(parseAzurePlanArgs([...ARGV, '--database-geo-backup=true'], variables).databaseGeoBackup).toBe(true)
		expect(parseAzurePlanArgs([...ARGV, '--database-geo-backup=false'], { ...variables, FABRIKA_AZURE_DATABASE_GEO_BACKUP: 'true' }).databaseGeoBackup)
			.toBe(false)
		expect(parseAzurePlanArgs(ARGV, variables)).not.toHaveProperty('platformResourceGroup')
	})

	test('plan refuses a missing choice, an unknown argument and one given twice', () => {
		expect(() => parseAzurePlanArgs(ARGV, {})).toThrow('--registry (or FABRIKA_AZURE_REGISTRY) is required')
		expect(() => parseAzurePlanArgs(['--location=germanywestcentral', '--registry=fabrikaprod'], {})).toThrow(
			'--resource-group (or FABRIKA_AZURE_RESOURCE_GROUP) is required',
		)
		expect(() => parseAzurePlanArgs([...ARGV, '--sku=Premium'], {})).toThrow('Unexpected Azure plan argument --sku')
		expect(() => parseAzurePlanArgs([...ARGV, 'fabrikaprod'], {})).toThrow('Unexpected Azure plan argument;')
		expect(() => parseAzurePlanArgs([...ARGV, '--registry=one11', '--registry=two22'], {})).toThrow('given twice')
		// Azure never takes the choice again, so a word that is neither is not read as a no.
		for (const word of ['yes', 'True', '1']) {
			expect(() => parseAzurePlanArgs([...ARGV, '--registry=one11', `--database-geo-backup=${word}`], {})).toThrow('is true or false')
		}
		// Nor is an option without a value, as a shell's unset variable leaves it, whatever its own variable says.
		for (const blank of ['', ' ']) {
			const variables = { FABRIKA_AZURE_REGISTRY: 'fabrikaprod', FABRIKA_AZURE_DATABASE_GEO_BACKUP: 'true' }
			expect(() => parseAzurePlanArgs([...ARGV, `--database-geo-backup=${blank}`], variables)).toThrow('Unexpected Azure plan argument')
		}
	})

	test('the installation offers its commands, and its guide ships beside it', async () => {
		expect(installationCli.provider).toBe('azure')
		expect(installationCli.commands).toEqual(['plan', 'install', 'upgrade', 'admin', 'init', 'guide'])
		const guide = await readAzureInstallationGuide()
		expect(guide).toContain('# Installing fabrika on Azure')
		expect(guide).toContain('Under construction')
		expect(guide).not.toContain('—')
	})
})
