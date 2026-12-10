// `wrangler deploy` uploads over any script of the same name, so an application deploy first reads each Worker it would
// upload from the account and refuses one this installation does not own. The name proves nothing in a shared account:
// another installation, or a Worker outside Fabrika, may hold it. Ownership is read from the script itself, or from the
// installation's own oblaka state, which records a Worker oblaka created before any deploy wrote the mark on it.

import { FABRIKA_IAM_ISSUER } from '@fabrika/auth-core'
import { z } from 'zod'
import { accountUrl, type OblakaStateLocation, recordedResources } from './oblaka-state'
import { cloudflareResult, scriptUrl, type WorkerSecretsOptions } from './worker-secrets'

const bindingSchema = z.object({ type: z.string(), name: z.string() }).passthrough()
const settingsSchema = z.object({ bindings: z.array(bindingSchema) }).passthrough()
const plainTextSchema = z.object({ type: z.literal('plain_text'), name: z.string(), text: z.string() }).passthrough()
const recordedWorkerSchema = z.object({ id: z.string().min(1), name: z.string() }).passthrough()
const workerSchema = z.object({ id: z.string(), name: z.string() }).passthrough()

/** A binding of a Worker's current version, as its settings answer it: its type and name, and the fields of its kind. */
export type WorkerBinding = z.infer<typeof bindingSchema>

/** The Workers the installation's oblaka state records, by remote name to id. */
async function recordedWorkers(options: WorkerSecretsOptions, state: OblakaStateLocation, signal: AbortSignal): Promise<ReadonlyMap<string, string>> {
	const workers = new Map<string, string>()
	for (const [key, value] of await recordedResources(options, state, signal)) {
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

/** Whose mark a Worker carries: this installation's, another installation's, or none (outside Fabrika, or not marked yet). */
export type WorkerMark = 'own' | 'foreign' | 'unmarked'

/**
 * The bindings of the Worker `script` and whose mark it carries, or null when the account holds no such script. The mark
 * is the plain variable `FABRIKA_IAM_ISSUER`: holding `issuer`, it is this installation's; any other binding of that name
 * is another installation's. Without an issuer no mark is this installation's.
 */
export async function readWorker(
	options: WorkerSecretsOptions,
	issuer: string,
	script: string,
	signal: AbortSignal,
): Promise<{ readonly mark: WorkerMark; readonly bindings: readonly WorkerBinding[] } | null> {
	const what = `reading the settings of ${script}`
	const result = await cloudflareResult(options, what, `${scriptUrl(options, script)}/settings`, { method: 'GET', nullOn: 404, signal })
	if (result === null) return null
	const settings = settingsSchema.safeParse(result)
	if (!settings.success) throw new Error(`cloudflare: ${what}: unexpected response`)
	const bindings = settings.data.bindings
	const marks = bindings
		.map((binding) => plainTextSchema.safeParse(binding))
		.flatMap((parsed) => parsed.success && parsed.data.name === FABRIKA_IAM_ISSUER ? [parsed.data.text] : [])
	if (issuer !== '' && marks.length === 1 && marks[0] === issuer) return { mark: 'own', bindings }
	return { mark: bindings.some((binding) => binding.name === FABRIKA_IAM_ISSUER) ? 'foreign' : 'unmarked', bindings }
}

/**
 * Refuse each of `scripts` that exists in the account and that this installation does not own. It owns one that carries
 * its mark (`readWorker`), which every application Worker and proxy it deployed carries and no Worker of another
 * installation or outside Fabrika does; or one that carries no mark at all and that its oblaka state (`state`) records
 * under this name and id, which is how a Worker oblaka created for a deploy that failed before uploading it is known. A
 * missing script is free. Answers the bindings of each Worker that carries the mark, by name: what the installation's
 * own Workers of the environment bind is the installation's.
 */
export async function assertWorkersOwned(
	options: WorkerSecretsOptions,
	issuer: string,
	scripts: readonly string[],
	state: OblakaStateLocation,
	signal: AbortSignal,
): Promise<ReadonlyMap<string, readonly WorkerBinding[]>> {
	let recorded: ReadonlyMap<string, string> | undefined
	const marked = new Map<string, readonly WorkerBinding[]>()
	for (const script of scripts) {
		const worker = await readWorker(options, issuer, script, signal)
		if (worker === null) continue
		if (worker.mark === 'own') {
			marked.set(script, worker.bindings)
			continue
		}
		// The state proves only a Worker no deploy has marked yet: two installations without a prefix share one state
		// namespace, so a record never outweighs another installation's mark.
		if (worker.mark === 'foreign') throw notOwned(script)
		recorded ??= await recordedWorkers(options, state, signal)
		const id = recorded.get(script)
		if (id !== undefined && await workerHasId(options, script, id, signal)) continue
		throw notOwned(script)
	}
	return marked
}

const notOwned = (script: string): Error =>
	new Error(
		`cloudflare: the Worker ${script} already exists in the account and this installation does not own it (it carries no ${FABRIKA_IAM_ISSUER} of this installation, and the installation's state does not record it unmarked); the deploy does not take it over. Give the application another id or environment`,
	)
