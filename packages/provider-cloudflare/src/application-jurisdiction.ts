// What an application deploy is held to on an installation with a data jurisdiction (ADR-0113): the deployer asks for every
// store inside it, the generated configs must say so, and every store that already exists is read from Cloudflare before
// anything is created. An exception in force lets one existing store stay outside. Without the setting none of this runs.

import type { AppEnvironment } from '@fabrika/auth-core'
import { D1Database, type GeneratedConfig, Queue, R2Bucket, Worker, Workflow } from 'oblaka-iac'
import { z } from 'zod'
import type { GeneratedResource } from './bounds'
import { servesObjectJurisdiction } from './contract-support'
import { type DataJurisdiction, type DataJurisdictionInForce, judgeJurisdiction } from './data-jurisdiction'
import { OBJECT_JURISDICTION_SINCE } from './jurisdiction-gate'
import { accountUrl, type OblakaStateLocation, recordedResources } from './oblaka-state'
import { accountQueues } from './resource-ownership'
import { containerApplications } from './service-ownership'
import { cloudflareResult, type WorkerSecretsOptions } from './worker-secrets'

/** The setting a deploy runs under and the time its exceptions are judged at, one for the whole run. */
export interface JurisdictionGuard {
	readonly setting: DataJurisdictionInForce
	readonly now: Date
}

const LOGS = 'workers-logs'

/** Whether an exception in force lets `resource` lie outside. */
const isExcepted = ({ setting, now }: JurisdictionGuard, resource: string): boolean =>
	judgeJurisdiction(setting, resource, null, now).kind === 'excepted'

/** The jurisdiction to ask for `resource` in: the installation's, or none while an exception lets it lie outside. */
export const askedIn = (guard: JurisdictionGuard, resource: string): DataJurisdiction | null =>
	isExcepted(guard, resource) ? null : guard.setting.jurisdiction

/** What the deploy relies on: a line for each exception it used, and for those that end soon a notice as well. */
export interface JurisdictionReport {
	readonly lines: readonly string[]
	readonly notices: readonly string[]
}

/** Judge each `[resource, actual jurisdiction]`; every refusal is named at once, so an operator fixes them in one go. */
const judged = ({ setting, now }: JurisdictionGuard, found: readonly (readonly [string, string | null])[]): JurisdictionReport => {
	const verdicts = found.map(([resource, actual]) => judgeJurisdiction(setting, resource, actual, now))
	const refusals = verdicts.flatMap((verdict) => verdict.kind === 'refused' ? [verdict.message] : [])
	if (refusals.length > 0) throw new Error(`cloudflare: ${refusals.join('; ')}`)
	const lines = verdicts.flatMap((verdict) => verdict.kind === 'excepted' ? [verdict.message] : [])
	return { lines, notices: verdicts.flatMap((verdict) => verdict.kind === 'excepted' && verdict.endsSoon ? [verdict.message] : []) }
}

export interface ObjectJurisdictionInput {
	readonly guard: JurisdictionGuard | null
	readonly self: AppEnvironment
	/** The jurisdiction Control records the environment's objects in; absent for none. */
	readonly recorded: DataJurisdiction | undefined
	/** The framework release the application pins; undefined when Control names none. */
	readonly release: string | undefined
	/** The environment keeps its data in Postgres through Hyperdrive, whose place Fabrika cannot read. */
	readonly postgres: boolean
}

/**
 * Refuse a deploy whose object, or whose Postgres database, would lie outside. A release that ignores the jurisdiction is
 * refused for objects recorded in one whatever the setting says now: it would open other, empty objects of the same names.
 */
export const assertObjectJurisdiction = ({ guard, self, recorded, release, postgres }: ObjectJurisdictionInput): JurisdictionReport => {
	if (recorded !== undefined && (release === undefined || !servesObjectJurisdiction(release))) {
		throw new Error(
			`cloudflare: the objects of \`${self.app}@${self.env}\` are in the jurisdiction \`${recorded}\`, and @fabrika/app ${
				release ?? '(a release Control does not name)'
			} cannot reach them there; upgrade it to ${OBJECT_JURISDICTION_SINCE} or later`,
		)
	}
	if (guard === null) return { lines: [], notices: [] }
	return judged(guard, [
		[`durable_object:${self.app}@${self.env}`, recorded ?? null],
		...(postgres ? [[`postgres:${self.app}@${self.env}`, null] as const] : []),
	])
}

type Bindings = NonNullable<Worker['options']['bindings']>
type AnyBinding = Bindings[string]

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
		observability: isExcepted(guard, LOGS)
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
		if (!isExcepted(guard, LOGS) && (observability.enabled !== false || observability.logs?.enabled !== false)) {
			throw unheld(`Worker \`${worker}\` may write logs, which`)
		}
	}
	// What Cloudflare reports no place of: outside whenever an exception names it, so an ended one refuses the deploy.
	const named = [...configs.flatMap(({ config }) => (config.containers ?? []).map((entry) => `container:${String(entry.name)}`)), LOGS]
		.filter((name) => guard.setting.exceptions.some(({ resource }) => resource === name))
	const namespaces = resources.flatMap((resource) => resource.kind === 'kv_namespace' ? [`kv_namespace:${resource.remote}`] : [])
	return judged(guard, [...namespaces, ...named].map((name) => [name, null]))
}

const placedSchema = z.object({ jurisdiction: z.string().nullish() }).passthrough()
const recordedDatabaseSchema = z.object({ id: z.string() }).passthrough()
const databasesSchema = z.array(z.object({ uuid: z.string(), name: z.string() }).passthrough())
const namedSchema = z.object({ name: z.string() }).passthrough()

/** Where buckets are looked for, none first: a bucket there may hold data that one of the same name inside would hide. */
const BUCKET_JURISDICTIONS = [null, 'eu', 'us'] as const

/** Where Cloudflare says a store lies; null when the account holds none of that name. */
type Located = { readonly jurisdiction: string | null } | null

/** Reads one store at a time by kind and remote name; a read that fails or does not parse throws. */
const locator = (options: WorkerSecretsOptions, recorded: ReadonlyMap<string, unknown>, signal: AbortSignal) => {
	let queues: ReturnType<typeof accountQueues> | undefined
	const at = async (what: string, path: string, nullOn?: number): Promise<Located> => {
		const result = await cloudflareResult(options, what, `${accountUrl(options)}${path}`, {
			method: 'GET',
			...(nullOn === undefined ? {} : { nullOn }),
			signal,
		})
		if (nullOn !== undefined && result === null) return null
		const parsed = placedSchema.safeParse(result)
		if (!parsed.success) throw new Error(`cloudflare: ${what}: unexpected response`)
		return { jurisdiction: parsed.data.jurisdiction ?? null }
	}
	return async (kind: string, remote: string, declared: string | null): Promise<Located> => {
		const what = `reading where ${kind}:${remote} lies`
		switch (kind) {
			case 'd1_database': {
				// The database the state records is the one bound: D1 allows two of one name.
				const known = recordedDatabaseSchema.safeParse(declared === null ? undefined : recorded.get(`d1_database:${declared}`))
				let id = known.success ? known.data.id : undefined
				if (id === undefined) {
					const url = `${accountUrl(options)}/d1/database?name=${encodeURIComponent(remote)}`
					const found = databasesSchema.safeParse(await cloudflareResult(options, what, url, { method: 'GET', signal }))
					if (!found.success) throw new Error(`cloudflare: ${what}: unexpected response`)
					id = found.data.find((item) => item.name === remote)?.uuid
				}
				return id === undefined ? null : at(what, `/d1/database/${encodeURIComponent(id)}`)
			}
			case 'r2_bucket': {
				for (const jurisdiction of BUCKET_JURISDICTIONS) {
					const url = `${accountUrl(options)}/r2/buckets/${encodeURIComponent(remote)}`
					const found = await cloudflareResult(options, what, url, { method: 'GET', nullOn: 404, bucketJurisdiction: jurisdiction, signal })
					if (found === null) continue
					if (!namedSchema.safeParse(found).success) throw new Error(`cloudflare: ${what}: unexpected response`)
					return { jurisdiction }
				}
				return null
			}
			case 'queue': {
				queues ??= accountQueues(options, what, signal)
				const queue = (await queues).find((item) => item.queue_name === remote)
				if (queue === undefined) return null
				if (queue.queue_id === undefined) throw new Error(`cloudflare: ${what}: unexpected response`)
				return at(what, `/queues/${encodeURIComponent(queue.queue_id)}`)
			}
			case 'workflow':
				return at(what, `/workflows/${encodeURIComponent(remote)}`, 404)
			default:
				throw new Error(`cloudflare: ${what}: no such kind`)
		}
	}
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
	/** The container application of the run's private service; null without one. */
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
	const locate = locator(options, await recordedResources(options, input.state, signal), signal)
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
