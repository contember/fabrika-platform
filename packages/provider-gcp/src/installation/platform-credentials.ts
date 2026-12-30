// What the platform's services read on Google Cloud, settled before they are deployed: the installation's choices and
// everything generated for it, kept as one document in Secret Manager, and each service's variables derived from it. The
// names and values are `installation-init`'s, as on every cloud.
//
// - **One document, one version.** It is written whole or not at all, so no run finds half an installation: a document
//   that is there has every credential, and one that is not there means no install got this far. On the other clouds each
//   service reads its own vault; here the cluster's Secrets carry a service's credentials to it (`platform-services.ts`),
//   made from this document by the run, so nothing in the cluster has to read it and no service may.
// - **It outlives the cluster.** The vault key, the database key and IAM's keys exist nowhere else once the cluster's
//   Secrets are gone, and what they seal cannot be opened without them.
// - **What was generated is never made again.** Every run takes it from the secret's version 1, whatever a later version
//   says, so that version must never be disabled or destroyed: a run would stop. A release that adds a generated secret,
//   or replaces one, has to say here which version it is then taken from.
// - **The choices** (the environment's name, the hosts, how people sign in, the mail) are an install's. An upgrade takes
//   them from the newest version, and an install over a document replaces them and keeps the rest. The newest is found by
//   number, because Google's `latest` may lag for hours (`google/secret-manager.ts`).
// - **Everything else is derived on every run**, a service's database URL among it, so nothing derived is stored.
// - **Two runs at once** can each write a version, because Secret Manager has no conditional write. The number Google
//   answers tells a run that another one wrote since it read, and it stops. Of two first installs one gets number 1 and
//   goes on, and the other's credentials are never used. The choices the stopped run wrote stay the newest: the next run
//   takes them, so it has to be the one that is meant.
//
// No value reaches an error: each names the secret, the service or the variable.
//
// `apply.ts` settles them first and gives the `postgres` user its password.

import {
	deployedServiceEnvironment,
	type DeployedServiceInput,
	generateInstallationSecrets,
	type InstallationAuthentication,
	type InstallationEmail,
	type InstallationSecrets,
	installationServiceEnvironment,
	PLATFORM_SERVICE_PORT,
	type PlatformHosts,
	platformOrigin,
	type PlatformService,
	variableKey,
} from '@fabrika/installation-init'
import type { PlatformDatabaseService } from '@fabrika/platform-node/database-setup'
import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import type { SecretManagerClient, SecretVersion } from '../google/secret-manager'
import { checkGcpDatabaseKey } from '../namespace-database'
import { gcpPlatformDatabaseUrl } from './platform-database'
import {
	GCP_DATABASE_KEY,
	GCP_INSTALLATION_HOSTS,
	GCP_PROVIDER_VARIABLES,
	GCP_PROXY_IAM_KEY,
	GCP_PROXY_IAM_URL,
	gcpPlatformModel,
	isGcpSecretVariable,
} from './platform-model'
import type { GcpServiceVariables } from './platform-services'

/** What an install decides. */
export interface GcpInstallationChoices {
	/** The installation's environment name (`ENVIRONMENT`). */
	readonly environment: string
	readonly hosts: PlatformHosts
	/** Whether MCP authoring is on. */
	readonly mcp: boolean
	readonly authentication: InstallationAuthentication
	readonly email: InstallationEmail
}

/** What is made once for an installation. Every field is a credential. */
export interface GcpGeneratedCredentials {
	readonly secrets: InstallationSecrets
	/** What Control derives the passwords of the namespaces' databases from. */
	readonly databaseKey: string
	/** The `postgres` user's of the platform's own database, and each service's there. */
	readonly adminPassword: string
	readonly databasePasswords: Readonly<Record<PlatformDatabaseService, string>>
}

export interface GcpPlatformCredentials {
	readonly choices: GcpInstallationChoices
	readonly generated: GcpGeneratedCredentials
}

const TEXT = z.string().min(1)
const oidcSchema = z.strictObject({
	issuer: TEXT,
	clientId: TEXT,
	clientSecret: TEXT,
	requiredClaims: TEXT.optional(),
	first: z.literal(true).optional(),
	displayName: TEXT.optional(),
})
const emailSignIn = z.strictObject({ audience: z.enum(['external', 'everyone']).optional(), sessionDays: z.number().int().optional() }).optional()
const authenticationSchema = z.union([
	z.strictObject({ passwordEnabled: z.literal(false), oidc: oidcSchema, emailSignIn }),
	z.strictObject({ passwordEnabled: z.literal(true), oidc: oidcSchema, emailSignIn }),
	z.strictObject({ passwordEnabled: z.literal(true), emailSignIn }),
])
const emailSchema = z.union([
	z.strictObject({ kind: z.literal('none') }),
	z.strictObject({ kind: z.literal('provider'), variables: z.record(TEXT, z.string()), secretNames: z.array(TEXT) }),
])
// Strict: a run writes the document back, and would drop a field of a later release that it did not know.
const documentSchema = z.strictObject({
	version: z.literal(1),
	choices: z.strictObject({
		environment: TEXT,
		hosts: z.strictObject({ iam: TEXT, control: TEXT, operations: TEXT }),
		mcp: z.boolean(),
		authentication: authenticationSchema,
		email: emailSchema,
	}),
	generated: z.strictObject({
		secrets: z.strictObject({
			signingKeys: TEXT,
			rpcKey: TEXT,
			proxyKey: TEXT,
			provisioningKey: TEXT,
			operationsSyncKey: TEXT,
			vaultKey: TEXT,
			dataKey: TEXT,
		}),
		databaseKey: TEXT,
		adminPassword: TEXT,
		databasePasswords: z.strictObject({ iam: TEXT, control: TEXT, operations: TEXT }),
	}),
})

/** The document's text: the same for the same credentials. It is one credential as a whole. */
export function encodeGcpCredentials({ choices, generated }: GcpPlatformCredentials): string {
	const { email, hosts: { iam, control, operations } } = choices
	const written = email.kind === 'none'
		? email
		: { kind: email.kind, variables: Object.fromEntries(email.variables), secretNames: [...email.secretNames] }
	const document: z.input<typeof documentSchema> = {
		version: 1,
		choices: { ...choices, hosts: { iam, control, operations }, email: written },
		generated,
	}
	// Read back, which puts the fields into the schema's order and refuses what the next run could not read.
	const parsed = documentSchema.safeParse(document)
	if (!parsed.success) throw new Error(`gcp: the installation's credentials are refused at ${fieldsOf(parsed.error)}`)
	return JSON.stringify(parsed.data)
}

const fieldsOf = (error: z.ZodError): string => [...new Set(error.issues.map((issue) => issue.path.slice(0, 3).join('.')))].join(', ')

/** The credentials in `text`, or an error that names the secret and never what it holds. */
function parseCredentials(secret: string, text: string): GcpPlatformCredentials {
	let document: unknown
	try {
		document = JSON.parse(text)
	} catch {
		document = undefined
	}
	const parsed = documentSchema.safeParse(document)
	if (!parsed.success) throw new Error(`gcp: the secret ${secret} is not an installation's document this release reads`)
	const { choices, generated } = parsed.data
	checkGcpDatabaseKey(generated.databaseKey)
	const { email } = choices
	return {
		choices: {
			...choices,
			email: email.kind === 'none'
				? email
				: { kind: email.kind, variables: new Map(Object.entries(email.variables)), secretNames: new Set(email.secretNames) },
		},
		generated,
	}
}

/** Letters and digits alone, so it stands in a URL as it is, and of every kind a password policy asks for. */
const newPassword = (): string => `Fd1${randomBytes(32).toString('hex')}`

/** Everything a new installation is given. Pure entropy: nothing is kept until it is written. */
export const generateGcpCredentials = (): GcpGeneratedCredentials => ({
	secrets: generateInstallationSecrets(),
	databaseKey: randomBytes(32).toString('hex'),
	adminPassword: newPassword(),
	databasePasswords: { iam: newPassword(), control: newPassword(), operations: newPassword() },
})

export interface GcpCredentialsInput {
	readonly secrets: SecretManagerClient
	/** The secret the module made (`GcpCoordinates.credentialsSecret`). */
	readonly secret: string
	/** What the document is to say: an install's own, or for an upgrade what `readGcpCredentials` answered. */
	readonly choices: GcpInstallationChoices
	/** An install may take away the claims a sign-in must carry (`checkRequiredClaimsKept`). */
	readonly removesRequiredClaims?: boolean
	readonly log: (line: string) => void
	readonly signal?: AbortSignal
	/** What a fresh installation is given; a test's own. */
	readonly generate?: () => GcpGeneratedCredentials
}

/** The secret's first version and its newest, or `null` when it has none. Both are read by their number. */
async function heldVersions(
	{ secrets, secret, signal }: Pick<GcpCredentialsInput, 'secrets' | 'secret' | 'signal'>,
): Promise<{ first: SecretVersion; newest: SecretVersion } | null> {
	const first = await secrets.readVersion(secret, 1, signal)
	if (first === null) return null
	// `latest` may lag, so it only saves reading the versions before it.
	let newest = await secrets.readVersion(secret, 'latest', signal) ?? first
	for (;;) {
		const next = await secrets.readVersion(secret, newest.number + 1, signal)
		if (next === null) return { first, newest }
		newest = next
	}
}

/** The choices of the installation's document, or `null` before an install has written one. */
export async function heldGcpChoices(input: Pick<GcpCredentialsInput, 'secrets' | 'secret' | 'signal'>): Promise<GcpInstallationChoices | null> {
	const versions = await heldVersions(input)
	return versions === null ? null : parseCredentials(input.secret, versions.newest.text).choices
}

/** The credentials the installation has, from its document. Nothing is written; without a document it throws. */
export async function readGcpCredentials(input: Pick<GcpCredentialsInput, 'secrets' | 'secret' | 'signal'>): Promise<GcpPlatformCredentials> {
	const versions = await heldVersions(input)
	if (versions === null) {
		throw new Error(
			`gcp: the secret ${input.secret} is empty. Where the platform was installed before, check the project and restore the secret; run \`install\` only where no install has finished`,
		)
	}
	return {
		choices: parseCredentials(input.secret, versions.newest.text).choices,
		generated: parseCredentials(input.secret, versions.first.text).generated,
	}
}

/** The installation's credentials: the document's, or on the first install new ones, written before anything uses them. */
export async function settleGcpCredentials(input: GcpCredentialsInput): Promise<GcpPlatformCredentials> {
	const { secrets, secret, choices, signal } = input
	const versions = await heldVersions(input)
	const held = versions === null ? null : parseCredentials(secret, versions.newest.text)
	const required = held?.choices.authentication.oidc?.requiredClaims
	if (required !== undefined && choices.authentication.oidc?.requiredClaims === undefined && input.removesRequiredClaims !== true) {
		// The run looked before it asked (`plannedChoices`), so another one named them since.
		throw new Error('gcp: another run named the claims a sign-in must carry meanwhile, and this one would take them away: run it again')
	}
	const generated = versions === null ? (input.generate ?? generateGcpCredentials)() : parseCredentials(secret, versions.first.text).generated
	const settled: GcpPlatformCredentials = { choices, generated }
	const written = encodeGcpCredentials(settled)
	if (held !== null && encodeGcpCredentials(held) === written) return held
	const number = await secrets.addVersion(secret, written, signal)
	if (number !== (versions?.newest.number ?? 0) + 1) {
		throw new Error(`gcp: another run wrote the secret ${secret} at the same time; run again once no other run does`)
	}
	input.log(`gcp: wrote ${held === null ? "the installation's credentials" : "the installation's changed choices"} into the secret ${secret}`)
	return settled
}

export interface GcpVariablesInput {
	readonly credentials: GcpPlatformCredentials
	/** The host of the platform's database, as Google shows it. */
	readonly databaseHost: string
	/** What the services derive from the manifest the proxy's image is built with, of the same hosts. */
	readonly deployed: Pick<DeployedServiceInput, 'controlTableDigest' | 'oauthConfig' | 'operationsOAuthResource'>
}

/** Every variable the installation gives each service, told apart: plain values, credentials and the mail's. */
export function gcpPlatformVariables(input: GcpVariablesInput): Readonly<Record<PlatformService, GcpServiceVariables>> {
	const { choices: { environment, hosts, authentication, email }, generated } = input.credentials
	const placement = { environment, scheme: 'https', hosts, iamUpstream: `iam:${PLATFORM_SERVICE_PORT}` } as const
	const url = (service: PlatformDatabaseService): string => gcpPlatformDatabaseUrl(input.databaseHost, service, generated.databasePasswords[service])
	// The renderer writes a bucket's coordinates itself (`platform-services.ts`).
	const bucket = { bucket: '', accessKeyId: '', secretAccessKey: '', endpoint: '' }
	const installed = installationServiceEnvironment({
		...placement,
		secrets: generated.secrets,
		data: {
			iamDatabase: url('iam'),
			controlDatabase: url('control'),
			operationsDatabase: url('operations'),
			runLogs: bucket,
			operationsBlobs: bucket,
		},
		email,
		authentication,
	})
	const deployed = deployedServiceEnvironment({ ...placement, ...input.deployed, provisioningKey: generated.secrets.provisioningKey })
	const own: Readonly<Record<string, string>> = {
		// A namespace's proxy is outside the platform's namespace, so it asks IAM at its public host.
		[GCP_PROXY_IAM_URL]: platformOrigin('https', hosts.iam),
		[GCP_PROXY_IAM_KEY]: generated.secrets.proxyKey,
		[GCP_DATABASE_KEY]: generated.databaseKey,
		[GCP_INSTALLATION_HOSTS]: [hosts.iam, hosts.control, hosts.operations].join(','),
	}
	const mailNames: ReadonlySet<string> = new Set(email.kind === 'none' ? [] : email.variables.keys())
	const variablesOf = (service: PlatformService): GcpServiceVariables => {
		const model = gcpPlatformModel.services[service].environment
		const declared = new Map(
			[...model, ...GCP_PROVIDER_VARIABLES[service]].filter((variable) => 'name' in variable).map((variable) => [variableKey(variable), variable]),
		)
		const buckets = model.flatMap((variable) => ('bucket' in variable ? [`${variable.prefix}_`] : []))
		const values = new Map<string, string>()
		const secrets = new Map<string, string>()
		const mail = new Map<string, string>()
		for (const [name, value] of [...installed[service], ...deployed[service], ...(service === 'control' ? Object.entries(own) : [])]) {
			if (buckets.some((prefix) => name.startsWith(prefix))) continue
			const variable = declared.get(name)
			if (variable !== undefined) (isGcpSecretVariable(variable) ? secrets : values).set(name, value)
			else if (mailNames.has(name)) mail.set(name, value)
			else throw new Error(`gcp: ${service}'s ${name} is not one the model names`)
		}
		return { values, secrets, mail }
	}
	return { iam: variablesOf('iam'), control: variablesOf('control'), operations: variablesOf('operations'), proxy: variablesOf('proxy') }
}
