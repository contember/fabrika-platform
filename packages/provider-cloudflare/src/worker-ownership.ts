// `wrangler deploy` uploads over any script of the same name, so an application deploy first reads each Worker it would
// upload from the account and refuses one this installation does not own. The name proves nothing in a shared account:
// another installation, or a Worker outside Fabrika, may hold it. Ownership is read from the script itself, or from the
// installation's own oblaka state, which records a Worker oblaka created before any deploy wrote the mark on it.

import { FABRIKA_IAM_ISSUER } from '@fabrika/auth-core'
import { z } from 'zod'
import { CF_API, cloudflareResult, scriptUrl, type WorkerSecretsOptions } from './worker-secrets'

const settingsSchema = z.object({ bindings: z.array(z.object({ type: z.string(), name: z.string() }).passthrough()) }).passthrough()
const plainTextSchema = z.object({ type: z.literal('plain_text'), name: z.string(), text: z.string() }).passthrough()
const namespacesSchema = z.array(z.object({ id: z.string(), title: z.string() }).passthrough())
const bulkSchema = z.object({ values: z.record(z.string(), z.string().nullable()) }).passthrough()
const stateSchema = z.object({ resources: z.record(z.string(), z.unknown()) }).passthrough()
const recordedWorkerSchema = z.object({ id: z.string().min(1), name: z.string() }).passthrough()
const workerSchema = z.object({ id: z.string(), name: z.string() }).passthrough()

/** Where oblaka keeps the installation's state for the run: the KV namespace titled `namespace`, under the key `env`. */
export interface OblakaStateLocation {
	readonly namespace: string
	readonly env: string
}

const accountUrl = (options: WorkerSecretsOptions): string => `${CF_API}/accounts/${encodeURIComponent(options.accountId)}`

const parseJson = (text: string): unknown => {
	try {
		return JSON.parse(text)
	} catch {
		return undefined
	}
}

/** The Workers the installation's oblaka state records, by remote name to id. An absent namespace or key records none. */
async function recordedWorkers(options: WorkerSecretsOptions, state: OblakaStateLocation, signal: AbortSignal): Promise<ReadonlyMap<string, string>> {
	const what = `reading the oblaka state ${state.namespace}`
	const listUrl = `${accountUrl(options)}/storage/kv/namespaces?per_page=1000`
	const namespaces = namespacesSchema.safeParse(await cloudflareResult(options, what, listUrl, { method: 'GET', signal }))
	if (!namespaces.success) throw new Error(`cloudflare: ${what}: unexpected response`)
	const namespace = namespaces.data.find((item) => item.title === state.namespace)
	if (namespace === undefined) return new Map()
	const bulkUrl = `${accountUrl(options)}/storage/kv/namespaces/${encodeURIComponent(namespace.id)}/bulk/get`
	const bulk = bulkSchema.safeParse(await cloudflareResult(options, what, bulkUrl, { method: 'POST', json: { keys: [state.env] }, signal }))
	if (!bulk.success) throw new Error(`cloudflare: ${what}: unexpected response`)
	const stored = bulk.data.values[state.env]
	if (stored === undefined || stored === null) return new Map()
	const parsed = stateSchema.safeParse(parseJson(stored))
	if (!parsed.success) throw new Error(`cloudflare: ${what}: not an oblaka state`)
	const workers = new Map<string, string>()
	for (const [key, value] of Object.entries(parsed.data.resources)) {
		if (!key.startsWith('worker:')) continue
		const worker = recordedWorkerSchema.safeParse(value)
		if (worker.success) workers.set(worker.data.name, worker.data.id)
	}
	return workers
}

/** Whether the Worker `id` exists under the name `script`: a recorded id that is gone, or names another Worker, proves nothing. */
async function workerHasId(options: WorkerSecretsOptions, script: string, id: string, signal: AbortSignal): Promise<boolean> {
	const what = `reading the Worker ${script}`
	const url = `${accountUrl(options)}/workers/workers/${encodeURIComponent(id)}`
	const result = await cloudflareResult(options, what, url, { method: 'GET', nullOn: 404, signal })
	if (result === null) return false
	const worker = workerSchema.safeParse(result)
	if (!worker.success) throw new Error(`cloudflare: ${what}: unexpected response`)
	return worker.data.id === id && worker.data.name === script
}

/**
 * Refuse each of `scripts` that exists in the account and that this installation does not own. It owns one that carries
 * its mark, the plain variable `FABRIKA_IAM_ISSUER` holding `issuer`, which every application Worker and proxy it
 * deployed carries and no Worker of another installation or outside Fabrika does; or one that carries no such variable
 * at all and that its oblaka state (`state`) records under this name and id, which is how a Worker oblaka created for a
 * deploy that failed before uploading it is known. A missing script is free; without an issuer no mark is this
 * installation's.
 */
export async function assertWorkersOwned(
	options: WorkerSecretsOptions,
	issuer: string,
	scripts: readonly string[],
	state: OblakaStateLocation,
	signal: AbortSignal,
): Promise<void> {
	let recorded: ReadonlyMap<string, string> | undefined
	for (const script of scripts) {
		const what = `reading the settings of ${script}`
		const result = await cloudflareResult(options, what, `${scriptUrl(options, script)}/settings`, { method: 'GET', nullOn: 404, signal })
		if (result === null) continue
		const settings = settingsSchema.safeParse(result)
		if (!settings.success) throw new Error(`cloudflare: ${what}: unexpected response`)
		const marks = settings.data.bindings
			.map((binding) => plainTextSchema.safeParse(binding))
			.flatMap((parsed) => parsed.success && parsed.data.name === FABRIKA_IAM_ISSUER ? [parsed.data.text] : [])
		if (issuer !== '' && marks.length === 1 && marks[0] === issuer) continue
		// The state proves only a Worker no deploy has marked yet: two installations without a prefix share one state
		// namespace, so a record never outweighs another installation's mark.
		if (settings.data.bindings.some((binding) => binding.name === FABRIKA_IAM_ISSUER)) throw notOwned(script)
		recorded ??= await recordedWorkers(options, state, signal)
		const id = recorded.get(script)
		if (id !== undefined && await workerHasId(options, script, id, signal)) continue
		throw notOwned(script)
	}
}

const notOwned = (script: string): Error =>
	new Error(
		`cloudflare: the Worker ${script} already exists in the account and this installation does not own it (it carries no ${FABRIKA_IAM_ISSUER} of this installation, and the installation's state does not record it unmarked); the deploy does not take it over. Give the application another id or environment`,
	)
