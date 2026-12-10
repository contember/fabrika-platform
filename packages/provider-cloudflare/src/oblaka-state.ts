// oblaka records every resource it created or adopted for a deployment in a KV namespace of the account (`KVStateStorage`
// of `oblaka-iac/src/state.ts`): one JSON value per env, its `resources` keyed `<kind>:<declared name>`. A deploy reads it
// as the installation's own record of what it owns; oblaka saves it even when provisioning fails part way.

import { z } from 'zod'
import { CF_API, cloudflareList, cloudflareResult, type WorkerSecretsOptions } from './worker-secrets'

const namespacesSchema = z.array(z.object({ id: z.string(), title: z.string() }).passthrough())
const bulkSchema = z.object({ values: z.record(z.string(), z.string().nullable()) }).passthrough()
const stateSchema = z.object({ resources: z.record(z.string(), z.unknown()) }).passthrough()

/** Where oblaka keeps a deployment's state: the KV namespace titled `namespace`, under the key `env` (the remote env). */
export interface OblakaStateLocation {
	readonly namespace: string
	readonly env: string
}

export const accountUrl = (options: WorkerSecretsOptions): string => `${CF_API}/accounts/${encodeURIComponent(options.accountId)}`

const parseJson = (text: string): unknown => {
	try {
		return JSON.parse(text)
	} catch {
		return undefined
	}
}

/** The account's KV namespaces, title and id, every page: one missed would read the state or a taken title as absent. */
export async function kvNamespaces(
	options: WorkerSecretsOptions,
	what: string,
	signal: AbortSignal,
): Promise<ReadonlyArray<{ id: string; title: string }>> {
	const url = `${accountUrl(options)}/storage/kv/namespaces`
	const namespaces = namespacesSchema.safeParse(await cloudflareList(options, what, url, signal))
	if (!namespaces.success) throw new Error(`cloudflare: ${what}: unexpected response`)
	return namespaces.data
}

/**
 * The resources the deployment's oblaka state records, keyed `<kind>:<declared name>` as oblaka keys them, each its
 * stored record unparsed. An absent namespace or key records none; a value that is not an oblaka state fails.
 */
export async function recordedResources(
	options: WorkerSecretsOptions,
	state: OblakaStateLocation,
	signal: AbortSignal,
): Promise<ReadonlyMap<string, unknown>> {
	const what = `reading the oblaka state ${state.namespace}`
	const namespace = (await kvNamespaces(options, what, signal)).find((item) => item.title === state.namespace)
	if (namespace === undefined) return new Map()
	const bulkUrl = `${accountUrl(options)}/storage/kv/namespaces/${encodeURIComponent(namespace.id)}/bulk/get`
	const bulk = bulkSchema.safeParse(await cloudflareResult(options, what, bulkUrl, { method: 'POST', json: { keys: [state.env] }, signal }))
	if (!bulk.success) throw new Error(`cloudflare: ${what}: unexpected response`)
	const stored = bulk.data.values[state.env]
	if (stored === undefined || stored === null) return new Map()
	const parsed = stateSchema.safeParse(parseJson(stored))
	if (!parsed.success) throw new Error(`cloudflare: ${what}: not an oblaka state`)
	return new Map(Object.entries(parsed.data.resources))
}
