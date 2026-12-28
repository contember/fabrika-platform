// The CLI surface of `fabrika platform init --provider=cloudflare`, parsed once.
//
// Every CREDENTIAL comes from the environment and only from the environment; everything else may come
// from a flag OR the environment variable beside it, flag first. The variables are the names the
// account's GitHub Environment carries, and the installer env file resumes into them. Nothing here
// prompts — a missing required value is an error naming both the flag and the variable — so a
// pipeline or an agent drives init end to end. Its confirmations stay, answered by `--yes`.

import {
	checkedOidcIssuer,
	CHECKOUT_FLAG,
	type CommandEnv,
	EMAIL_FLAGS,
	EMAIL_SIGN_IN_DEFAULTS,
	EMAIL_SIGN_IN_ENABLED_VARIABLE,
	type EmailSignInSettings,
	emailSignInVariables,
	type InstallationEmail,
	OIDC_CLIENT_ID_FLAG,
	OIDC_CLIENT_ID_INPUT,
	OIDC_CLIENT_SECRET_INPUT,
	OIDC_ISSUER_FLAG,
	OIDC_ISSUER_INPUT,
	readAuthMethods,
	readEnv,
	readFlag,
	readInstallationEmail,
	readRequiredClaims,
	refuseFlags,
	requiredSetting,
	requireMailForEmailSignIn,
	setting,
	shellWord,
	sidecarCheckoutDir,
	UNATTENDED_FLAG,
} from '@fabrika/installation-init'
import { z } from 'zod'
import { DATA_JURISDICTIONS, type DataJurisdiction, isDataJurisdiction, isDay } from '../data-jurisdiction'
import { cloudflareEmailProviders } from '../email'
import { NAME_PREFIX_ENV, parseNamePrefix } from '../platform-names'

/** The flag beside `NAME_PREFIX_ENV`. */
export const NAME_PREFIX_FLAG = '--name-prefix'

const DATA_JURISDICTION_FLAG = '--data-jurisdiction'
const EXCEPTIONS_UNTIL_FLAG = '--jurisdiction-exceptions-until'

/** `none` declines the jurisdiction a new installation gets otherwise. */
export type DataJurisdictionChoice = DataJurisdiction | 'none'

/**
 * Placeholder OIDC — the client id an operator gets by naming none, to bring the base up BEFORE wiring
 * a real SSO provider. IAM boots, machine auth and the bootstrap-admin hatch work; only human SSO login
 * is inert until a real `FABRIKA_IAM_OIDC_CLIENT_ID`/`_SECRET` replace these. The issuer stays a real
 * discoverable host so IAM's OIDC discovery doesn't fail at boot.
 */
export const PLACEHOLDER_OIDC_CLIENT_ID = 'placeholder.apps.googleusercontent.com'
export const PLACEHOLDER_OIDC_CLIENT_SECRET = 'placeholder-oidc-client-secret-rotate-when-sso-wired'
const DEFAULT_OIDC_ISSUER = 'https://accounts.google.com'

export interface OidcInput {
	readonly issuer: string
	/** `PLACEHOLDER_OIDC_CLIENT_ID` when the operator deferred real SSO. */
	readonly clientId: string
	/** Environment only. The placeholder secret pairs with the placeholder client id. */
	readonly clientSecret: string
	/** Email domains admitted as a human at IAM login (self-provisioning allowlist). */
	readonly humanEmailDomains: readonly string[]
}

/** Every input `runInit` takes from the operator. */
export interface InitInput {
	/** Names the GitHub Environment, the installer env file, the default repository and checkout. */
	readonly account: string
	/** Absent: the one account the token can act on. */
	readonly accountId?: string
	/** The Cloudflare account API token. Environment only. */
	readonly apiToken: string
	readonly repo: string
	/** The absolute local checkout directory of `repo`. */
	readonly checkout: string
	readonly hosts: { readonly control: string; readonly operations: string; readonly iam: string }
	/**
	 * The resource-name prefix (`--name-prefix`, `FABRIKA_CLOUDFLARE_NAME_PREFIX`) that keeps this installation's names apart
	 * from another one's in the same account; `''` for none. An existing installation keeps its own (`ensureNamePrefix`).
	 */
	readonly namePrefix: string
	/** Absent when OIDC login is not enabled. */
	readonly oidc?: OidcInput
	/**
	 * The claims every OIDC sign-in's id_token must carry, as the Environment stores them. Environment only; absent for
	 * none. Read with OIDC off as well: IAM reads the Environment's value then too, and refuses one it cannot read.
	 */
	readonly requiredClaims?: string
	readonly passwordEnabled: boolean
	/**
	 * Signing in by e-mail beside them, with every setting stated: one the run's environment leaves out is its default here,
	 * whatever an earlier run chose. Absent when the method is off.
	 */
	readonly emailSignIn?: Required<EmailSignInSettings>
	/** IAM's mail transport; the provider's variables come from the environment only. */
	readonly email: InstallationEmail
	/** First-admin emails for the escape hatch, admitted to both control and IAM. */
	readonly bootstrapAdmins: readonly string[]
	/** `--data-jurisdiction` (ADR-0113). Absent: a new installation states `eu`, and an existing one is left as it is. */
	readonly dataJurisdiction?: DataJurisdictionChoice
	/** `--jurisdiction-exceptions-until`: the last day (UTC) of the exceptions init writes; absent, a year from the run. */
	readonly jurisdictionExceptionsUntil?: string
	/** `--yes`: answer every confirmation yes. */
	readonly unattended: boolean
}

const FLAGS = [
	'--account-id',
	'--repo',
	'--console-host',
	'--operations-host',
	'--iam-host',
	'--admins',
	'--auth-methods',
	'--oidc-issuer',
	'--oidc-client-id',
	'--human-email-domains',
	NAME_PREFIX_FLAG,
	DATA_JURISDICTION_FLAG,
	EXCEPTIONS_UNTIL_FLAG,
	...EMAIL_FLAGS,
	CHECKOUT_FLAG,
] as const

const REPO_PATTERN = /^[^/\s]+\/[^/\s]+$/

const assertKnownArguments = (argv: readonly string[]): void => {
	for (const arg of argv) {
		if (arg === UNATTENDED_FLAG || !arg.startsWith('-')) {
			continue
		}
		const name = arg.split('=')[0] ?? arg
		if (!FLAGS.some((flag) => flag === name) || !arg.includes('=')) {
			throw new Error(
				`unexpected argument \`${name}\`${
					arg.includes('=') ? ' (its value is not shown)' : ''
				}. Credentials are read from the environment and have no flag; run `
					+ '`fabrika platform init --provider=cloudflare --help` for the surface',
			)
		}
	}
}

/**
 * The account name, after refusing any argument init does not know.
 *
 * Read on its own because the installer env file is named after it, and that file has to be loaded
 * before the rest is parsed: a resumed run reads its earlier answers from it.
 */
export const parseInitAccount = (argv: readonly string[]): string => {
	assertKnownArguments(argv)
	const positional = argv.filter((arg) => !arg.startsWith('-')).map((arg) => arg.trim())
	if (positional.length > 1) {
		throw new Error('unexpected second positional argument (its value is not shown): name ONE account')
	}
	const account = positional[0]
	if (account === undefined || account === '') {
		throw new Error('Cloudflare installation init requires an account name, for example `fabrika platform init --provider=cloudflare acme`')
	}
	return account
}

/** A credential, with the one message that says why there is no flag for it. */
const credential = (env: CommandEnv, variable: string, what: string): string => {
	const value = readEnv(env, variable)
	if (value === undefined) {
		throw new Error(`${variable} is required: ${what}. It has no flag — a credential on a command line lands in logs and shell history`)
	}
	return value
}

/** A bare hostname: no scheme, path, port or credentials. */
export const checkedHost = (value: string, flag: string, variable: string): string => {
	const host = value.toLowerCase()
	const parsed = URL.canParse(`https://${host}`) ? new URL(`https://${host}`) : undefined
	if (parsed === undefined || parsed.hostname !== host || parsed.pathname !== '/' || !host.includes('.')) {
		throw new Error(`${flag} / ${variable} must be a bare hostname such as iam.example.com, not \`${value}\``)
	}
	return host
}

const requiredHost = (argv: readonly string[], env: CommandEnv, flag: string, variable: string): string =>
	checkedHost(requiredSetting(setting(argv, env, flag, variable), flag, variable), flag, variable)

const listSchema = z.array(z.string())

/** A comma-separated list, or the JSON array the GitHub Environment stores under the same variable. */
const parseList = (raw: string | undefined, flag: string, variable: string): string[] => {
	if (raw === undefined) return []
	if (!raw.startsWith('[')) return raw.split(',').map((item) => item.trim()).filter((item) => item !== '')
	let decoded: unknown
	try {
		decoded = JSON.parse(raw)
	} catch {
		decoded = undefined
	}
	const parsed = listSchema.safeParse(decoded)
	if (!parsed.success) {
		throw new Error(`${flag} / ${variable} must be a comma-separated list or a JSON array of strings`)
	}
	return parsed.data.map((item) => item.trim()).filter((item) => item !== '')
}

const readOidc = (argv: readonly string[], env: CommandEnv): OidcInput => {
	const issuer = checkedOidcIssuer(setting(argv, env, OIDC_ISSUER_FLAG, OIDC_ISSUER_INPUT) ?? DEFAULT_OIDC_ISSUER)
	const clientId = setting(argv, env, OIDC_CLIENT_ID_FLAG, OIDC_CLIENT_ID_INPUT) ?? PLACEHOLDER_OIDC_CLIENT_ID
	const humanEmailDomains = parseList(
		setting(argv, env, '--human-email-domains', 'FABRIKA_IAM_HUMAN_EMAIL_DOMAINS'),
		'--human-email-domains',
		'FABRIKA_IAM_HUMAN_EMAIL_DOMAINS',
	)
	if (clientId === PLACEHOLDER_OIDC_CLIENT_ID) {
		return {
			issuer,
			clientId,
			clientSecret: readEnv(env, OIDC_CLIENT_SECRET_INPUT) ?? PLACEHOLDER_OIDC_CLIENT_SECRET,
			humanEmailDomains,
		}
	}
	const clientSecret = credential(env, OIDC_CLIENT_SECRET_INPUT, `the OIDC client secret for client ${clientId}`)
	if (clientSecret === PLACEHOLDER_OIDC_CLIENT_SECRET) {
		throw new Error(
			`${OIDC_CLIENT_SECRET_INPUT} still holds the placeholder secret, but client ${clientId} is a real one. `
				+ 'Set the real secret in the environment',
		)
	}
	return { issuer, clientId, clientSecret, humanEmailDomains }
}

const readDataJurisdiction = (argv: readonly string[]): DataJurisdictionChoice | undefined => {
	const value = readFlag(argv, DATA_JURISDICTION_FLAG)
	if (value === undefined || value === 'none' || isDataJurisdiction(value)) return value
	throw new Error(`${DATA_JURISDICTION_FLAG} must be one of ${DATA_JURISDICTIONS.join(', ')}, none`)
}

const readExceptionsUntil = (argv: readonly string[]): string | undefined => {
	const value = readFlag(argv, EXCEPTIONS_UNTIL_FLAG)
	if (value === undefined) return undefined
	if (!isDay(value) || value < new Date().toISOString().slice(0, 10)) {
		throw new Error(`${EXCEPTIONS_UNTIL_FLAG} must be a day such as 2027-06-30, today or later`)
	}
	return value
}

const readRepo = (argv: readonly string[], account: string): string => {
	const repo = readFlag(argv, '--repo')
	if (repo === undefined) {
		return `${account}/fabrika-platform`
	}
	if (!REPO_PATTERN.test(repo)) {
		throw new Error(`\`${repo}\` is not a <owner>/<name> repository`)
	}
	return repo
}

/**
 * Parse the command's arguments and environment into the one input `runInit` takes.
 *
 * `env` must already hold the installer env file's values (`openEnvFile`), so a resumed run reuses them.
 */
export const parseInitArgs = (argv: readonly string[], env: CommandEnv, cwd: string = process.cwd()): InitInput => {
	const account = parseInitAccount(argv)
	const methods = readAuthMethods(argv, env)
	const email = readInstallationEmail(argv, env, { registry: cloudflareEmailProviders, required: true })
	requireMailForEmailSignIn(methods.emailSignIn, email)
	const accountId = setting(argv, env, '--account-id', 'CLOUDFLARE_ACCOUNT_ID')
	if (!methods.oidcEnabled) {
		refuseFlags(argv, ['--oidc-issuer', '--oidc-client-id', '--human-email-domains'], 'OIDC is not among the IAM authentication methods')
	}
	// Checked here, so a value Operations would refuse stops the run before it writes anything.
	const operationsSyncKey = readEnv(env, 'OPERATIONS_SYNC_KEY')
	if (operationsSyncKey !== undefined && operationsSyncKey.length < 32) throw new Error('OPERATIONS_SYNC_KEY must be at least 32 characters.')
	const dataJurisdiction = readDataJurisdiction(argv)
	if (dataJurisdiction === 'none') refuseFlags(argv, [EXCEPTIONS_UNTIL_FLAG], 'an installation without a data jurisdiction has no exceptions')
	const exceptionsUntil = readExceptionsUntil(argv)
	return {
		account,
		apiToken: credential(env, 'CLOUDFLARE_API_TOKEN', "the Cloudflare account API token; it also becomes the control plane's runtime token"),
		repo: readRepo(argv, account),
		checkout: sidecarCheckoutDir(readFlag(argv, CHECKOUT_FLAG), `fabrika-platform-${account}`, cwd),
		hosts: {
			control: requiredHost(argv, env, '--console-host', 'FABRIKA_CONTROL_DOMAIN'),
			operations: requiredHost(argv, env, '--operations-host', 'OPERATIONS_HOSTNAME'),
			iam: requiredHost(argv, env, '--iam-host', 'FABRIKA_IAM_HOSTNAME'),
		},
		namePrefix: parseNamePrefix(setting(argv, env, NAME_PREFIX_FLAG, NAME_PREFIX_ENV)),
		passwordEnabled: methods.passwordEnabled,
		email,
		bootstrapAdmins: parseList(
			setting(argv, env, '--admins', 'FABRIKA_CONTROL_BOOTSTRAP_ADMINS'),
			'--admins',
			'FABRIKA_CONTROL_BOOTSTRAP_ADMINS',
		),
		unattended: argv.includes(UNATTENDED_FLAG),
		...(methods.oidcEnabled ? { oidc: readOidc(argv, env) } : {}),
		...(methods.emailSignIn === undefined ? {} : { emailSignIn: { ...EMAIL_SIGN_IN_DEFAULTS, ...methods.emailSignIn } }),
		...readRequiredClaims(env),
		...(accountId === undefined ? {} : { accountId }),
		...(dataJurisdiction === undefined ? {} : { dataJurisdiction }),
		...(exceptionsUntil === undefined ? {} : { jurisdictionExceptionsUntil: exceptionsUntil }),
	}
}

const EMAIL_FLAG_VARIABLES = [
	{ flag: '--email-provider', variable: 'FABRIKA_EMAIL_PROVIDER' },
	{ flag: '--email-from', variable: 'FABRIKA_EMAIL_FROM' },
	{ flag: '--email-from-name', variable: 'FABRIKA_EMAIL_FROM_NAME' },
] as const

/** The mail flags that repeat `email`; the provider's own variables stay in the environment. */
const emailFlags = (email: InstallationEmail): string[] => {
	if (email.kind === 'none') return ['--email-provider=none']
	return EMAIL_FLAG_VARIABLES.flatMap(({ flag, variable }) => {
		const value = email.variables.get(variable)
		return value === undefined ? [] : [`${flag}=${value}`]
	})
}

/** The value of `--auth-methods` that repeats `input`. */
const authMethodsValue = ({ oidc, passwordEnabled, emailSignIn }: InitInput): string =>
	[...(oidc === undefined ? [] : ['oidc']), ...(passwordEnabled ? ['password'] : []), ...(emailSignIn === undefined ? [] : ['email'])].join(',')

/** The e-mail method's settings as assignments before the command: they have no flag, and the installer env file does not keep them. */
const emailSignInAssignments = (settings: InitInput['emailSignIn']): string[] =>
	Object.entries(emailSignInVariables(settings))
		.filter(([name]) => name !== EMAIL_SIGN_IN_ENABLED_VARIABLE)
		.map(([name, value]) => `${name}=${value}`)

/** The command that repeats this run, with every value but the credentials, which stay in the environment. */
export const rerunCommand = (input: InitInput, accountId: string): string =>
	[
		...emailSignInAssignments(input.emailSignIn),
		'fabrika platform init --provider=cloudflare',
		...[
			input.account,
			`--account-id=${accountId}`,
			`--repo=${input.repo}`,
			`--console-host=${input.hosts.control}`,
			`--operations-host=${input.hosts.operations}`,
			`--iam-host=${input.hosts.iam}`,
			...(input.namePrefix === '' ? [] : [`${NAME_PREFIX_FLAG}=${input.namePrefix}`]),
			...(input.dataJurisdiction === undefined ? [] : [`${DATA_JURISDICTION_FLAG}=${input.dataJurisdiction}`]),
			...(input.jurisdictionExceptionsUntil === undefined ? [] : [`${EXCEPTIONS_UNTIL_FLAG}=${input.jurisdictionExceptionsUntil}`]),
			`--auth-methods=${authMethodsValue(input)}`,
			...(input.oidc === undefined ? [] : [
				`--oidc-issuer=${input.oidc.issuer}`,
				...(input.oidc.clientId === PLACEHOLDER_OIDC_CLIENT_ID ? [] : [`--oidc-client-id=${input.oidc.clientId}`]),
				...(input.oidc.humanEmailDomains.length === 0 ? [] : [`--human-email-domains=${input.oidc.humanEmailDomains.join(',')}`]),
			]),
			...emailFlags(input.email),
			...(input.bootstrapAdmins.length === 0 ? [] : [`--admins=${input.bootstrapAdmins.join(',')}`]),
			`${CHECKOUT_FLAG}=${input.checkout}`,
		].map(shellWord),
	].join(' ')
