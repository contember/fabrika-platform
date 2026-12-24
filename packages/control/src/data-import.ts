// An import of a dump the environment did not take (ADR-0099): where it is uploaded, when its upload window closes, how
// Control verifies what was uploaded against what a person approved, and the guard that keeps it off an object holding
// rows of its own, and the keys file of the stored files it copies from another environment. The operation itself is a
// side restore (`startImport` in `data-operations.ts`).

import {
	OPS_DUMP_KEY,
	OPS_DUMP_MANIFEST_MAX_BYTES,
	OPS_EMPTY_TABLE_HASH,
	OPS_IMPORT_BOOKKEEPING_TABLES,
	OPS_IMPORT_OBJECT,
	type OpsDumpManifest,
	type OpsDumpSource,
	type OpsDumpTable,
	type OpsExportPartAck,
	opsImportDigest,
	type OpsMigration,
	type OpsSeededTable,
	parseOpsExportPartAck,
	readOpsDumpManifest,
	sha256Hex,
} from '@fabrika/auth-core'
import { IMPORT_FILES_KEYS_MAX_BYTES } from '@fabrika/control-contract'
import type { ProviderDumpUploads } from '@fabrika/provider-contract'
import { DATA_IMPORT_SINCE } from './approval/floors'
import { comparePrecedence, parseRelease } from './approval/readers'

/** Whether an application at `framework` imports a dump (ADR-0099); an unrecorded release is an older one. */
export function importsDumps(framework: string | undefined): boolean {
	const release = framework === undefined ? null : parseRelease(framework)
	return release !== null && comparePrecedence(release, DATA_IMPORT_SINCE) >= 0
}

/**
 * How long the upload URLs Control hands out take a `PUT`, counted from the dump id's UUIDv7 time. An import verifies
 * the uploaded manifest only once the window closed, so nothing it loads can be replaced after it was checked.
 */
export const IMPORT_UPLOAD_WINDOW_MS = 10 * 60_000

/**
 * The keys of an uploaded dump in the environment's files bucket: `__fabrika/backups/import/<dump>/`, and `files.txt`
 * beside them, the object keys of the stored files the import copies from another environment.
 */
export function importDumpKeys(dump: string): { readonly data: string; readonly manifest: string; readonly files: string } {
	const ref = { object: OPS_IMPORT_OBJECT, dump, consistent: true }
	return {
		data: OPS_DUMP_KEY(ref, 'data'),
		manifest: OPS_DUMP_KEY(ref, 'manifest'),
		files: `__fabrika/backups/${OPS_IMPORT_OBJECT}/${dump}/files.txt`,
	}
}

/** Where the platform keeps its own objects in a files bucket (ADR-0069); no stored file of an application lies there. */
const RESERVED_PREFIX = '__fabrika/'

/**
 * The stored-file keys an import's keys file names: one per line, separated by a line feed, distinct and in ascending
 * order, none under the platform's own prefix. `null` for any other text: a copy that wrote such a key into the target
 * bucket would replace the environment's own state.
 */
export function parseImportFilesKeys(text: string): string[] | null {
	const keys = text.split('\n')
	for (const [index, key] of keys.entries()) {
		if (key === '' || key.includes('\r') || key.startsWith(RESERVED_PREFIX)) return null
		const previous = keys[index - 1]
		if (previous !== undefined && !(previous < key)) return null
	}
	return keys
}

/**
 * Why an import's keys file is not the one approved: absent, or another digest or count (`files_keys_mismatch`); or one
 * that is, but does not read as keys (`files_keys_invalid`).
 */
export type FilesKeysVerdict =
	| { readonly kind: 'ok'; readonly keys: readonly string[] }
	| { readonly kind: 'mismatch' }
	| { readonly kind: 'invalid' }

/**
 * Read the keys file of `dump` from `bucket` and hold it to the approved SHA-256 of its text and number of keys. A file
 * past `IMPORT_FILES_KEYS_MAX_BYTES` is a mismatch; a storage error is thrown.
 */
export async function readImportFilesKeys(
	uploads: ProviderDumpUploads,
	bucket: string,
	dump: string,
	expected: { readonly digest: string; readonly count: number },
	signal: AbortSignal,
): Promise<FilesKeysVerdict> {
	const bytes = await uploads.read(bucket, importDumpKeys(dump).files, IMPORT_FILES_KEYS_MAX_BYTES, signal)
	// One past the cap is not the file the CLI wrote and its digest named: the CLI refuses to write one.
	if (bytes === null || bytes === 'too_large') return { kind: 'mismatch' }
	let text: string
	try {
		// A leading byte-order mark is part of the first key, as the digest counted it.
		text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
	} catch {
		return { kind: 'mismatch' }
	}
	if (sha256Hex(text) !== expected.digest) return { kind: 'mismatch' }
	const keys = parseImportFilesKeys(text)
	if (keys === null) return { kind: 'invalid' }
	return keys.length === expected.count ? { kind: 'ok', keys } : { kind: 'mismatch' }
}

/** Milliseconds: when the upload window of `dump`, a UUIDv7 Control assigned, closes. */
export function importUploadEnds(dump: string): number {
	return Number.parseInt(dump.replaceAll('-', '').slice(0, 12), 16) + IMPORT_UPLOAD_WINDOW_MS
}

/**
 * Why an uploaded dump is not the one approved, or cannot load into the environment: no manifest, or one that does not
 * parse; another object or dump than Control assigned; a dump that is not consistent; a digest other than the approved
 * one; a migration ledger other than the serving object's.
 */
export type ImportMismatch = 'not_uploaded' | 'invalid_manifest' | 'wrong_dump' | 'not_consistent' | 'digest_mismatch' | 'ledger_mismatch'

export type ImportVerdict = { readonly kind: 'ok'; readonly manifest: OpsDumpManifest } | {
	readonly kind: 'mismatch'
	readonly reason: ImportMismatch
}

/**
 * Read the uploaded manifest from `bucket` and hold it to the approved `digest` and to `ledger`, the serving object's
 * migrations. A storage error is thrown; the caller decides whether it is worth repeating.
 */
export async function verifyUploadedImport(
	uploads: ProviderDumpUploads,
	bucket: string,
	expected: { readonly dump: string; readonly digest: string; readonly ledger: readonly OpsMigration[] },
	signal: AbortSignal,
): Promise<ImportVerdict> {
	const read = await readManifest(uploads, bucket, importDumpKeys(expected.dump).manifest, signal)
	if (read === 'absent') return { kind: 'mismatch', reason: 'not_uploaded' }
	if (read === 'invalid') return { kind: 'mismatch', reason: 'invalid_manifest' }
	const { manifest } = read
	if (manifest.object !== OPS_IMPORT_OBJECT || manifest.dump !== expected.dump) return { kind: 'mismatch', reason: 'wrong_dump' }
	if (!manifest.consistent) return { kind: 'mismatch', reason: 'not_consistent' }
	if (opsImportDigest(manifest) !== expected.digest) return { kind: 'mismatch', reason: 'digest_mismatch' }
	if (!sameLedger(manifest.migrations, expected.ledger)) return { kind: 'mismatch', reason: 'ledger_mismatch' }
	return { kind: 'ok', manifest }
}

/**
 * The tables a consistent backup's manifest states, with their counts and hashes; `null` when the manifest is missing,
 * does not parse or names another dump. A storage error is thrown.
 */
export async function readBackupTables(
	uploads: ProviderDumpUploads,
	bucket: string,
	backup: OpsDumpSource,
	signal: AbortSignal,
): Promise<readonly OpsDumpTable[] | null> {
	const read = await readBackupManifest(uploads, bucket, backup, signal)
	return typeof read === 'string' ? null : read.manifest.tables
}

/**
 * The manifest of a consistent backup in `bucket` and the SHA-256 of its text; `invalid` when it does not parse or names
 * another dump. A storage error is thrown.
 */
export async function readBackupManifest(
	uploads: ProviderDumpUploads,
	bucket: string,
	backup: OpsDumpSource,
	signal: AbortSignal,
): Promise<ReadManifest | 'absent' | 'invalid'> {
	const read = await readManifest(uploads, bucket, OPS_DUMP_KEY({ ...backup, consistent: true }, 'manifest'), signal)
	if (typeof read === 'string') return read
	const { manifest } = read
	return manifest.object === backup.object && manifest.dump === backup.dump && manifest.consistent ? read : 'invalid'
}

/**
 * What a succeeded database export left in `bucket`: the manifest of the dump and each part's answer, in order; `null`
 * when either is missing or does not parse. A storage error is thrown.
 */
export async function readExportedDump(
	uploads: ProviderDumpUploads,
	bucket: string,
	partsKey: string,
	dump: OpsDumpSource,
	signal: AbortSignal,
): Promise<{ readonly manifest: OpsDumpManifest; readonly parts: readonly OpsExportPartAck[] } | null> {
	const read = await readBackupManifest(uploads, bucket, dump, signal)
	if (typeof read === 'string') return null
	const bytes = await uploads.read(bucket, partsKey, OPS_DUMP_MANIFEST_MAX_BYTES, signal)
	if (bytes === null || bytes === 'too_large') return null
	let listed: unknown
	try {
		listed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
	} catch {
		return null
	}
	if (!Array.isArray(listed)) return null
	const parts = listed.map((ack: unknown) => parseOpsExportPartAck(ack))
	const parsed = parts.flatMap((ack) => ack === null ? [] : [ack])
	return parsed.length === parts.length ? { manifest: read.manifest, parts: parsed } : null
}

/** A manifest as read, and the SHA-256 of its text, which a reader elsewhere holds its own copy to. */
interface ReadManifest {
	readonly manifest: OpsDumpManifest
	readonly sha256: string
}

async function readManifest(
	uploads: ProviderDumpUploads,
	bucket: string,
	key: string,
	signal: AbortSignal,
): Promise<ReadManifest | 'absent' | 'invalid'> {
	const bytes = await uploads.read(bucket, key, OPS_DUMP_MANIFEST_MAX_BYTES, signal)
	if (bytes === null) return 'absent'
	if (bytes === 'too_large') return 'invalid'
	let text: string
	try {
		text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
	} catch {
		return 'invalid'
	}
	const manifest = readOpsDumpManifest(text)
	return manifest === null ? 'invalid' : { manifest, sha256: sha256Hex(text) }
}

/**
 * The manifest's tables, each with the stable hash the export's recorded part answers stated for the same name, count
 * and hash. The manifest carries none, so an older release's importer still reads it (ADR-0070 §4).
 */
export function withStableHashes(manifest: readonly OpsDumpTable[], recorded: readonly OpsDumpTable[]): OpsDumpTable[] {
	const answered = new Map(recorded.map((table) => [table.name, table]))
	return manifest.map(({ name, rows, hash }) => {
		const answer = answered.get(name)
		return answer?.rows === rows && answer.hash === hash && answer.stableHash !== undefined
			? { name, rows, hash, stableHash: answer.stableHash }
			: { name, rows, hash }
	})
}

/** The same migrations, bundle, name and checksum, in any order. */
export function sameLedger(a: readonly OpsMigration[], b: readonly OpsMigration[]): boolean {
	const key = (row: OpsMigration): string => JSON.stringify([row.bundle, row.name, row.checksum])
	const left = new Set(a.map(key))
	const right = new Set(b.map(key))
	return left.size === a.length && right.size === b.length && left.size === right.size && [...left].every((row) => right.has(row))
}

/** `@fabrika/db`'s migration ledger: each row records when it was applied, so only its count can match. */
const MIGRATION_LEDGER = 'fabrika_migrations'

/**
 * The tables where the serving object holds other rows than its migrations wrote (ADR-0099): its backup's manifest
 * against what `begin` found the same migrations wrote into the clone, by count and hash, the ledger by count only. The
 * stable hashes are compared when both sides state one, so a column whose declared `DEFAULT` is a time or a random value
 * does not count; the full hashes otherwise. A table counts unless it is one of the framework's bookkeeping tables; a
 * table on one side only is empty on the other. Any difference is refused, fewer rows and an edited row included: the
 * import replaces what the object holds, and Control cannot tell an edit from data. A migration that writes a time or a
 * random value it names itself therefore refuses every import.
 */
export function rowsBeyondMigrations(backup: readonly OpsDumpTable[], seeded: readonly OpsSeededTable[]): string[] {
	const counted = (tables: readonly OpsSeededTable[]): Map<string, OpsSeededTable> =>
		new Map(tables.filter((table) => !OPS_IMPORT_BOOKKEEPING_TABLES.includes(table.name)).map((table) => [table.name, table]))
	const held = counted(backup)
	const written = counted(seeded)
	const names = new Set([...held.keys(), ...written.keys()])
	const differs = (name: string): boolean => {
		const left = held.get(name)
		const right = written.get(name)
		if ((left?.rows ?? 0) !== (right?.rows ?? 0)) return true
		if (name === MIGRATION_LEDGER) return false
		const stable = left?.stableHash !== undefined && right?.stableHash !== undefined
		const hashOf = (table: OpsSeededTable | undefined): string => (stable ? table?.stableHash : table?.hash) ?? OPS_EMPTY_TABLE_HASH
		return hashOf(left) !== hashOf(right)
	}
	return [...names].filter(differs).sort()
}
