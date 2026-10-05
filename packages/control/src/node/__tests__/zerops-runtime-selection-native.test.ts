import type { SqlDatabase } from '@fabrika/platform'
import {
	compileFabrikaManifest,
	createZeropsArtifactSourceDescriptor,
	defineApp,
	zeropsArtifactCodec,
	zeropsNamespaceTargetCodec,
	zeropsStoredTargetCodec,
} from '@fabrika/provider-zerops'
import { PROXY_ARTIFACT_PATH } from '@fabrika/proxy-contract'
import { HttpZeropsPreparedArtifactClient } from '@fabrika/source-zerops/prepared-transport'
import { ZEROPS_SOURCE_PROXY_ARTIFACT_ORIGIN_PATH, ZEROPS_SOURCE_PROXY_ARTIFACT_PATH } from '@fabrika/source-zerops/probe-relay'
import { describe, expect, test } from 'bun:test'
import { buildHostedDefaultCaddyConfigJson } from '../../../../proxy/src/hosted-artifact'
import { createHarness } from '../../__tests__/helpers/harness'
import { createPostgres, hasPostgres } from '../../__tests__/helpers/postgres'
import { createControlRepositories } from '../../db'
import { compileNamespaceProxyManifest } from '../zerops-proxy'
import { createZeropsRuntimeRegistry } from '../zerops-runtime-registry'
import { parseZeropsSelectionManifest, ZEROPS_RUNTIME_SELECTION_MIGRATIONS } from '../zerops-runtime-selection'
import {
	createZeropsNativeRuntimeSelection,
	parseZeropsNativeRuntimeSelectionBridges,
	type ZeropsNativeRuntimeSelectionOptions,
} from '../zerops-runtime-selection-native'
import { fixture as nativeFixture } from './zerops-runtime-selection.test'

const bridge = {
	namespaceId: 'registered-namespace',
	projectId: 'registered-project',
	proxyServiceId: 'registered-proxy',
	sourceUrl: 'http://registered-source:3000',
	sourceServiceId: 'registered-source',
	relayKey: 'separate-source-relay-key-'.repeat(2),
	candidateProbeKey: 'separate-trusted-probe-key-'.repeat(2),
}

test('native selection bridge enrollment rejects namespace/resource aliases and a foreign project for the same Source service', () => {
	for (
		const alias of [
			{ ...bridge, proxyServiceId: 'other-proxy' },
			{ ...bridge, namespaceId: 'other-namespace' },
			{ ...bridge, namespaceId: 'other-namespace', proxyServiceId: 'other-proxy', projectId: 'foreign-project' },
		]
	) expect(() => parseZeropsNativeRuntimeSelectionBridges([bridge, alias])).toThrow('invalid private runtime bridge registration')
})

test('native selection bridge enrollment refuses relay credentials that overlap candidate authority in any registered scope', () => {
	expect(() => parseZeropsNativeRuntimeSelectionBridges([{ ...bridge, relayKey: bridge.candidateProbeKey }])).toThrow()
	expect(() =>
		parseZeropsNativeRuntimeSelectionBridges([bridge, {
			...bridge,
			namespaceId: 'other-namespace',
			proxyServiceId: 'other-proxy',
			candidateProbeKey: bridge.relayKey,
		}])
	).toThrow()
})

test('native selection bridge enrollment accepts fixed project-local coordinates and refuses caller-selected paths or URL credentials', () => {
	expect(parseZeropsNativeRuntimeSelectionBridges([bridge])).toEqual([bridge])
	for (
		const sourceUrl of [
			'http://secret@registered-source:3000',
			'http://registered-source:3000/arbitrary',
			'http://registered-source:3000/?target=foreign',
		]
	) {
		expect(() => parseZeropsNativeRuntimeSelectionBridges([{ ...bridge, sourceUrl }])).toThrow()
	}
	expect(() => parseZeropsNativeRuntimeSelectionBridges([{ ...bridge, target: 'http://foreign:8080' }])).toThrow()
})

async function sqlite() {
	const fixture = createHarness()
	for (const migration of ZEROPS_RUNTIME_SELECTION_MIGRATIONS) for (const text of migration.statements) await fixture.d1.prepare(text).run()
	return { db: fixture.d1, close: async () => fixture.sqlite.close() }
}

for (
	const [name, enabled, database] of [['SQLite', true, sqlite], ['Postgres', hasPostgres, () => createPostgres('native_writer')]] satisfies Array<[
		string,
		boolean,
		() => Promise<{ db: SqlDatabase; close(): Promise<void> }>,
	]>
) {
	describe.skipIf(!enabled)(`native shared writer factory on ${name} with Source/native HTTP mocks`, () => {
		test('classic writer uses actual registry and proof clients; bad baked identity retains custody and restart never repeats writes', async () => {
			const db = await database()
			let source: ReturnType<typeof Bun.serve> | undefined
			try {
				const native = await nativeFixture(db.db), repositories = createControlRepositories(db.db), signal = new AbortController().signal
				const descriptor = await createZeropsArtifactSourceDescriptor('zerops:\n  - setup: app\n')
				await repositories.registry.createDeploymentNamespace({
					id: 'namespace',
					env: 'preview',
					provider: 'zerops',
					state: 'ready',
					exclusiveAppId: null,
					providerTargetJson: JSON.stringify({
						provider: 'zerops',
						version: zeropsNamespaceTargetCodec.version,
						payload: zeropsNamespaceTargetCodec.encode({
							projectId: native.namespace.projectId,
							proxyServiceId: native.namespace.proxyServiceId,
							ready: true,
						}),
					}),
				})
				for (const declared of parseZeropsSelectionManifest(native.namespace.approvedManifestJson).apps) {
					const hostname = declared.upstream.split(':')[0]
					if (!hostname) throw new Error('classic upstream hostname missing')
					await repositories.registry.createApp({ id: declared.id, repoUrl: `github.com/example/${declared.id}` })
					const manifest = compileFabrikaManifest(
						defineApp({
							id: declared.id,
							target: {
								platform: 'zerops',
								services: () => [{ hostname, type: 'alpine/bun@1.3' }],
								proxy: { upstream: declared.upstream, gates: declared.gates },
							},
						}),
						'preview',
						descriptor,
					)
					await repositories.registry.upsertAppEnv({
						appId: declared.id,
						env: 'preview',
						namespaceId: 'namespace',
						domain: declared.hosts[0],
						provider: 'zerops',
						providerTargetJson: JSON.stringify({
							provider: 'zerops',
							version: zeropsStoredTargetCodec.version,
							payload: zeropsStoredTargetCodec.encode({ serviceId: `${declared.id}-service` }),
						}),
						providerArtifactJson: JSON.stringify({
							provider: 'zerops',
							version: zeropsArtifactCodec.version,
							payload: zeropsArtifactCodec.encode(manifest),
						}),
					})
				}
				const api: ZeropsNativeRuntimeSelectionOptions['api'] = {
					...native.nativeApi,
					getService: async (input: Parameters<typeof native.nativeApi.getService>[0]) =>
						input.serviceId === 'recorded-source'
							? {
								id: 'recorded-source',
								name: 'source',
								projectId: native.namespace.projectId,
								status: 'ACTIVE' satisfies 'ACTIVE',
								activeAppVersionId: 'source-version',
							}
							: native.nativeApi.getService(input),
					getAppVersion: async (input: Parameters<typeof native.nativeApi.getAppVersion>[0]) =>
						input.appVersionId === 'source-version'
							? { id: 'source-version', serviceStackId: 'recorded-source', projectId: native.namespace.projectId, status: 'ACTIVE' satisfies 'ACTIVE' }
							: native.nativeApi.getAppVersion(input),
				}
				let wrongCommit = true, artifactReads = 0
				source = Bun.serve({
					hostname: '127.0.0.1',
					port: 0,
					async fetch(request) {
						expect(request.headers.get('authorization')).toBe(`Bearer ${bridge.relayKey}`)
						const path = new URL(request.url).pathname
						const coordinates = {
							namespaceId: 'namespace',
							projectId: native.namespace.projectId,
							proxyServiceId: native.namespace.proxyServiceId,
							proxyVersionId: native.active(),
						}
						const body: unknown = await request.json()
						expect(body).toEqual(coordinates)
						const envelope = { sourceServiceId: 'recorded-source', ...coordinates }
						if (path === ZEROPS_SOURCE_PROXY_ARTIFACT_ORIGIN_PATH) return Response.json({ ...envelope, origin: 'http://proxy:8081' })
						if (path === ZEROPS_SOURCE_PROXY_ARTIFACT_PATH) {
							artifactReads++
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
						throw new Error(`unexpected native factory Source path ${path}; ${PROXY_ARTIFACT_PATH} must stay behind the relay`)
					},
				})
				const client = new HttpZeropsPreparedArtifactClient({ baseUrl: source.url.origin, provisioningKey: 'separate-prepared-artifact-key-'.repeat(2) })
				const registry = createZeropsRuntimeRegistry({ sql: db.db, db: repositories.registry, namespaces: [native.namespace], source: client })
				const options = {
					sql: db.db,
					api,
					registry: registry.registry,
					source: client,
					iam: native.options.iam,
					bridges: [{
						...bridge,
						namespaceId: 'namespace',
						projectId: native.namespace.projectId,
						proxyServiceId: native.namespace.proxyServiceId,
						sourceServiceId: 'recorded-source',
						sourceUrl: source.url.origin,
					}],
					forbiddenKeys: ['separate-prepared-artifact-key-'.repeat(2)],
				}
				const selection = createZeropsNativeRuntimeSelection(options)
				const input = { namespaceId: 'namespace', wait: 'active' } satisfies Parameters<typeof selection.proxyWriter.syncNamespace>[0]
				const compile = () => compileNamespaceProxyManifest(repositories.registry, 'namespace')
				expect(() =>
					createZeropsNativeRuntimeSelection({ ...options, bridges: options.bridges.map(bridge => ({ ...bridge, relayKey: native.options.iam.key })) })
				)
					.toThrow('separate credentials')
				const unregistered = createZeropsNativeRuntimeSelection({
					...options,
					bridges: options.bridges.map(bridge => ({ ...bridge, namespaceId: 'foreign-namespace' })),
				})
				await expect(unregistered.proxyWriter.syncNamespace(input, compile, signal)).rejects.toThrow('private proxy artifact bridge is unavailable')
				expect(await selection.approvedHead('namespace', native.namespace.proxyServiceId, signal)).toBeNull()
				expect(native.writes).toEqual([])
				expect((await selection.proxyWriter.syncNamespace(input, compile, signal)).state).toBe('unknown')
				expect(artifactReads).toBe(1)
				expect(native.writes).toHaveLength(4)
				expect((await selection.approvedHead('namespace', native.namespace.proxyServiceId, signal))?.generation).toBe(0)
				const writes = [...native.writes]
				await expect(selection.admission.claim('namespace', native.namespace.proxyServiceId, 'other-native-writer')).rejects.toThrow('admission conflict')
				wrongCommit = false
				const restarted = createZeropsNativeRuntimeSelection(options)
				expect((await restarted.proxyWriter.inspectNamespace('namespace', signal))?.state).toBe('selected')
				expect(native.writes).toEqual(writes)
				expect((await restarted.approvedHead('namespace', native.namespace.proxyServiceId, signal))?.generation).toBe(1)
				expect(await restarted.admission.current('namespace', native.namespace.proxyServiceId)).toBeNull()
			} finally {
				source?.stop(true)
				await db.close()
			}
		})
	})
}
