// `wrangler deploy` uploads over any script of the same name, so an application deploy first reads each Worker it would
// upload from the account and refuses one this installation does not own. The name proves nothing in a shared account:
// another installation, or a Worker outside Fabrika, may hold it. Ownership is read from the script itself, or from the
// installation's own oblaka state, which records a Worker oblaka created before any deploy wrote the mark on it. Within
// the installation the Worker names its application environment, so no application takes over another one's.

import { CLOUDFLARE_APPLICATION_BINDING, CLOUDFLARE_DATABASE_BINDING } from '@fabrika/app/build'
import { type AppEnvironment, appEnvironmentId, FABRIKA_IAM_APP_ID, FABRIKA_IAM_ISSUER, parseAppEnvironmentId } from '@fabrika/auth-core'
import { z } from 'zod'
import { accountUrl, type OblakaStateLocation, recordedResources } from './oblaka-state'
import { boundApplications, cloudflareResult, scriptUrl, type WorkerSecretsOptions } from './worker-secrets'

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

const plainTexts = (bindings: readonly WorkerBinding[], name: string): string[] =>
	bindings
		.map((binding) => plainTextSchema.safeParse(binding))
		.flatMap((parsed) => parsed.success && parsed.data.name === name ? [parsed.data.text] : [])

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
	const marks = plainTexts(bindings, FABRIKA_IAM_ISSUER)
	if (issuer !== '' && marks.length === 1 && marks[0] === issuer) return { mark: 'own', bindings }
	return { mark: bindings.some((binding) => binding.name === FABRIKA_IAM_ISSUER) ? 'foreign' : 'unmarked', bindings }
}

/** The application environment a run deploys, and what tells its Workers from the others of the account. */
export interface WorkerOwner {
	readonly issuer: string
	readonly self: AppEnvironment
	/** Every Cloudflare deployment of the installation in Control's registry. */
	readonly installation: readonly AppEnvironment[]
}

/**
 * The `<app>@<env>` a Worker of the installation carries as its plain `FABRIKA_IAM_APP_ID` when it is not `owner`'s to
 * take over, or null. A Worker without one was deployed before the variable existed, or is a proxy (`frontsAnother`). An
 * environment of the same application that is no longer registered left its Worker to the application.
 */
const anotherApplication = (bindings: readonly WorkerBinding[], { self, installation }: WorkerOwner): string | null => {
	const [id] = plainTexts(bindings, FABRIKA_IAM_APP_ID)
	if (id === undefined || id === appEnvironmentId(self.app, self.env)) return null
	const named = parseAppEnvironmentId(id)
	const left = named?.app === self.app && !installation.some((deployment) => deployment.app === named.app && deployment.env === named.env)
	return left ? null : id
}

/** `anotherApplication` of the Worker that a proxy with `bindings` fronts: a proxy carries no application id of its own. */
async function frontsAnother(
	options: WorkerSecretsOptions,
	owner: WorkerOwner,
	bindings: readonly WorkerBinding[],
	signal: AbortSignal,
): Promise<string | null> {
	for (const fronted of boundApplications(bindings)) {
		const worker = await readWorker(options, owner.issuer, fronted, signal)
		const id = worker?.mark === 'own' ? anotherApplication(worker.bindings, owner) : null
		if (id !== null) return id
	}
	return null
}

/** The Workers an application deploy uploads, by remote name; `proxy` is null when the deployer built none. */
export interface OwnScripts {
	readonly application: string
	readonly proxy: string | null
}

/**
 * Refuse each of `scripts` that exists in the account and that this installation does not own, or that another application
 * environment of it deployed (`anotherApplication`, `frontsAnother`). It owns one that carries
 * its mark (`readWorker`), which every application Worker and proxy it deployed carries and no Worker of another
 * installation or outside Fabrika does; or one that carries no mark at all and that its oblaka state (`state`) records
 * under this name and id, which is how a Worker oblaka created for a deploy that failed before uploading it is known. A
 * missing script is free. Answers the bindings of each Worker that carries the mark, by name: what the installation's
 * own Workers of the environment bind is the installation's.
 */
export async function assertWorkersOwned(
	options: WorkerSecretsOptions,
	owner: WorkerOwner,
	scripts: OwnScripts,
	state: OblakaStateLocation,
	signal: AbortSignal,
): Promise<ReadonlyMap<string, readonly WorkerBinding[]>> {
	let recorded: ReadonlyMap<string, string> | undefined
	const marked = new Map<string, readonly WorkerBinding[]>()
	for (const script of scripts.proxy === null ? [scripts.application] : [scripts.application, scripts.proxy]) {
		const worker = await readWorker(options, owner.issuer, script, signal)
		if (worker === null) continue
		if (worker.mark === 'own') {
			// The environment's own proxy may front a Worker another application took over earlier; it stays its own.
			const id = anotherApplication(worker.bindings, owner)
				?? (script === scripts.application ? await frontsAnother(options, owner, worker.bindings, signal) : null)
			if (id !== null) throw takenBy(script, id, owner.self, script === scripts.application ? RENAME_APPLICATION : RENAME_HOLDER)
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

/**
 * Refuse a deploy whose application Worker `script` is not the one the environment's proxy (`proxyBindings`) fronts while
 * that one's Durable Object holds the application's data: a namespace belongs to its Worker, so the new one would start
 * empty. On Postgres the object holds none, a stateless release has no object, and a deleted Worker took its own with it.
 */
export async function assertApplicationWorkerKept(
	options: WorkerSecretsOptions,
	owner: WorkerOwner,
	script: string,
	proxyBindings: readonly WorkerBinding[],
	signal: AbortSignal,
): Promise<void> {
	for (const fronted of boundApplications(proxyBindings)) {
		if (fronted === script) continue
		const worker = await readWorker(options, owner.issuer, fronted, signal)
		if (worker === null || worker.mark !== 'own' || anotherApplication(worker.bindings, owner) !== null) continue
		const binds = (type: string, name: string): boolean => worker.bindings.some((binding) => binding.type === type && binding.name === name)
		if (!binds('durable_object_namespace', CLOUDFLARE_APPLICATION_BINDING) || binds('hyperdrive', CLOUDFLARE_DATABASE_BINDING)) continue
		throw new Error(
			`cloudflare: the environment runs in the Worker ${fronted}, whose Durable Object holds the application's data; deployed as ${script} the application would leave that data behind. Keep the Worker's old name in \`resources\` (without the environment prefix), or delete ${fronted} first if its data is not needed`,
		)
	}
}

const RENAME_APPLICATION =
	'Give the application Worker another name in `resources`, or delete that Worker once nothing uses it or its data. If this environment ran in it before, its data may still be there'
const RENAME_HOLDER =
	'The proxy is named after the application, so that Worker must take another name, or be deleted once nothing uses it or its data'

const takenBy = (script: string, id: string, self: AppEnvironment, wayOut: string): Error =>
	new Error(
		`cloudflare: the Worker ${script} already exists in the account and belongs to \`${id}\` (its ${FABRIKA_IAM_APP_ID}), not to \`${
			appEnvironmentId(self.app, self.env)
		}\`; the deploy does not take it over. ${wayOut}`,
	)

const notOwned = (script: string): Error =>
	new Error(
		`cloudflare: the Worker ${script} already exists in the account and this installation does not own it (it carries no ${FABRIKA_IAM_ISSUER} of this installation, and the installation's state does not record it unmarked); the deploy does not take it over. Give the application another id or environment`,
	)
