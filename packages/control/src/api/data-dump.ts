// A one-time link to a database backup the provider stored, so an operator can keep a copy outside the installation's
// account. Control resolves the subject, the provider takes the backup or picks the newest and makes the
// link, and Control audits the hand-out. Named by `backup`, it is one of the environment's own consistent backups in its
// files bucket instead (ADR-0070 §5), a restore's rewound one included: Control finds it, checks its manifest is there
// and hands two read links, its data and its manifest. A link is a credential: it never reaches a log, an error or the
// audit row.

import type { AuthContext } from '@fabrika/auth'
import { OPS_DUMP_KEY, type OpsDumpManifest } from '@fabrika/auth-core'
import type { DataDumpDto, DataDumpInput } from '@fabrika/control-contract'
import { uuidv7 } from '@fabrika/platform'
import {
	type ControlProvider,
	type ProviderBackupDownload,
	ProviderBackupDownloadError,
	type ProviderBackupSubject,
	type ProviderEnvironment,
} from '@fabrika/provider-contract'
import type { ProviderDumpUploads, ProviderFilesRelocation } from '@fabrika/provider-contract'
import { readBackupManifest } from '../data-import'
import { recordedFilesLocation } from '../data-operations'
import type { ControlRepositories } from '../db'
import { type BackupRow, type BackupTableRows, readTableRows } from '../db/backups'
import { providerEnvironment } from '../run-lifecycle'
import { ControlApiError, fail } from './domain'

/**
 * How long a fresh backup is waited for. The answer must leave before a hop in front of Control gives up on a silent
 * request: the Zerops L7 balancer is nginx, whose default read timeout is 60 s. A backup still running then goes on,
 * and the next call without `fresh` hands it out once it is stored.
 */
export const DATA_DUMP_FRESH_WAIT_MS = 50_000
/** A call without `fresh` reads the list and makes the link: two platform calls. */
const DATA_DUMP_TIMEOUT_MS = 30_000

/**
 * How long a consistent backup's links take a `GET`. A download that started goes on past it; one link per file, so
 * the data's link must outlast the manifest's read and the start of the data's.
 */
export const BACKUP_LINK_SECONDS = 600

/** What a named backup's file is, for the operator. */
export const CONSISTENT_DUMP_FORMAT =
	"fabrika's consistent dump: gzipped NDJSON, one gzip member per part, and a JSON manifest; `fabrika control dump --backup` writes it as a SQLite file"

export interface DataDumpContext {
	readonly repositories: Pick<ControlRepositories, 'registry' | 'runs' | 'backups' | 'applicationObjects'>
	readonly provider: ControlProvider
	/** The environment's files bucket (ADR-0070 §12) and its links; absent, a named backup is a 501. */
	readonly files?: Pick<ProviderFilesRelocation, 'bucketName'>
	readonly dumpUploads?: ProviderDumpUploads
	readonly auth: Pick<AuthContext, 'audit'>
	readonly signal: AbortSignal
	readonly now?: () => number
}

const REFUSAL_STATUS: Record<ProviderBackupDownloadError['code'], number> = {
	unknownStore: 404,
	noDatabase: 409,
	noBackup: 409,
	backupFailed: 502,
	backupPending: 504,
	unavailable: 502,
}

/** The caller holds `data.dump` globally; the RPC checked it. */
export async function dataDumpUseCase(c: DataDumpContext, input: DataDumpInput): Promise<DataDumpDto> {
	if (input.kind === 'environment' && input.backup !== undefined) {
		if (input.fresh === true) fail(400, 'a named backup is handed out as it is: it takes no fresh')
		return await consistentBackupDump(c, { appId: input.appId, env: input.env, backup: input.backup })
	}
	const download = c.provider.backups?.download
	if (download === undefined) fail(501, `the ${c.provider.id} provider hands out no database backup`)

	let subject: ProviderBackupSubject
	let namespaceId: string | null = null
	let resourceId: string
	if (input.kind === 'installation') {
		subject = { kind: 'installation', store: input.store }
		resourceId = `installation/${input.store}`
	} else {
		const row = await c.repositories.registry.getAppEnv(input.appId, input.env)
		if (row === null) fail(404, `${input.appId}/${input.env} not found`)
		let environment: ProviderEnvironment
		try {
			environment = await providerEnvironment(c.repositories, row)
		} catch {
			fail(409, `${input.appId}/${input.env} has no readable placement`)
		}
		subject = { kind: 'environment', environment }
		namespaceId = row.namespace_id
		resourceId = `${input.appId}/${input.env}`
	}

	const now = c.now?.() ?? Date.now()
	const fresh = input.fresh === true ? { id: uuidv7(), waitUntilMs: now + DATA_DUMP_FRESH_WAIT_MS } : null
	const timeoutMs = fresh === null ? DATA_DUMP_TIMEOUT_MS : DATA_DUMP_FRESH_WAIT_MS + DATA_DUMP_TIMEOUT_MS
	let link: ProviderBackupDownload
	try {
		link = await download({ subject, fresh, signal: AbortSignal.any([c.signal, AbortSignal.timeout(timeoutMs)]) })
	} catch (error) {
		if (error instanceof ProviderBackupDownloadError) fail(REFUSAL_STATUS[error.code], error.message)
		// Any other error may carry a request; only the fact reaches the caller.
		fail(502, `the ${c.provider.id} provider did not hand out the backup`)
	}

	// Audited before the link leaves: a link the audit did not record is never handed out, and dies unused.
	await c.auth.audit({
		action: 'data.dump',
		resourceType: input.kind === 'installation' ? 'installation_database' : 'app_env',
		resourceId,
		metadata: { store: link.store, backup: link.backup, fresh: link.fresh, shared: link.shared, ...(fresh === null ? {} : { dumpId: fresh.id }) },
	})
	return {
		url: link.url,
		store: link.store,
		namespaceId,
		shared: link.shared,
		backup: link.backup,
		takenAt: link.takenAt,
		bytes: link.bytes,
		fresh: link.fresh,
		format: link.format,
	}
}

/** The manifest states the size, the parts and each table's rows Control recorded when the export ended. */
function manifestMatchesRecord(
	manifest: OpsDumpManifest,
	backup: Pick<BackupRow, 'size_bytes' | 'parts'>,
	recorded: readonly BackupTableRows[] | null,
): boolean {
	if (manifest.parts.reduce((sum, part) => sum + part.size, 0) !== backup.size_bytes) return false
	if (backup.parts !== null && manifest.parts.length !== backup.parts) return false
	if (recorded === null) return true
	if (recorded.length !== manifest.tables.length) return false
	const rows = new Map(manifest.tables.map((table) => [table.name, table.rows]))
	return recorded.every((table) => rows.get(table.name) === table.rows)
}

/** Links to one of the environment's consistent backups, audited before they leave. */
async function consistentBackupDump(
	c: DataDumpContext,
	input: { readonly appId: string; readonly env: string; readonly backup: string },
): Promise<DataDumpDto> {
	const files = c.files
	const uploads = c.dumpUploads
	if (files === undefined || uploads === undefined) fail(501, `the ${c.provider.id} provider keeps no consistent backup to hand out`)
	const row = await c.repositories.registry.getAppEnv(input.appId, input.env)
	if (row === null) fail(404, `${input.appId}/${input.env} not found`)
	const backup = await c.repositories.backups.get(input.backup)
	// Another environment's backup is answered as an absent one.
	if (backup === null || backup.app_id !== input.appId || backup.env !== input.env) fail(404, `backup ${input.backup} not found`)
	if (backup.size_bytes === null) fail(409, `backup ${input.backup} never completed its upload: there is nothing to download`)
	const target = { appId: input.appId, env: input.env }
	const bucket = files.bucketName(target, await recordedFilesLocation(c, target))
	if (bucket === null) fail(409, "the environment's files bucket has no valid name")
	const source = { object: backup.object, dump: backup.dump_id }
	const recordedRows = readTableRows(backup.table_rows)
	const signal = AbortSignal.any([c.signal, AbortSignal.timeout(DATA_DUMP_TIMEOUT_MS)])
	let links: readonly [string, string]
	let manifestSha256: string
	try {
		const read = await readBackupManifest(uploads, bucket, source, signal)
		if (read === 'absent') fail(409, `backup ${input.backup} is no longer in the files bucket`)
		if (read === 'invalid') fail(409, `backup ${input.backup} has a manifest that is not its consistent dump's`)
		if (!manifestMatchesRecord(read.manifest, backup, recordedRows)) {
			fail(409, `backup ${input.backup} has a manifest that does not match what Control recorded of it`)
		}
		manifestSha256 = read.sha256
		links = await Promise.all([
			uploads.downloadUrl(bucket, OPS_DUMP_KEY({ ...source, consistent: true }, 'data'), BACKUP_LINK_SECONDS, signal),
			uploads.downloadUrl(bucket, OPS_DUMP_KEY({ ...source, consistent: true }, 'manifest'), BACKUP_LINK_SECONDS, signal),
		])
	} catch (error) {
		if (error instanceof ControlApiError) throw error
		// The storage's error may quote what it signed with; only the fact leaves.
		fail(502, "the provider could not read the environment's files bucket")
	}
	// Audited before the links leave, without them: links the audit did not record are never handed out, and die unused.
	await c.auth.audit({
		action: 'data.dump',
		resourceType: 'app_env',
		resourceId: `${input.appId}/${input.env}`,
		metadata: { backup: backup.id, object: backup.object, dump: backup.dump_id, rewound: backup.rewound === 1 },
	})
	const [url, manifestUrl] = links
	return {
		url,
		manifestUrl,
		manifestSha256,
		store: backup.object,
		namespaceId: row.namespace_id,
		shared: false,
		backup: backup.id,
		takenAt: new Date(backup.created_at).toISOString(),
		bytes: backup.size_bytes,
		fresh: false,
		format: CONSISTENT_DUMP_FORMAT,
	}
}
