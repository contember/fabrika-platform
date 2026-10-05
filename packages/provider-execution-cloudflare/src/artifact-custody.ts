import { uuidv7 } from '@fabrika/auth-core'
import type { BlobStore, SqlDatabase } from '@fabrika/platform'
import { ExecutionContractError } from '@fabrika/provider-contract'
import { z } from 'zod'
import {
	workerBuildDigest,
	type WorkerBuildInspection,
	workerBuildKey,
	workerBuildModules,
	type WorkerBuildRequest,
	workerBuildRequestSchema,
	workerBuildResultSchema,
} from './artifact-protocol'
import { CloudflareCustody } from './custody'
import { approvedConfiguration } from './index'
import { checkSchema, type CloudflareExecutionConfig, digestSchema, hash, inputDigest, observationSchema, parse, uuidSchema } from './schemas'

const rowSchema = z.object({
	reference: uuidSchema,
	installation_id: uuidSchema,
	project_id: uuidSchema,
	request_digest: digestSchema,
	request_json: z.string(),
	output_refs_json: z.string(),
	owner_token: uuidSchema.nullable(),
	result_json: z.string().nullable(),
	withdrawn: z.union([z.literal(0), z.literal(1)]),
})
export type WorkerBuildRow = z.infer<typeof rowSchema>

export class WorkerArtifactCustody {
	constructor(private readonly db: SqlDatabase, private readonly configuration: CloudflareExecutionConfig) {}

	async get(reference: string): Promise<WorkerBuildRow | null> {
		const row = await this.db.prepare('SELECT * FROM execution_cloudflare_worker_builds WHERE reference = ? AND installation_id = ?')
			.bind(uuidSchema.parse(reference), this.configuration.installationId).first<unknown>()
		if (row === null) return null
		const parsed = parse(rowSchema, row)
		const request = parse(workerBuildRequestSchema, JSON.parse(parsed.request_json))
		if (
			await workerBuildDigest(request) !== parsed.request_digest || request.reference !== parsed.reference || request.projectId !== parsed.project_id
			|| parsed.output_refs_json !== JSON.stringify(this.outputs(request))
		) throw new ExecutionContractError('ownership-mismatch')
		return parsed
	}

	outputs(request: WorkerBuildRequest) {
		return workerBuildModules.map(role => ({ role, key: workerBuildKey(this.configuration.installationId, request.reference, role) }))
	}

	async authorizeCheck(request: WorkerBuildRequest): Promise<void> {
		const { config, approvedRecipeJson, configurationDigest } = await approvedConfiguration(this.configuration)
		if (!config.catalogDigest) throw new ExecutionContractError('incompatible')
		const custody = new CloudflareCustody(this.db, config.installationId, configurationDigest)
		const row = await custody.get(request.checkReference)
		const attempt = custody.attempt(row)
		const observation = row.result_json === null ? null : parse(observationSchema, JSON.parse(row.result_json))
		if (
			attempt.projectId !== request.projectId || attempt.revisionId !== request.revisionId || attempt.revisionDigest !== request.revisionDigest
			|| observation?.state !== 'succeeded' || observation.artifact?.format !== 'bun-server-js-v1'
			|| request.checkInput.recipeDigest !== config.recipeDigest
			|| row.input_digest !== await inputDigest(request.checkInput, approvedRecipeJson)
		) throw new ExecutionContractError('ownership-mismatch')
	}

	async checkedSource(reference: string) {
		const source = await this.db.prepare('SELECT input_json FROM execution_cloudflare_check_inputs WHERE reference = ?')
			.bind(uuidSchema.parse(reference)).first<{ input_json: string }>()
		if (!source) throw new ExecutionContractError('ownership-mismatch')
		const { config, approvedRecipeJson, configurationDigest } = await approvedConfiguration(this.configuration)
		const row = await new CloudflareCustody(this.db, config.installationId, configurationDigest).get(reference)
		const input = parse(checkSchema, JSON.parse(source.input_json))
		const result = row.result_json === null ? null : parse(observationSchema, JSON.parse(row.result_json))
		if (result?.state !== 'succeeded' || result.artifact === null || await inputDigest(input, approvedRecipeJson) !== row.input_digest) {
			throw new ExecutionContractError('ownership-mismatch')
		}
		return input
	}

	async reserve(raw: WorkerBuildRequest): Promise<{ row: WorkerBuildRow; admitted: boolean }> {
		const request = parse(workerBuildRequestSchema, raw)
		await this.authorizeCheck(request)
		const digest = await workerBuildDigest(request)
		await this.db.prepare(`INSERT INTO execution_cloudflare_worker_builds
			(reference, installation_id, project_id, request_digest, request_json, output_refs_json) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
			.bind(
				request.reference,
				this.configuration.installationId,
				request.projectId,
				digest,
				JSON.stringify(request),
				JSON.stringify(this.outputs(request)),
			).run()
		const row = await this.get(request.reference)
		if (!row || row.request_digest !== digest || row.withdrawn) throw new ExecutionContractError('ownership-mismatch')
		if (row.owner_token !== null || row.result_json !== null) return { row, admitted: false }
		const owner = uuidv7()
		await this.db.prepare(`UPDATE execution_cloudflare_worker_builds SET owner_token = ? WHERE reference = ? AND installation_id = ?
			AND owner_token IS NULL AND result_json IS NULL AND withdrawn = 0
			AND NOT EXISTS (SELECT 1 FROM execution_cloudflare_admissions WHERE installation_id = ? AND project_id = ? AND active = 1)
			AND NOT EXISTS (SELECT 1 FROM execution_cloudflare_worker_builds WHERE installation_id = ? AND project_id = ? AND owner_token IS NOT NULL AND result_json IS NULL)`)
			.bind(
				owner,
				request.reference,
				this.configuration.installationId,
				this.configuration.installationId,
				request.projectId,
				this.configuration.installationId,
				request.projectId,
			).run()
		const admitted = await this.get(request.reference)
		if (!admitted) throw new ExecutionContractError('ownership-mismatch')
		return { row: admitted, admitted: admitted.owner_token === owner }
	}

	async inspect(reference: string): Promise<WorkerBuildInspection> {
		const row = await this.get(reference)
		if (!row) return { state: 'not-found', result: null }
		if (row.withdrawn) return { state: 'withdrawn', result: null }
		if (row.result_json !== null) return { state: 'ready', result: parse(workerBuildResultSchema, JSON.parse(row.result_json)) }
		return { state: row.owner_token === null ? 'pending' : 'unknown', result: null }
	}

	async persist(reference: string, owner: string, raw: unknown, artifacts: BlobStore): Promise<void> {
		const result = parse(workerBuildResultSchema, raw)
		const row = await this.get(reference)
		if (
			!row || row.owner_token !== owner || row.withdrawn || result.reference !== reference || result.requestDigest !== row.request_digest
			|| result.catalogDigest !== this.configuration.catalogDigest || result.brokerSourceDigest !== this.configuration.brokerSourceDigest
		) {
			throw new ExecutionContractError('ownership-mismatch')
		}
		for (const output of result.modules) {
			if (output.key !== workerBuildKey(this.configuration.installationId, reference, output.role)) {
				throw new ExecutionContractError('ownership-mismatch')
			}
			const stored = await artifacts.get(output.key)
			if (!stored || await hash(await stored.text()) !== output.digest) throw new ExecutionContractError('ownership-mismatch')
		}
		await this.db.prepare(`UPDATE execution_cloudflare_worker_builds SET result_json = ? WHERE reference = ? AND installation_id = ?
			AND owner_token = ? AND result_json IS NULL AND withdrawn = 0`)
			.bind(JSON.stringify(result), reference, this.configuration.installationId, owner).run()
		const completed = await this.get(reference)
		if (completed?.result_json !== JSON.stringify(result)) throw new ExecutionContractError('cleanup-unconfirmed')
	}
}
