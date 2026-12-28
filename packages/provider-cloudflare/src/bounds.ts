import {
	CLOUDFLARE_APPLICATION_BINDING,
	CLOUDFLARE_APPLICATION_CLASS,
	CLOUDFLARE_DATABASE_BINDING,
	CLOUDFLARE_FILES_BINDING,
	CLOUDFLARE_LIVE_BINDING,
	CLOUDFLARE_LIVE_CLASS,
	CLOUDFLARE_SERVICE_BINDING,
	CLOUDFLARE_SERVICE_CLASS,
	CLOUDFLARE_VERSION_BINDING,
	GENERATED_ENTRY_FILE,
} from '@fabrika/app/build'
import { type AppEnvironment, appEnvironmentId, FRAMEWORK_VARIABLE_NAMES, isFrameworkVariableName, parseAppEnvironmentId } from '@fabrika/auth-core'
import { isProxyHost } from '@fabrika/proxy-core/manifest'
import { dirname, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { GeneratedConfig, Worker } from 'oblaka-iac'
import { CloudflareClient } from 'oblaka-iac/src/client'
import { ResourceProcessor } from 'oblaka-iac/src/commands/resource-processor'
import { PENDING_HYPERDRIVE_ID, SMART_PLACEMENT } from './database'
import { foreignApplication, isNamePrefix, PLATFORM_RESOURCE_NAMES, remoteEnvironment, STATE_NAMESPACE_SUFFIX } from './platform-names'
import {
	CLOSED_ENVIRONMENT_FLAGS,
	CLOUDFLARE_PROXY_WORKER_DIR,
	IAM_APPLICATION_ENTRYPOINT,
	IAM_SERVICE,
	type IamBindingHolder,
	iamBindingProps,
	PROXY_MANIFEST_DEFINE,
} from './proxy'
import type { ServiceRuntime } from './service-container'

type WranglerConfig = GeneratedConfig['config']

/** What a deployment may claim on the account. The generated wrangler configs are checked against it. */
export interface DeploymentBounds {
	/** The deployment's environment. Every remote name is `${namePrefix}${env}-${name}` (`remoteEnvironment`). */
	readonly env: string
	/**
	 * The installation's resource-name prefix (`NAME_PREFIX_ENV`), `''` for none. With one, every name a deployment binds or
	 * adopts carries it: a name without it belongs to another installation in the account, or to none.
	 */
	readonly namePrefix: string
	/**
	 * The oblaka state namespace the deployment provisions with. It records what the deployment owns, so no resource may
	 * take its name, nor the default one of any application of the installation (`<namePrefix><app>-state`).
	 */
	readonly stateNamespace: string
	/** The custom oblaka state namespaces of the installation's deployments, by remote name; none may be taken either. */
	readonly stateNamespaces?: readonly StateNamespaceOwner[]
	/** The one hostname this environment may route; a route on any other host belongs to another app. */
	readonly domain?: string
	/** The directory a generated config's relative `path` is resolved against: the deploy's worker directory. */
	readonly cwd: string
	/** Fabrika deploying its own components is the one caller allowed to name a platform resource. */
	readonly platformResources: 'refuse' | 'allow'
	/** The IAM application id `<app>@<env>` of the deployment. */
	readonly iamAppId: string
	/** Every Cloudflare deployment of the installation in Control's registry; their names are refused. Empty outside a run. */
	readonly installation: readonly AppEnvironment[]
	/**
	 * IAM's Worker by its remote name, as Control names the installation's. Absent (a local deploy, an older Control),
	 * `${env}-propustka-worker`, the name every installation had before it could choose another.
	 */
	readonly iamService?: string
	/** The remote name of the proxy Worker the deployer built, or null when it built none. */
	readonly proxy: string | null
	/**
	 * The service binding the deployer wrote for each connector import (`FABRIKA_CONNECT_<IMPORT>`), by binding name, to
	 * the remote name of the owner's proxy Worker. These are the only bindings to another application's Worker.
	 */
	readonly connectors: Readonly<Record<string, string>>
	/**
	 * The value of every framework variable the platform wrote into each Worker; a generated config must carry exactly
	 * these. `proxy` is null when the deployer built no proxy.
	 */
	readonly frameworkVariables: {
		readonly application: Readonly<Record<string, string>>
		readonly proxy: Readonly<Record<string, string>> | null
	}
	/** The `define` literal of the manifest the deployer baked into its proxy Worker, or null when it built none. */
	readonly proxyManifest: string | null
	/** What the platform gives a contract application's Worker (ADR-0065), or null outside one. */
	readonly application: ApplicationRuntime | null
}

/** The Durable Object, files bucket and cron trigger of a contract application's Worker; the application authors none of them. */
export interface ApplicationRuntime {
	/** The remote name of the environment's files bucket: the relocated one when Control records a location (ADR-0070 §12). */
	readonly filesBucket: string
	/**
	 * The cron triggers the Worker carries when the contract has a job or a file kind, else an empty list: the hourly repair
	 * tick of a release that serves alarms, otherwise the minute tick.
	 */
	readonly crons: readonly string[]
	/**
	 * The absolute path of the entry the deploy regenerates, which the Worker's `main` must name (`pinsGeneratedEntry`), or
	 * null for a release whose Worker keeps its authored `main`.
	 */
	readonly entry: string | null
	/** The Worker binds its version metadata as `FABRIKA_VERSION` (`recordsMigrationBookmark`); otherwise it binds none. */
	readonly version: boolean
	/** The private service's object and container (`servesServices`, ADR-0097), or null for a release that has none. */
	readonly service: ServiceRuntime | null
	/** The Worker binds the hub of its live connections (`servesLive`, ADR-0105), whether or not its contract has any. */
	readonly live: boolean
	/**
	 * The environment's Postgres database through Hyperdrive (ADR-0065 §10): the Worker binds its Hyperdrive config as
	 * `FABRIKA_DATABASE` and runs with Smart Placement. Absent or null on the object's SQLite, where it carries neither.
	 */
	readonly database?: DatabaseRuntime | null
	/** The CPU time the Worker's requests get, in milliseconds. Absent, the config names no limit: Cloudflare's default holds. */
	readonly cpuMs?: number
}

/** The Hyperdrive config the application Worker of a Postgres environment binds. */
export interface DatabaseRuntime {
	/** The config's name, `<prefix><env>-<app>-database`. */
	readonly name: string
	/**
	 * Its id, which `provision-database` fills in once it wrote the config; until then (the generation checked before the
	 * run, a dry run) the generated config carries `PENDING_HYPERDRIVE_ID`.
	 */
	readonly hyperdrive: { id: string | null }
}

/**
 * The one migration of the application's object. Its tag is fixed: Cloudflare records the last tag a script applied, so
 * a tag that moved would migrate the class twice. The deployer binds the object first, so oblaka numbers it `v0001`.
 */
const APPLICATION_OBJECT_MIGRATION = { tag: 'v0001', new_sqlite_classes: [CLOUDFLARE_APPLICATION_CLASS] } as const

/** The service object's migration (ADR-0097 §5), fixed for the same reason: the deployer binds it second. */
const SERVICE_OBJECT_MIGRATION_TAG = 'v0002'

/** The hub's (ADR-0105), which the deployer binds third. */
const LIVE_OBJECT_MIGRATION_TAG = 'v0003'

/** The flag `FabrikaService` reaches its egress gate through (`ctx.exports`), below `CTX_EXPORTS_DATE`. */
export const CTX_EXPORTS_FLAG = 'enable_ctx_exports'
const CTX_EXPORTS_DISABLE_FLAG = 'disable_ctx_exports'
/** From this compatibility date `ctx.exports` is on by default, and workerd refuses the flag that names it. */
const CTX_EXPORTS_DATE = '2025-11-17'

/** Whether a Worker of `date` has `ctx.exports` without the flag (a `YYYY-MM-DD` compares as text). */
export const ctxExportsByDate = (date: unknown): boolean => typeof date === 'string' && date >= CTX_EXPORTS_DATE

/** The framework variables among a Worker's `vars`, as the deployer wrote them. */
export const frameworkValues = (vars: Readonly<Record<string, unknown>> | undefined): Record<string, string> => {
	const values: Record<string, string> = {}
	for (const [name, value] of Object.entries(vars ?? {})) {
		if (isFrameworkVariableName(name) && typeof value === 'string') values[name] = value
	}
	return values
}

/** Where the proxy Worker the deployer builds has its generated config: the runner's own copy of this package. */
const PROXY_CONFIG_PATH = resolve(CLOUDFLARE_PROXY_WORKER_DIR, 'wrangler.jsonc')

/**
 * Every key a generated config may carry. Each one either names nothing, or names a resource the checks below read.
 * Fail closed: a key not listed here (`build`, `site`, `tail_consumers`, a new binding kind) is refused until reviewed.
 */
const CONFIG_KEYS: ReadonlySet<string> = new Set([
	'name',
	'main',
	'compatibility_date',
	'compatibility_flags',
	'observability',
	'routes',
	'workers_dev',
	'preview_urls',
	'triggers',
	'vars',
	'assets',
	'migrations',
	'services',
	'd1_databases',
	'kv_namespaces',
	'r2_buckets',
	'queues',
	'durable_objects',
	'containers',
	'workflows',
	'version_metadata',
	// Only as the platform writes them into a Postgres environment's application Worker (`assertDatabaseRuntime`).
	'hyperdrive',
	'placement',
	// Only as the platform writes them while a restore runs (`assertLimits`).
	'limits',
])

/** The platform proxy's config also carries the `define` that bakes its manifest into the bundle. */
const PROXY_CONFIG_KEYS: ReadonlySet<string> = new Set([...CONFIG_KEYS, 'define'])

/** Everything wrangler reads out of `assets`. `directory` is the only one that names a path. */
const ASSETS_KEYS: ReadonlySet<string> = new Set(['binding', 'directory', 'html_handling', 'not_found_handling', 'run_worker_first'])

const RESOURCE_LABELS: Readonly<Record<string, string>> = {
	worker: 'Worker',
	d1_database: 'D1 database',
	kv_namespace: 'KV namespace',
	r2_bucket: 'R2 bucket',
	queue: 'queue',
	container: 'container',
	workflow: 'workflow',
	vectorize_index: 'Vectorize index',
	analytics_engine: 'Analytics Engine dataset',
}

/** One resource oblaka would apply: the name it was declared under, the remote name it adopts, and its generated id. */
export interface GeneratedResource {
	readonly kind: string
	readonly name: string
	readonly remote: string
	readonly id: string | null
	/** The jurisdiction the definition asks for; null for none. */
	readonly jurisdiction: string | null
}

export interface ConfigGeneration {
	readonly configs: readonly GeneratedConfig[]
	readonly resources: readonly GeneratedResource[]
}

const stateId = (state: unknown): string | null => {
	const id: unknown = typeof state === 'object' && state !== null ? Reflect.get(state, 'id') : undefined
	return typeof id === 'string' ? id : null
}

/** Read structurally: a binding of a local checkout comes from its own copy of the classes. */
const askedJurisdiction = (resource: object): string | null => {
	const jurisdiction = field(Reflect.get(resource, 'options'), 'jurisdiction')
	return typeof jurisdiction === 'string' ? jurisdiction : null
}

/**
 * Generate the wrangler configs of a graph with oblaka's own processor, before any Cloudflare call: every resource is
 * applied in dry-run mode with a client that refuses to authenticate, and nothing is written to disk.
 */
export const generateWranglerConfigs = async (definition: Worker, env: string): Promise<ConfigGeneration> => {
	const client = new CloudflareClient({
		accountId: '',
		getToken: () => Promise.reject(new Error('cloudflare: the config generation run makes no Cloudflare call')),
	})
	const resources: GeneratedResource[] = []
	const processor = new ResourceProcessor({
		applyResource: async (resource) => {
			const state = await resource.apply({ dryRun: true, context: { env, client } })
			const { resource: kind, id: name } = resource.getId()
			resources.push({ kind, name, remote: `${env}-${name}`, id: stateId(state), jurisdiction: askedJurisdiction(resource) })
			return state
		},
	}, async () => {})
	return { configs: await processor.process({ definition, env }), resources }
}

/** The deployment being deployed, and every Cloudflare deployment of the installation in Control's registry. */
interface ApplicationNames {
	readonly self: AppEnvironment
	readonly installation: readonly AppEnvironment[]
	/** The remote name of the IAM Worker the application binds. */
	readonly iam: string
	/** The installation's resource-name prefix; `''` for none. */
	readonly namePrefix: string
	/** The deployment's own oblaka state namespace. */
	readonly stateNamespace: string
	readonly stateNamespaces: readonly StateNamespaceOwner[]
}

/** A deployment's custom oblaka state namespace, by its remote name, and the application it belongs to. */
export interface StateNamespaceOwner {
	readonly app: string
	readonly namespace: string
}

const applicationNames = (
	{ env, namePrefix, stateNamespace, stateNamespaces, iamAppId, installation, iamService }: DeploymentBounds,
): ApplicationNames => {
	const self = parseAppEnvironmentId(iamAppId)
	if (self === null || self.env !== env) {
		throw new Error(`cloudflare: \`${iamAppId}\` is not the application id of environment \`${env}\``)
	}
	if (!isNamePrefix(namePrefix)) throw new Error(`cloudflare: \`${namePrefix}\` is not a resource-name prefix`)
	const iam = iamService ?? (env === 'local' ? IAM_SERVICE : `${remoteEnvironment(namePrefix, env)}-${IAM_SERVICE}`)
	return { self, installation, iam, namePrefix, stateNamespace, stateNamespaces: stateNamespaces ?? [] }
}

/**
 * The application whose oblaka state namespace `remote` is, or null: the deployment's own, the default
 * `<namePrefix><app>-state` of any application of the installation, or a custom one Control records for a deployment. A
 * namespace of that name records what its application owns, so one an application created or bound would let it plant
 * ownership records.
 */
const stateNamespaceOwner = (remote: string, names: ApplicationNames): string | null => {
	if (remote === names.stateNamespace) return names.self.app
	const byDefault = [names.self, ...names.installation].find((deployment) =>
		remote === `${names.namePrefix}${deployment.app}${STATE_NAMESPACE_SUFFIX}`
	)
	return byDefault?.app ?? names.stateNamespaces.find((owner) => owner.namespace === remote)?.app ?? null
}

/**
 * An env name may contain `-`, so env `prod-propustka` + Worker `worker` lands on IAM's `prod-propustka-worker`: a
 * remote name that equals or ends with `-<platform name>` is a platform resource, wherever the env/name split falls.
 */
const platformRemoteName = (remote: string): string | null => {
	for (const platform of PLATFORM_RESOURCE_NAMES) {
		if (remote === platform || remote.endsWith(`-${platform}`)) return platform
	}
	return null
}

/** `subject` reads as the start of the refusal: "Worker `demo` binds service" or "D1 database `db` becomes". */
const assertOwnRemote = (subject: string, remote: unknown, names: ApplicationNames): void => {
	if (typeof remote !== 'string' || remote === '') {
		throw new Error(`cloudflare: ${subject} a name that cannot be read, so it cannot be checked`)
	}
	const platform = platformRemoteName(remote)
	if (platform !== null) {
		throw new Error(`cloudflare: ${subject} \`${remote}\`, which would take over the Fabrika platform resource \`${platform}\``)
	}
	if (!remote.startsWith(names.namePrefix)) {
		throw new Error(
			`cloudflare: ${subject} \`${remote}\`, which lacks the installation's resource-name prefix \`${names.namePrefix}\`; every name of this installation carries it`,
		)
	}
	const stateOwner = stateNamespaceOwner(remote, names)
	if (stateOwner !== null) {
		throw new Error(
			`cloudflare: ${subject} \`${remote}\`, the oblaka state namespace of application \`${stateOwner}\`; it records what that application owns, so no application creates or binds it`,
		)
	}
	const owner = foreignApplication(remote, names)
	if (owner !== null) {
		throw new Error(
			`cloudflare: ${subject} \`${remote}\`, a name of application \`${owner.app}\` (environment \`${owner.env}\`); ${
				owner.app === names.self.app
					? 'a deployment binds only the resources of its own environment'
					: 'an application binds only its own resources'
			}`,
		)
	}
}

const entries = (value: unknown, worker: string, key: string): readonly unknown[] => {
	if (value === undefined) return []
	if (!Array.isArray(value)) throw new Error(`cloudflare: Worker \`${worker}\` emits unreadable \`${key}\`, which cannot be checked`)
	return value
}

const field = (entry: unknown, name: string): unknown => typeof entry === 'object' && entry !== null ? Reflect.get(entry, name) : undefined

/**
 * The one platform service an application may bind is IAM, and only at `IAM_APPLICATION_ENTRYPOINT`: the default
 * export issues keys and approves devices. Another application's Worker is never bound.
 */
const assertServices = (
	worker: string,
	config: WranglerConfig,
	names: ApplicationNames,
	holder: IamBindingHolder,
	connectors: Readonly<Record<string, string>>,
): void => {
	const iam = names.iam
	for (const entry of entries(config.services, worker, 'services')) {
		const service = field(entry, 'service')
		const entrypoint = field(entry, 'entrypoint')
		const binding = field(entry, 'binding')
		const owner = typeof binding === 'string' && Object.hasOwn(connectors, binding) ? connectors[binding] : undefined
		if (owner !== undefined && service === owner && entrypoint === undefined) {
			continue
		}
		if (service === iam) {
			if (entrypoint !== IAM_APPLICATION_ENTRYPOINT) {
				const bound = entrypoint === undefined ? 'its default entrypoint' : `entrypoint \`${String(entrypoint)}\``
				throw new Error(
					`cloudflare: Worker \`${worker}\` binds \`${service}\` to ${bound}; an application binds \`${IAM_APPLICATION_ENTRYPOINT}\` (use \`iamServiceReference()\`)`,
				)
			}
			assertIamIdentity(worker, binding, field(entry, 'props'), names, holder)
			continue
		}
		assertOwnRemote(`Worker \`${worker}\` binds service`, service, names)
	}
}

/**
 * IAM reads a binding's `props` as the calling application (ADR-0067 §3) and, on the application Worker's, as the mark
 * that refuses it a delegation grant (ADR-0022 rule 6). So an IAM binding carries exactly what the deployer writes for
 * the Worker that holds it (`iamBindingProps`), and nothing else.
 */
const assertIamIdentity = (worker: string, binding: unknown, props: unknown, names: ApplicationNames, holder: IamBindingHolder): void => {
	const app = appEnvironmentId(names.self.app, names.self.env)
	const expected = Object.entries(iamBindingProps(app, holder))
	const keys = typeof props === 'object' && props !== null ? Object.keys(props) : []
	if (keys.length !== expected.length || expected.some(([name, value]) => field(props, name) !== value)) {
		throw new Error(
			`cloudflare: Worker \`${worker}\` binds IAM as \`${
				String(binding)
			}\` without naming its own application \`${app}\` as the deployer does; only the deployer's \`IAM\` binding reaches IAM`,
		)
	}
}

/**
 * `durable_objects` holds only bindings: how a deployment updates the objects' code (`code_update_strategy`) is the
 * platform's, which pins it on the command line, and Control's waits after a deploy rest on that value.
 */
const assertObjectsBindingsOnly = (worker: string, objects: unknown): void => {
	const keys = typeof objects === 'object' && objects !== null ? Object.keys(objects) : []
	const key = keys.find((name) => name !== 'bindings')
	if (key === undefined) return
	throw new Error(
		key === 'code_update_strategy'
			? `cloudflare: Worker \`${worker}\` sets \`durable_objects.code_update_strategy\`; the platform sets how its objects take up a deploy's code`
			: `cloudflare: Worker \`${worker}\` sets \`durable_objects.${key}\`, which a deployed config may not set`,
	)
}

/** Every remote name a config's bindings carry, beside the services. */
const assertResourceBindings = (worker: string, config: WranglerConfig, names: ApplicationNames): void => {
	const binds = (kind: string, remote: unknown): void => assertOwnRemote(`Worker \`${worker}\` binds ${kind}`, remote, names)
	for (const entry of entries(config.d1_databases, worker, 'd1_databases')) binds('D1 database', field(entry, 'database_name'))
	for (const entry of entries(config.r2_buckets, worker, 'r2_buckets')) binds('R2 bucket', field(entry, 'bucket_name'))
	for (const entry of entries(config.containers, worker, 'containers')) binds('container', field(entry, 'name'))
	for (const entry of entries(config.workflows, worker, 'workflows')) {
		binds('workflow', field(entry, 'name'))
		const script = field(entry, 'script_name')
		if (script !== undefined) binds('the workflow script', script)
	}
	const queues = config.queues
	for (const entry of entries(queues?.producers, worker, 'queues.producers')) binds('queue', field(entry, 'queue'))
	for (const entry of entries(queues?.consumers, worker, 'queues.consumers')) {
		binds('queue', field(entry, 'queue'))
		const deadLetter = field(entry, 'dead_letter_queue')
		if (deadLetter !== undefined) binds('dead-letter queue', deadLetter)
	}
	for (const entry of entries(config.durable_objects?.bindings, worker, 'durable_objects.bindings')) {
		const script = field(entry, 'script_name')
		if (script !== undefined) binds('the Durable Object script', script)
	}
	// A transfer moves another script's Durable Object class, with every object's storage, into this Worker: the
	// migration names that script, and only a script of this application may give up its objects.
	for (const migration of entries(config.migrations, worker, 'migrations')) {
		for (const transfer of entries(field(migration, 'transferred_classes'), worker, 'migrations.transferred_classes')) {
			binds('the Durable Object classes of script', field(transfer, 'from_script'))
		}
	}
}

/** A Worker or queue a generated config names by its remote name, which no Worker check of the run deploys or reads. */
export interface NameReference {
	readonly kind: 'worker' | 'queue'
	readonly remote: string
	/** Reads as the start of a refusal: "Worker `demo` binds service `other` as `OTHER`". */
	readonly subject: string
	/** The binding of a service reference, by which a connector the platform writes is told apart. */
	readonly service?: string
	/** A migration's source script, which the transfer reads once when it applies and never binds. */
	readonly transfer?: true
}

/**
 * The Workers and queues the generated configs bind by name: a service, a Durable Object's or a workflow's script, the
 * script a migration takes Durable Object classes from, and every queue a Worker produces to, consumes, or dead-letters
 * into, whether a declared resource or a raw binding wrote it. A Worker the run deploys itself is left out, and so is
 * the installation's IAM, whose name Control gives (`iamService`) and the IAM binding check pins.
 */
export const nameReferences = (configs: readonly GeneratedConfig[], bounds: DeploymentBounds): readonly NameReference[] => {
	const { iam } = applicationNames(bounds)
	const own = new Set(configs.flatMap((generated) => generated.config.name ?? []))
	const references: NameReference[] = []
	const worker = (remote: unknown, subject: (remote: string) => string, how: { service?: unknown; transfer?: true } = {}): void => {
		if (typeof remote !== 'string' || own.has(remote)) return
		const service = typeof how.service === 'string' ? { service: how.service } : {}
		references.push({ kind: 'worker', remote, subject: subject(remote), ...service, ...(how.transfer === true ? { transfer: true } : {}) })
	}
	for (const generated of configs) {
		const config = generated.config
		const name = config.name ?? generated.path
		for (const entry of entries(config.services, name, 'services')) {
			const service = field(entry, 'service')
			if (service === iam) continue
			const binding = field(entry, 'binding')
			worker(service, (remote) => `Worker \`${name}\` binds service \`${remote}\` as \`${String(binding)}\``, { service: binding })
		}
		for (const entry of entries(config.durable_objects?.bindings, name, 'durable_objects.bindings')) {
			worker(
				field(entry, 'script_name'),
				(remote) => `Worker \`${name}\` binds the Durable Object script \`${remote}\` as \`${String(field(entry, 'name'))}\``,
			)
		}
		for (const entry of entries(config.workflows, name, 'workflows')) {
			worker(
				field(entry, 'script_name'),
				(remote) => `Worker \`${name}\` binds the workflow script \`${remote}\` as \`${String(field(entry, 'binding'))}\``,
			)
		}
		for (const migration of entries(config.migrations, name, 'migrations')) {
			for (const transfer of entries(field(migration, 'transferred_classes'), name, 'migrations.transferred_classes')) {
				worker(
					field(transfer, 'from_script'),
					(remote) => `Worker \`${name}\` takes the Durable Object classes of script \`${remote}\` in migration \`${String(field(migration, 'tag'))}\``,
					{ transfer: true },
				)
			}
		}
		const queue = (remote: unknown, subject: (remote: string) => string): void => {
			if (typeof remote === 'string') references.push({ kind: 'queue', remote, subject: subject(remote) })
		}
		for (const entry of entries(config.queues?.producers, name, 'queues.producers')) {
			queue(field(entry, 'queue'), (remote) => `Worker \`${name}\` produces to queue \`${remote}\` as \`${String(field(entry, 'binding'))}\``)
		}
		for (const entry of entries(config.queues?.consumers, name, 'queues.consumers')) {
			const consumed = field(entry, 'queue')
			queue(consumed, (remote) => `Worker \`${name}\` consumes queue \`${remote}\``)
			queue(field(entry, 'dead_letter_queue'), (remote) => `Worker \`${name}\` dead-letters queue \`${String(consumed)}\` into \`${remote}\``)
		}
	}
	return references
}

/**
 * `assets.directory` is resolved against the generated `wrangler.jsonc`'s own directory and uploaded PUBLICLY: wrangler
 * walks it and ignores only `.assetsignore`/`_redirects`/`_headers`, so `.` would publish the checkout's `.git/config`.
 */
const isContainedAssetDirectory = (value: unknown): value is string => {
	if (typeof value !== 'string' || value.startsWith('/')) return false
	const segments = value.split('/')
	if (segments.includes('..') || segments.includes('.git')) return false
	return segments.some((segment) => segment !== '' && segment !== '.')
}

const assertBoundedAssets = (worker: string, assets: unknown): void => {
	if (assets === undefined) return
	if (typeof assets !== 'object' || assets === null || Array.isArray(assets)) {
		throw new Error(`cloudflare: Worker \`${worker}\` sets \`assets\` to something that is not an object`)
	}
	for (const key of Object.keys(assets)) {
		if (!ASSETS_KEYS.has(key)) {
			throw new Error(`cloudflare: Worker \`${worker}\` sets \`assets.${key}\`, which an app may not configure`)
		}
	}
	const directory: unknown = Reflect.get(assets, 'directory')
	if (!isContainedAssetDirectory(directory)) {
		throw new Error(
			`cloudflare: Worker \`${worker}\` sets \`assets.directory\` to \`${
				typeof directory === 'string' ? directory : '(not a string)'
			}\`; it must be a relative path strictly inside the worker directory, with no \`..\` or \`.git\` segment`,
		)
	}
}

/**
 * An application Worker is reachable only through its proxy's service binding (ADR-0048), so nothing may route it, and
 * `workers.dev` and preview URLs must be off: Cloudflare enables both by default.
 */
const assertUnexposed = (worker: string, config: WranglerConfig): void => {
	const routes: unknown = config.routes
	if (routes !== undefined && !(Array.isArray(routes) && routes.length === 0)) {
		throw new Error(`cloudflare: application Worker \`${worker}\` declares \`routes\`; only its proxy Worker is routed (omit it or set \`[]\`)`)
	}
	if (config.workers_dev !== false) {
		throw new Error(
			`cloudflare: application Worker \`${worker}\` leaves \`workers_dev\` on; it would be public on workers.dev (set \`workers_dev: false\`)`,
		)
	}
	if (config.preview_urls !== false) {
		throw new Error(
			`cloudflare: application Worker \`${worker}\` leaves \`preview_urls\` on; every version would be public on workers.dev (set \`preview_urls: false\`)`,
		)
	}
}

/**
 * The Worker keeps its environment out of module scope: for each pair of `CLOSED_ENVIRONMENT_FLAGS` its flags carry the
 * opt-out and not the opt-in, so no module of its bundle finds the platform's secrets in `process.env` or in the `env`
 * of `cloudflare:workers`. The deployer adds the opt-outs; this checks what wrangler reads.
 */
const assertProcessEnvironmentClosed = (worker: string, flags: unknown): void => {
	const listed: readonly unknown[] = Array.isArray(flags) ? flags : []
	for (const { closed, opened, what } of CLOSED_ENVIRONMENT_FLAGS) {
		if (listed.includes(opened) || !listed.includes(closed)) {
			throw new Error(
				`cloudflare: Worker \`${worker}\` would fill ${what} with the platform's secrets; its \`compatibility_flags\` must carry \`${closed}\` and not \`${opened}\``,
			)
		}
	}
}

const routeHostname = (route: unknown): string | null => {
	const pattern = typeof route === 'string' ? route : field(route, 'pattern')
	if (typeof pattern !== 'string') return null
	const host = pattern.split('/')[0]
	return host === undefined ? null : host.toLowerCase()
}

const assertRoutedHere = (worker: string, config: WranglerConfig, bounds: DeploymentBounds): void => {
	for (const route of entries(config.routes, worker, 'routes')) {
		const host = routeHostname(route)
		if (host === null || !isProxyHost(host) || host !== bounds.domain?.toLowerCase()) {
			throw new Error(`cloudflare: Worker \`${worker}\` routes \`${host ?? '(unreadable)'}\`, which is not this environment's domain`)
		}
	}
}

/**
 * A binding's `configureBinding` writes the generated config after the deployer injected its values, so the config is
 * where a framework variable is checked: present exactly when the platform wrote it, and with the platform's value.
 */
const assertFrameworkVariables = (worker: string, vars: unknown, expected: Readonly<Record<string, string>>): void => {
	if (vars !== undefined && (typeof vars !== 'object' || vars === null || Array.isArray(vars))) {
		throw new Error(`cloudflare: Worker \`${worker}\` emits unreadable \`vars\`, which cannot be checked`)
	}
	const written = Object.keys(vars ?? {}).filter(isFrameworkVariableName)
	for (const name of new Set([...FRAMEWORK_VARIABLE_NAMES, ...Object.keys(expected), ...written])) {
		const actual: unknown = vars === undefined ? undefined : Reflect.get(vars, name)
		if (actual !== expected[name]) {
			throw new Error(`cloudflare: Worker \`${worker}\` sets \`${name}\` to a value Fabrika did not write; it is managed by Fabrika`)
		}
	}
}

/** The proxy's `define` is exactly the manifest the deployer baked: nothing else is substituted into its bundle. */
const assertBakedManifest = (worker: string, define: unknown, expected: string | null): void => {
	const names = typeof define === 'object' && define !== null && !Array.isArray(define) ? Object.keys(define) : null
	const exact = expected === null
		? define === undefined
		: names?.length === 1 && names[0] === PROXY_MANIFEST_DEFINE && field(define, PROXY_MANIFEST_DEFINE) === expected
	if (!exact) {
		throw new Error(`cloudflare: proxy Worker \`${worker}\` does not carry exactly the manifest Fabrika baked into it (\`define\`)`)
	}
}

/** Whether `migration` is exactly `{ tag, new_sqlite_classes: [className] }`. */
const createsOnly = (migration: unknown, tag: string, className: string): boolean => {
	const keys = typeof migration === 'object' && migration !== null ? Object.keys(migration).sort() : []
	const classes = field(migration, 'new_sqlite_classes')
	return keys.join(',') === 'new_sqlite_classes,tag' && field(migration, 'tag') === tag && Array.isArray(classes) && classes.length === 1
		&& classes[0] === className
}

const namesClass = (migration: unknown, className: string): boolean => JSON.stringify(migration).includes(JSON.stringify(className))

/** Whether a config's single binding of `binding` or of `className` is exactly `binding` to `className`, with no `script_name`. */
const bindsOwnObjectOnce = (config: WranglerConfig, worker: string, binding: string, className: string): boolean => {
	const objects = entries(config.durable_objects?.bindings, worker, 'durable_objects.bindings').filter((entry) =>
		field(entry, 'name') === binding || field(entry, 'class_name') === className
	)
	const object = objects[0]
	return objects.length === 1 && field(object, 'name') === binding && field(object, 'class_name') === className
		&& field(object, 'script_name') === undefined
}

/** Whether the config binds the object `binding` or the class `className`, or names the class in a migration. */
const touchesObject = (config: WranglerConfig, worker: string, migrations: readonly unknown[], binding: string, className: string): boolean =>
	entries(config.durable_objects?.bindings, worker, 'durable_objects.bindings').some((entry) =>
		field(entry, 'name') === binding || field(entry, 'class_name') === className
	) || migrations.some((migration) => namesClass(migration, className))

const isPlatformTriggers = (triggers: unknown, crons: readonly string[]): boolean => {
	const keys = typeof triggers === 'object' && triggers !== null ? Object.keys(triggers) : []
	const written = field(triggers, 'crons')
	return keys.length === 1 && Array.isArray(written) && written.length === crons.length && crons.every((cron, index) => written[index] === cron)
}

/**
 * On a release that serves services, the Worker binds `FABRIKA_SERVICE` once to its own `FabrikaService` under the fixed
 * `v0002`, carries `enable_ctx_exports`, and at most the one containers entry the approved contract derives, field for
 * field (ADR-0097 §6). On an older release it binds no such object and names the class in no migration.
 */
const assertServiceRuntime = (worker: string, config: WranglerConfig, migrations: readonly unknown[], service: ServiceRuntime | null): void => {
	const containers = entries(config.containers, worker, 'containers')
	if (service === null) {
		if (touchesObject(config, worker, migrations, CLOUDFLARE_SERVICE_BINDING, CLOUDFLARE_SERVICE_CLASS)) {
			throw new Error(
				`cloudflare: application Worker \`${worker}\` binds \`${CLOUDFLARE_SERVICE_CLASS}\`, which only the platform binds, and only on a release that serves private services`,
			)
		}
		return
	}
	if (!bindsOwnObjectOnce(config, worker, CLOUDFLARE_SERVICE_BINDING, CLOUDFLARE_SERVICE_CLASS)) {
		throw new Error(
			`cloudflare: application Worker \`${worker}\` must bind \`${CLOUDFLARE_SERVICE_BINDING}\` once, to its own \`${CLOUDFLARE_SERVICE_CLASS}\`; the platform writes that binding`,
		)
	}
	if (
		!createsOnly(migrations[1], SERVICE_OBJECT_MIGRATION_TAG, CLOUDFLARE_SERVICE_CLASS)
		|| migrations.slice(2).some((migration) => namesClass(migration, CLOUDFLARE_SERVICE_CLASS))
	) {
		throw new Error(
			`cloudflare: application Worker \`${worker}\` must carry \`${SERVICE_OBJECT_MIGRATION_TAG}\` creating \`${CLOUDFLARE_SERVICE_CLASS}\` right after \`${APPLICATION_OBJECT_MIGRATION.tag}\`, and name the class nowhere else`,
		)
	}
	const flags: unknown = config.compatibility_flags
	const flagged = Array.isArray(flags) ? flags : []
	if (flagged.includes(CTX_EXPORTS_DISABLE_FLAG) || !(flagged.includes(CTX_EXPORTS_FLAG) || ctxExportsByDate(config.compatibility_date))) {
		throw new Error(
			`cloudflare: application Worker \`${worker}\` must have \`ctx.exports\` (\`${CTX_EXPORTS_FLAG}\` before compatibility date ${CTX_EXPORTS_DATE}, and never \`${CTX_EXPORTS_DISABLE_FLAG}\`); its service reaches its egress gate through it`,
		)
	}
	const expected = service.container
	const exact = expected === null ? containers.length === 0 : containers.length === 1 && isDeepStrictEqual(containers[0], { ...expected })
	if (!exact) {
		throw new Error(
			expected === null
				? `cloudflare: application Worker \`${worker}\` declares \`containers\`; only the platform writes one, for a service the contract declares`
				: `cloudflare: application Worker \`${worker}\` must carry exactly the containers entry the platform derives from its contract's service`,
		)
	}
}

/**
 * On a release that has the hub, the Worker binds `FABRIKA_LIVE` once to its own `FabrikaLiveObject` under the fixed
 * `v0003` (ADR-0105). On an older one it binds no such object and names the class in no migration.
 */
const assertLiveRuntime = (worker: string, config: WranglerConfig, migrations: readonly unknown[], live: boolean): void => {
	if (!live) {
		if (touchesObject(config, worker, migrations, CLOUDFLARE_LIVE_BINDING, CLOUDFLARE_LIVE_CLASS)) {
			throw new Error(
				`cloudflare: application Worker \`${worker}\` binds \`${CLOUDFLARE_LIVE_CLASS}\`, which only the platform binds, and only on a release that serves live connections`,
			)
		}
		return
	}
	if (!bindsOwnObjectOnce(config, worker, CLOUDFLARE_LIVE_BINDING, CLOUDFLARE_LIVE_CLASS)) {
		throw new Error(
			`cloudflare: application Worker \`${worker}\` must bind \`${CLOUDFLARE_LIVE_BINDING}\` once, to its own \`${CLOUDFLARE_LIVE_CLASS}\`; the platform writes that binding`,
		)
	}
	if (
		!createsOnly(migrations[2], LIVE_OBJECT_MIGRATION_TAG, CLOUDFLARE_LIVE_CLASS)
		|| migrations.slice(3).some((migration) => namesClass(migration, CLOUDFLARE_LIVE_CLASS))
	) {
		throw new Error(
			`cloudflare: application Worker \`${worker}\` must carry \`${LIVE_OBJECT_MIGRATION_TAG}\` creating \`${CLOUDFLARE_LIVE_CLASS}\` right after \`${SERVICE_OBJECT_MIGRATION_TAG}\`, and name the class nowhere else`,
		)
	}
}

/**
 * A contract application's Worker binds its own object (`FABRIKA_APPLICATION`, the class the generated entry exports)
 * under the one fixed migration, the environment's files bucket, and exactly the platform's cron triggers.
 */
const assertApplicationRuntime = (worker: string, config: WranglerConfig, runtime: ApplicationRuntime): void => {
	if (!bindsOwnObjectOnce(config, worker, CLOUDFLARE_APPLICATION_BINDING, CLOUDFLARE_APPLICATION_CLASS)) {
		throw new Error(
			`cloudflare: application Worker \`${worker}\` must bind \`${CLOUDFLARE_APPLICATION_BINDING}\` once, to its own \`${CLOUDFLARE_APPLICATION_CLASS}\`; the platform writes that binding`,
		)
	}
	const migrations = entries(config.migrations, worker, 'migrations')
	if (
		!createsOnly(migrations[0], APPLICATION_OBJECT_MIGRATION.tag, CLOUDFLARE_APPLICATION_CLASS)
		|| migrations.slice(1).some((migration) => namesClass(migration, CLOUDFLARE_APPLICATION_CLASS))
	) {
		throw new Error(
			`cloudflare: application Worker \`${worker}\` must open its migrations with \`${APPLICATION_OBJECT_MIGRATION.tag}\` creating \`${CLOUDFLARE_APPLICATION_CLASS}\` and name the class nowhere else; a committed \`wrangler.jsonc\` with a history of its own cannot be deployed`,
		)
	}
	assertServiceRuntime(worker, config, migrations, runtime.service)
	assertLiveRuntime(worker, config, migrations, runtime.live)
	const files = entries(config.r2_buckets, worker, 'r2_buckets').filter((entry) => field(entry, 'binding') === CLOUDFLARE_FILES_BINDING)
	if (files.length !== 1 || field(files[0], 'bucket_name') !== runtime.filesBucket) {
		throw new Error(`cloudflare: application Worker \`${worker}\` must bind \`${CLOUDFLARE_FILES_BINDING}\` once, to \`${runtime.filesBucket}\``)
	}
	if (!isPlatformTriggers(config.triggers, runtime.crons)) {
		throw new Error(`cloudflare: application Worker \`${worker}\` sets \`triggers\` the platform did not write; its cron triggers are the platform's`)
	}
}

/**
 * Only the platform binds version metadata: as `FABRIKA_VERSION`, into the application Worker of a release that records
 * a migration bookmark. A config holds one such binding, so an authored one would replace the platform's.
 */
const assertVersionMetadata = (worker: string, binding: unknown, expected: boolean): void => {
	if (binding === undefined && !expected) return
	const keys = typeof binding === 'object' && binding !== null ? Object.keys(binding) : []
	if (expected && keys.length === 1 && field(binding, 'binding') === CLOUDFLARE_VERSION_BINDING) return
	throw new Error(
		expected
			? `cloudflare: Worker \`${worker}\` must bind its version metadata once, as \`${CLOUDFLARE_VERSION_BINDING}\`; the platform writes that binding`
			: `cloudflare: Worker \`${worker}\` binds version metadata, which only the platform binds, on a release that records a migration bookmark`,
	)
}

/**
 * A pinned release's Worker runs the entry the deploy regenerates, and nothing that entry does not export: a hand-written
 * `main` would skip the contract digest check, the hop secret and the framework's scheduling.
 */
const assertGeneratedEntry = (
	worker: string,
	generated: GeneratedConfig,
	cwd: string,
	entry: string,
	{ service, live }: Pick<ApplicationRuntime, 'service' | 'live'>,
): void => {
	const config = generated.config
	const main: unknown = config.main
	if (typeof main !== 'string' || resolve(dirname(resolve(cwd, generated.path)), main) !== entry) {
		throw new Error(
			`cloudflare: application Worker \`${worker}\` runs \`${
				typeof main === 'string' ? main : '(not a string)'
			}\`; on its framework release it runs \`${GENERATED_ENTRY_FILE}\` beside its config, which the deploy regenerates`,
		)
	}
	// `assertServiceRuntime` checks the one containers entry a release that serves services may carry.
	const unexported: readonly ('workflows' | 'containers')[] = service === null ? ['workflows', 'containers'] : ['workflows']
	for (const key of unexported) {
		if (entries(config[key], worker, key).length > 0) {
			throw new Error(`cloudflare: application Worker \`${worker}\` declares \`${key}\`, which the generated entry does not export`)
		}
	}
	const platformObjects = [
		[CLOUDFLARE_APPLICATION_BINDING, CLOUDFLARE_APPLICATION_CLASS],
		...(service === null ? [] : [[CLOUDFLARE_SERVICE_BINDING, CLOUDFLARE_SERVICE_CLASS]]),
		...(live ? [[CLOUDFLARE_LIVE_BINDING, CLOUDFLARE_LIVE_CLASS]] : []),
	]
	const object = entries(config.durable_objects?.bindings, worker, 'durable_objects.bindings').find((binding) =>
		!platformObjects.some(([name]) => field(binding, 'name') === name)
	)
	if (object !== undefined) {
		throw new Error(
			`cloudflare: application Worker \`${worker}\` binds the Durable Object \`${String(field(object, 'name'))}\`; the generated entry exports only ${
				platformObjects.map(([, className]) => `\`${className}\``).join(' and ')
			}`,
		)
	}
}

/**
 * `hyperdrive` and `placement` are the platform's: exactly the environment's Hyperdrive config as `FABRIKA_DATABASE` and
 * Smart Placement on the application Worker of a Postgres environment, and neither anywhere else. An authored entry would
 * bind another database, or one of another application, by its id.
 */
const assertDatabaseRuntime = (worker: string, config: WranglerConfig, database: DatabaseRuntime | null): void => {
	const hyperdrive: unknown = config.hyperdrive
	const placement: unknown = config.placement
	if (database === null) {
		if (hyperdrive !== undefined || placement !== undefined) {
			throw new Error(
				`cloudflare: Worker \`${worker}\` sets \`${
					hyperdrive === undefined ? 'placement' : 'hyperdrive'
				}\`, which only the platform writes, and only into the application Worker of an environment on Postgres`,
			)
		}
		return
	}
	const id = database.hyperdrive.id ?? PENDING_HYPERDRIVE_ID
	const [entry, ...others] = Array.isArray(hyperdrive) ? hyperdrive : []
	const keys = typeof entry === 'object' && entry !== null ? Object.keys(entry).sort().join(',') : ''
	if (others.length > 0 || keys !== 'binding,id' || field(entry, 'binding') !== CLOUDFLARE_DATABASE_BINDING || field(entry, 'id') !== id) {
		throw new Error(
			`cloudflare: application Worker \`${worker}\` must bind exactly its Hyperdrive config \`${database.name}\` as \`${CLOUDFLARE_DATABASE_BINDING}\`; the platform writes that binding`,
		)
	}
	const placementKeys = typeof placement === 'object' && placement !== null ? Object.keys(placement) : []
	if (placementKeys.length !== 1 || field(placement, 'mode') !== SMART_PLACEMENT.mode) {
		throw new Error(`cloudflare: application Worker \`${worker}\` must run with Smart Placement exactly as the platform writes it`)
	}
}

/** An application sets no limit of its own, so the next deploy that writes none returns the Worker to Cloudflare's default. */
const assertLimits = (worker: string, limits: unknown, cpuMs: number | undefined): void => {
	if (limits === undefined && cpuMs === undefined) return
	const keys = typeof limits === 'object' && limits !== null ? Object.keys(limits) : []
	if (cpuMs !== undefined && keys.length === 1 && field(limits, 'cpu_ms') === cpuMs) return
	throw new Error(`cloudflare: Worker \`${worker}\` sets \`limits\` the platform did not write; an app may not configure them`)
}

const isPlatformProxy = (generated: GeneratedConfig, bounds: DeploymentBounds): boolean =>
	bounds.proxy !== null && generated.config.name === bounds.proxy && resolve(bounds.cwd, generated.path) === PROXY_CONFIG_PATH

/**
 * Check the wrangler configs oblaka generated — what `wrangler deploy` reads, whatever objects emitted them — before
 * provisioning and again before the deploy. Only the proxy Worker the deployer built is routed; every other config is
 * an application Worker, and there is exactly one of those.
 */
export const assertGeneratedConfigs = (configs: readonly GeneratedConfig[], bounds: DeploymentBounds): void => {
	if (bounds.platformResources === 'allow') {
		for (const generated of configs) assertRoutedHere(generated.config.name ?? generated.path, generated.config, bounds)
		return
	}
	const names = applicationNames(bounds)
	if (configs.length === 0) {
		throw new Error('cloudflare: oblaka generated no wrangler config, so there is nothing that can be checked')
	}
	const applications = configs.filter((generated) => !isPlatformProxy(generated, bounds))
	if (applications.length > 1) {
		const extra = applications.slice(1).map((generated) => `\`${generated.config.name ?? generated.path}\``).join(', ')
		throw new Error(`cloudflare: config declares Worker ${extra}; only the application Worker and its proxy are deployable`)
	}
	for (const generated of configs) {
		const config = generated.config
		const worker = config.name ?? generated.path
		const keys = isPlatformProxy(generated, bounds) ? PROXY_CONFIG_KEYS : CONFIG_KEYS
		for (const key of Object.keys(config)) {
			if (!keys.has(key)) {
				throw new Error(`cloudflare: Worker \`${worker}\` sets \`${key}\`, which an app may not configure; declare resources in \`bindings\``)
			}
		}
		assertOwnRemote('the Worker is named', config.name, names)
		assertObjectsBindingsOnly(worker, config.durable_objects)
		if (isPlatformProxy(generated, bounds)) assertServices(worker, config, names, 'proxy', {})
		else assertServices(worker, config, names, 'application', bounds.connectors)
		assertResourceBindings(worker, config, names)
		assertBoundedAssets(worker, config.assets)
		assertProcessEnvironmentClosed(worker, config.compatibility_flags)
		if (isPlatformProxy(generated, bounds)) {
			assertDatabaseRuntime(worker, config, null)
			assertLimits(worker, config.limits, undefined)
			assertVersionMetadata(worker, config.version_metadata, false)
			assertRoutedHere(worker, config, bounds)
			assertFrameworkVariables(worker, config.vars, bounds.frameworkVariables.proxy ?? {})
			assertBakedManifest(worker, config.define, bounds.proxyManifest)
			continue
		}
		if (resolve(bounds.cwd, generated.path) === PROXY_CONFIG_PATH) {
			throw new Error(`cloudflare: Worker \`${worker}\` lives in the directory of the proxy Worker the platform builds`)
		}
		assertUnexposed(worker, config)
		assertFrameworkVariables(worker, config.vars, bounds.frameworkVariables.application)
		assertVersionMetadata(worker, config.version_metadata, bounds.application?.version ?? false)
		assertDatabaseRuntime(worker, config, bounds.application?.database ?? null)
		assertLimits(worker, config.limits, bounds.application?.cpuMs)
		if (bounds.application === null) continue
		assertApplicationRuntime(worker, config, bounds.application)
		if (bounds.application.entry !== null) {
			assertGeneratedEntry(worker, generated, bounds.cwd, bounds.application.entry, bounds.application)
		}
	}
}

/** The ids a resource of this generation run was given; a literal id in a config would bind something else by id. */
const assertGeneratedIds = (generation: ConfigGeneration): void => {
	const ids = new Set(generation.resources.map((resource) => resource.id).filter((id) => id !== null))
	for (const generated of generation.configs) {
		const worker = generated.config.name ?? generated.path
		const bound = (kind: string, id: unknown): void => {
			if (typeof id !== 'string' || !ids.has(id)) {
				throw new Error(`cloudflare: Worker \`${worker}\` binds a ${kind} by an id no resource of this deployment declares`)
			}
		}
		for (const entry of entries(generated.config.d1_databases, worker, 'd1_databases')) bound('D1 database', field(entry, 'database_id'))
		for (const entry of entries(generated.config.kv_namespaces, worker, 'kv_namespaces')) bound('KV namespace', field(entry, 'id'))
	}
}

/**
 * Every R2 bucket the configs bind is an R2 resource of the deployment's generation (its declared buckets and the files
 * bucket), which the adoption check saw. No API answers which Workers bind a bucket, so a raw bucket name, perhaps
 * another installation's, cannot be judged by its holders. Checked on the generation and again on the configs oblaka wrote.
 */
export const assertDeclaredBuckets = (configs: readonly GeneratedConfig[], resources: readonly GeneratedResource[]): void => {
	const buckets = new Set(resources.filter((resource) => resource.kind === 'r2_bucket').map((resource) => resource.remote))
	for (const generated of configs) {
		const worker = generated.config.name ?? generated.path
		for (const entry of entries(generated.config.r2_buckets, worker, 'r2_buckets')) {
			const bucket = field(entry, 'bucket_name')
			if (typeof bucket !== 'string' || !buckets.has(bucket)) {
				throw new Error(
					`cloudflare: Worker \`${worker}\` binds R2 bucket \`${
						String(bucket)
					}\`, which no resource of this deployment declares; declare the bucket with \`new R2Bucket()\``,
				)
			}
		}
	}
}

/**
 * A KV namespace titled `<namePrefix><x>-state` is the default state namespace of application id `<x>`, which an operator
 * may register later, after the namespace exists: that application's first deploy would read the records planted in it as
 * its own. The registry cannot list ids not registered yet, so the suffix itself is reserved for oblaka's state.
 */
const assertNoStateNamespaceTitle = (subject: string, remote: string): void => {
	if (!remote.endsWith(STATE_NAMESPACE_SUFFIX)) return
	throw new Error(
		`cloudflare: ${subject} \`${remote}\`, which may be the oblaka state namespace of an application registered later; a KV namespace titled \`…${STATE_NAMESPACE_SUFFIX}\` is reserved for oblaka's state, so rename it`,
	)
}

/**
 * The generation run's checks: every generated config, every resource oblaka would apply by the remote name it adopts
 * (a KV namespace's config carries only its id), and every id-bound binding against the ids the run handed out.
 */
export const assertGeneration = (generation: ConfigGeneration, bounds: DeploymentBounds): void => {
	if (bounds.platformResources === 'refuse') {
		const names = applicationNames(bounds)
		for (const resource of generation.resources) {
			// A Durable Object class lives inside its script and adopts no account-wide name.
			if (resource.kind === 'durable_object') continue
			const subject = `${RESOURCE_LABELS[resource.kind] ?? resource.kind} \`${resource.name}\` becomes`
			assertOwnRemote(subject, resource.remote, names)
			// oblaka reads its state by KV namespace title only; a D1, R2 or queue name ending in the suffix is no state.
			if (resource.kind === 'kv_namespace') assertNoStateNamespaceTitle(subject, resource.remote)
		}
	}
	assertGeneratedConfigs(generation.configs, bounds)
	if (bounds.platformResources === 'refuse') {
		assertGeneratedIds(generation)
		assertDeclaredBuckets(generation.configs, generation.resources)
	}
}

/** The KV namespace oblaka keeps deploy state in is the ONE name it uses verbatim (`KVStateStorage`): no env prefix. */
export const assertStateNamespace = (stateNamespace: string, platformResources: 'refuse' | 'allow'): void => {
	if (platformResources === 'refuse' && PLATFORM_RESOURCE_NAMES.has(stateNamespace)) {
		throw new Error(`cloudflare: state namespace \`${stateNamespace}\` is a Fabrika platform resource and cannot be used by an app`)
	}
}

/** The `assets.directory` of a generated config, relative to the config's own directory, once it has been bounded. */
export const assetDirectory = (generated: GeneratedConfig): string | null => {
	const directory = field(generated.config.assets, 'directory')
	return typeof directory === 'string' && directory !== '' ? directory : null
}
