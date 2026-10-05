import { uuidv7 } from '@fabrika/auth-core'
import { createZeropsApi, planZeropsRuntimePlacement } from '@fabrika/provider-zerops'
import { createZeropsRuntimeCandidateRegistry, ZEROPS_PREPARED_CANDIDATE_MIGRATIONS } from '@fabrika/source-zerops/prepared-candidate'
import { attachZeropsPreparedArtifacts, HttpZeropsPreparedArtifactClient } from '@fabrika/source-zerops/prepared-transport'
import { attachZeropsSourceProbeRelay } from '@fabrika/source-zerops/probe-relay'
import { expect, test } from 'bun:test'
import { createPostgres as createDataPostgres } from '../../../platform-node/src/__tests__/helpers/postgres'
import { fixture as candidateFixture } from '../../../source-zerops/src/__tests__/candidate-verifier.test'
import { SourceTestDatabase } from '../../../source-zerops/src/__tests__/mutation-database'
import { preparedFixture } from '../../../source-zerops/src/__tests__/prepared-artifact.test'
import { RuntimePlacementRepository } from '../db/runtime-placement'
import type { Env } from '../env'
import { fixture as proxyFixture } from '../node/__tests__/zerops-runtime-selection.test'
import { createControlRuntimePlacement } from '../node/runtime-placement'
import { ZEROPS_RUNTIME_SELECTION_MIGRATIONS, zeropsSelectionDigest } from '../node/zerops-runtime-selection'
import { hasPostgres } from './helpers/postgres'

for (const backend of ['sqlite', 'postgres'] satisfies Array<'sqlite' | 'postgres'>) {
	test.skipIf(!hasPostgres)(
		`preview inspection recovers original placement completion without resending and keeps unknown or unhealthy admissions on ${backend}`,
		async () => {
			const prepared = await preparedFixture({ backend })
			const data = await createDataPostgres('placement_recovery_data')
			const selectionDatabase = new SourceTestDatabase()
			let sourceServer: ReturnType<typeof Bun.serve> | undefined
			try {
				const signal = new AbortController().signal, operationId = uuidv7()
				prepared.setOpenDatabase(async input => ({ ...input, database: data.db, close: async () => {} }))
				const receipt = await prepared.client.prepare({ ...prepared.request, operationId: `preview-${operationId}` }, signal)
				const binding = await prepared.client.resolveBinding(receipt.sourceIdentity, prepared.request.allocationSha256, signal)
				const manifest = await prepared.client.resolveManifest(receipt.sourceIdentity, prepared.request.allocationSha256, signal)
				const plan = planZeropsRuntimePlacement(manifest, binding)
				const state = {
					attemptId: operationId,
					trustedProjectId: binding.trustedProjectId,
					executionProjectId: binding.executionProjectId,
					trustedServiceId: binding.allocation.trustedServiceId,
					generatedServiceId: binding.allocation.generatedServiceId,
					postgresServiceId: binding.allocation.postgresServiceId,
					trustedVersionId: 'trusted-code-version',
					generatedVersionId: 'generated-code-version',
					processIds: [],
					userDataProcesses: [],
				}
				await prepared.client.installData({ plan, state, schema: manifest.app.schema, signal })
				const runtime = await candidateFixture({
					placement: binding,
					plan,
					database: data.db,
					definition: prepared.h.definition,
					kernel: {
						datasetId: prepared.evidence.data.datasetId,
						revisionId: prepared.request.revisionId,
						generation: prepared.evidence.data.generation,
						executionFence: prepared.evidence.data.executionFence,
						definitionDigest: prepared.evidence.data.definitionSha256,
					},
					authorityInspection: await prepared.client.resolveAuthorityInspection(receipt.sourceIdentity, prepared.request.allocationSha256, signal),
				})
				for (const migration of ZEROPS_PREPARED_CANDIDATE_MIGRATIONS) await prepared.db.batch(migration.statements.map(text => prepared.db.prepare(text)))
				const candidates = createZeropsRuntimeCandidateRegistry({
					database: prepared.db,
					artifacts: prepared.port,
					api: runtime.api,
					resolveEnrollment: () => runtime.inspectEnrollment(),
				})
				const artifactKey = 'placement-recovery-artifact-key-'.repeat(2), relayKey = 'placement-recovery-relay-key-'.repeat(2)
				const api = createZeropsApi({
					token: 'placement-recovery-native-token',
					fetchImpl: async url => {
						const path = new URL(String(url)).pathname.replace('/api/rest/public', '')
						if (path === '/service-stack/recorded-source') {
							return Response.json({
								id: 'recorded-source',
								name: 'source',
								projectId: binding.trustedProjectId,
								status: 'ACTIVE',
								activeAppVersion: { id: 'recorded-source-version' },
								subdomainAccess: false,
							})
						}
						if (path === '/app-version/recorded-source-version') {
							return Response.json({
								id: 'recorded-source-version',
								serviceStackId: 'recorded-source',
								projectId: binding.trustedProjectId,
								status: 'ACTIVE',
							})
						}
						if (path === `/service-stack/${binding.allocation.postgresServiceId}/env`) {
							return Response.json({
								items: [{
									id: 'database-connection',
									key: 'connectionString',
									type: 'SYSTEM',
									content: `postgresql://test:secret@${plan.runtimeRoles.postgres}:5432/test`,
								}],
							})
						}
						if (path === `/service-stack/${binding.allocation.postgresServiceId}`) {
							const service = await prepared.allocationCustody.native.api.getService({ serviceId: binding.allocation.postgresServiceId, signal })
							return Response.json(service)
						}
						const serviceId = /^\/service-stack\/([^/]+)$/.exec(path)?.[1]
						if (serviceId) {
							const service = await runtime.api.getService({ serviceId, signal })
							return Response.json({ ...service, activeAppVersion: { id: service.activeAppVersionId } })
						}
						const appVersionId = /^\/app-version\/([^/]+)$/.exec(path)?.[1]
						if (appVersionId) return Response.json(await runtime.api.getAppVersion({ appVersionId, signal }))
						throw new Error('interrupted native placement before candidate effects')
					},
				})
				const source = attachZeropsPreparedArtifacts({ fetch: async () => new Response(null, { status: 404 }) }, {
					port: prepared.port,
					candidates,
					provisioningKey: artifactKey,
					mutationRpcKey: 'placement-recovery-mutation-key-'.repeat(2),
				})
				const relay = attachZeropsSourceProbeRelay(source, {
					api,
					registry: candidates,
					sourceServiceId: 'recorded-source',
					projectId: binding.trustedProjectId,
					relayKey,
					candidateProbeKey: runtime.bridge.key,
					otherPrivateKeys: [artifactKey],
					fetch: request => runtime.bridge.fetch(request),
				})
				sourceServer = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => relay.fetch(request) })
				const client = new HttpZeropsPreparedArtifactClient({ baseUrl: sourceServer.url.origin, provisioningKey: artifactKey })
				await client.recordCandidate(runtime.input)
				const lookup = {
					appId: plan.appId,
					env: plan.env,
					revisionId: prepared.request.revisionId,
					sourceGeneration: receipt.sourceIdentity.preparedArtifactSha256,
					migrationSha256: prepared.evidence.data.migration.sha256,
				}
				const candidate = await client.resolveCandidate(lookup, signal)
				for (const migration of ZEROPS_RUNTIME_SELECTION_MIGRATIONS) {
					for (const statement of migration.statements) await selectionDatabase.prepare(statement).run()
				}
				const proxy = await proxyFixture(selectionDatabase, candidate, {
					apps: [{
						id: plan.appId,
						upstream: 'previoushealthy:8080',
						hosts: ['placement.example.test'],
						scheme: 'https',
						gates: { rules: [{ path: '/*', kind: 'human' }] },
					}],
				})
				proxy.namespace.namespaceId = prepared.registeredBinding.namespaceId
				const control = prepared.allocationCustody,
					env: Env = {
						DB: control.controlDatabase,
						REPOSITORIES: control.repositories,
						FABRIKA_CONTROL_HOSTED_BINDINGS: JSON.stringify([control.hosted]),
						ENVIRONMENT: 'local',
						ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
						RUN_LOGS: prepared.blobs,
						DEPLOY_QUEUE: { send: async () => {} },
						WAIT_UNTIL: () => {},
						REPO_EVENTS: { verifyWebhook: async () => null, resolveInstallationId: async () => null },
					}
				const credentials = JSON.stringify([{
					bindingId: control.hosted.bindingId,
					appId: plan.appId,
					env: plan.env,
					refs: { FABRIKA_CURSOR_KEY: 'env:CURSOR', FABRIKA_IAM_RPC_KEY: 'env:IAM_RPC', FABRIKA_DATA_IAM_KEY: 'env:DATA_IAM' },
				}])
				const root = () =>
					createControlRuntimePlacement({
						env,
						api,
						allocations: async () => control.allocations,
						source: client,
						selection: proxy.selection(),
						bridges: [{
							...prepared.registeredBinding,
							sourceUrl: sourceServer?.url.origin ?? '',
							sourceServiceId: 'recorded-source',
							relayKey,
							candidateProbeKey: runtime.bridge.key,
						}],
						credentials: () => credentials,
						secretSource: { CURSOR: 'private-cursor-key', IAM_RPC: 'private-iam-rpc-key', DATA_IAM: 'private-data-iam-key' },
						sleep: async () => {},
					})
				const input = {
					bindingId: control.hosted.bindingId,
					projectId: prepared.h.project.id,
					revisionId: prepared.request.revisionId,
					revisionDigest: prepared.request.revisionDigest,
					operationId,
					datasetId: candidate.datasetId,
					compilationDigest: prepared.request.compilationDigest,
				}
				await expect(root().preview.prepare(input, signal)).rejects.toMatchObject({ httpStatus: 503 })
				const custody = new RuntimePlacementRepository(control.controlDatabase), original = await custody.get(operationId)
				if (!original) throw new Error('Root did not reserve the original placement admission')
				expect(original.state).toBe('claimed')
				const selectionRequest = {
					...lookup,
					operationId: `${operationId}-selection`,
					namespaceId: prepared.registeredBinding.namespaceId,
					expectedProxyVersionId: proxy.namespace.approvedProxyVersionId,
					expectedManifestSha256: zeropsSelectionDigest(proxy.namespace.approvedManifestJson),
				}
				await custody.reserveSelection(operationId, original.identity_json, JSON.stringify({ request: selectionRequest, candidate }))
				expect(await root().preview.inspect(input, signal)).toEqual({ state: 'unknown', candidate: null })
				expect((await custody.get(operationId))?.state).toBe('claimed')
				await expect(
					custody.claim(uuidv7(), '{}', [`repository:${plan.repository.owner}/${plan.repository.name}`, `environment:${plan.appId}/${plan.env}`]),
				)
					.rejects.toMatchObject({ httpStatus: 409 })
				expect((await proxy.selection().select(selectionRequest, signal)).state).toBe('selected')
				runtime.fault('identity')
				await expect(root().preview.inspect(input, signal)).rejects.toThrow()
				expect((await custody.get(operationId))?.state).toBe('claimed')
				runtime.fault('none')
				const writes = [...proxy.writes], healthCalls = runtime.calls().generatedCalls
				const recovered = await root().preview.inspect(input, signal)
				expect(recovered.state).toBe('healthy')
				if (recovered.candidate === null) throw new Error('Recovered preview candidate is missing')
				expect(recovered.candidate?.reference).toBe(operationId)
				expect(runtime.calls().generatedCalls).toBeGreaterThan(healthCalls)
				expect((await custody.get(operationId))?.state).toBe('completed')
				expect(await root().preview.prepare(input, signal)).toEqual(recovered.candidate)
				expect(proxy.writes).toEqual(writes)
				const successor = uuidv7(), scopes = [`repository:${plan.repository.owner}/${plan.repository.name}`, `environment:${plan.appId}/${plan.env}`]
				expect(await custody.claim(successor, '{}', scopes)).toBe('fresh')
				expect((await root().preview.inspect(input, signal)).state).toBe('healthy')
				await expect(custody.claim(uuidv7(), '{}', scopes)).rejects.toMatchObject({ httpStatus: 409 })
			} finally {
				sourceServer?.stop(true)
				selectionDatabase.sqlite.close()
				await data.close()
				await prepared.close()
			}
		},
		120_000,
	)
}
