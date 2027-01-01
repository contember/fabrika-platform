import { DEFAULT_APPLICATION_OBJECT, OPS_REHEARSAL_OBJECT, type OpsMigrationFailureReason } from '@fabrika/auth-core'
import type { SqlDatabase, SqlStatement } from '@fabrika/platform'
import { type LeaseFence, runLeaseKey } from '../lease'
import { type BackupCheckpoint, backupCheckpoint } from './backups'
import { firstRow } from './returning'

/** What an environment's object admits (ADR-0069 §3). */
export type MaintenanceMode = 'open' | 'read-only' | 'closed' | 'inspect'

export type DataOperationKind = 'maintenance' | 'backup' | 'migrate' | 'recovery' | 'restore' | 'relocate'

/**
 * `restrict` and `open` publish a generation; `backup`, `verify`, `deploy` and `migrate` run between them. A recovery
 * first `reconcile`s the record with the object's published state, and `resume` hands back to the interrupted operation.
 * A restore also `list`s its clone, `import`s into it, `promote`s it, `point`s ordinary traffic at it, waits for it to
 * `serve`, `rewind`s the original and `check`s its schema; `revert` points traffic back at the original. A bookmark
 * migration `rewind`s a committed, never-booted migration in place, `revert` is its rollback deploy, `check` waits for
 * its `ok`, and `restrict` publishes `closed`. A files bucket relocation (ADR-0070 §12) `create`s the new bucket, `scan`s
 * the old one, `restrict`s, `copy`s and `verify`s, `point`s the deploy at the new bucket, `confirm`s the binding, `seal`s
 * the old bucket and `open`s. An import that copies stored files from another environment `copy`s them between `list`
 * and `restrict` (ADR-0099).
 */
export type DataOperationStep =
	| 'reconcile'
	| 'restrict'
	| 'backup'
	| 'verify'
	| 'deploy'
	| 'migrate'
	| 'resume'
	| 'open'
	| 'list'
	| 'import'
	| 'promote'
	| 'point'
	| 'serve'
	| 'rewind'
	| 'check'
	| 'revert'
	| 'create'
	| 'scan'
	| 'copy'
	| 'confirm'
	| 'seal'

export const DATA_OPERATION_STATES = ['running', 'succeeded', 'failed'] as const

export type DataOperationState = (typeof DATA_OPERATION_STATES)[number]

/**
 * What a recovery does after its fence: resume the interrupted operation, open the object, or roll back and open (a
 * fresh rollback deploy of a failed bookmark migration, the wait after it, then the open). The column holds `resume` or
 * `open`; a roll back and open is `open` with `recovery_rollback` = 1.
 */
export type DataOperationResolution = 'resume' | 'open' | 'rollback'

/** What the `resolution` column holds: SQLite cannot widen its CHECK without rebuilding the table. */
export type StoredResolution = Exclude<DataOperationResolution, 'rollback'>

/** The outcomes of an in-place rewind (ADR-0070 §9). */
export const REWIND_OUTCOMES = ['rewound', 'refused'] as const

export type RewindOutcome = (typeof REWIND_OUTCOMES)[number]

export interface DataOperationRow {
	id: string
	app_id: string
	env: string
	kind: DataOperationKind
	step: DataOperationStep
	/** The mode the operation requires of the object at its step. */
	target_mode: MaintenanceMode
	/** The latest generation the operation reserved; it only rises. */
	generation: number
	state: DataOperationState
	/** A code once failed; never free text. */
	error_code: string | null
	/** An opaque principal id (as `runActor`), never an email or label. */
	actor: string
	created_at: number
	updated_at: number
	finished_at: number | null
	/** A recovery's interrupted operation, of the same environment; `null` for every other kind. */
	recovers_operation_id: string | null
	/** A recovery's choice after its fence; `null` for every other kind. */
	resolution: StoredResolution | null
	/** The run a `migrate` operation deploys, of the same environment; `null` for every other kind. */
	run_id: string | null
	/** 1 for a `migrate` operation whose candidate records the migration bookmark: it restricts nothing (ADR-0069 §3). */
	records_bookmark: number
	/** 1 for a `migrate` operation whose candidate brings a migration with a `dataLoss` statement. */
	data_loss: number
	/** Unix seconds: how long a bookmark migration waits at `migrate` or `check` for an answer of the new version. */
	deadline_at: number | null
	/** The rollback deploy of a failed bookmark migration, named once before it is created. */
	revert_run_id: string | null
	/** Why the new version of a bookmark migration answered `migration_failed`, which decides its recovery. */
	migration_failure: OpsMigrationFailureReason | null
	/** 1 once the provider deployed a bookmark migration's run, which stays running until the migration ends. */
	deployed: number
	/** The Worker version that answered a bookmark migration's `migration_failed`; `null` while unknown. */
	candidate_version: string | null
	/**
	 * 1 when that version answered `ok` while the rollback deployed, or the object's ledger was found holding the migration
	 * before an open: it landed, so no roll back and open recovers it.
	 */
	candidate_recovered: number
	/** The migration record an in-place rewind names (ADR-0070 §9): the one the new version's `committed` 422 answered. */
	rewind_record: string | null
	/** `prepare`'s bookmarks, recorded before anything is armed. */
	rewind_current: string | null
	rewind_target: string | null
	/** Each `arm`, counted before it is sent. */
	rewind_arms: number
	/** The undo bookmark an answered `arm` returned; `null` while none answered. */
	rewind_undo: string | null
	/**
	 * How many arms a `verify` answered `present` after a transition proved their reset; an arm counted beyond it is
	 * outstanding while the outcome is unknown.
	 */
	rewind_verified: number
	/** `rewound` once `verify` found the sentinel gone; `refused` when the object refused the rewind. */
	rewind_outcome: RewindOutcome | null
	/** The object's reason for a refused rewind. */
	rewind_refusal: string | null
	/** 1 for a recovery that rolls back and opens; 0 for every other operation. */
	recovery_rollback: number
	/** The status of a files request the storage refused for good (ADR-0070 §12); `null` while none was. */
	files_refusal_status: number | null
	/** That refusal's storage error code, `AccessDenied` say; `null` when it named none. */
	files_refusal_code: string | null
	/**
	 * A `restore` that imports a dump the environment did not take (ADR-0099): the dump's id under
	 * `__fabrika/backups/import/`, and the digest of its manifest a person approved. `null` for every other operation.
	 */
	import_dump: string | null
	import_digest: string | null
	/** Why the object refused a step of the operation's import, its refusal code; `null` while none was. */
	import_refusal: string | null
	/** The table that refusal named; `null` when it named none. */
	import_refusal_table: string | null
	/**
	 * An import that copies the stored files its rows name from another environment of the application (ADR-0099): that
	 * environment, and the SHA-256 and the number of the keys file a person approved. `null` for every other operation.
	 */
	files_from_env: string | null
	files_from_digest: string | null
	files_from_count: number | null
	/** The last key of the keys file the copy handled, copied or found missing; `null` before the first. */
	files_after: string | null
	/** How many keys the copy copied, and how many the source bucket did not hold. */
	files_copied: number
	files_missing: number
	/**
	 * A `restore` whose clone loads one of the environment's recorded backups instead of the freeze backup (ADR-0070 §9):
	 * that backup's id. It ends once the clone serves, and nothing is rewound. `null` for every other operation.
	 */
	restore_backup: string | null
	/** The digest of that backup's manifest Control verified at the start, which every importer step names; `null` with it. */
	restore_backup_digest: string | null
	/** How many passes began while a migration's recorded progress was the one `stalled_at` is the digest of; a restore counts in its own record. */
	stalled_passes: number
	stalled_at: string | null
}

export interface DataOperationFields {
	id: string
	appId: string
	env: string
	step: DataOperationStep
	targetMode: MaintenanceMode
	/** Allocated by `allocateGeneration` before the operation sends any request under it. */
	generation: number
	/** An opaque principal id (as `runActor`), never an email or label. */
	actor: string
}

export type DataOperationInput =
	& DataOperationFields
	& (
		| { kind: Exclude<DataOperationKind, 'recovery' | 'migrate' | 'restore' | 'relocate'> }
		| { kind: 'recovery'; recovers: { operationId: string; resolution: DataOperationResolution } }
		| { kind: 'migrate'; runId: string; recordsBookmark: boolean; dataLoss: boolean }
		| { kind: 'restore'; restore: { at: string; original: string; clone: string }; import?: OperationImport; backup?: { id: string; digest: string } }
		| {
			kind: 'relocate'
			relocation: RelocationBuckets
			/** A move into a jurisdiction (ADR-0113 §5): the object it moves, the one it loads there, and what was listed before. */
			move?: { readonly at: string; readonly original: string; readonly clone: string; readonly listed: readonly string[] }
		}
	)

/** The uploaded dump an import loads into its clone (ADR-0099), and the digest of the manifest a person approved. */
export interface OperationImport {
	readonly dump: string
	readonly digest: string
	/** The stored files it copies from another environment of the application first. */
	readonly filesFrom?: OperationFilesFrom
}

/** Where an import's stored files come from (ADR-0099): an environment of the same application, and the approved keys file. */
export interface OperationFilesFrom {
	readonly env: string
	readonly digest: string
	readonly count: number
}

/** How far an import's copy of stored files went: the last key it handled, and its counts. */
export interface FilesCopyProgress {
	readonly after: string
	readonly copied: number
	readonly missing: number
}

/** The buckets a relocation moves between: the source at its recorded location (`null`: as created), the target at the hint. */
export interface RelocationBuckets {
	readonly sourceBucket: string
	readonly sourceLocation: string | null
	readonly targetBucket: string
	readonly targetLocation: string
}

export interface DataOperationAdvance {
	/** The step the caller read; another one means it lost a race and nothing changes. */
	expectedStep: DataOperationStep
	step: DataOperationStep
	targetMode?: MaintenanceMode
	/** A freshly allocated generation, above the recorded one. */
	generation?: number
	/** The environment's pointer, recorded in the same batch only once the operation moved (a restore's deploys). */
	objects?: { readonly serving: string; readonly listed: readonly string[] }
	/**
	 * The environment's files bucket location, recorded in the same batch only once the deployed version binds it (a
	 * relocation's `confirm`, or a recovery past one); `null` is the bucket it was created with.
	 */
	filesLocation?: string | null
	/** The jurisdiction of `objects`, recorded with them when a move changes it (ADR-0113 §5); `null` is none. */
	jurisdiction?: string | null
	/** Unix seconds: the wait of the step it moves to (`deadline_at`). */
	deadlineAt?: number
	/** The reason the new version's `migration_failed` named, recorded once with the step it decides. */
	migrationFailure?: OpsMigrationFailureReason
	/** The Worker version that answered it. */
	candidateVersion?: string
	/** The failed version answered `ok` while the rollback deployed, or its migration was found in the ledger. */
	candidateRecovered?: true
	/** The migration record the in-place rewind names. */
	rewindRecord?: string
	/** The rewind's outcome, with the object's reason when it refused. */
	rewind?: { readonly outcome: 'rewound' } | { readonly outcome: 'refused'; readonly refusal: string }
}

const ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/
/** A storage's own error code, as S3 names one. */
const STORAGE_CODE = /^[A-Za-z]{1,64}$/
/** A table an import refusal names, as the wire's parser admits one. */
const REFUSED_TABLE = /^[a-z_][a-z0-9_]{0,62}$/

/** Why an import was refused: a refusal code, the object's or Control's guard's, and the table it named. */
export interface ImportRefusal {
	readonly code: string
	readonly table: string | null
}

function storedResolution(resolution: DataOperationResolution): StoredResolution {
	return resolution === 'rollback' ? 'open' : resolution
}

/** A recovery's resolution as its record holds it. */
export function recoveryResolution(row: Pick<DataOperationRow, 'resolution' | 'recovery_rollback'>): DataOperationResolution | null {
	return row.recovery_rollback === 1 ? 'rollback' : row.resolution
}

/** The lease row an operation's writes hold, derived from the row they write. */
const operationLease = `EXISTS (SELECT 1 FROM deploy_locks
	WHERE lock_key = app_env_data_operations.app_id || ':' || app_env_data_operations.env AND holder = ? AND expires_at > ?)`

/**
 * Control's record of the data operations it drives on an environment's object (ADR-0069), and the per-environment
 * counter their generations come from. Every write that creates or advances an operation is fenced on the
 * environment's deploy lease in the same statement.
 */
export class DataOperationRepository {
	constructor(private readonly d1: SqlDatabase, private readonly now: () => number = () => Math.floor(Date.now() / 1000)) {}

	/**
	 * Records a running operation; `null` when `fence` does not hold the environment's lease. A recovery of an operation
	 * that is not of the same environment fails on the foreign key and records nothing. A restore's record is written in
	 * the same batch, so no restore operation exists without it.
	 */
	async create(input: DataOperationInput, fence: LeaseFence): Promise<DataOperationRow | null> {
		const key = runLeaseKey(input.appId, input.env)
		const now = this.now()
		const cloned = input.kind === 'restore' ? input.restore : input.kind === 'relocate' ? input.move : undefined
		const restore = cloned !== undefined
			? [
				this.d1
					.prepare(`INSERT INTO app_env_restores (operation_id, app_id, env, at, original, clone, arms, created_at)
						SELECT id, app_id, env, ?, ?, ?, 0, ? FROM app_env_data_operations WHERE id = ?`)
					.bind(cloned.at, cloned.original, cloned.clone, now, input.id),
			]
			: []
		const relocation = input.kind === 'relocate'
			? [
				this.d1
					.prepare(`INSERT INTO app_env_relocations
						(operation_id, app_id, env, source_bucket, source_location, target_bucket, target_location, source_objects, replaced_running, created_at)
						SELECT id, app_id, env, ?, ?, ?, ?, ?, 0, ? FROM app_env_data_operations WHERE id = ?`)
					.bind(
						input.relocation.sourceBucket,
						input.relocation.sourceLocation,
						input.relocation.targetBucket,
						input.relocation.targetLocation,
						input.move?.listed.join(',') ?? null,
						now,
						input.id,
					),
			]
			: []
		// The lease row must stay locked through the write: an EXISTS alone races a takeover on Postgres.
		const results = await this.d1.batch<DataOperationRow>([
			this.d1.prepare('UPDATE deploy_locks SET holder = holder WHERE lock_key = ? AND holder = ? AND expires_at > ?').bind(
				key,
				fence.holder,
				fence.nowMs,
			),
			this.d1
				.prepare(`INSERT INTO app_env_data_operations
					(id, app_id, env, kind, step, target_mode, generation, state, error_code, actor, created_at, updated_at, finished_at,
						recovers_operation_id, resolution, run_id, records_bookmark, data_loss, recovery_rollback, import_dump, import_digest,
						files_from_env, files_from_digest, files_from_count, restore_backup, restore_backup_digest)
				SELECT ?, ?, ?, ?, ?, ?, ?, 'running', NULL, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
				WHERE EXISTS (SELECT 1 FROM deploy_locks WHERE lock_key = ? AND holder = ? AND expires_at > ?)
				RETURNING *`)
				.bind(
					input.id,
					input.appId,
					input.env,
					input.kind,
					input.step,
					input.targetMode,
					input.generation,
					input.actor,
					now,
					now,
					input.kind === 'recovery' ? input.recovers.operationId : null,
					input.kind === 'recovery' ? storedResolution(input.recovers.resolution) : null,
					input.kind === 'migrate' ? input.runId : null,
					input.kind === 'migrate' && input.recordsBookmark ? 1 : 0,
					input.kind === 'migrate' && input.dataLoss ? 1 : 0,
					input.kind === 'recovery' && input.recovers.resolution === 'rollback' ? 1 : 0,
					input.kind === 'restore' ? input.import?.dump ?? null : null,
					input.kind === 'restore' ? input.import?.digest ?? null : null,
					input.kind === 'restore' ? input.import?.filesFrom?.env ?? null : null,
					input.kind === 'restore' ? input.import?.filesFrom?.digest ?? null : null,
					input.kind === 'restore' ? input.import?.filesFrom?.count ?? null : null,
					input.kind === 'restore' ? input.backup?.id ?? null : null,
					input.kind === 'restore' ? input.backup?.digest ?? null : null,
					key,
					fence.holder,
					fence.nowMs,
				),
			...restore,
			...relocation,
		])
		return results[1]?.results[0] ?? null
	}

	async get(id: string): Promise<DataOperationRow | null> {
		return await this.d1.prepare('SELECT * FROM app_env_data_operations WHERE id = ?').bind(id).first<DataOperationRow>()
	}

	/** Newest first. `id` is UUIDv7, so `before` is a sound keyset cursor, as in `RunRepository.listRuns`. */
	async listForEnvironment(appId: string, env: string, page: { before?: string; limit: number }): Promise<DataOperationRow[]> {
		const before = page.before === undefined ? '' : ' AND id < ?'
		const binds = page.before === undefined ? [appId, env, page.limit] : [appId, env, page.before, page.limit]
		const { results } = await this.d1
			.prepare(`SELECT * FROM app_env_data_operations WHERE app_id = ? AND env = ?${before} ORDER BY id DESC LIMIT ?`)
			.bind(...binds)
			.all<DataOperationRow>()
		return results
	}

	/** Every environment's running operations of `kind`, oldest first. */
	async listRunning(kind: DataOperationKind, limit: number): Promise<DataOperationRow[]> {
		const { results } = await this.d1
			.prepare(`SELECT * FROM app_env_data_operations WHERE state = 'running' AND kind = ? ORDER BY id LIMIT ?`)
			.bind(kind, limit)
			.all<DataOperationRow>()
		return results
	}

	/**
	 * The environment's next generation, in one atomic upsert. Unfenced: a generation nobody records is a harmless gap,
	 * and no number is ever handed out twice.
	 */
	async allocateGeneration(appId: string, env: string): Promise<number> {
		const row = await firstRow<{ generation: number }>(
			this.d1
				.prepare(`INSERT INTO app_env_data_generations (app_id, env, generation) VALUES (?, ?, 1)
					ON CONFLICT (app_id, env) DO UPDATE SET generation = app_env_data_generations.generation + 1
					RETURNING generation`)
				.bind(appId, env),
		)
		return row.generation
	}

	/**
	 * Moves a running operation from `expectedStep` to the next. `false`: the lease, the step or the state was not as
	 * expected. A `checkpoint` records its backup's outcome in the same batch; each of these writes takes one.
	 */
	async advance(id: string, change: DataOperationAdvance, fence: LeaseFence, checkpoint?: BackupCheckpoint): Promise<boolean> {
		const sets = ['step = ?', 'updated_at = ?']
		const setValues: (string | number)[] = [change.step, this.now()]
		const where = ['id = ?', "state = 'running'", 'step = ?']
		const whereValues: (string | number)[] = [id, change.expectedStep]
		if (change.targetMode !== undefined) {
			sets.push('target_mode = ?')
			setValues.push(change.targetMode)
		}
		if (change.migrationFailure !== undefined) {
			sets.push('migration_failure = ?')
			setValues.push(change.migrationFailure)
		}
		if (change.deadlineAt !== undefined) {
			sets.push('deadline_at = ?')
			setValues.push(change.deadlineAt)
		}
		if (change.candidateVersion !== undefined) {
			sets.push('candidate_version = ?')
			setValues.push(change.candidateVersion)
		}
		if (change.candidateRecovered === true) sets.push('candidate_recovered = 1')
		if (change.rewindRecord !== undefined) {
			sets.push('rewind_record = ?')
			setValues.push(change.rewindRecord)
		}
		if (change.rewind !== undefined) {
			sets.push('rewind_outcome = ?')
			setValues.push(change.rewind.outcome)
			if (change.rewind.outcome === 'refused') {
				sets.push('rewind_refusal = ?')
				setValues.push(change.rewind.refusal)
			}
		}
		if (change.generation !== undefined) {
			sets.push('generation = ?')
			setValues.push(change.generation)
			where.push('generation < ?')
			whereValues.push(change.generation)
		}
		const sql = `UPDATE app_env_data_operations SET ${sets.join(', ')} WHERE ${where.join(' AND ')}`
		if (change.objects === undefined && change.filesLocation === undefined) {
			return await this.mutate(id, sql, [...setValues, ...whereValues], fence, checkpoint)
		}
		if (checkpoint !== undefined) throw new Error('an advance records a backup checkpoint or the pointer, not both')
		// The pointer is written under the UPDATE's own predicate, read just before it in the batch, so it lands exactly when
		// the UPDATE matches: the lease row stays locked between them and the pointer write leaves the operation untouched.
		const matched = `${where.join(' AND ')} AND ${operationLease}`
		const matchedValues = [...whereValues, fence.holder, fence.nowMs]
		const pointer: SqlStatement[] = []
		if (change.objects !== undefined) {
			pointer.push(
				this.d1
					.prepare(`INSERT INTO app_env_application_objects (app_id, env, serving, listed, updated_at)
						SELECT app_id, env, ?, ?, ? FROM app_env_data_operations WHERE ${matched}
						ON CONFLICT (app_id, env) DO UPDATE SET serving = excluded.serving, listed = excluded.listed, updated_at = excluded.updated_at`)
					.bind(change.objects.serving, change.objects.listed.join(','), this.now(), ...matchedValues),
			)
		}
		if (change.filesLocation !== undefined) {
			// A row this inserts holds the objects an environment without one serves.
			pointer.push(
				this.d1
					.prepare(`INSERT INTO app_env_application_objects (app_id, env, serving, listed, files_location, updated_at)
						SELECT app_id, env, ?, ?, ?, ? FROM app_env_data_operations WHERE ${matched}
						ON CONFLICT (app_id, env) DO UPDATE SET files_location = excluded.files_location, updated_at = excluded.updated_at`)
					.bind(
						DEFAULT_APPLICATION_OBJECT,
						[DEFAULT_APPLICATION_OBJECT, OPS_REHEARSAL_OBJECT].join(','),
						change.filesLocation,
						this.now(),
						...matchedValues,
					),
			)
		}
		if (change.jurisdiction !== undefined) {
			if (change.objects === undefined) throw new Error('a jurisdiction is recorded with the objects in it')
			pointer.push(
				this.d1
					.prepare(`UPDATE app_env_application_objects SET jurisdiction = ?
						WHERE EXISTS (SELECT 1 FROM app_env_data_operations WHERE ${matched}
							AND app_env_data_operations.app_id = app_env_application_objects.app_id
							AND app_env_data_operations.env = app_env_application_objects.env)`)
					.bind(change.jurisdiction, ...matchedValues),
			)
		}
		const results = await this.d1.batch<{ id: string }>([
			this.lock(id, fence),
			...pointer,
			this.d1.prepare(`UPDATE app_env_data_operations SET ${sets.join(', ')} WHERE ${matched} RETURNING id`).bind(...setValues, ...matchedValues),
		])
		return (results[pointer.length + 1]?.results.length ?? 0) > 0
	}

	/** Names the rollback deploy of a running bookmark migration, once. `false` once named, finished, or off the lease. */
	async nameRevertRun(id: string, runId: string, fence: LeaseFence): Promise<boolean> {
		return await this.mutate(
			id,
			`UPDATE app_env_data_operations SET revert_run_id = ?, updated_at = ? WHERE id = ? AND state = 'running' AND revert_run_id IS NULL`,
			[runId, this.now(), id],
			fence,
		)
	}

	/** Records the in-place rewind's `prepare` bookmarks, once, before anything is armed. */
	async rewindPrepared(id: string, bookmarks: { current: string; target: string }, fence: LeaseFence): Promise<boolean> {
		return await this.mutate(
			id,
			`UPDATE app_env_data_operations SET rewind_current = ?, rewind_target = ?, updated_at = ?
				WHERE id = ? AND state = 'running' AND rewind_record IS NOT NULL AND rewind_target IS NULL`,
			[bookmarks.current, bookmarks.target, this.now(), id],
			fence,
		)
	}

	/** Counts an in-place `arm` before it is sent, so a successor never takes an unanswered one for an unsent one. */
	async rewindArming(id: string, arms: number, fence: LeaseFence): Promise<boolean> {
		return await this.mutate(
			id,
			`UPDATE app_env_data_operations SET rewind_arms = ?, updated_at = ?
				WHERE id = ? AND state = 'running' AND rewind_arms = ? AND rewind_target IS NOT NULL`,
			[arms + 1, this.now(), id, arms],
			fence,
		)
	}

	/** Records the undo bookmark an answered in-place `arm` returned. */
	async rewindArmed(id: string, undo: string, fence: LeaseFence): Promise<boolean> {
		return await this.mutate(
			id,
			`UPDATE app_env_data_operations SET rewind_undo = ?, updated_at = ? WHERE id = ? AND state = 'running' AND rewind_arms > 0`,
			[undo, this.now(), id],
			fence,
		)
	}

	/**
	 * A `verify` after a proven reset found the sentinel of `arms` arms present: none of them restores any more. Written on
	 * a finished operation too, by whoever holds the lease, since an open of the environment depends on it.
	 */
	async rewindVerified(id: string, arms: number, fence: LeaseFence): Promise<boolean> {
		return await this.mutate(
			id,
			`UPDATE app_env_data_operations SET rewind_verified = ?, updated_at = ? WHERE id = ? AND rewind_arms = ? AND rewind_outcome IS NULL`,
			[arms, this.now(), id, arms],
			fence,
		)
	}

	/** A `verify` found the sentinel of `arms` arms gone: the object was rewound. Written on a finished operation too. */
	async rewindObserved(id: string, arms: number, fence: LeaseFence): Promise<boolean> {
		return await this.mutate(
			id,
			`UPDATE app_env_data_operations SET rewind_outcome = 'rewound', rewind_verified = ?, updated_at = ?
				WHERE id = ? AND rewind_arms = ? AND rewind_outcome IS NULL`,
			[arms, this.now(), id, arms],
			fence,
		)
	}

	/**
	 * A failed bookmark migration whose files a later read found in the object's ledger: its failed version committed it
	 * after all, so no roll back and open recovers it (`candidate_recovered`). Written on a finished operation.
	 */
	async migrationLanded(id: string, fence: LeaseFence): Promise<boolean> {
		return await this.mutate(
			id,
			`UPDATE app_env_data_operations SET candidate_recovered = 1, updated_at = ? WHERE id = ? AND kind = 'migrate' AND records_bookmark = 1`,
			[this.now(), id],
			fence,
		)
	}

	/** The recoveries that roll `operationId` back and open, newest first. */
	async rollbacksOf(operationId: string): Promise<DataOperationRow[]> {
		const { results } = await this.d1
			.prepare(`SELECT * FROM app_env_data_operations WHERE recovers_operation_id = ? AND kind = 'recovery' AND recovery_rollback = 1
				ORDER BY id DESC`)
			.bind(operationId)
			.all<DataOperationRow>()
		return results
	}

	/** The environment's newest bookmark migration, in any state; `null` without one. */
	async latestBookmarkMigration(appId: string, env: string): Promise<DataOperationRow | null> {
		return await this.d1
			.prepare(`SELECT * FROM app_env_data_operations WHERE app_id = ? AND env = ? AND kind = 'migrate' AND records_bookmark = 1
				ORDER BY id DESC LIMIT 1`)
			.bind(appId, env)
			.first<DataOperationRow>()
	}

	/**
	 * The environment's newest restore or relocation with a deploy a provider accepted, so it may have moved the pointer;
	 * `null` without one. A move into a jurisdiction has two such deploys, and either counts.
	 */
	async latestPointerMove(appId: string, env: string): Promise<DataOperationRow | null> {
		return await this.d1
			.prepare(`SELECT o.* FROM app_env_data_operations o
				LEFT JOIN app_env_restores s ON s.operation_id = o.id
				LEFT JOIN app_env_relocations l ON l.operation_id = o.id
				WHERE o.app_id = ? AND o.env = ? AND EXISTS (SELECT 1 FROM runs r
					WHERE r.id IN (s.point_run_id, l.point_run_id) AND (r.status = 'succeeded' OR r.external_run_id IS NOT NULL))
				ORDER BY o.id DESC LIMIT 1`)
			.bind(appId, env)
			.first<DataOperationRow>()
	}

	/** The environment's finished recoveries or maintenances newer than `id`, oldest first. */
	async finishedSince(appId: string, env: string, id: string, kind: 'recovery' | 'maintenance'): Promise<DataOperationRow[]> {
		const { results } = await this.d1
			.prepare(`SELECT * FROM app_env_data_operations WHERE app_id = ? AND env = ? AND id > ? AND kind = ? AND state <> 'running'
				ORDER BY id`)
			.bind(appId, env, id, kind)
			.all<DataOperationRow>()
		return results
	}

	/** The environment's maintenances older than `id` whose record still runs, oldest first. */
	async runningMaintenancesBefore(appId: string, env: string, id: string): Promise<DataOperationRow[]> {
		const { results } = await this.d1
			.prepare(`SELECT * FROM app_env_data_operations WHERE app_id = ? AND env = ? AND id < ? AND kind = 'maintenance' AND state = 'running'
				ORDER BY id`)
			.bind(appId, env, id)
			.all<DataOperationRow>()
		return results
	}

	/** The provider deployed a running bookmark migration's run. `false` once it finished, or off the lease. */
	async recordDeployed(id: string, fence: LeaseFence): Promise<boolean> {
		return await this.mutate(
			id,
			`UPDATE app_env_data_operations SET deployed = 1, updated_at = ? WHERE id = ? AND state = 'running'`,
			[this.now(), id],
			fence,
		)
	}

	/** The bookmark migration that deploys `runId` as its own run, in any state; `null` for every other run. */
	async bookmarkMigrationOfRun(runId: string): Promise<DataOperationRow | null> {
		return await this.d1
			.prepare(`SELECT * FROM app_env_data_operations WHERE run_id = ? AND kind = 'migrate' AND records_bookmark = 1`)
			.bind(runId)
			.first<DataOperationRow>()
	}

	/** The bookmark migration of the environment that named `runId` as its rollback deploy; `null` for any other run. */
	async revertedBy(appId: string, env: string, runId: string): Promise<DataOperationRow | null> {
		return await this.d1
			.prepare('SELECT * FROM app_env_data_operations WHERE app_id = ? AND env = ? AND revert_run_id = ?')
			.bind(appId, env, runId)
			.first<DataOperationRow>()
	}

	/** A running operation succeeded. Terminal: `false` once it has finished or failed. */
	async finish(id: string, fence: LeaseFence, checkpoint?: BackupCheckpoint): Promise<boolean> {
		const now = this.now()
		return await this.mutate(
			id,
			`UPDATE app_env_data_operations SET state = 'succeeded', updated_at = ?, finished_at = ? WHERE id = ? AND state = 'running'`,
			[now, now, id],
			fence,
			checkpoint,
		)
	}

	/**
	 * Records a files request the storage refused for good (ADR-0070 §12) on a running operation: its status and the
	 * storage's error code. The first one recorded stays.
	 */
	async filesRefused(id: string, refusal: { readonly status: number; readonly code: string | null }, fence: LeaseFence): Promise<boolean> {
		if (!Number.isInteger(refusal.status) || refusal.status < 400 || refusal.status > 499) throw new Error('a files refusal is an HTTP 4xx')
		if (refusal.code !== null && !STORAGE_CODE.test(refusal.code)) throw new Error("a files refusal's code is a storage error code")
		const code = refusal.code === null ? { sql: 'NULL', values: [] } : { sql: '?', values: [refusal.code] }
		return await this.mutate(
			id,
			`UPDATE app_env_data_operations
				SET files_refusal_code = CASE WHEN files_refusal_status IS NULL THEN ${code.sql} ELSE files_refusal_code END,
					files_refusal_status = COALESCE(files_refusal_status, ?)
				WHERE id = ? AND state = 'running'`,
			[...code.values, refusal.status, id],
			fence,
		)
	}

	/**
	 * Records why a running operation's import (a restore's or an upload's) was refused: the code the object refused a step
	 * with, or Control's own guard's, and the table named. The first one recorded stays.
	 */
	async importRefused(id: string, refusal: ImportRefusal, fence: LeaseFence): Promise<boolean> {
		if (!ERROR_CODE.test(refusal.code)) throw new Error("an import refusal's code is lowercase snake_case, at most 64 characters")
		if (refusal.table !== null && !REFUSED_TABLE.test(refusal.table)) throw new Error("an import refusal's table is a table name")
		const table = refusal.table === null ? { sql: 'NULL', values: [] } : { sql: '?', values: [refusal.table] }
		return await this.mutate(
			id,
			`UPDATE app_env_data_operations
				SET import_refusal_table = CASE WHEN import_refusal IS NULL THEN ${table.sql} ELSE import_refusal_table END,
					import_refusal = COALESCE(import_refusal, ?)
				WHERE id = ? AND state = 'running'`,
			[...table.values, refusal.code, id],
			fence,
		)
	}

	/**
	 * Records how far a running import's copy of stored files went (ADR-0099), at its `copy` step. A later pass resumes after
	 * `after`; the counts are written with it, so a key handled again after a lost write is counted once.
	 */
	async filesCopied(id: string, progress: FilesCopyProgress, fence: LeaseFence): Promise<boolean> {
		return await this.mutate(
			id,
			`UPDATE app_env_data_operations SET files_after = ?, files_copied = ?, files_missing = ?, updated_at = ?
				WHERE id = ? AND state = 'running' AND step = 'copy' AND files_from_env IS NOT NULL`,
			[progress.after, progress.copied, progress.missing, this.now(), id],
			fence,
		)
	}

	/** Counts the maintenance passes that began at the recorded progress `progress` is the digest of. */
	async stalled(id: string, passes: number, progress: string, fence: LeaseFence): Promise<boolean> {
		return await this.mutate(
			id,
			`UPDATE app_env_data_operations SET stalled_passes = ?, stalled_at = ? WHERE id = ? AND state = 'running'`,
			[passes, progress, id],
			fence,
		)
	}

	/** A running operation failed with `errorCode`. Terminal: `false` once it has finished or failed. */
	async fail(id: string, errorCode: string, fence: LeaseFence, checkpoint?: BackupCheckpoint): Promise<boolean> {
		if (!ERROR_CODE.test(errorCode)) throw new Error('a data operation error code is lowercase snake_case, at most 64 characters')
		const now = this.now()
		return await this.mutate(
			id,
			`UPDATE app_env_data_operations SET state = 'failed', error_code = ?, updated_at = ?, finished_at = ? WHERE id = ? AND state = 'running'`,
			[errorCode, now, now, id],
			fence,
			checkpoint,
		)
	}

	/** As in `create`, the lease row stays locked through the write. */
	private lock(id: string, fence: LeaseFence) {
		return this.d1.prepare(`UPDATE deploy_locks SET holder = holder
			WHERE lock_key = (SELECT app_id || ':' || env FROM app_env_data_operations WHERE id = ?)
				AND holder = ? AND expires_at > ?`).bind(id, fence.holder, fence.nowMs)
	}

	private async mutate(id: string, sql: string, values: (string | number)[], fence: LeaseFence, checkpoint?: BackupCheckpoint): Promise<boolean> {
		const lock = this.lock(id, fence)
		if (checkpoint === undefined) {
			const results = await this.d1.batch<{ id: string }>([
				lock,
				this.d1.prepare(`${sql} AND ${operationLease} RETURNING id`).bind(...values, fence.holder, fence.nowMs),
			])
			return (results[1]?.results.length ?? 0) > 0
		}
		// The operation moves only once its backup's checkpoint is recorded, so neither write lands without the other.
		const { write, recorded } = backupCheckpoint(this.d1, checkpoint, this.now(), fence)
		const results = await this.d1.batch<{ id: string }>([
			lock,
			write,
			this.d1.prepare(`${sql} AND ${recorded.sql} AND ${operationLease} RETURNING id`).bind(...values, ...recorded.values, fence.holder, fence.nowMs),
		])
		return (results[2]?.results.length ?? 0) > 0
	}
}
