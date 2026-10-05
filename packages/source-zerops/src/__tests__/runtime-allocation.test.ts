import type { SqlDatabase } from '@fabrika/platform'
import {
	createZeropsApi,
	createZeropsRuntimeProvisioningPort,
	finalizeZeropsRuntimePlacement,
	zeropsRuntimeBootstrap,
	zeropsRuntimeRolesFromAllocation,
	zeropsTrustedEnvironmentContract,
} from '@fabrika/provider-zerops'
import type { ZeropsRuntimeAllocationRequest } from '@fabrika/provider-zerops'
import { describe, expect, test } from 'bun:test'
import { validateYaml } from '../../../installation-zerops/zerops/validate'
import type { JsonValue, ProviderRunEvents } from '../../../provider-contract/src'
import { allocationRequest, config, setups } from '../../../provider-zerops/src/__tests__/runtime-placement-fixture'
import { renderYaml } from '../../../provider-zerops/src/compile'
import { compileFabrikaManifest, createZeropsArtifactSourceDescriptor } from '../../../provider-zerops/src/manifest'
import { createZeropsRuntimePlacementFactory } from '../../../provider-zerops/src/namespace/runtime-placement'
import { verifyRuntimeAllocationInventory } from '../../../provider-zerops/src/namespace/runtime-placement-native'
import { SqlSourceMutationStore } from '../mutation-store'
import { createZeropsRuntimeBootstrapUpload } from '../runtime-bootstrap'
import { SourceTestDatabase } from './mutation-database'
import { createRuntimeAllocationNativeFixture, type RuntimeAllocationNativeFault } from './runtime-allocation-native-fixture'

type Fault = RuntimeAllocationNativeFault

export async function fixture(fault: Fault = 'none', request: ZeropsRuntimeAllocationRequest = allocationRequest, sourceDatabase?: SqlDatabase) {
	const db = new SourceTestDatabase(), store = new SqlSourceMutationStore(sourceDatabase ?? db)
	await store.initialize()
	const native = createRuntimeAllocationNativeFixture({ request, sourceDatabase: sourceDatabase ?? db, fault })
	const { api, controller, calls, services, uploadedArchives, assignedDataOrigin, assignedGeneratedOrigin } = native
	const snapshots: JsonValue[] = []
	const activeRoute = 'prior-healthy'
	const events: ProviderRunEvents = {
		log: () => {},
		externalId: async (_id, state) => {
			if (state !== undefined) snapshots.push(state)
		},
		checkpoint: async (state) => {
			snapshots.push(state)
		},
	}
	const uploadBootstrap = createZeropsRuntimeBootstrapUpload({ fetchImpl: native.uploadFetch })
	const port = createZeropsRuntimeProvisioningPort({
		api,
		store,
		resolveAllocation: async () => request,
		uploadBootstrap,
		sleep: native.sleep,
	})
	const input = {
		allocationId: request.allocationId,
		appId: request.appId,
		env: request.env,
		revisionId: request.roles.revisionId,
		signal: controller.signal,
		events,
	}
	const deploy = async () => {
		native.markAllocationFinished()
		const receipt = await (await port.open(input)).receipt(), roles = zeropsRuntimeRolesFromAllocation(receipt)
		const trusted = setups[0], generated = setups[1]
		if (trusted === undefined || generated === undefined) throw new Error('missing setups')
		const descriptor = await createZeropsArtifactSourceDescriptor(renderYaml({
			zerops: [
				{ ...trusted, run: { ...trusted.run, envVariables: { FABRIKA_GENERATED_URL: roles.generatedOrigin } } },
				{ ...generated, run: { ...generated.run, envVariables: { FABRIKA_DATA_URL: `${roles.dataOrigin}/data` } } },
			],
		}))
		const binding = finalizeZeropsRuntimePlacement(receipt, { commitSha: 'a'.repeat(40), sourceDescriptorSha256: descriptor.sha256 })
		const artifact = compileFabrikaManifest({ ...config, target: { ...config.target, runtimeRoles: roles } }, 'preview', descriptor, binding)
		let fullCallbacks = 0
		const unreachable = async () => {
			fullCallbacks++
			throw new Error('Full placement must reject bootstrap custody before callbacks')
		}
		const writes = calls.filter(call => call.method !== 'GET').length
		await expect(
			createZeropsRuntimePlacementFactory({
				api,
				resolveBinding: async () => binding,
				admission: { claim: async () => ({ attemptId: 'deployment1', state: 'fresh' }), beforeMutation: async () => {}, finish: async () => {} },
				trustedEnvironment: async () => ({
					contract: zeropsTrustedEnvironmentContract('bootstrap', []),
					credentials: {
						FABRIKA_DATABASE_URL: `\${${roles.postgres}_connectionTlsString}`,
						FABRIKA_DATA_IAM_KEY: 'private-data-key',
						FABRIKA_CURSOR_KEY: 'private-cursor-key',
						FABRIKA_IAM_RPC_KEY: 'private-iam-key',
					},
				}),
				installData: unreachable,
				upload: unreachable,
				probe: unreachable,
				activate: unreachable,
				sleep: async () => {},
			})({
				appId: 'demo',
				env: 'preview',
				cwd: '.',
				secrets: {},
				vars: {},
				managedEnvironment: {},
				dryRun: false,
				signal: controller.signal,
				events,
				artifact,
				target: {
					projectId: request.trustedProjectId,
					serviceId: request.proxyServiceId,
					accessToken: 'private-test-pat',
					runtimeRoles: roles,
					source: { runId: 'deploy1', repository: binding.repository, commitSha: binding.commitSha },
				},
			}),
		).rejects.toThrow('trusted runtime environment')
		expect(fullCallbacks).toBe(0)
		expect(calls.filter(call => call.method !== 'GET')).toHaveLength(writes)
		expect(activeRoute).toBe('prior-healthy')
		return { artifact, binding, receipt }
	}
	return {
		db,
		store,
		port,
		input,
		api,
		services,
		calls,
		snapshots,
		controller,
		uploadedArchives,
		deploy,
		assignedDataOrigin,
		assignedGeneratedOrigin,
		publications: native.publications,
		elapsed: native.elapsed,
		bootstrapPolls: native.bootstrapPolls,
		route: () => activeRoute,
	}
}

describe('trusted allocation through real native HTTP and Source SQL custody', () => {
	test('allocates, bootstraps, discovers API origins, pins final descriptor, and deploys recorded IDs without reimport', async () => {
		const f = await fixture('port-lag')
		try {
			const session = await f.port.open(f.input)
			await expect(session.receipt()).rejects.toThrow('durably complete')
			for (const step of session.plan.steps) await session.execute(step.id)
			const receipt = await session.receipt()
			expect(receipt.generatedOrigin).toBe(f.assignedGeneratedOrigin)
			expect(receipt.dataOrigin).toBe(f.assignedDataOrigin)
			expect(receipt.generatedServiceId).toBe('assigned-4')
			expect(f.publications()).toBe(3)
			expect(f.bootstrapPolls()).toBe(121)
			expect(f.elapsed()).toBeGreaterThanOrEqual(360_000)
			expect(f.uploadedArchives).toHaveLength(1)
			expect(f.uploadedArchives[0]?.map((file) => file.name)).toEqual(['health.js', 'zerops.yaml'])
			expect(f.uploadedArchives[0]?.[0]?.content).toContain("request.url === '/healthz'")
			for (const forbidden of ['FABRIKA_', 'private-test-pat', 'process.env', '/invoke', '/data']) {
				expect(JSON.stringify(f.uploadedArchives)).not.toContain(forbidden)
			}
			const callsBefore = f.calls.length, importsBefore = f.calls.filter((call) => call.path.endsWith('/import')).length
			expect((await f.port.open(f.input)).plan.steps).toEqual([])
			expect(f.calls).toHaveLength(callsBefore)
			const { artifact, binding } = await f.deploy()
			expect(artifact.target.sourceDescriptor.contents).toContain(f.assignedGeneratedOrigin)
			expect(artifact.target.sourceDescriptor.contents).toContain(f.assignedDataOrigin)
			expect(f.calls.filter((call) => call.path.endsWith('/import'))).toHaveLength(importsBefore)
			expect(importsBefore).toBe(2)
			expect(f.calls.filter((call) => call.path.endsWith('/app-version') && call.method === 'POST').map((call) => call.path))
				.toEqual(['/service-stack/assigned-4/app-version'])
			expect(binding.allocation.generatedServiceId).toBe(receipt.generatedServiceId)
			expect(binding.allocation.trustedServiceId).toBe(receipt.trustedServiceId)
			expect(f.route()).toBe('prior-healthy')
			expect((await f.store.read(f.input.allocationId))?.state).toBe('complete')
			expect((await f.store.read(f.input.allocationId))?.workerId).toBeNull()
			for (const secret of ['private-test-pat', 'signature=', 'private-data-key', 'private-iam-key']) {
				expect(JSON.stringify(f.snapshots)).not.toContain(secret)
			}
		} finally {
			f.db.sqlite.close()
		}
	})
	for (
		const fault of [
			'import-lost',
			'process-lost',
			'foreign-process',
			'port-forever',
			'port-lost',
			'port-500',
			'origin-missing',
			'origin-ambiguous',
			'origin-external',
			'bootstrap-env',
			'bootstrap-upload-lost',
		] satisfies readonly Fault[]
	) {
		test(`${fault} remains durably unknown, retains resources and refuses any retry or final receipt`, async () => {
			const f = await fixture(fault)
			try {
				const session = await f.port.open(f.input)
				let failed = false
				for (const step of session.plan.steps) {
					try {
						await session.execute(step.id)
					} catch {
						failed = true
						break
					}
				}
				expect(failed).toBe(true)
				const row = await f.store.read(f.input.allocationId)
				expect(row?.state).toBe('unknown')
				expect(row?.workerId).toBeNull()
				if (fault === 'process-lost' || fault === 'foreign-process') expect(row?.receipt).toContain('import-assigned-2')
				await expect(session.receipt()).rejects.toThrow('durably complete')
				await expect(session.execute('allocate-candidates')).rejects.toThrow('fresh ordered attempt')
				const writes = f.calls.filter((call) => call.method !== 'GET').length
				await expect(f.port.open(f.input)).rejects.toThrow('outcome unknown')
				const other = createZeropsRuntimeProvisioningPort({
					api: f.api,
					store: f.store,
					resolveAllocation: async () => ({ ...allocationRequest, allocationId: 'replacement-allocation' }),
					uploadBootstrap: createZeropsRuntimeBootstrapUpload(),
				})
				await expect(other.open({ ...f.input, allocationId: 'replacement-allocation' })).rejects.toThrow('busy')
				expect(f.calls.filter((call) => call.method !== 'GET')).toHaveLength(writes)
				expect(f.calls.some((call) => call.method === 'DELETE')).toBe(false)
				expect(f.route()).toBe('prior-healthy')
				if (fault === 'port-forever') expect(f.publications()).toBe(10)
				if (fault === 'port-lost' || fault === 'port-500') expect(f.publications()).toBe(1)
			} finally {
				f.db.sqlite.close()
			}
		})
	}
	test('ownership, service ceilings and private authorization are checked before any native write', async () => {
		for (const fault of ['existing', 'budget', 'spoofed-revision', 'forbidden-database']) {
			const f = await fixture('none', fault === 'budget' ? { ...allocationRequest, maxTrustedServices: 3 } : allocationRequest)
			try {
				if (fault === 'spoofed-revision') {
					await expect(f.port.open({ ...f.input, revisionId: 'forged' })).rejects.toThrow('trusted authorization')
				} else {
					if (fault === 'existing') {
						f.services.set('existing', {
							id: 'existing',
							name: allocationRequest.roles.trusted,
							projectId: allocationRequest.trustedProjectId,
							status: 'ACTIVE',
							activeAppVersionId: 'healthy-prior',
						})
					}
					if (fault === 'forbidden-database') {
						f.services.set('db', { id: 'db', name: 'postgres', base: 'postgresql:single@18', projectId: allocationRequest.executionProjectId })
					}
					const session = await f.port.open(f.input)
					await expect(session.execute('verify-allocation')).rejects.toThrow('retained for reconciliation')
					expect((await f.store.read(f.input.allocationId))?.state).toBe('refused')
				}
				expect(f.calls.some((call) => call.method !== 'GET')).toBe(false)
			} finally {
				f.db.sqlite.close()
			}
		}
	})
	test('a durable unknown marker failure prevents dispatch, and exact stopped-worker recovery cannot erase historical unknown', async () => {
		const f = await fixture()
		try {
			const session = await f.port.open({
				...f.input,
				events: {
					...f.input.events,
					externalId: async (_id, state) => {
						if (JSON.stringify(state).includes('unknown:import')) throw new Error('event persistence lost')
					},
				},
			})
			await session.execute('verify-allocation')
			await expect(session.execute('allocate-candidates')).rejects.toThrow('retained for reconciliation')
			expect(f.calls.some((call) => call.method !== 'GET')).toBe(false)
			expect((await f.store.read(f.input.allocationId))?.state).toBe('unknown')
			await f.store.claim(f.input.allocationId, 'hard-stopped-worker')
			const recovered = await f.store.recoverStoppedWorker({
				operationId: f.input.allocationId,
				workerId: 'hard-stopped-worker',
				confirmedStoppedWorkerId: 'hard-stopped-worker',
				operatorId: 'operator1',
				stopEvidenceId: 'stop-proof1',
			})
			expect(recovered.state).toBe('unknown')
			await expect(f.port.open(f.input)).rejects.toThrow('outcome unknown')
		} finally {
			f.db.sqlite.close()
		}
	})
	test('concurrent opens and allocation-ID reuse with different private authority cannot dispatch', async () => {
		const f = await fixture()
		try {
			const session = await f.port.open(f.input)
			await expect(f.port.open(f.input)).rejects.toThrow('outcome unknown')
			const changed = createZeropsRuntimeProvisioningPort({
				api: f.api,
				store: f.store,
				resolveAllocation: async () => ({ ...allocationRequest, maxExecutionServices: 100 }),
				uploadBootstrap: createZeropsRuntimeBootstrapUpload(),
			})
			await expect(changed.open(f.input)).rejects.toThrow('conflict')
			expect(f.calls).toEqual([])
			await session.execute('verify-allocation')
			await session.execute('allocate-candidates')
			const writes = f.calls.filter((call) => call.method !== 'GET').length
			f.controller.abort()
			await expect(session.execute('bootstrap-generated')).rejects.toThrow('retained for reconciliation')
			expect(f.calls.filter((call) => call.method !== 'GET')).toHaveLength(writes)
			expect((await f.store.read(f.input.allocationId))?.state).toBe('unknown')
		} finally {
			f.db.sqlite.close()
		}
	})
	test('changed recorded candidate version or ownership cannot be adopted by finalized deployment', async () => {
		for (const fault of ['version', 'project', 'base', 'missing-id']) {
			const f = await fixture()
			try {
				const session = await f.port.open(f.input)
				for (const step of session.plan.steps) await session.execute(step.id)
				const receipt = await session.receipt(), service = f.services.get(receipt.generatedServiceId)
				if (service === undefined) throw new Error('missing generated candidate')
				f.services.set(service.id, {
					...service,
					...(fault === 'version'
						? { activeAppVersionId: 'unrecorded-version' }
						: fault === 'project'
						? { projectId: allocationRequest.trustedProjectId }
						: fault === 'base'
						? { base: 'postgresql:single@18' }
						: { id: 'foreign-id' }),
				})
				const writes = f.calls.filter((call) => call.method !== 'GET').length
				await expect(verifyRuntimeAllocationInventory(f.api, receipt.request, f.controller.signal, receipt)).rejects.toThrow('zerops:')
				expect(f.calls.filter((call) => call.method !== 'GET')).toHaveLength(writes)
				expect(f.route()).toBe('prior-healthy')
			} finally {
				f.db.sqlite.close()
			}
		}
	})
	test('fixed bootstrap upload refuses non-native destinations before sending credentials or bytes', async () => {
		let calls = 0
		const upload = createZeropsRuntimeBootstrapUpload({
			fetchImpl: async () => {
				calls++
				return new Response()
			},
		})
		await expect(
			upload({
				appVersionId: 'version1',
				uploadUrl: 'https://external.example.test/upload',
				hostname: 'demogeneratedr1',
				type: 'alpine/bun@1.3',
				signal: new AbortController().signal,
			}),
		).rejects.toThrow('outcome-unknown')
		expect(calls).toBe(0)
		for (const type of ['alpine/bun@1.3', 'alpine/nodejs@22', 'alpine/nodejs@24'] satisfies readonly Parameters<typeof zeropsRuntimeBootstrap>[1][]) {
			expect(validateYaml('zerops-yaml', zeropsRuntimeBootstrap('demogeneratedr1', type).descriptor)).toEqual([])
		}
	})
	test('cancellation while disposing a successful bootstrap response cannot issue a completion receipt', async () => {
		const controller = new AbortController()
		const upload = createZeropsRuntimeBootstrapUpload({
			fetchImpl: async (_url, init) => {
				await new Response(init.body).arrayBuffer()
				return new Response(
					new ReadableStream({
						cancel() {
							controller.abort()
						},
					}),
				)
			},
		})
		await expect(
			upload({
				appVersionId: 'version1',
				uploadUrl: 'https://proxy.app-prg1.zerops.io/api/rest/object-storage/upload?signature=test',
				hostname: 'demogeneratedr1',
				type: 'alpine/bun@1.3',
				signal: controller.signal,
			}),
		).rejects.toThrow('outcome-unknown')
	})
})
