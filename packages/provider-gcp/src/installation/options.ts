// What `fabrika platform install --provider=gcp` and `upgrade` take. Each value comes from its flag or the variable beside
// it; a credential (the OIDC client's secret, a mailer's key) from the environment only. Errors name flags and variables,
// never a value.
//
// - **Both** name the coordinates, as a file of what `tofu output -json` printed, and the applications' base image. Neither
//   names a release: it is the checkout the command runs from (`checkedOutRelease`).
// - **An install** names where the installation answers, its environment, how people sign in and the outbound mail, all of
//   which its credentials' document keeps (`platform-credentials.ts`). Run again over an installation, it changes them.
// - **An upgrade** takes them from the document and may change MCP authoring. Flags of the others are refused, not ignored.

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
	readInstallationAuthentication,
	readInstallationEmail,
	readRequiredClaimsRemoval,
	REMOVE_OIDC_REQUIRED_CLAIMS_FLAG,
	requiredSetting,
	setting,
	UNATTENDED_FLAG,
} from '@fabrika/installation-init'
import type { GcpPlatformOperation } from './apply'

export const GCP_COORDINATES_OPTION = ['--coordinates', 'FABRIKA_GCP_COORDINATES'] as const
export const GCP_BASE_IMAGE_OPTION = ['--base-image', 'FABRIKA_GCP_BASE_IMAGE'] as const
const MCP = ['--mcp-authoring', MCP_AUTHORING_VARIABLE] as const
const ENVIRONMENT = ['--environment', 'FABRIKA_PLATFORM_ENVIRONMENT'] as const
const HOSTS = {
	iam: ['--iam-host', 'FABRIKA_PLATFORM_IAM_HOST'],
	control: ['--control-host', 'FABRIKA_PLATFORM_CONTROL_HOST'],
	operations: ['--operations-host', 'FABRIKA_PLATFORM_OPERATIONS_HOST'],
} as const

const UPGRADE_FLAGS: readonly string[] = [GCP_COORDINATES_OPTION[0], GCP_BASE_IMAGE_OPTION[0], MCP[0]]
const INSTALL_FLAGS: readonly string[] = [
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

export interface GcpPlatformOptions {
	/** The file that holds the module's outputs (`readGcpCoordinates`). */
	readonly coordinatesFile: string
	readonly baseImage: string
	/** The confirmation answered yes, the question still printed: `--yes`. */
	readonly unattended: boolean
	readonly operation: GcpPlatformOperation
}

/** Every argument is a flag the command takes, those of `bare` alone and the others as `--flag=value` with a value. */
export function checkGcpArguments(argv: readonly string[], flags: readonly string[], bare: readonly string[] = [UNATTENDED_FLAG]): void {
	const given = new Set<string>()
	for (const argument of argv) {
		if (bare.includes(argument)) continue
		const [name = ''] = argument.split('=')
		if (!flags.includes(name)) throw new Error(`${describeArgument(argument)} is not an argument of this command`)
		// Refused and not read as left out, which is what a shell's unset variable would otherwise become.
		if (argument.slice(name.length + 1).trim() === '') throw new Error(`${name} takes its value as ${name}=<value>`)
		if (given.has(name)) throw new Error(`${name} is given twice`)
		given.add(name)
	}
}

export const requiredGcpOption = (argv: readonly string[], env: CommandEnv, [flag, variable]: readonly [string, string]): string =>
	requiredSetting(setting(argv, env, flag, variable), flag, variable)

/** The applications' base image, named by its digest. */
export function requiredGcpBaseImage(argv: readonly string[], env: CommandEnv): string {
	const image = requiredGcpOption(argv, env, GCP_BASE_IMAGE_OPTION)
	if (!IMAGE_BY_DIGEST.test(image)) throw new Error(`${GCP_BASE_IMAGE_OPTION[0]} is not an image by digest (<registry>/<name>@sha256:<64 hex>)`)
	return image
}

/** The outbound mail. Amazon SES is reached with keys here: Google Cloud has no AWS role to give a service. */
function readEmail(argv: readonly string[], env: CommandEnv): InstallationEmail {
	const email = readInstallationEmail(argv, env, { registry: builtinEmailProviders, required: false })
	if (email.kind === 'provider' && email.variables.get('FABRIKA_EMAIL_SES_CREDENTIALS') === 'task-role') {
		throw new Error('FABRIKA_EMAIL_SES_CREDENTIALS=task-role needs a role of AWS, which nothing on Google Cloud has: use keys')
	}
	return email
}

function readOperation(kind: GcpPlatformOperation['kind'], argv: readonly string[], env: CommandEnv): GcpPlatformOperation {
	const mcp = parseMcpAuthoring(setting(argv, env, ...MCP), MCP[0])
	if (kind === 'upgrade') return { kind, ...(mcp === undefined ? {} : { mcp }) }
	const environment = requiredGcpOption(argv, env, ENVIRONMENT)
	if (!ENVIRONMENT_NAME.test(environment)) throw new Error(`${ENVIRONMENT[0]} is not an environment name (a-z, 0-9, -)`)
	const host = (option: readonly [string, string]): string => requiredGcpOption(argv, env, option).toLowerCase()
	const email = readEmail(argv, env)
	return {
		kind,
		choices: {
			environment,
			hosts: { iam: host(HOSTS.iam), control: host(HOSTS.control), operations: host(HOSTS.operations) },
			mcp: mcp ?? false,
			authentication: readInstallationAuthentication(argv, env, email),
			email,
		},
		...readRequiredClaimsRemoval(argv, env),
	}
}

/** The arguments and environment of `install` or `upgrade`. */
export function parseGcpPlatformArgs(kind: GcpPlatformOperation['kind'], argv: readonly string[], env: CommandEnv): GcpPlatformOptions {
	const install = kind === 'install'
	checkGcpArguments(argv, install ? INSTALL_FLAGS : UPGRADE_FLAGS, install ? [UNATTENDED_FLAG, REMOVE_OIDC_REQUIRED_CLAIMS_FLAG] : [UNATTENDED_FLAG])
	const baseImage = requiredGcpBaseImage(argv, env)
	return {
		coordinatesFile: requiredGcpOption(argv, env, GCP_COORDINATES_OPTION),
		baseImage,
		unattended: argv.includes(UNATTENDED_FLAG),
		operation: readOperation(kind, argv, env),
	}
}
