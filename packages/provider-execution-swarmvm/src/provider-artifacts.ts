import type { SqlDatabase } from '@fabrika/platform'
import { definePostgresMigrationPlan, readPostgresMigrationBundle } from '@fabrika/platform-node'
import { type ExecutionArtifact, ExecutionContractError } from '@fabrika/provider-contract'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { hash, MAX_ARTIFACT_BYTES, parse, sha256Schema, strictText, SWARM_VM_PROVIDER_ID, uuidSchema } from './broker-protocol'
import type { CustodyRecord } from './custody'
import { decodeBase64, encodeBase64 } from './encoding'

const rowSchema = z.strictObject({
	reference: uuidSchema,
	installation_id: uuidSchema,
	revision_digest: sha256Schema,
	recipe_digest: sha256Schema,
	execution_provider: z.literal(SWARM_VM_PROVIDER_ID),
	input_hash: sha256Schema,
	digest: sha256Schema.nullable(),
	bytes: z.number().int().min(1).max(MAX_ARTIFACT_BYTES).nullable(),
	content_base64: z.string().max(Math.ceil(MAX_ARTIFACT_BYTES / 3) * 4).nullable(),
	outcome: z.enum(['succeeded', 'failed']),
})
export interface ArtifactResult {
	outcome: 'succeeded' | 'failed'
	artifact: ExecutionArtifact | null
	content: Uint8Array | null
}
export class SwarmVmArtifacts {
	constructor(private readonly db: SqlDatabase, private readonly installationId: string, private readonly recipeDigest: string) {}
	async read(record: CustodyRecord): Promise<ArtifactResult | null> {
		try {
			const value = await this.db.prepare('SELECT * FROM execution_swarmvm_artifacts WHERE reference = ? AND installation_id = ?').bind(
				record.handle.reference,
				this.installationId,
			).first<unknown>()
			if (value === null) return null
			const row = parse(rowSchema, value)
			if (
				row.reference !== record.handle.reference || row.installation_id !== this.installationId || row.input_hash !== record.inputHash
				|| row.revision_digest !== record.attempt.revisionDigest || row.recipe_digest !== this.recipeDigest
			) throw new ExecutionContractError('incompatible')
			if (row.outcome === 'failed') {
				if (row.digest !== null || row.bytes !== null || row.content_base64 !== null) throw new ExecutionContractError('invalid-input')
				return { outcome: 'failed', artifact: null, content: null }
			}
			if (row.content_base64 === null || row.digest === null || row.bytes === null) throw new ExecutionContractError('invalid-input')
			const content = decodeBase64(row.content_base64)
			if (content.length !== row.bytes || hash(content) !== row.digest) throw new ExecutionContractError('invalid-input')
			strictText(content)
			return {
				outcome: 'succeeded',
				artifact: {
					digest: row.digest,
					bytes: row.bytes,
					revisionDigest: row.revision_digest,
					recipeDigest: row.recipe_digest,
					executionProvider: SWARM_VM_PROVIDER_ID,
					format: 'bun-server-js-v1',
				},
				content,
			}
		} catch {
			throw new ExecutionContractError('invalid-input')
		}
	}
	async persist(record: CustodyRecord, content: Uint8Array | null): Promise<void> {
		try {
			if (record.inputHash === null) throw new ExecutionContractError('invalid-input')
			if (content !== null) {
				if (content.length < 1 || content.length > MAX_ARTIFACT_BYTES) throw new ExecutionContractError('invalid-input')
				strictText(content)
			}
			await this.db.prepare(`INSERT INTO execution_swarmvm_artifacts
				(reference, installation_id, revision_digest, recipe_digest, execution_provider, input_hash, digest, bytes, content_base64, outcome)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (reference) DO NOTHING`)
				.bind(
					record.handle.reference,
					this.installationId,
					record.attempt.revisionDigest,
					this.recipeDigest,
					SWARM_VM_PROVIDER_ID,
					record.inputHash,
					content === null ? null : hash(content),
					content?.length ?? null,
					content === null ? null : encodeBase64(content),
					content === null ? 'failed' : 'succeeded',
				).run()
			const persisted = await this.read(record)
			if (
				persisted === null || persisted.outcome !== (content === null ? 'failed' : 'succeeded')
				|| (content !== null && persisted.artifact?.digest !== hash(content))
			) throw new ExecutionContractError('invalid-input')
		} catch {
			throw new ExecutionContractError('transport')
		}
	}
}
export function swarmVmExecutionMigrationBundle() {
	return readPostgresMigrationBundle({
		name: 'execution-swarmvm',
		directory: fileURLToPath(new URL('../migrations/', import.meta.url)),
		files: ['0001-custody.sql', '0002_execution_artifacts.sql'],
	})
}
export function swarmVmExecutionMigrationPlan() {
	return definePostgresMigrationPlan({
		ledgerTable: 'execution_swarmvm_schema_migrations',
		lockKey: 47201931,
		bundles: [swarmVmExecutionMigrationBundle()],
	})
}
