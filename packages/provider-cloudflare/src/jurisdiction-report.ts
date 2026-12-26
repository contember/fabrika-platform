// Where Cloudflare says the data of an installation lies (ADR-0113, `ControlProvider.dataJurisdiction`): every store under
// the installation's names, bound by a Worker or left behind, with the setting's judgement of it. Read only, and a read
// that fails is reported as unreadable: "outside" is said only of what Cloudflare answered. Free of oblaka.

import { CLOUDFLARE_APPLICATION_BINDING } from '@fabrika/app/build'
import type { AppEnvironment } from '@fabrika/auth-core'
import type { ProviderDataJurisdictionReport, ProviderJurisdictionException, ProviderPlacedResource } from '@fabrika/provider-contract'
import { z } from 'zod'
import { boundObjectJurisdiction } from './bound-objects'
import {
	DATA_JURISDICTIONS,
	type DataJurisdictionInForce,
	type DataJurisdictionSetting,
	exceptionState,
	judgeJurisdiction,
} from './data-jurisdiction'
import { accountBuckets, accountDatabases } from './environment-remains'
import { kvNamespaces } from './oblaka-state'
import { applicationPrefix, isUnderPrefix, type PlatformNames, platformNamesOf, serviceContainerName } from './platform-names'
import { accountQueues } from './resource-ownership'
import { containerApplications } from './service-ownership'
import { storeLocator } from './store-locator'
import { findBoundApplication, readSettings, type WorkerSecretsOptions } from './worker-secrets'

/** Requests to Cloudflare at a time: a Worker holds six connections open. */
const CONCURRENCY = 5

export interface JurisdictionReportInput {
	/** What the installation states; undefined when it never stated any, and the report then only says where things lie. */
	readonly setting: DataJurisdictionSetting | undefined
	/** Every Cloudflare deployment in Control's registry. */
	readonly installation: readonly AppEnvironment[]
	/** IAM's Worker by its remote name, which names the installation's own env and scheme; undefined when Control has none. */
	readonly iamService: string | undefined
	readonly now: Date
}

interface Row {
	readonly environment: AppEnvironment | null
	readonly resource: string
	readonly read: () => Promise<string | null>
}

const notHeld = (): Error => new Error('the account lists no such resource')

const reasonOf = (error: unknown): string => error instanceof Error ? error.message : 'the read failed'

/** `<prefix><env>` of the installation's own components and their names, from IAM's Worker name. */
const platformOf = (iamService: string | undefined): { readonly env: string; readonly names: PlatformNames } | null => {
	for (const names of [platformNamesOf('fabrika'), platformNamesOf('legacy')]) {
		const suffix = `-${names.iamWorker}`
		if (iamService?.endsWith(suffix) === true) return { env: iamService.slice(0, -suffix.length), names }
	}
	return null
}

const platformStores = ({ env, names }: { readonly env: string; readonly names: PlatformNames }): ReadonlySet<string> =>
	new Set([
		...[names.controlDatabase, names.iamDatabase, names.operationsDatabase].map((name) => `d1_database:${env}-${name}`),
		...[names.runLogs, names.mailContent, names.operationsPayloads].map((name) => `r2_bucket:${env}-${name}`),
		...[names.deployQueue, names.mailQueue, names.operationsIngest, names.operationsIngestDlq].map((name) => `queue:${env}-${name}`),
	])

const bindingSchema = z.object({
	type: z.string(),
	name: z.string(),
	id: z.string().optional(),
	database_id: z.string().optional(),
	namespace_id: z.string().optional(),
	bucket_name: z.string().optional(),
	queue_name: z.string().optional(),
	workflow_name: z.string().optional(),
}).passthrough()

const inForce = (setting: DataJurisdictionSetting | undefined): DataJurisdictionInForce | null =>
	setting === undefined || setting.jurisdiction === null ? null : { jurisdiction: setting.jurisdiction, exceptions: setting.exceptions }

/** The setting's exceptions, each with whether it still holds. */
export const reportedExceptions = (setting: Pick<DataJurisdictionSetting, 'exceptions'>, now: Date): ProviderJurisdictionException[] =>
	setting.exceptions.map((exception) => ({ ...exception, state: exceptionState(exception, now) }))

/** `run` of each item, at most `CONCURRENCY` at a time, in the items' order. */
const mapped = async <T, R>(items: readonly T[], run: (item: T) => Promise<R>): Promise<R[]> => {
	const results: R[] = []
	for (let start = 0; start < items.length; start += CONCURRENCY) {
		results.push(...await Promise.all(items.slice(start, start + CONCURRENCY).map(run)))
	}
	return results
}

export async function jurisdictionReport(
	options: WorkerSecretsOptions,
	{ setting, installation, iamService, now }: JurisdictionReportInput,
	signal: AbortSignal,
): Promise<ProviderDataJurisdictionReport> {
	const held = inForce(setting)
	const namePrefix = options.namePrefix ?? ''
	const platform = platformOf(iamService)
	const platformOwned = platform === null ? new Set<string>() : platformStores(platform)
	const rows = new Map<string, Row>()
	const failed: ProviderPlacedResource[] = []
	const add = (row: Row): void => {
		if (!rows.has(row.resource)) rows.set(row.resource, row)
	}
	const fail = (environment: AppEnvironment | null, resource: string, error: unknown): void => {
		failed.push({ environment, resource, place: { state: 'unreadable', reason: reasonOf(error) }, judgement: null })
	}

	/** The deployment a remote name falls under, the longest prefix deciding, or undefined for none of the installation's. */
	const ownerOf = (resource: string): AppEnvironment | null | undefined => {
		if (platformOwned.has(resource)) return null
		const remote = resource.slice(resource.indexOf(':') + 1)
		return installation
			.filter((deployment) => isUnderPrefix(remote, applicationPrefix(namePrefix, deployment)))
			.sort((a, b) => applicationPrefix(namePrefix, b).length - applicationPrefix(namePrefix, a).length)[0]
	}
	const listed = async <T>(kind: string, list: () => Promise<readonly T[]>): Promise<readonly T[]> => {
		try {
			return await list()
		} catch (error) {
			fail(null, kind, error)
			return []
		}
	}

	// The account's lists first: they hold what no Worker binds any more, such as the old bucket of a relocation.
	const [databases, buckets, queues, namespaces] = await Promise.all([
		listed('d1_database', () => accountDatabases(options, signal)),
		listed('r2_bucket', async () => {
			const found: { readonly name: string; readonly jurisdiction: string | null }[] = []
			for (const jurisdiction of [null, ...DATA_JURISDICTIONS]) {
				found.push(...(await accountBuckets(options, '', jurisdiction, signal)).map((name) => ({ name, jurisdiction })))
			}
			return found
		}),
		listed('queue', () => accountQueues(options, 'listing the queues', signal)),
		listed('kv_namespace', () => kvNamespaces(options, 'listing the KV namespaces', signal)),
	])
	const locate = storeLocator(options, new Map(databases.map(({ uuid }) => [`d1_database:${uuid}`, { id: uuid }])), signal)
	const located = async (kind: string, remote: string, declared: string | null): Promise<string | null> => {
		const found = await locate(kind, remote, declared)
		if (found === null) throw notHeld()
		return found.jurisdiction
	}
	const database = ({ uuid, name }: { readonly uuid: string; readonly name: string }) => ({
		resource: `d1_database:${name}`,
		read: () => located('d1_database', name, uuid),
	})
	const bucket = (name: string) => ({
		resource: `r2_bucket:${name}`,
		// Two of one name may lie in two jurisdictions; the one outside is the one to say.
		read: async () => {
			const found = buckets.filter((item) => item.name === name)
			if (found.length === 0) throw notHeld()
			return found.some((item) => item.jurisdiction === null) ? null : found[0]?.jurisdiction ?? null
		},
	})
	const queue = (name: string) => ({ resource: `queue:${name}`, read: () => located('queue', name, null) })
	const placeless = (resource: string) => ({ resource, read: () => Promise.resolve(null) })
	for (
		const store of [
			...databases.map(database),
			...buckets.map(({ name }) => bucket(name)),
			...queues.map(({ queue_name }) => queue(queue_name)),
			...namespaces.map(({ title }) => placeless(`kv_namespace:${title}`)),
		]
	) {
		const environment = ownerOf(store.resource)
		if (environment !== undefined) add({ environment, ...store })
	}

	const container = async (name: string): Promise<Pick<Row, 'resource' | 'read'> | null> => {
		const [application] = await containerApplications(options, name, signal)
		return application === undefined
			? null
			: { resource: `container:${name}`, read: () => Promise.resolve(application.constraints?.jurisdiction ?? null) }
	}
	if (platform === null) fail(null, 'platform', new Error('Control does not know the names of its own components'))
	else {
		const name = `${platform.env}-${platform.names.runnerContainer}`
		try {
			const found = await container(name)
			if (found !== null) add({ environment: null, ...found })
		} catch (error) {
			fail(null, `container:${name}`, error)
		}
	}

	// Then what each application's Worker binds, for its objects and for a store under a name of another's.
	const bound = await mapped(installation, async (environment): Promise<Row[]> => {
		const id = `${environment.app}@${environment.env}`
		try {
			const script = await findBoundApplication(options, { appId: environment.app, env: environment.env }, signal)
			if (script === null) return []
			const { bindings } = await readSettings(options, script, signal)
			const service = await container(applicationPrefix(namePrefix, { app: serviceContainerName(environment.app), env: environment.env }))
			const stores = bindings.flatMap((item): Pick<Row, 'resource' | 'read'>[] => {
				const parsed = bindingSchema.safeParse(item)
				if (!parsed.success) return []
				const binding = parsed.data
				switch (binding.type) {
					case 'd1': {
						const uuid = binding.database_id ?? binding.id
						const known = databases.find((item) => item.uuid === uuid)
						return [known === undefined ? { resource: `d1_database:${uuid ?? binding.name}`, read: () => Promise.reject(notHeld()) } : database(known)]
					}
					case 'r2_bucket':
						return binding.bucket_name === undefined ? [] : [bucket(binding.bucket_name)]
					case 'queue':
						return binding.queue_name === undefined ? [] : [queue(binding.queue_name)]
					case 'workflow': {
						const name = binding.workflow_name
						return name === undefined ? [] : [{ resource: `workflow:${name}`, read: () => located('workflow', name, null) }]
					}
					case 'kv_namespace':
						return [placeless(`kv_namespace:${namespaces.find((item) => item.id === binding.namespace_id)?.title ?? binding.name}`)]
					case 'hyperdrive':
						return [placeless(`postgres:${id}`)]
					case 'durable_object_namespace':
						return binding.name === CLOUDFLARE_APPLICATION_BINDING
							? [{ resource: `durable_object:${id}`, read: async () => boundObjectJurisdiction(bindings) }]
							: []
					default:
						return []
				}
			})
			return [...stores, ...(service === null ? [] : [service])].map((store) => ({ environment, ...store }))
		} catch (error) {
			fail(environment, `worker:${id}`, error)
			return []
		}
	})
	for (const row of bound.flat()) add(row)

	const resources = await mapped([...rows.values()], async ({ environment, resource, read }): Promise<ProviderPlacedResource> => {
		try {
			const jurisdiction = await read()
			const judgement = held === null ? null : judgeJurisdiction(held, resource, jurisdiction, now).kind
			return { environment, resource, place: { state: 'read', jurisdiction }, judgement }
		} catch (error) {
			return { environment, resource, place: { state: 'unreadable', reason: reasonOf(error) }, judgement: null }
		}
	})
	return {
		jurisdiction: held?.jurisdiction ?? null,
		exceptions: reportedExceptions(setting ?? { exceptions: [] }, now),
		resources: [...resources, ...failed],
	}
}
