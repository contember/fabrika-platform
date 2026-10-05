import type { BlobStore, SqlDatabase } from '@fabrika/platform'
import { ExecutionContractError, type ExecutionObservation } from '@fabrika/provider-contract'
import { z } from 'zod'
import { CloudflareCustody } from './custody'
import { approvedConfiguration, artifactKey } from './index'
import { boundedBytes, executeRequestSchema, readReceipt, receiptSchema, terminateRequestSchema } from './protocol'
import { type CloudflareExecutionConfig, hash, inputDigest, parse, PROVIDER_ID, recipeMatches, uuidSchema } from './schemas'

export interface ContainerSdk {
	startAndWaitForPorts(options: {
		ports: number[]
		startOptions: { envVars: Record<string, string>; enableInternet: false }
		cancellationOptions: { instanceGetTimeoutMS: number; portReadyTimeoutMS: number; abort: AbortSignal }
	}): Promise<void>
	getState(): Promise<{ status: string }>
	containerFetch(request: Request, port: number): Promise<Response>
	destroy(): Promise<void>
}

export interface ControllerStorage {
	get<T>(key: string): Promise<T | undefined>
	put(key: string, value: unknown): Promise<void>
}

const ownerSchema = z.object({ owner: uuidSchema, reference: uuidSchema, phase: z.enum(['executing', 'completed', 'terminating', 'terminated']) })
	.strict()

export class ExecutionController {
	constructor(
		private readonly database: SqlDatabase,
		private readonly configuration: CloudflareExecutionConfig,
		private readonly artifacts: BlobStore,
		private readonly storage: ControllerStorage,
		private readonly sdk: ContainerSdk,
	) {}

	async execute(value: unknown): Promise<void> {
		const request = parse(executeRequestSchema, value)
		const { owner, job } = request
		const { config, approvedRecipeJson, configurationDigest } = await approvedConfiguration(this.configuration)
		const custody = new CloudflareCustody(this.database, config.installationId, configurationDigest)
		const row = await custody.get(job.reference)
		if (
			JSON.stringify(custody.attempt(row)) !== JSON.stringify(job.attempt)
			|| !recipeMatches(job.input.recipe, config.recipe) || job.input.recipeDigest !== config.recipeDigest
			|| await inputDigest(job.input, approvedRecipeJson) !== job.inputDigest || row.input_digest !== job.inputDigest
		) throw new ExecutionContractError('ownership-mismatch')
		const recorded = await this.storage.get<unknown>('execution-owner')
		if (recorded !== undefined) {
			const previous = parse(ownerSchema, recorded)
			if (previous.owner !== owner || previous.reference !== job.reference) throw new ExecutionContractError('ownership-mismatch')
			if (previous.phase === 'completed') return
			throw new ExecutionContractError('cleanup-unconfirmed')
		}
		if (!await custody.isSendable(job.reference, owner)) throw new ExecutionContractError('denied')
		await this.database.prepare('INSERT INTO execution_cloudflare_check_inputs (reference, input_json) VALUES (?, ?) ON CONFLICT DO NOTHING')
			.bind(job.reference, JSON.stringify(job.input)).run()
		const source = await this.database.prepare('SELECT input_json FROM execution_cloudflare_check_inputs WHERE reference = ?')
			.bind(job.reference).first<{ input_json: string }>()
		if (source?.input_json !== JSON.stringify(job.input)) throw new ExecutionContractError('ownership-mismatch')
		await this.storage.put('execution-owner', { owner, reference: job.reference, phase: 'executing' })
		// This durable owner is never replaced after a crash, even when a later fence is higher.
		if (!await custody.isSendable(job.reference, owner)) {
			await custody.complete(job.reference, owner, {
				state: 'failed',
				health: 'unhealthy',
				artifact: null,
				failure: { category: 'denied', resolution: 'none' },
			}, 'not-sent')
			return
		}
		await this.sdk.startAndWaitForPorts({
			ports: [8080],
			startOptions: { envVars: {}, enableInternet: false },
			cancellationOptions: { instanceGetTimeoutMS: 30_000, portReadyTimeoutMS: 30_000, abort: AbortSignal.timeout(30_000) },
		})
		if ((await this.sdk.getState()).status !== 'healthy') throw new ExecutionContractError('transport')
		if (!await custody.isSendable(job.reference, owner)) {
			if (
				!await custody.complete(job.reference, owner, {
					state: 'failed',
					health: 'unhealthy',
					artifact: null,
					failure: { category: 'denied', resolution: 'none' },
				}, 'completed')
			) throw new ExecutionContractError('cleanup-unconfirmed')
			await this.storage.put('execution-owner', { owner, reference: job.reference, phase: 'completed' })
			const cleanup = await custody.tombstoneAndAdmitCleanup(job.reference)
			if (cleanup !== null) await this.terminate({ reference: job.reference, owner: cleanup })
			return
		}
		const body = JSON.stringify(job)
		let receipt: z.infer<typeof receiptSchema>
		try {
			receipt = await readReceipt(
				await this.sdk.containerFetch(
					new Request('http://broker/job', {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body,
					}),
					8080,
				),
			)
			if (
				receipt.reference !== job.reference || receipt.operationId !== job.attempt.operationId || receipt.attemptId !== job.attempt.attemptId
				|| receipt.inputDigest !== job.inputDigest || receipt.requestDigest !== await hash(body)
				|| receipt.baseImage !== config.recipe.image || receipt.brokerSourceDigest !== config.brokerSourceDigest
				|| receipt.bunVersion !== config.bunVersion
			) throw new ExecutionContractError('ownership-mismatch')
		} catch {
			// Only this recorded executor may substitute positive whole-instance destruction for a missing workload receipt.
			await this.sdk.destroy()
			if (
				!await custody.complete(job.reference, owner, {
					state: 'failed',
					health: 'unhealthy',
					artifact: null,
					failure: { category: 'provider-refused', resolution: 'none' },
				}, 'completed')
			) throw new ExecutionContractError('cleanup-unconfirmed')
			await this.storage.put('execution-owner', { owner, reference: job.reference, phase: 'completed' })
			if ((await custody.get(job.reference)).tombstone === 1) {
				const cleanup = await custody.tombstoneAndAdmitCleanup(job.reference)
				if (cleanup !== null) await this.terminate({ reference: job.reference, owner: cleanup })
			}
			return
		}
		let observation: ExecutionObservation = {
			state: 'failed',
			health: 'unhealthy',
			artifact: null,
			failure: { category: 'command-failed', resolution: 'none' },
		}
		if (receipt.outcome === 'aborted') {
			if (receipt.artifact !== null) throw new ExecutionContractError('invalid-input')
			observation = { state: 'failed', health: 'unhealthy', artifact: null, failure: { category: 'provider-refused', resolution: 'none' } }
		} else if (receipt.exitCode === 0) {
			if (!receipt.artifact) throw new ExecutionContractError('invalid-input')
			const response = await this.sdk.containerFetch(new Request('http://broker/artifact'), 8080)
			if (response.status !== 200) throw new ExecutionContractError('transport')
			const bytes = await boundedBytes(response.body, 1_000_000)
			const digest = await hash(bytes)
			if (bytes.byteLength !== receipt.artifact.bytes || digest !== receipt.artifact.digest) throw new ExecutionContractError('invalid-input')
			await this.artifacts.put(artifactKey(config.installationId, job.reference), new Uint8Array(bytes).buffer)
			observation = {
				state: 'succeeded',
				health: 'healthy',
				failure: null,
				artifact: {
					digest,
					bytes: bytes.byteLength,
					revisionDigest: job.attempt.revisionDigest,
					recipeDigest: config.recipeDigest,
					executionProvider: PROVIDER_ID,
					format: 'bun-server-js-v1',
				},
			}
		} else if (receipt.artifact !== null) {
			throw new ExecutionContractError('invalid-input')
		}
		if (!await custody.complete(job.reference, owner, observation, 'completed')) throw new ExecutionContractError('cleanup-unconfirmed')
		await this.storage.put('execution-owner', { owner, reference: job.reference, phase: 'completed' })
		if ((await custody.get(job.reference)).tombstone === 1) {
			const cleanup = await custody.tombstoneAndAdmitCleanup(job.reference)
			if (cleanup !== null) await this.terminate({ reference: job.reference, owner: cleanup })
		}
	}

	async terminate(value: unknown): Promise<{ terminated: true }> {
		const request = parse(terminateRequestSchema, value)
		const { config, configurationDigest } = await approvedConfiguration(this.configuration)
		const custody = new CloudflareCustody(this.database, config.installationId, configurationDigest)
		const row = await custody.get(request.reference)
		const active = await custody.active(request.reference)
		if (row.tombstone !== 1 || active?.owner_token !== request.owner || active.kind !== 'cleanup') throw new ExecutionContractError('denied')
		const recorded = await this.storage.get<unknown>('cleanup-owner')
		if (recorded !== undefined) {
			const previous = parse(ownerSchema, recorded)
			if (previous.owner !== request.owner || previous.reference !== request.reference) throw new ExecutionContractError('ownership-mismatch')
			if (previous.phase === 'terminated') return { terminated: true }
			throw new ExecutionContractError('cleanup-unconfirmed')
		}
		await this.storage.put('cleanup-owner', { ...request, phase: 'terminating' })
		await this.sdk.destroy()
		if (!await custody.terminate(request.reference, request.owner)) throw new ExecutionContractError('cleanup-unconfirmed')
		await this.storage.put('cleanup-owner', { ...request, phase: 'terminated' })
		return { terminated: true }
	}

	async expire(): Promise<void> {
		const recorded = await this.storage.get<unknown>('execution-owner')
		if (recorded === undefined) return
		const execution = parse(ownerSchema, recorded)
		if (execution.phase !== 'completed') return
		const { config, configurationDigest } = await approvedConfiguration(this.configuration)
		const custody = new CloudflareCustody(this.database, config.installationId, configurationDigest)
		const row = await custody.get(execution.reference)
		if (row.result_json === null || row.terminated === 1 || await custody.active(execution.reference) !== null) return
		const owner = await custody.tombstoneAndAdmitCleanup(execution.reference)
		if (owner !== null) await this.terminate({ reference: execution.reference, owner })
	}
}
