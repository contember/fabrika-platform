// What the OpenTofu module of the installation (`tofu/installation/`) takes from the Resource Manager template's
// renderer (`installation/template.ts`), written as one file the module reads (`generated/foundation.json`): Control's
// custom role, the three roles it is assigned and their conditions, the registry's settings, and those of the platform's
// network, managed environment and logs. Each value is read out of the two groups' templates rendered for a witness
// model, never restated, so the module holds what the template holds or the check below fails. `bun run --filter @fabrika/provider-azure tofu:foundation` rewrites the file; `--check` and
// `foundation.test.ts` fail while it is stale. Never edit the file by hand.

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { REPOSITORY_READER_ROLE } from '../azure/placement'
import { AZURE_COORDINATES_VERSION } from '../installation/coordinates'
import { type AzureInstallationModel, azureInstallationModel } from '../installation/model'
import { azurePlatformGroupTemplate } from '../installation/platform-template'
import { azureApplicationsGroupTemplate, REPOSITORY_WRITER_ROLE, ROLE_ASSIGNER_ROLE } from '../installation/template'

export const FOUNDATION_FILE = resolve(import.meta.dir, '../../tofu/installation/generated/foundation.json')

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
		readonly environment_subnet: { readonly name: string; readonly delegation: string; readonly default_outbound_access: boolean }
		readonly workload_profile: { readonly name: string; readonly type: string }
		readonly logs_destination: string
		readonly workspace: { readonly sku: string; readonly retention_days: number; readonly local_authentication: boolean }
		readonly log_categories: readonly string[]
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

/** The platform's group's settings, read out of its template. */
function platformFacts(model: AzureInstallationModel): AzureFoundationFacts['platform'] {
	const { resources } = azurePlatformGroupTemplate(model)
	const one = (type: string): { readonly name: string; readonly properties: Resource } => {
		const resource = only(resources.filter((entry) => entry['type'] === type), type)
		return { name: text(resource['name'], `${type} name`), properties: record(resource['properties'], type) }
	}
	const network = one('Microsoft.Network/virtualNetworks')
	const environment = one('Microsoft.App/managedEnvironments')
	const workspace = one('Microsoft.OperationalInsights/workspaces')
	const setting = one('Microsoft.Insights/diagnosticSettings')
	const names = new Set([network, environment, workspace, setting].map((resource) => resource.name))
	if (names.size !== 1) throw new Error("tofu: the platform's resources have more than one name")
	const subnet = only(network.properties['subnets'], 'platform subnets')
	const subnetProperties = record(subnet['properties'], 'environment subnet')
	const delegation = record(only(subnetProperties['delegations'], 'subnet delegations')['properties'], 'subnet delegation')
	const profile = only(environment.properties['workloadProfiles'], 'workload profiles')
	return {
		name: network.name,
		environment_subnet: {
			name: text(subnet['name'], 'subnet name'),
			delegation: text(delegation['serviceName'], 'delegated service'),
			default_outbound_access: flag(subnetProperties['defaultOutboundAccess'], 'outbound access'),
		},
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
		platform: platformFacts(witness),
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
