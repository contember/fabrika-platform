import { FABRIKA_IAM_ISSUER } from '@fabrika/auth-core'
import type { RunLogLine } from '@fabrika/control-contract'
import {
	OPERATIONS_MANAGED_ENVIRONMENT_KEYS,
	operationsManagedEnvironment,
	operationsManagedEnvironmentCollisions,
} from '@fabrika/operations-contract/ingest'
import { FABRIKA_RELEASE } from '@fabrika/operations-contract/releases'
import type { BlobStore } from '@fabrika/platform'
import type {
	ControlProvider,
	JsonValue,
	ProviderApp,
	ProviderDeployInput,
	ProviderDeploymentNamespace,
	ProviderEnvelope,
	ProviderEnvironment,
	ProviderSourceResolutionInput,
	ProviderTerminalOutcome,
} from '@fabrika/provider-contract'
import {
	type AppEnvRow,
	type AppRow,
	type ControlRegistryRepository,
	type ControlRepositories,
	type DeploymentNamespaceRow,
	isNamespaceUsable,
	type OperationsCatalogRepository,
	parseProviderJson,
	type RunRow,
} from './db'
import { parseRunIamReconcile, type RunIamReconcile } from './db/runs'
import { type OperationsReleaseProjectionDeps, projectOperationsRun } from './operations-releases'
import { projectedReturnOrigins } from './return-origins'
import { appSecretPurpose, type SecretResolver } from './secret-resolver'

export type RunOutcome = ProviderTerminalOutcome

/** The per-app-env deploy lock seam. */
export interface DeployLockGate {
	acquire(key: string, holder: string): Promise<boolean>
	release(key: string, holder: string): Promise<void>
}

/** Everything the provider-neutral lifecycle needs. */
export interface RunDeps {
	repositories: ControlRepositories
	secrets: SecretResolver
	provider: ControlProvider
	lock: DeployLockGate
	logs: Pick<BlobStore, 'put'>
	operations?: OperationsReleaseProjectionDeps
	/**
	 * This installation's IAM issuer, delivered to every application it deploys (ADR-0035). Optional
	 * because a composition may not know its own public IAM origin; then the name is REMOVED from the
	 * service rather than left stale, and an app that requires it fails its own boot, loudly.
	 */
	iamIssuer?: string
}

export interface DeployJobMessage {
	runId: string
	dryRun?: boolean
	/** Absent on a deploy job — declared so the union discriminates and pre-namespace payloads still decode. */
	kind?: undefined
}

export type NamespaceJobMutation = 'provision' | 'reconcile'

/** Namespace provisioning as a queued job: the request records the row and returns (backlog 74). */
export interface NamespaceJobMessage {
	kind: 'namespace'
	namespaceId: string
	mutation: NamespaceJobMutation
}

/** Everything the ONE control queue carries. A payload without `kind` is a deploy job. */
export type ControlJobMessage = DeployJobMessage | NamespaceJobMessage

const logsKey = (runId: string): string => `runs/${runId}/logs.ndjson`

const immutableGitObjectId = (value: string, label: string): string => {
	const normalized = value.toLowerCase()
	if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(normalized)) {
		throw new Error(`${label} is not an immutable Git object id`)
	}
	return normalized
}

const providerAppAtCommit = (app: ProviderApp, commitSha: string): ProviderApp => ({
	...app,
	source: { ...app.source, ref: commitSha },
})

class RunLogWriter {
	readonly #lines: RunLogLine[] = []
	#writeQueue: Promise<void> = Promise.resolve()

	constructor(
		private readonly logs: Pick<BlobStore, 'put'>,
		private readonly key: string,
		private readonly runId: string,
	) {}

	log(text: string): void {
		console.info(`deploy run ${this.runId}: ${text}`)
		this.#lines.push({ ts: Date.now(), stream: 'meta', text })
		const contents = `${this.#lines.map((line) => JSON.stringify(line)).join('\n')}\n`
		this.#writeQueue = this.#writeQueue
			.then(() => this.logs.put(this.key, contents))
			.catch(() => console.error(`deploy run ${this.runId}: failed to persist log output`))
	}

	async flush(): Promise<void> {
		await this.#writeQueue
	}
}

const isJsonValue = (value: unknown): value is JsonValue => {
	if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
		return true
	}
	if (Array.isArray(value)) {
		return value.every(isJsonValue)
	}
	if (typeof value !== 'object') {
		return false
	}
	return Object.values(value).every(isJsonValue)
}

/** Parse a persisted provider envelope without trusting database text. */
export const parseProviderEnvelope = (raw: string, label: string): ProviderEnvelope => {
	let value: unknown
	try {
		value = JSON.parse(raw)
	} catch {
		throw new Error(`${label} is not valid JSON`)
	}
	if (
		typeof value !== 'object'
		|| value === null
		|| !('provider' in value && typeof value.provider === 'string' && value.provider !== '')
		|| !('version' in value && typeof value.version === 'number' && Number.isInteger(value.version))
		|| !('payload' in value && isJsonValue(value.payload))
	) {
		throw new Error(`${label} is not a provider envelope`)
	}
	return { provider: value.provider, version: value.version, payload: value.payload }
}

const providerApp = (app: AppRow, run: RunRow): ProviderApp => ({
	id: app.id,
	source: {
		repoUrl: app.repo_url,
		ref: run.ref,
		...(app.worker_dir === null ? {} : { workerDir: app.worker_dir }),
		...(app.build_cmd === null ? {} : { buildCommand: app.build_cmd }),
		...(app.config_path === null ? {} : { configPath: app.config_path }),
		...(app.github_connection_id === null ? {} : { githubConnectionId: app.github_connection_id }),
		...(app.github_installation_id === null ? {} : { githubInstallationId: app.github_installation_id }),
	},
})

/** Convert one validated namespace row into the provider contract. */
const providerNamespace = (row: DeploymentNamespaceRow): ProviderDeploymentNamespace => ({
	id: row.id,
	env: row.env,
	...(row.exclusive_app_id === null ? {} : { exclusiveAppId: row.exclusive_app_id }),
	target: parseProviderEnvelope(row.provider_target_json, `target for namespace ${row.id}`),
})

const storedProviderEnvironment = (
	row: AppEnvRow,
	namespace?: ProviderDeploymentNamespace,
): ProviderEnvironment => ({
	appId: row.app_id,
	env: row.env,
	...(row.domain === null ? {} : { domain: row.domain }),
	...(row.public_origin === null ? {} : { publicOrigin: row.public_origin }),
	...(namespace === undefined ? {} : { namespace }),
	target: parseProviderEnvelope(row.provider_target_json, `target for ${row.app_id}/${row.env}`),
	artifact: parseProviderEnvelope(row.provider_artifact_json, `artifact for ${row.app_id}/${row.env}`),
})

/**
 * Hydrate one persisted environment at the generic control-provider boundary.
 *
 * Deploys require a usable namespace (`isNamespaceUsable`). Cancellation, reconciliation, and managed-secret cleanup still
 * need the original coordinates while a namespace is degraded, so those callers omit that guard.
 */
export const providerEnvironment = async (
	db: Pick<ControlRegistryRepository, 'getDeploymentNamespace'>,
	row: AppEnvRow,
	options: { requireReadyNamespace?: boolean } = {},
): Promise<ProviderEnvironment> => {
	let namespace: ProviderDeploymentNamespace | undefined
	if (row.namespace_id !== null) {
		const stored = await db.getDeploymentNamespace(row.namespace_id)
		if (stored === null) {
			throw new Error(`deployment namespace "${row.namespace_id}" is missing`)
		}
		if (stored.provider !== row.provider || stored.env !== row.env) {
			throw new Error(`deployment namespace "${stored.id}" has incompatible provider coordinates`)
		}
		if (stored.exclusive_app_id !== null && stored.exclusive_app_id !== row.app_id) {
			throw new Error(`deployment namespace "${stored.id}" is exclusive to another app`)
		}
		if (options.requireReadyNamespace === true && !isNamespaceUsable(stored)) {
			throw new Error(`deployment namespace "${stored.id}" is not ready`)
		}
		namespace = providerNamespace(stored)
	}
	const environment = storedProviderEnvironment(row, namespace)
	if (
		environment.target.provider !== row.provider
		|| environment.artifact.provider !== row.provider
		|| (environment.namespace !== undefined && environment.namespace.target.provider !== row.provider)
	) {
		throw new Error('persisted deploy registration belongs to another provider')
	}
	return environment
}

const assertNamespaceResourceClaims = async (
	db: ControlRegistryRepository,
	provider: ControlProvider,
	registration: { app: ProviderApp; environment: ProviderEnvironment },
): Promise<void> => {
	const namespace = registration.environment.namespace
	if (namespace === undefined) {
		return
	}
	const capabilities = provider.namespaces
	if (capabilities === undefined) {
		throw new Error(`provider "${provider.id}" cannot verify deployment namespace claims`)
	}
	const claims = await db.listNamespaceResourceClaims(namespace.id)
	const byKey = new Map(claims.map((claim) => [claim.resource_key, claim]))
	for (const key of capabilities.namespaceResourceClaims(namespace)) {
		const claim = byKey.get(key)
		if (claim === undefined || claim.owner_app_id !== null || claim.owner_env !== null) {
			throw new Error(`deployment namespace resource claim "${key}" is missing or has another owner`)
		}
	}
	for (const key of capabilities.registrationResourceClaims(registration)) {
		const claim = byKey.get(key)
		if (
			claim === undefined
			|| claim.owner_app_id !== registration.app.id
			|| claim.owner_env !== registration.environment.env
		) {
			throw new Error(`application resource claim "${key}" is missing or has another owner`)
		}
	}
}

const resolveVars = async (db: ControlRegistryRepository, appId: string, env: string): Promise<Record<string, string>> => {
	const vars: Record<string, string> = {}
	for (const row of await db.getAppVarsForEnv(appId, env)) {
		vars[row.name] = row.value
	}
	return vars
}

/**
 * Name the catalog state a deploy observed when the environment has no active ingest configuration
 * (backlog 84). Informational only, so a catalog that cannot be read never fails the deploy.
 *
 * A composition with no Operations transport returns `disabled` before it advances a revision, so a
 * registered application whose desired revision is still 0 is the one signal here that Operations is
 * not wired at all — the run deps carry no such flag (`buildRunDeps` always populates them).
 */
async function operationsCatalogGap(catalog: OperationsCatalogRepository): Promise<string> {
	try {
		const state = await catalog.getState()
		if (state.lastError !== null) {
			return `catalog revision ${state.attemptedRevision ?? state.desiredRevision} failed: ${state.lastError}`
		}
		if (state.desiredRevision === 0 && state.lastSuccessAt === null) return 'operations catalog is disabled'
		if (state.lastAttemptAt === null && state.lastSuccessAt === null) return 'no catalog sync yet'
		if (state.desiredRevision > state.appliedRevision) return `catalog revision ${state.desiredRevision} pending`
		return `catalog revision ${state.appliedRevision} applied with no configuration for this environment`
	} catch {
		return 'catalog state unreadable'
	}
}

const resolveSecrets = async (
	deps: RunDeps,
	appId: string,
	env: string,
): Promise<Record<string, string>> => {
	if (deps.provider.secrets !== undefined) {
		return {}
	}
	const secrets: Record<string, string> = {}
	for (const row of await deps.repositories.registry.getAppSecretsForEnv(appId, env)) {
		// The row's OWN layer, not the deploying env: an all-env secret was sealed under scope `app`.
		secrets[row.name] = await deps.secrets.resolveSecret(row.value_ref, appSecretPurpose(appId, row.env, row.name))
	}
	return secrets
}

/** Refuse a platform-owned name before any provider effect, whichever surface let it in. */
const assertUnmanagedNames = (kind: 'variable' | 'secret', names: readonly string[]): void => {
	const collisions = operationsManagedEnvironmentCollisions(names)
	if (collisions.length > 0) {
		throw new Error(`application ${kind} "${collisions[0]}" is managed by Fabrika`)
	}
	// `FABRIKA_RELEASE` is only caught by the release-context loop below, and only when Operations is
	// configured — an installation without it had no deploy-time guard at all.
	for (const reserved of [FABRIKA_IAM_ISSUER, FABRIKA_RELEASE]) {
		if (names.includes(reserved)) {
			throw new Error(`application ${kind} "${reserved}" is managed by Fabrika`)
		}
	}
}

/**
 * Execute one queued deploy through the statically selected provider.
 *
 * Core owns locking and terminal database transitions. The provider owns source delivery, deploy
 * mechanics, external operation ids, reconciliation, and provider-managed secret semantics.
 */
export async function executeDeploy(
	deps: RunDeps,
	message: DeployJobMessage,
): Promise<{ runId: string; status: 'running' | 'succeeded' | 'failed' | 'skipped' | 'deferred' }> {
	const run = await deps.repositories.runs.getRun(message.runId)
	if (run === null) {
		return { runId: message.runId, status: 'skipped' }
	}
	if (run.status !== 'pending') {
		return { runId: run.id, status: 'skipped' }
	}

	const lockKey = `${run.app_id}:${run.env}`
	if (!(await deps.lock.acquire(lockKey, run.id))) {
		return { runId: run.id, status: 'deferred' }
	}

	try {
		if (!(await deps.repositories.runs.markRunStarted(run.id, logsKey(run.id)))) {
			return { runId: run.id, status: 'skipped' }
		}
		let startedRun = await deps.repositories.runs.getRun(run.id)
		if (startedRun === null) return { runId: run.id, status: 'skipped' }
		if (startedRun.log_key === null) throw new Error('started run has no log key')
		const startedLogKey = startedRun.log_key
		const app = await deps.repositories.registry.getApp(run.app_id)
		const appEnv = await deps.repositories.registry.getAppEnv(run.app_id, run.env)
		if (app === null || appEnv === null) {
			if (await deps.repositories.runs.markRunFinished(run.id, 'failed', null)) {
				await projectTerminalRun(deps, run.id, message.dryRun === true, 'failed')
				return { runId: run.id, status: 'failed' }
			}
			return { runId: run.id, status: 'skipped' }
		}
		if (appEnv.provider !== deps.provider.id) {
			throw new Error(
				`configured provider "${deps.provider.id}" cannot deploy ${app.id}/${appEnv.env} owned by "${appEnv.provider}"`,
			)
		}
		const sourceBinding = await deps.repositories.registry.getZeropsSourceBinding(app.id, appEnv.env)
		const appInput = providerApp(app, run)
		const environmentInput = await providerEnvironment(deps.repositories.registry, appEnv, { requireReadyNamespace: true })
		let registration = deps.provider.normalizeRegistration({
			app: appInput,
			environment: environmentInput,
		})
		if (
			registration.app.id !== app.id
			|| registration.environment.appId !== app.id
			|| registration.environment.env !== appEnv.env
			|| registration.environment.publicOrigin !== environmentInput.publicOrigin
			|| registration.environment.target.provider !== deps.provider.id
			|| registration.environment.artifact.provider !== deps.provider.id
			|| registration.environment.namespace?.id !== environmentInput.namespace?.id
			|| registration.environment.namespace?.env !== environmentInput.namespace?.env
			|| registration.environment.namespace?.exclusiveAppId !== environmentInput.namespace?.exclusiveAppId
			|| registration.environment.namespace?.target.provider !== environmentInput.namespace?.target.provider
			|| registration.app.source.githubConnectionId !== appInput.source.githubConnectionId
			|| registration.app.source.githubInstallationId !== appInput.source.githubInstallationId
		) {
			throw new Error('provider returned a deploy registration for different coordinates')
		}
		await assertNamespaceResourceClaims(deps.repositories.registry, deps.provider, registration)
		const abortController = new AbortController()
		const resolveSourceWithBinding = deps.provider.resolveSourceWithBinding
		const resolveSource = sourceBinding === null
			? deps.provider.resolveSource
			: resolveSourceWithBinding === undefined
			? undefined
			: (input: ProviderSourceResolutionInput) => resolveSourceWithBinding({ ...input, sourceBinding })
		if (sourceBinding !== null && resolveSource === undefined) {
			throw new Error(`provider "${deps.provider.id}" cannot resolve a bound private source`)
		}
		if (message.dryRun !== true && resolveSource !== undefined) {
			const expectedCommitSha = startedRun.commit_sha === null
				? undefined
				: immutableGitObjectId(startedRun.commit_sha, 'recorded commit')
			const resolution = await resolveSource({
				runId: run.id,
				app: registration.app,
				environment: registration.environment,
				...(expectedCommitSha === undefined ? {} : { expectedCommitSha }),
				signal: abortController.signal,
			})
			const commitSha = immutableGitObjectId(resolution.commitSha, 'resolved commit')
			if (expectedCommitSha !== undefined && commitSha !== expectedCommitSha) {
				throw new Error('resolved commit does not match the recorded commit')
			}
			if (!(await deps.repositories.runs.setRunCommit(run.id, commitSha))) {
				throw new Error('run stopped accepting source resolution')
			}
			const resolvedRun = await deps.repositories.runs.getRun(run.id)
			if (resolvedRun === null) throw new Error('resolved run disappeared')
			startedRun = resolvedRun
			registration = { ...registration, app: providerAppAtCommit(registration.app, commitSha) }
		}
		const releaseContext = deps.operations === undefined
			? null
			: await projectOperationsRun(deps.operations, startedRun, {
				dryRun: message.dryRun === true,
				phase: 'started',
				artifactState: 'pending',
			})

		const vars = await resolveVars(deps.repositories.registry, app.id, appEnv.env)
		assertUnmanagedNames('variable', Object.keys(vars))
		// Resolved here rather than at the provider call, so a reserved secret name fails before any effect.
		const secrets = await resolveSecrets(deps, app.id, appEnv.env)
		assertUnmanagedNames('secret', Object.keys(secrets))
		const managedEnvironment: Record<string, string | null> = { [FABRIKA_RELEASE]: null, [FABRIKA_IAM_ISSUER]: null }
		for (const key of OPERATIONS_MANAGED_ENVIRONMENT_KEYS) managedEnvironment[key] = null
		// `null` means REMOVE, so an installation that cannot name its own issuer strips a stale one
		// instead of deploying an app that verifies against the previous installation's tokens.
		if (deps.iamIssuer !== undefined && deps.iamIssuer.trim() !== '') {
			managedEnvironment[FABRIKA_IAM_ISSUER] = deps.iamIssuer.trim()
		}
		const ingest = await deps.repositories.operationsCatalog.getActiveIngestConfig(app.id, appEnv.env)
		let ingestGap: string | null = null
		if (ingest?.dsn !== null && ingest?.dsn !== undefined) {
			Object.assign(
				managedEnvironment,
				operationsManagedEnvironment({
					dsn: ingest.dsn,
					appId: app.id,
					environment: appEnv.env,
					serviceKey: ingest.service_key,
				}),
			)
		} else {
			ingestGap = await operationsCatalogGap(deps.repositories.operationsCatalog)
		}
		if (releaseContext !== null) {
			for (const key of Object.keys(releaseContext.managedEnvironment)) {
				if (vars[key] !== undefined) throw new Error(`application variable "${key}" is managed by Fabrika`)
				if (secrets[key] !== undefined) throw new Error(`application secret "${key}" is managed by Fabrika`)
			}
			Object.assign(managedEnvironment, releaseContext.managedEnvironment)
		}
		const returnOrigins = await projectedReturnOrigins(deps.repositories.registry, app.id)
		const runLogs = new RunLogWriter(deps.logs, startedLogKey, run.id)
		let outcome: ProviderTerminalOutcome
		try {
			if (ingestGap !== null) {
				runLogs.log(`operations ingest not injected: app has no active ingest config (${ingestGap})`)
				// A relay-backed provider re-flushes its own full buffer to this key, so the line survives
				// only in the control log there — flush first so ours can never land after a relay flush.
				await runLogs.flush()
			}
			const deployInput: ProviderDeployInput = {
				runId: run.id,
				app: registration.app,
				environment: registration.environment,
				secrets,
				vars,
				managedEnvironment,
				...(returnOrigins === undefined ? {} : { returnOrigins }),
				dryRun: message.dryRun === true,
				...(releaseContext?.artifactUpload === undefined ? {} : { artifactUpload: releaseContext.artifactUpload }),
				signal: abortController.signal,
				events: {
					log: (line) => runLogs.log(line),
					externalId: async (externalId, providerState) => {
						const persisted = await deps.repositories.runs.setRunExternalId(run.id, externalId, providerState)
						if (!persisted) throw new Error('provider operation belongs to an inactive run')
						const acceptedRun = await deps.repositories.runs.getRun(run.id)
						if (deps.operations !== undefined && acceptedRun !== null && acceptedRun.cancel_requested_at === null) {
							await projectOperationsRun(deps.operations, acceptedRun, {
								dryRun: message.dryRun === true,
								phase: 'provider_accepted',
								artifactState: 'pending',
							})
						}
					},
					checkpoint: async (providerState) => {
						if (!(await deps.repositories.runs.checkpointRunProviderState(run.id, providerState))) {
							throw new Error('provider checkpoint belongs to an inactive run')
						}
					},
				},
			}
			if (sourceBinding === null) {
				outcome = await deps.provider.deploy(deployInput)
			} else {
				const deployWithBinding = deps.provider.deployWithBinding
				if (deployWithBinding === undefined) {
					throw new Error(`provider "${deps.provider.id}" cannot deploy a bound private source`)
				}
				outcome = await deployWithBinding({ ...deployInput, sourceBinding })
			}
		} finally {
			await runLogs.flush()
		}
		if (!(await deps.repositories.runs.markRunFinished(run.id, outcome.state, outcome.exitCode ?? null))) {
			return recordFailureOverRunnerSuccess(deps, run.id, message.dryRun === true, outcome.state)
		}
		await projectTerminalRun(deps, run.id, message.dryRun === true, outcome.state, outcome.artifactState)
		return { runId: run.id, status: outcome.state }
	} catch (error) {
		console.error(`deploy run ${run.id} failed:`, error instanceof Error ? error.message : 'unknown error')
		if (await deps.repositories.runs.markRunFinished(run.id, 'failed', null)) {
			await projectTerminalRun(deps, run.id, message.dryRun === true, 'failed')
			return { runId: run.id, status: 'failed' }
		}
		return recordFailureOverRunnerSuccess(deps, run.id, message.dryRun === true, 'failed')
	} finally {
		await deps.lock.release(lockKey, run.id)
	}
}

/**
 * The Cloudflare runner writes the run's terminal status from inside `startRun`, so a failure the control
 * plane only learns about AFTER that — today the IAM schema reconcile — finds the row already `succeeded`
 * and `markRunFinished` refusing it. Without this the run reads green with one failed line in its log.
 *
 * A `succeeded` outcome over an already-terminal row stays `skipped`: it is the ordinary redelivery, and
 * projecting it again would double-count the release.
 */
async function recordFailureOverRunnerSuccess(
	deps: Pick<RunDeps, 'repositories' | 'operations'>,
	runId: string,
	dryRun: boolean,
	outcome: 'succeeded' | 'failed',
): Promise<{ runId: string; status: 'failed' | 'skipped' }> {
	if (outcome !== 'failed' || !(await deps.repositories.runs.markRunFailedAfterRunner(runId))) {
		return { runId, status: 'skipped' }
	}
	await projectTerminalRun(deps, runId, dryRun, 'failed')
	return { runId, status: 'failed' }
}

/** What IAM made of one reconcile. A throw means neither: the attempt may succeed later (outage, timeout, 5xx). */
export type IamReconcileApplyResult = { readonly outcome: 'applied' } | { readonly outcome: 'refused'; readonly reason: string }

export interface IamReconcileSweepDeps {
	repositories: ControlRepositories
	operations?: OperationsReleaseProjectionDeps
	/** Validate and apply one reported schema with the installation's own IAM key. */
	apply(input: { appId: string; reconcile: RunIamReconcile; returnOrigins?: readonly string[]; signal: AbortSignal }): Promise<IamReconcileApplyResult>
	/** Wall clock in unix SECONDS, for the age cap. */
	now?: () => number
}

export interface IamReconcileSweepSummary {
	applied: number
	/** Refused by IAM or validation, or still failing past the age cap: the run is now failed. */
	failed: number
	/** Failed transiently; the lease expires and a later sweep applies it again. */
	retrying: number
}

/** Bounds one apply; shorter than the lease, so a hung attempt never overlaps the next claimant's. */
export const IAM_RECONCILE_APPLY_TIMEOUT_MS = 30_000
/** A reconcile still failing transiently this long after its run finished fails the run. */
export const IAM_RECONCILE_MAX_AGE_S = 30 * 60
const IAM_RECONCILE_SWEEP_BATCH = 50

/**
 * Apply the IAM reconciles runners recorded that no deploy's RPC return applied — the run whose awaiting
 * isolate a control self-deploy replaced, or one whose apply failed transiently. At least once: IAM's
 * schema PUT is full-state, so a lease that expires mid-apply only costs a second identical PUT.
 */
export async function applyPendingIamReconciles(deps: IamReconcileSweepDeps): Promise<IamReconcileSweepSummary> {
	const summary: IamReconcileSweepSummary = { applied: 0, failed: 0, retrying: 0 }
	const runs = deps.repositories.runs
	for (const run of await runs.listPendingIamReconciles(IAM_RECONCILE_SWEEP_BATCH)) {
		try {
			const raw = await runs.claimIamReconcile(run.id)
			if (raw === null) continue
			const result = await attemptIamReconcile(deps, run, raw)
			if (result === 'retry') {
				summary.retrying++
			} else if (result.outcome === 'applied') {
				await runs.markIamReconcileApplied(run.id)
				summary.applied++
			} else {
				console.error(`deploy run ${run.id}: reconcile-schema failed: ${result.reason}`)
				summary.failed++
				// A failed run is settled: the claim only takes a succeeded one.
				await recordFailureOverRunnerSuccess(deps, run.id, false, 'failed')
			}
		} catch {
			// One unreadable row must not starve the rest of the batch.
			console.error(`deploy run ${run.id}: pending IAM reconcile could not be processed`)
		}
	}
	return summary
}

/** One apply of a claimed reconcile; `retry` leaves the lease to expire, past the age cap it becomes a refusal. */
async function attemptIamReconcile(deps: IamReconcileSweepDeps, run: RunRow, raw: string): Promise<IamReconcileApplyResult | 'retry'> {
	let reconcile: RunIamReconcile
	try {
		reconcile = parseRunIamReconcile(raw)
	} catch (error) {
		return { outcome: 'refused', reason: error instanceof Error ? error.message : 'unreadable reconcile' }
	}
	try {
		const returnOrigins = await projectedReturnOrigins(deps.repositories.registry, run.app_id)
		return await deps.apply({
			appId: run.app_id,
			reconcile,
			...(returnOrigins === undefined ? {} : { returnOrigins }),
			signal: AbortSignal.timeout(IAM_RECONCILE_APPLY_TIMEOUT_MS),
		})
	} catch (error) {
		const message = error instanceof Error ? error.message : 'unknown error'
		const now = (deps.now ?? (() => Math.floor(Date.now() / 1000)))()
		if (run.finished_at !== null && run.finished_at < now - IAM_RECONCILE_MAX_AGE_S) {
			return { outcome: 'refused', reason: `still failing ${IAM_RECONCILE_MAX_AGE_S}s after the run finished: ${message}` }
		}
		console.warn(`deploy run ${run.id}: reconcile-schema failed, will retry: ${message}`)
		return 'retry'
	}
}

export async function projectTerminalRun(
	deps: Pick<RunDeps, 'repositories' | 'operations'>,
	runId: string,
	dryRun: boolean,
	outcome: 'succeeded' | 'failed',
	artifactState?: 'complete' | 'incomplete' | 'not_applicable',
): Promise<void> {
	if (deps.operations === undefined) return
	const terminalRun = await deps.repositories.runs.getRun(runId)
	if (terminalRun === null) return
	await projectOperationsRun(deps.operations, terminalRun, {
		dryRun,
		phase: 'terminal',
		artifactState: dryRun ? 'not_applicable' : artifactState ?? 'incomplete',
		outcome,
	})
}

/** Cancel provider-owned work, mark the run failed, and release its deploy lock. */
export async function cancelDeploy(
	deps: Pick<RunDeps, 'repositories' | 'provider'> & { lock: Pick<DeployLockGate, 'release'> },
	run: RunRow,
): Promise<void> {
	const cancelling = await deps.repositories.runs.beginRunCancellation(run.id)
	if (cancelling === null) return
	const appEnv = await deps.repositories.registry.getAppEnv(cancelling.app_id, cancelling.env)
	if (cancelling.external_run_id !== null && deps.provider.cancel !== undefined) {
		if (appEnv === null) throw new Error(`provider environment ${cancelling.app_id}/${cancelling.env} disappeared during cancellation`)
		if (appEnv.provider !== deps.provider.id) {
			throw new Error(`provider environment ${cancelling.app_id}/${cancelling.env} changed owner during cancellation`)
		}
		await deps.provider.cancel({
			runId: cancelling.id,
			externalId: cancelling.external_run_id,
			environment: await providerEnvironment(deps.repositories.registry, appEnv),
			...(cancelling.provider_state_json === null
				? {}
				: { providerState: parseProviderJson(cancelling.provider_state_json, `provider state for run ${cancelling.id}`) }),
		})
	}
	await deps.repositories.runs.markRunCancellationFinished(cancelling.id)
	await deps.lock.release(`${cancelling.app_id}:${cancelling.env}`, cancelling.id)
}

/** Map a pushed git ref to the app environment it triggers. */
export async function refToEnv(db: ControlRegistryRepository, appId: string, ref: string): Promise<AppEnvRow | null> {
	return db.getAppEnvByTriggerRef(appId, ref)
}
