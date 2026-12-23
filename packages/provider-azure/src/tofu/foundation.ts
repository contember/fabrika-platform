// What the OpenTofu module of the installation (`tofu/installation/`) takes from the Resource Manager template's
// renderer (`installation/template.ts`), written as one file the module reads (`generated/foundation.json`): Control's
// custom role, the roles it and the platform's other services are assigned and their conditions, the registry's
// settings, and those of the platform's network, managed environment, logs, database, storage and key vaults. Each value is read
// out of the two groups' templates rendered for a witness model, never restated, so the module holds what the template
// holds or the check below fails. `bun run --filter @fabrika/provider-azure tofu:foundation` rewrites the file;
// `--check` and `foundation.test.ts` fail while it is stale. Never edit the file by hand.

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { REPOSITORY_READER_ROLE } from '../azure/placement'
import { NAMESPACE_DATABASE_SUBNET } from '../azure/postgres'
import { AZURE_COORDINATES_VERSION } from '../installation/coordinates'
import type { AzureGroupTemplate } from '../installation/group-template'
import { type AzureInstallationModel, azureInstallationModel } from '../installation/model'
import { DATABASE_PASSWORD_PARAMETER, PLATFORM_DATABASE_SUBNET } from '../installation/platform-database'
import {
	BLOB_CONTRIBUTOR_ROLE,
	PLATFORM_IDENTITIES,
	platformIdentities,
	type PlatformIdentity,
	platformPrincipalId,
	platformPrincipalName,
} from '../installation/platform-storage'
import { azurePlatformGroupTemplate, PLATFORM_ENVIRONMENT_SUBNET } from '../installation/platform-template'
import { VAULT_READER_ROLE } from '../installation/platform-vaults'
import { azureApplicationsGroupTemplate, PLATFORM_PRINCIPALS_PLACEHOLDER, REPOSITORY_WRITER_ROLE, ROLE_ASSIGNER_ROLE } from '../installation/template'

export const FOUNDATION_FILE = resolve(import.meta.dir, '../../tofu/installation/generated/foundation.json')

/** A subnet of the platform's network. */
interface SubnetFacts {
	readonly name: string
	readonly delegation_name: string
	readonly delegation: string
	readonly default_outbound_access: boolean
	readonly service_endpoints: readonly string[]
}

/** A Log Analytics workspace. */
interface WorkspaceFacts {
	readonly sku: string
	readonly retention_days: number
	readonly local_authentication: boolean
}

/** What the module reads. Names are the module's (snake case), values the template's. */
export interface AzureFoundationFacts {
	readonly control_role: {
		readonly description: string
		readonly actions: readonly string[]
	}
	/** Its condition names the platform services' principals by `PLATFORM_PRINCIPALS`, which the module replaces. */
	readonly role_assigner: { readonly role_id: string; readonly condition: string; readonly condition_version: string }
	readonly repository_writer: { readonly role_id: string; readonly condition: string; readonly condition_version: string }
	/** The role Control may assign under the assigner's condition: the reader of an environment's own repository. */
	readonly repository_reader_role_id: string
	readonly registry: {
		readonly sku: string
		readonly admin_enabled: boolean
		readonly anonymous_pull_enabled: boolean
		readonly role_assignment_mode: string
	}
	/** Where every namespace's logs go (`installation/template.ts`). */
	readonly applications_workspace: WorkspaceFacts & { readonly name: string }
	/** The platform's network, managed environment and logs (`installation/platform-template.ts`), all of one name. */
	readonly platform: {
		readonly name: string
		readonly environment_subnet: SubnetFacts
		readonly workload_profile: { readonly name: string; readonly type: string }
		readonly logs_destination: string
		readonly workspace: WorkspaceFacts
		readonly log_categories: readonly string[]
	}
	/** The subnet and the zone of the namespaces' database servers, which Control makes. */
	readonly namespace_databases: { readonly subnet: SubnetFacts; readonly zone: string }
	/** The platform's PostgreSQL server (`installation/platform-database.ts`); its name and its backups' second region are choices, not facts. */
	readonly database: {
		readonly subnet: SubnetFacts
		readonly zone: string
		readonly admin: string
		readonly version: string
		/** The size as the module's provider names it: the tier's prefix and the size. */
		readonly sku: string
		readonly storage_mb: number
		readonly auto_grow: boolean
		readonly backup_days: number
		readonly password_min_length: number
		readonly password_max_length: number
		readonly lock: { readonly name: string; readonly level: string; readonly notes: string }
	}
	/** The names of the platform services' identities; Control's is a choice, not a fact. */
	readonly identities: { readonly iam: string; readonly operations: string; readonly proxy: string; readonly setup: string }
	/** The right of each platform identity, Control's among them, to read the platform's images. */
	readonly platform_reader: { readonly role_id: string; readonly condition: string; readonly condition_version: string }
	/** The platform's storage account (`installation/platform-storage.ts`); its name is a choice, not a fact. */
	readonly storage: {
		readonly kind: string
		readonly tier: string
		readonly replication: string
		readonly access_tier: string
		readonly shared_access_key: boolean
		readonly public_blobs: boolean
		readonly cross_tenant_replication: boolean
		readonly local_users: boolean
		readonly min_tls_version: string
		readonly https_only: boolean
		readonly public_network_access: string
		readonly blob_retention_days: number
		readonly container_retention_days: number
		readonly role_id: string
		/** Each container with the service whose identity holds the role on it. */
		readonly containers: Readonly<Record<string, PlatformIdentity>>
	}
	/**
	 * Control's right on the account of the applications' files, whose settings are `storage`'s: its condition is the
	 * registry's with the role on a container in the reader's place.
	 */
	readonly files_role_assigner: AzureFoundationFacts['role_assigner']
	/** The platform's key vaults (`installation/platform-vaults.ts`); what their names start with is a choice, not a fact. */
	readonly vaults: {
		readonly sku: string
		readonly soft_delete_days: number
		readonly purge_protection: boolean
		readonly public_network_access: boolean
		readonly role_id: string
		/** What follows the prefix in the name of each identity's own vault. */
		readonly suffixes: Readonly<Record<string, string>>
	}
	/** The version of the `fabrika_coordinates` envelope the module answers (`installation/coordinates.ts`). */
	readonly coordinates_version: number
}

type Resource = Readonly<Record<string, unknown>>

const record = (value: unknown, what: string): Resource => {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`tofu: the template's ${what} is not an object`)
	return Object.fromEntries(Object.entries(value))
}
const text = (value: unknown, what: string): string => {
	if (typeof value !== 'string') throw new Error(`tofu: the template's ${what} is not text`)
	return value
}
const flag = (value: unknown, what: string): boolean => {
	if (typeof value !== 'boolean') throw new Error(`tofu: the template's ${what} is not a boolean`)
	return value
}
const count = (value: unknown, what: string): number => {
	if (typeof value !== 'number') throw new Error(`tofu: the template's ${what} is not a number`)
	return value
}
const list = (value: unknown, what: string): readonly unknown[] => {
	if (!Array.isArray(value)) throw new Error(`tofu: the template's ${what} is not a list`)
	return value
}
const texts = (value: unknown, what: string): readonly string[] => list(value, what).map((entry, index) => text(entry, `${what}[${index}]`))
/** The one entry of a list that has exactly one, as an object: a second would be a setting the module does not apply. */
const only = (value: unknown, what: string): Resource => {
	const entries = list(value, what)
	if (entries.length !== 1) throw new Error(`tofu: the template's ${what} holds other than one entry`)
	return record(entries[0], what)
}

/** The one resource of `type` in a group's template. */
const platformResource = (template: AzureGroupTemplate, type: string): Resource =>
	only(template.resources.filter((entry) => entry['type'] === type), type)

/** The subnet `name` of the platform's network, which holds the two the module makes and no other. */
function subnetFacts(template: AzureGroupTemplate, name: string): SubnetFacts {
	const subnets = list(record(platformResource(template, 'Microsoft.Network/virtualNetworks')['properties'], 'network')['subnets'], 'platform subnets')
		.map((entry) => record(entry, 'subnet'))
	if (subnets.length !== 2) throw new Error("tofu: the platform's network holds other than two subnets")
	return settingsOf(only(subnets.filter((entry) => entry['name'] === name), `subnet ${name}`), name)
}

/** A subnet's settings but its prefix, which each module computes from its own network's range. */
function settingsOf(subnet: Resource, name: string): SubnetFacts {
	const properties = record(subnet['properties'], `subnet ${name}`)
	const delegation = only(properties['delegations'], 'subnet delegations')
	return {
		name,
		delegation_name: text(delegation['name'], 'delegation name'),
		delegation: text(record(delegation['properties'], 'subnet delegation')['serviceName'], 'delegated service'),
		default_outbound_access: flag(properties['defaultOutboundAccess'], 'outbound access'),
		service_endpoints: list(properties['serviceEndpoints'] ?? [], 'service endpoints').map((entry) =>
			text(record(entry, 'service endpoint')['service'], 'service endpoint')
		),
	}
}

/** The prefix of a compute tier in the module's provider's name of a size. */
const DATABASE_TIERS: Readonly<Record<string, string>> = { Burstable: 'B', GeneralPurpose: 'GP', MemoryOptimized: 'MO' }

/** A setting the template writes as `Enabled` or `Disabled`. */
const enabled = (value: unknown, what: string): boolean => {
	if (value !== 'Enabled' && value !== 'Disabled') throw new Error(`tofu: the template's ${what} is neither Enabled nor Disabled`)
	return value === 'Enabled'
}

/** The database's settings, read out of the platform's group's template. */
function databaseFacts(template: AzureGroupTemplate): AzureFoundationFacts['database'] {
	const server = platformResource(template, 'Microsoft.DBforPostgreSQL/flexibleServers')
	const properties = record(server['properties'], 'database server')
	const sku = record(server['sku'], 'database size')
	const tier = DATABASE_TIERS[text(sku['tier'], 'database tier')]
	if (tier === undefined) throw new Error("tofu: the database's tier is not one the module's provider names")
	const storage = record(properties['storage'], 'database storage')
	const backup = record(properties['backup'], 'database backup')
	const auth = record(properties['authConfig'], 'database sign-in')
	// The module writes neither: a template that turns one on is one it no longer follows.
	if (record(properties['highAvailability'], 'database availability')['mode'] !== 'Disabled') throw new Error('tofu: the database has a standby')
	if (!enabled(auth['passwordAuth'], 'password sign-in') || enabled(auth['activeDirectoryAuth'], 'directory sign-in')) {
		throw new Error('tofu: the database takes another sign-in than a password')
	}
	const password = template.parameters[DATABASE_PASSWORD_PARAMETER]
	const lock = platformResource(template, 'Microsoft.Authorization/locks')
	const locked = record(lock['properties'], 'database lock')
	// The module puts the one lock on the server.
	if (lock['scope'] !== `Microsoft.DBforPostgreSQL/flexibleServers/${text(server['name'], 'database server name')}`) {
		throw new Error("tofu: the platform's lock is not the database server's")
	}
	return {
		subnet: subnetFacts(template, PLATFORM_DATABASE_SUBNET),
		zone: text(platformResource(template, 'Microsoft.Network/privateDnsZones')['name'], 'zone name'),
		admin: text(properties['administratorLogin'], 'database administrator'),
		version: text(properties['version'], 'database version'),
		sku: `${tier}_${text(sku['name'], 'database size')}`,
		storage_mb: count(storage['storageSizeGB'], 'database storage') * 1024,
		auto_grow: enabled(storage['autoGrow'], 'storage growth'),
		backup_days: count(backup['backupRetentionDays'], 'backup days'),
		password_min_length: count(password?.minLength, 'password length'),
		password_max_length: count(password?.maxLength, 'password length'),
		lock: {
			name: text(lock['name'], 'lock name'),
			level: text(locked['level'], 'lock level'),
			notes: text(locked['notes'], 'lock notes'),
		},
	}
}

/** The role assignments of the platform's group whose scope is a resource of `provider`: each is a container's or a vault's. */
function assignmentsUnder(template: AzureGroupTemplate, provider: 'Microsoft.Storage/' | 'Microsoft.KeyVault/'): readonly Resource[] {
	const every = template.resources.filter((entry) => entry['type'] === 'Microsoft.Authorization/roleAssignments')
	const under = (prefix: string): readonly Resource[] => every.filter((entry) => text(entry['scope'], 'role scope').startsWith(prefix))
	if (under('Microsoft.Storage/').length + under('Microsoft.KeyVault/').length !== every.length) {
		throw new Error('tofu: the platform assigns a role on something the module does not')
	}
	return under(provider)
}

/** The key vaults' one set of settings and each one's reader, read out of the platform's group's template. */
function vaultFacts(template: AzureGroupTemplate, model: AzureInstallationModel): AzureFoundationFacts['vaults'] {
	const vaults = template.resources.filter((entry) => entry['type'] === 'Microsoft.KeyVault/vaults')
	const assignments = assignmentsUnder(template, 'Microsoft.KeyVault/')
	if (vaults.length !== PLATFORM_IDENTITIES.length || assignments.length !== vaults.length) {
		throw new Error('tofu: the platform holds other than one vault, with one reader, for each identity')
	}
	const [first] = vaults
	if (first === undefined || new Set(vaults.map((entry) => JSON.stringify(entry['properties']))).size !== 1) {
		throw new Error("tofu: the platform's vaults differ in their settings")
	}
	const properties = record(first['properties'], 'vault')
	// The module writes none of these: a template that changes one is one it no longer follows.
	if (!flag(properties['enableRbacAuthorization'], 'vault roles') || !flag(properties['enableSoftDelete'], 'vault soft delete')) {
		throw new Error('tofu: a vault is opened by access policies or keeps nothing deleted')
	}
	for (const name of ['enabledForDeployment', 'enabledForDiskEncryption', 'enabledForTemplateDeployment']) {
		if (flag(properties[name], name)) throw new Error(`tofu: a vault is ${name}`)
	}
	const names = platformIdentities(model)
	const suffixes = Object.fromEntries(PLATFORM_IDENTITIES.map((identity) => {
		const held = only(
			assignments.filter((entry) => record(entry['properties'], 'vault role')['principalId'] === `[${platformPrincipalId(names[identity])}]`),
			`role of ${identity} on a vault`,
		)
		if (!text(record(held['properties'], 'vault role')['roleDefinitionId'], 'vault role').includes(`'${VAULT_READER_ROLE}'`)) {
			throw new Error('tofu: a vault has another role')
		}
		const name = text(held['scope'], 'vault scope').slice('Microsoft.KeyVault/vaults/'.length)
		if (!vaults.some((entry) => entry['name'] === name) || !name.startsWith(`${model.keyVaultPrefix}-`)) {
			throw new Error(`tofu: the role of ${identity} is on no vault of the platform's`)
		}
		return [identity, name.slice(model.keyVaultPrefix.length + 1)] as const
	}))
	return {
		sku: text(record(properties['sku'], 'vault sku')['name'], 'vault sku'),
		soft_delete_days: count(properties['softDeleteRetentionInDays'], 'vault soft delete'),
		purge_protection: flag(properties['enablePurgeProtection'], 'purge protection'),
		public_network_access: enabled(properties['publicNetworkAccess'], 'vault network access'),
		role_id: VAULT_READER_ROLE,
		suffixes,
	}
}

/** The storage account's settings and who reaches each container, read out of the platform's group's template. */
function storageFacts(template: AzureGroupTemplate, model: AzureInstallationModel): AzureFoundationFacts['storage'] {
	const account = platformResource(template, 'Microsoft.Storage/storageAccounts')
	const properties = record(account['properties'], 'storage account')
	const [tier, replication, ...rest] = text(record(account['sku'], 'storage sku')['name'], 'storage sku').split('_')
	if (tier === undefined || replication === undefined || rest.length > 0) {
		throw new Error("tofu: the storage account's sku is not a tier and a replication")
	}
	const service = record(platformResource(template, 'Microsoft.Storage/storageAccounts/blobServices')['properties'], 'blob service')
	const kept = (name: string): number => {
		const policy = record(service[name], name)
		if (!flag(policy['enabled'], name)) throw new Error(`tofu: the storage account's ${name} is off`)
		return count(policy['days'], name)
	}
	const names = platformIdentities(model)
	const assignments = assignmentsUnder(template, 'Microsoft.Storage/')
	const containers = template.resources.filter((entry) => entry['type'] === 'Microsoft.Storage/storageAccounts/blobServices/containers')
	if (assignments.length !== containers.length) throw new Error('tofu: the platform assigns other than one role for each container')
	const roles = new Set<string>()
	const holder = (container: string): PlatformIdentity => {
		const scope = `Microsoft.Storage/storageAccounts/${model.storageAccount}/blobServices/default/containers/${container}`
		const assignment = record(only(assignments.filter((entry) => entry['scope'] === scope), `role on ${container}`)['properties'], 'container role')
		roles.add(text(assignment['roleDefinitionId'], 'container role'))
		const found = PLATFORM_IDENTITIES.filter((identity) => assignment['principalId'] === `[${platformPrincipalId(names[identity])}]`)
		const [identity] = found
		if (identity === undefined || found.length !== 1) throw new Error(`tofu: the role on ${container} is no platform service's`)
		return identity
	}
	const holders = Object.fromEntries(containers.map((entry) => {
		if (record(entry['properties'], 'container')['publicAccess'] !== 'None') throw new Error('tofu: a container is public')
		const name = text(entry['name'], 'container name').split('/').at(-1) ?? ''
		return [name, holder(name)] as const
	}))
	if (roles.size !== 1 || ![...roles][0]?.includes(`'${BLOB_CONTRIBUTOR_ROLE}'`)) throw new Error('tofu: a container has another role')
	return {
		kind: text(account['kind'], 'storage kind'),
		tier,
		replication,
		access_tier: text(properties['accessTier'], 'access tier'),
		shared_access_key: flag(properties['allowSharedKeyAccess'], 'shared key access'),
		public_blobs: flag(properties['allowBlobPublicAccess'], 'public blobs'),
		cross_tenant_replication: flag(properties['allowCrossTenantReplication'], 'cross-tenant replication'),
		local_users: flag(properties['isLocalUserEnabled'], 'local users'),
		min_tls_version: text(properties['minimumTlsVersion'], 'TLS version'),
		https_only: flag(properties['supportsHttpsTrafficOnly'], 'HTTPS alone'),
		public_network_access: text(properties['publicNetworkAccess'], 'network access'),
		blob_retention_days: kept('deleteRetentionPolicy'),
		container_retention_days: kept('containerDeleteRetentionPolicy'),
		role_id: BLOB_CONTRIBUTOR_ROLE,
		containers: holders,
	}
}

/** Refuses an account of the applications' files with other settings than the platform's: the module gives both the same. */
function checkFilesAccount(applications: AzureGroupTemplate, platform: AzureGroupTemplate, model: AzureInstallationModel): void {
	for (const type of ['Microsoft.Storage/storageAccounts', 'Microsoft.Storage/storageAccounts/blobServices']) {
		const settings = (template: AzureGroupTemplate, account: string): string => {
			const { name, dependsOn: _, ...rest } = platformResource(template, type)
			if (text(name, `${type} name`).split('/')[0] !== account) throw new Error(`tofu: ${type} is not of the account the model names`)
			return JSON.stringify(rest)
		}
		if (settings(applications, model.filesAccount) !== settings(platform, model.storageAccount)) {
			throw new Error("tofu: the account of the applications' files has other settings than the platform's")
		}
	}
	if (applications.resources.some((entry) => entry['type'] === 'Microsoft.Storage/storageAccounts/blobServices/containers')) {
		throw new Error("tofu: the template makes a container in the account of the applications' files")
	}
}

/** A Log Analytics workspace's settings. */
const workspaceFacts = (properties: Resource): WorkspaceFacts => ({
	sku: text(record(properties['sku'], 'workspace sku')['name'], 'workspace sku'),
	retention_days: count(properties['retentionInDays'], 'log retention'),
	local_authentication: !flag(record(properties['features'], 'workspace features')['disableLocalAuth'], 'local authentication'),
})

/** The workspace of the applications' logs, in the applications' group. */
function applicationsWorkspaceFacts(template: AzureGroupTemplate): AzureFoundationFacts['applications_workspace'] {
	const workspace = platformResource(template, 'Microsoft.OperationalInsights/workspaces')
	return { name: text(workspace['name'], 'workspace name'), ...workspaceFacts(record(workspace['properties'], 'workspace')) }
}

/** The platform's network, environment and logs, read out of the platform's group's template. */
function platformFacts(template: AzureGroupTemplate): AzureFoundationFacts['platform'] {
	const one = (type: string): { readonly name: string; readonly properties: Resource } => {
		const resource = platformResource(template, type)
		return { name: text(resource['name'], `${type} name`), properties: record(resource['properties'], type) }
	}
	const network = one('Microsoft.Network/virtualNetworks')
	const environment = one('Microsoft.App/managedEnvironments')
	const workspace = one('Microsoft.OperationalInsights/workspaces')
	const setting = one('Microsoft.Insights/diagnosticSettings')
	const names = new Set([network, environment, workspace, setting].map((resource) => resource.name))
	if (names.size !== 1) throw new Error("tofu: the platform's resources have more than one name")
	const profile = only(environment.properties['workloadProfiles'], 'workload profiles')
	return {
		name: network.name,
		environment_subnet: subnetFacts(template, PLATFORM_ENVIRONMENT_SUBNET),
		workload_profile: { name: text(profile['name'], 'profile name'), type: text(profile['workloadProfileType'], 'profile type') },
		logs_destination: text(record(environment.properties['appLogsConfiguration'], 'logs configuration')['destination'], 'logs destination'),
		workspace: workspaceFacts(workspace.properties),
		log_categories: list(setting.properties['logs'], 'logs').map((entry) => text(record(entry, 'log')['category'], 'log category')),
	}
}

/**
 * The assigner's condition with its placeholder, out of the template's expression. The module puts every platform
 * service's principal in the placeholder's place, so an expression that puts anything else there is refused.
 */
function assignerCondition(expression: string): string {
	const every = PLATFORM_IDENTITIES.map((service) => `parameters('${platformPrincipalName(service)}')`).join(', ')
	const start = "[replace('"
	const end = `', '${PLATFORM_PRINCIPALS_PLACEHOLDER}', join(createArray(${every}), ', '))]`
	if (!expression.startsWith(start) || !expression.endsWith(end)) {
		throw new Error("tofu: the assigner's condition does not name every platform service as the module does")
	}
	return expression.slice(start.length, -end.length).replaceAll("''", "'")
}

/** The facts, read out of the template rendered for a witness model: none of them depends on the model's values. */
export function azureFoundationFacts(): AzureFoundationFacts {
	const witness = azureInstallationModel({ location: 'westeurope', resourceGroup: 'fabrika-witness', registry: 'fabrikawitness' })
	const template = azureApplicationsGroupTemplate(witness)
	const { iam, operations, proxy, setup } = platformIdentities(witness)
	const ofType = (type: string): readonly Resource[] => template.resources.filter((resource) => resource['type'] === type)
	const [definition] = ofType('Microsoft.Authorization/roleDefinitions')
	const [registry] = ofType('Microsoft.ContainerRegistry/registries')
	if (definition === undefined || registry === undefined) throw new Error('tofu: the template holds no role definition or registry')
	const role = record(definition['properties'], 'role definition')
	const [permissions] = Array.isArray(role['permissions']) ? role['permissions'] : []
	const registryProperties = record(registry['properties'], 'registry')
	const registryScope = `Microsoft.ContainerRegistry/registries/${witness.registry}`
	/** The conditioned assignments of the built-in role `roleId` on `scope`, one for each of `services`, all under one condition. */
	const assignment = (
		roleId: string,
		services: readonly PlatformIdentity[],
		scope = registryScope,
	): { readonly role_id: string; readonly condition: string; readonly condition_version: string } => {
		const found = ofType('Microsoft.Authorization/roleAssignments')
			.filter((resource) => resource['scope'] === scope)
			.map((resource) => record(resource['properties'], 'role assignment'))
			.filter((properties) => typeof properties['roleDefinitionId'] === 'string' && properties['roleDefinitionId'].includes(`'${roleId}'`))
		const principals = new Set(found.map((properties) => properties['principalId']))
		const [properties] = found
		if (
			properties === undefined || found.length !== services.length || new Set(found.map((entry) => entry['condition'])).size !== 1
			|| !services.every((service) => principals.has(`[parameters('${platformPrincipalName(service)}')]`))
		) {
			throw new Error(`tofu: the template assigns ${roleId} otherwise than the module`)
		}
		return {
			role_id: roleId,
			condition: text(properties['condition'], 'condition'),
			condition_version: text(properties['conditionVersion'], 'condition version'),
		}
	}
	const assigner = assignment(ROLE_ASSIGNER_ROLE, ['control'])
	const filesAssigner = assignment(ROLE_ASSIGNER_ROLE, ['control'], `Microsoft.Storage/storageAccounts/${witness.filesAccount}`)
	checkFilesAccount(template, azurePlatformGroupTemplate(witness), witness)
	return {
		control_role: {
			description: text(role['description'], 'role description'),
			actions: texts(record(permissions, 'permissions')['actions'], 'actions'),
		},
		role_assigner: { ...assigner, condition: assignerCondition(assigner.condition) },
		repository_writer: assignment(REPOSITORY_WRITER_ROLE, ['control']),
		repository_reader_role_id: REPOSITORY_READER_ROLE,
		registry: {
			sku: text(record(registry['sku'], 'registry sku')['name'], 'registry sku'),
			admin_enabled: flag(registryProperties['adminUserEnabled'], 'admin user'),
			anonymous_pull_enabled: flag(registryProperties['anonymousPullEnabled'], 'anonymous pull'),
			role_assignment_mode: text(registryProperties['roleAssignmentMode'], 'role assignment mode'),
		},
		applications_workspace: applicationsWorkspaceFacts(azureApplicationsGroupTemplate(witness)),
		platform: platformFacts(azurePlatformGroupTemplate(witness)),
		namespace_databases: {
			subnet: settingsOf(platformResource(template, 'Microsoft.Network/virtualNetworks/subnets'), NAMESPACE_DATABASE_SUBNET),
			zone: text(platformResource(template, 'Microsoft.Network/privateDnsZones')['name'], "the namespaces' zone name"),
		},
		database: databaseFacts(azurePlatformGroupTemplate(witness)),
		identities: { iam, operations, proxy, setup },
		platform_reader: assignment(REPOSITORY_READER_ROLE, PLATFORM_IDENTITIES),
		storage: storageFacts(azurePlatformGroupTemplate(witness), witness),
		files_role_assigner: { ...filesAssigner, condition: assignerCondition(filesAssigner.condition) },
		vaults: vaultFacts(azurePlatformGroupTemplate(witness), witness),
		coordinates_version: AZURE_COORDINATES_VERSION,
	}
}

/** The file as written: tabs, as the repository's formatter writes JSON, and a final newline. */
export function foundationFileContent(): string {
	return `${JSON.stringify(azureFoundationFacts(), null, '\t')}\n`
}

/** Whether the committed file differs from what the renderer makes now. */
export async function isFoundationFileStale(): Promise<boolean> {
	const current = await readFile(FOUNDATION_FILE, 'utf8').catch(() => null)
	return current !== foundationFileContent()
}

if (import.meta.main) {
	if (process.argv.includes('--check')) {
		if (await isFoundationFileStale()) {
			console.error('tofu: generated/foundation.json is stale (run bun run --filter @fabrika/provider-azure tofu:foundation)')
			process.exit(1)
		}
		console.info('tofu: generated/foundation.json is current')
	} else {
		await mkdir(dirname(FOUNDATION_FILE), { recursive: true })
		await writeFile(FOUNDATION_FILE, foundationFileContent())
		console.info('tofu: wrote generated/foundation.json')
	}
}
