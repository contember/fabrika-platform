// The database export job (ADR-0070 §2): Control hands the runner Worker one object and a bookmark, and a container of
// its own turns Cloudflare's export of that object into a consistent dump in the environment's files bucket. It runs no
// checkout and no application code. The job names its dump, whose id is also the container's: a dump is taken once.

import { isDigest, OPS_DUMP_KEY, parseApplicationObjectName } from '@fabrika/auth-core'
import { z } from 'zod'
import { DATA_JURISDICTIONS } from './data-jurisdiction'
import { R2_BUCKET_NAME } from './files-bucket'

export const DATABASE_EXPORT_PATH = '/export'

export const databaseExportJobSchema = z.object({
	/** The dump id, a UUID. */
	dump: z.string().uuid(),
	accountId: z.string().min(1),
	/** The Durable Object namespace of the application's Worker, and the object in it. */
	namespaceId: z.string().regex(/^[0-9a-f]{32}$/),
	object: z.string().refine((value) => parseApplicationObjectName(value) !== null),
	/** The dump holds every write up to it and none after it. */
	bookmark: z.string().min(1).max(256),
	/** What the object said its database holds when the bookmark was taken; the container refuses one its disk cannot take. */
	databaseBytes: z.number().int().nonnegative(),
	contractDigest: z.string().refine(isDigest),
	/** The environment's files bucket. */
	bucket: z.string().regex(R2_BUCKET_NAME),
	/** Where the object and the bucket lie (ADR-0113); absent in none. An older runner refuses a job that names one. */
	objectJurisdiction: z.enum(DATA_JURISDICTIONS).optional(),
	bucketJurisdiction: z.enum(DATA_JURISDICTIONS).optional(),
	apiToken: z.string().min(1),
	/** Authenticates Control to the runner Worker, which strips it before the container hop. */
	runnerKey: z.string().optional(),
}).strict()

export type DatabaseExportJob = z.infer<typeof databaseExportJobSchema>

export const databaseExportFailureSchema = z.enum([
	/** Cloudflare answered "not yet" or "busy" until the time to wait was up. */
	'export_not_ready',
	/** Cloudflare refused the export, or answered something no retry changes. */
	'export_refused',
	/** Every attempt ended short of a whole archive. */
	'export_cut',
	/** Cloudflare could not read the object's whole history, so the file is older than the bookmark. */
	'export_incomplete',
	/** The container's disk cannot take the database and its log. */
	'export_too_large',
	/** SQLite found the downloaded database damaged. */
	'export_corrupt',
	/** The dump could not be made or written into the bucket. */
	'dump_failed',
	/** The container stopped before it finished, or never answered. */
	'export_lost',
	/** The job outlived its limit and was stopped. */
	'export_timed_out',
])

export type DatabaseExportFailure = z.infer<typeof databaseExportFailureSchema>

export const databaseExportStatusSchema = z.discriminatedUnion('state', [
	z.object({ state: z.literal('running') }),
	z.object({ state: z.literal('succeeded') }),
	z.object({ state: z.literal('failed'), code: databaseExportFailureSchema }),
])

export type DatabaseExportStatus = z.infer<typeof databaseExportStatusSchema>

/** Beside the dump's data and manifest: each part's answer (`OpsExportPartAck`), which Control records of a dump. */
export function databaseExportPartsKey(object: string, dump: string): string {
	const manifest = OPS_DUMP_KEY({ object, dump, consistent: true }, 'manifest')
	return `${manifest.slice(0, manifest.lastIndexOf('/'))}/parts.json`
}
