// The Azure installation's commands (`fabrika platform <command> --provider=azure`), which the CLI loads from
// `@fabrika/provider-azure/installation` through the open installation contract. Neither command calls Azure: `plan`
// prints the foundation's template for the operator to deploy, and `guide` prints the procedure.

import type { InstallationCli, InstallationCommand } from '@fabrika/provider-contract/installation'
import { fileURLToPath } from 'node:url'
import { type AzureInstallationChoices, azureInstallationModel } from './model'
import { azureFoundationTemplate } from './template'

const USAGE = `Azure installation (under construction: never run against a subscription, and not yet a whole installation)

New here, or an agent? Run \`fabrika platform guide --provider=azure\` first.

Commands:
  fabrika platform guide --provider=azure
  fabrika platform plan  --provider=azure --location=<location> --resource-group=<name> --registry=<name>
                         [--platform-resource-group=<name>] [--virtual-network=<name>]
                         [--address-space=<a /16 to /22>] [--platform-address-space=<a /16 to /22>]
                         [--database-server=<name>] [--database-geo-backup=<true|false>] [--storage-account=<name>]
                         [--key-vault-prefix=<name>] [--control-identity=<name>]

\`plan\` prints the Resource Manager template of the installation's foundation (its two resource groups, the virtual
network, the registry, Control's identity and its rights, and the identities, the network, the managed environment, the
logs, the database, the storage and the key vaults of the platform's own services) and calls nothing. The template is
deployed at the subscription, names none, and its outputs name it. The deployment asks for the database administrator's password; \`plan\` never does.
Each option is also read from the variable beside it:
  --location                 FABRIKA_AZURE_LOCATION                  such as germanywestcentral
  --resource-group           FABRIKA_AZURE_RESOURCE_GROUP            the applications' group, which Control acts in
  --registry                 FABRIKA_AZURE_REGISTRY                  5 to 50 lowercase letters and digits, unique in Azure
  --platform-resource-group  FABRIKA_AZURE_PLATFORM_RESOURCE_GROUP   the platform's group, <resource group>-platform unless named
  --virtual-network          FABRIKA_AZURE_VIRTUAL_NETWORK           fabrika unless named
  --address-space            FABRIKA_AZURE_ADDRESS_SPACE             10.80.0.0/16 unless named
  --platform-address-space   FABRIKA_AZURE_PLATFORM_ADDRESS_SPACE    10.81.0.0/16 unless named, apart from --address-space
  --database-server          FABRIKA_AZURE_DATABASE_SERVER           unique in Azure, <registry>-platform unless named
  --database-geo-backup      FABRIKA_AZURE_DATABASE_GEO_BACKUP       true copies the backups to the paired region too; false
                                                                     unless named, and never changed after the deployment
  --storage-account          FABRIKA_AZURE_STORAGE_ACCOUNT           3 to 24 lowercase letters and digits, unique in Azure,
                                                                     the registry's name unless named
  --key-vault-prefix         FABRIKA_AZURE_KEY_VAULT_PREFIX          what the five vaults' names start with, 3 to 16
                                                                     characters, the registry's name unless named
  --control-identity         FABRIKA_AZURE_CONTROL_IDENTITY          fabrika-control unless named
`

const COMMANDS: readonly InstallationCommand[] = ['plan', 'guide']

/** The operator's guide of this release, shipped beside this module. */
export const readAzureInstallationGuide = (): Promise<string> => Bun.file(fileURLToPath(new URL('./guide.md', import.meta.url))).text()

/** Each option of `plan`, with the variable that also names it. */
const PLAN_OPTIONS = {
	location: 'FABRIKA_AZURE_LOCATION',
	'resource-group': 'FABRIKA_AZURE_RESOURCE_GROUP',
	'platform-resource-group': 'FABRIKA_AZURE_PLATFORM_RESOURCE_GROUP',
	registry: 'FABRIKA_AZURE_REGISTRY',
	'virtual-network': 'FABRIKA_AZURE_VIRTUAL_NETWORK',
	'address-space': 'FABRIKA_AZURE_ADDRESS_SPACE',
	'platform-address-space': 'FABRIKA_AZURE_PLATFORM_ADDRESS_SPACE',
	'database-server': 'FABRIKA_AZURE_DATABASE_SERVER',
	'database-geo-backup': 'FABRIKA_AZURE_DATABASE_GEO_BACKUP',
	'storage-account': 'FABRIKA_AZURE_STORAGE_ACCOUNT',
	'key-vault-prefix': 'FABRIKA_AZURE_KEY_VAULT_PREFIX',
	'control-identity': 'FABRIKA_AZURE_CONTROL_IDENTITY',
} as const

type PlanOption = keyof typeof PLAN_OPTIONS

const isPlanOption = (name: string): name is PlanOption => Object.hasOwn(PLAN_OPTIONS, name)

/** The choices `plan` was given: each from its `--name=value`, or else from its variable. An unknown argument is refused. */
export function parseAzurePlanArgs(
	argv: readonly string[],
	environment: Readonly<Record<string, string | undefined>>,
): AzureInstallationChoices {
	const given = new Map<PlanOption, string>()
	for (const argument of argv) {
		// An option without a value is refused, never read as one that was not given.
		const match = /^--([a-z-]+)=(.*\S.*)$/.exec(argument)
		const name = match?.[1]
		const value = match?.[2]
		// The argument's name alone is repeated, and only when it has the form of one: a value may be anything.
		if (name === undefined || value === undefined || !isPlanOption(name)) {
			const shown = name === undefined ? '' : ` --${name}`
			throw new Error(`Unexpected Azure plan argument${shown}; see \`fabrika platform --provider=azure\``)
		}
		if (given.has(name)) throw new Error(`--${name} is given twice`)
		given.set(name, value)
	}
	const read = (name: PlanOption): string | undefined => {
		const value = given.get(name) ?? environment[PLAN_OPTIONS[name]]
		return value === undefined || value.trim() === '' ? undefined : value.trim()
	}
	const required = (name: PlanOption): string => {
		const value = read(name)
		if (value === undefined) throw new Error(`--${name} (or ${PLAN_OPTIONS[name]}) is required`)
		return value
	}
	const platformResourceGroup = read('platform-resource-group')
	const virtualNetwork = read('virtual-network')
	const addressSpace = read('address-space')
	const platformAddressSpace = read('platform-address-space')
	const databaseServer = read('database-server')
	const databaseGeoBackup = read('database-geo-backup')
	// A word that is neither is refused, never read as `false`: the choice cannot be made again.
	if (databaseGeoBackup !== undefined && databaseGeoBackup !== 'true' && databaseGeoBackup !== 'false') {
		throw new Error(`--database-geo-backup (or ${PLAN_OPTIONS['database-geo-backup']}) is true or false`)
	}
	const storageAccount = read('storage-account')
	const keyVaultPrefix = read('key-vault-prefix')
	const controlIdentity = read('control-identity')
	return {
		location: required('location'),
		resourceGroup: required('resource-group'),
		registry: required('registry'),
		...(platformResourceGroup === undefined ? {} : { platformResourceGroup }),
		...(virtualNetwork === undefined ? {} : { virtualNetwork }),
		...(addressSpace === undefined ? {} : { addressSpace }),
		...(platformAddressSpace === undefined ? {} : { platformAddressSpace }),
		...(databaseServer === undefined ? {} : { databaseServer }),
		...(databaseGeoBackup === undefined ? {} : { databaseGeoBackup: databaseGeoBackup === 'true' }),
		...(storageAccount === undefined ? {} : { storageAccount }),
		...(keyVaultPrefix === undefined ? {} : { keyVaultPrefix }),
		...(controlIdentity === undefined ? {} : { controlIdentity }),
	}
}

/** The template `plan` prints: JSON alone, so its output is the file the operator deploys. */
export function azurePlanOutput(argv: readonly string[], environment: Readonly<Record<string, string | undefined>>): string {
	const model = azureInstallationModel(parseAzurePlanArgs(argv, environment))
	return `${JSON.stringify(azureFoundationTemplate(model), null, '\t')}\n`
}

export const installationCli: InstallationCli = {
	provider: 'azure',
	commands: COMMANDS,
	usage: USAGE,
	async run(command, argv) {
		if (command === 'guide') {
			if (argv.length > 0) throw new Error('The Azure guide takes no arguments')
			process.stdout.write(await readAzureInstallationGuide())
			return
		}
		if (command === 'plan') {
			process.stdout.write(azurePlanOutput(argv, process.env))
			return
		}
		throw new Error(`The Azure installation does not offer \`${command}\` yet`)
	},
}

export type { AzureGroupTemplate } from './group-template'
export { type AzureInstallationChoices, type AzureInstallationModel, azureInstallationModel } from './model'
export { azurePlatformGroupTemplate } from './platform-template'
export {
	azureApplicationsGroupTemplate,
	type AzureFoundationTemplate,
	azureFoundationTemplate,
	CONTROL_ACTIONS,
	roleAssignerCondition,
} from './template'
