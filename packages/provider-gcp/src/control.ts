// The Google Cloud provider's `ControlProvider` (ADR-0011) over the deploy steps (`deploy.ts`) and the run attempt
// (`run-attempt.ts`): what Control hands a deploy becomes the steps' inputs, and a cancel or a reconcile goes to the
// shared run (`cancelRun`, `reconcileRun`) over the same attempt. The Azure provider's `control.ts` is its model.
//
// NO APPLICATION IS DEPLOYED through it yet (`GCP_BUILD_ISOLATION_CHECKED`): a build runs the application's own code
// beside the build account's token, and that it cannot read it is not shown ("Before the first deploy" in
// `docs/ideas/gcp-provider.md`). A dry run, which calls nothing, is the one deploy that passes.
//
// What this first version would deploy, and what it refuses before anything is sent:
// - A contract application, with no source maps: the deploy reports its artifacts `not_applicable`.
// - One with files keeps them in a bucket of its own (`application-files.ts`), which its server opens as a service account
//   of its own. A framework release that cannot is refused. Files with `scan: true` are scanned in that process by the
//   ClamAV in the image.
// - One with jobs runs them in its serving process (`job-schedule.ts`), of which one always runs. A framework release that
//   would ignore the schedule is refused.
// - One that needs a database uses its namespace's instance (`application-database.ts`). Migrations that may change stored data
//   wait until the instance can be restored to the moment before them (`gcpRestorePoint`).
// - The target holds only what the installation shares (project, region, cluster, repository), and those come from
//   Control's composition (`installation`), never from a registrant: `normalizeRegistration` replaces a submitted target
//   with them, and a stored one that differs is refused. Everything of one environment's own is derived from its
//   application id and environment (`gcpEnvironmentResources`), so a registration cannot point a deploy, which Control
//   makes with its own identity, at another environment's objects.
// - The Kubernetes namespace an application runs in is its Fabrika namespace's, read from the placement Control stored,
//   never from the registration, and refused unless it is the name derived from that namespace's id and environment
//   (`gcpKubernetesNamespace`) in the installation's own project, region and cluster. No stored placement can send a
//   deploy into `kube-system`, the installation's namespace or another Fabrika namespace. An environment placed in no
//   namespace is not deployed.
// - The application's secrets and the managed credentials go into the run's own Secret (`workloads.ts`), so nothing is
//   written before the run. No value reaches a log, an error or a checkpoint.
// - No dev environment, no workspace sandbox, no managed secrets capability: Control refuses what a provider does not
//   offer.
//
// The namespaces themselves are `namespace.ts`'s, and their proxies `proxy-republish.ts`'s. A proxy's build is not held
// back by the check above: it runs the platform's own pinned commit, never an application's code. NOT BUILT YET: the
// installation. Control composes this provider in `packages/control/src/gcp/`, which no installation runs.

import { type ContainerImage, containerImage } from '@fabrika/app/build'
import { applicationRelease, FABRIKA_CONTRACT_DIGEST, isFrameworkVariableName, isManagedCredential, releaseFrom } from '@fabrika/auth-core'
import {
	inClusterCredentials,
	isIPv4Block,
	isKubernetesName,
	kubernetesClient,
	type KubernetesCredentials,
	type ServiceAccountName,
} from '@fabrika/kubernetes'
import type { GoogleTokenSource } from '@fabrika/platform-node/google-identity'
import {
	abortableWait,
	assertProxyReadsLiveSessions,
	cancelRun,
	type ControlProvider,
	decodeEnvelope,
	isRuntimeVariableName,
	type ProviderDeployInput,
	type ProviderDeployOutcome,
	type ProviderEnvironment,
	type ProviderSourceBinding,
	reconcileRun,
} from '@fabrika/provider-contract'
import { gcpDatabaseAuthorities, type GcpDatabaseValues, gcpDatabaseValues, gcpRestorePoint, requireGcpDatabase } from './application-database'
import { contractHasFiles, contractScansFiles, prepareGcpFiles } from './application-files'
import { COMMIT_SHA, GCP_PROVIDER, type GcpAppArtifact, gcpAppArtifactCodec, type GcpAppTarget, gcpAppTargetCodec, GITHUB_REPOSITORY } from './codecs'
import { gcpDeploy, type GcpDeployClients } from './deploy'
import { type CertificateManagerClient, certificateManagerClient } from './google/certificate-manager'
import { cloudBuildClient } from './google/cloud-build'
import { type CloudSqlClient, cloudSqlClient } from './google/cloud-sql'
import { BUCKET, HOST, SERVICE_ACCOUNT } from './google/forms'
import { type StoragePartWriter, storagePartWriter } from './google/storage'
import { type StorageBucketsClient, storageBucketsClient } from './google/storage-buckets'
import { gcpJobSchedule, KEEPS_JOB_SCHEDULE_SINCE } from './job-schedule'
import { checkGcpNamespaceTarget, gcpNamespaceCapabilities, gcpProxyRepositoryName, type GcpProxySource } from './namespace'
import { checkGcpDatabaseKey, contractHasDatabase } from './namespace-database'
import { gcpPrivateService, gcpServiceOrigins, privateServiceRefusal } from './private-service'
import type { GcpProxyIam } from './proxy'
import { gcpTrustedProxies } from './proxy-build'
import { withGcpProxyRepublish } from './proxy-republish'
import type { GcpGateway } from './proxy-routes'
import { GCP_DENY_POLICY, gcpDatabaseInstance, gcpEnvironmentResources } from './resources'
import { gcpRunAttempt } from './run-attempt'
import { GCP_RUNTIME_USER } from './workloads'

/**
 * Whether the live check of "Before the first deploy" (`docs/ideas/gcp-provider.md`) has passed. Turned on here, in a
 * commit that names the check's result, and by nothing an operator sets.
 */
export const GCP_BUILD_ISOLATION_CHECKED: boolean = false

/** What every application's pod requests and may use, and how many there are, until an application's size is authored. */
export const GCP_APP_CPU = '250m'
export const GCP_APP_MEMORY = '512Mi'
export const GCP_APP_REPLICAS = 1
/**
 * The same of an application whose files are scanned: one `clamscan` loads about 1 GB of signatures beside the
 * application, and one killed for memory leaves every file quarantined.
 */
export const GCP_SCAN_CPU = '1000m'
export const GCP_SCAN_MEMORY = '2048Mi'
/**
 * The first framework release that opens files in Cloud Storage as the pod's service account. It is the release after the
 * source version when this lands.
 */
const STORES_FILES_ON_GOOGLE_SINCE = '0.9.0-dev.110'
/** The first framework release whose Bun server reads `FABRIKA_SERVICE_ORIGINS`: the same one. */
const CALLS_SERVICES_SINCE = '0.9.0-dev.110'
/** Where the build unpacks the source and where the image runs it. */
const SOURCE_ROOT = '/src'
const RUNTIME_ROOT = '/app'
/** An exact commit: what Control hands a deploy once it resolved the ref. */
const IMMUTABLE_GIT_OBJECT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
/** A GitHub owner or repository name, lowercased. */
const GITHUB_NAME = /^[a-z0-9](?:[a-z0-9._-]{0,99})$/

export interface GcpSourceRepository {
	readonly owner: string
	readonly name: string
}

/**
 * The repository source Control's composition hands the provider: its unbound GitHub source, structurally, which
 * renders no descriptor because the build comes from the contract alone.
 */
export interface GcpSourcePort {
	resolve(input: {
		readonly repository: GcpSourceRepository
		readonly requestedRef: string
		readonly expectedCommitSha?: string
		readonly privateBinding?: ProviderSourceBinding
		readonly signal: AbortSignal
	}): Promise<{ readonly commitSha: string }>
	upload(input: {
		readonly repository: GcpSourceRepository
		readonly commitSha: string
		/** An application's archive, or the public platform's with the proxy manifest beside it (ADR-0045). */
		readonly archive:
			| { readonly kind: 'application'; readonly privateBinding?: ProviderSourceBinding }
			| { readonly kind: 'platform'; readonly dataFile: { readonly path: string; readonly contents: string } }
		readonly parts: StoragePartWriter
		readonly signal: AbortSignal
	}): Promise<{ readonly commitSha: string; readonly dataFileSha256?: string }>
}

export interface GcpControlProviderOptions {
	/** What every call to Google is authorized with: the service account Control's pod runs as (`metadataTokens`). */
	readonly tokens: GoogleTokenSource
	/** What every call to the cluster is authorized with; absent, the pod's own (`inClusterCredentials`). */
	readonly cluster?: KubernetesCredentials
	/** The Kubernetes service account Control's own pods run as, which its role in each namespace is bound to. */
	readonly controlAccount: ServiceAccountName
	/** The Bun image both build stages start from, pinned by digest (`containerImage` refuses any other). */
	readonly baseImage: string
	/**
	 * The installation's project, region, cluster and repository: Control's own configuration, which every environment's
	 * target is (a registration's is replaced by it, a stored one that differs is refused).
	 */
	readonly installation: GcpAppTarget
	/** The account the builds run as, the bucket their source archives go to and the closed one their logs go to. */
	readonly buildServiceAccount: string
	readonly sourcesBucket: string
	readonly logsBucket: string
	/** The installation's release of the public platform repository: what a new namespace's proxy is pinned to (ADR-0045). */
	readonly proxySource: GcpProxySource
	/** The IAM every namespace's proxy asks; its key is a credential, which goes into the proxy's Secret alone. */
	readonly proxyIam: GcpProxyIam
	/** The IPv4 address of the installation's balancer, which every proxy trusts as the last hop before Google's own ranges. */
	readonly balancerAddress: string
	/** The certificate map the installation's balancer serves: every namespace's hosts get an entry in it. */
	readonly certificateMap: string
	/** The installation's Gateway, which every namespace's routes attach to. */
	readonly gateway: GcpGateway
	/** The installation's own hosts (IAM's, the console's), at least one: no namespace is given one of them. */
	readonly installationHosts: readonly string[]
	/** The installation's VPC network, by name: a namespace's database is reached from it. */
	readonly network: string
	/** What the passwords of the namespaces' databases are derived from: 64 hexadecimal digits, a credential. */
	readonly databaseKey: string
	/** The IPv4 block every database's endpoint is in, the platform's own among them: applications reach their own alone. */
	readonly databaseRange: string
	readonly source: GcpSourcePort
	/** The provider's clients; absent, the package's own. Tests pass fakes. */
	readonly clients?: GcpDeployClients & {
		readonly buckets: StorageBucketsClient
		readonly certificates: CertificateManagerClient
		readonly databases: CloudSqlClient
	}
	readonly now?: () => number
	readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

/** `https://github.com/<owner>/<name>[.git]` as the source names it, lowercased; any other form is refused. */
export function gcpSourceRepository(repoUrl: string): GcpSourceRepository {
	const refusal = 'gcp: the source repository must be an HTTPS GitHub repository URL'
	let url: URL
	try {
		url = new URL(repoUrl.startsWith('github.com/') ? `https://${repoUrl}` : repoUrl)
	} catch {
		throw new Error(refusal)
	}
	const segments = url.pathname.split('/')
	const owner = (segments[1] ?? '').toLowerCase()
	const raw = (segments[2] ?? '').toLowerCase()
	const name = raw.endsWith('.git') ? raw.slice(0, -4) : raw
	const plain = url.protocol === 'https:' && url.hostname === 'github.com' && url.port === '' && url.username === '' && url.password === ''
	if (!plain || url.search !== '' || url.hash !== '' || segments.length !== 3 || !GITHUB_NAME.test(owner) || !GITHUB_NAME.test(name)) {
		throw new Error(refusal)
	}
	return { owner, name }
}

/** The proxies' IAM as Control's configuration names it. A proxy sends its key to the issuer, so only over https. */
function checkGcpProxyIam(iam: GcpProxyIam): GcpProxyIam {
	const issuer = URL.parse(iam.issuer)
	if (issuer === null || issuer.protocol !== 'https:' || issuer.username !== '' || issuer.password !== '') {
		throw new Error("gcp: the proxies' IAM issuer is not an https URL without credentials")
	}
	if (iam.key.trim() === '') throw new Error("gcp: the proxies' IAM key is empty")
	return iam
}

/** The private binding the source reads a repository with, as the source takes it. */
const bindingOf = (binding: ProviderSourceBinding | undefined): { readonly privateBinding?: ProviderSourceBinding } =>
	binding === undefined ? {} : { privateBinding: { connectionId: binding.connectionId, installationId: binding.installationId } }

/** A contract feature this version does not deploy: refused before publication (`validateAccess`) and before any call. */
function refuseUnsupported(access: ProviderEnvironment['access']): NonNullable<ProviderEnvironment['access']> {
	if (access === undefined) throw new Error('gcp: the environment has no approved contract to deploy')
	const { contract } = access
	if (contract.database === 'owned') throw new Error('gcp: an application that owns its database is not deployed on Google Cloud yet')
	const refusal = privateServiceRefusal(contract)
	if (refusal !== null) throw new Error(`gcp: ${refusal}`)
	// An older release has no way to its services on Bun and refuses to boot.
	if (Object.keys(contract.services ?? {}).length > 0 && !releaseFrom(applicationRelease(access), CALLS_SERVICES_SINCE)) {
		throw new Error(
			`gcp: an application with a private service is deployed on Google Cloud from @fabrika/app ${CALLS_SERVICES_SINCE} on: raise its pin`,
		)
	}
	// An older release refuses the storage's variables at boot.
	if (contractHasFiles(contract) && !releaseFrom(applicationRelease(access), STORES_FILES_ON_GOOGLE_SINCE)) {
		throw new Error(`gcp: an application with files is deployed on Google Cloud from @fabrika/app ${STORES_FILES_ON_GOOGLE_SINCE} on: raise its pin`)
	}
	// An older release ignores the schedule's variables, so none of its jobs would ever run (ADR-0080 item 8).
	if (Object.keys(contract.jobs).length > 0 && !releaseFrom(applicationRelease(access), KEEPS_JOB_SCHEDULE_SINCE)) {
		throw new Error(`gcp: an application with jobs is deployed on Google Cloud from @fabrika/app ${KEEPS_JOB_SCHEDULE_SINCE} on: raise its pin`)
	}
	return access
}

/** What decides which server's certificate Bun accepts: none is checked, or another authority is trusted too. */
const TLS_TRUST_NAMES: ReadonlySet<string> = new Set(['NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS'])

/**
 * The server's plain values and the values it reads as secrets. Plain: the managed variables that carry no credential,
 * the application's own variables, and `FABRIKA_CONTRACT_DIGEST`, the digest of the approved contract, which the
 * application compares at boot and refuses to start without (ADR-0022 rule 5). Control never hands that one, so the
 * provider writes it, as on every other cloud. Secret: the managed credentials (failing closed, `isManagedCredential`)
 * and the application's secrets. An authored framework name, one the runtime reads, or one both a variable and a
 * secret, is refused.
 */
export function gcpAppValues(
	input: Pick<ProviderDeployInput, 'vars' | 'secrets' | 'managedEnvironment'>,
	contractDigest: string,
): {
	readonly plain: Readonly<Record<string, string>>
	readonly secret: Readonly<Record<string, string>>
} {
	const plain: Record<string, string> = {}
	const secret: Record<string, string> = {}
	for (const name of [...Object.keys(input.vars), ...Object.keys(input.secrets)]) {
		// Every framework name, not only those Control hands: the platform writes FABRIKA_CONTRACT_DIGEST itself.
		if (isFrameworkVariableName(name)) throw new Error(`gcp: \`${name}\` is a variable the platform manages; rename the application's own`)
		// Both are kept in Control, not in the repository: such a value would run code, or move traffic, that no commit shows.
		if (isRuntimeVariableName(name) || TLS_TRUST_NAMES.has(name)) {
			throw new Error(`gcp: \`${name}\` is read by the runtime itself; delete it, or rename it if the application's code reads it`)
		}
	}
	for (const [name, value] of Object.entries(input.vars)) plain[name] = value
	for (const [name, value] of Object.entries(input.secrets)) {
		if (Object.hasOwn(plain, name)) throw new Error(`gcp: \`${name}\` is both a variable and a secret`)
		secret[name] = value
	}
	for (const [name, entry] of Object.entries(input.managedEnvironment)) {
		if (entry.value === null) continue
		if (entry.credential || isManagedCredential(name)) secret[name] = entry.value
		else plain[name] = entry.value
	}
	plain[FABRIKA_CONTRACT_DIGEST] = contractDigest
	return { plain, secret }
}

/** The fields of the target, each the installation's own. */
const TARGET_FIELDS: readonly (keyof GcpAppTarget)[] = ['projectId', 'region', 'cluster', 'repository']

/** A file the runtime image has beside the application. */
type RuntimeFile = Awaited<ReturnType<typeof gcpDatabaseAuthorities>>

interface ImageNeeds {
	readonly hasDatabase: boolean
	readonly files: boolean
	readonly scan: boolean
	readonly runtimeFiles: readonly RuntimeFile[]
}

/** The image of an application this version deploys: no source maps, and its jobs are its serving process's. */
function applicationImage(
	baseImage: string,
	appId: string,
	checkRelease: string,
	{ hasDatabase, files, scan, runtimeFiles }: ImageNeeds,
): ContainerImage {
	return containerImage({
		recipe: {
			appId,
			checkRelease,
			sourceRoot: SOURCE_ROOT,
			runtimeRoot: RUNTIME_ROOT,
			// An image is built as root, where the build's own PostgreSQL does not start.
			database: hasDatabase && { schemaChecks: 'init' },
			sourceMaps: false,
			jobs: [],
			files,
			scan,
		},
		baseImage,
		spaCommands: [],
		runtimePackages: [],
		runtimeFiles,
		sourceMapUpload: null,
		runtimeUser: `${GCP_RUNTIME_USER.uid}:${GCP_RUNTIME_USER.gid}`,
	})
}

/** The Google Cloud provider over Control's source, authorized by the composition's token source. */
export function createGcpControlProvider(options: GcpControlProviderOptions): ControlProvider {
	return gcpControlProviderWith(options, GCP_BUILD_ISOLATION_CHECKED)
}

/**
 * `createGcpControlProvider` with the build's live check taken as passed or not. For this package's tests only: the
 * package does not export it, so no composition can turn deploys on.
 */
export function gcpControlProviderWith(options: GcpControlProviderOptions, buildIsolationChecked: boolean): ControlProvider {
	const now = options.now ?? Date.now
	const { sourcesBucket, logsBucket, buildServiceAccount, proxySource } = options
	// A composition with a malformed value fails at start, not at the first deploy. A value is never quoted.
	if (!BUCKET.test(sourcesBucket) || !BUCKET.test(logsBucket)) throw new Error("gcp: the sources' or the logs' bucket is not a bucket's name")
	// The log holds what every application's install scripts print, and the two buckets are open to different accounts.
	if (sourcesBucket === logsBucket) throw new Error('gcp: the sources and the build logs need a bucket each')
	if (!SERVICE_ACCOUNT.test(buildServiceAccount)) throw new Error("gcp: the build account is not a service account's address")
	if (!GITHUB_REPOSITORY.test(gcpProxyRepositoryName(proxySource)) || !COMMIT_SHA.test(proxySource.commitSha)) {
		throw new Error("gcp: the proxy's source is not a GitHub repository and a full commit of it")
	}
	const proxyIam = checkGcpProxyIam(options.proxyIam)
	const trustedProxies = gcpTrustedProxies(options.balancerAddress)
	// Rendered once for no application: it refuses a base image that is not pinned by digest.
	applicationImage(options.baseImage, 'none', '0.0.0', { hasDatabase: false, files: false, scan: false, runtimeFiles: [] })
	// The installation's coordinates are Control's own (its composition), never a registrant's: a registration's target is
	// replaced by them (`normalizeRegistration`), and a stored one that differs is refused before any call.
	const installationPayload = gcpAppTargetCodec.encode(options.installation)
	const installation = gcpAppTargetCodec.decode(installationPayload)
	const installationTarget = { provider: GCP_PROVIDER, version: gcpAppTargetCodec.version, payload: installationPayload }

	const google = { tokens: options.tokens }
	const installationHosts = options.installationHosts.map((host) => host.toLowerCase())
	if (installationHosts.length === 0 || !installationHosts.every((host) => HOST.test(host))) {
		throw new Error("gcp: the installation's own hosts are not a list of public host names")
	}
	const { gateway, controlAccount } = options
	if (!isKubernetesName(controlAccount.namespace) || !isKubernetesName(controlAccount.name)) {
		throw new Error("gcp: Control's own service account is not named in full")
	}
	if (!isKubernetesName(gateway.namespace) || !isKubernetesName(gateway.name)) throw new Error("gcp: the installation's Gateway is not named in full")
	const databaseKey = checkGcpDatabaseKey(options.databaseKey)
	const { databaseRange } = options
	if (!isIPv4Block(databaseRange)) throw new Error("gcp: the databases' range is not an IPv4 block")
	const clients = options.clients ?? {
		buckets: storageBucketsClient(google, { projectId: installation.projectId }),
		databases: cloudSqlClient(google, { projectId: installation.projectId, network: options.network }),
		certificates: certificateManagerClient(google, { projectId: installation.projectId, certificateMap: options.certificateMap }),
		builds: cloudBuildClient(google, { projectId: installation.projectId, region: installation.region }),
		kubernetes: kubernetesClient({ credentials: options.cluster ?? inClusterCredentials() }),
		sourceWriter: (name) => storagePartWriter(google, sourcesBucket, name),
	}

	const checkTarget = (environment: ProviderEnvironment): void => {
		const stored = decodeEnvelope('target', GCP_PROVIDER, environment.target, gcpAppTargetCodec)
		const differs = TARGET_FIELDS.filter((field) => stored[field] !== installation[field])
		if (differs.length > 0) {
			throw new Error(`gcp: the environment's target names another ${differs.join(', ')} than this installation's; register the environment again`)
		}
	}
	/** The Kubernetes namespace of the environment's placement: the only network an application is reachable in. */
	const namespaceOf = (environment: ProviderEnvironment): string => {
		if (environment.namespace === undefined) throw new Error('gcp: the environment is placed in no namespace')
		return checkGcpNamespaceTarget(environment.namespace, installation).kubernetesNamespace
	}
	const artifactOf = (environment: ProviderEnvironment): GcpAppArtifact =>
		decodeEnvelope('artifact', GCP_PROVIDER, environment.artifact, gcpAppArtifactCodec)
	const attemptOf = (environment: ProviderEnvironment) => {
		checkTarget(environment)
		return gcpRunAttempt({
			builds: clients.builds,
			kubernetes: clients.kubernetes,
			namespace: namespaceOf(environment),
			resources: gcpEnvironmentResources(environment.appId, environment.env),
		})
	}

	return {
		id: GCP_PROVIDER,
		// A contract's private service runs beside the application (ADR-0097); `refuseUnsupported` says which one does not.
		servesServices: true,
		// The target a registrant submits is replaced by the installation's; nothing in it is theirs to choose. The artifact
		// is stored as this release encodes it: a malformed one is refused here, not at its first deploy, and the
		// `manifestVersion` that `fabrika app register` sends is dropped, so Control never stores it.
		normalizeRegistration: ({ app, environment }) => {
			if (app.id !== environment.appId) throw new Error('gcp: the environment belongs to another application')
			gcpEnvironmentResources(environment.appId, environment.env)
			const payload = gcpAppArtifactCodec.encode(artifactOf(environment))
			const artifact = { provider: GCP_PROVIDER, version: gcpAppArtifactCodec.version, payload }
			return { app, environment: { ...environment, target: installationTarget, artifact } }
		},
		// Before Control publishes the snapshot: a contract this version cannot deploy never becomes the approved one.
		validateAccess: ({ environment, access }) => {
			refuseUnsupported(access)
			checkTarget(environment)
			gcpEnvironmentResources(environment.appId, environment.env)
			// A placement of another installation never becomes the approved one either.
			if (environment.namespace === undefined) return
			const { proxyCommitSha } = checkGcpNamespaceTarget(environment.namespace, installation)
			assertProxyReadsLiveSessions(environment.namespace.id, access, { pinned: proxyCommitSha, current: proxySource.commitSha, repins: false })
		},
		resolveSource: async (input) => {
			input.signal.throwIfAborted()
			checkTarget(input.environment)
			const result = await options.source.resolve({
				repository: gcpSourceRepository(input.app.source.repoUrl),
				requestedRef: input.app.source.ref,
				...(input.expectedCommitSha === undefined ? {} : { expectedCommitSha: input.expectedCommitSha }),
				...bindingOf(input.sourceBinding),
				signal: input.signal,
			})
			if (input.expectedCommitSha !== undefined && result.commitSha !== input.expectedCommitSha) {
				throw new Error('gcp: the source resolved another commit than the run recorded')
			}
			return { commitSha: result.commitSha }
		},
		deploy: async (input: ProviderDeployInput): Promise<ProviderDeployOutcome> => {
			input.signal.throwIfAborted()
			// First of all, so nothing else about the input can lead past it.
			if (!input.dryRun && !buildIsolationChecked) {
				throw new Error(
					"gcp: no application is deployed on Google Cloud yet: whether an image build can read the build account's token has not been checked in a live project",
				)
			}
			const { app, environment } = input
			if (environment.kind === 'dev' || input.devSandbox !== undefined) {
				throw new Error('gcp: a dev environment is not deployed on Google Cloud yet')
			}
			if (app.id !== environment.appId) throw new Error('gcp: the environment belongs to another application')
			checkTarget(environment)
			const artifact = artifactOf(environment)
			const access = refuseUnsupported(environment.access)
			const namespace = namespaceOf(environment)
			const values = gcpAppValues(input, access.contractDigest)
			const repository = gcpSourceRepository(app.source.repoUrl)
			if (!input.dryRun && !IMMUTABLE_GIT_OBJECT.test(app.source.ref)) throw new Error('gcp: a deploy takes an exact commit')
			const hasDatabase = contractHasDatabase(access.contract)
			const hasFiles = contractHasFiles(access.contract)
			const scansFiles = contractScansFiles(access.contract)
			let database: GcpDatabaseValues = { server: {}, migration: {} }
			let databaseAddress: string | undefined
			let restorePoint: ReturnType<typeof gcpRestorePoint> | undefined
			let runtimeFiles: readonly RuntimeFile[] = []
			if (hasDatabase && environment.namespace !== undefined) {
				const instance = gcpDatabaseInstance(environment.namespace.id, environment.namespace.env)
				// The republish Control runs before a deploy asks for the instance; one that ran out of time stops no deploy. A dry
				// run calls nothing, so its host is a stand-in.
				const { host, address } = input.dryRun
					? { host: 'dry-run.sql.goog', address: '0.0.0.0' }
					: await requireGcpDatabase({ databases: clients.databases, installation }, environment.namespace, input.signal)
				if (!input.dryRun) runtimeFiles = [await gcpDatabaseAuthorities(clients.databases, installation.region, input.signal)]
				databaseAddress = address
				database = gcpDatabaseValues(app.id, databaseKey, instance, host)
				const migrations = input.backupBeforeMigrations?.migrations
				if (migrations !== undefined) {
					const log = (line: string): void => input.events.log(line)
					restorePoint = gcpRestorePoint({ instance, databases: clients.databases, migrations, log, now })
				}
			}
			const image = applicationImage(options.baseImage, app.id, access.checker, { hasDatabase, files: hasFiles, scan: scansFiles, runtimeFiles })
			const commitSha = app.source.ref
			const resources = gcpEnvironmentResources(app.id, environment.env)
			const privateService = gcpPrivateService(access.contract, namespace, resources)
			// Last before the run, once nothing else refuses it: a bucket is never deleted again.
			const files = hasFiles && environment.namespace !== undefined && !input.dryRun
				? await prepareGcpFiles({
					installation,
					namespace: environment.namespace,
					appId: app.id,
					env: environment.env,
					account: { namespace, name: resources.account },
					buckets: clients.buckets,
					signal: input.signal,
				})
				: { plain: {}, secret: {} }
			const result = await gcpDeploy({
				appId: app.id,
				env: environment.env,
				image,
				// No source-map bearer before the check above has passed for it too.
				build: { target: installation, serviceAccount: buildServiceAccount, logsBucket, sourceMapKeyVersion: null },
				workload: {
					namespace,
					healthPath: artifact.healthPath,
					// Control hands the id only with its error reporting on; the data layer names its schema and role by it.
					environment: {
						...values.plain,
						...(hasDatabase ? { FABRIKA_APP_ID: app.id } : {}),
						...gcpJobSchedule(access.contract, input.runId),
						...gcpServiceOrigins(access.contract, resources),
						...files.plain,
					},
					secrets: { ...values.secret, ...database.server, ...files.secret },
					ownAccount: hasFiles,
					// The migration gets this alone: none of the application's own secrets or variables (`workloads.ts`).
					migrationSecrets: database.migration,
					cpu: scansFiles ? GCP_SCAN_CPU : GCP_APP_CPU,
					memory: scansFiles ? GCP_SCAN_MEMORY : GCP_APP_MEMORY,
					replicas: GCP_APP_REPLICAS,
				},
				denyPolicy: GCP_DENY_POLICY,
				...(databaseAddress === undefined ? {} : { databaseAddress }),
				...(restorePoint === undefined ? {} : { restorePoint }),
				...(privateService === null ? {} : { privateService }),
				clients,
				source: {
					upload: async (parts, signal) => {
						await options.source.upload({ repository, commitSha, archive: { kind: 'application', ...bindingOf(input.sourceBinding) }, parts, signal })
					},
				},
				events: input.events,
				signal: input.signal,
				dryRun: input.dryRun,
				// Control's deploy input carries no start time; the invocation that starts a run calls `deploy` at once, and
				// an interrupted one is reconciled with the run's own `startedAtMs`, so its deadline only shrinks.
				startedAtMs: now(),
				...(options.sleep === undefined ? {} : { sleep: options.sleep }),
			})
			input.signal.throwIfAborted()
			return { state: result.status, artifactState: 'not_applicable' }
		},
		cancel: async (input) => {
			input.signal.throwIfAborted()
			return cancelRun(attemptOf(input.environment), input)
		},
		reconcile: async (input) => {
			input.signal.throwIfAborted()
			return reconcileRun(attemptOf(input.environment), input)
		},
		namespaces: withGcpProxyRepublish(
			gcpNamespaceCapabilities({
				installation,
				proxySource,
				kubernetes: clients.kubernetes,
				controlAccount,
				databases: clients.databases,
				databaseRange,
				...(options.sleep === undefined ? {} : { sleep: options.sleep }),
			}),
			{
				databases: clients.databases,
				databaseKey,
				installation,
				proxySource,
				build: { serviceAccount: buildServiceAccount, logsBucket },
				trustedProxies,
				certificates: clients.certificates,
				installationHosts,
				gateway,
				builds: clients.builds,
				kubernetes: clients.kubernetes,
				sourceWriter: clients.sourceWriter,
				iam: proxyIam,
				// The pinned platform commit is public, so its source has no binding.
				source: {
					upload: ({ dataFile, ...upload }) => options.source.upload({ ...upload, archive: { kind: 'platform', dataFile } }),
				},
				sleep: options.sleep ?? abortableWait,
				now,
			},
		),
	}
}
