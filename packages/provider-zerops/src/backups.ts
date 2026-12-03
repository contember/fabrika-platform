// The backups Zerops takes on its own of every PostgreSQL service, read for the console's backup view. Zerops dumps each
// database on its service's cron schedule and backs no object storage up; restore is the operator's, in the Zerops GUI.

import type {
	ProviderBackups,
	ProviderDataStoreBackups,
	ProviderDataStoreBackupState,
	ProviderDataStorePlacement,
	ProviderDeploymentNamespace,
} from '@fabrika/provider-contract'
import { decodeEnvelope } from '@fabrika/provider-contract'
import {
	type ZeropsApi,
	ZeropsApiError,
	type ZeropsBackupConfig,
	type ZeropsBackupFile,
	type ZeropsBackupRetentionPolicy,
	type ZeropsService,
} from './api'
import { isObjectStorageType } from './exposure'
import { zeropsNamespaceTargetCodec } from './namespace'

const HOUR_MS = 60 * 60_000
const DAY_MS = 24 * HOUR_MS
/**
 * A backup starts at its scheduled minute and is listed once its dump is stored; a run counts as missed only this long
 * after it was due. The default daily schedule's GUI window is 00:00–01:00 UTC.
 */
export const ZEROPS_BACKUP_RUN_ALLOWANCE_MS = HOUR_MS

/** `YYYY-MM-DD HH:MM:SS` in UTC, the name the platform gives a backup file (verified live 2026-12-03). */
const FILE_NAME_TIME = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/
const HOURLY = /^(\d{1,2}) \* \* \* \*$/
const DAILY = /^(\d{1,2}) (\d{1,2}) \* \* \*$/

const isPostgresType = (type: string | undefined): boolean => type !== undefined && type.startsWith('postgresql')

/** The moment a backup file was taken, or null for a name in another form. */
export const backupFileTime = (name: string): Date | null => {
	if (!FILE_NAME_TIME.test(name)) return null
	const time = new Date(`${name.replace(' ', 'T')}Z`)
	// A field out of range (month 13) would roll over into another moment; the round trip refuses it.
	return Number.isNaN(time.getTime()) || time.toISOString().slice(0, 19) !== name.replace(' ', 'T') ? null : time
}

const twoDigits = (value: number): string => String(value).padStart(2, '0')

interface ReadSchedule {
	/** The schedule in the operator's words, or null when the service has none. */
	readonly text: string | null
	/** The latest due run that has had time to finish, or null when this reader cannot tell from the period. */
	readonly expectedSince: Date | null
}

/**
 * Read a backup period. Only the two forms Fabrika and the platform write are judged, every hour and every day at a
 * minute (`0 * * * *`, `31 0 * * *`); any other cron is shown as it is, and no backup of it is called overdue.
 */
export const readBackupPeriod = (period: string, now: Date): ReadSchedule => {
	const trimmed = period.trim()
	if (trimmed === '') return { text: null, expectedSince: null }
	const settled = now.getTime() - ZEROPS_BACKUP_RUN_ALLOWANCE_MS
	const hourly = HOURLY.exec(trimmed)
	const minute = Number(hourly?.[1])
	if (hourly !== null && minute <= 59) {
		const hourStart = Math.floor(settled / HOUR_MS) * HOUR_MS
		const due = hourStart + minute * 60_000
		return { text: `every hour at :${twoDigits(minute)} UTC`, expectedSince: new Date(due <= settled ? due : due - HOUR_MS) }
	}
	const daily = DAILY.exec(trimmed)
	const dailyMinute = Number(daily?.[1])
	const dailyHour = Number(daily?.[2])
	if (daily !== null && dailyMinute <= 59 && dailyHour <= 23) {
		const dayStart = Math.floor(settled / DAY_MS) * DAY_MS
		const due = dayStart + dailyHour * HOUR_MS + dailyMinute * 60_000
		return {
			text: `every day at ${twoDigits(dailyHour)}:${twoDigits(dailyMinute)} UTC`,
			expectedSince: new Date(due <= settled ? due : due - DAY_MS),
		}
	}
	return { text: `cron "${trimmed}" (UTC)`, expectedSince: null }
}

/** Hourly backups are tagged `daily` too (verified live 2026-12-03), so the per-tag minimums count backups, not days. */
const describeRetention = (policy: ZeropsBackupRetentionPolicy): string =>
	`at most ${policy.maxTotalFiles} backups and ${policy.maxTotalGiB} GiB; at least ${policy.minDaily} daily, ${policy.minWeekly} weekly and `
	+ `${policy.minMonthly} monthly`

/** What one database's backups hold now. */
export const summarizeBackups = (
	config: ZeropsBackupConfig,
	files: readonly ZeropsBackupFile[],
	now: Date,
	created?: Date,
): ProviderDataStoreBackupState => {
	const schedule = readBackupPeriod(config.backupPeriod, now)
	// A store created after the run came was not due a backup from it.
	const expectedSince = schedule.expectedSince === null || (created !== undefined && created > schedule.expectedSince) ? null : schedule.expectedSince
	const dated = files
		.map((file) => ({ time: backupFileTime(file.name), size: file.size }))
		.flatMap((file) => file.time === null ? [] : [{ time: file.time, size: file.size }])
		.sort((left, right) => left.time.getTime() - right.time.getTime())
	const oldest = dated[0]
	const newest = dated.at(-1)
	return {
		state: 'read',
		schedule: schedule.text,
		scheduleJudged: schedule.expectedSince !== null,
		retention: describeRetention(config.retentionPolicy ?? config.defaultRetentionPolicy),
		expectedSince: expectedSince?.toISOString() ?? null,
		count: files.length,
		newest: newest === undefined ? null : { at: newest.time.toISOString(), bytes: newest.size ?? null },
		oldestAt: oldest?.time.toISOString() ?? null,
	}
}

/** A failed read in a short message that carries no credential and no response body. */
const unreadable = (error: unknown): ProviderDataStoreBackupState => {
	if (error instanceof ZeropsApiError) {
		return { state: 'unreadable', reason: `the Zerops API answered ${error.status}${error.code === '' ? '' : ` ${error.code}`}` }
	}
	if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
		return { state: 'unreadable', reason: 'the Zerops API did not answer in time' }
	}
	return { state: 'unreadable', reason: 'the Zerops API answer could not be read' }
}

interface Placement {
	readonly placement: ProviderDataStorePlacement
	/** The project to read; a reason instead when it cannot be known, null when there is none yet. */
	readonly project: { readonly id: string } | { readonly missing: string } | null
}

const namespacePlacement = (namespace: ProviderDeploymentNamespace): Placement => {
	const placement: ProviderDataStorePlacement = { kind: 'namespace', namespaceId: namespace.id }
	try {
		const projectId = decodeEnvelope('namespace target', 'zerops', namespace.target, zeropsNamespaceTargetCodec).projectId
		// A namespace still provisioning, or failed before its project, holds no store yet.
		return { placement, project: projectId === undefined ? null : { id: projectId } }
	} catch {
		return { placement, project: { missing: 'the namespace target could not be read' } }
	}
}

export interface ZeropsBackupsOptions {
	readonly api: Pick<ZeropsApi, 'listProjectServices' | 'getBackupConfig' | 'listBackups'>
	/** The installation's own project; absent on an installation whose Control has not been handed it yet. */
	readonly installationProjectId?: string
}

/**
 * Every PostgreSQL and object-storage service of the installation's project and of each namespace's project, the
 * applications' own included. A failed read is that store's or that project's answer, never the whole view's.
 */
export const createZeropsBackups = (options: ZeropsBackupsOptions): ProviderBackups => {
	const readDatabase = async (service: ZeropsService, now: Date, signal: AbortSignal): Promise<ProviderDataStoreBackupState> => {
		try {
			const [config, files] = await Promise.all([
				options.api.getBackupConfig({ serviceId: service.id, signal }),
				options.api.listBackups({ serviceId: service.id, signal }),
			])
			const created = service.created === undefined ? Number.NaN : Date.parse(service.created)
			return summarizeBackups(config, files, now, Number.isNaN(created) ? undefined : new Date(created))
		} catch (error) {
			return unreadable(error)
		}
	}

	const readPlacement = async ({ placement, project }: Placement, now: Date, signal: AbortSignal): Promise<ProviderDataStoreBackups[]> => {
		if (project === null) return []
		if ('missing' in project) {
			return [{ placement, name: 'project', kind: 'database', backups: { state: 'unreadable', reason: project.missing } }]
		}
		let services: ZeropsService[]
		try {
			services = await options.api.listProjectServices({ projectId: project.id, signal })
		} catch (error) {
			return [{ placement, name: 'project', kind: 'database', backups: unreadable(error) }]
		}
		const stores = services
			.filter((service) => isPostgresType(service.base) || (service.base !== undefined && isObjectStorageType(service.base)))
			.sort((left, right) => left.name.localeCompare(right.name))
		return Promise.all(stores.map(async (service): Promise<ProviderDataStoreBackups> =>
			isPostgresType(service.base)
				? { placement, name: service.name, kind: 'database', backups: await readDatabase(service, now, signal) }
				: { placement, name: service.name, kind: 'objectStorage', backups: { state: 'notBackedUp' } }
		))
	}

	return {
		read: async ({ namespaces, now, signal }) => {
			const placements: Placement[] = [
				{
					placement: { kind: 'installation' },
					project: options.installationProjectId === undefined
						? { missing: 'Control does not know the installation project until the next platform deploy' }
						: { id: options.installationProjectId },
				},
				...[...namespaces].sort((left, right) => left.id.localeCompare(right.id)).map(namespacePlacement),
			]
			return (await Promise.all(placements.map((placement) => readPlacement(placement, now, signal)))).flat()
		},
	}
}
