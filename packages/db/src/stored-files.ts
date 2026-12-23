// The framework's side of `fabrika_files` (`@fabrika/db/migrations`): every stored file, a value a table's file column
// references by id. `@fabrika/app` stages a file's row before its object, on a connection of its own; the data layer
// claims it at its first reference, in the handler's transaction, and reads its metadata beside every row; the sweep
// deletes a file no column references in three steps. Each operation is a fixed statement on the database's clock,
// reached only through `@fabrika/db/framework`. A statement that names an application table builds it from the
// table policies' validated identifiers, never from a caller's value.

import { freeze } from './builtins'
import { type FixedParameter, runFixedStatement, type Session, sessionOf, type SqlDialect } from './database'
import { DatabaseError, QueryRefusedError } from './errors'
import { isPlainIdentifier } from './identifier'
import { type DialectTexts, fencedTransaction, SQLITE_NOW, sqliteNowPlus, sqliteTimestamp } from './job-leases'
import { FILE_DELETIONS_TABLE, FILES_TABLE } from './migrations'
import type { DataLayerRuntime } from './store'
import { storedTimestamp } from './temporal'

const F = FILES_TABLE
const D = FILE_DELETIONS_TABLE

/** A stored file's states: written, waiting for its first reference, for its scan, served, or refused by the scan. */
export const STORED_FILE_STATUSES = ['pending', 'quarantined', 'live', 'rejected'] as const

export type StoredFileStatus = (typeof STORED_FILE_STATUSES)[number]

/** What a file reference carries: the file's metadata, never its bytes or its object. */
export interface StoredFileMeta {
	readonly id: string
	readonly kind: string
	readonly name: string | null
	readonly type: string
	readonly size: number
	readonly status: StoredFileStatus
	/** The SHA-256 (lowercase hex) of the bytes, recorded once the object is written; `null` before, or for a migrated file without one. */
	readonly sha256: string | null
}

/** A file about to be written: its row comes first, then the object under `objectKey`. */
export interface StagedFile {
	readonly id: string
	readonly kind: string
	readonly objectKey: string
	readonly contentType: string
	readonly name: string | null
	/** The request (or job attempt) that writes it: only it may claim the file while it is pending. */
	readonly request: string
}

/** A stored file as a byte consumer reads it: only a live one is served, by its scanned version when its kind scans. */
export interface ServedFile extends StoredFileMeta {
	readonly objectKey: string
	readonly objectVersion: string | null
}

/** What the scan pass needs of a quarantined file. */
export interface QuarantinedStoredFile {
	readonly id: string
	readonly objectKey: string
	readonly size: number
	readonly sha256: string
	readonly contentType: string
	readonly scanAttempts: number
	readonly dueSince: Date
}

/** A file column the sweep looks a file up in: an application table's column, both validated identifiers. */
export interface FileColumnRef {
	readonly table: string
	readonly column: string
}

/** What a reference write learns of a file it locked. */
export interface LockedFile {
	readonly kind: string
	readonly status: StoredFileStatus
	readonly request: string | null
	readonly scope: string | null
	/** Whether it is still within the pending grace, counted from its creation. */
	readonly fresh: boolean
}

export interface StoredFiles {
	/** Commits the `pending` row of a file whose object is written next, on a connection of its own: the cleanup intent. */
	stage(file: StagedFile): Promise<void>
	/** Records the written object's size and digest on its pending row, on a connection of its own. */
	written(id: string, written: { readonly size: number; readonly sha256: string }): Promise<void>
	/**
	 * Deletes a pending row this request wrote and nobody claimed, and records its object for deletion, in one
	 * statement: the object key, or `null` when the file was claimed (or is gone).
	 */
	abandon(id: string, request: string): Promise<string | null>
	/** A file as a byte consumer reads it, in `using` or on its own; `null` when the sweep deleted it. */
	find(id: string, using?: Session): Promise<ServedFile | null>
	/** Quarantines a live file of a scanning kind again when it has no scanned version, so the scan decides once more. */
	requarantine(id: string, version: string | null): Promise<void>
	/** Each file's metadata, by id, in `using`: what the data layer answers in a file column. */
	metadata(using: Session, ids: readonly string[]): Promise<ReadonlyMap<string, StoredFileMeta>>
	// The scan pass, each verdict fenced by the scan job's lease.
	quarantined(kinds: readonly string[], limit: number, now: Date): Promise<readonly QuarantinedStoredFile[]>
	promote(id: string, sha256: string, version: string): Promise<boolean>
	/** Counts the try that makes `attempts`, and makes the file due at `after`; `false` when that try was counted already. */
	deferScan(id: string, attempts: number, after: Date): Promise<boolean>
	/** Makes a file of `attempts` tries due at `after` and counts none. */
	postponeScan(id: string, attempts: number, after: Date): Promise<boolean>
	reject(id: string): Promise<boolean>
	// The sweep. A queued object key is a tombstone: its object outlives its row by the retention window.
	/** At most `limit` queued object keys recorded at or before `cutoff` (equality is due), oldest first. */
	dueDeletions(limit: number, cutoff: Date): Promise<readonly string[]>
	/** Takes a due key out of the queue before its object is deleted; `false` when a cancel or a requeue got there first. */
	claimDeletion(objectKey: string, cutoff: Date): Promise<boolean>
	forgetDeletion(objectKey: string): Promise<void>
	/** Takes `objectKeys` out of the queue, so their objects stay; no flow calls it (ADR-0070 §5). The number taken. */
	cancelDeletions(objectKeys: readonly string[]): Promise<number>
	/** Clears the legacy marker of every migrated file that one of `columns` references: it is an ordinary file now. */
	adoptReferenced(columns: readonly FileColumnRef[]): Promise<number>
	/**
	 * One window of the sweep's walk over the files past the grace, oldest first: the next `window` of them after `after`
	 * (from the oldest when `null`), the ones among them that no column of `columns` references (pending ones included),
	 * and where the next window starts, `null` after the last. A walk looks at each file once, however few are
	 * unreferenced, and no statement reads more than `window` files.
	 */
	unreferencedWindow(columns: readonly FileColumnRef[], after: SweepCursor | null, window: number, graceMs: number): Promise<UnreferencedWindow>
	/**
	 * Deletes the row of an unreferenced file and records its object for deletion, in one transaction; `null` when it
	 * survived: a reference exists (the foreign key refuses the delete), or it is legacy or within the grace.
	 */
	remove(id: string, graceMs: number): Promise<string | null>
}

/** Where the sweep's walk resumes: the last file it looked at, by its creation instant as the database reads it and its id. */
export interface SweepCursor {
	readonly createdAt: string
	readonly id: string
}

/** One window of the sweep's walk (`unreferencedWindow`). */
export interface UnreferencedWindow {
	readonly ids: readonly string[]
	readonly next: SweepCursor | null
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** Postgres' code of a foreign key violation, which the SQLite engine maps its own to: the delete of a referenced file. */
const FOREIGN_KEY_VIOLATION = '23503'

const SERVED_COLUMNS = `id::text as id, kind, name, content_type, size, status, sha256, object_key, object_version`
const SQLITE_SERVED_COLUMNS = `id, kind, name, content_type, size, status, sha256, object_key, object_version`
const N = SQLITE_NOW
// A tombstone's instant in whole milliseconds, as SQLite stores it: the sweep's cutoff is a `Date`, and a key recorded
// in the cutoff's own millisecond is due (equality), not one microsecond past it.
const RECORDED_NOW = `date_trunc('milliseconds', now())`

const SQL_STAGE: DialectTexts = {
	postgres: `insert into ${F} (id, kind, status, object_key, content_type, name, request, created_at)
values ($1::uuid, $2, 'pending', $3, $4, $5, $6, now())`,
	sqlite: `insert into ${F} (id, kind, status, object_key, content_type, name, request, created_at)
values (?1, ?2, 'pending', ?3, ?4, ?5, ?6, ${N})`,
}

const SQL_WRITTEN: DialectTexts = {
	postgres: `update ${F} set size = $2::bigint, sha256 = $3 where id = $1::uuid and status = 'pending' returning id`,
	sqlite: `update ${F} set size = cast(?2 as integer), sha256 = ?3 where id = ?1 and status = 'pending' returning id`,
}

const SQL_ABANDON = `with gone as (delete from ${F} where id = $1::uuid and status = 'pending' and request = $2 returning object_key)
insert into ${D} (object_key, recorded_at) select object_key, ${RECORDED_NOW} from gone on conflict (object_key) do nothing returning object_key`

// SQLite has no data-modifying CTE: the delete and the record of its object are two statements in one transaction.
const SQLITE_ABANDON = `delete from ${F} where id = ?1 and status = 'pending' and request = ?2 returning object_key`
const SQLITE_RECORD_ABANDONED =
	`insert into ${D} (object_key, recorded_at) values (?1, ${N}) on conflict (object_key) do nothing returning object_key`

const SQL_FIND: DialectTexts = {
	postgres: `select ${SERVED_COLUMNS} from ${F} where id = $1::uuid`,
	sqlite: `select ${SQLITE_SERVED_COLUMNS} from ${F} where id = ?1`,
}

const SQL_REQUARANTINE: DialectTexts = {
	postgres: `update ${F} set status = 'quarantined', object_version = null, scan_attempts = 0, scan_after = now()
where id = $1::uuid and status = 'live' and object_version is not distinct from $2`,
	sqlite: `update ${F} set status = 'quarantined', object_version = null, scan_attempts = 0, scan_after = ${N}
where id = ?1 and status = 'live' and object_version is ?2`,
}

// The ids are one parameter: a comma-separated list on Postgres, a JSON array on SQLite.
const SQL_METADATA: DialectTexts = {
	postgres: `select id::text as id, kind, name, content_type, size, status, sha256 from ${F}
where id = any(string_to_array($1, ',')::uuid[])`,
	sqlite: `select id, kind, name, content_type, size, status, sha256 from ${F}
where id in (select value from json_each(?1))`,
}

const SQL_QUARANTINED: DialectTexts = {
	postgres: `select id::text as id, object_key, size, sha256, content_type, scan_attempts, coalesce(scan_after, created_at) as due_since
from ${F} where status = 'quarantined' and kind = any(string_to_array($1, ',')) and (scan_after is null or scan_after < $2::timestamptz)
order by scan_after nulls first, created_at limit $3::int`,
	sqlite: `select id, object_key, size, sha256, content_type, scan_attempts, coalesce(scan_after, created_at) as due_since
from ${F} where status = 'quarantined' and kind in (select value from json_each(?1)) and (scan_after is null or scan_after < ?2)
order by scan_after nulls first, created_at limit ?3`,
}

const SQL_PROMOTE: DialectTexts = {
	postgres: `update ${F} set status = 'live', object_version = $3 where id = $1::uuid and status = 'quarantined' and sha256 = $2 returning id`,
	sqlite: `update ${F} set status = 'live', object_version = ?3 where id = ?1 and status = 'quarantined' and sha256 = ?2 returning id`,
}

const SQL_DEFER: DialectTexts = {
	postgres: `update ${F} set scan_attempts = $2::int, scan_after = $3::timestamptz
where id = $1::uuid and status = 'quarantined' and scan_attempts = $2::int - 1 returning id`,
	sqlite: `update ${F} set scan_attempts = ?2, scan_after = ?3
where id = ?1 and status = 'quarantined' and scan_attempts = ?2 - 1 returning id`,
}

const SQL_POSTPONE: DialectTexts = {
	postgres: `update ${F} set scan_after = $3::timestamptz
where id = $1::uuid and status = 'quarantined' and scan_attempts = $2::int returning id`,
	sqlite: `update ${F} set scan_after = ?3
where id = ?1 and status = 'quarantined' and scan_attempts = ?2 returning id`,
}

const SQL_REJECT: DialectTexts = {
	postgres: `update ${F} set status = 'rejected' where id = $1::uuid and status = 'quarantined' returning id`,
	sqlite: `update ${F} set status = 'rejected' where id = ?1 and status = 'quarantined' returning id`,
}

const SQL_DUE: DialectTexts = {
	postgres: `select object_key from ${D} where recorded_at <= $2::timestamptz order by recorded_at limit $1::int`,
	sqlite: `select object_key from ${D} where recorded_at <= ?2 order by recorded_at limit ?1`,
}

const SQL_CLAIM_DELETION: DialectTexts = {
	postgres: `delete from ${D} where object_key = $1 and recorded_at <= $2::timestamptz returning object_key`,
	sqlite: `delete from ${D} where object_key = ?1 and recorded_at <= ?2 returning object_key`,
}

const SQL_FORGET: DialectTexts = {
	postgres: `delete from ${D} where object_key = $1`,
	sqlite: `delete from ${D} where object_key = ?1`,
}

// The keys are one parameter, a JSON array.
const SQL_CANCEL: DialectTexts = {
	postgres: `delete from ${D} where object_key in (select jsonb_array_elements_text($1::jsonb)) returning object_key`,
	sqlite: `delete from ${D} where object_key in (select value from json_each(?1)) returning object_key`,
}

const SQL_REMOVE = `with gone as (
	delete from ${F} where id = $1::uuid and legacy is null and created_at < now() - $2::bigint * interval '1 millisecond' returning object_key
)
insert into ${D} (object_key, recorded_at) select object_key, ${RECORDED_NOW} from gone
on conflict (object_key) do update set recorded_at = excluded.recorded_at returning object_key`

const SQLITE_REMOVE = `delete from ${F} where id = ?1 and legacy is null and created_at < ${sqliteNowPlus('-?2')} returning object_key`
// A key queued again restarts its window: the removal is fresh.
const SQLITE_RECORD_REMOVED =
	`insert into ${D} (object_key, recorded_at) values (?1, ${N}) on conflict (object_key) do update set recorded_at = excluded.recorded_at returning object_key`

/** The lock a reference write takes: a file being deleted cannot gain a reference, and a referenced one is not deleted. */
const SQL_LOCK: DialectTexts = {
	postgres: `select kind, status, request, scope, created_at > now() - $2::bigint * interval '1 millisecond' as fresh
from ${F} where id = $1::uuid for share`,
	// No lock: while the reference write's transaction is open, the Durable Object runs no sweep.
	sqlite: `select kind, status, request, scope, created_at > ${sqliteNowPlus('-?2')} as fresh
from ${F} where id = ?1`,
}

const SQL_CLAIM: DialectTexts = {
	postgres: `update ${F} set status = $2 where id = $1::uuid and status = 'pending' returning id`,
	sqlite: `update ${F} set status = ?2 where id = ?1 and status = 'pending' returning id`,
}

/** The first dimensional reference stamps the scope; one from another top-level scope matches nothing. */
const SQL_STAMP: DialectTexts = {
	postgres: `update ${F} set scope = $2 where id = $1::uuid and (scope is null or scope = $2) returning id`,
	sqlite: `update ${F} set scope = ?2 where id = ?1 and (scope is null or scope = ?2) returning id`,
}

/** Runs the text of `session`'s dialect. */
function run(session: Session, texts: DialectTexts, parameters: readonly FixedParameter[]): Promise<readonly unknown[]> {
	return runFixedStatement(session, texts[session.dialect], parameters)
}

/**
 * SQLite's form of a delete that records its object for deletion: the delete, then the record, in one transaction.
 * The record's object key, or `null` when nothing was deleted or recorded.
 */
function deleteAndRecord(session: Session, deletion: string, parameters: readonly FixedParameter[], recording: string): Promise<string | null> {
	return session.transaction(async (transaction) => {
		const [gone] = await runFixedStatement(transaction, deletion, parameters)
		if (gone === undefined) {
			return null
		}
		const [recorded] = await runFixedStatement(transaction, recording, [text(record(gone), 'object_key')])
		return recorded === undefined ? null : text(record(recorded), 'object_key')
	})
}

/**
 * The statement of one window of the sweep's walk, resumed after a cursor (`?3`/`$3`, `?4`/`$4`) or from the oldest file.
 * The window is cut by the partial index on created_at; only its rows are checked against the file columns. The
 * cursor's instant is the database's own ISO text, so it binds back exactly.
 */
export function unreferencedWindowStatement(dialect: SqlDialect, columns: readonly FileColumnRef[], resumed: boolean): string {
	return dialect === 'sqlite'
		? `with w as (select f.id as id, f.created_at as created_at from ${F} f
where f.legacy is null and f.created_at < ${sqliteNowPlus('-?1')}${resumed ? ' and (f.created_at > ?3 or (f.created_at = ?3 and f.id > ?4))' : ''}
order by f.created_at, f.id limit ?2)
select f.id as id, f.created_at as created_at, case when (${referencedBy(columns)}) then 0 else 1 end as unreferenced from w f
order by f.created_at, f.id`
		: `with w as (select f.id, f.created_at from ${F} f
where f.legacy is null and f.created_at < now() - $1::bigint * interval '1 millisecond'${
			resumed ? ' and (f.created_at, f.id) > ($3::timestamptz, $4::uuid)' : ''
		}
order by f.created_at, f.id limit $2::int)
select f.id::text as id, to_json(f.created_at) #>> '{}' as created_at, case when (${referencedBy(columns)}) then 0 else 1 end as unreferenced
from w f order by f.created_at, f.id`
}

/** `exists (select 1 from <table> where <column> = f.id)`, one per column, over the policies' validated identifiers. */
function referencedBy(columns: readonly FileColumnRef[]): string {
	if (columns.length === 0) {
		return 'false'
	}
	return columns.map(({ table, column }) => {
		if (!isPlainIdentifier(table) || !isPlainIdentifier(column)) {
			throw new QueryRefusedError('invalid_name', 'a file column is named by plain identifiers')
		}
		return `exists (select 1 from ${table} r where r.${column} = f.id)`
	}).join(' or ')
}

function uuid(value: string): string {
	if (!UUID.test(value)) {
		throw new QueryRefusedError('invalid_argument', 'a stored file is named by its UUID')
	}
	return value
}

function positive(value: number, what: string): number {
	if (!Number.isSafeInteger(value) || value < 1) {
		throw new QueryRefusedError('invalid_argument', `${what} must be a whole number of at least 1`)
	}
	return value
}

function record(row: unknown): Readonly<Record<string, unknown>> {
	if (typeof row !== 'object' || row === null) {
		throw new QueryRefusedError('unexpected_row', `${F} answered a row that is not an object`)
	}
	return Object.fromEntries(Object.entries(row))
}

function text(row: Readonly<Record<string, unknown>>, column: string): string {
	const value = row[column]
	if (typeof value !== 'string') {
		throw new QueryRefusedError('unexpected_row', `${F}.${column} came back as ${typeof value}`)
	}
	return value
}

function nullableText(row: Readonly<Record<string, unknown>>, column: string): string | null {
	const value = row[column]
	return typeof value === 'string' ? value : null
}

/** BIGINT and INTEGER come back as strings or numbers; a pending row has no size yet, which reads as 0. */
function count(row: Readonly<Record<string, unknown>>, column: string): number {
	const value = row[column] === null ? 0 : Number(row[column])
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new QueryRefusedError('unexpected_row', `${F}.${column} is not a non-negative integer`)
	}
	return value
}

const SHA256 = /^[0-9a-f]{64}$/
const STORED_SHA256 = /^[0-9a-fA-F]{64}$/

/**
 * The recorded digest in lowercase; `null` when none was recorded. `written` records lowercase, but a migrated
 * collection's writer did not have to, and the copy keeps its text.
 */
function digest(row: Readonly<Record<string, unknown>>): string | null {
	const value = row['sha256']
	if (value === null) {
		return null
	}
	if (typeof value !== 'string' || !STORED_SHA256.test(value)) {
		throw new QueryRefusedError('unexpected_row', `${F}.sha256 is not a hex SHA-256`)
	}
	return value.toLowerCase()
}

function status(row: Readonly<Record<string, unknown>>): StoredFileStatus {
	const value = row['status']
	const found = STORED_FILE_STATUSES.find((candidate) => candidate === value)
	if (found === undefined) {
		throw new QueryRefusedError('unexpected_row', `${F}.status is not a file state`)
	}
	return found
}

/** A timestamp column: a `Date` from Postgres, a stored ISO text from SQLite. */
function date(session: Session, row: Readonly<Record<string, unknown>>, column: string): Date {
	const value = session.dialect === 'sqlite' ? sqliteTimestamp(row[column], `${F}.${column}`) : row[column]
	if (!(value instanceof Date)) {
		throw new QueryRefusedError('unexpected_row', `${F}.${column} came back as ${typeof value}`)
	}
	return value
}

function metaOf(row: Readonly<Record<string, unknown>>): StoredFileMeta {
	return freeze({
		id: text(row, 'id'),
		kind: text(row, 'kind'),
		name: nullableText(row, 'name'),
		type: text(row, 'content_type'),
		size: count(row, 'size'),
		status: status(row),
		sha256: digest(row),
	})
}

/** Locks file `id` `for share` in `session`, the transaction that writes a reference to it; `null` when it is gone. */
export async function lockStoredFile(session: Session, id: string, graceMs: number): Promise<LockedFile | null> {
	const [found] = await run(session, SQL_LOCK, [uuid(id), positive(graceMs, 'a pending grace')])
	if (found === undefined) {
		return null
	}
	const row = record(found)
	return freeze({
		kind: text(row, 'kind'),
		status: status(row),
		request: nullableText(row, 'request'),
		scope: nullableText(row, 'scope'),
		// SQLite answers a comparison as 1 or 0.
		fresh: row['fresh'] === (session.dialect === 'sqlite' ? 1 : true),
	})
}

/** Ends the pending state of a file the reference write locked: `quarantined` for a scanning kind, else `live`. */
export async function claimStoredFile(session: Session, id: string, ended: 'quarantined' | 'live'): Promise<void> {
	const rows = await run(session, SQL_CLAIM, [uuid(id), ended])
	if (rows.length !== 1) {
		throw new QueryRefusedError('unexpected_row', 'a pending file changed under its lock')
	}
}

/** Sets the scope of a file's first dimensional reference; `false` when it already holds another. */
export async function stampStoredFile(session: Session, id: string, scope: string): Promise<boolean> {
	return (await run(session, SQL_STAMP, [uuid(id), scope])).length === 1
}

/** Each file's metadata, by id, in `using`: one statement for every file column of a read. */
export async function storedFilesMetadata(using: Session, ids: readonly string[]): Promise<ReadonlyMap<string, StoredFileMeta>> {
	const unique = [...new Set(ids)]
	if (unique.length === 0) {
		return new Map()
	}
	const checked = unique.map(uuid)
	const rows = await run(using, SQL_METADATA, [using.dialect === 'sqlite' ? JSON.stringify(checked) : checked.join(',')])
	return new Map(rows.map((found) => {
		const meta = metaOf(record(found))
		return [meta.id, meta] as const
	}))
}

export function storedFiles(runtime: () => DataLayerRuntime): StoredFiles {
	const session = () => sessionOf(runtime())
	async function fenced(statement: DialectTexts, parameters: readonly FixedParameter[]): Promise<boolean> {
		const current = runtime()
		const fence = current.capabilities.fence()
		if (fence === null) {
			throw new QueryRefusedError('file_scan', "a scan verdict is written only inside the scan job's lease")
		}
		const rows = await fencedTransaction(sessionOf(current), fence, (transaction) => run(transaction, statement, parameters))
		return rows.length > 0
	}
	return freeze({
		async stage(file: StagedFile): Promise<void> {
			await run(session(), SQL_STAGE, [uuid(file.id), file.kind, file.objectKey, file.contentType, file.name, file.request])
		},

		async written(id: string, written: { readonly size: number; readonly sha256: string }): Promise<void> {
			if (!SHA256.test(written.sha256) || !Number.isSafeInteger(written.size) || written.size < 0) {
				throw new QueryRefusedError('invalid_argument', 'a written file records its size and the hex SHA-256 of its bytes')
			}
			const rows = await run(session(), SQL_WRITTEN, [uuid(id), String(written.size), written.sha256])
			if (rows.length !== 1) {
				throw new QueryRefusedError('unexpected_row', 'a staged file is no longer pending')
			}
		},

		async abandon(id: string, request: string): Promise<string | null> {
			const current = session()
			if (current.dialect === 'sqlite') {
				return deleteAndRecord(current, SQLITE_ABANDON, [uuid(id), request], SQLITE_RECORD_ABANDONED)
			}
			const [found] = await runFixedStatement(current, SQL_ABANDON, [uuid(id), request])
			return found === undefined ? null : text(record(found), 'object_key')
		},

		async find(id: string, using?: Session): Promise<ServedFile | null> {
			if (!UUID.test(id)) {
				return null
			}
			const [found] = await run(using ?? session(), SQL_FIND, [id])
			if (found === undefined) {
				return null
			}
			const row = record(found)
			return freeze({ ...metaOf(row), objectKey: text(row, 'object_key'), objectVersion: nullableText(row, 'object_version') })
		},

		async requarantine(id: string, version: string | null): Promise<void> {
			await run(session(), SQL_REQUARANTINE, [uuid(id), version])
		},

		metadata: storedFilesMetadata,

		async quarantined(kinds: readonly string[], limit: number, now: Date): Promise<readonly QuarantinedStoredFile[]> {
			if (kinds.length === 0) {
				return []
			}
			const current = session()
			const listed = current.dialect === 'sqlite' ? JSON.stringify(kinds) : kinds.join(',')
			const rows = await run(current, SQL_QUARANTINED, [listed, now.toISOString(), positive(limit, 'a scan batch')])
			return rows.map((found) => {
				const row = record(found)
				return freeze({
					id: text(row, 'id'),
					objectKey: text(row, 'object_key'),
					size: count(row, 'size'),
					sha256: text(row, 'sha256'),
					contentType: text(row, 'content_type'),
					scanAttempts: count(row, 'scan_attempts'),
					dueSince: date(current, row, 'due_since'),
				})
			})
		},

		promote: (id: string, sha256: string, version: string) => fenced(SQL_PROMOTE, [uuid(id), sha256, version]),

		deferScan: (id: string, attempts: number, after: Date) => fenced(SQL_DEFER, [uuid(id), positive(attempts, 'a scan attempt'), after.toISOString()]),

		postponeScan: (id: string, attempts: number, after: Date) =>
			fenced(SQL_POSTPONE, [uuid(id), positive(attempts, 'a scan attempt'), after.toISOString()]),

		reject: (id: string) => fenced(SQL_REJECT, [uuid(id)]),

		async dueDeletions(limit: number, cutoff: Date): Promise<readonly string[]> {
			const rows = await run(session(), SQL_DUE, [positive(limit, 'a sweep batch'), storedTimestamp(cutoff, 'a deletion cutoff')])
			return rows.map((found) => text(record(found), 'object_key'))
		},

		async claimDeletion(objectKey: string, cutoff: Date): Promise<boolean> {
			return (await run(session(), SQL_CLAIM_DELETION, [objectKey, storedTimestamp(cutoff, 'a deletion cutoff')])).length === 1
		},

		async forgetDeletion(objectKey: string): Promise<void> {
			await run(session(), SQL_FORGET, [objectKey])
		},

		async cancelDeletions(objectKeys: readonly string[]): Promise<number> {
			if (objectKeys.length === 0) {
				return 0
			}
			return (await run(session(), SQL_CANCEL, [JSON.stringify(objectKeys)])).length
		},

		async adoptReferenced(columns: readonly FileColumnRef[]): Promise<number> {
			if (columns.length === 0) {
				return 0
			}
			const current = session()
			const statement = current.dialect === 'sqlite'
				? `update ${F} as f set legacy = null where f.legacy is not null and (${referencedBy(columns)}) returning id`
				: `update ${F} f set legacy = null where f.legacy is not null and (${referencedBy(columns)}) returning id`
			return (await runFixedStatement(current, statement, [])).length
		},

		async unreferencedWindow(
			columns: readonly FileColumnRef[],
			after: SweepCursor | null,
			window: number,
			graceMs: number,
		): Promise<UnreferencedWindow> {
			const current = session()
			const size = positive(window, 'a sweep window')
			const parameters: FixedParameter[] = [positive(graceMs, 'a pending grace'), size]
			if (after !== null) {
				parameters.push(after.createdAt, uuid(after.id))
			}
			const statement = unreferencedWindowStatement(current.dialect, columns, after !== null)
			const rows = (await runFixedStatement(current, statement, parameters)).map(record)
			const last = rows.at(-1)
			return freeze({
				ids: freeze(rows.filter((row) => count(row, 'unreferenced') === 1).map((row) => text(row, 'id'))),
				next: rows.length === size && last !== undefined ? freeze({ createdAt: text(last, 'created_at'), id: text(last, 'id') }) : null,
			})
		},

		async remove(id: string, graceMs: number): Promise<string | null> {
			try {
				const current = session()
				const parameters = [uuid(id), positive(graceMs, 'a pending grace')]
				if (current.dialect === 'sqlite') {
					return await deleteAndRecord(current, SQLITE_REMOVE, parameters, SQLITE_RECORD_REMOVED)
				}
				const [found] = await runFixedStatement(current, SQL_REMOVE, parameters)
				return found === undefined ? null : text(record(found), 'object_key')
			} catch (error) {
				if (error instanceof DatabaseError && error.sqlState === FOREIGN_KEY_VIOLATION) {
					return null
				}
				throw error
			}
		},
	})
}
