// `fabrika platform admin --provider=cloudflare <account>` — grant an operator the cross-app IAM `admin` role.
//
// `platform init` admits its `--admins` through the bootstrap hatch alone, so closing the hatch as init says would
// leave the installation without an administrator. This command writes the grant that outlives the hatch. The
// mechanics are `@fabrika/installation-init`'s `ensureFirstAdministrator`, the same as on Zerops and AWS; what is
// Cloudflare's is where IAM answers (always https, the `--iam-host` init took) and where the provisioning key lives:
// the account's installer env file (`envfile.ts`), loaded into the environment and never read from a flag.
//
// Additive and idempotent: a re-run grants nothing twice and issues no second enrollment unless `--reissue` says so.

import {
	action,
	createIamAdminClient,
	describeArgument,
	ensureFirstAdministrator,
	type FirstAdministratorApi,
	type FirstAdministratorResult,
	info,
	ok,
	platformOrigin,
	readEnv,
	requiredSetting,
	setting,
	step,
	warn,
} from '@fabrika/installation-init'
import { openEnvFile } from './envfile'
import { checkedHost } from './init-options'

/** The hand-off both `init` and this command end with; the hatch is both bootstrap lists, Control's and IAM's. */
export const CLOSE_HATCH_TITLE = 'OPERATOR ACTION — close the bootstrap-admin hatch once IAM grants you the admin role'

/** The command that writes the grant. Without it, closing the hatch leaves the installation with no administrator. */
export const cloudflareAdminCommand = (account: string, iamHost: string): string =>
	`fabrika platform admin --provider=cloudflare ${account} --email=<you> --iam-host=${iamHost}`

/** Close both halves of the hatch and redeploy, so IAM's grants alone decide who administers the installation. */
export const closeHatchLines = (repo: string, account: string): string[] => [
	`gh variable set FABRIKA_CONTROL_BOOTSTRAP_ADMINS --repo ${repo} --env ${account} --body '[]'`,
	`gh variable set FABRIKA_IAM_BOOTSTRAP_ADMINS --repo ${repo} --env ${account} --body '[]'`,
	`gh workflow run platform.yml --repo ${repo}`,
]

/** Replace an outstanding enrollment instead of reporting it: the one way a second enrollment URL is issued. */
export const CLOUDFLARE_REISSUE_FLAG = '--reissue'

const FLAGS: readonly (readonly [string, string])[] = [
	['--iam-host', 'FABRIKA_IAM_HOSTNAME'],
	['--email', 'FABRIKA_PLATFORM_ADMIN_EMAIL'],
]

export interface CloudflareAdminInput {
	readonly account: string
	/** IAM's public hostname, as `platform init --iam-host` named it. */
	readonly iamHost: string
	/** The mailbox that becomes an administrator. */
	readonly email: string
	/** The `px_` provisioning key. Environment only. */
	readonly provisioningKey: string
	readonly reissue: boolean
}

/**
 * The account, read alone: the installer env file is named after it and must be loaded before the rest is parsed,
 * because the provisioning key comes from that file.
 */
export const parseCloudflareAdminAccount = (argv: readonly string[]): string => {
	for (const arg of argv) {
		if (arg === CLOUDFLARE_REISSUE_FLAG || !arg.startsWith('-')) continue
		const name = arg.split('=')[0] ?? arg
		if (!FLAGS.some(([flag]) => flag === name) || !arg.includes('=')) {
			throw new Error(
				`unexpected argument ${describeArgument(arg)}. Credentials are read from the environment and have no flag; run `
					+ '`fabrika platform admin --provider=cloudflare --help` for the surface',
			)
		}
	}
	const positional = argv.filter((arg) => !arg.startsWith('-')).map((arg) => arg.trim())
	const account = positional[0]
	if (positional.length > 1 || account === undefined || account === '') {
		throw new Error('name ONE account, the one `platform init` was run for: `fabrika platform admin --provider=cloudflare acme --email=<you>`')
	}
	return account
}

/** Every input of `runCloudflareAdmin`. `env` must already hold the installer env file's values (`openEnvFile`). */
export const parseCloudflareAdminArgs = (argv: readonly string[], env: Readonly<Record<string, string | undefined>>): CloudflareAdminInput => {
	const account = parseCloudflareAdminAccount(argv)
	const [iamHost, email] = FLAGS.map(([flag, variable]) => requiredSetting(setting(argv, env, flag, variable), flag, variable))
	if (iamHost === undefined || email === undefined) {
		throw new Error('--iam-host and --email are required')
	}
	const provisioningKey = readEnv(env, 'FABRIKA_IAM_PROVISIONING_KEY')
	if (provisioningKey === undefined) {
		throw new Error(
			`FABRIKA_IAM_PROVISIONING_KEY is required and has no flag. \`platform init\` keeps it in ${account}'s installer env file; `
				+ "on another machine, export the copy you keep (the GitHub Environment's secret cannot be read back)",
		)
	}
	return {
		account,
		iamHost: checkedHost(iamHost, '--iam-host', 'FABRIKA_IAM_HOSTNAME'),
		email,
		provisioningKey,
		reissue: argv.includes(CLOUDFLARE_REISSUE_FLAG),
	}
}

export interface CloudflareAdminCollaborators {
	/** IAM's admin surface at `origin`, authenticated by the provisioning key. */
	readonly client: (origin: string, provisioningKey: string) => FirstAdministratorApi
	/** stdout, for the command's one piece of data: the enrollment URL, on a line of its own. */
	readonly print: (line: string) => void
}

/** Admit the mailbox with a cross-app `admin` grant, say exactly what was found, then point at the hatch. */
export async function runCloudflareAdmin(
	input: CloudflareAdminInput,
	collaborators: CloudflareAdminCollaborators,
): Promise<FirstAdministratorResult> {
	const origin = platformOrigin('https', input.iamHost)
	step('Grant the cross-app IAM admin role')
	info(`${origin} · ${input.email}`)
	const result = await ensureFirstAdministrator(collaborators.client(origin, input.provisioningKey), {
		email: input.email,
		reissueEnrollment: input.reissue,
	})
	ok(
		result.principal === 'invited'
			? `created principal ${result.principalId} for ${result.email}`
			: `${result.email} already exists as principal ${result.principalId}`,
	)
	ok(result.grant === 'created' ? 'granted the cross-app `admin` role' : 'the cross-app `admin` role was already granted')
	const enrollment = result.enrollment
	if (enrollment.state === 'already-set') ok('a password is already set for this principal; no enrollment was issued')
	else if (enrollment.state === 'single-sign-on') ok(`this installation offers no password; sign in with single sign-on as ${result.email}`)
	else if (enrollment.state === 'outstanding') {
		warn(`an enrollment is already outstanding and was not replaced; ${CLOUDFLARE_REISSUE_FLAG} replaces it`)
	} else if (enrollment.state === 'emailed') ok(`the enrollment was emailed to ${enrollment.email}, valid until ${expiry(enrollment.expiresAt)}`)
	else {
		info('Nothing was emailed: this installation has no mail service. The URL below sets the first password; give it to')
		info(`the administrator yourself. It is a credential: printed once, stored nowhere, valid until ${expiry(enrollment.expiresAt)}.`)
		collaborators.print(enrollment.url)
	}
	// The grant is in place, so the hatch can close now; the repository is the one `init` created (`--repo`).
	action(CLOSE_HATCH_TITLE, closeHatchLines('<owner>/<repo>', input.account))
	return result
}

const expiry = (unixSeconds: number): string => new Date(unixSeconds * 1000).toISOString()

/** The real collaborators: the typed admin client over the network, and stdout. */
export const consoleAdminCollaborators: CloudflareAdminCollaborators = {
	client: (origin, provisioningKey) => createIamAdminClient({ origin, provisioningKey }),
	print: (line) => process.stdout.write(`${line}\n`),
}

/** `platform admin` from its command line: open the account's env file, parse against it, run. */
export async function adminCommand(
	argv: readonly string[],
	collaborators: CloudflareAdminCollaborators = consoleAdminCollaborators,
): Promise<FirstAdministratorResult> {
	const account = parseCloudflareAdminAccount(argv)
	step('Open the installer env file')
	info(`The provisioning key is read from here: ${await openEnvFile(account)}`)
	return runCloudflareAdmin(parseCloudflareAdminArgs(argv, process.env), collaborators)
}
