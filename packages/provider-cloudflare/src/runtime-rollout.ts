import { assertRuntimeRolloutRecord, createRuntimeRolloutExecution, RUNTIME_ROLLOUT_STEPS } from './runtime-rollout-coordinator'
import { canonical, object, parseRecord, refuse } from './runtime-rollout-native-http'
export {
	createD1RuntimeRolloutCustody,
	createNativeRuntimeDeployment,
	RUNTIME_ROLLOUT_CUSTODY_SQL,
	RUNTIME_ROLLOUT_PROXY_OWNERSHIP_SQL,
} from './runtime-rollout-native-http'
export type {
	NativeRuntimeDeploymentOptions,
	NativeSerializedProxyActivationInput,
	NativeSerializedProxyActivator,
} from './runtime-rollout-native-http'
import type { ProviderDeploySession, TypedProviderRun } from '@fabrika/provider-contract'
import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { D1Database as NativeD1, ServiceReference, Worker } from 'oblaka-iac'
import type { CloudflareAppConfig } from './authoring'
import type { CloudflareArtifact, CloudflareTarget } from './codec'
import type { CloudflareRuntimeGraph } from './plan'
import { assertAuthoredGraph, resolveRuntimeGraph, TRUSTED_RUNTIME_ROLLOUT_UNAVAILABLE } from './plan'
import type {
	CandidateRegistration,
	NativeRuntimeDeployment,
	NativeWorkerArtifact,
	RolloutIntent,
	RuntimeRolloutCustody,
	RuntimeRolloutRecipe,
} from './runtime-rollout-contract'

export type * from './runtime-rollout-contract'

type RolloutRun = TypedProviderRun<CloudflareTarget, CloudflareArtifact>

export interface RuntimeRolloutInput {
	readonly config: CloudflareAppConfig
	readonly graph: CloudflareRuntimeGraph
	readonly directory: string
	readonly run: RolloutRun
}

export interface RuntimeRolloutCollaborators {
	/** Operator compiler/registry closure, never a value supplied by the checkout or model. */
	prepare(input: RuntimeRolloutInput): Promise<RuntimeRolloutRecipe>
	prepareBootstrap?(trusted: NativeWorkerArtifact, registration: CandidateRegistration): Promise<NativeWorkerArtifact>
	readonly custody: RuntimeRolloutCustody
	readonly deployment: NativeRuntimeDeployment
}

export function assertRuntimeRolloutCollaborators(ports: RuntimeRolloutCollaborators): void {
	if (
		ports === null || typeof ports !== 'object' || typeof ports.prepare !== 'function' || typeof ports.custody?.claim !== 'function'
		|| (ports.prepareBootstrap !== undefined && typeof ports.prepareBootstrap !== 'function')
		|| typeof ports.custody?.compareAndSet !== 'function'
		|| typeof ports.deployment?.createDataset !== 'function' || typeof ports.deployment?.initializeDataset !== 'function'
		|| typeof ports.deployment?.deployCandidate !== 'function' || typeof ports.deployment?.verifyCandidate !== 'function'
		|| typeof ports.deployment?.selectProxy !== 'function'
	) throw new Error(TRUSTED_RUNTIME_ROLLOUT_UNAVAILABLE)
}

export const runtimeDigest = (value: string): string => createHash('sha256').update(value).digest('hex')

async function containedFile(root: string, path: string): Promise<string> {
	const absolute = resolve(root, path)
	const suffix = relative(resolve(root), absolute)
	if (isAbsolute(path) || suffix === '' || suffix.startsWith(`..${sep}`) || suffix === '..' || path.split(/[\\/]/).includes('.git')) {
		throw refuse('artifact path escapes checkout')
	}
	let current = resolve(root)
	if ((await lstat(current)).isSymbolicLink()) throw refuse('artifact root is a symlink')
	for (const segment of suffix.split(sep)) {
		current = resolve(current, segment)
		const stat = await lstat(current)
		if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) throw refuse('artifact contains a link or special file')
	}
	const stat = await lstat(absolute)
	if (!stat.isFile() || stat.size > 10_000_000) throw refuse('artifact is not a bounded file')
	return readFile(absolute, 'utf8')
}

async function assertRuntimeDirectory(input: RuntimeRolloutInput): Promise<void> {
	const root = resolve(input.run.cwd)
	const suffix = relative(root, resolve(input.directory))
	if (isAbsolute(suffix) || suffix === '..' || suffix.startsWith(`..${sep}`) || suffix.split(sep).includes('.git')) {
		throw refuse('runtime directory escapes checkout')
	}
	let path = root
	for (const segment of ['', ...suffix.split(sep)]) {
		path = resolve(path, segment)
		const stat = await lstat(path)
		if (!stat.isDirectory() || stat.isSymbolicLink()) throw refuse('runtime directory contains a link or special file')
	}
}

const remoteName = (env: string, worker: Worker): string => `${env}-${worker.options.name}`

async function artifact(
	input: RuntimeRolloutInput,
	worker: Worker,
	role: NativeWorkerArtifact['role'],
	files: { readonly configPath: string; readonly modulePath: string },
	datasetName: string,
	priorVersion: string | null = null,
): Promise<NativeWorkerArtifact> {
	const { bindings, dir, ...options } = worker.options
	const config: Record<string, unknown> = { ...options, name: remoteName(input.run.env, worker), main: './index.js' }
	const services: Array<{ binding: string; service: string; entrypoint?: string }> = []
	for (const [binding, resource] of Object.entries(bindings)) {
		if (resource instanceof Worker) services.push({ binding, service: remoteName(input.run.env, resource) })
		else if (resource instanceof ServiceReference) {
			const rendered = resource.configureBinding({ config: {}, binding, env: input.run.env })
			for (const service of rendered.services ?? []) {
				services.push({
					binding: service.binding,
					service: service.service,
					...(service.entrypoint === undefined ? {} : { entrypoint: service.entrypoint }),
				})
			}
		} else if (resource instanceof NativeD1) {
			config.d1_databases = [{
				binding,
				database_name: datasetName,
				database_id: datasetName,
				...(resource.options.migrationsDir === undefined ? {} : { migrations_dir: resource.options.migrationsDir }),
			}]
		} else throw refuse('unsupported artifact resource')
	}
	if (services.length > 0) config.services = services
	// Only the exact single-module compiler output is accepted; no Wrangler build or implicit asset upload may run here.
	const supported = new Set([
		'name',
		'main',
		'compatibility_date',
		'compatibility_flags',
		'routes',
		'workers_dev',
		'preview_urls',
		'vars',
		'services',
		'd1_databases',
	])
	if (Object.keys(config).some((key) => !supported.has(key))) throw refuse('unsupported artifact option; compiler integration required')
	const actual: unknown = JSON.parse(await containedFile(input.directory, files.configPath))
	if (canonical(actual) !== canonical(config)) throw refuse('on-disk Wrangler config differs from the approved native graph')
	if (resolve(input.directory, files.configPath) !== resolve(input.directory, dir, 'wrangler.jsonc')) {
		throw refuse('config path differs from native graph')
	}
	if (resolve(input.directory, files.modulePath) !== resolve(input.directory, dir, 'index.js')) {
		throw refuse('compiled module path differs from native graph')
	}
	const source = await containedFile(input.directory, files.modulePath)
	if (typeof config.compatibility_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(config.compatibility_date)) {
		throw refuse('compatibility date is required')
	}
	const variables: Record<string, string> = {}
	for (const [name, value] of Object.entries(worker.options.vars ?? {})) {
		if (typeof value !== 'string') throw refuse('runtime variables must be strings')
		variables[name] = value
	}
	return Object.freeze({
		role,
		name: remoteName(input.run.env, worker),
		module: 'index.js',
		source,
		digest: runtimeDigest(source),
		compatibilityDate: config.compatibility_date,
		compatibilityFlags: [...worker.options.compatibility_flags],
		services,
		variables,
		databaseName: role === 'bootstrap' || role === 'trusted' ? datasetName : null,
		priorVersion,
	})
}

export async function openRuntimeRollout(input: RuntimeRolloutInput, ports: RuntimeRolloutCollaborators): Promise<ProviderDeploySession> {
	assertRuntimeRolloutCollaborators(ports)
	const steps = RUNTIME_ROLLOUT_STEPS
	let prepared: ReturnType<typeof createRuntimeRolloutExecution> | undefined
	return {
		plan: {
			appId: input.run.appId,
			env: input.run.env,
			steps: steps.map((id, index) => ({ id, kind: id, description: id, ...(index === 0 ? {} : { dependsOn: [steps[index - 1]!] }) })),
		},
		execute: async (stepId) => {
			if (input.run.signal.aborted) throw refuse('cancelled')
			const index = steps.indexOf(stepId)
			if (index < 0) throw refuse('unknown rollout step')
			if (index === 0) {
				if (prepared !== undefined) return
				await assertRuntimeDirectory(input)
				const recipe = structuredClone(await ports.prepare(input))
				await assertRuntimeDirectory(input)
				const roles = input.config.runtimeRoles
				if (roles === undefined) throw refuse('runtime roles are required')
				assertAuthoredGraph(input.graph.proxy, {
					env: input.run.env,
					appId: input.run.appId,
					runtimeRoles: roles,
					...(input.run.domain === undefined ? {} : { domain: input.run.domain }),
					stateNamespace: input.run.target.stateNamespace ?? `${input.config.id}-state`,
					platformResources: 'refuse',
				})
				const declared = resolveRuntimeGraph(input.graph.proxy, roles)
				if (declared.trusted !== input.graph.trusted || declared.generated !== input.graph.generated) {
					throw refuse('candidate graph differs from declared roles')
				}
				if (
					!/^[a-z0-9][a-z0-9-]{0,31}$/.test(recipe.revision) || !/^[a-f0-9]{64}$/.test(recipe.sourceDigest) || !recipe.operation
					|| !recipe.expectedProxyVersion
				) throw refuse('invalid immutable rollout identity')
				const { trusted, generated, proxy } = input.graph
				const database = trusted.options.bindings.DB
				if (!(database instanceof NativeD1)) throw refuse('missing trusted dataset')
				const datasetName = `${input.run.env}-${database.options.name}`
				if ([trusted.options.name, generated.options.name, database.options.name].some((name) => !name.endsWith(`-${recipe.revision}`))) {
					throw refuse('candidate resources must be revision-specific')
				}
				const [gen, full, proxyArtifact] = await Promise.all([
					artifact(input, generated, 'generated', recipe.generated, datasetName),
					artifact(input, trusted, 'trusted', recipe.trusted, datasetName),
					artifact(input, proxy, 'proxy', recipe.proxy, datasetName, recipe.expectedProxyVersion),
				])
				let boot: NativeWorkerArtifact
				if (ports.prepareBootstrap === undefined) {
					const bootstrap = new Worker({ ...trusted.options, dir: dirname(recipe.bootstrap.configPath), vars: {}, bindings: { DB: database } })
					boot = await artifact(input, bootstrap, 'bootstrap', recipe.bootstrap, datasetName)
				} else {
					boot = structuredClone(await ports.prepareBootstrap(structuredClone(full), structuredClone(recipe.registration)))
					if (
						typeof boot.source !== 'string' || new TextEncoder().encode(boot.source).byteLength > 10_000_000
						|| runtimeDigest(boot.source) !== recipe.registration.bootstrapDigest
						|| canonical(boot) !== canonical({
								role: 'bootstrap',
								name: full.name,
								module: full.module,
								source: boot.source,
								digest: recipe.registration.bootstrapDigest,
								compatibilityDate: full.compatibilityDate,
								compatibilityFlags: full.compatibilityFlags,
								services: [],
								variables: {},
								databaseName: datasetName,
								priorVersion: null,
							})
					) throw refuse('prepared bootstrap differs from registered native artifact')
				}
				const artifacts = [boot, gen, full, proxyArtifact]
				if (
					boot === undefined || gen === undefined || full === undefined || canonical(recipe.registration) !== canonical({
							revision: recipe.revision,
							logicalDatasetId: recipe.registration.logicalDatasetId,
							datasetName,
							actionModelDigest: recipe.registration.actionModelDigest,
							bootstrapDigest: boot.digest,
							trustedDigest: full.digest,
							generatedDigest: gen.digest,
							iamGeneration: recipe.registration.iamGeneration,
						})
					|| !/^[a-f0-9]{64}$/.test(recipe.registration.actionModelDigest) || !recipe.registration.iamGeneration
				) throw refuse('compiler output is not registered for candidate preview authority')
				const migrations = await Promise.all(recipe.migrations.map(async (migration) => {
					if (
						database.options.migrationsDir === undefined
						|| !resolve(input.directory, migration.path).startsWith(
							`${resolve(input.directory, trusted.options.dir, database.options.migrationsDir)}${sep}`,
						)
					) throw refuse('migration path differs from native dataset recipe')
					const sql = await containedFile(input.directory, migration.path)
					if (runtimeDigest(sql) !== migration.digest) throw refuse('migration digest mismatch')
					return sql
				}))
				const secrets: Record<string, string> = {}
				for (const name of input.config.pipeline?.secrets ?? []) {
					const value = input.run.secrets[name]
					if (value === undefined) throw refuse('missing trusted secret')
					secrets[name] = value
				}
				const intent: RolloutIntent = {
					logicalDatasetId: recipe.registration.logicalDatasetId,
					accountId: input.run.target.accountId,
					proxyName: remoteName(input.run.env, proxy),
					scope: `${input.run.target.accountId}/${input.run.appId}/${input.run.env}`,
					operation: recipe.operation,
					revision: recipe.revision,
					fingerprint: runtimeDigest(canonical({ recipe, artifacts, migrations, secrets })),
					trustedName: full.name,
					generatedName: gen.name,
					datasetName,
					expectedProxyVersion: recipe.expectedProxyVersion,
				}
				if (input.run.dryRun) {
					input.run.events.log('  [dry-run] validated immutable candidate artifacts; no rollout effects')
					return
				}
				const record = parseRecord(await ports.custody.claim(intent))
				const executionRecipe = {
					registration: recipe.registration,
					bootstrap: boot,
					generated: gen,
					trusted: full,
					proxy: proxyArtifact,
					migrations,
					secrets,
				}
				assertRuntimeRolloutRecord(record, intent, executionRecipe)
				if (record.pending) throw refuse('remote effect outcome unknown; reconciliation required, predecessor retained')
				prepared = createRuntimeRolloutExecution(intent, executionRecipe, record, ports, input.run.signal)
				return
			}
			if (input.run.dryRun) return
			if (prepared === undefined) throw refuse('prepare-candidate must run first')
			await prepared.execute(index)
		},
	}
}
