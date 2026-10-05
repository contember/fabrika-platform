import type { BlobStore, SqlDatabase } from '@fabrika/platform'
import { ExecutionContractError } from '@fabrika/provider-contract'
import { z } from 'zod'
import { WorkerArtifactCustody } from './artifact-custody'
import { workerBuildDigest, workerBuildKey, workerBuildReceiptSchema, workerBuildRequestSchema, type WorkerBuildResult } from './artifact-protocol'
import type { ContainerSdk, ControllerStorage } from './controller'
import { boundedBytes } from './protocol'
import { type CloudflareExecutionConfig, hash, parse, uuidSchema } from './schemas'

export const workerBuildDispatchSchema = z.object({ owner: uuidSchema, request: workerBuildRequestSchema }).strict()
export type WorkerBuildDispatch = z.infer<typeof workerBuildDispatchSchema>

export class WorkerArtifactController {
	constructor(
		private readonly database: SqlDatabase,
		private readonly configuration: CloudflareExecutionConfig,
		private readonly artifacts: BlobStore,
		private readonly storage: ControllerStorage,
		private readonly sdk: ContainerSdk,
	) {}

	async execute(raw: unknown): Promise<void> {
		const { owner, request } = parse(workerBuildDispatchSchema, raw)
		const custody = new WorkerArtifactCustody(this.database, this.configuration)
		const row = await custody.get(request.reference)
		if (!row || row.withdrawn || row.owner_token !== owner || row.request_digest !== await workerBuildDigest(request)) {
			throw new ExecutionContractError('ownership-mismatch')
		}
		if (row.result_json !== null) return
		if (await this.storage.get<unknown>('worker-build-owner') !== undefined) throw new ExecutionContractError('cleanup-unconfirmed')
		await custody.authorizeCheck(request)
		await this.storage.put('worker-build-owner', { owner, reference: request.reference })
		await this.sdk.startAndWaitForPorts({
			ports: [8080],
			startOptions: { envVars: {}, enableInternet: false },
			cancellationOptions: { instanceGetTimeoutMS: 30_000, portReadyTimeoutMS: 30_000, abort: AbortSignal.timeout(30_000) },
		})
		if ((await this.sdk.getState()).status !== 'healthy') throw new ExecutionContractError('transport')
		const response = await this.sdk.containerFetch(
			new Request('http://broker/worker-build', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(request),
			}),
			8080,
		)
		if (response.status !== 200) throw new ExecutionContractError('transport')
		const receipt = parse(
			workerBuildReceiptSchema,
			JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await boundedBytes(response.body, 20_000_000))),
		)
		if (
			receipt.reference !== request.reference || receipt.requestDigest !== row.request_digest
			|| receipt.brokerSourceDigest !== this.configuration.brokerSourceDigest
			|| receipt.catalogDigest !== this.configuration.catalogDigest
		) throw new ExecutionContractError('ownership-mismatch')
		const modules: WorkerBuildResult['modules'] = []
		for (const module of receipt.modules) {
			if (await hash(module.source) !== module.digest) throw new ExecutionContractError('ownership-mismatch')
			const key = workerBuildKey(this.configuration.installationId, request.reference, module.role)
			await this.artifacts.put(key, module.source)
			modules.push({ role: module.role, digest: module.digest, key })
		}
		await this.sdk.destroy()
		const { modules: _modules, ...identity } = receipt
		await custody.persist(request.reference, owner, { ...identity, modules }, this.artifacts)
		await this.storage.put('worker-build-completed', true)
	}
}
