// What the Google Cloud provider persists through Control (ADR-0011): an application environment's target, its
// artifact, a namespace's target and a run's checkpoint, each a versioned `ProviderEnvelope` payload under Control's
// 16 KiB (`MAX_PROVIDER_STATE_BYTES`). Every decode is strict: a payload with a field this release does not know is
// refused, not dropped. Coordinates only, never a credential (the composition holds those for a live run).

import { KUBERNETES_NAME } from '@fabrika/kubernetes'
import { type JsonValue, MAX_PROVIDER_STATE_BYTES, type ProviderCodec } from '@fabrika/provider-contract'
import { isProxyHost } from '@fabrika/proxy-core/manifest'
import { z } from 'zod'
import { ARTIFACT_REPOSITORY, BUILD_ID, CLUSTER, IMAGE_DIGEST, PROJECT_ID, REGION } from './google/forms'

/** The provider id an envelope and an authored config carry. */
export const GCP_PROVIDER = 'gcp'

/** A caller-chosen token: a lowercase UUID. */
const TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** A GitHub repository as `<owner>/<name>`, lowercased. */
export const GITHUB_REPOSITORY = /^[a-z0-9][a-z0-9._-]{0,99}\/[a-z0-9][a-z0-9._-]{0,99}$/
/** A full commit of a GitHub repository. */
export const COMMIT_SHA = /^[0-9a-f]{40}$/
/** A sha256 in lowercase hex. */
const SHA256 = /^[0-9a-f]{64}$/
/** A Deployment's revision as Kubernetes writes it in `deployment.kubernetes.io/revision`: a positive integer's digits. */
const REVISION = /^[1-9][0-9]{0,9}$/
/** The contract digest the framework computes: `sha256:<64 hex>`. */
const CONTRACT_DIGEST = /^sha256:[0-9a-f]{64}$/
/** The contract's health endpoint: an absolute path the framework serves. */
const HEALTH_PATH = /^\/[A-Za-z0-9._~/-]{0,255}$/
/** The largest object generation Kubernetes writes is an int64; a JSON number holds a safe integer only. */
const MAX_GENERATION = Number.MAX_SAFE_INTEGER

/** Whether `path` is a contract health endpoint as the artifact holds it: the form above, with no `.` or `..` segment. */
export function isHealthPath(path: string): boolean {
	return HEALTH_PATH.test(path) && !path.split('/').some((segment) => segment === '.' || segment === '..')
}

/**
 * Where one application environment runs: the installation's project, region, cluster and Artifact Registry repository,
 * all installation-wide, so the composition can replace a registrant's target with its own and refuse a stored one that
 * differs. Nothing of one environment's own is named here: its Deployment, Service, migration Job, Secret and image are
 * derived from its application id and environment, so no registration can name another environment's (the AWS
 * provider's lesson). Nor is the Kubernetes namespace it runs in, which is its Fabrika namespace's
 * (`GcpNamespaceTarget.kubernetesNamespace`): a deploy reads it from the namespace placement, so no registration can put
 * an application behind another namespace's NetworkPolicy.
 */
export interface GcpAppTarget {
	readonly projectId: string
	readonly region: string
	readonly cluster: string
	readonly repository: string
}

/** What a registration records about a contract application: its contract alone, no manifest file. */
export interface GcpAppArtifact {
	readonly contractDigest: string
	readonly healthPath: string
}

/** How a namespace is sized: one shared Cloud SQL instance for every application, or one per application. */
export type GcpNamespaceSizing = 'cheap' | 'full'

/**
 * A namespace (ADR-0014): the Kubernetes namespace, in the installation's cluster, that holds its proxy and its
 * applications. Its default-deny NetworkPolicy is the boundary: an application's pods admit traffic only from their
 * namespace proxy's pods (ADR-0101).
 *
 * `kubernetesNamespace` takes any DNS label here, `default`, `kube-system` and the installation's own included. The
 * namespace capability derives it from the Fabrika namespace with a prefix of its own and refuses a stored one that
 * differs, so no target puts an application inside the installation's boundary or another namespace's.
 *
 * `proxyRepository` (`<owner>/<name>`) and `proxyCommitSha` are the pin its proxy is built from (ADR-0045). The rest is
 * the proxy's build, recorded by the provider alone (ADR-0044):
 *
 * - `proxyBuildToken` and `proxyBuildInputs`, written before the upload and `builds.create`: the attempt's tag, and the
 *   digest of all it is built from (`gcpProxyBuildInputs`: the pin, the manifest, the trusted ranges). `proxyBuildId`
 *   once Cloud Build answered. The three go when the build ends.
 * - `proxyImageDigest` and `proxyImageInputs`: the last image built, and what it was built from.
 *
 * `proxyHosts` is what the last pass read of its hosts' certificates (`proxy-hosts.ts`), for the operator to see. It
 * decides nothing but which hosts that left are read again.
 */
export interface GcpNamespaceTarget {
	readonly projectId: string
	readonly region: string
	readonly cluster: string
	readonly kubernetesNamespace: string
	readonly sizing: GcpNamespaceSizing
	readonly proxyRepository: string
	readonly proxyCommitSha: string
	readonly proxyBuildToken?: string
	readonly proxyBuildInputs?: string
	readonly proxyBuildId?: string
	readonly proxyImageDigest?: string
	readonly proxyImageInputs?: string
	readonly proxyHosts?: readonly GcpProxyHost[]
	/** The namespace's database instance: asked for, or seen serving. Absent while no member has needed one. */
	readonly databaseState?: 'requested' | 'ready'
	/** Why the last pass left the namespace without a usable instance: Google's code, or one of `namespace-database.ts`. */
	readonly databaseRefusal?: string
}

/**
 * Where a host stands: `requested` (something of it was just created and cannot be read yet), `provisioning` (it waits
 * for its DNS record, Google or the balancer), `active`, `failed` (Google gave up), `taken` (another namespace's, the
 * installation's own, or somebody else's), or `refused` (no certificate is issued for such a name).
 */
export type GcpProxyHostState = 'requested' | 'provisioning' | 'active' | 'failed' | 'taken' | 'refused'

/** One host of a namespace's proxy, as the last pass read it. */
export interface GcpProxyHost {
	readonly host: string
	readonly state: GcpProxyHostState
	/** The CNAME its owner adds and keeps, both or neither. */
	readonly recordName?: string
	readonly recordValue?: string
	/** Why its certificate is not issued, in Google's word; `UNREADABLE` when Google's answer is not one this provider reads. */
	readonly issue?: string
	/** No member is routed on it any more; what it holds waits for the operator to delete it. */
	readonly departed?: true
}

/** The most hosts one namespace records, those that left included: with every field at its longest they fit Control's limit. */
export const GCP_MAX_PROXY_HOSTS = 20

/**
 * A run's progress (ADR-0044). An id Google hands back exists only after the call that started the work, so a crash or
 * a lost lease between the answer and the write would leave a successor unable to tell "never submitted" from
 * "submitted, id lost". Each submitting call therefore has a caller-chosen value recorded before it:
 *
 * - `buildToken`, written before the upload and `builds.create`: the name of the source object, a tag of the build and
 *   the tag of the image it pushes. `buildId` once Cloud Build answered. A successor that finds the token without an id
 *   looks the build up by its tag and never creates another.
 * - `migrationRequested`, written before the migration Job is created, only once `buildId` is: the Job and the
 *   Deployment run the image by the digest the build pushed. The Job's name is derived from `buildToken`, so
 *   a create whose answer was lost is found by its name, and a second create is refused by Kubernetes, never run twice.
 * - `rolloutRequested`, written before the Deployment is written, together with `previousRevision`: the Deployment's
 *   revision that served before, which a failed rollout is reverted to (absent for an environment's first rollout,
 *   which has nothing to revert to). `generation` once Kubernetes answered the write: the proof that it landed. The pod
 *   template carries the run's token, so a successor that finds the request without a generation reads whether its write
 *   took effect.
 *
 * A revert needs no marker: the Deployment itself says whether it still carries the run's template, so whoever finds it
 * failed writes the previous one back, once (`gcpRunAttempt`).
 *
 * UNVERIFIED: that `builds.list` finds a build by its tag at once after its create, and that a Deployment's revision
 * annotation names the ReplicaSet the revert reads, come from Google's and Kubernetes' references; the deploy steps
 * settle the recovery against fakes, and a live project the rest.
 */
export interface GcpRunCheckpoint {
	readonly buildToken?: string
	readonly buildId?: string
	readonly migrationRequested?: true
	readonly rolloutRequested?: true
	readonly previousRevision?: string
	readonly generation?: number
}

const appTargetSchema = z.object({
	projectId: z.string().regex(PROJECT_ID),
	region: z.string().regex(REGION),
	cluster: z.string().regex(CLUSTER),
	repository: z.string().regex(ARTIFACT_REPOSITORY),
}).strict()

/**
 * The artifact's version: the envelope's, and the `manifestVersion` of the manifest `fabrika app register` sends, which
 * labels the envelope with it as for every provider.
 */
export const GCP_APP_ARTIFACT_VERSION = 1

const appArtifactSchema = z.object({
	// The sent manifest's label, the envelope's version again: read, and answered by neither `decode` nor `encode`.
	manifestVersion: z.literal(GCP_APP_ARTIFACT_VERSION).optional(),
	contractDigest: z.string().regex(CONTRACT_DIGEST),
	healthPath: z.string().refine(isHealthPath),
}).strict()

const proxyHostSchema = z.object({
	// Any host Control gives a member, so that one no certificate is issued for can be recorded as `refused`.
	host: z.string().refine(isProxyHost),
	state: z.enum(['requested', 'provisioning', 'active', 'failed', 'taken', 'refused']),
	recordName: z.string().max(254).optional(),
	recordValue: z.string().max(128).optional(),
	issue: z.string().max(40).optional(),
	departed: z.literal(true).optional(),
}).strict().refine((entry) => (entry.recordName === undefined) === (entry.recordValue === undefined), {
	message: "a DNS record's name is recorded with its value",
	path: ['recordValue'],
})

const namespaceTargetSchema = z.object({
	projectId: z.string().regex(PROJECT_ID),
	region: z.string().regex(REGION),
	cluster: z.string().regex(CLUSTER),
	// The name the namespace capability gives it, in the form of every Kubernetes name Fabrika writes.
	kubernetesNamespace: z.string().regex(KUBERNETES_NAME),
	sizing: z.enum(['cheap', 'full']),
	proxyRepository: z.string().regex(GITHUB_REPOSITORY),
	proxyCommitSha: z.string().regex(COMMIT_SHA),
	proxyBuildToken: z.string().regex(TOKEN).optional(),
	proxyBuildInputs: z.string().regex(SHA256).optional(),
	proxyBuildId: z.string().regex(BUILD_ID).optional(),
	proxyImageDigest: z.string().regex(IMAGE_DIGEST).optional(),
	proxyImageInputs: z.string().regex(SHA256).optional(),
	proxyHosts: z.array(proxyHostSchema).min(1).max(GCP_MAX_PROXY_HOSTS).refine(
		(hosts) => new Set(hosts.map(({ host }) => host)).size === hosts.length,
	).optional(),
	databaseState: z.enum(['requested', 'ready']).optional(),
	databaseRefusal: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/).optional(),
}).strict().refine((target) => (target.proxyBuildToken === undefined) === (target.proxyBuildInputs === undefined), {
	message: "a proxy build's token is recorded with what it is built from",
	path: ['proxyBuildInputs'],
}).refine((target) => target.proxyBuildId === undefined || target.proxyBuildToken !== undefined, {
	message: "a proxy build's id is recorded after its token",
	path: ['proxyBuildToken'],
}).refine((target) => (target.proxyImageDigest === undefined) === (target.proxyImageInputs === undefined), {
	message: "a proxy's image is recorded with what it was built from",
	path: ['proxyImageInputs'],
})

const runCheckpointSchema = z.object({
	buildToken: z.string().regex(TOKEN).optional(),
	buildId: z.string().regex(BUILD_ID).optional(),
	migrationRequested: z.literal(true).optional(),
	rolloutRequested: z.literal(true).optional(),
	previousRevision: z.string().regex(REVISION).optional(),
	generation: z.number().int().min(1).max(MAX_GENERATION).optional(),
}).strict().refine((checkpoint) => checkpoint.buildId === undefined || checkpoint.buildToken !== undefined, {
	message: "a build's id is recorded after its token",
	path: ['buildToken'],
}).refine((checkpoint) => checkpoint.migrationRequested === undefined || checkpoint.buildId !== undefined, {
	// The Job runs the image by its digest, which exists once the build is known.
	message: "the migration's request is recorded after the build's id",
	path: ['buildId'],
}).refine((checkpoint) => checkpoint.rolloutRequested === undefined || checkpoint.buildId !== undefined, {
	message: "the rollout's request is recorded after the build's id",
	path: ['buildId'],
}).refine(
	(checkpoint) => (checkpoint.previousRevision === undefined && checkpoint.generation === undefined) || checkpoint.rolloutRequested === true,
	{
		message: "a rollout's revision and generation are recorded with or after its request",
		path: ['rolloutRequested'],
	},
)

// The helpers below and the two contract forms above are copies of the AWS and Azure providers'. No private provider
// can hold a shared copy; they belong in `@fabrika/provider-contract`, beside `ProviderCodec`, so the rule "an issue
// names a field, never a value" has one home. Moving them is a change of its own, outside this provider.

/** The fields an issue names: its path, or for an unknown field the field's own name (a name, never a value). */
function issueFields(issue: z.ZodIssue): readonly string[] {
	if (issue.code === 'unrecognized_keys') return issue.keys
	const path = issue.path.join('.')
	return [path === '' ? '(root)' : path]
}

/** A flat record's JSON: its fields that are set. */
function flatJson(value: Readonly<Record<string, string | number | true | undefined>>): Record<string, JsonValue> {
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
			throw new Error(`the Google Cloud ${kind} is not one this provider reads (${fields})`)
		}
		if (new TextEncoder().encode(JSON.stringify(parsed.data)).byteLength > MAX_PROVIDER_STATE_BYTES) {
			throw new Error(`the Google Cloud ${kind} is larger than Control stores (${MAX_PROVIDER_STATE_BYTES} bytes)`)
		}
		return parsed.data
	}
}

/** A codec over `schema` whose encoding is the parsed value itself, refused above Control's limit either way. */
function strictCodec<T extends Readonly<Record<string, string | number | true | undefined>>>(kind: string, schema: z.ZodType<T>): ProviderCodec<T> {
	const parse = strictParse(kind, schema)
	return { version: 1, encode: (value): JsonValue => flatJson(parse(value)), decode: (payload) => parse(payload) }
}

export const gcpAppTargetCodec: ProviderCodec<GcpAppTarget> = strictCodec('target', appTargetSchema)

const parseAppArtifact = strictParse('artifact', appArtifactSchema)
/**
 * Flat as the others; the manifest's `manifestVersion` is read and answered by neither direction. A stored artifact
 * holds none once the registration is re-encoded (`normalizeRegistration`).
 */
export const gcpAppArtifactCodec: ProviderCodec<GcpAppArtifact> = {
	version: GCP_APP_ARTIFACT_VERSION,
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
/** Flat but for its hosts, each a flat record. */
export const gcpNamespaceTargetCodec: ProviderCodec<GcpNamespaceTarget> = {
	version: 1,
	encode: (value): JsonValue => {
		const { proxyHosts, ...flat } = parseNamespaceTarget(value)
		return { ...flatJson(flat), ...(proxyHosts === undefined ? {} : { proxyHosts: proxyHosts.map((entry) => flatJson({ ...entry })) }) }
	},
	decode: (payload) => parseNamespaceTarget(payload),
}
export const gcpRunCheckpointCodec: ProviderCodec<GcpRunCheckpoint> = strictCodec('run checkpoint', runCheckpointSchema)
