// What the Azure provider persists through Control (ADR-0011): an application environment's target, its artifact, a
// namespace's target and a run's checkpoint, each a versioned `ProviderEnvelope` payload under Control's 16 KiB
// (`MAX_PROVIDER_STATE_BYTES`). Every decode is strict: a payload with a field this release does not know is refused,
// not dropped. Coordinates only, never a credential (the composition holds those for a live run).
//
// UNVERIFIED: the identifier forms below follow Microsoft's published references (the resource naming rules and the
// REST references of Container Apps and Container Registry); none was checked against a subscription. Where the
// reference allows more than Fabrika ever writes (a resource group's parentheses, a registry's upper case), the form
// here is the narrower one the installation creates.

import { type JsonValue, MAX_PROVIDER_STATE_BYTES, type ProviderCodec } from '@fabrika/provider-contract'
import { z } from 'zod'
// A subscription's id and a resource group's name are segments of every request's path, so their forms are the
// Resource Manager client's: one rule for what is stored and what is sent.
import { REGISTRY, RUN_ID } from './azure/acr'
import { RESOURCE_GROUP, SUBSCRIPTION_ID } from './azure/arm'
import { SUBNET_PREFIX } from './azure/placement'
import { DOMAIN, VERIFICATION_ID } from './azure/platform-edge'
import { DATABASE_SKU } from './azure/postgres'

/** The provider id an envelope and an authored config carry. */
export const AZURE_PROVIDER = 'azure'

/** A location's name as Resource Manager spells it: `germanywestcentral`, `westeurope`, `eastus2`. */
const LOCATION = /^[a-z][a-z0-9]{1,31}$/
/**
 * A Container Apps environment's name as the installation creates one: lowercase letters, digits and single hyphens, a
 * letter first, a letter or digit last, 2 to 32 (the rule of a container app's name, narrower than an environment's).
 */
const MANAGED_ENVIRONMENT = /^(?=.{2,32}$)[a-z](?:-?[a-z0-9])+$/
/** A job execution's name: its job's name and a suffix Container Apps adds, a container app's characters, at most 63. */
const JOB_EXECUTION = /^(?=.{2,63}$)[a-z](?:-?[a-z0-9])+$/
/** A caller-chosen token: a lowercase UUID. */
const TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** The contract digest the framework computes: `sha256:<64 hex>`. */
const CONTRACT_DIGEST = /^sha256:[0-9a-f]{64}$/
/** `<owner>/<name>` of a GitHub repository, lowercased, and a full commit of it. */
export const GITHUB_REPOSITORY = /^[a-z0-9][a-z0-9._-]{0,99}\/[a-z0-9][a-z0-9._-]{0,99}$/
export const COMMIT_SHA = /^[0-9a-f]{40}$/
/** A sha256 in lowercase hex, and the same as an image's digest. */
const SHA256 = /^[0-9a-f]{64}$/
const IMAGE_DIGEST = /^sha256:[0-9a-f]{64}$/
/** An error code of Azure's or of its client. */
const REASON = /^[A-Za-z0-9_.-]{1,128}$/
/** Fields that are recorded together. */
const allOrNone = (...fields: readonly unknown[]): boolean => fields.every((field) => field === undefined) || !fields.includes(undefined)
/** The contract's health endpoint: an absolute path the framework serves. */
const HEALTH_PATH = /^\/[A-Za-z0-9._~/-]{0,255}$/

/** Whether `path` is a contract health endpoint as the artifact holds it: the form above, with no `.` or `..` segment. */
export function isHealthPath(path: string): boolean {
	return HEALTH_PATH.test(path) && !path.split('/').some((segment) => segment === '.' || segment === '..')
}

/**
 * Where one application environment runs: the installation's subscription, resource group, location and registry, all
 * installation-wide, so the composition can replace a registrant's target with its own and refuse a stored one that
 * differs. Nothing of one environment's own is named here: its container app, its migration job and its image
 * repository are derived from its application id and environment, so no registration can name another environment's
 * (the AWS provider's lesson, `awsEnvironmentResources`). Nor is the Container Apps environment it runs in, which is
 * its namespace's (`AzureNamespaceTarget.managedEnvironment`): a deploy reads it from the namespace placement, so no
 * registration can put an application inside another namespace's network boundary.
 */
export interface AzureAppTarget {
	readonly subscriptionId: string
	readonly resourceGroup: string
	readonly location: string
	readonly registry: string
}

/** What a registration records about a contract application: its contract alone, no manifest file. */
export interface AzureAppArtifact {
	readonly contractDigest: string
	readonly healthPath: string
}

/** How a namespace is sized: one shared database server for every application, or one per application. */
export type AzureNamespaceSizing = 'cheap' | 'full'

/**
 * A namespace: the Container Apps environment, in its own subnet, that holds its proxy and its applications (ADR-0014).
 * The environment is the boundary: an application with internal ingress is reachable from every app of its environment
 * and from nothing outside it.
 */
export interface AzureNamespaceTarget {
	readonly subscriptionId: string
	readonly resourceGroup: string
	readonly location: string
	readonly managedEnvironment: string
	readonly sizing: AzureNamespaceSizing
	/**
	 * The address prefix of the namespace's own subnet in the installation's network, which its operator chose at its
	 * plan. Absent only in a target no namespace step made; the namespace capability provisions none without it.
	 */
	readonly subnetPrefix?: string
	/**
	 * The namespace's pinned proxy source (ADR-0045): `<owner>/<name>` of the installation's public platform repository
	 * and a full commit of it. Absent only where `subnetPrefix` is.
	 */
	readonly proxyRepository?: string
	readonly proxyCommitSha?: string
	/**
	 * The proxy build in flight, recorded once the registry named its run: the tag of its image, the sha256 of the
	 * manifest it is built with, and the run. `scheduleRun` takes no idempotency token, so one whose answer was lost is
	 * recorded nowhere: another build is started, and the lost one's image runs nowhere.
	 */
	readonly proxyBuildToken?: string
	readonly proxyBuildManifestSha256?: string
	readonly proxyRunId?: string
	/** The last image built, by digest, and the sha256 of its manifest. */
	readonly proxyImageDigest?: string
	readonly proxyImageManifestSha256?: string
	/**
	 * The proxy's revision, recorded before the app is put to it: what it is made of (`azureProxyAppFingerprint`) and the
	 * token its suffix derives from (`azureRevisionSuffix`). Cleared once it failed.
	 */
	readonly proxyAppFingerprint?: string
	readonly proxyAppToken?: string
	/** What the DNS records of the namespace's hosts hold: its environment's generated domain and verification code. */
	readonly proxyDomain?: string
	readonly proxyVerificationId?: string
	/** The size of the namespace's database server, chosen at the plan; the smallest one when absent. */
	readonly databaseSku?: string
	/** The namespace's database server: asked for, or seen serving. Absent while no member has needed one. */
	readonly databaseState?: 'requested' | 'ready'
	/** Why the last pass left the namespace without a usable server: Azure's code, or an `AzureDatabaseRefusal`. */
	readonly databaseRefusal?: string
	/** The members' hosts as the last pass left them, for the operator to read; no pass decides by it. */
	readonly proxyHosts?: readonly AzureProxyHost[]
}

/**
 * Where one host of a namespace's proxy stands: waiting for its DNS `records`, on the app and waiting for its
 * `certificate`, `served` over HTTPS, `refused` by Azure (`reason` is its code), or with a certificate that `failed`.
 */
export interface AzureProxyHost {
	readonly host: string
	readonly state: 'records' | 'certificate' | 'served' | 'refused' | 'failed'
	readonly reason?: string
}

/**
 * A run's progress (ADR-0044). An id Azure hands back exists only after the call that started the work, so a crash or a
 * lost lease between the answer and the write would leave a successor unable to tell "never submitted" from
 * "submitted, id lost". Each submitting call therefore has a caller-chosen value recorded before it:
 *
 * - `buildToken`, written before `scheduleRun`: the tag of the image the run pushes, and the name of the source it
 *   builds from. `runId` once the registry answered. `scheduleRun` takes no idempotency token, so a successor that
 *   finds the token without a `runId` never schedules a second one, and cannot find the first either (a run names
 *   nothing of its request until it has pushed): the deploy fails, and the image the lost run may push runs nowhere.
 * - `migrationRequested`, written before the migration job's `start`; `jobExecution` once Container Apps answered with
 *   the execution's name. `start` takes no token either: a start that named no execution fails the deploy.
 * - `appUpdateRequested`, written before the container app's PUT. The PUT names its revision `<app>--<suffix>` with a
 *   suffix derived from `buildToken`, so the checkpoint holds no suffix: a successor derives it again and reads that
 *   revision by its name instead of putting again.
 *
 * UNVERIFIED: how a lost `scheduleRun` or `start` is found again comes from the REST references; the deploy steps
 * settle the recovery against a fake of each answer, and a live subscription settles the rest.
 */
export interface AzureRunCheckpoint {
	readonly buildToken?: string
	readonly runId?: string
	readonly migrationRequested?: true
	readonly jobExecution?: string
	readonly appUpdateRequested?: true
}

const appTargetSchema = z.object({
	subscriptionId: z.string().regex(SUBSCRIPTION_ID),
	resourceGroup: z.string().regex(RESOURCE_GROUP),
	location: z.string().regex(LOCATION),
	registry: z.string().regex(REGISTRY),
}).strict()

/**
 * The artifact's version: the envelope's, and the `manifestVersion` of the manifest `fabrika app register` sends, which
 * labels the envelope with it as for every provider.
 */
export const AZURE_APP_ARTIFACT_VERSION = 1

const appArtifactSchema = z.object({
	// The sent manifest's label, the envelope's version again: read, and answered by neither `decode` nor `encode`.
	manifestVersion: z.literal(AZURE_APP_ARTIFACT_VERSION).optional(),
	contractDigest: z.string().regex(CONTRACT_DIGEST),
	healthPath: z.string().refine(isHealthPath),
}).strict()

const namespaceTargetSchema = z.object({
	subscriptionId: z.string().regex(SUBSCRIPTION_ID),
	resourceGroup: z.string().regex(RESOURCE_GROUP),
	location: z.string().regex(LOCATION),
	managedEnvironment: z.string().regex(MANAGED_ENVIRONMENT),
	sizing: z.enum(['cheap', 'full']),
	subnetPrefix: z.string().regex(SUBNET_PREFIX).optional(),
	proxyRepository: z.string().regex(GITHUB_REPOSITORY).optional(),
	proxyCommitSha: z.string().regex(COMMIT_SHA).optional(),
	proxyBuildToken: z.string().regex(TOKEN).optional(),
	proxyBuildManifestSha256: z.string().regex(SHA256).optional(),
	proxyRunId: z.string().regex(RUN_ID).optional(),
	proxyImageDigest: z.string().regex(IMAGE_DIGEST).optional(),
	proxyImageManifestSha256: z.string().regex(SHA256).optional(),
	proxyAppFingerprint: z.string().regex(SHA256).optional(),
	proxyAppToken: z.string().regex(TOKEN).optional(),
	proxyDomain: z.string().regex(DOMAIN).optional(),
	proxyVerificationId: z.string().regex(VERIFICATION_ID).optional(),
	databaseSku: z.string().regex(DATABASE_SKU).optional(),
	databaseState: z.enum(['requested', 'ready']).optional(),
	databaseRefusal: z.string().regex(REASON).optional(),
	proxyHosts: z.array(
		z.object({
			host: z.string().regex(DOMAIN),
			state: z.enum(['records', 'certificate', 'served', 'refused', 'failed']),
			reason: z.string().regex(REASON).optional(),
		}).strict(),
	).max(100).optional(),
}).strict().refine((target) => allOrNone(target.proxyRepository, target.proxyCommitSha), {
	message: 'the proxy source is a repository and a commit',
	path: ['proxyCommitSha'],
}).refine((target) => allOrNone(target.proxyBuildToken, target.proxyBuildManifestSha256, target.proxyRunId), {
	message: 'a proxy build is its token, its manifest and its run',
	path: ['proxyRunId'],
}).refine((target) => allOrNone(target.proxyImageDigest, target.proxyImageManifestSha256), {
	message: 'a proxy image is its digest and its manifest',
	path: ['proxyImageDigest'],
}).refine((target) => allOrNone(target.proxyAppFingerprint, target.proxyAppToken), {
	message: 'a proxy revision is its fingerprint and its token',
	path: ['proxyAppToken'],
}).refine((target) => allOrNone(target.proxyDomain, target.proxyVerificationId), {
	message: "the hosts' records are read together",
	path: ['proxyVerificationId'],
})

const runCheckpointSchema = z.object({
	buildToken: z.string().regex(TOKEN).optional(),
	runId: z.string().regex(RUN_ID).optional(),
	migrationRequested: z.literal(true).optional(),
	jobExecution: z.string().regex(JOB_EXECUTION).optional(),
	appUpdateRequested: z.literal(true).optional(),
}).strict().refine((checkpoint) => checkpoint.runId === undefined || checkpoint.buildToken !== undefined, {
	message: "a run's id is recorded after its token",
	path: ['buildToken'],
}).refine((checkpoint) => checkpoint.jobExecution === undefined || checkpoint.migrationRequested === true, {
	message: "a migration's execution is recorded after its request",
	path: ['migrationRequested'],
}).refine((checkpoint) => checkpoint.appUpdateRequested === undefined || checkpoint.buildToken !== undefined, {
	message: "the container app's update is recorded after the build's token",
	path: ['buildToken'],
})

// The helpers below and the two contract forms above are copies of the AWS provider's. Neither private provider can
// hold a shared copy; with a third provider it belongs in `@fabrika/provider-contract`, beside `ProviderCodec`, so
// the rule "an issue names a field, never a value" has one home.

/** The fields an issue names: its path, or for an unknown field the field's own name (a name, never a value). */
function issueFields(issue: z.ZodIssue): readonly string[] {
	if (issue.code === 'unrecognized_keys') return issue.keys
	const path = issue.path.join('.')
	return [path === '' ? '(root)' : path]
}

/** A flat record's JSON: its fields that are set. */
function flatJson(value: Readonly<Record<string, string | true | undefined>>): Record<string, JsonValue> {
	const encoded: Record<string, JsonValue> = {}
	for (const [key, field] of Object.entries(value)) {
		if (field !== undefined) encoded[key] = field
	}
	return encoded
}

/** Parses `value` with `schema`, naming the fields of an issue (never a value), and refuses one above Control's limit. */
function strictParse<T>(kind: string, schema: z.ZodType<T>): (value: unknown) => T {
	return (value: unknown): T => {
		const parsed = schema.safeParse(value)
		if (!parsed.success) {
			// The issues name fields only; a value is never quoted.
			const fields = [...new Set(parsed.error.issues.flatMap(issueFields))].join(', ')
			throw new Error(`the Azure ${kind} is not one this provider reads (${fields})`)
		}
		if (new TextEncoder().encode(JSON.stringify(parsed.data)).byteLength > MAX_PROVIDER_STATE_BYTES) {
			throw new Error(`the Azure ${kind} is larger than Control stores (${MAX_PROVIDER_STATE_BYTES} bytes)`)
		}
		return parsed.data
	}
}

/** A codec over `schema` whose encoding is the parsed value itself, refused above Control's limit either way. */
function strictCodec<T extends Readonly<Record<string, string | true | undefined>>>(kind: string, schema: z.ZodType<T>): ProviderCodec<T> {
	const parse = strictParse(kind, schema)
	return { version: 1, encode: (value): JsonValue => flatJson(parse(value)), decode: (payload) => parse(payload) }
}

export const azureAppTargetCodec: ProviderCodec<AzureAppTarget> = strictCodec('target', appTargetSchema)

const parseAppArtifact = strictParse('artifact', appArtifactSchema)
/**
 * Flat as the others; the manifest's `manifestVersion` is read and answered by neither direction. A stored artifact
 * holds none once the registration is re-encoded (`normalizeRegistration`, which the control step adds).
 */
export const azureAppArtifactCodec: ProviderCodec<AzureAppArtifact> = {
	version: AZURE_APP_ARTIFACT_VERSION,
	encode: (value): JsonValue => {
		const { contractDigest, healthPath } = parseAppArtifact(value)
		return { contractDigest, healthPath }
	},
	decode: (payload) => {
		const { contractDigest, healthPath } = parseAppArtifact(payload)
		return { contractDigest, healthPath }
	},
}

const parseNamespaceTarget = strictParse('namespace target', namespaceTargetSchema)
/** Flat but for its hosts. */
export const azureNamespaceTargetCodec: ProviderCodec<AzureNamespaceTarget> = {
	version: 1,
	encode: (value): JsonValue => {
		const { proxyHosts, ...flat } = parseNamespaceTarget(value)
		return { ...flatJson(flat), ...(proxyHosts === undefined ? {} : { proxyHosts: proxyHosts.map((host) => flatJson({ ...host })) }) }
	},
	decode: (payload) => parseNamespaceTarget(payload),
}
export const azureRunCheckpointCodec: ProviderCodec<AzureRunCheckpoint> = strictCodec('run checkpoint', runCheckpointSchema)
