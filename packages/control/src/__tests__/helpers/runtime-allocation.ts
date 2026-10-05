import { uuidv7 } from '@fabrika/auth-core'
import type { SqlDatabase } from '@fabrika/platform'
import { selectZeropsRuntimeAllocation, zeropsNamespaceTargetCodec } from '@fabrika/provider-zerops'
import type { ZeropsRuntimeAllocationTemplate } from '@fabrika/provider-zerops'
import { createZeropsRecordedExecutionInventory } from '@fabrika/source-zerops/recorded-allocation'
import { attachZeropsRecordedAllocations, HttpZeropsRuntimeAllocationInventoryClient } from '@fabrika/source-zerops/recorded-allocation-transport'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BuilderBinding } from '../../../../builder-hosted-spike/src/bindings'
import { createPostgres as createSourcePostgres } from '../../../../platform-node/src/__tests__/helpers/postgres'
import { SourceTestDatabase } from '../../../../source-zerops/src/__tests__/mutation-database'
import { createRuntimeAllocationNativeFixture } from '../../../../source-zerops/src/__tests__/runtime-allocation-native-fixture'
import { applySourceMigrations } from '../../../../source-zerops/src/migrate'
import { type ControlRepositories, createControlRepositories } from '../../db'
import { deliveryRegistrationIdentity } from '../../delivery-registration'
import { enrollTrustedHostedDeliveryBinding } from '../../hosted-delivery-binding'
import type { HostedDeliveryBinding } from '../../hosted-delivery-binding'
import { createControlRuntimeAllocations } from '../../node/runtime-allocations'
import { createZeropsRuntimeRegistry } from '../../node/zerops-runtime-registry'
import { ZEROPS_RUNTIME_SELECTION_MIGRATIONS } from '../../node/zerops-runtime-selection'
import type { ZeropsRuntimeSelectionNamespace } from '../../node/zerops-runtime-selection'
import { runtimeAllocationRequestSchema } from '../../runtime-preview-contract'
import type { RuntimeAllocationRequest, RuntimeProxyArtifactBinding } from '../../runtime-preview-contract'
import { createPostgres } from './postgres'
import { initializeRuntimeAllocationSourceConnection } from './runtime-allocation-source-connection'

export interface ControlRuntimeAllocationFixture {
	readonly allocations: Awaited<ReturnType<typeof createControlRuntimeAllocations>>
	readonly receipt: Awaited<ReturnType<ControlRuntimeAllocationFixture['allocations']['allocate']>>
	readonly input: RuntimeAllocationRequest
	readonly proxyArtifactBinding: RuntimeProxyArtifactBinding
	readonly template: ZeropsRuntimeAllocationTemplate
	readonly hosted: HostedDeliveryBinding
	readonly repositories: ControlRepositories
	readonly namespaces: readonly ZeropsRuntimeSelectionNamespace[]
	readonly controlDatabase: SqlDatabase
	readonly sourceDatabase: SqlDatabase
	readonly native: ReturnType<typeof createRuntimeAllocationNativeFixture>
	setTemplates(text: string): void
	setHostedBindings(text: string): void
	close(): Promise<void>
}

export async function initializeControlRuntimeAllocationFixture(options: {
	readonly binding: BuilderBinding
	readonly revision: { readonly id: string; readonly projectId: string; readonly digest: string }
	readonly backend?: 'sqlite' | 'postgres'
	readonly proxyArtifactBinding?: RuntimeProxyArtifactBinding
	readonly operationId?: string
}): Promise<ControlRuntimeAllocationFixture> {
	const backend = options.backend ?? 'sqlite'
	const control = backend === 'postgres' ? await createPostgres('compiler_allocation') : (() => {
		const db = new SourceTestDatabase()
		const directory = join(import.meta.dir, '../../../migrations')
		for (const filename of readdirSync(directory).filter(name => name.endsWith('.sql')).sort()) {
			db.sqlite.exec(readFileSync(join(directory, filename), 'utf8'))
		}
		return { db, close: async () => db.sqlite.close() }
	})()
	const source = backend === 'postgres' ? await createSourcePostgres('compiler_source_allocation') : (() => {
		const db = new SourceTestDatabase()
		return { db, close: async () => db.sqlite.close() }
	})()
	let inventoryServer: ReturnType<typeof Bun.serve> | undefined
	let native: ReturnType<typeof createRuntimeAllocationNativeFixture> | undefined
	try {
		if (backend === 'sqlite') {
			for (const migration of ZEROPS_RUNTIME_SELECTION_MIGRATIONS) {
				for (const statement of migration.statements) await control.db.prepare(statement).run()
			}
		}
		await applySourceMigrations(source.db)
		const { binding, revision } = options
		const proxyArtifactBinding = options.proxyArtifactBinding ?? {
			namespaceId: `${binding.application.appId}-${binding.application.environment}`,
			projectId: 'trustedproject'.padEnd(22, '0'),
			proxyServiceId: 'proxyservice'.padEnd(22, '0'),
			proxyHostname: 'proxy',
		}
		const sizing = {
			minCpu: 1,
			maxCpu: 1,
			minRam: 0.25,
			maxRam: 0.5,
			minDisk: 1,
			maxDisk: 5,
			cpuMode: 'SHARED',
		} satisfies ZeropsRuntimeAllocationTemplate['services']['trusted']['verticalAutoscaling']
		const template: ZeropsRuntimeAllocationTemplate = {
			bindingId: binding.id,
			appId: binding.application.appId,
			env: binding.application.environment,
			repository: { owner: binding.repository.owner, name: binding.repository.name },
			trustedProjectId: proxyArtifactBinding.projectId,
			executionProjectId: 'executionproject'.padEnd(22, '0'),
			proxyServiceId: proxyArtifactBinding.proxyServiceId,
			iamServiceId: 'iamservice'.padEnd(22, '0'),
			trustedProjectReference: 'registered-trusted-project',
			executionProjectReference: 'registered-execution-project',
			rolePrefix: 'revision',
			maxTrustedServices: 12,
			maxExecutionServices: 8,
			services: {
				trusted: { type: 'alpine/bun@1.3', minContainers: 1, maxContainers: 1, verticalAutoscaling: sizing },
				generated: { type: 'alpine/bun@1.3', minContainers: 1, maxContainers: 1, verticalAutoscaling: sizing },
				postgres: { type: 'postgresql:single@18', minContainers: 1, maxContainers: 1, verticalAutoscaling: sizing },
			},
		}
		const input = runtimeAllocationRequestSchema.parse({
			bindingId: binding.id,
			projectId: revision.projectId,
			revisionId: revision.id,
			revisionDigest: revision.digest,
			operationId: options.operationId ?? uuidv7(),
		})
		const selected = selectZeropsRuntimeAllocation(template, {
			allocationId: input.operationId,
			appId: template.appId,
			env: template.env,
			revisionId: revision.id,
		}, { bindingId: binding.id, executionProjectId: template.executionProjectId, services: [] })
		native = createRuntimeAllocationNativeFixture({ request: selected.request, sourceDatabase: source.db, signalPolicy: 'independent' })
		const proxy = native.services.get(template.proxyServiceId)
		if (proxy === undefined || proxy.name !== proxyArtifactBinding.proxyHostname) {
			throw new Error('fixture native proxy hostname does not match operator binding')
		}
		const namespaces = [{
			namespaceId: proxyArtifactBinding.namespaceId,
			projectId: template.trustedProjectId,
			proxyServiceId: template.proxyServiceId,
			proxyBuildFromGit: 'https://github.com/example/platform',
			proxyBuildCommitSha: 'a'.repeat(40),
			approvedManifestJson: '{"apps":[]}',
			approvedProxyVersionId: 'original-proxy-version',
		}]
		const repositories = createControlRepositories(control.db)
		await initializeRuntimeAllocationSourceConnection(control.db, repositories.githubConnections, binding.repository)
		const target = {
			provider: 'zerops',
			version: zeropsNamespaceTargetCodec.version,
			payload: zeropsNamespaceTargetCodec.encode({
				projectId: template.trustedProjectId,
				proxyServiceId: template.proxyServiceId,
				proxyBuildFromGit: namespaces[0]?.proxyBuildFromGit,
				ready: true,
			}),
		}
		await repositories.registry.createDeploymentNamespace({
			id: proxyArtifactBinding.namespaceId,
			env: template.env,
			exclusiveAppId: null,
			provider: 'zerops',
			state: 'ready',
			providerTargetJson: JSON.stringify(target),
		})
		await repositories.registry.createApp({
			id: template.appId,
			repoUrl: `github.com/${template.repository.owner}/${template.repository.name}`,
			defaultBranch: binding.repository.baseBranch,
			githubConnectionId: binding.repository.connectionId,
			githubInstallationId: 1,
		})
		await repositories.registry.upsertAppEnv({
			appId: template.appId,
			env: template.env,
			namespaceId: proxyArtifactBinding.namespaceId,
			provider: 'zerops',
			providerTargetJson: '{"provider":"zerops","version":2,"payload":{}}',
			providerArtifactJson: '{"provider":"zerops","version":1,"payload":{}}',
		})
		const hosted = await enrollTrustedHostedDeliveryBinding(repositories, {
			bindingId: binding.id,
			registration: await deliveryRegistrationIdentity(repositories, template.appId, template.env),
			source: {
				provider: 'zerops',
				installationId: 1,
				connectionId: binding.repository.connectionId,
				owner: template.repository.owner,
				repository: template.repository.name,
				ref: 'refs/heads/fabrika/template',
				baseRef: `refs/heads/${binding.repository.baseBranch}`,
			},
		})
		await createZeropsRuntimeRegistry({ sql: control.db, db: repositories.registry, namespaces }).enrollNamespaces(native.signal)
		let liveTemplates = JSON.stringify([template]), liveHosted = JSON.stringify([hosted])
		const inventoryKey = 'dedicated-actual-source-inventory-key-'.repeat(2)
		const inventoryPort = createZeropsRecordedExecutionInventory({
			database: source.db,
			bindings: () => [{
				bindingId: template.bindingId,
				appId: template.appId,
				env: template.env,
				repository: template.repository,
				trustedProjectId: template.trustedProjectId,
				executionProjectId: template.executionProjectId,
			}],
		})
		const inventoryService = attachZeropsRecordedAllocations({ fetch: async () => new Response(null, { status: 404 }) }, {
			port: inventoryPort,
			readKey: inventoryKey,
			otherPrivateKeys: [],
		})
		inventoryServer = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => inventoryService.fetch(request) })
		const allocations = await createControlRuntimeAllocations({
			sql: control.db,
			repositories,
			sourceDatabase: source.db,
			api: native.api,
			inventory: new HttpZeropsRuntimeAllocationInventoryClient({ baseUrl: inventoryServer.url.origin, readKey: inventoryKey }),
			hostedBindings: () => liveHosted,
			templates: () => liveTemplates,
			namespaces: () => namespaces,
			uploadFetch: native.uploadFetch,
			sleep: native.sleep,
		})
		const receipt = await allocations.allocate(input, native.signal)
		native.markAllocationFinished()
		const closeNative = native, closeInventory = inventoryServer
		return {
			allocations,
			receipt,
			input,
			proxyArtifactBinding,
			template,
			hosted,
			repositories,
			namespaces,
			controlDatabase: control.db satisfies SqlDatabase,
			sourceDatabase: source.db satisfies SqlDatabase,
			native,
			setTemplates: (text: string) => {
				liveTemplates = text
			},
			setHostedBindings: (text: string) => {
				liveHosted = text
			},
			async close() {
				closeInventory.stop(true)
				closeNative.close()
				await source.close()
				await control.close()
			},
		}
	} catch (error) {
		inventoryServer?.stop(true)
		native?.close()
		await source.close()
		await control.close()
		throw error
	}
}
