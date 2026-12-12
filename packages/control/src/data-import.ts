// An import of a dump the environment did not take (ADR-0098): where it is uploaded, when its upload window closes, how
// Control verifies what was uploaded against what a person approved, and the guard that keeps it off an object holding
// rows of its own. The operation itself is a side restore (`startImport` in `data-operations.ts`).

import {
	OPS_DUMP_KEY,
	OPS_DUMP_MANIFEST_MAX_BYTES,
	OPS_IMPORT_BOOKKEEPING_TABLES,
	OPS_IMPORT_OBJECT,
	type OpsDumpManifest,
	opsImportDigest,
	type OpsMigration,
	type OpsSeededTable,
	readOpsDumpManifest,
} from '@fabrika/auth-core'
import type { ProviderDumpUploads } from '@fabrika/provider-contract'
import type { BackupTableRows } from './db/backups'

/**
 * How long the upload URLs Control hands out take a `PUT`, counted from the dump id's UUIDv7 time. An import verifies
 * the uploaded manifest only once the window closed, so nothing it loads can be replaced after it was checked.
 */
export const IMPORT_UPLOAD_WINDOW_MS = 10 * 60_000

/** The keys of an uploaded dump in the environment's files bucket: `__fabrika/backups/import/<dump>/`. */
export function importDumpKeys(dump: string): { readonly data: string; readonly manifest: string } {
	const ref = { object: OPS_IMPORT_OBJECT, dump, consistent: true }
	return { data: OPS_DUMP_KEY(ref, 'data'), manifest: OPS_DUMP_KEY(ref, 'manifest') }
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
	const bytes = await uploads.read(bucket, importDumpKeys(expected.dump).manifest, OPS_DUMP_MANIFEST_MAX_BYTES, signal)
	if (bytes === null) return { kind: 'mismatch', reason: 'not_uploaded' }
	let text: string
	try {
		text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
	} catch {
		return { kind: 'mismatch', reason: 'invalid_manifest' }
	}
	const manifest = readOpsDumpManifest(text)
	if (manifest === null) return { kind: 'mismatch', reason: 'invalid_manifest' }
	if (manifest.object !== OPS_IMPORT_OBJECT || manifest.dump !== expected.dump) return { kind: 'mismatch', reason: 'wrong_dump' }
	if (!manifest.consistent) return { kind: 'mismatch', reason: 'not_consistent' }
	if (opsImportDigest(manifest) !== expected.digest) return { kind: 'mismatch', reason: 'digest_mismatch' }
	if (!sameLedger(manifest.migrations, expected.ledger)) return { kind: 'mismatch', reason: 'ledger_mismatch' }
	return { kind: 'ok', manifest }
}

/** The same migrations, bundle, name and checksum, in any order. */
function sameLedger(a: readonly OpsMigration[], b: readonly OpsMigration[]): boolean {
	const key = (row: OpsMigration): string => JSON.stringify([row.bundle, row.name, row.checksum])
	const left = new Set(a.map(key))
	const right = new Set(b.map(key))
	return left.size === a.length && right.size === b.length && left.size === right.size && [...left].every((row) => right.has(row))
}

/**
 * The tables where the serving object holds other rows than its migrations wrote (ADR-0098): its backup's counts
 * against what `begin` found the same migrations wrote into the clone. A table counts unless it is one of the
 * framework's bookkeeping tables; a table on one side only counts as 0 on the other. Any count that differs is
 * refused, fewer rows included: the import replaces what the object holds, and Control cannot tell an edit from data.
 */
export function rowsBeyondMigrations(backup: readonly BackupTableRows[], seeded: readonly OpsSeededTable[]): string[] {
	const counted = (rows: readonly { readonly name: string; readonly rows: number }[]): Map<string, number> =>
		new Map(rows.filter((table) => !OPS_IMPORT_BOOKKEEPING_TABLES.includes(table.name)).map((table) => [table.name, table.rows]))
	const held = counted(backup)
	const written = counted(seeded)
	const names = new Set([...held.keys(), ...written.keys()])
	return [...names].filter((name) => (held.get(name) ?? 0) !== (written.get(name) ?? 0)).sort()
}
