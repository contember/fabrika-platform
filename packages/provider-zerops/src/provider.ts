// The Zerops provider owns its plan and every effect needed to execute it.
//
// A Zerops deploy is HTTP and nothing else (ADR-0003) — no container, no shell, no filesystem — so this
// driver's whole side-effect surface is one REST client (`./collaborators.ts`). It never spawns a process and has
// no `runCommand` to be handed.
//
// The interesting step is `await-version`: fabrika does not RUN the build, it WATCHES one the platform
// runs. Recovery never resumes a deploy (ADR-0044): a version reserved but never triggered is deleted, and
// one whose build may have been requested is settled only by polling it.

import { FABRIKA_SOURCE_MAP_UPLOAD_KEY, managedValue, staleManagedVariables } from '@fabrika/auth-core'
import { type OperationsSourceMapUploadState, readSourceMapUploadReport } from '@fabrika/operations-contract/releases'
import {
	awaitSettlement,
	type DeployRunContext,
	type DeployStepResult,
	followLeaseLoss,
	type JsonValue,
	type ProviderApprovedAccess,
	type ProviderDeployInput,
	ProviderInvocationAbort,
	type ProviderManagedEnvironment,
	type ProviderRunEvents,
	type RunAttempt,
	runDeploy,
	type RunObservation,
} from '@fabrika/provider-contract'
import {
	readableContent,
	waitForProcess,
	ZEROPS_ACTIVE,
	ZEROPS_PROCESS_FINISHED,
	ZEROPS_PROCESS_TERMINAL,
	ZEROPS_TERMINAL,
	type ZeropsApi,
	ZeropsApiError,
	type ZeropsAppVersion,
	type ZeropsBackupFile,
	type ZeropsBackupStart,
	type ZeropsLogAccess,
	type ZeropsProcess,
	type ZeropsService,
	type ZeropsServiceAutoscaling,
} from './api'
import {
	defaultZeropsCollaborators,
	type Sleeper,
	systemClock,
	type ZeropsClock,
	type ZeropsCollaboratorFactory,
	type ZeropsCollaborators,
} from './collaborators'
import { assertZeropsInvariants, renderYaml } from './compile'
import {
	MIN_PROCESS_CONNECTIONS,
	ZEROPS_MAX_CONTAINERS,
	ZEROPS_POSTGRES_MIN_RAM_GB,
	type ZeropsDatabaseDemand,
	zeropsDatabaseMinRam,
	zeropsPostgresMaxConnections,
	zeropsProcessConnections,
} from './database-budget'
import {
	ownedBootMinRam,
	PLATFORM_TYPESCRIPT_VERSION,
	renderLockedExecutionDescriptor,
	renderOwnedBootstrapDescriptor,
	zeropsJobProcesses,
	type ZeropsLockedExecution,
	zeropsStartMinRam,
} from './execution'
import {
	createdServices,
	declaredBuckets,
	formatExposureFindings,
	formatStorageProvenance,
	parseStorageProvenance,
	readExposure,
	STORAGE_PROVENANCE_KEY,
} from './exposure'
import {
	assertApplicationSecretName,
	assertAuthoredManagedDocument,
	assertAuthoredManagedInputs,
	assertNoStoredRuntimeVariable,
	overlayRelease,
} from './managed-env'
import {
	applicationDatabaseOf,
	type FabrikaImportDocument,
	type FabrikaManifest,
	lockedExecutionFor,
	manifestServiceHostnames,
	verifyZeropsArtifactSourceDescriptor,
} from './manifest'
import { readOwnedBootstrapGate, runOwnedBootstrap } from './owned-bootstrap'
import {
	assertOwnedDatabaseNamesUnused,
	FABRIKA_BOOTSTRAP_DATABASE_URL,
	loginPasswordVariables,
	missingLoginPasswords,
	OWNED_BOOTSTRAP_DIGEST,
	ownedBootHostname,
} from './owned-database'
import { buildZeropsPlan, resolveDeployHostname, type ZeropsStep } from './plan'
import { ZEROPS_VERSION_DEADLINE_MS, zeropsRunAttempt } from './run-attempt'
import { allowedReferenceHosts, assertNoPlatformOnlyReference, foreignReferenceHost } from './service-references'
import { isZeropsUploadDestination } from './source'
import type { ZeropsRunState, ZeropsRuntimeSource, ZeropsRuntimeTarget } from './types'

export const CANCELLED = 'deploy cancelled'

export interface ZeropsDeployRun {
	readonly appId: string
	readonly env: string
	readonly secrets: Readonly<Record<string, string>>
	readonly vars: Readonly<Record<string, string>>
	/** Platform-owned runtime configuration, separate from operator-managed application vars. */
	readonly managedEnvironment: ProviderManagedEnvironment
	readonly target: ZeropsRuntimeTarget
	readonly artifact: FabrikaManifest
	/** Control's approved access for the environment (ADR-0050); the lock-down and the IAM schema come from it. */
	readonly access?: ProviderApprovedAccess
	/** The run-scoped source-map destination Control minted; the build uploads to it. */
	readonly artifactUpload?: ProviderDeployInput['artifactUpload']
	/** Control's `backupBeforeMigrations`, with the run whose tag the backup carries. Absent: no backup. */
	readonly backupBeforeMigrations?: { readonly migrations: readonly string[]; readonly runId: string }
	readonly dryRun: boolean
	readonly signal: AbortSignal
	readonly events: ProviderRunEvents
}

export interface ZeropsDeployResult {
	readonly appId: string
	readonly env: string
	readonly status: 'succeeded' | 'failed'
	readonly steps: readonly DeployStepResult[]
	/** Whether the build's source maps reached Operations; absent when the run had no upload to make. */
	readonly artifactState?: OperationsSourceMapUploadState
}

/** How often `await-version` asks Zerops for the version's status. */
const POLL_INTERVAL_MS = 3000

/**
 * `backup-database` waits at most this long of elapsed time for the backup to be stored, request times included, and
 * never past the run's own deadline. The build that follows has the rest of `ZEROPS_VERSION_DEADLINE_MS`.
 */
export const ZEROPS_BACKUP_WAIT_MS = 30 * 60 * 1000
/** How long to wait between two lists of a backup that runs in the background. */
const BACKUP_POLL_INTERVAL_MS = 10_000
/** The backup request answers within the platform's 10 s window, past which it reports the backup `async`. */
export const ZEROPS_BACKUP_REQUEST_TIMEOUT_MS = 60_000
export const ZEROPS_BACKUP_LIST_TIMEOUT_MS = 30_000

/**
 * The tag of the backup a run takes before its migrations may change stored data. A user tag is at most 24 characters of
 * `[A-Za-z0-9:_-]`, so it carries the first 20 of the run id's own: a UUIDv7's, which start with its timestamp.
 * The tag is not protected: default retention removes a manual backup only past 50 files or 5 GiB, while protected ones
 * would pile up toward the project's backup storage, past which no backup is stored at all.
 */
export const zeropsBackupTag = (runId: string): string => `run-${runId.replace(/[^A-Za-z0-9]/g, '').slice(0, 20)}`

/** Abandon the step if the run was cancelled. Checked before every real mutation and each poll iteration. */
const assertRunning = (signal: AbortSignal): void => {
	if (signal.aborted) {
		if (signal.reason instanceof ProviderInvocationAbort) throw signal.reason
		throw new Error(CANCELLED)
	}
}

const PLACEHOLDER = /\$\{([A-Z][A-Z0-9_]*)\}/g

/** Fields that decide WHAT a service is: a placeholder there would let a value redefine the service. */
const STRUCTURAL_FIELDS: readonly string[] = ['hostname', 'type', 'envIsolation', 'override']

/** Rebuild the tree with every string leaf resolved — arrays and nested objects included. */
const substituteLeaves = (value: JsonValue, resolve: (text: string) => string): JsonValue => {
	if (typeof value === 'string') {
		return resolve(value)
	}
	if (Array.isArray(value)) {
		return value.map((item) => substituteLeaves(item, resolve))
	}
	if (value !== null && typeof value === 'object') {
		return substituteRecord(value, resolve)
	}
	return value
}

const substituteRecord = (
	record: { readonly [key: string]: JsonValue },
	resolve: (text: string) => string,
): { [key: string]: JsonValue } => {
	const substituted: { [key: string]: JsonValue } = {}
	for (const [key, entry] of Object.entries(record)) {
		const planted = key.match(PLACEHOLDER)
		if (planted !== null) {
			throw new Error(`zerops: placeholder \`${String(planted[0])}\` stands in an import document key; a variable may only fill a value`)
		}
		// Defined rather than assigned: a literal `__proto__` key would otherwise set the prototype.
		Object.defineProperty(substituted, key, {
			value: substituteLeaves(entry, resolve),
			enumerable: true,
			writable: true,
			configurable: true,
		})
	}
	return substituted
}

/** A structural field that moved means a placeholder sat where only the compiler may write. */
const assertStructureUnchanged = (before: FabrikaImportDocument, after: FabrikaImportDocument): void => {
	if (JSON.stringify(before.project) !== JSON.stringify(after.project)) {
		throw new Error('zerops: variable substitution changed the project entry; a variable may not stand in the project fabrika creates')
	}
	for (const [index, service] of after.services.entries()) {
		const original = before.services[index]
		for (const field of STRUCTURAL_FIELDS) {
			if (original?.[field] !== service[field]) {
				throw new Error(`zerops: variable substitution changed service field \`${field}\`; a variable may not stand in a service's identity`)
			}
		}
	}
}

/** Substitution is a single pass, so a placeholder left in the document came out of a variable's VALUE. */
const assertNoPlaceholderLeft = (document: FabrikaImportDocument): void => {
	const refuse = (text: string): void => {
		const left = text.match(PLACEHOLDER)
		if (left !== null) {
			throw new Error(`zerops: placeholder \`${String(left[0])}\` survived substitution; a variable value may not carry one`)
		}
	}
	const visitRecord = (record: { readonly [key: string]: JsonValue }): void => {
		for (const [key, entry] of Object.entries(record)) {
			refuse(key)
			visit(entry)
		}
	}
	const visit = (value: JsonValue): void => {
		if (typeof value === 'string') {
			refuse(value)
			return
		}
		if (Array.isArray(value)) {
			for (const item of value) visit(item)
			return
		}
		if (value !== null && typeof value === 'object') {
			visitRecord(value)
		}
	}
	if (document.project !== undefined) {
		visitRecord(document.project)
	}
	for (const service of document.services) {
		visitRecord(service)
	}
}

/**
 * Resolve the manifest's declared variables INTO THE DOCUMENT — never into the rendered YAML, where a
 * value carrying a quote or a newline would be read as structure and could add a service or turn
 * `envIsolation` off. Only variables the manifest declares resolve; every other placeholder fails the
 * deploy, and so does a value that names a service outside the app (Zerops resolves `${host_KEY}`
 * regardless of isolation). The document is re-checked here because this is the last point it is an object.
 */
export function interpolateManifest(
	document: FabrikaImportDocument,
	declared: readonly string[],
	values: Record<string, string>,
	ownHostnames: readonly string[],
): FabrikaImportDocument {
	assertAuthoredManagedDocument(document.services)
	assertAuthoredManagedInputs({ variableNames: [...declared, ...Object.keys(values)], secretNames: [] })
	const allowed = new Set(declared)
	const hosts = allowedReferenceHosts(ownHostnames)
	const resolve = (text: string): string => {
		const substituted = text.replace(PLACEHOLDER, (_placeholder, name: string) => {
			if (!allowed.has(name)) {
				throw new Error(`zerops: manifest uses undeclared variable \`${name}\``)
			}
			const value = values[name]
			if (value === undefined) {
				throw new Error(`zerops: manifest variable \`${name}\` has no deploy-time value`)
			}
			const foreign = foreignReferenceHost(value, hosts)
			if (foreign !== null) {
				throw new Error(`zerops: manifest variable \`${name}\` references service \`${foreign}\`, which this app does not own`)
			}
			assertNoPlatformOnlyReference(value, `manifest variable \`${name}\``)
			return value
		})
		if (substituted === text) return substituted
		// Adjacent values can spell a reference neither of them carries alone.
		const foreign = foreignReferenceHost(substituted, hosts)
		if (foreign !== null) {
			throw new Error(`zerops: a substituted value references service \`${foreign}\`, which this app does not own`)
		}
		assertNoPlatformOnlyReference(substituted, 'a substituted value')
		return substituted
	}
	const services = document.services.map((service) => substituteRecord(service, resolve))
	const substituted: FabrikaImportDocument = document.project === undefined
		? { services }
		: { project: substituteRecord(document.project, resolve), services }
	assertZeropsInvariants(substituted)
	assertStructureUnchanged(document, substituted)
	assertNoPlaceholderLeft(substituted)
	assertAuthoredManagedDocument(substituted.services)
	return substituted
}

/** Human-readable failure for a version that finished in a non-`ACTIVE` state. */
const terminalFailure = (version: ZeropsAppVersion, checks: boolean): string => {
	if (version.status === 'BACKUP') {
		return `app-version ${version.id} was superseded by a newer version before it went live`
	}
	if (version.status === 'CANCELLED') {
		return `app-version ${version.id} was cancelled`
	}
	return `Zerops pipeline failed: app-version ${version.id} is ${version.status ?? 'in an unknown state'}${activationHint(version, checks)}`
}

/**
 * What a version that built but did not activate tells the operator. Zerops' own log of it is the refused readiness
 * attempts, which read as a server that never started whatever stopped it. `checks`: the generated init commands run
 * the migrations and the schema check, as for a contract application with a database.
 */
const activationHint = (version: ZeropsAppVersion, checks: boolean): string => {
	if (version.status !== 'DEPLOY_FAILED') return ''
	const failed = ': an init command failed or the readiness check never answered'
	return checks
		? `${failed}. The init commands run the migrations and the schema check; the runtime lines above show how far they got`
		: failed
}

/**
 * What this invocation learned on the way. The reserved version and whether its build was requested are the
 * checkpoint, which `runDeploy` holds (`DeployRunContext`).
 */
interface Attempt {
	/** Hostname → id of every service this run's import created. */
	created?: ReadonlyMap<string, string>
	/** The provenance marker `write-service-env` writes, or null to remove a marker no bucket needs any more. */
	storageProvenance?: string | null
	uploadUrl?: string
	processId?: string
	/** What the build's source-map upload reported in its log, once a relayed line said so. */
	sourceMaps?: OperationsSourceMapUploadState
	/** The most connections each process of the application opens, as `size-database` sized them. */
	databaseConnections?: number
}

/** Everything one step's executor needs, bundled so the per-kind handlers stay small. */
interface StepEnv {
	run: ZeropsDeployRun
	zerops: ZeropsCollaborators
	/** The compiled import document + its YAML text, materialized once in `open()`. */
	compiled: { yaml: string; hostnames: string[] }
	log: (line: string) => void
	signal: AbortSignal
	dryRun: boolean
	attempt: Attempt
	/** What Control handed (`parseManagedEnvironment`). */
	managed: ProviderManagedEnvironment
	/** `await-version` gives up at this instant. */
	deadlineMs: number
	/** The run's candidate, which `runDeploy` records and settles. */
	candidate: RunAttempt<ZeropsRunState>
}

const requireSource = (env: StepEnv): { runtime: ZeropsRuntimeSource; client: NonNullable<ZeropsCollaborators['source']> } => {
	const runtime = env.run.target.source
	const client = env.zerops.source
	if (runtime === undefined || client === undefined) {
		throw new Error('zerops: upload-backed deploy requires source coordinates and a source client')
	}
	return { runtime, client }
}

const requireVersion = (deployRun: DeployRunContext<ZeropsRunState>, step: string): ZeropsRunState => {
	const checkpoint = deployRun.checkpoint
	if (checkpoint === undefined) throw new Error(`zerops: ${step} has no reserved app-version (reserve-version did not run)`)
	return checkpoint
}

/**
 * The newest records each relay read asks for. A failed schema check prints up to `MAX_PRINTED_SCHEMA_LINES` lines at
 * once, which must fit one window; the log service answered 10,000 (measured 2026-12-07).
 */
const RELAY_LOG_WINDOW = 2000

/**
 * Relay ONE app version's build log into the run's progress sink.
 *
 * Scoped to the version being deployed: the runtime service's log window mixes every version that ever ran
 * on it, so an unscoped read stamps a run's log with lines from earlier releases. `appVersionId` selects
 * the build lines and `since` — the version's pipeline start — cuts the runtime ones
 * (see `ZeropsApi.readBuildLog`). Before the platform reports a pipeline start there is nothing to cut
 * against, so no runtime line is relayed yet. The cut is by time, so the OUTGOING container's own lines
 * still arrive until it is replaced; what it removes is every earlier version's history.
 *
 * Deliberately FAILURE-TOLERANT: a log service must never be able to fail a deploy, so an error degrades
 * to "no lines relayed" and the run still succeeds or fails on the platform's process and app-version
 * statuses.
 *
 * Relay is pull-based (ADR-0003), so each poll re-reads a window that overlaps the last one; `seen` keeps
 * the run log from repeating itself. Two genuinely identical lines with no timestamp collapse into one —
 * an acceptable trade for not printing the same window every three seconds.
 */
const relayLog = async (
	env: StepEnv,
	access: ZeropsLogAccess | null,
	seen: Set<string>,
	appVersionId: string,
	since: string | undefined,
): Promise<void> => {
	if (access === null) {
		return
	}
	try {
		const lines = await env.zerops.api.readBuildLog({
			access,
			serviceId: env.run.target.serviceId,
			appVersionId,
			...(since === undefined ? {} : { since }),
			limit: RELAY_LOG_WINDOW,
			signal: env.signal,
		})
		for (const line of lines) {
			const key = `${line.timestamp ?? ''}\u0000${line.message}`
			if (seen.has(key)) {
				continue
			}
			seen.add(key)
			env.log(`  │ ${line.message}`)
			const reported = readSourceMapUploadReport(line.message)
			if (reported !== null) env.attempt.sourceMaps = reported
		}
	} catch (error) {
		env.log(`  [warn] build-log relay unavailable: ${error instanceof Error ? error.message : 'unknown error'}`)
	}
}

/** Ask Zerops for a log grant, tolerating its absence for the same reason `relayLog` tolerates a failure. */
const openLog = async (env: StepEnv): Promise<ZeropsLogAccess | null> => {
	try {
		return await env.zerops.api.getLogAccess({ projectId: env.run.target.projectId, signal: env.signal })
	} catch (error) {
		env.log(`  [warn] build-log relay unavailable: ${error instanceof Error ? error.message : 'unknown error'}`)
		return null
	}
}

/**
 * Poll the trigger process and `/app-version` until the version reaches a terminal state, relaying the
 * build log as it goes. The process is optional because the trigger response may omit its id.
 *
 * A cancelled run asks Zerops to cancel the BUILD too: the platform is running the work, so abandoning the
 * poll loop without telling it leaves a build container burning through the pipeline's hour. A lost lease
 * gives no such permission (ADR-0044), so it stops without touching the build. `awaitSettlement` owns both.
 */
const awaitVersion = async (env: StepEnv, checkpoint: ZeropsRunState, processId: string | undefined, checks: boolean): Promise<void> => {
	const { zerops, log } = env
	const { appVersionId } = checkpoint
	const access = await openLog(env)
	const seen = new Set<string>()
	let previous: string | undefined
	const observe = async (signal: AbortSignal): Promise<RunObservation> => {
		let process: ZeropsProcess | undefined
		let version: ZeropsAppVersion
		try {
			process = processId === undefined ? undefined : await zerops.api.getProcess({ processId, signal })
			version = await zerops.api.getAppVersion({ appVersionId, signal })
		} catch (cause) {
			log(`  ${appVersionId}: status observation unavailable; retrying`)
			return { state: 'unobservable', cause }
		}
		if (signal.aborted) return { state: 'pending' }
		if (
			version.id !== appVersionId || (version.serviceStackId !== undefined && version.serviceStackId !== env.run.target.serviceId)
			|| (processId !== undefined && process?.id !== processId)
			|| (process?.appVersionId !== undefined && process.appVersionId !== appVersionId)
		) {
			throw new Error('zerops: status observation has different coordinates')
		}
		if (version.status !== previous) {
			log(`  ${appVersionId}: ${version.status ?? 'unknown'}`)
			previous = version.status
		}
		await relayLog(env, access, seen, appVersionId, version.build?.pipelineStart)

		if (process?.status !== undefined && ZEROPS_PROCESS_TERMINAL.has(process.status) && process.status !== ZEROPS_PROCESS_FINISHED) {
			return {
				state: 'failed',
				reason: `zerops: pipeline process ${process.id} is ${process.status} while app-version ${appVersionId} is ${
					version.status ?? 'in an unknown state'
				}${activationHint(version, checks)}`,
			}
		}
		if (version.status === ZEROPS_ACTIVE) return { state: 'active' }
		if (version.status !== undefined && ZEROPS_TERMINAL.has(version.status)) return { state: 'failed', reason: terminalFailure(version, checks) }
		return { state: 'pending' }
	}
	await awaitSettlement({
		attempt: env.candidate,
		checkpoint,
		events: env.run.events,
		signal: env.signal,
		giveUpAtMs: env.deadlineMs,
		intervalMs: POLL_INTERVAL_MS,
		sleep: zerops.sleep,
		observe,
	})
}

interface CreatedBucket {
	readonly hostname: string
	readonly id: string
}

/** The declared buckets this import reports creating. */
const createdBucketsOf = (artifact: FabrikaManifest, created: ReadonlyMap<string, string>): CreatedBucket[] =>
	declaredBuckets(artifact).flatMap((hostname) => {
		const id = created.get(hostname)
		return id === undefined ? [] : [{ hostname, id }]
	})

/**
 * Record this import's buckets in the provenance marker before any other step can fail: the import's answer is the only
 * evidence of creation, since a re-apply reports nothing for a service that exists. Merged here, never narrowed;
 * `write-service-env` sets the verified set. A sensitive marker of an earlier release cannot be merged and is replaced.
 */
const recordCreatedBuckets = async (env: StepEnv, buckets: readonly CreatedBucket[], signal: AbortSignal): Promise<void> => {
	const { zerops, log, run } = env
	const serviceId = run.target.serviceId
	try {
		const records = await zerops.api.listServiceEnv({ serviceId, signal })
		const recorded = parseStorageProvenance(readableContent(records.find((record) => record.key === STORAGE_PROVENANCE_KEY)))
		if (buckets.every((bucket) => recorded.has(bucket.id))) return
		const value = formatStorageProvenance([...recorded, ...buckets.map((bucket) => bucket.id)])
		await zerops.api.putServiceEnv({ serviceId, key: STORAGE_PROVENANCE_KEY, value, sensitive: false, signal })
		log(`  ${STORAGE_PROVENANCE_KEY}: recorded the bucket(s) this import created`)
	} catch (error) {
		// The run log is then the one record of the evidence; the refusal a later run raises names the remedy.
		const named = buckets.map((bucket) => `\`${bucket.hostname}\` (${bucket.id})`).join(', ')
		log(`  [warn] this import created bucket(s) ${named}, but ${STORAGE_PROVENANCE_KEY} on ${serviceId} could not record them`)
		throw error
	}
}

/**
 * The exposure read-back (ADR-0043): before a version can activate, every declared service must read
 * `subdomainAccess: false`, and every object-storage service must be one this import created or the provenance
 * marker names. A refusal raises an Operations alert, best-effort, and fails the run before any version exists.
 */
const verifyExposure = async (env: StepEnv): Promise<void> => {
	const { zerops, log, signal, run } = env
	const { artifact, target } = run
	if (env.dryRun) {
		log('  [dry-run] would read back subdomain access and bucket provenance of every declared service')
		return
	}
	const { findings, bucketIds, marker } = await readExposure({
		api: zerops.api,
		artifact,
		projectId: target.projectId,
		serviceId: target.serviceId,
		created: env.attempt.created ?? new Map<string, string>(),
		createdBuckets: target.createdBuckets ?? [],
		signal,
		assertRunning,
	})
	if (marker === 'sensitive') {
		log(`  [warn] ${STORAGE_PROVENANCE_KEY} was written sensitive by an earlier release; it names no bucket until it is rewritten readable`)
	}
	if (findings.length > 0) {
		const dsn = managedValue(env.managed, 'FABRIKA_OPERATIONS_DSN')
		if (dsn !== null) {
			const alert = { appId: run.appId, env: run.env, release: managedValue(env.managed, 'FABRIKA_RELEASE'), findings }
			await zerops.alertExposure({ dsn, alert, signal }).then(
				() => log('  raised an Operations alert'),
				() => log('  [warn] the Operations alert could not be sent'),
			)
		}
		throw new Error(formatExposureFindings(findings))
	}
	env.attempt.storageProvenance = bucketIds.length > 0 ? formatStorageProvenance(bucketIds) : null
	log(
		`  ${manifestServiceHostnames(artifact).length} service(s) without subdomain access${
			bucketIds.length === 0 ? '' : `; ${bucketIds.length} bucket(s) of platform provenance`
		}`,
	)
}

/** Write the managed variables Control handed; `FABRIKA_RELEASE` is never a service variable (ADR-0044). */
const writeServiceEnv = async (env: StepEnv): Promise<void> => {
	const { zerops, log, signal, managed } = env
	const serviceId = env.run.target.serviceId
	const written = Object.entries(managed).flatMap(([key, { value, credential }]) =>
		key === 'FABRIKA_RELEASE' || value === null ? [] : [{ key, value, credential }]
	)
	const writtenKeys = new Set(written.map(({ key }) => key))
	// Without approved access `raise-start-memory` refuses the run, as before; only an approved owned contract has logins.
	const owned = env.run.access === undefined ? null : lockedExecutionFor(env.run.artifact, env.run, env.dryRun)?.owned ?? null
	if (env.dryRun) {
		const upload = env.run.artifactUpload !== undefined
		const removed = Object.keys(managed).filter((key) => key !== 'FABRIKA_RELEASE' && !writtenKeys.has(key))
		log(
			`  [dry-run] would write service variables on ${serviceId}: ${
				[...writtenKeys, ...(upload ? [FABRIKA_SOURCE_MAP_UPLOAD_KEY] : [])].join(', ') || '(none)'
			}`,
		)
		log(
			`  [dry-run] would remove service variables on ${serviceId} if present: ${
				[...removed, ...(upload ? [] : [FABRIKA_SOURCE_MAP_UPLOAD_KEY])].join(', ') || '(none)'
			}`,
		)
		log(`  [dry-run] would remove every other job, webhook, connector, mail and platform variable on ${serviceId}`)
		if (owned !== null) {
			log(`  [dry-run] would generate each absent login password on ${serviceId}: ${loginPasswordVariables(owned.runtime).join(', ')}`)
		}
		return
	}
	assertRunning(signal)
	// One read: every write below waits for its own user-data sync, so the build request never meets `userDataSyncRunning`.
	const records = await zerops.api.listServiceEnv({ serviceId, signal })
	// Control hands a non-dev deploy no secret: Zerops keeps them on this service, as the sensitive records `secrets.put`
	// writes. A descriptor's `run.envVariables` are listed here too, readable, and are the repository's to author.
	assertNoStoredRuntimeVariable(records.filter((record) => record.sensitive).map((record) => record.key))
	const changes: ServiceEnvChange[] = []
	const put = (key: string, value: string, sensitive: boolean): void => {
		changes.push({ line: `${key}: updated`, apply: () => zerops.api.putServiceEnv({ serviceId, key, value, sensitive, signal }) })
	}
	const remove = (key: string, envId: string): void => {
		changes.push({ line: `${key}: removed`, apply: () => zerops.api.deleteServiceEnv({ envId, signal }) })
	}
	// A credential is written sensitive and never read back, so it is written every time.
	for (const { key, value, credential } of written) {
		const existing = records.find((record) => record.key === key)
		if (credential || readableContent(existing) !== value) put(key, value, credential)
		else changes.push({ line: `${key}: unchanged`, apply: null })
	}
	// A variable Control no longer hands is removed, so no stale key stays readable. `/env` also reports the descriptor's
	// `FABRIKA_RELEASE`, which Zerops refuses to delete.
	const stale = new Set(staleManagedVariables(records.map((record) => record.key), new Set([...writtenKeys, 'FABRIKA_RELEASE'])))
	for (const record of records) {
		if (stale.has(record.key)) remove(record.key, record.id)
	}
	if (owned !== null) {
		// ADR-0098 rule 8: the bootstrap's superuser is never a variable of a runtime service.
		if (records.some((record) => record.key === FABRIKA_BOOTSTRAP_DATABASE_URL)) {
			throw new Error(
				`zerops: the deploy service holds ${FABRIKA_BOOTSTRAP_DATABASE_URL}, the PostgreSQL superuser, which no runtime service may hold; delete the variable, then deploy again`,
			)
		}
		// Created only when absent: the bootstrap set each login's password from it, and a sensitive value cannot be read back.
		const missing = missingLoginPasswords(owned.runtime, records.map((record) => record.key))
		for (const key of loginPasswordVariables(owned.runtime)) {
			const created = missing.find((entry) => entry.key === key)
			changes.push(
				created === undefined
					? { line: `${key}: kept`, apply: null }
					: {
						line: `${key}: generated`,
						apply: () => zerops.api.createServiceEnv({ serviceId, key, value: created.value, sensitive: true, signal }),
					},
			)
		}
	}
	const provenance = env.attempt.storageProvenance
	const marker = records.find((record) => record.key === STORAGE_PROVENANCE_KEY)
	// Not a credential, and the exposure read-back above reads it: it must stay readable.
	if (typeof provenance === 'string' && readableContent(marker) !== provenance) put(STORAGE_PROVENANCE_KEY, provenance, false)
	else if (provenance === null && marker !== undefined) remove(STORAGE_PROVENANCE_KEY, marker.id)
	// The build lifts the upload's bearer from here (`${RUNTIME_…}`), so the descriptor never holds it.
	const bearer = env.run.artifactUpload?.bearer ?? null
	const uploadKey = records.find((record) => record.key === FABRIKA_SOURCE_MAP_UPLOAD_KEY)
	if (bearer !== null) put(FABRIKA_SOURCE_MAP_UPLOAD_KEY, bearer, true)
	else if (uploadKey !== undefined) remove(FABRIKA_SOURCE_MAP_UPLOAD_KEY, uploadKey.id)
	await applyServiceEnvChanges(changes, log, signal)
}

/** One service variable write or removal `write-service-env` decided on, or a key it leaves as it is (`apply: null`). */
interface ServiceEnvChange {
	readonly line: string
	readonly apply: (() => Promise<void>) | null
}

/** Each write waits ~3 s for its own user-data sync; concurrent writes to one service do not conflict (zerops-platform.md). */
const SERVICE_ENV_WRITE_CONCURRENCY = 6

/**
 * Applies the changes `SERVICE_ENV_WRITE_CONCURRENCY` at a time and waits for every started one, so no sync still runs
 * when the step ends. A failure or a cancel starts no further write; lines follow the decision order.
 */
const applyServiceEnvChanges = async (changes: readonly ServiceEnvChange[], log: (line: string) => void, signal: AbortSignal): Promise<void> => {
	const applied = new Set<number>()
	const failures: unknown[] = []
	let next = 0
	const worker = async (): Promise<void> => {
		while (next < changes.length && failures.length === 0 && !signal.aborted) {
			const index = next++
			const apply = changes[index]?.apply ?? null
			if (apply === null) continue
			try {
				await apply()
				applied.add(index)
			} catch (error) {
				failures.push(error)
			}
		}
	}
	await Promise.all(Array.from({ length: SERVICE_ENV_WRITE_CONCURRENCY }, worker))
	for (const [index, change] of changes.entries()) {
		if (change.apply === null || applied.has(index)) log(`  ${change.line}`)
	}
	if (failures.length > 0) throw failures[0]
	assertRunning(signal)
}

/** The custom autoscaling with its minimum RAM raised to `minRam`; every other field is sent back as it was read. */
const withMinRam = (custom: ZeropsServiceAutoscaling, minRam: number): ZeropsServiceAutoscaling => ({
	...custom,
	vertical: { ...custom.vertical, minResource: { ...custom.vertical.minResource, memoryGBytes: minRam } },
})

/**
 * Raises the deploy service's minimum RAM to what the generated init commands need (`zeropsStartMinRam`), before the
 * version's containers start. An import cannot: Zerops ignores a changed `verticalAutoscaling` of an existing service,
 * so an existing service converges here, on every deploy. It only raises, and decides by reading the service back.
 */
const raiseStartMemory = async (env: StepEnv): Promise<void> => {
	const { run, zerops, log, signal, dryRun } = env
	const locked = lockedExecutionFor(run.artifact, run, dryRun)
	const minRam = locked === null ? null : zeropsStartMinRam(locked)
	const hostname = run.artifact.target.deployService
	if (minRam === null) {
		log(`  ${hostname} needs no more than the platform's minimum RAM`)
		return
	}
	if (dryRun) {
		log(`  [dry-run] would raise the minimum RAM of ${hostname} to ${minRam} GB where it is lower`)
		return
	}
	assertRunning(signal)
	const service = await zerops.api.getService({ serviceId: run.target.serviceId, signal })
	const before = service.currentAutoscaling?.vertical.minResource.memoryGBytes ?? null
	if (before !== null && before >= minRam) {
		log(`  minimum RAM of ${hostname}: ${before} GB, unchanged (its start needs ${minRam} GB)`)
		return
	}
	const after = await raiseMinRam(env, service, hostname, minRam, 'its start needs')
	log(`  minimum RAM of ${hostname}: ${before ?? 'the platform default'} → ${after} GB`)
}

/** What raising a minimum RAM calls; the deploy's collaborators, and the live platform-facts probe of the same path. */
export interface MinRamRaise {
	zerops: Pick<ZeropsCollaborators, 'api' | 'sleep'>
	signal: AbortSignal
}

/**
 * Sets `service`'s minimum RAM to `minRam` and answers the minimum it reads back. It sends the custom autoscaling it
 * read WHOLE with only that field changed: the platform resets every field a request leaves out.
 */
export const raiseMinRam = async (env: MinRamRaise, service: ZeropsService, hostname: string, minRam: number, need: string): Promise<number> => {
	const { zerops, signal } = env
	const custom = service.customAutoscaling
	const current = service.currentAutoscaling
	if (custom === undefined || current === undefined) {
		throw new Error(`zerops: ${hostname} did not report its autoscaling whole, so its minimum RAM cannot be raised to ${minRam} GB`)
	}
	const maxRam = current.vertical.maxResource.memoryGBytes
	if (maxRam !== null && maxRam < minRam) {
		throw new Error(`zerops: ${hostname} may use at most ${maxRam} GB of RAM and ${need} ${minRam} GB; raise verticalAutoscaling.maxRam`)
	}
	assertRunning(signal)
	let process: ZeropsProcess | null
	try {
		process = await zerops.api.configureCustomAutoscaling({ serviceId: service.id, autoscaling: withMinRam(custom, minRam), signal })
	} catch (error) {
		if (error instanceof ZeropsApiError && error.status >= 400 && error.status < 500 && error.status !== 408) {
			throw new Error(`zerops: raising the minimum RAM of ${hostname} to ${minRam} GB was refused (${error.code === '' ? error.status : error.code})`)
		}
		throw error
	}
	if (process !== null) {
		await waitForProcess({ api: zerops.api, processId: process.id, sleep: zerops.sleep, signal, label: `the autoscaling change of ${hostname}` })
	}
	const after = (await zerops.api.getService({ serviceId: service.id, signal })).currentAutoscaling?.vertical.minResource.memoryGBytes ?? null
	if (after === null || after < minRam) {
		throw new Error(`zerops: ${hostname} reads back a minimum RAM of ${after ?? 'nothing'} GB after it was raised to ${minRam} GB`)
	}
	return after
}

/**
 * Sizes the connections each process of the application opens (`zeropsProcessConnections`) from its database's
 * `max_connections`, which follows the database's minimum RAM, and the deploy service's maximum container count. When
 * that leaves a process fewer than it needs, it raises the minimum RAM of the application's own database to the smallest
 * step that does not (`zeropsDatabaseMinRam`). A `cheap` namespace's shared database is the namespace's to size, so it is
 * never raised: a live line is then given up first, whose pages refresh by the clock, and each process gets at least
 * `MIN_PROCESS_CONNECTIONS`. The run log says so, and when even that may not fit.
 */
const sizeDatabase = async (env: StepEnv): Promise<void> => {
	const { run, zerops, log, signal, dryRun, attempt } = env
	const locked = lockedExecutionFor(run.artifact, run, dryRun)
	if (locked !== null && locked.owned !== null) {
		log('  the application owns its database and sizes its own connections')
		return
	}
	const database = locked === null ? null : applicationDatabaseOf(run.artifact)
	if (locked === null || database === null) {
		log('  the application has no database')
		return
	}
	const deployHostname = run.artifact.target.deployService
	if (dryRun) {
		log(`  [dry-run] would size each process of ${deployHostname} to the connection limit of ${database.hostname}`)
		return
	}
	assertRunning(signal)
	const deploy = await zerops.api.getService({ serviceId: run.target.serviceId, signal })
	const demand: ZeropsDatabaseDemand = {
		maxContainers: deploy.currentAutoscaling?.horizontal.maxContainerCount ?? ZEROPS_MAX_CONTAINERS,
		jobs: zeropsJobProcesses(locked),
		realtime: locked.contract.realtime === true,
	}
	const service = await zerops.api.findService({ projectId: run.target.projectId, hostname: database.hostname, signal })
	if (service === null) throw new Error(`zerops: the database ${database.hostname} does not exist, so its connections cannot be sized`)
	const profile = service.autoscalingProfileId
	// A minimum the service does not report is taken as the smallest step: its limit is then never overstated.
	let ram = service.currentAutoscaling?.vertical.minResource.memoryGBytes ?? ZEROPS_POSTGRES_MIN_RAM_GB
	const holders = `${demand.maxContainers} container(s) of ${deployHostname}, twice while a deploy replaces them, and ${demand.jobs} job process(es)`
	let connections = zeropsProcessConnections(zeropsPostgresMaxConnections(ram, profile), demand)
	if (connections === null && database.shared && demand.realtime === true) {
		connections = zeropsProcessConnections(zeropsPostgresMaxConnections(ram, profile), { ...demand, realtime: false })
		log(
			`  [warn] ${database.hostname} at ${ram} GB has no connections for live lines, so pages refresh by the clock; the namespace shares it, so raise its profile`,
		)
	}
	if (connections === null && database.shared) {
		connections = MIN_PROCESS_CONNECTIONS
		log(`  [warn] ${database.hostname} at ${ram} GB has too few connections for ${holders}; the namespace shares it, so raise its profile`)
	}
	if (connections === null) {
		const minRam = zeropsDatabaseMinRam(demand, profile)
		if (minRam === null) throw new Error(`zerops: no RAM of ${database.hostname} has enough connections for ${holders}`)
		const before = ram
		ram = await raiseMinRam(env, service, database.hostname, minRam, `${holders} need`)
		log(`  minimum RAM of ${database.hostname}: ${before} → ${ram} GB, for its connection limit`)
		connections = zeropsProcessConnections(zeropsPostgresMaxConnections(ram, profile), demand) ?? MIN_PROCESS_CONNECTIONS
	}
	attempt.databaseConnections = connections
	const limit = zeropsPostgresMaxConnections(ram, profile)
	log(`  ${database.hostname}: ${limit} connections at ${ram} GB; each process opens at most ${connections}, for ${holders}`)
}

/**
 * Backs up the application's database before a version that runs migrations that may change stored data can start: those run in its
 * init commands, at container start. A backup that fails or is not stored fails the run before a version is reserved.
 * A `cheap` namespace's shared database is backed up whole.
 */
const backupDatabase = async (env: StepEnv): Promise<void> => {
	const { run, zerops, log, signal, dryRun } = env
	const request = run.backupBeforeMigrations
	if (request === undefined) return
	const migrations = request.migrations.map((file) => `\`${file}\``).join(', ')
	const database = applicationDatabaseOf(run.artifact)
	if (database === null) throw new Error(`zerops: ${migrations} may change stored data, and the application declares no database to back up`)
	const tag = zeropsBackupTag(request.runId)
	const named = database.shared ? `${database.hostname}, the namespace's shared database,` : database.hostname
	if (dryRun) {
		log(`  [dry-run] would back up ${named} under the tag \`${tag}\` and wait until the backup is stored`)
		return
	}
	assertRunning(signal)
	const service = await zerops.api.findService({ projectId: run.target.projectId, hostname: database.hostname, signal })
	if (service === null) throw new Error(`zerops: the database ${database.hostname} does not exist, so it cannot be backed up`)
	log(`  ${migrations} may change stored data: backing up ${named} under the tag \`${tag}\``)
	const stored = await storeTaggedBackup({
		api: zerops.api,
		sleep: zerops.sleep,
		clock: zerops.clock ?? systemClock,
		budgetEndMs: env.deadlineMs,
		signal,
		boundary: () => run.events.boundary(),
		log,
		serviceId: service.id,
		hostname: database.hostname,
		tag,
		consequence: 'nothing was deployed',
	})
	log(`  ${database.hostname}: backup \`${stored.name}\` is stored`)
}

/** The backup was requested and is not listed by the deadline: it may still be stored later, or never. */
export class ZeropsBackupNotStoredError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'ZeropsBackupNotStoredError'
	}
}

/**
 * Requests a backup of a managed service under `tag` and answers the stored file. `async: false` answers a finished
 * backup (verified live), so one list read confirms it; `async: true` runs on in the background, and the list is read
 * until it shows the tag. The wait is elapsed time on `clock`, at most `ZEROPS_BACKUP_WAIT_MS` and never past
 * `budgetEndMs`, and each request has its own timeout inside it. A refusal, no answer, a finished backup the list does
 * not show, or a tag not seen before the deadline throws: a tag a late answer shows is still too late.
 */
export const storeTaggedBackup = async (input: {
	api: Pick<ZeropsApi, 'createBackup' | 'listBackups'>
	sleep: Sleeper
	clock: ZeropsClock
	/** The instant the deploy's own deadline falls; the wait never runs past it. */
	budgetEndMs: number
	signal: AbortSignal
	/** Crossed before each list, so a cancel or a lost lease stops the wait. */
	boundary: () => Promise<void>
	log: (line: string) => void
	serviceId: string
	hostname: string
	tag: string
	/** What a failure means for the caller, ending each message: `nothing was deployed`. */
	consequence: string
}): Promise<ZeropsBackupFile> => {
	const { api, clock, signal, hostname, tag, serviceId } = input
	const startedMs = clock.now()
	const deadlineMs = Math.min(input.budgetEndMs, startedMs + ZEROPS_BACKUP_WAIT_MS)
	const remaining = (): number => deadlineMs - clock.now()
	/** The run's signal, and a timeout of `ms` that never reaches past the deadline. */
	const within = (ms: number): AbortSignal => AbortSignal.any([signal, clock.timeout(Math.max(0, Math.min(ms, remaining())))])
	const notStored = (): Error => {
		const minutes = Math.round((deadlineMs - startedMs) / 60_000)
		return new ZeropsBackupNotStoredError(
			`zerops: the backup of ${hostname} was not stored within ${minutes} minutes, so ${input.consequence}; `
				+ "a backup larger than the project's backup storage is never stored",
		)
	}
	/** The listed file under the tag, `undefined` when it is not there, or null when the list could not be read in time. */
	const listTagged = async (): Promise<ZeropsBackupFile | undefined | null> => {
		let files: ZeropsBackupFile[]
		try {
			files = await api.listBackups({ serviceId, signal: within(ZEROPS_BACKUP_LIST_TIMEOUT_MS) })
		} catch {
			assertRunning(signal)
			return null
		}
		return files.find((file) => file.tags.includes(tag))
	}
	if (remaining() <= 0) throw notStored()
	let started: ZeropsBackupStart
	try {
		started = await api.createBackup({ serviceId, tags: [tag], signal: within(ZEROPS_BACKUP_REQUEST_TIMEOUT_MS) })
	} catch (error) {
		assertRunning(signal)
		if (error instanceof ZeropsApiError) {
			throw new Error(`zerops: the backup of ${hostname} was refused (${error.code === '' ? error.status : error.code}); ${input.consequence}`)
		}
		throw new Error(`zerops: the backup request for ${hostname} got no answer; ${input.consequence}`)
	}
	if (!started.success) throw new Error(`zerops: the backup of ${hostname} did not start; ${input.consequence}`)
	if (!started.async) {
		await input.boundary()
		assertRunning(signal)
		const stored = await listTagged()
		if (stored === null) {
			throw new Error(`zerops: the backup of ${hostname} finished, and its list could not be read to confirm it; ${input.consequence}`)
		}
		if (stored === undefined || remaining() < 0) {
			throw new Error(`zerops: the backup of ${hostname} finished, and the list does not show it; ${input.consequence}`)
		}
		return stored
	}
	while (remaining() > 0) {
		await input.boundary()
		assertRunning(signal)
		const stored = await listTagged()
		if (stored === null) input.log(`  ${hostname}: the backup list is unavailable; retrying`)
		// A list that answered past the deadline proves nothing in time, whatever it shows.
		if (remaining() < 0) break
		if (stored !== null && stored !== undefined) return stored
		const pause = Math.min(BACKUP_POLL_INTERVAL_MS, remaining())
		if (pause <= 0) break
		await input.sleep(pause, signal)
	}
	assertRunning(signal)
	throw notStored()
}

/**
 * Runs the bootstrap of a database the application owns on a throwaway service (`runOwnedBootstrap`), from the commit the
 * deploy builds, on the first deploy and whenever its declaration changes (`readOwnedBootstrapGate`). A failure fails the
 * run before a version is reserved. The run's checkpoint stays the deploy's own: the
 * boot service is deleted within the step, and a leftover by the next deploy. A bootstrap must stay compatible with the
 * release currently serving: it runs before the new release activates, and its changes stay when the build or the
 * migration then fails.
 */
const bootstrapDatabase = async (env: StepEnv): Promise<void> => {
	const { run, zerops, log, signal, dryRun } = env
	const { artifact } = run
	const locked = lockedExecutionFor(artifact, run, dryRun)
	const owned = locked?.owned ?? null
	if (locked === null || owned === null) throw new Error('zerops: bootstrap-database runs only for an application that owns its database')
	const hostname = artifact.target.deployService
	const deployService = artifact.target.importDocument.services.find((service) => service.hostname === hostname)
	if (deployService === undefined) throw new Error(`zerops: \`deployService: ${hostname}\` names no declared service`)
	const boot = ownedBootHostname(hostname)
	const declaration = { bootstrap: owned.runtime.bootstrap, logins: owned.runtime.logins, databaseHostname: owned.databaseHostname }
	if (dryRun) {
		// Reads only: the database service's id and the stored digest.
		const gate = await readOwnedBootstrapGate({
			api: zerops.api,
			projectId: run.target.projectId,
			deployServiceId: run.target.serviceId,
			declaration,
			bound: (request) => request(signal),
		})
		log(
			gate.due
				? `  [dry-run] would delete a leftover ${boot}, then run the bootstrap (${gate.reason}): ${
					gate.staleDigestId === null ? '' : `remove the stored ${OWNED_BOOTSTRAP_DIGEST}, `
				}import ${boot} (${deployService.type}), build the commit on it with \`${owned.runtime.bootstrap}\` as its init command, wait until it is active, record its digest, and delete it`
				: `  [dry-run] would delete a leftover ${boot}, then skip the bootstrap: ${gate.reason}`,
		)
		return
	}
	const source = requireSource(env)
	await verifyZeropsArtifactSourceDescriptor(artifact.target.sourceDescriptor)
	const { contents, sha256 } = artifact.target.sourceDescriptor
	const binding = source.runtime.privateBinding
	await runOwnedBootstrap({
		api: zerops.api,
		source: source.client,
		sleep: zerops.sleep,
		projectId: run.target.projectId,
		deployService: {
			hostname,
			serviceId: run.target.serviceId,
			type: deployService.type,
			minRam: ownedBootMinRam(artifact.target.importDocument.services, hostname),
		},
		declaration,
		descriptor: renderOwnedBootstrapDescriptor(contents, artifact.target.zeropsSetup, hostname, owned, locked.checkRelease),
		upload: {
			runId: source.runtime.runId,
			repository: source.runtime.repository,
			commitSha: source.runtime.commitSha,
			descriptorSha256: sha256,
			...(binding === undefined ? {} : { privateBinding: binding }),
		},
		events: run.events,
		signal,
		assertRunning,
		deadlineMs: env.deadlineMs,
		log,
	})
}

/** The locked execution with the connections `size-database` sized; an application with a database is never sent without. */
const sizedExecution = (locked: ZeropsLockedExecution, attempt: Attempt): ZeropsLockedExecution => {
	if (locked.databaseUrl === null) return locked
	const connections = attempt.databaseConnections
	if (connections === undefined) throw new Error('zerops: trigger-build has no database connection size (size-database did not run)')
	return { ...locked, databaseConnections: connections }
}

/** Run one step's effect. Resolves on success, throws on failure (caught + recorded by `runDeploy`). */
const runStep = async (spec: ZeropsStep, env: StepEnv, deployRun: DeployRunContext<ZeropsRunState>): Promise<void> => {
	const { run, zerops, compiled, log, signal, dryRun, attempt } = env
	const { target, artifact } = run
	await run.events.boundary()

	switch (spec.kind) {
		case 'apply-import': {
			if (dryRun) {
				log(`  [dry-run] would POST the import for ${compiled.hostnames.length} service(s) to project ${target.projectId}:`)
				for (const line of compiled.yaml.trimEnd().split('\n')) {
					log(`  │ ${line}`)
				}
				return
			}
			assertRunning(signal)
			// `override: true` on every service (written by the compiler) is what makes re-applying safe.
			const result = await zerops.api.importServices({ projectId: target.projectId, yaml: compiled.yaml, signal })
			log(`  imported: ${result.services.map((service) => `${service.name} (${service.id})`).join(', ') || '(none reported)'}`)
			attempt.created = createdServices(result)
			const createdBuckets = createdBucketsOf(artifact, attempt.created)
			// A cancel may not separate a created bucket from its evidence; only a lost lease stops the step then.
			const settling = createdBuckets.length === 0 ? signal : followLeaseLoss(signal)
			// An import ANSWERS before its services exist. Triggering a pipeline on a service Zerops is
			// still creating answers 400 `projectImportInvalidParameter`, which is what the first deploy
			// into a fresh namespace hit; a re-apply onto services that already exist reports none.
			const pending = result.services.flatMap((service) => service.processes.map((process) => ({ service: service.name, id: process.id })))
			for (const process of pending) {
				assertRunning(settling)
				await waitForProcess({
					api: zerops.api,
					processId: process.id,
					sleep: zerops.sleep,
					signal: settling,
					label: `the ${process.service} import`,
				})
			}
			if (pending.length > 0) {
				log(`  awaited ${pending.length} import process(es)`)
			}
			if (createdBuckets.length > 0) await recordCreatedBuckets(env, createdBuckets, settling)
			return
		}

		case 'verify-exposure': {
			await verifyExposure(env)
			return
		}

		case 'backup-database': {
			await backupDatabase(env)
			return
		}

		case 'write-service-env': {
			await writeServiceEnv(env)
			return
		}

		case 'raise-start-memory': {
			await raiseStartMemory(env)
			return
		}

		case 'size-database': {
			await sizeDatabase(env)
			return
		}

		case 'bootstrap-database': {
			await bootstrapDatabase(env)
			return
		}

		case 'reserve-version': {
			if (dryRun) {
				log(`  [dry-run] would reserve an app version on service ${target.serviceId}`)
				return
			}
			const source = requireSource(env)
			await verifyZeropsArtifactSourceDescriptor(artifact.target.sourceDescriptor)
			assertRunning(signal)
			const version = await zerops.api.createAppVersion({ serviceId: target.serviceId, name: source.runtime.runId, signal })
			attempt.uploadUrl = version.uploadUrl
			// The version exists from here on, so a failure deletes it even when this record fails.
			await deployRun.record({ appVersionId: version.id, triggered: false })
			log(`  reserved app-version ${version.id}`)
			return
		}

		case 'upload-source': {
			if (dryRun) {
				log('  [dry-run] would upload the resolved repository snapshot to the reserved app version')
				return
			}
			const source = requireSource(env)
			const { appVersionId } = requireVersion(deployRun, 'upload-source')
			const uploadUrl = attempt.uploadUrl
			if (uploadUrl === undefined) throw new Error('zerops: upload-source has no upload URL')
			// The upload URL carries its own credential; it is checked here and never put in an error.
			if (!isZeropsUploadDestination(uploadUrl)) throw new Error('zerops: the reserved app version has an unexpected upload destination')
			assertRunning(signal)
			const binding = source.runtime.privateBinding
			const uploaded = await source.client.upload({
				repository: source.runtime.repository,
				commitSha: source.runtime.commitSha,
				descriptorSha256: artifact.target.sourceDescriptor.sha256,
				archive: {
					kind: 'application',
					...(binding === undefined ? {} : { privateBinding: { connectionId: binding.connectionId, installationId: binding.installationId } }),
				},
				uploadUrl,
				signal,
			})
			if (
				uploaded.commitSha !== source.runtime.commitSha
				|| uploaded.descriptorSha256 !== artifact.target.sourceDescriptor.sha256
			) {
				throw new Error('zerops: source upload returned different coordinates')
			}
			log(`  uploaded ${source.runtime.commitSha} to ${appVersionId}`)
			return
		}

		case 'trigger-build': {
			const locked = lockedExecutionFor(artifact, run, dryRun, run.artifactUpload)
			if (dryRun) {
				log(
					locked === null
						? '  [dry-run] would trigger build+deploy with FABRIKA_RELEASE written into the execution descriptor'
						: '  [dry-run] would trigger build+deploy with the generated run section and build checks',
				)
				return
			}
			const { appVersionId } = requireVersion(deployRun, 'trigger-build')
			await verifyZeropsArtifactSourceDescriptor(artifact.target.sourceDescriptor)
			const { contents } = artifact.target.sourceDescriptor
			const release = managedValue(env.managed, 'FABRIKA_RELEASE')
			const descriptor = locked === null
				? overlayRelease(contents, artifact.target.zeropsSetup, release)
				: renderLockedExecutionDescriptor(contents, artifact.target.zeropsSetup, release, sizedExecution(locked, attempt))
			if (locked !== null && locked.owned !== null) {
				log(`  the application's own build, migrate and start; package-replacement check @fabrika/check@${locked.checkRelease}`)
				if (locked.owned.runtime.drain === true) {
					log('  this release drains: requested deploy.temporaryShutdown, which asks Zerops to stop the old containers before it starts the new ones')
				}
			} else if (locked !== null) {
				log(`  generated run section; build checks @fabrika/check@${locked.checkRelease}, typescript@${PLATFORM_TYPESCRIPT_VERSION}`)
				if (locked.sourceMaps !== null) log(`  the build uploads the source maps of ${locked.sourceMaps.assetRoots.length} asset root(s)`)
			}
			assertRunning(signal)
			// Recorded BEFORE the request: from here on the version is settled only by polling it (ADR-0044).
			await deployRun.record({ appVersionId, triggered: true })
			// A cancel from here on still sends the build, so `cancel()` cancels a real build instead of
			// polling a version that would sit in UPLOADING until the deadline. Only a lost lease stops it.
			const buildSignal = followLeaseLoss(signal)
			buildSignal.throwIfAborted()
			let process: ZeropsProcess
			try {
				process = await zerops.api.buildAndDeployAppVersion({
					appVersionId,
					zeropsYaml: descriptor.contents,
					zeropsYamlSetup: descriptor.setup,
					signal: buildSignal,
				})
			} catch (error) {
				buildSignal.throwIfAborted()
				// A 408 says the request timed out, not that the platform refused it.
				if (error instanceof ZeropsApiError && error.status >= 400 && error.status < 500 && error.status !== 408) {
					throw new Error(`zerops: build refused (${error.code === '' ? error.status : error.code})`)
				}
				log('  build request outcome unknown; polling the version')
				return
			}
			attempt.processId = process.id
			log(`  triggered app-version ${appVersionId}`)
			return
		}

		case 'await-version': {
			if (dryRun) {
				log('  [dry-run] would poll the pipeline process when available and /app-version until it is ACTIVE, relaying the build log')
				return
			}
			const checkpoint = requireVersion(deployRun, 'await-version')
			assertRunning(signal)
			const locked = lockedExecutionFor(artifact, run, dryRun)
			await awaitVersion(env, checkpoint, attempt.processId, locked !== null && locked.databaseUrl !== null)
			return
		}
	}
}

/**
 * Build a Zerops deployer over a specific collaborator FACTORY. Production passes the real one; tests pass
 * `() => fakes`, which is the whole testability property — one seam, all of this driver's effects.
 *
 * A factory rather than a bundle because the Zerops client is authenticated with a token that lives on the
 * run's target, so it cannot be constructed once at module load the way Cloudflare's bundle is.
 */
export const createZeropsDeployer = (
	collaborators: ZeropsCollaboratorFactory = defaultZeropsCollaborators,
) =>
async (run: ZeropsDeployRun): Promise<ZeropsDeployResult> => {
	if (run.artifact.app.id !== run.appId) {
		throw new Error(`zerops: artifact app drift: expected \`${run.appId}\`, got \`${run.artifact.app.id}\``)
	}
	if (run.artifact.app.env !== run.env) {
		throw new Error(`zerops: artifact environment drift: expected \`${run.env}\`, got \`${run.artifact.app.env}\``)
	}
	assertAuthoredManagedInputs({ variableNames: Object.keys(run.vars), secretNames: Object.keys(run.secrets) })
	for (const name of Object.keys(run.secrets)) assertApplicationSecretName(name)
	if (run.artifact.target.owned !== undefined || run.access?.contract.database === 'owned') {
		assertOwnedDatabaseNamesUnused([...Object.keys(run.vars), ...Object.keys(run.secrets)])
	}
	const hostnames = manifestServiceHostnames(run.artifact)
	const document = interpolateManifest(run.artifact.target.importDocument, run.artifact.app.pipeline.vars, run.vars, hostnames)
	const compiled = { yaml: renderYaml(document), hostnames }
	resolveDeployHostname(run.artifact)
	const zerops = collaborators(run.target)
	const env: StepEnv = {
		run,
		zerops,
		compiled,
		log: run.events.log,
		signal: run.signal,
		dryRun: run.dryRun,
		attempt: {},
		managed: run.managedEnvironment,
		deadlineMs: Date.now() + ZEROPS_VERSION_DEADLINE_MS,
		candidate: zeropsRunAttempt(zerops.api, () => run.target.serviceId),
	}
	// The approved contract selects the owned chain (`lockedExecutionFor`); a refusal of it fails `write-service-env` first.
	const ownedBootstrap = run.access?.contract.database === 'owned'
	const steps = buildZeropsPlan(run.artifact, { backup: run.backupBeforeMigrations !== undefined, ownedBootstrap })
	const options = { appId: run.appId, env: run.env, dryRun: run.dryRun, signal: run.signal, log: run.events.log }
	// A failed run deletes a version it never triggered; a cancelled one leaves it to `cancel()`, a lost lease to the next owner.
	const { status, steps: results } = await runDeploy({
		attempt: env.candidate,
		steps,
		options,
		events: run.events,
		runOne: (step, deployRun) => runStep(step, env, deployRun),
	})
	return { appId: run.appId, env: run.env, status, steps: results, ...artifactStateOf(run, status, env.attempt) }
}

/** A run that uploads reports `complete` only when its build log said so; a missing or unread report is `incomplete`. */
const artifactStateOf = (
	run: ZeropsDeployRun,
	status: ZeropsDeployResult['status'],
	attempt: Attempt,
): Pick<ZeropsDeployResult, 'artifactState'> => {
	if (run.artifactUpload === undefined || run.dryRun || status !== 'succeeded') return {}
	return { artifactState: attempt.sourceMaps === 'complete' ? 'complete' : 'incomplete' }
}
