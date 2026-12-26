// The Azure provider's `ControlProvider` (ADR-0011) over the deploy steps (`deploy.ts`) and the run attempt
// (`run-attempt.ts`): what Control hands a deploy becomes the steps' inputs, and a cancel or a reconcile goes to the
// shared run (`cancelRun`, `reconcileRun`) over the same attempt.
//
// What this first version deploys, and what it refuses before anything is sent:
// - A contract application. No source maps: the deploy reports its artifacts `not_applicable`.
// - One with files keeps them in a container of its own (`application-files.ts`), which its process opens as an identity of
//   its own. A framework release that cannot is refused. Files with `scan: true` are scanned in that process by the ClamAV
//   the image carries, whose signatures the container refreshes itself, and its container is twice the size.
// - One with jobs runs them in its serving process (ADR-0080), of which one replica always runs. A framework release
//   that would ignore the schedule is refused. A rollout that failed is not followed by a deploy of the previous release
//   (item 3 there): until the operator deploys again, the failed revision may run jobs too.
// - One that needs a database uses its namespace's server (`application-database.ts`). Migrations that may change stored data
//   are refused, because the backup Control asks for before them is not built.
// - The target holds only what the installation shares (subscription, resource group, location, registry), and those
//   come from Control's composition (`installation`), never from a registrant: `normalizeRegistration` replaces a
//   submitted target with them, and a stored one that differs is refused. Everything of one environment's own (the
//   container app, the job, the repository, the identity) is derived from its application id and environment
//   (`azureEnvironmentResources`), so a registration cannot point a deploy, which Control makes with its own identity,
//   at another environment's resources.
// - The Container Apps environment an application runs in is its namespace's (`AzureNamespaceTarget.managedEnvironment`),
//   read from the placement Control stored, never from the registration, and refused unless it names the installation's
//   subscription, resource group and location. An environment placed in no namespace is not deployed.
// - The application's secrets and the managed credentials are secrets of the container app itself, written
//   by the same PUT that makes the revision, so nothing is written before the run and nothing is left to prune after
//   it. They belong to the app, not to a revision (Microsoft's "Manage secrets"): the PUT replaces the app's whole set
//   at once, and a revision that already runs reads a changed value when its replicas next restart. So while a deploy
//   rolls out, and after one whose revision never became ready, the old revision may come to read the new values, and
//   a secret the new deploy dropped is gone for it too. Names stay stable across deploys all the same: decided, and checked live first.
//   No value reaches a log, an error or a checkpoint.
// - No dev environment, no workspace sandbox, no managed secrets capability: Control refuses what a provider does not
//   offer.
//
// The namespace capability (`namespace.ts`) is composed in: it makes a namespace's managed environment, and at an
// environment's registration the identity its image is pulled with. The namespace's proxy is `proxy-republish.ts`'s.

import { containerImage } from '@fabrika/app/build'
import {
	applicationRelease,
	type ContractArtifact,
	FABRIKA_CONTRACT_DIGEST,
	isFrameworkVariableName,
	isManagedCredential,
	releaseFrom,
} from '@fabrika/auth-core'
import type { AzureTokenSource } from '@fabrika/platform-node/azure-identity'
import {
	assertProxyReadsLiveSessions,
	cancelRun,
	type ControlProvider,
	decodeEnvelope,
	isRuntimeVariableName,
	type ProviderDeployInput,
	type ProviderDeploymentNamespace,
	type ProviderDeployOutcome,
	type ProviderEnvironment,
	type ProviderSourceBinding,
	reconcileRun,
} from '@fabrika/provider-contract'
import {
	azureDatabaseCertificates,
	type AzureDatabaseValues,
	azureDatabaseValues,
	azureRestorePoint,
	requireAzureDatabase,
} from './application-database'
import { type AzureFilesInput, contractHasFiles, contractScansFiles, prepareAzureFiles } from './application-files'
import { acrClient } from './azure/acr'
import type { ArmClientOptions } from './azure/arm'
import { blobContainersClient } from './azure/blob-containers'
import { type BlobBlockWriter, blobBlockWriter } from './azure/blob-upload'
import { containerAppsClient } from './azure/container-apps'
import { placementClient } from './azure/placement'
import { platformEdgeClient } from './azure/platform-edge'
import { postgresClient } from './azure/postgres'
import { runLogReader } from './azure/run-log'
import {
	AZURE_PROVIDER,
	type AzureAppArtifact,
	azureAppArtifactCodec,
	type AzureAppTarget,
	azureAppTargetCodec,
	type AzureNamespaceTarget,
	azureNamespaceTargetCodec,
} from './codecs'
import { azureDeploy, type AzureDeployClients, pause } from './deploy'
import { type HostRecordLookup, lookupHostRecord } from './host-records'
import { STORAGE_ACCOUNT } from './installation/model'
import { azureNamespaceCapabilities, type AzureNamespaceClients, type AzureProxySource } from './namespace'
import { checkAzureDatabaseKey, contractHasDatabase } from './namespace-database'
import { type AzureProxyIam, checkAzureProxyIam } from './proxy-app'
import { type AzureProxyRepublishContext, withAzureProxyRepublish } from './proxy-republish'
import { azureEnvironmentFiles, type AzureEnvironmentResources, azureEnvironmentResources, azureNamespaceDatabaseServer } from './resources'
import { azureRunAttempt } from './run-attempt'
import { azureSecretName } from './workloads'

/**
 * vCPU of a scanning application's containers, for the 2 GiB of memory they bring: one `clamscan` loads about 1 GB of
 * signatures beside the application, and one killed for memory leaves every file quarantined.
 */
export const AZURE_SCAN_CPU = 1
/** vCPU of every other workload's container and the replicas of every app, until an application's size is authored. */
export const AZURE_APP_CPU = 0.5
export const AZURE_APP_REPLICAS = 1
/** Where the build unpacks the source and where the image runs it; the runtime stage's user (the Bun image's `bun`). */
const SOURCE_ROOT = '/src'
const RUNTIME_ROOT = '/app'
const RUNTIME_USER = '1000:1000'
/** An exact commit: what Control hands a deploy once it resolved the ref. */
const IMMUTABLE_GIT_OBJECT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
/** A GitHub owner or repository name, lowercased. */
const GITHUB_NAME = /^[a-z0-9](?:[a-z0-9._-]{0,99})$/

export interface AzureSourceRepository {
	readonly owner: string
	readonly name: string
}

/**
 * The repository source Control's composition hands the provider: its unbound GitHub source, structurally, which
 * renders no descriptor because the build comes from the contract alone.
 */
export interface AzureSourcePort {
	resolve(input: {
		readonly repository: AzureSourceRepository
		readonly requestedRef: string
		readonly expectedCommitSha?: string
		readonly privateBinding?: ProviderSourceBinding
		readonly signal: AbortSignal
	}): Promise<{ readonly commitSha: string }>
	upload(input: {
		readonly repository: AzureSourceRepository
		readonly commitSha: string
		/** An application's commit; or a namespace proxy's, a public platform commit with one file beside it (ADR-0045). */
		readonly archive:
			| { readonly kind: 'application'; readonly privateBinding?: ProviderSourceBinding }
			| { readonly kind: 'platform'; readonly dataFile: { readonly path: string; readonly contents: string } }
		readonly parts: BlobBlockWriter
		readonly signal: AbortSignal
	}): Promise<{ readonly commitSha: string; readonly dataFileSha256?: string }>
}

/** The calls of one target: the deploy's, its files', and its namespaces' proxies'. */
export type AzureControlClients = AzureDeployClients & AzureFilesInput['clients'] & AzureProxyRepublishContext['clients']

export interface AzureControlProviderOptions {
	/** What every Resource Manager call is authorized with: Control's managed identity. */
	readonly tokens: AzureTokenSource
	/** The Bun image both build stages start from, pinned by digest (`containerImage` refuses any other). */
	readonly baseImage: string
	/**
	 * The installation's subscription, resource group, location and registry: Control's own configuration, which every
	 * environment's target is (a registration's is replaced by it, a stored one that differs is refused).
	 */
	readonly installation: AzureAppTarget
	readonly source: AzureSourcePort
	/** Resource Manager's origin; absent, the public cloud's. */
	readonly armOrigin?: string
	readonly fetch?: (input: string, init: RequestInit) => Promise<Response>
	/** The clients of a target; absent, the package's own over `fetch`. Tests pass fakes. */
	readonly clients?: (target: AzureAppTarget) => AzureControlClients
	/** The installation's virtual network, by name: every namespace's subnet is made in it. */
	readonly virtualNetwork: string
	/** What a new namespace's proxy is pinned to: the installation's platform repository and its release's commit. */
	readonly proxySource: AzureProxySource
	/** The IAM every namespace's proxy asks, and the key IAM knows a proxy by. */
	readonly proxyIam: AzureProxyIam
	/** What the passwords of the namespaces' database servers are derived from: 64 hexadecimal digits, a credential. */
	readonly databaseKey: string
	/** The storage account of the applications' files, by name: every environment with files has a container in it. */
	readonly filesAccount: string
	/** The clients of the namespace capability; absent, the package's own over `fetch`. Tests pass fakes. */
	readonly namespaceClients?: AzureNamespaceClients
	/** Looks up the DNS records of the namespaces' hosts; absent, the process's own resolver. */
	readonly lookup?: HostRecordLookup
	readonly now?: () => number
	readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

/** `https://github.com/<owner>/<name>[.git]` as the source names it, lowercased; any other form is refused. */
export function azureSourceRepository(repoUrl: string): AzureSourceRepository {
	const refusal = 'azure: the source repository must be an HTTPS GitHub repository URL'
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

/** The private binding the source reads a repository with, as the source takes it. */
const bindingOf = (binding: ProviderSourceBinding | undefined): { readonly privateBinding?: ProviderSourceBinding } =>
	binding === undefined ? {} : { privateBinding: { connectionId: binding.connectionId, installationId: binding.installationId } }

/** The first framework release whose serving process keeps the jobs' schedule (`FABRIKA_JOBS_SCHEDULE=process`). */
const KEEPS_JOB_SCHEDULE_SINCE = '0.9.0-dev.34'

/**
 * The first framework release that opens files in Blob Storage as a managed identity, takes the identity endpoint's
 * variables out of the application's reach, and scans files in the serving process. It is the release after the source version when this lands.
 */
const STORES_FILES_ON_AZURE_SINCE = '0.9.0-dev.110'

/**
 * What the serving process of an application with jobs is told (ADR-0080): it keeps their schedule itself, because
 * Container Apps runs no crontab in a container, and `runId`, a UUIDv7, makes this deploy the schedule's newest owner.
 * An application with files has a job of the framework's, which deletes the objects of removed files.
 */
const jobSchedule = (contract: Pick<ContractArtifact, 'jobs' | 'files' | 'fileKinds'>, runId: string): Readonly<Record<string, string>> =>
	Object.keys(contract.jobs).length === 0 && !contractHasFiles(contract)
		? {}
		: { FABRIKA_JOBS_SCHEDULE: 'process', FABRIKA_JOBS_SCHEDULE_GENERATION: runId }

/** A contract feature this version does not deploy: refused before publication (`validateAccess`) and before any call. */
function refuseUnsupported(access: ProviderEnvironment['access']): NonNullable<ProviderEnvironment['access']> {
	if (access === undefined) throw new Error('azure: the environment has no approved contract to deploy')
	const { contract } = access
	if (contract.database === 'owned') throw new Error('azure: an application that owns its database is not deployed on Azure yet')
	if (Object.keys(contract.services ?? {}).length > 0) throw new Error('azure: a contract with private services is not deployed on Azure yet')
	// An older release ignores the schedule's variables, so none of its jobs would ever run (ADR-0080 item 8).
	if (Object.keys(contract.jobs).length > 0 && !releaseFrom(applicationRelease(access), KEEPS_JOB_SCHEDULE_SINCE)) {
		throw new Error(`azure: an application with jobs is deployed on Azure from @fabrika/app ${KEEPS_JOB_SCHEDULE_SINCE} on: raise its pin`)
	}
	if (contractHasFiles(contract) && !releaseFrom(applicationRelease(access), STORES_FILES_ON_AZURE_SINCE)) {
		throw new Error(`azure: an application with files is deployed on Azure from @fabrika/app ${STORES_FILES_ON_AZURE_SINCE} on: raise its pin`)
	}
	return access
}

/** The fields a namespace shares with the installation it belongs to. */
const NAMESPACE_FIELDS: readonly ('subscriptionId' | 'resourceGroup' | 'location')[] = ['subscriptionId', 'resourceGroup', 'location']

/**
 * The namespace an environment is placed in, as Control stored it: its Container Apps environment is where the
 * application runs. One of another subscription, resource group or location than the installation's is refused, so a
 * stored placement cannot send a deploy elsewhere.
 */
export function checkAzureNamespaceTarget(namespace: ProviderDeploymentNamespace, installation: AzureAppTarget): AzureNamespaceTarget {
	const target = decodeEnvelope('namespace target', AZURE_PROVIDER, namespace.target, azureNamespaceTargetCodec)
	const differs = NAMESPACE_FIELDS.filter((field) => target[field] !== installation[field])
	if (differs.length > 0) throw new Error(`azure: the namespace's target names another ${differs.join(', ')} than this installation's`)
	return target
}

/**
 * Where a container asks for its identity's tokens, and what it proves itself with: Azure sets the first two, and may set
 * the older names beside them. An application's own value would send the framework's request for a token elsewhere.
 */
const IDENTITY_ENDPOINT_NAMES: ReadonlySet<string> = new Set(['IDENTITY_ENDPOINT', 'IDENTITY_HEADER', 'MSI_ENDPOINT', 'MSI_SECRET'])

/**
 * What decides which server's certificate Bun accepts: none is checked, or another authority is trusted too. Kept to
 * Azure, because the shared list applies to applications that already run.
 */
const TLS_TRUST_NAMES: ReadonlySet<string> = new Set(['NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS'])

/**
 * The app's plain values and the values it reads as secrets. Plain: the managed variables that carry no credential,
 * the application's own variables, and `FABRIKA_CONTRACT_DIGEST`, the digest of the approved contract, which the
 * application compares at boot and refuses to start without (ADR-0022 rule 5). Control never hands that one, so the
 * provider writes it, as on every other cloud. Secret: the managed credentials (failing closed, `isManagedCredential`)
 * and the application's secrets. An authored framework name, one of the identity endpoint's, one the runtime reads, or
 * one both a variable and a secret, is refused.
 */
export function azureAppValues(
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
		if (isFrameworkVariableName(name)) throw new Error(`azure: \`${name}\` is a variable the platform manages; rename the application's own`)
		if (IDENTITY_ENDPOINT_NAMES.has(name)) throw new Error(`azure: \`${name}\` is a variable Azure sets in a container; rename the application's own`)
		// Both are kept in Control, not in the repository: such a value would run code, or move traffic, that no commit shows.
		if (isRuntimeVariableName(name) || TLS_TRUST_NAMES.has(name)) {
			throw new Error(`azure: \`${name}\` is read by the runtime itself; delete it, or rename it if the application's code reads it`)
		}
	}
	for (const [name, value] of Object.entries(input.vars)) plain[name] = value
	for (const [name, value] of Object.entries(input.secrets)) {
		if (name in plain) throw new Error(`azure: \`${name}\` is both a variable and a secret`)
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
const TARGET_FIELDS: readonly (keyof AzureAppTarget)[] = ['subscriptionId', 'resourceGroup', 'location', 'registry']

/** The Azure provider over Control's source, authorized by the composition's token source. */
export function createAzureControlProvider(options: AzureControlProviderOptions): ControlProvider {
	const now = options.now ?? Date.now
	const arm: ArmClientOptions = {
		tokens: options.tokens,
		...(options.armOrigin === undefined ? {} : { origin: options.armOrigin }),
		...(options.fetch === undefined ? {} : { fetch: options.fetch }),
	}
	const clientsOf = options.clients ?? ((target: AzureAppTarget): AzureControlClients => {
		const scope = { subscriptionId: target.subscriptionId, resourceGroup: target.resourceGroup }
		const acr = acrClient(arm, scope, target.registry)
		return {
			acr,
			apps: containerAppsClient(arm, scope),
			edge: platformEdgeClient(arm, scope),
			databases: postgresClient(arm, scope),
			identities: placementClient(arm, scope),
			containers: blobContainersClient(arm, scope),
			// The upload's URL is its own credential: no bearer goes to the storage account.
			blobWriter: (uploadUrl) => blobBlockWriter(uploadUrl, options.fetch === undefined ? {} : { fetch: options.fetch }),
			// Its URL is a credential too.
			runLog: (runId) => runLogReader(acr, runId, options.fetch === undefined ? {} : { fetch: options.fetch }),
		}
	})
	// The installation's coordinates are Control's own (its composition), never a registrant's: a registration's target is
	// replaced by them (`normalizeRegistration`), and a stored one that differs is refused before any call. `encode`
	// checks every field's form, so a composition with a malformed value fails at start.
	const installationPayload = azureAppTargetCodec.encode(options.installation)
	const installation = azureAppTargetCodec.decode(installationPayload)
	const installationTarget = { provider: AZURE_PROVIDER, version: azureAppTargetCodec.version, payload: installationPayload }
	const targetOf = (environment: ProviderEnvironment): AzureAppTarget => {
		const stored = decodeEnvelope('target', AZURE_PROVIDER, environment.target, azureAppTargetCodec)
		const differs = TARGET_FIELDS.filter((field) => stored[field] !== installation[field])
		if (differs.length > 0) {
			throw new Error(`azure: the environment's target names another ${differs.join(', ')} than this installation's; register the environment again`)
		}
		return installation
	}
	const artifactOf = (environment: ProviderEnvironment): AzureAppArtifact =>
		decodeEnvelope('artifact', AZURE_PROVIDER, environment.artifact, azureAppArtifactCodec)
	const resourcesOf = (environment: ProviderEnvironment): AzureEnvironmentResources => azureEnvironmentResources(environment.appId, environment.env)
	const attemptOf = (environment: ProviderEnvironment) => {
		const clients = clientsOf(targetOf(environment))
		return azureRunAttempt({ acr: clients.acr, apps: clients.apps, resources: resourcesOf(environment) })
	}

	const { proxySource } = options
	const databaseKey = checkAzureDatabaseKey(options.databaseKey)
	const { filesAccount } = options
	if (!STORAGE_ACCOUNT.test(filesAccount)) throw new Error("azure: the account of the applications' files is not a storage account's name")
	const sleep = options.sleep ?? pause
	const installationScope = { subscriptionId: installation.subscriptionId, resourceGroup: installation.resourceGroup }
	const namespaceClients = options.namespaceClients
		?? {
			placement: placementClient(arm, installationScope),
			apps: containerAppsClient(arm, installationScope),
			databases: postgresClient(arm, installationScope),
		}

	return {
		id: AZURE_PROVIDER,
		// Every environment is placed in a namespace: its managed environment is the only network an application runs in.
		namespaces: withAzureProxyRepublish(
			azureNamespaceCapabilities({ installation, virtualNetwork: options.virtualNetwork, clients: namespaceClients, proxySource, sleep }),
			{
				installation,
				proxySource,
				iam: checkAzureProxyIam(options.proxyIam),
				clients: clientsOf(installation),
				virtualNetwork: options.virtualNetwork,
				databaseKey,
				source: { upload: ({ dataFile, ...input }) => options.source.upload({ ...input, archive: { kind: 'platform', dataFile } }) },
				lookup: options.lookup ?? lookupHostRecord,
				sleep,
				now,
			},
		),
		// The target a registrant submits is replaced by the installation's; nothing in it is theirs to choose. The artifact
		// is stored as this release encodes it: a malformed one is refused here, not at its first deploy, and the
		// `manifestVersion` that `fabrika app register` sends is dropped, so Control never stores it.
		normalizeRegistration: ({ app, environment }) => {
			if (app.id !== environment.appId) throw new Error('azure: the environment belongs to another application')
			resourcesOf(environment)
			const payload = azureAppArtifactCodec.encode(artifactOf(environment))
			const artifact = { provider: AZURE_PROVIDER, version: azureAppArtifactCodec.version, payload }
			return { app, environment: { ...environment, target: installationTarget, artifact } }
		},
		// Before Control publishes the snapshot: a contract this version cannot deploy never becomes the approved one.
		validateAccess: ({ environment, access }) => {
			refuseUnsupported(access)
			targetOf(environment)
			resourcesOf(environment)
			// A placement of another installation never becomes the approved one either.
			if (environment.namespace === undefined) return
			const { proxyCommitSha } = checkAzureNamespaceTarget(environment.namespace, installation)
			assertProxyReadsLiveSessions(environment.namespace.id, access, { pinned: proxyCommitSha, current: proxySource.commitSha, repins: true })
		},
		resolveSource: async (input) => {
			input.signal.throwIfAborted()
			targetOf(input.environment)
			const result = await options.source.resolve({
				repository: azureSourceRepository(input.app.source.repoUrl),
				requestedRef: input.app.source.ref,
				...(input.expectedCommitSha === undefined ? {} : { expectedCommitSha: input.expectedCommitSha }),
				...bindingOf(input.sourceBinding),
				signal: input.signal,
			})
			if (input.expectedCommitSha !== undefined && result.commitSha !== input.expectedCommitSha) {
				throw new Error('azure: the source resolved another commit than the run recorded')
			}
			return { commitSha: result.commitSha }
		},
		deploy: async (input: ProviderDeployInput): Promise<ProviderDeployOutcome> => {
			input.signal.throwIfAborted()
			if (input.environment.kind === 'dev' || input.devSandbox !== undefined) {
				throw new Error('azure: a dev environment is not deployed on Azure yet')
			}
			if (input.app.id !== input.environment.appId) throw new Error('azure: the environment belongs to another application')
			const target = targetOf(input.environment)
			const resources = resourcesOf(input.environment)
			const artifact = artifactOf(input.environment)
			const access = refuseUnsupported(input.environment.access)
			// The namespace's Container Apps environment is the only network an application is reachable in.
			if (input.environment.namespace === undefined) throw new Error('azure: the environment is placed in no namespace')
			const placement = input.environment.namespace
			const namespace = checkAzureNamespaceTarget(placement, installation)
			const values = azureAppValues(input, access.contractDigest)
			const clients = clientsOf(target)
			const hasDatabase = contractHasDatabase(access.contract)
			const hasFiles = contractHasFiles(access.contract)
			const scansFiles = contractScansFiles(access.contract)
			const databaseServer = azureNamespaceDatabaseServer(installation, placement)
			const database: AzureDatabaseValues = hasDatabase
				? azureDatabaseValues(input.app.id, databaseKey, databaseServer)
				: { server: {}, init: {} }
			// Without a database no migration runs, so nothing stored can change.
			const migrations = hasDatabase ? input.backupBeforeMigrations?.migrations : undefined
			const log = (line: string): void => input.events.log(line)
			// A secret's variable becomes a secret's name of the container app, which is shorter than a variable may be:
			// one that does not fit is refused here, before anything is built, not when the app is rendered after the build.
			for (const name of Object.keys(values.secret)) azureSecretName(name)
			const repository = azureSourceRepository(input.app.source.repoUrl)
			if (!input.dryRun && !IMMUTABLE_GIT_OBJECT.test(input.app.source.ref)) throw new Error('azure: a deploy takes an exact commit')
			const image = containerImage({
				recipe: {
					appId: input.app.id,
					checkRelease: access.checker,
					sourceRoot: SOURCE_ROOT,
					runtimeRoot: RUNTIME_ROOT,
					// An image is built as root, where the build's own PostgreSQL does not start.
					database: hasDatabase && { schemaChecks: 'init' },
					sourceMaps: false,
					jobs: [],
					files: hasFiles,
					scan: scansFiles,
				},
				baseImage: options.baseImage,
				spaCommands: [],
				runtimePackages: [],
				runtimeFiles: hasDatabase ? [await azureDatabaseCertificates()] : [],
				sourceMapUpload: null,
				runtimeUser: RUNTIME_USER,
			})
			// The republish Control runs before a deploy made the server; a republish that ran out of time stops no deploy.
			if (hasDatabase && !input.dryRun) {
				await requireAzureDatabase({ namespace: placement, installation, virtualNetwork: options.virtualNetwork, clients, signal: input.signal })
			}
			// Before the build, whose minutes the identity's new right needs to take effect. The same calls again change nothing.
			const fileNames = hasFiles ? azureEnvironmentFiles(placement, input.environment.appId, input.environment.env) : null
			const files = fileNames !== null && !input.dryRun
				? await prepareAzureFiles({ installation, filesAccount, names: fileNames, clients, signal: input.signal })
				: { plain: {}, secret: {} }
			const commitSha = input.app.source.ref
			const result = await azureDeploy({
				appId: input.app.id,
				env: input.environment.env,
				registry: target.registry,
				resources,
				image,
				sourceMapKey: null,
				workload: {
					location: target.location,
					managedEnvironment: namespace.managedEnvironment,
					healthPath: artifact.healthPath,
					// Control hands the id only with its error reporting on; the data layer names its schema and role by it.
					environment: {
						...values.plain,
						...(hasDatabase ? { FABRIKA_APP_ID: input.app.id } : {}),
						...jobSchedule(access.contract, input.runId),
						...files.plain,
					},
					secrets: { ...values.secret, ...database.server, ...files.secret },
					filesIdentity: fileNames?.identity ?? null,
					// The migrations read nothing of the application's own secrets.
					initSecrets: database.init,
					cpu: scansFiles ? AZURE_SCAN_CPU : AZURE_APP_CPU,
					minReplicas: AZURE_APP_REPLICAS,
					maxReplicas: AZURE_APP_REPLICAS,
				},
				clients,
				source: {
					upload: async (parts, signal) => {
						await options.source.upload({ repository, commitSha, archive: { kind: 'application', ...bindingOf(input.sourceBinding) }, parts, signal })
					},
				},
				...(migrations === undefined
					? {}
					: { restorePoint: azureRestorePoint({ server: databaseServer, databases: clients.databases, migrations, log, now }) }),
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
	}
}
