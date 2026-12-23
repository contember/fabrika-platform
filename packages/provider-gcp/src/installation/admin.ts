// `fabrika platform admin --provider=gcp`: registers the console and IAM's own vocabulary with the installation's IAM, and
// admits the first administrator. The mechanics are `installation-init`'s, the same as on the other clouds; what is Google
// Cloud's is where the installation answers and which credential reaches IAM.
//
// - **The hosts and IAM's provisioning key from the credentials' document**, read with the operator's own sign-in. The key
//   has no option and is never printed or logged.
// - **Idempotent**: a second run admits nobody twice and issues no second enrollment unless `--reissue` says so. It asks
//   nothing.
// - **`install` and `upgrade` register the two as well** (`registerGcpAppsAfterRun`), since a release may change either,
//   when the hosts have their certificates by then. After a first install they have not, so there it is this command's.
//
// UNVERIFIED: the whole run against a project.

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
} from '@fabrika/installation-init'
import type { GoogleTokenSource } from '@fabrika/platform-node/google-identity'
import { type SecretManagerClient, secretManagerClient } from '../google/secret-manager'
import type { GcpCoordinates } from './coordinates'
import { PLATFORM_CONSOLE_APP_SCHEMA } from './generated/platform-console-schema'
import { PLATFORM_PROXY_MANIFEST_TEMPLATE } from './generated/platform-proxy-manifest'
import { gcpOperatorTokens } from './operator-access'
import { checkGcpArguments, GCP_COORDINATES_OPTION, requiredGcpOption } from './options'
import { readGcpCredentials } from './platform-credentials'

const EMAIL = ['--email', 'FABRIKA_PLATFORM_ADMIN_EMAIL'] as const

export interface GcpAdminOptions {
	/** The file that holds the module's outputs (`readGcpCoordinates`). */
	readonly coordinatesFile: string
	/** The mailbox that identifies the first administrator. */
	readonly email: string
	readonly reissue: boolean
}

/** `admin`'s arguments: the coordinates, the mailbox, and `--reissue`. */
export function parseGcpAdminArgs(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): GcpAdminOptions {
	checkGcpArguments(argv, [GCP_COORDINATES_OPTION[0], EMAIL[0]], [REISSUE_ENROLLMENT_FLAG])
	return {
		coordinatesFile: requiredGcpOption(argv, env, GCP_COORDINATES_OPTION),
		email: requiredGcpOption(argv, env, EMAIL),
		reissue: argv.includes(REISSUE_ENROLLMENT_FLAG),
	}
}

export interface GcpRegistration {
	readonly coordinates: Pick<GcpCoordinates, 'credentialsSecret'>
	readonly secrets: SecretManagerClient
	/** `registerPlatformApp` but in a test. */
	readonly register?: RegisterPlatformApp
	readonly signal?: AbortSignal
	readonly log: (line: string) => void
}

/** Registers the console and IAM's vocabulary, and answers what reached IAM: its host and its provisioning key. */
export async function registerGcpApps(
	{ coordinates: { credentialsSecret }, secrets, register = registerPlatformApp, signal = new AbortController().signal, log }: GcpRegistration,
): Promise<{ readonly hosts: PlatformHosts; readonly provisioningKey: string }> {
	const { choices: { hosts }, generated: { secrets: { provisioningKey } } } = await readGcpCredentials({ secrets, secret: credentialsSecret, signal })
	await registerPlatformApps({
		provider: 'gcp',
		hosts,
		console: { id: platformProxyAppFor(PLATFORM_PROXY_MANIFEST_TEMPLATE, 'control').id, schema: PLATFORM_CONSOLE_APP_SCHEMA },
		provisioningKey,
		register,
		signal,
		log,
	})
	return { hosts, provisioningKey }
}

/**
 * The registration at the end of an install or an upgrade: IAM giving no answer is the next step there, not a failed run.
 * Any other failure fails the run, and says that `admin` is what to run again, not the whole install.
 */
export async function registerGcpAppsAfterRun(input: GcpRegistration): Promise<void> {
	try {
		await registerGcpApps(input)
	} catch (error) {
		if (input.signal?.aborted === true) throw error
		if (!(error instanceof IamUnreachableError)) {
			const reason = error instanceof Error ? error.message : 'the registration failed'
			throw new Error(
				`gcp: the release is applied, but the console and IAM's vocabulary are not registered: ${reason}. Once that is put right, \`platform admin --provider=gcp\` registers them`,
			)
		}
		input.log(`gcp: ${error.message}; the release is applied, but the console and IAM's vocabulary are not registered`)
		input.log('gcp: next, `platform admin --provider=gcp` registers them')
	}
}

export interface GcpAdminRun {
	readonly options: GcpAdminOptions
	readonly coordinates: Pick<GcpCoordinates, 'projectId' | 'credentialsSecret'>
	readonly log: (line: string) => void
	/** stdout, for the command's one piece of data: the enrollment URL, on a line of its own. */
	readonly print: (line: string) => void
	/** `gcpOperatorTokens` but in a test. */
	readonly tokens?: GoogleTokenSource
	/** Secret Manager over the operator's tokens but in a test. */
	readonly secrets?: SecretManagerClient
	readonly register?: RegisterPlatformApp
	/** Admits the first administrator at IAM's `origin`: `admitThroughIam` but in a test. */
	readonly admit?: (origin: string, provisioningKey: string, request: FirstAdministratorRequest) => Promise<FirstAdministratorResult>
}

const admitThroughIam: NonNullable<GcpAdminRun['admit']> = (origin, provisioningKey, request) =>
	ensureFirstAdministrator(createIamAdminClient({ origin, provisioningKey }), request)

/** Registers the console and IAM's vocabulary, then admits the first administrator and says exactly what it found. */
export async function runGcpAdmin(run: GcpAdminRun): Promise<void> {
	const { options: { email, reissue }, coordinates, log, print } = run
	const tokens = run.tokens ?? gcpOperatorTokens()
	await tokens.token()
	const { hosts, provisioningKey } = await registerGcpApps({
		coordinates,
		secrets: run.secrets ?? secretManagerClient({ tokens }, coordinates.projectId),
		log,
		...(run.register === undefined ? {} : { register: run.register }),
	})
	const origin = platformOrigin('https', hosts.iam)
	log(`gcp: admitting ${email} at ${origin}`)
	const result = await (run.admit ?? admitThroughIam)(origin, provisioningKey, { email, reissueEnrollment: reissue })
	reportFirstAdministrator(result, { provider: 'gcp', log, print })
}
