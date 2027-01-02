// The `data` kinds (ADR-0083 §1, §8): an environment's daily backups switched on or off, its suspension and resumption,
// a maintenance mode, a side restore or a files bucket relocation (`data.start`) and the recovery of a stuck operation (`data.recover`). An
// operation of the environment's object runs under the request's operation id and the lease its execution holds, so it
// records its own steps (ADR-0069) and `follow` reads the request's outcome from that record. Behind a namespace proxy
// a suspension is the registry's record and a republish.

import type { ApplicationObjects } from '@fabrika/auth-core'
import {
	type ApprovalRequestDescription,
	CONTROL_ACTIONS,
	DATA_OPERATION_RESOLUTIONS,
	IMPORT_DIGEST_PATTERN,
	IMPORT_DUMP_PATTERN,
	IMPORT_FILES_MAX_KEYS,
} from '@fabrika/control-contract'
import type { JsonValue, ProviderSuspension } from '@fabrika/provider-contract'
import { z } from 'zod'
import { setBackupScheduleUseCase } from '../../../api/backup-schedule'
import { BACKUP_NOT_SUCCEEDED, NO_DEPLOYS, refuseOperatorDatabase, resumedSwitch, suspensionSwitch } from '../../../api/data-operation-result'
import { type DataUseCaseContext, recoverDataOperationUseCase, requireFilesSource, startDataOperationUseCase } from '../../../api/data-operations'
import { fail } from '../../../api/domain'
import { resumeAppEnvUseCase, suspendAppEnvUseCase, type SuspensionUseCaseContext } from '../../../api/registry/suspension'
import { dailyBackups } from '../../../backups'
import { recordedMaintenance, recordedObjects, RECOVERED_OPEN_CODE, toDataOperationDto } from '../../../data-operations'
import type { AppEnvRow, BackupRow, DataOperationRow } from '../../../db'
import { providerEnvironment } from '../../../run-lifecycle'
import {
	type RequestActionContext,
	type RequestExecution,
	type RequestExecutionContext,
	type RequestKind,
	requestKind,
	type RequestKindContext,
	type RequestOutcome,
} from '../kind'
import { appIdField, envField, observed, outcomeOf, ownText, registryContext } from './shared'

const scheduleInput = z.object({ appId: appIdField, env: envField, daily: z.boolean() })
type ScheduleInput = z.infer<typeof scheduleInput>

/** What a schedule write binds: the environment, and whether it takes daily backups now. */
const scheduleBefore = z.object({ generation: z.number(), daily: z.boolean() })
type ScheduleBefore = z.infer<typeof scheduleBefore>

async function dailyNow(c: RequestKindContext, input: ScheduleInput): Promise<boolean> {
	return dailyBackups(await c.repositories.backups.getSchedule(input.appId, input.env))
}

async function generationOf(c: RequestKindContext, appId: string, env: string): Promise<number> {
	return (await c.repositories.registry.getAppEnv(appId, env))?.generation ?? 0
}

export const setBackupScheduleKind = requestKind<ScheduleInput, ScheduleBefore>({
	kind: 'data.backups.setSchedule',
	category: 'data',
	input: scheduleInput,
	before: scheduleBefore,
	coordinates: (input) => ({ appId: input.appId, env: input.env }),
	requesterAction: CONTROL_ACTIONS.DATA_MANAGE,
	admit: async (c, input) => {
		if (input.daily) await refuseOperatorDatabase(c.repositories, input.appId, input.env)
	},
	captureBefore: async (c, input) => ({
		generation: await generationOf(c, input.appId, input.env),
		daily: await dailyNow(c, input),
	}),
	execute: (c, input) =>
		outcomeOf(async () => {
			const schedule = await setBackupScheduleUseCase(c, input)
			return { appId: schedule.appId, env: schedule.env, daily: schedule.daily }
		}),
	follow: async (c, input) => observed((await dailyNow(c, input)) === input.daily, { appId: input.appId, env: input.env, daily: input.daily }),
	describe: (input, before) => ({
		summary: [ownText(`${input.daily ? 'Take' : 'Stop taking'} daily backups of ${input.appId}@${input.env}`)],
		facts: [
			...(before === null ? [] : [{ label: 'Now', value: ownText(before.daily ? 'daily backups on' : 'daily backups off') }]),
			...(input.daily ? [] : [{ label: 'Kept', value: ownText('the restore point of each migration') }]),
		],
	}),
})

/** The operation an execution records under its own operation id, under the lease it holds. */
function heldOperation(execution: RequestExecution): { readonly id: string; readonly lease: RequestExecution['lease'] } {
	return { id: execution.operationId, lease: execution.lease }
}

const NO_OPERATION = 'no operation was recorded, so nothing reached the environment; ask again'

const environmentInput = z.object({ appId: appIdField, env: envField })
type EnvironmentInput = z.infer<typeof environmentInput>

/**
 * What a suspension or resumption binds: the environment, whether and since when it is suspended, the namespace whose
 * proxy routes it, and the mode Control's record leaves its object in.
 */
const suspensionBefore = z.object({
	generation: z.number(),
	suspendedAt: z.number().nullable(),
	namespaceId: z.string().nullable(),
	mode: z.string(),
})
type SuspensionBefore = z.infer<typeof suspensionBefore>

function suspensionContext(c: RequestExecutionContext, execution: RequestExecution): SuspensionUseCaseContext {
	return {
		...registryContext(c, execution),
		...(c.maintenance === undefined ? {} : { maintenance: c.maintenance }),
		held: heldOperation(execution),
	}
}

/** How long the follow of a suspension waits for the provider's read of its switch, and for the repeated set after it. */
const SWITCH_READ_TIMEOUT_MS = 30_000
const SWITCH_SET_TIMEOUT_MS = 60_000

/**
 * Settle an interrupted suspension or resumption: by its operation of the environment's object where one was recorded,
 * which the maintenance pass carries on while it runs; behind a namespace proxy by the registry's record, which the
 * republish follows; with the provider's switch by what the provider reads of it beside the record, a suspension
 * once a repeated set confirmed it. Without the provider the sweep cannot tell them apart.
 */
async function followSuspension(
	c: RequestKindContext,
	input: EnvironmentInput,
	execution: RequestExecution,
	suspend: boolean,
): Promise<RequestOutcome | { readonly state: 'unknown' }> {
	const result = { appId: input.appId, env: input.env, suspended: suspend }
	const appEnv = await c.repositories.registry.getAppEnv(input.appId, input.env)
	if (appEnv === null) return { state: 'failed', error: 'the environment no longer exists' }
	const recorded = appEnv.suspended_at !== null
	const operation = await c.repositories.dataOperations.get(execution.operationId)
	if (operation !== null) {
		if (operation.state === 'running') return { state: 'unknown' }
		// A recovery opened the environment past the operation, so nothing is left to recover.
		const openedPast = operation.state === 'failed' && operation.error_code === RECOVERED_OPEN_CODE
		if (openedPast && suspend) {
			// A later operation may have moved the object since, so the advice follows the mode recorded now.
			const now = await recordedMaintenance(c, input)
			const opened = `a recovery opened the environment past operation ${operation.id}`
			return {
				state: 'failed',
				error: now !== 'open'
					? `${opened}; a later operation now records the object \`${now}\``
					: recorded
					? `${opened}: the object serves, though Control records the suspension; suspend again, or resume to clear it`
					: `${opened}: the object serves; suspend again`,
			}
		}
		if (operation.state === 'failed' && !openedPast) {
			return {
				state: 'failed',
				error: `the environment's object did not acknowledge \`${operation.target_mode}\`: operation ${operation.id} failed; recover it`,
			}
		}
		if (!suspend && recorded) {
			return { state: 'failed', error: 'the object serves again, but Control still records the suspension; resume again to clear it' }
		}
		return { state: 'executed', result }
	}
	if (c.provider === undefined) return { state: 'unknown' }
	const suspension = resumedSwitch(c.provider, appEnv)
	if (suspension !== null) return await followSwitch(c, appEnv, suspension, execution, suspend, result)
	if (c.provider.namespaces?.republish !== undefined) return observed(recorded === suspend, result)
	if (!suspend && !recorded) return { state: 'executed', result }
	return {
		state: 'failed',
		error: suspend
			? `${NO_OPERATION}: the object still serves, though Control may have recorded the suspension; suspend again, or resume`
			: `${NO_OPERATION}: the object is still offline; resume again`,
	}
}

/**
 * Executed only when the provider reads the switch as asked and the record agrees; a call that fails tells nothing.
 *
 * A suspension settles only once a repeated set confirmed it: the read answers for the version that serves requests, and
 * an execution cut between writing the switch and moving the environment's jobs onto that version left the earlier one
 * still running them. A run still marked running may be deploying the Worker, which the set would undo, so the request
 * waits for it to settle. A resumption clears its record only after its set was confirmed, so the record says it.
 */
async function followSwitch(
	c: RequestKindContext,
	appEnv: AppEnvRow,
	suspension: ProviderSuspension,
	execution: RequestExecution,
	suspend: boolean,
	result: JsonValue,
): Promise<RequestOutcome | { readonly state: 'unknown' }> {
	const within = (ms: number): AbortSignal => AbortSignal.any([execution.signal, AbortSignal.timeout(ms)])
	const recorded = appEnv.suspended_at !== null
	let holds: boolean
	try {
		const environment = await providerEnvironment(c.repositories, appEnv)
		holds = await suspension.read({ environment, signal: within(SWITCH_READ_TIMEOUT_MS) })
		if (suspend && holds && recorded) {
			const running = await c.repositories.runs.listRuns({ appId: appEnv.app_id, env: appEnv.env, statuses: ['running'], limit: 1 })
			if (running.length > 0) return { state: 'unknown' }
			execution.lease.assertHeld()
			await suspension.set({ environment, suspended: true, signal: within(SWITCH_SET_TIMEOUT_MS) })
		}
	} catch {
		return { state: 'unknown' }
	}
	if (holds === suspend && recorded === suspend) return { state: 'executed', result }
	if (suspend) {
		return {
			state: 'failed',
			error: holds
				? 'the Worker holds the switch, but Control records no suspension; suspend again, or resume'
				: "the environment's Worker does not hold the switch, so it may still serve; suspend again, or resume",
		}
	}
	return {
		state: 'failed',
		error: holds
			? "the environment's Worker still holds the switch, so it is offline; resume again"
			: 'the Worker serves again, but Control still records the suspension; resume again to clear it',
	}
}

function suspensionKind(kind: 'apps.environments.suspend' | 'apps.environments.resume'): RequestKind {
	const suspend = kind === 'apps.environments.suspend'
	return requestKind<EnvironmentInput, SuspensionBefore>({
		kind,
		category: 'data',
		input: environmentInput,
		before: suspensionBefore,
		coordinates: (input) => ({ appId: input.appId, env: input.env }),
		requesterAction: CONTROL_ACTIONS.APP_MANAGE,
		requesterAt: 'app',
		captureBefore: async (c, input) => {
			const appEnv = (await c.repositories.registry.getAppEnv(input.appId, input.env)) ?? fail(404, 'app env not found')
			// Refused when it is asked for, not after a person approved what can never run.
			if (suspend) suspensionSwitch(c.provider, appEnv)
			return {
				generation: appEnv.generation,
				suspendedAt: appEnv.suspended_at,
				namespaceId: appEnv.namespace_id,
				mode: await recordedMaintenance(c, input),
			}
		},
		execute: (c, input, execution) =>
			outcomeOf(async () => {
				const context = suspensionContext(c, execution)
				const now = Math.floor(Date.now() / 1000)
				const row = suspend
					? await suspendAppEnvUseCase(context, input.appId, input.env, now)
					: await resumeAppEnvUseCase(context, input.appId, input.env, now)
				return { appId: row.appId, env: row.env, suspended: row.suspendedAt !== undefined }
			}),
		follow: (c, input, execution) => followSuspension(c, input, execution, suspend),
		describe: (input, before) => ({
			summary: [ownText(suspend ? `Take ${input.appId}@${input.env} offline` : `Bring ${input.appId}@${input.env} back online`)],
			facts: before === null
				? []
				: [{
					label: 'Now',
					value: ownText(before.suspendedAt === null ? 'online' : `offline since ${new Date(before.suspendedAt * 1000).toISOString()}`),
				}],
		}),
	})
}

export const suspendAppEnvKind = suspensionKind('apps.environments.suspend')
export const resumeAppEnvKind = suspensionKind('apps.environments.resume')

/**
 * `data.start` as its procedure takes it, read without `.strict()` so a stored row parses again; a restore names exactly
 * one of `at` and `backup`. A release before `backup` reads a stored restore of a backup as one without its time, which
 * it refuses, so it never executes one.
 */
const startInput = z.discriminatedUnion('kind', [
	z.object({ appId: appIdField, env: envField, kind: z.literal('maintenance'), mode: z.enum(['open', 'read-only', 'closed', 'inspect']) }),
	z.object({ appId: appIdField, env: envField, kind: z.literal('backup') }),
	z.object({
		appId: appIdField,
		env: envField,
		kind: z.literal('restore'),
		at: z.string().datetime({ offset: true }).optional(),
		backup: z.string().uuid().optional(),
	}),
	z.object({ appId: appIdField, env: envField, kind: z.literal('relocate') }),
	// A kind of its own, not a field of `relocate`: an older release would drop the field and relocate the bucket instead.
	z.object({ appId: appIdField, env: envField, kind: z.literal('move') }),
	z.object({
		appId: appIdField,
		env: envField,
		kind: z.literal('import'),
		dump: z.string().regex(IMPORT_DUMP_PATTERN),
		digest: z.string().regex(IMPORT_DIGEST_PATTERN),
		filesFrom: z.object({ env: envField, digest: z.string().regex(IMPORT_DIGEST_PATTERN), count: z.number().int().min(1).max(IMPORT_FILES_MAX_KEYS) })
			.optional(),
	}),
]).transform((input, ctx) => {
	if (input.kind !== 'restore') return input
	const { at, backup, ...target } = input
	if (at !== undefined && backup === undefined) return { ...target, at }
	if (backup !== undefined && at === undefined) return { ...target, backup }
	ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'a restore names exactly one of at and backup' })
	return z.NEVER
})
type StartInput = z.infer<typeof startInput>

const recoverInput = z.object({ appId: appIdField, env: envField, operationId: z.string().min(1), resolution: z.enum(DATA_OPERATION_RESOLUTIONS) })
type RecoverInput = z.infer<typeof recoverInput>

/** What each resolution does, in an approval request's summary. */
const RESOLUTION_TEXT: Readonly<Record<RecoverInput['resolution'], string>> = {
	resume: 'resume it from its recorded step',
	open: 'open the object past it',
	rollback: 'roll the failed migration back with a fresh deploy of the last succeeded commit, then open the object',
}

const objectsField = z.object({ serving: z.string(), listed: z.array(z.string()) })

/**
 * The backup a restore of a recorded backup names, as the page shows it: the object it was taken from, when, and by
 * what (`daily` for one of its own operation, also one a person started, `pre-migration`, `freeze` for a restore's backup before it freezes, `rewound`), and for a `rewound` one
 * the target time of the restore that took it, which its rows hold; `null` when it is not the environment's.
 */
const backupField = z.object({
	object: z.string(),
	createdAt: z.number(),
	origin: z.enum(['daily', 'pre-migration', 'freeze', 'rewound']),
	rowsAt: z.string().optional(),
})
type BackupBefore = z.infer<typeof backupField>

/**
 * What a data operation binds: the environment, and the object serving it with the object list (a restore adds a clone);
 * a restore of a recorded backup also the backup.
 */
const operationBefore = z.object({ generation: z.number(), objects: objectsField, backup: backupField.nullable().optional() })
type OperationBefore = z.infer<typeof operationBefore>

/** A recovery binds the state of the operation it recovers too. */
const recoveryBefore = operationBefore.extend({ recovers: z.string().nullable() })
type RecoveryBefore = z.infer<typeof recoveryBefore>

function objectsOf(objects: ApplicationObjects): z.infer<typeof objectsField> {
	return { serving: objects.object, listed: [...objects.objects] }
}

async function operationBeforeOf(c: RequestKindContext, input: { readonly appId: string; readonly env: string }): Promise<OperationBefore> {
	return { generation: await generationOf(c, input.appId, input.env), objects: objectsOf(await recordedObjects(c, input)) }
}

async function backupBeforeOf(
	c: RequestKindContext,
	input: { readonly appId: string; readonly env: string },
	id: string,
): Promise<BackupBefore | null> {
	const backup = await c.repositories.backups.get(id)
	if (backup === null || backup.app_id !== input.appId || backup.env !== input.env) return null
	// A running backup's export may start again under another dump, which no approval would then have seen.
	if (backup.state !== 'succeeded') fail(409, BACKUP_NOT_SUCCEEDED)
	const taking = await c.repositories.dataOperations.get(backup.operation_id)
	const origin = backupOrigin(backup, taking?.kind)
	const before = { object: backup.object, createdAt: backup.created_at, origin }
	if (origin !== 'rewound') return before
	const restore = await c.repositories.restores.get(backup.operation_id)
	return restore === null ? before : { ...before, rowsAt: restore.at }
}

function backupOrigin(backup: Pick<BackupRow, 'pre_migration' | 'rewound'>, taking: DataOperationRow['kind'] | undefined): BackupBefore['origin'] {
	if (backup.pre_migration === 1) return 'pre-migration'
	if (backup.rewound === 1) return 'rewound'
	// A `backup` operation, the schedule's or a person's; a restore's other backup is the one it takes before it freezes.
	return taking === 'restore' ? 'freeze' : 'daily'
}

async function startBeforeOf(c: RequestKindContext, input: StartInput): Promise<OperationBefore> {
	const before = await operationBeforeOf(c, input)
	return input.kind === 'restore' && 'backup' in input ? { ...before, backup: await backupBeforeOf(c, input, input.backup) } : before
}

/** The facts of the backup a restore serves again, and what stops serving: the writes since it was taken. */
function backupFacts(before: OperationBefore | null): ApprovalRequestDescription['facts'] {
	const backup = before?.backup
	if (backup === undefined) return []
	if (backup === null) return [{ label: 'Taken', value: ownText('not a backup of this environment: the start refuses it') }]
	const taken = new Date(backup.createdAt * 1000).toISOString()
	return [
		{ label: 'Taken', value: ownText(`${taken}, a ${backup.origin === 'daily' ? '' : `${backup.origin} `}backup of object ${backup.object}`) },
		...(backup.rowsAt === undefined ? [{ label: 'Stops serving', value: ownText(`every write since ${taken}`) }] : [
			{
				label: 'Rows as of',
				value: ownText(`${backup.rowsAt}, the target time of the restore that took it; the rewind may land up to about a minute earlier`),
			},
			{ label: 'Stops serving', value: ownText(`every write since ${backup.rowsAt}, and up to about a minute before it`) },
		]),
	]
}

export function dataContext(c: RequestExecutionContext, execution: RequestExecution): DataUseCaseContext {
	return {
		repositories: c.repositories,
		auth: c.auth,
		...(c.maintenance === undefined ? {} : { lock: c.maintenance.lock, ops: c.maintenance.ops }),
		...(c.deploys === undefined ? {} : { deploys: c.deploys }),
		...(c.provider.filesRelocation === undefined ? {} : { files: c.provider.filesRelocation }),
		...(c.provider.dumpUploads === undefined ? {} : { dumpUploads: c.provider.dumpUploads }),
		...(c.provider.databaseExports === undefined ? {} : { databaseExports: c.provider.databaseExports }),
		held: heldOperation(execution),
		admission: c.admission,
	}
}

/** Refuse, when it is asked for, an operation this Control could not run at all. */
function requireOperations(c: RequestActionContext): void {
	if (c.maintenance === undefined) fail(503, 'data operations unavailable')
}

/** The request's outcome is that its operation was recorded; the operation's own record carries the rest. */
async function followOperation(c: RequestKindContext, execution: RequestExecution): Promise<RequestOutcome> {
	const operation = await c.repositories.dataOperations.get(execution.operationId)
	return operation === null ? { state: 'failed', error: NO_OPERATION } : { state: 'executed', result: operationResult(operation) }
}

function operationResult(operation: DataOperationRow): JsonValue {
	const dto = toDataOperationDto(operation)
	return { id: dto.id, kind: dto.kind, state: dto.state, step: dto.step, targetMode: dto.targetMode, errorCode: dto.errorCode }
}

function objectFacts(before: OperationBefore | null): ApprovalRequestDescription['facts'] {
	if (before === null) return []
	return [
		{ label: 'Serving object', value: ownText(before.objects.serving) },
		{ label: 'Objects', value: ownText(before.objects.listed.join(', ')) },
	]
}

export const startDataOperationKind = requestKind<StartInput, OperationBefore>({
	kind: 'data.start',
	category: 'data',
	input: startInput,
	before: operationBefore,
	coordinates: (input) => ({ appId: input.appId, env: input.env }),
	requesterAction: CONTROL_ACTIONS.DATA_MANAGE,
	admit: async (c, input, requester) => {
		requireOperations(c)
		await refuseOperatorDatabase(c.repositories, input.appId, input.env)
		if (input.kind === 'restore' || input.kind === 'relocate' || input.kind === 'move' || input.kind === 'import') {
			if (c.deploys === undefined) fail(503, NO_DEPLOYS)
		}
		if (input.kind === 'restore' && 'at' in input && !(Date.parse(input.at) < Date.now())) fail(400, 'the restore time must lie in the past')
		if ((input.kind === 'relocate' || input.kind === 'move') && c.provider.filesRelocation === undefined) {
			fail(409, "this installation's provider has no files bucket Control can move")
		}
		if (input.kind === 'import' && (c.provider.filesRelocation === undefined || c.provider.dumpUploads === undefined)) {
			fail(409, "this installation's provider takes no upload of a dump")
		}
		// The requester asks to copy the environment's stored files, so they must see it, as whoever executes it must.
		if (input.kind === 'import') await requireFilesSource({ repositories: c.repositories, auth: requester }, input)
	},
	// An import writes rows no agent or key wrote unseen: its approver holds the content grant no preset carries. One that
	// copies stored files moves another environment's content too, so its approver may read content as well.
	refuseApprover: ({ auth: approver }, input) => {
		if (input.kind !== 'import') return null
		if (!approver.can(CONTROL_ACTIONS.DATA_CONTENT_WRITE)) {
			return `approving runs the import as you, and you do not hold global ${CONTROL_ACTIONS.DATA_CONTENT_WRITE}; another person decides it`
		}
		if (input.filesFrom !== undefined && !approver.can(CONTROL_ACTIONS.DATA_CONTENT_READ)) {
			return `approving copies the stored files of ${input.appId}@${input.filesFrom.env} as you, and you do not hold global ${CONTROL_ACTIONS.DATA_CONTENT_READ}; another person decides it`
		}
		return null
	},
	captureBefore: startBeforeOf,
	execute: (c, input, execution) =>
		outcomeOf(async () => {
			const started = await startDataOperationUseCase(dataContext(c, execution), input)
			return {
				id: started.id,
				kind: started.kind,
				state: started.state,
				step: started.step,
				targetMode: started.targetMode,
				errorCode: started.errorCode,
			}
		}),
	follow: (c, _input, execution) => followOperation(c, execution),
	describe: (input, before) => {
		if (input.kind === 'restore' && 'backup' in input) {
			return {
				summary: [ownText(`Serve the data of ${input.appId}@${input.env} from its backup ${input.backup}, beside the original`)],
				facts: [
					{ label: 'Backup', value: ownText(input.backup) },
					...backupFacts(before),
					...objectFacts(before),
					{
						label: 'Refused',
						value: ownText(
							"when the backup is not this environment's, did not succeed, expired, has a manifest that no longer describes it, or was taken at other migrations",
						),
					},
					{
						label: 'Jobs',
						value: ownText(
							'work pending in the backup is pending again and the scheduler runs it, also work that completed after the backup, whose external effects (emails, payments, calls) already happened: reconcile it before restoring',
						),
					},
					{
						label: 'Kept',
						value: ownText(
							"the original is frozen and kept for an operator to read, with its rows. Stored files only its rows name keep their bytes for the installation's file retention after the backup's history removed them, which may be before this restore, not as long as the original is kept",
						),
					},
				],
			}
		}
		if (input.kind === 'restore') {
			return {
				summary: [ownText(`Restore the data of ${input.appId}@${input.env} as of ${input.at}, beside the original`)],
				facts: [
					{ label: 'As of', value: ownText(input.at) },
					...objectFacts(before),
					{ label: 'Kept', value: ownText('the original is frozen and kept for an operator to read; ordinary traffic moves to the restored copy') },
				],
			}
		}
		if (input.kind === 'import') {
			return {
				summary: [ownText(`Replace the data of ${input.appId}@${input.env} with an uploaded dump`)],
				facts: [
					{ label: 'Dump', value: ownText(input.dump) },
					{ label: 'Manifest digest', value: ownText(input.digest) },
					...(input.filesFrom === undefined ? [] : [
						{ label: 'Stored files from', value: ownText(`${input.appId}@${input.filesFrom.env}`) },
						{ label: 'Stored files copied', value: ownText(`${input.filesFrom.count}, by the keys file of SHA-256 ${input.filesFrom.digest}`) },
					]),
					...objectFacts(before),
					{
						label: 'Refused',
						value: ownText("when the serving object holds rows its migrations did not write, or the upload is not this digest's"),
					},
					{ label: 'Kept', value: ownText('the original is frozen and kept for an operator to read; ordinary traffic moves to the imported copy') },
				],
			}
		}
		if (input.kind === 'relocate') {
			return {
				summary: [ownText(`Move the files bucket of ${input.appId}@${input.env} to the installation's location`)],
				facts: [
					...objectFacts(before),
					{ label: 'Closed', value: ownText('the environment serves nothing while its files are copied and verified') },
					{ label: 'Kept', value: ownText('the old bucket stays, serving nothing, until a person deletes it') },
				],
			}
		}
		if (input.kind === 'move') {
			return {
				summary: [ownText(`Move the database and the files bucket of ${input.appId}@${input.env} into the installation's data jurisdiction`)],
				facts: [
					...objectFacts(before),
					{
						label: 'Meanwhile',
						value: ownText(
							'the environment refuses writes while its database is dumped and its files are copied, then every request until the copy serves',
						),
					},
					{
						label: 'Undone',
						value: ownText('a move that fails before the copy serves opens the environment where it was; writes made after that stay in the jurisdiction'),
					},
					{
						label: 'Kept',
						value: ownText('the old database and the old bucket stay outside the jurisdiction, serving nothing, until a person deletes them'),
					},
				],
			}
		}
		if (input.kind === 'backup') {
			return {
				summary: [ownText(`Take a backup of ${input.appId}@${input.env}`)],
				facts: [
					{
						label: 'Meanwhile',
						value: ownText('the application keeps serving and writing; a deploy with a migration, or another data operation, ends the backup'),
					},
					...objectFacts(before),
				],
			}
		}
		return {
			summary: [ownText(`Put ${input.appId}@${input.env} into maintenance \`${input.mode}\``)],
			facts: [{ label: 'Mode', value: ownText(input.mode) }, ...objectFacts(before)],
		}
	},
})

export const recoverDataOperationKind = requestKind<RecoverInput, RecoveryBefore>({
	kind: 'data.recover',
	category: 'data',
	input: recoverInput,
	before: recoveryBefore,
	coordinates: (input) => ({ appId: input.appId, env: input.env }),
	requesterAction: CONTROL_ACTIONS.DATA_MANAGE,
	admit: async (c, input) => {
		requireOperations(c)
		const operation = await c.repositories.dataOperations.get(input.operationId)
		if (operation === null || operation.app_id !== input.appId || operation.env !== input.env) {
			fail(409, 'that operation is not one this environment can recover')
		}
	},
	captureBefore: async (c, input) => ({
		...(await operationBeforeOf(c, input)),
		recovers: (await c.repositories.dataOperations.get(input.operationId))?.state ?? null,
	}),
	execute: (c, input, execution) =>
		outcomeOf(async () => {
			const recovered = await recoverDataOperationUseCase(dataContext(c, execution), input)
			return {
				id: recovered.id,
				kind: recovered.kind,
				state: recovered.state,
				step: recovered.step,
				targetMode: recovered.targetMode,
				errorCode: recovered.errorCode,
			}
		}),
	follow: (c, _input, execution) => followOperation(c, execution),
	describe: (input, before) => ({
		summary: [
			ownText(
				`Recover operation ${input.operationId} of ${input.appId}@${input.env}: ${RESOLUTION_TEXT[input.resolution]}`,
			),
		],
		facts: [
			...(before === null ? [] : [{ label: 'Operation now', value: ownText(before.recovers ?? 'not found') }]),
			...objectFacts(before),
		],
	}),
})
