// The OpenTofu module of the installation against the template path, run by OpenTofu itself: `tofu test` plans the
// module against a mock `azurerm` provider (no subscription is reached, nothing is created) and compares each right and
// setting it would apply with what `azureFoundationTemplate` renders, every expected value taken from the renderer or
// the coordinates reader. Every run is a plan, whose computed values the mock's defaults fill: an apply would end in
// the test's destroy, which the module's `prevent_destroy` refuses. Needs a tofu binary: FABRIKA_TEST_TOFU_BIN names
// it, at the version `tofu/.opentofu-version` pins (`bun run --filter @fabrika/provider-azure tofu:check`). `tofu init`
// fetches the provider the module pins.
//
// The module has no lock file yet: it was written where no tofu could run. Until one is committed, `init` resolves the
// exact pinned version and this test does not run in CI; once it is, `init` reads it read-only, as provider-aws's does.

import { afterAll, describe, expect, test } from 'bun:test'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { REPOSITORY_READER_ROLE } from '../../azure/placement'
import { AZURE_COORDINATES_OUTPUT, type AzureCoordinates, parseAzureCoordinates } from '../../installation/coordinates'
import { azureInstallationModel } from '../../installation/model'
import { BLOB_CONTRIBUTOR_ROLE, PLATFORM_IDENTITIES, platformIdentities, type PlatformIdentity } from '../../installation/platform-storage'
import { azurePlatformGroupTemplate } from '../../installation/platform-template'
import { platformVaultName, VAULT_READER_ROLE } from '../../installation/platform-vaults'
import {
	azureApplicationsGroupTemplate,
	azureFoundationTemplate,
	REPOSITORY_WRITER_ROLE,
	ROLE_ASSIGNER_ROLE,
	roleAssignerCondition,
} from '../../installation/template'

const TOFU = process.env['FABRIKA_TEST_TOFU_BIN'] ?? ''
const TOFU_DIR = resolve(import.meta.dir, '../../../tofu')
const MODULE = join(TOFU_DIR, 'installation')

const SUBSCRIPTION = '00000000-1111-4222-8333-444444444444'
const GROUP = 'fabrika-prod'
const LOCATION = 'germanywestcentral'
const REGISTRY = 'fabrikaprod'
const MODEL = azureInstallationModel({ location: LOCATION, resourceGroup: GROUP, registry: REGISTRY })
const CLIENT_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const PRINCIPAL_ID = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'
/** A principal for each identity, so a role given to the wrong one is seen. */
const PRINCIPALS: Readonly<Record<PlatformIdentity, string>> = {
	control: PRINCIPAL_ID,
	iam: 'bbbbbbbb-cccc-4ddd-8eee-000000000001',
	operations: 'bbbbbbbb-cccc-4ddd-8eee-000000000002',
	proxy: 'bbbbbbbb-cccc-4ddd-8eee-000000000003',
	setup: 'bbbbbbbb-cccc-4ddd-8eee-000000000004',
}
const TENANT = 'cccccccc-dddd-4eee-8fff-000000000000'
const GROUP_ID = `/subscriptions/${SUBSCRIPTION}/resourceGroups/${GROUP}`
const PLATFORM_GROUP_ID = `/subscriptions/${SUBSCRIPTION}/resourceGroups/${MODEL.platformResourceGroup}`
const REGISTRY_ID = `${GROUP_ID}/providers/Microsoft.ContainerRegistry/registries/${REGISTRY}`
const IDENTITY_ID = `${PLATFORM_GROUP_ID}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/fabrika-control`
const NETWORK_ID = `${PLATFORM_GROUP_ID}/providers/Microsoft.Network/virtualNetworks/fabrika-platform`
const SUBNET_ID = `${NETWORK_ID}/subnets/environment`
const DATABASE_SUBNET_ID = `${NETWORK_ID}/subnets/database`
const ZONE_ID = `${PLATFORM_GROUP_ID}/providers/Microsoft.Network/privateDnsZones/fabrika-platform.private.postgres.database.azure.com`
const NAMESPACE_NETWORK_ID = `${GROUP_ID}/providers/Microsoft.Network/virtualNetworks/fabrika`
const NAMESPACE_ZONE_ID = `${GROUP_ID}/providers/Microsoft.Network/privateDnsZones/fabrika-applications.private.postgres.database.azure.com`
const SERVER_ID = `${PLATFORM_GROUP_ID}/providers/Microsoft.DBforPostgreSQL/flexibleServers/${MODEL.databaseServer}`
const STORAGE_ID = `${PLATFORM_GROUP_ID}/providers/Microsoft.Storage/storageAccounts/${MODEL.storageAccount}`
const FILES_ID = `${GROUP_ID}/providers/Microsoft.Storage/storageAccounts/${MODEL.filesAccount}`
const CONTAINER_ID = `${STORAGE_ID}/blobServices/default/containers/mocked`
const VAULT_ID = `${PLATFORM_GROUP_ID}/providers/Microsoft.KeyVault/vaults/mocked`
const ENVIRONMENT_ID = `${PLATFORM_GROUP_ID}/providers/Microsoft.App/managedEnvironments/fabrika-platform`
const WORKSPACE_ID = `${PLATFORM_GROUP_ID}/providers/Microsoft.OperationalInsights/workspaces/fabrika-platform`
const ROLE_ID = `/subscriptions/${SUBSCRIPTION}/providers/Microsoft.Authorization/roleDefinitions/11111111-2222-4333-8444-555555555555`

if (TOFU === '') {
	console.info('tofu.live.test.ts: skipped; set FABRIKA_TEST_TOFU_BIN to a tofu binary (tofu/.opentofu-version) to run it')
}

const FOUNDATION = azureFoundationTemplate(MODEL)
const TEMPLATE = azureApplicationsGroupTemplate(MODEL)
const PLATFORM = azurePlatformGroupTemplate(MODEL)
type Resource = (typeof TEMPLATE.resources)[number]

const ofType = (type: string, template: { readonly resources: readonly Resource[] } = TEMPLATE): readonly Resource[] =>
	template.resources.filter((resource) => resource['type'] === type)
const field = (value: unknown, ...path: readonly (string | number)[]): unknown =>
	path.reduce<unknown>((at, key) => (typeof at === 'object' && at !== null ? Reflect.get(at, key) : undefined), value)

/** The coordinates the module should answer with the mock provider's ids: what the template's deployment would. */
const EXPECTED: AzureCoordinates = parseAzureCoordinates({
	provider: 'azure',
	version: 1,
	payload: {
		subscriptionId: SUBSCRIPTION,
		resourceGroup: GROUP,
		platformResourceGroup: MODEL.platformResourceGroup,
		location: LOCATION,
		registry: REGISTRY,
		virtualNetwork: 'fabrika',
		databaseServer: MODEL.databaseServer,
		storageAccount: MODEL.storageAccount,
		filesAccount: MODEL.filesAccount,
		keyVaultPrefix: MODEL.keyVaultPrefix,
		control: { clientId: CLIENT_ID, identityId: IDENTITY_ID },
	},
})

const run = async (args: readonly string[], cwd: string): Promise<{ readonly code: number; readonly output: string }> => {
	const child = Bun.spawn([TOFU, ...args], { cwd, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, TF_IN_AUTOMATION: '1', NO_COLOR: '1' } })
	const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
	return { code, output: `${stdout}${stderr}` }
}

const expectSuccess = (result: { readonly code: number; readonly output: string }): void => {
	if (result.code !== 0) throw new Error(result.output)
	expect(result.code).toBe(0)
}

/** An HCL literal: JSON's quoting, with HCL's own template syntax escaped. */
const hcl = (value: string | number | boolean): string =>
	typeof value === 'string' ? JSON.stringify(value).replaceAll('${', '$${').replaceAll('%{', '%%{') : String(value)

const assertion = (condition: string, message: string): string =>
	`  assert {\n    condition     = ${condition}\n    error_message = ${hcl(message)}\n  }\n`
const equal = (address: string, expected: string | number | boolean): string =>
	assertion(`${address} == ${hcl(expected)}`, `${address} differs from the template's`)
const document = (address: string, name: string): string =>
	assertion(`jsonencode(${address}) == jsonencode(jsondecode(file("expected/${name}.json")))`, `${address} differs from the template's ${name}`)

/** The expected documents, each read out of the rendered template. */
function expectedDocuments(): Readonly<Record<string, unknown>> {
	const [definition] = ofType('Microsoft.Authorization/roleDefinitions')
	const assignment = (role: string): unknown =>
		ofType('Microsoft.Authorization/roleAssignments').find((resource) =>
			String(field(resource, 'properties', 'roleDefinitionId')).includes(`'${role}'`)
		)
	return {
		'actions': field(definition, 'properties', 'permissions', 0, 'actions'),
		'address-space': field(ofType('Microsoft.Network/virtualNetworks')[0], 'properties', 'addressSpace', 'addressPrefixes'),
		'coordinates': { provider: 'azure', version: 1, payload: EXPECTED },
		// The template's two are expressions over the principals; `installation.test.ts` holds that they come to these.
		'role-assigner': roleAssignerCondition(REPOSITORY_READER_ROLE, PLATFORM_IDENTITIES.map((identity) => PRINCIPALS[identity])),
		'files-role-assigner': roleAssignerCondition(BLOB_CONTRIBUTOR_ROLE, PLATFORM_IDENTITIES.map((identity) => PRINCIPALS[identity])),
		'repository-writer': field(assignment(REPOSITORY_WRITER_ROLE), 'properties', 'condition'),
		'platform-reader': field(assignment(REPOSITORY_READER_ROLE), 'properties', 'condition'),
	}
}

/** A subnet of the platform's network against the one of that name in the template. */
function subnetAssertions(name: string): string[] {
	const subnets = field(ofType('Microsoft.Network/virtualNetworks', PLATFORM)[0], 'properties', 'subnets')
	const subnet: unknown = Array.isArray(subnets) ? subnets.find((entry) => field(entry, 'name') === name) : undefined
	if (subnet === undefined) throw new Error(`tofu.live.test.ts: the template holds no subnet ${name}`)
	return subnetSettings(`azurerm_subnet.${name}`, name, MODEL.platformResourceGroup, subnet)
}

function subnetSettings(address: string, name: string, group: string, subnet: unknown): string[] {
	const delegation = field(subnet, 'properties', 'delegations', 0)
	const endpoints = field(subnet, 'properties', 'serviceEndpoints') ?? []
	if (!Array.isArray(endpoints)) throw new Error(`tofu.live.test.ts: the endpoints of ${name} are not a list`)
	return [
		equal(`${address}.name`, name),
		equal(`${address}.resource_group_name`, group),
		equal(`one(${address}.address_prefixes)`, String(field(subnet, 'properties', 'addressPrefix'))),
		equal(`${address}.default_outbound_access_enabled`, Boolean(field(subnet, 'properties', 'defaultOutboundAccess'))),
		equal(`${address}.delegation[0].name`, String(field(delegation, 'name'))),
		equal(`${address}.delegation[0].service_delegation[0].name`, String(field(delegation, 'properties', 'serviceName'))),
		assertion(
			`toset([for endpoint in ${address}.service_endpoint : endpoint.service]) == toset([${
				endpoints.map((entry) => hcl(String(field(entry, 'service')))).join(', ')
			}])`,
			`the service endpoints of ${name} differ from the template's`,
		),
	]
}

/** The subnet and the zone of the namespaces' database servers, against the applications' group's template. */
function namespaceDatabaseAssertions(): string[] {
	const link = 'azurerm_private_dns_zone_virtual_network_link.namespace_databases'
	return [
		...subnetSettings('azurerm_subnet.namespace_databases', 'databases', GROUP, ofType('Microsoft.Network/virtualNetworks/subnets')[0]),
		equal('azurerm_private_dns_zone.namespace_databases.name', String(field(ofType('Microsoft.Network/privateDnsZones')[0], 'name'))),
		equal('azurerm_private_dns_zone.namespace_databases.resource_group_name', GROUP),
		equal(`${link}.private_dns_zone_id`, NAMESPACE_ZONE_ID),
		equal(`${link}.virtual_network_id`, NAMESPACE_NETWORK_ID),
	]
}

/** The database, its zone and its subnet, each argument against the platform's group's template. */
function databaseAssertions(): string[] {
	const server = ofType('Microsoft.DBforPostgreSQL/flexibleServers', PLATFORM)[0]
	const properties = (...path: readonly string[]): unknown => field(server, 'properties', ...path)
	const address = 'azurerm_postgresql_flexible_server.platform'
	const lock = ofType('Microsoft.Authorization/locks', PLATFORM)[0]
	return [
		...subnetAssertions('database'),
		equal('azurerm_private_dns_zone.database.name', String(field(ofType('Microsoft.Network/privateDnsZones', PLATFORM)[0], 'name'))),
		equal('azurerm_private_dns_zone.database.resource_group_name', MODEL.platformResourceGroup),
		equal('azurerm_private_dns_zone_virtual_network_link.database.private_dns_zone_id', ZONE_ID),
		equal('azurerm_private_dns_zone_virtual_network_link.database.virtual_network_id', NETWORK_ID),
		equal(`${address}.name`, String(field(server, 'name'))),
		equal(`${address}.resource_group_name`, MODEL.platformResourceGroup),
		equal(`${address}.sku_name`, `B_${String(field(server, 'sku', 'name'))}`),
		equal(`${address}.version`, String(properties('version'))),
		equal(`${address}.administrator_login`, String(properties('administratorLogin'))),
		equal(`${address}.storage_mb`, Number(properties('storage', 'storageSizeGB')) * 1024),
		equal(`${address}.auto_grow_enabled`, properties('storage', 'autoGrow') === 'Enabled'),
		equal(`${address}.backup_retention_days`, Number(properties('backup', 'backupRetentionDays'))),
		equal(`${address}.geo_redundant_backup_enabled`, properties('backup', 'geoRedundantBackup') === 'Enabled'),
		equal(`${address}.delegated_subnet_id`, DATABASE_SUBNET_ID),
		equal(`${address}.private_dns_zone_id`, ZONE_ID),
		equal(`${address}.public_network_access_enabled`, false),
		assertion(`${address}.administrator_password == null`, "the administrator's password is in the state"),
		equal('azurerm_management_lock.database.name', String(field(lock, 'name'))),
		equal('azurerm_management_lock.database.scope', SERVER_ID),
		equal('azurerm_management_lock.database.lock_level', String(field(lock, 'properties', 'level'))),
		equal('azurerm_management_lock.database.notes', String(field(lock, 'properties', 'notes'))),
	]
}

/** A storage account and what it keeps of a deleted blob, against the one of its group's template. */
function storageAccountAssertions(address: string, group: string, template: { readonly resources: readonly Resource[] }): string[] {
	const account = ofType('Microsoft.Storage/storageAccounts', template)[0]
	const properties = (name: string): unknown => field(account, 'properties', name)
	const service = field(ofType('Microsoft.Storage/storageAccounts/blobServices', template)[0], 'properties')
	return [
		equal(`${address}.name`, String(field(account, 'name'))),
		equal(`${address}.resource_group_name`, group),
		equal(`${address}.account_kind`, String(field(account, 'kind'))),
		assertion(
			`"\${${address}.account_tier}_\${${address}.account_replication_type}" == ${hcl(String(field(account, 'sku', 'name')))}`,
			`the tier or replication of ${address} differs from the template's`,
		),
		equal(`${address}.access_tier`, String(properties('accessTier'))),
		equal(`${address}.shared_access_key_enabled`, Boolean(properties('allowSharedKeyAccess'))),
		equal(`${address}.allow_nested_items_to_be_public`, Boolean(properties('allowBlobPublicAccess'))),
		equal(`${address}.cross_tenant_replication_enabled`, Boolean(properties('allowCrossTenantReplication'))),
		equal(`${address}.local_user_enabled`, Boolean(properties('isLocalUserEnabled'))),
		equal(`${address}.min_tls_version`, String(properties('minimumTlsVersion'))),
		equal(`${address}.https_traffic_only_enabled`, Boolean(properties('supportsHttpsTrafficOnly'))),
		equal(`${address}.public_network_access`, String(properties('publicNetworkAccess'))),
		equal(`${address}.blob_properties[0].delete_retention_policy[0].days`, Number(field(service, 'deleteRetentionPolicy', 'days'))),
		equal(
			`${address}.blob_properties[0].container_delete_retention_policy[0].days`,
			Number(field(service, 'containerDeleteRetentionPolicy', 'days')),
		),
	]
}

/** The services' identities, the storage account and what each identity reaches, against both groups' templates. */
function storageAssertions(): string[] {
	const containers = ofType('Microsoft.Storage/storageAccounts/blobServices/containers', PLATFORM).map((entry) =>
		String(field(entry, 'name')).split('/').at(-1) ?? ''
	)
	const names = platformIdentities(MODEL)
	const role = (id: string): string => `/subscriptions/${SUBSCRIPTION}/providers/Microsoft.Authorization/roleDefinitions/${id}`
	/** The service whose principal the template's assignment on `container` names. */
	const holder = (container: string): PlatformIdentity => {
		const assignment = ofType('Microsoft.Authorization/roleAssignments', PLATFORM).find((entry) =>
			String(field(entry, 'scope')).endsWith(`/containers/${container}`)
		)
		const found = PLATFORM_IDENTITIES.find((identity) => String(field(assignment, 'properties', 'principalId')).includes(`'${names[identity]}'`))
		if (found === undefined) throw new Error(`tofu.live.test.ts: nobody holds a role on ${container}`)
		return found
	}
	return [
		...PLATFORM_IDENTITIES.flatMap((identity) => [
			equal(`azurerm_user_assigned_identity.${identity}.name`, names[identity]),
			equal(`azurerm_user_assigned_identity.${identity}.resource_group_name`, MODEL.platformResourceGroup),
		]),
		assertion(
			`toset(keys(azurerm_role_assignment.platform_reader)) == toset([${PLATFORM_IDENTITIES.map(hcl).join(', ')}])`,
			"the services that read the platform's images differ from the template's",
		),
		...PLATFORM_IDENTITIES.flatMap((identity) => {
			const reader = `azurerm_role_assignment.platform_reader[${hcl(identity)}]`
			return [
				equal(`${reader}.scope`, REGISTRY_ID),
				equal(`${reader}.role_definition_id`, role(REPOSITORY_READER_ROLE)),
				equal(`${reader}.principal_id`, PRINCIPALS[identity]),
				equal(`${reader}.principal_type`, 'ServicePrincipal'),
				document(`${reader}.condition`, 'platform-reader'),
				equal(`${reader}.condition_version`, '2.0'),
			]
		}),
		...storageAccountAssertions('azurerm_storage_account.platform', MODEL.platformResourceGroup, PLATFORM),
		...storageAccountAssertions('azurerm_storage_account.files', GROUP, TEMPLATE),
		assertion(
			`toset(keys(azurerm_storage_container.platform)) == toset([${containers.map(hcl).join(', ')}])`,
			"the containers differ from the template's",
		),
		...containers.flatMap((container) => {
			const held = `azurerm_role_assignment.container[${hcl(container)}]`
			return [
				equal(`azurerm_storage_container.platform[${hcl(container)}].name`, container),
				equal(`azurerm_storage_container.platform[${hcl(container)}].storage_account_id`, STORAGE_ID),
				equal(`azurerm_storage_container.platform[${hcl(container)}].container_access_type`, 'private'),
				// The mock gives both containers one id: which one a role is on is held by the module's own key.
				equal(`${held}.scope`, CONTAINER_ID),
				equal(`${held}.role_definition_id`, role(BLOB_CONTRIBUTOR_ROLE)),
				equal(`${held}.principal_id`, PRINCIPALS[holder(container)]),
				equal(`${held}.principal_type`, 'ServicePrincipal'),
				assertion(`${held}.condition == null`, `the role on ${container} carries a condition the template's does not`),
			]
		}),
	]
}

/** The vaults and the one identity that reads each, against the platform's group's template. */
function vaultAssertions(): string[] {
	const names = platformIdentities(MODEL)
	const vaults = ofType('Microsoft.KeyVault/vaults', PLATFORM)
	const readers = ofType('Microsoft.Authorization/roleAssignments', PLATFORM)
	return [
		assertion(
			`toset(keys(azurerm_key_vault.platform)) == toset([${PLATFORM_IDENTITIES.map(hcl).join(', ')}])`,
			"the identities with a vault differ from the template's",
		),
		...PLATFORM_IDENTITIES.flatMap((identity) => {
			const name = platformVaultName(MODEL.keyVaultPrefix, identity)
			const vault = vaults.find((entry) => field(entry, 'name') === name)
			const reader = readers.find((entry) => field(entry, 'scope') === `Microsoft.KeyVault/vaults/${name}`)
			if (vault === undefined || !String(field(reader, 'properties', 'principalId')).includes(`'${names[identity]}'`)) {
				throw new Error(`tofu.live.test.ts: the template gives ${identity} no vault of its own`)
			}
			const properties = (property: string): unknown => field(vault, 'properties', property)
			const address = `azurerm_key_vault.platform[${hcl(identity)}]`
			const held = `azurerm_role_assignment.vault_reader[${hcl(identity)}]`
			return [
				equal(`${address}.name`, name),
				equal(`${address}.resource_group_name`, MODEL.platformResourceGroup),
				equal(`${address}.tenant_id`, TENANT),
				equal(`${address}.sku_name`, String(field(properties('sku'), 'name'))),
				equal(`${address}.rbac_authorization_enabled`, Boolean(properties('enableRbacAuthorization'))),
				equal(`${address}.purge_protection_enabled`, Boolean(properties('enablePurgeProtection'))),
				equal(`${address}.soft_delete_retention_days`, Number(properties('softDeleteRetentionInDays'))),
				equal(`${address}.public_network_access_enabled`, properties('publicNetworkAccess') === 'Enabled'),
				// The mock gives every vault one id: which one a role is on is held by the module's own key.
				equal(`${held}.scope`, VAULT_ID),
				equal(`${held}.role_definition_id`, `/subscriptions/${SUBSCRIPTION}/providers/Microsoft.Authorization/roleDefinitions/${VAULT_READER_ROLE}`),
				equal(`${held}.principal_id`, PRINCIPALS[identity]),
				equal(`${held}.principal_type`, 'ServicePrincipal'),
			]
		}),
	]
}

/** The platform's network, environment and logs, each argument against the platform's group's template. */
function platformAssertions(): string[] {
	const properties = (type: string): unknown => field(ofType(type, PLATFORM)[0], 'properties')
	const network = properties('Microsoft.Network/virtualNetworks')
	const environment = properties('Microsoft.App/managedEnvironments')
	const workspace = properties('Microsoft.OperationalInsights/workspaces')
	const categories = field(properties('Microsoft.Insights/diagnosticSettings'), 'logs')
	if (!Array.isArray(categories)) throw new Error('tofu.live.test.ts: the diagnostic setting holds no logs')
	const named = [
		['azurerm_virtual_network', 'Microsoft.Network/virtualNetworks'],
		['azurerm_container_app_environment', 'Microsoft.App/managedEnvironments'],
		['azurerm_log_analytics_workspace', 'Microsoft.OperationalInsights/workspaces'],
		['azurerm_monitor_diagnostic_setting', 'Microsoft.Insights/diagnosticSettings'],
	] as const
	return [
		...named.map(([resource, type]) => equal(`${resource}.platform.name`, String(field(ofType(type, PLATFORM)[0], 'name')))),
		...['azurerm_virtual_network', 'azurerm_container_app_environment', 'azurerm_log_analytics_workspace'].map((resource) =>
			equal(`${resource}.platform.resource_group_name`, MODEL.platformResourceGroup)
		),
		equal('one(azurerm_virtual_network.platform.address_space)', String(field(network, 'addressSpace', 'addressPrefixes', 0))),
		...subnetAssertions('environment'),
		equal('azurerm_container_app_environment.platform.infrastructure_subnet_id', SUBNET_ID),
		equal('azurerm_container_app_environment.platform.internal_load_balancer_enabled', Boolean(field(environment, 'vnetConfiguration', 'internal'))),
		equal('azurerm_container_app_environment.platform.zone_redundancy_enabled', Boolean(field(environment, 'zoneRedundant'))),
		equal('azurerm_container_app_environment.platform.logs_destination', String(field(environment, 'appLogsConfiguration', 'destination'))),
		equal('one(azurerm_container_app_environment.platform.workload_profile).name', String(field(environment, 'workloadProfiles', 0, 'name'))),
		equal(
			'one(azurerm_container_app_environment.platform.workload_profile).workload_profile_type',
			String(field(environment, 'workloadProfiles', 0, 'workloadProfileType')),
		),
		equal('azurerm_log_analytics_workspace.platform.sku', String(field(workspace, 'sku', 'name'))),
		equal('azurerm_log_analytics_workspace.platform.retention_in_days', Number(field(workspace, 'retentionInDays'))),
		equal('azurerm_log_analytics_workspace.platform.local_authentication_enabled', !field(workspace, 'features', 'disableLocalAuth')),
		equal('azurerm_monitor_diagnostic_setting.platform.target_resource_id', ENVIRONMENT_ID),
		equal('azurerm_monitor_diagnostic_setting.platform.log_analytics_workspace_id', WORKSPACE_ID),
		assertion(
			`toset(azurerm_monitor_diagnostic_setting.platform.enabled_log[*].category) == toset([${
				categories.map((entry) => hcl(String(field(entry, 'category')))).join(', ')
			}])`,
			"the environment's log categories differ from the template's",
		),
	]
}

/** The test file: one plan against the mocks with every comparison, one with the backups' choice, and eleven refusals. */
function parityTest(): string {
	const [registry] = ofType('Microsoft.ContainerRegistry/registries')
	const [workspace] = ofType('Microsoft.OperationalInsights/workspaces')
	// The template's two groups, the applications' first, each to the module's resource of it.
	const [applications, platform] = ofType('Microsoft.Resources/resourceGroups', FOUNDATION)
	const groups = [{ address: 'installation', resource: applications }, { address: 'platform', resource: platform }]
	const assigned = (name: string, role: string, condition: string, scope: string): string[] => [
		equal(`azurerm_role_assignment.${name}.scope`, scope),
		equal(
			`azurerm_role_assignment.${name}.role_definition_id`,
			`/subscriptions/${SUBSCRIPTION}/providers/Microsoft.Authorization/roleDefinitions/${role}`,
		),
		equal(`azurerm_role_assignment.${name}.principal_id`, PRINCIPAL_ID),
		equal(`azurerm_role_assignment.${name}.principal_type`, 'ServicePrincipal'),
		document(`azurerm_role_assignment.${name}.condition`, condition),
		equal(`azurerm_role_assignment.${name}.condition_version`, '2.0'),
	]
	const mock = (type: string, defaults: Readonly<Record<string, string>>, kind: 'mock_resource' | 'mock_data' = 'mock_resource'): string =>
		`  ${kind} ${hcl(type)} {\n    defaults = {\n${
			Object.entries(defaults).map(([key, value]) => `      ${key} = ${hcl(value)}\n`).join('')
		}    }\n  }\n`
	return [
		`mock_provider "azurerm" {\n${
			[
				mock('azurerm_resource_group', { id: GROUP_ID }),
				mock('azurerm_container_registry', { id: REGISTRY_ID }),
				mock('azurerm_user_assigned_identity', { id: IDENTITY_ID, client_id: CLIENT_ID, principal_id: PRINCIPAL_ID }),
				mock('azurerm_role_definition', { role_definition_resource_id: ROLE_ID }),
				mock('azurerm_virtual_network', { id: NETWORK_ID }),
				mock('azurerm_private_dns_zone', { id: ZONE_ID }),
				mock('azurerm_postgresql_flexible_server', { id: SERVER_ID }),
				mock('azurerm_storage_account', { id: STORAGE_ID }),
				mock('azurerm_storage_container', { id: CONTAINER_ID }),
				mock('azurerm_key_vault', { id: VAULT_ID }),
				mock('azurerm_client_config', { tenant_id: TENANT }, 'mock_data'),
				mock('azurerm_subnet', { id: SUBNET_ID }),
				mock('azurerm_container_app_environment', { id: ENVIRONMENT_ID }),
				mock('azurerm_log_analytics_workspace', { id: WORKSPACE_ID }),
			].join('')
		}}\n`,
		// A mock's defaults hold for every resource group; the platform's gets its own id.
		`override_resource {\n  target = azurerm_resource_group.platform\n  values = {\n    id = ${hcl(PLATFORM_GROUP_ID)}\n  }\n}\n`,
		`override_resource {\n  target = azurerm_subnet.database\n  values = {\n    id = ${hcl(DATABASE_SUBNET_ID)}\n  }\n}\n`,
		`override_resource {\n  target = azurerm_virtual_network.installation\n  values = {\n    id = ${hcl(NAMESPACE_NETWORK_ID)}\n  }\n}\n`,
		`override_resource {\n  target = azurerm_private_dns_zone.namespace_databases\n  values = {\n    id = ${hcl(NAMESPACE_ZONE_ID)}\n  }\n}\n`,
		`override_resource {\n  target = azurerm_storage_account.files\n  values = {\n    id = ${hcl(FILES_ID)}\n  }\n}\n`,
		...(['iam', 'operations', 'proxy', 'setup'] as const).map((identity) =>
			`override_resource {\n  target = azurerm_user_assigned_identity.${identity}\n  values = {\n    principal_id = ${
				hcl(PRINCIPALS[identity])
			}\n  }\n}\n`
		),
		`variables {\n  subscription_id = ${hcl(SUBSCRIPTION)}\n  resource_group  = ${hcl(GROUP)}\n  location        = ${
			hcl(LOCATION)
		}\n  registry        = ${hcl(REGISTRY)}\n  database_admin_password = ${hcl('Aa1'.repeat(12))}\n}\n`,
		`run "parity" {\n  command = plan\n${
			[
				...groups.flatMap((group) => [
					equal(`azurerm_resource_group.${group.address}.name`, String(field(group.resource, 'name'))),
					equal(`azurerm_resource_group.${group.address}.location`, String(field(group.resource, 'location'))),
				]),
				equal('azurerm_user_assigned_identity.control.resource_group_name', MODEL.platformResourceGroup),
				equal('azurerm_virtual_network.installation.name', String(field(ofType('Microsoft.Network/virtualNetworks')[0], 'name'))),
				document('azurerm_virtual_network.installation.address_space', 'address-space'),
				equal('azurerm_container_registry.registry.name', REGISTRY),
				equal('azurerm_log_analytics_workspace.applications.name', String(field(workspace, 'name'))),
				equal('azurerm_log_analytics_workspace.applications.resource_group_name', GROUP),
				equal('azurerm_log_analytics_workspace.applications.sku', String(field(workspace, 'properties', 'sku', 'name'))),
				equal('azurerm_log_analytics_workspace.applications.retention_in_days', Number(field(workspace, 'properties', 'retentionInDays'))),
				equal(
					'azurerm_log_analytics_workspace.applications.local_authentication_enabled',
					!field(workspace, 'properties', 'features', 'disableLocalAuth'),
				),
				equal('azurerm_container_registry.registry.sku', String(field(registry, 'sku', 'name'))),
				equal('azurerm_container_registry.registry.admin_enabled', Boolean(field(registry, 'properties', 'adminUserEnabled'))),
				equal('azurerm_container_registry.registry.role_assignment_mode', String(field(registry, 'properties', 'roleAssignmentMode'))),
				assertion('!coalesce(azurerm_container_registry.registry.anonymous_pull_enabled, false)', 'the registry admits an anonymous pull'),
				equal(
					'azurerm_user_assigned_identity.control.name',
					String(field(ofType('Microsoft.ManagedIdentity/userAssignedIdentities', PLATFORM)[0], 'name')),
				),
				equal('azurerm_role_definition.control.name', `fabrika Control of ${GROUP} in ${SUBSCRIPTION}`),
				equal('azurerm_role_definition.control.scope', GROUP_ID),
				document('azurerm_role_definition.control.permissions[0].actions', 'actions'),
				assertion(
					'length(azurerm_role_definition.control.permissions[0].data_actions) == 0 && length(azurerm_role_definition.control.permissions[0].not_actions) == 0',
					"Control's role holds a data action or an exclusion the template's does not",
				),
				assertion(`toset(azurerm_role_definition.control.assignable_scopes) == toset([${hcl(GROUP_ID)}])`, "the role's assignable scopes differ"),
				equal('azurerm_role_assignment.control.scope', GROUP_ID),
				equal('azurerm_role_assignment.control.role_definition_id', ROLE_ID),
				equal('azurerm_role_assignment.control.principal_id', PRINCIPAL_ID),
				assertion('azurerm_role_assignment.control.condition == null', "Control's role in the group carries a condition"),
				...assigned('role_assigner', ROLE_ASSIGNER_ROLE, 'role-assigner', REGISTRY_ID),
				...assigned('files_role_assigner', ROLE_ASSIGNER_ROLE, 'files-role-assigner', FILES_ID),
				...assigned('repository_writer', REPOSITORY_WRITER_ROLE, 'repository-writer', REGISTRY_ID),
				...platformAssertions(),
				...databaseAssertions(),
				...namespaceDatabaseAssertions(),
				...storageAssertions(),
				...vaultAssertions(),
				document(`output.${AZURE_COORDINATES_OUTPUT}`, 'coordinates'),
			].join('')
		}}\n`,
		`run "copies_the_backups_to_the_paired_region" {\n  command = plan\n  variables {\n    database_geo_backup = true\n  }\n${
			equal('azurerm_postgresql_flexible_server.platform.geo_redundant_backup_enabled', true)
		}}\n`,
		`run "refuses_a_registry_name" {\n  command = plan\n  variables {\n    registry = "Not-A-Registry"\n  }\n  expect_failures = [var.registry]\n}\n`,
		`run "refuses_a_range_off_its_network_address" {\n  command = plan\n  variables {\n    address_space = "10.80.1.0/16"\n  }\n  expect_failures = [var.address_space]\n}\n`,
		// One group for both, told apart by case alone, is one group to Resource Manager.
		`run "refuses_one_group_for_both" {\n  command = plan\n  variables {\n    platform_resource_group = ${
			hcl(GROUP.toUpperCase())
		}\n  }\n  expect_failures = [azurerm_resource_group.platform]\n}\n`,
		// Inside the applications' default range, under its own longer prefix.
		`run "refuses_overlapping_networks" {\n  command = plan\n  variables {\n    platform_address_space = "10.80.4.0/22"\n  }\n  expect_failures = [azurerm_virtual_network.platform]\n}\n`,
		// Good for a registry, too long for the storage account that takes its name. What else takes it is named, so one
		// variable alone refuses.
		`run "refuses_a_registry_name_no_account_can_have" {\n  command = plan\n  variables {\n    registry = ${
			hcl('r'.repeat(25))
		}\n    files_account = "fabrikafiles"\n    key_vault_prefix = "fabrika"\n  }\n  expect_failures = [var.storage_account]\n}\n`,
		// Good for a registry and an account, too long with what the files' account adds to it.
		`run "refuses_a_registry_name_too_long_for_the_files_account" {\n  command = plan\n  variables {\n    registry = ${
			hcl('r'.repeat(20))
		}\n    key_vault_prefix = "fabrika"\n  }\n  expect_failures = [var.files_account]\n}\n`,
		`run "refuses_one_account_for_both" {\n  command = plan\n  variables {\n    files_account = ${
			hcl(REGISTRY)
		}\n  }\n  expect_failures = [var.files_account]\n}\n`,
		// Good for a registry and an account, too long for the vaults that take its name.
		`run "refuses_a_registry_name_no_vault_can_start_with" {\n  command = plan\n  variables {\n    registry = ${
			hcl('r'.repeat(17))
		}\n  }\n  expect_failures = [var.key_vault_prefix]\n}\n`,
		`run "refuses_one_identity_for_two_services" {\n  command = plan\n  variables {\n    control_identity = "Fabrika-IAM"\n  }\n  expect_failures = [var.control_identity]\n}\n`,
		`run "refuses_a_short_database_password" {\n  command = plan\n  variables {\n    database_admin_password = "Aa1Aa1Aa1"\n  }\n  expect_failures = [var.database_admin_password]\n}\n`,
		// Long enough, with a character a connection URL would have to escape.
		`run "refuses_a_database_password_to_escape" {\n  command = plan\n  variables {\n    database_admin_password = ${
			hcl(`${'Aa1'.repeat(12)}@`)
		}\n  }\n  expect_failures = [var.database_admin_password]\n}\n`,
	].join('\n')
}

const scratch: string[] = []

afterAll(async () => {
	await Promise.all(scratch.map((path) => rm(path, { recursive: true, force: true })))
})

describe.skipIf(TOFU === '')('the OpenTofu installation module', () => {
	test('runs the pinned OpenTofu', async () => {
		const pinned = (await readFile(join(TOFU_DIR, '.opentofu-version'), 'utf8')).trim()
		const version = await run(['version'], TOFU_DIR)
		expect(version.output.split('\n')[0]).toBe(`OpenTofu v${pinned}`)
	})

	test('is formatted', async () => {
		expectSuccess(await run(['fmt', '-check', '-recursive', '-diff'], TOFU_DIR))
	})

	test('plans, against a mock provider, the rights and settings the template renders', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'fabrika-tofu-azure-'))
		scratch.push(dir)
		await cp(MODULE, dir, { recursive: true, filter: (source) => relative(MODULE, source).split(sep)[0] !== '.terraform' })
		await mkdir(join(dir, 'expected'))
		await mkdir(join(dir, 'tests'))
		for (const [name, value] of Object.entries(expectedDocuments())) {
			if (value === undefined) throw new Error(`tofu.live.test.ts: the template holds no ${name}`)
			await writeFile(join(dir, 'expected', `${name}.json`), JSON.stringify(value))
		}
		await writeFile(join(dir, 'tests', 'parity.tftest.hcl'), parityTest())
		const locked = await Bun.file(join(MODULE, '.terraform.lock.hcl')).exists()
		expectSuccess(await run(['init', '-backend=false', '-input=false', ...(locked ? ['-lockfile=readonly'] : [])], dir))
		expectSuccess(await run(['validate'], dir))
		const tested = await run(['test'], dir)
		expectSuccess(tested)
		expect(tested.output).toContain('13 passed, 0 failed')
	}, 600_000)
})
