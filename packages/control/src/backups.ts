// The data operations Control's `*/5` maintenance pass drives and the backup list `data.read` shows (ADR-0070 §8). The
// pass carries on the restores, the relocations and the orphaned migrations still running, then the backups a person
// started; it starts none itself, because a backup stops the environment's writes. Each operation is driven in
// `data-operations.ts`.

import type { DataBackupDto, DataBackupScheduleDto } from '@fabrika/control-contract'
import type { ControlProvider } from '@fabrika/provider-contract'
import { advanceDataOperation, backupExpired, type DataOperationDeps, type DataOperationOutcome, REHEARSAL_INTERVAL_S } from './data-operations'
import { type BackupRow, type BackupScheduleRow, type ControlRepositories, readTableRows } from './db'

/**
 * One pass's bounds: it stops sending dump and import requests this long after it began, so its last request ends
 * within one request's timeout after that; it carries on at most this many running operations of each kind. What it
 * leaves running, the next pass continues.
 */
export const BACKUP_PASS_MS = 4 * 60 * 1000
export const BACKUP_PASS_CONTINUES = 16

export interface BackupScheduleDeps extends DataOperationDeps {
	/** The installation's provider: one without the data operations drives nothing. */
	provider: Pick<ControlProvider, 'dataOperations'>
	/** Milliseconds, for the pass's bound. */
	clock?: () => number
}

/** What one pass did, in counts only. */
export interface BackupScheduleSummary {
	/** Running recoveries, restores, relocations and migrations the pass took over: their lease was free, so nothing else drove them. */
	resumed: number
	/** Running backups the pass carried on. */
	continued: number
	succeeded: number
	failed: number
	/** Left running for the next pass: out of time, or no answer to act on. */
	unfinished: number
	/** Not driven: the environment was busy, or the continuation was refused. */
	skipped: number
	/** Environments whose turn threw; each is named in its own warning. */
	errored: number
}

/**
 * One maintenance pass of the data operations Control owns: running recoveries, restores, relocations and migrations
 * nobody drives, then running backups. A provider without the data operations (Zerops) drives nothing.
 */
export async function runBackupSchedule(deps: BackupScheduleDeps): Promise<BackupScheduleSummary> {
	const summary: BackupScheduleSummary = { resumed: 0, continued: 0, succeeded: 0, failed: 0, unfinished: 0, skipped: 0, errored: 0 }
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
	return summary
}

/** Drives one environment's turn into the summary. */
async function turn(
	summary: BackupScheduleSummary,
	coordinates: { readonly app_id: string; readonly env: string },
	drive: () => Promise<DataOperationOutcome | null>,
): Promise<void> {
	try {
		const outcome = await drive()
		if (outcome?.kind !== 'driven') {
			summary.skipped++
			return
		}
		if (outcome.result === 'succeeded') summary.succeeded++
		else if (outcome.result === 'failed') summary.failed++
		else summary.unfinished++
	} catch (error) {
		warn(coordinates, error)
		summary.errored++
	}
}

function warn(coordinates: { readonly app_id: string; readonly env: string }, error: unknown): void {
	// The message only: an error object may carry a request, and so a key.
	console.warn(`backup schedule: ${coordinates.app_id}/${coordinates.env} failed: ${error instanceof Error ? error.message : 'unknown error'}`)
}

/**
 * The stored choice, which no schedule acts on now: it holds again once a scheduled backup keeps the writes running. No
 * row is the default, daily backups on.
 */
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
		expired: backupExpired(row, now),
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
		rehearsalStale: passedAt !== null && passedAt <= now - REHEARSAL_INTERVAL_S && !backupExpired(row, now),
	}
}

/** Why nothing turns daily backups on (ADR-0070 §8). */
export const DAILY_BACKUPS_STOPPED =
	'daily backups are off in every environment: a backup stops all writes while it runs. A person can start one; a restore still reaches any time of the last 30 days since the last restore or import'

/** `daily` is what runs, not the stored choice: no environment takes a scheduled backup. */
export function toBackupScheduleDto(
	target: { readonly appId: string; readonly env: string },
	schedule: BackupScheduleRow | null,
): DataBackupScheduleDto {
	return { appId: target.appId, env: target.env, daily: false, updatedAt: schedule?.updated_at ?? null }
}
