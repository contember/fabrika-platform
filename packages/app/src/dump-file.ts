// A consistent dump of a SQLite file, an application object's database a local run left on disk, in the format the
// object's own export writes (ADR-0070 §2, ADR-0099): the export's steps run over the file, read inside one read
// transaction, and its parts are collected in memory instead of the environment's bucket. And the way back: a
// consistent backup downloaded from the bucket written into a new SQLite file, checked as the importer checks it. And
// the object keys of the stored files a file's rows record, which an import copies from another environment. Bun only.

import {
	decodeOpsDumpLine,
	describeOpsDumpSchema,
	encodeOpsDumpRow,
	foldOpsTableHash,
	OPS_DUMP_KEY,
	OPS_DUMP_MAX_PARTS,
	OPS_DUMP_PAGE_ROWS,
	OPS_DUMP_PART_MAX_RAW_BYTES,
	OPS_DUMP_PART_MAX_ROWS,
	OPS_DUMP_PART_SIZE,
	OPS_EMPTY_TABLE_HASH,
	OPS_IMPORT_OBJECT,
	type OpsDumpCursor,
	type OpsDumpManifest,
	type OpsDumpSchemaEntry,
	type OpsDumpTable,
	type OpsDumpTablePlan,
	type OpsExportPartAck,
	type OpsExportScope,
	parseOpsExportBeginAck,
	parseOpsExportCompleteAck,
	parseOpsExportPartAck,
	planOpsDump,
} from '@fabrika/auth-core'
import { FILES_TABLE } from '@fabrika/db/migrations'
import type { SqliteCursor, SqliteStorage, SqliteValue } from '@fabrika/db/sqlite'
import { Database, type SQLQueryBindings } from 'bun:sqlite'
import { unlink } from 'node:fs/promises'
import { fileExportStep } from './cloudflare/export.js'
import { gunzipWithin, insertRow, readPage } from './cloudflare/import.js'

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
	return await inReadTransaction(path, (database) => dumpOpen(database, contractDigest))
}

/**
 * The dump of `dumpSqliteFile` and the object keys of the stored files its rows record, as `storedFileKeys` reads them,
 * inside the same read transaction: both are one snapshot of the file, whatever writes it meanwhile.
 */
export async function dumpSqliteFileWithStoredFiles(
	path: string,
	contractDigest: string,
): Promise<{ readonly dumped: DumpedFile; readonly storedFileKeys: string[] | null }> {
	return await inReadTransaction(path, async (database) => {
		const keys = storedFileKeysOf(database)
		return { dumped: await dumpOpen(database, contractDigest), storedFileKeys: keys }
	})
}

/**
 * The object keys of the stored files the SQLite database at `path` records (`fabrika_files.object_key`), distinct and in
 * ascending order; `null` when it has no such table. Opened read-only.
 */
export function storedFileKeys(path: string): string[] | null {
	const database = new Database(path, { readonly: true, strict: true })
	try {
		return storedFileKeysOf(database)
	} finally {
		database.close()
	}
}

/** Run `read` over the database at `path`, opened read-only, inside one read transaction. */
async function inReadTransaction<T>(path: string, read: (database: Database) => Promise<T>): Promise<T> {
	const database = new Database(path, { readonly: true, strict: true })
	try {
		database.run('BEGIN')
		try {
			return await read(database)
		} finally {
			database.run('ROLLBACK')
		}
	} finally {
		database.close()
	}
}

function storedFileKeysOf(database: Database): string[] | null {
	const table = database.query('SELECT 1 AS found FROM sqlite_schema WHERE type = ? AND name = ?').get('table', FILES_TABLE)
	if (table === null) return null
	const rows = database.query(`SELECT DISTINCT object_key AS key FROM ${FILES_TABLE}`).all()
	// Sorted here, not by SQLite's collation, so the order is the one Control holds the keys to.
	return rows.flatMap((row) => (typeof row === 'object' && row !== null && 'key' in row && typeof row.key === 'string' ? [row.key] : [])).sort()
}

/** The bookmark a dump of a file records in the manifest's place of the object's. */
export const FILE_BOOKMARK = 'file'

/** What a dump written into a bucket names: the object it is of, its id, and the point of the object's history it holds. */
export interface FileDumpTarget {
	readonly object: string
	readonly dump: string
	readonly bookmark: string
	/** The contract the file's rows were written under. */
	readonly contractDigest: string
}

/** The calls a dump makes of the bucket it is written into, as an R2 binding answers them. */
export interface DumpBucket {
	createMultipartUpload(key: string): Promise<{ readonly uploadId: string }> | { readonly uploadId: string }
	resumeMultipartUpload(key: string, uploadId: string): {
		uploadPart(part: number, bytes: Uint8Array<ArrayBuffer>): Promise<{ readonly etag: string }> | { readonly etag: string }
		complete(parts: readonly { readonly partNumber: number; readonly etag: string }[]): Promise<void> | void
	}
	head(key: string): Promise<{ readonly size: number } | null> | { readonly size: number } | null
	put(key: string, value: string): Promise<void> | void
}

/** A dump written into a bucket: its manifest, and the answer to each part's step, which Control records of a dump. */
export interface WrittenDump {
	readonly manifest: OpsDumpManifest
	readonly parts: readonly OpsExportPartAck[]
}

/**
 * Dumps the SQLite database at `path`, opened read-only, into `bucket` under `target`'s keys, as the object's own
 * consistent export writes them (ADR-0070 §2). Each part is uploaded before the next one is read, so memory holds one
 * part however large the file is.
 */
export async function dumpSqliteFileTo(path: string, target: FileDumpTarget, bucket: DumpBucket): Promise<WrittenDump> {
	return await inReadTransaction(path, (database) => dumpInto(database, target, bucket))
}

async function dumpOpen(database: Database, contractDigest: string): Promise<DumpedFile> {
	const bucket = new MemoryBucket()
	const target = { object: OPS_IMPORT_OBJECT, dump: Bun.randomUUIDv7(), bookmark: FILE_BOOKMARK, contractDigest }
	const { manifest } = await dumpInto(database, target, bucket)
	const data = bucket.objects.get(OPS_DUMP_KEY(scopeOf(target), 'data'))
	if (data === undefined) {
		throw new Error('the dump holds no data')
	}
	return { manifest, data }
}

/** Read in one transaction, the dump is consistent, which only an object's own export may otherwise claim. */
function scopeOf(target: FileDumpTarget): OpsExportScope {
	return { object: target.object, generation: null, consistent: true, dump: target.dump }
}

async function dumpInto(database: Database, target: FileDumpTarget, bucket: DumpBucket): Promise<WrittenDump> {
	const scope = scopeOf(target)
	const source = {
		storage: readOnlyStorage(database),
		bucket,
		// The bookmark is the target's; the file itself has no history.
		recovery: {
			getCurrentBookmark: () => Promise.resolve(target.bookmark),
			getBookmarkForTime: () => Promise.reject(new Error('a file has no bookmarks')),
			onNextSessionRestoreBookmark: () => Promise.reject(new Error('a file has no bookmarks')),
			abort: () => {
				throw new Error('a file has no session to abort')
			},
		},
		contractDigest: target.contractDigest,
	}
	const begun = parseOpsExportBeginAck(await answered(await fileExportStep(source, { ...scope, step: 'begin' })))
	if (begun === null) {
		throw new Error("the export's begin did not answer its acknowledgement")
	}
	const parts: OpsExportPartAck[] = []
	let cursor: OpsDumpCursor | null = null
	do {
		const part = parts.length + 1
		if (part > OPS_DUMP_MAX_PARTS) {
			throw new Error('the dump needs more parts than an upload holds')
		}
		const ack = parseOpsExportPartAck(
			await answered(await fileExportStep(source, { ...scope, step: 'part', uploadId: begun.uploadId, part, cursor })),
		)
		if (ack === null) {
			throw new Error("the export's part did not answer its acknowledgement")
		}
		parts.push(ack)
		cursor = ack.next
	} while (cursor !== null)
	const completed = parseOpsExportCompleteAck(
		await answered(
			await fileExportStep(source, {
				...scope,
				step: 'complete',
				uploadId: begun.uploadId,
				bookmark: begun.bookmark,
				parts: parts.map((ack) => ack.uploaded),
				tables: parts.flatMap((ack) => ack.tables),
			}),
		),
	)
	if (completed === null) {
		throw new Error("the export's complete did not answer its manifest")
	}
	return { manifest: completed.manifest, parts }
}

async function answered(response: Response): Promise<unknown> {
	const body: unknown = await response.json()
	if (!response.ok) {
		throw new Error(`the export refused the file: ${JSON.stringify(body)}`)
	}
	return body
}

/** `sql.exec` over `database`, answering values as a Durable Object answers them. */
function fileExec(database: Database) {
	return (query: string, ...bindings: SqliteValue[]): SqliteCursor => {
		const rows = database
			.query<Record<string, unknown>, SQLQueryBindings[]>(query)
			.all(...bindings.map((value) => (value instanceof ArrayBuffer ? new Uint8Array(value) : value)))
			.map((row) => Object.fromEntries(Object.entries(row).map(([name, value]) => [name, storedValue(value)])))
		return { toArray: () => rows, rowsWritten: 0 }
	}
}

/** The storage the export reads: `sql.exec` over the open transaction; it writes nothing and opens no transaction of its own. */
function readOnlyStorage(database: Database) {
	const exec = fileExec(database)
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
class MemoryBucket implements DumpBucket {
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

/** What a SQLite file written from a consistent dump holds: each table and its row count, verified against the manifest. */
export interface WrittenDumpFile {
	readonly tables: readonly { readonly name: string; readonly rows: number }[]
}

/**
 * Writes a consistent backup into a new SQLite file at `path`: `manifest` and its data, the bytes of `data.ndjson.gz`
 * at `dataPath`. Every part is checked against the manifest's size and SHA-256 before it is read, as the importer checks
 * it, the tables are created from the manifest's DDL and loaded with the importer's own row writer, the indexes, views
 * and triggers follow the rows, and each table's count and hash, then every foreign key, are checked before the file is
 * committed. Throws, deleting the file, on any difference. `path` must not exist.
 */
export async function writeDumpSqliteFile(manifest: OpsDumpManifest, dataPath: string, path: string): Promise<WrittenDumpFile> {
	if (!manifest.consistent) {
		throw new Error('the dump is not a consistent backup')
	}
	if (await Bun.file(path).exists()) {
		throw new Error(`${path} exists; a written dump never replaces a file`)
	}
	const database = new Database(path, { create: true, strict: true })
	try {
		// Deferred keys (a cycle) are written as they are: the check after the load covers them.
		database.run('PRAGMA foreign_keys = OFF')
		// A view or trigger of the dump may call no function with side effects.
		database.run('PRAGMA trusted_schema = OFF')
		database.run('BEGIN')
		const tables = await loadInto(database, manifest, dataPath)
		database.run('COMMIT')
		database.close()
		return { tables }
	} catch (error) {
		database.close()
		await unlink(path).catch(() => {})
		throw error
	}
}

/** `sqlite_sequence` is SQLite's own: the first `AUTOINCREMENT` table creates it, and its DDL cannot be run. */
const SQLITE_SEQUENCE = 'sqlite_sequence'
const SEQUENCE_HELPER = 'fabrika_dump_sequence_helper'

/** The statement each kind of schema entry is, as SQLite stores it (keywords upper case, `IF NOT EXISTS` dropped). */
const SCHEMA_STATEMENT: Readonly<Record<OpsDumpSchemaEntry['type'], RegExp>> = {
	table: /^CREATE TABLE /,
	index: /^CREATE (UNIQUE )?INDEX /,
	view: /^CREATE VIEW /,
	trigger: /^CREATE TRIGGER /,
}

/**
 * Run one schema entry of the dump. The text is the application's, and here no authorizer stands between it and the
 * operator's machine: only one statement of the entry's kind runs (`prepare` compiles the first), and SQLite must then
 * store exactly that text under the entry's name, so a second statement or another object is refused.
 */
function createSchemaEntry(database: Database, entry: OpsDumpSchemaEntry): void {
	if (!SCHEMA_STATEMENT[entry.type].test(entry.sql)) {
		throw new Error(`the dump's DDL for ${entry.type} ${entry.name} is not a CREATE ${entry.type.toUpperCase()} statement`)
	}
	database.prepare(entry.sql).run()
	const stored = database.query<{ sql: string | null }, [string, string]>('SELECT sql FROM sqlite_schema WHERE type = ? AND name = ?').get(
		entry.type,
		entry.name,
	)
	if (stored?.sql !== entry.sql) {
		throw new Error(`the dump's DDL for ${entry.type} ${entry.name} is not the one statement that creates it`)
	}
}

function schemaHolds(database: Database, type: OpsDumpSchemaEntry['type'], name: string): boolean {
	return database.query<{ found: number }, [string, string]>('SELECT 1 AS found FROM sqlite_schema WHERE type = ? AND name = ?').get(type, name)
		!== null
}

async function loadInto(database: Database, manifest: OpsDumpManifest, dataPath: string): Promise<WrittenDumpFile['tables']> {
	const exec = fileExec(database)
	const storage: SqliteStorage = {
		sql: { exec },
		transaction: () => Promise.reject(new Error('the file is written in one transaction')),
		transactionSync: () => {
			throw new Error('the file is written in one transaction')
		},
	}
	for (const entry of manifest.ddl) {
		if (entry.type === 'table' && entry.name !== SQLITE_SEQUENCE) {
			createSchemaEntry(database, entry)
		}
	}
	// It outlives the last `AUTOINCREMENT` table, so a dump may list it with no table that creates it.
	if (manifest.tables.some((table) => table.name === SQLITE_SEQUENCE) && !schemaHolds(database, 'table', SQLITE_SEQUENCE)) {
		database.run(`CREATE TABLE ${SEQUENCE_HELPER} (id INTEGER PRIMARY KEY AUTOINCREMENT)`)
		database.run(`DROP TABLE ${SEQUENCE_HELPER}`)
	}
	const plan = planOpsDump(describeOpsDumpSchema((query, ...bindings) => exec(query, ...bindings).toArray()))
	if ('refused' in plan) {
		throw new Error(`the dump's schema is not one a dump loads (${plan.refused}${plan.table === null ? '' : `, table ${plan.table}`})`)
	}
	const names = plan.tables.map((table) => table.name).sort()
	if (names.join('\n') !== manifest.tables.map((table) => table.name).sort().join('\n')) {
		throw new Error("the tables the dump's DDL creates are not the tables its manifest lists")
	}
	// Every value is written as it is; nothing waits for a link pass.
	const tables = new Map(plan.tables.map((table) => [table.name, { ...table, deferred: [] }]))
	const data = Bun.file(dataPath)
	if (data.size !== manifest.parts.reduce((total, part) => total + part.size, 0)) {
		throw new Error("the dump's data is not the size its manifest lists")
	}
	for (const part of manifest.parts) {
		const offset = (part.part - 1) * OPS_DUMP_PART_SIZE
		const bytes = new Uint8Array(await data.slice(offset, offset + part.size).arrayBuffer())
		if (bytes.length !== part.size || new Bun.CryptoHasher('sha256').update(bytes).digest('hex') !== part.sha256) {
			throw new Error(`part ${part.part} of the dump is not the one its manifest lists`)
		}
		const text = await gunzipWithin(bytes, OPS_DUMP_PART_MAX_RAW_BYTES)
		const lines = text?.split('\n')
		if (lines === undefined || lines.pop() !== '' || lines.length > OPS_DUMP_PART_MAX_ROWS) {
			throw new Error(`part ${part.part} of the dump does not decompress into its lines`)
		}
		for (const encoded of lines) {
			const line = decodeOpsDumpLine(encoded)
			const table = line === null ? undefined : tables.get(line.table)
			if (line === null || table === undefined || line.row.length !== table.columns.length + 1 || line.row[0]?.type !== 'integer') {
				throw new Error(`part ${part.part} of the dump holds a line its schema does not`)
			}
			insertRow(storage, table, line.row)
		}
	}
	for (const type of ['index', 'view', 'trigger'] as const) {
		for (const entry of manifest.ddl) {
			if (entry.type === type) {
				createSchemaEntry(database, entry)
			}
		}
	}
	const written = plan.tables.map((table) => verifyTable(storage, table, manifest.tables))
	if (database.query('PRAGMA foreign_key_check').all().length > 0) {
		throw new Error('a row of the dump references a row it does not hold')
	}
	return written
}

/** The table's rows, read back as the importer's verification reads them, against the manifest's count and hash. */
function verifyTable(storage: SqliteStorage, table: OpsDumpTablePlan, listed: readonly OpsDumpTable[]): { name: string; rows: number } {
	let rows = 0
	let hash = OPS_EMPTY_TABLE_HASH
	let after: string | null = null
	for (;;) {
		const page = readPage(storage, table, after)
		rows += page.length
		hash = foldOpsTableHash(hash, page.map((row) => encodeOpsDumpRow(row)))
		const last = page.at(-1)?.[0]
		if (page.length < OPS_DUMP_PAGE_ROWS || last === undefined || last === null || last.type !== 'integer') {
			break
		}
		after = last.value
	}
	const expected = listed.find((entry) => entry.name === table.name)
	if (expected === undefined || expected.rows !== rows || expected.hash !== hash) {
		throw new Error(`table ${table.name} does not hold the rows the dump's manifest lists`)
	}
	return { name: table.name, rows }
}
