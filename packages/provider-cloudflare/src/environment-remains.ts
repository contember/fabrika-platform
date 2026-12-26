// What the account holds under an application environment's names, for a first deploy that would migrate stored data
// without a restore point (`ControlProvider.environmentRemains`, ADR-0050). An application's database is its Worker's
// Durable Object, but a Worker's absence alone does not say that nothing is stored: buckets, databases, namespaces and
// queues outlive it. Any read that fails or does not parse throws, so only a complete answer reads as empty. Part of the
// oblaka-free `./runner` entry.

import type { AppEnvironment } from '@fabrika/auth-core'
import { z } from 'zod'
import { hyperdriveConfigName, permittedHyperdriveConfigs } from './database'
import { accountUrl, kvNamespaces, recordedResources } from './oblaka-state'
import {
	applicationPrefix,
	type DeploymentNames,
	foreignApplication,
	isUnderPrefix,
	remoteEnvironment,
	STATE_NAMESPACE_SUFFIX,
} from './platform-names'
import { accountQueues } from './resource-ownership'
import { cloudflareEnvelope, cloudflareList, cloudflareResult, proxyScriptName, scriptUrl, type WorkerSecretsOptions } from './worker-secrets'

/** `CLOUDFLARE_APPLICATION_CLASS` of `@fabrika/app/build`, which reads the filesystem. */
const APPLICATION_CLASS = 'FabrikaApplication'

/** Cloudflare's code for a script the account does not hold; a 404 with any other says nothing about it. */
const NO_SUCH_WORKER = 10007

const settingsSchema = z.object({ bindings: z.array(z.unknown()) }).passthrough()
const objectNamespacesSchema = z.array(
	z.object({ name: z.string(), script: z.string().nullish(), class: z.string().nullish() }).passthrough(),
)
const databasesSchema = z.array(z.object({ uuid: z.string(), name: z.string() }).passthrough())
const bucketsSchema = z.object({ buckets: z.array(z.object({ name: z.string() }).passthrough()) }).passthrough()
const bucketsInfoSchema = z.object({ cursor: z.string().optional(), per_page: z.number().int().min(1).optional() }).passthrough()

const BUCKETS_PER_PAGE = 1000

export interface EnvironmentRemainsInput {
	readonly self: AppEnvironment
	/** The environment's own oblaka state namespace, before the installation's prefix; undefined for the default one. */
	readonly stateNamespace: string | undefined
	/** Every Cloudflare deployment in Control's registry: a name of another one is not this environment's. */
	readonly installation: readonly AppEnvironment[]
}

/**
 * The first thing found of the environment, named for a person, or null when the account holds none: its Worker and
 * proxy, a resource its oblaka state records whatever its name, and a Durable Object namespace, R2 bucket, D1 database, KV namespace,
 * queue or Hyperdrive config under `<prefix><env>-<app>`. A name of another registered deployment is skipped: the deploy's bounds refuse it.
 *
 * The application's config may author its Worker's name, which Control does not know, and the deploy takes over a Worker
 * of that name that a deleted environment of the application left, or that names no application yet
 * (`worker-ownership.ts`). So an application database in this env under a name no other registered deployment holds counts too.
 */
export async function environmentRemains(options: WorkerSecretsOptions, input: EnvironmentRemainsInput, signal: AbortSignal): Promise<string | null> {
	const { self, installation } = input
	const namePrefix = options.namePrefix ?? ''
	const env = remoteEnvironment(namePrefix, self.env)
	const prefix = applicationPrefix(namePrefix, self)
	const names: DeploymentNames = { self, installation, namePrefix }
	const isForeign = (name: string): boolean => foreignApplication(name, names) !== null
	const own = (names: readonly string[]): string | undefined => names.find((name) => isUnderPrefix(name, prefix) && !isForeign(name))

	for (const script of [prefix, proxyScriptName(self.app, env)]) {
		if (await workerExists(options, script, signal)) return `the Worker \`${script}\``
	}
	// The state outlives what it records and holds every declared name, one outside the prefix included.
	const defaultState = `${self.app}${STATE_NAMESPACE_SUFFIX}`
	for (const base of new Set([input.stateNamespace ?? defaultState, defaultState])) {
		const namespace = `${namePrefix}${base}`
		const [recorded] = (await recordedResources(options, { namespace, env }, signal)).keys()
		if (recorded !== undefined) return `a record of \`${recorded}\` in the deploy state \`${namespace}\``
	}
	const {
		own: [object],
		reachable: [reachable],
	} = await objectHolders(options, names, signal)
	if (object !== undefined) return `a Durable Object namespace of the Worker \`${object}\``
	if (reachable !== undefined) {
		return `the application database of the Worker \`${reachable}\`, which another application may use: this deploy could run on it if its config names that Worker`
	}
	for (const jurisdiction of [null, ...(options.bucketJurisdictions ?? [])]) {
		const bucket = own(await accountBuckets(options, prefix, jurisdiction, signal))
		if (bucket !== undefined) return `the R2 bucket \`${bucket}\``
	}
	const database = own((await accountDatabases(options, signal)).map(({ name }) => name))
	if (database !== undefined) return `the D1 database \`${database}\``
	const namespace = own((await kvNamespaces(options, 'listing the KV namespaces', signal)).map(({ title }) => title))
	if (namespace !== undefined) return `the KV namespace \`${namespace}\``
	const queue = own((await accountQueues(options, 'listing the queues', signal)).map(({ queue_name }) => queue_name))
	if (queue !== undefined) return `the queue \`${queue}\``
	// A Postgres environment's config (`<prefix><env>-<app>-database`) outlives the environment: the deploy reads a config
	// of that name as an environment provisioned before. Only the platform writes Hyperdrive configs, each under its
	// environment's exact name, so the name decides, not a prefix: `crm`'s config `prod-crm-database` is also the prefix of
	// an application `crm-database`, whose own config is `prod-crm-database-database`. A deployment sharing this
	// environment's prefix makes the name another's, as for the Worker.
	const hyperdrive = hyperdriveConfigName(namePrefix, self)
	if (!isForeign(prefix) && (await hyperdriveNames(options, signal)).includes(hyperdrive)) return `the Hyperdrive config \`${hyperdrive}\``
	return null
}

/**
 * The account's Hyperdrive config names. A token without Hyperdrive permission reads as none: the config holds no data,
 * and a deploy with the same token cannot write one, so no Postgres environment of this installation has one (the
 * schema's environment marker guards the data itself). Every other failure is no answer, as for the other reads.
 */
async function hyperdriveNames(options: WorkerSecretsOptions, signal: AbortSignal): Promise<readonly string[]> {
	return ((await permittedHyperdriveConfigs(options, signal)) ?? []).map(({ name }) => name)
}

/**
 * The Workers that hold a Durable Object namespace and may be the environment's, though the config authored their names
 * and Control knows none of them: `own`, any under the environment's prefix, and `reachable`, an application's Worker
 * elsewhere in the same env. No Worker of another registered deployment is in either.
 */
export async function objectHolders(
	options: WorkerSecretsOptions,
	names: DeploymentNames,
	signal: AbortSignal,
): Promise<{ readonly own: readonly string[]; readonly reachable: readonly string[] }> {
	const prefix = applicationPrefix(names.namePrefix, names.self)
	const env = remoteEnvironment(names.namePrefix, names.self.env)
	const objects = (await objectNamespaces(options, signal)).filter(({ holder }) => foreignApplication(holder, names) === null)
	const own = objects.filter(({ holder }) => isUnderPrefix(holder, prefix))
	const reachable = objects.filter(({ holder, application }) => application && holder.startsWith(`${env}-`) && !isUnderPrefix(holder, prefix))
	const holders = (found: typeof objects): readonly string[] => [...new Set(found.map(({ holder }) => holder))]
	return { own: holders(own), reachable: holders(reachable) }
}

/** Whether the account holds the Worker `script`; a failure or an answer that does not parse throws. */
export async function workerExists(options: WorkerSecretsOptions, script: string, signal: AbortSignal): Promise<boolean> {
	return (await workerBindings(options, script, signal)) !== null
}

/** The bindings of the Worker `script`, or null when the account holds none; a failure or an answer that does not parse throws. */
export async function workerBindings(options: WorkerSecretsOptions, script: string, signal: AbortSignal): Promise<readonly unknown[] | null> {
	const what = `reading the Worker ${script}`
	const url = `${scriptUrl(options, script)}/settings`
	const result = await cloudflareResult(options, what, url, { method: 'GET', nullOnCode: NO_SUCH_WORKER, codesOnly: true, signal })
	if (result === null) return null
	const settings = settingsSchema.safeParse(result)
	if (!settings.success) throw new Error(`cloudflare: ${what}: unexpected response`)
	return settings.data.bindings
}

/** Each Durable Object namespace by the Worker that holds it, or by its own name when the account names no Worker. */
async function objectNamespaces(
	options: WorkerSecretsOptions,
	signal: AbortSignal,
): Promise<ReadonlyArray<{ readonly holder: string; readonly application: boolean }>> {
	const what = 'listing the Durable Object namespaces'
	const namespaces = objectNamespacesSchema.safeParse(
		await cloudflareList(options, what, `${accountUrl(options)}/workers/durable_objects/namespaces`, signal, { codesOnly: true }),
	)
	if (!namespaces.success) throw new Error(`cloudflare: ${what}: unexpected response`)
	// A namespace of an unknown class may be an application's.
	return namespaces.data.map((item) => ({ holder: item.script ?? item.name, application: (item.class ?? APPLICATION_CLASS) === APPLICATION_CLASS }))
}

export async function accountDatabases(
	options: WorkerSecretsOptions,
	signal: AbortSignal,
): Promise<readonly { readonly uuid: string; readonly name: string }[]> {
	const what = 'listing the D1 databases'
	const databases = databasesSchema.safeParse(await cloudflareList(options, what, `${accountUrl(options)}/d1/database`, signal))
	if (!databases.success) throw new Error(`cloudflare: ${what}: unexpected response`)
	return databases.data
}

/** The buckets of one jurisdiction, or in none, whose name contains `prefix`. The list pages by a cursor, which it leaves out of the last page. */
export async function accountBuckets(
	options: WorkerSecretsOptions,
	prefix: string,
	jurisdiction: string | null,
	signal: AbortSignal,
): Promise<readonly string[]> {
	const what = 'listing the R2 buckets'
	const names: string[] = []
	let cursor: string | undefined
	do {
		const url = new URL(`${accountUrl(options)}/r2/buckets`)
		if (prefix !== '') url.searchParams.set('name_contains', prefix)
		url.searchParams.set('per_page', String(BUCKETS_PER_PAGE))
		if (cursor !== undefined) url.searchParams.set('cursor', cursor)
		const envelope = await cloudflareEnvelope(options, what, url.toString(), { method: 'GET', bucketJurisdiction: jurisdiction, signal })
		const page = bucketsSchema.safeParse(envelope?.result)
		const info = bucketsInfoSchema.safeParse(envelope?.result_info ?? {})
		if (!page.success || !info.success) throw new Error(`cloudflare: ${what}: unexpected response`)
		names.push(...page.data.buckets.map(({ name }) => name))
		const next = info.data.cursor === '' ? undefined : info.data.cursor
		if (next === undefined && page.data.buckets.length >= (info.data.per_page ?? BUCKETS_PER_PAGE)) {
			throw new Error(`cloudflare: ${what}: a full page does not say whether another follows`)
		}
		if (next !== undefined && next === cursor) throw new Error(`cloudflare: ${what}: the list repeats its cursor`)
		cursor = next
	} while (cursor !== undefined)
	return names
}
