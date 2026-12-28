// What an application deploy is held to on an installation with a data jurisdiction (ADR-0113): the deployer asks for every
// store inside it, the generated configs must say so, and every store that already exists is read from Cloudflare before
// anything is created. An exception in force lets one existing store stay outside. Without the setting none of this runs.

import { Container, D1Database, type GeneratedConfig, Queue, R2Bucket, Worker, Workflow } from 'oblaka-iac'
import type { GeneratedResource } from './bounds'
import { type DataJurisdiction, WORKERS_LOGS } from './data-jurisdiction'
import { askedIn, isExcepted, judged, type JurisdictionGuard, type JurisdictionReport } from './jurisdiction-guard'
import { type OblakaStateLocation, recordedResources } from './oblaka-state'
import { containerApplications } from './service-ownership'
import { storeLocator } from './store-locator'
import type { WorkerSecretsOptions } from './worker-secrets'

type Bindings = NonNullable<Worker['options']['bindings']>
type AnyBinding = Bindings[string]

/** The declared container, a subclass included, with the placement constraint in the entry it writes. */
class HeldContainer extends Container {
	constructor(private readonly declared: Container, private readonly jurisdiction: DataJurisdiction) {
		super({ ...declared.options, jurisdiction })
	}

	override configureBinding(args: Parameters<Container['configureBinding']>[0]): ReturnType<Container['configureBinding']> {
		const config = this.declared.configureBinding(args)
		const containers = (config.containers ?? []).map((entry) =>
			entry.class_name === this.options.className
				? { ...entry, constraints: { ...entry.constraints, jurisdiction: this.jurisdiction } }
				: entry
		)
		return { ...config, containers }
	}
}

/** One store of the application Worker asked for where `guard` holds it; every other binding as it is. */
const placed = (binding: AnyBinding, remoteEnv: string, guard: JurisdictionGuard): AnyBinding => {
	const at = (kind: string, name: string) => {
		const jurisdiction = askedIn(guard, `${kind}:${remoteEnv}-${name}`)
		return jurisdiction === null ? {} : { jurisdiction }
	}
	if (binding instanceof D1Database) {
		const { jurisdiction: _asked, ...options } = binding.options
		return new D1Database({ ...options, ...at('d1_database', options.name) })
	}
	if (binding instanceof R2Bucket) {
		const { jurisdiction: _asked, ...options } = binding.options
		return new R2Bucket({ ...options, ...at('r2_bucket', options.name) })
	}
	if (binding instanceof Queue) {
		const { jurisdiction: _asked, ...options } = binding.options
		return new Queue({ ...options, ...at('queue', options.name) })
	}
	if (binding instanceof Workflow) {
		const { jurisdiction: _asked, ...options } = binding.options
		return new Workflow({ ...options, ...at('workflow', options.name) })
	}
	if (binding instanceof Container) {
		const jurisdiction = askedIn(guard, `container:${remoteEnv}-${binding.options.name}`)
		return jurisdiction === null ? binding : new HeldContainer(binding, jurisdiction)
	}
	return binding
}

/**
 * The Worker with each of its stores asked for in the jurisdiction, and its logs and traces where they may be kept.
 * Cloudflare keeps neither in one: traces hold the objects' SQL values, so nothing turns them on.
 */
export const heldWorker = (worker: Worker, remoteEnv: string, guard: JurisdictionGuard): Worker => {
	const bindings = Object.entries(worker.options.bindings ?? {}).map(([name, binding]) => [name, placed(binding, remoteEnv, guard)] as const)
	const traces = { enabled: false }
	return new Worker({
		...worker.options,
		observability: isExcepted(guard, WORKERS_LOGS)
			? { ...worker.options.observability, traces }
			: { enabled: false, logs: { enabled: false }, traces },
		bindings: Object.fromEntries(bindings),
	})
}

const field = (entry: unknown, name: string): unknown => typeof entry === 'object' && entry !== null ? Reflect.get(entry, name) : undefined

/** The kinds whose jurisdiction Cloudflare fixes when it creates them. */
const PLACED_KINDS = ['d1_database', 'r2_bucket', 'queue', 'workflow']

/**
 * The generated configs, and every resource the run applies, ask for the jurisdiction. Checked on the generation and on
 * the configs oblaka wrote, before any upload. A KV namespace has none, so it needs an exception.
 */
export const assertHeldGeneration = (
	configs: readonly GeneratedConfig[],
	resources: readonly GeneratedResource[],
	guard: JurisdictionGuard,
): JurisdictionReport => {
	const unheld = (subject: string): Error =>
		new Error(`cloudflare: ${subject} does not follow this installation's data jurisdiction \`${guard.setting.jurisdiction}\``)
	for (const resource of resources) {
		const name = `${resource.kind}:${resource.remote}`
		if (PLACED_KINDS.includes(resource.kind) && resource.jurisdiction !== askedIn(guard, name)) throw unheld(name)
	}
	for (const { config, path } of configs) {
		const worker = config.name ?? path
		const entries: readonly (readonly [string, unknown])[] = [
			...(config.r2_buckets ?? []).map((entry) => [`r2_bucket:${String(entry.bucket_name)}`, field(entry, 'jurisdiction')] as const),
			...(config.workflows ?? []).map((entry) => [`workflow:${entry.name}`, field(entry, 'jurisdiction')] as const),
			...(config.containers ?? []).map((entry) => [`container:${String(entry.name)}`, field(entry.constraints, 'jurisdiction')] as const),
		]
		for (const [name, jurisdiction] of entries) {
			if ((jurisdiction ?? null) !== askedIn(guard, name)) throw unheld(`Worker \`${worker}\` binds ${name}, which`)
		}
		const { observability } = config
		if (observability?.traces?.enabled !== false) throw unheld(`Worker \`${worker}\` may write traces, which`)
		if (!isExcepted(guard, WORKERS_LOGS) && (observability.enabled !== false || observability.logs?.enabled !== false)) {
			throw unheld(`Worker \`${worker}\` may write logs, which`)
		}
	}
	// What Cloudflare reports no place of: outside whenever an exception names it, so an ended one refuses the deploy.
	const named = [...configs.flatMap(({ config }) => (config.containers ?? []).map((entry) => `container:${String(entry.name)}`)), WORKERS_LOGS]
		.filter((name) => guard.setting.exceptions.some(({ resource }) => resource === name))
	const namespaces = resources.flatMap((resource) => resource.kind === 'kv_namespace' ? [`kv_namespace:${resource.remote}`] : [])
	return judged(guard, [...namespaces, ...named].map((name) => [name, null]))
}

const absentStore = (resource: string): Error =>
	new Error(
		`cloudflare: ${resource} has an exception from the data jurisdiction and does not exist, so it would be created outside; delete the exception`,
	)

export interface HeldResourcesInput {
	readonly guard: JurisdictionGuard
	/** Every resource the run applies. */
	readonly resources: readonly GeneratedResource[]
	/** Every queue the configs name, a raw name such as a dead-letter queue's included. */
	readonly queues: readonly string[]
	/** The run's container application, a private service's or the runner's; null without one. */
	readonly container: string | null
	readonly state: OblakaStateLocation
}

/**
 * Before anything is created: every store the run binds, recorded in the deploy's state or not, lies in the jurisdiction or
 * under an exception in force. An exception covers a store that exists outside, never the creation of one.
 */
export async function assertHeldResources(
	options: WorkerSecretsOptions,
	input: HeldResourcesInput,
	signal: AbortSignal,
): Promise<JurisdictionReport> {
	const { guard, container } = input
	if (container !== null && isExcepted(guard, `container:${container}`) && (await containerApplications(options, container, signal)).length === 0) {
		throw absentStore(`container:${container}`)
	}
	const stores = input.resources.filter((resource) => PLACED_KINDS.includes(resource.kind))
	const applied = new Set(stores.map((resource) => `${resource.kind}:${resource.remote}`))
	const named = [...new Set(input.queues)].filter((queue) => !applied.has(`queue:${queue}`))
	if (stores.length === 0 && named.length === 0) return { lines: [], notices: [] }
	const locate = storeLocator(options, await recordedResources(options, input.state, signal), signal)
	const found: (readonly [string, string | null])[] = []
	for (const { kind, remote, name } of stores) {
		const resource = `${kind}:${remote}`
		const located = await locate(kind, remote, name)
		if (isExcepted(guard, resource)) {
			if (located === null) throw absentStore(resource)
			// The run asks for an excepted store in no jurisdiction, so one in another would be created beside it, empty.
			if (located.jurisdiction !== null) {
				const inside = located.jurisdiction === guard.setting.jurisdiction
				throw new Error(
					`cloudflare: ${resource} has an exception from the data jurisdiction and lies in \`${located.jurisdiction}\`; ${
						inside ? 'delete the exception' : 'an exception keeps only a store in no jurisdiction'
					}`,
				)
			}
		}
		if (located !== null) found.push([resource, located.jurisdiction])
	}
	for (const queue of named) {
		const located = await locate('queue', queue, null)
		if (located === null) {
			throw new Error(
				`cloudflare: the queue \`${queue}\` does not exist, and wrangler would create it outside the data jurisdiction; declare it as a resource`,
			)
		}
		found.push([`queue:${queue}`, located.jurisdiction])
	}
	const report = judged(guard, found)
	return {
		...report,
		lines: [`${stores.length + named.length} stores follow the data jurisdiction \`${guard.setting.jurisdiction}\``, ...report.lines],
	}
}
