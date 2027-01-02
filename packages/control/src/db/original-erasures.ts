import type { SqlDatabase } from '@fabrika/platform'
import { type LeaseFence, runLeaseKey } from '../lease'

/** One erasure of what a move left outside the data jurisdiction (ADR-0113 §5). */
export interface OriginalErasureRow {
	id: string
	app_id: string
	env: string
	/** The move whose originals it erases. */
	operation_id: string
	/** What a person approved, as JSON (`original-erasure.ts` parses it), and its digest. */
	plan: string
	digest: string
	/** `bucket` is recorded before the bucket's first deletion. */
	step: 'objects' | 'bucket'
	state: 'running' | 'succeeded' | 'failed'
	/** A code once failed; never free text. */
	error_code: string | null
	/** Why the last pass could not go on, while it runs; `null` once one did. */
	waiting_code: string | null
	files_deleted: number
	actor: string
	created_at: number
	updated_at: number
	finished_at: number | null
}

export interface OriginalErasureInput {
	id: string
	appId: string
	env: string
	operationId: string
	plan: string
	digest: string
	actor: string
}

const CODE = /^[a-z][a-z0-9_]{0,63}$/

/** Every write but `stop` is fenced on the environment's deploy lease in the same statement, as a data operation's are. */
export class OriginalErasureRepository {
	constructor(private readonly d1: SqlDatabase, private readonly now: () => number = () => Math.floor(Date.now() / 1000)) {}

	async get(id: string): Promise<OriginalErasureRow | null> {
		return await this.d1.prepare('SELECT * FROM app_env_original_erasures WHERE id = ?').bind(id).first<OriginalErasureRow>()
	}

	async latest(appId: string, env: string): Promise<OriginalErasureRow | null> {
		return await this.d1
			.prepare('SELECT * FROM app_env_original_erasures WHERE app_id = ? AND env = ? ORDER BY id DESC LIMIT 1')
			.bind(appId, env)
			.first<OriginalErasureRow>()
	}

	/** The state alone: a pass asks before every step, and the plan may be large. */
	async isRunning(id: string): Promise<boolean> {
		const row = await this.d1.prepare('SELECT state FROM app_env_original_erasures WHERE id = ?').bind(id).first<Pick<OriginalErasureRow, 'state'>>()
		return row?.state === 'running'
	}

	/** Every environment's running erasures, the one that waited longest first. */
	async listRunning(limit: number): Promise<OriginalErasureRow[]> {
		const { results } = await this.d1
			.prepare(`SELECT * FROM app_env_original_erasures WHERE state = 'running' ORDER BY updated_at, id LIMIT ?`)
			.bind(limit)
			.all<OriginalErasureRow>()
		return results
	}

	/** `false` when `fence` does not hold the environment's lease. */
	async create(input: OriginalErasureInput, fence: LeaseFence): Promise<boolean> {
		const key = runLeaseKey(input.appId, input.env)
		const now = this.now()
		const results = await this.d1.batch<{ id: string }>([
			this.holdLease(key, fence),
			this.d1
				.prepare(`INSERT INTO app_env_original_erasures (id, app_id, env, operation_id, plan, digest, actor, created_at, updated_at)
					SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM deploy_locks WHERE lock_key = ? AND holder = ? AND expires_at > ?)
					RETURNING id`)
				.bind(
					input.id,
					input.appId,
					input.env,
					input.operationId,
					input.plan,
					input.digest,
					input.actor,
					now,
					now,
					key,
					fence.holder,
					fence.nowMs,
				),
		])
		return (results[1]?.results.length ?? 0) > 0
	}

	/**
	 * A pass takes the erasure up, which puts it behind the others, or could not end for `waitingCode`. Unfenced: it
	 * changes nothing a pass decides by.
	 */
	async attempted(id: string, waitingCode?: string): Promise<void> {
		const set = waitingCode === undefined ? '' : 'waiting_code = ?, '
		await this.d1
			.prepare(`UPDATE app_env_original_erasures SET ${set}updated_at = ? WHERE id = ? AND state = 'running'`)
			.bind(...(waitingCode === undefined ? [] : [checked(waitingCode)]), this.now(), id)
			.run()
	}

	/** The objects are erased; the bucket's deletion begins. */
	async toBucket(row: OriginalErasureRow, fence: LeaseFence): Promise<boolean> {
		return await this.mutate(row, `step = 'bucket', waiting_code = NULL`, [], fence)
	}

	async deletedFiles(row: OriginalErasureRow, count: number, fence: LeaseFence): Promise<boolean> {
		return await this.mutate(row, 'files_deleted = files_deleted + ?, waiting_code = NULL', [count], fence)
	}

	/** Why this pass deletes nothing; `null` once its checks hold again. */
	async waits(row: OriginalErasureRow, code: string | null, fence: LeaseFence): Promise<boolean> {
		return await this.mutate(row, 'waiting_code = ?', [code === null ? null : checked(code)], fence)
	}

	async succeed(row: OriginalErasureRow, fence: LeaseFence): Promise<boolean> {
		return await this.mutate(row, `state = 'succeeded', waiting_code = NULL, finished_at = ?`, [this.now()], fence)
	}

	async fail(row: OriginalErasureRow, code: string, fence: LeaseFence): Promise<boolean> {
		return await this.mutate(row, `state = 'failed', waiting_code = NULL, error_code = ?, finished_at = ?`, [checked(code), this.now()], fence)
	}

	/**
	 * A person stops the running erasure; `null` when none runs. Unfenced, since a pass may hold the lease: the pass reads
	 * the record before each deletion, and its own writes apply to a running one only.
	 */
	async stop(appId: string, env: string, code: string): Promise<OriginalErasureRow | null> {
		const now = this.now()
		return await this.d1
			.prepare(`UPDATE app_env_original_erasures SET state = 'failed', waiting_code = NULL, error_code = ?, updated_at = ?, finished_at = ?
				WHERE app_id = ? AND env = ? AND state = 'running' RETURNING *`)
			.bind(checked(code), now, now, appId, env)
			.first<OriginalErasureRow>()
	}

	/** One fenced update of a running erasure; `false` when the lease is gone or the erasure ended. */
	private async mutate(row: OriginalErasureRow, set: string, values: readonly (string | number | null)[], fence: LeaseFence): Promise<boolean> {
		const key = runLeaseKey(row.app_id, row.env)
		const results = await this.d1.batch<{ id: string }>([
			this.holdLease(key, fence),
			this.d1
				.prepare(`UPDATE app_env_original_erasures SET ${set}, updated_at = ?
					WHERE id = ? AND state = 'running' AND EXISTS (SELECT 1 FROM deploy_locks WHERE lock_key = ? AND holder = ? AND expires_at > ?)
					RETURNING id`)
				.bind(...values, this.now(), row.id, key, fence.holder, fence.nowMs),
		])
		return (results[1]?.results.length ?? 0) > 0
	}

	/** Keeps the lease row locked through the batch: on Postgres an `EXISTS` alone races a takeover. */
	private holdLease(key: string, fence: LeaseFence) {
		return this.d1.prepare('UPDATE deploy_locks SET holder = holder WHERE lock_key = ? AND holder = ? AND expires_at > ?').bind(
			key,
			fence.holder,
			fence.nowMs,
		)
	}
}

function checked(code: string): string {
	if (!CODE.test(code)) throw new Error("an erasure's code is lowercase snake_case, at most 64 characters")
	return code
}
