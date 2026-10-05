import { uuidv7 } from '@fabrika/auth-core'
import { z } from 'zod'
import { type HostedCandidate, hostedCandidateSchema, type HostedOperation, hostedOperationSchema } from '../hosted-lifecycle-contracts'
import { BuilderError } from '../model'
import { sha256 } from './contracts'
import type { SqlBuilderStore } from './repository'

const rowSchema = z.object({ document: z.string() })
const selectionSchema = z.object({ version: z.number().int().nonnegative(), operation_id: z.string().nullable() })
function read(value: unknown): HostedOperation {
	const document: unknown = JSON.parse(rowSchema.parse(value).document)
	return hostedOperationSchema.parse(document)
}

export class HostedLifecycleStore {
	constructor(readonly builder: SqlBuilderStore) {}
	async find(id: string): Promise<HostedOperation | null> {
		const row = await this.builder.db.prepare('SELECT document FROM builder_hosted_operations WHERE id = ?').bind(id).first<unknown>()
		return row ? read(row) : null
	}
	async get(id: string): Promise<HostedOperation> {
		const operation = await this.find(id)
		if (!operation) throw new BuilderError('Lifecycle operation not found.', 404)
		return operation
	}
	async list(projectId: string, after = '', limit = 50): Promise<HostedOperation[]> {
		const result = await this.builder.db.prepare('SELECT document FROM builder_hosted_operations WHERE project_id = ? AND id > ? ORDER BY id LIMIT ?')
			.bind(projectId, after, limit).all<unknown>()
		return result.results.map(read)
	}
	async pendingPreviews(limit: number): Promise<HostedOperation[]> {
		const count = z.number().int().min(1).max(100).parse(limit)
		const result = await this.builder.db.prepare(`SELECT document FROM builder_hosted_operations
			WHERE status IN ('admitted', 'unknown') AND kind = 'preview' ORDER BY id LIMIT ?`)
			.bind(count).all<unknown>()
		return result.results.map(read)
	}
	async selection(projectId: string): Promise<{ version: number; operation: HostedOperation | null; candidate: HostedCandidate | null }> {
		await this.builder.db.prepare(
			'INSERT INTO builder_hosted_previews (project_id, version, operation_id) VALUES (?, 0, NULL) ON CONFLICT (project_id) DO NOTHING',
		).bind(projectId).run()
		const selected = selectionSchema.parse(
			await this.builder.db.prepare('SELECT version, operation_id FROM builder_hosted_previews WHERE project_id = ?').bind(projectId).first<unknown>(),
		)
		const operation = selected.operation_id ? await this.get(selected.operation_id) : null
		const value: unknown = operation?.result ? JSON.parse(operation.result) : null
		return { version: selected.version, operation, candidate: value ? hostedCandidateSchema.parse(value) : null }
	}
	async accept(input: {
		projectId: string
		revisionId: string
		revisionDigest: string
		actor: string
		kind: HostedOperation['kind']
		idempotencyKey: string
		payload: unknown
	}): Promise<HostedOperation> {
		const inputHash = sha256(JSON.stringify(input))
		const expectedVersion = (await this.selection(input.projectId)).version
		const operation = hostedOperationSchema.parse({
			id: uuidv7(),
			projectId: input.projectId,
			revisionId: input.revisionId,
			revisionDigest: input.revisionDigest,
			actor: input.actor,
			kind: input.kind,
			inputHash,
			expectedVersion,
			status: 'accepted',
			request: null,
			result: null,
			createdAt: new Date(this.builder.now()).toISOString(),
			finishedAt: null,
		})
		await this.builder.db.prepare(
			`INSERT INTO builder_hosted_operations (id, project_id, revision_id, actor, idempotency_key, input_hash, kind, status, document)
			SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM builder_hosted_operations) < ?
			AND (SELECT COUNT(*) FROM builder_hosted_operations WHERE status IN ('accepted', 'preparing', 'admitted', 'unknown')) < ?
			ON CONFLICT (actor, idempotency_key) DO NOTHING`,
		)
			.bind(
				operation.id,
				input.projectId,
				input.revisionId,
				input.actor,
				input.idempotencyKey,
				inputHash,
				input.kind,
				operation.status,
				JSON.stringify(operation),
				this.builder.limits.maxOperations,
				this.builder.limits.maxActiveOperations,
			).run()
		const row = await this.builder.db.prepare('SELECT document FROM builder_hosted_operations WHERE actor = ? AND idempotency_key = ?')
			.bind(input.actor, input.idempotencyKey).first<unknown>()
		if (!row) throw new BuilderError('Lifecycle operation capacity exceeded.', 429)
		const saved = read(row)
		if (saved.inputHash !== inputHash) throw new BuilderError('Lifecycle idempotency input mismatch.', 409)
		return saved
	}
	async transition(
		operation: HostedOperation,
		status: HostedOperation['status'],
		patch: { request?: string; result?: string } = {},
	): Promise<HostedOperation | null> {
		const next = hostedOperationSchema.parse({
			...operation,
			...patch,
			status,
			finishedAt: ['completed', 'failed', 'cancelled'].includes(status) ? new Date(this.builder.now()).toISOString() : null,
		})
		const update = await this.builder.db.prepare(
			'UPDATE builder_hosted_operations SET status = ?, document = ? WHERE id = ? AND status = ? AND document = ?',
		)
			.bind(status, JSON.stringify(next), operation.id, operation.status, JSON.stringify(operation)).run()
		return update.meta.changes === 1 ? next : null
	}
	async select(operation: HostedOperation, candidate: HostedCandidate): Promise<boolean> {
		const next = hostedOperationSchema.parse({
			...operation,
			status: 'completed',
			result: JSON.stringify(candidate),
			finishedAt: new Date(this.builder.now()).toISOString(),
		})
		const token = uuidv7()
		try {
			await this.builder.db.batch([
				this.builder.db.prepare(`UPDATE builder_hosted_previews SET operation_id = ?, version = version + 1
					WHERE project_id = ? AND version = ? AND EXISTS (SELECT 1 FROM builder_projects WHERE id = ? AND current_revision = ?)
					AND EXISTS (SELECT 1 FROM builder_hosted_operations WHERE id = ? AND status = ? AND document = ?)`)
					.bind(
						operation.id,
						operation.projectId,
						operation.expectedVersion,
						operation.projectId,
						operation.revisionId,
						operation.id,
						operation.status,
						JSON.stringify(operation),
					),
				this.builder.db.prepare(`INSERT INTO builder_guards (id, ok) SELECT ?, CASE WHEN EXISTS
					(SELECT 1 FROM builder_hosted_previews WHERE project_id = ? AND operation_id = ? AND version = ?) THEN 1 ELSE 0 END`)
					.bind(token, operation.projectId, operation.id, operation.expectedVersion + 1),
				this.builder.db.prepare('UPDATE builder_hosted_operations SET status = ?, document = ? WHERE id = ?').bind(
					'completed',
					JSON.stringify(next),
					operation.id,
				),
				this.builder.db.prepare('DELETE FROM builder_guards WHERE id = ?').bind(token),
			])
			return true
		} catch {
			const selected = await this.selection(operation.projectId)
			return selected.operation?.id === operation.id && selected.operation.status === 'completed'
				&& JSON.stringify(selected.candidate) === JSON.stringify(candidate)
		}
	}
}
