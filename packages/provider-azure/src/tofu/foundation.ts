// What the OpenTofu module of the installation (`tofu/installation/`) takes from the Resource Manager template's
// renderer (`installation/template.ts`), written as one file the module reads (`generated/foundation.json`): Control's
// custom role, the three roles it is assigned and their conditions, and the registry's settings. Each value is read out
// of the applications' group's template rendered for a witness model, never restated, so the module holds the rights the template grants or
// the check below fails. `bun run --filter @fabrika/provider-azure tofu:foundation` rewrites the file; `--check` and
// `foundation.test.ts` fail while it is stale. Never edit the file by hand.

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { REPOSITORY_READER_ROLE } from '../azure/placement'
import { AZURE_COORDINATES_VERSION } from '../installation/coordinates'
import { azureInstallationModel } from '../installation/model'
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
const texts = (value: unknown, what: string): readonly string[] => {
	if (!Array.isArray(value)) throw new Error(`tofu: the template's ${what} is not a list`)
	return value.map((entry, index) => text(entry, `${what}[${index}]`))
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
