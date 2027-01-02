import {
	appEnvironmentId,
	type AppSchema,
	type ContractArtifact,
	FABRIKA_APP_ORIGIN,
	FABRIKA_EGRESS_REFUSED_HOSTS,
	FABRIKA_IAM_APP_ID,
	FABRIKA_IAM_ISSUER,
	FABRIKA_LIVE_KEYS,
	FABRIKA_OPS_KEY_DIGESTS,
	FABRIKA_PROXY_SECRET,
	FABRIKA_PUSH_KEYS,
	FABRIKA_SUSPENDED,
	FABRIKA_TOKEN_KEYS,
	isFrameworkVariableName,
	MANAGED_VARIABLE_NAMES,
	type OpsMode,
	parseManagedEnvironment,
	relationOnlyActions,
	SUSPENDED_VALUE,
} from '@fabrika/auth-core'
import type { RunLogLine } from '@fabrika/control-contract'
import { OPERATIONS_MANAGED_ENVIRONMENT_KEYS, operationsManagedEnvironment } from '@fabrika/operations-contract/ingest'
import { FABRIKA_RELEASE } from '@fabrika/operations-contract/releases'
import type { BlobStore, DeployLocks, JobQueue } from '@fabrika/platform'
import type { MigrationDataLoss } from '@fabrika/platform-node/sql'
import {
	abortableWait,
	type ControlProvider,
	type ProviderApp,
	type ProviderApprovedAccess,
	type ProviderDeployInput,
	type ProviderDeploymentNamespace,
	type ProviderDeployOutcome,
	type ProviderEnvelope,
	type ProviderEnvironment,
	ProviderInvocationAbort,
	type ProviderNamespaceMemberRouting,
	type ProviderReconcileOutcome,
	type ProviderRegistration,
	type ProviderSourceBinding,
	type ProviderSourceResolution,
	type ProviderTerminalOutcome,
} from '@fabrika/provider-contract'
import {
	assertNamespaceHostsFree,
	namespaceMemberRouting,
	namespaceNotReady,
	redactNamespaceErrorText,
	republishUnderLease,
	unconfirmedUpdateRefusal,
} from './api/namespaces'
import { lifecycleEnvelopeSchema } from './api/provider-envelope'
import { dataLossBeyond } from './approval/diff'
import { protectedRunDecision, startedByPerson, startedForRequester } from './approval/human'
import type { ImportGitHubReviews } from './approval/plans/github'
import {
	appliedMigrations,
	type PublicationInput,
	type PublishedCandidate,
	publishRunSnapshot,
	rereadDataLoss,
	runningSnapshot,
} from './approval/publish'
import { queuePullRequestRefresh } from './approval/pull-request-check'
import { assertManualCommitReachable } from './approval/request'
import {
	type AccessSnapshot,
	approvedAccess,
	approvedProviderAccess,
	approvedSnapshot,
	parseSnapshot,
	type ProviderAccessFields,
	snapshotDigest,
} from './approval/snapshot'
import { connectorAddresses } from './connectors'
import {
	type DeployPointer,
	type DriveResult,
	type OperationDeploys,
	type OpsTransport,
	pendingMigrations,
	recordedFilesLocation,
	recordedMaintenance,
	recordedObjectJurisdiction,
	recordedObjects,
	runningBackup,
	startMigration,
} from './data-operations'
import {
	type AppEnvRow,
	type AppRow,
	type ControlRegistryRepository,
	type ControlRepositories,
	crossOriginsField,
	type DataOperationRow,
	type DeploymentNamespaceRow,
	type DevSandboxRow,
	isUnconfirmedNamespaceUpdate,
	mcpField,
	type OperationsCatalogRepository,
	parseHandedWorkloadVariables,
	parseProviderJson,
	type RunRepository,
	type RunRow,
	serializeProviderJson,
	type SupersededRun,
} from './db'
import { devLauncherRefusal, platformSourceEnvironment, platformSourceOrigin } from './dev/deploy'
import {
	DEV_RUN_NEEDS_WORKSPACE,
	devSandboxHost,
	devSandboxOrigin,
	openDevSandboxProxySecret,
	requireVault,
	sandboxHostKey,
	workspacePublication,
} from './dev/sandbox-keys'
import { declaresPublicEgress, installationHosts } from './egress-hosts'
import { anonymousSourceRefusal, ownerConnectionBinding } from './github/connections/owner-source'
import type { CommitSource } from './github/source/commit-files'
import { SourceDescriptorMismatch, type SourceDescriptorMismatchDetail } from './github/source/failure'
import { assertIamServes, type IamFeaturesPort } from './iam-features'
import { narrowingOf } from './iam-narrowing'
import { holdsRelationActions, type IamSchemaPort, isIamUnavailable, writeIamSchema } from './iam-schema'
import type { InstallationBrandSource } from './installation-brand'
import { acquireLease, type Lease, LEASE_TTL_MS, type LeaseClock, type LeaseFence, namespaceLeaseKey, runLeaseKey } from './lease'
import { declaresRealtime, type LiveKeysPort } from './live-keys'
import {
	type InstallationMail,
	installationMailEnvironment,
	installationMailSecrets,
	NO_INSTALLATION_MAIL,
	platformMailEnvironment,
	platformMailOrigin,
	relaysInstallationMail,
} from './mail-transport'
import {
	type HandedMembershipKey,
	type MembershipKeyReconcileOptions,
	type MembershipTransportPort,
	needsMembershipTransport,
} from './membership-transport'
import { ingestOrigin } from './operations-catalog'
import { type OperationsReleaseProjectionDeps, projectOperationsRun } from './operations-releases'
import { type OpsKeysPort, reconcileOpsKey } from './ops-key'
import type { PlatformTransportPort } from './platform-transport'
import type { ProxySecrets } from './proxy-secret'
import { declaresNotifications, type PushKeysPort } from './push-keys'
import { isWorkspaceRef } from './ref-match'
import { projectedReturnOrigins } from './return-origins'
import { appSecretPurpose, providerKeepsSecrets, type SecretResolver } from './secret-resolver'
import { longestTokenLifetime, type TokenKeysPort } from './token-keys'
import type { Vault } from './vault'
import {
	declaredConnectors,
	declaredWorkloads,
	type HandedWorkloadKeys,
	type WorkloadCredentialsPort,
	type WorkloadKeyReconcileOptions,
} from './workload-credentials'

export type RunOutcome = ProviderTerminalOutcome

/** Everything the provider-neutral lifecycle needs. */
export interface RunDeps {
	repositories: ControlRepositories
	secrets: SecretResolver
	provider: ControlProvider
	lock: DeployLocks
	leaseClock?: LeaseClock
	/** Overridable for tests; how long the provider may take to say what it holds of an environment. */
	environmentRemainsTimeoutMs?: number
	/**
	 * The clock a migrating deploy sets its deadline by and waits on for the new version (ADR-0069 §3), and a run's wait
	 * for a running backup is measured by; real time by default.
	 */
	opsClock?: LeaseClock
	/** Where a namespace rebuild a deploy could not settle is handed to a `reconcile` job. */
	queue?: Pick<JobQueue<ControlJobMessage>, 'send'>
	logs: Pick<BlobStore, 'get' | 'put'>
	/** The run-log store a settlement appends to after the run's own writer is gone; absent, its lines go to the console only. */
	runLogs?: Pick<BlobStore, 'get' | 'put'>
	/**
	 * Where a run's snapshot is read at its pinned commit (ADR-0050). A run with a pinned commit and no commit source
	 * fails rather than publish access it could not read.
	 */
	commits?: CommitSource
	operations?: OperationsReleaseProjectionDeps
	/**
	 * This installation's IAM issuer, delivered to every application it deploys (ADR-0035). Optional
	 * because a composition may not know its own public IAM origin; then the name is REMOVED from the
	 * service rather than left stale, and an app that requires it fails its own boot, loudly.
	 */
	iamIssuer?: string
	/** Where a succeeded run's approved IAM schema is written (ADR-0011); absent when the installation names no IAM issuer. */
	iamSchema?: IamSchemaPort
	/** What that IAM does, read before a version that needs it is published; absent without an issuer or a provisioning key. */
	iamFeatures?: IamFeaturesPort
	/**
	 * Imports the approving GitHub reviews of a deploy's range as plans (ADR-0050 §5); absent without a vault, a commit
	 * source, an IAM issuer or a provisioning key, and then no review counts.
	 */
	githubReviews?: ImportGitHubReviews
	/** The proxy secret of an environment behind a namespace proxy (ADR-0022 rule 5); absent without a vault. */
	proxySecrets?: ProxySecrets
	/** The installation's client logo for the namespace proxy a deploy republishes (ADR-0066); absent, the mark. */
	brand?: InstallationBrandSource
	/**
	 * The keys of the approved contract's jobs and webhooks (ADR-0022 "Principal kinds"); absent without a vault, an IAM
	 * issuer or a provisioning key, and then a contract that declares one does not deploy.
	 */
	workloadCredentials?: WorkloadCredentialsPort
	/**
	 * The membership transport key of an environment behind a namespace proxy, which has no IAM binding (ADR-0022 rule 6);
	 * absent without a vault, an IAM issuer or a provisioning key, and then a contract that needs one does not deploy there.
	 */
	membershipTransport?: MembershipTransportPort
	/**
	 * The keys of each environment's signed tokens, sealed in the vault; absent without a vault, and then a contract that
	 * declares a token purpose does not deploy.
	 */
	tokenKeys?: TokenKeysPort
	/**
	 * Each environment's Web Push keys, sealed in the vault (ADR-0088 §9); absent without a vault, and then a contract that
	 * declares notifications does not deploy.
	 */
	pushKeys?: PushKeysPort
	/**
	 * The keys of each environment's live connections, sealed in the vault (ADR-0105); absent without a vault, and then a
	 * contract that declares them does not deploy to a provider that runs a hub.
	 */
	liveKeys?: LiveKeysPort
	/** Each environment's ops key, sealed in the vault (ADR-0069); absent without a vault, and then a gated deploy fails. */
	opsKeys?: OpsKeysPort
	/**
	 * The ops channel to each environment's object (ADR-0069); absent without a vault. A deploy at a gated release whose
	 * candidate brings a migration asks the object's ledger through it, and without it does not deploy.
	 */
	ops?: OpsTransport
	/**
	 * The installation's mail transport; absent means none, and then a job that declares `mailer: 'installation'` gets
	 * `FABRIKA_EMAIL_PROVIDER=none`. An invalid one refuses only the deploys that need it.
	 */
	mailTransport?: InstallationMail
	/** Whether this Control runs the mail relay (the Bun process always; the Worker when it has its dispatch queue). */
	mailRelay?: boolean
	/**
	 * The platform transport keys an environment behind a namespace proxy calls Control's relay with; absent without a
	 * vault, and then a contract whose job sends through the relay does not deploy there.
	 */
	platformTransport?: PlatformTransportPort
	/**
	 * Control's public origin, where an application behind a namespace proxy reaches the relay; absent when
	 * `FABRIKA_CONTROL_DOMAIN` names none, and then a contract whose job sends through the relay does not deploy there.
	 */
	controlOrigin?: string
	/** Control's vault, where a dev bootstrap opens its workspace's credentials; absent, a dev bootstrap fails. */
	vault?: () => Promise<Vault>
}

export interface DeployJobMessage {
	runId: string
	dryRun?: boolean
	/** The backup the run was deferred for (`DATA_OPERATION_WAIT_S`), which its log names once it starts. */
	waitingOn?: string
	/** How many times a redelivery restarted this run after its invocation stopped (`MAX_RUN_RESTARTS`); absent for none. */
	restarts?: number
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

/**
 * The access check of one app on one pull request head: what a webhook enqueues, read and posted by
 * `runPullRequestAccessJob` (`src/approval/pull-request-check.ts`). The route reads no code.
 */
export interface PullRequestAccessJobMessage {
	kind: 'pull_request_access'
	connectionId: string
	installationId: number
	appId: string
	pullNumber: number
	headSha: string
	/** The branch the pull request merges into, without `refs/heads/`. */
	baseRef: string
	/** A person asked to re-run the check: it is computed again even where this head's row for the baseline exists. */
	rerequested?: true
	/** How often the job was queued again because its connection's check slot was taken; absent before the first time. */
	deferrals?: number
}

/** Everything the ONE control queue carries. A payload without `kind` is a deploy job. */
export type ControlJobMessage = DeployJobMessage | NamespaceJobMessage | PullRequestAccessJobMessage

export const logsKey = (runId: string): string => `runs/${runId}/logs.ndjson`
/**
 * Control's own lines of a run. The executor (the Cloudflare runner's relay) rewrites `logsKey` whole from its buffer, so
 * Control never writes there; the run-log reads merge both objects by time.
 */
export const controlLogKey = (runId: string): string => `runs/${runId}/control.ndjson`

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

const REDACTED = '[redacted]'

/**
 * `text` with every known secret value replaced, longest first so a secret that contains another stays whole. Provider
 * output can carry a value the application printed, so a line is redacted before it is printed or stored.
 */
export function redactKnownSecrets(text: string, secrets: readonly string[]): string {
	return [...secrets].filter((secret) => secret !== '').sort((a, b) => b.length - a.length).reduce(
		(redacted, secret) => redacted.replaceAll(secret, REDACTED),
		text,
	)
}

class RunLogWriter {
	/** Lines not yet persisted, kept across a failed write so the next one carries them. */
	#pending: RunLogLine[] = []
	#writeQueue: Promise<void> = Promise.resolve()
	/** The secret values this run handed the provider. */
	#secrets: readonly string[] = []

	constructor(
		private readonly logs: Pick<BlobStore, 'get' | 'put'>,
		private readonly runId: string,
	) {}

	/** Redact these values from every later line; the run's publication logs before its secrets are resolved. */
	redact(secrets: readonly string[]): void {
		this.#secrets = [...this.#secrets, ...secrets]
	}

	log(line: string): void {
		const text = redactKnownSecrets(line, this.#secrets)
		console.info(`deploy run ${this.runId}: ${text}`)
		this.#pending.push({ ts: Date.now(), stream: 'meta', text })
		this.#writeQueue = this.#writeQueue.then(() => this.#write())
	}

	async flush(): Promise<void> {
		await this.#writeQueue
	}

	/** Log the lines and write them before what comes next, which a lost process or lease may leave without a record. */
	async persist(lines: readonly string[]): Promise<void> {
		for (const line of lines) this.log(line)
		await this.flush()
	}

	async #write(): Promise<void> {
		const lines = this.#pending
		if (lines.length === 0) return
		this.#pending = []
		try {
			await appendRunLog(this.logs, this.runId, lines)
		} catch {
			this.#pending = [...lines, ...this.#pending]
			console.error(`deploy run ${this.runId}: failed to persist log output`)
		}
	}
}

/** Parse a persisted provider envelope without trusting database text. */
export const parseProviderEnvelope = (raw: string, label: string): ProviderEnvelope => {
	let value: unknown
	try {
		value = JSON.parse(raw)
	} catch {
		throw new Error(`${label} is not valid JSON`)
	}
	const parsed = lifecycleEnvelopeSchema.safeParse(value)
	if (!parsed.success) {
		throw new Error(`${label} is not a provider envelope`)
	}
	return parsed.data
}

const providerApp = (app: AppRow, run: RunRow): ProviderApp => ({
	id: app.id,
	source: {
		repoUrl: app.repo_url,
		ref: run.ref,
		...(app.worker_dir === null ? {} : { workerDir: app.worker_dir }),
		...(app.build_cmd === null ? {} : { buildCommand: app.build_cmd }),
		...(app.config_path === null ? {} : { configPath: app.config_path }),
	},
})

/**
 * The app's private-source selector (ADR-0029); undefined for a public source. A provider that refuses anonymous reads
 * reads an app without one through its owner's connection, and refuses the run when the owner has none.
 */
const loadSourceBinding = async (deps: Pick<RunDeps, 'repositories' | 'provider'>, app: AppRow): Promise<ProviderSourceBinding | undefined> => {
	if (deps.provider.source === undefined) {
		if (app.github_connection_id !== null || app.github_installation_id !== null) {
			throw new Error(`provider "${deps.provider.id}" cannot deploy a private source`)
		}
		return undefined
	}
	const bound = await deps.repositories.registry.getSourceBinding(app.id)
	if (bound !== null) return bound
	if (deps.provider.source.anonymous !== 'refused') return undefined
	const owner = await ownerConnectionBinding(deps.repositories.githubConnections, app.repo_url)
	if (owner === null) throw new Error(anonymousSourceRefusal(app.repo_url))
	return owner
}

/** Convert one validated namespace row into the provider contract. */
const providerNamespace = (row: DeploymentNamespaceRow): ProviderDeploymentNamespace => ({
	id: row.id,
	env: row.env,
	...(row.exclusive_app_id === null ? {} : { exclusiveAppId: row.exclusive_app_id }),
	target: parseProviderEnvelope(row.provider_target_json, `target for namespace ${row.id}`),
})

const storedProviderEnvironment = (
	row: AppEnvRow,
	namespace: ProviderDeploymentNamespace | undefined,
	access: ProviderAccessFields,
): ProviderEnvironment => ({
	appId: row.app_id,
	env: row.env,
	...(row.kind === 'dev' ? { kind: 'dev' } : {}),
	...(row.domain === null ? {} : { domain: row.domain }),
	...(row.public_origin === null ? {} : { publicOrigin: row.public_origin }),
	...crossOriginsField(row),
	...mcpField(row),
	...(namespace === undefined ? {} : { namespace }),
	target: parseProviderEnvelope(row.provider_target_json, `target for ${row.app_id}/${row.env}`),
	artifact: parseProviderEnvelope(row.provider_artifact_json, `artifact for ${row.app_id}/${row.env}`),
	...access,
})

/**
 * Hydrate one persisted environment at the generic control-provider boundary.
 *
 * Deploys require a ready namespace. Cancellation, reconciliation, and managed-secret cleanup still
 * need the original coordinates while a namespace is degraded, so those callers omit that guard.
 */
export const providerEnvironment = async (
	repositories: Pick<ControlRepositories, 'registry' | 'runs'>,
	row: AppEnvRow,
	options: { requireReadyNamespace?: boolean } = {},
): Promise<ProviderEnvironment> => {
	let namespace: ProviderDeploymentNamespace | undefined
	if (row.namespace_id !== null) {
		const stored = await repositories.registry.getDeploymentNamespace(row.namespace_id)
		if (stored === null) {
			throw new Error(`deployment namespace "${row.namespace_id}" is missing`)
		}
		if (stored.provider !== row.provider || stored.env !== row.env) {
			throw new Error(`deployment namespace "${stored.id}" has incompatible provider coordinates`)
		}
		if (stored.exclusive_app_id !== null && stored.exclusive_app_id !== row.app_id) {
			throw new Error(`deployment namespace "${stored.id}" is exclusive to another app`)
		}
		if (options.requireReadyNamespace === true && isUnconfirmedNamespaceUpdate(stored)) {
			throw new Error(unconfirmedUpdateRefusal(stored.id))
		}
		if (options.requireReadyNamespace === true && stored.state !== 'ready') {
			throw new Error(namespaceNotReady(stored))
		}
		namespace = providerNamespace(stored)
	}
	// The access a provider publishes is the approved snapshot's, never the artifact's (ADR-0050).
	const environment = storedProviderEnvironment(row, namespace, approvedProviderAccess(row))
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
	appEnv: Pick<AppEnvRow, 'env' | 'kind'>,
): Promise<Record<string, string>> => {
	if (providerKeepsSecrets(deps.provider, appEnv)) {
		return {}
	}
	const { env } = appEnv
	const secrets: Record<string, string> = {}
	for (const row of await deps.repositories.registry.getAppSecretsForEnv(appId, env)) {
		// The row's OWN layer, not the deploying env: an all-env secret was sealed under scope `app`.
		secrets[row.name] = await deps.secrets.resolveSecret(row.value_ref, appSecretPurpose(appId, row.env, row.name))
	}
	return secrets
}

/** Refuse a platform-owned name before any provider effect, whichever surface let it in. */
const assertUnmanagedNames = (kind: 'variable' | 'secret', appId: string, names: readonly string[]): void => {
	const reserved = names.find(isFrameworkVariableName)
	if (reserved === undefined) return
	// A name a release before this one accepted (a new reserved family) lands here: say how to get past it.
	const removal = `\`fabrika control apps ${kind}s delete --app=${appId} --name=${reserved}\` (add --env=<env> for one environment's)`
	throw new Error(
		`application ${kind} "${reserved}" is managed by Fabrika: delete it with ${removal}, rename it if the code reads it, and deploy again`,
	)
}

/**
 * Refuse a deploy whose artifact declares a secret (`pipeline.secrets`) the environment has no row for, before any
 * provider step, for every provider whose artifact holds the declaration (`declaredSecrets`). Names only, never a value.
 */
const assertDeclaredSecretsSet = async (
	deps: RunDeps,
	appId: string,
	appEnv: Pick<AppEnvRow, 'env' | 'kind'>,
	artifact: ProviderEnvelope,
): Promise<void> => {
	const declared = deps.provider.declaredSecrets?.({ artifact })
	if (declared === undefined || declared.length === 0) return
	const { env } = appEnv
	const rows = await deps.repositories.registry.getAppSecretsForEnv(appId, env)
	// A provider that keeps the values holds only an environment's own; an all-environment row never reaches it.
	const keptByProvider = providerKeepsSecrets(deps.provider, appEnv)
	const set = new Set(rows.filter((row) => !keptByProvider || row.env === env).map((row) => row.name))
	const missing = [...new Set(declared)].filter((name) => !set.has(name)).sort()
	if (missing.length === 0) return
	throw new Error(
		`declared secrets without a value on environment \`${env}\`: ${
			missing.map((name) => `\`${name}\``).join(', ')
		} (\`pipeline.secrets\`); set them in the console, then deploy again`,
	)
}

/**
 * An environment on Postgres keeps its provisioning URL in the application secret the approved config names
 * (`ProviderApprovedAccess.provisioningSecret`). A variable of that name is refused before any provider step: variables
 * reach the build and are no secrets, so the URL would leave the deploy. Control checks the candidate's access before it
 * publishes, and the approved access again before the provider. The runner refuses such a job too. A missing secret is the provider's to refuse. Names only, never a value.
 */
const assertProvisioningSecretKept = (access: ProviderApprovedAccess | undefined, env: string, vars: Readonly<Record<string, string>>): void => {
	const name = access?.provisioningSecret
	if (name === undefined) return
	if (Object.hasOwn(vars, name)) {
		throw new Error(
			`environment \`${env}\` has a variable \`${name}\`, the name its database's provisioning URL is read from (\`database.provisioningSecret\`): the URL is a credential, and variables reach the build; delete the variable and set \`${name}\` as a secret`,
		)
	}
}

/**
 * The jurisdiction a deploy keeps the environment's objects in (ADR-0113): the recorded one, else the provider's answer,
 * recorded before the deploy that may create them, so a deploy that fails halfway leaves the next one the same objects.
 */
async function placeObjects(
	deps: RunDeps,
	environment: ProviderEnvironment,
	dryRun: boolean,
	invocation: RunInvocation,
): Promise<string | null> {
	const { appId, env } = environment
	const recorded = await recordedObjectJurisdiction(deps, { appId, env })
	if (recorded !== null) return recorded
	const placed = await deps.provider.objectJurisdiction?.({ environment, signal: invocation.work.signal }) ?? null
	if (placed !== null && !dryRun) {
		await invocation.write((fence) => deps.repositories.applicationObjects.recordJurisdiction(appId, env, placed, fence))
	}
	return placed
}

/** The row reached a terminal state before this invocation's write: nothing is left for it to do. */
class RunSettled extends Error {}

/**
 * One invocation's hold on a run: its `<app>:<env>` lease and the signal its work runs under. `work`
 * aborts with `cancel_requested` when a step boundary reads the request (never a poll, ADR-0044), and
 * with `lease_lost` when the lease goes.
 */
export class RunInvocation {
	readonly work = new AbortController()

	private constructor(
		readonly lease: Lease,
		private readonly runs: RunRepository,
		readonly runId: string,
		/** False for a lease another holder took and hands in: that holder renews and releases it, never this invocation. */
		private readonly ownsLease: boolean,
	) {
		const follow = (): void => this.work.abort(lease.signal.reason)
		if (lease.signal.aborted) follow()
		else lease.signal.addEventListener('abort', follow, { once: true })
	}

	static async acquire(deps: Pick<RunDeps, 'repositories' | 'lock' | 'leaseClock'>, candidate: RunRow): Promise<RunInvocation | null> {
		const lease = await acquireLease(deps.lock, runLeaseKey(candidate.app_id, candidate.env), deps.leaseClock)
		return lease === null ? null : new RunInvocation(lease, deps.repositories.runs, candidate.id, true)
	}

	/**
	 * A run of the environment whose live lease `lease` already holds, as a data operation's own deploy (ADR-0069). The
	 * lease is not taken again; throws `lease_lost` unless it is still held and is this run's environment's.
	 */
	static underLease(deps: Pick<RunDeps, 'repositories'>, lease: Lease, candidate: RunRow): RunInvocation {
		if (lease.key !== runLeaseKey(candidate.app_id, candidate.env)) throw new Error(`run ${candidate.id} belongs to another environment's lease`)
		lease.assertHeld()
		return new RunInvocation(lease, deps.repositories.runs, candidate.id, false)
	}

	/** Another run of the same environment, under the same lease. */
	forRun(runId: string): RunInvocation {
		return new RunInvocation(this.lease, this.runs, runId, this.ownsLease)
	}

	get lost(): boolean {
		return this.lease.signal.aborted
	}

	get cancelled(): boolean {
		const reason: unknown = this.work.signal.reason
		return reason instanceof ProviderInvocationAbort && reason.kind === 'cancel_requested'
	}

	/** Read the row under the lease; a recorded cancellation request aborts `work`. */
	async read(): Promise<RunRow | null> {
		const row = await this.runs.getRun(this.runId)
		this.lease.assertHeld()
		if (row !== null && row.cancel_requested_at !== null && !this.work.signal.aborted) {
			this.work.abort(new ProviderInvocationAbort('cancel_requested'))
		}
		return row
	}

	/** A step boundary: rejects with `lease_lost`, `cancel_requested` or `RunSettled`, else answers the active row. */
	async boundary(): Promise<RunRow> {
		const row = await this.read()
		if (row === null || (row.status !== 'pending' && row.status !== 'running')) throw new RunSettled(`run ${this.runId} is settled`)
		if (this.cancelled) throw new ProviderInvocationAbort('cancel_requested')
		return row
	}

	/** One fenced write. A refused one is explained by the row; a throwing one leaves the outcome unknown. */
	async write(mutation: (fence: LeaseFence) => Promise<boolean>): Promise<void> {
		const fence = this.lease.fence()
		let changed: boolean
		try {
			changed = await mutation(fence)
		} catch (error) {
			// The row may or may not have changed, so this invocation must not write again.
			this.lease.abandon()
			throw error
		}
		if (changed) return
		await this.boundary()
		throw new Error(`run ${this.runId} refused a lifecycle write`)
	}

	release(): Promise<void> {
		return this.ownsLease ? this.lease.release() : Promise.resolve()
	}
}

type DeployStatus = 'running' | 'awaiting_approval' | 'succeeded' | 'failed' | 'skipped' | 'deferred' | 'restarted'

/**
 * How long a run waits for a running backup of its environment before it fails as one that is not open: below
 * the stale-run sweep's 30 minutes (`STALE_RUN_MAX_AGE_S`), which fails a run pending longer.
 */
export const DATA_OPERATION_WAIT_S = 20 * 60

/** How long the run has been pending, in seconds by the operations clock. */
function pendingSeconds(deps: Pick<RunDeps, 'opsClock'>, run: RunRow): number {
	return Math.max(0, Math.floor((deps.opsClock?.now() ?? Date.now()) / 1000) - run.created_at)
}

/**
 * A deploy's status, whether its provider confirmed that nothing runs the version it rolled back, and the code update
 * delay the provider reported.
 */
interface DeployResult {
	readonly runId: string
	readonly status: DeployStatus
	readonly replacedRunning?: true
	/** A `deferred` run's backup, which the next delivery carries. */
	readonly waitingOn?: string
	readonly codeUpdateDelaySeconds?: number
}

/**
 * The checks of open pull requests name the baseline a publication replaced, so they are queued again. Information
 * only: a failure is one log line and never fails the deploy.
 */
async function refreshPullRequestChecks(
	deps: Pick<RunDeps, 'repositories'> & { readonly queue: Pick<JobQueue<ControlJobMessage>, 'send'> },
	appEnv: Pick<AppEnvRow, 'app_id' | 'env'>,
	log: (line: string) => void,
): Promise<void> {
	try {
		const queued = await queuePullRequestRefresh(deps, appEnv.app_id, appEnv.env)
		if (queued > 0) log(`access: queued the access check of ${queued} open pull request${queued === 1 ? '' : 's'} against the new baseline`)
	} catch {
		log('access: could not queue the access checks of open pull requests; their next push or re-run checks them')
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
): Promise<{ runId: string; status: DeployStatus; waitingOn?: string; delaySeconds?: number; restarts?: number }> {
	const candidate = await deps.repositories.runs.getRun(message.runId)
	if (candidate === null) {
		return { runId: message.runId, status: 'skipped' }
	}
	if (candidate.status !== 'pending') {
		if (!mayRestart(candidate, message)) return { runId: candidate.id, status: 'skipped' }
		// The holder may still be alive; once it has not renewed for a lease TTL, its lease is free.
		const holder = await RunInvocation.acquire(deps, candidate)
		if (holder === null) return { runId: candidate.id, status: 'deferred', delaySeconds: INTERRUPTED_RUN_RETRY_S }
		try {
			return await restartInterruptedRun(deps, holder, message)
		} finally {
			await holder.release()
		}
	}

	const invocation = await RunInvocation.acquire(deps, candidate)
	if (invocation === null) {
		return { runId: candidate.id, status: 'deferred' }
	}
	return await deployUnder(deps, message, candidate, invocation, false)
}

/** How many times redeliveries restart one run, so a run that keeps ending its invocation fails instead of looping. */
export const MAX_RUN_RESTARTS = 2

/** A redelivery that finds its running run's lease held asks again after one lease TTL, when a dead holder's lease is free. */
export const INTERRUPTED_RUN_RETRY_S = LEASE_TTL_MS / 1000

/**
 * A run a redelivery may restart (ADR-0044): left `running` before any provider took its work, not a dev bootstrap, with
 * no cancellation asked for. The publication and a data operation naming it are judged under the lease.
 */
export function awaitsRestart(run: RunRow): boolean {
	return run.status === 'running' && run.external_run_id === null && run.provider_state_json === null
		&& run.cancel_requested_at === null && run.lane === null
}

/** `awaitsRestart`, for a message under `MAX_RUN_RESTARTS`. */
function mayRestart(run: RunRow, message: DeployJobMessage): boolean {
	return awaitsRestart(run) && (message.restarts ?? 0) < MAX_RUN_RESTARTS
}

/**
 * How long after its start the maintenance pass leaves a run `awaitsRestart` describes to its redelivery: past the dead
 * holder's lease and one deferral (`INTERRUPTED_RUN_RETRY_S`), with room for a pre-provider phase of a few minutes.
 */
export const RESTART_GRACE_S = 10 * 60

/**
 * Under the run's lease, which no live holder renews any more: return a run its invocation left before the provider and
 * before publishing to `pending`, for the queue to run again. A data operation's run is its operation's to resume.
 */
async function restartInterruptedRun(
	deps: RunDeps,
	holder: RunInvocation,
	message: DeployJobMessage,
): Promise<{ runId: string; status: DeployStatus; restarts?: number }> {
	const runId = holder.runId
	const run = await holder.read()
	if (run === null || !mayRestart(run, message)) return { runId, status: 'skipped' }
	const repositories = deps.repositories
	const operationRun = (await repositories.restores.namesRun(run.app_id, run.env, run.id))
		|| (await repositories.relocations.namesRun(run.app_id, run.env, run.id))
		|| (await repositories.dataOperations.revertedBy(run.app_id, run.env, run.id)) !== null
		|| (await repositories.dataOperations.bookmarkMigrationOfRun(run.id)) !== null
	if (operationRun) return { runId, status: 'skipped' }
	// The write refuses a run that published: a publication's effects (proxy, IAM, Operations) are not replayed.
	if (!(await repositories.runs.markRunRestarted(run.id, holder.lease.fence()))) return { runId, status: 'skipped' }
	const restarts = (message.restarts ?? 0) + 1
	console.info(`deploy run ${runId}: restart ${restarts} of ${MAX_RUN_RESTARTS}: its invocation stopped before the provider was called`)
	return { runId, status: 'restarted', restarts }
}

/**
 * The deploy a data operation runs itself, under the environment's lease it already holds (ADR-0069 "Leases"): the
 * only deploy of an environment that is not `open`. The lease stays the operation's; it is never released here. A
 * restore names the objects its deploy writes, a relocation the files bucket's location (`pointer`); each absent, the
 * deploy writes the recorded one.
 */
export async function executeDeployUnderLease(
	deps: RunDeps,
	message: DeployJobMessage,
	lease: Lease,
	pointer: DeployPointer = {},
): Promise<DeployResult> {
	const candidate = await deps.repositories.runs.getRun(message.runId)
	if (candidate === null) {
		return { runId: message.runId, status: 'skipped' }
	}
	if (candidate.status !== 'pending') {
		return { runId: candidate.id, status: 'skipped' }
	}
	return await deployUnder(deps, message, candidate, RunInvocation.underLease(deps, lease, candidate), true, pointer)
}

/**
 * A restore's and a relocation's deploys (ADR-0070 §9, §12): each runs a pending run under the operation's lease with the
 * pointer it names, and a run a provider left running is settled under the same lease, bounded, as a migration's is.
 */
export function operationDeploys(deps: RunDeps): OperationDeploys {
	return {
		async servesDataOperations(target) {
			const row = await deps.repositories.registry.getAppEnv(target.appId, target.env)
			if (row === null || row.domain === null || row.domain === '') return false
			const { access } = approvedProviderAccess(row)
			return access !== undefined && deps.provider.opsChannel?.(access) === true && deps.provider.dataOperations?.(access) === true
		},
		async redeployedFramework(target) {
			const run = await deps.repositories.runs.getLatestDeployedRun({ appId: target.appId, env: target.env })
			if (run === null || run.commit_sha === null || run.snapshot_json === null) return undefined
			return parseSnapshot(await deps.repositories.runs.document(run.snapshot_json)).framework
		},
		async run(lease, runId, pointer) {
			const result = await executeDeployUnderLease(deps, { runId }, lease, pointer)
			lease.assertHeld()
			const run = await deps.repositories.runs.getRun(runId)
			const delay = result.codeUpdateDelaySeconds === undefined ? {} : { codeUpdateDelaySeconds: result.codeUpdateDelaySeconds }
			if (run?.status === 'running') {
				await settleUnderLease(deps, RunInvocation.underLease(deps, lease, run))
				return { replacedRunning: false, ...delay }
			}
			return { replacedRunning: result.replacedRunning === true, ...delay }
		},
		async finishRun(lease, runId, status) {
			await finishMigrationRun(deps, lease, runId, status)
		},
	}
}

/**
 * What a failed migration's rollback deploy returns to: the snapshot the run it redeploys published, which the
 * environment ran before the migration, found by the same selection that chose the run's commit. A recovery that rolls
 * back and opens names no run of its own; the migration's run had failed before it.
 */
async function rollbackReturn(
	runs: ControlRepositories['runs'],
	run: RunRow,
	operation: DataOperationRow,
): Promise<{ readonly returnTo?: string }> {
	const except = operation.run_id === null ? {} : { except: operation.run_id }
	const source = await runs.getLatestDeployedRun({ appId: run.app_id, env: run.env, ...except })
	if (source === null || source.commit_sha !== run.commit_sha || source.snapshot_json === null) return {}
	return { returnTo: snapshotDigest(parseSnapshot(await runs.document(source.snapshot_json))) }
}

/**
 * Whether the run whose provider just succeeded is a running bookmark migration's own (ADR-0069 §3): then it records
 * the deploy on the operation and the run stays running, so it becomes no baseline before the migration succeeded.
 */
async function holdForMigration(deps: Pick<RunDeps, 'repositories'>, invocation: RunInvocation): Promise<boolean> {
	const operation = await deps.repositories.dataOperations.bookmarkMigrationOfRun(invocation.runId)
	if (operation?.state !== 'running') return false
	await invocation.write((fence) => deps.repositories.dataOperations.recordDeployed(operation.id, fence))
	return true
}

/** Ends a bookmark migration's run as its operation ended; a run already ended stays as it is. */
async function finishMigrationRun(
	deps: Pick<RunDeps, 'repositories' | 'operations' | 'runLogs' | 'iamSchema'>,
	lease: Lease,
	runId: string,
	status: 'succeeded' | 'failed',
): Promise<void> {
	const runs = deps.repositories.runs
	lease.assertHeld()
	const run = await runs.getRun(runId)
	if (run === null) return
	// A run whose cancellation settled first kept its schema's direct holds too, so they go with the migration, not with the run.
	if (status === 'succeeded') await takeDirectHolds(deps, run, lease.signal, (lines) => logSettlement(deps, run, lines))
	if (run.status !== 'pending' && run.status !== 'running') return
	const superseded: SupersededRun[] = []
	const written = run.cancel_requested_at === null
		? await runs.markRunFinished(runId, status, null, lease.fence(), false, superseded)
		: await runs.markRunCancellationFinished(runId, status, lease.fence(), superseded)
	lease.assertWritten(written)
	await logSupersededRuns(deps, runId, superseded)
	await projectTerminalRun(deps, runId, false, status)
}

async function deployUnder(
	deps: RunDeps,
	message: DeployJobMessage,
	candidate: RunRow,
	invocation: RunInvocation,
	operationDeploy: boolean,
	pointer: DeployPointer = {},
): Promise<DeployResult> {
	const runId = candidate.id
	const dryRun = message.dryRun === true
	const runs = deps.repositories.runs
	let accepted = false
	let replacedRunning = false
	/** The code update delay the provider reported for this deploy, which a failed run may have uploaded too. */
	let codeUpdateDelaySeconds: number | undefined
	// Lock order is always app/env, then namespace: a namespace path never takes an app/env lease.
	let namespaceLease: Lease | null = null
	let logWriter: RunLogWriter | null = null
	/** The run's status after `error` stopped its deploy, writing what this holder still may. */
	const failedDeploy = async (error: unknown): Promise<DeployStatus> => {
		if (error instanceof RunSettled) return 'skipped'
		if (!invocation.lost && !invocation.cancelled) await invocation.boundary().catch(() => {})
		// Lease loss stops this invocation's effects; the next holder settles what it recorded (ADR-0044).
		if (invocation.lost) return 'running'
		if (invocation.cancelled) return (await settleCancelledInvocation(deps, invocation)).status
		const reason = failureReason(error)
		if (accepted) {
			// The reconcile settles the run, and learns only what the provider recorded, not why this call ended.
			logWriter?.log(`Control stopped following the run after the provider accepted it, and will settle it by its recorded outcome: ${reason}`)
			await logWriter?.flush()
			return 'running'
		}
		console.error(`deploy run ${runId} failed: ${reason}`)
		// The run log is where `runs log` and the console read a failure from, so it lands there before the row turns failed.
		logWriter?.log(`deploy failed: ${reason}`)
		await logWriter?.flush()
		try {
			await invocation.write((fence) => runs.markRunFinished(runId, 'failed', null, fence))
		} catch (refused) {
			return refused instanceof RunSettled ? 'skipped' : 'running'
		}
		await projectTerminalRun(deps, runId, dryRun, 'failed')
		return 'failed'
	}

	try {
		const run = await invocation.read()
		if (run === null || run.status !== 'pending') return { runId, status: 'skipped' }
		if (invocation.cancelled) return await settleCancelledInvocation(deps, invocation)
		// A running backup ends without a person, so the run waits for it pending, up to a bound the sweep allows.
		const operation = operationDeploy ? null : await runningBackup(deps, { appId: run.app_id, env: run.env })
		if (operation !== null && pendingSeconds(deps, run) < DATA_OPERATION_WAIT_S) {
			return { runId, status: 'deferred', waitingOn: operation.id }
		}
		const namespaceId = dryRun || deps.provider.namespaces?.republish === undefined
			? null
			: (await deps.repositories.registry.getAppEnv(run.app_id, run.env))?.namespace_id ?? null
		if (namespaceId !== null) {
			namespaceLease = await acquireLease(deps.lock, namespaceLeaseKey(namespaceId), deps.leaseClock)
			if (namespaceLease === null) return { runId, status: 'deferred' }
		}
		if (!(await startRun(deps, invocation, run))) {
			if (await supersedeRun(deps, invocation, run)) return { runId, status: 'failed' }
			const latest = await runs.getRun(runId)
			return { runId, status: latest?.status === 'pending' ? 'deferred' : 'skipped' }
		}
		let startedRun = await invocation.boundary()
		if (startedRun.log_key === null) throw new Error('started run has no log key')
		const startedLogKey = startedRun.log_key
		const runLogs = new RunLogWriter(deps.logs, runId)
		logWriter = runLogs
		if (message.waitingOn !== undefined) {
			runLogs.log(`waited for the backup ${message.waitingOn} to end; started ${pendingSeconds(deps, run)} s after the run was created`)
		}
		if (message.restarts !== undefined) {
			runLogs.log(
				`restarted (${message.restarts} of ${MAX_RUN_RESTARTS}): Control's previous invocation of this run stopped before the provider was called and before anything was published`,
			)
		}
		const app = await deps.repositories.registry.getApp(run.app_id)
		const appEnv = await deps.repositories.registry.getAppEnv(run.app_id, run.env)
		if (app === null || appEnv === null) {
			await invocation.write((fence) => runs.markRunFinished(runId, 'failed', null, fence))
			await projectTerminalRun(deps, runId, dryRun, 'failed')
			return { runId, status: 'failed' }
		}
		if (appEnv.provider !== deps.provider.id) {
			throw new Error(
				`configured provider "${deps.provider.id}" cannot deploy ${app.id}/${appEnv.env} owned by "${appEnv.provider}"`,
			)
		}
		// The environment, or its `deploy-request` mode, may have changed since the run was queued (ADR-0050 §4). A restore's
		// and a relocation's own deploys are exempt: each redeploys the commit the environment already ran, so it brings no
		// new code (ADR-0070 §9, §12); so is a failed migration's rollback deploy, which redeploys the last succeeded commit
		// (ADR-0069 §3). The operation's record names the run before it is created, so the exemption holds also when an
		// approval queued the run again.
		const restoreDeploy = await deps.repositories.restores.namesRun(run.app_id, run.env, run.id)
		const relocationDeploy = await deps.repositories.relocations.namesRun(run.app_id, run.env, run.id)
		const reverting = await deps.repositories.dataOperations.revertedBy(run.app_id, run.env, run.id)
		const operationRun = restoreDeploy || relocationDeploy || reverting !== null
		const decision = run.trigger === 'manual' && !operationRun
			? protectedRunDecision(appEnv, { byPerson: startedByPerson(run), ref: run.ref })
			: null
		if (decision?.kind === 'refuse') throw new Error(decision.message)
		// A request parks once its commit is classified; a provider that resolves no commit cannot classify it.
		if (decision?.kind === 'request' && !dryRun && deps.provider.resolveSource === undefined) {
			throw new Error('this deploy waits for a person, and the provider resolves no commit to classify for the approval')
		}
		const sandbox = await devBootstrapSandbox(deps, appEnv, run, dryRun)
		// Read under the lease every data operation holds, so no transition moves while this deploy runs.
		const maintenance = operationDeploy ? 'open' : await recordedMaintenance(deps, { appId: app.id, env: appEnv.env })
		if (maintenance !== 'open') {
			const running = operation === null
				? ''
				: `; the backup ${operation.id} still runs ${Math.round(DATA_OPERATION_WAIT_S / 60)} minutes after the run was created`
			throw new Error(`the environment is not open (${maintenance}): a data operation must open it before it deploys${running}`)
		}
		const sourceBinding = await loadSourceBinding(deps, app)
		const appInput = providerApp(app, run)
		const environmentInput = await providerEnvironment(deps.repositories, appEnv, { requireReadyNamespace: true })
		// The row the deploy's access was read from: its approved snapshot also names the application's framework release.
		let approvedRow = appEnv
		let registration = deps.provider.normalizeRegistration?.({ app: appInput, environment: environmentInput })
			?? { app: appInput, environment: environmentInput }
		await assertNamespaceResourceClaims(deps.repositories.registry, deps.provider, registration)
		await assertDeclaredSecretsSet(deps, app.id, appEnv, registration.environment.artifact)
		const resolveSource = deps.provider.resolveSource
		/** The snapshot this run published, and how to classify its data changes again when it predates the classifier. */
		let published: { readonly candidate: PublishedCandidate; readonly reread: () => Promise<readonly MigrationDataLoss[] | null> } | null = null
		if (decision !== null && appEnv.protected === 1 && !dryRun && resolveSource === undefined) {
			throw new Error(
				`environment \`${appEnv.env}\` is protected: a manual deploy must be a commit its trigger ref holds, and the provider resolves no commit to check`,
			)
		}
		if (!dryRun && resolveSource !== undefined) {
			await invocation.boundary()
			const expectedCommitSha = startedRun.commit_sha === null
				? undefined
				: immutableGitObjectId(startedRun.commit_sha, 'recorded commit')
			const resolve = (at: { readonly registration: ProviderRegistration; readonly commitSha: string | undefined }) =>
				resolveSource({
					runId,
					app: at.registration.app,
					environment: at.registration.environment,
					...(at.commitSha === undefined ? {} : { expectedCommitSha: at.commitSha }),
					...(sourceBinding === undefined ? {} : { sourceBinding }),
					signal: invocation.work.signal,
				})
			let resolution: ProviderSourceResolution
			/** Stores the artifact this run re-registered, once its publication passed any approval it needed. */
			let storeRegistration: (() => Promise<void>) | null = null
			try {
				resolution = await resolve({ registration, commitSha: expectedCommitSha })
			} catch (error) {
				if (!(error instanceof SourceDescriptorMismatch)) throw error
				const reregistered = await reregisterSourceDescriptor(deps, {
					invocation,
					run: startedRun,
					app,
					appEnv,
					registration,
					sandbox,
					...(sourceBinding === undefined ? {} : { sourceBinding }),
					detail: error.detail,
					resolve,
					log: (line) => runLogs.log(line),
				})
				if (reregistered === null) throw error.withRemedy(descriptorMismatchRemedy(deps.provider.id, appEnv, error.detail))
				registration = reregistered.registration
				resolution = reregistered.resolution
				storeRegistration = reregistered.store
			}
			const commitSha = immutableGitObjectId(resolution.commitSha, 'resolved commit')
			await invocation.boundary()
			if (expectedCommitSha !== undefined && commitSha !== expectedCommitSha) {
				throw new Error('resolved commit does not match the recorded commit')
			}
			await invocation.write((fence) => runs.setRunCommit(runId, commitSha, fence))
			startedRun = await invocation.boundary()
			registration = { ...registration, app: providerAppAtCommit(registration.app, commitSha) }
			if (decision !== null) {
				await assertManualCommitReachable(deps.commits, {
					app,
					appEnv,
					request: decision.kind === 'request',
					prepared: startedForRequester(run),
					commitSha,
					...(sourceBinding === undefined ? {} : { sourceBinding }),
					signal: invocation.work.signal,
				})
				await invocation.boundary()
			}
			// A pending change is published nowhere (ADR-0050): parked here, the run reaches no proxy and no IAM.
			const commits = deps.commits
			if (commits === undefined) throw new Error('no commit source is configured to read the run snapshot')
			const publicationInput: PublicationInput = {
				run: startedRun,
				app,
				root: deps.provider.applicationRoot === undefined ? '' : deps.provider.applicationRoot(registration.app.source),
				dialect: deps.provider.applicationDialect ?? 'postgres',
				commitSha,
				...(sourceBinding === undefined ? {} : { sourceBinding }),
				...(sandbox === null ? {} : { workspaceBaseline: sandbox.baseline }),
				validateAccess: async (access, row) => {
					// Before the candidate publishes: a published snapshot is what the proxy and IAM serve, so a run refused after
					// publication would already have changed the environment's access.
					assertProvisioningSecretKept(access, row.env, await resolveVars(deps.repositories.registry, app.id, row.env))
					// A published snapshot is what the next proxy table serves, so an IAM that cannot is refused before it.
					await assertIamServes(deps.iamFeatures, access.contract, invocation.work.signal)
					// Publishing is what routes a member, so it is refused like a registry write that would take a sibling's host.
					await assertNamespaceHostsFree(deps, row.namespace_id, await publishedRouting(deps.repositories, row, access, sandbox))
					if (deps.provider.validateAccess === undefined) return
					const environment = await providerEnvironment(deps.repositories, row, { requireReadyNamespace: true })
					deps.provider.validateAccess({ environment, access })
				},
				...(deps.provider.lockfileRefusal === undefined ? {} : {
					lockfileRefusal: (lockfile: string) => deps.provider.lockfileRefusal?.({ environment: registration.environment, lockfile }) ?? null,
				}),
				...(deps.provider.servesServices === true ? { servesServices: true } : {}),
				log: (line) => runLogs.log(line),
				requested: decision?.kind === 'request' || startedForRequester(run),
				...(reverting === null ? {} : await rollbackReturn(deps.repositories.runs, run, reverting)),
			}
			const publication = await publishRunSnapshot({
				repositories: deps.repositories,
				commits,
				...(deps.githubReviews === undefined ? {} : { githubReviews: deps.githubReviews }),
			}, {
				signal: invocation.work.signal,
				boundary: () => invocation.boundary(),
				write: (mutation) => invocation.write(mutation),
				fence: () => invocation.lease.fence(),
			}, publicationInput)
			if (publication.kind === 'parked') {
				await runLogs.flush()
				return { runId, status: 'awaiting_approval' }
			}
			if (deps.queue !== undefined && sandbox === null) {
				await refreshPullRequestChecks({ ...deps, queue: deps.queue }, appEnv, (line) => runLogs.log(line))
			}
			published = {
				candidate: publication.candidate,
				reread: () =>
					rereadDataLoss({ repositories: deps.repositories, commits }, invocation.work.signal, publicationInput, publication.candidate.snapshot),
			}
			startedRun = await invocation.boundary()
			if (sandbox !== null) {
				// The workspace's proxy table follows this run from now on; the namespace republish below reads it.
				await invocation.write((fence) => deps.repositories.devSandboxes.recordPublishedRunUnderLease(sandbox.workspaceId, runId, fence))
				startedRun = await invocation.boundary()
			}
			if (storeRegistration !== null) await storeRegistration()
			approvedRow = await currentAppEnv(deps.repositories, appEnv)
			registration = { ...registration, environment: withPublishedSettings(registration.environment, approvedRow) }
		}
		// A provider deploys only the contract Control approved (ADR-0050), and publishes it only from a resolved commit.
		if (!dryRun && registration.environment.access === undefined) {
			throw new Error('a deploy needs the access Control approved for this environment')
		}
		const releaseContext = deps.operations === undefined
			? null
			: await projectOperationsRun(deps.operations, startedRun, {
				dryRun,
				phase: 'started',
				artifactState: 'pending',
			})

		const vars = await resolveVars(deps.repositories.registry, app.id, appEnv.env)
		assertUnmanagedNames('variable', app.id, Object.keys(vars))
		// Resolved here rather than at the provider call, so a reserved secret name fails before any effect.
		const secrets = await resolveSecrets(deps, app.id, appEnv)
		assertUnmanagedNames('secret', app.id, Object.keys(secrets))
		// Checked again here: a deploy that publishes nothing (a dry run, a redeploy of the published snapshot) reached no
		// publication, and a variable may have been set since.
		assertProvisioningSecretKept(registration.environment.access, appEnv.env, vars)
		const managedEnvironment: Record<string, string | null> = {
			[FABRIKA_RELEASE]: null,
			[FABRIKA_IAM_ISSUER]: null,
			// The token audience the application verifies; the proxy in front of it mints for the same id.
			[FABRIKA_IAM_APP_ID]: appEnvironmentId(app.id, appEnv.env),
		}
		for (const key of OPERATIONS_MANAGED_ENVIRONMENT_KEYS) managedEnvironment[key] = null
		// Behind a namespace proxy the hop to the application and to IAM is no service binding.
		const namespaceProxy = appEnv.namespace_id !== null && deps.provider.namespaces?.republish !== undefined
		// A namespace proxy, or the provider's own hop to the application, authenticates itself with a secret; a dry run
		// generates none.
		const hopSecret = !dryRun && (namespaceProxy || deps.provider.applicationHopSecret === true)
		const proxySecret = !hopSecret
			? null
			: sandbox === null
			? (await deps.proxySecrets?.forAppEnv(app.id, appEnv.env)) ?? null
			: await openDevSandboxProxySecret(sandbox.vault, sandbox.row)
		// The application would refuse every request its proxy sends (ADR-0022 rule 5).
		if (hopSecret && proxySecret === null) throw new Error('a contract application needs its proxy secret, and none is configured')
		managedEnvironment[FABRIKA_PROXY_SECRET] = proxySecret
		// `null` means REMOVE, so an installation that cannot name its own issuer strips a stale one
		// instead of deploying an app that verifies against the previous installation's tokens.
		if (deps.iamIssuer !== undefined && deps.iamIssuer.trim() !== '') {
			managedEnvironment[FABRIKA_IAM_ISSUER] = deps.iamIssuer.trim()
		}
		const ingest = await deps.repositories.operationsCatalog.getActiveIngestConfig(app.id, appEnv.env)
		const operationsOrigin = ingestOrigin(ingest)
		if (operationsOrigin !== undefined) registration = { ...registration, environment: { ...registration.environment, operationsOrigin } }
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
		// From the approved contract only, like every other access the deploy publishes (ADR-0050); a dry run issues none.
		const approvedContract = registration.environment.access?.contract ?? null
		const relayedMail = relaysMail(deps, approvedRow)
		const mailEnvironment = relayedMail
			? {}
			: installationMailEnvironment(deps.mailTransport ?? NO_INSTALLATION_MAIL, approvedContract, approvedSnapshot(approvedRow).snapshot.framework)
		Object.assign(managedEnvironment, mailEnvironment)
		const workloadKeys = dryRun
			? NO_WORKLOAD_KEYS
			: await reconcileWorkloadKeys(deps.workloadCredentials, app.id, appEnv.env, approvedContract, {
				additive: sandbox !== null,
				handedBy: runId,
				fence: () => invocation.lease.fence(),
				signal: invocation.lease.signal,
			})
		// Before the provider call: once this version may run, a renewal keeps the records these slots name (a dry run, none).
		await invocation.write((fence) => runs.recordHandedWorkloadVariables(runId, workloadKeys.slots, fence))
		Object.assign(managedEnvironment, workloadKeys.variables, await connectorAddresses(deps.repositories.registry, appEnv.env, approvedContract))
		const membership = dryRun
			? null
			: await reconcileMembershipKey(deps, app.id, appEnv.env, namespaceProxy && needsMembershipTransport(approvedContract), {
				fence: () => invocation.lease.fence(),
			})
		const membershipKey = membership?.key ?? null
		managedEnvironment[MEMBERSHIP_URL_VARIABLE] = membershipKey === null ? null : membershipTransportOrigin(deps.iamIssuer)
		managedEnvironment[MEMBERSHIP_KEY_VARIABLE] = membershipKey
		if (sandbox !== null) {
			// Other sandboxes of the environment may hold an older key: `bind_dev` bootstraps each before its first one expires.
			const expiries = [workloadKeys.expiresAt, membership?.expiresAt ?? null].filter((at) => at !== null)
			await deps.repositories.devSandboxes.recordKeysExpiry(sandbox.workspaceId, expiries.length === 0 ? null : Math.min(...expiries))
		}
		const relayOrigin = relayedMail ? platformMailOrigin(deps.controlOrigin) : null
		// A version that no longer relays keeps the running one's key valid until it runs itself (`retirePlatformKeys`).
		const platformMailKey = dryRun || !relayedMail ? null : await issuePlatformMailKey(deps, app.id, appEnv.env)
		if (relayOrigin !== null) Object.assign(managedEnvironment, platformMailEnvironment(relayOrigin, platformMailKey))
		const platformSourceKey = sandbox === null ? null : await devSourceKey(deps, approvedRow, dryRun, sandbox.workspaceId)
		if (sandbox !== null) Object.assign(managedEnvironment, platformSourceEnvironment(platformSourceOrigin(deps.controlOrigin), platformSourceKey))
		// The canonical origin `ctx.url` builds links on; `null` removes a stale one from an environment that has none.
		managedEnvironment[FABRIKA_APP_ORIGIN] = sandbox !== null
			? sandbox.origin
			: appEnv.public_origin === null || appEnv.public_origin === ''
			? null
			: appEnv.public_origin
		// The installation's own hosts, which a cron job's public egress refuses (ADR-0075); `null` removes a stale list.
		managedEnvironment[FABRIKA_EGRESS_REFUSED_HOSTS] = declaresPublicEgress(approvedContract)
			? installationHosts(
				[deps.controlOrigin, deps.iamIssuer, operationsOrigin],
				await deps.repositories.registry.listAppEnvsByProvider(appEnv.provider),
			)
			: null
		const tokenKeys = dryRun ? null : await reconcileTokenKeys(deps.tokenKeys, app.id, appEnv.env, approvedContract)
		managedEnvironment[FABRIKA_TOKEN_KEYS] = tokenKeys
		// `null` removes the keys from an environment whose contract no longer notifies; Control keeps them for its return.
		const pushKeys = dryRun ? null : await reconcilePushKeys(deps.pushKeys, app.id, appEnv.env, approvedContract)
		managedEnvironment[FABRIKA_PUSH_KEYS] = pushKeys
		// Only an environment with a domain, at a release the provider serves the ops channel at, gets the digests (ADR-0069);
		// `null` removes them after a downgrade.
		const approvedAccess = registration.environment.access
		// `null` where no hub runs, and the application then tells its pages to refresh by the clock (ADR-0105).
		const liveHub = !dryRun && approvedAccess !== undefined && deps.provider.liveHub?.(approvedAccess) === true
		const liveKeys = liveHub ? await reconcileLiveKeys(deps.liveKeys, app.id, appEnv.env, approvedContract) : null
		managedEnvironment[FABRIKA_LIVE_KEYS] = liveKeys
		// A suspension the provider's switch keeps (`ProviderSuspension`) survives the deploy: it writes the switch again, read
		// under this run's lease, which the suspension takes too. An executor older than the name refuses the job instead of
		// deploying the environment back online. `null` removes it from every other environment.
		const switched = approvedAccess !== undefined && deps.provider.suspension?.covers(approvedAccess) === true
		managedEnvironment[FABRIKA_SUSPENDED] = switched && approvedRow.suspended_at !== null ? SUSPENDED_VALUE : null
		const hasDomain = appEnv.domain !== null && appEnv.domain !== ''
		const opsChannel = !dryRun && hasDomain && approvedAccess !== undefined && deps.provider.opsChannel?.(approvedAccess) === true
		// Once a provider accepts this deploy, the keys it hands are bound to its domain, and Control presents them nowhere else.
		const deployedDomain = registration.environment.domain ?? null
		const opsKeyDomain = opsChannel ? deployedDomain : null
		managedEnvironment[FABRIKA_OPS_KEY_DIGESTS] = opsKeyDomain === null
			? null
			: await reconcileOpsKey(deps, app.id, appEnv.env, runId, opsKeyDomain, invocation)
		// A release can serve the channel (`inspect`) without the barrier, whose `state` and `migrate` the phase needs.
		const barrier = opsChannel && deps.provider.dataOperations?.(approvedAccess) === true
		// Once the run succeeds, this is what the next deploy reads to know whether the running version holds the barrier.
		if (!dryRun) await invocation.write((fence) => runs.recordRunMigrationBarrier(runId, barrier, fence))
		const barrierInstalled = !operationDeploy && barrier && (await runs.deployedMigrationBarrier({ appId: app.id, env: appEnv.env }))
		// A migration that may change stored data, any `dataLoss` kind, runs only behind a backup (ADR-0050): the migration
		// phase's where the barrier is installed, else the provider's own. A dev bootstrap's database is the workspace's
		// sandbox, which nothing backs up.
		const deletingFiles = published === null || sandbox !== null
			? []
			: await unheldDataChanges(runs, startedRun, published.candidate, published.reread, (line) => runLogs.log(line))
		const named = deletingFiles.map((file) => `\`${file}\``).join(', ')
		if (deletingFiles.length > 0 && (restoreDeploy || relocationDeploy)) {
			// A restore's or a relocation's deploy runs under its lease with the object frozen or pointed away, where no backup
			// can run (ADR-0070 §9, §12); it redeploys what runs, so anything new is the application's change, not the
			// operation's. Named by the operation's record, so a deploy an approval queued again is still the operation's.
			const operation = restoreDeploy ? 'restore' : 'relocation'
			throw new Error(
				`${named} may change stored data, and the version running does not hold it: a ${operation}'s deploy brings no such migration. `
					+ `Let the ${operation} finish, then deploy the change on its own`,
			)
		}
		// Postgres through Hyperdrive (ADR-0065 §10): the cluster is its operator's, who backs it up. Control takes no backup of it,
		// through the migration phase or the provider, and the approval of the data change is the guard on a protected one.
		const operatorBackups = approvedAccess?.storage === 'postgres'
		if (deletingFiles.length > 0 && operatorBackups) {
			runLogs.log(`${named} may change stored data; the environment's Postgres is its operator's, who keeps its backups: Control takes none before it`)
		}
		if (deletingFiles.length > 0 && !operatorBackups && deps.provider.dataOperations !== undefined && !barrierInstalled) {
			// Under the run's lease, after any earlier run of the environment settled: no other deploy of it creates data now.
			const occupied = await environmentOccupied(deps, registration.environment, invocation.work.signal)
			if (occupied !== null) {
				const cause = !hasDomain
					? 'the environment has no domain. Give it one, deploy once without that migration, then deploy it'
					: !barrier
					? "the application's framework release does not hold the barrier. Raise its @fabrika/app pin to a release that does, deploy once without that migration, then deploy it"
					: 'the version running does not hold it yet, which is expected on the first deploy that installs it '
						+ '(a new environment, a pin raise or a new domain), so no restore point can be kept. '
						+ 'Deploy in two steps: 1. deploy a version without that migration, which installs the barrier; '
						+ '2. deploy the version with it, which Control migrates only behind a restore point'
				throw new Error(
					`${named} may change stored data, `
						+ `and Control backs up this environment before a migration only once the version running holds the backup barrier: ${cause}. `
						+ `Only an environment the provider confirms is empty (no Worker and no storage of it) needs no restore point: ${occupied}`,
				)
			}
			runLogs.log(
				`${named} may change stored data and runs without a restore point: no deploy of this environment succeeded before, and the provider confirms that it holds no Worker and no storage of it`,
			)
		}
		const backupBeforeMigrations = deletingFiles.length === 0 || operatorBackups || deps.provider.dataOperations !== undefined
			? null
			: { migrations: deletingFiles }
		const sandboxKey = sandbox === null || dryRun ? null : await sandboxHostKey(deps, sandbox.namespaceId)
		// Parsed once, before any provider effect: a provider writes what it is handed and checks none of it again.
		const handed = parseManagedEnvironment(managedEnvironment)
		// A provider removes a managed name it is not handed, so a name missing here would delete the variable.
		const missing = MANAGED_VARIABLE_NAMES.find((name) => !Object.hasOwn(handed, name))
		if (missing !== undefined) throw new Error(`managed environment: Control did not name ${missing}`)
		runLogs.redact([
			...Object.values(secrets),
			managedEnvironment[FABRIKA_PROXY_SECRET] ?? '',
			// The VAPID private keys (ADR-0088 §9): each pair whole, and each private scalar on its own.
			...(pushKeys ?? '').split(',').flatMap((pair) => [pair, pair.split(':')[1] ?? '']),
			...(liveKeys ?? '').split(','),
			...Object.values(workloadKeys.variables),
			membershipKey ?? '',
			platformMailKey ?? '',
			platformSourceKey ?? '',
			sandboxKey ?? '',
			tokenKeys ?? '',
			...installationMailSecrets(deps.mailTransport ?? NO_INSTALLATION_MAIL, mailEnvironment),
			// A Zerops build holds the source-map bearer, and the provider relays the build's log.
			releaseContext?.artifactUpload?.bearer ?? '',
		])
		// Every deploy writes the pointer Control records, so an ordinary deploy keeps the objects a restore moved and the files
		// bucket a relocation moved (ADR-0070 §9, §12).
		const objects = pointer.objects ?? (await recordedObjects(deps, { appId: app.id, env: appEnv.env }))
		const filesLocation = pointer.filesLocation !== undefined
			? pointer.filesLocation
			: await recordedFilesLocation(deps, { appId: app.id, env: appEnv.env })
		const objectJurisdiction = sandbox !== null
			? null
			: pointer.moved === undefined
			? await placeObjects(deps, registration.environment, dryRun, invocation)
			: pointer.moved.to
		const deployRun = async (): Promise<DeployStatus> => {
			let outcome: ProviderDeployOutcome
			try {
				if (ingestGap !== null) {
					runLogs.log(`operations ingest not injected: app has no active ingest config (${ingestGap})`)
				}
				// A relay-backed provider re-flushes its own full buffer to this key, so these lines survive only
				// in the control log there — flush first so ours can never land after a relay flush.
				await runLogs.flush()
				await invocation.boundary()
				// Before the republish or the provider puts the new endpoint table before anyone. A dev
				// bootstrap is skipped: the environment's last succeeded run may be another workspace's.
				if (!dryRun && sandbox === null) {
					await applyNarrowing(deps, startedRun, appEnv, registration.environment.access, invocation.work.signal, (lines) => runLogs.persist(lines))
					await invocation.boundary()
				}
				if (namespaceLease !== null && namespaceId !== null) {
					const queue = deps.queue
					if (queue === undefined) throw new Error('a namespace republish needs the control queue')
					// The proxy routes what the registry holds before the app it fronts changes (ADR-0022).
					await republishUnderLease({ ...deps, queue }, namespaceLease, namespaceId, {
						wait: 'active',
						log: (line) => runLogs.log(line),
						signal: invocation.work.signal,
						boundary: async () => {
							await invocation.boundary()
						},
					})
					await namespaceLease.release()
					namespaceLease = null
				}
				const deployInput: ProviderDeployInput = {
					runId,
					app: registration.app,
					environment: registration.environment,
					secrets,
					vars,
					managedEnvironment: handed,
					applicationObjects: objects,
					...(filesLocation === null ? {} : { filesLocation }),
					...(pointer.verifiesDump === undefined ? {} : { verifiesDump: true }),
					...(objectJurisdiction === null ? {} : { objectJurisdiction }),
					...(pointer.moved === undefined ? {} : { objectsMovedFrom: pointer.moved.from ?? 'none' }),
					...(backupBeforeMigrations === null ? {} : { backupBeforeMigrations }),
					// The replaced version of a relocation's deploy must stop binding the old bucket at once.
					...(reverting === null && !relocationDeploy ? {} : { rollback: true }),
					dryRun,
					...(sourceBinding === undefined ? {} : { sourceBinding }),
					...(sandbox === null || sandboxKey === null
						? {}
						: { devSandbox: { workspaceId: sandbox.workspaceId, sandboxId: sandbox.sandboxId, origin: sandbox.origin, sandboxKey } }),
					...(releaseContext?.artifactUpload === undefined ? {} : { artifactUpload: releaseContext.artifactUpload }),
					signal: invocation.work.signal,
					events: {
						log: (line) => runLogs.log(line),
						externalId: async (externalId, providerState) => {
							if (providerState !== undefined) serializeProviderJson(providerState)
							await invocation.write((fence) => runs.recordInitialRunExternalId(runId, externalId, providerState, fence))
							accepted = true
							if (opsKeyDomain !== null) await deps.opsKeys?.recordDeployed(app.id, appEnv.env, runId, opsKeyDomain, invocation)
							const acceptedRun = await invocation.boundary()
							if (deps.operations !== undefined) {
								await projectOperationsRun(deps.operations, acceptedRun, { dryRun, phase: 'provider_accepted', artifactState: 'pending' })
							}
						},
						checkpoint: async (providerState) => {
							serializeProviderJson(providerState)
							await invocation.write((fence) => runs.checkpointRunProviderState(runId, providerState, fence))
							await invocation.boundary()
						},
						boundary: async () => {
							await invocation.boundary()
						},
					},
				}
				outcome = await deps.provider.deploy(deployInput)
			} finally {
				await runLogs.flush()
			}
			await invocation.boundary()
			if (outcome.state === 'running') return 'running'
			codeUpdateDelaySeconds = outcome.codeUpdateDelaySeconds
			let state = outcome.state
			let exitCode = outcome.exitCode ?? null
			if (state === 'succeeded') {
				const access = registration.environment.access
				if (dryRun) {
					if (access !== undefined && deps.iamSchema !== undefined) {
						runLogs.log(`[dry-run] would reconcile the authz schema of \`${appEnvironmentId(app.id, appEnv.env)}\` with IAM`)
					}
				} else {
					await recordDeployedVersion(deps, invocation, approvedRow)
					const schema = await applyApprovedSchema(deps, appEnv, run, access, invocation.work.signal, (lines) => runLogs.persist(lines))
					if (schema !== null) {
						runLogs.log(`reconcile-schema failed: ${schema.reason}`)
						state = 'failed'
						exitCode = null
					}
				}
				await runLogs.flush()
				await invocation.boundary()
			}
			const finished = state
			if (finished === 'succeeded' && !dryRun && (await holdForMigration(deps, invocation))) {
				await retirePlatformKeys(deps, approvedRow, run)
				return 'running'
			}
			const untouched = outcome.state === 'failed' && outcome.untouched === true
			const superseded: SupersededRun[] = []
			await invocation.write((fence) => runs.markRunFinished(runId, finished, exitCode, fence, untouched, superseded))
			await logSupersededRuns(deps, runId, superseded)
			replacedRunning = finished === 'succeeded' && outcome.state === 'succeeded' && outcome.replacedRunning === true
			if (finished === 'succeeded' && !dryRun) await retirePlatformKeys(deps, approvedRow, run)
			await projectTerminalRun(deps, runId, dryRun, finished, outcome.artifactState)
			return finished
		}
		const guarded = barrierInstalled ? await guardedMigrations(deps, approvedRow, invocation.work.signal) : null
		if (guarded === null) {
			const status = await deployRun()
			return {
				runId,
				status,
				...(replacedRunning ? { replacedRunning: true } : {}),
				...(codeUpdateDelaySeconds === undefined ? {} : { codeUpdateDelaySeconds }),
			}
		}
		const pending = guarded.pending.length === 1 ? '1 application migration' : `${guarded.pending.length} application migrations`
		// The candidate's object records a bookmark before it migrates, so nothing is restricted (ADR-0069 §3).
		const recordsBookmark = approvedAccess !== undefined && deps.provider.migrationBookmark?.(approvedAccess) === true
		const steps = recordsBookmark ? 'deploy, migrate; on a failure, a rollback deploy' : 'read-only, backup, verify, deploy, migrate, open'
		runLogs.log(`${pending} the environment has not applied: the deploy runs as a migrate data operation (${steps})`)
		await runLogs.flush()
		let deployed = false
		const opsClock = deps.opsClock
		const migration = await startMigration(
			{
				repositories: deps.repositories,
				lock: deps.lock,
				ops: guarded.ops,
				// A backup this migration takes the place of has its job stopped.
				...(deps.provider.databaseExports === undefined ? {} : { databaseExports: deps.provider.databaseExports }),
				deploys: operationDeploys(deps),
				...(deps.leaseClock === undefined ? {} : { leaseClock: deps.leaseClock }),
				...(opsClock === undefined ? {} : { clock: () => opsClock.now(), wait: (ms: number, signal: AbortSignal) => opsClock.wait(ms, signal) }),
			},
			invocation.lease,
			{
				appId: app.id,
				env: appEnv.env,
				actor: run.actor ?? MIGRATION_ACTOR,
				runId,
				recordsBookmark,
				dataLoss: deletingFiles.length > 0,
				deploy: async () => {
					deployed = true
					let status: DeployStatus
					try {
						status = await deployRun()
					} catch (error) {
						status = await failedDeploy(error)
					}
					invocation.lease.assertHeld()
					if (status === 'running') await settleUnderLease(deps, invocation)
					return codeUpdateDelaySeconds === undefined ? {} : { codeUpdateDelaySeconds }
				},
			},
		)
		if (migration.kind !== 'driven') throw new Error(`the migration phase did not start (${migration.kind === 'refused' ? migration.reason : 'busy'})`)
		invocation.lease.assertHeld()
		const line = operationLine(migration.result, migration.operation, await recordedMaintenance(deps, { appId: app.id, env: appEnv.env }))
		if (!deployed) {
			runLogs.log(`deploy not started: ${line}`)
			await runLogs.flush()
			await invocation.write((fence) => runs.markRunFinished(runId, 'failed', null, fence))
			await projectTerminalRun(deps, runId, dryRun, 'failed')
			return { runId, status: 'failed' }
		}
		// The operation's outcome is the log's last line: the writer's queued lines go first.
		await runLogs.flush()
		await logSettlement(deps, { id: runId, log_key: startedLogKey }, line)
		const settled = await runs.getRun(runId)
		return { runId, status: settled?.status === 'succeeded' || settled?.status === 'failed' ? settled.status : 'running' }
	} catch (error) {
		return { runId, status: await failedDeploy(error) }
	} finally {
		await logWriter?.flush()
		await namespaceLease?.release()
		await invocation.release()
	}
}

/**
 * The run's migration files with a `dataLoss` statement of any kind, each one that may change stored data, that the
 * environment's last succeeded run did not deploy as they are now. Not the published snapshot: a publication precedes
 * the provider, and a run that failed after it may not have run its migrations. A succeeded snapshot this release cannot
 * read holds no file. A candidate whose `dataLoss` was not read is classified again at its commit; when that fails,
 * every file the version running does not hold counts, since a missing record never means nothing changes data.
 */
async function unheldDataChanges(
	runs: RunRepository,
	run: RunRow,
	published: PublishedCandidate,
	reread: () => Promise<readonly MigrationDataLoss[] | null>,
	log: (line: string) => void,
): Promise<readonly string[]> {
	const held = await appliedMigrations(runs, run)
	const candidate = published.snapshot
	const heldChecksums = new Map(held.map((entry) => [entry.name, entry.checksum]))
	const unheld = candidate.migrations.filter((entry) => heldChecksums.get(entry.name) !== entry.checksum).map((entry) => entry.name)
	if (unheld.length === 0) return []
	const dataLoss = published.dataLossRead ? candidate.dataLoss ?? [] : await reread()
	if (dataLoss === null) {
		log(
			'access: the stored snapshot predates the data classifier, and its commit cannot be read again: every new migration file counts as one that may change stored data',
		)
		return unheld
	}
	return [...new Set(dataLossBeyond(held, { ...candidate, dataLoss }).map((loss) => loss.file))]
}

/** How long the provider may take to say what it holds of an environment. */
const ENVIRONMENT_REMAINS_TIMEOUT_MS = 60_000

/**
 * Why the environment may hold data, or null when nothing of it exists: no deploy of it succeeded, and the provider
 * confirms it holds none. A new registration alone proves nothing: deleting an application deletes its runs here and
 * leaves its Worker and data at the provider. A provider that cannot tell, fails or does not answer in time reads as occupied.
 */
async function environmentOccupied(
	deps: Pick<RunDeps, 'provider' | 'repositories' | 'environmentRemainsTimeoutMs'>,
	environment: ProviderEnvironment,
	signal: AbortSignal,
): Promise<string | null> {
	// By its snapshot, which no dry run stores: a success from before the migration barrier recorded none.
	const deployed = await deps.repositories.runs.getLatestSucceededRunWithSnapshot({ appId: environment.appId, env: environment.env })
	if (deployed !== null) return `run ${deployed.id} already deployed it`
	if (deps.provider.environmentRemains === undefined) return 'this provider cannot confirm it'
	signal.throwIfAborted()
	const timeoutMs = deps.environmentRemainsTimeoutMs ?? ENVIRONMENT_REMAINS_TIMEOUT_MS
	const bounded = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
	// Raced, not only signalled: a provider that ignores its signal neither holds the run nor answers late.
	const late = Promise.withResolvers<never>()
	const abort = (): void => late.reject(new Error(`no answer within ${timeoutMs} ms`))
	bounded.addEventListener('abort', abort, { once: true })
	try {
		const found = await Promise.race([deps.provider.environmentRemains({ environment, signal: bounded }), late.promise])
		return found === null ? null : `it still holds ${found}`
	} catch (error) {
		signal.throwIfAborted()
		return `the provider could not tell (${failureReason(error)})`
	} finally {
		bounded.removeEventListener('abort', abort)
	}
}

/** The actor a migration records for a run created before runs recorded one. */
const MIGRATION_ACTOR = 'deploy'

/**
 * The candidate's application migrations its environment's object has not applied, when the deploy needs the migration
 * phase (ADR-0069 §3): the caller checked that the candidate installs the maintenance barrier, and the version running
 * installed it, as the last succeeded deploy recorded it. A publication proves nothing: it precedes the provider, and a
 * run that failed after it left the running version as it was. Without an installed barrier the deploy is plain, and the
 * object migrates on its cold start. `null` for a plain deploy. Throws, before any provider effect, when an installed
 * barrier's channel does not say: a deploy that may migrate never runs unguarded.
 */
async function guardedMigrations(
	deps: RunDeps,
	candidate: AppEnvRow,
	signal: AbortSignal,
): Promise<{ readonly ops: OpsTransport; readonly pending: readonly string[] } | null> {
	const target = { appId: candidate.app_id, env: candidate.env }
	const answer = await pendingMigrations(
		deps.ops,
		target,
		(await recordedObjects(deps, target)).object,
		approvedSnapshot(candidate).snapshot.migrations,
		signal,
	)
	if (answer.kind === 'unknown') {
		throw new Error(
			`Control cannot tell whether a migration is pending (${answer.reason}): the environment's object gave no answer, and a deploy that may migrate never runs unguarded`,
		)
	}
	return deps.ops === undefined || answer.pending.length === 0 ? null : { ops: deps.ops, pending: answer.pending }
}

/** How long a migration waits between settlements of a deploy its provider left running, and how often it tries. */
const MIGRATION_SETTLE_INTERVAL_MS = 15_000
const MIGRATION_SETTLE_ATTEMPTS = 40

/**
 * Settle a migration's own run under the operation's lease, so the migration request follows the deploy without waiting
 * for the cron. A run still unsettled after the attempts leaves the operation at `deploy`, for a successor to read.
 */
async function settleUnderLease(deps: RunDeps, invocation: RunInvocation): Promise<void> {
	const wait = deps.leaseClock?.wait ?? abortableWait
	for (let attempt = 0; attempt < MIGRATION_SETTLE_ATTEMPTS; attempt++) {
		if (attempt > 0) await wait(MIGRATION_SETTLE_INTERVAL_MS, invocation.lease.signal)
		let settled: RunSettlement | null
		try {
			settled = await settleUnfinishedRun(deps, invocation)
		} catch (error) {
			// Only a lost lease ends the wait; a settlement that failed is tried again.
			if (invocation.lost) throw error
			console.error(`deploy run ${invocation.runId}: settling the migration's deploy failed: ${failureReason(error)}`)
			settled = 'running'
		}
		if (settled !== 'running') return
	}
}

/** The run log's line for a migration's end: identifiers, steps and codes only. */
function operationLine(result: DriveResult, operation: DataOperationRow, recorded: OpsMode | 'unsettled'): string {
	const named = `data operation ${operation.id}`
	const after = recorded === 'open' ? 'the environment is open' : 'the environment stays restricted until an operator recovers it'
	if (result === 'succeeded') return `${named} succeeded: the migrations ran and the environment is open`
	if (result === 'failed') {
		// The reason the new version named, and the rollback deploy, are identifiers and codes too.
		const failure = operation.migration_failure === null ? '' : `, the new version's migration ${operation.migration_failure}`
		const revert = operation.revert_run_id === null ? '' : `, rollback deploy ${operation.revert_run_id}`
		return `${named} failed at ${operation.step} (${operation.error_code ?? 'unknown'}${failure}${revert}); ${after}`
	}
	return `${named} stopped at ${operation.step} without an answer from the environment's object; ${after}`
}

/** The read cap of a commit's build descriptor; the provider refuses one over its own, smaller limit. */
const SOURCE_DESCRIPTOR_READ_LIMIT = 1024 * 1024

/**
 * A deploy whose commit carries a build descriptor the registered artifact does not (ADR-0043): the artifact with the
 * commit's descriptor, validated by the provider as a registration is and resolved at that commit, which the run deploys,
 * and `store`, which the run calls once its publication passed any approval it needed. Null when this run does not
 * re-register it, and the mismatch stands.
 *
 * `store` writes under the run's lease, so a second run of the environment waits for this one, and only while the stored
 * artifact is still the one the run read, so a registration that lands in between fails the run rather than being
 * overwritten.
 */
async function reregisterSourceDescriptor(
	deps: Pick<RunDeps, 'provider' | 'commits' | 'repositories'>,
	input: {
		readonly invocation: RunInvocation
		readonly run: RunRow
		readonly app: AppRow
		readonly appEnv: AppEnvRow
		readonly registration: ProviderRegistration
		readonly sandbox: DevBootstrapSandbox | null
		readonly sourceBinding?: ProviderSourceBinding
		readonly detail: SourceDescriptorMismatchDetail
		readonly resolve: (at: { readonly registration: ProviderRegistration; readonly commitSha: string }) => Promise<ProviderSourceResolution>
		readonly log: (line: string) => void
	},
): Promise<
	{ readonly registration: ProviderRegistration; readonly resolution: ProviderSourceResolution; readonly store: () => Promise<void> } | null
> {
	const withSourceDescriptor = deps.provider.withSourceDescriptor
	// A dev sandbox shares its environment's registration with every other workspace, and a workspace branch reaches an
	// environment's registration only once it is merged into a ref outside the workspaces.
	if (withSourceDescriptor === undefined || input.sandbox !== null || isWorkspaceRef(input.run.ref)) return null
	// The person approved this run together with the manifest its request registered, not with another build.
	if (startedForRequester(input.run)) return null
	const commits = deps.commits
	if (commits === undefined) throw new Error('no commit source is configured to read the build descriptor')
	const { detail } = input
	const commitSha = immutableGitObjectId(detail.commitSha, 'descriptor commit')
	const signal = input.invocation.work.signal
	const files = await commits.open({
		repoUrl: input.app.repo_url,
		commitSha,
		wanted: (path) => path === detail.path,
		...(input.sourceBinding === undefined ? {} : { sourceBinding: input.sourceBinding }),
		signal,
	})
	const contents = await files.read(detail.path, SOURCE_DESCRIPTOR_READ_LIMIT)
	const coordinates = `${input.appEnv.app_id}/${input.appEnv.env}`
	let artifact: ProviderEnvelope | null
	try {
		artifact = await withSourceDescriptor({ environment: input.registration.environment, path: detail.path, contents })
	} catch (error) {
		signal.throwIfAborted()
		const reason = error instanceof Error ? error.message : 'refused'
		throw new Error(`${detail.path} at commit ${commitSha} cannot be registered for ${coordinates}, so nothing was built: ${reason}`)
	}
	if (artifact === null) return null
	// At the commit the descriptor was read at, whatever the requested ref names by now.
	const registration: ProviderRegistration = {
		app: providerAppAtCommit(input.registration.app, commitSha),
		environment: { ...input.registration.environment, artifact },
	}
	const resolution = await input.resolve({ registration, commitSha })
	const artifactJson = JSON.stringify(artifact)
	const store = async (): Promise<void> => {
		await input.invocation.boundary()
		const stored = await deps.repositories.registry.replaceAppEnvArtifactForRun(
			input.run.id,
			input.appEnv.provider_artifact_json,
			artifactJson,
			input.invocation.lease.fence(),
		)
		if (stored === null) {
			await input.invocation.boundary()
			throw new Error(`the registration of ${coordinates} changed while this run registered the ${detail.path} of its commit; deploy again`)
		}
		input.log(
			`registration: ${coordinates} now builds with the ${detail.path} of commit ${commitSha} (sha256 ${detail.actualSha256}, was ${detail.expectedSha256})`,
		)
	}
	return { registration, resolution, store }
}

/**
 * What an operator does when the descriptor at the deployed commit is not the one the environment's manifest was built
 * from, and the run did not re-register it (`reregisterSourceDescriptor`). Deploying again alone fails the same way, and either side can be the newer one: a manifest built from a working
 * tree that was not pushed, or a descriptor changed after the manifest was built.
 *
 * Only a provider whose source port checks a descriptor throws `SourceDescriptorMismatch`, and today that is Zerops
 * alone (`zerops.yaml`, built by `fabrika app build --env=…`); Cloudflare's `resolveSource` never does. That is why
 * Zerops' build command can be named here, in the shared lifecycle, without a provider hook for one sentence.
 *
 * The `put` command is the one to run as shown: `put` replaces the record, so a domain or a trigger ref it is not given
 * is cleared (`putAppEnvUseCase`), and the line carries the stored ones. What an omitted flag keeps (public origin,
 * cross origins, namespace, kind) it leaves out. `fabrika.manifest.json` is `app build`'s default output.
 */
function descriptorMismatchRemedy(providerId: string, appEnv: AppEnvRow, detail: SourceDescriptorMismatchDetail): string {
	const env = appEnv.env
	const put = [
		`fabrika control apps environments put --provider=${providerId} --app=${appEnv.app_id} --env=${env} --manifest=fabrika.manifest.json`,
		...(appEnv.domain === null || appEnv.domain === '' ? [] : [`--domain=${shellWord(appEnv.domain)}`]),
		...(appEnv.trigger_ref === null ? [] : [`--trigger-ref=${shellWord(appEnv.trigger_ref)}`]),
	].join(' ')
	// On a protected environment a key's put that changes the manifest waits for a person (D8, ADR-0083 §1).
	const waits = appEnv.protected === 1
		? `. Environment \`${env}\` is protected, so with a key that put waits for a person: it prints the approval request's link and exits 75; `
			+ 'deploy again once a person has approved it in the console'
		: ''
	return `the manifest registered for ${appEnv.app_id}/${env} expects that sha256. `
		+ `If the manifest was built from a ${detail.path} change that is not pushed yet, commit and push the change (or deploy the ref that has it) and deploy again. `
		+ `If ${detail.path} changed after the manifest was built, rebuild the manifest from a checkout of commit ${detail.commitSha} `
		+ `(\`fabrika app build --env=${env}\`), send it with \`${put}\`, and deploy again${waits}`
}

/** A value as one shell word: as it is when it needs no quoting, else single-quoted (a trigger ref may be a glob). */
function shellWord(value: string): string {
	return /^[A-Za-z0-9_./:@%+,=-]+$/.test(value) ? value : `'${value.replaceAll(`'`, `'\\''`)}'`
}

/** A failed run's cause as one credential-free line: never the error object, which can carry a clone URL with a token. */
function failureReason(error: unknown): string {
	const message = error instanceof Error ? error.message : ''
	return redactNamespaceErrorText(message, { cap: false }) || 'unknown error'
}

/** Why a succeeded run's schema did not reach IAM: `unavailable` is retried by the next settlement, `refused` fails the run. */
interface SchemaFailure {
	readonly kind: 'unavailable' | 'refused'
	readonly reason: string
}

/**
 * Write a succeeded run's approved IAM schema and its environment's return origins, before Control marks the run
 * terminal (ADR-0011, ADR-0050). Null when IAM took them, or when there is nothing to write: no approved access, or an
 * installation that names no IAM issuer. `log` gets a line for each stored grant the schema took an action from.
 *
 * A bookmark migration's run may still return the environment to the version before it, whose schema may let a grant name
 * the action. So until the migration succeeded IAM keeps the grants, which give nothing meanwhile, and `takeDirectHolds`
 * takes them once it did (ADR-0103).
 */
async function applyApprovedSchema(
	deps: Pick<RunDeps, 'repositories' | 'iamSchema'>,
	appEnv: Pick<AppEnvRow, 'app_id' | 'env'>,
	run: Pick<RunRow, 'id'>,
	access: ProviderApprovedAccess | undefined,
	signal: AbortSignal,
	log: (lines: readonly string[]) => void | Promise<void>,
): Promise<SchemaFailure | null> {
	if (access === undefined || deps.iamSchema === undefined) return null
	const returnOrigins = await projectedReturnOrigins(deps.repositories, appEnv.app_id, appEnv.env)
	const migration = holdsRelationActions(access.schema) ? await deps.repositories.dataOperations.bookmarkMigrationOfRun(run.id) : null
	const keepDirectHolds = migration !== null && migration.state !== 'succeeded'
	try {
		await writeIamSchema(deps.iamSchema, {
			app: appEnvironmentId(appEnv.app_id, appEnv.env),
			schema: access.schema,
			...(returnOrigins === undefined ? {} : { returnOrigins }),
			...(keepDirectHolds ? { keepDirectHolds } : {}),
			signal,
		}, log)
	} catch (error) {
		signal.throwIfAborted()
		return { kind: isIamUnavailable(error) ? 'unavailable' : 'refused', reason: failureReason(error) }
	}
	// Informational: a dev workspace compares its own digest with it. IAM already holds the schema, so a lost write fails nothing.
	try {
		await deps.repositories.registry.recordAppEnvIamDigest(appEnv.app_id, appEnv.env, access.contractDigest)
	} catch {
		console.error(`recording the IAM digest of ${appEnv.app_id}/${appEnv.env} failed; the next schema write records it`)
	}
	return null
}

/**
 * Take the direct holds `applyApprovedSchema` kept for a bookmark migration's run, now that the migration succeeded: the
 * same schema again, from the run's own snapshot. A failure ends nothing, because the holds give nothing while the schema
 * holds the action this way; the next deploy takes them, and `applyNarrowing` before one that no longer holds it so.
 */
async function takeDirectHolds(
	deps: Pick<RunDeps, 'repositories' | 'iamSchema'>,
	run: RunRow,
	signal: AbortSignal,
	log: (lines: readonly string[]) => Promise<void>,
): Promise<void> {
	if (deps.iamSchema === undefined || run.snapshot_json === null) return
	try {
		const schema = approvedAccess(parseSnapshot(await deps.repositories.runs.document(run.snapshot_json)))?.schema
		if (schema === undefined || !holdsRelationActions(schema)) return
		await writeIamSchema(deps.iamSchema, { app: appEnvironmentId(run.app_id, run.env), schema, signal }, log)
	} catch (error) {
		signal.throwIfAborted()
		await log([
			`access: IAM did not take the grants that name a relation-only action, which give nothing; the next deploy takes them: ${failureReason(error)}`,
		])
	}
}

/**
 * Write to IAM what the run's approved schema removes from the running version's, and nothing it adds, before anything
 * publishes the new version. A failure, an unavailable IAM included, throws, so the run fails while the
 * old version serves. The running version's schema is compiled from the snapshot of the environment's last succeeded run,
 * the one IAM was last given; without one, or when it cannot be read, nothing is narrowed ahead.
 *
 * Before any version may have served, IAM may hold the schema a setup request gave roles from (`writeFirstSchema`), or what
 * a later attempt wrote over it. This version's is then written whole, whatever the recorded digest says: nothing runs that
 * a removal or an addition could reach early.
 */
async function applyNarrowing(
	deps: Pick<RunDeps, 'repositories' | 'iamSchema'>,
	run: RunRow,
	appEnv: AppEnvRow,
	access: ProviderApprovedAccess | undefined,
	signal: AbortSignal,
	log: (lines: readonly string[]) => Promise<void>,
): Promise<void> {
	if (access === undefined || deps.iamSchema === undefined) return
	const running = await runningSnapshot(deps.repositories.runs, run)
	const before = running === null ? undefined : approvedAccess(running)?.schema
	const { iamSchema } = deps
	// An IAM too old for a mark of the new version refuses this write, not the one after the publish.
	const needsConsent = (access.schema.consentActions ?? []).length > 0
	const write = async (schema: AppSchema, what: string): Promise<void> => {
		try {
			// The keys of the version to come are issued already, and what is written here may not need them.
			const input = { app: appEnvironmentId(run.app_id, run.env), schema, beforePublish: true, signal }
			await writeIamSchema(iamSchema, needsConsent ? { ...input, needsConsent } : input, log)
		} catch (error) {
			signal.throwIfAborted()
			throw new Error(`IAM did not take ${what}, so the version is not published: ${failureReason(error)}`)
		}
	}
	if (before === undefined) {
		if (running !== null || appEnv.iam_digest === null) return
		if (await deps.repositories.runs.mayHaveServed(appEnv)) {
			await log(['access: an earlier deploy may serve with roles Control holds no record of, so IAM takes the roles of this version once it is live'])
			return
		}
		await write(access.schema, 'the roles of the first version')
		await log(['access: IAM took the roles of this version before it is published, since a setup request wrote roles ahead of a first deploy'])
		return
	}
	// A grant `takeDirectHolds` could not take would count again under a schema that no longer holds its action so.
	const stillHeld = new Set(relationOnlyActions(access.schema))
	const releases = relationOnlyActions(before).some((action) => !stillHeld.has(action))
	if (releases) {
		await write(before, 'the grants that name an action the running version holds through a relation only')
	}
	const narrowing = narrowingOf(before, access.schema)
	if (narrowing.kind !== 'narrowing' && !releases && needsConsent && (before.consentActions ?? []).length === 0) {
		await write(before, 'a schema with actions that an agent holds only by name')
	}
	if (narrowing.kind === 'none') return
	if (narrowing.kind === 'inexpressible') {
		await log(['access: the narrowing does not form a schema on its own; IAM takes it with the whole schema once the version is live'])
		return
	}
	await write(narrowing.schema, 'the narrowing of the authz schema')
	await log(['access: IAM took the narrowing of the authz schema before the version is published'])
}

/** The environment's approved access as the provider reads it, read again after this run's publication. */
async function reconcileWorkloadKeys(
	credentials: WorkloadCredentialsPort | undefined,
	appId: string,
	env: string,
	contract: ContractArtifact | null,
	options: WorkloadKeyReconcileOptions,
): Promise<HandedWorkloadKeys> {
	if (credentials !== undefined) {
		return credentials.reconcile(appId, env, contract, options)
	}
	if (declaredWorkloads(contract).size > 0 || declaredConnectors(contract).size > 0) {
		throw new Error(
			'the contract declares jobs, webhooks, public procedures or imports, and this installation cannot issue their keys (it needs FABRIKA_CONTROL_VAULT_KEY, FABRIKA_IAM_ISSUER and FABRIKA_IAM_PROVISIONING_KEY)',
		)
	}
	return NO_WORKLOAD_KEYS
}

const NO_WORKLOAD_KEYS: HandedWorkloadKeys = { variables: {}, expiresAt: null, slots: [] }

/** The environment's Web Push keys (ADR-0088 §9); `null` for a contract that does not notify. */
async function reconcilePushKeys(
	keys: PushKeysPort | undefined,
	appId: string,
	env: string,
	contract: ContractArtifact | null,
): Promise<string | null> {
	if (keys !== undefined) {
		return keys.reconcile(appId, env, contract)
	}
	if (declaresNotifications(contract)) {
		throw new Error('the contract declares notifications, and this installation cannot keep their keys (it needs FABRIKA_CONTROL_VAULT_KEY)')
	}
	return null
}

/** The keys of the environment's live connections (ADR-0105); `null` for a contract without them. */
async function reconcileLiveKeys(
	keys: LiveKeysPort | undefined,
	appId: string,
	env: string,
	contract: ContractArtifact | null,
): Promise<string | null> {
	if (keys !== undefined) {
		return keys.reconcile(appId, env, contract)
	}
	if (declaresRealtime(contract)) {
		throw new Error('the contract declares realtime, and this installation cannot keep its keys (it needs FABRIKA_CONTROL_VAULT_KEY)')
	}
	return null
}

/** The signing and verifying keys of the contract's token purposes; `null` for a contract that declares none. */
async function reconcileTokenKeys(
	keys: TokenKeysPort | undefined,
	appId: string,
	env: string,
	contract: ContractArtifact | null,
): Promise<string | null> {
	if (keys !== undefined) {
		return keys.reconcile(appId, env, contract)
	}
	if (longestTokenLifetime(contract) !== null) {
		throw new Error('the contract declares token purposes, and this installation cannot keep their keys (it needs FABRIKA_CONTROL_VAULT_KEY)')
	}
	return null
}

/** IAM's membership transport for an application without an IAM binding: its URL (IAM's public origin) and its key. */
const MEMBERSHIP_URL_VARIABLE = 'FABRIKA_IAM_RPC_URL'
const MEMBERSHIP_KEY_VARIABLE = 'FABRIKA_IAM_RPC_KEY'

async function reconcileMembershipKey(
	deps: Pick<RunDeps, 'membershipTransport'>,
	appId: string,
	env: string,
	needed: boolean,
	options: MembershipKeyReconcileOptions,
): Promise<HandedMembershipKey | null> {
	if (deps.membershipTransport !== undefined) {
		return deps.membershipTransport.reconcile(appId, env, needed, options)
	}
	if (needed) {
		throw new Error(
			'the contract manages members, creates scopes or issues share links, and this installation cannot issue the membership transport key (it needs FABRIKA_CONTROL_VAULT_KEY, FABRIKA_IAM_ISSUER and FABRIKA_IAM_PROVISIONING_KEY)',
		)
	}
	return null
}

async function issuePlatformMailKey(deps: Pick<RunDeps, 'platformTransport'>, appId: string, env: string): Promise<string> {
	if (deps.platformTransport === undefined) {
		throw new Error(
			"the contract's jobs send mail through the installation's relay, and this installation cannot issue the platform transport key (it needs FABRIKA_CONTROL_VAULT_KEY)",
		)
	}
	return deps.platformTransport.issue(appId, env, 'mail')
}

/**
 * The `source` key of a workspace's `dev` sandbox, after the refusal of a framework release without the launcher. The key
 * reads only that workspace's files. A dry run issues none.
 */
async function devSourceKey(
	deps: Pick<RunDeps, 'platformTransport'>,
	appEnv: AppEnvRow,
	dryRun: boolean,
	workspaceId: string,
): Promise<string | null> {
	const refusal = devLauncherRefusal(approvedSnapshot(appEnv).snapshot.framework)
	if (refusal !== null) throw new Error(refusal)
	if (dryRun) return null
	if (deps.platformTransport === undefined) {
		throw new Error('a dev environment needs the platform transport key, and this installation cannot issue it (it needs FABRIKA_CONTROL_VAULT_KEY)')
	}
	return deps.platformTransport.issue(appEnv.app_id, appEnv.env, 'source', { workspaceId })
}

/** The environment as its namespace routes it once this run publishes `access`; a dev bootstrap adds its workspace's sandbox. */
async function publishedRouting(
	repositories: ControlRepositories,
	row: AppEnvRow,
	access: ProviderApprovedAccess,
	sandbox: DevBootstrapSandbox | null,
): Promise<ProviderNamespaceMemberRouting> {
	const artifact = parseProviderEnvelope(row.provider_artifact_json, `artifact for ${row.app_id}/${row.env}`)
	const routing = await namespaceMemberRouting(repositories, row, artifact)
	if (row.kind !== 'dev') return { ...routing, access }
	if (sandbox === null || row.domain === null) return routing
	const others = (routing.devSandboxes ?? []).filter((routed) => routed.workspaceId !== sandbox.workspaceId)
	return { ...routing, devSandboxes: [...others, { workspaceId: sandbox.workspaceId, host: devSandboxHost(row.domain, sandbox.workspaceId) }] }
}

/** The workspace sandbox a dev bootstrap deploys into, and the snapshot its workspace last published. */
interface DevBootstrapSandbox {
	readonly row: DevSandboxRow
	readonly workspaceId: string
	readonly sandboxId: string
	readonly namespaceId: string
	readonly origin: string
	readonly vault: Vault
	readonly baseline: { readonly runId: string; readonly snapshot: AccessSnapshot } | null
}

/**
 * The sandbox of a dev bootstrap: a run whose lane is a workspace of a `dev` environment. Null for every other run.
 * Throws one line, before any effect, for a dev run the provider cannot serve: one without a workspace, a dry run, or a
 * workspace without a ready sandbox (`bind_dev` creates it first).
 */
async function devBootstrapSandbox(
	deps: Pick<RunDeps, 'repositories' | 'provider' | 'vault'>,
	appEnv: AppEnvRow,
	run: RunRow,
	dryRun: boolean,
): Promise<DevBootstrapSandbox | null> {
	if (appEnv.kind !== 'dev') return null
	if (run.lane === null) throw new Error(DEV_RUN_NEEDS_WORKSPACE)
	if (dryRun) throw new Error(`a dev bootstrap has no dry run: workspace ${run.lane} is built in its sandbox only`)
	const vault = await requireVault(deps)
	const row = await deps.repositories.devSandboxes.get(run.lane)
	if (row === null || row.app_id !== appEnv.app_id || row.env !== appEnv.env) {
		throw new Error(`workspace ${run.lane} has no sandbox in ${appEnv.app_id}/${appEnv.env}; bind it with bind_dev first`)
	}
	if (row.state !== 'ready' || row.sandbox_id === null) throw new Error(`the sandbox of workspace ${run.lane} is not ready (${row.state})`)
	if (appEnv.namespace_id === null) throw new Error(`dev environment ${appEnv.app_id}/${appEnv.env} has no deployment namespace`)
	const publication = await workspacePublication(deps.repositories, row)
	return {
		row,
		workspaceId: row.workspace_id,
		sandboxId: row.sandbox_id,
		namespaceId: appEnv.namespace_id,
		origin: devSandboxOrigin(appEnv, row.workspace_id),
		vault,
		baseline: publication === null ? null : { runId: publication.runId, snapshot: publication.snapshot },
	}
}

/**
 * Whether the environment's approved version sends its jobs' mail through Control's relay: behind a namespace proxy,
 * and, on a provider without deployment namespaces (Cloudflare), whenever this Control runs the relay: there every
 * environment reaches Control's public origin.
 */
function relaysMail(deps: Pick<RunDeps, 'provider' | 'mailRelay'>, appEnv: AppEnvRow): boolean {
	const namespaceProxy = appEnv.namespace_id !== null && deps.provider.namespaces?.republish !== undefined
	const publicRelay = deps.provider.namespaces === undefined && deps.mailRelay === true
	const { snapshot } = approvedSnapshot(appEnv)
	return (namespaceProxy || publicRelay) && relaysInstallationMail(snapshot.contract, snapshot.framework)
}

/**
 * The provider deployed the run's version, though a later step may still fail the run: record it (`deployed_at`), make
 * it the version the environment runs outside a `dev` environment, and drop the workload key records it does not name,
 * and the membership key record when it needs none. `publication` is the run's own. A dry run (no migration barrier
 * recorded) records nothing. A workspace's bootstrap and a run an older Control started (no slots recorded) drop no
 * workload key record: the environment's other sandboxes, or a version Control cannot name, may hold them.
 */
async function recordDeployedVersion(
	deps: Pick<RunDeps, 'repositories' | 'workloadCredentials' | 'membershipTransport' | 'provider'>,
	invocation: RunInvocation,
	publication: AppEnvRow,
): Promise<void> {
	const run = await deps.repositories.runs.getRun(invocation.runId)
	if (run === null || run.migration_barrier === null) return
	await invocation.write((fence) => deps.repositories.runs.recordProviderSucceeded(run.id, fence, run.lane === null && publication.kind !== 'dev'))
	if (run.lane === null) await retireMembershipKey(deps, invocation, publication, run.id)
	const slots = parseHandedWorkloadVariables(run.handed_workload_variables)
	if (run.lane !== null || slots === null || deps.workloadCredentials === undefined) return
	try {
		await deps.workloadCredentials.retire(run.app_id, run.env, slots, () => invocation.lease.fence())
	} catch (error) {
		// The message only: an error object may carry a request, and so a key.
		console.error(
			`deploy run ${run.id}: dropping the workload key records its version no longer names failed; the next succeeded deploy retries: `
				+ (error instanceof Error ? error.message : 'unknown error'),
		)
	}
}

/** Drop the membership key record of an environment whose deployed version needs no key; a failure is left to the next. */
async function retireMembershipKey(
	deps: Pick<RunDeps, 'membershipTransport' | 'provider'>,
	invocation: RunInvocation,
	publication: AppEnvRow,
	runId: string,
): Promise<void> {
	const namespaceProxy = publication.namespace_id !== null && deps.provider.namespaces?.republish !== undefined
	if (
		deps.membershipTransport === undefined || (namespaceProxy && needsMembershipTransport(approvedProviderAccess(publication).access?.contract ?? null))
	) {
		return
	}
	try {
		await deps.membershipTransport.retire(publication.app_id, publication.env, () => invocation.lease.fence())
	} catch (error) {
		console.error(
			`deploy run ${runId}: dropping the membership key record its version no longer needs failed; the next succeeded deploy retries: `
				+ (error instanceof Error ? error.message : 'unknown error'),
		)
	}
}

/**
 * Revoke the relay keys of an environment whose version now runs without the relay. Only a succeeded run does: until
 * its version runs, the previous one sends with its key. `appEnv` is the run's own publication, which no other run can
 * replace before this one settles. A failure leaves the keys to their expiry or the next succeeded run.
 */
async function retirePlatformKeys(
	deps: Pick<RunDeps, 'platformTransport' | 'provider' | 'mailRelay'>,
	appEnv: AppEnvRow,
	run: Pick<RunRow, 'id' | 'lane'>,
): Promise<void> {
	// A workspace's bootstrap runs one sandbox: the others may still send with the environment's key.
	if (deps.platformTransport === undefined || run.lane !== null || relaysMail(deps, appEnv)) return
	try {
		await deps.platformTransport.revoke(appEnv.app_id, appEnv.env, 'mail')
	} catch {
		console.error(`deploy run ${run.id}: revoking the relay keys its version no longer needs failed; the next succeeded run retries`)
	}
}

function membershipTransportOrigin(iamIssuer: string | undefined): string {
	const origin = iamIssuer?.trim() ?? ''
	if (origin === '') {
		throw new Error("the membership transport needs the installation's IAM issuer, and this installation names none")
	}
	return origin
}

async function currentAppEnv(repositories: ControlRepositories, appEnv: AppEnvRow): Promise<AppEnvRow> {
	const row = await repositories.registry.getAppEnv(appEnv.app_id, appEnv.env)
	if (row === null) throw new Error(`app environment ${appEnv.app_id}/${appEnv.env} disappeared during the deploy`)
	return row
}

/**
 * `environment` with what the deploy publishes read again from `row`: the approved access, and whether the tools are
 * served, which an administrator may have turned off while the run resolved its commit or waited for its approval.
 */
function withPublishedSettings(environment: ProviderEnvironment, row: AppEnvRow): ProviderEnvironment {
	const { access: _access, mcp: _mcp, ...rest } = environment
	return { ...rest, ...approvedProviderAccess(row), ...mcpField(row) }
}

async function settleCancelledInvocation(
	deps: Pick<RunDeps, 'repositories' | 'provider' | 'platformTransport' | 'iamSchema' | 'runLogs'>,
	invocation: RunInvocation,
): Promise<{ runId: string; status: DeployStatus }> {
	const settled = await settleRunCancellation(deps, invocation).catch(() => null)
	return { runId: invocation.runId, status: settled === null ? 'running' : 'skipped' }
}

/**
 * Move the run to `running`. A run of the same environment left `running` by a dead holder is settled
 * first under this same lease, so the next deploy does not wait for the cron (ADR-0044).
 */
async function startRun(deps: RunDeps, invocation: RunInvocation, run: RunRow): Promise<boolean> {
	const runs = deps.repositories.runs
	if (await runs.markRunStarted(run.id, logsKey(run.id), invocation.lease.fence())) return true
	const blocking = (await runs.listInFlightRuns(deps.provider.id)).find((other) =>
		other.app_id === run.app_id && other.env === run.env && other.status === 'running' && other.id !== run.id
	)
	if (blocking === undefined) return false
	const settled = await settleUnfinishedRun(deps, invocation.forRun(blocking.id)).catch(() => null)
	if (settled !== 'succeeded' && settled !== 'failed') return false
	return runs.markRunStarted(run.id, logsKey(run.id), invocation.lease.fence())
}

/**
 * Fail a pending run whose start was refused because a newer run of its environment succeeded, possibly one that
 * `startRun` itself just settled. Queue order is not run order (a deferred run is enqueued again), and a rollback is a
 * new run (ADR-0050 §6). False when no newer run succeeded.
 */
async function supersedeRun(deps: RunDeps, invocation: RunInvocation, run: RunRow): Promise<boolean> {
	const runs = deps.repositories.runs
	const superseding = await runs.getSupersedingRun(run.id)
	if (superseding === null) return false
	await invocation.write((fence) => runs.markRunSuperseded(run.id, superseding.id, fence))
	await logSettlement(deps, { id: run.id, log_key: run.log_key ?? logsKey(run.id) }, `superseded by run ${superseding.id}`)
	return true
}

/** The settlement line of each parked run that the approval or success of `runId` superseded in its own write. */
export async function logSupersededRuns(deps: Pick<RunDeps, 'runLogs'>, runId: string, superseded: readonly SupersededRun[]): Promise<void> {
	for (const older of superseded) {
		await logSettlement(deps, { id: older.id, log_key: older.log_key ?? logsKey(older.id) }, `superseded by run ${runId}`)
	}
}

export type RunSettleDeps =
	& Pick<
		RunDeps,
		'repositories' | 'provider' | 'operations' | 'runLogs' | 'platformTransport' | 'iamSchema' | 'workloadCredentials' | 'membershipTransport'
	>
	& {
		projectTerminal?: typeof projectTerminalRun
	}

/** The reason a run settled by a new owner ends with: its holder stopped before any provider accepted the work. */
export const RUN_INTERRUPTED_REASON =
	"deploy interrupted: Control restarted (or lost the run's lease) while the run was in progress, before the provider accepted it; run the deploy again"

/**
 * `untracked`: the provider cannot observe accepted work, so only a cancellation can settle it. `held`: the provider
 * deployed a bookmark migration's run, which ends with its operation.
 */
export type RunSettlement = 'succeeded' | 'failed' | 'running' | 'waiting' | 'untracked' | 'held'

async function projectSettled(
	deps: RunSettleDeps,
	runId: string,
	state: 'failed' | 'succeeded',
	outcome: Pick<ProviderReconcileOutcome, 'artifactState' | 'dryRun'> = {},
): Promise<void> {
	try {
		await (deps.projectTerminal ?? projectTerminalRun)(deps, runId, outcome.dryRun === true, state, outcome.artifactState)
	} catch {
		console.error(`provider reconcile terminal projection failed for run ${runId}`)
	}
}

/** Appends in flight per run, so two writers of one process never read the same object and drop each other's lines. */
const appending = new Map<string, Promise<void>>()

/**
 * Append lines to Control's log of a run, keeping every line an earlier invocation or settlement wrote there. Only the
 * run's lease holder writes it, so appends serialized within the process are all the ordering it needs.
 */
function appendRunLog(logs: Pick<BlobStore, 'get' | 'put'>, runId: string, lines: readonly RunLogLine[]): Promise<void> {
	const key = controlLogKey(runId)
	const append = async (): Promise<void> => {
		const existing = await logs.get(key)
		const before = existing === null ? '' : await existing.text()
		const separator = before === '' || before.endsWith('\n') ? '' : '\n'
		await logs.put(key, `${before}${separator}${lines.map((line) => JSON.stringify(line)).join('\n')}\n`)
	}
	const written = (appending.get(key) ?? Promise.resolve()).then(append)
	const settled = written.catch(() => {})
	appending.set(key, settled)
	void settled.then(() => {
		if (appending.get(key) === settled) appending.delete(key)
	})
	return written
}

/**
 * Settle one unfinished run under its environment's lease without replaying any step: settle its
 * cancellation, fail it when no provider accepted it, or reconcile the accepted work. `null` when the
 * run is no longer active.
 */
export async function settleUnfinishedRun(deps: RunSettleDeps, invocation: RunInvocation): Promise<RunSettlement | null> {
	let cancelling = false
	const settleCancellation = async (): Promise<RunSettlement> => {
		cancelling = true
		const settled = await settleRunCancellation(deps, invocation)
		if (settled === null) return 'running'
		await projectSettled(deps, invocation.runId, settled)
		return settled
	}
	try {
		const run = await invocation.read()
		if (run === null || (run.status !== 'pending' && run.status !== 'running')) return null
		// A bookmark migration's run ends with its operation. Only a run its provider is known to have deployed is settled
		// from the operation alone; any other first settles its provider's work, which may still activate.
		const migration = await deps.repositories.dataOperations.bookmarkMigrationOfRun(run.id)
		if (migration?.deployed === 1) {
			if (migration.state === 'running') return 'held'
			const status = migration.state === 'succeeded' ? 'succeeded' : 'failed'
			// The version stays whatever a cancellation asks, so its grants go under the lease alone, as after a cancelled run.
			if (status === 'succeeded') await takeDirectHolds(deps, run, invocation.lease.signal, (lines) => logSettlement(deps, run, lines))
			const superseded: SupersededRun[] = []
			await invocation.write((fence) =>
				run.cancel_requested_at === null
					? deps.repositories.runs.markRunFinished(run.id, status, null, fence, false, superseded)
					: deps.repositories.runs.markRunCancellationFinished(run.id, status, fence, superseded)
			)
			await logSupersededRuns(deps, run.id, superseded)
			await projectSettled(deps, run.id, status)
			return status
		}
		if (invocation.cancelled) return await settleCancellation()
		if (run.external_run_id === null) {
			if (run.status === 'pending') return 'waiting'
			await logSettlement(deps, run, RUN_INTERRUPTED_REASON)
			await invocation.write((fence) => deps.repositories.runs.markRunFinished(run.id, 'failed', null, fence))
			await projectSettled(deps, run.id, 'failed')
			return 'failed'
		}
		const reconcile = deps.provider.reconcile
		if (reconcile === undefined) return 'untracked'
		const appEnv = await deps.repositories.registry.getAppEnv(run.app_id, run.env)
		if (appEnv === null || appEnv.provider !== deps.provider.id) throw new Error('provider environment disappeared or changed owner')
		const environment = await providerEnvironment(deps.repositories, appEnv)
		const reverting = await deps.repositories.dataOperations.revertedBy(run.app_id, run.env, run.id)
		const relocating = await deps.repositories.relocations.namesRun(run.app_id, run.env, run.id)
		await invocation.boundary()
		const outcome = await reconcile({
			runId: run.id,
			externalId: run.external_run_id,
			environment,
			signal: invocation.work.signal,
			...(reverting === null && !relocating ? {} : { rollback: true }),
			...(run.provider_state_json === null ? {} : { providerState: parseProviderJson(run.provider_state_json, 'provider state') }),
			startedAtMs: (run.started_at ?? run.created_at) * 1000,
			log: (line) => logSettlement(deps, run, line),
		})
		await invocation.boundary()
		if (outcome.state === 'running') return 'running'
		let state = outcome.state
		let exitCode = outcome.exitCode ?? null
		if (state === 'succeeded' && outcome.dryRun !== true) {
			await recordDeployedVersion(deps, invocation, appEnv)
			const schema = await applyApprovedSchema(
				deps,
				appEnv,
				run,
				environment.access,
				invocation.work.signal,
				(lines) => logSettlement(deps, run, lines),
			)
			if (schema !== null) {
				await logSettlement(deps, run, `reconcile-schema failed: ${schema.reason}`)
				if (schema.kind === 'unavailable') return 'running'
				state = 'failed'
				exitCode = null
			}
			await invocation.boundary()
		}
		if (state === 'succeeded' && outcome.dryRun !== true && (await holdForMigration(deps, invocation))) {
			await retirePlatformKeys(deps, appEnv, run)
			return 'held'
		}
		// A migration that ended while its provider still deployed did not succeed: the run fails with it.
		const finished = state === 'succeeded' && migration !== null && migration.state !== 'running' ? 'failed' : state
		const untouched = outcome.state === 'failed' && outcome.untouched === true
		const superseded: SupersededRun[] = []
		await invocation.write((fence) => deps.repositories.runs.markRunFinished(run.id, finished, exitCode, fence, untouched, superseded))
		await logSupersededRuns(deps, run.id, superseded)
		if (finished === 'succeeded' && outcome.dryRun !== true) await retirePlatformKeys(deps, appEnv, run)
		await projectSettled(deps, run.id, finished, outcome)
		return finished
	} catch (error) {
		// A cancellation read at a boundary is settled now; a settlement that itself failed waits for the next pass.
		if (!invocation.lost && invocation.cancelled && !cancelling) return await settleCancellation()
		throw error
	}
}

/**
 * Lines of a settlement, to the console and, when the run has a log, appended to it in one write. One that fails is made
 * again, since no later line carries these; a second failure is not the run's outcome.
 */
export async function logSettlement(
	deps: Pick<RunDeps, 'runLogs'>,
	run: Pick<RunRow, 'id' | 'log_key'>,
	text: string | readonly string[],
): Promise<void> {
	const lines = typeof text === 'string' ? [text] : text
	for (const line of lines) console.info(`deploy run ${run.id}: ${line}`)
	if (deps.runLogs === undefined || run.log_key === null) return
	const ts = Date.now()
	const { runLogs } = deps
	const append = () => appendRunLog(runLogs, run.id, lines.map((line) => ({ ts, stream: 'meta', text: line })))
	await append().catch(append).catch(() => console.error(`deploy run ${run.id}: failed to persist log output`))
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

/**
 * Cancel provider-owned work and finish the run. Resolves to the run's terminal status, or null while the
 * provider has not settled. A run whose external work activated before the cancel took effect succeeds:
 * cancellation never implies rollback (ADR-0044).
 */
export async function settleRunCancellation(
	deps: Pick<RunDeps, 'repositories' | 'provider' | 'platformTransport' | 'iamSchema' | 'runLogs' | 'workloadCredentials'>,
	invocation: RunInvocation,
): Promise<'succeeded' | 'failed' | null> {
	const cancelling = await invocation.read()
	if (cancelling === null || cancelling.cancel_requested_at === null || !['pending', 'running', 'awaiting_approval'].includes(cancelling.status)) {
		return null
	}
	let outcome: 'succeeded' | 'failed' = 'failed'
	let activated: AppEnvRow | null = null
	if (cancelling.external_run_id !== null) {
		if (deps.provider.cancel === undefined) return null
		const appEnv = await deps.repositories.registry.getAppEnv(cancelling.app_id, cancelling.env)
		if (appEnv === null) throw new Error(`provider environment ${cancelling.app_id}/${cancelling.env} disappeared during cancellation`)
		if (appEnv.provider !== deps.provider.id) {
			throw new Error(`provider environment ${cancelling.app_id}/${cancelling.env} changed owner during cancellation`)
		}
		const environment = await providerEnvironment(deps.repositories, appEnv)
		// Only the lease holder may cancel external work, and only while it still holds the lease.
		invocation.lease.assertHeld()
		const result = await deps.provider.cancel({
			signal: invocation.lease.signal,
			runId: cancelling.id,
			externalId: cancelling.external_run_id,
			environment,
			startedAtMs: (cancelling.started_at ?? cancelling.created_at) * 1000,
			...(cancelling.provider_state_json === null
				? {}
				: { providerState: parseProviderJson(cancelling.provider_state_json, `provider state for run ${cancelling.id}`) }),
		})
		if (result.state === 'pending') return null
		outcome = result.outcome ?? 'failed'
		// Cancellation never implies rollback: a version that went live gets its schema like any succeeded run.
		if (outcome === 'succeeded') {
			await recordDeployedVersion(deps, invocation, appEnv)
			const schema = await applyApprovedSchema(
				deps,
				appEnv,
				cancelling,
				environment.access,
				invocation.lease.signal,
				(lines) => logSettlement(deps, cancelling, lines),
			)
			if (schema !== null) {
				await logSettlement(deps, cancelling, `reconcile-schema failed: ${schema.reason}`)
				if (schema.kind === 'unavailable') return null
				outcome = 'failed'
			} else {
				activated = appEnv
			}
		}
	}
	const superseded: SupersededRun[] = []
	await invocation.write((fence) => deps.repositories.runs.markRunCancellationFinished(cancelling.id, outcome, fence, superseded))
	await logSupersededRuns(deps, cancelling.id, superseded)
	if (activated !== null) await retirePlatformKeys(deps, activated, cancelling)
	return outcome
}

export async function cancelDeploy(
	deps: Pick<RunDeps, 'repositories' | 'provider' | 'lock' | 'leaseClock' | 'platformTransport' | 'iamSchema' | 'runLogs' | 'workloadCredentials'>,
	run: RunRow,
): Promise<void> {
	const cancelling = await deps.repositories.runs.requestRunCancellation(run.id)
	if (cancelling === null) return
	// A live holder settles the request at its next step boundary.
	const invocation = await RunInvocation.acquire(deps, cancelling)
	if (invocation === null) return
	try {
		await settleRunCancellation(deps, invocation)
	} finally {
		await invocation.release()
	}
}
