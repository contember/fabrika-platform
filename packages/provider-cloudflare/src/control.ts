import {
	type AppEnvironment,
	appEnvironmentId,
	type ApplicationObjects,
	applicationRelease,
	FABRIKA_PROXY_SECRET,
	parseAppEnvironmentId,
} from '@fabrika/auth-core'
import { CONFIG_FILE } from '@fabrika/check/contract'
import type {
	ControlProvider,
	JsonValue,
	ProviderApprovedAccess,
	ProviderCodec,
	ProviderDeployInput,
	ProviderEnvelope,
	ProviderEnvironment,
	ProviderRegistration,
	ProviderRegistrationInput,
	ProviderSource,
	ProviderSourceBinding,
	ProviderSourceCapabilities,
	ProviderSourceResolution,
	ProviderSourceResolutionInput,
	ProviderTerminalOutcome,
} from '@fabrika/provider-contract'
import { abortableWait, APPLICATION_CODE_UPDATE_DELAY_S, decodeEnvelope, isLeaseLoss, ProviderInvocationAbort } from '@fabrika/provider-contract'
import { isCrossOrigin, isPolicyOrigin, MAX_CROSS_ORIGINS } from '@fabrika/proxy-core/headers'
import { isProxyHost } from '@fabrika/proxy-core/manifest'
import { z } from 'zod'
import { cloudflareArtifactCodec } from './codec'
import {
	assertCloudflareContract,
	assertStatelessEnvironment,
	capsJobSegments,
	recordsMigrationBookmark,
	runsInObject,
	servesDataOperations,
	servesLive,
	servesObjectJurisdiction,
	servesOps,
	servesPostgresDatabase,
	servesRawSql,
	servesServices,
} from './contract-support'
// `./runner` is this module: keep every import here clear of `oblaka-iac`, which the runner packages
// cannot typecheck (they do not relax the two strict flags the raw TS needs).
import { updateObjectsNow } from './code-update'
import {
	DATA_JURISDICTIONS,
	type DataJurisdiction,
	type DataJurisdictionInForce,
	type DataJurisdictionSetting,
	isDataJurisdiction,
} from './data-jurisdiction'
import { createCloudflareDatabaseExports, type DatabaseExportRunner } from './database-export-control'
import { createCloudflareDumpUploads } from './dump-uploads'
import { environmentRemains } from './environment-remains'
import { removeEnvironment } from './environment-removal'
import { type FilesLocation, isFilesLocation } from './files-bucket'
import { createCloudflareFilesRelocation } from './files-relocation'
import { assertObjectJurisdiction, exceptionsFor, isExcepted } from './jurisdiction-guard'
import { jurisdictionReport, platformResources, reportedExceptions } from './jurisdiction-report'
import { environmentObjectJurisdiction } from './object-jurisdiction'
import { isNamePrefix, PLATFORM_RESOURCE_NAMES, STATE_NAMESPACE_SUFFIX } from './platform-names'
import { PLATFORM_RELEASE } from './platform-release'
import { POSTGRES_DATABASE_SINCE } from './postgres-gate'
import {
	applicationObjectsSchema,
	isFileRetentionDays,
	isLocationHint,
	isObjectsPlace,
	isTraceSampling,
	isWorkerName,
	type LocationHint,
	type ObjectsPlace,
	type RunnerApprovedAccess,
	runnerApprovedAccessSchema,
	type RunnerIamReconcile,
} from './runner-protocol'
import { createCloudflareSuspension } from './suspension'
import { type CloudflareApiFetch, type WorkerSecretsOptions, writeApplicationSecrets } from './worker-secrets'
import { cloudflareAuthoring } from './workspace-authoring'

export * from './build-manifest'
export {
	DATA_JURISDICTION_ENDED,
	DATA_JURISDICTION_VARIABLE,
	type DataJurisdiction,
	type DataJurisdictionSetting,
	isDataJurisdiction,
	parseDataJurisdiction,
} from './data-jurisdiction'
export * from './database-export'
export type { DatabaseExportRunner } from './database-export-control'
export { createR2DumpBucket } from './dump-bucket'
export { NAME_PREFIX_ENV, parseNamePrefix } from './platform-names'
export { PLATFORM_RELEASE } from './platform-release'
export * from './runner-protocol'
export { CLOUDFLARE_ISOLATED_BUILD, CLOUDFLARE_PROTECTED_FILES, CLOUDFLARE_STAGE_DEPLOY_REFUSAL, cloudflareAuthoring } from './workspace-authoring'

/** Persisted Cloudflare target data. Installation credentials never enter this envelope. */
export interface CloudflareStoredTarget {
	readonly stateNamespace?: string
}

const storedTargetSchema = z.object({ stateNamespace: z.string().min(1).optional() })

export const cloudflareStoredTargetCodec: ProviderCodec<CloudflareStoredTarget> = {
	version: 1,
	encode: (target): JsonValue => {
		if (target.stateNamespace === undefined) {
			return {}
		}
		return { stateNamespace: target.stateNamespace }
	},
	decode: (payload) => {
		const { stateNamespace } = storedTargetSchema.parse(payload)
		return stateNamespace === undefined ? {} : { stateNamespace }
	},
}

/** Cloudflare-specific request carried from the control plane to the deploy runner. */
export interface CloudflareRunnerJob {
	readonly runId: string
	readonly repoUrl: string
	readonly ref: string
	readonly env: string
	/** The installation's resource-name prefix (`NAME_PREFIX_ENV`); absent, none. Every remote name is `<prefix><env>-<name>`. */
	readonly namePrefix?: string
	readonly workerDir?: string
	readonly configPath?: string
	readonly stateNamespace?: string
	readonly domain?: string
	/** The environment's cross-origin list from Control's registry (ADR-0022); the proxy Worker's manifest entry lists it. */
	readonly crossOrigins?: readonly string[]
	/** The clients the environment serves its MCP tools to, from Control's registry (ADR-0109); absent, none. */
	readonly mcp?: 'cli'
	/** The origin of the environment's Operations ingest, from Control; the proxy Worker's `connect-src` admits it. */
	readonly operationsOrigin?: string
	/** `<app>@<env>` of every Cloudflare deployment in Control's registry; the deploy refuses another application's names. */
	readonly installationApps?: readonly string[]
	/** The custom oblaka state namespace of each Cloudflare deployment that has one; no application creates or binds one. */
	readonly stateNamespaces?: ReadonlyArray<{ readonly deployment: string; readonly namespace: string }>
	/** IAM's Worker by its remote name; the application and its proxy bind it whatever env they deploy in. */
	readonly iamService?: string
	/** The installation's trace head sampling rate, written on the application Worker and its proxy; absent, no `traces`. */
	readonly traceSampling?: number
	/** The installation's R2 location hint, for a bucket the deploy creates; absent, R2 places it. */
	readonly locationHint?: LocationHint
	/** The installation's file retention in days, written on the application; absent, the deployer's default. */
	readonly fileRetentionDays?: number
	/** What the deployed proxy enforces and the application starts as; every run but a dry one carries it. */
	readonly approvedAccess?: RunnerApprovedAccess
	/** The serving object and the listed objects Control records (ADR-0070 §9); absent, the deployer's defaults. */
	readonly applicationObjects?: ApplicationObjects
	/** The version verifies a dump (`ProviderDeployInput.verifiesDump`); a runner older than the field ignores it. */
	readonly verifiesDump?: true
	/** Where a relocation moved the files bucket, as Control records it (ADR-0070 §12); absent, the bucket it was created with. */
	readonly filesLocation?: FilesLocation
	readonly dryRun?: boolean
	/**
	 * Shared secret the runner verifies before it touches D1 or the container; the binding alone proves
	 * nothing. Optional in the type because the wire boundary may omit it — the Worker refuses it there.
	 */
	readonly runnerKey?: string
	/** Exactly the Cloudflare account credential. IAM's admin key stays in the control plane (ADR-0022). */
	readonly credentials: {
		readonly CLOUDFLARE_ACCOUNT_ID: string
		readonly CLOUDFLARE_API_TOKEN: string
	}
	readonly secrets?: Readonly<Record<string, string>>
	readonly vars?: Readonly<Record<string, string>>
	readonly managedEnvironment?: Readonly<Record<string, string>>
	readonly artifactUpload?: {
		readonly url: string
		readonly bearer: string
		readonly appId: string
		readonly environment: string
		readonly serviceKey: string
		readonly release: string
		readonly runId: string
	}
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ENV_NAME = /^[a-z0-9-]+$/
const COMMIT_SHA = /^[0-9a-f]{40}$/
const isCanonicalCommit = (value: string): boolean => value.length === 40 && COMMIT_SHA.test(value)

/** Whitespace or a control character in a value that becomes an argv element or a filesystem path. */
const hasUnsafeChars = (value: string): boolean =>
	/\s/.test(value) || [...value].some((char) => {
		const code = char.codePointAt(0) ?? 0
		return code < 0x20 || code === 0x7f
	})

const isHttpsUrl = (value: string): boolean => {
	try {
		return new URL(value).protocol === 'https:'
	} catch {
		return false
	}
}

/**
 * The checkout-relative directory a relative `path` names, as the runner resolves it: `''` for the checkout itself
 * (`.`, `./` and no path), empty and `.` segments dropped, or null for an absolute path or one with a `..` segment.
 * The runner executes from this directory and Control reads the run's snapshot there, so both normalize with this.
 */
export const checkoutRelativeDirectory = (path: string | undefined): string | null => {
	if (path === undefined) return ''
	if (path.startsWith('/')) return null
	const segments = path.split('/')
	if (segments.includes('..')) return null
	return segments.filter((segment) => segment !== '' && segment !== '.').join('/')
}

/** A path that stays inside the checkout: relative, and with no `..` segment to climb out of it. */
const isContainedPath = (value: string): boolean =>
	value !== '' && !value.startsWith('/') && !hasUnsafeChars(value) && !value.split('/').includes('..')

// Entries preserve own environment names such as `__proto__`, which Zod's record parser drops.
const stringRecordSchema = z.preprocess(
	(value) => typeof value === 'object' && value !== null && !Array.isArray(value) ? Object.entries(value) : undefined,
	z.array(z.tuple([z.string(), z.string()])).transform((entries) => Object.fromEntries(entries)),
)

/**
 * Validate the Worker-to-runner JSON boundary by VALUE, not only by type: every field here becomes an
 * argv element, a filesystem path or a hostname inside the deploy container.
 */
const deploymentIdSchema = z.string().refine((id) => !hasUnsafeChars(id) && parseAppEnvironmentId(id) !== null)

export const cloudflareRunnerJobSchema = z.object({
	runId: z.string().regex(UUID),
	repoUrl: z.string().refine((value) => !hasUnsafeChars(value) && isHttpsUrl(value)),
	ref: z.string().min(1).refine((value) => !value.startsWith('-') && !hasUnsafeChars(value)),
	env: z.string().regex(ENV_NAME),
	namePrefix: z.string().min(1).refine(isNamePrefix).optional(),
	credentials: z.object({ CLOUDFLARE_ACCOUNT_ID: z.string().min(1), CLOUDFLARE_API_TOKEN: z.string().min(1) }).strict(),
	runnerKey: z.string().min(1).optional(),
	workerDir: z.string().refine(isContainedPath).optional(),
	configPath: z.string().refine(isContainedPath).optional(),
	stateNamespace: z.string().min(1).optional(),
	domain: z.string().refine((value) => isProxyHost(value.toLowerCase())).optional(),
	crossOrigins: z.array(z.string().refine(isCrossOrigin)).max(MAX_CROSS_ORIGINS).optional(),
	mcp: z.literal('cli').optional(),
	operationsOrigin: z.string().refine((origin) => isPolicyOrigin(origin, ['https:', 'http:'])).optional(),
	installationApps: z.array(deploymentIdSchema).optional(),
	stateNamespaces: z.array(z.object({ deployment: deploymentIdSchema, namespace: z.string().min(1) })).optional(),
	iamService: z.string().refine(isWorkerName).optional(),
	traceSampling: z.number().refine(isTraceSampling).optional(),
	locationHint: z.string().refine(isLocationHint).optional(),
	fileRetentionDays: z.number().refine(isFileRetentionDays).optional(),
	approvedAccess: runnerApprovedAccessSchema.optional(),
	applicationObjects: applicationObjectsSchema.optional(),
	verifiesDump: z.literal(true).optional(),
	filesLocation: z.string().refine(isFilesLocation).optional(),
	dryRun: z.boolean().optional(),
	secrets: stringRecordSchema.optional(),
	vars: stringRecordSchema.optional(),
	managedEnvironment: stringRecordSchema.optional(),
	artifactUpload: z.object({
		url: z.string().min(1),
		bearer: z.string().min(1),
		appId: z.string().min(1),
		environment: z.string().min(1),
		serviceKey: z.string().min(1),
		release: z.string().min(1),
		runId: z.string().min(1),
	}).optional(),
}).refine((job) => job.dryRun === true || isCanonicalCommit(job.ref))
	.refine((job) => crossOriginsFit(job.crossOrigins ?? [], job.domain))
	.refine((job) => job.dryRun === true || job.approvedAccess !== undefined)
	.refine((job) => job.approvedAccess === undefined || job.approvedAccess.namePrefix === job.namePrefix)

/**
 * Each origin once, never the environment's own domain: the rule the proxy manifest parser applies to the entry. A
 * refinement also runs over an origin its element check refused, so the host is read only from a valid one.
 */
function crossOriginsFit(origins: readonly string[], domain: string | undefined): boolean {
	const host = domain?.toLowerCase()
	return new Set(origins).size === origins.length && origins.every((origin) => isCrossOrigin(origin) && new URL(origin).hostname !== host)
}

export interface CloudflareCloneSource {
	readonly repoUrl: string
}

/** A run's terminal outcome plus what the executor reported: the IAM schema it compiled. */
export type CloudflareRunOutcome = ProviderTerminalOutcome & {
	readonly iamReconcile?: RunnerIamReconcile
	readonly dryRun?: boolean
	/** Why a failed run ended, as the runner recorded it, safe to log. */
	readonly error?: string
}

/** What the runner reports for a run after a control-plane restart: its persisted outcome, or still in flight. */
export type CloudflareRunRecovery = CloudflareRunOutcome | { readonly state: 'running' }

/** A Cloudflare deployment in Control's registry, with its stored target, whose custom state namespace no application may take. */
export interface InstallationDeployment extends AppEnvironment {
	readonly target?: ProviderEnvelope
}

export interface CloudflareControlOptions {
	/** The runner Worker's database exports; absent, no environment takes a backup while it writes. */
	readonly databaseExports?: DatabaseExportRunner
	readonly accountId: string
	readonly apiToken: string
	readonly runnerKey: string
	/**
	 * The installation's resource-name prefix (`FABRIKA_CLOUDFLARE_NAME_PREFIX`), sent with each job and used for every name
	 * Control derives itself; absent or `''`, none.
	 */
	readonly namePrefix?: string
	/** IAM's Worker by its remote name, sent with each job; absent, the deployer binds `${env}-propustka-worker`. */
	readonly iamService?: string
	/** The installation's trace head sampling rate (`FABRIKA_CLOUDFLARE_TRACE_SAMPLING`), sent with each job. */
	readonly traceSampling?: number
	/** The installation's R2 location hint (`FABRIKA_CLOUDFLARE_LOCATION_HINT`), sent with each job. */
	readonly locationHint?: LocationHint
	/** The installation's file retention in days (`FABRIKA_CLOUDFLARE_FILE_RETENTION_DAYS`), sent with each job. */
	readonly fileRetentionDays?: number
	/**
	 * What the installation states of its data jurisdiction (ADR-0113); `jurisdiction: null` ended one. Absent, it never
	 * stated any, and no request or job differs from an installation without the setting.
	 */
	readonly dataJurisdiction?: DataJurisdictionSetting
	/** Overridable for tests; the time a jurisdiction's exceptions are judged at. */
	readonly now?: () => Date
	/** Every Cloudflare deployment in Control's registry, sent with each job so another application's names are refused. */
	installationApps?(signal: AbortSignal): Promise<readonly InstallationDeployment[]>
	resolveSource(input: ProviderSourceResolutionInput): Promise<ProviderSourceResolution>
	prepareClone(source: ProviderSource, signal: AbortSignal, sourceBinding?: ProviderSourceBinding): Promise<CloudflareCloneSource>
	startRun(job: CloudflareRunnerJob): Promise<CloudflareRunOutcome>
	cancelRun(runId: string): Promise<void>
	recoverRun?(runId: string): Promise<CloudflareRunRecovery>
	/** Overridable for tests; the wait between two reads of Control's step boundary. */
	readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
	/**
	 * Overridable for tests; the Cloudflare API calls Control makes itself (`managedCredentials`, `suspension`, a rollback's
	 * code update).
	 */
	readonly cloudflareFetch?: CloudflareApiFetch
	/** Overridable for tests; how long a rollback's code update may take (`CODE_UPDATE_TIMEOUT_MS`). */
	readonly codeUpdateTimeoutMs?: number
	/** Overridable for tests; whether `deploy_stage` is served (`CLOUDFLARE_ISOLATED_BUILD`). */
	readonly isolatedBuild?: boolean
}

const BOUNDARY_INTERVAL_MS = 10_000

/** Read Control's step boundary while the runner works; a rejection that matters aborts the run signal. */
const readBoundaries = async (events: ProviderDeployInput['events'], sleep: CloudflareControlOptions['sleep'], stop: AbortSignal): Promise<void> => {
	try {
		for (;;) {
			await (sleep ?? abortableWait)(BOUNDARY_INTERVAL_MS, stop)
			await events.boundary().catch(() => {})
		}
	} catch {
		// `stop` aborted: the runner answered.
	}
}

const encodeEnvelope = <T>(codec: ProviderCodec<T>, value: T): ProviderEnvelope => ({
	provider: 'cloudflare',
	version: codec.version,
	payload: codec.encode(value),
})

const assertRegistrationApp = (input: ProviderRegistrationInput): void => {
	if (input.app.id !== input.environment.appId) {
		throw new Error(`Cloudflare environment belongs to app "${input.environment.appId}", expected "${input.app.id}"`)
	}
}

const normalizeRegistration = (input: ProviderRegistrationInput): ProviderRegistration => {
	assertRegistrationApp(input)
	const target = decodeEnvelope('target', 'cloudflare', input.environment.target, cloudflareStoredTargetCodec)
	const artifact = decodeEnvelope('artifact', 'cloudflare', input.environment.artifact, cloudflareArtifactCodec)
	return {
		app: input.app,
		environment: {
			...input.environment,
			target: encodeEnvelope(cloudflareStoredTargetCodec, target),
			artifact: encodeEnvelope(cloudflareArtifactCodec, artifact),
		},
	}
}

const recordedStateNamespace = (target: ProviderEnvelope | undefined): string | undefined =>
	target === undefined ? undefined : decodeEnvelope('target', 'cloudflare', target, cloudflareStoredTargetCodec).stateNamespace

/**
 * Why a deployment of `app` may not keep its oblaka state in the namespace its target names, or null. The state records
 * what an application owns, so it is another application's when it is the default `<app>-state` of one of `applications`
 * or one that a deployment of it names. A deployed application keeps its own default whoever else names it: the one that
 * names it is refused. So an application without a deployment is refused while another one names its default, whatever
 * it names itself. Environments of one application may share a namespace, which keeps their state by environment.
 */
const stateNamespaceRefusal = (
	app: string,
	target: ProviderEnvelope,
	deployments: readonly InstallationDeployment[],
	applications: readonly string[],
): string | null => {
	const ownDefault = `${app}${STATE_NAMESPACE_SUFFIX}`
	const namespace = recordedStateNamespace(target) ?? ownDefault
	if (PLATFORM_RESOURCE_NAMES.has(namespace)) {
		return `state namespace \`${namespace}\` is a Fabrika platform resource and cannot be used by an app`
	}
	const deployed = deployments.some((deployment) => deployment.app === app)
	const named = new Set(deployments.filter((deployment) => deployment.app !== app).map((deployment) => recordedStateNamespace(deployment.target)))
	if (!deployed && named.has(ownDefault)) {
		return `an environment of another application keeps its deployment state in \`${ownDefault}\`, the default of application \`${app}\`; move that environment's state, or choose another application id`
	}
	if (namespace === ownDefault) return null
	const foreign = named.has(namespace) || applications.some((id) => id !== app && namespace === `${id}${STATE_NAMESPACE_SUFFIX}`)
	return foreign
		? `state namespace \`${namespace}\` keeps the deployment state of another application; name one in the target's \`stateNamespace\` that only this application uses`
		: null
}

const awaitWithSignal = async <T>(signal: AbortSignal, invoke: () => Promise<T>): Promise<T> => {
	signal.throwIfAborted()
	const interrupted = Promise.withResolvers<never>()
	const abort = (): void => interrupted.reject(signal.reason)
	signal.addEventListener('abort', abort, { once: true })
	try {
		const result = await Promise.race([invoke(), interrupted.promise])
		signal.throwIfAborted()
		return result
	} catch (error) {
		signal.throwIfAborted()
		throw error
	} finally {
		signal.removeEventListener('abort', abort)
	}
}

/** The jurisdiction in force; undefined when the installation states none, or ended it. */
const jurisdictionInForce = ({ dataJurisdiction }: CloudflareControlOptions): DataJurisdictionInForce | undefined => {
	const jurisdiction = dataJurisdiction?.jurisdiction ?? null
	return dataJurisdiction === undefined || jurisdiction === null ? undefined : { jurisdiction, exceptions: dataJurisdiction.exceptions }
}

/** Where the environment's data is held: the setting with its own exceptions, and the jurisdiction its objects are in. */
interface AccessJurisdiction {
	readonly dataJurisdiction?: DataJurisdictionInForce
	readonly objectJurisdiction?: DataJurisdiction
	readonly objectsMovedFrom?: ObjectsPlace
}

const runnerApprovedAccess = (
	environment: ProviderEnvironment,
	namePrefix: string,
	jurisdiction: AccessJurisdiction,
): RunnerApprovedAccess | undefined =>
	environment.access === undefined
		? undefined
		: {
			kind: 'contract',
			contract: environment.access.contract,
			contractDigest: environment.access.contractDigest,
			framework: applicationRelease(environment.access),
			checker: environment.access.checker,
			platformRelease: PLATFORM_RELEASE,
			// Only a runner that builds in the sandbox knows this field, and the access is strict: an older runner, which
			// imports the config beside the account token, refuses the run instead of running it (ADR-0086).
			isolatedBuild: true,
			// Strict for the same reason: an older runner would create the storage anywhere (ADR-0113).
			...jurisdiction,
			...(namePrefix === '' ? {} : { namePrefix }),
			...(environment.access.storage === undefined ? {} : { storage: environment.access.storage }),
			...(environment.access.provisioningSecret === undefined ? {} : { provisioningSecret: environment.access.provisioningSecret }),
		}

const buildJob = async (options: CloudflareControlOptions, input: ProviderDeployInput): Promise<CloudflareRunnerJob> => {
	input.signal.throwIfAborted()
	if (input.environment.kind === 'dev') throw new Error('Cloudflare runs no dev environment (ADR-0049); a dev environment runs on Zerops only')
	assertRegistrationApp(input)
	const filesLocation = input.filesLocation
	// Only Control's own record supplies it, so anything else is a fault there, not a bucket to bind.
	if (filesLocation !== undefined && !isFilesLocation(filesLocation)) {
		throw new Error('Cloudflare deploy: the recorded files bucket location is neither an R2 location hint nor a data jurisdiction')
	}
	const objectJurisdiction = input.objectJurisdiction
	if (objectJurisdiction !== undefined && !isDataJurisdiction(objectJurisdiction)) {
		throw new Error("Cloudflare deploy: the recorded jurisdiction of the environment's objects is not one this release knows")
	}
	const { objectsMovedFrom } = input
	if (objectsMovedFrom !== undefined && !isObjectsPlace(objectsMovedFrom)) {
		throw new Error('Cloudflare deploy: a move names where the objects were, and this release does not know that place')
	}
	const storedTarget = decodeEnvelope('target', 'cloudflare', input.environment.target, cloudflareStoredTargetCodec)
	const artifact = decodeEnvelope('artifact', 'cloudflare', input.environment.artifact, cloudflareArtifactCodec)
	const ref = input.app.source.ref
	if (!input.dryRun && !isCanonicalCommit(ref)) {
		throw new Error('Cloudflare deploy requires a canonical 40-character commit SHA')
	}
	const listInstallationApps = options.installationApps
	const deployments = listInstallationApps === undefined
		? undefined
		: await awaitWithSignal(input.signal, () => listInstallationApps(input.signal))
	const self = { app: input.environment.appId, env: input.environment.env }
	const inForce = jurisdictionInForce(options)
	const setting = inForce && exceptionsFor(inForce, { self, installation: deployments ?? [], namePrefix: options.namePrefix ?? '' })
	const approvedAccess = runnerApprovedAccess(input.environment, options.namePrefix ?? '', {
		...(setting === undefined ? {} : { dataJurisdiction: setting }),
		...(objectJurisdiction === undefined ? {} : { objectJurisdiction }),
		...(objectsMovedFrom === undefined ? {} : { objectsMovedFrom }),
	})
	const release = input.environment.access === undefined ? undefined : applicationRelease(input.environment.access)
	// The deployer refuses it again from the contract it serves; this fails before the clone.
	if (approvedAccess !== undefined) {
		assertCloudflareContract(approvedAccess.contract, {
			capsSegments: release !== undefined && capsJobSegments(release),
			servesSql: release !== undefined && servesRawSql(release),
			servesServices: release !== undefined && servesServices(release),
		})
	}
	if (input.environment.access !== undefined) {
		assertObjectJurisdiction({
			guard: setting === undefined ? null : { setting, now: options.now?.() ?? new Date() },
			self,
			recorded: objectJurisdiction,
			release,
			postgres: accessStorage(input.environment.access) === 'postgres',
		})
	}
	const stateless = release !== undefined && !runsInObject(release)
	if (stateless) assertStatelessEnvironment(input.managedEnvironment, release)
	const refusal = deployments === undefined
		? null
		: stateNamespaceRefusal(input.app.id, input.environment.target, deployments, deployments.map(({ app }) => app))
	if (refusal !== null) throw new Error(`cloudflare: ${refusal}`)
	const source = await awaitWithSignal(input.signal, () => options.prepareClone(input.app.source, input.signal, input.sourceBinding))
	const installationApps = deployments?.map((deployment) => appEnvironmentId(deployment.app, deployment.env))
	const stateNamespaces = deployments?.flatMap((deployment) => {
		const stateNamespace = recordedStateNamespace(deployment.target)
		return stateNamespace === undefined ? [] : [{ deployment: appEnvironmentId(deployment.app, deployment.env), namespace: stateNamespace }]
	})
	const managedEnvironment: Record<string, string> = {}
	for (const [name, { value }] of Object.entries(input.managedEnvironment)) {
		// An older release's Worker would demand the hop secret from a proxy Worker that never sends it.
		if (value !== null && !(stateless && name === FABRIKA_PROXY_SECRET)) managedEnvironment[name] = value
	}
	return {
		runId: input.runId,
		repoUrl: source.repoUrl,
		ref,
		env: input.environment.env,
		...(options.namePrefix === undefined || options.namePrefix === '' ? {} : { namePrefix: options.namePrefix }),
		runnerKey: options.runnerKey,
		credentials: {
			CLOUDFLARE_ACCOUNT_ID: options.accountId,
			CLOUDFLARE_API_TOKEN: options.apiToken,
		},
		...(input.app.source.workerDir === undefined ? {} : { workerDir: input.app.source.workerDir }),
		configPath: artifact.configPath,
		...(storedTarget.stateNamespace === undefined ? {} : { stateNamespace: storedTarget.stateNamespace }),
		...(input.environment.domain === undefined ? {} : { domain: input.environment.domain }),
		...(input.environment.crossOrigins === undefined || input.environment.crossOrigins.length === 0
			? {}
			: { crossOrigins: input.environment.crossOrigins }),
		...(input.environment.mcp === undefined ? {} : { mcp: input.environment.mcp }),
		...(input.environment.operationsOrigin === undefined ? {} : { operationsOrigin: input.environment.operationsOrigin }),
		...(installationApps === undefined ? {} : { installationApps }),
		...(stateNamespaces === undefined || stateNamespaces.length === 0 ? {} : { stateNamespaces }),
		...(options.iamService === undefined || options.iamService === '' ? {} : { iamService: options.iamService }),
		...(options.traceSampling === undefined ? {} : { traceSampling: options.traceSampling }),
		...(options.locationHint === undefined ? {} : { locationHint: options.locationHint }),
		...(options.fileRetentionDays === undefined ? {} : { fileRetentionDays: options.fileRetentionDays }),
		...(approvedAccess === undefined ? {} : { approvedAccess }),
		...(input.applicationObjects === undefined ? {} : { applicationObjects: input.applicationObjects }),
		...(input.verifiesDump === undefined ? {} : { verifiesDump: true }),
		...(filesLocation === undefined ? {} : { filesLocation }),
		...(input.dryRun ? { dryRun: true } : {}),
		...(Object.keys(input.secrets).length === 0 ? {} : { secrets: input.secrets }),
		...(Object.keys(input.vars).length === 0 ? {} : { vars: input.vars }),
		...(Object.keys(managedEnvironment).length === 0 ? {} : { managedEnvironment }),
		...(input.artifactUpload === undefined ? {} : { artifactUpload: input.artifactUpload }),
	}
}

/**
 * Judge a terminal outcome's report before Control settles it. The runner may report the schema it compiled; Control
 * writes the approved one itself (ADR-0011), so a report is only evidence: a dry run that reports access, or a report
 * where Control approved none, fails the run.
 */
const settleOutcome = async (
	access: ProviderApprovedAccess | undefined,
	outcome: CloudflareRunOutcome,
	log: (line: string) => Promise<void>,
): Promise<ProviderTerminalOutcome> => {
	const terminal: ProviderTerminalOutcome = {
		state: outcome.state,
		...(outcome.exitCode === undefined ? {} : { exitCode: outcome.exitCode }),
		...(outcome.artifactState === undefined ? {} : { artifactState: outcome.artifactState }),
		...(outcome.state === 'failed' && outcome.untouched === true ? { untouched: true } : {}),
		...(outcome.codeUpdateDelaySeconds === undefined ? {} : { codeUpdateDelaySeconds: outcome.codeUpdateDelaySeconds }),
	}
	if (outcome.iamReconcile === undefined) return terminal
	const failed: ProviderTerminalOutcome = {
		state: 'failed',
		...(outcome.artifactState === undefined ? {} : { artifactState: outcome.artifactState }),
		...(outcome.codeUpdateDelaySeconds === undefined ? {} : { codeUpdateDelaySeconds: outcome.codeUpdateDelaySeconds }),
	}
	if (outcome.dryRun === true) {
		await log('reconcile-schema refused: a dry run reported access')
		return failed
	}
	if (access === undefined) {
		await log('reconcile-schema failed: reported access, but Control approved no access for this environment')
		return failed
	}
	return terminal
}

const cloudflareApi = (options: CloudflareControlOptions): WorkerSecretsOptions => ({
	accountId: options.accountId,
	apiToken: options.apiToken,
	...(options.namePrefix === undefined || options.namePrefix === '' ? {} : { namePrefix: options.namePrefix }),
	// An ended setting too: what was created under it stays where it is.
	...(options.dataJurisdiction === undefined ? {} : { bucketJurisdictions: DATA_JURISDICTIONS }),
	// Wrapped: a Worker refuses the global `fetch` called with another `this`.
	fetch: options.cloudflareFetch ?? ((url, init) => fetch(url, init)),
})

/** How long the rollback's code update may take before the run settles without it. */
const CODE_UPDATE_TIMEOUT_MS = 30_000

/**
 * After a rollback deploy succeeded, reset the application's objects onto it at once, so the failed version's instance
 * stops answering now rather than up to `delay` seconds later. Answers whether Cloudflare accepted it. A failure or a timeout
 * leaves the deferred update, which still arrives; the rollback itself succeeded, so the run does too.
 */
const rollbackCodeUpdate = async (
	options: CloudflareControlOptions,
	environment: ProviderEnvironment,
	delay: number,
	signal: AbortSignal,
	log: (line: string) => void | Promise<void>,
): Promise<boolean> => {
	try {
		const bounded = AbortSignal.any([signal, AbortSignal.timeout(options.codeUpdateTimeoutMs ?? CODE_UPDATE_TIMEOUT_MS)])
		const version = await updateObjectsNow(cloudflareApi(options), environment, bounded)
		await log(`rollback: deployed version ${version} again with an immediate Durable Object code update`)
		return true
	} catch (error) {
		signal.throwIfAborted()
		const reason = error instanceof Error ? error.message : 'unknown error'
		await log(`rollback: the immediate Durable Object code update failed (${reason}); the objects take the rollback up within ${delay} s`)
		return false
	}
}

/** The application's database as an approved access names it: Postgres through Hyperdrive, or its Durable Object's SQLite. */
const accessStorage = (access: ProviderApprovedAccess): 'sqlite' | 'postgres' => access.storage ?? 'sqlite'

/**
 * Refuse a candidate whose database the environment cannot serve, before it publishes (`validateAccess`):
 * - Postgres with a contract that owns its database: the platform migrates that Postgres itself (ADR-0098 rule 8);
 * - Postgres from an application release whose entry cannot run on it (`servesPostgresDatabase`);
 * - Postgres in an environment that deploys a config other than the root one, which Control read it from.
 *
 * A database other than the one the environment's publication names is refused by Control for every provider once a run
 * deployed (`assertStorageKept`): Fabrika moves no data between the object's SQLite and Postgres.
 */
const validateStorage = (environment: ProviderEnvironment, access: ProviderApprovedAccess): void => {
	const storage = accessStorage(access)
	if (storage === 'postgres') {
		if (access.contract.database === 'owned') {
			throw new Error(
				"cloudflare: the contract owns its database (database: 'owned'), and the platform migrates the Postgres of an application on Cloudflare itself (ADR-0098 rule 8); remove one of the two declarations, or deploy it to Zerops",
			)
		}
		if (access.provisioningSecret === undefined) {
			throw new Error(`cloudflare: Control read Postgres from ${CONFIG_FILE} without the name of its provisioning secret`)
		}
		const release = applicationRelease(access)
		if (!servesPostgresDatabase(release)) {
			throw new Error(
				`cloudflare: @fabrika/app ${release} cannot run on Postgres through Hyperdrive; raise its pin to ${POSTGRES_DATABASE_SINCE} or later, or remove \`database\` from ${CONFIG_FILE}`,
			)
		}
		const { configPath } = decodeEnvelope('artifact', 'cloudflare', environment.artifact, cloudflareArtifactCodec)
		if (checkoutRelativeDirectory(configPath) !== CONFIG_FILE) {
			throw new Error(
				`cloudflare: environment \`${environment.env}\` deploys the config \`${configPath}\`, and Control reads the database from \`${CONFIG_FILE}\` at the application's root: an environment on Postgres deploys that config`,
			)
		}
	}
}

/** Where an environment's objects are, for the first deploy Control records it at (`environmentObjectJurisdiction`). */
const objectJurisdictionOf =
	(options: CloudflareControlOptions, created: DataJurisdiction | null): NonNullable<ControlProvider['objectJurisdiction']> =>
	async ({ environment, signal }) => {
		const self = { app: environment.appId, env: environment.env }
		const installation = await options.installationApps?.(signal) ?? []
		// A release that cannot reach a jurisdiction creates its objects outside, where only an exception lets it.
		const inside = environment.access !== undefined && servesObjectJurisdiction(applicationRelease(environment.access)) ? created : null
		return environmentObjectJurisdiction(cloudflareApi(options), { self, installation, namePrefix: options.namePrefix ?? '' }, inside, signal)
	}

/** Build the Cloudflare control capability over its runner and source-resolution ports. */
/** Cloudflare's egress addresses share GitHub's 60 anonymous reads an hour with other tenants (ADR-0029). */
export const CLOUDFLARE_SOURCE: ProviderSourceCapabilities = { binding: 'connection', anonymous: 'refused' }

/** How long the exceptions a move's way back needs must still hold: a day, far beyond a move's switch and its deploy back. */
const WAY_BACK_MS = 86_400_000

export const createCloudflareControlProvider = (options: CloudflareControlOptions): ControlProvider => ({
	id: 'cloudflare',
	// The application's Worker forwards each request to its Durable Object with the environment's proxy secret.
	applicationHopSecret: true,
	// The environment's object serves Control's ops requests from the release that gets the composed row. An environment
	// on Postgres has none (ADR-0065 §10): its object only schedules jobs, and its database is its operator's to back up.
	opsChannel: (access) => accessStorage(access) === 'sqlite' && servesOps(applicationRelease(access)),
	// From the release whose object holds the barrier; the 0.9.0 prereleases before it serve only `inspect`.
	dataOperations: (access) =>
		accessStorage(access) === 'sqlite' && servesOps(applicationRelease(access)) && servesDataOperations(applicationRelease(access)),
	// From the release whose object records a bookmark and binds its version metadata; the deploy writes that binding.
	migrationBookmark: (access) =>
		accessStorage(access) === 'sqlite' && servesOps(applicationRelease(access)) && recordsMigrationBookmark(applicationRelease(access)),
	liveHub: (access) => servesLive(applicationRelease(access)),
	validateAccess: ({ environment, access }) => validateStorage(environment, access),
	// A contract's private service runs in a container the platform owns (ADR-0097); `buildJob` refuses it below the gate.
	servesServices: true,
	normalizeRegistration,
	targetRefusal: ({ appId, target, registered, applications }) => {
		const deployments = registered.map((deployment) => ({ app: deployment.appId, env: deployment.env, target: deployment.target }))
		return stateNamespaceRefusal(appId, target, deployments, applications)
	},
	environmentRemains: async ({ environment, signal }) => {
		if (environment.kind === 'dev') throw new Error('Cloudflare runs no dev environment (ADR-0049)')
		const target = decodeEnvelope('target', 'cloudflare', environment.target, cloudflareStoredTargetCodec)
		const self = { app: environment.appId, env: environment.env }
		const installation = await options.installationApps?.(signal) ?? []
		return environmentRemains(cloudflareApi(options), { self, stateNamespace: target.stateNamespace, installation }, signal)
	},
	dataJurisdiction: {
		setting: (now) => ({
			jurisdiction: jurisdictionInForce(options)?.jurisdiction ?? null,
			exceptions: reportedExceptions(options.dataJurisdiction ?? { exceptions: [] }, now),
		}),
		read: async ({ now, signal }) => {
			const installation = await options.installationApps?.(signal) ?? []
			const { dataJurisdiction: setting, iamService } = options
			// Without the setting too: an operator reads what lies outside before stating one.
			const api = { ...cloudflareApi(options), bucketJurisdictions: DATA_JURISDICTIONS }
			return jurisdictionReport(api, { setting, installation, iamService, now }, signal)
		},
		exceptions: async ({ environment: self, now, signal }) => {
			const setting = jurisdictionInForce(options)
			if (setting === undefined) return []
			const installation = await options.installationApps?.(signal) ?? []
			const own = exceptionsFor(setting, { self, installation, namePrefix: options.namePrefix ?? '' })
			const platform = platformResources(options.iamService)
			return reportedExceptions({ exceptions: own.exceptions.filter(({ resource }) => !platform.has(resource)) }, now)
		},
	},
	...(options.dataJurisdiction === undefined ? {} : { objectJurisdiction: objectJurisdictionOf(options, options.dataJurisdiction.jurisdiction) }),
	// A Postgres environment's Hyperdrive config, once its Workers are gone (ADR-0065 §10); nothing else is deleted.
	removeEnvironment: async ({ environment, signal, check }) => {
		const storage = environment.access === undefined ? 'sqlite' : accessStorage(environment.access)
		if (storage === 'sqlite') return { state: 'none' }
		const self = { app: environment.appId, env: environment.env }
		const installation = await options.installationApps?.(signal) ?? []
		return removeEnvironment(cloudflareApi(options), { self, storage, installation, ...(check === true ? { check } : {}) }, signal)
	},
	// A key Control re-issues reaches the application Worker as a secret of a new version, without a deploy.
	managedCredentials: {
		write: (input) => writeApplicationSecrets(cloudflareApi(options), input),
	},
	// An environment on Postgres is taken offline by `FABRIKA_SUSPENDED` on its Worker; one on SQLite by its object's
	// maintenance `closed`, which Control drives over the ops channel.
	suspension: createCloudflareSuspension(cloudflareApi(options)),
	filesRelocation: createCloudflareFilesRelocation({
		...cloudflareApi(options),
		locationHint: options.locationHint,
		dataJurisdiction: jurisdictionInForce(options)?.jurisdiction,
		mayLieOutside: (resource) => {
			const setting = jurisdictionInForce(options)
			return setting === undefined || isExcepted({ setting, now: new Date((options.now?.() ?? new Date()).getTime() + WAY_BACK_MS) }, resource)
		},
	}),
	dumpUploads: createCloudflareDumpUploads(cloudflareApi(options)),
	...(options.databaseExports === undefined
		? {}
		: { databaseExports: createCloudflareDatabaseExports(cloudflareApi(options), options.databaseExports) }),
	applicationRoot: (source) => checkoutRelativeDirectory(source.workerDir),
	applicationDialect: 'sqlite',
	source: CLOUDFLARE_SOURCE,
	// MCP authoring (ADR-0049): a second, unprotected environment of the app is its stage. `deploy_stage` waits for the
	// runner to build a workspace commit apart from the account token.
	authoring: cloudflareAuthoring(options.isolatedBuild),
	resolveSource: async (input) => {
		input.signal.throwIfAborted()
		const registration = normalizeRegistration(input)
		return awaitWithSignal(input.signal, () => options.resolveSource({ ...input, ...registration }))
	},
	deploy: async (input) => {
		const job = await buildJob(options, input)
		await input.events.externalId(input.runId)
		input.signal.throwIfAborted()
		const interrupted = Promise.withResolvers<never>()
		const abort = (): void => {
			const reason: unknown = input.signal.reason
			if (reason instanceof ProviderInvocationAbort && reason.kind === 'cancel_requested') {
				// A boundary that finds the lease lost forbids the cancel (ADR-0044).
				void input.events.boundary().catch((error: unknown) => error).then((crossed) => isLeaseLoss(crossed) ? undefined : options.cancelRun(input.runId))
					.catch(() => {})
			}
			interrupted.reject(reason)
		}
		input.signal.addEventListener('abort', abort, { once: true })
		const stopBoundaries = new AbortController()
		const boundaries = readBoundaries(input.events, options.sleep, stopBoundaries.signal)
		let outcome: CloudflareRunOutcome
		try {
			outcome = await Promise.race([options.startRun(job), interrupted.promise])
		} catch (error) {
			input.signal.throwIfAborted()
			throw error
		} finally {
			input.signal.removeEventListener('abort', abort)
			stopBoundaries.abort()
			await boundaries
		}
		input.signal.throwIfAborted()
		if (input.dryRun) return outcome
		const settled = await settleOutcome(input.environment.access, outcome, async (line) => input.events.log(line))
		if (settled.state !== 'succeeded' || input.rollback !== true) return settled
		const delay = settled.codeUpdateDelaySeconds ?? APPLICATION_CODE_UPDATE_DELAY_S
		const replaced = await rollbackCodeUpdate(options, input.environment, delay, input.signal, (line) => input.events.log(line))
		return replaced ? { ...settled, replacedRunning: true } : settled
	},
	reconcile: async (input) => {
		input.signal.throwIfAborted()
		const recoverRun = options.recoverRun
		if (recoverRun === undefined) return { state: 'running' }
		const recovery = await awaitWithSignal(input.signal, () => recoverRun(input.runId))
		if (recovery.state === 'running') return { state: 'running' }
		const log = async (line: string): Promise<void> => {
			if (input.log === undefined) console.error(`run ${input.runId}: ${line}`)
			else await input.log(line)
		}
		// The run's own log may have been lost with the runner, or never begun.
		if (recovery.error !== undefined) await log(`the runner ended the run: ${recovery.error}`)
		const outcome = await settleOutcome(input.environment.access, recovery, log)
		if (outcome.state === 'succeeded' && recovery.dryRun !== true && input.rollback === true) {
			await rollbackCodeUpdate(options, input.environment, outcome.codeUpdateDelaySeconds ?? APPLICATION_CODE_UPDATE_DELAY_S, input.signal, log)
		}
		return {
			state: outcome.state,
			...(outcome.exitCode === undefined ? {} : { exitCode: outcome.exitCode }),
			...(outcome.artifactState === undefined ? {} : { artifactState: outcome.artifactState }),
			...(outcome.untouched === true ? { untouched: true } : {}),
			...(recovery.dryRun === true ? { dryRun: true } : {}),
		}
	},
	cancel: async (input) => {
		input.signal.throwIfAborted()
		const interrupted = Promise.withResolvers<never>()
		const abort = (): void => interrupted.reject(input.signal.reason)
		input.signal.addEventListener('abort', abort, { once: true })
		try {
			await Promise.race([options.cancelRun(input.runId), interrupted.promise])
			input.signal.throwIfAborted()
			return { state: 'settled' }
		} finally {
			input.signal.removeEventListener('abort', abort)
		}
	},
})
