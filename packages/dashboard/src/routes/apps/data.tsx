import { createPage, Link } from '@buzola/router'
import { CONTROL_ACTIONS, OPERATOR_DATABASE_REFUSAL, OPS_ROW_COUNT_CAP, type OpsContentView, type OpsView } from '@fabrika/control-contract'
import { type FormEvent, type ReactNode, useCallback, useEffect, useState } from 'react'
import {
	AppFrame,
	type AppFrameData,
	forgetEnvironmentState,
	loadAppFrame,
	readableEnvironments,
	useEnvironmentStates,
} from '../../components/app/AppFrame'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { Icon } from '../../components/Icon'
import { Modal } from '../../components/Modal'
import { reloadable, useReload } from '../../components/Reloadable'
import { Chip, type Lamp, Status, StatusLamp } from '../../components/Status'
import { EmptyState, Table } from '../../components/Table'
import {
	api,
	ApiError,
	type createControlClient,
	type CursorList,
	type DataBackupDto,
	type DataBackupScheduleDto,
	type DataOperationDto,
	type DataOperationResolution,
	type DataOperationState,
	type DataOperationStep,
	type DataRecoveryDto,
	type DataRehearsalOutcome,
	type MaintenanceMode,
} from '../../lib/api'
import { holdsAtApp, holdsGlobally, mayDo, mayOpen } from '../../lib/console-access'
import { useConsoleAccess } from '../../lib/console-caller'
import { type EnvironmentState, needsDataAttention } from '../../lib/environment-state'
import { fmtAgo, fmtBytes, fmtDate, fmtStamp } from '../../lib/format'
import { consoleSession } from '../../lib/session'

// An application environment's data (ADR-0069, ADR-0070): what its object reports, its backups, the operations Control
// ran on it, and the maintenance, backup schedule, restore and recovery controls. consoleAccess only shows or hides a
// control; each procedure decides.

type ControlClient = ReturnType<typeof createControlClient>

/** Control's `data.view`: counts, sizes, timestamps and codes, never content. */
export type DataViewDto = OpsView
type BootFailureContent = NonNullable<OpsContentView['bootFailure']>

/**
 * A read's outcome: Control answers a refusal as 404 (or 403), and an environment without an ops channel as 409; one that
 * keeps its data in its operator's Postgres through Hyperdrive as 409 of the type `operator_database`.
 */
export type DataRead<T> =
	| { readonly kind: 'ok'; readonly value: T }
	| { readonly kind: 'not-allowed' }
	| { readonly kind: 'no-channel' }
	| { readonly kind: 'operator-database' }
	| { readonly kind: 'unavailable' }

/** A start or a recovery: a 501 is a release that cannot run it yet, never an error to retry. */
export type DataAction =
	| { readonly kind: 'done'; readonly operation: DataOperationDto }
	| { readonly kind: 'not-in-release' }
	| { readonly kind: 'not-allowed' }
	| { readonly kind: 'refused'; readonly message: string }

/** The operations the page lists: the newest page only, and it says so. */
const OPERATION_PAGE = 25

/** The backups the page lists: the newest page only, and it says so. */
const BACKUP_PAGE = 25

/** Control offers no restore older than a backup's retention, 30 days (ADR-0070 §5). */
const RESTORE_WINDOW_DAYS = 30
const RESTORE_WINDOW_MS = RESTORE_WINDOW_DAYS * 24 * 60 * 60 * 1000

/** How soon the page reads again while its newest operation runs. */
const OPERATION_POLL_MS = 5_000

/** A side restore's steps on its way to a serving clone (ADR-0070 §9), in Control's order. */
const RESTORE_STEPS: readonly { readonly step: DataOperationStep; readonly effect: string }[] = [
	{ step: 'list', effect: 'A deploy lists the clone object, so the platform can reach it.' },
	{ step: 'restrict', effect: 'The serving object is frozen read-only.' },
	{ step: 'backup', effect: 'A consistent backup of it is taken.' },
	{ step: 'verify', effect: 'The backup is rehearsed.' },
	{ step: 'import', effect: 'The backup is imported into the clone.' },
	{ step: 'promote', effect: 'The clone is opened; the original is set to inspect.' },
	{ step: 'point', effect: 'A deploy points ordinary traffic at the clone.' },
	{ step: 'serve', effect: 'The platform waits until the clone serves.' },
	{ step: 'rewind', effect: 'The original is rewound to the restore time.' },
	{
		step: 'check',
		effect: "The rewound original's schema is checked, then the original is backed up: that backup holds the rows at the target time.",
	},
]

/**
 * An import (ADR-0099) is a side restore that loads an uploaded dump and ends once the clone serves; `copy` only for one
 * that copies stored files from another environment.
 */
const IMPORT_STEPS: readonly { readonly step: DataOperationStep; readonly effect: string }[] = [
	{ step: 'list', effect: 'The upload window closes and the uploaded dump is checked against the approved one; a deploy lists the clone object.' },
	{ step: 'copy', effect: "The stored files the dump's rows name are copied from the other environment, before anything is frozen." },
	{ step: 'restrict', effect: 'The serving object is frozen read-only.' },
	{ step: 'backup', effect: 'A consistent backup of it is taken.' },
	{ step: 'verify', effect: 'The backup is rehearsed.' },
	{ step: 'import', effect: 'The dump is imported into the clone; any row beyond its migrations discards the clone.' },
	{ step: 'promote', effect: 'The clone is opened; the original is set to inspect.' },
	{ step: 'point', effect: 'A deploy points ordinary traffic at the clone.' },
	{ step: 'serve', effect: 'The platform waits until the clone serves.' },
]

/** A restore that failed before its clone served goes back to the original. */
const RESTORE_BACK_STEPS: readonly { readonly step: DataOperationStep; readonly effect: string }[] = [
	{ step: 'revert', effect: 'A deploy points ordinary traffic back at the original.' },
	{ step: 'open', effect: 'The clone is set to inspect; the original is opened again.' },
]

/** A migration without a read-only window (ADR-0069 §3): the environment stays open throughout. */
const MIGRATE_STEPS: readonly { readonly step: DataOperationStep; readonly effect: string }[] = [
	{ step: 'deploy', effect: 'A deploy of the new version.' },
	{ step: 'migrate', effect: 'The platform waits until the new version answers that it migrated.' },
]

/** The way back after the new version's migration failed; `rewind` only for a committed migration it rewinds. */
const MIGRATE_BACK_STEPS: readonly { readonly step: DataOperationStep; readonly effect: string }[] = [
	{ step: 'rewind', effect: 'The object is set to inspect and its data rewound to just before the migration.' },
	{ step: 'revert', effect: 'A rollback deploy of the last succeeded commit.' },
	{ step: 'check', effect: 'The platform waits until the rolled-back version answers.' },
	{ step: 'restrict', effect: 'The environment is closed for an operator.' },
]

/** What the new version's failed migration did to the data. */
const MIGRATION_FAILURES: Readonly<Record<NonNullable<DataOperationDto['migrationFailure']>, string>> = {
	rolled_back: "The new version's migration failed and was rolled back: the data is as it was before the deploy.",
	record_unwritable: 'The new version could not write its migration record, so nothing migrated.',
	committed: "The new version's migration committed before it failed: the data is already migrated.",
}

/** The restore failures that leave the clone serving and the original in inspect (`packages/control/CLAUDE.md`). */
const CLONE_SERVING_CODES: readonly string[] = ['bookmark_unavailable', 'rewind_failed', 'unexpected_schema', 'export_failed']

const MAINTENANCE_MODES: readonly { readonly mode: MaintenanceMode; readonly label: string; readonly effect: string; readonly offered: boolean }[] = [
	// The mode is `open` on the wire; the console says "Live", because an open error is an unresolved one.
	{ mode: 'open', label: 'Live', effect: 'everything, as usual', offered: true },
	{ mode: 'read-only', label: 'Read-only', effect: 'reads only: a writing endpoint answers 503, and no job runs', offered: true },
	{ mode: 'closed', label: 'Closed', effect: "nothing but the platform's ops requests", offered: true },
	{ mode: 'inspect', label: 'Inspect', effect: 'nothing: a restore keeps it for inspection', offered: false },
]

async function dataRead<T>(read: () => Promise<T>): Promise<DataRead<T>> {
	try {
		return { kind: 'ok', value: await read() }
	} catch (cause) {
		if (!(cause instanceof ApiError)) throw cause
		if (cause.httpStatus === 403 || cause.httpStatus === 404) return { kind: 'not-allowed' }
		if (cause.httpStatus === 409) return { kind: cause.type === OPERATOR_DATABASE_REFUSAL ? 'operator-database' : 'no-channel' }
		return { kind: 'unavailable' }
	}
}

async function dataAction(act: () => Promise<DataOperationDto>): Promise<DataAction> {
	try {
		return { kind: 'done', operation: await act() }
	} catch (cause) {
		if (!(cause instanceof ApiError)) throw cause
		if (cause.httpStatus === 501) return { kind: 'not-in-release' }
		if (cause.httpStatus === 403 || cause.httpStatus === 404) return { kind: 'not-allowed' }
		return { kind: 'refused', message: cause.message }
	}
}

export async function loadDataView(client: ControlClient, appId: string, env: string) {
	const [view, operations, recovery, backups, schedule] = await Promise.all([
		dataRead(() => client.data.view({ appId, env })),
		dataRead(() => client.data.operations.list({ appId, env, limit: OPERATION_PAGE })),
		dataRead(() => client.data.operations.recovery({ appId, env })),
		dataRead(() => client.data.backups.list({ appId, env, limit: BACKUP_PAGE })),
		dataRead(() => client.data.backups.schedule({ appId, env })),
	])
	return { view, operations, recovery, backups, schedule }
}

/** Control records the backup; its maintenance pass takes it while the environment keeps serving and writing. */
export function startBackup(client: ControlClient, appId: string, env: string): Promise<DataAction> {
	return dataAction(() => client.data.start({ appId, env, kind: 'backup' }))
}

/** A schedule change: Control answers a caller without `data.manage` as 404 (or 403). */
export type ScheduleAction =
	| { readonly kind: 'done'; readonly schedule: DataBackupScheduleDto }
	| { readonly kind: 'not-allowed' }
	| { readonly kind: 'refused'; readonly message: string }

export async function setBackupSchedule(client: ControlClient, appId: string, env: string, daily: boolean): Promise<ScheduleAction> {
	try {
		return { kind: 'done', schedule: await client.data.backups.setSchedule({ appId, env, daily }) }
	} catch (cause) {
		if (!(cause instanceof ApiError)) throw cause
		if (cause.httpStatus === 403 || cause.httpStatus === 404) return { kind: 'not-allowed' }
		return { kind: 'refused', message: cause.message }
	}
}

export function startRestore(client: ControlClient, appId: string, env: string, at: string): Promise<DataAction> {
	return dataAction(() => client.data.start({ appId, env, kind: 'restore', at }))
}

/** One instant a local time names: the UTC instant, the zone's offset at it, and the local time as entered. */
export interface RestoreInstant {
	readonly at: string
	/** `+02:00`, the zone's offset from UTC at `at`. */
	readonly offset: string
	readonly local: string
	readonly timeZone: string
}

/** A local time names one instant, two in a repeated hour (clocks go back), or none. */
export type RestoreTime =
	| { readonly kind: 'ok'; readonly time: RestoreInstant }
	| { readonly kind: 'ambiguous'; readonly choices: readonly [RestoreInstant, RestoreInstant] }
	| { readonly kind: 'problem'; readonly problem: string }

const LOCAL_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{3}))?)?$/
const DAY_MS = 24 * 60 * 60 * 1000

/** The wall-clock time of `ms` in `timeZone`, as if it were UTC. */
function wallClock(ms: number, timeZone: string): number {
	const parts = new Intl.DateTimeFormat('en-US', {
		timeZone,
		hourCycle: 'h23',
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
		second: '2-digit',
	}).formatToParts(ms)
	const part = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((entry) => entry.type === type)?.value)
	return Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'), part('second')) + (((ms % 1000) + 1000) % 1000)
}

function formatOffset(minutes: number): string {
	const sign = minutes < 0 ? '-' : '+'
	const abs = Math.abs(minutes)
	return `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`
}

/** The instants whose wall-clock time in `timeZone` is exactly `wall`, earliest first. */
function instantsOf(wall: number, timeZone: string): number[] {
	const offsets = new Set([wallClock(wall - DAY_MS, timeZone) - (wall - DAY_MS), wallClock(wall + DAY_MS, timeZone) - (wall + DAY_MS)])
	return [...offsets].map((offset) => wall - offset).filter((ms) => wallClock(ms, timeZone) === wall).sort((a, b) => a - b)
}

/**
 * A `datetime-local` value, read in `timeZone` (the browser's), as the time a restore recovers the data as of: in the
 * past and within the window. A local time the zone skips is refused; one it repeats asks which occurrence is meant.
 * Control checks the past again.
 */
export function parseRestoreTime(value: string, nowMs: number, timeZone: string): RestoreTime {
	const match = LOCAL_TIME.exec(value.trim())
	const [year, month, day, hour, minute, second, fraction] = (match?.slice(1) ?? []).map((part) => Number(part ?? 0))
	const wall = match === null ? Number.NaN : Date.UTC(year ?? 0, (month ?? 1) - 1, day ?? 0, hour ?? 0, minute ?? 0, second ?? 0, fraction ?? 0)
	// Date.UTC normalises an impossible date (February 30) or hour (24:00) instead of refusing it.
	const normalised = new Date(wall)
	if (
		Number.isNaN(wall) || normalised.getUTCMonth() + 1 !== month || normalised.getUTCDate() !== day || normalised.getUTCHours() !== hour
		|| normalised.getUTCMinutes() !== minute
	) {
		return { kind: 'problem', problem: 'Choose the time to restore the data as of.' }
	}
	const local = value.trim().replace('T', ' ')
	const instants = instantsOf(wall, timeZone)
	if (instants.length === 0) {
		return { kind: 'problem', problem: `${local} does not exist in ${timeZone}: the clocks skip it. Choose another time.` }
	}
	if (instants.every((ms) => ms >= nowMs)) return { kind: 'problem', problem: 'The time must lie in the past.' }
	const inWindow = instants.filter((ms) => ms < nowMs && ms >= nowMs - RESTORE_WINDOW_MS)
	const times = inWindow.map((ms) => ({ at: new Date(ms).toISOString(), offset: formatOffset((wall - ms) / 60_000), local, timeZone }))
	const [earlier, later] = times
	if (earlier === undefined) return { kind: 'problem', problem: `The time must lie within the last ${RESTORE_WINDOW_DAYS} days.` }
	return later === undefined ? { kind: 'ok', time: earlier } : { kind: 'ambiguous', choices: [earlier, later] }
}

/** The zone the browser's `datetime-local` input is in. */
function browserTimeZone(): string {
	return Intl.DateTimeFormat().resolvedOptions().timeZone
}

/** Reads the page again while its newest operation runs, so the page follows it; returns the cancel. */
export function scheduleOperationPoll(
	operations: DataRead<CursorList<DataOperationDto>>,
	invalidate: () => void,
	schedule: (callback: () => void, delayMs: number) => () => void,
): () => void {
	if (operations.kind !== 'ok' || operations.value.items[0]?.state !== 'running') return () => undefined
	return schedule(invalidate, OPERATION_POLL_MS)
}

export function startMaintenance(client: ControlClient, appId: string, env: string, mode: MaintenanceMode): Promise<DataAction> {
	return dataAction(() => client.data.start({ appId, env, kind: 'maintenance', mode }))
}

export function recoverOperation(
	client: ControlClient,
	appId: string,
	env: string,
	operationId: string,
	resolution: DataOperationResolution,
): Promise<DataAction> {
	return dataAction(() => client.data.recover({ appId, env, operationId, resolution }))
}

/** The boot failure with its message, which is content: `data.content.read` as a global grant only. */
export async function readBootFailure(client: ControlClient, appId: string, env: string): Promise<DataRead<BootFailureContent | null>> {
	const content = await dataRead(() => client.data.content({ appId, env }))
	return content.kind === 'ok' ? { kind: 'ok', value: content.value.bootFailure } : content
}

/** The stuck operation a recovery acts on, its ways out, and the newest operation when that is another one it stopped on. */
export interface RecoveryChoice {
	readonly operation: DataOperationDto
	readonly resolutions: readonly DataOperationResolution[]
	readonly stoppedBy: DataOperationDto | null
}

/**
 * The environment's stuck operation as Control resolves it over every record (`data.operations.recovery`): a page of
 * operations may not hold it, as after more refused opens than the page shows. `null` while nothing is stuck.
 */
export function recoveryChoice(recovery: DataRead<DataRecoveryDto>): RecoveryChoice | null {
	if (recovery.kind !== 'ok' || recovery.value.operation === null) return null
	return { operation: recovery.value.operation, resolutions: recovery.value.resolutions, stoppedBy: recovery.value.stoppedBy }
}

export default createPage()
	.params({ id: 'string', env: 'string' })
	.loader(async ({ params }) => {
		const { access } = await consoleSession()
		// A data reader may manage no application: then the page stands alone, without the tabs.
		const managesApp = access === null || holdsAtApp(access, CONTROL_ACTIONS.APP_MANAGE, params.id)
		const [data, frame] = await Promise.all([loadDataView(api, params.id, params.env), managesApp ? loadAppFrame(params.id) : null])
		return { data, frame }
	})
	.route('/apps/:id/data/:env')
	.render(reloadable(({ data, params, invalidate }) =>
		data.frame === null
			? <DataPage appId={params.id} env={params.env} data={data.data} onChanged={invalidate} />
			: <DataTab frame={data.frame} env={params.env} data={data.data} onChanged={invalidate} />
	))

function needsAttention(state: EnvironmentState | undefined): boolean {
	return state !== undefined && needsDataAttention(state)
}

/** The Data tab of an application's page: one environment at a time, chosen above its sections. */
function DataTab({ frame, env, data, onChanged }: {
	frame: AppFrameData
	env: string
	data: Awaited<ReturnType<typeof loadDataView>>
	onChanged: () => void
}) {
	const { app, envs } = frame
	const states = useEnvironmentStates(envs)
	const access = useConsoleAccess()
	// Stable, so the running operation's poll keeps its timer; it forgets only this environment's held state.
	const changed = useCallback(() => {
		forgetEnvironmentState(app.id, env)
		onChanged()
	}, [app.id, env, onChanged])
	return (
		<AppFrame app={app} envs={envs} tab="data" states={states}>
			<div className="toolbar">
				<div className="filter-group" role="group" aria-label="Environment">
					{readableEnvironments(access, envs).map((candidate) => (
						<Link
							key={candidate.env}
							to="apps/data"
							params={{ id: app.id, env: candidate.env }}
							className="filter-option"
							aria-current={candidate.env === env ? 'page' : undefined}
						>
							{candidate.env}
							{needsAttention(states.get(candidate.env)) && (
								<>
									<StatusLamp lamp="stop" />
									<span className="sr-only">: needs attention</span>
								</>
							)}
						</Link>
					))}
				</div>
			</div>
			<DataView
				key={JSON.stringify([app.id, env])}
				appId={app.id}
				env={env}
				view={data.view}
				operations={data.operations}
				recovery={data.recovery}
				backups={data.backups}
				schedule={data.schedule}
				onChanged={changed}
			/>
		</AppFrame>
	)
}

/** The page of a data reader who does not manage the application, so it leads back to their environments. */
export function DataPage(
	{ appId, env, data, onChanged }: {
		appId: string
		env: string
		data: Awaited<ReturnType<typeof loadDataView>>
		onChanged: () => void
	},
) {
	return (
		<>
			<div className="page-head">
				<Link to="data" className="back-link">
					<Icon name="chevron-left" size={14} />
					All environments
				</Link>
				<h1>
					Data <Chip>{appId}</Chip> <Chip>{env}</Chip>
				</h1>
				<p className="hint">What this environment's data holds and admits, and the operations the platform ran on it.</p>
			</div>
			{/* Buzola reuses the page across params: nothing fetched, selected or refused may carry into another environment. */}
			<DataView
				key={JSON.stringify([appId, env])}
				appId={appId}
				env={env}
				view={data.view}
				operations={data.operations}
				recovery={data.recovery}
				backups={data.backups}
				schedule={data.schedule}
				onChanged={onChanged}
			/>
		</>
	)
}

export function DataView(
	{ appId, env, view, operations, recovery, backups, schedule, onChanged }: {
		appId: string
		env: string
		view: DataRead<DataViewDto>
		operations: DataRead<CursorList<DataOperationDto>>
		recovery: DataRead<DataRecoveryDto>
		backups: DataRead<CursorList<DataBackupDto>>
		schedule: DataRead<DataBackupScheduleDto>
		onChanged: () => void
	},
) {
	const access = useConsoleAccess()
	const reload = useReload()
	// A list that was not answered says nothing of the operation it is asked about, so the last answered one decides.
	const [answered, setAnswered] = useState(operations)
	if (operations.kind !== 'unavailable' && operations !== answered) setAnswered(operations)
	useEffect(() => {
		if (reload !== 'settled') return
		return scheduleOperationPoll(answered, onChanged, (callback, delayMs) => {
			const timer = window.setTimeout(callback, delayMs)
			return () => window.clearTimeout(timer)
		})
	}, [answered, reload, onChanged])
	return (
		<DataSections
			appId={appId}
			env={env}
			view={view}
			operations={operations}
			recovery={recovery}
			backups={backups}
			schedule={schedule}
			onChanged={onChanged}
			manages={mayDo(access, CONTROL_ACTIONS.DATA_MANAGE, { app: appId, env })}
			// Content is a global grant only (ADR-0069 §2): an unknown answer or a grant at the app or the environment does not offer it.
			readsContent={access !== null && holdsGlobally(access, CONTROL_ACTIONS.DATA_CONTENT_READ)}
		/>
	)
}

export function DataSections(
	{ appId, env, view, operations, recovery, backups, schedule, onChanged, manages, readsContent }: {
		appId: string
		env: string
		view: DataRead<DataViewDto>
		operations: DataRead<CursorList<DataOperationDto>>
		recovery: DataRead<DataRecoveryDto>
		backups: DataRead<CursorList<DataBackupDto>>
		schedule: DataRead<DataBackupScheduleDto>
		onChanged: () => void
		manages: boolean
		readsContent: boolean
	},
) {
	const stuck = recoveryChoice(recovery)

	// The page opens on the state: a stuck operation and its recovery first, then the facts, then the controls.
	return (
		<>
			{recovery.kind === 'unavailable' || recovery.kind === 'no-channel' ? <RecoveryReadFailed onRetry={onChanged} /> : null}
			{stuck !== null && (
				<StuckOperation
					key={stuck.operation.id}
					appId={appId}
					env={env}
					stuck={stuck}
					mode={view.kind === 'ok' ? view.value.maintenance.mode : null}
					manages={manages}
					onChanged={onChanged}
				/>
			)}
			{view.kind === 'ok'
				? <StateSection appId={appId} env={env} view={view.value} backups={backups} schedule={schedule} readsContent={readsContent} />
				: <ReadProblem read={view} />}
			{view.kind === 'ok' && manages && (
				<MaintenanceControl key={view.value.maintenance.mode} appId={appId} env={env} current={view.value.maintenance.mode} onChanged={onChanged} />
			)}
			{view.kind === 'ok' && manages && <RestoreControl appId={appId} env={env} onChanged={onChanged} />}
			<BackupsSection
				appId={appId}
				env={env}
				backups={backups}
				schedule={schedule}
				manages={manages}
				reachable={view.kind !== 'no-channel' && view.kind !== 'operator-database'}
				operatorDatabase={view.kind === 'operator-database'}
				onChanged={onChanged}
			/>
			<section>
				<div className="section-head">
					<h2>Operations</h2>
				</div>
				{/* Without a data channel no operation runs: an empty history says so instead of an empty table; a failed read still says it failed. */}
				{view.kind === 'operator-database' && operations.kind === 'ok' && operations.value.items.length === 0
					? <p className="section-note">The platform runs no operation on this environment's data: it is in its operator's Postgres.</p>
					: view.kind === 'no-channel' && operations.kind === 'ok' && operations.value.items.length === 0
					? <p className="section-note">No operation runs here while the console cannot reach the data.</p>
					: (
						<>
							<p className="section-note">
								Maintenance, backups, migrations, restores and recoveries the platform ran on this environment, newest first.
							</p>
							{operations.kind === 'ok' ? <OperationsTable page={operations.value} /> : <ReadProblem read={operations} />}
						</>
					)}
			</section>
			{view.kind === 'ok' && <ContentsSections view={view.value} />}
		</>
	)
}

/** The newest operation while it runs or after it failed: what it left the environment in, and the way out. */
/**
 * Control did not answer what a recovery would act on. The environment may be stuck all the same, so the page says so
 * instead of showing no recovery, and reads again on request.
 */
export function RecoveryReadFailed({ onRetry }: { onRetry: () => void }) {
	return (
		<section className="stuck-operation" aria-labelledby="recovery-read-title">
			<div className="notice notice-bad">
				<Icon name="alert" size={16} />
				<div className="stuck-operation-body">
					<h2 id="recovery-read-title">The platform could not say whether an operation is stuck here</h2>
					<p>Control did not answer which operation a recovery would act on, so no recovery is offered until it does.</p>
					<div className="toolbar">
						<button type="button" onClick={onRetry}>Read again</button>
					</div>
				</div>
			</div>
		</section>
	)
}

export function StuckOperation(
	{ appId, env, stuck, mode, manages, onChanged }: {
		appId: string
		env: string
		stuck: RecoveryChoice
		mode: MaintenanceMode | null
		manages: boolean
		onChanged: () => void
	},
) {
	const { operation } = stuck
	const failed = operation.state === 'failed'
	const entry = mode === null ? undefined : MAINTENANCE_MODES.find((candidate) => candidate.mode === mode)
	// A migration without a read-only window says what the environment is left in itself, from its own step and code. The
	// live mode is said too whenever it differs: a recovery that stopped on the migration fences it in another mode.
	const saysMode = operation.kind === 'migrate' && operation.recordsBookmark && stuck.stoppedBy === null && migrationMode(operation) === mode
	return (
		<section className="stuck-operation" aria-labelledby="stuck-operation-title">
			<div className={failed ? 'notice notice-bad' : 'notice'}>
				<Icon name={failed ? 'alert' : 'clock'} size={16} />
				<div className="stuck-operation-body">
					<h2 id="stuck-operation-title">{`${operationTitle(operation.kind)} ${failed ? 'failed' : 'running'}`}</h2>
					<p>
						{failed ? 'It stopped' : 'It started'} {fmtDate(failed ? operation.updatedAt : operation.createdAt)}.
						{!saysMode && entry !== undefined && (
							<>
								{' '}The environment is {operation.kind === 'migrate' && operation.recordsBookmark ? 'now ' : ''}
								{entry.label.toLowerCase()}: the application admits {entry.effect}.
							</>
						)}
					</p>
					{stuck.stoppedBy !== null && <StoppedBy operation={operation} stoppedBy={stuck.stoppedBy} />}
					<RestoreSituation operation={operation} />
					<MigrationSituation operation={operation} />
					{manages
						? <RecoverControl appId={appId} env={env} stuck={stuck} primary={failed} onChanged={onChanged} />
						: <p className="hint">Only a holder of data management on this environment can recover it.</p>}
				</div>
			</div>
			<details className="disclosure">
				<summary>
					<span className="disclosure-title">Where it stands</span>
					<span className="muted">
						its codes and{' '}
						{operation.kind === 'restore' ? 'every step of the restore' : operation.recordsBookmark ? 'every step of the migration' : 'its step'}
					</span>
				</summary>
				<OperationCodes operation={operation} />
				<OperationProgress operation={operation} />
			</details>
		</section>
	)
}

/**
 * The new version's own code behind the plain account above, for whoever reads Control's records or asks for help. The
 * step and the error code are in `OperationProgress`'s facts below.
 */
function OperationCodes({ operation }: { operation: DataOperationDto }) {
	if (operation.kind !== 'migrate' || operation.migrationFailure === null) return null
	return (
		<p className="small">
			The new version answered <code>{operation.migrationFailure}</code>.
		</p>
	)
}

/** The newest operation failed on the stuck one: a recovery, or an open, that Control refused. */
function StoppedBy({ operation, stoppedBy }: { operation: DataOperationDto; stoppedBy: DataOperationDto }) {
	return (
		<p>
			The newest operation, {stoppedBy.kind} <code>{shortId(stoppedBy.id)}</code>, failed
			{stoppedBy.errorCode !== null && (
				<>
					{' '}with <code>{stoppedBy.errorCode}</code>
				</>
			)}. It stopped on the {operation.kind} operation <code>{shortId(operation.id)}</code>, which a recovery acts on.
		</p>
	)
}

function operationTitle(kind: DataOperationDto['kind']): string {
	switch (kind) {
		case 'maintenance':
			return 'Maintenance'
		case 'backup':
			return 'Backup'
		case 'migrate':
			return 'Migration'
		case 'recovery':
			return 'Recovery'
		case 'restore':
			return 'Restore'
		case 'relocate':
			return 'Files bucket move'
		case 'import':
			return 'Import'
	}
}

export function StateSection(
	{ appId, env, view, backups, schedule, readsContent }: {
		appId: string
		env: string
		view: DataViewDto
		backups: DataRead<CursorList<DataBackupDto>>
		schedule: DataRead<DataBackupScheduleDto>
		readsContent: boolean
	},
) {
	const { maintenance, bootFailure } = view
	return (
		<section>
			<div className="detail-grid">
				<Field label="Mode">
					<Status lamp={modeLamp(maintenance.mode)}>{maintenance.mode}</Status>
				</Field>
				<Field label="Generation">
					{maintenance.generation === null ? <span className="muted">none yet</span> : maintenance.generation}
					{!maintenance.published && <div className="muted small">not yet published</div>}
				</Field>
				<Field label="Framework release">
					<code>{view.release}</code>
				</Field>
				<Field label="Database size">{fmtBytes(view.database.sizeBytes)}</Field>
				<Field label="Last backup">
					<LastBackup backups={backups} schedule={schedule} />
				</Field>
				<Field label="Boot failure">
					{bootFailure === null ? <span className="muted">none</span> : <Status lamp="stop">{fmtIso(bootFailure.at)}</Status>}
				</Field>
				{/* Inside the card, across it, so the message reads as the boot failure's. A new failure, after an invalidation, must not keep the message read for the last one. */}
				{bootFailure !== null && readsContent && (
					<div className="detail-grid-wide">
						<BootFailureMessage key={bootFailure.at} appId={appId} env={env} />
					</div>
				)}
			</div>
		</section>
	)
}

export function BootFailureMessage({ appId, env }: { appId: string; env: string }) {
	const [busy, setBusy] = useState(false)
	const [content, setContent] = useState<DataRead<BootFailureContent | null> | null>(null)

	async function show() {
		setBusy(true)
		setContent(await readBootFailure(api, appId, env))
		setBusy(false)
	}

	if (content === null) {
		return (
			<button type="button" className="small" onClick={show} disabled={busy}>
				{busy ? 'Reading…' : 'Show the error message'}
			</button>
		)
	}
	if (content.kind !== 'ok') return <ReadProblem read={content} />
	if (content.value === null) return <p className="muted">No boot failure recorded now.</p>
	return <BootFailureText failure={content.value} />
}

/** The application's own error text: content, rendered as text only. */
export function BootFailureText({ failure }: { failure: BootFailureContent }) {
	return <pre>{failure.stack === null ? failure.message : `${failure.message}\n\n${failure.stack}`}</pre>
}

/** The newest backup that passed its trial import, and whether a daily one follows. */
function LastBackup({ backups, schedule }: { backups: DataRead<CursorList<DataBackupDto>>; schedule: DataRead<DataBackupScheduleDto> }) {
	const daily = schedule.kind === 'ok' ? <div className="muted small">daily {schedule.value.daily ? 'on' : 'off'}</div> : null
	if (backups.kind !== 'ok') return <span className="muted">not readable</span>
	const last = backups.value.items.find((backup) => backup.state === 'succeeded')
	return (
		<>
			{last === undefined
				? <span className="muted">none yet</span>
				: <span title={fmtStamp(last.createdAt)}>{fmtAgo(last.createdAt)}</span>}
			{daily}
		</>
	)
}

/** The three modes a person sets, the current one chosen; `inspect` is a restore's, never offered. */
function MaintenanceControl({ appId, env, current, onChanged }: { appId: string; env: string; current: MaintenanceMode; onChanged: () => void }) {
	const [mode, setMode] = useState<MaintenanceMode>(current)
	const [busy, setBusy] = useState(false)
	const [outcome, setOutcome] = useState<DataAction | null>(null)

	async function start(event: FormEvent) {
		event.preventDefault()
		setBusy(true)
		const next = await startMaintenance(api, appId, env, mode)
		setOutcome(next)
		setBusy(false)
		if (next.kind === 'done') onChanged()
	}

	return (
		<section>
			<div className="section-head">
				<h2>Maintenance</h2>
			</div>
			<form onSubmit={start}>
				<fieldset className="mode-choice" disabled={busy}>
					<legend className="sr-only">What the application admits</legend>
					{MAINTENANCE_MODES.filter((entry) => entry.offered).map((entry) => (
						<label key={entry.mode}>
							<input type="radio" name={`maintenance-${env}`} value={entry.mode} checked={mode === entry.mode} onChange={() => setMode(entry.mode)} />
							<span>
								<strong>{entry.label}</strong>
								{entry.mode === current && <Chip>current</Chip>}
								<span className="hint">Admits {entry.effect}.</span>
							</span>
						</label>
					))}
				</fieldset>
				{current === 'inspect' && <p className="hint">The environment is in inspect, where a restore left it.</p>}
				<div className="toolbar">
					<button type="submit" disabled={busy || mode === current || outcome?.kind === 'not-in-release'}>
						{busy ? 'Applying…' : 'Apply'}
					</button>
				</div>
			</form>
			{outcome !== null && <ActionOutcome outcome={outcome} />}
		</section>
	)
}

export function RecoverControl(
	{ appId, env, stuck, primary, onChanged }: {
		appId: string
		env: string
		stuck: RecoveryChoice
		/** A failed operation's single way out is the page's main step. */
		primary: boolean
		onChanged: () => void
	},
) {
	const [confirming, setConfirming] = useState<DataOperationResolution | null>(null)
	const [outcome, setOutcome] = useState<DataAction | null>(null)

	async function recover(resolution: DataOperationResolution) {
		const next = await recoverOperation(api, appId, env, stuck.operation.id, resolution)
		setOutcome(next)
		if (next.kind === 'done') onChanged()
	}

	return (
		<>
			<ul className="recovery-choices">
				{stuck.resolutions.map((resolution, index) => (
					<li key={resolution}>
						<button
							type="button"
							className={primary && index === 0 ? 'primary' : undefined}
							onClick={() => setConfirming(resolution)}
							disabled={outcome?.kind === 'not-in-release'}
						>
							{RESOLUTION_LABELS[resolution]}
						</button>
						<span>{resolutionSummary(stuck.operation, resolution)}</span>
					</li>
				))}
			</ul>
			{outcome !== null && <ActionOutcome outcome={outcome} />}
			{confirming !== null && (
				<ConfirmDialog
					title="Recover the environment"
					confirmLabel={RESOLUTION_LABELS[confirming]}
					body={<RecoveryEffect operation={stuck.operation} resolution={confirming} />}
					onConfirm={() => recover(confirming)}
					onClose={() => setConfirming(null)}
				/>
			)}
		</>
	)
}

const RESOLUTION_LABELS: Readonly<Record<DataOperationResolution, string>> = {
	resume: 'Recover and resume',
	open: 'Recover and open',
	rollback: 'Roll back and open',
}

/** What a recovery leaves the environment serving, in one line beside its button; its dialog says how (`RecoveryEffect`). */
export function resolutionSummary(operation: DataOperationDto, resolution: DataOperationResolution): string {
	switch (resolution) {
		case 'rollback':
			return 'Runs the last successfully deployed version again, on the data as it was before the migration.'
		case 'resume':
			return operation.kind === 'maintenance'
				? `Carries the maintenance on from where it stopped; the environment then admits ${modeEffect(operation.targetMode)}.`
				: `Carries the ${operation.kind} operation on from where it stopped.`
		case 'open':
			if (operation.kind !== 'migrate') return `Opens the environment again, on the data as the stopped ${operation.kind} operation left it.`
			// `openGate` refuses the open of rewound data until a rollback settled (`rewound_before_rollback`).
			return operation.rewound
				? 'Opens the environment as it is, with the version and data the migration left in place; refused while the data is rewound and no roll back has settled.'
				: 'Opens the environment as it is, with the version and data the migration left in place.'
	}
}

/** What a recovery leaves the environment serving, then how Control gets there (ADR-0069 §3). */
export function RecoveryEffect({ operation, resolution }: { operation: DataOperationDto; resolution: DataOperationResolution }) {
	const id = <code>{shortId(operation.id)}</code>
	switch (resolution) {
		case 'rollback':
			return (
				<>
					<p>
						<strong>
							Afterwards the environment runs its last successfully deployed version again, on its data as it was before the migration.
						</strong>
					</p>
					<p>
						The platform first fences the environment at a fresh generation in{' '}
						<code>inspect</code>: the application boots nothing and answers nothing but the platform's ops requests. If the rewind of the data is
						unconfirmed, the platform verifies it there; when the data still holds the migration, the recovery stops and the environment stays in{' '}
						<code>inspect</code>.
					</p>
					<p>
						It then deploys the last succeeded commit again, as a new run, and keeps the environment in <code>inspect</code>{' '}
						for six minutes after that deploy succeeded, until the failed version is gone. Then it opens the application at a new generation. The migration
						operation {id} stays failed.
					</p>
				</>
			)
		case 'resume':
			return (
				<>
					<p>
						<strong>
							{operation.kind === 'maintenance'
								? `Afterwards the maintenance carries on where it stopped, and the environment ends up serving ${modeEffect(operation.targetMode)}.`
								: `Afterwards the ${operation.kind} operation carries on where it stopped, and the environment ends as that operation leaves it.`}
						</strong>
					</p>
					<ClosedFence />
					<p>
						It then resumes the {operation.kind} operation {id} from its recorded step{' '}
						<code>{operation.step}</code>. The environment ends in the mode that operation leaves it in.
					</p>
				</>
			)
		case 'open':
			return (
				<>
					<p>
						<strong>{openOutcome(operation)}</strong>
					</p>
					<ClosedFence />
					<p>
						It then opens the application at a new generation, so it admits every request again. The {operation.kind} operation {id}{' '}
						does not continue; if it is still running, it is recorded as failed.
					</p>
				</>
			)
	}
}

/** What "Recover and open" leaves serving. It deploys nothing, so past a migration it names no version (ADR-0070 §9). */
function openOutcome(operation: DataOperationDto): string {
	if (operation.kind !== 'migrate') {
		return `Afterwards the environment serves requests again, on its data as the stopped ${operation.kind} operation left it.`
	}
	return 'Afterwards the environment admits every request again, with the version and data the migration left in place. The platform refuses the open while '
		+ 'the data was rewound and no rollback has settled, because the failed version would migrate it again.'
}

function modeEffect(mode: MaintenanceMode): string {
	return MAINTENANCE_MODES.find((entry) => entry.mode === mode)?.effect ?? mode
}

function ClosedFence() {
	return (
		<p>
			The platform first fences the environment at a fresh generation in{' '}
			<code>closed</code>: the application answers nothing but the platform's ops requests.
		</p>
	)
}

/** Where a restore that went wrong left the data: the fact an operator needs before choosing a recovery. */
export function RestoreSituation({ operation }: { operation: DataOperationDto }) {
	if (operation.kind !== 'restore') return null
	if (operation.errorCode === 'no_progress') {
		return (
			<p>
				The restore made no progress for about an hour, so the platform stopped it. The recovery after it opens the original again, with its data as it
				was. When the application runs an older framework, deploy it with a newer one before you try again.
			</p>
		)
	}
	if (RESTORE_BACK_STEPS.some((entry) => entry.step === operation.step)) {
		return (
			<p>
				{operation.state === 'running'
					? 'The restore failed before the clone served: the platform is putting the original back.'
					: 'The restore failed before the clone served, on its way back to the original.'}
			</p>
		)
	}
	if (operation.errorCode !== null && CLONE_SERVING_CODES.includes(operation.errorCode)) {
		return (
			<p>
				The clone keeps serving, and the original stays in <code>inspect</code>: nothing is lost. An operator decides what follows.
			</p>
		)
	}
	// Before `promote` the clone holds a copy and the original still serves, frozen at worst.
	const step = RESTORE_STEPS.findIndex((entry) => entry.step === operation.step)
	if (step >= 0 && step < RESTORE_STEPS.findIndex((entry) => entry.step === 'promote')) {
		return <p>Nothing has changed the data yet: ordinary traffic still goes to the original object, which keeps its data.</p>
	}
	return null
}

/** Where a migration without a read-only window left the environment, and why. */
export function MigrationSituation({ operation }: { operation: DataOperationDto }) {
	if (operation.kind !== 'migrate' || !operation.recordsBookmark) return null
	const failure = operation.migrationFailure
	return (
		<>
			{failure !== null && <p>{MIGRATION_FAILURES[failure]}</p>}
			{operation.rewound && <p>The platform rewound the data to just before the migration, so the last succeeded commit meets its own schema.</p>}
			{operation.rewindRefusal !== null && (
				<p>
					The object refused to rewind the migration (<code>{operation.rewindRefusal}</code>), so nothing was rewound.
				</p>
			)}
			<p>{migrationEffect(operation)}</p>
		</>
	)
}

/**
 * The mode `migrationEffect` says the migration left the environment in, read from the migration's own step and code;
 * null where it names none. A recovery that stopped on the migration, or a step Control left, can leave another mode, so
 * the banner compares this with the live one.
 */
function migrationMode(operation: DataOperationDto): MaintenanceMode | null {
	if (operation.state === 'running') {
		if (operation.step === 'rewind' || operation.step === 'verify') return 'inspect'
		if (operation.step !== 'revert' && operation.step !== 'check') return 'open'
		return operation.rewound || operation.rewindRefusal !== null ? null : 'open'
	}
	switch (operation.errorCode) {
		case 'rewind_failed':
			return 'inspect'
		case 'migration_failed':
			return 'closed'
		default:
			return 'open'
	}
}

function migrationEffect(operation: DataOperationDto): string {
	if (operation.state === 'running') {
		if (operation.step === 'rewind') return 'The platform is rewinding the data; the environment is in inspect, so nothing reads or writes it.'
		if (operation.step === 'verify') {
			return 'The platform is checking that the failed migration left nothing behind; the environment is in inspect until it opens.'
		}
		if (operation.step !== 'revert' && operation.step !== 'check') {
			return 'The environment stays open while the new version migrates: there is no read-only window and no backup.'
		}
		return operation.rewound || operation.rewindRefusal !== null
			? 'The platform is deploying the last succeeded commit back; the environment opens once that version answers.'
			: 'The platform is deploying the last succeeded commit back; the environment stays open.'
	}
	switch (operation.errorCode) {
		case 'migration_unconfirmed':
			return 'The new version did not confirm its migration before the deadline. The environment stays open; the next deploy asks again.'
		case 'migration_reverted':
			return 'The last succeeded commit serves again, and the environment is open. The failed version needs a fix before it is deployed again.'
		case 'rewind_failed':
			if (operation.rewound) {
				return 'A later verify confirmed the rewind. The environment stays in inspect until a recovery rolls back and opens it: the failed version would migrate again on its next boot.'
			}
			return 'The rewind is unconfirmed: it may not have taken, or may still take at the next restart. The environment stays in inspect, so nothing writes over the data; the platform verifies the rewind before anything opens it. An operator decides what follows.'
		case 'migration_failed':
			return operation.candidateRecovered
				? "The failed version's migration landed after all while the rollback deployed. The environment is closed: an operator opens it as it is and deploys a fix."
				: 'The environment is closed, so nothing writes over the data. An operator decides what follows.'
		default:
			return 'The environment stays open.'
	}
}

/** An operation as it stands, and for a side restore each of its steps (ADR-0070 §9). */
export function OperationProgress({ operation }: { operation: DataOperationDto }) {
	return (
		<>
			<div className="detail-grid">
				<Field label="Operation">
					{operation.kind} <code>{shortId(operation.id)}</code>
				</Field>
				<Field label="Step">
					<code>{operation.step}</code>
				</Field>
				<Field label="Generation">{operation.generation}</Field>
				<Field label="Outcome">
					<Status lamp={operationLamp(operation.state)}>{operation.state}</Status>
					{operation.errorCode !== null && (
						<div className="muted small">
							<code>{operation.errorCode}</code>
						</div>
					)}
				</Field>
			</div>
			<StoredFilesCopy operation={operation} />
			{(operation.kind === 'restore' || operation.kind === 'import') && <RestoreSteps operation={operation} />}
			{operation.kind === 'migrate' && operation.recordsBookmark && <MigrationSteps operation={operation} />}
		</>
	)
}

/** Where an import's stored files come from, and how many of the keys file's the copy has copied or found missing so far. */
function StoredFilesCopy({ operation }: { operation: DataOperationDto }) {
	const filesFrom = operation.filesFrom ?? null
	if (filesFrom === null) return null
	return (
		<div className="detail-grid">
			<Field label="Stored files from">
				<code>{filesFrom.env}</code>
			</Field>
			<Field label="Stored files">
				{filesFrom.copied} copied, {filesFrom.missing} missing, of {filesFrom.count}
			</Field>
		</div>
	)
}

function RestoreSteps({ operation }: { operation: DataOperationDto }) {
	const back = RESTORE_BACK_STEPS.some((entry) => entry.step === operation.step)
	if (back) return <StepsTable operation={operation} steps={RESTORE_BACK_STEPS} />
	if (operation.kind !== 'import') return <StepsTable operation={operation} steps={RESTORE_STEPS} />
	const copies = (operation.filesFrom ?? null) !== null
	return <StepsTable operation={operation} steps={IMPORT_STEPS.filter((entry) => copies || entry.step !== 'copy')} />
}

function MigrationSteps({ operation }: { operation: DataOperationDto }) {
	if (!MIGRATE_BACK_STEPS.some((entry) => entry.step === operation.step)) return <StepsTable operation={operation} steps={MIGRATE_STEPS} />
	// A refused rewind changed nothing: the situation names the refusal, and the table leaves the step out.
	const rewind = operation.step === 'rewind' || operation.rewound
	// A committed migration that lost data and is not rewound goes straight to `restrict`, without a rollback deploy.
	const closedAtOnce = operation.revertRunId === null && operation.step === 'restrict'
	const steps = MIGRATE_BACK_STEPS.filter((entry) => entry.step === 'rewind' ? rewind : !closedAtOnce || entry.step === 'restrict')
	return <StepsTable operation={operation} steps={steps} />
}

function StepsTable(
	{ operation, steps }: { operation: DataOperationDto; steps: readonly { readonly step: DataOperationStep; readonly effect: string }[] },
) {
	const current = steps.findIndex((entry) => entry.step === operation.step)
	return (
		<>
			<Table
				colSpan={3}
				head={
					<tr>
						<th>Step</th>
						<th className="grow">What it does</th>
						<th>State</th>
					</tr>
				}
			>
				{steps.map((entry, index) => {
					const state = stepState(index, current, operation.state)
					return (
						<tr key={entry.step}>
							<td>
								<code>{entry.step}</code>
							</td>
							<td>{entry.effect}</td>
							<td>
								<Status lamp={state.lamp}>{state.label}</Status>
							</td>
						</tr>
					)
				})}
			</Table>
		</>
	)
}

function stepState(index: number, current: number, state: DataOperationState): { readonly lamp: Lamp; readonly label: string } {
	if (index < current || (index === current && state === 'succeeded')) return { lamp: 'ok', label: 'done' }
	if (index === current) return state === 'running' ? { lamp: 'run', label: 'current' } : { lamp: 'stop', label: 'stopped' }
	// A finished operation never takes the steps after the one it ended at.
	return state === 'running' ? { lamp: 'idle', label: 'pending' } : { lamp: 'idle', label: 'not taken' }
}

function RestoreControl({ appId, env, onChanged }: { appId: string; env: string; onChanged: () => void }) {
	const [open, setOpen] = useState(false)
	const [outcome, setOutcome] = useState<DataAction | null>(null)

	function started(next: DataAction) {
		setOutcome(next)
		if (next.kind === 'done') onChanged()
	}

	return (
		<section>
			<div className="section-head">
				<h2>Restore</h2>
			</div>
			<p className="section-note">
				Bring back the data as it was at a time within the last {RESTORE_WINDOW_DAYS}{' '}
				days. The application keeps serving its current data from a copy; the data of that time is kept beside it for inspection.
			</p>
			<div className="toolbar">
				<button type="button" onClick={() => setOpen(true)} disabled={outcome?.kind === 'not-in-release'}>Restore…</button>
			</div>
			{outcome !== null && <ActionOutcome outcome={outcome} />}
			{open && <RestoreDialog appId={appId} env={env} onStarted={started} onClose={() => setOpen(false)} />}
		</section>
	)
}

/** The instant a restore starts at: the time's own, or in a repeated hour the one chosen; none while it is not settled. */
export function restoreInstant(time: RestoreTime, chosen: string | null): RestoreInstant | null {
	switch (time.kind) {
		case 'ok':
			return time.time
		case 'ambiguous':
			return time.choices.find((choice) => choice.at === chosen) ?? null
		case 'problem':
			return null
	}
}

/** The restore's time and, once it names one instant, what the restore does with it: one dialog, one confirmation. */
export function RestoreDialog(
	{ appId, env, onStarted, onClose }: { appId: string; env: string; onStarted: (outcome: DataAction) => void; onClose: () => void },
) {
	const [value, setValue] = useState('')
	const [chosen, setChosen] = useState<string | null>(null)
	const [busy, setBusy] = useState(false)
	const time = value === '' ? null : parseRestoreTime(value, Date.now(), browserTimeZone())
	const instant = time === null ? null : restoreInstant(time, chosen)

	function change(next: string) {
		setValue(next)
		setChosen(null)
	}

	async function start(event: FormEvent) {
		event.preventDefault()
		if (instant === null) return
		setBusy(true)
		try {
			onStarted(await startRestore(api, appId, env, instant.at))
		} finally {
			setBusy(false)
		}
		onClose()
	}

	return (
		<Modal title="Restore the data" onClose={busy ? undefined : onClose}>
			<form className="form" onSubmit={start}>
				<label>
					Restore time
					<input type="datetime-local" value={value} onChange={(event) => change(event.target.value)} required autoFocus />
					<span className="hint">Your local time, within the last {RESTORE_WINDOW_DAYS} days.</span>
				</label>
				{time?.kind === 'problem' && <p className="error-text" role="alert">{time.problem}</p>}
				{time?.kind === 'ambiguous' && (
					<>
						<p className="hint" role="status">{time.choices[0].local} occurs twice in {time.choices[0].timeZone}: the clocks go back. Choose which one.</p>
						<RestoreOccurrences choices={time.choices} chosen={chosen} onChoose={setChosen} />
					</>
				)}
				{instant !== null && <RestoreEffect time={instant} />}
				<div className="modal-actions">
					<button type="button" onClick={onClose} disabled={busy}>Cancel</button>
					<button type="submit" className="danger strong" disabled={busy || instant === null}>
						{busy ? 'Starting…' : 'Start the restore'}
					</button>
				</div>
			</form>
		</Modal>
	)
}

/** The two instants of a repeated local time, each with its offset, for the operator to pick one. */
export function RestoreOccurrences(
	{ choices, chosen, onChoose }: { choices: readonly RestoreInstant[]; chosen: string | null; onChoose: (at: string) => void },
) {
	return (
		<fieldset>
			<legend>Which {choices[0]?.local}?</legend>
			{choices.map((choice, index) => (
				<label key={choice.at} className="radio">
					<input type="radio" name="restore-occurrence" value={choice.at} checked={chosen === choice.at} onChange={() => onChoose(choice.at)} />
					{index === 0 ? 'The first' : 'The second'}, at UTC{choice.offset}: <code>{choice.at}</code>
				</label>
			))}
		</fieldset>
	)
}

/** What a side restore does, in the order Control does it (ADR-0070 §9). */
export function RestoreEffect({ time }: { time: RestoreInstant }) {
	return (
		<>
			<p>
				The platform makes the data as it was at <strong>{time.local}</strong> ({time.timeZone}, UTC{time.offset}), the instant{' '}
				<code>{time.at}</code>, available in a side restore, in this order:
			</p>
			<ol>
				<li>
					It freezes the serving object <code>read-only</code>: a writing endpoint answers 503 until the clone serves.
				</li>
				<li>It takes a consistent backup of it and rehearses that backup.</li>
				<li>It imports the backup into a new clone object, which holds the data as it is now.</li>
				<li>It moves the pointer: a deploy points ordinary traffic at the clone, which serves from then on.</li>
				<li>
					It rewinds the original object to that time and leaves it in <code>inspect</code>: it serves nothing and is kept for inspection.
				</li>
			</ol>
			<p>
				The rewind is approximate: rows written within about a minute before that time may be missing from the original.
			</p>
			<p>
				Bringing rows from the rewound original into the clone is the application's own step. Going back is a new restore, never a switch.
			</p>
		</>
	)
}

/**
 * `reachable` is false when the environment has no data channel: a backup is a data operation over that channel, so
 * none runs, and the schedule, which Control still answers, would promise one. `operatorDatabase`: the environment keeps
 * its data in its operator's Postgres, which the platform never backs up, so the section says whose backups there are.
 */
export function BackupsSection(
	{ appId, env, backups, schedule, manages, reachable, operatorDatabase = false, onChanged }: {
		appId: string
		env: string
		backups: DataRead<CursorList<DataBackupDto>>
		schedule: DataRead<DataBackupScheduleDto>
		manages: boolean
		reachable: boolean
		operatorDatabase?: boolean
		onChanged: () => void
	},
) {
	// The provider's own backups are another kind, of whole databases, on a page with its own rule.
	const opensProviderBackups = mayOpen({ access: useConsoleAccess(), iam: false, administersPeople: false }, 'settings/backups')
	return (
		<section>
			<div className="section-head">
				<h2>Platform backups</h2>
			</div>
			{reachable
				? (
					<p className="section-note">
						The platform backs up this environment's data once a day, unless turned off, while the application keeps writing. A backup counts once a trial
						import of it passed, or the last one did within 30 days. Each is kept for {RESTORE_WINDOW_DAYS}{' '}
						days. To go back to an earlier time you do not need one: Restore above reaches any time of the last {RESTORE_WINDOW_DAYS}{' '}
						days since the last restore or import. The provider may keep backups of its own of whole databases, restored outside the
						platform{opensProviderBackups
							? (
								<>
									; <Link to="settings/backups">Provider backups</Link> shows what it reports
								</>
							)
							: null}.
					</p>
				)
				: operatorDatabase
				? (
					<p className="section-note">
						The platform takes no backups of this environment: its data is in a Postgres database its operator runs, which the operator backs up with the
						database's own tools and its provider's backups. A migration that changes data runs behind those backups only.
					</p>
				)
				: (
					<p className="section-note">
						Daily backups do not run here.
					</p>
				)}
			{reachable && schedule.kind === 'ok' && (
				<ScheduleControl key={String(schedule.value.daily)} appId={appId} env={env} schedule={schedule.value} manages={manages} onChanged={onChanged} />
			)}
			{reachable && manages && backups.kind === 'ok' && <BackupControl appId={appId} env={env} onChanged={onChanged} />}
			{operatorDatabase ? null : backups.kind === 'ok'
				? <BackupsTable page={backups.value} daily={reachable && schedule.kind === 'ok' ? schedule.value.daily : null} reachable={reachable} />
				: <ReadProblem read={backups} />}
		</section>
	)
}

function BackupControl({ appId, env, onChanged }: { appId: string; env: string; onChanged: () => void }) {
	const [busy, setBusy] = useState(false)
	const [outcome, setOutcome] = useState<DataAction | null>(null)

	async function start() {
		setBusy(true)
		const next = await startBackup(api, appId, env)
		setOutcome(next)
		setBusy(false)
		if (next.kind === 'done') onChanged()
	}

	return (
		<>
			<div className="toolbar">
				<button type="button" onClick={start} disabled={busy || outcome?.kind === 'not-in-release'}>Back up now</button>
				<span className="hint">It starts within about five minutes, and the application keeps writing.</span>
			</div>
			{outcome !== null && <ActionOutcome outcome={outcome} />}
		</>
	)
}

function ScheduleControl(
	{ appId, env, schedule, manages, onChanged }: {
		appId: string
		env: string
		schedule: DataBackupScheduleDto
		manages: boolean
		onChanged: () => void
	},
) {
	const [busy, setBusy] = useState(false)
	const [outcome, setOutcome] = useState<ScheduleAction | null>(null)

	async function toggle() {
		setBusy(true)
		const next = await setBackupSchedule(api, appId, env, !schedule.daily)
		setOutcome(next)
		setBusy(false)
		if (next.kind === 'done') onChanged()
	}

	return (
		<>
			<div className="toolbar">
				<span>
					Daily backups <Status lamp={schedule.daily ? 'ok' : 'idle'}>{schedule.daily ? 'on' : 'off'}</Status>
				</span>
				{manages && (
					<button type="button" className="small" onClick={toggle} disabled={busy}>
						{schedule.daily ? 'Turn off daily backups' : 'Turn on daily backups'}
					</button>
				)}
				{!schedule.daily && <span className="hint">Off stops the daily backup only: a migration still keeps its own restore point.</span>}
			</div>
			{outcome?.kind === 'not-allowed' && <p className="notice" role="status">You are not allowed to do this on this environment.</p>}
			{outcome?.kind === 'refused' && <p className="error-text" role="alert">{outcome.message}</p>}
		</>
	)
}

/** `daily` is the schedule, `null` when it could not be read: the empty list says what produces the first backup. */
function BackupsTable({ page, daily, reachable }: { page: CursorList<DataBackupDto>; daily: boolean | null; reachable: boolean }) {
	return (
		<>
			<Table
				colSpan={6}
				isEmpty={page.items.length === 0}
				empty={reachable ? <EmptyState title="No backups yet" body={emptyBackupsBody(daily)} /> : <EmptyState title="No backups" />}
				head={
					<tr>
						<th className="grow">Backup</th>
						<th>Taken</th>
						<th>Size</th>
						<th>Parts</th>
						<th>Rehearsal</th>
						<th>State</th>
					</tr>
				}
			>
				{page.items.map((backup) => (
					<tr key={backup.id}>
						<td>
							<code>{shortId(backup.id)}</code>
							<div className="muted small">
								of <code>{backup.object}</code>
							</div>
						</td>
						<td className="nowrap">
							{fmtDate(backup.createdAt)}
							{backup.preMigration && (
								<div>
									<Chip>before a migration</Chip>
								</div>
							)}
							{backup.rewound && (
								<div>
									<Chip>rewound by a restore</Chip>
								</div>
							)}
							{backup.expired && (
								<div>
									<Chip>expired</Chip>
								</div>
							)}
						</td>
						<td className="numeric">{backup.sizeBytes === null ? <span className="muted">none yet</span> : fmtBytes(backup.sizeBytes)}</td>
						<td className="numeric">{backup.parts === null ? <span className="muted">none yet</span> : backup.parts}</td>
						<td>
							{backup.rehearsalBasis === null
								? <Status lamp={rehearsalLamp(backup.rehearsal)}>{backup.rehearsal}</Status>
								: <Status lamp="ok">skipped</Status>}
							{backup.rehearsalBasis !== null && backup.rehearsalPassedAt !== null && (
								<div className="muted small">relies on the rehearsal of {fmtDate(backup.rehearsalPassedAt)}</div>
							)}
							{backup.rehearsalStale && (
								<div>
									<Chip accent title="The rehearsal this dump relies on passed more than 30 days ago">rehearsal over 30 days old</Chip>
								</div>
							)}
							{backup.rehearsalCode !== null && (
								<div className="muted small">
									<code>{backup.rehearsalCode}</code>
								</div>
							)}
						</td>
						<td>
							<Status lamp={operationLamp(backup.state)}>{backup.state}</Status>
							{backup.errorCode !== null && (
								<div className="muted small">
									<code>{backup.errorCode}</code>
								</div>
							)}
						</td>
					</tr>
				))}
			</Table>
			{page.nextCursor !== null && <p className="hint">The newest {page.items.length} backups; older ones are not shown.</p>}
		</>
	)
}

function emptyBackupsBody(daily: boolean | null): string | undefined {
	if (daily === null) return undefined
	return daily
		? 'The first one is taken by the next daily backup.'
		: 'Daily backups are off: one is taken when a person starts it, and by a restore.'
}

export function ActionOutcome({ outcome }: { outcome: DataAction }) {
	switch (outcome.kind) {
		case 'done':
			return (
				<p className="notice" role="status">
					Started the {outcome.operation.kind} operation <code>{shortId(outcome.operation.id)}</code>.
				</p>
			)
		case 'not-in-release':
			return <p className="notice" role="status">This operation is not available in this release.</p>
		case 'not-allowed':
			return <p className="notice" role="status">You are not allowed to do this on this environment.</p>
		case 'refused':
			return <p className="error-text" role="alert">{outcome.message}</p>
	}
}

function ReadProblem({ read }: { read: Exclude<DataRead<unknown>, { kind: 'ok' }> }) {
	switch (read.kind) {
		case 'not-allowed':
			return <EmptyState icon="lock" title="You are not allowed to see this environment's data." />
		case 'operator-database':
			return (
				<EmptyState
					title="This environment's data is in its operator's Postgres."
					body="The application keeps its data in a Postgres database its operator runs, reached through Cloudflare Hyperdrive. The platform does not show that data here, and runs no maintenance, backup, restore, import or files bucket move of it, nor takes the environment offline: use the database's own tools and its provider's backups. Deploys, secrets and errors work as usual."
				/>
			)
		case 'no-channel':
			return (
				<EmptyState
					title="The console cannot reach this environment's data."
					body="So maintenance, restore and recovery are not available here; deploys, secrets and errors work as usual. The application was built with a fabrika version that predates them, or its hosting does not offer them. Where its hosting offers them, ask its developers to deploy it with a current fabrika version, at a public address."
				/>
			)
		case 'unavailable':
			return (
				<EmptyState title="The platform could not read this environment's data." body="The environment did not give a usable answer. Try again later." />
			)
	}
}

/** Diagnostic, not on the incident path: folded under one line of counts. */
function ContentsSections({ view }: { view: DataViewDto }) {
	const files = view.files.reduce((sum, entry) => sum + entry.count, 0)
	const deliveries = view.webhooks.reduce((sum, entry) => sum + entry.count, 0)
	return (
		<details className="disclosure contents">
			<summary>
				<span className="disclosure-title">What the data holds</span>
				<span className="muted">
					{plural(view.database.tables.length, 'table')} · {plural(view.jobs.length, 'job')} · {plural(files, 'file')} ·{' '}
					{plural(deliveries, 'webhook delivery', 'webhook deliveries')}
				</span>
			</summary>
			<section>
				<div className="section-head">
					<h2>Tables</h2>
				</div>
				<p className="section-note">
					The object counts each table's rows up to {OPS_ROW_COUNT_CAP.toLocaleString()}, so a table at that count shows it as a lower bound.
				</p>
				<Table
					colSpan={2}
					isEmpty={view.database.tables.length === 0}
					empty={<EmptyState title="No tables" />}
					head={
						<tr>
							<th className="grow">Table</th>
							<th>Rows</th>
						</tr>
					}
				>
					{view.database.tables.map((table) => (
						<tr key={table.name}>
							<td>
								<code>{table.name}</code>
							</td>
							<td className="numeric">{table.rows >= OPS_ROW_COUNT_CAP ? `${OPS_ROW_COUNT_CAP.toLocaleString()}+` : table.rows.toLocaleString()}</td>
						</tr>
					))}
				</Table>
			</section>
			<section>
				<div className="section-head">
					<h2>Jobs</h2>
				</div>
				<Table
					colSpan={4}
					isEmpty={view.jobs.length === 0}
					empty={<EmptyState title="No job has run" />}
					head={
						<tr>
							<th className="grow">Job</th>
							<th>Last run</th>
							<th>Finished</th>
							<th>Duration</th>
						</tr>
					}
				>
					{view.jobs.map((job) => (
						<tr key={job.job}>
							<td>
								<code>{job.job}</code>
							</td>
							<td>
								{job.lastStatus === null
									? <Status lamp="idle">running or never finished</Status>
									: <Status lamp={job.lastStatus === 'succeeded' ? 'ok' : 'stop'}>{job.lastStatus}</Status>}
							</td>
							<td>{job.lastFinishedAt === null ? <span className="muted">none</span> : fmtIso(job.lastFinishedAt)}</td>
							<td className="numeric">{job.lastDurationMs === null ? <span className="muted">none</span> : fmtMs(job.lastDurationMs)}</td>
						</tr>
					))}
				</Table>
			</section>
			<section>
				<div className="section-head">
					<h2>Files</h2>
				</div>
				<Table
					colSpan={3}
					isEmpty={view.files.length === 0}
					empty={<EmptyState title="No files" />}
					head={
						<tr>
							<th className="grow">Kind</th>
							<th>Status</th>
							<th>Count</th>
						</tr>
					}
				>
					{view.files.map((file) => (
						<tr key={`${file.kind}:${file.status}`}>
							<td>
								<code>{file.kind}</code>
							</td>
							<td>
								<Chip>{file.status}</Chip>
							</td>
							<td className="numeric">{file.count.toLocaleString()}</td>
						</tr>
					))}
				</Table>
			</section>
			<section>
				<div className="section-head">
					<h2>Webhook deliveries</h2>
				</div>
				<Table
					colSpan={3}
					isEmpty={view.webhooks.length === 0}
					empty={<EmptyState title="No webhook deliveries" />}
					head={
						<tr>
							<th className="grow">Webhook</th>
							<th>State</th>
							<th>Count</th>
						</tr>
					}
				>
					{view.webhooks.map((webhook) => (
						<tr key={`${webhook.webhook}:${webhook.state}`}>
							<td>
								<code>{webhook.webhook}</code>
							</td>
							<td>
								<Chip>{webhook.state}</Chip>
							</td>
							<td className="numeric">{webhook.count.toLocaleString()}</td>
						</tr>
					))}
				</Table>
			</section>
		</details>
	)
}

function OperationsTable({ page }: { page: CursorList<DataOperationDto> }) {
	return (
		<>
			<Table
				colSpan={6}
				isEmpty={page.items.length === 0}
				empty={<EmptyState title="No operations yet" />}
				head={
					<tr>
						<th className="grow">Operation</th>
						<th>Step</th>
						<th>Mode</th>
						<th>Generation</th>
						<th>State</th>
						<th>Started</th>
					</tr>
				}
			>
				{page.items.map((operation) => (
					<tr key={operation.id}>
						<td>
							{operation.kind} <code>{shortId(operation.id)}</code>
						</td>
						<td>
							<code>{operation.step}</code>
						</td>
						<td>
							<code>{operation.targetMode}</code>
						</td>
						<td className="numeric">{operation.generation}</td>
						<td>
							<Status lamp={operationLamp(operation.state)}>{operation.state}</Status>
							{operation.errorCode !== null && (
								<div className="muted small">
									<code>{operation.errorCode}</code>
								</div>
							)}
						</td>
						<td className="nowrap">{fmtDate(operation.createdAt)}</td>
					</tr>
				))}
			</Table>
			{page.nextCursor !== null && <p className="hint">The newest {page.items.length} operations; older ones are not shown.</p>}
		</>
	)
}

function Field({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div>
			<h4>{label}</h4>
			{children}
		</div>
	)
}

function modeLamp(mode: MaintenanceMode): Lamp {
	switch (mode) {
		case 'open':
			return 'ok'
		case 'read-only':
			return 'run'
		case 'closed':
		case 'inspect':
			return 'stop'
	}
}

function rehearsalLamp(outcome: DataRehearsalOutcome): Lamp {
	switch (outcome) {
		case 'passed':
			return 'ok'
		case 'pending':
			return 'idle'
		case 'failed':
			return 'stop'
	}
}

function operationLamp(state: DataOperationState): Lamp {
	switch (state) {
		case 'succeeded':
			return 'ok'
		case 'running':
			return 'run'
		case 'failed':
			return 'stop'
	}
}

/** A UUIDv7 starts with its time, so records made close together share a head: the tail tells them apart. */
export function shortId(id: string): string {
	return id.slice(-8)
}

/** The object's timestamps are ISO 8601; the console's formatter takes epoch seconds. */
function fmtIso(iso: string): string {
	return fmtDate(Date.parse(iso) / 1000)
}

function plural(count: number, one: string, many = `${one}s`): string {
	return `${count.toLocaleString()} ${count === 1 ? one : many}`
}

function fmtMs(ms: number): string {
	return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`
}
