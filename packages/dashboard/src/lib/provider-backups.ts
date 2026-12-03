// How the console words the backups an installation's provider takes on its own. Control judges each
// store; this file only names the judgement and groups the stores by where they live.

import type { Lamp } from '../components/Status'
import type { ProviderBackupsResponse, ProviderBackupStatus, ProviderBackupStoreDto } from './api'

export function backupLamp(status: ProviderBackupStatus): Lamp {
	switch (status) {
		case 'ok':
			return 'ok'
		case 'overdue':
		case 'none':
		case 'unreadable':
			return 'stop'
		case 'pending':
		case 'unscheduled':
		case 'notBackedUp':
			return 'idle'
	}
}

export function backupLabel(status: ProviderBackupStatus): string {
	switch (status) {
		case 'ok':
			return 'Up to date'
		case 'overdue':
			return 'Overdue'
		case 'none':
			return 'No backup yet'
		case 'pending':
			return 'First backup pending'
		case 'unscheduled':
			return 'Schedule not checked'
		case 'notBackedUp':
			return 'Not backed up'
		case 'unreadable':
			return 'Could not read'
	}
}

/** A database whose backups an operator should look at now. */
export const needsAttention = (store: ProviderBackupStoreDto): boolean =>
	store.kind === 'database' && (store.status === 'overdue' || store.status === 'none' || store.status === 'unreadable')

export interface BackupPlacement {
	/** Null for the installation's own stores. */
	readonly namespaceId: string | null
	readonly stores: readonly ProviderBackupStoreDto[]
}

/** The installation's stores first, then each namespace's, each in the order Control answered. */
export function backupPlacements(stores: readonly ProviderBackupStoreDto[]): BackupPlacement[] {
	const placements = new Map<string | null, ProviderBackupStoreDto[]>([[null, []]])
	for (const store of stores) {
		const list = placements.get(store.namespaceId)
		if (list === undefined) placements.set(store.namespaceId, [store])
		else list.push(store)
	}
	return [...placements].flatMap(([namespaceId, list]) => list.length === 0 ? [] : [{ namespaceId, stores: list }])
}

/** The Settings tile's one line. */
export function backupSummary(answer: ProviderBackupsResponse): { lamp: Lamp; text: string } {
	if (answer.stores === null) return { lamp: 'idle', text: 'Not reported by the provider' }
	const databases = answer.stores.filter((store) => store.kind === 'database')
	const attention = databases.filter(needsAttention).length
	if (databases.length === 0) return { lamp: 'idle', text: 'No databases' }
	if (attention > 0) return { lamp: 'stop', text: `${attention} of ${databases.length} ${attention === 1 ? 'needs' : 'need'} attention` }
	const unchecked = databases.filter((store) => store.status !== 'ok').length
	if (unchecked > 0) return { lamp: 'idle', text: `${databases.length - unchecked} of ${databases.length} up to date` }
	return { lamp: 'ok', text: databases.length === 1 ? '1 database up to date' : `${databases.length} databases up to date` }
}

/** An ISO 8601 time as the epoch seconds the console's formatters take. */
export const isoSeconds = (iso: string): number => Date.parse(iso) / 1000
