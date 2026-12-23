// `fabrika platform admin --provider=azure`: registers the console and IAM's own vocabulary with the installation's IAM,
// and admits the first administrator. The mechanics are `installation-init`'s, the same as on AWS; what is Azure's is
// where the installation answers and which credential reaches IAM.
//
// - **The hosts from the installation's record and IAM's provisioning key from IAM's vault**, both read with the
//   operator's own sign-in. The key has no option and is never printed or logged.
// - **Idempotent**: a second run admits nobody twice and issues no second enrollment unless `--reissue` says so. It asks
//   nothing.
// - **`install` and `upgrade` register the two as well** (`registerAzureApps`), since a release may change either. They
//   can: neither ends before the hosts answer with their certificates.
//
// UNVERIFIED: the whole run against a subscription.

import {
	createIamAdminClient,
	ensureFirstAdministrator,
	type FirstAdministratorRequest,
	type FirstAdministratorResult,
	IamUnreachableError,
	type PlatformHosts,
	platformOrigin,
	platformProxyAppFor,
	type RegisterPlatformApp,
	registerPlatformApp,
	registerPlatformApps,
	REISSUE_ENROLLMENT_FLAG,
	reportFirstAdministrator,
	requiredSetting,
	setting,
} from '@fabrika/installation-init'
import { type KeyVaultClient, keyVaultClient, VAULT_TOKEN_RESOURCE } from '../azure/key-vault'
import { azureSecretName } from '../workloads'
import type { AzureCoordinates } from './coordinates'
import { PLATFORM_CONSOLE_APP_SCHEMA } from './generated/platform-console-schema'
import { PLATFORM_PROXY_MANIFEST_TEMPLATE } from './generated/platform-proxy-manifest'
import { azureOperatorTokens, type AzureOperatorTokenSource } from './operator-tokens'
import { AZURE_COORDINATES_OPTION, checkAzureArguments } from './options'
import { azureNoRecord } from './platform-secrets'
import { platformVaultName } from './platform-vaults'
import { readAzureRecord } from './record'

const EMAIL = ['--email', 'FABRIKA_PLATFORM_ADMIN_EMAIL'] as const

export interface AzureAdminOptions {
	/** The file that holds the foundation's outputs (`readAzureCoordinates`). */
	readonly coordinatesFile: string
	/** The mailbox that identifies the first administrator. */
	readonly email: string
	readonly reissue: boolean
}

/** `admin`'s arguments: the coordinates, the mailbox, and `--reissue`. */
export function parseAzureAdminArgs(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): AzureAdminOptions {
	checkAzureArguments(argv, [AZURE_COORDINATES_OPTION[0], EMAIL[0]], [REISSUE_ENROLLMENT_FLAG])
	const required = ([flag, variable]: readonly [string, string]): string => requiredSetting(setting(argv, env, flag, variable), flag, variable)
	return { coordinatesFile: required(AZURE_COORDINATES_OPTION), email: required(EMAIL), reissue: argv.includes(REISSUE_ENROLLMENT_FLAG) }
}

type VaultReader = (name: string) => Pick<KeyVaultClient, 'readSecret'>

export interface AzureRegistration {
	readonly coordinates: AzureCoordinates
	readonly vault: VaultReader
	/** `registerPlatformApp` but in a test. */
	readonly register?: RegisterPlatformApp
	readonly signal?: AbortSignal
	readonly log: (line: string) => void
}

/** Registers the console and IAM's vocabulary, and answers what reached IAM: its host and its provisioning key. */
export async function registerAzureApps(
	{ coordinates: { keyVaultPrefix }, vault, register = registerPlatformApp, signal, log }: AzureRegistration,
): Promise<{ readonly hosts: PlatformHosts; readonly provisioningKey: string }> {
	const record = await readAzureRecord(vault(platformVaultName(keyVaultPrefix, 'setup')), signal)
	if (record === null) throw new Error(azureNoRecord(keyVaultPrefix))
	const name = azureSecretName('FABRIKA_IAM_PROVISIONING_KEY')
	const iamVault = platformVaultName(keyVaultPrefix, 'iam')
	const provisioningKey = (await vault(iamVault).readSecret(name, signal))?.value
	if (provisioningKey === undefined) throw new Error(`azure: ${iamVault} has no ${name}: recover it, no run makes a lost one anew`)
	await registerPlatformApps({
		provider: 'azure',
		hosts: record.hosts,
		console: { id: platformProxyAppFor(PLATFORM_PROXY_MANIFEST_TEMPLATE, 'control').id, schema: PLATFORM_CONSOLE_APP_SCHEMA },
		provisioningKey,
		register,
		signal: signal ?? new AbortController().signal,
		log,
	})
	return { hosts: record.hosts, provisioningKey }
}

/**
 * The registration at the end of an install or an upgrade: IAM giving no answer is the next step there, not a failed run.
 * Any other failure fails the run, and says that `admin` is what to run again, not the whole install.
 */
export async function registerAzureAppsAfterRun(input: AzureRegistration): Promise<void> {
	try {
		await registerAzureApps(input)
	} catch (error) {
		if (input.signal?.aborted === true) throw error
		if (!(error instanceof IamUnreachableError)) {
			const reason = error instanceof Error ? error.message : 'the registration failed'
			throw new Error(
				`azure: the release is applied, but the console and IAM's vocabulary are not registered: ${reason}. Once that is put right, \`platform admin --provider=azure\` registers them`,
			)
		}
		input.log(`azure: ${error.message}; the release is applied, but the console and IAM's vocabulary are not registered`)
		input.log('azure: next, `platform admin --provider=azure` registers them')
	}
}

export interface AzureAdminRun {
	readonly options: AzureAdminOptions
	readonly coordinates: AzureCoordinates
	readonly log: (line: string) => void
	/** stdout, for the command's one piece of data: the enrollment URL, on a line of its own. */
	readonly print: (line: string) => void
	/** `azureOperatorTokens` but in a test. */
	readonly tokensFor?: AzureOperatorTokenSource
	/** The vaults over the operator's tokens but in a test. */
	readonly vault?: VaultReader
	readonly register?: RegisterPlatformApp
	/** Admits the first administrator at IAM's `origin`: `admitThroughIam` but in a test. */
	readonly admit?: (origin: string, provisioningKey: string, request: FirstAdministratorRequest) => Promise<FirstAdministratorResult>
}

const admitThroughIam: NonNullable<AzureAdminRun['admit']> = (origin, provisioningKey, request) =>
	ensureFirstAdministrator(createIamAdminClient({ origin, provisioningKey }), request)

/** Registers the console and IAM's vocabulary, then admits the first administrator and says exactly what it found. */
export async function runAzureAdmin(run: AzureAdminRun): Promise<void> {
	const { options: { email, reissue }, coordinates, log, print } = run
	const { subscriptionId } = coordinates
	const tokens = (run.tokensFor ?? ((resource: string) => azureOperatorTokens({ subscriptionId, resource })))(VAULT_TOKEN_RESOURCE)
	await tokens.token()
	const { hosts, provisioningKey } = await registerAzureApps({
		coordinates,
		vault: run.vault ?? ((name) => keyVaultClient({ tokens }, name)),
		log,
		...(run.register === undefined ? {} : { register: run.register }),
	})
	const origin = platformOrigin('https', hosts.iam)
	log(`azure: admitting ${email} at ${origin}`)
	const result = await (run.admit ?? admitThroughIam)(origin, provisioningKey, { email, reissueEnrollment: reissue })
	reportFirstAdministrator(result, { provider: 'azure', log, print })
}
