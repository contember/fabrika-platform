// A consistent dump of a SQLite file, an application object's database a local run left on disk, in the format the
// object's own export writes (ADR-0070 §2, ADR-0099): the export's steps run over the file, read inside one read
// transaction, and its parts are collected in memory instead of the environment's bucket. Bun only.

import {
	OPS_DUMP_KEY,
	OPS_IMPORT_OBJECT,
	type OpsDumpCursor,
	type OpsDumpManifest,
	type OpsDumpTable,
	type OpsExportScope,
	type OpsUploadedPart,
	parseOpsDumpManifest,
	parseOpsExportBeginAck,
	parseOpsExportCompleteAck,
	parseOpsExportPartAck,
} from '@fabrika/auth-core'
import type { SqliteCursor, SqliteValue } from '@fabrika/db/sqlite'
import { Database, type SQLQueryBindings } from 'bun:sqlite'
import { diagnosticExportStep } from './cloudflare/export.js'

/** A dump of a file: its manifest, consistent, and its data, the bytes `data.ndjson.gz` holds. */
export interface DumpedFile {
	readonly manifest: OpsDumpManifest
	readonly data: Uint8Array<ArrayBuffer>
}

/**
 * Dumps the SQLite database at `path`, opened read-only, under the object `import` and a fresh dump id, which the
 * importing Control replaces with its own; `contractDigest` names the contract the file's rows were written under.
 * Every step reads inside one read transaction, so a process that writes the file meanwhile changes nothing the dump
 * holds: it is consistent whatever runs beside it.
 */
export async function dumpSqliteFile(path: string, contractDigest: string): Promise<DumpedFile> {
	const database = new Database(path, { readonly: true, strict: true })
	try {
		database.run('BEGIN')
		try {
			return await dumpOpen(database, contractDigest)
		} finally {
			database.run('ROLLBACK')
		}
	} finally {
		database.close()
	}
}

/** The bookmark a dump of a file records in the manifest's place of the object's. */
export const FILE_BOOKMARK = 'file'

async function dumpOpen(database: Database, contractDigest: string): Promise<DumpedFile> {
	const bucket = new MemoryBucket()
	const scope: OpsExportScope = { object: OPS_IMPORT_OBJECT, generation: null, consistent: false, dump: Bun.randomUUIDv7() }
	const source = {
		storage: readOnlyStorage(database),
		bucket,
		// A file has no bookmark; nothing restores to the one a dump records.
		recovery: {
			getCurrentBookmark: () => Promise.resolve(FILE_BOOKMARK),
			getBookmarkForTime: () => Promise.reject(new Error('a file has no bookmarks')),
			onNextSessionRestoreBookmark: () => Promise.reject(new Error('a file has no bookmarks')),
			abort: () => {
				throw new Error('a file has no session to abort')
			},
		},
		contractDigest,
	}
	const begun = parseOpsExportBeginAck(await answered(await diagnosticExportStep(source, { ...scope, step: 'begin' })))
	if (begun === null) {
		throw new Error("the export's begin did not answer its acknowledgement")
	}
	const parts: OpsUploadedPart[] = []
	const tables: OpsDumpTable[] = []
	let cursor: OpsDumpCursor | null = null
	do {
		const part = parts.length + 1
		const ack = parseOpsExportPartAck(
			await answered(await diagnosticExportStep(source, { ...scope, step: 'part', uploadId: begun.uploadId, part, cursor })),
		)
		if (ack === null) {
			throw new Error("the export's part did not answer its acknowledgement")
		}
		parts.push(ack.uploaded)
		tables.push(...ack.tables)
		cursor = ack.next
	} while (cursor !== null)
	const completed = parseOpsExportCompleteAck(
		await answered(
			await diagnosticExportStep(source, { ...scope, step: 'complete', uploadId: begun.uploadId, bookmark: begun.bookmark, parts, tables }),
		),
	)
	const data = bucket.objects.get(OPS_DUMP_KEY(scope, 'data'))
	if (completed === null || data === undefined) {
		throw new Error("the export's complete did not answer its manifest")
	}
	// Read in one transaction, the dump is consistent, which only the object's export may otherwise claim.
	const manifest = parseOpsDumpManifest({ ...completed.manifest, consistent: true })
	if (manifest === null) {
		throw new Error("the dump's manifest does not parse as the wire's manifest")
	}
	return { manifest, data }
}

async function answered(response: Response): Promise<unknown> {
	const body: unknown = await response.json()
	if (!response.ok) {
		throw new Error(`the export refused the file: ${JSON.stringify(body)}`)
	}
	return body
}

/** The storage the export reads: `sql.exec` over the open transaction; it writes nothing and opens no transaction of its own. */
function readOnlyStorage(database: Database) {
	function exec(query: string, ...bindings: SqliteValue[]): SqliteCursor {
		const rows = database
			.query<Record<string, unknown>, SQLQueryBindings[]>(query)
			.all(...bindings.map((value) => (value instanceof ArrayBuffer ? new Uint8Array(value) : value)))
			.map((row) => Object.fromEntries(Object.entries(row).map(([name, value]) => [name, storedValue(value)])))
		return { toArray: () => rows, rowsWritten: 0 }
	}
	return {
		sql: { exec },
		transaction<T>(): Promise<T> {
			return Promise.reject(new Error('a dump of a file opens no transaction'))
		},
		transactionSync<T>(): T {
			throw new Error('a dump of a file opens no transaction')
		},
	}
}

/** A column value as a Durable Object answers it: a BLOB is an `ArrayBuffer`. */
function storedValue(value: unknown): SqliteValue {
	if (value === null || typeof value === 'string' || typeof value === 'number') {
		return value
	}
	if (value instanceof Uint8Array) {
		return value.slice().buffer
	}
	throw new Error('bun:sqlite answered a value a Durable Object never does')
}

/** The calls the export makes of an R2 bucket, kept in memory: one multipart upload, then the manifest. */
class MemoryBucket {
	readonly objects = new Map<string, Uint8Array<ArrayBuffer>>()
	readonly #uploads = new Map<string, { readonly key: string; readonly parts: Map<number, Uint8Array<ArrayBuffer>> }>()

	createMultipartUpload(key: string): { uploadId: string } {
		const uploadId = Bun.randomUUIDv7()
		this.#uploads.set(uploadId, { key, parts: new Map() })
		return { uploadId }
	}

	resumeMultipartUpload(key: string, uploadId: string) {
		const upload = this.#uploads.get(uploadId)
		if (upload === undefined || upload.key !== key) {
			throw new Error('no such multipart upload')
		}
		return {
			uploadPart: (part: number, bytes: Uint8Array) => {
				upload.parts.set(part, bytes.slice())
				return { etag: `part-${part}` }
			},
			complete: (parts: readonly { readonly partNumber: number }[]) => {
				const chunks = parts.map(({ partNumber }) => {
					const bytes = upload.parts.get(partNumber)
					if (bytes === undefined) {
						throw new Error('a completed part was never uploaded')
					}
					return bytes
				})
				this.objects.set(key, concat(chunks))
				this.#uploads.delete(uploadId)
			},
		}
	}

	head(key: string): { size: number } | null {
		const object = this.objects.get(key)
		return object === undefined ? null : { size: object.byteLength }
	}

	put(key: string, value: string): void {
		this.objects.set(key, new TextEncoder().encode(value))
	}
}

function concat(chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
	const joined = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0))
	let offset = 0
	for (const chunk of chunks) {
		joined.set(chunk, offset)
		offset += chunk.byteLength
	}
	return joined
}
