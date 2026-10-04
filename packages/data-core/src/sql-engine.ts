import { uuidv7 } from '@fabrika/auth-core'
import { DATA_LIMITS, dataCommandSchema, type DataResult } from '@fabrika/data-contract'
import { digest } from './cursor.js'
import { validateDataDefinition } from './model.js'
import { commandDigest, compileMutationPlan } from './sql-mutation.js'
import { validateAdmission, validateOperatorPolicy, validateSqlId } from './sql-policy.js'
import { compileQueryPlan } from './sql-query.js'
import { parseMutationResults, parseQueryResults, type RawSqlResults } from './sql-results.js'
import { type AuthorizedDataCall, DataKernelError, fail, type ReceiptProbeInput, type SqlDataEngineOptions } from './sql-seam.js'
import { canonicalStorageId, DataModelError } from './storage.js'

function publicSqlFailure(error: unknown): DataKernelError {
	if (error instanceof Error) {
		const sqlite =
			/^(?:D1_ERROR: )?CHECK constraint failed: (data_guard_(?:forbidden|not_found|conflict|quota|too_large))(?:: SQLITE_CONSTRAINT(?:_CHECK)?)?$/.exec(
				error.message,
			)
		const postgres =
			/^new row for relation "data_assertions" violates check constraint "(data_guard_(?:forbidden|not_found|conflict|quota|too_large))"$/.exec(
				error.message,
			)
		const name = sqlite?.[1] ?? postgres?.[1]
		if (name === 'data_guard_forbidden') return new DataKernelError('forbidden')
		if (name === 'data_guard_not_found') return new DataKernelError('not_found')
		if (name === 'data_guard_conflict') return new DataKernelError('conflict')
		if (name === 'data_guard_quota') return new DataKernelError('quota')
		if (name === 'data_guard_too_large') return new DataKernelError('too_large')
	}
	return new DataKernelError('unavailable')
}

export class SharedSqlDataEngine {
	private readonly options: SqlDataEngineOptions
	private readonly uuid: () => string
	private readonly clock: () => number

	constructor(options: SqlDataEngineOptions) {
		this.options = { ...options, definition: validateDataDefinition(options.definition), operatorPolicy: structuredClone(options.operatorPolicy) }
		const generate = options.uuid ?? uuidv7
		this.uuid = () => {
			const id = generate()
			try {
				canonicalStorageId(id)
			} catch {
				return fail('unavailable')
			}
			return id
		}
		this.clock = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000))
	}

	async hasReceipt(input: ReceiptProbeInput): Promise<boolean> {
		try {
			const parsed = dataCommandSchema.safeParse(input.command)
			if (!parsed.success) return fail('invalid_input')
			if (parsed.data.type === 'query') return false
			const context = {
				definition: this.options.definition,
				operatorPolicy: this.options.operatorPolicy,
				access: structuredClone(input.access),
				fence: { ...input.fence, nowSeconds: this.clock() },
				operationId: this.uuid(),
				uuid: this.uuid,
			}
			validateAdmission(context, true)
			validateOperatorPolicy(context)
			const requestDigest = await commandDigest({ command: parsed.data, access: context.access })
			const fence = context.fence
			const row = await this.options.database.prepare(`SELECT 1 AS found FROM data_receipts r
				JOIN data_dataset_state d ON d.dataset_id = r.dataset_id
				JOIN data_definitions m ON m.dataset_id = d.dataset_id AND m.revision_id = d.active_revision
				JOIN data_invocations i ON i.dataset_id = d.dataset_id
				WHERE r.dataset_id = ? AND r.actor_id = ? AND r.action_id = ? AND r.request_key = ? AND r.request_digest = ?
				AND r.revision_id = ? AND r.generation = ?
				AND d.active_revision = ? AND d.generation = ? AND d.execution_fence = ? AND m.generation = ? AND m.definition_digest = ?
				AND i.id = ? AND i.revision_id = ? AND i.action_id = ? AND i.actor_id = ? AND i.generation = ?
				AND i.authority_generation = ? AND i.execution_fence = ? AND i.state = ? AND i.expires_at > ? AND i.calls_remaining > 0`)
				.bind(
					context.access.datasetId,
					context.access.actorId,
					context.access.actionId,
					parsed.data.idempotencyKey,
					requestDigest,
					context.access.revisionId,
					context.access.generation,
					fence.revisionId,
					fence.generation,
					fence.executionFence,
					fence.generation,
					await digest(context.definition),
					fence.invocationId,
					fence.revisionId,
					fence.actionId,
					fence.actorId,
					fence.generation,
					fence.authorityGeneration,
					fence.executionFence,
					'active',
					fence.nowSeconds,
				).first<Record<string, unknown>>()
			if (row === null) return false
			const { found } = row
			if (found !== 1) return fail('unavailable')
			return true
		} catch (error) {
			if (error instanceof DataKernelError) throw error
			if (error instanceof DataModelError && (error.code === 'invalid-value' || error.code === 'invalid-definition')) return fail('invalid_input')
			return fail('unavailable')
		}
	}

	async execute(input: AuthorizedDataCall): Promise<DataResult> {
		try {
			const parsed = dataCommandSchema.safeParse(input.command)
			if (!parsed.success) return fail('invalid_input')
			if (new TextEncoder().encode(JSON.stringify(parsed.data)).byteLength > DATA_LIMITS.maxRequestBytes) return fail('too_large')
			if (parsed.data.type !== 'query' && (parsed.data.effects?.length ?? 0) > 0 && input.operationId === undefined) return fail('forbidden')
			const operationId = input.operationId ?? this.uuid()
			validateSqlId(operationId)
			const context = {
				definition: this.options.definition,
				operatorPolicy: this.options.operatorPolicy,
				access: structuredClone(input.access),
				fence: { ...input.fence, nowSeconds: this.clock() },
				operationId,
				uuid: this.uuid,
			}
			const plan = parsed.data.type === 'query'
				? await compileQueryPlan({ ...context, query: parsed.data.query, cursorKey: this.options.cursorKey })
				: await compileMutationPlan({ ...context, command: parsed.data, authorizedOutboxEffects: input.authorizedOutboxEffects })
			if (parsed.data.type === 'query' && (input.authorizedOutboxEffects?.length ?? 0) > 0) return fail('forbidden')
			let results: RawSqlResults
			try {
				results = await this.options.database.batch<Record<string, unknown>>(
					plan.statements.map(statement => this.options.database.prepare(statement.text).bind(...statement.values)),
				)
			} catch (error) {
				throw publicSqlFailure(error)
			}
			return plan.type === 'query'
				? { type: 'query', page: await parseQueryResults(plan, results, this.options.cursorKey) }
				: { type: 'mutation', receipt: parseMutationResults(plan, results) }
		} catch (error) {
			if (error instanceof DataKernelError) throw error
			if (error instanceof DataModelError && (error.code === 'invalid-value' || error.code === 'invalid-definition')) return fail('invalid_input')
			return fail('unavailable')
		}
	}
}
