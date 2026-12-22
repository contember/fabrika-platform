// What the OpenTofu module of the installation (`tofu/installation/`) takes from the Resource Manager template's
// renderer (`installation/template.ts`), written as one file the module reads (`generated/foundation.json`): Control's
// custom role, the three roles it is assigned and their conditions, the registry's settings, and those of the platform's
// network, managed environment, logs and database. Each value is read out of the two groups' templates rendered for a witness
// model, never restated, so the module holds what the template holds or the check below fails. `bun run --filter @fabrika/provider-azure tofu:foundation` rewrites the file; `--check` and
// `foundation.test.ts` fail while it is stale. Never edit the file by hand.

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { REPOSITORY_READER_ROLE } from '../azure/placement'
import { AZURE_COORDINATES_VERSION } from '../installation/coordinates'
import type { AzureGroupTemplate } from '../installation/group-template'
import { azureInstallationModel } from '../installation/model'
import { DATABASE_PASSWORD_PARAMETER, PLATFORM_DATABASE_SUBNET } from '../installation/platform-database'
import { azurePlatformGroupTemplate, PLATFORM_ENVIRONMENT_SUBNET } from '../installation/platform-template'
import { azureApplicationsGroupTemplate, REPOSITORY_WRITER_ROLE, ROLE_ASSIGNER_ROLE } from '../installation/template'

export const FOUNDATION_FILE = resolve(import.meta.dir, '../../tofu/installation/generated/foundation.json')

/** A subnet of the platform's network. */
interface SubnetFacts {
	readonly name: string
	readonly delegation_name: string
	readonly delegation: string
	readonly default_outbound_access: boolean
	readonly service_endpoints: readonly string[]
}

/** What the module reads. Names are the module's (snake case), values the template's. */
export interface AzureFoundationFacts {
	readonly control_role: {
		readonly description: string
		readonly actions: readonly string[]
	}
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
	/** The platform's network, managed environment and logs (`installation/platform-template.ts`), all of one name. */
	readonly platform: {
		readonly name: string
		readonly environment_subnet: SubnetFacts
		readonly workload_profile: { readonly name: string; readonly type: string }
		readonly logs_destination: string
		readonly workspace: { readonly sku: string; readonly retention_days: number; readonly local_authentication: boolean }
		readonly log_categories: readonly string[]
	}
	/** The platform's PostgreSQL server (`installation/platform-database.ts`); its name is a choice, not a fact. */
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
		readonly geo_redundant_backup: boolean
		readonly password_min_length: number
		readonly password_max_length: number
		readonly lock: { readonly name: string; readonly level: string; readonly notes: string }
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

/** The one resource of `type` in the platform's group. */
const platformResource = (template: AzureGroupTemplate, type: string): Resource =>
	only(template.resources.filter((entry) => entry['type'] === type), type)

/** The subnet `name` of the platform's network, which holds the two the module makes and no other. */
function subnetFacts(template: AzureGroupTemplate, name: string): SubnetFacts {
	const subnets = list(record(platformResource(template, 'Microsoft.Network/virtualNetworks')['properties'], 'network')['subnets'], 'platform subnets')
		.map((entry) => record(entry, 'subnet'))
	if (subnets.length !== 2) throw new Error("tofu: the platform's network holds other than two subnets")
	const properties = record(only(subnets.filter((entry) => entry['name'] === name), `subnet ${name}`)['properties'], `subnet ${name}`)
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
		geo_redundant_backup: enabled(backup['geoRedundantBackup'], 'geo-redundant backup'),
		password_min_length: count(password?.minLength, 'password length'),
		password_max_length: count(password?.maxLength, 'password length'),
		lock: {
			name: text(lock['name'], 'lock name'),
			level: text(locked['level'], 'lock level'),
			notes: text(locked['notes'], 'lock notes'),
		},
	}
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
		workspace: {
			sku: text(record(workspace.properties['sku'], 'workspace sku')['name'], 'workspace sku'),
			retention_days: count(workspace.properties['retentionInDays'], 'log retention'),
			local_authentication: !flag(record(workspace.properties['features'], 'workspace features')['disableLocalAuth'], 'local authentication'),
		},
		log_categories: list(setting.properties['logs'], 'logs').map((entry) => text(record(entry, 'log')['category'], 'log category')),
	}
}

/** The facts, read out of the template rendered for a witness model: none of them depends on the model's values. */
export function azureFoundationFacts(): AzureFoundationFacts {
	const witness = azureInstallationModel({ location: 'westeurope', resourceGroup: 'fabrika-witness', registry: 'fabrikawitness' })
	const template = azureApplicationsGroupTemplate(witness)
	const ofType = (type: string): readonly Resource[] => template.resources.filter((resource) => resource['type'] === type)
	const [definition] = ofType('Microsoft.Authorization/roleDefinitions')
	const [registry] = ofType('Microsoft.ContainerRegistry/registries')
	if (definition === undefined || registry === undefined) throw new Error('tofu: the template holds no role definition or registry')
	const role = record(definition['properties'], 'role definition')
	const [permissions] = Array.isArray(role['permissions']) ? role['permissions'] : []
	const registryProperties = record(registry['properties'], 'registry')
	/** The conditioned assignment of the built-in role `roleId`, found by the id its definition names. */
	const assignment = (roleId: string): { readonly role_id: string; readonly condition: string; readonly condition_version: string } => {
		const found = ofType('Microsoft.Authorization/roleAssignments')
			.map((resource) => record(resource['properties'], 'role assignment'))
			.filter((properties) => typeof properties['roleDefinitionId'] === 'string' && properties['roleDefinitionId'].includes(`'${roleId}'`))
		const [properties] = found
		if (found.length !== 1 || properties === undefined) throw new Error(`tofu: the template assigns ${roleId} other than once`)
		return {
			role_id: roleId,
			condition: text(properties['condition'], 'condition'),
			condition_version: text(properties['conditionVersion'], 'condition version'),
		}
	}
	return {
		control_role: {
			description: text(role['description'], 'role description'),
			actions: texts(record(permissions, 'permissions')['actions'], 'actions'),
		},
		role_assigner: assignment(ROLE_ASSIGNER_ROLE),
		repository_writer: assignment(REPOSITORY_WRITER_ROLE),
		repository_reader_role_id: REPOSITORY_READER_ROLE,
		registry: {
			sku: text(record(registry['sku'], 'registry sku')['name'], 'registry sku'),
			admin_enabled: flag(registryProperties['adminUserEnabled'], 'admin user'),
			anonymous_pull_enabled: flag(registryProperties['anonymousPullEnabled'], 'anonymous pull'),
			role_assignment_mode: text(registryProperties['roleAssignmentMode'], 'role assignment mode'),
		},
		platform: platformFacts(azurePlatformGroupTemplate(witness)),
		database: databaseFacts(azurePlatformGroupTemplate(witness)),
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
