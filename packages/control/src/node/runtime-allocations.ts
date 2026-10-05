import { uuidv7 } from '@fabrika/auth-core'
import { deploy } from '@fabrika/engine'
import type { SqlDatabase } from '@fabrika/platform'
import type { ProviderRunEvents } from '@fabrika/provider-contract'
import {
	createZeropsApi,
	parseZeropsRuntimeAllocationReceipt,
	parseZeropsRuntimeAllocationRequest,
	parseZeropsRuntimeAllocationTemplate,
	parseZeropsRuntimeAllocationTemplates,
	parseZeropsRuntimeExecutionInventory,
	selectZeropsRuntimeAllocation,
	zeropsNamespaceTargetCodec,
	zeropsRuntimeAllocationSha256,
	zeropsRuntimeAllocationTemplateSha256,
} from '@fabrika/provider-zerops'
import type { ZeropsRuntimeAllocationSelection, ZeropsRuntimeAllocationSelectorInput } from '@fabrika/provider-zerops'
import type { HttpZeropsRuntimeAllocationInventoryClient } from '@fabrika/source-zerops/recorded-allocation-transport'
import { createZeropsSourceAllocationPort } from '@fabrika/source-zerops/runtime-allocation'
import { z } from 'zod'
import { fail } from '../api/domain'
import type { ControlRepositories } from '../db'
import { captureDeliveryRegistryFence } from '../db/delivery-admission'
import type { StoredRuntimeAllocation } from '../db/runtime-allocations'
import { deliveryRegistrationIdentity } from '../delivery-registration'
import { parseHostedDeliveryBindingsConfig } from '../hosted-delivery-binding'
import { parseGitHubRepo } from '../repo-source'
import { parseProviderEnvelope } from '../run-lifecycle'
import {
	runtimeAllocationLookupSchema,
	runtimeAllocationRequestSchema,
	runtimeProxyArtifactBindingLookupSchema,
	runtimeProxyArtifactBindingSchema,
} from '../runtime-preview-contract'
import type { RuntimeAllocationLookup, RuntimeAllocationRequest, RuntimeProxyArtifactBindingLookup } from '../runtime-preview-contract'
import type { ZeropsRuntimeSelectionNamespace } from './zerops-runtime-selection'
import { createZeropsProxyHeadCustody } from './zerops-runtime-selection'

const selectionSchema = z.object({
	template: z.unknown().transform(parseZeropsRuntimeAllocationTemplate),
	templateSha256: z.string().regex(/^[a-f0-9]{64}$/),
	inventory: z.unknown().transform(parseZeropsRuntimeExecutionInventory),
	request: z.unknown().transform(parseZeropsRuntimeAllocationRequest),
}).strict()

function selection(stored: StoredRuntimeAllocation): ZeropsRuntimeAllocationSelection {
	try {
		const parsed = selectionSchema.parse(JSON.parse(stored.admission.selectionJson)), { input, hosted, proxyArtifactBinding } = stored.admission
		const expected = selectZeropsRuntimeAllocation(parsed.template, {
			allocationId: input.operationId,
			appId: hosted.registration.appId,
			env: hosted.registration.env,
			revisionId: input.revisionId,
		}, parsed.inventory)
		if (
			JSON.stringify(expected) !== stored.admission.selectionJson || parsed.template.bindingId !== input.bindingId
			|| parsed.templateSha256 !== zeropsRuntimeAllocationTemplateSha256(parsed.template)
			|| proxyArtifactBinding.projectId !== parsed.request.trustedProjectId || proxyArtifactBinding.proxyServiceId !== parsed.request.proxyServiceId
		) {
			fail(409, 'stored allocation selection changed')
		}
		return parsed
	} catch {
		fail(409, 'stored allocation selection changed')
	}
}

export async function createControlRuntimeAllocations(options: {
	readonly sql: SqlDatabase
	readonly repositories: ControlRepositories
	readonly sourceDatabase: SqlDatabase
	readonly api: ReturnType<typeof createZeropsApi>
	readonly inventory: HttpZeropsRuntimeAllocationInventoryClient
	readonly hostedBindings: () => string | undefined
	readonly templates: () => string | undefined
	readonly namespaces: () => readonly ZeropsRuntimeSelectionNamespace[]
	readonly uploadFetch?: Parameters<typeof createZeropsSourceAllocationPort>[0]['uploadFetch']
	readonly sleep?: Parameters<typeof createZeropsSourceAllocationPort>[0]['sleep']
}) {
	const repository = options.repositories.runtimeAllocations
	function configuration(bindingId: string) {
		const hosted = parseHostedDeliveryBindingsConfig(options.hostedBindings()).find(binding => binding.bindingId === bindingId)
		const templates = parseZeropsRuntimeAllocationTemplates(JSON.parse(options.templates() ?? 'null'))
		const template = templates.find(template => template.bindingId === bindingId)
		if (
			hosted === undefined || template === undefined || hosted.registration.provider !== 'zerops'
			|| hosted.registration.appId !== template.appId || hosted.registration.env !== template.env
			|| hosted.source.owner !== template.repository.owner || hosted.source.repository !== template.repository.name
		) fail(403, 'runtime allocation binding unavailable')
		return { hosted, template }
	}
	async function authority(bindingId: string, signal: AbortSignal) {
		signal.throwIfAborted()
		const configured = configuration(bindingId), { hosted } = configured
		if (hosted.source.provider !== 'zerops') fail(403, 'runtime allocation source unavailable')
		const marker = await options.repositories.delivery.getHostedBinding(hosted.registration.appId, hosted.registration.env)
		const live = await deliveryRegistrationIdentity(options.repositories, hosted.registration.appId, hosted.registration.env)
		const app = await options.repositories.registry.getApp(hosted.registration.appId)
		const repo = app === null ? null : parseGitHubRepo(app.repo_url)
		if (
			JSON.stringify(marker) !== JSON.stringify(hosted) || JSON.stringify(live) !== JSON.stringify(hosted.registration)
			|| app === null || repo === null || repo.owner !== hosted.source.owner || repo.repo !== hosted.source.repository
			|| app.github_connection_id !== hosted.source.connectionId || app.github_installation_id !== hosted.source.installationId
			|| hosted.source.baseRef !== `refs/heads/${app.default_branch}`
		) fail(403, 'runtime allocation registration changed')
		signal.throwIfAborted()
		return configured
	}
	async function proxyBinding(bindingId: string, signal: AbortSignal) {
		const { hosted, template } = await authority(bindingId, signal)
		const environment = await options.repositories.registry.getAppEnv(hosted.registration.appId, hosted.registration.env)
		const namespaceId = environment?.namespace_id
		if (namespaceId === undefined || namespaceId === null) fail(409, 'runtime namespace unavailable')
		const row = await options.repositories.registry.getDeploymentNamespace(namespaceId)
		const fixed = options.namespaces().filter(namespace => namespace.namespaceId === namespaceId)
		const registered = fixed[0]
		if (
			fixed.length !== 1 || registered === undefined || row === null || row.state !== 'ready' || row.provider !== 'zerops'
			|| row.env !== hosted.registration.env || (row.exclusive_app_id !== null && row.exclusive_app_id !== hosted.registration.appId)
			|| registered.projectId !== template.trustedProjectId || registered.proxyServiceId !== template.proxyServiceId
		) fail(409, 'runtime namespace binding changed')
		const envelope = parseProviderEnvelope(row.provider_target_json, 'runtime namespace target')
		if (envelope.provider !== 'zerops' || envelope.version !== zeropsNamespaceTargetCodec.version) fail(409, 'runtime namespace target changed')
		const target = zeropsNamespaceTargetCodec.decode(envelope.payload)
		if (
			target.ready !== true || target.projectId !== registered.projectId || target.proxyServiceId !== registered.proxyServiceId
			|| target.proxyBuildFromGit !== registered.proxyBuildFromGit
		) fail(409, 'runtime namespace target changed')
		await createZeropsProxyHeadCustody(options.sql).resolveApprovedNamespace(registered, signal)
		const proxy = await options.api.getService({ serviceId: template.proxyServiceId, signal })
		if (proxy.id !== template.proxyServiceId || proxy.projectId !== template.trustedProjectId || proxy.status !== 'ACTIVE') {
			fail(409, 'native runtime proxy changed')
		}
		return runtimeProxyArtifactBindingSchema.parse({ namespaceId, projectId: proxy.projectId, proxyServiceId: proxy.id, proxyHostname: proxy.name })
	}
	async function verify(stored: StoredRuntimeAllocation, signal: AbortSignal) {
		const reserved = selection(stored), configured = await authority(stored.admission.input.bindingId, signal)
		const previous = reserved.template, live = configured.template
		if (
			JSON.stringify(configured.hosted) !== JSON.stringify(stored.admission.hosted)
			|| previous.trustedProjectId !== live.trustedProjectId || previous.executionProjectId !== live.executionProjectId
			|| previous.proxyServiceId !== live.proxyServiceId || previous.iamServiceId !== live.iamServiceId
			|| previous.trustedProjectReference !== live.trustedProjectReference || previous.executionProjectReference !== live.executionProjectReference
			|| previous.rolePrefix !== live.rolePrefix || JSON.stringify(previous.repository) !== JSON.stringify(live.repository)
			|| JSON.stringify(await proxyBinding(previous.bindingId, signal)) !== JSON.stringify(stored.admission.proxyArtifactBinding)
		) fail(409, 'runtime allocation authority changed')
		return reserved
	}
	async function resolveAllocation(input: ZeropsRuntimeAllocationSelectorInput) {
		const stored = await repository.get(input.allocationId)
		if (stored === null) fail(404, 'runtime allocation not found')
		const reserved = await verify(stored, AbortSignal.timeout(30_000))
		if (input.appId !== reserved.request.appId || input.env !== reserved.request.env || input.revisionId !== stored.admission.input.revisionId) {
			fail(404, 'runtime allocation not found')
		}
		return reserved.request
	}
	const native = await createZeropsSourceAllocationPort({
		database: options.sourceDatabase,
		api: options.api,
		resolveAllocation,
		...(options.uploadFetch === undefined ? {} : { uploadFetch: options.uploadFetch }),
		...(options.sleep === undefined ? {} : { sleep: options.sleep }),
	})
	async function lookup(raw: RuntimeAllocationLookup, signal: AbortSignal) {
		const input = runtimeAllocationLookupSchema.parse(raw)
		await authority(input.bindingId, signal)
		const stored = 'operationId' in input
			? await repository.get(input.operationId)
			: await repository.forRevision(input.bindingId, input.projectId, input.revisionId)
		if (stored === null) fail(404, 'runtime allocation not found')
		const original = stored.admission.input
		if (
			original.bindingId !== input.bindingId || original.revisionId !== input.revisionId || original.revisionDigest !== input.revisionDigest
			|| ('projectId' in input && original.projectId !== input.projectId)
		) fail(404, 'runtime allocation not found')
		const reserved = await verify(stored, signal)
		return { stored, reserved }
	}
	async function observed(stored: StoredRuntimeAllocation, signal: AbortSignal) {
		const reserved = await verify(stored, signal), request = reserved.request
		const result = await native.inspect({
			allocationId: request.allocationId,
			appId: request.appId,
			env: request.env,
			revisionId: stored.admission.input.revisionId,
			signal,
		})
		if (result.state === 'completed') {
			const receipt = parseZeropsRuntimeAllocationReceipt(result.receipt)
			if (JSON.stringify(receipt.request) !== JSON.stringify(request) || stored.state === 'reserved') {
				fail(409, 'runtime allocation effect custody changed')
			}
			await verify(stored, signal)
			return { state: 'completed', receipt } satisfies typeof result
		}
		if (stored.state === 'completed') fail(409, 'completed runtime allocation receipt missing')
		return result
	}
	return {
		async allocate(raw: RuntimeAllocationRequest, signal: AbortSignal) {
			const input = runtimeAllocationRequestSchema.parse(raw)
			const configured = await authority(input.bindingId, signal)
			let stored = await repository.get(input.operationId)
			if (stored !== null && JSON.stringify(stored.admission.input) !== JSON.stringify(input)) fail(409, 'runtime allocation request changed')
			if (stored === null) {
				const sameRevision = await repository.forRevision(input.bindingId, input.projectId, input.revisionId)
				if (sameRevision !== null) fail(409, 'runtime allocation revision already reserved')
				const fence = await captureDeliveryRegistryFence(options.sql, configured.hosted.registration.appId, configured.hosted.registration.env)
				const inventory = await options.inventory.readExecutionInventory({ bindingId: input.bindingId }, signal)
				const selected = selectZeropsRuntimeAllocation(configured.template, {
					allocationId: input.operationId,
					appId: configured.template.appId,
					env: configured.template.env,
					revisionId: input.revisionId,
				}, inventory)
				const proxyArtifactBinding = await proxyBinding(input.bindingId, signal)
				if (JSON.stringify(configuration(input.bindingId)) !== JSON.stringify(configured)) fail(409, 'runtime allocation configuration changed')
				stored = await repository.reserve({ input, hosted: configured.hosted, selectionJson: JSON.stringify(selected), proxyArtifactBinding }, fence)
			}
			const reserved = await verify(stored, signal), previous = await observed(stored, signal)
			if (previous.state === 'completed') {
				await repository.complete(stored)
				return previous.receipt
			}
			if (previous.state !== 'not-found' || stored.state !== 'reserved') fail(503, 'runtime allocation requires reconciliation')
			if (!await repository.claim(stored, uuidv7())) fail(503, 'runtime allocation already claimed')
			const events: ProviderRunEvents = { log: () => {}, externalId: async () => {}, checkpoint: async () => {} }
			const request = reserved.request
			const session = await native.open({
				allocationId: input.operationId,
				appId: request.appId,
				env: request.env,
				revisionId: input.revisionId,
				signal,
				events,
			})
			const envelope = { provider: 'zerops-runtime-allocation', version: 1, payload: { allocationId: input.operationId } }
			const result = await deploy({ id: 'zerops-runtime-allocation', open: async () => session }, {
				appId: request.appId,
				env: request.env,
				cwd: '.',
				secrets: {},
				vars: {},
				managedEnvironment: {},
				dryRun: false,
				signal,
				events,
				target: envelope,
				artifact: envelope,
			})
			if (result.status !== 'succeeded') fail(503, 'runtime allocation requires reconciliation')
			const completed = await repository.get(input.operationId)
			if (completed === null) fail(409, 'runtime allocation admission missing')
			const observation = await observed(completed, signal)
			if (observation.state !== 'completed') fail(503, 'runtime allocation requires reconciliation')
			await repository.complete(completed)
			return observation.receipt
		},
		async inspect(input: RuntimeAllocationRequest, signal: AbortSignal) {
			const parsed = runtimeAllocationRequestSchema.parse(input)
			await authority(parsed.bindingId, signal)
			const stored = await repository.get(parsed.operationId)
			if (stored === null) return { state: 'not-found' } satisfies Awaited<ReturnType<typeof observed>>
			if (JSON.stringify(stored.admission.input) !== JSON.stringify(parsed)) fail(404, 'runtime allocation not found')
			return observed(stored, signal)
		},
		async read(input: RuntimeAllocationLookup, signal: AbortSignal) {
			const { stored } = await lookup(input, signal), result = await observed(stored, signal)
			if (result.state !== 'completed') fail(503, 'runtime allocation requires reconciliation')
			return result.receipt
		},
		async resolveProxyArtifactBinding(raw: RuntimeProxyArtifactBindingLookup, signal: AbortSignal) {
			const input = runtimeProxyArtifactBindingLookupSchema.parse(raw)
			const { stored } = await lookup({
					bindingId: input.bindingId,
					operationId: input.operationId,
					revisionId: input.revisionId,
					revisionDigest: input.revisionDigest,
				}, signal),
				result = await observed(stored, signal)
			if (result.state !== 'completed') fail(503, 'runtime allocation requires reconciliation')
			if (
				result.receipt.request.appId !== input.appId || result.receipt.request.env !== input.env
				|| zeropsRuntimeAllocationSha256(result.receipt) !== input.allocationSha256
				|| JSON.stringify(stored.admission.proxyArtifactBinding) !== JSON.stringify(input.proxyArtifactBinding)
			) fail(404, 'runtime proxy artifact binding not found')
			return stored.admission.proxyArtifactBinding
		},
	}
}
