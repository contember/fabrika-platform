import { DEFAULT_APPLICATION_OBJECT, OPS_REHEARSAL_OBJECT } from '@fabrika/auth-core'
import type { SqlDatabase } from '@fabrika/platform'
import { type LeaseFence, runLeaseKey } from '../lease'

/** The pointer as Control records it: the object of ordinary traffic and the objects the ops channel reaches. */
export interface ApplicationObjectsRow {
	app_id: string
	env: string
	serving: string
	/** Names joined by `,`, `serving` among them. */
	listed: string
	/** The location a relocation moved the files bucket to (ADR-0070 §12); `null`: the bucket it was created with. */
	files_location: string | null
	/** The jurisdiction the environment's objects were created in (ADR-0113), which only a move changes; `null`: none recorded. */
	jurisdiction: string | null
	updated_at: number
}

/** One side restore's record (ADR-0070 §9), beside its `restore` data operation. */
export interface RestoreRow {
	operation_id: string
	app_id: string
	env: string
	/** The target time, ISO 8601 in UTC. */
	at: string
	/** The object the restore freezes, backs up and rewinds: the one serving when it started. */
	original: string
	/** The object the backup is imported into, which then serves: `application-<operation id>`. */
	clone: string
	list_run_id: string | null
	point_run_id: string | null
	revert_run_id: string | null
	/** The original's bookmark when `prepare` ran, and the bookmark of `at`; both recorded before any `arm`. */
	current_bookmark: string | null
	target_bookmark: string | null
	/** The bookmark an `arm` answered, which undoes the rewind; `null` while no answer arrived. */
	undo_bookmark: string | null
	/** How many `arm`s were sent, counted before each is sent. */
	arms: number
	/** The code the operation fails with once the original is open again; `null` while nothing failed. */
	failure: string | null
	/** How far the import into the clone has come (`readImportProgress`); `null` until its `begin` was answered. */
	import_step: ImportProgress['step'] | null
	import_parts: number | null
	import_part: number | null
	/** Part numbers joined by `,`. */
	import_deferred: string | null
	import_cursor: string | null
	/** How many passes began while the recorded progress was the one `stalled_at` is the digest of. */
	stalled_passes: number
	stalled_at: string | null
	created_at: number
}

/** Where an import into a clone goes on: every step before it was answered. */
export interface ImportProgress {
	readonly step: 'part' | 'link' | 'verify' | 'complete'
	/** How many parts the dump has. */
	readonly parts: number
	/** The last part `step` finished; `0` before its first. */
	readonly part: number
	/** The loaded parts with deferred rows, in order, which the link pass takes. */
	readonly deferred: readonly number[]
	/** The last verification answer, as JSON; `null` before the first. */
	readonly cursor: string | null
}

export function readImportProgress(row: RestoreRow): ImportProgress | null {
	const { import_step: step, import_parts: parts, import_part: part, import_deferred: deferred, import_cursor: cursor } = row
	if (step === null) return null
	if (parts === null || part === null || deferred === null) throw new Error("a restore's recorded import progress is incomplete")
	return { step, parts, part, deferred: deferred === '' ? [] : deferred.split(',').map(Number), cursor }
}

/** Which deploy of a restore a run belongs to: the listing, the pointer, or the pointer back to the original. */
export type RestoreDeploy = 'list' | 'point' | 'revert'

const CODE = /^[a-z][a-z0-9_]{0,63}$/

/** The lease row a write of an environment's row holds, derived from the row it writes. */
const lease = (table: string): string =>
	`EXISTS (SELECT 1 FROM deploy_locks WHERE lock_key = ${table}.app_id || ':' || ${table}.env AND holder = ? AND expires_at > ?)`

/**
 * The pointer every deploy of a release that serves ops writes as `FABRIKA_APPLICATION_OBJECT(S)` (ADR-0070 §9). Only a
 * restore moves it, fenced on the environment's deploy lease in the same statement.
 */
export class ApplicationObjectsRepository {
	constructor(private readonly d1: SqlDatabase, private readonly now: () => number = () => Math.floor(Date.now() / 1000)) {}

	/** `null` while no restore moved it: the defaults. */
	async get(appId: string, env: string): Promise<ApplicationObjectsRow | null> {
		return await this.d1.prepare('SELECT * FROM app_env_application_objects WHERE app_id = ? AND env = ?').bind(appId, env).first<
			ApplicationObjectsRow
		>()
	}

	/** Records the pointer; `false` when `fence` does not hold the environment's lease. */
	async set(appId: string, env: string, objects: { serving: string; listed: readonly string[] }, fence: LeaseFence): Promise<boolean> {
		const key = runLeaseKey(appId, env)
		const results = await this.d1.batch<{ app_id: string }>([
			this.d1.prepare('UPDATE deploy_locks SET holder = holder WHERE lock_key = ? AND holder = ? AND expires_at > ?').bind(
				key,
				fence.holder,
				fence.nowMs,
			),
			this.d1
				.prepare(`INSERT INTO app_env_application_objects (app_id, env, serving, listed, updated_at)
					SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM deploy_locks WHERE lock_key = ? AND holder = ? AND expires_at > ?)
					ON CONFLICT (app_id, env) DO UPDATE SET serving = excluded.serving, listed = excluded.listed, updated_at = excluded.updated_at
					RETURNING app_id`)
				.bind(appId, env, objects.serving, objects.listed.join(','), this.now(), key, fence.holder, fence.nowMs),
		])
		return (results[1]?.results.length ?? 0) > 0
	}

	/**
	 * Records the jurisdiction the objects are created in, before the deploy that may create them. The one recorded stays;
	 * `false` when `fence` does not hold the environment's lease, or another jurisdiction is recorded.
	 */
	async recordJurisdiction(appId: string, env: string, jurisdiction: string, fence: LeaseFence): Promise<boolean> {
		const key = runLeaseKey(appId, env)
		const results = await this.d1.batch<{ app_id: string }>([
			this.d1.prepare('UPDATE deploy_locks SET holder = holder WHERE lock_key = ? AND holder = ? AND expires_at > ?').bind(
				key,
				fence.holder,
				fence.nowMs,
			),
			this.d1
				.prepare(`INSERT INTO app_env_application_objects (app_id, env, serving, listed, jurisdiction, updated_at)
					SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM deploy_locks WHERE lock_key = ? AND holder = ? AND expires_at > ?)
					ON CONFLICT (app_id, env) DO UPDATE SET jurisdiction = excluded.jurisdiction, updated_at = excluded.updated_at
						WHERE app_env_application_objects.jurisdiction IS NULL OR app_env_application_objects.jurisdiction = excluded.jurisdiction
					RETURNING app_id`)
				.bind(
					appId,
					env,
					DEFAULT_APPLICATION_OBJECT,
					[DEFAULT_APPLICATION_OBJECT, OPS_REHEARSAL_OBJECT].join(','),
					jurisdiction,
					this.now(),
					key,
					fence.holder,
					fence.nowMs,
				),
		])
		return (results[1]?.results.length ?? 0) > 0
	}
}

/** A restore's record, created with its operation (`DataOperationRepository.create`). Every write is fenced on the environment's deploy lease in the same statement, as its operation's are. */
export class RestoreRepository {
	constructor(private readonly d1: SqlDatabase, private readonly now: () => number = () => Math.floor(Date.now() / 1000)) {}

	async get(operationId: string): Promise<RestoreRow | null> {
		return await this.d1.prepare('SELECT * FROM app_env_restores WHERE operation_id = ?').bind(operationId).first<RestoreRow>()
	}

	/** Whether a restore of the environment names the run as one of its deploys; it is named before the run exists. */
	async namesRun(appId: string, env: string, runId: string): Promise<boolean> {
		const row = await this.d1
			.prepare(`SELECT operation_id FROM app_env_restores
				WHERE app_id = ? AND env = ? AND (list_run_id = ? OR point_run_id = ? OR revert_run_id = ?)`)
			.bind(appId, env, runId, runId, runId)
			.first<{ operation_id: string }>()
		return row !== null
	}

	/** Names the run of one of its deploys, once: a run already named stays, unless it is the one named by `replaces`. */
	async nameRun(operationId: string, deploy: RestoreDeploy, runId: string, replaces: string | null, fence: LeaseFence): Promise<boolean> {
		const column = `${deploy}_run_id`
		const named: Clause = replaces === null ? { sql: `${column} IS NULL`, values: [] } : { sql: `${column} = ?`, values: [replaces] }
		return await this.mutate(operationId, { sql: `${column} = ?`, values: [runId] }, named, fence)
	}

	/** Records what `prepare` answered, once, before anything is armed. */
	async prepared(operationId: string, bookmarks: { current: string; target: string }, fence: LeaseFence): Promise<boolean> {
		return await this.mutate(
			operationId,
			{ sql: 'current_bookmark = ?, target_bookmark = ?', values: [bookmarks.current, bookmarks.target] },
			{ sql: 'target_bookmark IS NULL', values: [] },
			fence,
		)
	}

	/** Counts an `arm` before it is sent, so a successor never takes an unanswered one for an unsent one. */
	async arming(operationId: string, arms: number, fence: LeaseFence): Promise<boolean> {
		return await this.mutate(
			operationId,
			{ sql: 'arms = ?', values: [arms + 1] },
			{ sql: 'arms = ? AND target_bookmark IS NOT NULL', values: [arms] },
			fence,
		)
	}

	async armed(operationId: string, undo: string, fence: LeaseFence): Promise<boolean> {
		return await this.mutate(operationId, { sql: 'undo_bookmark = ?', values: [undo] }, { sql: 'arms > 0', values: [] }, fence)
	}

	/** Records how far the import into the clone has come, after the clone answered a step. */
	async imported(operationId: string, progress: ImportProgress, fence: LeaseFence): Promise<boolean> {
		return await this.mutate(
			operationId,
			{
				sql: 'import_step = ?, import_parts = ?, import_part = ?, import_deferred = ?, import_cursor = ?',
				values: [progress.step, progress.parts, progress.part, progress.deferred.join(','), progress.cursor],
			},
			{ sql: 'failure IS NULL', values: [] },
			fence,
		)
	}

	/** Counts the maintenance passes that began at the recorded progress `progress` is the digest of. */
	async stalled(operationId: string, passes: number, progress: string, fence: LeaseFence): Promise<boolean> {
		return await this.mutate(
			operationId,
			{ sql: 'stalled_passes = ?, stalled_at = ?', values: [passes, progress] },
			{ sql: '1 = 1', values: [] },
			fence,
		)
	}

	/** Records the code the operation fails with once the original is open again; the first one recorded stays. */
	async failed(operationId: string, code: string, fence: LeaseFence): Promise<boolean> {
		if (!CODE.test(code)) throw new Error('a restore failure is a code: lowercase snake_case, at most 64 characters')
		return await this.mutate(operationId, { sql: 'failure = ?', values: [code] }, { sql: 'failure IS NULL', values: [] }, fence)
	}

	/** One fenced update of the restore; `false` when the lease or the precondition does not hold. */
	private async mutate(operationId: string, set: Clause, precondition: Clause, fence: LeaseFence): Promise<boolean> {
		const results = await this.d1.batch<{ operation_id: string }>([
			this.d1.prepare(`UPDATE deploy_locks SET holder = holder
				WHERE lock_key = (SELECT app_id || ':' || env FROM app_env_restores WHERE operation_id = ?) AND holder = ? AND expires_at > ?`)
				.bind(operationId, fence.holder, fence.nowMs),
			this.d1
				.prepare(`UPDATE app_env_restores SET ${set.sql}
					WHERE operation_id = ? AND ${precondition.sql} AND ${lease('app_env_restores')} RETURNING operation_id`)
				.bind(...set.values, operationId, ...precondition.values, fence.holder, fence.nowMs),
		])
		return (results[1]?.results.length ?? 0) > 0
	}
}

interface Clause {
	readonly sql: string
	readonly values: readonly (string | number | null)[]
}
