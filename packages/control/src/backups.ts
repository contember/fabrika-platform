// The daily backup of every Cloudflare environment (ADR-0070 §8) and the backup list `data.read` shows. Control's `*/5`
// maintenance pass first carries on the restores, the relocations and the orphaned migrations still running, then the
// backups, then starts one for each environment that is due; every operation itself is driven in `data-operations.ts`.

import type { DataBackupDto, DataBackupScheduleDto } from '@fabrika/control-contract'
import type { ControlProvider } from '@fabrika/provider-contract'
import { approvedProviderAccess } from './approval/snapshot'
import { advanceDataOperation, type DataOperationDeps, type DataOperationOutcome, REHEARSAL_INTERVAL_S, startBackup } from './data-operations'
import { type AppEnvRow, type BackupRow, type BackupScheduleRow, type ControlRepositories, readTableRows } from './db'

/** A backup counts for a day: an environment with a succeeded one younger than this is not due. */
export const BACKUP_INTERVAL_S = 24 * 60 * 60
/** A backup that failed is tried again no sooner than this after it ended, so a failing one never loops. */
export const BACKUP_RETRY_S = 60 * 60
/** A dump is kept 30 days (ADR-0070 §5); an older one is expired and never offered for a restore. */
export const BACKUP_RETENTION_S = 30 * 24 * 60 * 60
/** The actor a scheduled backup records. */
export const BACKUP_SCHEDULE_ACTOR = 'schedule'

/**
 * One pass's bounds: it stops sending dump and import requests this long after it began, so its last request ends
 * within one request's timeout after that; it carries on at most this many running backups and starts at most this
 * many new ones. What it leaves running, the next pass continues.
 */
export const BACKUP_PASS_MS = 4 * 60 * 1000
export const BACKUP_PASS_CONTINUES = 16
export const BACKUP_PASS_STARTS = 4

export interface BackupScheduleDeps extends Omit<DataOperationDeps, 'repositories'> {
	repositories: Pick<ControlRepositories, 'dataOperations' | 'backups' | 'registry' | 'runs' | 'applicationObjects' | 'restores' | 'relocations'>
	/** The installation's provider: only an environment whose approved access it serves the ops channel at is backed up. */
	provider: Pick<ControlProvider, 'id' | 'opsChannel' | 'dataOperations'>
	/** Unix SECONDS, the unit every `*_at` column uses. */
	now?: () => number
	/** Milliseconds, for the pass's bound. */
	clock?: () => number
}

/** What one pass did, in counts only. */
export interface BackupScheduleSummary {
	/** Running recoveries, restores, relocations and migrations the pass took over: their lease was free, so nothing else drove them. */
	resumed: number
	/** Running backups the pass carried on. */
	continued: number
	/** Backups the pass started. */
	started: number
	succeeded: number
	failed: number
	/** Left running for the next pass: out of time, or no answer to act on. */
	unfinished: number
	/** Not driven: the environment was busy, or the start or the continuation was refused. */
	skipped: number
	/** Environments whose turn threw; each is named in its own warning. */
	errored: number
}

/**
 * One maintenance pass of the data operations Control owns: running recoveries, restores, relocations and migrations nobody drives, running
 * backups, then the daily backups due. A provider without the data operations (Zerops) drives nothing.
 */
export async function runBackupSchedule(deps: BackupScheduleDeps): Promise<BackupScheduleSummary> {
	const summary: BackupScheduleSummary = { resumed: 0, continued: 0, started: 0, succeeded: 0, failed: 0, unfinished: 0, skipped: 0, errored: 0 }
	if (deps.provider.dataOperations === undefined) return summary
	const clock = deps.clock ?? Date.now
	const deadline = clock() + BACKUP_PASS_MS
	const passSpent = deps.passSpent ?? (() => clock() >= deadline)
	const driving: DataOperationDeps = { ...deps, passSpent }
	// A restore and a relocation are owned by this pass alone. A migration is driven by its run's invocation, which holds the environment's
	// lease from its start to its settlement; a free lease means that holder died, and `advanceDataOperation`, which drives
	// only under the lease it acquires, answers busy for every operation whose driver is alive. A recovery runs in the
	// request that started it, or only here when it resumes a restore or a relocation (`startRecovery`); one whose request
	// ended before it did is carried on from its recorded step, since nothing else would drive it, and the operation it
	// recovers is not the environment's newest any more, so the pass would refuse that one.
	for (const kind of ['recovery', 'restore', 'relocate', 'migrate'] as const) {
		for (const operation of await deps.repositories.dataOperations.listRunning(kind, BACKUP_PASS_CONTINUES)) {
			if (passSpent()) return summary
			summary.resumed++
			await turn(summary, operation, () => advanceDataOperation(driving, operation.id))
		}
	}
	for (const operation of await deps.repositories.dataOperations.listRunning('backup', BACKUP_PASS_CONTINUES)) {
		if (passSpent()) return summary
		summary.continued++
		await turn(summary, operation, () => advanceDataOperation(driving, operation.id))
	}
	const now = (deps.now ?? (() => Math.floor(Date.now() / 1000)))()
	for (const row of await deps.repositories.registry.listAppEnvsByProvider(deps.provider.id)) {
		if (summary.started >= BACKUP_PASS_STARTS || passSpent()) return summary
		try {
			if (!(await due(deps, row, now))) continue
		} catch (error) {
			warn(row, error)
			summary.errored++
			continue
		}
		// Only a backup the pass created counts against the starts; a refused environment leaves the budget to the next.
		if (await turn(summary, row, () => startBackup(driving, { appId: row.app_id, env: row.env, actor: BACKUP_SCHEDULE_ACTOR }))) summary.started++
	}
	return summary
}

/**
 * Whether the environment is due a daily backup: it has a domain, its approved access is served the data operations, it did
 * not opt out, it has no succeeded backup from the last day, and no backup failed within the retry interval. A running
 * operation, or a record that does not leave it open, refuses the start itself.
 */
async function due(deps: BackupScheduleDeps, row: AppEnvRow, now: number): Promise<boolean> {
	if (row.domain === null || row.domain === '') return false
	const { access } = approvedProviderAccess(row)
	if (access === undefined || deps.provider.opsChannel?.(access) !== true || deps.provider.dataOperations?.(access) !== true) return false
	if (!dailyBackups(await deps.repositories.backups.getSchedule(row.app_id, row.env))) return false
	const history = await deps.repositories.backups.history(row.app_id, row.env)
	if (history.lastSucceeded !== null && history.lastSucceeded > now - BACKUP_INTERVAL_S) return false
	return history.lastFailed === null || history.lastFailed <= now - BACKUP_RETRY_S
}

/** Drives one environment's turn into the summary; `true` when an operation was driven. */
async function turn(
	summary: BackupScheduleSummary,
	coordinates: { readonly app_id: string; readonly env: string },
	drive: () => Promise<DataOperationOutcome | null>,
): Promise<boolean> {
	try {
		const outcome = await drive()
		if (outcome?.kind !== 'driven') {
			summary.skipped++
			return false
		}
		if (outcome.result === 'succeeded') summary.succeeded++
		else if (outcome.result === 'failed') summary.failed++
		else summary.unfinished++
		return true
	} catch (error) {
		warn(coordinates, error)
		summary.errored++
		return false
	}
}

function warn(coordinates: { readonly app_id: string; readonly env: string }, error: unknown): void {
	// The message only: an error object may carry a request, and so a key.
	console.warn(`backup schedule: ${coordinates.app_id}/${coordinates.env} failed: ${error instanceof Error ? error.message : 'unknown error'}`)
}

/** No row is the default: daily backups on. */
export function dailyBackups(schedule: BackupScheduleRow | null): boolean {
	return schedule === null || schedule.daily === 1
}

export async function listBackups(
	deps: { repositories: Pick<ControlRepositories, 'backups'> },
	target: { readonly appId: string; readonly env: string },
	page: { before?: string; limit: number },
	now: number,
): Promise<DataBackupDto[]> {
	return (await deps.repositories.backups.listForEnvironment(target.appId, target.env, page)).map((row) => toBackupDto(row, now))
}

/** The record as `data.read` shows it: identifiers, states, codes, sizes and timestamps; a dump past its retention is expired. */
export function toBackupDto(row: BackupRow, now: number): DataBackupDto {
	return {
		id: row.id,
		appId: row.app_id,
		env: row.env,
		operationId: row.operation_id,
		object: row.object,
		dumpId: row.dump_id,
		preMigration: row.pre_migration === 1,
		rewound: row.rewound === 1,
		state: row.state,
		errorCode: row.error_code,
		createdAt: row.created_at,
		finishedAt: row.finished_at,
		bookmark: row.bookmark,
		sizeBytes: row.size_bytes,
		parts: row.parts,
		tables: row.tables,
		tableRows: readTableRows(row.table_rows),
		...rehearsalOf(row, now),
		rehearsalCode: row.rehearsal_code,
		expired: row.created_at <= now - BACKUP_RETENTION_S,
	}
}

/** The rehearsal a backup's dump was proven by, its own or its basis's; stale once older than the interval, unless expired. */
function rehearsalOf(
	row: BackupRow,
	now: number,
): Pick<DataBackupDto, 'rehearsal' | 'rehearsalBasis' | 'rehearsalPassedAt' | 'rehearsalStale'> {
	const passedAt = row.rehearsal_basis !== null ? row.rehearsal_passed_at : row.rehearsal === 'passed' ? row.finished_at : null
	return {
		rehearsal: row.rehearsal,
		rehearsalBasis: row.rehearsal_basis,
		rehearsalPassedAt: passedAt,
		rehearsalStale: passedAt !== null && passedAt <= now - REHEARSAL_INTERVAL_S && row.created_at > now - BACKUP_RETENTION_S,
	}
}

export function toBackupScheduleDto(
	target: { readonly appId: string; readonly env: string },
	schedule: BackupScheduleRow | null,
): DataBackupScheduleDto {
	return { appId: target.appId, env: target.env, daily: dailyBackups(schedule), updatedAt: schedule?.updated_at ?? null }
}
