import type { SqlDatabase } from '@fabrika/platform'
import type { LeaseFence } from '../lease'

/** One files bucket relocation's record (ADR-0070 §12), beside its `relocate` data operation. */
export interface RelocationRow {
	operation_id: string
	app_id: string
	env: string
	/** The bucket the environment binds when the relocation starts, at its recorded location (`null`: as created). */
	source_bucket: string
	source_location: string | null
	/** The bucket the relocation creates at the installation's location hint. */
	target_bucket: string
	target_location: string
	/** The scan's, the copy's or the verify's progress, JSON naming its step; `null` before the first page. */
	cursor: string | null
	/** The key a verify copied again; a second mismatch of it fails the relocation. */
	retried_key: string | null
	/** The relocation's own deploy, named once before it is created. */
	point_run_id: string | null
	/** 1 when that deploy's provider confirmed that nothing runs the version it replaced. */
	replaced_running: number
	/** The code the operation fails with once the environment is open again on the source; `null` while nothing failed. */
	failure: string | null
	/** A move into a jurisdiction (ADR-0113 §5): the objects listed before it, joined by `,`; `null` for a files bucket relocation. */
	source_objects: string | null
	created_at: number
}

const CODE = /^[a-z][a-z0-9_]{0,63}$/

/**
 * A relocation's record, created with its operation (`DataOperationRepository.create`). Every write is fenced on the
 * environment's deploy lease in the same statement, as its operation's are.
 */
export class RelocationRepository {
	constructor(private readonly d1: SqlDatabase) {}

	async get(operationId: string): Promise<RelocationRow | null> {
		return await this.d1.prepare('SELECT * FROM app_env_relocations WHERE operation_id = ?').bind(operationId).first<RelocationRow>()
	}

	/** The environment's newest move into a jurisdiction (ADR-0113 §5), however it ended. */
	async latestMove(appId: string, env: string): Promise<RelocationRow | null> {
		return await this.d1
			.prepare('SELECT * FROM app_env_relocations WHERE app_id = ? AND env = ? AND source_objects IS NOT NULL ORDER BY operation_id DESC LIMIT 1')
			.bind(appId, env)
			.first<RelocationRow>()
	}

	/** Whether a relocation of the environment names the run as its deploy; it is named before the run exists. */
	async namesRun(appId: string, env: string, runId: string): Promise<boolean> {
		const row = await this.d1
			.prepare('SELECT operation_id FROM app_env_relocations WHERE app_id = ? AND env = ? AND point_run_id = ?')
			.bind(appId, env, runId)
			.first<{ operation_id: string }>()
		return row !== null
	}

	/** Names the run of its deploy, once: a run already named stays. */
	async nameRun(operationId: string, runId: string, fence: LeaseFence): Promise<boolean> {
		return await this.mutate(operationId, { sql: 'point_run_id = ?', values: [runId] }, { sql: 'point_run_id IS NULL', values: [] }, fence)
	}

	/** Records the progress of the scan, the copy or the verify. */
	async progress(operationId: string, cursor: string, fence: LeaseFence): Promise<boolean> {
		return await this.mutate(operationId, { sql: 'cursor = ?', values: [cursor] }, null, fence)
	}

	/** Records the key a verify copies again, with the progress that copies it before it is verified again. */
	async retry(operationId: string, key: string, cursor: string, fence: LeaseFence): Promise<boolean> {
		return await this.mutate(operationId, { sql: 'retried_key = ?, cursor = ?', values: [key, cursor] }, null, fence)
	}

	/** Records whether the deploy's provider confirmed the old version replaced. */
	async deployed(operationId: string, replacedRunning: boolean, fence: LeaseFence): Promise<boolean> {
		return await this.mutate(operationId, { sql: 'replaced_running = ?', values: [replacedRunning ? 1 : 0] }, null, fence)
	}

	/** Records the code the operation fails with once the environment is open again; the first one recorded stays. */
	async failed(operationId: string, code: string, fence: LeaseFence): Promise<boolean> {
		if (!CODE.test(code)) throw new Error('a relocation failure is a code: lowercase snake_case, at most 64 characters')
		return await this.mutate(operationId, { sql: 'failure = ?', values: [code] }, { sql: 'failure IS NULL', values: [] }, fence)
	}

	/** One fenced update of the relocation; `false` when the lease or the precondition does not hold. */
	private async mutate(operationId: string, set: Clause, precondition: Clause | null, fence: LeaseFence): Promise<boolean> {
		const condition = precondition === null ? '' : ` AND ${precondition.sql}`
		const results = await this.d1.batch<{ operation_id: string }>([
			this.d1.prepare(`UPDATE deploy_locks SET holder = holder
				WHERE lock_key = (SELECT app_id || ':' || env FROM app_env_relocations WHERE operation_id = ?) AND holder = ? AND expires_at > ?`)
				.bind(operationId, fence.holder, fence.nowMs),
			this.d1
				.prepare(`UPDATE app_env_relocations SET ${set.sql}
					WHERE operation_id = ?${condition} AND EXISTS (SELECT 1 FROM deploy_locks
						WHERE lock_key = app_env_relocations.app_id || ':' || app_env_relocations.env AND holder = ? AND expires_at > ?)
					RETURNING operation_id`)
				.bind(...set.values, operationId, ...(precondition?.values ?? []), fence.holder, fence.nowMs),
		])
		return (results[1]?.results.length ?? 0) > 0
	}
}

interface Clause {
	readonly sql: string
	readonly values: readonly (string | number)[]
}
