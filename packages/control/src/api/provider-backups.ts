// The backups an installation's provider takes on its own: the provider reads them, Control judges each
// store against its schedule and answers the console. Nothing is stored; every call reads the provider live.

import type { ProviderBackupsResponse, ProviderBackupStatus, ProviderBackupStoreDto } from '@fabrika/control-contract'
import type { ControlProvider, ProviderDataStoreBackups, ProviderDeploymentNamespace } from '@fabrika/provider-contract'
import type { ControlRepositories } from '../db'
import { fail } from './domain'
import { toProviderNamespace } from './namespaces'

/** The whole read, every project and database of it, answers within this or reports what did not answer. */
export const PROVIDER_BACKUPS_TIMEOUT_MS = 20_000

export interface ProviderBackupsContext {
	readonly repositories: Pick<ControlRepositories, 'registry'>
	readonly provider: ControlProvider
	readonly signal: AbortSignal
	readonly now?: () => Date
}

const EMPTY: Pick<ProviderBackupStoreDto, 'schedule' | 'retention' | 'expectedSince' | 'count' | 'newestAt' | 'newestBytes' | 'oldestAt'> = {
	schedule: null,
	retention: null,
	expectedSince: null,
	count: 0,
	newestAt: null,
	newestBytes: null,
	oldestAt: null,
}

/** The store's status: the newest backup against the latest run its schedule expects to have finished. */
export function backupStatus(store: ProviderDataStoreBackups): ProviderBackupStatus {
	const backups = store.backups
	if (backups.state !== 'read') return backups.state
	if (backups.newest === null) return backups.scheduleJudged && backups.expectedSince === null ? 'pending' : 'none'
	if (!backups.scheduleJudged) return 'unscheduled'
	// A judged schedule with no run due yet (a store younger than its first run) has missed nothing.
	if (backups.expectedSince === null) return 'ok'
	return Date.parse(backups.newest.at) < Date.parse(backups.expectedSince) ? 'overdue' : 'ok'
}

function toStoreDto(store: ProviderDataStoreBackups): ProviderBackupStoreDto {
	const namespaceId = store.placement.kind === 'namespace' ? store.placement.namespaceId : null
	const base = { namespaceId, name: store.name, kind: store.kind, status: backupStatus(store) }
	const backups = store.backups
	if (backups.state === 'notBackedUp') return { ...base, reason: null, ...EMPTY }
	if (backups.state === 'unreadable') return { ...base, reason: backups.reason, ...EMPTY }
	return {
		...base,
		reason: null,
		schedule: backups.schedule,
		retention: backups.retention,
		expectedSince: backups.expectedSince,
		count: backups.count,
		newestAt: backups.newest?.at ?? null,
		newestBytes: backups.newest?.bytes ?? null,
		oldestAt: backups.oldestAt,
	}
}

export async function listProviderBackupsUseCase(c: ProviderBackupsContext): Promise<ProviderBackupsResponse> {
	const now = c.now?.() ?? new Date()
	const readAt = now.toISOString()
	const backups = c.provider.backups
	if (backups === undefined) return { provider: c.provider.id, readAt, stores: null }

	const rows = (await c.repositories.registry.listDeploymentNamespaces()).filter((row) => row.provider === c.provider.id)
	const namespaces: ProviderDeploymentNamespace[] = []
	const unreadableRows: ProviderBackupStoreDto[] = []
	for (const row of rows) {
		try {
			namespaces.push(toProviderNamespace(row))
		} catch {
			unreadableRows.push({
				namespaceId: row.id,
				name: 'project',
				kind: 'database',
				status: 'unreadable',
				reason: 'the stored namespace target could not be read',
				...EMPTY,
			})
		}
	}

	let stores: readonly ProviderDataStoreBackups[]
	try {
		stores = await backups.read({ namespaces, now, signal: AbortSignal.any([c.signal, AbortSignal.timeout(PROVIDER_BACKUPS_TIMEOUT_MS)]) })
	} catch {
		fail(502, `the ${c.provider.id} provider did not answer the backup read`)
	}
	return { provider: c.provider.id, readAt, stores: [...stores.map(toStoreDto), ...unreadableRows] }
}
