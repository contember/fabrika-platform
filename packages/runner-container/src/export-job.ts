// One database export job (`DatabaseExportJob`): the object's database as it was at the bookmark, downloaded, checked and
// written into the environment's files bucket as the consistent dump the object's own export would have written.

import { dumpSqliteFileTo } from '@fabrika/app/dump'
import { OPS_DUMP_KEY } from '@fabrika/auth-core'
import { createR2DumpBucket, type DatabaseExportJob, databaseExportPartsKey, type DatabaseExportStatus } from '@fabrika/provider-cloudflare/runner'
import { ProviderFilesRefusedError } from '@fabrika/provider-contract'
import { Database } from 'bun:sqlite'
import { mkdtemp, rm, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { type DatabaseExportDeps, DatabaseExportError, downloadDatabaseExport, type ExportedDatabase } from './database-export'

/** How many times a cut download starts again. */
const DOWNLOADS = 3
/**
 * Free disk the job wants for each byte of the database. The export is the database and its log, which repeats the pages
 * written more than once; 3.2 GB came as 3.6 GB. A download that outgrows this still ends as `export_too_large`.
 */
const DISK_FACTOR = 1.5

export interface ExportJobDeps extends DatabaseExportDeps {
	/** A directory of the job's own is made in it, and removed when the job ends. */
	readonly workspace: string
	readonly freeBytes: (directory: string) => Promise<number>
	/** Progress, for the container's log: phases, sizes and times, never a value of the job that is a credential. */
	readonly log: (line: string) => void
}

export async function runDatabaseExport(job: DatabaseExportJob, deps: ExportJobDeps): Promise<DatabaseExportStatus> {
	const directory = await mkdtemp(join(deps.workspace, 'export-'))
	try {
		const free = await deps.freeBytes(directory)
		if (free < job.databaseBytes * DISK_FACTOR) {
			throw new DatabaseExportError('export_too_large', `a database of ${job.databaseBytes} bytes does not fit ${free} free bytes`)
		}
		const exported = await timed(deps, 'downloaded', () => download(job, directory, deps))
		deps.log(`database ${exported.databaseBytes} bytes, log ${exported.walBytes} bytes`)
		await timed(deps, 'checked', () => Promise.resolve(checkDatabase(exported)))
		await timed(deps, 'dumped', () => writeDump(job, exported.path, deps))
		return { state: 'succeeded' }
	} catch (error) {
		const known = error instanceof DatabaseExportError ? error : new DatabaseExportError('dump_failed', dumpFailure(error))
		deps.log(`failed (${known.code}): ${known.message}`)
		return { state: 'failed', code: known.code }
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
}

/** What of a failed dump is safe to log: its message may quote a request of the bucket, or a value of the database. */
function dumpFailure(error: unknown): string {
	if (error instanceof ProviderFilesRefusedError) return `the bucket refused the dump (${error.status} ${error.code ?? 'no code'})`
	return `the dump could not be written (${error instanceof Error ? error.name : 'unknown error'})`
}

async function download(job: DatabaseExportJob, directory: string, deps: ExportJobDeps): Promise<ExportedDatabase> {
	const request = {
		accountId: job.accountId,
		namespaceId: job.namespaceId,
		objectName: job.object,
		bookmark: job.bookmark,
		...(job.objectJurisdiction === undefined ? {} : { jurisdiction: job.objectJurisdiction }),
		apiToken: job.apiToken,
	}
	for (let attempt = 1;; attempt++) {
		try {
			return await downloadDatabaseExport(request, directory, deps)
		} catch (error) {
			if (!(error instanceof DatabaseExportError) || error.code !== 'export_cut' || attempt === DOWNLOADS) throw error
			deps.log(`download ${attempt} of ${DOWNLOADS} was cut: ${error.message}`)
		}
	}
}

const WAL_HEADER_BYTES = 32
const WAL_FRAME_HEADER_BYTES = 24

/**
 * SQLite's own proof of the files. It skips the log from the first frame it cannot read and still calls the rest sound,
 * so every frame of the log must count. Opened read-only, the log is never merged into the database, which would take
 * the database's size on the disk once more.
 */
export function checkDatabase({ path, walBytes }: ExportedDatabase): void {
	let faults: number
	try {
		const database = new Database(path, { readonly: true, strict: true })
		try {
			const integrity = database.query('PRAGMA integrity_check(1)').values()
			const pageSize = Number(database.query('PRAGMA page_size').values()[0]?.[0])
			const frames = walBytes === 0 ? 0 : (walBytes - WAL_HEADER_BYTES) / (pageSize + WAL_FRAME_HEADER_BYTES)
			const sound = integrity.length === 1 && integrity[0]?.[0] === 'ok'
				// Busy, frames in the log, frames merged; `NOOP` merges none.
				&& database.query('PRAGMA wal_checkpoint(NOOP)').values()[0]?.[1] === frames
				// An application's object always holds its ledger.
				&& database.query('SELECT 1 FROM sqlite_schema LIMIT 1').values().length === 1
			faults = sound ? database.query('SELECT 1 FROM pragma_foreign_key_check LIMIT 1').values().length : 1
		} finally {
			database.close()
		}
	} catch {
		faults = 1
	}
	if (faults > 0) throw new DatabaseExportError('export_corrupt', 'SQLite found the exported database damaged')
}

async function writeDump(job: DatabaseExportJob, path: string, deps: ExportJobDeps): Promise<void> {
	const bucket = createR2DumpBucket({
		accountId: job.accountId,
		apiToken: job.apiToken,
		bucket: job.bucket,
		...(job.bucketJurisdiction === undefined ? {} : { bucketJurisdictions: [job.bucketJurisdiction] }),
		fetch: deps.fetch,
		sleep: deps.sleep,
	})
	const { object, dump, bookmark, contractDigest } = job
	const written = await dumpSqliteFileTo(path, { object, dump, bookmark, contractDigest }, bucket)
	await bucket.put(databaseExportPartsKey(object, dump), JSON.stringify(written.parts))
	deps.log(`${written.parts.length} parts at ${OPS_DUMP_KEY({ object, dump, consistent: true }, 'data')}`)
}

async function timed<T>(deps: ExportJobDeps, what: string, work: () => Promise<T>): Promise<T> {
	const started = deps.now()
	const result = await work()
	deps.log(`${what} in ${Math.round((deps.now() - started) / 1000)} s`)
	return result
}

export async function freeBytes(directory: string): Promise<number> {
	const { bavail, bsize } = await statfs(directory)
	return bavail * bsize
}
