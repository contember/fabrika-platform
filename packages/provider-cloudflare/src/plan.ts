import type { ProviderDeployPlan, ProviderJobSpec } from '@fabrika/provider-contract'
import { isProxyHost } from '@fabrika/proxy-contract'
import { posix } from 'node:path'
import { Container, D1Database, type GeneratedConfig, KVNamespace, Queue, R2Bucket, ServiceReference, Worker } from 'oblaka-iac'
import { type CloudflareAppConfig, isCloudflareRuntimeRoles } from './authoring'

type RuntimeRoles = NonNullable<CloudflareAppConfig['runtimeRoles']>

export const TRUSTED_RUNTIME_ROLLOUT_UNAVAILABLE =
	'cloudflare: trusted runtime rollout unavailable; bootstrap, private candidate probe and proxy cutover are required'

export interface CloudflareRuntimeGraph {
	readonly proxy: Worker
	readonly trusted: Worker
	readonly generated: Worker
}

export const CLOUDFLARE_DEPLOY_CREDENTIAL_NAMES: ReadonlySet<string> = new Set([
	'CLOUDFLARE_ACCOUNT_ID',
	'CLOUDFLARE_API_TOKEN',
	'FABRIKA_IAM_PROVISIONING_KEY',
	'FABRIKA_RUNNER_KEY',
])

const assertWorkerTree = (root: Worker): void => {
	const visited = new Set<Worker>()
	const active = new Set<Worker>()
	const visit = (worker: Worker): void => {
		if (!(worker instanceof Worker)) throw new Error('cloudflare: graph root must be a native Worker')
		if (active.has(worker)) throw new Error('cloudflare: Worker graph contains a cycle')
		if (visited.has(worker)) throw new Error('cloudflare: Worker graph contains a repeated Worker')
		visited.add(worker)
		active.add(worker)
		for (const value of Object.values(worker.options.bindings ?? {})) {
			if (value instanceof Worker) visit(value)
		}
		active.delete(worker)
	}
	visit(root)
}

export const resolveRuntimeGraph = (root: Worker, roles: RuntimeRoles): CloudflareRuntimeGraph => {
	assertWorkerTree(root)
	if (!isCloudflareRuntimeRoles(roles)) throw new Error('cloudflare: invalid runtimeRoles')
	const trusted = root.options.bindings?.['APP']
	const generated = trusted instanceof Worker ? trusted.options.bindings?.['GENERATED'] : undefined
	if (
		!(trusted instanceof Worker) || !(generated instanceof Worker)
		|| trusted.options.name !== roles.trusted || generated.options.name !== roles.generated
	) throw new Error('cloudflare: runtimeRoles require proxy.APP trusted.GENERATED topology')
	return { proxy: root, trusted, generated }
}

/** Final artifacts only; bootstrap, candidate probing and cutover require a separate rollout coordinator. */
export const orderRuntimeWorkerConfigs = (
	graph: CloudflareRuntimeGraph,
	configs: readonly GeneratedConfig[],
	env: string,
): readonly GeneratedConfig[] => {
	const workers = [graph.generated, graph.trusted, graph.proxy]
	if (configs.length !== workers.length) throw new Error('cloudflare: runtime worker configs do not match the declared graph')
	return workers.map((worker) => {
		const matches = configs.filter((item) => item.config.name === `${env}-${worker.options.name}`)
		const config = matches[0]
		if (matches.length !== 1 || config === undefined || posix.normalize(config.path) !== posix.join(worker.options.dir, 'wrangler.jsonc')) {
			throw new Error('cloudflare: runtime worker configs do not match the declared graph')
		}
		return config
	})
}

export type CloudflareStepKind = 'build' | 'provision-resources' | 'migrate' | 'deploy-worker' | 'reconcile-schema' | 'sync-secrets'

export interface CloudflareJobSpec extends ProviderJobSpec {
	readonly kind: CloudflareStepKind
}

export interface CloudflarePlan extends ProviderDeployPlan {
	readonly steps: readonly CloudflareJobSpec[]
}

export interface MigratableDatabase {
	readonly binding: string
	readonly name: string
}

const migratableDatabaseName = (value: unknown): string | null => {
	if (typeof value !== 'object' || value === null || !('options' in value)) {
		return null
	}
	const { options } = value
	if (typeof options !== 'object' || options === null) {
		return null
	}
	if (!('migrationsDir' in options) || typeof options.migrationsDir !== 'string' || options.migrationsDir === '') {
		return null
	}
	return 'name' in options && typeof options.name === 'string' ? options.name : null
}

export const findMigratableDatabases = (worker: Worker): MigratableDatabase[] => {
	assertWorkerTree(worker)
	const databases: MigratableDatabase[] = []
	const visit = (current: Worker, prefix: string): void => {
		for (const [binding, value] of Object.entries(current.options.bindings ?? {})) {
			const qualifiedBinding = prefix === '' ? binding : `${prefix}.${binding}`
			const name = migratableDatabaseName(value)
			if (name !== null) {
				databases.push({ binding: qualifiedBinding, name })
			}
			if (value instanceof Worker) {
				visit(value, qualifiedBinding)
			}
		}
	}
	visit(worker, '')
	return databases
}

/**
 * Every resource name fabrika's own components declare (control, IAM, Operations, the runner and the
 * installation's oblaka state). oblaka ADOPTS an existing `${env}-${name}`, so a checkout that names
 * one would take over the platform's own Worker, database or bucket.
 */
export const PLATFORM_RESOURCE_NAMES: ReadonlySet<string> = new Set([
	'vozka',
	'vozka-proxy',
	'vozka-runner',
	'vozka-deploy',
	'vozka-deploy-runner',
	'vozka-run-logs',
	'propustka',
	'propustka-worker',
	'propustka-state',
	'operations',
	'operations-proxy',
	'operations-payloads',
	'operations-ingest',
	'operations-ingest-dlq',
])

const namedResource = (value: unknown): { readonly kind: string; readonly name: string } | null => {
	if (value instanceof Worker) return { kind: 'Worker', name: value.options.name }
	if (value instanceof D1Database) return { kind: 'D1 database', name: value.options.name }
	if (value instanceof KVNamespace) return { kind: 'KV namespace', name: value.options.name }
	if (value instanceof R2Bucket) return { kind: 'R2 bucket', name: value.options.name }
	if (value instanceof Queue) return { kind: 'queue', name: value.options.name }
	if (value instanceof Container) return { kind: 'container', name: value.options.name }
	return null
}

/**
 * A `ServiceReference` binds `${env}-${name}` without declaring it, so it never reaches `namedResource`
 * — it is how an app would call the control plane or the runner directly. IAM is the one exception:
 * every app binds `propustka-worker` (`proxy.ts`), which is the platform's intended front door.
 */
const serviceReferenceTarget = (value: unknown): string | null => {
	if (!(value instanceof ServiceReference)) return null
	const target = Reflect.get(value, 'serviceName')
	return typeof target === 'string' && target !== '' ? target : '(unreadable)'
}

const routeHostname = (route: unknown): string | null => {
	const pattern = typeof route === 'string' ? route : typeof route === 'object' && route !== null ? Reflect.get(route, 'pattern') : undefined
	if (typeof pattern !== 'string') return null
	const host = pattern.split('/')[0]
	return host === undefined ? null : host.toLowerCase()
}

const applicationChain = (root: Worker): ReadonlySet<Worker> => {
	const chain = new Set<Worker>()
	let current: unknown = root
	while (current instanceof Worker) {
		chain.add(current)
		current = current.options.bindings?.['APP']
	}
	return chain
}

/**
 * The only `Worker` options an app may set. oblaka's `ResourceProcessor` spreads everything but
 * `dir`/`bindings`/`deleteDurableObjectsOnRemoval` verbatim into the generated wrangler config, so any
 * other key — `services`, `durable_objects`, `r2_buckets`, `build` — binds or runs something the typed
 * `bindings` walk never sees. Fail closed: a new wrangler key is refused until reviewed.
 */
const APP_WORKER_OPTIONS: ReadonlySet<string> = new Set([
	'assets',
	'bindings',
	'compatibility_date',
	'compatibility_flags',
	'deleteDurableObjectsOnRemoval',
	'dir',
	'main',
	'name',
	'observability',
	'preview_urls',
	'routes',
	'triggers',
	'vars',
	'workers_dev',
	// Every other key is deliberately absent: `build` runs a command, the rest bind a resource by raw name.
])

/** Everything wrangler reads out of `assets`. `directory` is the only one that names a path. */
const APP_ASSETS_OPTIONS: ReadonlySet<string> = new Set(['binding', 'directory', 'html_handling', 'not_found_handling', 'run_worker_first'])

/**
 * `assets.directory` is resolved against the generated `wrangler.jsonc`'s own directory and uploaded
 * PUBLICLY: wrangler walks it recursively and ignores only `.assetsignore`/`_redirects`/`_headers`, so
 * `.` on a root `workerDir` would publish the checkout's `.git/config` and the clone token in it.
 */
const isContainedAssetDirectory = (value: unknown): value is string => {
	if (typeof value !== 'string' || value.startsWith('/')) return false
	const segments = value.split('/')
	if (segments.includes('..') || segments.includes('.git')) return false
	return segments.some((segment) => segment !== '' && segment !== '.')
}

/** `assets` is the one raw key that names a path, so it is bounded rather than refused outright. */
const assertBoundedAssets = (worker: Worker): void => {
	const assets: unknown = worker.options.assets
	if (assets === undefined) return
	if (typeof assets !== 'object' || assets === null || Array.isArray(assets)) {
		throw new Error(`cloudflare: Worker \`${worker.options.name}\` sets \`assets\` to something that is not an object`)
	}
	for (const key of Object.keys(assets)) {
		if (!APP_ASSETS_OPTIONS.has(key)) {
			throw new Error(`cloudflare: Worker \`${worker.options.name}\` sets \`assets.${key}\`, which an app may not configure`)
		}
	}
	const directory: unknown = Reflect.get(assets, 'directory')
	if (!isContainedAssetDirectory(directory)) {
		throw new Error(
			`cloudflare: Worker \`${worker.options.name}\` sets \`assets.directory\` to \`${
				typeof directory === 'string' ? directory : '(not a string)'
			}\`; it must be a relative path strictly inside the worker directory, with no \`..\` or \`.git\` segment`,
		)
	}
}

interface PlatformAdoption {
	readonly adopted: string
	readonly platform: string
}

/**
 * Every oblaka resource kind adopts the remote name `${env}-${name}`, and an env name may contain `-`
 * (`ENV_NAME` in `control.ts`), so an app in env `prod-propustka` naming `worker` lands on IAM's
 * `prod-propustka-worker`. Bound the ADOPTED name, which holds wherever the env/name boundary falls.
 */
const platformAdoption = (env: string, name: string): PlatformAdoption | null => {
	const adopted = `${env}-${name}`
	for (const platform of PLATFORM_RESOURCE_NAMES) {
		if (adopted === platform || adopted.endsWith(`-${platform}`)) {
			return { adopted, platform }
		}
	}
	return null
}

export interface AuthoredGraphLimits {
	/** The environment oblaka provisions into. Every remote name is `${env}-${name}`, so the bound is on that. */
	readonly env: string
	/** The one hostname this environment may route; a route on any other host belongs to another app. */
	readonly domain?: string
	/** The KV namespace oblaka keeps this deploy's state in; naming the platform's own would clobber it. */
	readonly stateNamespace: string
	/** Fabrika deploying its own components is the one caller allowed to name a platform resource. */
	readonly platformResources: 'refuse' | 'allow'
	readonly appId?: string
	readonly runtimeRoles?: RuntimeRoles
}

const assertContainedRuntimePath = (value: unknown, label: string, allowDot = false): void => {
	if (
		typeof value !== 'string' || value === '' || value.startsWith('/') || /[\\\s]/.test(value)
		|| [...value].some((char) => {
			const code = char.codePointAt(0) ?? 0
			return code < 0x20 || code === 0x7f
		})
		|| value.split('/').some((part) => part === '..' || part === '.git')
		|| (!allowDot && !value.split('/').some((part) => part !== '' && part !== '.'))
	) throw new Error(`cloudflare: runtime ${label} must be a contained relative path`)
}

const assertNativeRuntimeObject = (value: object, prototype: object, keys: readonly string[]): void => {
	if (Object.getPrototypeOf(value) !== prototype || Reflect.ownKeys(value).some((key) => typeof key !== 'string' || !keys.includes(key))) {
		throw new Error('cloudflare: runtime graph requires native Oblaka resources')
	}
}

const assertIamReference = (value: unknown, entrypoint?: 'IamDataAuthority'): void => {
	if (!(value instanceof ServiceReference)) throw new Error('cloudflare: runtime IAM must reference the platform IAM service')
	assertNativeRuntimeObject(value, ServiceReference.prototype, ['serviceName', 'entrypoint'])
	if (Reflect.get(value, 'serviceName') !== 'propustka-worker' || Reflect.get(value, 'entrypoint') !== entrypoint) {
		throw new Error('cloudflare: runtime IAM must reference the platform IAM service')
	}
}

const assertRuntimeGraph = (graph: CloudflareRuntimeGraph, limits: AuthoredGraphLimits): void => {
	const { proxy, trusted, generated } = graph
	const appId = limits.appId
	if (appId === undefined || !/^[a-z0-9][a-z0-9-]*$/.test(appId)) throw new Error('cloudflare: runtime graph requires an app id')
	if (!/^[a-z0-9-]+$/.test(limits.env)) throw new Error('cloudflare: runtime graph requires a valid environment name')
	const names = new Set<string>()
	const dirs = new Set<string>()
	for (const worker of [proxy, trusted, generated]) {
		assertNativeRuntimeObject(worker, Worker.prototype, ['options'])
		if (!worker.options.name.startsWith(`${appId}-`) || !/^[a-z0-9][a-z0-9-]*$/.test(worker.options.name)) {
			throw new Error('cloudflare: runtime resource name must use the app prefix')
		}
		if (`${limits.env}-${worker.options.name}`.length > 63) throw new Error('cloudflare: adopted runtime Worker name exceeds 63 characters')
		if (names.has(worker.options.name)) throw new Error('cloudflare: runtime Worker names must be distinct')
		names.add(worker.options.name)
		assertContainedRuntimePath(worker.options.dir, 'Worker dir', true)
		assertContainedRuntimePath(worker.options.main, 'Worker main')
		const dir = posix.resolve('/', worker.options.dir)
		if (dirs.has(dir)) throw new Error('cloudflare: runtime Worker directories must be distinct')
		dirs.add(dir)
		for (const name of Object.keys(worker.options.vars ?? {})) {
			if (CLOUDFLARE_DEPLOY_CREDENTIAL_NAMES.has(name)) throw new Error('cloudflare: runtime variables may not contain deployment credentials')
			if (name === 'FABRIKA_DATA_IAM_KEY' && worker !== trusted) throw new Error('cloudflare: FABRIKA_DATA_IAM_KEY belongs only to trusted runtime')
		}
	}
	if (!limits.stateNamespace.startsWith(`${appId}-`)) throw new Error('cloudflare: runtime state namespace must use the app prefix')
	for (const worker of [trusted, generated]) {
		if ((worker.options.routes?.length ?? 0) !== 0 || worker.options.workers_dev !== false || worker.options.preview_urls !== false) {
			throw new Error('cloudflare: trusted and generated Workers must disable routes, workers.dev and preview URLs')
		}
	}
	if (Object.keys(proxy.options.bindings ?? {}).some((key) => key !== 'APP' && key !== 'IAM')) {
		throw new Error('cloudflare: runtime proxy may bind only APP and IAM')
	}
	assertIamReference(proxy.options.bindings?.['IAM'])
	if (Object.keys(trusted.options.bindings ?? {}).some((key) => !['DB', 'IAM', 'IAM_DATA_AUTHORITY', 'GENERATED'].includes(key))) {
		throw new Error('cloudflare: trusted runtime may bind only DB, IAM, IAM_DATA_AUTHORITY and GENERATED')
	}
	const database = trusted.options.bindings?.['DB']
	if (!(database instanceof D1Database)) throw new Error('cloudflare: trusted runtime DB must be a native D1 database')
	assertNativeRuntimeObject(database, D1Database.prototype, ['options'])
	if (!database.options.name.startsWith(`${appId}-`) || !/^[a-z0-9][a-z0-9-]*$/.test(database.options.name)) {
		throw new Error('cloudflare: runtime resource name must use the app prefix')
	}
	if (database.options.migrationsDir !== undefined) assertContainedRuntimePath(database.options.migrationsDir, 'D1 migrations')
	if (trusted.options.bindings?.['IAM'] !== undefined) assertIamReference(trusted.options.bindings['IAM'])
	if (trusted.options.bindings?.['IAM_DATA_AUTHORITY'] !== undefined) {
		assertIamReference(trusted.options.bindings['IAM_DATA_AUTHORITY'], 'IamDataAuthority')
	}
	const bindings = generated.options.bindings ?? {}
	const data = bindings['DATA']
	if (Object.keys(bindings).length !== 1 || !(data instanceof ServiceReference)) {
		throw new Error('cloudflare: generated runtime must bind only DATA')
	}
	assertNativeRuntimeObject(data, ServiceReference.prototype, ['serviceName', 'entrypoint'])
	if (Reflect.get(data, 'serviceName') !== trusted.options.name || Reflect.get(data, 'entrypoint') !== 'Data') {
		throw new Error('cloudflare: generated DATA must reference the trusted Data entrypoint')
	}
	if (Object.keys(generated.options.vars ?? {}).length !== 0 || generated.options.assets !== undefined || generated.options.triggers !== undefined) {
		throw new Error('cloudflare: generated runtime may not declare variables, assets or triggers')
	}
}

/**
 * Refuse an authored graph before any Cloudflare call: the config comes from the checkout and the
 * deploy holds an account-wide token, so the names and routes it may claim are bounded here (ADR-0014).
 */
export const assertAuthoredGraph = (root: Worker, limits: AuthoredGraphLimits): void => {
	assertWorkerTree(root)
	const runtime = limits.runtimeRoles === undefined ? undefined : resolveRuntimeGraph(root, limits.runtimeRoles)
	if (runtime !== undefined) assertRuntimeGraph(runtime, limits)
	const deployable = runtime === undefined ? applicationChain(root) : new Set([runtime.proxy, runtime.trusted, runtime.generated])
	const refuse = limits.platformResources === 'refuse' || runtime !== undefined
	const assertAdoptable = (kind: string, name: string): void => {
		const adoption = refuse ? platformAdoption(limits.env, name) : null
		if (adoption !== null) {
			throw new Error(
				`cloudflare: ${kind} \`${name}\` becomes \`${adoption.adopted}\` on Cloudflare, which would take over the Fabrika platform resource \`${adoption.platform}\``,
			)
		}
	}
	const visit = (worker: Worker): void => {
		for (const key of refuse ? Object.keys(worker.options) : []) {
			if (!APP_WORKER_OPTIONS.has(key)) {
				throw new Error(
					`cloudflare: Worker \`${worker.options.name}\` sets \`${key}\`, which an app may not configure; declare resources in \`bindings\``,
				)
			}
		}
		if (refuse) {
			assertBoundedAssets(worker)
		}
		for (const route of worker.options.routes ?? []) {
			const host = routeHostname(route)
			if (host === null || !isProxyHost(host) || host !== limits.domain?.toLowerCase()) {
				throw new Error(`cloudflare: Worker \`${worker.options.name}\` routes \`${host ?? '(unreadable)'}\`, which is not this environment's domain`)
			}
		}
		for (const value of Object.values(worker.options.bindings ?? {})) {
			const resource = namedResource(value)
			if (resource !== null) {
				assertAdoptable(resource.kind, resource.name)
			}
			const service = serviceReferenceTarget(value)
			if (service !== null && refuse && service !== 'propustka-worker') {
				if (service === '(unreadable)') {
					throw new Error('cloudflare: service binding to `(unreadable)` cannot be checked against the Fabrika platform services')
				}
				assertAdoptable('service binding to', service)
			}
			if (value instanceof Worker) {
				if (!deployable.has(value)) {
					throw new Error(`cloudflare: config declares Worker \`${value.options.name}\`; only the application Worker and its proxy are deployable`)
				}
				visit(value)
			}
		}
	}
	assertAdoptable('Worker', root.options.name)
	// The state namespace is the ONE name oblaka uses verbatim (`KVStateStorage`), so no env prefix applies.
	if (refuse && PLATFORM_RESOURCE_NAMES.has(limits.stateNamespace)) {
		throw new Error(`cloudflare: state namespace \`${limits.stateNamespace}\` is a Fabrika platform resource and cannot be used by an app`)
	}
	visit(root)
}

export interface CloudflarePlanInput {
	readonly appId: string
	readonly env: string
}

export const buildPlan = (
	config: CloudflareAppConfig,
	input: CloudflarePlanInput,
	worker: Worker,
): CloudflarePlan => {
	if (config.runtimeRoles !== undefined) throw new Error(TRUSTED_RUNTIME_ROLLOUT_UNAVAILABLE)
	const steps: CloudflareJobSpec[] = []
	let previous: string | undefined

	const add = (spec: Omit<CloudflareJobSpec, 'dependsOn'>): void => {
		steps.push(previous === undefined ? spec : { ...spec, dependsOn: [previous] })
		previous = spec.id
	}

	if (config.pipeline?.build !== undefined) {
		add({ id: 'build', kind: 'build', description: `Build the Worker (\`${config.pipeline.build}\`)` })
	}

	add({ id: 'provision-resources', kind: 'provision-resources', description: 'Provision Cloudflare resources via oblaka' })

	for (const database of findMigratableDatabases(worker)) {
		add({ id: `migrate:${database.binding}`, kind: 'migrate', description: `Apply D1 migrations for \`${database.binding}\` (${database.name})` })
	}

	add({ id: 'deploy-worker', kind: 'deploy-worker', description: 'Deploy the Worker (`wrangler deploy`)' })

	if (config.schema !== undefined) {
		add({ id: 'reconcile-schema', kind: 'reconcile-schema', description: 'Report the authz schema for the control plane to reconcile into IAM' })
	}

	if (config.pipeline?.secrets !== undefined && config.pipeline.secrets.length > 0) {
		add({ id: 'sync-secrets', kind: 'sync-secrets', description: `Sync ${config.pipeline.secrets.length} secret(s) via \`wrangler secret put\`` })
	}

	return { appId: input.appId, env: input.env, steps }
}
