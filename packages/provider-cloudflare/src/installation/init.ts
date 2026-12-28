/**
 * `fabrika platform init --provider=cloudflare <account>` — bring up a CF account's fabrika control-plane base.
 * Idempotent + resumable (every captured value lands in the per-account env file `openEnvFile` binds and
 * reloads). The REAL deploy runs in GitHub Actions (the scaffolded pipeline calls `fabrika platform deploy`),
 * so this machine never needs the CF toolchain or docker.
 *
 * It prompts for nothing: every input is a flag or an environment variable (`init-options.ts`). What stays
 * is one confirmation before each step that cannot be taken back, answered by `--yes` when nobody watches.
 *
 * Order: no key in use would be replaced → CF token → account + zones → IAM and email config → scaffold the base repo →
 * generate or resume the keys → write the GitHub Environment → trigger. Secret VALUES flow only into the env
 * file, `gh` over stdin, and child env — never through `log.ts`. GitHub source connections are made later
 * from the console (ADR-0029); init creates no GitHub App.
 */

import { oidcClaimRule, parseOidcRequiredClaims } from '@fabrika/auth-core'
import {
	action,
	branchProtectionCommand,
	configureEnvironment,
	type Confirmations,
	confirmations,
	detail,
	EMAIL_SIGN_IN_DEFAULTS,
	EMAIL_SIGN_IN_ENABLED_VARIABLE,
	EMAIL_SIGN_IN_FOR_VARIABLE,
	type EmailSignInSettings,
	emailSignInVariables,
	type EnvironmentConfig,
	environmentSecretNames,
	environmentVariables,
	generateSigningKeys,
	generateVaultKey,
	ghRepoExists,
	info,
	type InstallationEmail,
	OIDC_REQUIRED_CLAIMS_INPUT,
	ok,
	type ProtectionOutcome,
	randomPxKey,
	randomSecret,
	readRequiredClaims,
	step,
	triggerPlatformWorkflow,
	url,
	warn,
} from '@fabrika/installation-init'
import {
	DATA_JURISDICTION_FILE,
	type DataJurisdictionInForce,
	type DataJurisdictionSetting,
	endOnlyWarns,
	EXCEPTION_WARNING_DAYS,
	exceptionState,
	WORKERS_LOGS,
} from '../data-jurisdiction'
import { NAME_PREFIX_ENV, parseNamePrefix, PLATFORM_NAMES_ENV, type PlatformNameScheme, platformNameScheme } from '../platform-names'
import { CLOSE_HATCH_TITLE, closeHatchLines, cloudflareAdminCommand } from './admin'
import { type CfAccount, type CfZone, findZone, listAccounts, selectAccount, verifyToken } from './cloudflare'
import { envPath, fromEnv, openEnvFile, persistEnv, resumedFromEnvFile } from './envfile'
import { type InitInput, NAME_PREFIX_FLAG, parseInitAccount, parseInitArgs, PLACEHOLDER_OIDC_CLIENT_ID, rerunCommand } from './init-options'
import { readFabrikaRef, type ScaffoldInput, scaffoldPlatformRepo, type ScaffoldResult, statesJurisdiction } from './scaffold'

/** Everything collected before the scaffold + environment write. */
export interface Collected {
	account: string
	accountId: string
	apiToken: string
	controlPlaneDomain: string
	operationsHostname: string
	platformRepo: string
	iamUrl: string
	/** IAM's admin hostname (the host of `iamUrl`) — its Custom Domain + token `iss`. */
	iamHostname: string
	oidcEnabled: boolean
	passwordEnabled: boolean
	/** Signing in by e-mail, every setting stated; absent when it is off. */
	emailSignIn?: Required<EmailSignInSettings>
	/** OIDC provider issuer IAM federates human login to (discovery URL base). */
	oidcIssuer: string
	/** OIDC client id (public). The placeholder constant when the operator deferred real SSO. */
	oidcClientId: string
	/** Email domains admitted as a human at IAM login (self-provisioning allowlist). */
	humanEmailDomains: string[]
	/** The claims every OIDC sign-in's id_token must carry; absent leaves the Environment's variable as it is. */
	oidcRequiredClaims?: string
	/** IAM's mail transport. */
	email: InstallationEmail
	bootstrapAdmins: string[]
	/** The resource names the installation's components take (`ensurePlatformNames`). */
	platformNames: PlatformNameScheme
	/** The resource-name prefix every name of the installation carries (`ensureNamePrefix`); `''` for none. */
	namePrefix: string
}

const ENVIRONMENT_SOURCE: Readonly<Record<string, string | undefined>> = process.env

/** A resume read off an injectable source, with fromEnv's empty-string-is-absent semantics. */
export function readResumeValue(source: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
	const value = source[name]
	return value === undefined || value === '' ? undefined : value
}

/** Everything `runInit` does outside this machine. Each GitHub write is confirmed first. */
export interface InitEffects {
	/** Only decides how the scaffold confirmation is phrased; the scaffold itself re-reads it. */
	repositoryExists(repo: string): Promise<boolean>
	/** The variables the installation's GitHub Environment holds, or null when it does not exist yet. */
	environmentVariables(repo: string, environment: string): Promise<Readonly<Record<string, string>> | null>
	/** The names of the secrets that Environment holds; it throws when they cannot be read. */
	environmentSecretNames(repo: string, environment: string): Promise<readonly string[]>
	listAccounts(token: string): Promise<CfAccount[]>
	/** Best effort: `false` means "could not confirm", never "invalid". */
	verifyToken(token: string, accountId: string): Promise<boolean>
	findZone(token: string, hostname: string): Promise<CfZone | null>
	scaffold(input: ScaffoldInput): Promise<ScaffoldResult>
	configureEnvironment(config: EnvironmentConfig): Promise<void>
	triggerWorkflow(repo: string): Promise<void>
}

export interface InitCollaborators {
	readonly prompts: Confirmations
	readonly effects: InitEffects
}

/** `platform init` from its command line: open the account's env file, parse against it, run. */
export async function initCommand(argv: readonly string[]): Promise<void> {
	const account = parseInitAccount(argv)
	console.log(`\nfabrika platform init — bring up the ${account} Cloudflare control-plane base\n`)
	step('Open the installer env file')
	info(`Every captured value is persisted here (0600, in a 0700 directory) so a re-run resumes: ${await openEnvFile(account)}`)
	const input = parseInitArgs(argv, process.env)
	await runInit(input, consoleInitCollaborators(input))
}

/** Run the full bring-up. The installer env file must already be open (`openEnvFile`). */
export async function runInit(input: InitInput, collaborators: InitCollaborators): Promise<void> {
	await refuseToReplaceKeys(input, collaborators.effects)
	const cfAccount = await verifiedAccount(input, collaborators)
	if (cfAccount === undefined) {
		return
	}
	const collected = await collect(input, cfAccount, collaborators.effects)
	const oidcClientSecret = input.oidc === undefined ? undefined : await ensureOidcClientSecret(input.oidc.clientSecret)
	// A run that stops below leaves what it was given to the next one, which would otherwise generate these anew.
	for (const name of GENERATED_KEYS) {
		const given = fromEnv(name)
		if (given !== undefined) await persistEnv(name, given)
	}

	const { prompts, effects } = collaborators
	const rerun = rerunCommand(input, collected.accountId)

	step('Scaffold the platform repository')
	const exists = await effects.repositoryExists(collected.platformRepo)
	const setting = proposedJurisdiction(input)
	const newInstallation = await isNewInstallation(input, collected.platformRepo, effects)
	if (statesJurisdiction(input.dataJurisdiction, newInstallation)) {
		info(`${DATA_JURISDICTION_FILE} will keep the installation's data in \`${setting.jurisdiction}\`, unless the repository has one already.`)
		for (const { resource, reason, by, until } of setting.exceptions) info(`Its exception ${resource}, until ${until}, by ${by}: ${reason}`)
		if (input.dataJurisdiction === undefined) info('--data-jurisdiction=none declines it.')
	}
	const question = exists
		? `Refresh the platform pipeline on ${collected.platformRepo} and push?`
		: `Create ${collected.platformRepo} (private) on GitHub and push the platform pipeline?`
	if (!(await prompts.confirm(question, true))) {
		action('OPERATOR ACTION — nothing was pushed to GitHub; run init again when ready', [rerun])
		return
	}
	const { dir, branchProtection, dataJurisdiction } = await effects.scaffold({
		repo: collected.platformRepo,
		account: collected.account,
		dir: input.checkout,
		dataJurisdiction: {
			setting,
			newInstallation,
			...(input.dataJurisdiction === undefined ? {} : { chosen: input.dataJurisdiction }),
			...(input.jurisdictionExceptionsUntil === undefined ? {} : { exceptionsUntil: input.jurisdictionExceptionsUntil }),
		},
	})
	reportJurisdiction(dataJurisdiction, mailException(input), dir)

	// Generated after the scaffold: a `gh` login that cannot see the repository reads its Environment as missing and fails above. A
	// key saved before that would count as the installation's own on the next run.
	const vaultKey = await ensureVaultKey()
	const provisioning = await ensureProvisioningKey()
	const operationsSyncKey = await ensureOperationsSyncKey()
	const signingKeys = await ensureSigningKeys()
	const runnerKey = await ensureRunnerKey()
	const dataKey = await ensureDataKey()

	let environmentPolicy: ProtectionOutcome | undefined
	const environment: EnvironmentConfig = {
		repo: collected.platformRepo,
		environment: collected.account,
		onProtection: (outcome) => {
			environmentPolicy = outcome
		},
		...environmentPayload(collected, {
			vaultKey,
			provisioning,
			operationsSyncKey,
			runnerKey,
			dataKey,
			signingKeys,
			...(oidcClientSecret === undefined ? {} : { oidcClientSecret }),
		}),
	}
	info(
		`${Object.keys(environment.secrets).length} secret(s) and ${
			Object.keys(environment.vars).length
		} variable(s) for the ${collected.account} Environment.`,
	)
	if (!(await prompts.confirm(`Write them to the ${collected.account} Environment now (secret VALUES go to GitHub over \`gh\` stdin)?`, true))) {
		action('OPERATOR ACTION — the pipeline cannot run until the Environment holds these; run init again when ready', [rerun])
		return
	}
	await effects.configureEnvironment(environment)

	await triggerDeploy(collected.platformRepo, collaborators)
	finalNotes({
		repo: collected.platformRepo,
		account: collected.account,
		controlPlaneDomain: collected.controlPlaneDomain,
		iamHost: collected.iamHostname,
		dir,
		ref: await readFabrikaRef(dir),
		passwordEnabled: collected.passwordEnabled,
		...(branchProtection === undefined ? {} : { branchProtection }),
		...(environmentPolicy === undefined ? {} : { environmentPolicy }),
	})
}

/** Whether the installation's GitHub Environment holds nothing yet: a repository may be prepared before its first `init`. */
async function isNewInstallation(
	{ account }: Pick<InitInput, 'account'>,
	repo: string,
	effects: Pick<InitEffects, 'environmentVariables' | 'environmentSecretNames'>,
): Promise<boolean> {
	const variables = await effects.environmentVariables(repo, account)
	return Object.keys(variables ?? {}).length === 0 && (await effects.environmentSecretNames(repo, account)).length === 0
}

/** The exception the installation's mail provider needs; undefined without one. */
const mailException = ({ email }: Pick<InitInput, 'email'>): string | undefined =>
	email.kind === 'none' ? undefined : `email:${email.variables.get('FABRIKA_EMAIL_PROVIDER') ?? ''}`

const YEAR_MS = 365 * 86_400_000

/** What a new installation states: `eu`, with an exception for each part of a default installation that may lie outside. */
const proposedJurisdiction = (input: InitInput): DataJurisdictionInForce => {
	const accepted = {
		by: 'the operator who ran fabrika platform init',
		until: input.jurisdictionExceptionsUntil ?? new Date(Date.now() + YEAR_MS).toISOString().slice(0, 10),
	}
	const mail = mailException(input)
	return {
		jurisdiction: 'eu',
		exceptions: [
			{ resource: WORKERS_LOGS, reason: 'Needed to find faults. Cloudflare may store Workers logs outside the EU', ...accepted },
			...(mail === undefined ? [] : [{ resource: mail, reason: 'Sends the mail. Fabrika cannot tell where the provider keeps it', ...accepted }]),
		],
	}
}

/** Says what the repository's jurisdiction means for the logs and the mail, and what the end of an exception does. */
function reportJurisdiction(stated: DataJurisdictionSetting | undefined, mail: string | undefined, dir: string): void {
	if (stated === undefined) {
		info(`The repository has no ${DATA_JURISDICTION_FILE}, so nothing holds the data in a jurisdiction. --data-jurisdiction=eu states one.`)
		return
	}
	if (stated.jurisdiction === null) return
	const now = new Date()
	const ended = stated.exceptions.filter((exception) => !endOnlyWarns(exception.resource) && exceptionState(exception, now) === 'ended')
	const find = (resource: string) => stated.exceptions.find((exception) => exception.resource === resource)
	info(`${DATA_JURISDICTION_FILE} keeps the data in \`${stated.jurisdiction}\`. Traces are off under it.`)
	const logs = find(WORKERS_LOGS)
	info(
		logs === undefined
			? `Workers logs are off: the file holds no exception ${WORKERS_LOGS}.`
			: `Workers logs are on, under an exception until ${logs.until}, and they may lie outside the EU: Cloudflare keeps them in no jurisdiction.`,
	)
	if (stated.exceptions.length > 0) {
		info(
			`A deploy that needs an exception warns from ${EXCEPTION_WARNING_DAYS} days before it ends. After its last day a deploy that needs it is refused, `
				+ `until a commit gives it a later day or deletes it. ${WORKERS_LOGS} alone only warns: deploys go on, and the logs stay on until a commit deletes it.`,
		)
	}
	if (logs !== undefined && exceptionState(logs, now) === 'ended') {
		info(`The exception ${WORKERS_LOGS} ended on ${logs.until}. Every deploy warns until a commit gives it a later day or deletes it.`)
	}
	if (ended.length > 0) {
		action(`OPERATOR ACTION — the deploy is refused until ${DATA_JURISDICTION_FILE} no longer relies on an exception that ended`, [
			...ended.map(({ resource, until }) => `${resource} ended on ${until}: give it a later day, or delete it.`),
			`Commit and push the change (${dir}).`,
		])
	}
	if (mail !== undefined && find(mail) === undefined) {
		action(`OPERATOR ACTION — the deploy refuses the mail provider without an exception in ${DATA_JURISDICTION_FILE}`, [
			`Add one for ${mail} with its reason, by and until, and push (${dir}).`,
		])
	}
}

/** Every key `init` generates when nothing names it. */
const GENERATED_KEYS = [
	'FABRIKA_CONTROL_VAULT_KEY',
	'FABRIKA_IAM_PROVISIONING_KEY',
	'OPERATIONS_SYNC_KEY',
	'FABRIKA_IAM_SIGNING_KEYS',
	'FABRIKA_RUNNER_KEY',
	'FABRIKA_IAM_DATA_KEY',
] as const

/**
 * Stop when the installation's Environment holds a key this run would generate anew: neither the env file nor the run's
 * environment names it. The old value cannot be read back from GitHub, and what it encrypted would be lost.
 */
async function refuseToReplaceKeys(input: Pick<InitInput, 'account' | 'repo'>, effects: Pick<InitEffects, 'environmentSecretNames'>): Promise<void> {
	step('Keys in use')
	const held = new Set(await effects.environmentSecretNames(input.repo, input.account))
	const replaced = GENERATED_KEYS.filter((name) => held.has(name) && fromEnv(name) === undefined)
	if (replaced.length > 0) {
		throw new Error(
			`The ${input.account} Environment on ${input.repo} already holds ${replaced.join(', ')}, and neither the installer env file `
				+ `(${envPath()}) nor this run's environment names ${replaced.length === 1 ? 'it' : 'them'}. A new value would replace the one in use, `
				+ 'and what the old one encrypted or signed could not be read again. Restore that file from the machine that installed, or set '
				+ 'each named variable to the value in use (a new value replaces the key for good), then run init again. Nothing was written.',
		)
	}
	ok('No key in use would be replaced.')
}

/** The real collaborators: a TTY (or `--yes`), the Cloudflare API, `gh` and git. */
export function consoleInitCollaborators(input: InitInput): InitCollaborators {
	return {
		// Before anything is contacted: a run nobody can confirm does not start.
		prompts: confirmations(
			input.unattended,
			process.stdin,
			(line) => info(line),
			'creates or pushes the platform repository, writes its GitHub Environment secrets and triggers the platform workflow',
		),
		effects: {
			repositoryExists: (repo) => ghRepoExists(repo),
			environmentVariables: (repo, environment) => environmentVariables(repo, environment),
			environmentSecretNames: (repo, environment) => environmentSecretNames(repo, environment),
			listAccounts: (token) => listAccounts(token),
			verifyToken: (token, accountId) => verifyToken(token, accountId),
			findZone: (token, hostname) => findZone(token, hostname),
			scaffold: (scaffoldInput) => scaffoldPlatformRepo(scaffoldInput),
			configureEnvironment: (config) => configureEnvironment(config),
			triggerWorkflow: (repo) => triggerPlatformWorkflow(repo),
		},
	}
}

/** Everything `init` generated or fetched, ready to be split into the Environment's two halves. */
export interface GeneratedInstallation {
	readonly vaultKey: string
	readonly provisioning: string
	readonly operationsSyncKey: string
	readonly runnerKey: string
	readonly dataKey: string
	readonly signingKeys: string
	readonly oidcClientSecret?: string
}

/**
 * What the GitHub Environment holds, split by the one rule: a credential is a SECRET, never a variable
 * (a variable value reaches `gh` on argv).
 */
export function environmentPayload(
	collected: Collected,
	generated: GeneratedInstallation,
): { secrets: Record<string, string>; vars: Record<string, string> } {
	const email = collected.email.kind === 'none' ? { secrets: {}, vars: { FABRIKA_EMAIL_PROVIDER: 'none' } } : splitEmail(collected.email)
	return {
		secrets: {
			CLOUDFLARE_ACCOUNT_ID: collected.accountId,
			CLOUDFLARE_API_TOKEN: collected.apiToken,
			FABRIKA_CONTROL_VAULT_KEY: generated.vaultKey,
			FABRIKA_IAM_PROVISIONING_KEY: generated.provisioning,
			OPERATIONS_SYNC_KEY: generated.operationsSyncKey,
			// The shared key the control plane presents to the deploy runner; both Workers take the same value.
			FABRIKA_RUNNER_KEY: generated.runnerKey,
			// IAM Stage 1 native-auth secrets (pushed as IAM Worker secrets by the pipeline).
			FABRIKA_IAM_SIGNING_KEYS: generated.signingKeys,
			// IAM's at-rest key for the values it must read back (a TOTP secret).
			FABRIKA_IAM_DATA_KEY: generated.dataKey,
			...(generated.oidcClientSecret === undefined ? {} : { FABRIKA_IAM_OIDC_CLIENT_SECRET: generated.oidcClientSecret }),
			...email.secrets,
		},
		vars: {
			// First: an Environment that holds anything at all also holds the names its deploys will create.
			[PLATFORM_NAMES_ENV]: collected.platformNames,
			...(collected.namePrefix === '' ? {} : { [NAME_PREFIX_ENV]: collected.namePrefix }),
			FABRIKA_CONTROL_DOMAIN: collected.controlPlaneDomain,
			OPERATIONS_HOSTNAME: collected.operationsHostname,
			FABRIKA_IAM_ISSUER: collected.iamUrl,
			FABRIKA_CONTROL_BOOTSTRAP_ADMINS: JSON.stringify(collected.bootstrapAdmins),
			// IAM Stage 1 non-secret config (read by IAM's fabrika config).
			FABRIKA_IAM_HOSTNAME: collected.iamHostname,
			FABRIKA_IAM_OIDC_ENABLED: String(collected.oidcEnabled),
			FABRIKA_IAM_PASSWORD_ENABLED: String(collected.passwordEnabled),
			// All three every time, when the method is off too: `gh` only adds and replaces variables, so one left unwritten
			// would keep what an earlier run chose.
			...emailSignInVariables(collected.emailSignIn ?? EMAIL_SIGN_IN_DEFAULTS),
			[EMAIL_SIGN_IN_ENABLED_VARIABLE]: String(collected.emailSignIn !== undefined),
			...email.vars,
			...(collected.oidcEnabled
				? {
					FABRIKA_IAM_OIDC_ISSUER: collected.oidcIssuer,
					FABRIKA_IAM_OIDC_CLIENT_ID: collected.oidcClientId,
					FABRIKA_IAM_HUMAN_EMAIL_DOMAINS: JSON.stringify(collected.humanEmailDomains),
				}
				: {}),
			...(collected.oidcRequiredClaims === undefined ? {} : { [OIDC_REQUIRED_CLAIMS_INPUT]: collected.oidcRequiredClaims }),
			// The same first-admin emails admit the operator to IAM itself (its own bootstrap hatch).
			FABRIKA_IAM_BOOTSTRAP_ADMINS: JSON.stringify(collected.bootstrapAdmins),
		},
	}
}

/** The provider's secret variables go to the Environment's secrets, the rest to its variables. */
function splitEmail(email: Extract<InstallationEmail, { kind: 'provider' }>): { secrets: Record<string, string>; vars: Record<string, string> } {
	const secrets: Record<string, string> = {}
	const vars: Record<string, string> = {}
	for (const [name, value] of email.variables) {
		if (email.secretNames.has(name)) secrets[name] = value
		else vars[name] = value
	}
	return { secrets, vars }
}

/**
 * Resolve the account the token deploys into and check the token against it.
 *
 * Returns `undefined` when the operator declines an unverified token: nothing has been written then.
 */
async function verifiedAccount(input: InitInput, { prompts, effects }: InitCollaborators): Promise<CfAccount | undefined> {
	step('Cloudflare API token')
	info("Read from CLOUDFLARE_API_TOKEN. It authenticates the deploy AND becomes the control plane's runtime CLOUDFLARE_API_TOKEN secret.")
	detail(`Resolving the Cloudflare account for this token (${input.apiToken.length} chars)…`)
	// An unreadable list is not fatal: an account-owned token typically cannot list its own account.
	const accounts = await effects.listAccounts(input.apiToken).catch((): CfAccount[] => [])
	const cfAccount = selectAccount(accounts, input.accountId)
	if (await effects.verifyToken(input.apiToken, cfAccount.id)) {
		ok('Token verified (status active).')
	} else {
		warn('Could not pre-verify the token via the Cloudflare API.')
		detail(`Neither account ${cfAccount.id} nor the user endpoint reports the token active. The deploy validates it for real.`)
		if (!(await prompts.confirm('Proceed anyway?', true))) {
			action('OPERATOR ACTION — nothing was written; check CLOUDFLARE_API_TOKEN, then run init again', [rerunCommand(input, cfAccount.id)])
			return undefined
		}
	}
	ok(`Account: ${cfAccount.name} (${cfAccount.id})`)
	await persistEnv('CLOUDFLARE_API_TOKEN', input.apiToken)
	await persistEnv('CLOUDFLARE_ACCOUNT_ID', cfAccount.id)
	return cfAccount
}

/** Warn — never fail — when no zone covers `hostname`: the operator may add it before the deploy. */
async function checkZone(effects: InitEffects, token: string, hostname: string, consequence: string): Promise<void> {
	const zone = await effects.findZone(token, hostname).catch(() => null)
	if (zone === null) {
		warn(`No Cloudflare zone found for ${hostname} — ${consequence}`)
	} else {
		ok(`Zone found: ${zone.name}`)
	}
}

/** Whom signing in by e-mail serves, shown before the first write is confirmed. */
function emailSignInLine(settings: InitInput['emailSignIn']): string {
	if (settings === undefined) return 'Signing in by e-mail: off.'
	const audience = settings.audience === 'everyone'
		? 'everyone, people of the organization too'
		: `external people only (${EMAIL_SIGN_IN_FOR_VARIABLE}=everyone includes people of the organization)`
	return `Signing in by e-mail: on for ${audience}; a sign-in lasts ${settings.sessionDays} day(s) after the last visit.`
}

/** Check the hosts against the account's zones and persist the resumable selections. */
async function collect(input: InitInput, cfAccount: CfAccount, effects: InitEffects): Promise<Collected> {
	step('Account details')
	ok(`Platform repo: ${input.repo}`)
	ok(`fabrika control-plane domain: ${input.hosts.control}`)
	await checkZone(effects, input.apiToken, input.hosts.control, 'a custom-domain bind would fail. Add the zone before the deploy.')
	ok(`Operations ingest domain: ${input.hosts.operations}`)
	await checkZone(effects, input.apiToken, input.hosts.operations, 'the Operations custom-domain bind would fail.')
	if (input.bootstrapAdmins.length === 0) {
		warn('No first admin (--admins / FABRIKA_CONTROL_BOOTSTRAP_ADMINS): nobody is admitted through the escape hatch.')
	} else {
		ok(`First admins: ${input.bootstrapAdmins.join(', ')}`)
	}

	step('IAM auth config (Stage 1)')
	ok(`IAM hostname: ${input.hosts.iam}`)
	const oidc = input.oidc
	await persistEnv('FABRIKA_IAM_OIDC_ENABLED', String(oidc !== undefined))
	await persistEnv('FABRIKA_IAM_PASSWORD_ENABLED', String(input.passwordEnabled))
	await persistEnv(EMAIL_SIGN_IN_ENABLED_VARIABLE, String(input.emailSignIn !== undefined))
	// Its settings are not saved: the next run would read them back as its own, and a wider audience would outlive the run that chose it.
	ok(emailSignInLine(input.emailSignIn))
	if (oidc !== undefined) {
		await persistEnv('FABRIKA_IAM_OIDC_ISSUER', oidc.issuer)
		if (oidc.clientId === PLACEHOLDER_OIDC_CLIENT_ID) {
			warn('Placeholder OIDC — human SSO login is inert until you set real FABRIKA_IAM_OIDC_CLIENT_ID + _SECRET.')
		}
		await persistEnv('FABRIKA_IAM_OIDC_CLIENT_ID', oidc.clientId)
	}
	await ensureEmailSettings(input.email)
	// One read of the Environment serves both: the names and the prefix an existing installation was created with.
	let variables: ReturnType<InitEffects['environmentVariables']> | undefined
	const environment = { environmentVariables: (repo: string, name: string) => (variables ??= effects.environmentVariables(repo, name)) }
	const requiredClaims = await ensureRequiredClaims(input, input.requiredClaims, environment)
	const platformNames = await ensurePlatformNames(input, ENVIRONMENT_SOURCE, environment)
	const namePrefix = await ensureNamePrefix(input, environment)

	return {
		account: input.account,
		accountId: cfAccount.id,
		apiToken: input.apiToken,
		controlPlaneDomain: input.hosts.control,
		operationsHostname: input.hosts.operations,
		platformRepo: input.repo,
		iamUrl: `https://${input.hosts.iam}`,
		iamHostname: input.hosts.iam,
		oidcEnabled: oidc !== undefined,
		passwordEnabled: input.passwordEnabled,
		...(input.emailSignIn === undefined ? {} : { emailSignIn: input.emailSignIn }),
		oidcIssuer: oidc?.issuer ?? '',
		oidcClientId: oidc?.clientId ?? '',
		humanEmailDomains: oidc === undefined ? [] : [...oidc.humanEmailDomains],
		...(requiredClaims === undefined ? {} : { oidcRequiredClaims: requiredClaims }),
		email: input.email,
		bootstrapAdmins: [...input.bootstrapAdmins],
		platformNames,
		namePrefix,
	}
}

/**
 * The claims an OIDC sign-in must carry (`FABRIKA_IAM_OIDC_REQUIRED_CLAIMS`), to write to the Environment; `undefined`
 * leaves its variable as it is. Claims this run's own environment names replace whatever the Environment holds. Ones an
 * earlier run saved may be older than the Environment's (an organization taken off the list there) or newer (a run that
 * stopped before it wrote them), so where the two differ the run is refused and the operator names the ones that hold.
 * Where they agree nothing is written, so a change made in the Environment while this run goes on stays.
 */
export async function ensureRequiredClaims(
	input: Pick<InitInput, 'account' | 'repo'>,
	asked: string | undefined,
	effects: Pick<InitEffects, 'environmentVariables'>,
): Promise<string | undefined> {
	if (asked === undefined || resumedFromEnvFile(OIDC_REQUIRED_CLAIMS_INPUT)) {
		const variables = await effects.environmentVariables(input.repo, input.account)
		const where = `the ${input.account} Environment on ${input.repo}`
		const held = heldClaims(variables?.[OIDC_REQUIRED_CLAIMS_INPUT], where)
		if (held !== undefined && (asked === undefined || oidcClaimRule(parseOidcRequiredClaims(held)) === oidcClaimRule(parseOidcRequiredClaims(asked)))) {
			ok(`Claims a sign-in must carry: as ${where} has them.`)
			return undefined
		}
		if (asked === undefined) return undefined
		if (held !== undefined) {
			throw new Error(
				`${OIDC_REQUIRED_CLAIMS_INPUT} differs between the installer env file and ${where}. `
					+ 'Set it in the environment of this run to the claims a sign-in must carry; both then take that value.',
			)
		}
	}
	await persistEnv(OIDC_REQUIRED_CLAIMS_INPUT, asked)
	ok(`Claims a sign-in must carry: ${[...parseOidcRequiredClaims(asked).keys()].join(', ')}.`)
	return asked
}

/** The claims the Environment holds, checked as this run's own are. */
function heldClaims(value: string | undefined, where: string): string | undefined {
	try {
		return readRequiredClaims({ [OIDC_REQUIRED_CLAIMS_INPUT]: value }).requiredClaims
	} catch (error) {
		const why = error instanceof Error ? error.message : 'it cannot be read'
		throw new Error(`In ${where}, ${why}. Set ${OIDC_REQUIRED_CLAIMS_INPUT} in the environment of this run to replace it.`)
	}
}

/**
 * The resource-name prefix of this installation (`FABRIKA_CLOUDFLARE_NAME_PREFIX`). A new installation takes the one
 * asked for. One that exists keeps the prefix it was created with, none when its Environment holds none: its live
 * Workers, databases, buckets and queues carry those names, so a run that asks for another is refused.
 */
export async function ensureNamePrefix(
	input: Pick<InitInput, 'account' | 'repo' | 'namePrefix'>,
	effects: Pick<InitEffects, 'environmentVariables'>,
): Promise<string> {
	step('Resource-name prefix')
	const existing = await effects.environmentVariables(input.repo, input.account)
	// An Environment that holds anything belongs to an installation; without the variable it has no prefix.
	const recorded = existing === null || Object.keys(existing).length === 0 ? undefined : parseNamePrefix(existing[NAME_PREFIX_ENV])
	if (recorded !== undefined && recorded !== input.namePrefix) {
		throw new Error(
			`The ${input.account} Environment on ${input.repo} names the resource-name prefix \`${recorded}\`, but this run asks for \`${input.namePrefix}\`. `
				+ `Pass ${NAME_PREFIX_FLAG}=${recorded} (or set ${NAME_PREFIX_ENV} to it): the deployed resources carry that prefix.`,
		)
	}
	await persistEnv(NAME_PREFIX_ENV, input.namePrefix)
	ok(
		input.namePrefix === ''
			? 'Resource-name prefix: none.'
			: `Resource-name prefix: ${input.namePrefix} (every name is ${input.namePrefix}<env>-<name>).`,
	)
	return input.namePrefix
}

/**
 * The resource names of this installation (`FABRIKA_CLOUDFLARE_NAMES`). A new installation takes `fabrika`. One that
 * exists keeps the names it was created with, and one created before the switch existed keeps `legacy`: a rename would
 * leave its live database, buckets and queues behind under the old names.
 */
export async function ensurePlatformNames(
	input: Pick<InitInput, 'account' | 'repo'>,
	source: Readonly<Record<string, string | undefined>>,
	effects: Pick<InitEffects, 'environmentVariables'>,
): Promise<PlatformNameScheme> {
	step('Resource names')
	const saved = readResumeValue(source, PLATFORM_NAMES_ENV)
	const fromFile = saved === undefined ? undefined : platformNameScheme({ [PLATFORM_NAMES_ENV]: saved })
	const existing = await effects.environmentVariables(input.repo, input.account)
	// An Environment that holds anything belongs to an installation; without the switch it predates it.
	const fromEnvironment = existing === null || Object.keys(existing).length === 0 ? undefined : platformNameScheme(existing)
	if (fromFile !== undefined && fromEnvironment !== undefined && fromFile !== fromEnvironment) {
		throw new Error(
			`The installer env file names the resources \`${fromFile}\`, but the ${input.account} Environment on ${input.repo} \`${fromEnvironment}\`. `
				+ `Set ${PLATFORM_NAMES_ENV} in the env file to the Environment's value: the deployed resources carry those names.`,
		)
	}
	const scheme = fromFile ?? fromEnvironment ?? 'fabrika'
	await persistEnv(PLATFORM_NAMES_ENV, scheme)
	ok(scheme === 'fabrika' ? 'Resource names: fabrika-*.' : 'Resource names: legacy (vozka-*, propustka-*), as this installation was created.')
	return scheme
}

/**
 * Generate the M4 vault KEK: 32 random bytes, base64. It lives nowhere else (never in D1 or logs), so
 * losing it is unrecoverable. Persist it locally and tell the operator where to secure it.
 */
interface VaultKeyDependencies {
	readonly source: Readonly<Record<string, string | undefined>>
	persist(name: string, value: string): Promise<void>
	generate(): string
	created(message: string, details: string[]): void
}

const vaultKeyDependencies: VaultKeyDependencies = {
	source: ENVIRONMENT_SOURCE,
	persist: persistEnv,
	generate: generateVaultKey,
	created: action,
}

export async function ensureVaultKey(dependencies: VaultKeyDependencies = vaultKeyDependencies): Promise<string> {
	step('Generate the vault master key (FABRIKA_CONTROL_VAULT_KEY)')
	const existing = readResumeValue(dependencies.source, 'FABRIKA_CONTROL_VAULT_KEY')
	if (existing !== undefined) {
		await dependencies.persist('FABRIKA_CONTROL_VAULT_KEY', existing)
		ok('Reusing FABRIKA_CONTROL_VAULT_KEY from the installer env file (resume).')
		return existing
	}
	const key = dependencies.generate()
	await dependencies.persist('FABRIKA_CONTROL_VAULT_KEY', key)
	dependencies.created('SAVED to the installer env file — copy it to your password manager; the vault KEK is unrecoverable if lost', [
		"It is the master key for fabrika's encrypted secret vault.",
		'The value is intentionally not printed.',
	])
	return key
}

/**
 * Generate the operator-side provisioning key (the "seeded key"): a single opaque `px_` bearer, stored
 * once. IAM Stage 1 SEEDS it (the `FABRIKA_IAM_PROVISIONING_KEY` secret — `resolveCaller` admits a
 * bearer matching it as a synthetic admin) and fabrika Stage 2 USES it to authenticate schema reconciles.
 * The same `px_` key a Zerops installation generates (`randomPxKey`, 256 bits). An operator who already has
 * one can pre-set `FABRIKA_IAM_PROVISIONING_KEY` in env and init reuses it.
 */
async function ensureProvisioningKey(): Promise<string> {
	step('Provisioning key (FABRIKA_IAM_PROVISIONING_KEY)')
	const existing = readResumeValue(ENVIRONMENT_SOURCE, 'FABRIKA_IAM_PROVISIONING_KEY')
	if (existing !== undefined) {
		await persistEnv('FABRIKA_IAM_PROVISIONING_KEY', existing)
		ok('Reusing the provisioning key from the installer env file (resume).')
		return existing
	}
	const key = randomPxKey()
	await persistEnv('FABRIKA_IAM_PROVISIONING_KEY', key)
	ok('Provisioning key generated + saved to the installer env file.')
	detail('IAM Stage 1 seeds this as an admin credential; the control plane reconciles with it in Stage 2.')
	return key
}

async function ensureOperationsSyncKey(): Promise<string> {
	step('Operations catalog key (OPERATIONS_SYNC_KEY)')
	const existing = fromEnv('OPERATIONS_SYNC_KEY')
	if (existing !== undefined) {
		await persistEnv('OPERATIONS_SYNC_KEY', existing)
		ok('Reusing OPERATIONS_SYNC_KEY from the installer env file (resume).')
		return existing
	}
	const key = randomSecret()
	await persistEnv('OPERATIONS_SYNC_KEY', key)
	ok('Operations catalog key generated + saved to the installer env file.')
	return key
}

/**
 * Generate the runner key: the shared 256-bit bearer the control plane presents to the deploy executor,
 * whose service binding alone proves nothing about the caller. The SAME value is pushed to both Workers,
 * so it must be durable — a resumed init reuses it rather than rolling half the pair.
 */
export async function ensureRunnerKey(): Promise<string> {
	step('Runner key (FABRIKA_RUNNER_KEY)')
	const existing = readResumeValue(ENVIRONMENT_SOURCE, 'FABRIKA_RUNNER_KEY')
	if (existing !== undefined) {
		await persistEnv('FABRIKA_RUNNER_KEY', existing)
		ok('Reusing FABRIKA_RUNNER_KEY from the installer env file (resume).')
		return existing
	}
	const key = randomSecret()
	await persistEnv('FABRIKA_RUNNER_KEY', key)
	ok('Runner key generated + saved to the installer env file.')
	detail('The pipeline pushes it to the control plane and the deploy runner as a Worker secret.')
	return key
}

/**
 * Generate IAM's data key: the 256-bit key that seals each administrator's TOTP secret at rest. Durable like the
 * vault key — a new value cannot open what the old one sealed — so a resumed init reuses it.
 */
export async function ensureDataKey(): Promise<string> {
	step('IAM data key (FABRIKA_IAM_DATA_KEY)')
	const existing = readResumeValue(ENVIRONMENT_SOURCE, 'FABRIKA_IAM_DATA_KEY')
	if (existing !== undefined) {
		await persistEnv('FABRIKA_IAM_DATA_KEY', existing)
		ok('Reusing FABRIKA_IAM_DATA_KEY from the installer env file (resume).')
		return existing
	}
	const key = generateVaultKey()
	await persistEnv('FABRIKA_IAM_DATA_KEY', key)
	ok('IAM data key generated + saved to the installer env file.')
	detail('The pipeline pushes it to IAM as a Worker secret.')
	return key
}

/**
 * Generate IAM's token-signing key (Stage 1): a JSON array with one ES256 private JWK. IAM
 * signs every token it issues with index 0 and publishes the public half in its JWKS. Stored once
 * (`FABRIKA_IAM_SIGNING_KEYS`) and pushed as an IAM Worker secret by Stage 1. Resume-safe; it must be
 * DURABLE — rotating it invalidates every live token (so we never regenerate when one already exists).
 */
async function ensureSigningKeys(): Promise<string> {
	step('Generate the IAM signing key (FABRIKA_IAM_SIGNING_KEYS)')
	const existing = readResumeValue(ENVIRONMENT_SOURCE, 'FABRIKA_IAM_SIGNING_KEYS')
	if (existing !== undefined) {
		await persistEnv('FABRIKA_IAM_SIGNING_KEYS', existing)
		ok('Reusing FABRIKA_IAM_SIGNING_KEYS from the installer env file (resume).')
		return existing
	}
	const keys = generateSigningKeys()
	await persistEnv('FABRIKA_IAM_SIGNING_KEYS', keys)
	ok('IAM signing key generated (1 × ES256) + saved to the installer env file.')
	return keys
}

/**
 * Persist IAM's OIDC client secret (Stage 1) — the real one from the environment, or the placeholder
 * paired with the placeholder client id — so a re-run reuses it. NEVER logged.
 */
async function ensureOidcClientSecret(value: string): Promise<string> {
	step('IAM OIDC client secret (FABRIKA_IAM_OIDC_CLIENT_SECRET)')
	await persistEnv('FABRIKA_IAM_OIDC_CLIENT_SECRET', value)
	ok('OIDC client secret saved to the installer env file.')
	return value
}

/** Persist every mail setting, credentials included, so a re-run reuses them; logs names, never a value. */
async function ensureEmailSettings(email: InstallationEmail): Promise<void> {
	if (email.kind === 'none') {
		await persistEnv('FABRIKA_EMAIL_PROVIDER', 'none')
		return
	}
	for (const [name, value] of email.variables) await persistEnv(name, value)
	ok(`Mail transport saved to the installer env file: ${[...email.variables.keys()].join(', ')}.`)
}

/** Trigger the platform workflow (each deploy builds the runner image into this account's registry). */
async function triggerDeploy(repo: string, { prompts, effects }: InitCollaborators): Promise<void> {
	step('Trigger the platform deploy (GitHub Actions)')
	info('GitHub Actions runs the real deploy — fabrika runner then control plane. Each run builds the runner')
	info('container image into this account (CI has docker); this machine deploys nothing.')
	if (!(await prompts.confirm(`Run the platform workflow on ${repo} now?`, true))) {
		action('OPERATOR ACTION — run it when ready', [
			`gh workflow run platform.yml --repo ${repo}`,
			`or: ${url(`https://github.com/${repo}/actions`)} → platform → Run workflow`,
		])
		return
	}
	await effects.triggerWorkflow(repo)
	ok('Platform workflow triggered.')
	detail(`Watch: ${url(`https://github.com/${repo}/actions`)}   (or: gh run watch --repo ${repo})`)
}

/** What the closing summary reports beyond the repository itself. */
export interface FinalNotes {
	readonly repo: string
	readonly account: string
	readonly controlPlaneDomain: string
	/** IAM's public hostname, which `platform admin` names. */
	readonly iamHost: string
	readonly dir: string
	readonly ref: string
	readonly passwordEnabled: boolean
	/** Absent when the repository already existed, so this run did not touch its protection. */
	readonly branchProtection?: ProtectionOutcome
	readonly environmentPolicy?: ProtectionOutcome
}

/** Closing notes: the checkout, the env file, what is protected, the escape hatch, and what runs in CI. */
export function finalNotes(notes: FinalNotes): void {
	const { repo, account, controlPlaneDomain, dir, ref, passwordEnabled } = notes
	step('Done')
	ok(`Base repo: ${repo} (pinned fabrika ref: ${ref})`)
	ok(`Local checkout: ${dir}`)
	ok(`Installer env file (0600): ${envPath()}`)
	reportProtection('Branch protection on main', notes.branchProtection, 'not checked')
	reportEnvironmentPolicy(repo, notes.environmentPolicy, notes.branchProtection)
	info('The fabrika control plane came up with the bootstrap-admin escape hatch OPEN (FABRIKA_CONTROL_BOOTSTRAP_ADMINS and')
	info('FABRIKA_IAM_BOOTSTRAP_ADMINS set). The hatch is your only admission until IAM grants you its admin role.')
	action(CLOSE_HATCH_TITLE, [
		'1. Once the workflow has deployed IAM, grant yourself the cross-app admin role (it reads the provisioning key from',
		`   the installer env file): ${cloudflareAdminCommand(account, notes.iamHost)}`,
		'2. Only after it reports the grant, close the hatch. Closing it first leaves the installation without an administrator.',
		...closeHatchLines(repo, account).map((line) => `   ${line}`),
		'3. Authorization is then fully IAM-owned.',
	])
	info('Every application repository, a public one too, needs a GitHub App connected in Control: Control reads no source anonymously.')
	action('OPERATOR ACTION — connect GitHub source in Control once the deploy is live', [url(`https://${controlPlaneDomain}/settings/source`)])
	if (passwordEnabled) {
		action('OPERATOR ACTION — enroll the first password user through IAM provisioning', [
			'Password enrollment is provisioning-backed; the installer does not print or invent an administrative credential.',
			'Use the IAM admin surface after the first provisioning-backed administrator is available.',
		])
	}
}

/** One line per hardening rule: applied, or what is open and the command that closes it. */
function reportProtection(label: string, outcome: ProtectionOutcome | undefined, absent: string): void {
	if (outcome === undefined) {
		info(`${label}: ${absent}.`)
		return
	}
	if (outcome.applied) {
		ok(`${label}: applied.`)
		return
	}
	warn(`${label}: NOT applied (${outcome.reason ?? 'refused'}).`)
	detail(`Apply it later: ${outcome.command}`)
}

/**
 * `protected_branches` admits every branch that carries no protection rule, so the Environment policy is
 * worth nothing until `main` is protected. Never report the policy as sufficient on its own.
 */
function reportEnvironmentPolicy(repo: string, policy: ProtectionOutcome | undefined, branch: ProtectionOutcome | undefined): void {
	const label = 'Environment deployment-branch policy'
	if (policy?.applied === true && branch?.applied !== true) {
		warn(`${label}: applied, but it restricts nothing until main carries a protection rule.`)
		detail(`Protect main first: ${branch?.command ?? branchProtectionCommand(repo)}`)
		return
	}
	reportProtection(label, policy, 'not attempted')
}
