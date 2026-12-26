// What `fabrika platform install --provider=azure` and `upgrade` take. Each value comes from its flag or the variable
// beside it; a credential (the database administrator's password, the OIDC client's secret, a mailer's key) from the
// environment only. Errors name flags and variables, never a value.
//
// - **Both** name the foundation's coordinates, as a file of what its deployment or `tofu output -json` printed, and the
//   applications' base image. Neither names a release: it is the checkout the command runs from (`checkedOutRelease`).
// - **An install** names where the installation answers, its environment, how people sign in and the outbound mail, all
//   of which its record keeps (`record.ts`).
// - **An upgrade** takes them from the record and may change MCP authoring. Sign-in and mail stay as the install or an
//   operator set them, so their flags are refused, not ignored.

import { builtinEmailProviders } from '@fabrika/email/providers'
import {
	AUTH_METHODS_FLAG,
	type CommandEnv,
	describeArgument,
	EMAIL_FLAGS,
	type InstallationEmail,
	MCP_AUTHORING_VARIABLE,
	OIDC_CLIENT_ID_FLAG,
	OIDC_ISSUER_FLAG,
	parseMcpAuthoring,
	readEnv,
	readInstallationAuthentication,
	readInstallationEmail,
	readRequiredClaimsRemoval,
	REMOVE_OIDC_REQUIRED_CLAIMS_FLAG,
	requiredSetting,
	setting,
	UNATTENDED_FLAG,
} from '@fabrika/installation-init'
import type { AzurePlatformOperation } from './apply'
import { AZURE_DATABASE_SETUP_VARIABLES } from './database-setup-main'

export const AZURE_COORDINATES_OPTION = ['--coordinates', 'FABRIKA_AZURE_COORDINATES'] as const
export const AZURE_BASE_IMAGE_OPTION = ['--base-image', 'FABRIKA_AZURE_BASE_IMAGE'] as const
const MCP = ['--mcp-authoring', MCP_AUTHORING_VARIABLE] as const
const ENVIRONMENT = ['--environment', 'FABRIKA_PLATFORM_ENVIRONMENT'] as const
const HOSTS = {
	iam: ['--iam-host', 'FABRIKA_PLATFORM_IAM_HOST'],
	control: ['--control-host', 'FABRIKA_PLATFORM_CONTROL_HOST'],
	operations: ['--operations-host', 'FABRIKA_PLATFORM_OPERATIONS_HOST'],
} as const

const UPGRADE_FLAGS = [AZURE_COORDINATES_OPTION[0], AZURE_BASE_IMAGE_OPTION[0], MCP[0]]
const INSTALL_FLAGS = [
	...UPGRADE_FLAGS,
	ENVIRONMENT[0],
	...Object.values(HOSTS).map(([flag]) => flag),
	AUTH_METHODS_FLAG,
	OIDC_ISSUER_FLAG,
	OIDC_CLIENT_ID_FLAG,
	...EMAIL_FLAGS,
]

const IMAGE_BY_DIGEST = /^[a-z0-9.-]{1,255}(?::\d{1,5})?\/[a-z0-9._/-]{1,256}@sha256:[0-9a-f]{64}$/
const ENVIRONMENT_NAME = /^[a-z][a-z0-9-]{0,31}$/

export interface AzurePlatformOptions {
	/** The file that holds the foundation's outputs (`readAzureCoordinates`). */
	readonly coordinatesFile: string
	readonly baseImage: string
	/** Every confirmation answered yes, the question still printed: `--yes`. */
	readonly unattended: boolean
	readonly operation: AzurePlatformOperation
}

/** Every argument is a flag the command takes, `--yes` bare and the others as `--flag=value` with a value. */
export function checkAzureArguments(argv: readonly string[], flags: readonly string[], bare: readonly string[] = [UNATTENDED_FLAG]): void {
	for (const argument of argv) {
		if (bare.includes(argument)) continue
		const [name = '', value = ''] = [argument.split('=')[0], argument.slice(argument.indexOf('=') + 1)]
		if (!flags.includes(name)) throw new Error(`${describeArgument(argument)} is not an argument of this command`)
		// Refused and not read as left out, which is what a shell's unset variable would otherwise become.
		if (!argument.includes('=') || value.trim() === '') throw new Error(`${name} takes its value as ${name}=<value>`)
	}
}

/** The applications' base image, named by its digest. */
export function checkAzureBaseImage(image: string): string {
	if (!IMAGE_BY_DIGEST.test(image)) throw new Error(`${AZURE_BASE_IMAGE_OPTION[0]} is not an image by digest (<registry>/<name>@sha256:<64 hex>)`)
	return image
}

const required = (argv: readonly string[], env: CommandEnv, [flag, variable]: readonly [string, string]): string =>
	requiredSetting(setting(argv, env, flag, variable), flag, variable)

/** The outbound mail. Amazon SES is reached with keys here: Azure has no AWS role to give a service. */
function readEmail(argv: readonly string[], env: CommandEnv): InstallationEmail {
	const email = readInstallationEmail(argv, env, { registry: builtinEmailProviders, required: false })
	if (email.kind === 'provider' && email.variables.get('FABRIKA_EMAIL_SES_CREDENTIALS') === 'task-role') {
		throw new Error('FABRIKA_EMAIL_SES_CREDENTIALS=task-role needs a role of AWS, which nothing on Azure has: use keys')
	}
	return email
}

function readOperation(kind: AzurePlatformOperation['kind'], argv: readonly string[], env: CommandEnv): AzurePlatformOperation {
	const mcp = parseMcpAuthoring(setting(argv, env, ...MCP), MCP[0])
	if (kind === 'upgrade') return { kind, ...(mcp === undefined ? {} : { mcp }) }
	const environment = required(argv, env, ENVIRONMENT)
	if (!ENVIRONMENT_NAME.test(environment)) throw new Error(`${ENVIRONMENT[0]} is not an environment name (a-z, 0-9, -)`)
	const host = (pair: readonly [string, string]): string => required(argv, env, pair).toLowerCase()
	const email = readEmail(argv, env)
	const databaseAdminPassword = readEnv(env, AZURE_DATABASE_SETUP_VARIABLES.adminPassword)
	return {
		kind,
		choices: {
			environment,
			hosts: { iam: host(HOSTS.iam), control: host(HOSTS.control), operations: host(HOSTS.operations) },
			mcp: mcp ?? false,
		},
		bringUp: { authentication: readInstallationAuthentication(argv, env, email), email },
		...readRequiredClaimsRemoval(argv, env),
		...(databaseAdminPassword === undefined ? {} : { databaseAdminPassword }),
	}
}

/** The arguments and environment of `install` or `upgrade`. */
export function parseAzurePlatformArgs(kind: AzurePlatformOperation['kind'], argv: readonly string[], env: CommandEnv): AzurePlatformOptions {
	const install = kind === 'install'
	checkAzureArguments(argv, install ? INSTALL_FLAGS : UPGRADE_FLAGS, install ? [UNATTENDED_FLAG, REMOVE_OIDC_REQUIRED_CLAIMS_FLAG] : [UNATTENDED_FLAG])
	const baseImage = checkAzureBaseImage(required(argv, env, AZURE_BASE_IMAGE_OPTION))
	return {
		coordinatesFile: required(argv, env, AZURE_COORDINATES_OPTION),
		baseImage,
		unattended: argv.includes(UNATTENDED_FLAG),
		operation: readOperation(kind, argv, env),
	}
}
