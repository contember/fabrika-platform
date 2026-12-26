// The daily backup of every Cloudflare environment (ADR-0070 §8) and the backup list `data.read` shows. Control's `*/5`
// maintenance pass carries on the restores, the relocations and the orphaned migrations still running, then the backups,
// then starts the ones that are due, only by a provider whose backup leaves the application writing; every second pass
// gives the backups a share before the others. Every operation itself is driven in `data-operations.ts`.

import type { DataBackupDto, DataBackupScheduleDto } from '@fabrika/control-contract'
import type { ControlProvider } from '@fabrika/provider-contract'
import { approvedProviderAccess } from './approval/snapshot'
import {
	advanceDataOperation,
	backupExpired,
	type DataOperationDeps,
	type DataOperationOutcome,
	recordedMaintenance,
	REHEARSAL_INTERVAL_S,
	servesMeanwhile,
	startBackup,
} from './data-operations'
import {
	type AppEnvRow,
	type BackupHistory,
	type BackupRow,
	type BackupScheduleRow,
	type ControlRepositories,
	type DataOperationRow,
	readTableRows,
} from './db'
import { sendControlEvent } from './operations-event'

/** A backup counts for a day: an environment with a succeeded one younger than this is not due. */
export const BACKUP_INTERVAL_S = 24 * 60 * 60
/** A backup that failed is tried again no sooner than this after it ended, so a failing one never loops. */
export const BACKUP_RETRY_S = 60 * 60
/**
 * How long after its first failure since the last good backup an environment's own Operations are told, by each later
 * attempt: a daily backup is then at least 36 hours old. The attempts before it cover what passes by itself, such as a
 * download cut short.
 */
export const BACKUP_FAILING_REPORT_S = 12 * 60 * 60
/** A start that is refused leaves no record to count from, so of the passes it is refused in, the first of each hour reports. */
const BACKUP_REFUSED_REPORT_S = { every: 60 * 60, within: 5 * 60 }
/** Database exports running at once: Cloudflare serves two of an account, and the other is left to a person's. */
export const BACKUP_EXPORTS = 1
/** The actor a scheduled backup records. */
export const BACKUP_SCHEDULE_ACTOR = 'schedule'

/**
 * One pass's bounds: it stops sending dump and import requests this long after it began, so its last request ends
 * within one request's timeout after that; it carries on at most this many running backups and starts at most this
 * many new ones. What it leaves running, the next pass continues.
 */
export const BACKUP_PASS_MS = 4 * 60 * 1000
/** While another operation runs, every second pass gives the running backups and then the due ones this much each before it. */
export const BACKUP_PASS_SHARE_MS = 60 * 1000
/** The schedule of the passes, in seconds: what tells one pass from the next. */
const PASS_INTERVAL_S = 5 * 60
export const BACKUP_PASS_CONTINUES = 16
export const BACKUP_PASS_STARTS = 4

export interface BackupScheduleDeps extends Omit<DataOperationDeps, 'repositories'> {
	repositories: Pick<
		ControlRepositories,
		'dataOperations' | 'backups' | 'registry' | 'runs' | 'applicationObjects' | 'restores' | 'relocations' | 'operationsCatalog'
	>
	/** How Control reaches an application's ingest origin: the Worker's Operations binding, or the global `fetch`. */
	ingest?: (request: Request) => Promise<Response>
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
 * backups, then the daily backups due. A provider without the data operations (Zerops) drives nothing, and one without
 * database exports starts none: its backup would stop the application's writes.
 */
export async function runBackupSchedule(deps: BackupScheduleDeps): Promise<BackupScheduleSummary> {
	const summary: BackupScheduleSummary = { resumed: 0, continued: 0, started: 0, succeeded: 0, failed: 0, unfinished: 0, skipped: 0, errored: 0 }
	if (deps.provider.dataOperations === undefined) return summary
	const clock = deps.clock ?? Date.now
	const now = deps.now ?? (() => Math.floor(Date.now() / 1000))
	const deadline = clock() + BACKUP_PASS_MS
	const passSpent = deps.passSpent ?? (() => clock() >= deadline)
	const share = (): () => boolean => {
		const end = Math.min(deadline, clock() + BACKUP_PASS_SHARE_MS)
		return deps.passSpent ?? (() => clock() >= end)
	}
	const pass = Math.floor(now() / PASS_INTERVAL_S)
	// Only every second pass: a restore's import verifies the loaded tables anew in each pass, so it needs whole ones too.
	// The even ones hold the first of each hour, which reports the backups that cannot start.
	if (pass % 2 === 0 && (await listOthers(deps)).length > 0) {
		await driveBackups(deps, summary, pass, now, share)
		// Beside a backup a minute early, so that no request still holds its lease when the next pass, a whole one, begins.
		const worked = summary.continued + summary.started + summary.skipped + summary.errored > 0
		await carryOn(deps, summary, worked ? deps.passSpent ?? (() => clock() >= deadline - BACKUP_PASS_SHARE_MS) : passSpent)
	} else {
		await carryOn(deps, summary, passSpent)
		await driveBackups(deps, summary, pass, now, () => passSpent)
	}
	return summary
}

/** The running operations but the backups, by kind, the oldest of each first. */
async function listOthers(deps: BackupScheduleDeps): Promise<DataOperationRow[]> {
	const running: DataOperationRow[] = []
	for (const kind of ['recovery', 'restore', 'relocate', 'migrate'] as const) {
		running.push(...await deps.repositories.dataOperations.listRunning(kind, BACKUP_PASS_CONTINUES))
	}
	return running
}

/** `items` from another one on in each even pass and in the first pass of each hour, so one that hangs is not always the first. */
function inTurn<T>(items: readonly T[], pass: number): T[] {
	const hourly = BACKUP_REFUSED_REPORT_S.every / PASS_INTERVAL_S
	const first = items.length === 0 ? 0 : (Math.floor(pass / hourly) + Math.floor((pass % hourly) / 2)) % items.length
	return [...items.slice(first), ...items.slice(0, first)]
}

/**
 * The running recoveries, restores, relocations and migrations in the order a pass drives them: those of an environment
 * its users cannot fully use first, so none waits for one that serves. Otherwise as given, so one environment's keep their order.
 */
export function inPassOrder(running: readonly DataOperationRow[]): DataOperationRow[] {
	const environment = (operation: DataOperationRow): string => `${operation.app_id}:${operation.env}`
	const restricted = new Set(running.filter(closesEnvironment).map(environment))
	return [
		...running.filter((operation) => restricted.has(environment(operation))),
		...running.filter((operation) => !restricted.has(environment(operation))),
	]
}

/** Whether the environment's users are refused something; at these steps the target is `open` before the object that serves is. */
function closesEnvironment(operation: DataOperationRow): boolean {
	return operation.target_mode !== 'open' || operation.step === 'open'
		|| (operation.kind === 'restore' && (operation.step === 'serve' || operation.step === 'revert'))
}

async function carryOn(deps: BackupScheduleDeps, summary: BackupScheduleSummary, passSpent: () => boolean): Promise<void> {
	const driving: DataOperationDeps = { ...deps, passSpent }
	// A restore and a relocation are owned by this pass alone. A migration is driven by its run's invocation, which holds the environment's
	// lease from its start to its settlement; a free lease means that holder died, and `advanceDataOperation`, which drives
	// only under the lease it acquires, answers busy for every operation whose driver is alive. A recovery runs in the
	// request that started it, or only here when it resumes a restore or a relocation (`startRecovery`); one whose request
	// ended before it did is carried on from its recorded step, since nothing else would drive it, and the operation it
	// recovers is not the environment's newest any more, so the pass would refuse that one.
	for (const operation of inPassOrder(await listOthers(deps))) {
		if (passSpent()) return
		summary.resumed++
		await turn(summary, operation, () => advanceDataOperation(driving, operation.id))
	}
}

/** The running backups, then the daily ones due, each within a `limit` of its own, with the reports of those that keep failing or cannot start. */
async function driveBackups(
	deps: BackupScheduleDeps,
	summary: BackupScheduleSummary,
	pass: number,
	now: () => number,
	limit: () => () => boolean,
): Promise<void> {
	const continued = limit()
	for (const operation of inTurn(await deps.repositories.dataOperations.listRunning('backup', BACKUP_PASS_CONTINUES), pass)) {
		if (continued()) break
		summary.continued++
		await turn(summary, operation, () => advanceDataOperation({ ...deps, passSpent: continued }, operation.id))
	}
	if (deps.databaseExports === undefined) return
	const passSpent = limit()
	const driving: DataOperationDeps = { ...deps, passSpent }
	let exporting = (await deps.repositories.dataOperations.listRunning('backup', BACKUP_PASS_CONTINUES))
		.filter((operation) => operation.step === 'backup' && servesMeanwhile(operation)).length
	if (exporting >= BACKUP_EXPORTS || passSpent()) return
	const dueOnes: { readonly row: AppEnvRow; readonly history: BackupHistory }[] = []
	for (const row of await deps.repositories.registry.listAppEnvsByProvider(deps.provider.id)) {
		try {
			const history = await due(deps, row, now())
			if (history !== null) dueOnes.push({ row, history })
		} catch (error) {
			warn(row, error)
			summary.errored++
		}
	}
	for (const { row, history } of inTurn(dueOnes, pass)) {
		if (summary.started >= BACKUP_PASS_STARTS || exporting >= BACKUP_EXPORTS || passSpent()) return
		// Only a backup the pass created counts against the starts; a refused environment leaves the budget to the next.
		let left = false
		let started: DataOperationOutcome | null = null
		const created = await turn(summary, row, async () => {
			started = await startBackup(driving, { appId: row.app_id, env: row.env, actor: BACKUP_SCHEDULE_ACTOR })
			if (started.kind !== 'started') return started
			const driven = await advanceDataOperation(driving, started.operation.id)
			left = driven?.kind === 'driven' && driven.operation.step === 'backup' && servesMeanwhile(driven.operation)
			return driven
		})
		if (!created) {
			await reportRefused(deps, row, history, started, now)
			continue
		}
		summary.started++
		if (left) exporting++
		await reportFailing(deps, row, history, now)
	}
}

/**
 * Tells the environment's Operations that its backups keep failing, with each attempt after `BACKUP_FAILING_REPORT_S`,
 * so at most hourly and as one issue. Nothing is recorded, and what Operations does not take stands in the log.
 */
async function reportFailing(deps: BackupScheduleDeps, row: AppEnvRow, history: BackupHistory, now: () => number): Promise<void> {
	const { failingSince, lastFailed, lastFailureCode } = history
	const since = now() - BACKUP_FAILING_REPORT_S
	// The newest failure is recent too: backups turned off for days are not failing since the one before that.
	if (failingSince === null || failingSince > since || lastFailed === null || lastFailed <= since) return
	await report(deps, row, history, `keep failing (${lastFailureCode ?? 'no code'})`, now)
}

/**
 * Tells them too when a backup cannot even start, as with an object that does not answer or an operation left unsettled:
 * once the last good backup, or the environment without one, is as old as when a failing one is reported. A mode a person
 * set stops the backups on purpose, and a deploy or a backup that runs is no failure.
 */
async function reportRefused(
	deps: BackupScheduleDeps,
	row: AppEnvRow,
	history: BackupHistory,
	outcome: DataOperationOutcome | null,
	now: () => number,
): Promise<void> {
	if (outcome?.kind === 'busy') return
	if ((history.lastSucceeded ?? row.created_at) > now() - BACKUP_INTERVAL_S - BACKUP_FAILING_REPORT_S) return
	if (now() % BACKUP_REFUSED_REPORT_S.every >= BACKUP_REFUSED_REPORT_S.within) return
	const mode = await recordedMaintenance(deps, { appId: row.app_id, env: row.env })
	if (mode === 'open' && outcome?.kind === 'refused' && outcome.reason === 'operation_running') return
	if (mode === 'open' || mode === 'unsettled') await report(deps, row, history, 'cannot start', now)
}

async function report(deps: BackupScheduleDeps, row: AppEnvRow, history: BackupHistory, what: string, now: () => number): Promise<void> {
	const { lastSucceeded } = history
	const last = lastSucceeded === null ? 'it has no good backup' : `its last good backup is from ${new Date(lastSucceeded * 1000).toISOString()}`
	const message = `the backups of ${row.app_id}/${row.env} ${what}; ${last}`
	console.error(`backup schedule: ${message}`)
	try {
		const ingest = deps.ingest ?? ((request) => fetch(request))
		const delivery = await sendControlEvent({ repositories: deps.repositories, ingest, now }, row.app_id, row.env, {
			type: 'BackupFailing',
			message,
			level: 'error',
			fingerprint: ['fabrika-backup-failing'],
		})
		if (delivery.outcome !== 'refused' && delivery.outcome !== 'failed') return
		console.error(`backup schedule: the Operations of ${row.app_id}/${row.env} did not take the report (${delivery.status ?? 'no answer'})`)
	} catch (error) {
		warn(row, error)
	}
}

/**
 * The environment's history when it is due a daily backup, `null` when it is not. It is due when it has a domain, its
 * approved access is served the data operations, it did not opt out, it has no succeeded backup from the last day, and no
 * backup failed within the retry interval. A running operation, or a record that does not leave it open, refuses the
 * start itself.
 */
async function due(deps: BackupScheduleDeps, row: AppEnvRow, now: number): Promise<BackupHistory | null> {
	if (row.domain === null || row.domain === '') return null
	const { access } = approvedProviderAccess(row)
	if (access === undefined || deps.provider.opsChannel?.(access) !== true || deps.provider.dataOperations?.(access) !== true) return null
	if (!dailyBackups(await deps.repositories.backups.getSchedule(row.app_id, row.env))) return null
	const history = await deps.repositories.backups.history(row.app_id, row.env)
	if (history.lastSucceeded !== null && history.lastSucceeded > now - BACKUP_INTERVAL_S) return null
	return history.lastFailed === null || history.lastFailed <= now - BACKUP_RETRY_S ? history : null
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

export function toBackupScheduleDto(
	target: { readonly appId: string; readonly env: string },
	schedule: BackupScheduleRow | null,
): DataBackupScheduleDto {
	return { appId: target.appId, env: target.env, daily: dailyBackups(schedule), updatedAt: schedule?.updated_at ?? null }
}
