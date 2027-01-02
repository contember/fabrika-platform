// Control drives a data operation on an application environment's object (ADR-0069 §3): it allocates every
// generation, records each step under the environment's deploy lease, and reaches the object only through the injected
// `OpsTransport`. Control's record is the authority; the object's published state is a copy it reconciles with.

import {
	type ApplicationObjects,
	DEFAULT_APPLICATION_OBJECT,
	MAX_APPLICATION_OBJECTS,
	OPS_CONTENT_TYPE,
	OPS_DATA_REFUSALS,
	OPS_DATA_REFUSED_STATUS,
	OPS_DUMP_MAX_PARTS,
	OPS_IMPORT_OBJECT,
	OPS_METHOD,
	OPS_MIGRATION_FAILED_STATUS,
	OPS_REFUSAL_STATUS,
	OPS_REHEARSAL_OBJECT,
	OPS_STALE_STATUS,
	type OpsContentView,
	type OpsDataRefusal,
	type OpsDumpManifest,
	type OpsDumpTable,
	type OpsEraseAck,
	type OpsEraseRequest,
	type OpsExportBeginAck,
	type OpsExportCompleteAck,
	type OpsExportPartAck,
	type OpsExportRequest,
	type OpsImportBeginAck,
	type OpsImportCompleteAck,
	opsImportDigest,
	type OpsImportDiscardAck,
	type OpsImportLinkAck,
	type OpsImportPartAck,
	type OpsImportRequest,
	type OpsImportVerifyAck,
	type OpsInspectRequest,
	type OpsMigrateAck,
	type OpsMigrateRequest,
	type OpsMigration,
	type OpsMigrationFailure,
	type OpsMode,
	type OpsOperation,
	opsPath,
	type OpsPublishedState,
	type OpsRestoreArmAck,
	type OpsRestorePrepareAck,
	type OpsRestoreRequest,
	type OpsRestoreVerifyAck,
	type OpsSeededTable,
	type OpsStateAck,
	type OpsStateRequest,
	type OpsUploadedPart,
	type OpsView,
	parseApplicationObjects,
	parseOpsContentView,
	parseOpsDataRefusal,
	parseOpsEraseAck,
	parseOpsExportBeginAck,
	parseOpsExportCompleteAck,
	parseOpsExportPartAck,
	parseOpsImportBeginAck,
	parseOpsImportCompleteAck,
	parseOpsImportDiscardAck,
	parseOpsImportLinkAck,
	parseOpsImportPartAck,
	parseOpsImportVerifyAck,
	parseOpsMigrateAck,
	parseOpsMigrationFailure,
	parseOpsRestoreArmAck,
	parseOpsRestorePrepareAck,
	parseOpsRestoreVerifyAck,
	parseOpsStaleRefusal,
	parseOpsStateAck,
	parseOpsView,
	sha256Hex,
} from '@fabrika/auth-core'
import type { DataOperationDto } from '@fabrika/control-contract'
import { type DeployLocks, uuidv7 } from '@fabrika/platform'
import {
	abortableWait,
	APPLICATION_CODE_UPDATE_DELAY_S,
	isLeaseLoss,
	isRefusalForGood,
	type ProviderDatabaseExports,
	type ProviderDumpUploads,
	type ProviderFilesObject,
	type ProviderFilesObjectHead,
	ProviderFilesRefusedError,
	type ProviderFilesRelocation,
	ProviderInvocationAbort,
} from '@fabrika/provider-contract'
import { z } from 'zod'
import { approvedProviderAccess, isBundledMigration, type MigrationEntry, parseSnapshot } from './approval/snapshot'
import {
	type ImportMismatch,
	importsDumps,
	importUploadEnds,
	readBackupManifest,
	readBackupTables,
	readExportedDump,
	readImportFilesKeys,
	rowsBeyondMigrations,
	sameLedger,
	verifyUploadedImport,
	withStableHashes,
} from './data-import'
import type {
	BackupCheckpoint,
	BackupPartRow,
	BackupRow,
	ControlRepositories,
	DataOperationAdvance,
	DataOperationInput,
	DataOperationKind,
	DataOperationResolution,
	DataOperationRow,
	DataOperationStep,
	ImportProgress,
	ImportRefusal,
	OperationFilesFrom,
	RehearsalBasis,
	RelocationRow,
	RestoreDeploy,
	RestoreRow,
	RunRow,
} from './db'
import { readImportProgress, recoveryResolution } from './db'
import { acquireLease, type Lease, type LeaseClock, runLeaseKey } from './lease'
import type { OpsKey } from './ops-key'

/** The environment an ops request goes to. */
export interface OpsTarget {
	readonly appId: string
	readonly env: string
}

/**
 * Why the object gave no answer to act on: the environment has no channel (no domain), a 404 other than the uniform
 * refusal came back, the object could not be reached, answered 5xx or refused every key Control holds, its answer did
 * not parse, or its release does not serve the operation (`not_served`, its 501). Only `unreachable` is worth repeating
 * at once.
 */
export type OpsUnavailable = 'no_channel' | 'channel_refused' | 'unreachable' | 'invalid_answer' | 'not_served'

/** The error code of an operation the object's release does not serve: it changed nothing, so it never settles a mode. */
export const NOT_SERVED_CODE = 'not_served'

/** The view `inspect` returned, in the form its request asked for. */
export type OpsInspection = { readonly content: false; readonly view: OpsView } | { readonly content: true; readonly view: OpsContentView }

export type OpsAnswer<T> = { readonly kind: 'ok'; readonly value: T } | { readonly kind: 'unavailable'; readonly reason: OpsUnavailable }

/** A mutating request's answer: also the 409 stale refusal, naming what the object has published. */
export type OpsFencedAnswer<T> = OpsAnswer<T> | { readonly kind: 'stale'; readonly published: OpsPublishedState | null }

/**
 * A `migrate` answer: also the 422 `migration_failed` of a release that records the migration bookmark, which only the
 * new version answers, with its record (ADR-0069 §3).
 */
export type OpsMigrateAnswer = OpsFencedAnswer<OpsMigrateAck> | { readonly kind: 'failed'; readonly failure: OpsMigrationFailure }

/** A dump step's answer: also the 422 refusal, with its reason and the table at fault. */
export type OpsDataAnswer<T> = OpsFencedAnswer<T> | { readonly kind: 'refused'; readonly refusal: OpsDataRefusal }

/** The answer to an export step, parsed by that step's parser. */
export type OpsExportAck = OpsExportBeginAck | OpsExportPartAck | OpsExportCompleteAck

/** The answer to an import step, parsed by that step's parser. */
export type OpsImportAck = OpsImportBeginAck | OpsImportPartAck | OpsImportLinkAck | OpsImportVerifyAck | OpsImportCompleteAck | OpsImportDiscardAck

/** The answer to a restore step, parsed by that step's parser. */
export type OpsRestoreAck = OpsRestorePrepareAck | OpsRestoreArmAck | OpsRestoreVerifyAck

/** Control's calls to an environment's object; every answer is parsed before it is returned. */
export interface OpsTransport {
	inspect(target: OpsTarget, request: OpsInspectRequest, signal: AbortSignal): Promise<OpsAnswer<OpsInspection>>
	state(target: OpsTarget, request: OpsStateRequest, signal: AbortSignal): Promise<OpsFencedAnswer<OpsStateAck>>
	migrate(target: OpsTarget, request: OpsMigrateRequest, signal: AbortSignal): Promise<OpsMigrateAnswer>
	export(target: OpsTarget, request: OpsExportRequest, signal: AbortSignal): Promise<OpsDataAnswer<OpsExportAck>>
	import(target: OpsTarget, request: OpsImportRequest, signal: AbortSignal): Promise<OpsDataAnswer<OpsImportAck>>
	restore(target: OpsTarget, request: OpsRestoreRequest, signal: AbortSignal): Promise<OpsDataAnswer<OpsRestoreAck>>
	/** Reads or empties an object a move left outside the jurisdiction (ADR-0113 §5); a release before it gives no usable answer. */
	erase(target: OpsTarget, request: OpsEraseRequest, signal: AbortSignal): Promise<OpsDataAnswer<OpsEraseAck>>
}

/**
 * The pointer an operation's own deploy writes: the application objects (a restore's), and the files bucket's location (a
 * relocation's, `null` for the bucket the environment was created with). Each absent is the one Control records.
 * `verifiesDump`: a dump is verified in an object of the version this deploy starts.
 */
export interface DeployPointer {
	readonly objects?: ApplicationObjects
	readonly filesLocation?: string | null
	/** A move's deploys (ADR-0113 §5): the jurisdiction the replaced version's objects are in, and the one this version's are. */
	readonly moved?: { readonly from: string | null; readonly to: string | null }
	readonly verifiesDump?: true
}

/** What a deploy that ran under an operation's lease reported (`ProviderTerminalOutcome`). */
export interface OperationDeployed {
	readonly replacedRunning: boolean
	readonly codeUpdateDelaySeconds?: number
}

/**
 * The deploys a restore or a files bucket relocation runs itself under its lease (ADR-0070 §9, §12): each redeploys what
 * the environment runs now, with the pointer the step names; and the rollback deploy of a failed bookmark migration
 * (ADR-0069 §3). Only a composition that can deploy hands it.
 */
export interface OperationDeploys {
	/** Whether the environment has a domain and its approved release is one the provider serves the data operations at. */
	servesDataOperations(target: OpsTarget): Promise<boolean>
	/**
	 * The framework release the run a restore's deploys redeploy pins (`redeployable`), from its stored snapshot: the clone
	 * runs that release, which a failed deploy's publication may not be. `undefined` when there is none or it records none.
	 */
	redeployedFramework(target: OpsTarget): Promise<string | undefined>
	/**
	 * Runs the pending run `runId` under `lease` with `pointer` written over the recorded one, and settles it as far as it
	 * can. Answers whether this deploy's provider confirmed that nothing runs the version it replaced (`replacedRunning`);
	 * a run settled any other way is unconfirmed. `codeUpdateDelaySeconds` is the delay the deploy reported, when it did.
	 */
	run(lease: Lease, runId: string, pointer: DeployPointer): Promise<OperationDeployed>
	/**
	 * Ends a bookmark migration's own run as the migration ended (ADR-0069 §3): its provider's success alone leaves it
	 * running. Nothing changes once it ended.
	 */
	finishRun(lease: Lease, runId: string, status: 'succeeded' | 'failed'): Promise<void>
}

export interface DataOperationDeps {
	repositories: Pick<ControlRepositories, 'dataOperations' | 'backups' | 'registry' | 'runs' | 'applicationObjects' | 'restores' | 'relocations'>
	lock: DeployLocks
	leaseClock?: LeaseClock
	ops: OpsTransport
	/**
	 * A restore's own deploys, and a bookmark migration's rollback deploy; without them neither starts, and one resumed at
	 * a deploy stays interrupted.
	 */
	deploys?: OperationDeploys
	/**
	 * The provider's files bucket primitives (ADR-0070 §12); without them a relocation is refused, and one resumed stays
	 * interrupted.
	 */
	files?: ProviderFilesRelocation
	/** Where an import's dump was uploaded, read back (ADR-0099); without it an import is refused, and one resumed stays interrupted. */
	dumpUploads?: ProviderDumpUploads
	/**
	 * The provider's exports of an object that keeps writing (ADR-0070 §2); with them a `backup` operation restricts
	 * nothing. They need `files` and `dumpUploads` too.
	 */
	databaseExports?: ProviderDatabaseExports
	/** The wait between a restore's `arm` and its `verify`, and before it inspects the clone; real time by default. */
	wait?: (ms: number, signal: AbortSignal) => Promise<void>
	/**
	 * Whether the maintenance pass driving the operation is out of time. Checked before each export and import request, and
	 * before each page or range of a relocation; once it answers true the operation stops `paused`, running at its recorded progress, for a later pass.
	 */
	passSpent?: () => boolean
	/** Milliseconds: the clock a bookmark migration's deadline is set and read by; real time by default. */
	clock?: () => number
}

/**
 * Why an operation was not started or advanced: one is still running, the recovery target cannot be recovered, the
 * operation is no longer the environment's newest running one, the record does not leave the environment open (a
 * backup ends by opening it), or the channel. A restore also needs a free name in the object list, a succeeded deploy
 * to redeploy, a composition that deploys, and a target time before now. A relocation also needs the provider's files
 * primitives and its location hint, a files bucket that exists elsewhere than the hint, and a free, valid name there; the
 * provider may give no answer about the buckets. An import that copies stored files needs the files primitives, a source
 * environment that was deployed and whose files bucket exists and is not the environment's own, and the approved keys
 * file uploaded, each of its keys one the provider can name. A restore of a recorded backup needs that backup to be the
 * environment's, succeeded and not expired, its manifest still in the files bucket and describing what Control recorded
 * of it, and its migration ledger the serving object's.
 */
export type DataOperationRefusal =
	| 'operation_running'
	| 'not_recoverable'
	| 'superseded'
	| 'not_open'
	| 'too_many_objects'
	| 'nothing_deployed'
	| 'no_deploys'
	| 'not_past'
	| 'no_relocation'
	| 'no_location_hint'
	| 'already_at_location'
	/** The installation states no jurisdiction to move into (ADR-0113 §5). */
	| 'no_jurisdiction'
	| 'already_in_jurisdiction'
	/** No exception lets the environment lie where it is, so a move that fails could not go back. */
	| 'no_way_back'
	/** The environment's release cannot reach objects in a jurisdiction. */
	| 'framework_without_jurisdiction'
	/** The object that serves now holds no migration, so the moved one could not be told from it. */
	| 'nothing_migrated'
	/** A move past its switch never settled, and the object serving now may be the empty one: only its recovery opens. */
	| 'move_unsettled'
	| 'invalid_bucket_name'
	| 'no_files_bucket'
	| 'relocation_target_exists'
	| 'files_unavailable'
	| 'no_uploads'
	| 'protected'
	| 'framework_too_old'
	| 'backup_not_found'
	| 'backup_not_succeeded'
	| 'backup_expired'
	| 'backup_not_described'
	| 'backups_unreadable'
	| typeof NO_SOURCE_FILES_CODE
	| typeof FILES_KEYS_MISMATCH_CODE
	| typeof FILES_KEYS_INVALID_CODE
	| typeof FILES_SOURCE_NOT_DEPLOYED_CODE
	| typeof FILES_SAME_BUCKET_CODE
	| ImportMismatch
	| OpsUnavailable

/**
 * `interrupted`: the object gave no answer to act on, so the record keeps running at its step and the environment stays
 * in its last acknowledged mode. `paused`: the pass ran out of time; the record keeps running at its recorded progress.
 * `lease_lost`: the operation stopped without effect at its next check.
 */
export type DriveResult = 'succeeded' | 'failed' | 'interrupted' | 'paused' | 'lease_lost'

/**
 * The codes a backup fails with only once the object acknowledged `open` again, so the environment is open: the dump
 * failed (its reason is on the backup record), or its rehearsal did.
 */
export const BACKUP_FAILED_CODE = 'backup_failed'
export const REHEARSAL_FAILED_CODE = 'rehearsal_failed'

/** The code of a backup another operation of its environment took the place of; the schedule takes it again (ADR-0070 §8). */
export const BACKUP_SUPERSEDED_CODE = 'superseded'
/** The code of a backup beside serving traffic that came to no end Control could read in `EXPORTED_BACKUP_LIMIT_S`. */
export const BACKUP_OVERDUE_CODE = 'overdue'
/** Longer than an export job's own limit and the import of a large dump: past it, a backup nothing answers for has failed. */
export const EXPORTED_BACKUP_LIMIT_S = 12 * 60 * 60
/** The code of an exported backup whose job could not be started in `EXPORT_START_LIMIT_S`: it holds the only turn. */
export const EXPORT_NOT_STARTED_CODE = 'export_not_started'
export const EXPORT_START_LIMIT_S = 15 * 60

/** A `backup` operation relies on a passed rehearsal at most this old instead of rehearsing itself. */
export const REHEARSAL_INTERVAL_S = 30 * 24 * 60 * 60

/** A dump is kept 30 days (ADR-0070 §5); an older one is expired and never offered for a restore. */
export const BACKUP_RETENTION_S = 30 * 24 * 60 * 60

/** Whether `backup` is past its retention at `now`, unix seconds. */
export function backupExpired(backup: Pick<BackupRow, 'created_at'>, now: number): boolean {
	return backup.created_at <= now - BACKUP_RETENTION_S
}

/**
 * A migration's run ended before any provider accepted it, or the provider reported that it stopped before its first
 * migration or deploy (`untouched`), so nothing was deployed and the object was opened again.
 */
export const DEPLOY_NOT_STARTED_CODE = 'deploy_not_started'

/**
 * The codes a restore fails with while its environment's serving object is open: before anything was frozen (the listing
 * deploy failed), once the original is open again (the import, the promotion or the pointer deploy failed, or traffic
 * never left the original), or once the clone serves (the rewind was refused or its schema is not the expected one,
 * and the original stays `inspect` for an operator).
 */
export const LIST_FAILED_CODE = 'list_failed'
/** The listing deploy succeeded, yet the ops channel does not reach the clone: the runner did not write the pointer. */
export const OBJECTS_NOT_DEPLOYED_CODE = 'objects_not_deployed'
export const IMPORT_FAILED_CODE = 'import_failed'
export const PROMOTE_FAILED_CODE = 'promote_failed'
export const POINT_FAILED_CODE = 'point_failed'
/** The original still answers as the object of ordinary traffic after the pointer deploy, so traffic never moved. */
export const POINTER_NOT_DEPLOYED_CODE = 'pointer_not_deployed'
export const BOOKMARK_UNAVAILABLE_CODE = 'bookmark_unavailable'
export const REWIND_FAILED_CODE = 'rewind_failed'
export const UNEXPECTED_SCHEMA_CODE = 'unexpected_schema'
/** The backup of the rewound original, or its rehearsal, failed: the clone serves and the original stays `inspect`. */
export const EXPORT_FAILED_CODE = 'export_failed'
/** The pointer deploy back to the original failed: neither object serves, for an operator to recover. */
export const REVERT_FAILED_CODE = 'revert_failed'

/**
 * The codes a files bucket relocation (ADR-0070 §12) fails with while the environment is open on the old bucket: before
 * anything was frozen (the new bucket reports another location, or the scan found an object `copy` cannot take: too large,
 * or a key the provider cannot address), or once
 * it was opened there again (the copy found one after all, a key stayed unequal after it was copied again or the new
 * bucket holds one the old does not, no provider accepted the deploy, or the deployed version still binds the old bucket,
 * as an older runner that drops the location does). `point_failed` is the restore's code.
 */
export const RELOCATION_LOCATION_MISMATCH_CODE = 'relocation_location_mismatch'
export const OBJECT_TOO_LARGE_CODE = 'object_too_large'
export const OBJECT_KEY_UNADDRESSABLE_CODE = 'object_key_unaddressable'
export const COPY_MISMATCH_CODE = 'copy_mismatch'
export const BUCKET_NOT_BOUND_CODE = 'bucket_not_bound'
/** The deployed version binds neither bucket: the environment stays closed for an operator. */
export const UNEXPECTED_BUCKET_CODE = 'unexpected_bucket'
/**
 * The storage refused a files request for good (a 4xx other than 408 and 429): before the freeze, with the environment
 * open; once frozen and before the pointer moved, after it opened on the old bucket again. Its status and storage code
 * are on the operation (`filesRefusal`).
 */
export const FILES_REFUSED_CODE = 'files_refused'
/** The same once the deployed version may bind the new bucket, or in a recovery: the environment stays closed for an operator. */
export const FILES_REFUSED_CLOSED_CODE = 'files_refused_closed'
/** The seal of the old bucket was refused for good after the pointer moved: the environment opened on the new bucket unsealed. */
export const SEAL_REFUSED_CODE = 'seal_refused'

/**
 * An import's uploaded dump, or a restored backup's manifest, is not the one approved or verified at the start, or cannot
 * load into the environment (ADR-0099): found before anything was frozen, the environment stays open; found by Control
 * at the import step or by the importer (`digest_mismatch`), it opens again.
 */
export const IMPORT_MISMATCH_CODE = 'import_mismatch'
/** The backup a restore loads expired between the start and the import step: nothing loads, and the original opens again. */
export const RESTORE_BACKUP_EXPIRED_CODE = 'backup_expired'
/**
 * The serving object holds other rows than its migrations wrote, or its release did not say what they wrote, so the
 * import would replace data: the clone is wiped and the original opens again.
 */
export const HOLDS_ROWS_CODE = 'holds_rows'
/** Who starts what the maintenance pass starts by itself: a day's backup, the recovery of an operation without progress. */
export const PASS_ACTOR = 'schedule'
/** The maintenance pass ended a restore, a migration's backup or a rewound original's that recorded no progress over `NO_PROGRESS_PASSES`. */
export const NO_PROGRESS_CODE = 'no_progress'
/** A recovery opened the environment past this operation, which nothing drives on. */
export const RECOVERED_OPEN_CODE = 'recovered_open'
/** A pass runs every five minutes, so this is about an hour in which the operation recorded nothing new. */
export const NO_PROGRESS_PASSES = 12
/** The steps of a restore that work on data while the original is frozen and before the clone serves or opens. */
const FROZEN_STEPS: ReadonlySet<DataOperationStep> = new Set(['backup', 'verify', 'import'])
/**
 * Whether the passes that begin at `operation` without progress are counted: a restore's `FROZEN_STEPS`, its backup of the
 * rewound original at `check`, and the read-only backup before a migration, whose deploy has not started.
 */
function endsWithoutProgress(operation: DataOperationRow): boolean {
	if (operation.state !== 'running') return false
	if (operation.kind === 'restore') return FROZEN_STEPS.has(operation.step) || operation.step === 'check'
	return operation.kind === 'migrate' && operation.records_bookmark === 0 && (operation.step === 'backup' || operation.step === 'verify')
}
/**
 * An import's keys file of the stored files it copies is absent, or not the digest or the number of keys a person
 * approved; found before anything was frozen, the environment stays open.
 */
export const FILES_KEYS_MISMATCH_CODE = 'files_keys_mismatch'
/**
 * That keys file is the approved one, but names a key that is no stored file's or the provider cannot name in a request,
 * or is not in ascending order.
 */
export const FILES_KEYS_INVALID_CODE = 'files_keys_invalid'
/** The source environment's files bucket does not exist: at the start a refusal, at a copy pass a failure. */
export const NO_SOURCE_FILES_CODE = 'no_source_files'
/** The source environment has no succeeded deploy on record, so nothing says its files bucket holds stored files. */
export const FILES_SOURCE_NOT_DEPLOYED_CODE = 'files_source_not_deployed'
/** The source environment's files bucket is the environment's own: copying would read and write one bucket. */
export const FILES_SAME_BUCKET_CODE = 'files_same_bucket'
/** The environment's bucket holds another object under a key the copy writes; it is left as it is, and nothing replaces it. */
export const FILES_TARGET_EXISTS_CODE = 'files_target_exists'

/** The steps of a files bucket relocation, in order. */
export const RELOCATION_STEPS = [
	'create',
	'scan',
	'restrict',
	'copy',
	'verify',
	'point',
	'confirm',
	'seal',
	'open',
] as const satisfies readonly DataOperationStep[]

/** The steps of a move into a jurisdiction, in order; `revert`, `check` and `open` take it back (ADR-0113 §5). */
export const MOVE_STEPS = [
	'create',
	'scan',
	'restrict',
	'backup',
	'copy',
	'verify',
	'point',
	'confirm',
	'import',
	'promote',
	'deploy',
	'serve',
	'seal',
] as const satisfies readonly DataOperationStep[]

/** The steps of a move whose passes without progress are counted: until the moved object may serve. */
const MOVE_COUNTED: ReadonlySet<DataOperationStep> = new Set([
	'create',
	'scan',
	'restrict',
	'backup',
	'copy',
	'verify',
	'point',
	'confirm',
	'import',
	'promote',
	'deploy',
	'revert',
])

/** The steps of a move that run once a provider may have deployed the version in the jurisdiction. */
const MOVE_SWITCHED: ReadonlySet<DataOperationStep> = new Set(['import', 'promote', 'deploy', 'serve'])

/** The steps of a move at which either version may answer: a mode published then could open an empty object. */
const MOVE_AMBIGUOUS: ReadonlySet<DataOperationStep> = new Set(['point', 'confirm', 'revert', 'check'])

/** The deployed version answered with an object that holds data where a move expects a new, empty one. */
export const OBJECT_NOT_EMPTY_CODE = 'object_not_empty'
/** An operation would open an object of an environment whose move never settled; the move's recovery does that. */
export const MOVE_UNSETTLED_CODE = 'move_unsettled'
/** The exceptions that let a move go back ended while it copied. */
export const NO_WAY_BACK_CODE = 'no_way_back'
/** A move's own clone did not serve, or its deploy failed; the environment serves from where it was. */
export const MOVE_FAILED_CODE = 'move_failed'

/** How much of a multipart object one verify `digest` compares: a range, recorded once both sides agree. */
export const VERIFY_RANGE_BYTES = 64 * 1024 * 1024

/** Whether a restore ends once its clone serves, rewinding nothing: an import, or a restore of a recorded backup. */
function rewindsNothing(row: DataOperationRow): boolean {
	return row.import_dump !== null || row.restore_backup !== null
}

/**
 * What an import's refused load records: the guard's refusal, a manifest no longer the approved one, a restored backup
 * expired since the start, or a failure.
 */
function importFailure(code: string): string {
	if (code === HOLDS_ROWS_CODE || code === IMPORT_MISMATCH_CODE || code === RESTORE_BACKUP_EXPIRED_CODE) return code
	return code === 'digest_mismatch' ? IMPORT_MISMATCH_CODE : IMPORT_FAILED_CODE
}

const REOPENED_CODES: ReadonlySet<string | null> = new Set([
	BACKUP_FAILED_CODE,
	REHEARSAL_FAILED_CODE,
	DEPLOY_NOT_STARTED_CODE,
	LIST_FAILED_CODE,
	OBJECTS_NOT_DEPLOYED_CODE,
	IMPORT_MISMATCH_CODE,
	IMPORT_FAILED_CODE,
	RESTORE_BACKUP_EXPIRED_CODE,
	HOLDS_ROWS_CODE,
	FILES_KEYS_MISMATCH_CODE,
	FILES_KEYS_INVALID_CODE,
	FILES_SOURCE_NOT_DEPLOYED_CODE,
	FILES_SAME_BUCKET_CODE,
	FILES_TARGET_EXISTS_CODE,
	NO_SOURCE_FILES_CODE,
	PROMOTE_FAILED_CODE,
	POINT_FAILED_CODE,
	POINTER_NOT_DEPLOYED_CODE,
	BOOKMARK_UNAVAILABLE_CODE,
	REWIND_FAILED_CODE,
	UNEXPECTED_SCHEMA_CODE,
	EXPORT_FAILED_CODE,
	RELOCATION_LOCATION_MISMATCH_CODE,
	OBJECT_TOO_LARGE_CODE,
	OBJECT_KEY_UNADDRESSABLE_CODE,
	COPY_MISMATCH_CODE,
	BUCKET_NOT_BOUND_CODE,
	FILES_REFUSED_CODE,
	SEAL_REFUSED_CODE,
	OBJECT_NOT_EMPTY_CODE,
	NO_WAY_BACK_CODE,
	MOVE_FAILED_CODE,
])

/** The failures after which the clone may have been published `open`, so traffic going back to the original fences it first. */
const CLONE_OPENED_CODES: ReadonlySet<string | null> = new Set([
	PROMOTE_FAILED_CODE,
	POINT_FAILED_CODE,
	POINTER_NOT_DEPLOYED_CODE,
])

/**
 * The codes a migration fails with while the object stays restricted, for an operator to recover: its run failed after
 * a provider accepted it, or the object refused the migration or failed to boot.
 */
export const DEPLOY_FAILED_CODE = 'deploy_failed'
export const MIGRATION_FAILED_CODE = 'migration_failed'

/**
 * The codes a bookmark migration (ADR-0069 §3) fails with while it restricted nothing, so the environment is open: no
 * answer of the new version came by the deadline, or the migration failed and the rollback deploy of the last succeeded
 * commit answers. One that cannot recover publishes `closed` and fails as `migration_failed`, for an operator.
 */
export const MIGRATION_UNCONFIRMED_CODE = 'migration_unconfirmed'
export const MIGRATION_REVERTED_CODE = 'migration_reverted'

/**
 * The codes an open of the environment is refused with after an in-place rewind (ADR-0070 §9): an outstanding `arm`
 * whose `verify` gave no usable answer, or a rewound object whose rollback has not settled (`rewoundMayOpen`), since the
 * failed version's boot would migrate again; a recovery rolls back and opens instead.
 */
export const REWIND_UNRESOLVED_CODE = 'rewind_unresolved'
export const REWOUND_BEFORE_ROLLBACK_CODE = 'rewound_before_rollback'

/**
 * The codes a recovery that rolls back and opens fails with, leaving the object `inspect`: the object holds the migration
 * (the `verify` of an outstanding `arm` found the sentinel, or the ledger holds a file the migration brought), or its
 * ledger could not be read before the open (an `open` recovery opens it as it is, a fix-forward deploy replaces it), or
 * its rollback deploy failed or was not accepted (another one may be tried).
 */
export const NOT_REWOUND_CODE = 'not_rewound'
export const ROLLBACK_FAILED_CODE = 'rollback_failed'

/** The steps of a recovery that rolls back and opens, in order (`recoveryStep`). */
export const ROLLBACK_RECOVERY_STEPS = ['reconcile', 'restrict', 'revert', 'check', 'open'] as const satisfies readonly DataOperationStep[]

export type RollbackRecoveryStep = (typeof ROLLBACK_RECOVERY_STEPS)[number]

/** The steps of a bookmark migration (ADR-0069 §3), in order. */
export const BOOKMARK_MIGRATION_STEPS = [
	'deploy',
	'migrate',
	'rewind',
	'revert',
	'check',
	'verify',
	'restrict',
] as const satisfies readonly DataOperationStep[]

export type BookmarkMigrationStep = (typeof BOOKMARK_MIGRATION_STEPS)[number]

function bookmarkMigrationStep(step: DataOperationStep): BookmarkMigrationStep {
	const known = BOOKMARK_MIGRATION_STEPS.find((candidate) => candidate === step)
	if (known === undefined) throw new Error(`a bookmark migration has no step ${step}`)
	return known
}

/** What a wait for a new version's answer adds to the deploy's code update delay. */
const NEW_VERSION_MARGIN_S = 60

/**
 * How long a bookmark migration waits for the new version's answer after a deploy: the code update delay the deploy
 * reported, during which the old instance of an active object keeps answering, and a margin. A deploy that reported none
 * (an older runner, or a run another invocation settled) ran at `APPLICATION_CODE_UPDATE_DELAY_S`.
 */
export const newVersionDeadlineSeconds = (reported: number | undefined): number =>
	(reported ?? APPLICATION_CODE_UPDATE_DELAY_S) + NEW_VERSION_MARGIN_S

/** The wait after a deploy that reported no code update delay. */
export const NEW_VERSION_DEADLINE_S = newVersionDeadlineSeconds(undefined)
/**
 * How long the object stays `inspect` after a rollback deploy whose provider confirmed that nothing runs the failed
 * version any more: the time Cloudflare's immediate code update takes to reach the object, with a margin.
 */
export const REPLACED_VERSION_DEADLINE_S = 30
/** The pause between `migrate` requests while the old version still answers. */
const NEW_VERSION_POLL_MS = 10_000

/**
 * How a failed migration's rollback deploy ended (`revertDeploy`), and the code update delay it reported when this
 * invocation deployed it.
 */
type RevertDeploy = {
	readonly status: 'succeeded' | 'replaced' | 'failed' | 'not_started' | 'unsettled'
	readonly codeUpdateDelaySeconds?: number
}

export type DataOperationOutcome =
	| { readonly kind: 'busy' }
	| { readonly kind: 'refused'; readonly reason: DataOperationRefusal }
	| { readonly kind: 'driven'; readonly result: DriveResult; readonly operation: DataOperationRow }
	/** Recorded and left to the maintenance pass, which drives it under the lease (a restore). */
	| { readonly kind: 'started'; readonly operation: DataOperationRow }

/** The pointer of an environment no restore moved: ordinary traffic reaches `application`, ops requests it and `rehearsal`. */
export const DEFAULT_APPLICATION_OBJECTS: ApplicationObjects = {
	object: DEFAULT_APPLICATION_OBJECT,
	objects: [DEFAULT_APPLICATION_OBJECT, OPS_REHEARSAL_OBJECT],
}

/**
 * The pointer Control records for the environment (ADR-0070 §9): the object every ordinary-traffic ops request names,
 * which every deploy writes as `FABRIKA_APPLICATION_OBJECT(S)`. The defaults until a restore moves it.
 */
export async function recordedObjects(
	deps: { repositories: Pick<ControlRepositories, 'applicationObjects'> },
	target: OpsTarget,
): Promise<ApplicationObjects> {
	const row = await deps.repositories.applicationObjects.get(target.appId, target.env)
	if (row === null) return DEFAULT_APPLICATION_OBJECTS
	const parsed = parseApplicationObjects(row.serving, row.listed)
	if (parsed === null) throw new Error("an environment's recorded application objects do not parse")
	return parsed
}

/**
 * The location of the environment's files bucket Control records (ADR-0070 §12), which every deploy binds; `null` until a
 * relocation moved it: the bucket the environment was created with.
 */
export async function recordedFilesLocation(
	deps: { repositories: Pick<ControlRepositories, 'applicationObjects'> },
	target: OpsTarget,
): Promise<string | null> {
	return (await deps.repositories.applicationObjects.get(target.appId, target.env))?.files_location ?? null
}

/** The jurisdiction Control records the environment's objects in (ADR-0113); `null` while none is recorded. */
export async function recordedObjectJurisdiction(
	deps: { repositories: Pick<ControlRepositories, 'applicationObjects'> },
	target: OpsTarget,
): Promise<string | null> {
	return (await deps.repositories.applicationObjects.get(target.appId, target.env))?.jurisdiction ?? null
}

/** How often one step repeats a request whose answer was lost, under the same generation. */
const ATTEMPTS = 3
/** One request's bound: a transition drains for 25 s plus a job's 60 s abort grace before it answers. */
const OPS_REQUEST_TIMEOUT_MS = 120_000

/**
 * An operation an approved request executes (ADR-0083 §8): it is recorded under the request's operation id, which the
 * request's `follow` reads it back by, and runs under the environment's lease the execution already holds.
 */
export interface HeldOperation {
	readonly id: string
	readonly lease: Lease
}

export interface StartMaintenanceInput {
	readonly appId: string
	readonly env: string
	readonly mode: OpsMode
	/** An opaque principal id (`runActor`). */
	readonly actor: string
	readonly held?: HeldOperation
}

/** Put the environment's object into `mode` under a fresh generation, and drive the transition to its acknowledgement. */
export async function startMaintenance(deps: DataOperationDeps, input: StartMaintenanceInput): Promise<DataOperationOutcome> {
	return await underLease(deps, input, async (driver) => {
		const refusal = await refuseStart(deps, driver, input)
		if (refusal !== null) return refusal
		if (admitsRequests(input.mode) && (await strandedMove(deps, input)) !== null) return { kind: 'refused', reason: 'move_unsettled' }
		const generation = await deps.repositories.dataOperations.allocateGeneration(input.appId, input.env)
		const created = await driver.create({
			id: input.held?.id ?? uuidv7(),
			appId: input.appId,
			env: input.env,
			kind: 'maintenance',
			step: input.mode === 'open' ? 'open' : 'restrict',
			targetMode: input.mode,
			generation,
			actor: input.actor,
		})
		return await driver.run(created.id, false)
	})
}

export interface StartBackupInput {
	readonly appId: string
	readonly env: string
	/** An opaque principal id (`runActor`), or the schedule's. */
	readonly actor: string
	readonly held?: HeldOperation
}

/**
 * Record a consistent backup of the environment's object and its rehearsal (ADR-0070 §7, §8). With the provider's
 * exports the object stays open and keeps writing. Without them the backup stops its writes: `read-only` at a fresh
 * generation, the dump at that generation, `open` at a new one. The import into `rehearsal` follows either way. The
 * maintenance pass owns the operation, so no request's lifetime bounds it, and nothing happens before that pass drives
 * it. It leaves the object open, so it starts only on an environment its record leaves open.
 */
export async function startBackup(deps: DataOperationDeps, input: StartBackupInput): Promise<DataOperationOutcome> {
	return await underLease(deps, input, async (driver) => {
		const latest = await latestOperation(deps, input)
		if (latest?.state === 'running') return { kind: 'refused', reason: 'operation_running' }
		if ((await recordedMaintenance(deps, input)) !== 'open') return { kind: 'refused', reason: 'not_open' }
		const probe = await driver.inspect()
		if (probe.kind !== 'ok') return { kind: 'refused', reason: probe.reason }
		const generation = await deps.repositories.dataOperations.allocateGeneration(input.appId, input.env)
		const created = await driver.create({
			id: input.held?.id ?? uuidv7(),
			appId: input.appId,
			env: input.env,
			kind: 'backup',
			...(deps.databaseExports === undefined ? { step: 'restrict', targetMode: 'read-only' } : { step: 'backup', targetMode: 'open' }),
			generation,
			actor: input.actor,
		})
		await driver.backupOf(created)
		return { kind: 'started', operation: created }
	})
}

export interface StartMigrationInput {
	readonly appId: string
	readonly env: string
	/** An opaque principal id: the run's actor. */
	readonly actor: string
	/** The run whose deploy brings the migration: it is the operation's own deploy. */
	readonly runId: string
	/**
	 * Deploys that run under the operation's lease, and settles it as far as it can; the run's row then says how it ended.
	 * Answers the code update delay the deploy reported, when it did.
	 */
	readonly deploy: () => Promise<{ readonly codeUpdateDelaySeconds?: number }>
	/** The candidate records the migration bookmark: the operation restricts nothing and takes no backup (ADR-0069 §3). */
	readonly recordsBookmark: boolean
	/** The candidate brings a migration with a `dataLoss` statement: a committed one gets no rollback deploy. */
	readonly dataLoss: boolean
}

/**
 * The migrating deploy (ADR-0069 §3, ADR-0070 §8), under the lease the run already holds, which stays the run's. A
 * candidate that records the migration bookmark restricts nothing and takes no backup: the run's deploy, then `migrate`
 * at the published generation until the new version answers, and on its failure the rollback deploy of the last
 * succeeded commit. An older candidate gets the read-only phase: `read-only` at a fresh generation, the backup at that
 * generation and its rehearsal, the run's deploy, the `migrate` request at the published generation, then `open` at a
 * new one; a failed backup or rehearsal opens the object again before anything is deployed.
 */
export async function startMigration(deps: DataOperationDeps, lease: Lease, input: StartMigrationInput): Promise<DataOperationOutcome> {
	// The rollback deploy is the operation's own recovery: without one, a failed migration could not recover.
	if (input.recordsBookmark && deps.deploys === undefined) return { kind: 'refused', reason: 'no_deploys' }
	const driver = new OperationDriver(deps, lease, input, input.deploy)
	const latest = await yielded(deps, driver, input)
	if (latest?.state === 'running') return { kind: 'refused', reason: 'operation_running' }
	if ((await recordedMaintenance(deps, input)) !== 'open') return { kind: 'refused', reason: 'not_open' }
	lease.assertHeld()
	const generation = await deps.repositories.dataOperations.allocateGeneration(input.appId, input.env)
	const created = await driver.create({
		id: uuidv7(),
		appId: input.appId,
		env: input.env,
		kind: 'migrate',
		runId: input.runId,
		recordsBookmark: input.recordsBookmark,
		dataLoss: input.dataLoss,
		step: input.recordsBookmark ? 'deploy' : 'restrict',
		targetMode: input.recordsBookmark ? 'open' : 'read-only',
		generation,
		actor: input.actor,
	})
	if (!input.recordsBookmark) await driver.backupOf(created)
	return await driver.run(created.id, false)
}

interface StartRestoreFields {
	readonly appId: string
	readonly env: string
	/** An opaque principal id (`runActor`). */
	readonly actor: string
	/** The current time in milliseconds; the target time must lie before it, and the backup must not be expired at it. */
	readonly now?: number
	readonly held?: HeldOperation
}

/**
 * What the clone loads: the data as of `at`, ISO 8601 in UTC with milliseconds, which the frozen original is rewound to
 * once the clone serves; or `backup`, one of the environment's recorded backups, loaded instead of the freeze backup.
 */
export type StartRestoreInput = StartRestoreFields & ({ readonly at: string } | { readonly backup: string })

/**
 * Record a side restore of the environment's data as of `at` (ADR-0070 §9): list a clone with a deploy, freeze and back
 * up the serving object, import the backup into the clone, move ordinary traffic to it with a deploy, and only then
 * rewind the frozen original to `at`, which stays `inspect`. Named by `backup` instead, the clone loads that recorded
 * backup of the environment, not the freeze backup, and the restore ends once the clone serves: the original keeps the
 * data as frozen, `inspect`, and nothing is rewound. It starts only on an open environment whose release serves the ops
 * channel, with a free name in its object list and a succeeded deploy to redeploy; a backup must be the environment's,
 * succeeded and not expired, with a manifest that still describes it and the serving object's migration ledger. Nothing
 * is driven here: the maintenance pass owns the operation (`runBackupSchedule`), so no request's lifetime bounds it.
 */
export async function startRestore(deps: DataOperationDeps, input: StartRestoreInput): Promise<DataOperationOutcome> {
	const deploys = deps.deploys
	if (deploys === undefined) return { kind: 'refused', reason: 'no_deploys' }
	const now = input.now ?? Date.now()
	if ('at' in input && !(Date.parse(input.at) < now)) return { kind: 'refused', reason: 'not_past' }
	return await underLease(deps, input, async (driver) => {
		const chosen = 'backup' in input ? await driver.restorableBackup(input.backup, now) : null
		if (typeof chosen === 'string') return { kind: 'refused', reason: chosen }
		const latest = await yielded(deps, driver, input)
		if (latest?.state === 'running') return { kind: 'refused', reason: 'operation_running' }
		if ((await recordedMaintenance(deps, input)) !== 'open') return { kind: 'refused', reason: 'not_open' }
		if ((await redeployable(deps, input)) === null) return { kind: 'refused', reason: 'nothing_deployed' }
		if (!(await deploys.servesDataOperations(input))) return { kind: 'refused', reason: 'not_served' }
		// The clone's importer holds every step to the verified manifest's digest only from this release on.
		if (chosen !== null && !importsDumps(await deploys.redeployedFramework(input))) return { kind: 'refused', reason: 'framework_too_old' }
		const objects = await recordedObjects(deps, input)
		if (objects.objects.length >= MAX_APPLICATION_OBJECTS) return { kind: 'refused', reason: 'too_many_objects' }
		const probe = await driver.inspect()
		if (probe.kind !== 'ok') return { kind: 'refused', reason: probe.reason }
		let verified: { readonly id: string; readonly digest: string } | null = null
		if (chosen !== null) {
			const described = await driver.describedBackup(chosen)
			if (described.kind === 'interrupted') return { kind: 'refused', reason: 'files_unavailable' }
			if (described.manifest === null) return { kind: 'refused', reason: 'backup_not_described' }
			// The clone runs the deployed version, whose importer applies its migrations up to the manifest's ledger and no further.
			if (!sameLedger(described.manifest.migrations, probe.value.view.migrations)) return { kind: 'refused', reason: 'ledger_mismatch' }
			verified = { id: chosen.id, digest: opsImportDigest(described.manifest) }
		}
		const generation = await deps.repositories.dataOperations.allocateGeneration(input.appId, input.env)
		const id = input.held?.id ?? uuidv7()
		const created = await driver.create({
			id,
			appId: input.appId,
			env: input.env,
			kind: 'restore',
			step: 'list',
			targetMode: 'open',
			generation,
			actor: input.actor,
			// A backup's `at` is only `prepare`'s target, which proves the pointer moved; such a restore never arms a rewind.
			restore: { at: 'at' in input ? input.at : new Date(now).toISOString(), original: objects.object, clone: restoreClone(id) },
			...(verified === null ? {} : { backup: verified }),
		})
		return { kind: 'started', operation: created }
	})
}

export interface StartImportInput {
	readonly appId: string
	readonly env: string
	/** The dump id Control assigned at the upload (a UUIDv7), and the digest of its manifest a person approved. */
	readonly dump: string
	readonly digest: string
	/** The stored files the dump's rows name, copied from another environment of the application before anything freezes. */
	readonly filesFrom?: OperationFilesFrom
	/** An opaque principal id (`runActor`). */
	readonly actor: string
	/** Whether the environment is protected now; read again under the lease, since an import never reaches one. */
	readonly isProtected: () => Promise<boolean>
	readonly held?: HeldOperation
}

/**
 * Record an import of an uploaded dump (ADR-0099) as a side restore whose clone loads that dump instead of the
 * original's backup: list the clone, freeze and back up the serving object, load the dump into the clone, which
 * `begin` refuses past the parts when the serving object held other rows than its migrations wrote, move ordinary
 * traffic to it, and end once it serves. The original stays `inspect`, holding what it held. It starts only on an open,
 * unprotected environment whose release serves the data operations, whose uploaded manifest carries the approved digest
 * and the serving object's ledger. The maintenance pass drives it, as a restore's, and verifies the manifest again once
 * the upload window closed. With `filesFrom` it first copies the stored files the keys file names from that environment's
 * bucket, which must exist, and the keys file must be the approved one.
 */
export async function startImport(deps: DataOperationDeps, input: StartImportInput): Promise<DataOperationOutcome> {
	const deploys = deps.deploys
	if (deploys === undefined) return { kind: 'refused', reason: 'no_deploys' }
	const files = deps.files
	const uploads = deps.dumpUploads
	// Copying stored files takes the provider's files primitives, as moving a bucket does.
	if (input.filesFrom !== undefined && files === undefined) return { kind: 'refused', reason: 'no_relocation' }
	if (files === undefined || uploads === undefined) return { kind: 'refused', reason: 'no_uploads' }
	return await underLease(deps, input, async (driver) => {
		if (await input.isProtected()) return { kind: 'refused', reason: 'protected' }
		const latest = await yielded(deps, driver, input)
		if (latest?.state === 'running') return { kind: 'refused', reason: 'operation_running' }
		if ((await recordedMaintenance(deps, input)) !== 'open') return { kind: 'refused', reason: 'not_open' }
		if ((await redeployable(deps, input)) === null) return { kind: 'refused', reason: 'nothing_deployed' }
		if (!(await deploys.servesDataOperations(input))) return { kind: 'refused', reason: 'not_served' }
		if (!importsDumps(await deploys.redeployedFramework(input))) return { kind: 'refused', reason: 'framework_too_old' }
		const objects = await recordedObjects(deps, input)
		if (objects.objects.length >= MAX_APPLICATION_OBJECTS) return { kind: 'refused', reason: 'too_many_objects' }
		const probe = await driver.inspect()
		if (probe.kind !== 'ok') return { kind: 'refused', reason: probe.reason }
		const verdict = await driver.verifyImport(input, probe.value.view.migrations)
		if (verdict.kind === 'interrupted') return { kind: 'refused', reason: 'files_unavailable' }
		if (verdict.kind === 'mismatch') return { kind: 'refused', reason: verdict.reason }
		if (input.filesFrom !== undefined) {
			const refused = await driver.filesFromRefusal(input.dump, input.filesFrom)
			if (refused !== null) return { kind: 'refused', reason: refused }
		}
		const generation = await deps.repositories.dataOperations.allocateGeneration(input.appId, input.env)
		const id = input.held?.id ?? uuidv7()
		const created = await driver.create({
			id,
			appId: input.appId,
			env: input.env,
			kind: 'restore',
			step: 'list',
			targetMode: 'open',
			generation,
			actor: input.actor,
			// `at` is only `prepare`'s target, which proves the pointer moved; an import never arms a rewind.
			restore: { at: new Date().toISOString(), original: objects.object, clone: restoreClone(id) },
			import: { dump: input.dump, digest: input.digest, ...(input.filesFrom === undefined ? {} : { filesFrom: input.filesFrom }) },
		})
		return { kind: 'started', operation: created }
	})
}

export interface StartRelocationInput {
	readonly appId: string
	readonly env: string
	/** An opaque principal id (`runActor`). */
	readonly actor: string
	readonly held?: HeldOperation
}

/**
 * Record the move of the environment's files bucket to the installation's location hint (ADR-0070 §12): create the new
 * bucket there, scan the old one, freeze the environment, copy and verify every object, deploy what runs now bound to the
 * new bucket, confirm the binding, seal the old bucket and open again. The old bucket is kept for a person to delete. It
 * starts only on an open environment whose release serves the data operations, with a succeeded deploy to redeploy, a
 * hint the bucket does not sit at already, and no bucket of the new name. Nothing is driven here: the maintenance pass
 * owns the operation, as a restore's.
 */
export async function startRelocation(deps: DataOperationDeps, input: StartRelocationInput): Promise<DataOperationOutcome> {
	const files = deps.files
	if (files === undefined) return { kind: 'refused', reason: 'no_relocation' }
	const deploys = deps.deploys
	if (deploys === undefined) return { kind: 'refused', reason: 'no_deploys' }
	const hint = files.locationHint
	if (hint === null) return { kind: 'refused', reason: 'no_location_hint' }
	return await underLease(deps, input, async (driver) => {
		const latest = await yielded(deps, driver, input)
		if (latest?.state === 'running') return { kind: 'refused', reason: 'operation_running' }
		if ((await recordedMaintenance(deps, input)) !== 'open') return { kind: 'refused', reason: 'not_open' }
		if ((await redeployable(deps, input)) === null) return { kind: 'refused', reason: 'nothing_deployed' }
		if (!(await deploys.servesDataOperations(input))) return { kind: 'refused', reason: 'not_served' }
		const current = await recordedFilesLocation(deps, input)
		if (current === hint) return { kind: 'refused', reason: 'already_at_location' }
		const source = files.bucketName(input, current)
		const target = files.bucketName(input, hint)
		if (source === null || target === null) return { kind: 'refused', reason: 'invalid_bucket_name' }
		const located = await driver.files((signal) => Promise.all([files.location(source, signal), files.location(target, signal)]))
		if (located.kind !== 'ok') return { kind: 'refused', reason: 'files_unavailable' }
		const [sourceAt, targetAt] = located.value
		if (sourceAt === null) return { kind: 'refused', reason: 'no_files_bucket' }
		if (sourceAt === hint) return { kind: 'refused', reason: 'already_at_location' }
		if (targetAt !== null) return { kind: 'refused', reason: 'relocation_target_exists' }
		const probe = await driver.inspect()
		if (probe.kind !== 'ok') return { kind: 'refused', reason: probe.reason }
		const generation = await deps.repositories.dataOperations.allocateGeneration(input.appId, input.env)
		const created = await driver.create({
			id: input.held?.id ?? uuidv7(),
			appId: input.appId,
			env: input.env,
			kind: 'relocate',
			step: 'create',
			targetMode: 'open',
			generation,
			actor: input.actor,
			relocation: { sourceBucket: source, sourceLocation: current, targetBucket: target, targetLocation: hint },
		})
		return { kind: 'started', operation: created }
	})
}

export interface StartMoveInput {
	readonly appId: string
	readonly env: string
	/** An opaque principal id (`runActor`). */
	readonly actor: string
	readonly held?: HeldOperation
}

/**
 * Record a move of an environment's object and files bucket into the installation's data jurisdiction (ADR-0113 §5): the
 * files are copied into a new bucket there, and the object's backup is loaded into a new object there, which then serves.
 * It starts only on an open environment that lies outside, on a release that reaches objects in a jurisdiction, and while
 * an exception lets it lie where it is, since a move that fails deploys it back there. The maintenance pass drives it.
 */
export async function startMove(deps: DataOperationDeps, input: StartMoveInput): Promise<DataOperationOutcome> {
	const files = deps.files
	if (files === undefined) return { kind: 'refused', reason: 'no_relocation' }
	const deploys = deps.deploys
	if (deploys === undefined) return { kind: 'refused', reason: 'no_deploys' }
	const jurisdiction = files.jurisdiction ?? null
	if (jurisdiction === null || files.moveRefusal === undefined) return { kind: 'refused', reason: 'no_jurisdiction' }
	return await underLease(deps, input, async (driver) => {
		const latest = await yielded(deps, driver, input)
		if (latest?.state === 'running') return { kind: 'refused', reason: 'operation_running' }
		if ((await recordedMaintenance(deps, input)) !== 'open') return { kind: 'refused', reason: 'not_open' }
		if ((await recordedObjectJurisdiction(deps, input)) !== null) return { kind: 'refused', reason: 'already_in_jurisdiction' }
		if ((await redeployable(deps, input)) === null) return { kind: 'refused', reason: 'nothing_deployed' }
		if (!(await deploys.servesDataOperations(input))) return { kind: 'refused', reason: 'not_served' }
		const current = await recordedFilesLocation(deps, input)
		const source = files.bucketName(input, current)
		const target = files.bucketName(input, jurisdiction)
		if (source === null || target === null) return { kind: 'refused', reason: 'invalid_bucket_name' }
		const refusal = files.moveRefusal?.({ target: input, framework: await deploys.redeployedFramework(input), source }) ?? null
		if (refusal !== null) return { kind: 'refused', reason: refusal }
		const located = await driver.files((signal) => Promise.all([files.location(source, signal), files.location(target, signal)]))
		if (located.kind !== 'ok') return { kind: 'refused', reason: 'files_unavailable' }
		const [sourceAt, targetAt] = located.value
		if (sourceAt === null) return { kind: 'refused', reason: 'no_files_bucket' }
		if (targetAt !== null) return { kind: 'refused', reason: 'relocation_target_exists' }
		const probe = await driver.inspect()
		if (probe.kind !== 'ok') return { kind: 'refused', reason: probe.reason }
		// `confirm` tells the two objects of the serving name apart by this.
		if (probe.value.view.migrations.length === 0) return { kind: 'refused', reason: 'nothing_migrated' }
		const objects = await recordedObjects(deps, input)
		const generation = await deps.repositories.dataOperations.allocateGeneration(input.appId, input.env)
		const id = input.held?.id ?? uuidv7()
		const created = await driver.create({
			id,
			appId: input.appId,
			env: input.env,
			kind: 'relocate',
			step: 'create',
			targetMode: 'open',
			generation,
			actor: input.actor,
			relocation: { sourceBucket: source, sourceLocation: current, targetBucket: target, targetLocation: jurisdiction },
			move: { at: new Date(deps.clock?.() ?? Date.now()).toISOString(), original: objects.object, clone: restoreClone(id), listed: objects.objects },
		})
		return { kind: 'started', operation: created }
	})
}

/** The clone a restore imports into: a name `parseApplicationObjectName` accepts, unique to the operation. */
export function restoreClone(operationId: string): string {
	return `${DEFAULT_APPLICATION_OBJECT}-${operationId.toLowerCase()}`
}

/**
 * What a restore's deploys and a failed migration's rollback deploy redeploy: the environment's newest succeeded run that
 * deployed a commit, never a dry run; `null` while there is none. The rollback leaves out the migration's own run.
 */
async function redeployable(
	deps: { repositories: Pick<ControlRepositories, 'runs'> },
	target: OpsTarget,
	except?: string,
): Promise<{ readonly ref: string; readonly commitSha: string } | null> {
	const run = await deps.repositories.runs.getLatestDeployedRun({ ...target, ...(except === undefined ? {} : { except }) })
	return run === null || run.commit_sha === null ? null : { ref: run.ref, commitSha: run.commit_sha }
}

/** The bundle `@fabrika/app`'s object applies the application's own migrations under (`cloudflare/application.ts`). */
const APPLICATION_BUNDLE = 'app'

/** The candidate's application migrations the object has not applied, or why the object could not say. */
export type PendingMigrations =
	| { readonly kind: 'known'; readonly pending: readonly string[] }
	| { readonly kind: 'unknown'; readonly reason: OpsUnavailable }

/**
 * Which of the candidate's migration files the environment's object has not applied: the ones its build bundles (each
 * `.sql` file directly in `db/migrations`) against the object's own ledger. The ledger, not the published snapshot,
 * because a published file has not run when its version never booted or a restore rewound the database. A candidate
 * without a migration asks nothing; without a transport the answer is unknown.
 */
export async function pendingMigrations(
	ops: OpsTransport | undefined,
	target: OpsTarget,
	object: string,
	candidate: readonly { readonly name: string }[],
	signal: AbortSignal,
): Promise<PendingMigrations> {
	const bundled = candidate.map(({ name }) => name).filter(isBundledMigration)
	if (bundled.length === 0) return { kind: 'known', pending: [] }
	// An installation without a vault holds no ops key, so it reaches no object.
	if (ops === undefined) return { kind: 'unknown', reason: 'no_channel' }
	for (let attempt = 0;; attempt++) {
		const answer = await ops.inspect(target, { object, content: false }, signal)
		if (answer.kind === 'ok') {
			const applied = new Set(answer.value.view.migrations.filter((row) => row.bundle === APPLICATION_BUNDLE).map((row) => row.name))
			return { kind: 'known', pending: bundled.filter((name) => !applied.has(name)) }
		}
		if (answer.reason !== 'unreachable' || attempt + 1 >= ATTEMPTS) return { kind: 'unknown', reason: answer.reason }
	}
}

export interface StartRecoveryInput {
	readonly appId: string
	readonly env: string
	/** The stuck operation, of the same environment. */
	readonly operationId: string
	readonly resolution: DataOperationResolution
	readonly actor: string
	readonly held?: HeldOperation
}

/**
 * Recover an environment whose operation is stuck: under a fresh lease, read the object's published state, fence it at a
 * fresh generation, then resume the interrupted operation from its recorded step, open the object, or roll back and
 * open. Only a running operation resumes; a failed one can be opened past. Either acts only on the operation
 * `recoveryTarget` names under this lease, the one the console offers. A backup that runs while the environment serves is
 * not stuck, and a recovery would close the object. A roll back and open recovers the bookmark migration under the chain
 * of recoveries that stopped on it, the environment's newest, once `rollbackOf` allows it.
 * A recovery that resumes a restore or a relocation is only recorded here, and the maintenance pass drives it; every
 * other one is driven in this call, and the pass carries on one this call left running.
 */
export async function startRecovery(deps: DataOperationDeps, input: StartRecoveryInput): Promise<DataOperationOutcome> {
	return await underLease(deps, input, async (driver) => await recover(deps, driver, input))
}

async function recover(deps: DataOperationDeps, driver: OperationDriver, input: StartRecoveryInput): Promise<DataOperationOutcome> {
	const stuck = await driver.read(input.operationId)
	if (stuck === null || stuck.app_id !== input.appId || stuck.env !== input.env) return { kind: 'refused', reason: 'not_recoverable' }
	const interrupted = input.resolution === 'rollback'
		? await driver.recovered(stuck.id)
		: await driver.stuckOn(stuck, input.resolution)
	if (interrupted === null) return { kind: 'refused', reason: 'not_recoverable' }
	const recoverable = input.resolution === 'rollback'
		? rollbackOf(interrupted) !== 'ineligible'
			&& (await deps.repositories.dataOperations.latestBookmarkMigration(input.appId, input.env))?.id === interrupted.id
		: (interrupted.state === 'running' && !servesMeanwhile(interrupted)) || (interrupted.state === 'failed' && input.resolution === 'open')
	if (!recoverable) return { kind: 'refused', reason: 'not_recoverable' }
	// Nor is a recovery of such a backup resumed again: the first one goes on by itself.
	if (input.resolution === 'resume' && servesMeanwhile(await driver.recovered(interrupted.id))) return { kind: 'refused', reason: 'not_recoverable' }
	const newest = await latestOperation(deps, input)
	const latest = newest?.id === interrupted.id ? newest : await yielded(deps, driver, input)
	if (latest !== null && latest.id !== interrupted.id && latest.state === 'running') return { kind: 'refused', reason: 'operation_running' }
	const generation = await deps.repositories.dataOperations.allocateGeneration(input.appId, input.env)
	const created = await driver.create({
		id: input.held?.id ?? uuidv7(),
		appId: input.appId,
		env: input.env,
		kind: 'recovery',
		step: 'reconcile',
		// A rollback keeps the object `inspect` until the failed version's instance is gone, whose boot would migrate again.
		targetMode: input.resolution === 'rollback' ? 'inspect' : 'closed',
		generation,
		actor: input.actor,
		recovers: { operationId: interrupted.id, resolution: input.resolution },
	})
	// Resuming a restore or a relocation runs its deploys, each up to the runner's deadline, and the rest of it: the
	// maintenance pass owns that, as it owns the operation itself (`startRestore`), so no request's lifetime bounds it.
	if (input.resolution === 'resume' && PASS_OWNED.has((await driver.recovered(created.id)).kind)) return { kind: 'started', operation: created }
	return await driver.run(created.id, false)
}

/** The kinds only the maintenance pass drives, since their steps deploy (`runBackupSchedule`). */
const PASS_OWNED: ReadonlySet<DataOperationKind> = new Set(['restore', 'relocate'])

/**
 * Continue a running operation after its holder died (a Control restart): take the lease, fence the object at a
 * generation above every reserved one in the mode the record requires, then carry on from the recorded step. Only the
 * environment's newest operation, still running, advances here; an older one resumes only through its recovery. A
 * restore or a migration's backup without progress is opened past instead, as `fabrika env recover … open` would; the
 * backup of a rewound original fails instead, since the clone already serves.
 */
export async function advanceDataOperation(deps: DataOperationDeps, operationId: string): Promise<DataOperationOutcome | null> {
	const row = await deps.repositories.dataOperations.get(operationId)
	if (row === null) return null
	const target = { appId: row.app_id, env: row.env }
	return await underLease(deps, target, async (driver) => {
		const current = await driver.read(row.id)
		const latest = await latestOperation(deps, target)
		if (current?.state !== 'running' || latest?.id !== row.id) return { kind: 'refused', reason: 'superseded' }
		const stalled = await driver.stalled(current)
		if (stalled?.step === 'check') return await driver.failRewoundBackup(current, stalled)
		if (stalled !== null) {
			return await recover(deps, driver, { ...target, operationId: current.id, resolution: 'open', actor: PASS_ACTOR })
		}
		return await driver.run(row.id, true)
	})
}

/**
 * The mode Control's record leaves the environment in: `open` with no operation and during a backup that restricts
 * nothing, the newest operation's target once it succeeded, and `unsettled` while any other runs or after it failed, when
 * the object may hold any mode it was sent. A backup that failed only after the object acknowledged `open` left it open,
 * and so did a bookmark migration that failed before it restricted anything. An operation the object's release did not
 * serve changed nothing, so the one before it decides.
 */
export async function recordedMaintenance(
	deps: { repositories: Pick<ControlRepositories, 'dataOperations'> },
	target: OpsTarget,
): Promise<OpsMode | 'unsettled'> {
	const deciding = await decidingOperation(deps, target)
	if (deciding === null || servesMeanwhile(deciding)) return 'open'
	if (deciding.state === 'succeeded') return deciding.target_mode
	if (deciding.state === 'failed' && failedOpen(deciding)) return 'open'
	return 'unsettled'
}

/**
 * Whether `operation` is a backup running while its environment serves: an exported one, or any once its object is open
 * again and only the rehearsal is left. Nothing waits for one, and another operation takes its place (`yielded`).
 */
export function servesMeanwhile(operation: DataOperationRow): boolean {
	return operation.kind === 'backup' && operation.state === 'running' && operation.target_mode === 'open'
		&& (operation.step === 'backup' || operation.step === 'verify')
}

/**
 * The environment's newest operation, once a backup that runs while the environment serves made way for the one about to
 * start: a day's backup can be taken an hour later, and a deploy or a person must not wait for it.
 */
async function yielded(deps: DataOperationDeps, driver: OperationDriver, target: OpsTarget): Promise<DataOperationRow | null> {
	const latest = await latestOperation(deps, target)
	if (latest === null || !servesMeanwhile(latest)) return latest
	await driver.yieldBackup(latest)
	return await latestOperation(deps, target)
}

/**
 * The backup that decides the environment's recorded mode while it still runs, or `null`. The maintenance pass drives a
 * backup to its end without a person, a failed one reopening the object; a running restore, recovery or migration may
 * wait for a person's recovery instead, so nothing waits for one of those.
 */
export async function runningBackup(
	deps: { repositories: Pick<ControlRepositories, 'dataOperations'> },
	target: OpsTarget,
): Promise<DataOperationRow | null> {
	const deciding = await decidingOperation(deps, target)
	return deciding?.state === 'running' && deciding.kind === 'backup' && !servesMeanwhile(deciding) ? deciding : null
}

/** The newest operation that changed something, `null` when there is none. */
async function decidingOperation(
	deps: { repositories: Pick<ControlRepositories, 'dataOperations'> },
	target: OpsTarget,
): Promise<DataOperationRow | null> {
	let before: string | undefined
	for (;;) {
		const page = await deps.repositories.dataOperations.listForEnvironment(target.appId, target.env, {
			...(before === undefined ? {} : { before }),
			limit: RECORDED_PAGE,
		})
		const deciding = page.find((operation) => !(operation.state === 'failed' && operation.error_code === NOT_SERVED_CODE))
		if (deciding !== undefined) return deciding
		const last = page.at(-1)
		if (last === undefined || page.length < RECORDED_PAGE) return null
		before = last.id
	}
}

/**
 * Whether a failed operation left the object open. A bookmark migration publishes `open`, except while it rewinds in place
 * (`inspect`) and once it closes, so one that failed in `open` left it open, and only that one; every other kind by its code.
 */
function failedOpen(operation: DataOperationRow): boolean {
	if (operation.kind === 'migrate' && operation.records_bookmark === 1) return operation.target_mode === 'open'
	return REOPENED_CODES.has(operation.error_code)
}

/** How many operations `decidingOperation` reads at once while it looks past the ones that changed nothing. */
const RECORDED_PAGE = 20

export async function listDataOperations(
	deps: { repositories: Pick<ControlRepositories, 'dataOperations'> },
	target: OpsTarget,
	page: { before?: string; limit: number },
): Promise<DataOperationDto[]> {
	return (await deps.repositories.dataOperations.listForEnvironment(target.appId, target.env, page)).map(toDataOperationDto)
}

/** The record as `data.read` shows it: identifiers, states, codes and timestamps only. */
export function toDataOperationDto(row: DataOperationRow): DataOperationDto {
	return {
		id: row.id,
		appId: row.app_id,
		env: row.env,
		kind: row.import_dump === null ? row.kind : 'import',
		step: row.step,
		targetMode: row.target_mode,
		generation: row.generation,
		state: row.state,
		errorCode: row.error_code,
		actor: row.actor,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		finishedAt: row.finished_at,
		recoversOperationId: row.recovers_operation_id,
		resolution: recoveryResolution(row),
		runId: row.run_id,
		recordsBookmark: row.records_bookmark === 1,
		migrationFailure: row.migration_failure,
		revertRunId: row.revert_run_id,
		candidateRecovered: row.candidate_recovered === 1,
		rewound: row.rewind_outcome === 'rewound',
		rewindRefusal: row.rewind_refusal,
		filesRefusal: row.files_refusal_status === null ? null : { status: row.files_refusal_status, code: row.files_refusal_code },
		rollbackAndOpen: rollbackOf(row) !== 'ineligible',
		importDump: row.import_dump === null || row.import_digest === null ? null : { dump: row.import_dump, digest: row.import_digest },
		importRefusal: row.import_refusal === null ? null : { code: row.import_refusal, table: row.import_refusal_table },
		filesFrom: row.files_from_env === null || row.files_from_digest === null || row.files_from_count === null ? null : {
			env: row.files_from_env,
			digest: row.files_from_digest,
			count: row.files_from_count,
			copied: row.files_copied,
			missing: row.files_missing,
		},
		restoreBackup: row.restore_backup,
	}
}

/** The codes an open is refused with because of a rewound migration under it, which the refused open records no link to. */
const REWIND_GATE_CODES: ReadonlySet<string | null> = new Set([REWIND_UNRESOLVED_CODE, REWOUND_BEFORE_ROLLBACK_CODE])

/** The operation a recovery of an environment acts on, what `startRecovery` accepts for it, and the newest one when another. */
export interface RecoveryTarget {
	readonly operation: DataOperationRow
	readonly resolutions: readonly DataOperationResolution[]
	readonly stoppedBy: DataOperationRow | null
}

/**
 * What a recovery of the environment acts on, over every record: the newest operation while it runs or once it failed;
 * under a failed recovery, the operation its chain recovers, through every recovery that stopped on it; under an open
 * refused because of a rewound migration, the environment's newest bookmark migration; under a finished maintenance,
 * backup or the like, a restore or a relocation that is not settled (`unsettledPointerMove`), which only opens. Any other
 * running one resumes or opens, a restore or a relocation only while no maintenance opened the environment after it, since
 * a resume brings the data it copied before; a failed one opens, and rolls back and opens first when `startRecovery` would
 * accept that. `null` while nothing is stuck.
 */
export async function recoveryTarget(
	deps: { repositories: RecoveryRecords },
	target: OpsTarget,
): Promise<RecoveryTarget | null> {
	const records = deps.repositories.dataOperations
	const newest = await latestOperation(deps, target)
	if (newest === null) return null
	if (newest.state === 'succeeded' || servesMeanwhile(newest)) {
		const move = await unsettledPointerMove(deps, target)
		return move === null ? null : { operation: move, resolutions: ['open'], stoppedBy: null }
	}
	let operation = newest
	// A refusal by the rewind gate anywhere in the chain names the migration under it, whatever the chain recovers.
	let gated = gateRefused(operation)
	const seen = new Set<string>()
	while (operation.kind === 'recovery' && operation.state === 'failed' && operation.recovers_operation_id !== null && !seen.has(operation.id)) {
		seen.add(operation.id)
		const recovered = await records.get(operation.recovers_operation_id)
		if (recovered === null) break
		operation = recovered
		gated ||= gateRefused(operation)
	}
	const migration = await records.latestBookmarkMigration(target.appId, target.env)
	if (gated && operation.kind !== 'migrate' && migration !== null) operation = migration
	if (operation.state !== 'running' && (operation.kind === 'maintenance' || operation.kind === 'backup')) {
		const move = await unsettledPointerMove(deps, target)
		if (move !== null) return { operation: move, resolutions: ['open'], stoppedBy: newest }
	}
	const stoppedBy = operation.id === newest.id ? null : newest
	if (operation.state === 'running') {
		const root = await chainRoot(records, operation)
		const reopened = PASS_OWNED.has(root.kind)
			&& (await records.finishedSince(target.appId, target.env, root.id, 'maintenance'))
				.some((maintenance) => maintenance.state === 'succeeded' && maintenance.target_mode === 'open')
		// An open past it would be refused: it goes on, and then the move is what a recovery opens past.
		const over = root.kind === 'maintenance' || root.kind === 'backup' ? await strandedMove(deps, target) : null
		if (over !== null) return { operation, resolutions: ['resume'], stoppedBy }
		return { operation, resolutions: reopened ? ['open'] : ['resume', 'open'], stoppedBy }
	}
	if (operation.state === 'failed') {
		const rollback = rollbackOf(operation) !== 'ineligible' && migration?.id === operation.id
		return { operation, resolutions: rollback ? ['rollback', 'open'] : ['open'], stoppedBy }
	}
	// A failed recovery of an operation that ended since: the recovery itself is what an open recovers.
	return { operation: newest, resolutions: ['open'], stoppedBy: null }
}

/** The operation a chain of recoveries starting at `operation` recovers. */
async function chainRoot(records: ControlRepositories['dataOperations'], operation: DataOperationRow): Promise<DataOperationRow> {
	const seen = new Set<string>()
	let root = operation
	while (root.kind === 'recovery' && root.recovers_operation_id !== null && !seen.has(root.id)) {
		seen.add(root.id)
		const recovered = await records.get(root.recovers_operation_id)
		if (recovered === null) break
		root = recovered
	}
	return root
}

type RecoveryRecords = Pick<ControlRepositories, 'dataOperations' | 'restores' | 'relocations' | 'runs'>

/** Whether an object in `mode` serves the application's requests, reads alone included. */
function admitsRequests(mode: OpsMode): boolean {
	return mode === 'open' || mode === 'read-only'
}

/**
 * The environment's move into a jurisdiction (ADR-0113 §5) whose switch a provider accepted and that never settled, or
 * `null`. The recorded serving object may then be the empty one there, so only the move or its recovery lets requests in.
 */
async function strandedMove(deps: { repositories: RecoveryRecords }, target: OpsTarget): Promise<DataOperationRow | null> {
	const move = await unsettledPointerMove(deps, target)
	if (move?.kind !== 'relocate') return null
	return (await deps.repositories.relocations.get(move.id))?.source_objects == null ? null : move
}

/**
 * The environment's newest restore or relocation whose accepted deploy may have moved the pointer (the serving object, the
 * files bucket) while Control's record does not say where; `null` once that is settled. A maintenance or a backup settles
 * nothing. The operation's own end does, a recovery that opened past it does, and so does any later deploy, which puts the
 * recorded pointer into effect: recovering the operation after that would move the environment back.
 */
export async function unsettledPointerMove(deps: { repositories: RecoveryRecords }, target: OpsTarget): Promise<DataOperationRow | null> {
	const { dataOperations, restores, relocations, runs } = deps.repositories
	const move = await dataOperations.latestPointerMove(target.appId, target.env)
	if (move === null || move.state === 'succeeded' || (move.state === 'failed' && failedOpen(move))) return null
	const chain = new Set([move.id])
	// Oldest first, so each recovery follows the one it recovers.
	for (const recovery of await dataOperations.finishedSince(target.appId, target.env, move.id, 'recovery')) {
		if (recovery.recovers_operation_id === null || !chain.has(recovery.recovers_operation_id)) continue
		chain.add(recovery.id)
		const opened = recovery.state === 'succeeded' || recovery.error_code === SEAL_REFUSED_CODE
		if (opened && recoveryResolution(recovery) === 'open') return null
	}
	const deployed = await runs.getLatestDeployedRun(target)
	if (deployed === null) return move
	const restore = await restores.get(move.id)
	const relocation = await relocations.get(move.id)
	const own = [restore?.list_run_id, restore?.point_run_id, restore?.revert_run_id, relocation?.point_run_id].includes(deployed.id)
	const later = deployed.id > move.id || (deployed.finished_at ?? 0) > move.created_at
	return later && !own ? null : move
}

/** The code of what `recovery` opened past: the maintenance pass starts one by itself only for an operation without progress. */
function openedPastCode(recovery: DataOperationRow): string {
	return recovery.actor === PASS_ACTOR ? NO_PROGRESS_CODE : RECOVERED_OPEN_CODE
}

/** An operation other than a migration that the rewind gate refused, which records no link to the migration under it. */
function gateRefused(operation: DataOperationRow): boolean {
	return operation.kind !== 'migrate' && operation.state === 'failed' && REWIND_GATE_CODES.has(operation.error_code)
}

export async function latestOperation(
	deps: { repositories: Pick<ControlRepositories, 'dataOperations'> },
	target: OpsTarget,
): Promise<DataOperationRow | null> {
	const [latest] = await deps.repositories.dataOperations.listForEnvironment(target.appId, target.env, { limit: 1 })
	return latest ?? null
}

/** A stuck operation is recovered, never overtaken; and an object Control cannot reach gets no record. */
async function refuseStart(deps: DataOperationDeps, driver: OperationDriver, target: OpsTarget): Promise<DataOperationOutcome | null> {
	const latest = await yielded(deps, driver, target)
	if (latest?.state === 'running') return { kind: 'refused', reason: 'operation_running' }
	const probe = await driver.inspect()
	return probe.kind === 'ok' ? null : { kind: 'refused', reason: probe.reason }
}

async function underLease(
	deps: DataOperationDeps,
	target: OpsTarget & { readonly held?: HeldOperation },
	work: (driver: OperationDriver) => Promise<DataOperationOutcome>,
): Promise<DataOperationOutcome> {
	const held = target.held
	// The execution that holds the lease keeps it, and a loss of it is that execution's to report: its outcome is unknown.
	if (held !== undefined) {
		if (held.lease.key !== runLeaseKey(target.appId, target.env)) throw new Error("the held lease is not the environment's")
		return await work(new OperationDriver(deps, held.lease, target))
	}
	const lease = await acquireLease(deps.lock, runLeaseKey(target.appId, target.env), deps.leaseClock)
	if (lease === null) return { kind: 'busy' }
	try {
		return await work(new OperationDriver(deps, lease, target))
	} catch (error) {
		// Lost before any record was written, the operation never existed.
		if (isLeaseLoss(error)) return { kind: 'busy' }
		throw error
	} finally {
		await lease.release()
	}
}

type Published =
	| { readonly kind: 'acked'; readonly row: DataOperationRow }
	| { readonly kind: 'refused'; readonly code: string }
	| { readonly kind: 'interrupted' }

/** A failed migration's absence from the object's ledger, read under an `inspect` fence (`migrationAbsence`). */
type MigrationAbsence =
	| { readonly kind: 'fenced'; readonly row: DataOperationRow; readonly ledger: 'absent' | 'applied' | 'unknown' }
	| { readonly kind: 'refused'; readonly code: string }
	| { readonly kind: 'interrupted' }

type Step = { readonly kind: 'next'; readonly row: DataOperationRow } | { readonly kind: 'done'; readonly result: Exclude<DriveResult, 'lease_lost'> }

/**
 * Why a dump or rehearsal step stopped short of its answer: a code to fail with (with the object's refusal when it
 * refused the step), the pass's end, or no answer to act on.
 */
type DataStop =
	| { readonly kind: 'failed'; readonly code: string; readonly refusal?: ImportRefusal }
	| { readonly kind: 'paused' }
	| { readonly kind: 'interrupted' }

type DataResult<T> = { readonly kind: 'ok'; readonly value: T } | DataStop

/** A files request the storage refused for good (ADR-0070 §12), as Control records it: its status and storage code. */
interface FilesRefusal {
	readonly status: number
	readonly code: string | null
}

/** A storage's own error code, as S3 names one; any other text is not recorded. */
const STORAGE_CODE = /^[A-Za-z]{1,64}$/

/** One answer of the provider's files primitives: its value, a refusal for good, or none, which a later pass asks again. */
type FilesAnswer<T> =
	| { readonly kind: 'ok'; readonly value: T }
	| { readonly kind: 'refused'; readonly refusal: FilesRefusal }
	| { readonly kind: 'interrupted' }

/** How a stretch of a relocation, or of an import's copy of stored files, ends: as a data operation's, or on a files request refused for good. */
type RelocationResult = DataResult<null> | { readonly kind: 'refused'; readonly refusal: FilesRefusal }

/** How one copied object compares with its original. */
type Compared =
	| { readonly kind: 'same' }
	| { readonly kind: 'differs' }
	| { readonly kind: 'paused' }
	| { readonly kind: 'interrupted' }
	| { readonly kind: 'refused'; readonly refusal: FilesRefusal }

/**
 * How arming a restore ended: `verify` found the sentinel gone; an `arm` failed with a code; a `verify` failed; or no
 * answer to act on.
 */
type Rewound =
	| { readonly kind: 'rewound' }
	| { readonly kind: 'arm_failed'; readonly code: string; readonly armedBefore: boolean }
	| { readonly kind: 'failed'; readonly code: string }
	| { readonly kind: 'done'; readonly result: 'paused' | 'interrupted' }

/** What `prepare` says of ordinary traffic: it still reaches the original, or it moved off it, which both others prove. */
type Pointer =
	| { readonly kind: 'original' }
	| { readonly kind: 'prepared'; readonly bookmarks: { readonly current: string; readonly target: string } }
	| { readonly kind: 'refused'; readonly code: string }

/**
 * What waiting for the new version of a bookmark migration ended with: the answer it waited for, the failed version's
 * `ok` while its rollback deploys, the new version's `migration_failed`, the deadline, a refusal to fail with, or the
 * pass's end.
 */
type NewVersion =
	| { readonly kind: 'answered'; readonly row: DataOperationRow }
	| { readonly kind: 'recovered'; readonly row: DataOperationRow }
	| { readonly kind: 'failed'; readonly row: DataOperationRow; readonly failure: OpsMigrationFailure }
	| { readonly kind: 'deadline'; readonly row: DataOperationRow }
	| { readonly kind: 'refused'; readonly code: string }
	| { readonly kind: 'paused' }

/** One holder's run of an operation. Every write is fenced on its lease, and each request goes out only while it holds it. */
class OperationDriver {
	/** What this holder saw each object acknowledge, so a step after a successor's fence does not publish it twice. */
	private readonly acknowledged = new Map<string, OpsPublishedState>()

	constructor(
		private readonly deps: DataOperationDeps,
		private readonly lease: Lease,
		private readonly target: OpsTarget,
		/** The deploy of a migration's run, which only the holder running that run has; a successor reads the run's row. */
		private runDeploy?: () => Promise<{ readonly codeUpdateDelaySeconds?: number }>,
	) {}

	private get records() {
		return this.deps.repositories.dataOperations
	}

	private get backups() {
		return this.deps.repositories.backups
	}

	async read(id: string): Promise<DataOperationRow | null> {
		const row = await this.records.get(id)
		this.lease.assertHeld()
		return row
	}

	async create(input: DataOperationInput): Promise<DataOperationRow> {
		const created = await this.records.create(input, this.lease.fence())
		if (created !== null) return created
		// `create` records nothing only when the fence no longer holds the environment's lease.
		this.lease.abandon()
		throw new ProviderInvocationAbort('lease_lost')
	}

	/**
	 * The backup `operation` takes, recorded with a fresh dump id the first time it is asked for: of the object serving
	 * then, which for a restore is the original it recorded.
	 */
	async backupOf(operation: DataOperationRow): Promise<BackupRow> {
		const found = await this.backups.getForOperation(operation.id)
		this.lease.assertHeld()
		if (found !== null) return found
		const object = operation.kind === 'restore' ? (await this.restoreOf(operation)).original : await this.serving()
		return await this.createBackup(operation, object, false)
	}

	/** A side restore's backup of its rewound original (ADR-0070 §9 step 7), recorded the first time it is asked for. */
	private async rewoundBackupOf(operation: DataOperationRow, restore: RestoreRow): Promise<BackupRow> {
		const found = await this.backups.getRewoundForOperation(operation.id)
		this.lease.assertHeld()
		if (found !== null) return found
		return await this.createBackup(operation, restore.original, true)
	}

	private async createBackup(operation: DataOperationRow, object: string, rewound: boolean): Promise<BackupRow> {
		const created = await this.backups.create(
			{
				id: uuidv7(),
				appId: operation.app_id,
				env: operation.env,
				operationId: operation.id,
				object,
				preMigration: operation.kind === 'migrate',
				rewound,
			},
			this.lease.fence(),
		)
		if (created !== null) return created
		this.lease.abandon()
		throw new ProviderInvocationAbort('lease_lost')
	}

	/** The restore `operation` records, written with the operation itself. */
	async restoreOf(operation: DataOperationRow): Promise<RestoreRow> {
		const found = await this.deps.repositories.restores.get(operation.id)
		this.lease.assertHeld()
		if (found === null) throw new Error('a restore operation has no restore record')
		return found
	}

	/** The pointer Control records, read under the lease. */
	private async objects(): Promise<ApplicationObjects> {
		const objects = await recordedObjects(this.deps, this.target)
		this.lease.assertHeld()
		return objects
	}

	/** The object of ordinary traffic, which every request not naming another object goes to. */
	private async serving(): Promise<string> {
		return (await this.objects()).object
	}

	async inspect(object?: string): Promise<OpsAnswer<OpsInspection>> {
		const named = object ?? (await this.serving())
		this.lease.assertHeld()
		const answer = await this.deps.ops.inspect(this.target, { object: named, content: false }, this.lease.signal)
		this.lease.assertHeld()
		return answer
	}

	/**
	 * One call of the provider's files primitives under the lease. A refusal for good keeps only its status and storage
	 * code; any other error leaves the step to a later pass. Nothing that may carry a credential is kept or logged.
	 */
	async files<T>(call: (signal: AbortSignal) => Promise<T>): Promise<FilesAnswer<T>> {
		this.lease.assertHeld()
		try {
			const value = await call(this.lease.signal)
			this.lease.assertHeld()
			return { kind: 'ok', value }
		} catch (error) {
			this.lease.assertHeld()
			if (!(error instanceof ProviderFilesRefusedError) || !isRefusalForGood(error.status)) return { kind: 'interrupted' }
			const code = error.code !== null && STORAGE_CODE.test(error.code) ? error.code : null
			return { kind: 'refused', refusal: { status: error.status, code } }
		}
	}

	/**
	 * The uploaded dump of an import held to the approved digest and to `ledger`, the serving object's migrations
	 * (ADR-0099). `interrupted` when the storage gave no answer to act on, or the composition cannot name the bucket.
	 */
	async verifyImport(
		expected: { readonly dump: string; readonly digest: string },
		ledger: readonly OpsMigration[],
	): Promise<{ readonly kind: 'ok' } | { readonly kind: 'mismatch'; readonly reason: ImportMismatch } | { readonly kind: 'interrupted' }> {
		const files = this.deps.files
		const uploads = this.deps.dumpUploads
		if (files === undefined || uploads === undefined) return { kind: 'interrupted' }
		const bucket = files.bucketName(this.target, await recordedFilesLocation(this.deps, this.target))
		if (bucket === null) return { kind: 'interrupted' }
		const read = await this.files((signal) => verifyUploadedImport(uploads, bucket, { ...expected, ledger }, signal))
		if (read.kind !== 'ok') return { kind: 'interrupted' }
		return read.value.kind === 'ok' ? { kind: 'ok' } : read.value
	}

	/**
	 * Why an import cannot copy its stored files from `from` (ADR-0099), or null: the source must have been deployed, the
	 * environment's bucket and the source's must have valid, different names, the source's must exist, and the keys file
	 * uploaded beside `dump` must be the approved one, naming only keys the provider can name in a request.
	 */
	async filesFromRefusal(dump: string, from: OperationFilesFrom): Promise<DataOperationRefusal | null> {
		const files = this.deps.files
		const uploads = this.deps.dumpUploads
		if (files === undefined || uploads === undefined) return 'no_relocation'
		const buckets = await this.importBuckets(files, from.env)
		if (buckets === null) return 'invalid_bucket_name'
		const usable = await this.filesSourceRefusal(from.env, buckets)
		if (usable !== null) return usable
		const located = await this.files((signal) => files.location(buckets.source, signal))
		if (located.kind !== 'ok') return 'files_unavailable'
		if (located.value === null) return NO_SOURCE_FILES_CODE
		const read = await this.files((signal) => readImportFilesKeys(uploads, buckets.target, dump, from, signal))
		if (read.kind !== 'ok') return 'files_unavailable'
		if (read.value.kind === 'mismatch') return FILES_KEYS_MISMATCH_CODE
		if (read.value.kind === 'invalid') return FILES_KEYS_INVALID_CODE
		// `refusal` judges a key only with an object; a zero-byte one is never too large, so only the key decides.
		const unaddressable = read.value.keys.some((key) => files.refusal({ key, size: 0, etag: '', multipart: false }) === 'unaddressable')
		return unaddressable ? FILES_KEYS_INVALID_CODE : null
	}

	/**
	 * Why the stored files of `source` are no files to copy: no succeeded deploy of it is on record, so nothing says its
	 * bucket was ever its files bucket; or its bucket is the environment's own.
	 */
	private async filesSourceRefusal(
		source: string,
		buckets: { readonly target: string; readonly source: string },
	): Promise<typeof FILES_SOURCE_NOT_DEPLOYED_CODE | typeof FILES_SAME_BUCKET_CODE | null> {
		if (buckets.source === buckets.target) return FILES_SAME_BUCKET_CODE
		const deployed = await redeployable(this.deps, { appId: this.target.appId, env: source })
		this.lease.assertHeld()
		return deployed === null ? FILES_SOURCE_NOT_DEPLOYED_CODE : null
	}

	/** The environment's files bucket and that of `source`, another environment of the same application; null when either has no valid name. */
	private async importBuckets(files: ProviderFilesRelocation, source: string): Promise<{ readonly target: string; readonly source: string } | null> {
		const from = { appId: this.target.appId, env: source }
		const target = files.bucketName(this.target, await recordedFilesLocation(this.deps, this.target))
		const sourceBucket = files.bucketName(from, await recordedFilesLocation(this.deps, from))
		return target === null || sourceBucket === null ? null : { target, source: sourceBucket }
	}

	/**
	 * The copy of an import's stored files from another environment of the application (ADR-0099), before anything is
	 * frozen. The source is held to the start's checks again, its bucket must still exist, and the keys file is read again
	 * at each pass and held to the approved digest and count, so a replaced one fails. For each key after the recorded one:
	 * absent from the source bucket is counted missing unless the environment's bucket holds an object of that key, which
	 * fails `files_target_exists`; an object `copy` cannot take fails with its code; and any other is copied under the same
	 * key into the environment's bucket (`importFile`). Progress is recorded after each key and the pass's time checked
	 * before each.
	 */
	private async copyFiles(row: DataOperationRow): Promise<RelocationResult> {
		const files = this.deps.files
		const uploads = this.deps.dumpUploads
		if (files === undefined || uploads === undefined) return { kind: 'interrupted' }
		const { import_dump: dump, files_from_env: env, files_from_digest: digest, files_from_count: count } = row
		if (dump === null || env === null || digest === null || count === null) throw new Error('an import that copies files records no approved keys file')
		const buckets = await this.importBuckets(files, env)
		if (buckets === null) return { kind: 'interrupted' }
		const usable = await this.filesSourceRefusal(env, buckets)
		if (usable !== null) return { kind: 'failed', code: usable }
		// A deleted bucket answers every head with none, which would count each key missing.
		const located = await this.files((signal) => files.location(buckets.source, signal))
		if (located.kind !== 'ok') return located
		if (located.value === null) return { kind: 'failed', code: NO_SOURCE_FILES_CODE }
		const read = await this.files((signal) => readImportFilesKeys(uploads, buckets.target, dump, { digest, count }, signal))
		if (read.kind !== 'ok') return read
		if (read.value.kind === 'mismatch') return { kind: 'failed', code: FILES_KEYS_MISMATCH_CODE }
		if (read.value.kind === 'invalid') return { kind: 'failed', code: FILES_KEYS_INVALID_CODE }
		const keys = read.value.keys
		let copied = row.files_copied
		let missing = row.files_missing
		const start = row.files_after === null ? 0 : firstAfter(keys, row.files_after)
		for (const [index, key] of keys.entries()) {
			if (index < start) continue
			if (this.deps.passSpent?.() === true) return { kind: 'paused' }
			const head = await this.files((signal) => files.head(buckets.source, key, signal))
			if (head.kind !== 'ok') return head
			if (head.value === null) {
				// The row would name whatever the environment's bucket holds under that key: an earlier failed import's object.
				const held = await this.files((signal) => files.head(buckets.target, key, signal))
				if (held.kind !== 'ok') return held
				if (held.value !== null) return { kind: 'failed', code: FILES_TARGET_EXISTS_CODE }
				missing += 1
			} else {
				const refused = files.refusal(head.value)
				if (refused !== null) return { kind: 'failed', code: refused === 'too_large' ? OBJECT_TOO_LARGE_CODE : OBJECT_KEY_UNADDRESSABLE_CODE }
				const placed = await this.importFile(files, buckets, head.value)
				if (placed.kind === 'gone') missing += 1
				else if (placed.kind === 'differs') return { kind: 'failed', code: FILES_TARGET_EXISTS_CODE }
				else if (placed.kind !== 'same') return placed
				else copied += 1
			}
			this.lease.assertWritten(await this.records.filesCopied(row.id, { after: key, copied, missing }, this.lease.fence()))
		}
		return { kind: 'ok', value: null }
	}

	/**
	 * Copy one stored file into the environment's bucket, unless that bucket holds an object of its key: the same one (a
	 * copy whose progress a crash kept from the record, or an earlier import's) counts as copied, with no write; any other
	 * `differs` and stays as it is. `gone` when the source's sweep deleted the object between its head and its copy.
	 */
	private async importFile(
		files: ProviderFilesRelocation,
		buckets: { readonly target: string; readonly source: string },
		original: ProviderFilesObjectHead,
	): Promise<Compared | { readonly kind: 'gone' }> {
		const existing = await this.files((signal) => files.head(buckets.target, original.key, signal))
		if (existing.kind !== 'ok') return existing
		if (existing.value !== null) return await this.sameObject(files, buckets, original, existing.value, 0, () => Promise.resolve())
		const done = await this.files((signal) => files.copy(buckets.source, buckets.target, original.key, signal))
		if (done.kind === 'refused' && done.refusal.status === 404 && done.refusal.code === 'NoSuchKey') return { kind: 'gone' }
		return done.kind === 'ok' ? { kind: 'same' } : done
	}

	/**
	 * An import's `list` first waits for its upload window to close, then verifies the uploaded dump again, before the
	 * listing deploy and long before anything is frozen; `null` once it holds.
	 */
	private async checkImport(row: DataOperationRow, dump: string, digest: string): Promise<Step | null> {
		if ((this.deps.clock ?? Date.now)() < importUploadEnds(dump)) return { kind: 'done', result: 'paused' }
		const view = await this.inspectWithRetry(await this.serving())
		if (view === null) return { kind: 'done', result: 'interrupted' }
		const verdict = await this.verifyImport({ dump, digest }, view.migrations)
		if (verdict.kind === 'interrupted') return { kind: 'done', result: 'interrupted' }
		if (verdict.kind === 'mismatch') return await this.failed(row, IMPORT_MISMATCH_CODE)
		return null
	}

	/**
	 * The tables the serving object's backup holds, from its manifest in the files bucket, with the stable hashes its
	 * recorded parts answered; `null` when the manifest is not that backup's, `interrupted` when the storage gave no
	 * answer to act on or the composition cannot name the bucket.
	 */
	private async backupTables(backup: BackupRow): Promise<
		{ readonly kind: 'ok'; readonly tables: readonly OpsDumpTable[] | null } | {
			readonly kind: 'interrupted'
		}
	> {
		const files = this.deps.files
		const uploads = this.deps.dumpUploads
		if (files === undefined || uploads === undefined) return { kind: 'interrupted' }
		const bucket = files.bucketName(this.target, await recordedFilesLocation(this.deps, this.target))
		if (bucket === null) return { kind: 'interrupted' }
		const read = await this.files((signal) => readBackupTables(uploads, bucket, { object: backup.object, dump: backup.dump_id }, signal))
		if (read.kind !== 'ok') return { kind: 'interrupted' }
		if (read.value === null) return { kind: 'ok', tables: null }
		const recorded = (await this.backups.parts(backup.id)).flatMap((part) => recordedPart(part).tables)
		return { kind: 'ok', tables: withStableHashes(read.value, recorded) }
	}

	/**
	 * The recorded backup `id` a restore may load into its clone at `now` (ms): the environment's own, succeeded, and not
	 * expired, with the files primitives to read it; otherwise why not. Another environment's backup is answered as an
	 * absent one.
	 */
	async restorableBackup(
		id: string,
		now: number,
	): Promise<BackupRow | 'backup_not_found' | 'backup_not_succeeded' | 'backup_expired' | 'backups_unreadable'> {
		const backup = await this.backups.get(id)
		this.lease.assertHeld()
		if (backup === null || backup.app_id !== this.target.appId || backup.env !== this.target.env) return 'backup_not_found'
		if (backup.state !== 'succeeded') return 'backup_not_succeeded'
		if (backupExpired(backup, Math.floor(now / 1000))) return 'backup_expired'
		return this.deps.files === undefined || this.deps.dumpUploads === undefined ? 'backups_unreadable' : backup
	}

	/**
	 * The manifest of a recorded backup, read from the environment's files bucket, while it describes what Control recorded
	 * of the export: its id, source, bookmark, parts and tables (`describes`); `null` when it is gone, does not parse or
	 * describes another dump. `interrupted` when the storage gave no answer to act on, or the bucket cannot be named.
	 */
	async describedBackup(
		backup: BackupRow,
	): Promise<{ readonly kind: 'ok'; readonly manifest: OpsDumpManifest | null } | { readonly kind: 'interrupted' }> {
		const files = this.deps.files
		const uploads = this.deps.dumpUploads
		if (files === undefined || uploads === undefined) return { kind: 'interrupted' }
		const recorded = recordedExport(backup, await this.backups.parts(backup.id))
		this.lease.assertHeld()
		if (recorded === null) return { kind: 'ok', manifest: null }
		const bucket = files.bucketName(this.target, await recordedFilesLocation(this.deps, this.target))
		if (bucket === null) return { kind: 'interrupted' }
		const read = await this.files((signal) => readBackupManifest(uploads, bucket, { object: backup.object, dump: backup.dump_id }, signal))
		if (read.kind !== 'ok') return { kind: 'interrupted' }
		if (typeof read.value === 'string') return { kind: 'ok', manifest: null }
		const { manifest } = read.value
		return { kind: 'ok', manifest: describes(manifest, backup, recorded.bookmark, recorded.parts, recorded.tables) ? manifest : null }
	}

	/**
	 * Why `begin`'s answer leaves an import's clone unloaded: the serving object's backup holds other rows than the
	 * clone's migrations wrote, naming the first such table, or the importer did not say; `null` when not.
	 */
	private rowsGuard(held: readonly OpsDumpTable[]): (seeded: readonly OpsSeededTable[] | undefined) => ImportRefusal | null {
		return (seeded) => {
			if (seeded === undefined) return { code: HOLDS_ROWS_CODE, table: null }
			const [table] = rowsBeyondMigrations(held, seeded)
			return table === undefined ? null : { code: HOLDS_ROWS_CODE, table }
		}
	}

	/** Whether `row`'s `open` checks the binding first: a relocation's, or a recovery's of one. */
	private async checksBinding(row: DataOperationRow): Promise<boolean> {
		if (row.kind === 'relocate') return true
		return row.kind === 'recovery' && row.recovers_operation_id !== null && (await this.recovered(row.recovers_operation_id)).kind === 'relocate'
	}

	/** Records on `row` a files request refused for good; the first one recorded stays. */
	private async recordRefusal(row: DataOperationRow, refusal: FilesRefusal): Promise<void> {
		this.lease.assertWritten(await this.deps.repositories.dataOperations.filesRefused(row.id, refusal, this.lease.fence()))
	}

	/**
	 * Whether the application binds the files bucket Control's pointer names, read just before a relocation's or its
	 * recovery's `open` (ADR-0070 §12): a version bound to another bucket must not open. `null` when it does; else the step
	 * that stops, failed with the environment closed.
	 */
	private async unexpectedBinding(row: DataOperationRow, files: ProviderFilesRelocation): Promise<Extract<Step, { readonly kind: 'done' }> | null> {
		const expected = files.bucketName(this.target, await recordedFilesLocation(this.deps, this.target))
		this.lease.assertHeld()
		const bound = await this.files((signal) => files.bound(this.target, signal))
		if (bound.kind === 'interrupted') return { kind: 'done', result: 'interrupted' }
		if (bound.kind === 'refused') {
			await this.recordRefusal(row, bound.refusal)
			return await this.failed(row, FILES_REFUSED_CLOSED_CODE)
		}
		if (expected === null || bound.value !== expected) return await this.failed(row, UNEXPECTED_BUCKET_CODE)
		return null
	}

	/** Drive `id` to its end or to the first step the object leaves unanswered. */
	async run(id: string, successor: boolean): Promise<DataOperationOutcome> {
		let result: DriveResult
		try {
			result = await this.drive(id, successor)
		} catch (error) {
			if (!isLeaseLoss(error)) throw error
			result = 'lease_lost'
		}
		const operation = await this.records.get(id)
		if (operation === null) throw new Error('a data operation vanished')
		return { kind: 'driven', result, operation }
	}

	private async drive(id: string, successor: boolean): Promise<Exclude<DriveResult, 'lease_lost'>> {
		let row = await this.require(id)
		if (row.state !== 'running') return row.state
		// A successor first fences out every request its predecessor sent; a recovery that has not reconciled sent none.
		// An exported backup sent the object nothing a successor would have to fence out.
		if (successor && row.step !== 'reconcile' && !(row.step === 'backup' && servesMeanwhile(row))) {
			// A fence at `open` publishes `open`, so the binding is checked before it as the step itself does (ADR-0070 §12).
			if (row.step === 'open' && (await this.checksBinding(row))) {
				const files = this.deps.files
				if (files === undefined) return 'interrupted'
				const stopped = await this.unexpectedBinding(row, files)
				if (stopped !== null) return stopped.result
			}
			row = await this.advance(row, { step: row.step, generation: await this.allocate() })
			// A roll back and open an older release recorded at `open` never read the ledger: it is read under `inspect` first.
			const interruptedId = row.recovers_operation_id
			if (row.kind === 'recovery' && row.step === 'open' && recoveryResolution(row) === 'rollback' && interruptedId !== null) {
				const checked = await this.rollbackOpenable(row, interruptedId)
				if (checked.kind === 'done') return checked.result
				return await this.driveFrom(checked.row)
			}
			let fenced: Published
			const move = await this.moveUnder(row)
			if (row.kind === 'restore') {
				fenced = await this.restoreFence(row)
			} else if (move !== null && (MOVE_AMBIGUOUS.has(row.step) || (row.kind === 'recovery' && row.step === 'restrict'))) {
				// Which version answers is not known, and a mode published now could open the empty object of the other place.
				fenced = { kind: 'acked', row }
			} else if (move !== null && row.kind === 'relocate') {
				const published = await this.publishEach(row, moveModes(row.step, move))
				if (published.kind !== 'ok') return published.step.kind === 'done' ? published.step.result : 'interrupted'
				fenced = { kind: 'acked', row: published.row }
			} else if (row.kind === 'recovery' && (row.step === 'restrict' || row.step === 'resume')) {
				// Its step publishes every mode it needs at the new generation, where one fenced in another mode would be refused.
				// At `resume` that is the resumed operation's own successor fence, in the modes its step holds; the mode the
				// recovery copied when it entered `resume` may be one that operation left since (`open` before a restore froze
				// the original), and publishing it would open what that step keeps frozen.
				fenced = { kind: 'acked', row }
			} else if (servesMeanwhile(row)) {
				// Only the rehearsal is left, which fences its own object; a fence here would refuse writes the application has begun.
				fenced = { kind: 'acked', row }
			} else {
				fenced = await this.publish(row, row.target_mode)
			}
			if (fenced.kind === 'refused') {
				const checkpoint = row.kind === 'backup' ? failedBackup(await this.backupOf(row), fenced.code) : undefined
				return (await this.failed(row, fenced.code, checkpoint)).result
			}
			if (fenced.kind !== 'acked') return fenced.kind
			row = fenced.row
		}
		return await this.driveFrom(row)
	}

	/** Step `start` on until a step ends the drive. */
	private async driveFrom(start: DataOperationRow): Promise<Exclude<DriveResult, 'lease_lost'>> {
		let row = start
		for (;;) {
			const step = await this.step(row)
			if (step.kind === 'done') return step.result
			row = step.row
		}
	}

	private async step(row: DataOperationRow): Promise<Step> {
		if (row.kind === 'maintenance' && (row.step === 'restrict' || row.step === 'open')) {
			const published = await this.publish(row, row.target_mode)
			if (published.kind === 'refused') return await this.failed(row, published.code)
			if (published.kind !== 'acked') return { kind: 'done', result: published.kind }
			await this.finish(published.row)
			return { kind: 'done', result: 'succeeded' }
		}
		if (row.kind === 'recovery') return await this.recoveryStep(row)
		if (row.kind === 'backup') return await this.backupStep(row)
		if (row.kind === 'migrate') return await this.migrateStep(row)
		if (row.kind === 'restore') return await this.restoreStep(row)
		if (row.kind === 'relocate') {
			const move = await this.moveUnder(row)
			return move === null ? await this.relocateStep(row) : await this.moveStep(row, move)
		}
		throw new Error(`data operation step ${row.kind}/${row.step} is not driven by this release`)
	}

	/**
	 * A recovery: `reconcile` reads the object; `restrict` fences it, then `open` opens it, or `resume` drives the
	 * interrupted operation on. A roll back and open fences `inspect` and settles an outstanding `arm` there, as the open
	 * gate does; `revert` deploys the last succeeded commit afresh, `check` waits in `inspect` to the deadline counted from
	 * that deploy's success, and `open` opens through the gate, which a settled rollback of the rewound migration passes.
	 */
	private async recoveryStep(row: DataOperationRow): Promise<Step> {
		const interruptedId = row.recovers_operation_id
		const resolution = recoveryResolution(row)
		if (interruptedId === null || resolution === null) throw new Error('a recovery names no operation')
		switch (row.step) {
			case 'reconcile': {
				const probe = await this.inspect()
				if (probe.kind !== 'ok') return { kind: 'done', result: 'interrupted' }
				return { kind: 'next', row: await this.advance(row, { step: 'restrict' }) }
			}
			case 'restrict': {
				if (resolution === 'rollback') return await this.rollbackFence(row, interruptedId)
				const recovered = await this.recovered(interruptedId)
				if (recovered.kind === 'restore' && resolution === 'open') return await this.recoverRestore(row, recovered)
				const move = await this.moveUnder(row)
				if (move !== null && resolution === 'open') return await this.recoverMove(row, move)
				// A resumed move publishes its own step's modes, and which version answers now is not known here.
				if (move !== null) {
					const { target_mode: targetMode } = await this.require(interruptedId)
					return { kind: 'next', row: await this.advance(row, { step: 'resume', targetMode }) }
				}
				const fenced = await this.publish(row, 'closed')
				if (fenced.kind === 'refused') return await this.failed(row, fenced.code)
				if (fenced.kind !== 'acked') return { kind: 'done', result: fenced.kind }
				if (resolution === 'open') {
					const files = recovered.kind === 'relocate' ? await this.relocatedFiles(fenced.row, recovered) : { kind: 'keep' } as const
					if (files.kind === 'stop') return files.step
					const pointer = files.kind === 'record' ? { filesLocation: files.location } : {}
					return {
						kind: 'next',
						row: await this.advance(fenced.row, { step: 'open', targetMode: 'open', generation: await this.allocate(), ...pointer }),
					}
				}
				const interrupted = await this.require(interruptedId)
				return { kind: 'next', row: await this.advance(fenced.row, { step: 'resume', targetMode: interrupted.target_mode }) }
			}
			case 'revert': {
				const move = await this.moveUnder(row)
				if (move !== null) return await this.moveBack(row, move)
				// A fresh run each time: a rollback run that failed is never resumed.
				const reverted = await this.revertDeploy(row)
				if (reverted.status === 'unsettled') return { kind: 'done', result: 'interrupted' }
				if (reverted.status !== 'succeeded' && reverted.status !== 'replaced') return await this.failed(row, ROLLBACK_FAILED_CODE)
				return { kind: 'next', row: await this.advance(row, { step: 'check', deadlineAt: this.replacedDeadline(reverted) }) }
			}
			case 'check': {
				if ((await this.until(row.deadline_at)) === 'paused') return { kind: 'done', result: 'paused' }
				if ((await this.moveUnder(row)) !== null) {
					return { kind: 'next', row: await this.advance(row, { step: 'open', targetMode: 'open', generation: await this.allocate() }) }
				}
				return await this.rollbackOpenable(row, interruptedId)
			}
			case 'open': {
				if (await this.checksBinding(row)) {
					const files = this.deps.files
					if (files === undefined) return { kind: 'done', result: 'interrupted' }
					const stopped = await this.unexpectedBinding(row, files)
					if (stopped !== null) return stopped
				}
				const published = await this.publish(row, 'open')
				if (published.kind === 'refused') return await this.failed(row, published.code)
				if (published.kind !== 'acked') return { kind: 'done', result: published.kind }
				await this.retireChain(row, openedPastCode(row))
				await this.retireOpenedPast(row)
				// Only a refused seal lets a recovery open with a refusal recorded: it fails once open on the new bucket.
				if (published.row.files_refusal_status !== null) return await this.failed(published.row, SEAL_REFUSED_CODE)
				await this.finish(published.row)
				return { kind: 'done', result: 'succeeded' }
			}
			case 'resume': {
				const resumed = await this.drive(interruptedId, true)
				if (resumed === 'interrupted' || resumed === 'paused') return { kind: 'done', result: resumed }
				if (resumed === 'failed') return await this.failed(row, 'resume_failed')
				// The recovery is now the newest record, so it carries the mode the resumed operation left the object in.
				const interrupted = await this.require(interruptedId)
				const settled = await this.advance(row, { step: 'resume', targetMode: interrupted.target_mode })
				await this.retireChain(row, 'superseded')
				if (settled.target_mode === 'open') await this.retireOpenedPast(settled)
				await this.finish(settled)
				return { kind: 'done', result: 'succeeded' }
			}
			default:
				throw new Error(`a recovery has no step ${row.step}`)
		}
	}

	/**
	 * A backup of an object that keeps writing starts at `backup` with the object `open`, and `verify` follows it
	 * (`exportedDump`). Any other: `restrict` publishes `read-only`; `backup` takes the dump at that generation; `open`
	 * publishes a new one, and fails the operation when the dump failed; `verify` rehearses the dump in `rehearsal`. The
	 * backup record holds each step's progress, so a successor carries on from it, and only one backup is ever recorded.
	 * Each terminal outcome of the backup is written with the operation's step, and a step that finds it already written
	 * sends nothing.
	 */
	private async backupStep(row: DataOperationRow): Promise<Step> {
		const backup = await this.backupOf(row)
		const reopen = async (checkpoint?: BackupCheckpoint): Promise<Step> => ({
			kind: 'next',
			row: await this.advance(row, { step: 'open', targetMode: 'open', generation: await this.allocate() }, checkpoint),
		})
		switch (row.step) {
			case 'restrict': {
				const published = await this.publish(row, 'read-only')
				if (published.kind === 'refused') return await this.failed(row, published.code, failedBackup(backup, published.code))
				if (published.kind !== 'acked') return { kind: 'done', result: published.kind }
				return { kind: 'next', row: await this.advance(published.row, { step: 'backup' }) }
			}
			case 'backup': {
				if (servesMeanwhile(row)) {
					const exported = await this.exportedDump(backup)
					if (exported.kind === 'paused' || exported.kind === 'interrupted') return { kind: 'done', result: exported.kind }
					if (exported.kind === 'failed') {
						// A release that does not serve the bookmark changed nothing: the operation before decides.
						const code = exported.code === NOT_SERVED_CODE ? NOT_SERVED_CODE : BACKUP_FAILED_CODE
						return await this.failed(row, code, failedBackup(backup, exported.code))
					}
					return { kind: 'next', row: await this.advance(row, { step: 'verify', generation: await this.allocate() }) }
				}
				// A failed dump still reopens the object before the operation fails.
				if (backup.state !== 'running') return await reopen()
				const dumped = await this.dump(row, backup)
				if (dumped.kind === 'paused' || dumped.kind === 'interrupted') return { kind: 'done', result: dumped.kind }
				return await reopen(dumped.kind === 'failed' ? failedBackup(backup, dumped.code) : undefined)
			}
			case 'open': {
				const published = await this.publish(row, 'open')
				if (published.kind === 'refused') return await this.failed(row, published.code, failedBackup(backup, published.code))
				if (published.kind !== 'acked') return { kind: 'done', result: published.kind }
				if (backup.state === 'failed') {
					// A release that does not serve the dump changed nothing the object kept: the operation before decides.
					return await this.failed(published.row, backup.error_code === NOT_SERVED_CODE ? NOT_SERVED_CODE : BACKUP_FAILED_CODE)
				}
				return { kind: 'next', row: await this.advance(published.row, { step: 'verify', generation: await this.allocate() }) }
			}
			case 'verify': {
				if (backup.state === 'failed') return await this.failed(row, backup.rehearsal === 'failed' ? REHEARSAL_FAILED_CODE : BACKUP_FAILED_CODE)
				if (backup.state === 'running') {
					const basis = await this.recentRehearsal(backup)
					if (basis !== null) {
						await this.finish(row, { backupId: backup.id, outcome: 'skipped', basis })
						return { kind: 'done', result: 'succeeded' }
					}
					const rehearsed = await this.rehearse(row, backup)
					if (rehearsed.kind === 'interrupted' && servesMeanwhile(row) && this.overdue(backup)) {
						return await this.failed(row, REHEARSAL_FAILED_CODE, { backupId: backup.id, outcome: 'rehearsal_failed', code: BACKUP_OVERDUE_CODE })
					}
					if (rehearsed.kind === 'paused' || rehearsed.kind === 'interrupted') return { kind: 'done', result: rehearsed.kind }
					if (rehearsed.kind === 'failed') {
						return await this.failed(row, REHEARSAL_FAILED_CODE, { backupId: backup.id, outcome: 'rehearsal_failed', code: rehearsed.code })
					}
				}
				await this.finish(row, { backupId: backup.id, outcome: 'succeeded' })
				return { kind: 'done', result: 'succeeded' }
			}
			default:
				throw new Error(`a backup has no step ${row.step}`)
		}
	}

	/**
	 * A migration phase: `restrict` publishes `read-only`; `backup` takes the dump at that generation; `verify` rehearses
	 * it while the object stays restricted; `deploy` runs the operation's run, or a successor reads how it ended; `migrate`
	 * sends the request at the published generation; `open` publishes a new one. A failed dump or rehearsal, a run that
	 * ended before a provider accepted it, and a failed run its provider reports `untouched`, go to `open` and fail the
	 * operation once the object acknowledged it. Any other failed deploy, and a failed migration, fail the operation where
	 * it stands, the object restricted, for an operator to recover.
	 */
	private async migrateStep(row: DataOperationRow): Promise<Step> {
		if (row.records_bookmark === 1) return await this.bookmarkMigrateStep(row)
		const backup = await this.backupOf(row)
		const reopen = async (checkpoint?: BackupCheckpoint): Promise<Step> => ({
			kind: 'next',
			row: await this.advance(row, { step: 'open', targetMode: 'open', generation: await this.allocate() }, checkpoint),
		})
		switch (row.step) {
			case 'restrict': {
				const published = await this.publish(row, 'read-only')
				if (published.kind === 'refused') return await this.failed(row, published.code, failedBackup(backup, published.code))
				if (published.kind !== 'acked') return { kind: 'done', result: published.kind }
				return { kind: 'next', row: await this.advance(published.row, { step: 'backup' }) }
			}
			case 'backup': {
				if (backup.state !== 'running') return await reopen()
				const dumped = await this.dump(row, backup)
				if (dumped.kind === 'paused' || dumped.kind === 'interrupted') return { kind: 'done', result: dumped.kind }
				if (dumped.kind === 'failed') return await reopen(failedBackup(backup, dumped.code))
				return { kind: 'next', row: await this.advance(row, { step: 'verify' }) }
			}
			case 'verify': {
				if (backup.state === 'failed') return await reopen()
				if (backup.state === 'succeeded') return { kind: 'next', row: await this.advance(row, { step: 'deploy' }) }
				// The rehearsal fences `rehearsal` at the record's generation, the one the object is published at.
				const rehearsed = await this.rehearse(row, backup)
				if (rehearsed.kind === 'paused' || rehearsed.kind === 'interrupted') return { kind: 'done', result: rehearsed.kind }
				if (rehearsed.kind === 'failed') return await reopen({ backupId: backup.id, outcome: 'rehearsal_failed', code: rehearsed.code })
				return {
					kind: 'next',
					row: await this.advance(await this.require(row.id), { step: 'deploy' }, { backupId: backup.id, outcome: 'succeeded' }),
				}
			}
			case 'deploy': {
				const deploy = this.runDeploy
				this.runDeploy = undefined
				if (deploy !== undefined) await deploy()
				const run = await this.migrationRun(row)
				if (run.status === 'succeeded') return { kind: 'next', row: await this.advance(row, { step: 'migrate' }) }
				if (run.status !== 'failed') return { kind: 'done', result: 'interrupted' }
				// No provider accepted the run, or it reported changing nothing: the object still runs the version it backed up.
				if (run.external_run_id === null || run.failure_cause === 'untouched') return await reopen()
				return await this.failed(row, DEPLOY_FAILED_CODE)
			}
			case 'migrate': {
				// A successor's fence or an adopted refusal moved the generation: the request names the published one.
				const restricted = await this.publish(row, 'read-only')
				if (restricted.kind === 'refused') return await this.failed(row, restricted.code)
				if (restricted.kind !== 'acked') return { kind: 'done', result: restricted.kind }
				const migrated = await this.migrate(restricted.row)
				if (migrated.kind === 'failed') return await this.failed(restricted.row, migrated.code)
				if (migrated.kind !== 'ok') return { kind: 'done', result: migrated.kind }
				// Cloudflare updates an active object's code deferred: the replaced version may still answer, with its own
				// ledger. Only a ledger that holds every file the run bundles is the deployed version's.
				if (!holdsEvery(migrated.value, await this.runMigrations(row))) return { kind: 'done', result: 'interrupted' }
				return {
					kind: 'next',
					row: await this.advance(restricted.row, { step: 'open', targetMode: 'open', generation: await this.allocate() }),
				}
			}
			case 'open': {
				const published = await this.publish(row, 'open')
				if (published.kind === 'refused') return await this.failed(row, published.code, failedBackup(backup, published.code))
				if (published.kind !== 'acked') return { kind: 'done', result: published.kind }
				const reopened = await this.reopenedCode(row, backup)
				if (reopened !== null) return await this.failed(published.row, reopened)
				await this.finish(published.row)
				return { kind: 'done', result: 'succeeded' }
			}
			default:
				throw new Error(`a migration has no step ${row.step}`)
		}
	}

	/**
	 * A bookmark migration (ADR-0069 §3), which restricts nothing. `deploy` runs the operation's run, or a successor reads
	 * how it ended; `migrate` asks at the published generation, in `open`, until the new version answers: every candidate
	 * file with its checksum, or `migration_failed`. Until then, or the deadline, the old version still answers. A
	 * committed migration whose record names its version and bookmark is first rewound in place (`rewind`, ADR-0070 §9),
	 * and the object stays `inspect` through the rollback deploy and until the failed version's instance is gone. A failed
	 * migration that nothing committed (`rolled_back`, `record_unwritable`), a rewound one, or a committed one the object
	 * refuses to rewind and without a `dataLoss` line, gets the rollback deploy of the last succeeded commit (`revert`),
	 * and `check` waits to the same deadline for an `ok` of another version than the failed one. Before a migration whose
	 * record says nothing of it stays opens, its absence is established under an `inspect` fence (`migrationAbsence`):
	 * a rewound one's at the end of its wait in `inspect`, any other's at `verify`, after the rollback's `ok`. A committed
	 * `dataLoss` migration that is not rewound, a rollback that does not answer, a failed version that answers `ok` after
	 * all, and a migration found in the ledger or whose run holds no snapshot, go to `restrict`, which publishes `closed`
	 * and fails the operation for an operator; a ledger that gives no answer leaves the step to the next pass in `inspect`. The operation's run ends with it: succeeded only when it did.
	 */
	private async bookmarkMigrateStep(row: DataOperationRow): Promise<Step> {
		const close = async (from: DataOperationRow, change: Pick<DataOperationAdvance, 'candidateRecovered'> = {}): Promise<Step> => ({
			kind: 'next',
			row: await this.advance(from, { step: 'restrict', targetMode: 'closed', generation: await this.allocate(), ...change }),
		})
		// The run is the migration's: it succeeds only with it, so a run that is not succeeded is never what a rollback redeploys.
		const fail = async (from: DataOperationRow, code: string): Promise<Step> => {
			const step = await this.failed(from, code)
			await this.finishRun(from, 'failed')
			return step
		}
		switch (bookmarkMigrationStep(row.step)) {
			case 'deploy': {
				const deploy = this.runDeploy
				this.runDeploy = undefined
				const deployed = deploy === undefined ? {} : await deploy()
				const run = await this.migrationRun(row)
				const current = await this.require(row.id)
				// Nothing was restricted, so the environment stays open whichever way a deploy that never uploaded ended.
				if (run.status === 'failed' && (run.external_run_id === null || run.failure_cause === 'untouched')) {
					return await fail(current, DEPLOY_NOT_STARTED_CODE)
				}
				// A provider that failed after it uploaded may have left the new version to migrate: its answer decides.
				if (run.status !== 'failed' && current.deployed !== 1) return { kind: 'done', result: 'interrupted' }
				return { kind: 'next', row: await this.advance(current, { step: 'migrate', deadlineAt: this.deadline(deployed.codeUpdateDelaySeconds) }) }
			}
			case 'migrate': {
				const files = await this.runMigrationFiles(row)
				const answer = await this.newVersion(row, 'migrate', (ack) => holdsEveryFile(ack.migrations, files) ? 'answered' : 'waiting')
				if (answer.kind === 'refused') return await fail(row, answer.code)
				if (answer.kind === 'paused') return { kind: 'done', result: 'paused' }
				const deployed = answer.row.deployed === 1
				if (answer.kind === 'answered' || answer.kind === 'recovered') {
					if (!deployed) return await fail(answer.row, DEPLOY_FAILED_CODE)
					await this.finish(answer.row)
					await this.finishRun(answer.row, 'succeeded')
					return { kind: 'done', result: 'succeeded' }
				}
				if (answer.kind === 'deadline') return await fail(answer.row, deployed ? MIGRATION_UNCONFIRMED_CODE : DEPLOY_FAILED_CODE)
				const { reason, record } = answer.failure
				// The answering version, so `check` tells the rollback's `ok` from this version's own once it boots after all.
				const version = answer.failure.version ?? record.version
				const failure = { migrationFailure: reason, ...(version === null ? {} : { candidateVersion: version }) }
				// The object refuses to rewind a record without its version or bookmark, so such a record is not asked for.
				if (reason === 'committed' && record.version !== null && record.bookmark !== null) {
					return {
						kind: 'next',
						row: await this.advance(answer.row, {
							step: 'rewind',
							targetMode: 'inspect',
							generation: await this.allocate(),
							rewindRecord: record.id,
							...failure,
						}),
					}
				}
				// Not rewound, the old code may run over the migrated schema, unless a `dataLoss` line deleted what it reads.
				if (reason === 'committed' && row.data_loss === 1) {
					return await close(await this.advance(answer.row, { step: 'migrate', ...failure }))
				}
				return { kind: 'next', row: await this.advance(answer.row, { step: 'revert', ...failure }) }
			}
			case 'rewind':
				// The migration failed, so its run did; it ends before the rewind, which may stop the operation for an operator.
				await this.finishRun(row, 'failed')
				return await this.rewindInPlace(row)
			case 'revert': {
				// The migration failed, so its run did; it ends first, as an environment runs one run at a time.
				await this.finishRun(row, 'failed')
				const reverted = await this.revertDeploy(row)
				if (reverted.status === 'unsettled') return { kind: 'done', result: 'interrupted' }
				if (reverted.status !== 'succeeded' && reverted.status !== 'replaced') return await close(row)
				// A rewound object waits in `inspect` for the failed instance to go; otherwise `check` waits for an `ok`.
				const deadlineAt = row.target_mode === 'inspect' ? this.replacedDeadline(reverted) : this.deadline(reverted.codeUpdateDelaySeconds)
				return { kind: 'next', row: await this.advance(row, { step: 'check', deadlineAt }) }
			}
			case 'check': {
				// A rewound object stays `inspect` until the failed version's instance is gone, whose next boot would migrate again.
				if (row.target_mode === 'inspect') {
					if ((await this.until(row.deadline_at)) === 'paused') return { kind: 'done', result: 'paused' }
					let fenced = row
					if (claimsNothingMigrated(row)) {
						const absence = await this.migrationAbsence(row, row, row.revert_run_id)
						if (absence.kind === 'refused') return await fail(row, absence.code)
						if (absence.kind !== 'fenced') return { kind: 'done', result: absence.kind }
						if (absence.ledger !== 'absent') return await close(absence.row, absence.ledger === 'applied' ? { candidateRecovered: true } : {})
						fenced = absence.row
					}
					return {
						kind: 'next',
						row: await this.advance(fenced, { step: 'check', targetMode: 'open', generation: await this.allocate(), deadlineAt: this.deadline() }),
					}
				}
				// Only another version's `ok` is the rollback's: the failed version retries its boot and may succeed after all.
				// Without the failed version's id no answer can be told apart, so the wait runs to its deadline.
				const candidate = row.candidate_version
				const answer = await this.newVersion(
					row,
					'revert',
					(ack) => candidate === null ? 'waiting' : ack.version === candidate ? 'recovered' : 'answered',
				)
				if (answer.kind === 'refused') return await fail(row, answer.code)
				if (answer.kind === 'paused') return { kind: 'done', result: 'paused' }
				if (answer.kind === 'answered') {
					// The failed version may have retried its boot and committed unseen while the object was open: `verify` asks its ledger.
					if (claimsNothingMigrated(answer.row) && answer.row.rewind_outcome !== 'rewound') {
						return { kind: 'next', row: await this.advance(answer.row, { step: 'verify', targetMode: 'inspect', generation: await this.allocate() }) }
					}
					return await fail(answer.row, MIGRATION_REVERTED_CODE)
				}
				// The failed version served after all while the rollback deployed: which one serves now is for an operator.
				if (answer.kind === 'recovered') return await close(answer.row, { candidateRecovered: true })
				return await close(answer.row)
			}
			case 'verify': {
				if (row.target_mode === 'inspect') {
					const absence = await this.migrationAbsence(row, row, row.revert_run_id)
					if (absence.kind === 'refused') return await fail(row, absence.code)
					if (absence.kind !== 'fenced') return { kind: 'done', result: absence.kind }
					if (absence.ledger !== 'absent') return await close(absence.row, absence.ledger === 'applied' ? { candidateRecovered: true } : {})
					return { kind: 'next', row: await this.advance(absence.row, { step: 'verify', targetMode: 'open', generation: await this.allocate() }) }
				}
				const published = await this.publish(row, 'open')
				if (published.kind === 'refused') return await fail(row, published.code)
				if (published.kind !== 'acked') return { kind: 'done', result: published.kind }
				return await fail(published.row, MIGRATION_REVERTED_CODE)
			}
			case 'restrict': {
				const published = await this.publish(row, 'closed')
				if (published.kind === 'refused') return await fail(row, published.code)
				if (published.kind !== 'acked') return { kind: 'done', result: published.kind }
				return await fail(published.row, MIGRATION_FAILED_CODE)
			}
		}
	}

	/** Ends a bookmark migration's own run with the migration; a successor without deploys leaves it to the reconciler. */
	private async finishRun(row: DataOperationRow, status: 'succeeded' | 'failed'): Promise<void> {
		if (row.run_id === null || this.deps.deploys === undefined) return
		this.lease.assertHeld()
		await this.deps.deploys.finishRun(this.lease, row.run_id, status)
	}

	/**
	 * Ask `migrate` at the published generation, in `open`, until `judge` takes a 200 of it as the answer, or as the
	 * failed version's own, or the deadline the record holds passes; it asks at least once. Any other answer is the old
	 * version still running, or no answer at all: a 500 of a failed boot that holds no record reads as unreachable. At
	 * `migrate` the new version's `migration_failed` ends the wait; once a rollback was deployed (`revert`), it is the
	 * failing version still answering.
	 */
	private async newVersion(
		start: DataOperationRow,
		stage: 'migrate' | 'revert',
		judge: (ack: OpsMigrateAck) => 'answered' | 'recovered' | 'waiting',
	): Promise<NewVersion> {
		const deadline = start.deadline_at
		if (deadline === null) throw new Error('a bookmark migration waits with no deadline')
		const object = await this.serving()
		let row = start
		for (;;) {
			if (this.deps.passSpent?.() === true) return { kind: 'paused' }
			const published = await this.publish(row, 'open')
			if (published.kind === 'refused') return { kind: 'refused', code: published.code }
			if (published.kind === 'acked') {
				row = published.row
				this.lease.assertHeld()
				const answer = await this.deps.ops.migrate(this.target, { object, generation: row.generation }, this.lease.signal)
				this.lease.assertHeld()
				if (answer.kind === 'ok' && answer.value.generation === row.generation) {
					const judged = judge(answer.value)
					if (judged !== 'waiting') return { kind: judged, row }
				}
				if (answer.kind === 'failed' && stage === 'migrate') return { kind: 'failed', row, failure: answer.failure }
				if (answer.kind === 'stale') return { kind: 'refused', code: 'stale_generation' }
			}
			if (this.now() >= deadline * 1000) return { kind: 'deadline', row }
			await (this.deps.wait ?? abortableWait)(NEW_VERSION_POLL_MS, this.lease.signal)
		}
	}

	/** Waits until `deadline` (unix seconds) passes, or the pass ends. */
	private async until(deadline: number | null): Promise<'due' | 'paused'> {
		if (deadline === null) throw new Error('a bookmark migration waits with no deadline')
		for (;;) {
			const left = deadline * 1000 - this.now()
			if (left <= 0) return 'due'
			if (this.deps.passSpent?.() === true) return 'paused'
			await (this.deps.wait ?? abortableWait)(Math.min(left, NEW_VERSION_POLL_MS), this.lease.signal)
		}
	}

	/** Unix seconds: when the new version's answer is overdue, counted from now, after a deploy that reported `delay`. */
	private deadline(delay?: number): number {
		return Math.ceil(this.now() / 1000) + newVersionDeadlineSeconds(delay)
	}

	/**
	 * Unix seconds: when the failed version's instance is gone after a rollback deploy, counted from now. Only a confirmed
	 * replacement (`replaced`, from the invocation that deployed) shortens it; anything else waits for the deferred update.
	 */
	private replacedDeadline(reverted: RevertDeploy): number {
		return reverted.status === 'replaced' ? Math.ceil(this.now() / 1000) + REPLACED_VERSION_DEADLINE_S : this.deadline(reverted.codeUpdateDelaySeconds)
	}

	private now(): number {
		return (this.deps.clock ?? Date.now)()
	}

	/**
	 * The rollback deploy of a failed bookmark migration: the run the record names, created the first time to redeploy the
	 * last succeeded commit before the migration's own run, then run under this lease with the recorded pointer. As a
	 * restore's deploy: `not_started` when no provider accepted it or there is nothing to redeploy, `unsettled` while no
	 * outcome is known.
	 */
	private async revertDeploy(row: DataOperationRow): Promise<RevertDeploy> {
		const deploys = this.deps.deploys
		if (deploys === undefined) return { status: 'unsettled' }
		let runId = row.revert_run_id
		if (runId === null) {
			runId = uuidv7()
			this.lease.assertWritten(await this.records.nameRevertRun(row.id, runId, this.lease.fence()))
		}
		let run = await this.deps.repositories.runs.getRun(runId)
		this.lease.assertHeld()
		if (run === null) {
			const source = await redeployable(this.deps, this.target, row.run_id ?? undefined)
			this.lease.assertHeld()
			if (source === null) return { status: 'not_started' }
			run = await this.deps.repositories.runs.createRun({ id: runId, appId: row.app_id, env: row.env, ...source, trigger: 'manual', actor: row.actor })
		}
		// Only this invocation's own deploy can confirm the replacement; a run found settled is unconfirmed.
		let deployed: OperationDeployed = { replacedRunning: false }
		if (run.status === 'pending' || run.status === 'running') {
			deployed = await deploys.run(this.lease, runId, {})
			this.lease.assertHeld()
			run = await this.deps.repositories.runs.getRun(runId)
			this.lease.assertHeld()
			if (run === null) throw new Error("a migration's rollback run vanished")
		}
		const delay = deployed.codeUpdateDelaySeconds === undefined ? {} : { codeUpdateDelaySeconds: deployed.codeUpdateDelaySeconds }
		if (run.status === 'succeeded') return { status: deployed.replacedRunning ? 'replaced' : 'succeeded', ...delay }
		if (run.status === 'awaiting_approval' || (run.status === 'failed' && run.external_run_id === null)) return { status: 'not_started' }
		return { status: run.status === 'failed' ? 'failed' : 'unsettled' }
	}

	/**
	 * A side restore (ADR-0070 §9). `list` deploys the clone into the object list and confirms the ops channel reaches it;
	 * an import that copies stored files does so at `copy`, with nothing frozen (ADR-0099); `restrict` publishes the
	 * original `read-only`; `backup` and `verify` take and rehearse the dump at that generation; `import` loads it into the
	 * clone, published `inspect`; `promote` publishes the clone `open` and the original
	 * `inspect` at a new generation; `point` deploys the clone as the serving object; `serve` confirms it booted and that
	 * the original no longer serves, and records `prepare`'s bookmarks; `rewind` restores the original to the target time;
	 * `check` compares its ledger with the clone's, then takes and rehearses a backup of the rewound original, which holds
	 * the rows at the target time. Each deploy's pointer is recorded in the batch that advances the step.
	 * A failure before `serve` confirmed the clone goes to `open` (through `revert` once traffic may have moved), which
	 * opens the original again and fails with the recorded code.
	 */
	private async restoreStep(row: DataOperationRow): Promise<Step> {
		const restore = await this.restoreOf(row)
		const backup = await this.backupOf(row)
		const reopen = async (checkpoint?: BackupCheckpoint): Promise<Step> => ({
			kind: 'next',
			row: await this.advance(row, { step: 'open', targetMode: 'open', generation: await this.allocate() }, checkpoint),
		})
		/** Records why the restore stops, then opens the original again. A recorded failure is never overwritten. */
		const abandon = async (code: string, step: 'open' | 'revert' = 'open'): Promise<Step> => {
			await this.restoreFailed(restore, code)
			if (step === 'open') return await reopen()
			return { kind: 'next', row: await this.advance(row, { step: 'revert' }) }
		}
		switch (row.step) {
			case 'list': {
				if (row.import_dump !== null && row.import_digest !== null) {
					const checked = await this.checkImport(row, row.import_dump, row.import_digest)
					if (checked !== null) return checked
				}
				const objects = await this.objects()
				if (objects.objects.length >= MAX_APPLICATION_OBJECTS) return await this.failed(row, LIST_FAILED_CODE)
				const listed = { serving: objects.object, listed: [...objects.objects, restore.clone] }
				const deployed = await this.restoreDeploy(row, restore, 'list', { object: listed.serving, objects: listed.listed })
				if (deployed === 'unsettled') return { kind: 'done', result: 'interrupted' }
				if (deployed !== 'succeeded') return await this.failed(row, LIST_FAILED_CODE)
				// The ops channel reaches only a listed object, so an answer proves the deployed version lists the clone. A runner
				// that does not forward the pointer leaves it unlisted, and nothing is frozen yet.
				const probe = await this.inspectAnswer(restore.clone)
				if (probe.kind === 'unavailable' && probe.reason === 'channel_refused') return await this.failed(row, OBJECTS_NOT_DEPLOYED_CODE)
				if (probe.kind !== 'ok') return { kind: 'done', result: 'interrupted' }
				// An import's stored files are copied while nothing is frozen yet.
				if (row.files_from_env !== null) return { kind: 'next', row: await this.advance(row, { step: 'copy', objects: listed }) }
				// A successor's fence published `open` at the record's generation, so `read-only` goes out at a new one.
				return {
					kind: 'next',
					row: await this.advance(row, { step: 'restrict', targetMode: 'read-only', generation: await this.allocate(), objects: listed }),
				}
			}
			case 'copy': {
				const copied = await this.copyFiles(row)
				if (copied.kind === 'refused') {
					await this.recordRefusal(row, copied.refusal)
					return await this.failed(row, FILES_REFUSED_CODE, failedBackup(backup, FILES_REFUSED_CODE))
				}
				// Nothing is frozen: the original stays open, and the clone it listed never loads.
				if (copied.kind === 'failed') return await this.failed(row, copied.code, failedBackup(backup, copied.code))
				if (copied.kind !== 'ok') return { kind: 'done', result: copied.kind }
				return {
					kind: 'next',
					row: await this.advance(await this.require(row.id), { step: 'restrict', targetMode: 'read-only', generation: await this.allocate() }),
				}
			}
			case 'restrict': {
				const published = await this.publish(row, 'read-only', restore.original)
				if (published.kind === 'refused') return await this.failed(row, published.code, failedBackup(backup, published.code))
				if (published.kind !== 'acked') return { kind: 'done', result: published.kind }
				return { kind: 'next', row: await this.advance(published.row, { step: 'backup' }) }
			}
			case 'backup': {
				if (backup.state !== 'running') return await reopen()
				const dumped = await this.dump(row, backup)
				if (dumped.kind === 'paused' || dumped.kind === 'interrupted') return { kind: 'done', result: dumped.kind }
				if (dumped.kind === 'failed') return await reopen(failedBackup(backup, dumped.code))
				return { kind: 'next', row: await this.advance(row, { step: 'verify' }) }
			}
			case 'verify': {
				if (backup.state === 'failed') return await reopen()
				if (backup.state === 'succeeded') return { kind: 'next', row: await this.advance(row, { step: 'import' }) }
				const rehearsed = await this.rehearse(row, backup)
				if (rehearsed.kind === 'paused' || rehearsed.kind === 'interrupted') return { kind: 'done', result: rehearsed.kind }
				if (rehearsed.kind === 'failed') return await reopen({ backupId: backup.id, outcome: 'rehearsal_failed', code: rehearsed.code })
				return {
					kind: 'next',
					row: await this.advance(await this.require(row.id), { step: 'import' }, { backupId: backup.id, outcome: 'succeeded' }),
				}
			}
			case 'import': {
				if (restore.failure !== null) return await reopen()
				let imported: DataResult<null>
				if (row.restore_backup !== null) {
					imported = await this.importChosen(row, restore, row.restore_backup)
				} else if (row.import_dump === null) {
					imported = await this.importClone(row, restore, { object: backup.object, dump: backup.dump_id }, backup.parts)
				} else {
					if (row.import_digest === null) throw new Error('an import records no approved digest')
					const held = await this.backupTables(backup)
					if (held.kind === 'interrupted') return { kind: 'done', result: 'interrupted' }
					// A backup whose manifest is not its own proves nothing about what the object holds.
					imported = held.tables === null ? { kind: 'failed', code: IMPORT_FAILED_CODE } : await this.importClone(
						row,
						restore,
						{ object: OPS_IMPORT_OBJECT, dump: row.import_dump },
						null,
						{ digest: row.import_digest, guard: this.rowsGuard(held.tables) },
					)
				}
				if (imported.kind === 'paused' || imported.kind === 'interrupted') return { kind: 'done', result: imported.kind }
				// A refused import does not pass on a retry of the same dump: the original opens again and the clone, which
				// holds the import marker and so never boots, is wiped where it still can be.
				if (imported.kind === 'failed') {
					if (imported.refusal !== undefined) {
						this.lease.assertWritten(await this.records.importRefused(row.id, imported.refusal, this.lease.fence()))
					}
					await this.importStep({ step: 'discard', object: restore.clone, generation: (await this.require(row.id)).generation })
					return await abandon(importFailure(imported.code))
				}
				return {
					kind: 'next',
					row: await this.advance(await this.require(row.id), { step: 'promote', targetMode: 'inspect', generation: await this.allocate() }),
				}
			}
			case 'promote': {
				if (restore.failure !== null) return await reopen()
				const opened = await this.publish(row, 'open', restore.clone)
				if (opened.kind === 'refused') return await abandon(PROMOTE_FAILED_CODE)
				if (opened.kind !== 'acked') return { kind: 'done', result: opened.kind }
				// From here the original never boots again: ordinary traffic it receives is refused until the pointer moves.
				const frozen = await this.publish(opened.row, 'inspect', restore.original)
				if (frozen.kind === 'refused') return await abandon(PROMOTE_FAILED_CODE)
				if (frozen.kind !== 'acked') return { kind: 'done', result: frozen.kind }
				return { kind: 'next', row: await this.advance(frozen.row, { step: 'point' }) }
			}
			case 'point': {
				if (restore.failure !== null) return await reopen()
				const objects = await this.objects()
				const pointed = { serving: restore.clone, listed: objects.objects }
				const deployed = await this.restoreDeploy(row, restore, 'point', { object: pointed.serving, objects: pointed.listed })
				if (deployed === 'unsettled') return { kind: 'done', result: 'interrupted' }
				// No provider accepted it, so traffic never reached the clone and the original opens again.
				if (deployed === 'not_started') return await abandon(POINT_FAILED_CODE)
				// Succeeded, or failed after a provider accepted it: the clone may serve now, which `serve` confirms or refutes.
				return { kind: 'next', row: await this.advance(row, { step: 'serve', targetMode: 'open', objects: pointed }) }
			}
			case 'serve': {
				if (restore.failure !== null) return { kind: 'next', row: await this.advance(row, { step: 'revert' }) }
				if (restore.target_bookmark === null) {
					const pointer = await this.pointedPointer(restore, row.generation)
					if (pointer.kind === 'failed') return await this.failed(row, REWIND_FAILED_CODE)
					if (pointer.kind !== 'ok') return { kind: 'done', result: pointer.kind }
					// Traffic still reaches the original, so the clone served no ordinary request and the original takes it back.
					if (pointer.value.kind === 'original') return await abandon(POINTER_NOT_DEPLOYED_CODE, 'revert')
					if (pointer.value.kind === 'prepared') {
						this.lease.assertWritten(await this.deps.repositories.restores.prepared(restore.operation_id, pointer.value.bookmarks, this.lease.fence()))
					} else if (pointer.value.code !== 'bookmark_unavailable') {
						return await this.failed(row, REWIND_FAILED_CODE)
					} else if (!rewindsNothing(row)) {
						return await this.failed(row, BOOKMARK_UNAVAILABLE_CODE)
					}
					// The object refuses `prepare` for its bookmark only past its `serving_object` check, so the refusal proves the
					// pointer moved as well; a restore that rewinds nothing needs no bookmark, and asks again on a resume.
				}
				// Traffic reaches the clone, so it may hold writes: only its boot answer goes on, and no other answer reverts it,
				// since an earlier instance may have booted and served whatever the current one reports.
				const booted = await this.migrate(row, restore.clone)
				if (booted.kind !== 'ok') return { kind: 'done', result: 'interrupted' }
				// An import, or a restore of a recorded backup, ends once its clone serves: the original keeps what it held, frozen,
				// and nothing is rewound.
				if (rewindsNothing(row)) {
					await this.finish(await this.require(row.id))
					return { kind: 'done', result: 'succeeded' }
				}
				return { kind: 'next', row: await this.advance(row, { step: 'rewind', generation: await this.allocate() }) }
			}
			case 'rewind':
				return await this.rewind(row, restore)
			case 'check': {
				const original = await this.inspectWithRetry(restore.original)
				const clone = original === null ? null : await this.inspectWithRetry(restore.clone)
				if (original === null || clone === null) return { kind: 'done', result: 'interrupted' }
				if (original.maintenance.mode !== 'inspect' || !ledgerWithin(original.migrations, clone.migrations)) {
					return await this.failed(row, UNEXPECTED_SCHEMA_CODE)
				}
				// The rewound original holds the rows as they were at the target time: a consistent backup of it, rehearsed like
				// any other, is how they are read and recovered (ADR-0070 §9 step 7).
				const exported = await this.rewoundBackupOf(row, restore)
				const dumped = await this.dump(row, exported)
				if (dumped.kind === 'paused' || dumped.kind === 'interrupted') return { kind: 'done', result: dumped.kind }
				if (dumped.kind === 'failed') return await this.failed(row, EXPORT_FAILED_CODE, failedBackup(exported, dumped.code))
				const rehearsed = await this.rehearse(row, await this.requireBackup(exported.id))
				if (rehearsed.kind === 'paused' || rehearsed.kind === 'interrupted') return { kind: 'done', result: rehearsed.kind }
				if (rehearsed.kind === 'failed') {
					return await this.failed(row, EXPORT_FAILED_CODE, { backupId: exported.id, outcome: 'rehearsal_failed', code: rehearsed.code })
				}
				await this.finish(await this.require(row.id), { backupId: exported.id, outcome: 'succeeded' })
				return { kind: 'done', result: 'succeeded' }
			}
			case 'revert': {
				// The clone served no ordinary request: it did not boot, or the deployed version never sent traffic to it.
				const objects = await this.objects()
				const reverted = { serving: restore.original, listed: objects.objects }
				const deployed = await this.restoreDeploy(row, restore, 'revert', { object: reverted.serving, objects: reverted.listed })
				if (deployed === 'unsettled') return { kind: 'done', result: 'interrupted' }
				if (deployed !== 'succeeded') return await this.failed(row, REVERT_FAILED_CODE)
				return {
					kind: 'next',
					row: await this.advance(row, { step: 'open', targetMode: 'open', generation: await this.allocate(), objects: reverted }),
				}
			}
			case 'open': {
				if (restore.failure !== null && CLONE_OPENED_CODES.has(restore.failure)) {
					const fenced = await this.publish(row, 'inspect', restore.clone)
					if (fenced.kind === 'refused') return await this.failed(row, fenced.code)
					if (fenced.kind !== 'acked') return { kind: 'done', result: fenced.kind }
				}
				const published = await this.publish(row, 'open', restore.original)
				if (published.kind === 'refused') return await this.failed(row, published.code, failedBackup(backup, published.code))
				if (published.kind !== 'acked') return { kind: 'done', result: published.kind }
				return await this.failed(published.row, reopenedRestoreCode(backup, restore))
			}
			default:
				throw new Error(`a restore has no step ${row.step}`)
		}
	}

	/**
	 * A resumed restore's fence: each of its objects is published, at the record's new generation, in the mode its step
	 * holds it in (`restoreModes`), so a step never runs over a mode a predecessor left half-published.
	 */
	private async restoreFence(start: DataOperationRow): Promise<Published> {
		const restore = await this.restoreOf(start)
		const objects = await this.objects()
		let row = start
		for (const [object, mode] of restoreModes(row.step, restore, objects)) {
			const published = await this.publish(row, mode, object)
			if (published.kind !== 'acked') return published
			row = published.row
		}
		return { kind: 'acked', row }
	}

	/**
	 * A recovery that opens past a restore (ADR-0070 §9) keeps the object that may hold writes, once it knows traffic goes
	 * there. The clone, once a provider accepted the pointer deploy, the restore did not record that the clone served no
	 * request, and `prepare` proves the pointer moved off the original (or `serve` recorded that it did); then the
	 * original stays `inspect`. The clone's boot is not awaited: one that fails is a broken deploy, which an ordinary
	 * deploy of a fixed version repairs. A `prepare` refused as `serving_object` past the pointer deploy's deadline keeps the original instead. The original is pointed back first by a deploy wherever traffic may have moved, with the clone fenced
	 * `inspect`. A deploy without an outcome or an unclear answer leaves the recovery interrupted. The pointer is recorded
	 * in the batch that moves the recovery to `open`.
	 */
	private async recoverRestore(row: DataOperationRow, interrupted: DataOperationRow): Promise<Step> {
		const restore = await this.restoreOf(interrupted)
		const objects = await this.objects()
		const point = await this.restoreRunOf(restore, 'point')
		const revert = await this.restoreRunOf(restore, 'revert')
		if (point?.status === 'pending' || point?.status === 'running' || revert?.status === 'pending' || revert?.status === 'running') {
			return { kind: 'done', result: 'interrupted' }
		}
		const pointAccepted = point !== null && !changedNothing(point) && (point.status === 'succeeded' || point.external_run_id !== null)
		let current = row
		if (pointAccepted && restore.failure === null) {
			const listed = objects.objects.includes(restore.clone) ? objects.objects : [...objects.objects, restore.clone]
			const published = await this.publishEach(current, [[restore.original, 'inspect'], [restore.clone, 'open']])
			if (published.kind !== 'ok') return published.step
			current = published.row
			// `serve` recorded the bookmarks only once `prepare` proved the pointer moved.
			let onOriginal = false
			if (restore.target_bookmark === null) {
				const pointer = await this.pointedPointer(restore, current.generation)
				if (pointer.kind !== 'ok') return { kind: 'done', result: pointer.kind === 'paused' ? 'paused' : 'interrupted' }
				onOriginal = pointer.value.kind === 'original'
			}
			if (!onOriginal) return await this.settleRecovery(current, { serving: restore.clone, listed })
			// The original still serves: a new generation takes back the modes this one published.
			current = await this.advance(current, { step: current.step, generation: await this.allocate() })
		}
		const kept = { serving: restore.original, listed: objects.objects }
		if (revert?.status !== 'succeeded' && (objects.object !== restore.original || pointAccepted)) {
			// A deploy back that failed before this recovery is not read again: the recovery starts one of its own.
			const replaces = revert?.status === 'failed' && revert.id < row.id ? revert.id : null
			const deployed = await this.restoreDeploy(current, restore, 'revert', { object: kept.serving, objects: kept.listed }, replaces)
			if (deployed === 'unsettled') return { kind: 'done', result: 'interrupted' }
			if (deployed !== 'succeeded') return await this.failed(current, REVERT_FAILED_CODE)
		}
		const modes: readonly (readonly [string, OpsMode])[] = objects.objects.includes(restore.clone)
			? [[restore.clone, 'inspect'], [restore.original, 'open']]
			: [[restore.original, 'open']]
		const published = await this.publishEach(current, modes)
		if (published.kind !== 'ok') return published.step
		return await this.settleRecovery(published.row, kept)
	}

	/** Publish each object's mode at the record's generation, in order; the step to stop at when one is not acknowledged. */
	private async publishEach(
		start: DataOperationRow,
		modes: readonly (readonly [string, OpsMode])[],
	): Promise<{ readonly kind: 'ok'; readonly row: DataOperationRow } | { readonly kind: 'stop'; readonly step: Step }> {
		let row = start
		for (const [object, mode] of modes) {
			const published = await this.publish(row, mode, object)
			if (published.kind === 'refused') return { kind: 'stop', step: await this.failed(row, published.code) }
			if (published.kind !== 'acked') return { kind: 'stop', step: { kind: 'done', result: published.kind } }
			row = published.row
		}
		return { kind: 'ok', row }
	}

	/** The recovery records `objects` as the pointer in the batch that moves it to `open`, then retires the chain. */
	private async settleRecovery(row: DataOperationRow, objects: { readonly serving: string; readonly listed: readonly string[] }): Promise<Step> {
		const settled = await this.advance(row, { step: 'open', targetMode: 'open', objects })
		await this.retireChain(settled, openedPastCode(settled))
		await this.retireOpenedPast(settled)
		await this.finish(settled)
		return { kind: 'done', result: 'succeeded' }
	}

	/** The run one of a restore's deploys names, `null` before it was named or created. */
	private async restoreRunOf(restore: RestoreRow, deploy: RestoreDeploy): Promise<RunRow | null> {
		const runId = restoreRun(restore, deploy)
		if (runId === null) return null
		const run = await this.deps.repositories.runs.getRun(runId)
		this.lease.assertHeld()
		return run
	}

	/**
	 * One of a restore's deploys, from the record: the run it names, created the first time to redeploy what the
	 * environment runs now, then run under this lease with `objects` as the pointer. `replaces` is a failed run it named
	 * that a new one takes the place of. `not_started`: no provider accepted it, it reported changing nothing, or there was
	 * nothing to redeploy; `unsettled`: no outcome yet, or no deploys to run it with.
	 */
	private async restoreDeploy(
		row: DataOperationRow,
		restore: RestoreRow,
		deploy: RestoreDeploy,
		objects: ApplicationObjects,
		replaces: string | null = null,
		moved: Pick<DeployPointer, 'filesLocation' | 'moved'> = {},
	): Promise<'succeeded' | 'failed' | 'not_started' | 'unsettled'> {
		const deploys = this.deps.deploys
		if (deploys === undefined) return 'unsettled'
		let runId = restoreRun(restore, deploy)
		if (runId === null || runId === replaces) {
			runId = uuidv7()
			this.lease.assertWritten(await this.deps.repositories.restores.nameRun(restore.operation_id, deploy, runId, replaces, this.lease.fence()))
		}
		let run = await this.deps.repositories.runs.getRun(runId)
		this.lease.assertHeld()
		if (run === null) {
			const source = await redeployable(this.deps, this.target)
			this.lease.assertHeld()
			if (source === null) return 'not_started'
			run = await this.deps.repositories.runs.createRun({ id: runId, appId: row.app_id, env: row.env, ...source, trigger: 'manual', actor: row.actor })
		}
		if (run.status === 'pending' || run.status === 'running') {
			// The listing's version verifies the freeze backup and the clone; the pointer's only the backup of a rewound original.
			const verifies = deploy === 'list' || (deploy === 'point' && !rewindsNothing(row))
			await deploys.run(this.lease, runId, { objects, ...moved, ...(verifies ? { verifiesDump: true } : {}) })
			this.lease.assertHeld()
			run = await this.deps.repositories.runs.getRun(runId)
			this.lease.assertHeld()
			if (run === null) throw new Error("a restore's run vanished")
		}
		if (run.status === 'succeeded') return 'succeeded'
		// A parked run waits for a human and no provider has it.
		if (run.status === 'awaiting_approval' || changedNothing(run)) return 'not_started'
		return run.status === 'failed' ? 'failed' : 'unsettled'
	}

	/**
	 * Load the recorded backup a restore names into the clone instead of the freeze backup (ADR-0070 §9), while it is not
	 * expired: its manifest is read again and held to what Control recorded of the export and to the digest verified at
	 * the start, which every importer step names, so the importer loads that manifest or nothing. One that no longer
	 * describes its backup, or another digest, fails the import as a refused load would.
	 */
	private async importChosen(row: DataOperationRow, restore: RestoreRow, id: string): Promise<DataResult<null>> {
		const digest = row.restore_backup_digest
		if (digest === null) throw new Error('a restore of a backup records no verified digest')
		const chosen = await this.requireBackup(id)
		if (backupExpired(chosen, Math.floor(this.now() / 1000))) return { kind: 'failed', code: RESTORE_BACKUP_EXPIRED_CODE }
		const described = await this.describedBackup(chosen)
		if (described.kind === 'interrupted') return described
		if (described.manifest === null) return { kind: 'failed', code: IMPORT_FAILED_CODE }
		if (opsImportDigest(described.manifest) !== digest) return { kind: 'failed', code: IMPORT_MISMATCH_CODE }
		return await this.importClone(row, restore, { object: chosen.object, dump: chosen.dump_id }, chosen.parts, { digest })
	}

	/**
	 * Load a dump into the clone (ADR-0070 §6): the original's backup, holding `parts` parts, or a dump whose manifest
	 * Control verified, every step naming its `digest`: an import's upload (ADR-0099), whose `begin` asks what the
	 * migrations wrote, held to `guard` before any part loads, or a restored backup. Fenced `inspect` at the record's
	 * generation. Each answered step is recorded on the restore, and an interrupted import goes on from the step it had not
	 * answered, which the importer repeats. One with nothing recorded, also one an older Control drove, starts at `begin`,
	 * whose `not_fresh` after a `complete` with a lost answer is answered by the completion receipt.
	 */
	private async importClone(
		row: DataOperationRow,
		restore: RestoreRow,
		source: { readonly object: string; readonly dump: string },
		parts: number | null,
		verified?: { readonly digest: string; readonly guard?: (seeded: readonly OpsSeededTable[] | undefined) => ImportRefusal | null },
	): Promise<DataResult<null>> {
		const fenced = await this.publish(row, 'inspect', restore.clone)
		if (fenced.kind === 'refused') return { kind: 'failed', code: fenced.code }
		if (fenced.kind !== 'acked') return fenced
		const scope = { object: restore.clone, generation: fenced.row.generation, source, ...(verified === undefined ? {} : { digest: verified.digest }) }
		const complete = async (): Promise<DataResult<null>> => {
			const completed = await this.importStep({ ...scope, step: 'complete' })
			if (completed.kind !== 'ok') return completed
			if (completed.value.step !== 'complete' || completed.value.source.dump !== source.dump) return invalidAnswer()
			return { kind: 'ok', value: null }
		}
		const record = async (progress: ImportProgress): Promise<ImportProgress> => {
			this.lease.assertWritten(await this.deps.repositories.restores.imported(restore.operation_id, progress, this.lease.fence()))
			return progress
		}
		let progress = readImportProgress(restore)
		if (progress === null) {
			const guard = verified?.guard
			const begun = await this.importStep({ ...scope, step: 'begin', ...(guard === undefined ? {} : { seeded: true }) })
			if (begun.kind === 'failed' && begun.code === 'not_fresh') {
				const completed = await complete()
				// No completion receipt: the clone holds tables an import did not load, which is `begin`'s refusal.
				return completed.kind === 'failed' && completed.code === 'no_import' ? begun : completed
			}
			if (begun.kind !== 'ok') return begun
			if (begun.value.step !== 'begin' || (parts !== null && begun.value.parts !== parts)) return invalidAnswer()
			const refused = guard?.(begun.value.seeded) ?? null
			if (refused !== null) return { kind: 'failed', code: refused.code, refusal: refused }
			progress = await record({ step: 'part', parts: begun.value.parts, part: 0, deferred: [], cursor: null })
		}
		while (progress.step === 'part') {
			const part = progress.part + 1
			if (part > progress.parts) {
				progress = await record({ ...progress, step: 'link', part: 0 })
				break
			}
			const loaded = await this.importStep({ ...scope, step: 'part', part })
			if (loaded.kind !== 'ok') return loaded
			if (loaded.value.step !== 'part' || loaded.value.part !== part) return invalidAnswer()
			progress = await record({ ...progress, part, deferred: loaded.value.deferred > 0 ? [...progress.deferred, part] : progress.deferred })
		}
		while (progress.step === 'link') {
			const linkedTo = progress.part
			const part = progress.deferred.find((deferred) => deferred > linkedTo)
			if (part === undefined) {
				progress = await record({ ...progress, step: 'verify' })
				break
			}
			const linked = await this.importStep({ ...scope, step: 'link', part })
			if (linked.kind !== 'ok') return linked
			if (linked.value.step !== 'link' || linked.value.part !== part) return invalidAnswer()
			progress = await record({ ...progress, part })
		}
		while (progress.step === 'verify') {
			const cursor = progress.cursor === null ? null : recordedVerify(progress.cursor).next
			const verified = await this.importStep({ ...scope, step: 'verify', cursor })
			if (verified.kind !== 'ok') return verified
			if (verified.value.step !== 'verify') return invalidAnswer()
			const step = verified.value.next === null ? 'complete' : 'verify'
			progress = await record({ ...progress, step, cursor: JSON.stringify(verified.value) })
		}
		return await complete()
	}

	/**
	 * Rewind the original (ADR-0070 §9 step 6), from the record, once `serve` recorded `prepare`'s bookmarks: fence it
	 * `inspect` at the record's generation, then arm until `verify` finds the sentinel gone.
	 */
	private async rewind(start: DataOperationRow, initial: RestoreRow): Promise<Step> {
		const fenced = await this.publish(start, 'inspect', initial.original)
		if (fenced.kind === 'refused') return await this.failed(start, REWIND_FAILED_CODE)
		if (fenced.kind !== 'acked') return { kind: 'done', result: fenced.kind }
		const row = fenced.row
		const target = initial.target_bookmark
		if (target === null) throw new Error('a restore reached its rewind without recorded bookmarks')
		const restores = this.deps.repositories.restores
		const rewound = await this.armUntilRewound({ object: initial.original, generation: row.generation, sentinel: row.id, target }, initial.arms, {
			arms: async () => (await this.restoreOf(row)).arms,
			arming: async (arms) => await restores.arming(initial.operation_id, arms, this.lease.fence()),
			armed: async (undo) => await restores.armed(initial.operation_id, undo, this.lease.fence()),
		})
		switch (rewound.kind) {
			case 'rewound':
				return { kind: 'next', row: await this.advance(row, { step: 'check' }) }
			case 'arm_failed':
				return await this.failed(row, rewound.code === 'bookmark_unavailable' ? BOOKMARK_UNAVAILABLE_CODE : REWIND_FAILED_CODE)
			case 'failed':
				return await this.failed(row, rewound.code)
			default:
				return rewound
		}
	}

	/**
	 * The in-place rewind of a bookmark migration that committed and never booted (ADR-0070 §9): fence the serving object
	 * `inspect` at the record's generation; `prepare` with the migration record, its bookmarks recorded before anything
	 * is armed; then arm until `verify` finds the sentinel gone, which also marks the record `rewound`. Every refusal
	 * before an `arm` was sent rewound nothing, and takes the branch for a record it cannot rewind (ADR-0069 §3). A rewind
	 * that fails once an `arm` was sent leaves the object `inspect` for an operator: an armed object restores at its next
	 * reset, which would discard what an opened one wrote.
	 */
	private async rewindInPlace(start: DataOperationRow): Promise<Step> {
		const record = start.rewind_record
		if (record === null) throw new Error('an in-place rewind names no migration record')
		const fenced = await this.publish(start, 'inspect')
		if (fenced.kind === 'refused') return await this.failed(start, fenced.code)
		if (fenced.kind !== 'acked') return { kind: 'done', result: fenced.kind }
		const row = fenced.row
		const object = await this.serving()
		const sentinel = row.id
		let target = row.rewind_target
		if (target === null) {
			const prepared = await this.restoreRequest({ step: 'prepare', object, generation: row.generation, sentinel, record })
			if (prepared.kind === 'failed') {
				return isDataRefusal(prepared.code)
					? await this.cannotRewind(row, prepared.code)
					: await this.failed(row, REWIND_FAILED_CODE)
			}
			if (prepared.kind !== 'ok') return { kind: 'done', result: prepared.kind }
			if (prepared.value.step !== 'prepare') return await this.failed(row, 'invalid_answer')
			const bookmarks = { current: prepared.value.current, target: prepared.value.target }
			this.lease.assertWritten(await this.records.rewindPrepared(row.id, bookmarks, this.lease.fence()))
			target = bookmarks.target
		}
		const rewound = await this.armUntilRewound({ object, generation: row.generation, sentinel, target, record }, row.rewind_arms, {
			arms: async () => (await this.require(row.id)).rewind_arms,
			arming: async (arms) => await this.records.rewindArming(row.id, arms, this.lease.fence()),
			armed: async (undo) => await this.records.rewindArmed(row.id, undo, this.lease.fence()),
			verified: async (arms) => await this.records.rewindVerified(row.id, arms, this.lease.fence()),
		})
		switch (rewound.kind) {
			case 'rewound':
				return { kind: 'next', row: await this.advance(row, { step: 'revert', rewind: { outcome: 'rewound' } }) }
			case 'arm_failed':
				if (!rewound.armedBefore && isDataRefusal(rewound.code)) return await this.cannotRewind(row, rewound.code)
				return await this.failed(row, REWIND_FAILED_CODE)
			case 'failed':
				return await this.failed(row, rewound.code)
			default:
				return rewound
		}
	}

	/**
	 * ADR-0069 §3's branch for a record it cannot rewind: nothing was rewound. Without a `dataLoss` line the rollback deploy
	 * alone, since the runner tolerates a ledger ahead of the code; with one, `closed` for an operator.
	 */
	private async cannotRewind(row: DataOperationRow, refusal: string): Promise<Step> {
		const change = { generation: await this.allocate(), rewind: { outcome: 'refused', refusal } } satisfies Partial<DataOperationAdvance>
		if (row.data_loss === 1) return { kind: 'next', row: await this.advance(row, { step: 'restrict', targetMode: 'closed', ...change }) }
		return { kind: 'next', row: await this.advance(row, { step: 'revert', targetMode: 'open', ...change }) }
	}

	/**
	 * Arm the restore of `target` and verify it (ADR-0070 §9 step 6), for a side restore and an in-place rewind alike: each
	 * `arm` counted before it is sent, sent once, and a `verify` after it, since its answer may be lost to the reset. A
	 * recorded `arm` is verified before another is sent, so nothing arms blindly. An absent sentinel is the restore; a
	 * present one arms again, at most `MAX_ARMS` times. `armedBefore` says whether an `arm` went out before the one that
	 * failed.
	 */
	private async armUntilRewound(
		rewind: { readonly object: string; readonly generation: number; readonly sentinel: string; readonly target: string; readonly record?: string },
		initialArms: number,
		recorded: {
			readonly arms: () => Promise<number>
			readonly arming: (arms: number) => Promise<boolean>
			readonly armed: (undo: string) => Promise<boolean>
			/** Records a `present` answer for arms a transition acknowledged since proved reset; absent for a side restore. */
			readonly verified?: (arms: number) => Promise<boolean>
		},
	): Promise<Rewound> {
		const { object, generation, sentinel, target, record } = rewind
		const named = record === undefined ? {} : { record }
		let arms = initialArms
		// The caller fenced the object before this call, so the first `verify` observes the session after each earlier reset.
		let proven = initialArms
		for (;;) {
			if (arms > 0) {
				const verified = await this.restoreRequest({ step: 'verify', object, sentinel, ...named })
				if (verified.kind === 'failed') return { kind: 'failed', code: REWIND_FAILED_CODE }
				if (verified.kind !== 'ok') return { kind: 'done', result: verified.kind }
				if (verified.value.step !== 'verify') return { kind: 'failed', code: 'invalid_answer' }
				if (verified.value.sentinel === 'absent') return { kind: 'rewound' }
				if (arms <= proven && recorded.verified !== undefined) this.lease.assertWritten(await recorded.verified(arms))
				proven = 0
				if (arms >= MAX_ARMS) return { kind: 'failed', code: REWIND_FAILED_CODE }
			}
			this.lease.assertWritten(await recorded.arming(arms))
			const armed = await this.restoreRequest({ step: 'arm', object, generation, sentinel, target, ...named })
			if (armed.kind === 'failed') return { kind: 'arm_failed', code: armed.code, armedBefore: arms > 0 }
			if (armed.kind === 'paused') return { kind: 'done', result: 'paused' }
			// A lost answer is the expected one: the object resets right after it answers, and `verify` decides.
			if (armed.kind === 'ok' && armed.value.step === 'arm') this.lease.assertWritten(await recorded.armed(armed.value.undo))
			await (this.deps.wait ?? abortableWait)(RESET_GRACE_MS, this.lease.signal)
			arms = await recorded.arms()
		}
	}

	/**
	 * Where ordinary traffic goes, from `prepare` on the original at `generation` with the restore's sentinel, so a repeated
	 * one answers what the first kept. The original refuses `serving_object` while the deployed version sends ordinary
	 * traffic to it, before anything else the step checks, so any other answer of the step proves the pointer moved off
	 * it. `prepare` itself writes only the sentinel. A lost answer repeats it; a stale or unusable one fails it.
	 */
	private async pointer(restore: RestoreRow, generation: number): Promise<DataResult<Pointer>> {
		const request: OpsRestoreRequest = { step: 'prepare', object: restore.original, generation, sentinel: restore.operation_id, at: restore.at }
		for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
			if (this.deps.passSpent?.() === true) return { kind: 'paused' }
			this.lease.assertHeld()
			const answer = await this.deps.ops.restore(this.target, request, this.lease.signal)
			this.lease.assertHeld()
			if (answer.kind === 'refused') {
				const code = answer.refusal.refused
				return { kind: 'ok', value: code === 'serving_object' ? { kind: 'original' } : { kind: 'refused', code } }
			}
			if (answer.kind === 'ok') {
				if (answer.value.step !== 'prepare') return invalidAnswer()
				return { kind: 'ok', value: { kind: 'prepared', bookmarks: { current: answer.value.current, target: answer.value.target } } }
			}
			if (answer.kind === 'stale') return { kind: 'failed', code: 'stale_generation' }
			if (answer.reason !== 'unreachable') return { kind: 'failed', code: answer.reason }
		}
		return { kind: 'interrupted' }
	}

	/**
	 * `pointer` after the pointer deploy. The original's running instance keeps the replaced version, which still names it
	 * the serving object, for up to the deferred code update: only an answer past that deadline refutes the deploy.
	 */
	private async pointedPointer(restore: RestoreRow, generation: number): Promise<DataResult<Pointer>> {
		const runId = restoreRun(restore, 'point')
		const run = runId === null ? null : await this.deps.repositories.runs.getRun(runId)
		this.lease.assertHeld()
		const deadline = (run?.finished_at ?? Math.floor(this.now() / 1000)) + NEW_VERSION_DEADLINE_S
		for (;;) {
			const pointer = await this.pointer(restore, generation)
			if (pointer.kind !== 'ok' || pointer.value.kind !== 'original' || this.now() >= deadline * 1000) return pointer
			if (this.deps.passSpent?.() === true) return { kind: 'paused' }
			await (this.deps.wait ?? abortableWait)(NEW_VERSION_POLL_MS, this.lease.signal)
		}
	}

	/** The object's answer to `inspect`, repeating a lost one. */
	private async inspectAnswer(object: string): Promise<OpsAnswer<OpsInspection>> {
		let answer = await this.inspect(object)
		for (let attempt = 1; attempt < ATTEMPTS && answer.kind === 'unavailable' && answer.reason === 'unreachable'; attempt++) {
			answer = await this.inspect(object)
		}
		return answer
	}

	/** The object's view, repeating a lost answer; `null` when no answer came. */
	private async inspectWithRetry(object: string): Promise<OpsView | null> {
		const answer = await this.inspectAnswer(object)
		return answer.kind === 'ok' ? answer.value.view : null
	}

	/** The relocation `operation` records, written with the operation itself. */
	private async relocationOf(operation: DataOperationRow): Promise<RelocationRow> {
		const found = await this.deps.repositories.relocations.get(operation.id)
		this.lease.assertHeld()
		if (found === null) throw new Error('a relocate operation has no relocation record')
		return found
	}

	/**
	 * A files bucket relocation (ADR-0070 §12). `create` makes the new bucket at the hint and checks where it sits; `scan`
	 * refuses an object `copy` cannot take and copies one object for real, before anything is frozen; `restrict` publishes
	 * the serving object `closed` and every other listed one `inspect`; `copy` copies the old bucket object by object;
	 * `verify` compares both key by key; `point` deploys what runs now bound to the new bucket; `confirm` reads the binding,
	 * records the pointer with it and waits until no instance of the replaced version runs; `seal` makes the old bucket
	 * serve nothing to a version that binds it again; `open` checks the binding against the pointer and opens. A failure
	 * once frozen and before the pointer moved goes to `open` on the old bucket and fails there.
	 */
	private async relocateStep(row: DataOperationRow): Promise<Step> {
		const files = this.deps.files
		if (files === undefined) return { kind: 'done', result: 'interrupted' }
		const relocation = await this.relocationOf(row)
		/**
		 * Records why the relocation stops, then opens the environment on the bucket the pointer names. A recorded failure is
		 * never overwritten.
		 */
		const reopen = async (code?: string, refusal?: FilesRefusal): Promise<Step> => {
			if (refusal !== undefined) await this.recordRefusal(row, refusal)
			if (code !== undefined && relocation.failure === null) {
				this.lease.assertWritten(await this.deps.repositories.relocations.failed(relocation.operation_id, code, this.lease.fence()))
			}
			return { kind: 'next', row: await this.advance(row, { step: 'open', targetMode: 'open', generation: await this.allocate() }) }
		}
		/** Fails with the environment as the step left it: open before the freeze, closed once the deploy may bind the new bucket. */
		const refused = async (code: string, refusal: FilesRefusal): Promise<Step> => {
			await this.recordRefusal(row, refusal)
			return await this.failed(row, code)
		}
		if (relocation.failure !== null && row.step !== 'open') return await reopen()
		switch (row.step) {
			case 'create': {
				const created = await this.files((signal) => files.create(relocation.target_bucket, relocation.target_location, signal))
				if (created.kind === 'refused') return await refused(FILES_REFUSED_CODE, created.refusal)
				if (created.kind !== 'ok') return { kind: 'done', result: 'interrupted' }
				const located = await this.files((signal) => files.location(relocation.target_bucket, signal))
				if (located.kind === 'refused') return await refused(FILES_REFUSED_CODE, located.refusal)
				if (located.kind !== 'ok') return { kind: 'done', result: 'interrupted' }
				// Nothing is frozen yet: the environment stays open on the bucket it binds.
				if (located.value !== relocation.target_location) return await this.failed(row, RELOCATION_LOCATION_MISMATCH_CODE)
				return { kind: 'next', row: await this.advance(row, { step: 'scan' }) }
			}
			case 'scan': {
				const scanned = await this.walkSource(relocation, files, 'scan')
				if (scanned.kind === 'refused') return await refused(FILES_REFUSED_CODE, scanned.refusal)
				if (scanned.kind === 'failed') return await this.failed(row, scanned.code)
				if (scanned.kind !== 'ok') return { kind: 'done', result: scanned.kind }
				const probed = await this.probeCopy(relocation, files)
				if (probed.kind === 'refused') return await refused(FILES_REFUSED_CODE, probed.refusal)
				if (probed.kind === 'failed') return await this.failed(row, probed.code)
				if (probed.kind !== 'ok') return { kind: 'done', result: probed.kind }
				return { kind: 'next', row: await this.advance(row, { step: 'restrict', targetMode: 'closed', generation: await this.allocate() }) }
			}
			case 'restrict': {
				const objects = await this.objects()
				// `inspect` serves no traffic either, and an object that holds a half-loaded import refuses to leave it.
				const modes = objects.objects.map((object): readonly [string, OpsMode] => [object, object === objects.object ? 'closed' : 'inspect'])
				const published = await this.publishEach(row, modes)
				if (published.kind !== 'ok') return published.step
				return { kind: 'next', row: await this.advance(published.row, { step: 'copy' }) }
			}
			case 'copy': {
				const copied = await this.walkSource(relocation, files, 'copy')
				if (copied.kind === 'refused') return await reopen(FILES_REFUSED_CODE, copied.refusal)
				if (copied.kind === 'failed') return await reopen(copied.code)
				if (copied.kind !== 'ok') return { kind: 'done', result: copied.kind }
				return { kind: 'next', row: await this.advance(row, { step: 'verify' }) }
			}
			case 'verify': {
				const verified = await this.verifyCopy(relocation, files)
				if (verified.kind === 'refused') return await reopen(FILES_REFUSED_CODE, verified.refusal)
				if (verified.kind === 'failed') return await reopen(verified.code)
				if (verified.kind !== 'ok') return { kind: 'done', result: verified.kind }
				return { kind: 'next', row: await this.advance(row, { step: 'point' }) }
			}
			case 'point': {
				const deployed = await this.relocationDeploy(row, relocation)
				if (deployed === 'unsettled') return { kind: 'done', result: 'interrupted' }
				// No provider accepted it, so the version running still binds the old bucket.
				if (deployed === 'not_started') return await reopen(POINT_FAILED_CODE)
				if (deployed === 'replaced') {
					this.lease.assertWritten(await this.deps.repositories.relocations.deployed(relocation.operation_id, true, this.lease.fence()))
				}
				// Succeeded, or failed after a provider accepted it: `confirm` reads which bucket the deployed version binds.
				return { kind: 'next', row: await this.advance(row, { step: 'confirm' }) }
			}
			case 'confirm': {
				let current = row
				if (current.deadline_at === null) {
					const bound = await this.files((signal) => files.bound(this.target, signal))
					// The deployed version may bind either bucket: the environment stays closed.
					if (bound.kind === 'refused') return await refused(FILES_REFUSED_CLOSED_CODE, bound.refusal)
					if (bound.kind !== 'ok') return { kind: 'done', result: 'interrupted' }
					// An older runner drops the location and deploys the old bucket, which still holds everything.
					if (bound.value === relocation.source_bucket) return await reopen(BUCKET_NOT_BOUND_CODE)
					if (bound.value !== relocation.target_bucket) return await this.failed(row, UNEXPECTED_BUCKET_CODE)
					const wait = relocation.replaced_running === 1 ? REPLACED_VERSION_DEADLINE_S : NEW_VERSION_DEADLINE_S
					current = await this.advance(row, {
						step: 'confirm',
						deadlineAt: Math.ceil(this.now() / 1000) + wait,
						filesLocation: relocation.target_location,
					})
				}
				// An instance of the replaced version may still bind the old bucket until the deadline.
				if ((await this.until(current.deadline_at)) === 'paused') return { kind: 'done', result: 'paused' }
				return { kind: 'next', row: await this.advance(current, { step: 'seal', generation: await this.allocate() }) }
			}
			case 'seal': {
				for (const object of (await this.objects()).objects) {
					const sealed = await this.files((signal) => files.seal(relocation.source_bucket, object, row.generation, signal))
					// The pointer moved: the environment opens on the new bucket, the old one unsealed for a person to delete.
					if (sealed.kind === 'refused') return await reopen(SEAL_REFUSED_CODE, sealed.refusal)
					if (sealed.kind !== 'ok') return { kind: 'done', result: 'interrupted' }
				}
				return { kind: 'next', row: await this.advance(row, { step: 'open', targetMode: 'open', generation: await this.allocate() }) }
			}
			case 'open': {
				const stopped = await this.unexpectedBinding(row, files)
				if (stopped !== null) return stopped
				const published = await this.publish(row, 'open')
				if (published.kind === 'refused') return await this.failed(row, published.code)
				if (published.kind !== 'acked') return { kind: 'done', result: published.kind }
				if (relocation.failure !== null) return await this.failed(published.row, relocation.failure)
				await this.finish(published.row)
				return { kind: 'done', result: 'succeeded' }
			}
			default:
				throw new Error(`a relocation has no step ${row.step}`)
		}
	}

	/** The records of a move `operation` drives (ADR-0113 §5); `null` for a files bucket relocation. */
	private async moveOf(operation: DataOperationRow): Promise<Move | null> {
		const relocation = await this.relocationOf(operation)
		if (relocation.source_objects === null) return null
		return { relocation, restore: await this.restoreOf(operation), listed: relocation.source_objects.split(',') }
	}

	/** The move `row` drives, itself or as a recovery of it; `null` for anything else. */
	private async moveUnder(row: DataOperationRow): Promise<Move | null> {
		if (row.kind === 'relocate') return await this.moveOf(row)
		if (row.kind !== 'recovery' || row.recovers_operation_id === null) return null
		const operation = await this.recovered(row.recovers_operation_id)
		return operation.kind === 'relocate' ? await this.moveOf(operation) : null
	}

	/**
	 * A move into a jurisdiction (ADR-0113 §5). `create` and `scan` prepare the bucket there while the environment is open.
	 * `restrict` freezes the object `read-only`; `backup` dumps and rehearses it; `copy` and `verify` take the files, the
	 * dump among them. `point` first writes `inspect` for the serving name into the new bucket, since an object without a
	 * published mode is open, and the object of that name there is empty; then it deploys what runs now, bound to the new
	 * bucket and to objects in the jurisdiction. `confirm` reads the binding and waits until nothing runs the replaced
	 * version. `import` loads the dump into the clone there; `promote`, `deploy` and `serve` move ordinary traffic to it, as a
	 * restore's do. `seal` makes the old bucket serve nothing. A failure before `point` opens the environment where it is; one
	 * after it deploys the environment back (`revert`), waits (`check`) and opens it there. What lies outside is only read.
	 */
	private async moveStep(row: DataOperationRow, move: Move): Promise<Step> {
		const files = this.deps.files
		if (files === undefined) return { kind: 'done', result: 'interrupted' }
		const { relocation, restore } = move
		const record = async (code: string): Promise<void> => {
			if (relocation.failure !== null) return
			this.lease.assertWritten(await this.deps.repositories.relocations.failed(relocation.operation_id, code, this.lease.fence()))
		}
		/** Stops before the switch: the environment opens where it is. */
		const reopen = async (code: string, refusal?: FilesRefusal): Promise<Step> => {
			if (refusal !== undefined) await this.recordRefusal(row, refusal)
			await record(code)
			return { kind: 'next', row: await this.advance(row, { step: 'open', targetMode: 'open', generation: await this.allocate() }) }
		}
		/** Stops after it: the environment goes back where it was. */
		const back = async (code: string): Promise<Step> => {
			await record(code)
			return { kind: 'next', row: await this.advance(row, { step: 'revert', targetMode: 'closed' }) }
		}
		const refused = async (refusal: FilesRefusal): Promise<Step> => {
			await this.recordRefusal(row, refusal)
			return await this.failed(row, FILES_REFUSED_CODE)
		}
		if (relocation.failure !== null) {
			if (MOVE_SWITCHED.has(row.step)) return await back(relocation.failure)
			if (row.step === 'copy' || row.step === 'verify' || row.step === 'backup' || row.step === 'point') return await reopen(relocation.failure)
		}
		switch (row.step) {
			case 'create': {
				const created = await this.files((signal) => files.create(relocation.target_bucket, relocation.target_location, signal))
				if (created.kind === 'refused') return await refused(created.refusal)
				if (created.kind !== 'ok') return { kind: 'done', result: 'interrupted' }
				const located = await this.files((signal) => files.location(relocation.target_bucket, signal))
				if (located.kind === 'refused') return await refused(located.refusal)
				if (located.kind !== 'ok') return { kind: 'done', result: 'interrupted' }
				if (located.value !== relocation.target_location) return await this.failed(row, RELOCATION_LOCATION_MISMATCH_CODE)
				return { kind: 'next', row: await this.advance(row, { step: 'scan' }) }
			}
			case 'scan': {
				for (const step of [() => this.walkSource(relocation, files, 'scan'), () => this.probeCopy(relocation, files)]) {
					const done = await step()
					if (done.kind === 'refused') return await refused(done.refusal)
					if (done.kind === 'failed') return await this.failed(row, done.code)
					if (done.kind !== 'ok') return { kind: 'done', result: done.kind }
				}
				return { kind: 'next', row: await this.advance(row, { step: 'restrict', targetMode: 'read-only', generation: await this.allocate() }) }
			}
			case 'restrict': {
				const published = await this.publish(row, 'read-only', restore.original)
				if (published.kind === 'refused') return await this.failed(row, published.code)
				if (published.kind !== 'acked') return { kind: 'done', result: published.kind }
				return { kind: 'next', row: await this.advance(published.row, { step: 'backup' }) }
			}
			case 'backup': {
				const backup = await this.backupOf(row)
				if (backup.state === 'failed') return await reopen(BACKUP_FAILED_CODE)
				if (backup.state === 'running') {
					const dumped = await this.dump(row, backup)
					if (dumped.kind === 'paused' || dumped.kind === 'interrupted') return { kind: 'done', result: dumped.kind }
					if (dumped.kind === 'failed') {
						await record(BACKUP_FAILED_CODE)
						const change = { step: 'open', targetMode: 'open', generation: await this.allocate() } as const
						return { kind: 'next', row: await this.advance(row, change, failedBackup(backup, dumped.code)) }
					}
					const rehearsed = await this.rehearse(row, await this.requireBackup(backup.id))
					if (rehearsed.kind === 'paused' || rehearsed.kind === 'interrupted') return { kind: 'done', result: rehearsed.kind }
					const current = await this.require(row.id)
					if (rehearsed.kind === 'failed') {
						await record(REHEARSAL_FAILED_CODE)
						const change = { step: 'open', targetMode: 'open', generation: await this.allocate() } as const
						return { kind: 'next', row: await this.advance(current, change, { backupId: backup.id, outcome: 'rehearsal_failed', code: rehearsed.code }) }
					}
					return { kind: 'next', row: await this.advance(current, { step: 'copy' }, { backupId: backup.id, outcome: 'succeeded' }) }
				}
				return { kind: 'next', row: await this.advance(row, { step: 'copy' }) }
			}
			case 'copy': {
				const copied = await this.walkSource(relocation, files, 'copy')
				if (copied.kind === 'refused') return await reopen(FILES_REFUSED_CODE, copied.refusal)
				if (copied.kind === 'failed') return await reopen(copied.code)
				if (copied.kind !== 'ok') return { kind: 'done', result: copied.kind }
				return { kind: 'next', row: await this.advance(row, { step: 'verify' }) }
			}
			case 'verify': {
				const verified = await this.verifyCopy(relocation, files)
				if (verified.kind === 'refused') return await reopen(FILES_REFUSED_CODE, verified.refusal)
				if (verified.kind === 'failed') return await reopen(verified.code)
				if (verified.kind !== 'ok') return { kind: 'done', result: verified.kind }
				return { kind: 'next', row: await this.advance(row, { step: 'point', targetMode: 'closed', generation: await this.allocate() }) }
			}
			case 'point': {
				// Stopping costs nothing until the deploy; a pass that finds it named goes on with it.
				if (relocation.point_run_id === null) {
					const framework = await this.deps.deploys?.redeployedFramework(this.target)
					this.lease.assertHeld()
					const refusal = files.moveRefusal?.({ target: this.target, framework, source: relocation.source_bucket }) ?? null
					if (refusal !== null) return await reopen(NO_WAY_BACK_CODE)
				}
				const sealed = await this.files((signal) => files.seal(relocation.target_bucket, restore.original, row.generation, signal))
				if (sealed.kind === 'refused') return await reopen(FILES_REFUSED_CODE, sealed.refusal)
				if (sealed.kind !== 'ok') return { kind: 'done', result: 'interrupted' }
				const deployed = await this.relocationDeploy(row, relocation, {
					objects: { object: restore.original, objects: movedObjects(restore) },
					moved: { from: null, to: relocation.target_location },
					verifiesDump: true,
				})
				if (deployed === 'unsettled') return { kind: 'done', result: 'interrupted' }
				if (deployed === 'not_started') return await reopen(POINT_FAILED_CODE)
				if (deployed === 'replaced') {
					this.lease.assertWritten(await this.deps.repositories.relocations.deployed(relocation.operation_id, true, this.lease.fence()))
				}
				return { kind: 'next', row: await this.advance(row, { step: 'confirm' }) }
			}
			case 'confirm': {
				let current = row
				if (current.deadline_at === null) {
					const bound = await this.files((signal) => files.bound(this.target, signal))
					if (bound.kind === 'refused') {
						await this.recordRefusal(row, bound.refusal)
						return await this.failed(row, FILES_REFUSED_CLOSED_CODE)
					}
					if (bound.kind !== 'ok') return { kind: 'done', result: 'interrupted' }
					// The deploy failed before it replaced the version, which still serves from where it was.
					if (bound.value === relocation.source_bucket) return await reopen(BUCKET_NOT_BOUND_CODE)
					if (bound.value !== relocation.target_bucket) return await this.failed(row, UNEXPECTED_BUCKET_CODE)
					const wait = relocation.replaced_running === 1 ? REPLACED_VERSION_DEADLINE_S : NEW_VERSION_DEADLINE_S
					current = await this.advance(row, {
						step: 'confirm',
						deadlineAt: Math.ceil(this.now() / 1000) + wait,
						filesLocation: relocation.target_location,
						objects: { serving: restore.original, listed: movedObjects(restore) },
						jurisdiction: relocation.target_location,
					})
				}
				if ((await this.until(current.deadline_at)) === 'paused') return { kind: 'done', result: 'paused' }
				// Only the object in the jurisdiction holds no migration: this answer proves which one the version reaches.
				const answer = await this.inspectAnswer(restore.original)
				if (answer.kind !== 'ok') return { kind: 'done', result: 'interrupted' }
				if (answer.value.view.migrations.length > 0) {
					await record(OBJECT_NOT_EMPTY_CODE)
					return { kind: 'next', row: await this.advance(current, { step: 'revert' }) }
				}
				return { kind: 'next', row: await this.advance(current, { step: 'import', targetMode: 'inspect', generation: await this.allocate() }) }
			}
			case 'import': {
				const backup = await this.backupOf(row)
				const imported = await this.importClone(row, restore, { object: backup.object, dump: backup.dump_id }, backup.parts)
				if (imported.kind === 'paused' || imported.kind === 'interrupted') return { kind: 'done', result: imported.kind }
				if (imported.kind === 'failed') return await back(IMPORT_FAILED_CODE)
				const loaded = await this.require(row.id)
				return { kind: 'next', row: await this.advance(loaded, { step: 'promote', generation: await this.allocate() }) }
			}
			case 'promote': {
				const opened = await this.publish(row, 'open', restore.clone)
				if (opened.kind === 'refused') return await back(PROMOTE_FAILED_CODE)
				if (opened.kind !== 'acked') return { kind: 'done', result: opened.kind }
				// At this generation too: the serving name's object answers `serve` whether traffic still reaches it.
				const kept = await this.publish(opened.row, 'inspect', restore.original)
				if (kept.kind === 'refused') return await back(PROMOTE_FAILED_CODE)
				if (kept.kind !== 'acked') return { kind: 'done', result: kept.kind }
				return { kind: 'next', row: await this.advance(kept.row, { step: 'deploy' }) }
			}
			case 'deploy': {
				const listed = movedObjects(restore)
				const deployed = await this.restoreDeploy(row, restore, 'point', { object: restore.clone, objects: listed })
				if (deployed === 'unsettled') return { kind: 'done', result: 'interrupted' }
				if (deployed === 'not_started') return await back(POINT_FAILED_CODE)
				return { kind: 'next', row: await this.advance(row, { step: 'serve', targetMode: 'open', objects: { serving: restore.clone, listed } }) }
			}
			case 'serve': {
				if (restore.target_bookmark === null) {
					const pointer = await this.pointedPointer(restore, row.generation)
					// No usable answer says nothing of where traffic goes: the next pass asks again.
					if (pointer.kind !== 'ok') return { kind: 'done', result: pointer.kind === 'paused' ? 'paused' : 'interrupted' }
					if (pointer.value.kind === 'original') return await back(POINTER_NOT_DEPLOYED_CODE)
					// Any other answer proves the pointer moved; an object this new may have no bookmark.
					if (pointer.value.kind === 'prepared') {
						this.lease.assertWritten(await this.deps.repositories.restores.prepared(restore.operation_id, pointer.value.bookmarks, this.lease.fence()))
					}
				}
				// Traffic reaches the clone, so it may hold writes: from here nothing goes back by itself.
				const booted = await this.migrate(row, restore.clone)
				if (booted.kind !== 'ok') return { kind: 'done', result: 'interrupted' }
				return { kind: 'next', row: await this.advance(row, { step: 'seal' }) }
			}
			case 'seal': {
				const sealed = await this.files((signal) => files.seal(relocation.source_bucket, restore.original, row.generation, signal))
				if (sealed.kind === 'refused') {
					await this.recordRefusal(row, sealed.refusal)
					return await this.failed(row, SEAL_REFUSED_CODE)
				}
				if (sealed.kind !== 'ok') return { kind: 'done', result: 'interrupted' }
				await this.finish(row)
				return { kind: 'done', result: 'succeeded' }
			}
			case 'revert':
				return await this.moveBack(row, move)
			case 'check': {
				if ((await this.until(row.deadline_at)) === 'paused') return { kind: 'done', result: 'paused' }
				return { kind: 'next', row: await this.advance(row, { step: 'open', targetMode: 'open', generation: await this.allocate() }) }
			}
			case 'open': {
				const stopped = await this.unexpectedBinding(row, files)
				if (stopped !== null) return stopped
				const published = await this.publish(row, 'open', restore.original)
				if (published.kind === 'refused') return await this.failed(row, published.code)
				if (published.kind !== 'acked') return { kind: 'done', result: published.kind }
				return await this.failed(published.row, relocation.failure ?? MOVE_FAILED_CODE)
			}
			default:
				throw new Error(`a move has no step ${row.step}`)
		}
	}

	/**
	 * Deploys the environment back to its objects and files outside the jurisdiction, records them, and moves `row`, the
	 * move's or its recovery's, to the wait after which nothing runs the version in the jurisdiction. Until then a mode
	 * published for the serving name could open the empty object there.
	 */
	private async moveBack(row: DataOperationRow, { relocation, restore, listed }: Move): Promise<Step> {
		const failedRun = await this.restoreRunOf(restore, 'revert')
		// The move's own passes try again what ended before it changed anything, as a run the runner had no container for.
		const untouched = (run: RunRow | null): boolean => run?.status === 'failed' && run.failure_cause === 'untouched'
		const own = row.kind === 'relocate'
		const replaces = failedRun?.status === 'failed' && (failedRun.id < row.id || (own && untouched(failedRun))) ? failedRun.id : null
		const deployed = await this.restoreDeploy(row, restore, 'revert', { object: restore.original, objects: listed }, replaces, {
			filesLocation: relocation.source_location,
			moved: { from: relocation.target_location, to: null },
		})
		if (deployed === 'unsettled') return { kind: 'done', result: 'interrupted' }
		if (own && deployed === 'not_started' && untouched(await this.restoreRunOf(await this.restoreOf(row), 'revert'))) {
			return { kind: 'done', result: 'interrupted' }
		}
		if (deployed !== 'succeeded') return await this.failed(row, REVERT_FAILED_CODE)
		return {
			kind: 'next',
			row: await this.advance(row, {
				step: 'check',
				deadlineAt: Math.ceil(this.now() / 1000) + NEW_VERSION_DEADLINE_S,
				objects: { serving: restore.original, listed },
				filesLocation: relocation.source_location,
				jurisdiction: null,
			}),
		}
	}

	/**
	 * A recovery that opens past a move keeps the object that may hold writes. The clone, once a provider accepted the
	 * deploy that moves ordinary traffic to it and the original there answers that it no longer serves. Otherwise the
	 * environment where it was: at once while no provider accepted the deploy into the jurisdiction, else after a deploy back.
	 */
	private async recoverMove(row: DataOperationRow, move: Move): Promise<Step> {
		const { relocation, restore } = move
		const switched = relocation.point_run_id === null ? null : await this.deps.repositories.runs.getRun(relocation.point_run_id)
		this.lease.assertHeld()
		const pointed = await this.restoreRunOf(restore, 'point')
		const reverted = await this.restoreRunOf(restore, 'revert')
		if ([switched, pointed, reverted].some((run) => run?.status === 'pending' || run?.status === 'running')) {
			return { kind: 'done', result: 'interrupted' }
		}
		if (!providerAccepted(switched)) {
			return { kind: 'next', row: await this.advance(row, { step: 'open', targetMode: 'open', generation: await this.allocate() }) }
		}
		if (!providerAccepted(pointed) || relocation.failure !== null || reverted !== null) {
			return { kind: 'next', row: await this.advance(row, { step: 'revert', targetMode: 'closed' }) }
		}
		const published = await this.publishEach(row, [[restore.original, 'inspect'], [restore.clone, 'open']])
		if (published.kind !== 'ok') return published.step
		const current = published.row
		if (restore.target_bookmark === null) {
			const pointer = await this.pointedPointer(restore, current.generation)
			if (pointer.kind !== 'ok') return { kind: 'done', result: pointer.kind === 'paused' ? 'paused' : 'interrupted' }
			if (pointer.value.kind === 'original') return { kind: 'next', row: await this.advance(current, { step: 'revert', targetMode: 'closed' }) }
		}
		const files = this.deps.files
		if (files === undefined) return { kind: 'done', result: 'interrupted' }
		const sealed = await this.files((signal) => files.seal(relocation.source_bucket, restore.original, current.generation, signal))
		if (sealed.kind === 'interrupted') return { kind: 'done', result: 'interrupted' }
		if (sealed.kind === 'refused') await this.recordRefusal(current, sealed.refusal)
		return await this.settleRecovery(current, { serving: restore.clone, listed: movedObjects(restore) })
	}

	/**
	 * The scan or the copy of the old bucket from the recorded cursor. Either fails on an object `copy` cannot take (the
	 * copy on one written since the scan); the scan copies nothing and records each page, the copy records each object and
	 * checks the pass's time before each, so a pass that stops mid-page copies no recorded object again.
	 */
	private async walkSource(relocation: RelocationRow, files: ProviderFilesRelocation, step: 'scan' | 'copy'): Promise<RelocationResult> {
		let after = listedAfter(relocation.cursor, step)
		const upload = step === 'copy' ? startedUpload(relocation.cursor) : null
		for (;;) {
			if (this.deps.passSpent?.() === true) return { kind: 'paused' }
			const page = await this.files((signal) => files.list(relocation.source_bucket, after, signal))
			if (page.kind !== 'ok') return page
			for (const object of page.value.objects) {
				const refused = files.refusal(object)
				if (refused !== null) return { kind: 'failed', code: refused === 'too_large' ? OBJECT_TOO_LARGE_CODE : OBJECT_KEY_UNADDRESSABLE_CODE }
				if (step === 'scan') continue
				if (this.deps.passSpent?.() === true) return { kind: 'paused' }
				const started = upload?.key === object.key ? upload.state : null
				const from = after
				const copied = await this.copyObject(relocation, files, object.key, started, async (state) => {
					await this.relocationProgress(relocation, { step: 'copy', after: from, upload: { key: object.key, state } })
				})
				if (copied.kind !== 'ok') return copied
				after = object.key
				await this.relocationProgress(relocation, { step, after })
			}
			if (!page.value.truncated) return { kind: 'ok', value: null }
			const last = page.value.objects.at(-1)
			// A truncated page that names nothing would list the same page again.
			if (last === undefined) return { kind: 'interrupted' }
			if (step === 'scan') {
				after = last.key
				await this.relocationProgress(relocation, { step, after })
			}
		}
	}

	/**
	 * Copies one object. One written in parts is carried on from `started`, the state the provider answered last; each new
	 * state is recorded and the pass's time checked before the next, so no single call holds a large object.
	 */
	private async copyObject(
		relocation: RelocationRow,
		files: ProviderFilesRelocation,
		key: string,
		started: string | null,
		record: (state: string) => Promise<void>,
	): Promise<RelocationResult> {
		const { source_bucket: source, target_bucket: target } = relocation
		if (files.copyStep === undefined) return await this.files((signal) => files.copy(source, target, key, signal).then(() => null))
		let state = started
		for (;;) {
			const at = state
			const step = await this.files((signal) => files.copyStep?.(source, target, key, at, signal) ?? Promise.resolve(null))
			if (step.kind !== 'ok') return step
			if (step.value === null) return { kind: 'ok', value: null }
			state = step.value
			await record(state)
			if (this.deps.passSpent?.() === true) return { kind: 'paused' }
		}
	}

	/**
	 * One real copy into the new bucket before anything is frozen (ADR-0070 §12): the old bucket's first object that is not
	 * a large one, copied and read back, so a copy the storage refuses for good (a permission the token lacks, say) fails the
	 * relocation while the environment is still open. Of a large one the first step proves that. An empty bucket has nothing
	 * to copy; the copy step copies the object again.
	 */
	private async probeCopy(relocation: RelocationRow, files: ProviderFilesRelocation): Promise<RelocationResult> {
		const page = await this.files((signal) => files.list(relocation.source_bucket, null, signal))
		if (page.kind !== 'ok') return page
		const first = page.value.objects.find((object) => object.size <= VERIFY_RANGE_BYTES) ?? page.value.objects.at(0)
		if (first === undefined) return { kind: 'ok', value: null }
		const { source_bucket: source, target_bucket: target } = relocation
		const copied = await this.files((signal) =>
			files.copyStep?.(source, target, first.key, null, signal) ?? files.copy(source, target, first.key, signal).then(() => null)
		)
		if (copied.kind !== 'ok') return copied
		if (copied.value !== null) return { kind: 'ok', value: null }
		const read = await this.files((signal) => files.head(relocation.target_bucket, first.key, signal))
		if (read.kind !== 'ok') return read
		if (read.value === null || read.value.size !== first.size) return { kind: 'failed', code: COPY_MISMATCH_CODE }
		return { kind: 'ok', value: null }
	}

	/**
	 * Compare the new bucket with the old one (ADR-0070 §12), both listed in key order from the recorded cursor: the same
	 * keys; per key the same size, the same etag where the old object is single-part, the same HTTP and custom metadata,
	 * and for a multipart one the same digest of each range. Progress is recorded after each key and each range, and the
	 * pass's time checked before each. A key that differs or is missing is copied again once, which is recorded before the
	 * copy; a second difference, or a key only the new bucket holds, fails with `copy_mismatch`.
	 */
	private async verifyCopy(relocation: RelocationRow, files: ProviderFilesRelocation): Promise<RelocationResult> {
		const source = relocation.source_bucket
		const target = relocation.target_bucket
		let cursor = verifyCursor(relocation.cursor)
		let retried = relocation.retried_key
		const record = async (next: VerifyCursor): Promise<void> => {
			cursor = next
			await this.relocationProgress(relocation, { step: 'verify', ...next })
		}
		/** Records `key` to be copied again, once; `false` when it was copied again already. */
		const copyAgain = async (key: string, after: string | null): Promise<boolean> => {
			if (retried === key) return false
			retried = key
			cursor = { after, key, offset: 0, recopy: true }
			const encoded = JSON.stringify({ step: 'verify', ...cursor } satisfies RelocationCursor)
			this.lease.assertWritten(await this.deps.repositories.relocations.retry(relocation.operation_id, key, encoded, this.lease.fence()))
			return true
		}
		const mismatch: DataStop = { kind: 'failed', code: COPY_MISMATCH_CODE }
		for (;;) {
			if (this.deps.passSpent?.() === true) return { kind: 'paused' }
			const recopy = cursor.recopy ? cursor.key : null
			if (recopy !== null) {
				const copied = await this.copyObject(relocation, files, recopy, cursor.upload ?? null, async (state) => {
					await record({ ...cursor, upload: state })
				})
				if (copied.kind !== 'ok') return copied
				await record({ after: cursor.after, key: recopy, offset: 0, recopy: false })
			}
			const start = cursor.after
			const pages = await this.files((signal) => Promise.all([files.list(source, start, signal), files.list(target, start, signal)]))
			if (pages.kind !== 'ok') return pages
			const [ours, theirs] = pages.value
			let after = start
			let again = false
			for (let index = 0;; index++) {
				const original = ours.objects.at(index)
				const copy = theirs.objects.at(index)
				if (original === undefined) {
					if (copy === undefined && !ours.truncated && !theirs.truncated) return { kind: 'ok', value: null }
					// The new bucket holds a key the old one does not, which no copy removes.
					if (copy !== undefined && !ours.truncated) return mismatch
					break
				}
				if (copy === undefined && theirs.truncated) break
				if (index > 0 && this.deps.passSpent?.() === true) return { kind: 'paused' }
				if (copy !== undefined && copy.key !== original.key) {
					const missing = await this.files((signal) => files.head(target, original.key, signal))
					if (missing.kind !== 'ok') return missing
					// Listed in the same order, a copy of this key further on means the new bucket holds one before it the old lacks.
					if (missing.value !== null) return mismatch
				}
				const compared = copy === undefined || copy.key !== original.key
					? { kind: 'differs' } as const
					: await this.sameObject(
						files,
						relocationBuckets(relocation),
						original,
						copy,
						cursor.key === original.key ? cursor.offset : 0,
						async (offset) => {
							await record({ after, key: original.key, offset, recopy: false })
						},
					)
				if (compared.kind === 'paused' || compared.kind === 'interrupted' || compared.kind === 'refused') return compared
				if (compared.kind === 'differs') {
					if (!(await copyAgain(original.key, after))) return mismatch
					again = true
					break
				}
				after = original.key
				await record({ after, key: null, offset: 0, recopy: false })
			}
			if (again) continue
			// A truncated page that compared nothing would list the same pages again.
			if (after === start) return { kind: 'interrupted' }
		}
	}

	/**
	 * Whether the copy of one object equals the original: size, the etag where both are single-part, both heads' metadata,
	 * and where either is multipart the digest of each range from `from`, each one recorded through `ranged` once equal.
	 */
	private async sameObject(
		files: ProviderFilesRelocation,
		buckets: { readonly target: string; readonly source: string },
		original: ProviderFilesObject,
		copy: ProviderFilesObject,
		from: number,
		ranged: (offset: number) => Promise<void>,
	): Promise<Compared> {
		if (original.size !== copy.size) return { kind: 'differs' }
		// A copy between two jurisdictions may be written in parts where the original was not, and its etag then says nothing.
		const comparable = !original.multipart && !copy.multipart
		if (comparable && original.etag !== copy.etag) return { kind: 'differs' }
		const heads = await this.files((signal) =>
			Promise.all([files.head(buckets.source, original.key, signal), files.head(buckets.target, original.key, signal)])
		)
		if (heads.kind !== 'ok') return heads
		const [ours, theirs] = heads.value
		if (ours === null || theirs === null || !sameMetadata(ours, theirs)) return { kind: 'differs' }
		// A multipart etag is no digest of the bytes (R2 gives the copy another), so only reading them proves the copy equal.
		if (comparable) return { kind: 'same' }
		for (let offset = from; offset < original.size;) {
			if (this.deps.passSpent?.() === true) return { kind: 'paused' }
			const range = { offset, length: Math.min(VERIFY_RANGE_BYTES, original.size - offset) }
			const digests = await this.files((signal) =>
				Promise.all([
					files.digest(buckets.source, original.key, range, signal),
					files.digest(buckets.target, original.key, range, signal),
				])
			)
			if (digests.kind !== 'ok') return digests
			if (digests.value[0] !== digests.value[1]) return { kind: 'differs' }
			offset += range.length
			await ranged(offset)
		}
		return { kind: 'same' }
	}

	private async relocationProgress(relocation: RelocationRow, cursor: RelocationCursor): Promise<void> {
		this.lease.assertWritten(await this.deps.repositories.relocations.progress(relocation.operation_id, JSON.stringify(cursor), this.lease.fence()))
	}

	/**
	 * The relocation's own deploy, from the record: the run it names, created the first time to redeploy what the
	 * environment runs now, then run under this lease bound to the new bucket. As a restore's deploy: `not_started` when no
	 * provider accepted it or there is nothing to redeploy, `unsettled` while no outcome is known; `replaced` when this
	 * invocation's deploy confirmed that nothing runs the version it replaced.
	 */
	private async relocationDeploy(
		row: DataOperationRow,
		relocation: RelocationRow,
		pointer: DeployPointer = {},
	): Promise<'succeeded' | 'replaced' | 'failed' | 'not_started' | 'unsettled'> {
		const deploys = this.deps.deploys
		if (deploys === undefined) return 'unsettled'
		let runId = relocation.point_run_id
		if (runId === null) {
			runId = uuidv7()
			this.lease.assertWritten(await this.deps.repositories.relocations.nameRun(relocation.operation_id, runId, this.lease.fence()))
		}
		let run = await this.deps.repositories.runs.getRun(runId)
		this.lease.assertHeld()
		if (run === null) {
			const source = await redeployable(this.deps, this.target)
			this.lease.assertHeld()
			if (source === null) return 'not_started'
			run = await this.deps.repositories.runs.createRun({ id: runId, appId: row.app_id, env: row.env, ...source, trigger: 'manual', actor: row.actor })
		}
		let replaced = false
		if (run.status === 'pending' || run.status === 'running') {
			replaced = (await deploys.run(this.lease, runId, { filesLocation: relocation.target_location, ...pointer })).replacedRunning
			this.lease.assertHeld()
			run = await this.deps.repositories.runs.getRun(runId)
			this.lease.assertHeld()
			if (run === null) throw new Error("a relocation's run vanished")
		}
		if (run.status === 'succeeded') return replaced ? 'replaced' : 'succeeded'
		if (run.status === 'awaiting_approval' || (run.status === 'failed' && run.external_run_id === null)) return 'not_started'
		return run.status === 'failed' ? 'failed' : 'unsettled'
	}

	/**
	 * Where a recovery that opens past a relocation leaves the files pointer (ADR-0070 §12): as it is before the relocation
	 * named its deploy; once it did, at the bucket the deployed version binds, after the wait in which an instance of the
	 * replaced version may still bind the other, and with the old bucket sealed when that is the new one (a seal refused for
	 * good is recorded, and the recovery fails `seal_refused` once open). A deploy without an outcome, or no answer, leaves
	 * the recovery interrupted; a binding of neither bucket, or its read refused for good, fails it, the environment closed
	 * for an operator.
	 */
	private async relocatedFiles(
		row: DataOperationRow,
		relocate: DataOperationRow,
	): Promise<
		{ readonly kind: 'keep' } | { readonly kind: 'record'; readonly location: string | null } | { readonly kind: 'stop'; readonly step: Step }
	> {
		const relocation = await this.relocationOf(relocate)
		if (relocation.point_run_id === null) return { kind: 'keep' }
		const interrupted = { kind: 'stop', step: { kind: 'done', result: 'interrupted' } } as const
		/** A refusal for good leaves the environment closed for an operator, recorded on the recovery. */
		const refused = async (refusal: FilesRefusal) => {
			await this.recordRefusal(row, refusal)
			return { kind: 'stop', step: await this.failed(row, FILES_REFUSED_CLOSED_CODE) } as const
		}
		const run = await this.deps.repositories.runs.getRun(relocation.point_run_id)
		this.lease.assertHeld()
		if (run?.status === 'pending' || run?.status === 'running') return interrupted
		const files = this.deps.files
		if (files === undefined) return interrupted
		const bound = await this.files((signal) => files.bound(this.target, signal))
		if (bound.kind === 'refused') return await refused(bound.refusal)
		if (bound.kind !== 'ok') return interrupted
		if (bound.value === relocation.source_bucket) return { kind: 'record', location: relocation.source_location }
		if (bound.value !== relocation.target_bucket) return { kind: 'stop', step: await this.failed(row, UNEXPECTED_BUCKET_CODE) }
		const wait = relocation.replaced_running === 1 ? REPLACED_VERSION_DEADLINE_S : NEW_VERSION_DEADLINE_S
		const deadline = relocate.deadline_at ?? (run?.finished_at ?? Math.floor(this.now() / 1000)) + wait
		if ((await this.until(deadline)) === 'paused') return { kind: 'stop', step: { kind: 'done', result: 'paused' } }
		// As the relocation's own `seal`: a later version that binds the old bucket again must serve nothing from it.
		const generation = await this.allocate()
		for (const object of (await this.objects()).objects) {
			const sealed = await this.files((signal) => files.seal(relocation.source_bucket, object, generation, signal))
			if (sealed.kind === 'refused') {
				// As the relocation's own seal: the pointer moves, and the recovery opens on the new bucket and fails `seal_refused`.
				await this.recordRefusal(row, sealed.refusal)
				break
			}
			if (sealed.kind !== 'ok') return interrupted
		}
		return { kind: 'record', location: relocation.target_location }
	}

	private async restoreFailed(restore: RestoreRow, code: string): Promise<void> {
		if (restore.failure !== null) return
		this.lease.assertWritten(await this.deps.repositories.restores.failed(restore.operation_id, code, this.lease.fence()))
	}

	/** Why a migration reached `open` without migrating, or `null` once its backup passed and its run succeeded. */
	private async reopenedCode(row: DataOperationRow, backup: BackupRow): Promise<string | null> {
		if (backup.rehearsal === 'failed') return REHEARSAL_FAILED_CODE
		if (backup.state === 'failed') return backup.error_code === NOT_SERVED_CODE ? NOT_SERVED_CODE : BACKUP_FAILED_CODE
		return (await this.migrationRun(row)).status === 'succeeded' ? null : DEPLOY_NOT_STARTED_CODE
	}

	/** The application migration files the operation's run bundles, from the snapshot read at its pinned commit. */
	private async runMigrations(row: DataOperationRow): Promise<readonly string[]> {
		return (await this.runMigrationFiles(row)).map(({ name }) => name)
	}

	/** The application migration files the operation's run bundles, with the checksum the ledger records for each. */
	private async runMigrationFiles(row: DataOperationRow): Promise<readonly MigrationEntry[]> {
		const run = await this.migrationRun(row)
		// A run stores its snapshot before its deploy starts, and this step follows a deploy a provider accepted.
		if (run.snapshot_json === null) throw new Error("a migration's run holds no snapshot")
		const snapshot = parseSnapshot(await this.deps.repositories.runs.document(run.snapshot_json))
		this.lease.assertHeld()
		return snapshot.migrations.filter(({ name }) => isBundledMigration(name))
	}

	private async migrationRun(row: DataOperationRow): Promise<RunRow> {
		if (row.run_id === null) throw new Error('a migration names no run')
		const run = await this.deps.repositories.runs.getRun(row.run_id)
		this.lease.assertHeld()
		if (run === null) throw new Error("a migration's run vanished")
		return run
	}

	/**
	 * The `migrate` request to `named` (the serving object by default) at the record's generation. A lost answer repeats
	 * it. The object answers a failed boot with a 500, which reads as unreachable, so once the attempts are spent its view
	 * says whether its current boot failed.
	 */
	private async migrate(row: DataOperationRow, named?: string): Promise<DataResult<readonly OpsMigration[]>> {
		const object = named ?? (await this.serving())
		for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
			this.lease.assertHeld()
			const answer = await this.deps.ops.migrate(this.target, { object, generation: row.generation }, this.lease.signal)
			this.lease.assertHeld()
			if (answer.kind === 'ok') {
				return answer.value.generation === row.generation
					? { kind: 'ok', value: answer.value.migrations }
					: { kind: 'interrupted' }
			}
			if (answer.kind === 'stale') return { kind: 'failed', code: 'stale_generation' }
			if (answer.kind === 'failed' || answer.reason === 'not_served') return { kind: 'failed', code: MIGRATION_FAILED_CODE }
			if (answer.reason !== 'unreachable') return { kind: 'interrupted' }
		}
		const probe = await this.inspect(object)
		return probe.kind === 'ok' && probe.value.view.bootFailure !== null ? { kind: 'failed', code: MIGRATION_FAILED_CODE } : { kind: 'interrupted' }
	}

	/**
	 * The consistent dump (ADR-0070 §2), from the progress the record holds: `begin` once, each part from the cursor the
	 * last recorded part answered, then `complete` with the recorded parts and tables, whose manifest must describe them.
	 * A resumed dump sends `begin` again, which the exporter replays while the dump's state and stretch hold (§2). Its
	 * `ledger_mismatch` means the recorded upload can never complete: the dump starts again under a new dump id, and the
	 * old upload is left to the bucket's lifecycle.
	 */
	private async dump(row: DataOperationRow, start: BackupRow): Promise<DataResult<null>> {
		let backup = start
		if (backup.parts !== null) return { kind: 'ok', value: null }
		let scope = { object: backup.object, generation: row.generation, consistent: true, dump: backup.dump_id }
		let begun = await this.exportStep({ ...scope, step: 'begin' })
		if (begun.kind === 'failed' && begun.code === 'ledger_mismatch') {
			this.lease.assertWritten(await this.backups.restart(backup.id, uuidv7(), this.lease.fence()))
			backup = await this.requireBackup(backup.id)
			scope = { ...scope, dump: backup.dump_id }
			begun = await this.exportStep({ ...scope, step: 'begin' })
		}
		if (begun.kind !== 'ok') return begun
		if (begun.value.step !== 'begin') return invalidAnswer()
		if (backup.upload_id === null || backup.bookmark === null) {
			this.lease.assertWritten(await this.backups.begun(backup.id, begun.value, this.lease.fence()))
			backup = await this.requireBackup(backup.id)
		} else if (begun.value.uploadId !== backup.upload_id || begun.value.bookmark !== backup.bookmark) {
			return invalidAnswer()
		}
		const { upload_id: uploadId, bookmark } = backup
		if (uploadId === null || bookmark === null) throw new Error('a begun backup lost its upload')
		const parts = (await this.backups.parts(backup.id)).map(recordedPart)
		let last = parts.at(-1)
		while (last === undefined || last.next !== null) {
			if (parts.length >= OPS_DUMP_MAX_PARTS) return { kind: 'failed', code: 'too_many_parts' }
			const part = parts.length + 1
			const answer = await this.exportStep({ ...scope, step: 'part', uploadId, part, cursor: last?.next ?? null })
			if (answer.kind !== 'ok') return answer
			if (answer.value.step !== 'part' || answer.value.uploaded.part !== part) return invalidAnswer()
			this.lease.assertWritten(await this.backups.addPart(backup.id, part, JSON.stringify(answer.value), this.lease.fence()))
			parts.push(answer.value)
			last = answer.value
		}
		const uploaded = parts.map((recorded) => recorded.uploaded)
		const tables = parts.flatMap((recorded) => recorded.tables)
		const completed = await this.exportStep({ ...scope, step: 'complete', uploadId, bookmark, parts: uploaded, tables })
		if (completed.kind !== 'ok') return completed
		if (completed.value.step !== 'complete' || !describes(completed.value.manifest, backup, bookmark, uploaded, tables)) return invalidAnswer()
		const sizeBytes = uploaded.reduce((sum, part) => sum + part.size, 0)
		this.lease.assertWritten(
			await this.backups.completed(backup.id, { sizeBytes, parts: uploaded.length, tables }, this.lease.fence()),
		)
		return { kind: 'ok', value: null }
	}

	/**
	 * The consistent dump of an object that keeps writing (ADR-0070 §2): the object answers its bookmark, by a diagnostic
	 * `begin` whose upload stays unused, and the provider's job makes the dump of it. A pass starts the job or asks how it
	 * stands and leaves; the pass that finds it done records the parts, once the manifest describes them.
	 */
	private async exportedDump(start: BackupRow): Promise<DataResult<null>> {
		let backup = start
		if (backup.state !== 'running') return { kind: 'failed', code: backup.error_code ?? BACKUP_OVERDUE_CODE }
		if (backup.parts !== null) return { kind: 'ok', value: null }
		const { databaseExports: exports, files, dumpUploads: uploads } = this.deps
		if (exports === undefined || files === undefined || uploads === undefined) return { kind: 'interrupted' }
		const unanswered: DataStop = this.overdue(backup) ? { kind: 'failed', code: BACKUP_OVERDUE_CODE } : { kind: 'interrupted' }
		const unstarted: DataStop = this.olderThan(backup, EXPORT_START_LIMIT_S)
			? { kind: 'failed', code: EXPORT_NOT_STARTED_CODE }
			: { kind: 'interrupted' }
		if (backup.bookmark === null) {
			const { object, dump_id: dump } = backup
			const begun = await this.exportStep({ object, generation: null, consistent: false, dump, step: 'begin' })
			if (begun.kind === 'interrupted') return unstarted
			if (begun.kind !== 'ok') return begun
			if (begun.value.step !== 'begin') return invalidAnswer()
			this.lease.assertWritten(await this.backups.begun(backup.id, begun.value, this.lease.fence()))
			backup = await this.requireBackup(backup.id)
		}
		const { bookmark, object, dump_id: dump } = backup
		if (bookmark === null) throw new Error('a begun backup lost its bookmark')
		const bucket = files.bucketName(this.target, await recordedFilesLocation(this.deps, this.target))
		if (bucket === null) return { kind: 'failed', code: 'no_files_bucket' }
		const status = await this.outside(() => exports.status(dump))
		if (status.kind !== 'ok') return unanswered
		if (status.value === null) {
			const started = await this.startExport(exports, { object, dump, bookmark, bucket })
			return started ? { kind: 'paused' } : unstarted
		}
		if (status.value.state === 'failed') return { kind: 'failed', code: status.value.code }
		if (status.value.state === 'running') return this.overdue(backup) ? unanswered : { kind: 'paused' }
		const read = await this.outside(() => readExportedDump(uploads, bucket, exports.partsKey({ object, dump }), { object, dump }, this.lease.signal))
		if (read.kind !== 'ok') return unanswered
		if (read.value === null) return invalidAnswer()
		const { manifest, parts } = read.value
		const uploaded = parts.map((ack) => ack.uploaded)
		const tables = parts.flatMap((ack) => ack.tables)
		if (!describes(manifest, backup, bookmark, uploaded, tables)) return invalidAnswer()
		// A pass that died here recorded a prefix of the same answers.
		const recorded = (await this.backups.parts(backup.id)).length
		for (const ack of parts.slice(recorded)) {
			this.lease.assertWritten(await this.backups.addPart(backup.id, ack.uploaded.part, JSON.stringify(ack), this.lease.fence()))
		}
		const sizeBytes = uploaded.reduce((sum, part) => sum + part.size, 0)
		this.lease.assertWritten(await this.backups.completed(backup.id, { sizeBytes, parts: uploaded.length, tables }, this.lease.fence()))
		return { kind: 'ok', value: null }
	}

	private overdue(backup: BackupRow): boolean {
		return this.olderThan(backup, EXPORTED_BACKUP_LIMIT_S)
	}

	private olderThan(backup: BackupRow, seconds: number): boolean {
		return backup.created_at <= Math.floor(this.now() / 1000) - seconds
	}

	private async startExport(
		exports: ProviderDatabaseExports,
		source: { readonly object: string; readonly dump: string; readonly bookmark: string; readonly bucket: string },
	): Promise<boolean> {
		const probe = await this.inspect(source.object)
		const row = await this.deps.repositories.registry.getAppEnv(this.target.appId, this.target.env)
		const access = row === null ? undefined : approvedProviderAccess(row).access
		if (probe.kind !== 'ok' || access === undefined) return false
		const input = { ...source, target: this.target, databaseBytes: probe.value.view.database.sizeBytes, contractDigest: access.contractDigest }
		return (await this.outside(() => exports.start(input, this.lease.signal))).kind === 'ok'
	}

	/** A call of the provider about a job that runs apart: any failure leaves the step to a later pass. */
	private async outside<T>(call: () => Promise<T>): Promise<{ readonly kind: 'ok'; readonly value: T } | { readonly kind: 'interrupted' }> {
		this.lease.assertHeld()
		try {
			const value = await call()
			this.lease.assertHeld()
			return { kind: 'ok', value }
		} catch (error) {
			this.lease.assertHeld()
			// The name only: the message may quote a request.
			console.warn(
				`data operations: ${this.target.appId}/${this.target.env}: the export's provider failed (${
					error instanceof Error ? error.name : 'unknown error'
				})`,
			)
			return { kind: 'interrupted' }
		}
	}

	/** End a backup that runs while the environment serves, for another operation; its job is stopped, best effort. */
	async yieldBackup(row: DataOperationRow): Promise<void> {
		const backup = await this.backupOf(row)
		await this.failed(row, BACKUP_FAILED_CODE, failedBackup(backup, BACKUP_SUPERSEDED_CODE))
		const exports = this.deps.databaseExports
		if (exports !== undefined && backup.bookmark !== null && backup.parts === null) await this.outside(() => exports.stop(backup.dump_id))
	}

	/**
	 * The passed rehearsal a `backup` operation may rely on instead of rehearsing: the environment's newest, with no rehearsal
	 * after it that failed or began and did not pass, passed within `REHEARSAL_INTERVAL_S`, whatever changed in the dump
	 * since. `null` once the rehearsal began.
	 */
	private async recentRehearsal(backup: BackupRow): Promise<RehearsalBasis | null> {
		if (backup.rehearsal_step !== null) return null
		const basis = await this.backups.rehearsalBasis(backup.app_id, backup.env)
		this.lease.assertHeld()
		if (basis === null || basis.id === backup.id) return null
		return basis.passedAt > Math.floor(this.now() / 1000) - REHEARSAL_INTERVAL_S ? basis : null
	}

	/**
	 * The rehearsal (ADR-0070 §7): fence `rehearsal` in `inspect` at the record's generation, then import the dump from
	 * the progress the record holds. A target that is not fresh is discarded once before `begin` is sent again. Every
	 * part is loaded, the parts with deferred rows are linked, the tables are verified to the end, and the target is
	 * discarded. `complete` is not sent: it clears the import marker, and `discard` wipes only a target that holds one.
	 */
	private async rehearse(start: DataOperationRow, initial: BackupRow): Promise<DataResult<null>> {
		const fenced = await this.publish(start, 'inspect', OPS_REHEARSAL_OBJECT)
		if (fenced.kind === 'refused') return { kind: 'failed', code: fenced.code }
		if (fenced.kind !== 'acked') return fenced
		const generation = fenced.row.generation
		const source = { object: initial.object, dump: initial.dump_id }
		const scope = { object: OPS_REHEARSAL_OBJECT, generation, source }
		const discard = { step: 'discard', object: OPS_REHEARSAL_OBJECT, generation } as const
		let backup = initial
		let parts: BackupPartRow[] = await this.backups.parts(backup.id)
		let discarded = false
		for (;;) {
			switch (backup.rehearsal_step) {
				case null: {
					const begun = await this.importStep({ ...scope, step: 'begin' })
					if (begun.kind === 'failed' && begun.code === 'not_fresh' && !discarded) {
						const wiped = await this.importStep(discard)
						if (wiped.kind !== 'ok') return wiped
						discarded = true
						continue
					}
					if (begun.kind !== 'ok') return begun
					if (begun.value.step !== 'begin' || begun.value.parts !== backup.parts) return invalidAnswer()
					this.lease.assertWritten(await this.backups.rehearse(backup.id, { step: 'part', parts: begun.value.parts }, this.lease.fence()))
					break
				}
				case 'part': {
					const next = parts.find((part) => part.deferred === null)
					if (next === undefined) {
						this.lease.assertWritten(await this.backups.rehearse(backup.id, { step: 'link' }, this.lease.fence()))
						break
					}
					const loaded = await this.importStep({ ...scope, step: 'part', part: next.part })
					if (loaded.kind !== 'ok') return loaded
					if (loaded.value.step !== 'part' || loaded.value.part !== next.part) return invalidAnswer()
					const { deferred } = loaded.value
					this.lease.assertWritten(await this.backups.partLoaded(backup.id, next.part, deferred, this.lease.fence()))
					parts = parts.map((part) => part.part === next.part ? { ...part, deferred } : part)
					continue
				}
				case 'link': {
					const next = parts.find((part) => (part.deferred ?? 0) > 0 && part.linked === 0)
					if (next === undefined) {
						this.lease.assertWritten(await this.backups.rehearse(backup.id, { step: 'verify' }, this.lease.fence()))
						break
					}
					const linked = await this.importStep({ ...scope, step: 'link', part: next.part })
					if (linked.kind !== 'ok') return linked
					if (linked.value.step !== 'link' || linked.value.part !== next.part) return invalidAnswer()
					this.lease.assertWritten(await this.backups.partLinked(backup.id, next.part, this.lease.fence()))
					parts = parts.map((part) => part.part === next.part ? { ...part, linked: 1 } : part)
					continue
				}
				case 'verify': {
					const cursor = backup.rehearsal_cursor === null ? null : recordedVerify(backup.rehearsal_cursor).next
					const verified = await this.importStep({ ...scope, step: 'verify', cursor })
					if (verified.kind !== 'ok') return verified
					if (verified.value.step !== 'verify') return invalidAnswer()
					const step = verified.value.next === null ? 'discard' : 'verify'
					this.lease.assertWritten(await this.backups.rehearse(backup.id, { step, cursor: JSON.stringify(verified.value) }, this.lease.fence()))
					break
				}
				case 'discard': {
					const wiped = await this.importStep(discard)
					// A discard whose answer was lost already removed the marker its retry looks for.
					if (wiped.kind === 'failed' && wiped.code === 'no_import') return { kind: 'ok', value: null }
					if (wiped.kind !== 'ok') return wiped
					return wiped.value.step === 'discard' ? { kind: 'ok', value: null } : invalidAnswer()
				}
			}
			backup = await this.requireBackup(backup.id)
		}
	}

	private async exportStep(request: OpsExportRequest): Promise<DataResult<OpsExportAck>> {
		return await this.dataStep((signal) => this.deps.ops.export(this.target, request, signal))
	}

	private async importStep(request: OpsImportRequest): Promise<DataResult<OpsImportAck>> {
		return await this.dataStep((signal) => this.deps.ops.import(this.target, request, signal))
	}

	/** A restore step; an `arm` goes out once, since its answer is lost to the reset it starts and only `verify` tells. */
	private async restoreRequest(request: OpsRestoreRequest): Promise<DataResult<OpsRestoreAck>> {
		return await this.dataStep((signal) => this.deps.ops.restore(this.target, request, signal), request.step === 'arm' ? 1 : ATTEMPTS)
	}

	/**
	 * One dump or import request, sent only while the pass has time and the lease holds. A lost answer repeats it, which
	 * every step tolerates. A refusal, a stale generation and any other unusable answer fail it with a code.
	 */
	private async dataStep<T>(send: (signal: AbortSignal) => Promise<OpsDataAnswer<T>>, attempts = ATTEMPTS): Promise<DataResult<T>> {
		for (let attempt = 0; attempt < attempts; attempt++) {
			if (this.deps.passSpent?.() === true) return { kind: 'paused' }
			this.lease.assertHeld()
			const answer = await send(this.lease.signal)
			this.lease.assertHeld()
			if (answer.kind === 'ok') return answer
			if (answer.kind === 'refused') {
				return { kind: 'failed', code: answer.refusal.refused, refusal: { code: answer.refusal.refused, table: answer.refusal.table } }
			}
			if (answer.kind === 'stale') return { kind: 'failed', code: 'stale_generation' }
			if (answer.reason !== 'unreachable') return { kind: 'failed', code: answer.reason }
		}
		return { kind: 'interrupted' }
	}

	/**
	 * Publish `mode` to `object` at the record's generation. A lost answer repeats the same generation and mode, which the
	 * object treats as a retry. A stale refusal naming a higher generation is adopted once: the fenced write of a fresh
	 * generation proves the lease is still this holder's, or aborts it, and the transition is sent again. Any other stale
	 * refusal, and the 501 of a release that does not serve the transition, are refused with a code for the caller to
	 * fail with.
	 */
	private async publish(start: DataOperationRow, mode: OpsMode, named?: string): Promise<Published> {
		const serving = await this.serving()
		const object = named ?? serving
		let row = start
		if (admitsRequests(mode) && object === serving && (await this.moveUnder(row)) === null) {
			const stranded = await strandedMove(this.deps, this.target)
			this.lease.assertHeld()
			if (stranded !== null) return { kind: 'refused', code: MOVE_UNSETTLED_CODE }
		}
		const cached = this.acknowledged.get(object)
		if (mode === 'open' && object === serving && !(cached?.generation === row.generation && cached.mode === 'open')) {
			const gated = await this.openGate(row)
			if (gated.kind !== 'acked') return gated
			row = gated.row
		}
		let adopted = false
		let attempts = 0
		while (attempts < ATTEMPTS) {
			// An object that does not answer takes no more of the pass than one request past its end.
			if (attempts > 0 && this.deps.passSpent?.() === true) return { kind: 'interrupted' }
			const acknowledged = this.acknowledged.get(object)
			if (acknowledged?.generation === row.generation && acknowledged.mode === mode) return { kind: 'acked', row }
			this.lease.assertHeld()
			const answer = await this.deps.ops.state(this.target, { object, generation: row.generation, mode }, this.lease.signal)
			this.lease.assertHeld()
			if (answer.kind === 'ok') {
				if (answer.value.generation !== row.generation || answer.value.mode !== mode) return { kind: 'interrupted' }
				this.acknowledged.set(object, { generation: row.generation, mode })
				return { kind: 'acked', row }
			}
			if (answer.kind === 'stale') {
				if (adopted || answer.published === null || answer.published.generation <= row.generation) return { kind: 'refused', code: 'stale_generation' }
				adopted = true
				row = await this.advance(row, { step: row.step, generation: await this.allocate() })
				continue
			}
			// The release never applied the transition: a running record would refuse every deploy.
			if (answer.reason === 'not_served') return { kind: 'refused', code: NOT_SERVED_CODE }
			if (answer.reason !== 'unreachable') return { kind: 'interrupted' }
			attempts++
		}
		return { kind: 'interrupted' }
	}

	/**
	 * Before the serving object is opened, by any operation (ADR-0070 §9): an outstanding in-place `arm` of the newest
	 * bookmark migration is settled first (`settleArm`), and no usable answer refuses the open. A rewound object opens only
	 * once a rollback of its migration settled (`rewoundMayOpen`): the failed version would migrate again on its boot.
	 */
	private async openGate(start: DataOperationRow): Promise<Published> {
		const latest = await this.records.latestBookmarkMigration(this.target.appId, this.target.env)
		this.lease.assertHeld()
		if (latest === null || latest.rewind_record === null) return { kind: 'acked', row: start }
		let row = start
		let migration = latest
		if (outstandingArm(migration)) {
			const settled = await this.settleArm(row, migration)
			if (settled.kind !== 'acked') return settled
			migration = await this.require(migration.id)
			// The open goes out at a generation above the fence's.
			row = await this.advance(settled.row, { step: row.step, generation: await this.allocate() })
		}
		if (migration.rewind_outcome === 'rewound' && !(await this.rollbackSettled(migration))) {
			return { kind: 'refused', code: REWOUND_BEFORE_ROLLBACK_CODE }
		}
		return { kind: 'acked', row }
	}

	/**
	 * An outstanding in-place `arm` of `migration` may still restore at the object's next reset, which would discard what
	 * an open admits. `verify` takes no barrier turn, so it may answer in the session that served the `arm`; a transition
	 * is acknowledged only after the `arm`'s turn, which it holds until the reset. So a fence `inspect` at this record's
	 * generation first, then `verify`: `present` spends the arm, `absent` is a rewound object, and no usable answer
	 * refuses with `rewind_unresolved`.
	 */
	private async settleArm(row: DataOperationRow, migration: DataOperationRow): Promise<Published> {
		const record = migration.rewind_record
		if (record === null) throw new Error('an outstanding arm names no migration record')
		const fenced = await this.publish(row, 'inspect')
		if (fenced.kind !== 'acked') return fenced
		const verified = await this.restoreRequest({ step: 'verify', object: await this.serving(), sentinel: migration.id, record })
		if (verified.kind === 'paused' || verified.kind === 'interrupted') return { kind: 'interrupted' }
		if (verified.kind === 'failed' || verified.value.step !== 'verify') return { kind: 'refused', code: REWIND_UNRESOLVED_CODE }
		const arms = migration.rewind_arms
		const fence = this.lease.fence()
		this.lease.assertWritten(
			verified.value.sentinel === 'present'
				? await this.records.rewindVerified(migration.id, arms, fence)
				: await this.records.rewindObserved(migration.id, arms, fence),
		)
		return fenced
	}

	/** Whether a rollback of the rewound `migration` settled: its own, or that of a recovery that rolled it back. */
	private async rollbackSettled(migration: DataOperationRow): Promise<boolean> {
		const rollbacks = [migration, ...(await this.records.rollbacksOf(migration.id))]
		this.lease.assertHeld()
		for (const rollback of rollbacks) {
			const run = rollback.revert_run_id === null ? null : await this.deps.repositories.runs.getRun(rollback.revert_run_id)
			this.lease.assertHeld()
			if (rewoundMayOpen(rollback, run?.status === 'succeeded', this.now())) return true
		}
		return false
	}

	/**
	 * A roll back and open's last check before its `open`, under an `inspect` fence at `row`'s generation: the migration
	 * it recovers is absent from the ledger. A run that never deployed migrated nothing; any other failed version may have
	 * committed unseen before the fence. A file found records the migration landed; it or a run without its snapshot fails
	 * `not_rewound`, leaving the object `inspect`; no answer leaves the step for the next pass. Absent, it goes to `open`
	 * at a new generation.
	 */
	private async rollbackOpenable(row: DataOperationRow, interruptedId: string): Promise<Step> {
		let fenced = row
		const migration = await this.recovered(interruptedId)
		if (claimsNothingMigrated(migration)) {
			const absence = await this.migrationAbsence(row, migration, row.revert_run_id)
			if (absence.kind === 'refused') return await this.failed(row, absence.code)
			if (absence.kind !== 'fenced') return { kind: 'done', result: absence.kind }
			if (absence.ledger === 'applied') this.lease.assertWritten(await this.records.migrationLanded(migration.id, this.lease.fence()))
			if (absence.ledger !== 'absent') return await this.failed(absence.row, NOT_REWOUND_CODE)
			fenced = absence.row
		}
		return { kind: 'next', row: await this.advance(fenced, { step: 'open', targetMode: 'open', generation: await this.allocate() }) }
	}

	/**
	 * Whether the object's ledger holds a file the failed bookmark `migration` brought (one its run bundles and the
	 * rollback's run does not), read under an `inspect` fence at `row`'s generation. The failed version retries its boot
	 * and may commit its migration without Control seeing the `ok`; the fence stops every later migrating boot, so a file
	 * absent now stays absent. `unknown` when either run holds no snapshot, which no later read changes; an object that
	 * gave no ledger is `interrupted`, and the step stays under the fence for the next pass.
	 */
	private async migrationAbsence(row: DataOperationRow, migration: DataOperationRow, rollbackRunId: string | null): Promise<MigrationAbsence> {
		const fenced = await this.publish(row, 'inspect')
		if (fenced.kind !== 'acked') return fenced
		const brought = await this.bundledMigrations(migration.run_id)
		const kept = await this.bundledMigrations(rollbackRunId)
		if (brought === null || kept === null) return { kind: 'fenced', row: fenced.row, ledger: 'unknown' }
		const view = await this.inspectWithRetry(await this.serving())
		if (view === null) return { kind: 'interrupted' }
		const applied = new Set(view.migrations.filter((entry) => entry.bundle === APPLICATION_BUNDLE).map((entry) => entry.name))
		const landed = brought.some((name) => !kept.includes(name) && applied.has(name))
		return { kind: 'fenced', row: fenced.row, ledger: landed ? 'applied' : 'absent' }
	}

	/** The application migration files a run bundles, from the snapshot it stored; `null` without the run or its snapshot. */
	private async bundledMigrations(runId: string | null): Promise<readonly string[] | null> {
		if (runId === null) return null
		const run = await this.deps.repositories.runs.getRun(runId)
		this.lease.assertHeld()
		if (run === null || run.snapshot_json === null) return null
		const snapshot = parseSnapshot(await this.deps.repositories.runs.document(run.snapshot_json))
		this.lease.assertHeld()
		return snapshot.migrations.map(({ name }) => name).filter(isBundledMigration)
	}

	/**
	 * A roll back and open's fence: `inspect` at the recovery's generation, an outstanding `arm` settled there, and then
	 * only a migration `rollbackOf` allows goes on to the rollback deploy. Its own run ends first, as an environment runs
	 * one run at a time.
	 */
	private async rollbackFence(row: DataOperationRow, migrationId: string): Promise<Step> {
		const fenced = await this.publish(row, 'inspect')
		if (fenced.kind === 'refused') return await this.failed(row, fenced.code)
		if (fenced.kind !== 'acked') return { kind: 'done', result: fenced.kind }
		let fencedRow = fenced.row
		let migration = await this.require(migrationId)
		if (outstandingArm(migration)) {
			const settled = await this.settleArm(fencedRow, migration)
			if (settled.kind === 'refused') return await this.failed(fencedRow, settled.code)
			if (settled.kind !== 'acked') return { kind: 'done', result: settled.kind }
			fencedRow = settled.row
			migration = await this.require(migrationId)
		}
		if (rollbackOf(migration) !== 'eligible') return await this.failed(fencedRow, NOT_REWOUND_CODE)
		await this.finishRun(migration, 'failed')
		return { kind: 'next', row: await this.advance(fencedRow, { step: 'revert' }) }
	}

	/**
	 * Retire every operation still running in the chain `recovery` recovers, through each recovery it names, so no older
	 * operation can later publish over the mode this recovery leaves. Each write is fenced on this holder's lease, and the
	 * recovery finishes only after them, so a successor that finds it unfinished retires the rest.
	 */
	private async retireChain(recovery: DataOperationRow, code: string): Promise<void> {
		const seen = new Set<string>([recovery.id])
		let next = recovery.recovers_operation_id
		while (next !== null && !seen.has(next)) {
			seen.add(next)
			const operation = await this.require(next)
			if (operation.state === 'running') await this.fail(operation, code)
			next = operation.recovers_operation_id
		}
	}

	/**
	 * Retire every older maintenance whose record still runs when `recovery` opens the environment past it. Only the newest
	 * operation is driven, so nothing would end such a record, and a request that follows it would wait for good.
	 */
	private async retireOpenedPast(recovery: DataOperationRow): Promise<void> {
		for (const maintenance of await this.records.runningMaintenancesBefore(recovery.app_id, recovery.env, recovery.id)) {
			await this.fail(maintenance, RECOVERED_OPEN_CODE)
		}
	}

	/** The operation a chain of recoveries starting at `id` recovers: through each interrupted recovery to what it recovers. */
	async recovered(id: string): Promise<DataOperationRow> {
		const seen = new Set<string>()
		let operation = await this.require(id)
		while (operation.kind === 'recovery' && operation.recovers_operation_id !== null && !seen.has(operation.id)) {
			seen.add(operation.id)
			operation = await this.require(operation.recovers_operation_id)
		}
		return operation
	}

	/**
	 * The operation `current` drives, itself or as its resumption, when it stands where it stood `NO_PROGRESS_PASSES` passes
	 * ago (`endsWithoutProgress`); otherwise counts this pass. The count belongs to `current` and to the progress on record,
	 * so an answered step or a person's resume starts it again.
	 */
	async stalled(current: DataOperationRow): Promise<DataOperationRow | null> {
		if (current.kind === 'recovery' && recoveryResolution(current) !== 'resume') return null
		const operation = await this.recovered(current.id)
		// A pass that died while it ended the restore left the recoveries above it running: this one ends them.
		if (operation.step === 'check' && operation.kind === 'restore' && operation.error_code === EXPORT_FAILED_CODE) return operation
		const move = operation.kind === 'relocate' && operation.state === 'running' ? await this.moveOf(operation) : null
		if (move === null ? !endsWithoutProgress(operation) : !MOVE_COUNTED.has(operation.step)) return null
		const restore = move?.restore ?? (operation.kind === 'restore' ? await this.restoreOf(operation) : null)
		const backup = operation.step === 'check' ? await this.backups.getRewoundForOperation(operation.id) : await this.backupOf(operation)
		const parts = backup === null ? [] : await this.backups.parts(backup.id)
		const progress = sha256Hex(JSON.stringify([
			current.id,
			operation.step,
			// Whether the dump ever began: starting it again gives it another id than the backup's own.
			backup === null
				? null
				: [backup.upload_id !== null || backup.dump_id !== backup.id, parts.length, backup.parts, backup.rehearsal_step, backup.rehearsal_cursor],
			[parts.filter((part) => part.deferred !== null).length, parts.filter((part) => part.linked === 1).length],
			restore === null ? null : [restore.import_step, restore.import_part, restore.import_cursor],
			...(move === null ? [] : [move.relocation.cursor, operation.deadline_at]),
		]))
		const counted = restore ?? operation
		const passes = counted.stalled_at === progress ? counted.stalled_passes : 0
		if (passes >= NO_PROGRESS_PASSES) return operation
		const { dataOperations, restores } = this.deps.repositories
		this.lease.assertWritten(await (restore === null ? dataOperations : restores).stalled(operation.id, passes + 1, progress, this.lease.fence()))
		return null
	}

	/**
	 * Ends `restore` at `check` without its rewound original's backup, as a refused one does, and the recoveries that resumed
	 * it. Only the clone is asked, to be `open`, since such a recovery may have closed it. The original stays `inspect`: one
	 * that never answers would hold the end back.
	 */
	async failRewoundBackup(current: DataOperationRow, restore: DataOperationRow): Promise<DataOperationOutcome> {
		const { clone } = await this.restoreOf(restore)
		const fenced = await this.advance(current, { step: current.step, generation: await this.allocate() })
		const opened = await this.publish(fenced, 'open', clone)
		if (opened.kind !== 'acked') {
			const result = opened.kind === 'refused' ? (await this.failed(fenced, opened.code)).result : opened.kind
			return { kind: 'driven', result, operation: await this.require(current.id) }
		}
		const backup = await this.backups.getRewoundForOperation(restore.id)
		this.lease.assertHeld()
		// An uploaded dump stays downloadable, as after a failed rehearsal.
		let checkpoint: BackupCheckpoint | undefined
		if (backup?.state === 'running') {
			checkpoint = { backupId: backup.id, outcome: backup.parts === null ? 'failed' : 'rehearsal_failed', code: NO_PROGRESS_CODE }
		}
		if (restore.state === 'running') await this.fail(restore, EXPORT_FAILED_CODE, checkpoint)
		if (current.id !== restore.id) {
			await this.retireChain(current, EXPORT_FAILED_CODE)
			await this.fail(current, EXPORT_FAILED_CODE)
		}
		return { kind: 'driven', result: 'failed', operation: await this.require(current.id) }
	}

	/**
	 * What a recovery that names `operation` acts on, `null` when that is not what the environment is stuck on now
	 * (`recoveryTarget`) or the target does not take `resolution`. The target may be named by its own id, by the newest
	 * operation that stopped on it, or by one whose chain leads to the same operation: another recovery of it, or the
	 * operation itself under a recovery that still runs. A maintenance, a backup or a recovery of one above an unsettled
	 * restore or relocation records no link to it, so the target itself is recovered.
	 */
	async stuckOn(operation: DataOperationRow, resolution: DataOperationResolution): Promise<DataOperationRow | null> {
		const target = await recoveryTarget(this.deps, this.target)
		this.lease.assertHeld()
		if (target === null || !target.resolutions.includes(resolution)) return null
		if ((await this.recovered(operation.id)).id === (await this.recovered(target.operation.id)).id) return operation
		if (operation.id !== target.stoppedBy?.id) return null
		return PASS_OWNED.has(target.operation.kind) ? target.operation : operation
	}

	private async require(id: string): Promise<DataOperationRow> {
		const row = await this.read(id)
		if (row === null) throw new Error('a data operation vanished')
		return row
	}

	private async requireBackup(id: string): Promise<BackupRow> {
		const row = await this.backups.get(id)
		this.lease.assertHeld()
		if (row === null) throw new Error('a backup vanished')
		return row
	}

	private async allocate(): Promise<number> {
		this.lease.assertHeld()
		return await this.records.allocateGeneration(this.target.appId, this.target.env)
	}

	private async advance(
		row: DataOperationRow,
		change: Omit<DataOperationAdvance, 'expectedStep'>,
		checkpoint?: BackupCheckpoint,
	): Promise<DataOperationRow> {
		// Under this holder's lease nobody else moves the step, so a refused write means the lease is gone.
		this.lease.assertWritten(await this.records.advance(row.id, { expectedStep: row.step, ...change }, this.lease.fence(), checkpoint))
		return await this.require(row.id)
	}

	private async finish(row: DataOperationRow, checkpoint?: BackupCheckpoint): Promise<void> {
		this.lease.assertWritten(await this.records.finish(row.id, this.lease.fence(), checkpoint))
	}

	private async fail(row: DataOperationRow, code: string, checkpoint?: BackupCheckpoint): Promise<void> {
		this.lease.assertWritten(await this.records.fail(row.id, code, this.lease.fence(), checkpoint))
	}

	private async failed(
		row: DataOperationRow,
		code: string,
		checkpoint?: BackupCheckpoint,
	): Promise<{ readonly kind: 'done'; readonly result: 'failed' }> {
		await this.fail(row, code, checkpoint)
		return { kind: 'done', result: 'failed' }
	}
}

/**
 * Whether a rewound object may open after `rollback`, by any path: the migration's own rollback, or a recovery's that
 * rolled it back and opens. Only once it settled as the automatic `check` requires: the rollback deploy succeeded, and
 * `check` waited in `inspect` to its recorded deadline, after which the failed version's instance is gone, and moved on
 * (to `open`, or to `restrict`). A successful deploy alone is not enough.
 */
export function rewoundMayOpen(rollback: DataOperationRow, rollbackSucceeded: boolean, nowMs: number): boolean {
	if (!rollbackSucceeded) return false
	if (rollback.step === 'restrict' || rollback.step === 'open') return true
	return rollback.step === 'check' && (rollback.target_mode === 'open' || (rollback.deadline_at !== null && nowMs >= rollback.deadline_at * 1000))
}

/**
 * Whether a recovery may roll `operation` back and open: a failed bookmark migration of which nothing migrated stays.
 * Its object is rewound, its migration rolled back in its own transaction, its record was never written, or its run
 * never deployed. `arm` while an in-place `arm` is outstanding: the recovery's own fence and `verify` decide first. A
 * failed version that answered `ok` after all, or whose migration a later read found in the object's ledger
 * (`candidate_recovered`), migrated whatever its failure said, so the old code would run over its schema.
 */
export function rollbackOf(operation: DataOperationRow): 'eligible' | 'arm' | 'ineligible' {
	if (operation.kind !== 'migrate' || operation.records_bookmark !== 1 || operation.state !== 'failed') return 'ineligible'
	if (operation.candidate_recovered === 1) return 'ineligible'
	if (outstandingArm(operation)) return 'arm'
	if (claimsNothingMigrated(operation)) return 'eligible'
	return operation.error_code === DEPLOY_NOT_STARTED_CODE ? 'eligible' : 'ineligible'
}

/**
 * A bookmark migration whose record says nothing of it stays: rewound in place, rolled back in its own transaction, or
 * never written. Its failed version may still have committed it unseen, so its absence is established before an open.
 */
function claimsNothingMigrated(migration: DataOperationRow): boolean {
	return migration.rewind_outcome === 'rewound' || migration.migration_failure === 'rolled_back' || migration.migration_failure === 'record_unwritable'
}

/** An in-place `arm` was counted, and no `verify` after a proven reset answered for it. */
function outstandingArm(migration: DataOperationRow): boolean {
	return migration.rewind_record !== null && migration.rewind_outcome === null && migration.rewind_arms > migration.rewind_verified
}

const DATA_REFUSALS: ReadonlySet<string> = new Set(OPS_DATA_REFUSALS)

/** Whether a failed restore step's code is the object's refusal, which it answers before it changes anything. */
function isDataRefusal(code: string): boolean {
	return DATA_REFUSALS.has(code)
}

/** How long a restore waits after an `arm` before its `verify`: the object resets only once it answered. */
const RESET_GRACE_MS = 2_000
/** How many `arm`s a rewind sends before it fails: one that never resets the object is not tried for ever. */
const MAX_ARMS = 3

/**
 * A relocation's recorded progress: the last key the scan or the copy finished a page at; for the verify, the last key
 * found equal, the key in progress with the bytes of it compared, and whether it is to be copied again first. It names
 * its step, so the next step's start never reads the previous step's progress. `upload` is the state of an object written in
 * parts (`ProviderFilesRelocation.copyStep`).
 */
const relocationCursor = z.discriminatedUnion('step', [
	z.object({ step: z.literal('scan'), after: z.string() }),
	z.object({ step: z.literal('copy'), after: z.string().nullable(), upload: z.object({ key: z.string(), state: z.string() }).optional() }),
	z.object({
		step: z.literal('verify'),
		after: z.string().nullable(),
		key: z.string().nullable(),
		offset: z.number().int().nonnegative(),
		recopy: z.boolean(),
		upload: z.string().optional(),
	}),
])

type RelocationCursor = z.infer<typeof relocationCursor>

type VerifyCursor = Omit<Extract<RelocationCursor, { readonly step: 'verify' }>, 'step'>

/** A recorded cursor, read again with its schema: Control wrote it, so one that does not parse is a fault. */
function parseRelocationCursor(text: string | null): RelocationCursor | null {
	if (text === null) return null
	const parsed = relocationCursor.safeParse(parseRecorded(text))
	if (!parsed.success) throw new Error("a relocation's recorded progress does not parse")
	return parsed.data
}

/** The index of the first of `keys`, in ascending order, past `after`; their length when none is. */
function firstAfter(keys: readonly string[], after: string): number {
	let low = 0
	let high = keys.length
	while (low < high) {
		const middle = (low + high) >>> 1
		if ((keys[middle] ?? '') <= after) low = middle + 1
		else high = middle
	}
	return low
}

/** Where the scan or the copy carries on: after the last key a recorded page ended at, or from the start. */
function listedAfter(text: string | null, step: 'scan' | 'copy'): string | null {
	const cursor = parseRelocationCursor(text)
	return cursor?.step === step ? cursor.after : null
}

/** The object the copy was writing in parts, with the provider's state of it; `null` between two objects. */
function startedUpload(text: string | null): { readonly key: string; readonly state: string } | null {
	const cursor = parseRelocationCursor(text)
	return cursor?.step === 'copy' ? cursor.upload ?? null : null
}

function verifyCursor(text: string | null): VerifyCursor {
	const cursor = parseRelocationCursor(text)
	if (cursor?.step !== 'verify') return { after: null, key: null, offset: 0, recopy: false }
	const { step: _step, ...verify } = cursor
	return verify
}

/** Whether a copy carries the original's HTTP and custom metadata exactly. */
/** A relocation's two buckets, as `sameObject` compares an object across them. */
function relocationBuckets(relocation: RelocationRow): { readonly target: string; readonly source: string } {
	return { source: relocation.source_bucket, target: relocation.target_bucket }
}

function sameMetadata(original: ProviderFilesObjectHead, copy: ProviderFilesObjectHead): boolean {
	return sameEntries(original.httpMetadata, copy.httpMetadata) && sameEntries(original.customMetadata, copy.customMetadata)
}

function sameEntries(a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean {
	const keys = Object.keys(a)
	return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && a[key] === b[key])
}

/** A failed run no provider accepted, or that reported stopping before its first migration or deploy. */
function changedNothing(run: RunRow): boolean {
	return run.status === 'failed' && (run.external_run_id === null || run.failure_cause === 'untouched')
}

/** The run a restore's deploy names, `null` before it was named. */
function restoreRun(restore: RestoreRow, deploy: RestoreDeploy): string | null {
	switch (deploy) {
		case 'list':
			return restore.list_run_id
		case 'point':
			return restore.point_run_id
		case 'revert':
			return restore.revert_run_id
	}
}

/** A move's records (ADR-0113 §5): its relocation, its restore, and the objects the environment listed before it. */
interface Move {
	readonly relocation: RelocationRow
	readonly restore: RestoreRow
	readonly listed: readonly string[]
}

/** The objects a move's versions in the jurisdiction list: the serving name, which is empty there, the rehearsal and the clone. */
function movedObjects(restore: RestoreRow): readonly string[] {
	return [restore.original, OPS_REHEARSAL_OBJECT, restore.clone]
}

/** Whether a provider accepted the deploy `run` made, so that its version may serve. */
function providerAccepted(run: RunRow | null): boolean {
	return run !== null && !changedNothing(run) && (run.status === 'succeeded' || run.external_run_id !== null)
}

/** The mode each of a move's objects holds at `step`, for the steps at which it is known which version answers. */
function moveModes(step: DataOperationStep, { restore }: Move): readonly (readonly [string, OpsMode])[] {
	switch (step) {
		case 'create':
		case 'scan':
		case 'open':
			return [[restore.original, 'open']]
		case 'restrict':
		case 'backup':
		case 'copy':
		case 'verify':
			return [[restore.original, 'read-only']]
		case 'import':
			return [[restore.original, 'inspect'], [restore.clone, 'inspect']]
		case 'promote':
		case 'deploy':
		case 'serve':
		case 'seal':
			return [[restore.original, 'inspect'], [restore.clone, 'open']]
		default:
			throw new Error(`a move publishes no mode at ${step}`)
	}
}

/**
 * The mode each of a restore's objects holds at `step`, as the step itself publishes it at the record's generation: the
 * original `open` until it is frozen, `read-only` while it is backed up and the clone `inspect` while it imports, then
 * the clone `open` and the original `inspect`, both `inspect` while traffic goes back, and at `open` the original `open`
 * with the clone fenced `inspect` once it may have been opened.
 */
function restoreModes(step: DataOperationStep, restore: RestoreRow, objects: ApplicationObjects): readonly (readonly [string, OpsMode])[] {
	switch (step) {
		case 'list':
		case 'copy':
			return [[restore.original, 'open']]
		case 'restrict':
		case 'backup':
		case 'verify':
			return [[restore.original, 'read-only']]
		case 'import':
			return [[restore.original, 'read-only'], [restore.clone, 'inspect']]
		case 'promote':
		case 'point':
		case 'serve':
		case 'rewind':
		case 'check':
			return [[restore.clone, 'open'], [restore.original, 'inspect']]
		case 'revert':
			return [[restore.clone, 'inspect'], [restore.original, 'inspect']]
		case 'open': {
			const fenced = objects.objects.includes(restore.clone) && restore.failure !== null && CLONE_OPENED_CODES.has(restore.failure)
			return fenced ? [[restore.clone, 'inspect'], [restore.original, 'open']] : [[restore.original, 'open']]
		}
		default:
			throw new Error(`a restore has no step ${step}`)
	}
}

/** Why a restore that reached `open` stops: its backup or rehearsal failed, or the code it recorded. */
function reopenedRestoreCode(backup: BackupRow, restore: RestoreRow): string {
	if (backup.rehearsal === 'failed') return REHEARSAL_FAILED_CODE
	if (backup.state === 'failed') return backup.error_code === NOT_SERVED_CODE ? NOT_SERVED_CODE : BACKUP_FAILED_CODE
	if (restore.failure === null) throw new Error('a restore reached open with nothing recorded against it')
	return restore.failure
}

/**
 * Whether the rewound original's migration ledger is one the clone's could have grown from: every migration the original
 * applied, the clone applied too, under the same checksum. The clone holds the original's data as it was frozen, and
 * the original at an earlier time can only miss migrations, never hold another.
 */
export function ledgerWithin(original: readonly OpsMigration[], clone: readonly OpsMigration[]): boolean {
	const key = (row: OpsMigration): string => JSON.stringify([row.bundle, row.name, row.checksum])
	const applied = new Set(clone.map(key))
	return original.every((row) => applied.has(key(row)))
}

/** Whether the object's ledger holds each of the application migration files `names`. */
function holdsEvery(ledger: readonly OpsMigration[], names: readonly string[]): boolean {
	const applied = new Set(ledger.filter((row) => row.bundle === APPLICATION_BUNDLE).map((row) => row.name))
	return names.every((name) => applied.has(name))
}

/** Whether the object's ledger holds each of the application migration files `files`, with its checksum. */
function holdsEveryFile(ledger: readonly OpsMigration[], files: readonly MigrationEntry[]): boolean {
	const applied = new Map(ledger.filter((row) => row.bundle === APPLICATION_BUNDLE).map((row) => [row.name, row.checksum]))
	return files.every((file) => applied.get(file.name) === file.checksum)
}

/** The checkpoint that fails a backup still running with `code`; none once it ended. */
function failedBackup(backup: BackupRow, code: string): BackupCheckpoint | undefined {
	return backup.state === 'running' ? { backupId: backup.id, outcome: 'failed', code } : undefined
}

function invalidAnswer(): DataStop {
	return { kind: 'failed', code: 'invalid_answer' }
}

/** Whether a complete answer's manifest is the dump Control recorded: its id, source, bookmark, parts and tables. */
export function describes(
	manifest: OpsDumpManifest,
	backup: BackupRow,
	bookmark: string,
	parts: readonly OpsUploadedPart[],
	tables: readonly OpsDumpTable[],
): boolean {
	const sameParts = manifest.parts.length === parts.length && manifest.parts.every((part, index) => {
		const recorded = parts.at(index)
		return recorded !== undefined && part.part === recorded.part && part.size === recorded.size && part.sha256 === recorded.sha256
	})
	const sameTables = manifest.tables.length === tables.length && manifest.tables.every((table, index) => {
		const recorded = tables.at(index)
		return recorded !== undefined && table.name === recorded.name && table.rows === recorded.rows && table.hash === recorded.hash
	})
	return manifest.dump === backup.dump_id && manifest.object === backup.object && manifest.consistent && manifest.bookmark === bookmark && sameParts
		&& sameTables
}

/**
 * What Control recorded of a completed export, from its part answers: the parts and tables a manifest must state. `null`
 * for a backup with no bookmark, whose export never began. A record that does not parse throws.
 */
export function recordedExport(
	backup: Pick<BackupRow, 'bookmark'>,
	partRows: readonly BackupPartRow[],
): { readonly bookmark: string; readonly parts: readonly OpsUploadedPart[]; readonly tables: readonly OpsDumpTable[] } | null {
	if (backup.bookmark === null) return null
	const parts = partRows.map(recordedPart)
	return { bookmark: backup.bookmark, parts: parts.map((part) => part.uploaded), tables: parts.flatMap((part) => part.tables) }
}

/** A recorded part's answer, read again with the wire's parser: Control wrote it, so one that does not parse is a fault. */
function recordedPart(row: BackupPartRow): OpsExportPartAck {
	const ack = parseOpsExportPartAck(parseRecorded(row.ack))
	if (ack === null) throw new Error('a recorded backup part does not parse')
	return ack
}

function recordedVerify(text: string): OpsImportVerifyAck {
	const ack = parseOpsImportVerifyAck(parseRecorded(text))
	if (ack === null) throw new Error('a recorded verify answer does not parse')
	return ack
}

function parseRecorded(text: string): unknown {
	try {
		return JSON.parse(text)
	} catch {
		return null
	}
}

export interface HttpOpsTransportDeps {
	/**
	 * The plaintext ops keys to try, newest first, at most two, each with the domain a deploy handed it to; empty while
	 * none is issued. Never logged.
	 */
	opsKeysFor(appId: string, env: string): Promise<readonly OpsKey[]>
	fetch?: (input: string, init: RequestInit) => Promise<Response>
}

/**
 * The ops channel over HTTPS: `POST https://<domain>/__fabrika/ops/<operation>` with an ops key, at the domain that key
 * was deployed to, never the one the registry names now (a domain changed since the last deploy receives no key).
 */
export function httpOpsTransport(deps: HttpOpsTransportDeps): OpsTransport {
	const send = deps.fetch ?? ((input: string, init: RequestInit) => fetch(input, init))

	async function call(
		target: OpsTarget,
		operation: OpsOperation,
		body: OpsRequest,
		signal: AbortSignal,
	): Promise<{ readonly status: number; readonly body: unknown } | OpsUnavailable> {
		const keys = (await deps.opsKeysFor(target.appId, target.env)).flatMap(({ key, domain }) => {
			const origin = channelOrigin(domain)
			return origin === null ? [] : [{ key, origin }]
		})
		if (keys.length === 0) return 'no_channel'
		// While a rotation reconciles the running version accepts either key; its uniform refusal moves on to the next.
		for (const { key, origin } of keys) {
			const answer = await attempt(origin, operation, body, key, signal)
			if (answer !== 'refused') return answer
		}
		return 'unreachable'
	}

	async function attempt(
		origin: string,
		operation: OpsOperation,
		body: OpsRequest,
		key: string,
		signal: AbortSignal,
	): Promise<{ readonly status: number; readonly body: unknown } | OpsUnavailable | 'refused'> {
		const bounded = AbortSignal.any([signal, AbortSignal.timeout(OPS_REQUEST_TIMEOUT_MS)])
		try {
			// No redirect is followed: the key goes to the environment's own domain and nowhere else.
			const response = await send(`${origin}${opsPath(operation)}`, {
				method: OPS_METHOD,
				headers: { authorization: `Bearer ${key}`, 'content-type': OPS_CONTENT_TYPE },
				body: JSON.stringify(body),
				redirect: 'manual',
				signal: bounded,
			})
			const text = await response.text()
			if (response.status === OPS_REFUSAL_STATUS) return text === '' ? 'refused' : 'channel_refused'
			if (response.status === NOT_IMPLEMENTED_STATUS && notImplemented(text)) return 'not_served'
			if (response.status >= 500) return 'unreachable'
			if (response.status !== 200 && response.status !== OPS_STALE_STATUS && response.status !== OPS_DATA_REFUSED_STATUS) return 'invalid_answer'
			try {
				return { status: response.status, body: JSON.parse(text) }
			} catch {
				return 'invalid_answer'
			}
		} catch {
			// The error is dropped whole: nothing that may carry the request, and so the key, leaves here.
			signal.throwIfAborted()
			return 'unreachable'
		}
	}

	async function state(target: OpsTarget, body: OpsStateRequest, signal: AbortSignal): Promise<OpsFencedAnswer<OpsStateAck>> {
		const answer = await call(target, 'state', body, signal)
		if (typeof answer === 'string') return { kind: 'unavailable', reason: answer }
		// Only a dump step is refused with a reason.
		if (answer.status === OPS_DATA_REFUSED_STATUS) return { kind: 'unavailable', reason: 'invalid_answer' }
		return settled(answer, parseOpsStateAck)
	}

	async function migrate(target: OpsTarget, body: OpsMigrateRequest, signal: AbortSignal): Promise<OpsMigrateAnswer> {
		const answer = await call(target, 'migrate', body, signal)
		if (typeof answer === 'string') return { kind: 'unavailable', reason: answer }
		// The 422 of a failed migrating boot (ADR-0069 §3); a release before the gate never sends one.
		if (answer.status === OPS_MIGRATION_FAILED_STATUS) {
			const failure = parseOpsMigrationFailure(answer.body)
			return failure === null ? { kind: 'unavailable', reason: 'invalid_answer' } : { kind: 'failed', failure }
		}
		return settled(answer, parseOpsMigrateAck)
	}

	async function data<T>(
		target: OpsTarget,
		operation: 'export' | 'import' | 'restore' | 'erase',
		body: OpsExportRequest | OpsImportRequest | OpsRestoreRequest | OpsEraseRequest,
		signal: AbortSignal,
		parse: (body: unknown) => T | null,
	): Promise<OpsDataAnswer<T>> {
		const answer = await call(target, operation, body, signal)
		if (typeof answer === 'string') return { kind: 'unavailable', reason: answer }
		if (answer.status === OPS_DATA_REFUSED_STATUS) {
			const refusal = parseOpsDataRefusal(answer.body)
			return refusal === null ? { kind: 'unavailable', reason: 'invalid_answer' } : { kind: 'refused', refusal }
		}
		return settled(answer, parse)
	}

	return {
		async inspect(target, request, signal) {
			const answer = await call(target, 'inspect', request, signal)
			if (typeof answer === 'string') return { kind: 'unavailable', reason: answer }
			if (answer.status !== 200) return { kind: 'unavailable', reason: 'invalid_answer' }
			const inspection: OpsInspection | null = request.content
				? nullable(parseOpsContentView(answer.body), (view) => ({ content: true, view }))
				: nullable(parseOpsView(answer.body), (view) => ({ content: false, view }))
			return inspection === null ? { kind: 'unavailable', reason: 'invalid_answer' } : { kind: 'ok', value: inspection }
		},
		state,
		migrate,
		export: (target, request, signal) => data(target, 'export', request, signal, (body) => parseExportAck(request, body)),
		import: (target, request, signal) => data(target, 'import', request, signal, (body) => parseImportAck(request, body)),
		restore: (target, request, signal) => data(target, 'restore', request, signal, (body) => parseRestoreAck(request, body)),
		erase: (target, request, signal) =>
			data(target, 'erase', request, signal, (body) => {
				const ack = parseOpsEraseAck(body)
				return ack?.step === request.step ? ack : null
			}),
	}
}

type OpsRequest =
	| OpsInspectRequest
	| OpsStateRequest
	| OpsMigrateRequest
	| OpsExportRequest
	| OpsImportRequest
	| OpsRestoreRequest
	| OpsEraseRequest

/** A 200 or a 409 of a mutating request, parsed: the stale refusal names what the object published. */
function settled<T>(answer: { readonly status: number; readonly body: unknown }, parse: (body: unknown) => T | null): OpsFencedAnswer<T> {
	if (answer.status === OPS_STALE_STATUS) {
		const refusal = parseOpsStaleRefusal(answer.body)
		return refusal === null ? { kind: 'unavailable', reason: 'invalid_answer' } : { kind: 'stale', published: refusal.published }
	}
	const value = parse(answer.body)
	return value === null ? { kind: 'unavailable', reason: 'invalid_answer' } : { kind: 'ok', value }
}

/** The answer to an export step, by the parser of the step it answers. */
function parseExportAck(request: OpsExportRequest, body: unknown): OpsExportAck | null {
	switch (request.step) {
		case 'begin':
			return parseOpsExportBeginAck(body)
		case 'part':
			return parseOpsExportPartAck(body)
		case 'complete':
			return parseOpsExportCompleteAck(body)
	}
}

/** The answer to an import step, by the parser of the step it answers. */
function parseImportAck(request: OpsImportRequest, body: unknown): OpsImportAck | null {
	switch (request.step) {
		case 'begin':
			return parseOpsImportBeginAck(body)
		case 'part':
			return parseOpsImportPartAck(body)
		case 'link':
			return parseOpsImportLinkAck(body)
		case 'verify':
			return parseOpsImportVerifyAck(body)
		case 'complete':
			return parseOpsImportCompleteAck(body)
		case 'discard':
			return parseOpsImportDiscardAck(body)
	}
}

/** The answer to a restore step, by the parser of the step it answers. */
function parseRestoreAck(request: OpsRestoreRequest, body: unknown): OpsRestoreAck | null {
	switch (request.step) {
		case 'prepare':
			return parseOpsRestorePrepareAck(body)
		case 'arm':
			return parseOpsRestoreArmAck(body)
		case 'verify':
			return parseOpsRestoreVerifyAck(body)
	}
}

/** The status of a release's object that serves the channel but not the operation: `{ refused: 'not_implemented' }`. */
const NOT_IMPLEMENTED_STATUS = 501

function notImplemented(text: string): boolean {
	try {
		const body: unknown = JSON.parse(text)
		return typeof body === 'object' && body !== null && Object.keys(body).length === 1 && Reflect.get(body, 'refused') === 'not_implemented'
	} catch {
		return false
	}
}

/** `https://<domain>` for a stored domain that is a bare host, else `null`: a stored record is parsed before use. */
function channelOrigin(domain: string | null): string | null {
	if (domain === null) return null
	try {
		const url = new URL(`https://${domain}`)
		return url.host === domain && url.pathname === '/' ? url.origin : null
	} catch {
		return null
	}
}

function nullable<T, R>(value: T | null, map: (value: T) => R): R | null {
	return value === null ? null : map(value)
}
