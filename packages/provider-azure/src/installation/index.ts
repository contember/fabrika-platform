// The Azure installation's commands (`fabrika platform <command> --provider=azure`), which the CLI loads from
// `@fabrika/provider-azure/installation` through the open installation contract. `guide` prints the procedure and `plan`
// the foundation's template for the operator to deploy: neither calls Azure. `install` and `upgrade` do, with the
// operator's own sign-in (`run.ts`), `admin` reads the vaults with it and calls IAM (`admin.ts`), and `init` makes the
// sidecar repository whose workflow upgrades from then on (`init.ts`).

import {
	AUTH_METHODS_SYNTAX,
	checkedOutRelease,
	configureEnvironment,
	confirmations,
	EMAIL_SIGN_IN_HELP,
	ghRepoExists,
	githubRepositoryIds,
	scaffoldSidecarRepository,
	setGithubSubjectClaims,
	triggerPlatformWorkflow,
} from '@fabrika/installation-init'
import type { InstallationCli, InstallationCommand } from '@fabrika/provider-contract/installation'
import { fileURLToPath } from 'node:url'
import { parseAzureAdminArgs, runAzureAdmin } from './admin'
import { type AzureCoordinates, readAzureCoordinates } from './coordinates'
import { parseAzureInitArgs, runAzureInit } from './init'
import { type AzureInstallationChoices, azureInstallationModel } from './model'
import { parseAzurePlatformArgs } from './options'
import { runAzurePlatform } from './run'
import { azureFoundationTemplate } from './template'

const USAGE = `Azure installation (under construction: never run against a subscription, and not yet a whole installation)

New here, or an agent? Run \`fabrika platform guide --provider=azure\` first.

Commands:
  fabrika platform guide --provider=azure
  fabrika platform plan  --provider=azure --location=<location> --resource-group=<name> --registry=<name>
                         [--platform-resource-group=<name>] [--virtual-network=<name>]
                         [--address-space=<a /16 to /22>] [--platform-address-space=<a /16 to /22>]
                         [--database-server=<name>] [--database-geo-backup=<true|false>] [--storage-account=<name>]
                         [--files-account=<name>] [--key-vault-prefix=<name>] [--control-identity=<name>]
  fabrika platform install --provider=azure --coordinates=<file> --base-image=<image@sha256:...> --environment=<name>
                         --iam-host=<host> --control-host=<host> --operations-host=<host> [options]
  fabrika platform upgrade --provider=azure --coordinates=<file> --base-image=<image@sha256:...>
                         [--mcp-authoring=<on|off>] [--yes]
  fabrika platform admin --provider=azure --coordinates=<file> --email=<address> [--reissue]
  fabrika platform init --provider=azure --coordinates=<file> --base-image=<image@sha256:...> --repo=<owner>/<name>
                         --tag=<vX.Y.Z> [--checkout=<path>] [--yes]

\`install\` brings the platform up over a deployed foundation, or goes on with one that stopped before its services were
deployed; \`upgrade\` brings an installation to the release checked out, and finishes an install that stopped after. Both
build the commit of the checkout they run from, which must be clean, and act with your own Azure CLI sign-in
(\`az login\`). They check everything that could stop them first, the hosts' DNS records included, and ask once before
they change anything; --yes answers yes for a run nobody watches.
  --coordinates              FABRIKA_AZURE_COORDINATES               the file the foundation's outputs are in, as
                                                                     \`az deployment sub show --query
                                                                     properties.outputs\` or \`tofu output -json\` prints
  --base-image               FABRIKA_AZURE_BASE_IMAGE                the Bun image applications are built from
  --environment              FABRIKA_PLATFORM_ENVIRONMENT            the installation's name for itself: production
  --iam-host, --control-host, --operations-host
                             FABRIKA_PLATFORM_IAM_HOST, _CONTROL_HOST, _OPERATIONS_HOST
  --mcp-authoring            FABRIKA_PLATFORM_MCP_AUTHORING          an install's off unless named; an upgrade keeps it
An install alone also takes --auth-methods=<${AUTH_METHODS_SYNTAX}> (password unless named), --oidc-issuer and
--oidc-client-id with FABRIKA_IAM_OIDC_CLIENT_SECRET (and FABRIKA_IAM_OIDC_REQUIRED_CLAIMS, optional) in the environment, --email-provider, --email-from and
--email-from-name with the provider's own variables, and the password the foundation was deployed with in
FABRIKA_AZURE_DATABASE_ADMIN_PASSWORD. An upgrade keeps all of these, the hosts and the environment's name.
An install run over an earlier one that required claims is refused when it names none, --yes or not;
--remove-oidc-required-claims says that they go.
${EMAIL_SIGN_IN_HELP}

\`admin\` registers the console and IAM's own vocabulary with the installation's IAM, as \`install\` and \`upgrade\` do too,
and admits the first administrator. It asks nothing, and a second run admits nobody twice.
  --email                    FABRIKA_PLATFORM_ADMIN_EMAIL            the administrator's mailbox
  --reissue                                                          replace an enrollment that is still outstanding
Where no mail service is set it prints the enrollment URL once, alone on stdout. The URL sets the first password.

\`init\` makes the sidecar repository of an installation that exists: a private repository whose workflow upgrades it at
the tag \`fabrika.ref\` pins, signed in through GitHub's OIDC tokens with no key stored. It needs your Azure sign-in, with
the right to make and assign roles in both groups, and \`gh\` signed in. It asks before each step that leaves this machine;
run again it refreshes the workflow and the rights and keeps the pin. With --yes the first run starts at once, before
anyone could add a required reviewer.
  --repo                     FABRIKA_AZURE_SIDECAR_REPO              the sidecar repository, created when it is missing
  --tag                      FABRIKA_PLATFORM_TAG                    the published release a new sidecar pins
  --checkout                                                         its local checkout, outside any other repository;
                                                                     ./fabrika-azure-<name> unless named

\`plan\` prints the Resource Manager template of the installation's foundation (its two resource groups, the virtual
network, the registry, the account of the applications' files, Control's identity and its rights, and the identities, the network, the managed environment, the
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
  --files-account            FABRIKA_AZURE_FILES_ACCOUNT             the account of the applications' files, in the same form,
                                                                     <registry>files unless named
  --key-vault-prefix         FABRIKA_AZURE_KEY_VAULT_PREFIX          what the five vaults' names start with, 3 to 16
                                                                     characters, the registry's name unless named
  --control-identity         FABRIKA_AZURE_CONTROL_IDENTITY          fabrika-control unless named
`

const COMMANDS: readonly InstallationCommand[] = ['plan', 'install', 'upgrade', 'admin', 'init', 'guide']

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
	'files-account': 'FABRIKA_AZURE_FILES_ACCOUNT',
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
	const filesAccount = read('files-account')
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
		...(filesAccount === undefined ? {} : { filesAccount }),
		...(keyVaultPrefix === undefined ? {} : { keyVaultPrefix }),
		...(controlIdentity === undefined ? {} : { controlIdentity }),
	}
}

/** The template `plan` prints: JSON alone, so its output is the file the operator deploys. */
export function azurePlanOutput(argv: readonly string[], environment: Readonly<Record<string, string | undefined>>): string {
	const model = azureInstallationModel(parseAzurePlanArgs(argv, environment))
	return `${JSON.stringify(azureFoundationTemplate(model), null, '\t')}\n`
}

/** The foundation's coordinates from the file its outputs were saved in. */
export async function readAzureCoordinatesFile(path: string): Promise<AzureCoordinates> {
	const file = Bun.file(path)
	if (!(await file.exists())) throw new Error(`azure: there is no file of the foundation's outputs at ${path}`)
	return readAzureCoordinates(await file.text())
}

async function runPlatform(kind: 'install' | 'upgrade', argv: readonly string[]): Promise<void> {
	const options = parseAzurePlatformArgs(kind, argv, process.env)
	const log = (line: string): void => console.info(line)
	await runAzurePlatform({
		options,
		coordinates: await readAzureCoordinatesFile(options.coordinatesFile),
		release: await checkedOutRelease('azure'),
		confirmations: confirmations(options.unattended, process.stdin, log, `${kind}s the platform in an Azure subscription`),
		log,
	})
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
		if (command === 'install' || command === 'upgrade') {
			await runPlatform(command, argv)
			return
		}
		if (command === 'admin') {
			const options = parseAzureAdminArgs(argv, process.env)
			await runAzureAdmin({
				options,
				coordinates: await readAzureCoordinatesFile(options.coordinatesFile),
				// The run's lines go to stderr, so stdout holds the enrollment URL alone and can be piped into a secret store.
				log: (line) => console.error(line),
				print: (line) => process.stdout.write(`${line}\n`),
			})
			return
		}
		if (command === 'init') {
			const options = parseAzureInitArgs(argv, process.env)
			const log = (line: string): void => console.info(line)
			await runAzureInit({
				options,
				coordinates: await readAzureCoordinatesFile(options.coordinatesFile),
				github: {
					repositoryExists: (repo) => ghRepoExists(repo),
					scaffold: (input) => scaffoldSidecarRepository(input),
					repositoryIds: githubRepositoryIds,
					setSubjectClaims: setGithubSubjectClaims,
					configureEnvironment: (config) => configureEnvironment(config),
					triggerWorkflow: (repo) => triggerPlatformWorkflow(repo),
				},
				confirmations: confirmations(
					options.unattended,
					process.stdin,
					log,
					"creates or pushes the sidecar repository, deploys the identity its workflow signs in as and writes the sidecar's GitHub Environment",
				),
				log,
				action: (title, lines) => log(`\n${title}\n${lines.map((line) => `  ${line}`).join('\n')}\n`),
			})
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
