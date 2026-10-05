import { uuidv7 } from '@fabrika/auth-core'
import type { SqlDatabase } from '@fabrika/platform'
import { type ExecutionAttempt, ExecutionContractError, type ExecutionObservation } from '@fabrika/provider-contract'
import { z } from 'zod'
import { attemptSchema, digestSchema, hash, observationSchema, parse, uuidSchema } from './schemas'

const recordSchema = z.object({
	reference: uuidSchema,
	installation_id: uuidSchema,
	project_id: uuidSchema,
	attempt_id: uuidSchema,
	attempt_json: z.string(),
	target_json: z.string(),
	prepare_digest: digestSchema,
	input_digest: digestSchema.nullable(),
	result_json: z.string().nullable(),
	tombstone: z.union([z.literal(0), z.literal(1)]),
	terminated: z.union([z.literal(0), z.literal(1)]),
})
export type CustodyRecord = z.infer<typeof recordSchema>
const admissionSchema = z.object({ owner_token: uuidSchema, kind: z.enum(['execute', 'cleanup']), input_digest: digestSchema })
const laneAvailable = `NOT EXISTS (SELECT 1 FROM execution_cloudflare_admissions admission
	WHERE admission.installation_id = execution_cloudflare_records.installation_id
	AND admission.project_id = execution_cloudflare_records.project_id AND admission.active = 1)
	AND NOT EXISTS (SELECT 1 FROM execution_cloudflare_worker_builds build
	WHERE build.installation_id = execution_cloudflare_records.installation_id
	AND build.project_id = execution_cloudflare_records.project_id AND build.owner_token IS NOT NULL AND build.result_json IS NULL)`

export class CloudflareCustody {
	constructor(private readonly db: SqlDatabase, readonly installationId: string, private readonly configurationDigest: string) {}

	private prepareDigest(attempt: ExecutionAttempt, targetJson: string): Promise<string> {
		return hash(JSON.stringify({ attempt, targetJson, configurationDigest: this.configurationDigest }))
	}

	async prepare(attempt: ExecutionAttempt, targetJson: string): Promise<string> {
		const reference = uuidv7()
		const digest = await this.prepareDigest(attempt, targetJson)
		await this.db.prepare(`INSERT INTO execution_cloudflare_records
			(reference, installation_id, project_id, attempt_id, attempt_json, target_json, prepare_digest)
			VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (installation_id, attempt_id) DO NOTHING`)
			.bind(reference, this.installationId, attempt.projectId, attempt.attemptId, JSON.stringify(attempt), targetJson, digest).run()
		const value = await this.db.prepare('SELECT * FROM execution_cloudflare_records WHERE installation_id = ? AND attempt_id = ?')
			.bind(this.installationId, attempt.attemptId).first<unknown>()
		const row = parse(recordSchema, value)
		if (row.prepare_digest !== digest) throw new ExecutionContractError('ownership-mismatch')
		return row.reference
	}

	async get(reference: string): Promise<CustodyRecord> {
		const value = await this.db.prepare('SELECT * FROM execution_cloudflare_records WHERE reference = ? AND installation_id = ?')
			.bind(reference, this.installationId).first<unknown>()
		if (value === null) throw new ExecutionContractError('ownership-mismatch')
		const row = parse(recordSchema, value)
		if (row.prepare_digest !== await this.prepareDigest(this.attempt(row), row.target_json)) throw new ExecutionContractError('ownership-mismatch')
		return row
	}

	attempt(row: CustodyRecord): ExecutionAttempt {
		const attempt = parse(attemptSchema, JSON.parse(row.attempt_json))
		if (attempt.installationId !== row.installation_id || attempt.projectId !== row.project_id || attempt.attemptId !== row.attempt_id) {
			throw new ExecutionContractError('ownership-mismatch')
		}
		return attempt
	}

	async active(reference: string) {
		const value = await this.db.prepare(
			'SELECT owner_token, kind, input_digest FROM execution_cloudflare_admissions WHERE reference = ? AND active = 1',
		)
			.bind(reference).first<unknown>()
		return value === null ? null : parse(admissionSchema, value)
	}

	async admit(reference: string, inputDigest: string): Promise<string | null> {
		const owner = uuidv7()
		await this.db.batch([
			this.db.prepare(`UPDATE execution_cloudflare_records SET input_digest = ?
				WHERE reference = ? AND installation_id = ? AND tombstone = 0 AND result_json IS NULL
				AND (input_digest IS NULL OR input_digest = ?) AND ${laneAvailable}`)
				.bind(inputDigest, reference, this.installationId, inputDigest),
			this.db.prepare(`INSERT INTO execution_cloudflare_admissions (owner_token, reference, installation_id, project_id, kind, input_digest, active)
				SELECT ?, reference, installation_id, project_id, 'execute', ?, 1 FROM execution_cloudflare_records
				WHERE reference = ? AND installation_id = ? AND tombstone = 0 AND result_json IS NULL AND input_digest = ? AND ${laneAvailable}`)
				.bind(owner, inputDigest, reference, this.installationId, inputDigest),
		])
		return (await this.active(reference))?.owner_token === owner ? owner : null
	}

	async isSendable(reference: string, owner: string): Promise<boolean> {
		const row = await this.get(reference)
		const active = await this.active(reference)
		return row.tombstone === 0 && active?.owner_token === owner && active.kind === 'execute'
	}

	async complete(reference: string, owner: string, result: ExecutionObservation, closure: 'completed' | 'not-sent'): Promise<boolean> {
		await this.db.batch([
			this.db.prepare(`UPDATE execution_cloudflare_records SET result_json = ? WHERE reference = ? AND installation_id = ?
				AND EXISTS (SELECT 1 FROM execution_cloudflare_admissions WHERE reference = ? AND owner_token = ? AND kind = 'execute' AND active = 1)`)
				.bind(JSON.stringify(parse(observationSchema, result)), reference, this.installationId, reference, owner),
			this.db.prepare(`UPDATE execution_cloudflare_admissions SET active = 0, closure = ?
				WHERE reference = ? AND owner_token = ? AND kind = 'execute' AND active = 1
				AND EXISTS (SELECT 1 FROM execution_cloudflare_records WHERE reference = ? AND installation_id = ? AND result_json IS NOT NULL)`)
				.bind(closure, reference, owner, reference, this.installationId),
		])
		const closed = await this.db.prepare(`SELECT owner_token FROM execution_cloudflare_admissions
			WHERE reference = ? AND owner_token = ? AND active = 0 AND closure = ?`).bind(reference, owner, closure).first<unknown>()
		return closed !== null && await this.active(reference) === null
	}

	async tombstoneAndAdmitCleanup(reference: string): Promise<string | null> {
		const owner = uuidv7()
		await this.db.batch([
			this.db.prepare('UPDATE execution_cloudflare_records SET tombstone = 1 WHERE reference = ? AND installation_id = ?')
				.bind(reference, this.installationId),
			this.db.prepare(`INSERT INTO execution_cloudflare_admissions (owner_token, reference, installation_id, project_id, kind, input_digest, active)
				SELECT ?, reference, installation_id, project_id, 'cleanup', ?, 1 FROM execution_cloudflare_records
				WHERE reference = ? AND installation_id = ? AND terminated = 0 AND ${laneAvailable}`)
				.bind(owner, await hash(JSON.stringify({ kind: 'cleanup', reference })), reference, this.installationId),
		])
		return (await this.active(reference))?.owner_token === owner ? owner : null
	}

	async terminate(reference: string, owner: string): Promise<boolean> {
		await this.db.batch([
			this.db.prepare(`UPDATE execution_cloudflare_records SET terminated = 1 WHERE reference = ? AND installation_id = ? AND tombstone = 1
				AND EXISTS (SELECT 1 FROM execution_cloudflare_admissions WHERE reference = ? AND owner_token = ? AND kind = 'cleanup' AND active = 1)`)
				.bind(reference, this.installationId, reference, owner),
			this.db.prepare(`UPDATE execution_cloudflare_admissions SET active = 0, closure = 'terminated'
				WHERE reference = ? AND owner_token = ? AND kind = 'cleanup' AND active = 1
				AND EXISTS (SELECT 1 FROM execution_cloudflare_records WHERE reference = ? AND installation_id = ? AND terminated = 1)`)
				.bind(reference, owner, reference, this.installationId),
		])
		const closed = await this.db.prepare(`SELECT owner_token FROM execution_cloudflare_admissions
			WHERE reference = ? AND owner_token = ? AND active = 0 AND closure = 'terminated'`).bind(reference, owner).first<unknown>()
		return closed !== null && (await this.get(reference)).terminated === 1 && await this.active(reference) === null
	}

	async observation(row: CustodyRecord): Promise<ExecutionObservation> {
		if (await this.active(row.reference)) {
			return { state: 'unknown', health: null, artifact: null, failure: { category: 'transport', resolution: 'operator' } }
		}
		if (row.terminated === 1) return { state: 'stopped', health: null, artifact: null, failure: null }
		if (row.result_json !== null) return parse(observationSchema, JSON.parse(row.result_json))
		return { state: row.tombstone === 1 ? 'unknown' : 'prepared', health: null, artifact: null, failure: null }
	}

	async inventory(after: string | undefined, limit: number): Promise<CustodyRecord[]> {
		const { results } = await this.db.prepare(`SELECT * FROM execution_cloudflare_records
			WHERE installation_id = ? AND reference > ? ORDER BY reference LIMIT ?`).bind(this.installationId, after ?? '', limit).all<unknown>()
		return results.map((row) => parse(recordSchema, row))
	}
}
