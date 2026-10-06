import type { SqlDatabase } from '@fabrika/platform'
import type { ProviderDeployInput } from '@fabrika/provider-contract'
import {
	compileFabrikaManifest,
	createZeropsArtifactSourceDescriptor,
	defineApp,
	zeropsArtifactCodec,
	zeropsNamespaceTargetCodec,
	zeropsStoredTargetCodec,
} from '@fabrika/provider-zerops'
import { HttpZeropsPreparedArtifactClient } from '@fabrika/source-zerops/prepared-transport'
import { ZEROPS_SOURCE_PROXY_ARTIFACT_ORIGIN_PATH, ZEROPS_SOURCE_PROXY_ARTIFACT_PATH } from '@fabrika/source-zerops/probe-relay'
import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { buildHostedDefaultCaddyConfigJson } from '../../../proxy/src/hosted-artifact'
import { createControlRepositories } from '../db'
import { NamespaceEffectRepository } from '../db/namespace-effects'
import type { Env } from '../env'
import { fixture as nativeFixture } from '../node/__tests__/zerops-runtime-selection.test'
import { zeropsControlProvider, zeropsNamespaceProxySync, zeropsSourceConnectionAdmin } from '../node/provider'
import { runtimeSelectionConfig } from '../node/runtime-selection'
import { createFetchHandler } from '../node/server'
import { zeropsSourceConnectionPort } from '../node/source-connection'
import { createZeropsRuntimeRegistry } from '../node/zerops-runtime-registry'
import { parseZeropsSelectionManifest, ZEROPS_RUNTIME_SELECTION_MIGRATIONS } from '../node/zerops-runtime-selection'
import { FakeRepoSource } from '../repo-source'
import { deployLock } from '../services'
import { createHarness } from './helpers/harness'
import { createPostgres, hasPostgres } from './helpers/postgres'

async function sqlite() {
	const h = createHarness()
	for (const migration of ZEROPS_RUNTIME_SELECTION_MIGRATIONS) for (const text of migration.statements) await h.d1.prepare(text).run()
	return { db: h.d1, close: async () => h.sqlite.close() }
}

for (
	const [backend, enabled, database] of [['sqlite', true, sqlite], ['postgres', hasPostgres, () => createPostgres('selection_root')]] satisfies Array<[
		string,
		boolean,
		() => Promise<{ db: SqlDatabase; close(): Promise<void> }>,
	]>
) {
	describe.skipIf(!enabled)(`connected native selection root on ${backend}`, () => {
		test('hook and beforeDeploy share retained native roll custody, private reads use the adopted head, and raw writers remain excluded', async () => {
			const h = await database()
			let nativeServer: ReturnType<typeof Bun.serve> | undefined, sourceServer: ReturnType<typeof Bun.serve> | undefined
			try {
				const native = await nativeFixture(h.db), repositories = createControlRepositories(h.db), signal = AbortSignal.timeout(30_000)
				const proxySource = {
					repository: { owner: 'example', name: 'platform' },
					commitSha: native.namespace.proxyBuildCommitSha,
					descriptor: await createZeropsArtifactSourceDescriptor('zerops:\n  - setup: proxy\n'),
				}
				const demoHostname = parseZeropsSelectionManifest(native.namespace.approvedManifestJson).apps.find(app => app.id === 'demo')?.upstream.split(
					':',
				)[0]
				if (demoHostname === undefined) throw new Error('missing demo hostname')
				const target = {
					provider: 'zerops',
					version: zeropsNamespaceTargetCodec.version,
					payload: zeropsNamespaceTargetCodec.encode({
						projectId: native.namespace.projectId,
						proxyServiceId: native.namespace.proxyServiceId,
						proxySource,
						ready: true,
					}),
				}
				const descriptor = await createZeropsArtifactSourceDescriptor('zerops:\n  - setup: app\n')
				let deployInput: ProviderDeployInput | undefined
				for (const app of parseZeropsSelectionManifest(native.namespace.approvedManifestJson).apps) {
					const hostname = app.upstream.split(':')[0]
					if (hostname === undefined) throw new Error('missing declared classic hostname')
					await repositories.registry.createApp({ id: app.id, repoUrl: `github.com/example/${app.id}` })
					const manifest = compileFabrikaManifest(
						defineApp({
							id: app.id,
							target: { platform: 'zerops', services: () => [{ hostname, type: 'alpine/bun@1.3' }], proxy: { upstream: app.upstream, gates: app.gates } },
						}),
						'preview',
						descriptor,
					)
					const environment = {
						appId: app.id,
						env: 'preview',
						domain: app.hosts[0],
						namespace: { id: 'namespace', env: 'preview', target },
						target: {
							provider: 'zerops',
							version: zeropsStoredTargetCodec.version,
							payload: zeropsStoredTargetCodec.encode({ serviceId: `${app.id}-service` }),
						},
						artifact: { provider: 'zerops', version: zeropsArtifactCodec.version, payload: zeropsArtifactCodec.encode(manifest) },
					}
					await repositories.registry.upsertAppEnv({
						appId: app.id,
						env: 'preview',
						domain: app.hosts[0],
						namespaceId: 'namespace',
						provider: 'zerops',
						providerTargetJson: JSON.stringify(environment.target),
						providerArtifactJson: JSON.stringify(environment.artifact),
					})
					if (app.id === 'demo') {
						deployInput = {
							runId: 'classic-root-run',
							app: { id: app.id, source: { repoUrl: `github.com/example/${app.id}`, ref: 'a'.repeat(40) } },
							environment,
							secrets: {},
							vars: {},
							managedEnvironment: {
								FABRIKA_RELEASE: null,
								FABRIKA_OPERATIONS_DSN: null,
								FABRIKA_IAM_ISSUER: null,
								FABRIKA_APP_ID: null,
								FABRIKA_ENVIRONMENT: null,
								FABRIKA_SERVICE_KEY: null,
							},
							dryRun: false,
							signal,
							events: { log: () => {}, externalId: async () => {}, checkpoint: async () => {} },
						}
					}
				}
				nativeServer = Bun.serve({
					hostname: '127.0.0.1',
					port: 0,
					async fetch(request) {
						expect(request.headers.get('authorization')).toBe('Bearer private-native-token')
						const path = new URL(request.url).pathname
						if (request.method === 'GET' && path === '/service-stack/demo-service') {
							return Response.json({
								id: 'demo-service',
								name: demoHostname,
								projectId: native.namespace.projectId,
								status: 'ACTIVE',
								activeAppVersion: { id: 'demo-bootstrap' },
							})
						}
						if (request.method === 'GET' && path === '/service-stack/demo-service/env') {
							return Response.json({
								items: [{
									id: 'demo-marker',
									key: 'FABRIKA_MENV_PROTOCOL',
									sensitive: true,
									serviceStackId: 'demo-service',
									content: JSON.stringify({
										protocol: 1,
										appId: 'demo',
										environment: 'preview',
										namespaceId: 'namespace',
										projectId: native.namespace.projectId,
										serviceId: 'demo-service',
										hostname: demoHostname,
										creationProcessId: 'demo-creation',
										initialCodelessAppVersionId: 'demo-bootstrap',
									}),
								}],
							})
						}
						if (path === '/service-stack/recorded-source') {
							return Response.json({
								id: 'recorded-source',
								name: 'source',
								projectId: native.namespace.projectId,
								status: 'ACTIVE',
								activeAppVersion: { id: 'source-version' },
							})
						}
						if (path === '/app-version/source-version') {
							return Response.json({ id: 'source-version', serviceStackId: 'recorded-source', projectId: native.namespace.projectId, status: 'ACTIVE' })
						}
						if (request.method === 'GET') {
							if (path === `/service-stack/${native.namespace.proxyServiceId}`) {
								const service = await native.nativeApi.getService({ serviceId: native.namespace.proxyServiceId, signal })
								return Response.json({ ...service, activeAppVersion: { id: service.activeAppVersionId } })
							}
							if (path.endsWith('/env')) {
								return Response.json({ items: await native.nativeApi.listServiceEnv({ serviceId: native.namespace.proxyServiceId, signal }) })
							}
							if (path.startsWith('/app-version/')) {
								return Response.json(await native.nativeApi.getAppVersion({ appVersionId: path.slice('/app-version/'.length), signal }))
							}
							if (path.startsWith('/process/')) {
								const process = await native.nativeApi.getProcess({ processId: path.slice('/process/'.length), signal })
								return Response.json({ ...process, appVersion: { id: process.appVersionId } })
							}
						}
						if (request.method === 'PUT' && path.endsWith('/trigger-pipeline')) {
							const body = z.object({ buildFromGit: z.string(), zeropsSetup: z.string() }).strict().parse(await request.json())
							const process = await native.nativeApi.triggerPipeline({ serviceId: native.namespace.proxyServiceId, ...body, signal })
							if (process === null) throw new Error('missing native trigger receipt')
							return Response.json({ process: { ...process, appVersion: { id: process.appVersionId } } })
						}
						if (request.method === 'PUT' && path.startsWith('/user-data/')) {
							const body = z.object({ key: z.string(), content: z.string(), sensitive: z.literal(true) }).strict().parse(await request.json())
							return Response.json(
								await native.nativeApi.updateServiceEnvProcess({
									serviceId: native.namespace.proxyServiceId,
									envId: path.slice('/user-data/'.length),
									key: body.key,
									value: body.content,
									signal,
								}),
							)
						}
						throw new Error(`unexpected native root API path: ${path}`)
					},
				})
				const relayKey = 'private-root-source-artifact-relay-key', callerKey = 'private-root-exact-selection-caller-key'
				let wrongCommit = true, reads = 0
				sourceServer = Bun.serve({
					hostname: '127.0.0.1',
					port: 0,
					async fetch(request) {
						expect(request.headers.get('authorization')).toBe(`Bearer ${relayKey}`)
						const coordinates = {
							namespaceId: 'namespace',
							projectId: native.namespace.projectId,
							proxyServiceId: native.namespace.proxyServiceId,
							proxyVersionId: native.active(),
						}
						const body: unknown = await request.json()
						expect(body).toEqual(coordinates)
						const path = new URL(request.url).pathname, envelope = { sourceServiceId: 'recorded-source', ...coordinates }
						if (path === ZEROPS_SOURCE_PROXY_ARTIFACT_ORIGIN_PATH) return Response.json({ ...envelope, origin: 'http://proxy:8081' })
						if (path === ZEROPS_SOURCE_PROXY_ARTIFACT_PATH) {
							reads++
							return Response.json({
								...envelope,
								proof: {
									format: 'fabrika-proxy-artifact-v1',
									state: 'verified',
									manifestJson: native.baked(),
									proxyBuildCommitSha: wrongCommit ? '0'.repeat(40) : native.namespace.proxyBuildCommitSha,
									caddyConfigJson: buildHostedDefaultCaddyConfigJson(native.baked()),
								},
							})
						}
						throw new Error(`unexpected root Source path: ${path}`)
					},
				})
				const source = {
					FABRIKA_ZEROPS_CLIENT_ID: 'operator-client',
					FABRIKA_ZEROPS_PROXY_SOURCE_JSON: JSON.stringify(proxySource),
					FABRIKA_ZEROPS_PROXY_IAM_URL: native.options.iam.issuer,
					FABRIKA_ZEROPS_PROXY_IAM_KEY: native.options.iam.key,
					FABRIKA_ZEROPS_ACCESS_TOKEN: 'private-native-token',
					FABRIKA_ZEROPS_API_BASE_URL: nativeServer.url.origin,
					FABRIKA_ZEROPS_SOURCE_URL: sourceServer.url.origin,
					FABRIKA_ZEROPS_SOURCE_RPC_KEY: 'private-root-source-mutation-key-'.repeat(2),
					FABRIKA_CONTROL_ZEROPS_RUNTIME_NAMESPACES: JSON.stringify([native.namespace]),
					FABRIKA_CONTROL_ZEROPS_RUNTIME_PROBE_BRIDGES: JSON.stringify([{
						namespaceId: 'namespace',
						projectId: native.namespace.projectId,
						proxyServiceId: native.namespace.proxyServiceId,
						sourceServiceId: 'recorded-source',
						sourceUrl: sourceServer.url.origin,
						relayKey,
						candidateProbeKey: 'private-root-trusted-candidate-key-'.repeat(2),
					}]),
					FABRIKA_CONTROL_ZEROPS_RUNTIME_SELECTION_CALLERS: JSON.stringify([{ key: callerKey, namespaceId: 'namespace', appId: 'demo', env: 'preview' }]),
				}
				const client = new HttpZeropsPreparedArtifactClient({
					baseUrl: sourceServer.url.origin,
					provisioningKey: 'private-root-prepared-artifact-key-'.repeat(2),
				})
				const registry = createZeropsRuntimeRegistry({ sql: h.db, db: repositories.registry, namespaces: [native.namespace], source: client })
				const root = runtimeSelectionConfig({ sql: h.db, registry: registry.registry, preparedSource: client, source })
				if (root.selection === undefined || root.handler === undefined || deployInput === undefined) throw new Error('missing composed root')
				await registry.enrollNamespaces(signal)
				const env: Env = {
					DB: h.db,
					REPOSITORIES: repositories,
					ENVIRONMENT: 'stage',
					ASSETS: { fetch: async () => new Response() },
					RUN_LOGS: { put: async () => {}, get: async () => null, delete: async () => {} },
					DEPLOY_QUEUE: { send: async () => {} },
					WAIT_UNTIL: () => {},
					REPO_EVENTS: new FakeRepoSource(),
					RUNTIME_SELECTION: root.handler,
				}
				const provider = zeropsControlProvider(env, source, undefined, root.selection.proxyWriter)
				const hook = zeropsNamespaceProxySync(
					source,
					repositories.registry,
					deployLock(env),
					env.DEPLOY_QUEUE,
					undefined,
					new NamespaceEffectRepository(h.db),
					root.selection.proxyWriter,
				)
				await hook('namespace')
				const writes = [...native.writes], admission = await root.selection.admission.current('namespace', native.namespace.proxyServiceId)
				expect(writes).toHaveLength(4)
				expect(admission).not.toBeNull()
				await expect(provider.deploy(deployInput)).rejects.toThrow('reconciliation')
				expect(reads).toBeGreaterThan(0)
				expect(native.writes).toEqual(writes)
				expect(await root.selection.admission.current('namespace', native.namespace.proxyServiceId)).toEqual(admission)
				expect((await root.selection.approvedHead('namespace', native.namespace.proxyServiceId, signal))?.generation).toBe(0)
				wrongCommit = false
				expect((await root.selection.proxyWriter.inspectNamespace('namespace', signal))?.state).toBe('selected')
				expect(native.writes).toEqual(writes)
				expect((await root.selection.approvedHead('namespace', native.namespace.proxyServiceId, signal))?.generation).toBe(1)
				if (provider.namespaces === undefined) throw new Error('missing namespace provider')
				await expect(provider.namespaces.reconcile({
					namespace: { id: 'namespace', env: 'preview', target },
					signal,
					events: {
						checkpoint: async () => {
							throw new Error('raw managed namespace checkpoint must not run')
						},
					},
				})).rejects.toThrow()
				expect(native.writes).toEqual(writes)
				const response = await createFetchHandler(env, provider, zeropsSourceConnectionPort(zeropsSourceConnectionAdmin(source)))(
					new Request('http://control/private/runtime-selection/predecessor', {
						method: 'POST',
						headers: { authorization: `Bearer ${callerKey}`, 'content-type': 'application/json' },
						body: JSON.stringify({ namespaceId: 'namespace', appId: 'demo', env: 'preview' }),
					}),
				)
				expect(response.status).toBe(200)
				expect(await response.json()).toMatchObject({ result: { expectedProxyVersionId: native.active(), publicOrigin: 'https://demo.example.test' } })
				expect(native.writes).toEqual(writes)
			} finally {
				nativeServer?.stop(true)
				sourceServer?.stop(true)
				await h.close()
			}
		})
	})
}
