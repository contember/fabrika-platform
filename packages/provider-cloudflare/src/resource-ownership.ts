// oblaka adopts an existing D1 database, R2 bucket or queue by its remote name when the deployment's state has no record of
// it (a KV namespace it creates, which fails on a taken title). In an account shared with another installation, or with
// resources outside Fabrika, the name proves nothing, so before provisioning a deploy refuses any such resource it does
// not own. It owns one its own oblaka state records (oblaka then uses that record and adopts nothing), or one a Worker
// of the environment that carries the installation's mark already binds: an environment whose state was lost keeps its
// resources, and so does an upgraded installation.

import { z } from 'zod'
import type { GeneratedResource } from './bounds'
import { accountUrl, kvNamespaces, type OblakaStateLocation, recordedResources } from './oblaka-state'
import type { WorkerBinding } from './worker-ownership'
import { cloudflareList, cloudflareResult, type WorkerSecretsOptions } from './worker-secrets'

/** The kinds oblaka adopts or creates by name, and how an error names each. */
const OWNED_KINDS: Readonly<Record<string, string>> = {
	d1_database: 'D1 database',
	kv_namespace: 'KV namespace',
	r2_bucket: 'R2 bucket',
	queue: 'queue',
}

const d1Schema = z.array(z.object({ uuid: z.string(), name: z.string() }).passthrough())
const bucketSchema = z.object({ name: z.string() }).passthrough()
const queuesSchema = z.array(
	z.object({
		queue_id: z.string().optional(),
		queue_name: z.string(),
		consumers: z.array(
			z.object({ script: z.string().optional(), script_name: z.string().optional(), dead_letter_queue: z.string().optional() }).passthrough(),
		).nullish(),
		producers: z.array(z.object({ script: z.string().optional() }).passthrough()).nullish(),
	}).passthrough(),
)
/** A queue of the account, as the queues list answers it. */
export type AccountQueue = z.infer<typeof queuesSchema>[number]

/** Every queue of the account, all pages of the list: one on a page the check skipped would read as absent. */
export async function accountQueues(options: WorkerSecretsOptions, what: string, signal: AbortSignal): Promise<readonly AccountQueue[]> {
	const parsed = queuesSchema.safeParse(await cloudflareList(options, what, `${accountUrl(options)}/queues`, signal))
	if (!parsed.success) throw new Error(`cloudflare: ${what}: unexpected response`)
	return parsed.data
}

const consumerScript = (consumer: NonNullable<AccountQueue['consumers']>[number]): string | undefined => consumer.script ?? consumer.script_name

/** The scripts that consume a queue or produce to it, which is how a queue binding shows on the queue. */
export const queueScripts = (queue: AccountQueue): ReadonlySet<string> =>
	new Set([
		...(queue.consumers ?? []).flatMap((item) => consumerScript(item) ?? []),
		...(queue.producers ?? []).flatMap((item) => item.script ?? []),
	])

/** The scripts that consume a queue of the account with `name` as their dead-letter queue. */
export const deadLetteringScripts = (queues: readonly AccountQueue[], name: string): ReadonlySet<string> =>
	new Set(
		queues.flatMap((queue) => (queue.consumers ?? []).flatMap((item) => item.dead_letter_queue === name ? consumerScript(item) ?? [] : [])),
	)

const d1BindingSchema = z.object({ type: z.literal('d1'), id: z.string().optional(), database_id: z.string().optional() }).passthrough()
const kvBindingSchema = z.object({ type: z.literal('kv_namespace'), namespace_id: z.string() }).passthrough()
const r2BindingSchema = z.object({ type: z.literal('r2_bucket'), bucket_name: z.string() }).passthrough()
const queueBindingSchema = z.object({ type: z.literal('queue'), queue_name: z.string() }).passthrough()

export interface ResourceOwnershipInput {
	/** Every resource the run applies, from the generation checked before any step. */
	readonly resources: readonly GeneratedResource[]
	/** The run's own oblaka state. */
	readonly state: OblakaStateLocation
	/** The bindings of each Worker of the environment that carries the installation's mark (`assertWorkersOwned`). */
	readonly marked: ReadonlyMap<string, readonly WorkerBinding[]>
	/** Resources, keyed `<kind>:<declared name>`, the platform owns by a record of its own (the files bucket Control's pointer names). */
	readonly platformOwned: ReadonlySet<string>
}

/** What the account holds under one remote name: whether it exists, and how a marked Worker would show it bound. */
interface Existing {
	readonly boundBy: (bindings: readonly WorkerBinding[], script: string) => boolean
}

/**
 * Refuse each D1 database, KV namespace, R2 bucket or queue the run would adopt by name although the installation does
 * not own it. A resource the account does not hold is free: oblaka creates it.
 */
export async function assertResourcesOwned(options: WorkerSecretsOptions, input: ResourceOwnershipInput, signal: AbortSignal): Promise<void> {
	const candidates = new Map<string, GeneratedResource>()
	for (const resource of input.resources) {
		const key = `${resource.kind}:${resource.name}`
		if (OWNED_KINDS[resource.kind] === undefined || input.platformOwned.has(key)) continue
		candidates.set(key, resource)
	}
	if (candidates.size === 0) return
	const recorded = await recordedResources(options, input.state, signal)
	const lookup = accountLookup(options, signal)
	for (const [key, resource] of candidates) {
		if (recorded.has(key)) continue
		const existing = await lookup(resource)
		if (existing === null) continue
		if ([...input.marked].some(([script, bindings]) => existing.boundBy(bindings, script))) continue
		throw new Error(
			`cloudflare: the ${
				OWNED_KINDS[resource.kind]
			} \`${resource.remote}\` already exists in the account and this installation does not own it (its state does not record it, and no Worker of this environment that carries its mark binds it); the deploy does not adopt it. Give the resource another name`,
		)
	}
}

const bindsAny = <T>(schema: z.ZodType<T>, bindings: readonly WorkerBinding[], matches: (binding: T) => boolean): boolean =>
	bindings.some((binding) => {
		const parsed = schema.safeParse(binding)
		return parsed.success && matches(parsed.data)
	})

/** Reads the account once per kind that lists, and answers what it holds under a resource's remote name. */
function accountLookup(options: WorkerSecretsOptions, signal: AbortSignal): (resource: GeneratedResource) => Promise<Existing | null> {
	let kv: Promise<ReadonlyArray<{ id: string; title: string }>> | undefined
	let queues: Promise<readonly AccountQueue[]> | undefined
	return async (resource) => {
		const remote = resource.remote
		const what = `reading the ${OWNED_KINDS[resource.kind]} ${remote}`
		switch (resource.kind) {
			case 'd1_database': {
				const url = `${accountUrl(options)}/d1/database?name=${encodeURIComponent(remote)}`
				const found = d1Schema.safeParse(await cloudflareResult(options, what, url, { method: 'GET', signal }))
				if (!found.success) throw new Error(`cloudflare: ${what}: unexpected response`)
				const database = found.data.find((item) => item.name === remote)
				if (database === undefined) return null
				return { boundBy: (bindings) => bindsAny(d1BindingSchema, bindings, (b) => (b.id ?? b.database_id) === database.uuid) }
			}
			case 'kv_namespace': {
				kv ??= kvNamespaces(options, what, signal)
				const namespace = (await kv).find((item) => item.title === remote)
				if (namespace === undefined) return null
				return { boundBy: (bindings) => bindsAny(kvBindingSchema, bindings, (b) => b.namespace_id === namespace.id) }
			}
			case 'r2_bucket': {
				const url = `${accountUrl(options)}/r2/buckets/${encodeURIComponent(remote)}`
				const result = await cloudflareResult(options, what, url, {
					method: 'GET',
					nullOn: 404,
					bucketJurisdiction: resource.jurisdiction,
					signal,
				})
				if (result === null) return null
				if (!bucketSchema.safeParse(result).success) throw new Error(`cloudflare: ${what}: unexpected response`)
				return { boundBy: (bindings) => bindsAny(r2BindingSchema, bindings, (b) => b.bucket_name === remote) }
			}
			case 'queue': {
				queues ??= accountQueues(options, what, signal)
				const queue = (await queues).find((item) => item.queue_name === remote)
				if (queue === undefined) return null
				const scripts = queueScripts(queue)
				return {
					boundBy: (bindings, script) => scripts.has(script) || bindsAny(queueBindingSchema, bindings, (b) => b.queue_name === remote),
				}
			}
			default:
				return null
		}
	}
}
