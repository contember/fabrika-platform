// Where Cloudflare says one store lies (ADR-0113), for a deploy's check and for the installation's report.

import { z } from 'zod'
import { accountUrl } from './oblaka-state'
import { accountQueues } from './resource-ownership'
import { cloudflareResult, type WorkerSecretsOptions } from './worker-secrets'

const placedSchema = z.object({ jurisdiction: z.string().nullish() }).passthrough()
const recordedDatabaseSchema = z.object({ id: z.string() }).passthrough()
const databasesSchema = z.array(z.object({ uuid: z.string(), name: z.string() }).passthrough())
const namedSchema = z.object({ name: z.string() }).passthrough()

/** Where buckets are looked for, none first: a bucket there may hold data that one of the same name inside would hide. */
export const BUCKET_JURISDICTIONS = [null, 'eu', 'us'] as const

/** Where Cloudflare says a store lies; null when the account holds none of that name. */
type Located = { readonly jurisdiction: string | null } | null

/** Reads one store at a time by kind and remote name; a read that fails or does not parse throws. */
export const storeLocator = (options: WorkerSecretsOptions, recorded: ReadonlyMap<string, unknown>, signal: AbortSignal) => {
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
				// The database the state records is the one bound, whatever the account holds under the name now.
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
