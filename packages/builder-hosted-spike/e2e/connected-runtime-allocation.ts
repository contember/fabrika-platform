import { uuidv7 } from '@fabrika/auth-core'
import type { SqlDatabase } from '@fabrika/platform'
import { parseZeropsRuntimeAllocationTemplate, zeropsNamespaceTargetCodec } from '@fabrika/provider-zerops'
import type { DeliveryRegistrationIdentityDto, DeliverySourceBindingDto } from '../../control-contract/src/index'
import type { createHarness } from '../../control/src/__tests__/helpers/harness'
import { createRuntimeAllocationHttp } from '../../control/src/node/runtime-allocation-http'
import { createControlRuntimeAllocations } from '../../control/src/node/runtime-allocations'
import { type ControlRuntimePlacementOptions, createControlRuntimePlacement } from '../../control/src/node/runtime-placement'
import { createZeropsProxyHeadCustody, ZEROPS_RUNTIME_SELECTION_MIGRATIONS } from '../../control/src/node/zerops-runtime-selection'
import { encodeProxyManifestJson } from '../../proxy-contract/src/index'
import { createSourceRuntime } from '../../source-zerops/src/config'
import { HttpZeropsRuntimeAllocationInventoryClient } from '../../source-zerops/src/recorded-allocation-transport'
import type { BuilderBinding } from '../src/bindings'
import type { ConnectedZeropsCloud } from './connected-zerops-cloud'

export const connectedZeropsNamespace = {
	namespaceId: 'connected-preview',
	trustedProjectId: 't'.repeat(22),
	executionProjectId: 'e'.repeat(22),
	proxyServiceId: 'p'.repeat(22),
	iamServiceId: 'i'.repeat(22),
	proxyVersionId: 'v'.repeat(22),
	proxyBuildFromGit: 'https://github.com/example/acceptance-app.git',
}

export const connectedZeropsNamespaceTarget = {
	provider: 'zerops',
	version: zeropsNamespaceTargetCodec.version,
	payload: zeropsNamespaceTargetCodec.encode({
		projectId: connectedZeropsNamespace.trustedProjectId,
		proxyServiceId: connectedZeropsNamespace.proxyServiceId,
		proxyBuildFromGit: connectedZeropsNamespace.proxyBuildFromGit,
		ready: true,
	}),
}

export async function connectedRuntimeAllocations(options: {
	control: ReturnType<typeof createHarness>
	sourceDatabase: SqlDatabase
	binding: BuilderBinding
	source: DeliverySourceBindingDto
	registration: DeliveryRegistrationIdentityDto
	cloud: ConnectedZeropsCloud
	proxyBuildCommitSha: string
}) {
	const { binding, control } = options
	const fixed = connectedZeropsNamespace
	const sizing = {
		minContainers: 1,
		maxContainers: 1,
		verticalAutoscaling: { minCpu: 1, maxCpu: 2, minRam: 1, maxRam: 2, minDisk: 1, maxDisk: 2, cpuMode: 'SHARED' },
	}
	const template = parseZeropsRuntimeAllocationTemplate({
		bindingId: binding.id,
		appId: binding.application.appId,
		env: binding.application.environment,
		repository: { owner: binding.repository.owner, name: binding.repository.name },
		trustedProjectId: fixed.trustedProjectId,
		executionProjectId: fixed.executionProjectId,
		proxyServiceId: fixed.proxyServiceId,
		iamServiceId: fixed.iamServiceId,
		trustedProjectReference: 'trusted',
		executionProjectReference: 'execution',
		rolePrefix: 'booking',
		maxTrustedServices: 20,
		maxExecutionServices: 8,
		services: {
			trusted: { ...sizing, type: 'alpine/bun@1.3' },
			generated: { ...sizing, type: 'alpine/bun@1.3' },
			postgres: { ...sizing, type: 'postgresql:single@18' },
		},
	})
	for (const migration of ZEROPS_RUNTIME_SELECTION_MIGRATIONS) for (const statement of migration.statements) await control.d1.prepare(statement).run()
	const namespace = {
		namespaceId: fixed.namespaceId,
		projectId: fixed.trustedProjectId,
		proxyServiceId: fixed.proxyServiceId,
		proxyBuildFromGit: fixed.proxyBuildFromGit,
		proxyBuildCommitSha: options.proxyBuildCommitSha,
		approvedProxyVersionId: fixed.proxyVersionId,
		approvedManifestJson: encodeProxyManifestJson({ apps: [] }),
	}
	await createZeropsProxyHeadCustody(control.d1).enroll(namespace, new AbortController().signal)
	options.cloud.seedOperatorServices(fixed)
	const inventoryKey = 'connected-private-source-inventory-key-32-bytes'
	const sourceEnvironment = {
		FABRIKA_SOURCE_RPC_KEY: 'connected-private-inventory-root-rpc-key-32-bytes',
		FABRIKA_SOURCE_RUNTIME_ALLOCATION_INVENTORY_KEY: inventoryKey,
		FABRIKA_SOURCE_RUNTIME_ALLOCATION_BINDINGS: JSON.stringify([{
			bindingId: binding.id,
			appId: template.appId,
			env: template.env,
			repository: template.repository,
			trustedProjectId: fixed.trustedProjectId,
			executionProjectId: fixed.executionProjectId,
		}]),
	}
	const sourceRuntime = await createSourceRuntime({ mutationDatabase: options.sourceDatabase, env: sourceEnvironment })
	const sourceServer = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => sourceRuntime.service.fetch(request) })
	try {
		let hosted = JSON.stringify([{ bindingId: binding.id, source: options.source, registration: options.registration }])
		const allocations = await createControlRuntimeAllocations({
			sql: control.d1,
			repositories: control.repositories,
			sourceDatabase: options.sourceDatabase,
			api: options.cloud.api,
			inventory: new HttpZeropsRuntimeAllocationInventoryClient({ baseUrl: sourceServer.url.origin, readKey: inventoryKey }),
			hostedBindings: () => hosted,
			templates: () => JSON.stringify([template]),
			namespaces: () => [namespace],
			uploadFetch: options.cloud.transport,
			sleep: async () => {},
		})
		const key = 'connected-private-control-allocation-key-32-bytes'
		let placement: ReturnType<typeof createControlRuntimePlacement> | undefined
		const handler = createRuntimeAllocationHttp({
			allocations: async () => allocations,
			hostedBindings: () => hosted,
			callers: [{ key, bindingId: binding.id, appId: template.appId, env: template.env }],
			forbiddenKeys: [inventoryKey],
			preview: async () => {
				if (!placement) throw new Error('Actual Control runtime placement has not been composed')
				return placement.preview
			},
			versionAssignments: {
				read(input, signal) {
					if (!placement) throw new Error('Actual Control runtime placement has not been composed')
					return placement.versionAssignments.read(input, signal)
				},
			},
		})
		const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => handler.fetch(request) })
		return {
			allocations,
			namespace,
			sourceEnvironment,
			origin: server.url.origin,
			key,
			installRuntimePlacement(input: Omit<ControlRuntimePlacementOptions, 'api' | 'allocations'>) {
				if (placement || input.env.DB !== control.d1 || input.env.REPOSITORIES !== control.repositories) {
					throw new Error('Control runtime placement must share the registered allocation custody')
				}
				placement = createControlRuntimePlacement({ ...input, api: options.cloud.api, allocations: async () => allocations })
				return placement
			},
			hostedBindings: () => hosted,
			setHostedBindings(text: string) {
				hosted = text
			},
			async allocate(projectId: string, revisionId: string, revisionDigest: string, signal: AbortSignal) {
				const prior = await control.repositories.runtimeAllocations.forRevision(binding.id, projectId, revisionId)
				return allocations.allocate({
					bindingId: binding.id,
					projectId,
					revisionId,
					revisionDigest,
					operationId: prior?.admission.input.operationId ?? uuidv7(),
				}, signal)
			},
			async close() {
				await server.stop(true)
				await sourceServer.stop(true)
				await sourceRuntime.close()
			},
		}
	} catch (error) {
		await sourceServer.stop(true)
		await sourceRuntime.close()
		throw error
	}
}
