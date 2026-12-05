// A one-time link to a database backup the provider stored, so an operator can keep a copy outside the installation's
// account. Control resolves the subject, the provider takes the backup or picks the newest and makes the
// link, and Control audits the hand-out. The link is a credential: it never reaches a log, an error or the audit row.

import type { AuthContext } from '@fabrika/auth'
import type { DataDumpDto, DataDumpInput } from '@fabrika/control-contract'
import { uuidv7 } from '@fabrika/platform'
import {
	type ControlProvider,
	type ProviderBackupDownload,
	ProviderBackupDownloadError,
	type ProviderBackupSubject,
	type ProviderEnvironment,
} from '@fabrika/provider-contract'
import type { ControlRepositories } from '../db'
import { providerEnvironment } from '../run-lifecycle'
import { fail } from './domain'

/**
 * How long a fresh backup is waited for. The answer must leave before a hop in front of Control gives up on a silent
 * request: the Zerops L7 balancer is nginx, whose default read timeout is 60 s. A backup still running then goes on,
 * and the next call without `fresh` hands it out once it is stored.
 */
export const DATA_DUMP_FRESH_WAIT_MS = 50_000
/** A call without `fresh` reads the list and makes the link: two platform calls. */
const DATA_DUMP_TIMEOUT_MS = 30_000

export interface DataDumpContext {
	readonly repositories: Pick<ControlRepositories, 'registry' | 'runs'>
	readonly provider: ControlProvider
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
