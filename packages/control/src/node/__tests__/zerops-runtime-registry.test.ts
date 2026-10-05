import type { SqlDatabase } from '@fabrika/platform'
import {
	compileFabrikaManifest,
	createZeropsArtifactSourceDescriptor,
	defineApp,
	zeropsArtifactCodec,
	zeropsNamespaceTargetCodec,
	zeropsStoredTargetCodec,
} from '@fabrika/provider-zerops'
import { encodeProxyManifestJson, type ProxyManifest } from '@fabrika/proxy-contract'
import { HttpZeropsPreparedArtifactClient } from '@fabrika/source-zerops/prepared-transport'
import { describe, expect, test } from 'bun:test'
import { binding, manifest } from '../../../../provider-zerops/src/__tests__/runtime-placement-fixture'
import { createHarness } from '../../__tests__/helpers/harness'
import { createPostgres, hasPostgres } from '../../__tests__/helpers/postgres'
import { createControlRepositories } from '../../db'
import type { Env } from '../../env'
import { FakeRepoSource } from '../../repo-source'
import { runtimeAllocationLookupSchema } from '../../runtime-preview-contract'
import { zeropsControlProvider } from '../provider'
import { createZeropsRuntimeRegistry, zeropsRuntimeNamespaceConfig } from '../zerops-runtime-registry'
import { ZEROPS_RUNTIME_SELECTION_MIGRATIONS, type ZeropsRuntimeSelectionCandidate } from '../zerops-runtime-selection'

const initial = {
	namespaceId: 'namespace',
	projectId: binding.trustedProjectId,
	proxyServiceId: binding.proxyServiceId,
	proxyBuildFromGit: 'https://github.com/example/platform',
	proxyBuildCommitSha: 'a'.repeat(40),
	approvedManifestJson: encodeProxyManifestJson({ apps: [] }),
	approvedProxyVersionId: 'initial-version',
}
const signal = () => AbortSignal.timeout(5000)

async function fixture(backend: 'sqlite' | 'postgres') {
	if (backend === 'postgres') {
		const f = await createPostgres('runtime_root')
		return { sql: f.db, db: createControlRepositories(f.db).registry, close: f.close }
	}
	const h = createHarness()
	for (const migration of ZEROPS_RUNTIME_SELECTION_MIGRATIONS) for (const sql of migration.statements) await h.d1.prepare(sql).run()
	return {
		sql: h.d1,
		db: h.repositories.registry,
		close: async () => {
			h.sqlite.close()
		},
	}
}

async function heads(sql: SqlDatabase) {
	return (await sql.prepare('SELECT * FROM zerops_proxy_approved_heads').all()).results
}

const backends: readonly ('sqlite' | 'postgres')[] = ['sqlite', 'postgres']
for (const backend of backends) {
	describe.skipIf(backend === 'postgres' && !hasPostgres)(`fixed runtime root on ${backend}`, () => {
		test('assembly and reads leave missing enrollment absent; explicit startup pins exact initial registration', async () => {
			const h = await fixture(backend)
			try {
				const namespaces = [structuredClone(initial)]
				const root = createZeropsRuntimeRegistry({ sql: h.sql, db: h.db, namespaces })
				namespaces[0].approvedProxyVersionId = 'caller-mutated-version'
				expect(await root.registry.resolveNamespace(initial.namespaceId, signal())).toEqual(initial)
				await expect(root.approvedHead(initial.namespaceId, signal())).rejects.toThrow()
				expect(await heads(h.sql)).toEqual([])
				await root.enrollNamespaces(signal())
				const original = await heads(h.sql)
				expect(original).toHaveLength(1)
				expect((await root.approvedHead(initial.namespaceId, signal()))?.proxyVersionId).toBe(initial.approvedProxyVersionId)
				await root.enrollNamespaces(signal())
				expect(await heads(h.sql)).toEqual(original)
				const changed = createZeropsRuntimeRegistry({ sql: h.sql, db: h.db, namespaces: [{ ...initial, approvedProxyVersionId: 'replacement' }] })
				await expect(changed.approvedHead(initial.namespaceId, signal())).rejects.toThrow()
				await expect(changed.enrollNamespaces(signal())).rejects.toThrow()
				expect(await heads(h.sql)).toEqual(original)
			} finally {
				await h.close()
			}
		})

		test('runtime routes use exact Source upstream lookup while classic routes need no candidate record', async () => {
			const h = await fixture(backend)
			const calls: unknown[] = []
			const candidate: ZeropsRuntimeSelectionCandidate = {
				placement: binding,
				trustedVersionId: 'trusted-version',
				generatedVersionId: 'generated-version',
				datasetId: 'dataset',
				generation: 'a'.repeat(64),
				sourceGeneration: 'b'.repeat(64),
				executionFence: 1,
				definitionSha256: 'c'.repeat(64),
				migrationSha256: 'd'.repeat(64),
			}
			const server = Bun.serve({
				hostname: '127.0.0.1',
				port: 0,
				async fetch(request) {
					expect(request.headers.get('authorization')).toBe('Bearer private-source-prepared-artifacts-key')
					expect(new URL(request.url).pathname).toBe('/private/zerops/prepared-artifacts/selected-upstream')
					calls.push(await request.json())
					return Response.json(candidate)
				},
			})
			try {
				await h.db.createDeploymentNamespace({
					id: initial.namespaceId,
					env: 'preview',
					provider: 'zerops',
					exclusiveAppId: null,
					providerTargetJson: JSON.stringify({
						provider: 'zerops',
						version: zeropsNamespaceTargetCodec.version,
						payload: zeropsNamespaceTargetCodec.encode({ projectId: initial.projectId, proxyServiceId: initial.proxyServiceId, ready: true }),
					}),
					state: 'ready',
				})
				const classic = compileFabrikaManifest(
					defineApp({
						id: 'classic',
						target: {
							platform: 'zerops',
							services: () => [{ hostname: 'classic', type: 'alpine/bun@1.3' }],
							proxy: { upstream: 'classic:3000', gates: { rules: [{ path: '/*', kind: 'human' }] } },
						},
					}),
					'preview',
					await createZeropsArtifactSourceDescriptor('zerops:\n  - setup: classic\n'),
				)
				for (const declared of [manifest, classic]) {
					await h.db.createApp({ id: declared.app.id, repoUrl: `github.com/example/${declared.app.id}` })
					await h.db.upsertAppEnv({
						appId: declared.app.id,
						env: 'preview',
						namespaceId: initial.namespaceId,
						domain: `${declared.app.id}.example.test`,
						provider: 'zerops',
						providerTargetJson: JSON.stringify({
							provider: 'zerops',
							version: zeropsStoredTargetCodec.version,
							payload: zeropsStoredTargetCodec.encode({ serviceId: `${declared.app.id}-service` }),
						}),
						providerArtifactJson: JSON.stringify({
							provider: 'zerops',
							version: zeropsArtifactCodec.version,
							payload: zeropsArtifactCodec.encode(declared),
						}),
					})
				}
				const routes: ProxyManifest = {
					apps: [
						{
							id: binding.appId,
							hosts: ['demo.example.test'],
							upstream: `${binding.runtimeRoles.trusted}:8080`,
							scheme: 'https',
							gates: { rules: [{ path: '/*', kind: 'human' }] },
						},
						{
							id: 'classic',
							hosts: ['classic.example.test'],
							upstream: 'classic:3000',
							scheme: 'https',
							gates: { rules: [{ path: '/*', kind: 'human' }] },
						},
					],
				}
				const root = createZeropsRuntimeRegistry({
					sql: h.sql,
					db: h.db,
					namespaces: [initial],
					source: new HttpZeropsPreparedArtifactClient({ baseUrl: server.url.origin, provisioningKey: 'private-source-prepared-artifacts-key' }),
				})
				expect(await root.registry.resolveSelectedCandidates(initial, routes, signal())).toEqual([candidate])
				expect(calls).toEqual([{ appId: binding.appId, env: 'preview', upstream: `${binding.runtimeRoles.trusted}:8080` }])
				await expect(root.registry.resolveSelectedCandidates(initial, { apps: [{ ...routes.apps[1], upstream: 'other:3000' }] }, signal())).rejects
					.toThrow()
				await expect(root.registry.resolveSelectedCandidates(initial, { apps: [{ ...routes.apps[1], id: 'unregistered' }] }, signal())).rejects.toThrow()
				expect(calls).toHaveLength(1)
				expect(await heads(h.sql)).toEqual([])
			} finally {
				server.stop(true)
				await h.close()
			}
		})

		test('native namespace provision and reconcile exclude retained managed coordinates before any cloud effects', async () => {
			const h = await fixture(backend)
			let nativeCalls = 0, checkpoints = 0
			const server = Bun.serve({
				hostname: '127.0.0.1',
				port: 0,
				fetch() {
					nativeCalls++
					return new Response('unavailable', { status: 503 })
				},
			})
			try {
				await createZeropsRuntimeRegistry({ sql: h.sql, db: h.db, namespaces: [initial] }).enrollNamespaces(signal())
				const env: Env = {
					DB: h.sql,
					REPOSITORIES: createControlRepositories(h.sql),
					ENVIRONMENT: 'stage',
					ASSETS: { fetch: async () => new Response() },
					RUN_LOGS: { put: async () => {}, get: async () => null, delete: async () => {} },
					DEPLOY_QUEUE: { send: async () => {} },
					WAIT_UNTIL: () => {},
					REPO_EVENTS: new FakeRepoSource(),
				}
				const provider = zeropsControlProvider(env, {
					FABRIKA_ZEROPS_CLIENT_ID: 'client',
					FABRIKA_ZEROPS_PROXY_BUILD_FROM_GIT: initial.proxyBuildFromGit,
					FABRIKA_ZEROPS_PROXY_IAM_URL: 'https://iam.example.test',
					FABRIKA_ZEROPS_PROXY_IAM_KEY: 'private-proxy-iam-key',
					FABRIKA_ZEROPS_ACCESS_TOKEN: 'private-native-token',
					FABRIKA_ZEROPS_API_BASE_URL: server.url.origin,
					FABRIKA_ZEROPS_SOURCE_URL: server.url.origin,
					FABRIKA_ZEROPS_SOURCE_RPC_KEY: 'private-source-mutation-transport-key',
				})
				if (provider.namespaces === undefined) throw new Error('missing namespace capabilities')
				const original = await heads(h.sql)
				for (const action of ['provision', 'reconcile']) {
					for (
						const coordinates of [
							{ id: initial.namespaceId, target: {} },
							{ id: 'project-alias', target: { projectId: initial.projectId } },
							{ id: 'proxy-alias', target: { proxyServiceId: initial.proxyServiceId } },
						]
					) {
						const input = {
							namespace: {
								id: coordinates.id,
								env: 'preview',
								target: { provider: 'zerops', version: zeropsNamespaceTargetCodec.version, payload: zeropsNamespaceTargetCodec.encode(coordinates.target) },
							},
							signal: signal(),
							events: {
								checkpoint: async () => {
									checkpoints++
								},
							},
						}
						await expect(action === 'provision' ? provider.namespaces.provision(input) : provider.namespaces.reconcile(input)).rejects.toThrow()
					}
				}
				expect(nativeCalls).toBe(0)
				expect(checkpoints).toBe(0)
				expect(await heads(h.sql)).toEqual(original)
				await h.sql.prepare("UPDATE zerops_proxy_approved_heads SET initial_namespace_json = 'corrupt'").run()
				await expect(
					provider.namespaces.provision({
						namespace: { id: 'unrelated', env: 'preview', target: { provider: 'zerops', version: zeropsNamespaceTargetCodec.version, payload: {} } },
						signal: signal(),
						events: {
							checkpoint: async () => {
								checkpoints++
							},
						},
					}),
				).rejects.toThrow()
				expect(nativeCalls).toBe(0)
			} finally {
				server.stop(true)
				await h.close()
			}
		})
	})
}

test('fixed namespace config rejects duplicate resources and credential-bearing build sources', () => {
	expect(zeropsRuntimeNamespaceConfig({})).toEqual([])
	for (
		const namespaces of [
			[initial, initial],
			[initial, { ...initial, namespaceId: 'other' }],
			[{ ...initial, proxyBuildFromGit: 'https://secret@example.test/repo' }],
		]
	) expect(() => zeropsRuntimeNamespaceConfig({ FABRIKA_CONTROL_ZEROPS_RUNTIME_NAMESPACES: JSON.stringify(namespaces) })).toThrow()
})

test('allocation read accepts exactly one project or operation identity', () => {
	const base = {
		bindingId: '00000000-0000-7000-8000-000000000001',
		revisionId: '00000000-0000-7000-8000-000000000002',
		revisionDigest: 'a'.repeat(64),
	}
	const project = { ...base, projectId: '00000000-0000-7000-8000-000000000003' }
	const operation = { ...base, operationId: '00000000-0000-7000-8000-000000000004' }
	expect(runtimeAllocationLookupSchema.parse(project)).toEqual(project)
	expect(runtimeAllocationLookupSchema.parse(operation)).toEqual(operation)
	for (const invalid of [base, { ...project, operationId: operation.operationId }, { ...operation, url: 'https://arbitrary.test' }]) {
		expect(runtimeAllocationLookupSchema.safeParse(invalid).success).toBe(false)
	}
})
