// The installation's default mail transport, which Control hands an application whose job declares `mailer:
// 'installation'`. Control reads it from its own environment and copies it into the deploy: it never writes IAM's copy.

import { type ContractArtifact, JOB_SITE_PREFIX, platformTransportVariables } from '@fabrika/auth-core'
import {
	EMAIL_PROVIDER_VARIABLE,
	EmailDeliveryError,
	type EmailEnvironment,
	type EmailProviderRegistry,
	type EmailTransportConfig,
	NO_EMAIL_PROVIDER,
	readEmailTransportConfig,
} from '@fabrika/email'
import { CLOUDFLARE_BINDING_EMAIL_PROVIDER } from '@fabrika/email/cloudflare-binding'
import { PLATFORM_EMAIL_PROVIDER } from '@fabrika/email/platform'
import { builtinEmailProviderSince } from '@fabrika/email/providers'
import { comparePrecedence, compareReleases, parseRelease, type Release } from './approval/readers'

/** The installation's default transport: what Control hands an application whose job declares mailer 'installation'. */
export interface InstallationMailTransport {
	/** `FABRIKA_EMAIL_*` by name. */
	readonly variables: Readonly<Record<string, string>>
	readonly secretNames: ReadonlySet<string>
}

/**
 * What Control's own `FABRIKA_EMAIL_*` say. `none` is a valid state: the application deploys and its jobs see no mail.
 * `invalid` keeps Control running and refuses only the deploys that need the transport.
 */
export type InstallationMail =
	| { readonly kind: 'none' }
	| { readonly kind: 'transport'; readonly transport: InstallationMailTransport }
	/** `reason` names variables, never a value; `remedy` is the composition's operator step that fixes the transport. */
	| { readonly kind: 'invalid'; readonly reason: string; readonly remedy: string }

export const NO_INSTALLATION_MAIL: InstallationMail = Object.freeze({ kind: 'none' })

const SENDER_VARIABLES = [EMAIL_PROVIDER_VARIABLE, 'FABRIKA_EMAIL_FROM', 'FABRIKA_EMAIL_FROM_NAME']

/** The operator step on Zerops, where the set is a service variable of `iam` and `control`. */
export const ZEROPS_MAIL_REMEDY =
	"set FABRIKA_EMAIL_* on both iam and control: see `fabrika platform guide --provider=zerops`, 'Set or rotate the mail transport', then restart control and deploy again"

/** The operator step on AWS, whose installation guide is not written yet: Control's task reads the set at start. */
export const AWS_MAIL_REMEDY = "set FABRIKA_EMAIL_* in Control's task definition on AWS, then restart Control and deploy again"

/** The operator step on Azure, whose installation guide is not written yet: Control's container reads the set at start. */
export const AZURE_MAIL_REMEDY = "set FABRIKA_EMAIL_* on Control's container app on Azure, then restart Control and deploy again"

/** The operator step on Google Cloud, whose installation guide is not written yet: Control's container reads the set at start. */
export const GCP_MAIL_REMEDY = "set FABRIKA_EMAIL_* on Control's Deployment on Google Cloud, then restart Control and deploy again"

/** The operator step on Cloudflare, where the installation's GitHub Environment holds the set and its workflow deploys Control. */
export const CLOUDFLARE_MAIL_REMEDY =
	"correct FABRIKA_EMAIL_* in the installation's GitHub Environment (re-run `fabrika platform init --provider=cloudflare` with the transport), re-run its platform workflow so Control's Worker holds the set, then deploy again"

/** `remedy` is what an invalid transport's refusal tells the operator to do: each composition names its own. */
export function readInstallationMail(env: EmailEnvironment, registry: EmailProviderRegistry, remedy: string): InstallationMail {
	let config: EmailTransportConfig
	try {
		config = readEmailTransportConfig(env, registry)
	} catch (error) {
		if (!(error instanceof EmailDeliveryError)) throw error
		return { kind: 'invalid', reason: error.message, remedy }
	}
	if (config.kind === 'none') return NO_INSTALLATION_MAIL
	const variables: Record<string, string> = {}
	const secretNames = new Set<string>()
	for (const name of [...SENDER_VARIABLES, ...config.variables.map((variable) => variable.name)]) {
		const value = env[name]
		if (value !== undefined && value !== '') variables[name] = value
	}
	for (const variable of config.variables) {
		if (variable.secret && variables[variable.name] !== undefined) secretNames.add(variable.name)
	}
	return { kind: 'transport', transport: { variables, secretNames } }
}

/** Sorted names of the approved contract's jobs that declare mailer 'installation'. */
export function installationMailJobs(artifact: ContractArtifact | null): string[] {
	return Object.entries(artifact?.declared ?? {})
		.filter(([site, reach]) => site.startsWith(JOB_SITE_PREFIX) && reach.mailer === 'installation')
		.map(([site]) => site.slice(JOB_SITE_PREFIX.length))
		.sort()
}

/**
 * The variables a deploy hands: the transport, or `FABRIKA_EMAIL_PROVIDER=none` for an installation without one, so the
 * application tells "no mail here" from a variable that never reached it. Throws the refusal for an invalid transport,
 * and for a provider the application's framework release (`framework`, absent for a snapshot read before Control
 * recorded one) does not hold: it would build its sender from its own registry and fail to boot.
 */
export function installationMailEnvironment(
	mail: InstallationMail,
	artifact: ContractArtifact | null,
	framework: string | undefined,
): Readonly<Record<string, string>> {
	const jobs = installationMailJobs(artifact)
	if (jobs.length === 0) return {}
	if (mail.kind === 'none') return { [EMAIL_PROVIDER_VARIABLE]: NO_EMAIL_PROVIDER }
	const names = jobs.map((job) => `\`${job}\``).join(', ')
	const subject = `the contract's ${
		jobs.length === 1 ? `job ${names} sends` : `jobs ${names} send`
	} mail through the installation (mailer: 'installation')`
	if (mail.kind === 'invalid') {
		throw new Error(`${subject}, and Control's mail transport is invalid: ${mail.reason}; ${mail.remedy}`)
	}
	const provider = mail.transport.variables[EMAIL_PROVIDER_VARIABLE] ?? ''
	if (provider === CLOUDFLARE_BINDING_EMAIL_PROVIDER) {
		// The binding belongs to the platform's Workers: there is no credential to copy into the application's deploy.
		const reason = predatesRelay(framework)
			? `${
				framework === undefined ? 'the framework release this version was read with' : `framework ${framework}, which this version pins,`
			} predates the platform's mail relay. Raise the application's @fabrika/* pin to ${PLATFORM_MAIL_SINCE.text} or newer`
			: 'this Control runs no mail relay. Deploy Control with its mail queue and content bucket, or choose another provider for the installation'
		throw new Error(
			`${subject}, and the installation's provider \`${provider}\` sends only from the platform's Workers, so an application reaches it through the relay alone; ${reason}`,
		)
	}
	const since = providerSince(provider)
	if (since !== undefined && !holdsRelease(framework, since)) {
		const pinned = framework === undefined ? 'the framework release this version was read with' : `framework ${framework}, which this version pins`
		throw new Error(
			`${subject}, and the installation's provider \`${provider}\` is unknown to ${pinned}: it needs ${since.text} or newer. Raise the application's @fabrika/* pin, or choose another provider for the installation`,
		)
	}
	return mail.transport.variables
}

/**
 * The first release that holds a built-in provider; undefined when every release holds it, and for a provider only a
 * local composition registers.
 */
function providerSince(provider: string): Release | undefined {
	const since = Object.entries(builtinEmailProviderSince).find(([name]) => name === provider)?.[1]
	return since === undefined || since === null ? undefined : (parseRelease(since) ?? undefined)
}

/**
 * A snapshot that records no release predates every provider with a `since`. A `since` without a prerelease admits every
 * prerelease of its version; one with a prerelease (a provider added between two prereleases) admits only the later ones.
 */
function holdsRelease(framework: string | undefined, since: Release): boolean {
	const release = framework === undefined ? null : parseRelease(framework)
	if (release === null) return false
	return (since.text.includes('-') ? comparePrecedence(release, since) : compareReleases(release, since)) >= 0
}

/** The secret values a deploy handed, for the run log to redact. */
export function installationMailSecrets(mail: InstallationMail, handed: Readonly<Record<string, string>>): string[] {
	if (mail.kind !== 'transport') return []
	return [...mail.transport.secretNames].map((name) => handed[name] ?? '')
}

/** The first framework release whose `ctx.mail` sends through the platform's relay (`FABRIKA_EMAIL_PROVIDER=platform`). */
const PLATFORM_MAIL_SINCE: Release = { text: '0.7.0', major: 0, minor: 7, patch: 0 }

/**
 * Whether a deploy hands the application the relay instead of the installation's credential: a job declares mailer
 * 'installation' and the approved snapshot's framework release reads `FABRIKA_EMAIL_PROVIDER=platform`. A snapshot
 * without a release was read before Control recorded one, so it is an older application.
 */
export function relaysInstallationMail(artifact: ContractArtifact | null, framework: string | undefined): boolean {
	return installationMailJobs(artifact).length > 0 && !predatesRelay(framework)
}

function predatesRelay(framework: string | undefined): boolean {
	const release = framework === undefined ? null : parseRelease(framework)
	return release === null || compareReleases(release, PLATFORM_MAIL_SINCE) < 0
}

/** The parts of an access snapshot that decide which mail transport its deploy hands. */
export interface MailCustodyVersion {
	readonly contract: ContractArtifact | null
	readonly framework?: string | undefined
}

/** A version whose release predates the relay, with a job that declares mailer 'installation', holds the provider credential. */
function holdsMailCredential(version: MailCustodyVersion): boolean {
	return installationMailJobs(version.contract).length > 0 && predatesRelay(version.framework)
}

/**
 * Why `candidate` may not be published to an environment that holds `held` (its published version and the version that
 * runs), or null. Only an environment where one of them already held the installation's provider credential keeps that
 * custody (ADR-0064 §5), so pinning a release before the relay gains it for no new environment, job or downgrade. The
 * line names only a release the release pattern admitted.
 */
export function mailCustodyRefusal(held: readonly MailCustodyVersion[], candidate: MailCustodyVersion): string | null {
	if (!holdsMailCredential(candidate) || held.some(holdsMailCredential)) return null
	const jobs = installationMailJobs(candidate.contract).length
	const release = candidate.framework === undefined
		? 'the framework release this version was read with predates'
		: `framework ${candidate.framework}, which this version pins, predates`
	return `the contract has ${
		jobs === 1 ? 'a job that sends' : `${jobs} jobs that send`
	} mail through the installation (mailer: 'installation'), and ${release} the platform's mail relay: it would hold the installation's provider credential, which neither this environment's published version nor the one it runs holds. Raise the application's @fabrika/* pin to ${PLATFORM_MAIL_SINCE.text} or newer`
}

/**
 * Where an application reaches the relay: Control's public origin. An application namespace is a project of its own,
 * with no private network to Control's (ADR-0014). Throws the refusal when Control names no public origin.
 */
export function platformMailOrigin(controlOrigin: string | undefined): string {
	if (controlOrigin === undefined) {
		throw new Error(
			"the contract's jobs send mail through the installation's relay, and Control names no public origin for the application to reach it on (it needs FABRIKA_CONTROL_DOMAIN)",
		)
	}
	return controlOrigin
}

/**
 * The variables of the relay: no provider, the relay's origin and the environment's key. The relay holds what it cannot
 * send, so Control hands them whether or not its own transport is valid. A dry run issues no key.
 */
export function platformMailEnvironment(origin: string, key: string | null): Readonly<Record<string, string>> {
	const variables = platformTransportVariables('mail')
	return {
		[EMAIL_PROVIDER_VARIABLE]: PLATFORM_EMAIL_PROVIDER,
		[variables.url]: origin,
		...(key === null ? {} : { [variables.key]: key }),
	}
}
