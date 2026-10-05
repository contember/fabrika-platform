import { createZeropsApi, planZeropsRuntimePlacement } from '@fabrika/provider-zerops'
import { createZeropsProxyArtifactReadHandler, ZEROPS_PROXY_ARTIFACT_INSPECT_PATH } from '@fabrika/provider-zerops/proxy-artifact-inspector'
import { PROXY_ARTIFACT_PATH } from '@fabrika/proxy-contract'
import { createZeropsRuntimeCandidateRegistry, ZEROPS_PREPARED_CANDIDATE_MIGRATIONS } from '@fabrika/source-zerops/prepared-candidate'
import { attachZeropsPreparedArtifacts, HttpZeropsPreparedArtifactClient } from '@fabrika/source-zerops/prepared-transport'
import { attachZeropsSourceProbeRelay } from '@fabrika/source-zerops/probe-relay'
import { expect, test } from 'bun:test'
import { z } from 'zod'
import { createPostgres as createDataPostgres } from '../../../../platform-node/src/__tests__/helpers/postgres'
import { buildHostedDefaultCaddyConfigJson } from '../../../../proxy/src/hosted-artifact'
import { fixture as candidateFixture } from '../../../../source-zerops/src/__tests__/candidate-verifier.test'
import { preparedFixture } from '../../../../source-zerops/src/__tests__/prepared-artifact.test'
import { createZeropsProxyArtifactInspectorCustody } from '../../../../source-zerops/src/proxy-artifact-custody'
import { createPostgres, hasPostgres, skipReason } from '../../__tests__/helpers/postgres'
import { type ZeropsRuntimeSelectionOptions, type ZeropsRuntimeSelectionRequest, zeropsSelectionDigest } from '../zerops-runtime-selection'
import { createZeropsNativeRuntimeSelection } from '../zerops-runtime-selection-native'
import { createZeropsRuntimeSelectionHandler, ZEROPS_RUNTIME_SELECTION_PATH } from '../zerops-runtime-selection-transport'
import { fixture as proxyFixture } from './zerops-runtime-selection.test'

if (!hasPostgres) console.warn(`zerops-runtime-selection-connected.test.ts ${skipReason}`)

test.skipIf(!hasPostgres)(
	'private native selection connects actual compiled inspector custody/IAM/generated/Data/Source and retains head until the mocked proxy artifact verifies',
	async () => {
		const prepared = await preparedFixture({ backend: 'postgres' }),
			data = await createDataPostgres('selection_data'),
			control = await createPostgres('selection_custody')
		let sourceServer: ReturnType<typeof Bun.serve> | undefined
		try {
			const signal = new AbortController().signal
			prepared.setOpenDatabase(async input => ({ ...input, database: data.db, close: async () => {} }))
			const receipt = await prepared.client.prepare(prepared.request, signal)
			const placement = await prepared.client.resolveBinding(receipt.sourceIdentity, prepared.request.allocationSha256, signal)
			const proxyBinding = await prepared.port.resolveProxyArtifactBinding(receipt.sourceIdentity, placement.runtimeRoles.allocationSha256, signal)
			const manifest = await prepared.client.resolveManifest(receipt.sourceIdentity, prepared.request.allocationSha256, signal)
			const plan = planZeropsRuntimePlacement(manifest, placement)
			const state = {
				attemptId: 'selection-connected',
				trustedProjectId: placement.trustedProjectId,
				executionProjectId: placement.executionProjectId,
				trustedServiceId: placement.allocation.trustedServiceId,
				generatedServiceId: placement.allocation.generatedServiceId,
				postgresServiceId: placement.allocation.postgresServiceId,
				trustedVersionId: 'trusted-code-version',
				generatedVersionId: 'generated-code-version',
				processIds: [],
				userDataProcesses: [],
			}
			const installed = await prepared.client.installData({ plan, state, schema: manifest.app.schema, signal })
			const kernel = {
				datasetId: prepared.evidence.data.datasetId,
				revisionId: prepared.request.revisionId,
				generation: prepared.evidence.data.generation,
				executionFence: prepared.evidence.data.executionFence,
				definitionDigest: prepared.evidence.data.definitionSha256,
			}
			const authorityInspection = await prepared.client.resolveAuthorityInspection(receipt.sourceIdentity, prepared.request.allocationSha256, signal)
			const runtime = await candidateFixture({ placement, plan, kernel, definition: prepared.h.definition, database: data.db, authorityInspection })
			for (const migration of ZEROPS_PREPARED_CANDIDATE_MIGRATIONS) await prepared.db.batch(migration.statements.map(text => prepared.db.prepare(text)))
			const candidates = createZeropsRuntimeCandidateRegistry({
				database: prepared.db,
				artifacts: prepared.port,
				api: runtime.api,
				resolveEnrollment: () => runtime.inspectEnrollment(),
			})
			const artifactKey = 'connected-selection-prepared-key-'.repeat(2), relayKey = 'connected-selection-relay-key-'.repeat(2)
			const source = attachZeropsPreparedArtifacts({ fetch: async () => new Response(null, { status: 404 }) }, {
				port: prepared.port,
				candidates,
				provisioningKey: artifactKey,
				mutationRpcKey: 'connected-selection-mutation-key-'.repeat(2),
			})
			let proxy: Awaited<ReturnType<typeof proxyFixture>> | undefined
			const sourceApi = createZeropsApi({
				token: 'connected-selection-native-token',
				fetchImpl: async url => {
					const path = new URL(String(url)).pathname.replace('/api/rest/public', '')
					if (path === '/service-stack/recorded-source') {
						return Response.json({
							id: 'recorded-source',
							name: 'source',
							projectId: placement.trustedProjectId,
							status: 'ACTIVE',
							activeAppVersion: { id: 'recorded-source-version' },
							subdomainAccess: false,
						})
					}
					if (path === '/app-version/recorded-source-version') {
						return Response.json({
							id: 'recorded-source-version',
							serviceStackId: 'recorded-source',
							projectId: placement.trustedProjectId,
							status: 'ACTIVE',
						})
					}
					const serviceId = /^\/service-stack\/([^/]+)$/.exec(path)?.[1]
					if (serviceId) {
						const service = serviceId === placement.proxyServiceId && proxy
							? await proxy.nativeApi.getService({ serviceId, signal })
							: await runtime.api.getService({ serviceId, signal })
						return Response.json({ ...service, activeAppVersion: { id: service.activeAppVersionId } })
					}
					const appVersionId = /^\/app-version\/([^/]+)$/.exec(path)?.[1]
					if (appVersionId) {
						return Response.json(await (proxy?.versions.has(appVersionId) ? proxy.nativeApi : runtime.api).getAppVersion({ appVersionId, signal }))
					}
					throw new Error('unexpected connected native request')
				},
			})
			let artifactVerified = false, trustedArtifactReads = 0
			const trustedReader = createZeropsProxyArtifactReadHandler({
				binding: proxyBinding,
				inspectorHostname: placement.runtimeRoles.trusted,
				key: runtime.bridge.key,
				fetch: async (input, init) => {
					const request = new Request(input, init)
					expect(request.url).toBe(`http://${proxyBinding.proxyHostname}:8081${PROXY_ARTIFACT_PATH}`)
					expect(request.redirect).toBe('error')
					trustedArtifactReads++
					if (!proxy) throw new Error('native proxy fixture unavailable')
					return Response.json({
						format: 'fabrika-proxy-artifact-v1',
						state: 'verified',
						manifestJson: proxy.baked(),
						proxyBuildCommitSha: artifactVerified ? proxy.namespace.proxyBuildCommitSha : '0'.repeat(40),
						caddyConfigJson: buildHostedDefaultCaddyConfigJson(proxy.baked()),
					})
				},
			})
			const relay = attachZeropsSourceProbeRelay(source, {
				api: sourceApi,
				registry: candidates,
				sourceServiceId: 'recorded-source',
				projectId: placement.trustedProjectId,
				relayKey,
				candidateProbeKey: runtime.bridge.key,
				otherPrivateKeys: [artifactKey],
				proxyBindings: [proxyBinding],
				resolveProxyArtifactInspector: createZeropsProxyArtifactInspectorCustody({
					database: prepared.db,
					api: sourceApi,
					registry: candidates,
					resolveCompiledBinding: (identity, allocationSha256, signal) => prepared.port.resolveProxyArtifactBinding(identity, allocationSha256, signal),
				}),
				fetch: request => new URL(request.url).pathname === ZEROPS_PROXY_ARTIFACT_INSPECT_PATH ? trustedReader(request) : runtime.bridge.fetch(request),
			})
			sourceServer = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => relay.fetch(request) })
			const client = new HttpZeropsPreparedArtifactClient({
				baseUrl: sourceServer.url.origin,
				provisioningKey: artifactKey,
			})
			await client.recordCandidate(runtime.input)
			const lookup = {
				appId: placement.appId,
				env: placement.env,
				revisionId: placement.runtimeRoles.revisionId,
				sourceGeneration: receipt.sourceIdentity.preparedArtifactSha256,
				migrationSha256: installed.migrationSha256,
			}
			const candidate = await client.resolveCandidate(lookup, signal)
			proxy = await proxyFixture(control.db, candidate, {
				apps: [{
					id: placement.appId,
					upstream: 'previoushealthy:8080',
					hosts: ['selection.example.test'],
					scheme: 'https',
					gates: { rules: [{ path: '/healthz', kind: 'public' }, { path: '/*', kind: 'human' }] },
				}],
			})
			proxy.namespace.namespaceId = proxyBinding.namespaceId
			const registry: ZeropsRuntimeSelectionOptions['registry'] = {
				resolveNamespace: proxy.options.registry.resolveNamespace,
				resolveCandidate: (request, signal) =>
					client.resolveCandidate({
						appId: request.appId,
						env: request.env,
						revisionId: request.revisionId,
						sourceGeneration: request.sourceGeneration,
						migrationSha256: request.migrationSha256,
					}, signal),
				resolveSelectedCandidates: async (namespace, manifest, signal) => {
					const route = manifest.apps.find(app => app.id === placement.appId)
					if (!route || namespace.proxyServiceId !== placement.proxyServiceId) throw new Error('connected route unavailable')
					if (route.upstream === 'previoushealthy:8080') return []
					return [await client.resolveSelectedUpstream({ appId: placement.appId, env: placement.env, upstream: route.upstream }, signal)]
				},
			}
			const options = {
				sql: control.db,
				api: { ...proxy.nativeApi, getService: sourceApi.getService, getAppVersion: sourceApi.getAppVersion },
				registry,
				source: client,
				iam: proxy.options.iam,
				bridges: [{
					namespaceId: proxyBinding.namespaceId,
					projectId: proxyBinding.projectId,
					proxyServiceId: proxyBinding.proxyServiceId,
					sourceUrl: sourceServer.url.origin,
					sourceServiceId: 'recorded-source',
					relayKey,
					candidateProbeKey: runtime.bridge.key,
				}],
				forbiddenKeys: [artifactKey],
			}
			const selectionKey = 'connected-selection-private-key-'.repeat(2)
			const handler = () =>
				createZeropsRuntimeSelectionHandler({
					selection: createZeropsNativeRuntimeSelection(options),
					callers: [{ key: selectionKey, namespaceId: proxyBinding.namespaceId, appId: placement.appId, env: placement.env }],
					forbiddenKeys: [artifactKey, relayKey, runtime.bridge.key],
				})
			const request: ZeropsRuntimeSelectionRequest = {
				...lookup,
				operationId: 'connected-selection',
				namespaceId: proxyBinding.namespaceId,
				expectedProxyVersionId: proxy.namespace.approvedProxyVersionId,
				expectedManifestSha256: zeropsSelectionDigest(proxy.namespace.approvedManifestJson),
			}
			const call = (action: string, input = request) =>
				handler().fetch(
					new Request(`http://control${ZEROPS_RUNTIME_SELECTION_PATH}${action}`, {
						method: 'POST',
						signal,
						headers: { authorization: `Bearer ${selectionKey}`, 'content-type': 'application/json' },
						body: JSON.stringify(input),
					}),
				)
			const first = await call('select')
			expect(first.status).toBe(200)
			expect(z.object({ result: z.object({ state: z.literal('unknown'), request: z.unknown() }) }).parse(await first.json()).result.request).toEqual(
				request,
			)
			expect(proxy.writes).toHaveLength(4)
			const selection = createZeropsNativeRuntimeSelection(options), writes = [...proxy.writes]
			expect((await selection.approvedHead(proxyBinding.namespaceId, placement.proxyServiceId, signal))?.generation).toBe(0)
			await expect(selection.admission.claim(proxyBinding.namespaceId, placement.proxyServiceId, 'unverified-competitor')).rejects.toThrow(
				'admission conflict',
			)
			artifactVerified = true
			const completed = await call('inspect')
			expect(completed.status).toBe(200)
			expect(z.object({ result: z.object({ state: z.literal('selected'), request: z.unknown() }) }).parse(await completed.json()).result.request)
				.toEqual(request)
			expect(proxy.writes).toEqual(writes)
			expect(trustedArtifactReads).toBeGreaterThan(1)
			expect((await selection.approvedHead(proxyBinding.namespaceId, placement.proxyServiceId, signal))?.generation).toBe(1)
			expect(await selection.admission.current(proxyBinding.namespaceId, placement.proxyServiceId)).toBeNull()
			expect(runtime.calls().bridgeCalls).toBeGreaterThan(0)
			expect(runtime.calls().generatedCalls).toBeGreaterThan(0)
			expect((await data.db.prepare("SELECT COUNT(*)::integer AS count FROM data_audit WHERE kind = 'query'").first<{ count: number }>())?.count)
				.toBeGreaterThan(0)
			await data.db.prepare('UPDATE data_dataset_state SET execution_fence = execution_fence + 1').run()
			const head = await selection.approvedHead(proxyBinding.namespaceId, placement.proxyServiceId, signal)
			if (head === null) throw new Error('approved selection head missing')
			const unhealthy = await call('select', {
				...request,
				operationId: 'unhealthy-selection',
				expectedProxyVersionId: head.proxyVersionId,
				expectedManifestSha256: head.manifestSha256,
			})
			expect(unhealthy.status).toBe(503)
			expect(proxy.writes).toEqual(writes)
			expect((await selection.approvedHead(proxyBinding.namespaceId, placement.proxyServiceId, signal))?.generation).toBe(1)
		} finally {
			sourceServer?.stop(true)
			await control.close()
			await data.close()
			await prepared.close()
		}
	},
	120_000,
)
