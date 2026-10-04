import type { SqlDatabase } from '@fabrika/platform'
import { createHash } from 'node:crypto'
import { mutationIdentifier, mutationObject, mutationSha, mutationText } from './mutation-codecs'

/** intent has not dispatched any repository mutation; unknown may have dispatched one. */
export type SourceMutationState = 'intent' | 'unknown' | 'complete' | 'refused'
export interface SourceMutationRecord {
	readonly operationId: string
	readonly resource: string
	readonly requestDigest: string
	readonly intent: string
	readonly state: SourceMutationState
	readonly commitSha: string | null
	readonly receipt: string | null
	readonly workerId: string | null
}

export interface SourceMutationStore {
	reserve(operationId: string, resource: string, intent: unknown): Promise<SourceMutationRecord>
	read(operationId: string): Promise<SourceMutationRecord | null>
	claim(operationId: string, workerId: string): Promise<SourceMutationRecord>
	save(operationId: string, workerId: string, state: SourceMutationState, commitSha: string | null, receipt?: unknown): Promise<void>
	prepareDispatch(operationId: string, workerId: string): Promise<void>
	release(operationId: string, workerId: string): Promise<void>
}

export interface SourceMutationMigration {
	readonly bundle: 'source-mutations'
	readonly filename: string
	readonly statements: readonly string[]
}

/** Operator-owned SQLite/D1 and PostgreSQL DDL; kernels never apply migrations. */
export const SOURCE_MUTATION_MIGRATIONS: readonly SourceMutationMigration[] = Object.freeze([
	Object.freeze({
		bundle: 'source-mutations',
		filename: '0001_source_mutation_ledger.sql',
		statements: Object.freeze([
			`CREATE TABLE IF NOT EXISTS source_mutation_intents (
				operation_id TEXT PRIMARY KEY, resource TEXT NOT NULL, request_digest TEXT NOT NULL,
				intent TEXT NOT NULL, state TEXT NOT NULL, commit_sha TEXT, receipt TEXT, worker_id TEXT
			)`,
			`CREATE UNIQUE INDEX IF NOT EXISTS source_mutation_active_resource
				ON source_mutation_intents(resource) WHERE state IN ('intent', 'unknown')`,
			`CREATE TABLE IF NOT EXISTS source_mutation_worker_recoveries (
				audit_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL, stopped_worker_id TEXT NOT NULL,
				operator_id TEXT NOT NULL, stop_evidence_id TEXT NOT NULL, recovered_at TEXT NOT NULL,
				prior_state TEXT NOT NULL, request_digest TEXT NOT NULL
			)`,
		]),
	}),
])

export interface SourceStoppedWorkerRecoveryInput {
	readonly operationId: string
	readonly workerId: string
	readonly confirmedStoppedWorkerId: string
	readonly operatorId: string
	readonly stopEvidenceId: string
}

export interface SourceWorkerRecoveryReceipt {
	readonly auditId: string
	readonly operationId: string
	readonly stoppedWorkerId: string
	readonly operatorId: string
	readonly recoveredAt: string
	readonly state: 'intent' | 'unknown'
	readonly requestDigest: string
}

export class SourceMutationError extends Error {
	constructor(readonly code: 'forbidden' | 'conflict' | 'busy' | 'outcome-unknown' | 'refused' | 'unavailable') {
		super(`source mutation ${code}`)
	}
}

export function sourceMutationDigest(value: unknown): string {
	return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/** SQL rows, not process promises, own operation identity and resource exclusion. */
export class SqlSourceMutationStore implements SourceMutationStore {
	constructor(private readonly db: SqlDatabase) {}

	async initialize(): Promise<void> {
		for (const migration of SOURCE_MUTATION_MIGRATIONS) {
			for (const sql of migration.statements) await this.db.prepare(sql).run()
		}
	}

	async reserve(operationId: string, resource: string, intent: unknown): Promise<SourceMutationRecord> {
		const serialized = JSON.stringify(intent)
		const requestDigest = sourceMutationDigest(intent)
		try {
			await this.db.prepare(`INSERT INTO source_mutation_intents
				(operation_id, resource, request_digest, intent, state) VALUES (?, ?, ?, ?, 'intent')
				ON CONFLICT(operation_id) DO NOTHING`).bind(operationId, resource, requestDigest, serialized).run()
		} catch {
			throw new SourceMutationError('busy')
		}
		const row = await this.read(operationId)
		if (row === null || row.requestDigest !== requestDigest || row.resource !== resource) throw new SourceMutationError('conflict')
		return row
	}

	async read(operationId: string): Promise<SourceMutationRecord | null> {
		const raw = await this.db.prepare(`SELECT operation_id, resource, request_digest, intent, state, commit_sha, receipt, worker_id
			FROM source_mutation_intents WHERE operation_id = ?`).bind(operationId).first<unknown>()
		if (raw === null) return null
		return this.decodeRow(raw)
	}

	private decodeRow(raw: unknown): SourceMutationRecord {
		const row = mutationObject(raw, ['operation_id', 'resource', 'request_digest', 'intent', 'state', 'commit_sha', 'receipt', 'worker_id'])
		const state = row['state']
		const digest = row['request_digest']
		if (!['intent', 'unknown', 'complete', 'refused'].includes(String(state)) || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) {
			throw new SourceMutationError('unavailable')
		}
		if (state !== 'intent' && state !== 'unknown' && state !== 'complete' && state !== 'refused') throw new SourceMutationError('unavailable')
		return {
			operationId: mutationIdentifier(row['operation_id']),
			resource: mutationText(row['resource'], 1024),
			requestDigest: digest,
			intent: mutationText(row['intent'], 8 * 1024 * 1024),
			state,
			commitSha: row['commit_sha'] === null ? null : mutationSha(row['commit_sha']),
			receipt: row['receipt'] === null ? null : mutationText(row['receipt'], 64 * 1024),
			workerId: row['worker_id'] === null ? null : mutationIdentifier(row['worker_id']),
		}
	}

	async claim(operationId: string, workerId: string): Promise<SourceMutationRecord> {
		const raw = await this.db.prepare(`UPDATE source_mutation_intents SET worker_id = ?
			WHERE operation_id = ? AND worker_id IS NULL AND state IN ('intent', 'unknown')
			RETURNING operation_id, resource, request_digest, intent, state, commit_sha, receipt, worker_id`).bind(workerId, operationId).first<unknown>()
		if (raw === null) throw new SourceMutationError('busy')
		return this.decodeRow(raw)
	}

	async save(operationId: string, workerId: string, state: SourceMutationState, commitSha: string | null, receipt: unknown = null): Promise<void> {
		const result = await this.db.prepare(`UPDATE source_mutation_intents SET state = ?, commit_sha = ?, receipt = ?
			WHERE operation_id = ? AND worker_id = ? AND state IN ('intent', 'unknown')`).bind(
			state,
			commitSha,
			receipt === null ? null : JSON.stringify(receipt),
			operationId,
			workerId,
		).run()
		if (result.meta.changes !== 1) throw new SourceMutationError('conflict')
	}

	async prepareDispatch(operationId: string, workerId: string): Promise<void> {
		const result = await this.db.prepare(`UPDATE source_mutation_intents SET state = 'unknown'
			WHERE operation_id = ? AND worker_id = ? AND state IN ('intent', 'unknown')`).bind(operationId, workerId).run()
		if (result.meta.changes !== 1) throw new SourceMutationError('conflict')
	}

	async release(operationId: string, workerId: string): Promise<void> {
		await this.db.prepare('UPDATE source_mutation_intents SET worker_id = NULL WHERE operation_id = ? AND worker_id = ?').bind(operationId, workerId)
			.run()
	}

	/** Call only after the old worker is confirmed stopped; elapsed time alone is not fencing. */
	async recoverStoppedWorker(input: SourceStoppedWorkerRecoveryInput): Promise<SourceWorkerRecoveryReceipt> {
		const operationId = mutationIdentifier(input.operationId)
		const workerId = mutationIdentifier(input.workerId)
		if (mutationIdentifier(input.confirmedStoppedWorkerId) !== workerId) throw new SourceMutationError('forbidden')
		const operatorId = mutationIdentifier(input.operatorId)
		const stopEvidenceId = mutationIdentifier(input.stopEvidenceId)
		const auditId = crypto.randomUUID()
		const recoveryWorkerId = crypto.randomUUID()
		const recoveredAt = new Date().toISOString()
		const result = await this.db.batch<unknown>([
			this.db.prepare(`UPDATE source_mutation_intents SET worker_id = ?
				WHERE operation_id = ? AND worker_id = ? AND state IN ('intent', 'unknown')`).bind(recoveryWorkerId, operationId, workerId),
			this.db.prepare(`INSERT INTO source_mutation_worker_recoveries
				(audit_id, operation_id, stopped_worker_id, operator_id, stop_evidence_id, recovered_at, prior_state, request_digest)
				SELECT ?, operation_id, ?, ?, ?, ?, state, request_digest FROM source_mutation_intents
				WHERE operation_id = ? AND worker_id = ? AND state IN ('intent', 'unknown')`)
				.bind(auditId, workerId, operatorId, stopEvidenceId, recoveredAt, operationId, recoveryWorkerId),
			this.db.prepare(`UPDATE source_mutation_intents SET worker_id = NULL
				WHERE operation_id = ? AND worker_id = ? AND state IN ('intent', 'unknown')
				RETURNING operation_id, resource, request_digest, intent, state, commit_sha, receipt, worker_id`).bind(operationId, recoveryWorkerId),
		])
		const raw = result[2]?.results[0]
		if (raw === undefined) throw new SourceMutationError('conflict')
		const row = this.decodeRow(raw)
		if (row.state !== 'intent' && row.state !== 'unknown') throw new SourceMutationError('conflict')
		return { auditId, operationId, stoppedWorkerId: workerId, operatorId, recoveredAt, state: row.state, requestDigest: row.requestDigest }
	}
}
