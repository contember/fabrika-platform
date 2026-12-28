// A container application's name is account-wide and outlives the Worker that created it, and wrangler refuses a name
// another Durable Object namespace holds only after it uploaded the Worker (docs/reference/cloudflare-platform.md). So an
// application deploy reads the account before any upload, and removes its own container once no service is declared
// (ADR-0097 §7). Every read goes through the `cloudflareApi` collaborator, with no redirect followed.

import { CLOUDFLARE_LIVE_CLASS, CLOUDFLARE_SERVICE_CLASS } from '@fabrika/app/build'
import { z } from 'zod'
import { LIVE_SINCE } from './live-gate'
import { accountUrl } from './oblaka-state'
import { SERVICES_SINCE } from './service-gate'
import { cloudflareList, cloudflareResult, type WorkerSecretsOptions } from './worker-secrets'

const containerApplicationSchema = z.object({
	id: z.string().min(1),
	name: z.string(),
	durable_objects: z.object({ namespace_id: z.string() }).passthrough().optional(),
	constraints: z.object({ jurisdiction: z.string().nullish() }).passthrough().nullish(),
}).passthrough()
const namespaceSchema = z.object({ id: z.string().min(1), script: z.string().nullish(), class: z.string().nullish() }).passthrough()
const serviceSchema = z.object({
	default_environment: z.object({ script: z.object({ migration_tag: z.string().nullish() }).passthrough().nullish() }).passthrough(),
}).passthrough()

/** The application Worker, by remote name, and the remote name its container application has. */
export interface ServiceContainerTarget {
	readonly script: string
	readonly container: string
}

/** The container applications of the account named `name`; the list filters by name, and each is checked again. */
export async function containerApplications(
	options: WorkerSecretsOptions,
	name: string,
	signal: AbortSignal,
): Promise<readonly z.infer<typeof containerApplicationSchema>[]> {
	const what = `listing the container applications named ${name}`
	const result = await cloudflareResult(options, what, `${accountUrl(options)}/containers/applications?name=${encodeURIComponent(name)}`, {
		method: 'GET',
		signal,
	})
	const applications = z.array(containerApplicationSchema).safeParse(result)
	if (!applications.success) throw new Error(`cloudflare: ${what}: unexpected response`)
	return applications.data.filter((application) => application.name === name)
}

/** The id of the `FabrikaService` namespace of `script`, or null when the Worker has none yet. */
async function serviceNamespace(options: WorkerSecretsOptions, script: string, signal: AbortSignal): Promise<string | null> {
	const what = 'listing the Durable Object namespaces'
	const namespaces = await cloudflareList(options, what, `${accountUrl(options)}/workers/durable_objects/namespaces`, signal)
	const own = namespaces.flatMap((item) => {
		const namespace = namespaceSchema.safeParse(item)
		if (!namespace.success) throw new Error(`cloudflare: ${what}: unexpected response`)
		return namespace.data.script === script && namespace.data.class === CLOUDFLARE_SERVICE_CLASS ? [namespace.data.id] : []
	})
	if (own.length > 1) throw new Error(`cloudflare: ${what}: the Worker ${script} has ${own.length} namespaces of ${CLOUDFLARE_SERVICE_CLASS}`)
	return own[0] ?? null
}

/**
 * Refuse the deploy when a container application of the generated name exists and is linked to anything but the
 * environment's own `FabrikaService` namespace: another installation's, an application's left behind by a deleted
 * Worker, or one outside Fabrika. Before any upload, because wrangler refuses it only after uploading the Worker.
 */
export async function assertServiceContainerOwned(options: WorkerSecretsOptions, target: ServiceContainerTarget, signal: AbortSignal): Promise<void> {
	const applications = await containerApplications(options, target.container, signal)
	if (applications.length === 0) return
	const own = await serviceNamespace(options, target.script, signal)
	for (const application of applications) {
		if (own !== null && application.durable_objects?.namespace_id === own) continue
		throw new Error(
			`cloudflare: the container application ${target.container} exists and is not linked to the ${CLOUDFLARE_SERVICE_CLASS} of ${target.script}; an operator who knows it is no longer used deletes it (Containers, or DELETE /accounts/{account}/containers/applications/${application.id}), then deploys again`,
		)
	}
}

/** The migration tag the Worker `script` carries, or null when the account holds no such Worker or it has none. */
async function migrationTag(options: WorkerSecretsOptions, script: string, signal: AbortSignal): Promise<string | null> {
	const what = `reading the migration tag of ${script}`
	const result = await cloudflareResult(options, what, `${accountUrl(options)}/workers/services/${encodeURIComponent(script)}`, {
		method: 'GET',
		nullOn: 404,
		signal,
	})
	if (result === null) return null
	const service = serviceSchema.safeParse(result)
	if (!service.success) throw new Error(`cloudflare: ${what}: unexpected response`)
	return service.data.default_environment.script?.migration_tag ?? null
}

/** The number of a `vNNNN` tag the platform writes, or null for any other tag. */
const tagNumber = (tag: string): number | null => /^v\d{4}$/.test(tag) ? Number(tag.slice(1)) : null

/** The classes a release added to every application's Worker after `v0001`, in the order of their migrations. */
const ADDED_CLASSES: readonly { readonly migration: number; readonly className: string; readonly since: string }[] = [
	{ migration: 2, className: CLOUDFLARE_SERVICE_CLASS, since: SERVICES_SINCE },
	{ migration: 3, className: CLOUDFLARE_LIVE_CLASS, since: LIVE_SINCE },
]

/**
 * The one-way door of a gate release (ADR-0097, ADR-0105): a Worker that carries `v0002` has the `FabrikaService` class,
 * and one that carries `v0003` the `FabrikaLiveObject`, which an older generated entry does not export, and Cloudflare
 * refuses a script that drops a class without a delete migration. So a release whose own last migration is `written` is
 * refused before any upload when the Worker carries a later one, naming the release it needs.
 */
export async function assertClassesKept(options: WorkerSecretsOptions, script: string, written: number, signal: AbortSignal): Promise<void> {
	const tag = await migrationTag(options, script, signal)
	const number = tag === null ? null : tagNumber(tag)
	if (number === null || number <= written) return
	const added = ADDED_CLASSES.filter(({ migration }) => migration <= number).at(-1)
	if (added === undefined) return
	throw new Error(
		`cloudflare: the Worker ${script} already carries the migration ${tag}, which creates ${added.className}, so it deploys only on framework ${added.since} or later; raise the application's framework pin`,
	)
}

/**
 * Delete the container application of the generated name when it is linked to the environment's own `FabrikaService`
 * namespace, and answer its id, or null when there was none. Run after the Worker deployed without a containers entry:
 * Cloudflare keeps the application, and the class would still start its containers.
 */
export async function deleteOwnServiceContainer(
	options: WorkerSecretsOptions,
	target: ServiceContainerTarget,
	signal: AbortSignal,
): Promise<string | null> {
	const applications = await containerApplications(options, target.container, signal)
	if (applications.length === 0) return null
	const own = await serviceNamespace(options, target.script, signal)
	const application = applications.find((candidate) => own !== null && candidate.durable_objects?.namespace_id === own)
	if (application === undefined) return null
	const what = `deleting the container application ${target.container}`
	await cloudflareResult(options, what, `${accountUrl(options)}/containers/applications/${encodeURIComponent(application.id)}`, {
		method: 'DELETE',
		nullOn: 404,
		signal,
	})
	return application.id
}
