// Runtime assembly for a LONG-RUNNING BUN PROCESS — the other half of what `wrangler` does for the
// Worker: fill the `Env` ports, and hand back the queue consumer the platform cannot drive for us.
//
// Everything under `src/node/` is Bun/Node-only and is the ONLY part of this package allowed to be. It
// imports `@fabrika/platform-node`; `src/index.ts` (the Worker) imports `cloudflare:workers`; the
// shared layer between them (`app.ts`, `consumer.ts`, `cron.ts`, `services.ts`, everything they
// reach) imports neither. `src/__tests__/entrypoint-isolation.test.ts` walks both graphs and fails if
// that stops being true.
//
//   SqlDatabase  → PostgresDatabase       (D1's place)
//   BlobStore    → S3BlobStore            (R2's place — MinIO on Zerops, and R2 itself works unchanged)
//   JobQueue     → PostgresJobQueue       (the Queue binding's place; + the consumer the port omits)
//   AssetServer  → FileSystemAssetServer  (the `ASSETS` binding's place — the built SPA on disk)
//   IamRpc       → HttpIamRpc             (the `IAM` service binding's place)
//   RunnerGateway→ (none — ADR-0003: there is no deploy runner off Cloudflare)

import { HttpIamRpc } from '@fabrika/auth'
import { readEnvironmentName } from '@fabrika/auth-core'
import { createBackgroundTasks, FileSystemAssetServer, PostgresDatabase, PostgresJobQueue, S3BlobStore } from '@fabrika/platform-node'
import type { ControlProvider } from '@fabrika/provider-contract'
import type { SourceConnectionAdmin } from '@fabrika/provider-zerops'
import { z } from 'zod'
import { createControlRepositories } from '../db'
import { NamespaceEffectRepository } from '../db/namespace-effects'
import { READ_ONLY_DELIVERY_COMPILATION } from '../delivery-compilation'
import type { Env } from '../env'
import { controlPublicOrigin } from '../iam'
import { LocalGitHubRepoEvents } from '../repo-source'
import type { ControlJobMessage } from '../run-lifecycle'
import { deployLock, type NamespaceProxyEnv } from '../services'
import type { SourceConnectionPort } from '../source-connection-port'
import { deliveryActorRefreshConfig } from './delivery-actor-refresh'
import { HttpDeliverySourceCompiler } from './delivery-compiler'
import { HttpIamAdminGateway } from './iam-admin'
import { HttpOperationsService } from './operations'
import { zeropsControlApi, zeropsControlProvider, zeropsNamespaceProxySync, zeropsSourceClient, zeropsSourceConnectionAdmin } from './provider'
import { publishedDeploymentConfig } from './published-deployment'
import { revisionProvisioningConfig } from './revision-provisioning'
import { revisionSourceProvisioningConfig } from './revision-source'
import { createRuntimeAllocationProducer, runtimeAllocationConfig } from './runtime-allocation-http'
import { createControlRuntimePlacement, parseRuntimePlacementCredentials } from './runtime-placement'
import { runtimePublishedRegistrationConfig } from './runtime-published-registration'
import { runtimeSelectionConfig } from './runtime-selection'
import { zeropsDeliverySourceClient, zeropsGitWorkspaceSourceClient, zeropsSourceConnectionPort } from './source-connection'
import { createZeropsRuntimeRegistry, zeropsRuntimeNamespaceConfig } from './zerops-runtime-registry'
import type { ZeropsRuntimeSelection } from './zerops-runtime-selection'
import { parseZeropsNativeRuntimeSelectionBridges } from './zerops-runtime-selection-native'
import { zeropsRuntimeSourceClient } from './zerops-runtime-source'

/** Config that exists ONLY off Workers — the process's own knobs, not part of the service's `Env`. */
export interface ProcessConfig {
	/** TCP port to listen on. */
	port: number
	/** Directory holding the built dashboard SPA (`@fabrika/dashboard`'s `dist`). */
	assetsDir: string
}

export interface Runtime {
	env: Env & NamespaceProxyEnv
	/** The single provider selected by this process composition root. */
	provider: ControlProvider
	/** Privileged provider-owned GitHub connection lifecycle, consumed by the authenticated admin route. */
	sourceConnectionAdmin: SourceConnectionAdmin
	/** Provider-neutral adapter consumed by the shared authenticated workflow. */
	sourceConnection: SourceConnectionPort
	/** Private checked-artifact and candidate custody; separate from Git mutation credentials. */
	runtimeSource?: NonNullable<ReturnType<typeof zeropsRuntimeSourceClient>>
	runtimeNamespaces: ReturnType<typeof createZeropsRuntimeRegistry>
	runtimeSelection?: ZeropsRuntimeSelection
	config: ProcessConfig
	/** The control queue (deploys + namespace jobs), as the concrete producer the consumer is built from. */
	queue: PostgresJobQueue<ControlJobMessage>
	/** Close the connection pool. Callers stop the consumer and the server first. */
	shutdown(): Promise<void>
}

/**
 * Minimum length for the IAM transport secret — the same rule `@fabrika/iam` enforces on the serving
 * side, checked here too so a truncated value fails the BOOT rather than 401ing every request at 3am.
 */
const MIN_RPC_KEY_LENGTH = 32

/**
 * Queue name. Matches the Cloudflare queue (`vozka-deploy`) so the two deployments describe the same
 * thing; `PostgresJobQueue` is keyed by it, so several queues could share the `jobs` table.
 */
const DEPLOY_QUEUE_NAME = 'vozka-deploy'

/**
 * Deliveries allowed per message before it is abandoned. Mirrors the Cloudflare consumer's
 * `maxRetries: 3` (one delivery plus three retries) declared in `fabrika.config.ts`.
 */
export const DEPLOY_MAX_ATTEMPTS = 4

/**
 * Read `process.env`, open the Postgres pool, mount the asset directory and the log bucket, and return
 * the handles both shared entrypoint functions take.
 *
 * Fails LOUDLY and early on missing required configuration: a control plane that boots half-configured
 * and then refuses to serve a run log at 3am is strictly worse than one that never came up. Nothing
 * here ever logs a value — the database URL, the S3 credentials, the IAM key and the vault KEK are all
 * credentials, and only their ABSENCE is reportable.
 */
export function createRuntime(source: Record<string, string | undefined> = process.env): Runtime {
	const databaseUrl = required(source, 'FABRIKA_CONTROL_DATABASE_URL')
	// The console's own public origin is the fact this root states about where it runs; `local` is
	// refused against it. Control does not branch on the name today, and that is exactly why it must not
	// drift — the next branch would inherit an installation already claiming to be a laptop.
	const environment = readEnvironmentName(
		required(source, 'ENVIRONMENT'),
		controlPublicOrigin({ FABRIKA_CONTROL_DOMAIN: source.FABRIKA_CONTROL_DOMAIN }),
	)

	const config: ProcessConfig = {
		port: parsePort(source.PORT),
		assetsDir: source.FABRIKA_CONTROL_ASSETS_DIR ?? './public',
	}
	const runtimeNamespaceConfig = zeropsRuntimeNamespaceConfig(source)
	const allocationConfigNames = [
		'FABRIKA_CONTROL_ZEROPS_RUNTIME_ALLOCATION_TEMPLATES',
		'FABRIKA_CONTROL_ZEROPS_SOURCE_DATABASE_URL',
		'FABRIKA_CONTROL_ZEROPS_SOURCE_ALLOCATION_INVENTORY_ORIGIN',
		'FABRIKA_CONTROL_ZEROPS_SOURCE_ALLOCATION_INVENTORY_KEY',
		'FABRIKA_CONTROL_RUNTIME_PREVIEW_CALLERS',
	]
	const allocationEnabled = allocationConfigNames.some(name => source[name] !== undefined)
	if (allocationEnabled && allocationConfigNames.some(name => source[name] === undefined)) {
		throw new Error('incomplete private runtime allocation configuration')
	}
	const sourceDatabaseUrl = source.FABRIKA_CONTROL_ZEROPS_SOURCE_DATABASE_URL
	if (allocationEnabled && (runtimeNamespaceConfig.length === 0 || sourceDatabaseUrl === databaseUrl)) {
		throw new Error('private runtime allocation requires separate Source custody and fixed namespaces')
	}

	const db = PostgresDatabase.connect(databaseUrl)
	const queue = new PostgresJobQueue<ControlJobMessage>(db, { queue: DEPLOY_QUEUE_NAME, maxAttempts: DEPLOY_MAX_ATTEMPTS })
	const tasks = createBackgroundTasks({ label: 'control background task' })
	const operations = operationsConfig(source)
	const controlDomain = source.FABRIKA_CONTROL_DOMAIN
	const iamUrl = source.FABRIKA_IAM_ISSUER
	const bootstrapAdmins = source.FABRIKA_CONTROL_BOOTSTRAP_ADMINS
	const { FABRIKA_CONTROL_HOSTED_BINDINGS: hostedBindings } = source
	const iamProvisioningKey = source.FABRIKA_IAM_PROVISIONING_KEY
	const vaultKey = source.FABRIKA_CONTROL_VAULT_KEY
	const sourceClient = zeropsSourceClient(source)
	const sourceConnectionAdmin = zeropsSourceConnectionAdmin(source, sourceClient)
	const sourceConnection = zeropsSourceConnectionPort(
		sourceConnectionAdmin,
		zeropsDeliverySourceClient(source),
		zeropsGitWorkspaceSourceClient(source),
	)
	const runtimeSource = zeropsRuntimeSourceClient(source)
	const controlRepositories = createControlRepositories(db)
	const runtimeNamespaces = createZeropsRuntimeRegistry({
		sql: db,
		db: controlRepositories.registry,
		namespaces: runtimeNamespaceConfig,
		...(runtimeSource === undefined ? {} : { source: runtimeSource }),
	})
	const runtimeSelection = runtimeSelectionConfig({ sql: db, registry: runtimeNamespaces.registry, preparedSource: runtimeSource, source })

	const env: Env & NamespaceProxyEnv = {
		DB: db,
		REPOSITORIES: controlRepositories,
		// SPA fallback on: the dashboard is client-routed, so `/apps/foo` must serve index.html.
		ASSETS: new FileSystemAssetServer(config.assetsDir, { spaFallback: true }),
		RUN_LOGS: blobStore(source),
		DEPLOY_QUEUE: queue,
		WAIT_UNTIL: tasks.waitUntil,
		REPO_EVENTS: new LocalGitHubRepoEvents(source.GITHUB_WEBHOOK_SECRET, sourceClient),
		GITHUB_CONNECTION_WEBHOOKS: true,
		DELIVERY_SOURCE: sourceConnection,
		...(source.FABRIKA_CONTROL_GIT_WORKSPACE_NAMESPACES === undefined
			? {}
			: { FABRIKA_CONTROL_GIT_WORKSPACE_NAMESPACES: source.FABRIKA_CONTROL_GIT_WORKSPACE_NAMESPACES }),
		...(source.FABRIKA_CONTROL_RESOURCE === undefined ? {} : { FABRIKA_CONTROL_RESOURCE: source.FABRIKA_CONTROL_RESOURCE }),
		...(hostedBindings === undefined ? {} : { FABRIKA_CONTROL_HOSTED_BINDINGS: hostedBindings }),
		...deliveryCompilerConfig(source),
		...revisionProvisioningConfig(source),
		...revisionSourceProvisioningConfig(source),
		...publishedDeploymentConfig(source),
		...(runtimeSelection.handler === undefined ? {} : { RUNTIME_SELECTION: runtimeSelection.handler }),
		IAM: iamRpc(source),
		IAM_ADMIN: new HttpIamAdminGateway(required(source, 'FABRIKA_IAM_RPC_URL')),
		ENVIRONMENT: environment,
		...(operations === null
			? {}
			: { OPERATIONS: new HttpOperationsService(operations.origin), OPERATIONS_SYNC_KEY: operations.syncKey }),
		// Spread conditionally rather than defaulted to '': ABSENT and EMPTY mean different things to
		// several of these. `FABRIKA_CONTROL_VAULT_KEY: ''` would make `buildRunDeps` try to import a zero-length
		// master key instead of running the env/literal path, and `FABRIKA_CONTROL_DOMAIN: ''` would be read as
		// "no public domain" — which is exactly what it means, but only when it really is unset.
		...(controlDomain === undefined ? {} : { FABRIKA_CONTROL_DOMAIN: controlDomain }),
		...(iamUrl === undefined ? {} : { FABRIKA_IAM_ISSUER: iamUrl }),
		...(source.OPERATIONS_ARTIFACT_ORIGIN !== undefined
			? { OPERATIONS_ARTIFACT_ORIGIN: source.OPERATIONS_ARTIFACT_ORIGIN }
			: {}),
		...(bootstrapAdmins === undefined ? {} : { FABRIKA_CONTROL_BOOTSTRAP_ADMINS: bootstrapAdmins }),
		...(iamProvisioningKey === undefined ? {} : { FABRIKA_IAM_PROVISIONING_KEY: iamProvisioningKey }),
		...(vaultKey === undefined || vaultKey === '' ? {} : { FABRIKA_CONTROL_VAULT_KEY: vaultKey }),
	}
	env.NAMESPACE_PROXY = zeropsNamespaceProxySync(
		source,
		controlRepositories.registry,
		deployLock(env),
		queue,
		sourceClient,
		new NamespaceEffectRepository(db),
		runtimeSelection.selection?.proxyWriter,
	)

	Object.assign(env, deliveryActorRefreshConfig(env, source))
	Object.assign(env, runtimePublishedRegistrationConfig(env, source))
	const sourceDatabase = sourceDatabaseUrl === undefined ? undefined : PostgresDatabase.connect(sourceDatabaseUrl)
	const credentialText = source['FABRIKA_CONTROL_ZEROPS_RUNTIME_CREDENTIALS']
	if (credentialText !== undefined && (sourceDatabase === undefined || runtimeSource === undefined || runtimeSelection.selection === undefined)) {
		throw new Error('private runtime placement requires allocation, prepared Source, and native selection')
	}
	if (credentialText !== undefined) parseRuntimePlacementCredentials(credentialText)
	const allocationProducer = sourceDatabase === undefined ? undefined : createRuntimeAllocationProducer({ env, source, sourceDatabase })
	const runtimePlacement =
		credentialText === undefined || allocationProducer === undefined || runtimeSource === undefined || runtimeSelection.selection === undefined
			? undefined
			: createControlRuntimePlacement({
				env,
				api: zeropsControlApi(source),
				allocations: allocationProducer,
				source: runtimeSource,
				selection: runtimeSelection.selection,
				bridges: parseZeropsNativeRuntimeSelectionBridges(JSON.parse(required(source, 'FABRIKA_CONTROL_ZEROPS_RUNTIME_PROBE_BRIDGES'))),
				credentials: () => required(source, 'FABRIKA_CONTROL_ZEROPS_RUNTIME_CREDENTIALS'),
				secretSource: source,
			})
	if (sourceDatabase !== undefined && allocationProducer !== undefined) {
		env.RUNTIME_ALLOCATIONS = runtimeAllocationConfig({
			env,
			source,
			sourceDatabase,
			allocations: allocationProducer,
			...(runtimePlacement === undefined
				? {}
				: { preview: async () => runtimePlacement.preview, versionAssignments: runtimePlacement.versionAssignments }),
		})
	}
	return {
		env,
		provider: zeropsControlProvider(env, source, sourceClient, runtimeSelection.selection?.proxyWriter, runtimePlacement?.runtimePlacement),
		sourceConnectionAdmin,
		sourceConnection,
		...(runtimeSource === undefined ? {} : { runtimeSource }),
		runtimeNamespaces,
		...(runtimeSelection.selection === undefined ? {} : { runtimeSelection: runtimeSelection.selection }),
		config,
		queue,
		async shutdown(): Promise<void> {
			await tasks.drain()
			await db.close()
			await sourceDatabase?.close()
		},
	}
}

function deliveryCompilerConfig(source: Record<string, string | undefined>): Pick<Env, 'DELIVERY_SOURCE_COMPILER'> {
	const {
		FABRIKA_DELIVERY_COMPILER_URL: endpoint,
		FABRIKA_DELIVERY_COMPILER_KEY: key,
		FABRIKA_DELIVERY_COMPILER_SEMANTICS: compilationSemantics,
	} = source
	if (endpoint === undefined && key === undefined && compilationSemantics === undefined) return {}
	if (endpoint === undefined || key === undefined) throw new Error('private delivery compiler endpoint and key must be configured together')
	if (compilationSemantics !== undefined && compilationSemantics !== READ_ONLY_DELIVERY_COMPILATION) {
		throw new Error('invalid private delivery compiler semantics')
	}
	return { DELIVERY_SOURCE_COMPILER: new HttpDeliverySourceCompiler({ endpoint, key, compilationSemantics }) }
}

interface OperationsProcessConfig {
	origin: string
	syncKey: string
}

const operationsProcessConfigSchema = z.object({
	origin: z.string().refine(value => value.trim() !== ''),
	syncKey: z.string().min(MIN_RPC_KEY_LENGTH),
})

function operationsConfig(source: Record<string, string | undefined>): OperationsProcessConfig | null {
	const origin = source.FABRIKA_OPERATIONS_URL
	const syncKey = source.OPERATIONS_SYNC_KEY
	if ((origin === undefined || origin === '') && (syncKey === undefined || syncKey === '')) {
		return null
	}
	const parsed = operationsProcessConfigSchema.safeParse({ origin, syncKey })
	if (!parsed.success) {
		throw new Error(`FABRIKA_OPERATIONS_URL and an OPERATIONS_SYNC_KEY of at least ${MIN_RPC_KEY_LENGTH} characters must be configured together`)
	}
	new URL(parsed.data.origin)
	return parsed.data
}

/**
 * The run-log bucket. REQUIRED, not optional: serving a run's log is part of what the control plane is
 * for, and a deployment that discovers the bucket is unconfigured only when an operator opens a failed
 * run has already lost the log it wanted.
 *
 * One implementation covers both platforms — R2 and Zerops object storage (MinIO) are S3-compatible, so
 * only the endpoint and the credentials differ. Path-style addressing is the portable default: MinIO
 * normally wants it, and R2/AWS accept it.
 */
function blobStore(source: Record<string, string | undefined>): S3BlobStore {
	const endpoint = source.FABRIKA_CONTROL_RUN_LOGS_ENDPOINT
	return S3BlobStore.connect({
		bucket: required(source, 'FABRIKA_CONTROL_RUN_LOGS_BUCKET'),
		accessKeyId: required(source, 'FABRIKA_CONTROL_RUN_LOGS_ACCESS_KEY_ID'),
		secretAccessKey: required(source, 'FABRIKA_CONTROL_RUN_LOGS_SECRET_ACCESS_KEY'),
		region: source.FABRIKA_CONTROL_RUN_LOGS_REGION ?? 'auto',
		virtualHostedStyle: false,
		...(endpoint !== undefined && endpoint !== '' ? { endpoint } : {}),
	})
}

/**
 * The IAM handle, off-local. ONE instance for the whole process, deliberately: `@fabrika/auth` caches
 * the fetched JWKS and the tokens minted from `px_` share credentials in WeakMaps keyed by the binding
 * OBJECT, so a fresh client per request would re-fetch the JWKS on every request. A service binding
 * lives for the isolate's lifetime; this lives for the process's.
 */
function iamRpc(source: Record<string, string | undefined>): HttpIamRpc {
	const { origin, key } = readIamRpcProcessConfig(source)
	return new HttpIamRpc({ origin, key })
}

export interface IamRpcProcessConfig {
	/** Private origin used only for control-to-IAM management calls. */
	origin: string
	/** Bearer that guards IAM's management surface. */
	key: string
}

/**
 * Keep transport addressing separate from `FABRIKA_IAM_ISSUER`, which is the public token issuer.
 * The two happen to match in a single-process dev setup, but never across Zerops projects.
 */
export function readIamRpcProcessConfig(source: Record<string, string | undefined>): IamRpcProcessConfig {
	const origin = required(source, 'FABRIKA_IAM_RPC_URL')
	const key = required(source, 'FABRIKA_IAM_RPC_KEY')
	if (key.length < MIN_RPC_KEY_LENGTH) {
		throw new Error(`FABRIKA_IAM_RPC_KEY must be at least ${MIN_RPC_KEY_LENGTH} characters (it is the only thing guarding IAM's RPC surface)`)
	}
	return { origin, key }
}

function required(source: Record<string, string | undefined>, name: string): string {
	const value = source[name]
	if (value === undefined || value.trim() === '') {
		throw new Error(`${name} is required`)
	}
	return value
}

function parsePort(raw: string | undefined): number {
	if (raw === undefined || raw.trim() === '') {
		return 3000
	}
	const port = Number.parseInt(raw, 10)
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error('PORT must be an integer between 1 and 65535')
	}
	return port
}
