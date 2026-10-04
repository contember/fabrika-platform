import type { SqlDatabase } from '@fabrika/platform'
import { z } from 'zod'
import { normalizeDataError } from './authority-port.js'
import { type DataBinding, generationSchema, type InvocationSnapshot, invocationSnapshotSchema } from './invocation-schema.js'
import { custodyDdl, type OutboxEvent, outboxEventSchema, type OutboxStatus } from './outbox-schema.js'
import { assertion, fail, sql, type SqlPlanStatement } from './sql-seam.js'

const invocationRowSchema = z.object({
	id: z.string(),
	dataset_id: z.string(),
	revision_id: z.string(),
	action_id: z.string(),
	actor_id: z.string(),
	generation: generationSchema,
	authority_generation: generationSchema,
	execution_fence: z.int().positive(),
	state: z.enum(['active', 'completed', 'cancelled']),
	expires_at: z.int().positive(),
	calls_remaining: z.int().nonnegative(),
	authority_ref: z.string(),
	snapshot_json: z.string(),
	initial_permission_json: z.string(),
})
export type StoredInvocation = z.infer<typeof invocationRowSchema> & { snapshot: InvocationSnapshot }

function parseInvocation(value: unknown): StoredInvocation {
	try {
		const row = invocationRowSchema.parse(value)
		const raw: unknown = JSON.parse(row.snapshot_json)
		const snapshot = invocationSnapshotSchema.parse(raw)
		const permissions: unknown = JSON.parse(row.initial_permission_json)
		if (
			JSON.stringify(permissions) !== JSON.stringify(snapshot.authority.permissions)
			|| row.id.length === 0 || row.dataset_id !== snapshot.binding.datasetId || row.revision_id !== snapshot.binding.revisionId
			|| row.action_id !== snapshot.action.id || row.actor_id !== snapshot.authority.actorId || row.generation !== snapshot.binding.generation
			|| row.authority_generation !== snapshot.authority.authorityGeneration || row.authority_ref !== snapshot.authority.authorityRef
			|| row.execution_fence !== snapshot.binding.executionFence || row.expires_at > snapshot.authority.expiresAt
		) return fail('unavailable')
		return { ...row, snapshot }
	} catch {
		return fail('unavailable')
	}
}

export class InvocationRepository {
	constructor(private readonly database: SqlDatabase, private readonly uuid: () => string) {}

	async initializeCustody(): Promise<void> {
		await this.batch(custodyDdl.map(text => sql(text)))
	}

	private async batch(statements: readonly SqlPlanStatement[]): Promise<void> {
		try {
			await this.database.batch(statements.map(statement => this.database.prepare(statement.text).bind(...statement.values)))
		} catch {
			return fail('unavailable')
		}
	}

	async create(id: string, tokenHash: string, snapshot: InvocationSnapshot, expiresAt: number): Promise<void> {
		const binding = snapshot.binding
		const lock = this.uuid()
		try {
			await this.database.batch([
				sql(
					'UPDATE data_dataset_state SET lock_token = ? WHERE dataset_id = ? AND active_revision = ? AND generation = ? AND execution_fence = ?',
					lock,
					binding.datasetId,
					binding.revisionId,
					binding.generation,
					binding.executionFence,
				),
				assertion(sql('EXISTS (SELECT 1 FROM data_dataset_state WHERE dataset_id = ? AND lock_token = ?)', binding.datasetId, lock), lock, 'forbidden'),
				sql(
					'INSERT INTO data_invocations (id, dataset_id, revision_id, action_id, actor_id, generation, authority_generation, execution_fence, state, expires_at, calls_remaining) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
					id,
					binding.datasetId,
					binding.revisionId,
					snapshot.action.id,
					snapshot.authority.actorId,
					binding.generation,
					snapshot.authority.authorityGeneration,
					binding.executionFence,
					'active',
					expiresAt,
					32,
				),
				sql(
					'INSERT INTO data_invocation_custody (id, token_hash, authority_ref, snapshot_json, initial_permission_json) VALUES (?, ?, ?, ?, ?)',
					id,
					tokenHash,
					snapshot.authority.authorityRef,
					JSON.stringify(snapshot),
					JSON.stringify(snapshot.authority.permissions),
				),
				sql('DELETE FROM data_assertions WHERE token = ?', lock),
			].map(statement => this.database.prepare(statement.text).bind(...statement.values)))
		} catch {
			// The only refusal guard here is the pinned dataset state; all rows roll back with it.
			const current = await this.isCurrent(binding)
			return fail(current ? 'unavailable' : 'forbidden')
		}
	}

	async byTokenHash(hash: string): Promise<StoredInvocation | null> {
		const raw = await this.database.prepare(
			'SELECT i.*, c.authority_ref, c.snapshot_json, c.initial_permission_json FROM data_invocations i JOIN data_invocation_custody c ON c.id = i.id WHERE c.token_hash = ?',
		).bind(hash).first<unknown>()
		return raw === null ? null : parseInvocation(raw)
	}

	async byId(id: string): Promise<StoredInvocation | null> {
		const raw = await this.database.prepare(
			'SELECT i.*, c.authority_ref, c.snapshot_json, c.initial_permission_json FROM data_invocations i JOIN data_invocation_custody c ON c.id = i.id WHERE i.id = ?',
		).bind(id).first<unknown>()
		return raw === null ? null : parseInvocation(raw)
	}

	async isCurrent(binding: DataBinding): Promise<boolean> {
		const row = await this.database.prepare(
			'SELECT dataset_id FROM data_dataset_state WHERE dataset_id = ? AND active_revision = ? AND generation = ? AND execution_fence = ?',
		)
			.bind(binding.datasetId, binding.revisionId, binding.generation, binding.executionFence).first<unknown>()
		return row !== null
	}

	async close(invocation: StoredInvocation, reason: 'completed' | 'cancelled'): Promise<void> {
		const lock = this.uuid()
		const statements = [
			sql('UPDATE data_dataset_state SET lock_token = ? WHERE dataset_id = ?', lock, invocation.dataset_id),
			assertion(
				sql('EXISTS (SELECT 1 FROM data_dataset_state WHERE dataset_id = ? AND lock_token = ?)', invocation.dataset_id, lock),
				lock,
				'forbidden',
			),
			sql("UPDATE data_invocations SET state = ?, calls_remaining = 0, lock_token = ? WHERE id = ? AND state = 'active'", reason, lock, invocation.id),
		]
		if (reason === 'cancelled') {
			statements.push(sql(
				`UPDATE data_outbox_events SET cancel_requested = 1,
			status = CASE WHEN status = 'pending' THEN 'cancelled' WHEN status = 'sending' THEN 'unknown' ELSE status END
			WHERE invocation_id = ? AND status IN ('pending', 'sending', 'unknown')`,
				invocation.id,
			))
		}
		statements.push(sql('DELETE FROM data_assertions WHERE token = ?', lock))
		await this.batch(statements)
	}

	async event(id: string): Promise<OutboxEvent | null> {
		const row = await this.database.prepare('SELECT * FROM data_outbox_events WHERE id = ?').bind(id).first<unknown>()
		if (row === null) return null
		const parsed = outboxEventSchema.safeParse(row)
		return parsed.success ? parsed.data : fail('unavailable')
	}

	async cancelEvent(event: OutboxEvent): Promise<void> {
		await this.database.prepare(`UPDATE data_outbox_events SET cancel_requested = 1,
			status = CASE WHEN status = 'pending' THEN 'cancelled' WHEN status = 'sending' THEN 'unknown' ELSE status END
			WHERE id = ? AND status IN ('pending', 'sending', 'unknown')`).bind(event.id).run()
	}

	async admitEvent(event: OutboxEvent, binding: DataBinding, owner: string, now: number): Promise<OutboxEvent | null> {
		const lock = this.uuid()
		try {
			const statements = [
				sql(
					'UPDATE data_dataset_state SET lock_token = ? WHERE dataset_id = ? AND active_revision = ? AND generation = ? AND execution_fence = ?',
					lock,
					binding.datasetId,
					binding.revisionId,
					binding.generation,
					binding.executionFence,
				),
				assertion(sql('EXISTS (SELECT 1 FROM data_dataset_state WHERE dataset_id = ? AND lock_token = ?)', binding.datasetId, lock), lock, 'forbidden'),
				sql(
					`UPDATE data_outbox_events SET status = 'sending', owner_token = ?, fence = fence + 1, attempts = attempts + 1
					WHERE id = ? AND status = 'pending' AND owner_token IS NULL AND cancel_requested = 0 AND expires_at > ?
					AND attempts < max_attempts AND policy_generation = ? AND dataset_id = ? AND revision_id = ? AND fence = ?`,
					owner,
					event.id,
					now,
					binding.generation,
					binding.datasetId,
					binding.revisionId,
					event.fence,
				),
				sql('DELETE FROM data_assertions WHERE token = ?', lock),
				sql('SELECT * FROM data_outbox_events WHERE id = ? AND owner_token = ?', event.id, owner),
			]
			const results = await this.database.batch<unknown>(statements.map(statement => this.database.prepare(statement.text).bind(...statement.values)))
			const row = results[4]?.results[0]
			if (row === undefined) return null
			const parsed = outboxEventSchema.safeParse(row)
			return parsed.success ? parsed.data : fail('unavailable')
		} catch (error) {
			if (!await this.isCurrent(binding)) return fail('forbidden')
			throw normalizeDataError(error)
		}
	}

	async finishEvent(event: OutboxEvent, status: 'sent' | 'unknown'): Promise<OutboxStatus> {
		await this.database.prepare(`UPDATE data_outbox_events SET status = ? WHERE id = ? AND owner_token = ? AND fence = ?
			AND status IN ('sending', 'unknown') AND cancel_requested = 0`).bind(status, event.id, event.owner_token, event.fence).run()
		return (await this.event(event.id))?.status ?? fail('unavailable')
	}

	async canSend(event: OutboxEvent, binding: DataBinding, now: number): Promise<boolean> {
		const row = await this.database.prepare(`SELECT e.* FROM data_outbox_events e JOIN data_dataset_state d ON d.dataset_id = e.dataset_id
			WHERE e.id = ? AND e.status = 'sending' AND e.cancel_requested = 0 AND e.owner_token = ? AND e.fence = ? AND e.expires_at > ?
			AND d.dataset_id = ? AND d.active_revision = ? AND d.generation = ? AND d.execution_fence = ?`)
			.bind(event.id, event.owner_token, event.fence, now, binding.datasetId, binding.revisionId, binding.generation, binding.executionFence)
			.first<unknown>()
		if (row === null) return false
		const parsed = outboxEventSchema.safeParse(row)
		if (!parsed.success) return fail('unavailable')
		const current = parsed.data
		return current.dataset_id === event.dataset_id && current.revision_id === event.revision_id
			&& current.action_id === event.action_id && current.actor_id === event.actor_id && current.invocation_id === event.invocation_id
			&& current.operation_id === event.operation_id && current.integration_id === event.integration_id && current.target_id === event.target_id
			&& current.payload_json === event.payload_json && current.payload_digest === event.payload_digest
			&& current.authority_ref === event.authority_ref && current.authority_generation === event.authority_generation
			&& current.policy_generation === binding.generation && current.expires_at === event.expires_at && current.max_attempts === event.max_attempts
	}

	async closeUnsentAdmission(event: OutboxEvent): Promise<OutboxStatus> {
		// Only the owning handler's knowledge that it never invoked transport proves this admission was not sent.
		await this.database.prepare(`UPDATE data_outbox_events SET status = 'cancelled', cancel_requested = 1
			WHERE id = ? AND owner_token = ? AND fence = ? AND status IN ('sending', 'unknown')`)
			.bind(event.id, event.owner_token, event.fence).run()
		return (await this.event(event.id))?.status ?? fail('unavailable')
	}

	async markUnknown(event: OutboxEvent): Promise<void> {
		await this.database.prepare(
			"UPDATE data_outbox_events SET status = 'unknown' WHERE id = ? AND status = 'sending' AND owner_token = ? AND fence = ?",
		)
			.bind(event.id, event.owner_token, event.fence).run()
	}
}
