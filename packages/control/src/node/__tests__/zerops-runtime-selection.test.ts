import { type SqlDatabase, SqlDeployLocks, type SqlStatement } from '@fabrika/platform'
import {
	createZeropsApi,
	finalizeZeropsRuntimePreviewPlacement,
	ZEROPS_NAMESPACE_IAM_ISSUER_VARIABLE,
	ZEROPS_NAMESPACE_IAM_KEY_VARIABLE,
	zeropsArtifactCodec,
	zeropsNamespaceTargetCodec,
	zeropsStoredTargetCodec,
} from '@fabrika/provider-zerops'
import { encodeProxyManifestJson, FABRIKA_PROXY_MANIFEST_JSON, parseProxyManifestJson, type ProxyManifest } from '@fabrika/proxy-contract'
import { afterEach, describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { binding, manifest } from '../../../../provider-zerops/src/__tests__/runtime-placement-fixture'
import { buildCaddyConfig } from '../../../../proxy/src/caddy'
import { createHarness } from '../../__tests__/helpers/harness'
import { createPostgres, hasPostgres } from '../../__tests__/helpers/postgres'
import { NamespaceEffectRepository } from '../../db/namespace-effects'
import { ControlRegistryRepository } from '../../db/registry'
import { compileNamespaceProxyManifest, syncZeropsProxy } from '../zerops-proxy'
import {
	createZeropsProxyHeadCustody,
	createZeropsProxyWriter,
	createZeropsRuntimeSelection,
	parseZeropsRuntimeSelectionCandidate,
	ZEROPS_RUNTIME_SELECTION_MIGRATIONS,
	type ZeropsRuntimeSelectionCandidate,
	type ZeropsRuntimeSelectionOptions,
	type ZeropsRuntimeSelectionRequest,
	zeropsSelectionDigest,
} from '../zerops-runtime-selection'
import { createZeropsRuntimeSelectionHandler, ZEROPS_RUNTIME_SELECTION_PATH } from '../zerops-runtime-selection-transport'

const priorManifest: ProxyManifest = {
	apps: [
		{
			id: 'demo',
			hosts: ['demo.example.test'],
			upstream: 'demotrustedprevious:8080',
			scheme: 'https',
			gates: { rules: [{ path: '/healthz', kind: 'public' }, { path: '/*', kind: 'human' }] },
		},
		{ id: 'other', hosts: ['other.example.test'], upstream: 'otherhealthy:8080', scheme: 'https', gates: { rules: [{ path: '/*', kind: 'human' }] } },
	],
}
const priorJson = encodeProxyManifestJson(priorManifest)
const candidate: ZeropsRuntimeSelectionCandidate = {
	placement: binding,
	trustedVersionId: 'trusted-version',
	generatedVersionId: 'generated-version',
	datasetId: '00000000-0000-7000-8000-000000000001',
	generation: 'b'.repeat(64),
	sourceGeneration: 'c'.repeat(64),
	executionFence: 1,
	definitionSha256: 'd'.repeat(64),
	migrationSha256: 'e'.repeat(64),
}
const request: ZeropsRuntimeSelectionRequest = {
	operationId: 'selection1',
	namespaceId: 'namespace',
	appId: 'demo',
	env: 'preview',
	revisionId: 'revision1',
	sourceGeneration: candidate.sourceGeneration,
	migrationSha256: candidate.migrationSha256,
	expectedManifestSha256: zeropsSelectionDigest(priorJson),
	expectedProxyVersionId: 'proxy-previous',
}
const cleanup: Array<() => Promise<void> | void> = []
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close()
})

async function sqlite(): Promise<SqlDatabase> {
	const h = createHarness()
	cleanup.push(() => h.sqlite.close())
	await installSQLiteCustody(h.d1)
	return h.d1
}
async function installSQLiteCustody(sql: SqlDatabase) {
	for (const migration of ZEROPS_RUNTIME_SELECTION_MIGRATIONS) for (const statement of migration.statements) await sql.prepare(statement).run()
}
async function postgres(): Promise<SqlDatabase> {
	const h = await createPostgres('zerops_selection')
	cleanup.push(() => h.close())
	return h.db
}
function loseSqlResult(db: SqlDatabase, matches: (text: string, values: readonly unknown[]) => boolean, committed: boolean): SqlDatabase {
	let lose = true
	const originals = new WeakMap<SqlStatement, SqlStatement>()
	function wrap(statement: SqlStatement, text: string, values: readonly unknown[]): SqlStatement {
		const wrapped: SqlStatement = {
			bind: (...parameters) => wrap(statement.bind(...parameters), text, parameters),
			first: <T>() => statement.first<T>(),
			all: <T>() => statement.all<T>(),
			run: async () => {
				if (lose && matches(text, values)) {
					lose = false
					if (committed) await statement.run()
					throw new Error('simulated lost SQL persistence response')
				}
				return statement.run()
			},
		}
		originals.set(wrapped, statement)
		return wrapped
	}
	return {
		prepare: text => wrap(db.prepare(text), text, []),
		batch: statements =>
			db.batch(statements.map(statement => {
				const original = originals.get(statement)
				if (original === undefined) throw new Error('foreign statement in fault-injection batch')
				return original
			})),
	}
}
export async function fixture(
	sql: SqlDatabase,
	selectedCandidate: ZeropsRuntimeSelectionCandidate = candidate,
	initialManifest: ProxyManifest = priorManifest,
	enroll = true,
) {
	const candidate = selectedCandidate, binding = candidate.placement, priorManifest = initialManifest
	const priorJson = encodeProxyManifestJson(priorManifest)
	const namespace = {
		namespaceId: 'namespace',
		projectId: binding.trustedProjectId,
		proxyServiceId: binding.proxyServiceId,
		proxyBuildFromGit: `https://github.com/example/public-proxy#${'f'.repeat(40)}`,
		proxyBuildCommitSha: 'f'.repeat(40),
		approvedManifestJson: priorJson,
		approvedProxyVersionId: 'proxy-previous',
	}
	const registry = new ControlRegistryRepository(sql)
	if (await registry.getDeploymentNamespace(namespace.namespaceId) === null) {
		await registry.createDeploymentNamespace({
			id: namespace.namespaceId,
			env: 'preview',
			provider: 'zerops',
			exclusiveAppId: null,
			state: 'ready',
			providerTargetJson: JSON.stringify({
				provider: 'zerops',
				version: zeropsNamespaceTargetCodec.version,
				payload: {
					projectId: namespace.projectId,
					proxyServiceId: namespace.proxyServiceId,
					ready: true,
				},
			}),
		})
	}
	if (enroll) await createZeropsProxyHeadCustody(sql).enroll(namespace, new AbortController().signal)
	const entries = [
		{ id: 'env-manifest', key: FABRIKA_PROXY_MANIFEST_JSON, content: priorJson, serviceStackId: binding.proxyServiceId },
		{ id: 'env-issuer', key: ZEROPS_NAMESPACE_IAM_ISSUER_VARIABLE, content: 'https://old-iam.example.test', serviceStackId: binding.proxyServiceId },
		{ id: 'env-key', key: ZEROPS_NAMESPACE_IAM_KEY_VARIABLE, content: 'old-private-key', serviceStackId: binding.proxyServiceId },
		{ id: 'env-session-owner', key: 'FABRIKA_PROXY_SESSION_OWNER_JSON', content: 'null', serviceStackId: binding.proxyServiceId },
	]
	const processes = new Map<string, { id: string; actionName: string; serviceStackId: string; status: string; appVersionId?: string }>()
	const versions = new Map([
		['proxy-previous', {
			id: 'proxy-previous',
			projectId: namespace.projectId,
			serviceStackId: namespace.proxyServiceId,
			status: 'ACTIVE',
			sequence: 1,
		}],
		[candidate.trustedVersionId, {
			id: candidate.trustedVersionId,
			projectId: binding.trustedProjectId,
			serviceStackId: binding.allocation.trustedServiceId,
			status: 'ACTIVE',
			sequence: 1,
		}],
		[candidate.generatedVersionId, {
			id: candidate.generatedVersionId,
			projectId: binding.executionProjectId,
			serviceStackId: binding.allocation.generatedServiceId,
			status: 'ACTIVE',
			sequence: 1,
		}],
	])
	let nativeCounter = 0, bakedManifest = priorJson, activeVersion = 'proxy-previous'
	let bakedCaddy = buildCaddyConfig(priorManifest, { authUpstream: '127.0.0.1:18080' })
	let healthy = true, probeVerified = true, lose: string | null = null, failPoll = false, candidateUnknown = false
	let mutateBeforeManifest: (() => void) | null = null
	const writes: Array<{ method: string; path: string; key?: string }> = []
	const pollIds: string[] = []
	let probes = 0, artifactReads = 0
	async function custody() {
		const owner = await sql.prepare('SELECT operation_id FROM zerops_proxy_write_admission WHERE proxy_service_id = ?').bind(namespace.proxyServiceId)
			.first<{ operation_id: string }>()
		const row = await sql.prepare('SELECT state_json FROM zerops_runtime_selections WHERE operation_id = ?').bind(
			owner?.operation_id ?? request.operationId,
		).first<
			{ state_json: string }
		>()
		return z.object({ pending: z.object({ kind: z.string(), receipt: z.object({ id: z.string() }).passthrough().nullable() }).nullable() }).parse(
			JSON.parse(row?.state_json ?? 'null'),
		)
	}
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		async fetch(req) {
			const url = new URL(req.url), path = url.pathname, method = req.method
			expect(req.headers.get('authorization')).toBe('Bearer private-native-token')
			if (method === 'GET') {
				if (path === `/service-stack/${namespace.proxyServiceId}`) {
					return Response.json({
						id: namespace.proxyServiceId,
						name: 'proxy',
						projectId: namespace.projectId,
						status: 'ACTIVE',
						activeAppVersion: { id: activeVersion },
						subdomainAccess: true,
					})
				}
				if (path === `/service-stack/${namespace.proxyServiceId}/env`) return Response.json({ items: entries })
				if (path.startsWith('/process/')) {
					const processId = path.slice('/process/'.length)
					pollIds.push(processId)
					// The caller has persisted the receipt before the first native poll.
					expect((await custody()).pending?.receipt?.id).toBe(processId)
					if (failPoll) return Response.json({ error: { code: 'readUnavailable', message: 'private-native-token' } }, { status: 503 })
					const process = processes.get(processId)
					return Response.json({ ...process, ...(process?.appVersionId === undefined ? {} : { appVersion: { id: process.appVersionId } }) })
				}
				if (path.startsWith('/app-version/')) return Response.json(versions.get(path.slice('/app-version/'.length)))
				if (path.endsWith('/app-version')) return Response.json({ list: [versions.get(activeVersion)], totalCount: 1 })
			}
			if (method === 'PUT' && path.endsWith('/trigger-pipeline')) {
				expect((await custody()).pending).toEqual({ kind: 'trigger', receipt: null })
				writes.push({ method, path })
				const body: unknown = await req.json()
				expect(body).toEqual({ buildFromGit: namespace.proxyBuildFromGit, zeropsSetup: 'proxy' })
				const parsed = parseProxyManifestJson(entries[0].content)
				if (parsed === null) throw new Error('invalid fixture manifest')
				bakedManifest = entries[0].content
				bakedCaddy = buildCaddyConfig(parsed, { authUpstream: '127.0.0.1:18080' })
				const previous = versions.get(activeVersion)
				if (previous) previous.status = 'BACKUP'
				activeVersion = nativeCounter >= 4 ? 'proxy-selected-next' : 'proxy-selected'
				versions.set(activeVersion, {
					id: activeVersion,
					serviceStackId: namespace.proxyServiceId,
					projectId: namespace.projectId,
					status: 'ACTIVE',
					sequence: 2,
				})
				const process = {
					id: `process-${++nativeCounter}`,
					actionName: 'stack.build',
					serviceStackId: namespace.proxyServiceId,
					appVersionId: activeVersion,
					status: 'FINISHED',
				}
				processes.set(process.id, process)
				if (lose === 'trigger') return new Response('lost private-native-token receipt')
				return Response.json({ process: { ...process, appVersion: { id: activeVersion } } })
			}
			if ((method === 'PUT' && path.startsWith('/user-data/')) || (method === 'POST' && path.endsWith('/user-data'))) {
				const body = z.object({ key: z.string(), content: z.string(), sensitive: z.literal(true) }).strict().parse(await req.json())
				const pending = (await custody()).pending
				expect(pending?.receipt).toBeNull()
				expect(pending?.kind).toBe(
					body.key === FABRIKA_PROXY_MANIFEST_JSON ? 'manifest' : body.key === ZEROPS_NAMESPACE_IAM_ISSUER_VARIABLE
						? 'issuer'
						: body.key === 'FABRIKA_PROXY_SESSION_OWNER_JSON'
						? 'session-owner'
						: 'iam-key',
				)
				writes.push({ method, path, key: body.key })
				const entry = method === 'PUT' ? entries.find(entry => entry.id === path.slice('/user-data/'.length)) : undefined
				if (entry !== undefined) {
					expect(entry.key).toBe(body.key)
					entry.content = body.content
				} else entries.push({ id: `env-created-${nativeCounter}`, key: body.key, content: body.content, serviceStackId: namespace.proxyServiceId })
				const process = {
					id: `process-${++nativeCounter}`,
					actionName: 'stack.updateUserData',
					serviceStackId: namespace.proxyServiceId,
					status: 'FINISHED',
				}
				processes.set(process.id, process)
				if (lose === body.key) return new Response('lost private-native-token receipt')
				return Response.json(process)
			}
			return Response.json({ error: { code: 'unexpected', message: path } }, { status: 500 })
		},
	})
	cleanup.push(() => server.stop(true))
	const nativeApi = createZeropsApi({ token: 'private-native-token', baseUrl: server.url.origin })
	const options: ZeropsRuntimeSelectionOptions = {
		sql,
		api: nativeApi,
		registry: {
			resolveNamespace: async () => structuredClone(namespace),
			resolveCandidate: async () => structuredClone(candidate),
			resolveSelectedCandidates: async (_namespace, routes) =>
				routes.apps.some(app => app.id === 'demo' && app.upstream === `${binding.runtimeRoles.trusted}:8080`) ? [structuredClone(candidate)] : [],
		},
		iam: { issuer: 'https://iam.example.test', key: 'private-iam-key-at-least-32-characters' },
		sleep: async () => {},
		probe: {
			probe: async input => {
				probes++
				expect(input.maxCalls).toBe(32)
				expect(input.candidate).toEqual(candidate)
				if (mutateBeforeManifest && writes.length === 2) {
					mutateBeforeManifest()
					mutateBeforeManifest = null
				}
				return {
					state: candidateUnknown ? 'unknown' : healthy ? 'healthy' : 'unhealthy',
					candidateSha256: input.candidateSha256,
					kernelHealthy: healthy,
					generatedHealthy: healthy,
					registrationEnabled: healthy,
				}
			},
			inspectProxy: async input => {
				artifactReads++
				expect(bakedCaddy.admin).toEqual({ disabled: true })
				const parsed = parseProxyManifestJson(input.manifestJson)
				if (parsed === null) throw new Error('invalid expected artifact')
				const matches = JSON.stringify(bakedCaddy) === JSON.stringify(buildCaddyConfig(parsed, { authUpstream: '127.0.0.1:18080' }))
				return {
					state: probeVerified && matches && bakedManifest === input.manifestJson ? 'verified' : 'unknown',
					proxyVersionId: activeVersion,
					manifestSha256: zeropsSelectionDigest(bakedManifest),
					proxyBuildCommitSha: namespace.proxyBuildCommitSha,
				}
			},
		},
	}
	return {
		sql,
		options,
		nativeApi,
		namespace,
		entries,
		versions,
		processes,
		writes,
		pollIds,
		selection: () => createZeropsRuntimeSelection(options),
		classic: () =>
			createZeropsProxyWriter({
				sql,
				api: options.api,
				registry: options.registry,
				iam: options.iam,
				inspectProxy: options.probe.inspectProxy,
				probeSelected: async input => {
					const selected = await options.registry.resolveSelectedCandidates(input.namespace, input.manifest, input.signal)
					for (const candidate of selected) {
						const proof = await options.probe.probe({
							candidate,
							candidateSha256: zeropsSelectionDigest(JSON.stringify(candidate)),
							maxCalls: 32,
							signal: input.signal,
						})
						if (proof.state !== 'healthy') throw new Error('selected runtime unhealthy')
					}
				},
				sleep: options.sleep,
			}),
		active: () => activeVersion,
		baked: () => bakedManifest,
		probes: () => probes,
		artifactReads: () => artifactReads,
		setHealthy: (value: boolean) => {
			healthy = value
		},
		setUnknownProbe: () => {
			candidateUnknown = true
		},
		setArtifactProof: (value: boolean) => {
			probeVerified = value
		},
		lose: (key: string) => {
			lose = key
		},
		failPoll: (value: boolean) => {
			failPoll = value
		},
		mutatePredecessor: () => {
			mutateBeforeManifest = () => {
				entries[0].content = encodeProxyManifestJson({ apps: [...priorManifest.apps].reverse() })
			}
		},
	}
}

for (
	const [name, enabled, database] of [['SQLite', true, sqlite], ['Postgres', hasPostgres, postgres]] satisfies Array<
		[string, boolean, () => Promise<SqlDatabase>]
	>
) {
	describe.skipIf(!enabled)(`Zerops selection with real ${name} custody and native HTTP`, () => {
		test('session-owner cleanup retains an unknown receipt and cannot be repeated after restart', async () => {
			const f = await fixture(await database())
			const sessionOwner = f.entries.find(entry => entry.key === 'FABRIKA_PROXY_SESSION_OWNER_JSON')
			if (sessionOwner === undefined) throw new Error('missing session owner fixture')
			sessionOwner.content = '{"appId":"former-owner"}'
			f.lose('FABRIKA_PROXY_SESSION_OWNER_JSON')
			expect((await f.selection().select(request, new AbortController().signal)).state).toBe('unknown')
			const writes = [...f.writes]
			expect(writes).toHaveLength(1)
			expect(writes[0]?.key).toBe('FABRIKA_PROXY_SESSION_OWNER_JSON')
			expect((await f.selection().select(request, new AbortController().signal)).state).toBe('unknown')
			expect(f.writes).toEqual(writes)
		})
		test('healthy cutover preserves other apps and gate/host metadata, confirms exact ACTIVE version and replays receipts without effects', async () => {
			const f = await fixture(await database())
			const selected = await f.selection().select(request, new AbortController().signal)
			expect(selected.state).toBe('selected')
			expect(selected.proxyVersionId).toBe('proxy-selected')
			expect(selected.retainPredecessor).toBe(true)
			const expected = { apps: priorManifest.apps.map(app => app.id === 'demo' ? { ...app, upstream: `${binding.runtimeRoles.trusted}:8080` } : app) }
			expect(parseProxyManifestJson(f.baked())).toEqual(expected)
			expect(f.versions.get('proxy-previous')?.status).toBe('BACKUP')
			expect(f.versions.get('trusted-version')?.status).toBe('ACTIVE')
			expect(f.writes.map(write => write.key ?? 'trigger')).toEqual([
				ZEROPS_NAMESPACE_IAM_ISSUER_VARIABLE,
				ZEROPS_NAMESPACE_IAM_KEY_VARIABLE,
				FABRIKA_PROXY_MANIFEST_JSON,
				'trigger',
			])
			expect(f.probes()).toBeGreaterThan(1)
			expect(f.artifactReads()).toBe(1)
			const priorWrites = [...f.writes]
			expect(await f.selection().select(request, new AbortController().signal)).toEqual(selected)
			expect(await f.selection().inspect(request, new AbortController().signal)).toEqual(selected)
			expect(f.writes).toEqual(priorWrites)
			const stored = await f.sql.prepare('SELECT intent_json, state_json FROM zerops_runtime_selections').all()
			expect(JSON.stringify(stored)).not.toContain('private-iam-key')
			expect(JSON.stringify(stored)).not.toContain('private-native-token')
		})

		test('unhealthy/unknown candidate leaves the previous live route/version intact with no writes', async () => {
			const f = await fixture(await database())
			f.setHealthy(false)
			await expect(f.selection().select(request, new AbortController().signal)).rejects.toThrow('predecessor retained')
			expect(f.writes).toEqual([])
			expect(f.active()).toBe('proxy-previous')
			expect(f.entries[0].content).toBe(priorJson)
			f.setHealthy(true)
			f.setUnknownProbe()
			await expect(f.selection().select(request, new AbortController().signal)).rejects.toThrow('predecessor retained')
			expect(f.writes).toEqual([])
		})

		test('wrong expected full manifest or app/env/revision/generation/migration is refused before external effects', async () => {
			const f = await fixture(await database())
			for (
				const changed of [
					{ expectedManifestSha256: '0'.repeat(64) },
					{ expectedProxyVersionId: 'trusted-version' },
					{ appId: 'other' },
					{ env: 'other' },
					{ revisionId: 'other' },
					{ sourceGeneration: '0'.repeat(64) },
					{ migrationSha256: '0'.repeat(64) },
				]
			) await expect(f.selection().select({ ...request, ...changed }, new AbortController().signal)).rejects.toThrow()
			expect(f.writes).toEqual([])
		})

		test('predecessor is read again immediately before manifest dispatch; changed live manifest cannot be overwritten', async () => {
			const f = await fixture(await database())
			f.mutatePredecessor()
			expect((await f.selection().select(request, new AbortController().signal)).state).toBe('unknown')
			expect(f.writes.map(write => write.key)).toEqual([ZEROPS_NAMESPACE_IAM_ISSUER_VARIABLE, ZEROPS_NAMESPACE_IAM_KEY_VARIABLE])
			expect(f.active()).toBe('proxy-previous')
		})

		test('candidate health lost after manifest synchronization prevents the build trigger and preserves the running predecessor', async () => {
			const f = await fixture(await database())
			const native = f.options.api
			const options = {
				...f.options,
				api: {
					...native,
					updateServiceEnvProcess: async (input: Parameters<typeof native.updateServiceEnvProcess>[0]) => {
						const process = await native.updateServiceEnvProcess(input)
						if (input.key === FABRIKA_PROXY_MANIFEST_JSON) f.setHealthy(false)
						return process
					},
				},
			}
			expect((await createZeropsRuntimeSelection(options).select(request, new AbortController().signal)).state).toBe('unknown')
			expect(f.writes).toHaveLength(3)
			expect(f.active()).toBe('proxy-previous')
			expect(f.baked()).toBe(priorJson)
			f.setHealthy(true)
			expect((await f.selection().select(request, new AbortController().signal)).state).toBe('selected')
			expect(f.writes.filter(write => write.key === FABRIKA_PROXY_MANIFEST_JSON)).toHaveLength(1)
		})

		test('restart resumes a persisted env process without repeating its native PUT', async () => {
			const f = await fixture(await database())
			f.failPoll(true)
			expect((await f.selection().select(request, new AbortController().signal)).state).toBe('unknown')
			expect(f.writes).toHaveLength(1)
			f.failPoll(false)
			expect((await f.selection().select(request, new AbortController().signal)).state).toBe('selected')
			expect(f.writes.filter(write => write.key === ZEROPS_NAMESPACE_IAM_ISSUER_VARIABLE)).toHaveLength(1)
		})

		test('required IAM credential creation uses a persisted native create receipt and unknown creation never retries', async () => {
			const f = await fixture(await database())
			f.entries.splice(2, 1)
			f.lose(ZEROPS_NAMESPACE_IAM_KEY_VARIABLE)
			expect((await f.selection().select(request, new AbortController().signal)).state).toBe('unknown')
			const writes = [...f.writes]
			expect(writes[1]?.method).toBe('POST')
			expect(writes[1]?.path).toBe(`/service-stack/${namespaceProxy()}/user-data`)
			expect((await f.selection().select(request, new AbortController().signal)).state).toBe('unknown')
			expect(f.writes).toEqual(writes)
			expect(f.active()).toBe('proxy-previous')
		})

		test('a lost receipt persistence result cannot cause a second native write, before or after SQL commit', async () => {
			for (const committed of [false, true]) {
				const db = await database()
				const f = await fixture(db)
				const sql = loseSqlResult(db, (text, values) => {
					const state: unknown = typeof values[0] === 'string' && text.startsWith('UPDATE zerops_runtime_selections') ? JSON.parse(values[0]) : null
					return z.object({ pending: z.object({ receipt: z.object({ id: z.string() }).passthrough() }) }).safeParse(state).success
				}, committed)
				const selection = createZeropsRuntimeSelection({ ...f.options, sql })
				expect((await selection.select(request, new AbortController().signal)).state).toBe('unknown')
				expect(f.writes).toHaveLength(1)
				const result = await f.selection().select(request, new AbortController().signal)
				expect(result.state).toBe(committed ? 'selected' : 'unknown')
				expect(f.writes.filter(write => write.key === ZEROPS_NAMESPACE_IAM_ISSUER_VARIABLE)).toHaveLength(1)
			}
		})

		test('known trigger/version receipts survive restart; inspection completes through read-only reconciliation', async () => {
			const f = await fixture(await database())
			const native = f.options.api
			const options = {
				...f.options,
				api: {
					...native,
					triggerPipeline: async (input: Parameters<typeof native.triggerPipeline>[0]) => {
						const started = await native.triggerPipeline(input)
						f.failPoll(true)
						return started
					},
				},
			}
			expect((await createZeropsRuntimeSelection(options).select(request, new AbortController().signal)).state).toBe('unknown')
			const writes = [...f.writes]
			f.failPoll(false)
			expect((await f.selection().inspect(request, new AbortController().signal)).state).toBe('selected')
			expect(f.writes).toEqual(writes)
		})

		test('a version discovered through the known process is persisted before native app-version polling', async () => {
			const f = await fixture(await database())
			const native = f.options.api
			let verified = false
			const options = {
				...f.options,
				api: {
					...native,
					triggerPipeline: async (input: Parameters<typeof native.triggerPipeline>[0]) => {
						const process = await native.triggerPipeline(input)
						if (process === null) return null
						const { appVersionId: _version, ...receipt } = process
						return receipt
					},
					getAppVersion: async (input: Parameters<typeof native.getAppVersion>[0]) => {
						if (input.appVersionId === 'proxy-selected') {
							const row = await f.sql.prepare('SELECT state_json FROM zerops_runtime_selections WHERE operation_id = ?').bind(request.operationId).first<
								{ state_json: string }
							>()
							const state = z.object({ pending: z.object({ receipt: z.object({ appVersionId: z.string() }) }) }).parse(JSON.parse(row?.state_json ?? 'null'))
							expect(state.pending.receipt.appVersionId).toBe('proxy-selected')
							verified = true
						}
						return native.getAppVersion(input)
					},
				},
			}
			expect((await createZeropsRuntimeSelection(options).select(request, new AbortController().signal)).state).toBe('selected')
			expect(verified).toBe(true)
		})

		test('a terminal failed proxy version retains predecessor evidence and cannot trigger a replacement on replay', async () => {
			const f = await fixture(await database())
			const native = f.options.api
			const options = {
				...f.options,
				api: {
					...native,
					triggerPipeline: async (input: Parameters<typeof native.triggerPipeline>[0]) => {
						const result = await native.triggerPipeline(input)
						const version = f.versions.get('proxy-selected'), prior = f.versions.get('proxy-previous')
						if (version) version.status = 'DEPLOY_FAILED'
						if (prior) prior.status = 'ACTIVE'
						return result
					},
				},
			}
			expect((await createZeropsRuntimeSelection(options).select(request, new AbortController().signal)).state).toBe('unknown')
			const writes = [...f.writes]
			expect((await f.selection().select(request, new AbortController().signal)).state).toBe('unknown')
			expect(f.writes).toEqual(writes)
			expect(f.versions.get('proxy-previous')?.status).toBe('ACTIVE')
		})

		test('a known process with an unpublished status times out conservatively without releasing admission or resending', async () => {
			const f = await fixture(await database())
			const native = f.options.api
			const options = {
				...f.options,
				api: {
					...native,
					getProcess: async (input: Parameters<typeof native.getProcess>[0]) => {
						const process = await native.getProcess(input)
						return { ...process, status: 'NATIVE_FUTURE_STATUS' }
					},
				},
			}
			expect((await createZeropsRuntimeSelection(options).select(request, new AbortController().signal)).state).toBe('unknown')
			const writes = [...f.writes]
			expect((await createZeropsRuntimeSelection(options).select(request, new AbortController().signal)).state).toBe('unknown')
			expect(f.writes).toEqual(writes)
			await expect(f.selection().admission.claim('namespace', namespaceProxy(), 'competing')).rejects.toThrow('admission conflict')
		})

		test('lost manifest receipt retains unknown custody indefinitely, does not trigger or resend, and blocks every cooperating writer', async () => {
			const f = await fixture(await database())
			f.lose(FABRIKA_PROXY_MANIFEST_JSON)
			expect((await f.selection().select(request, new AbortController().signal)).state).toBe('unknown')
			const writes = [...f.writes]
			for (let replay = 0; replay < 2; replay++) {
				expect((await f.selection().select(request, new AbortController().signal)).state).toBe('unknown')
				expect((await f.selection().inspect(request, new AbortController().signal)).state).toBe('unknown')
			}
			expect(f.writes).toEqual(writes)
			expect(f.active()).toBe('proxy-previous')
			await expect(f.selection().select({ ...request, operationId: 'competing' }, new AbortController().signal)).rejects.toThrow('admission conflict')
			await expect(f.selection().admission.claim('namespace', namespaceProxy(), 'legacy-writer')).rejects.toThrow('admission conflict')
			await expect(f.selection().admission.claim('alias-namespace', namespaceProxy(), 'other-writer')).rejects.toThrow('admission conflict')
		})

		test('lost trigger response never retries or closes from a matching baked artifact and ACTIVE version', async () => {
			const f = await fixture(await database())
			f.lose('trigger')
			f.setArtifactProof(false)
			expect((await f.selection().select(request, new AbortController().signal)).state).toBe('unknown')
			const writes = [...f.writes]
			expect((await f.selection().inspect(request, new AbortController().signal)).state).toBe('unknown')
			expect((await f.selection().select(request, new AbortController().signal)).state).toBe('unknown')
			f.setArtifactProof(true)
			expect((await f.selection().inspect(request, new AbortController().signal)).state).toBe('unknown')
			expect(f.artifactReads()).toBe(0)
			await expect(f.selection().admission.claim('namespace', namespaceProxy(), 'competing')).rejects.toThrow('admission conflict')
			expect(f.writes).toEqual(writes)
		})

		test('an ACTIVE version for a different concrete service cannot close selection', async () => {
			const f = await fixture(await database())
			const native = f.options.api
			const options = {
				...f.options,
				api: {
					...native,
					getAppVersion: async (input: Parameters<typeof native.getAppVersion>[0]) => {
						const version = await native.getAppVersion(input)
						return input.appVersionId === 'proxy-selected' ? { ...version, serviceStackId: 'other-proxy' } : version
					},
				},
			}
			expect((await createZeropsRuntimeSelection(options).select(request, new AbortController().signal)).state).toBe('unknown')
			await expect(f.selection().admission.claim('namespace', namespaceProxy(), 'competing')).rejects.toThrow('admission conflict')
		})

		test('concurrent same-operation callers dispatch each external effect at most once', async () => {
			const f = await fixture(await database())
			const results = await Promise.allSettled([
				f.selection().select(request, new AbortController().signal),
				f.selection().select(request, new AbortController().signal),
			])
			expect(results.some(result => result.status === 'fulfilled' && result.value.state === 'selected')).toBe(true)
			expect(f.writes).toHaveLength(4)
		})

		test('classic started roll keeps shared admission and known native receipt; restart reconciles without another write', async () => {
			const f = await fixture(await database())
			const input = { namespaceId: 'namespace', wait: 'started' } satisfies Parameters<ReturnType<typeof f.classic>['syncNamespace']>[0]
			const compile = async (live: ProxyManifest) => live
			const started = await f.classic().syncNamespace(input, compile, new AbortController().signal)
			expect(started.state).toBe('pending')
			expect(started.processId).toBeDefined()
			expect(started.proxyVersionId).toBe('proxy-selected')
			await expect(f.selection().select(request, new AbortController().signal)).rejects.toThrow('admission conflict')
			const writes = [...f.writes]
			const resumed = await f.classic().syncNamespace({ ...input, wait: 'active' }, compile, new AbortController().signal)
			expect(resumed.state).toBe('selected')
			expect(resumed.operationId).toBe(started.operationId)
			expect(f.writes).toEqual(writes)
			await f.selection().admission.claim('namespace', namespaceProxy(), 'next-writer')
		})

		test('classic unknown variable write is retained across restart and cannot be replaced by classic or candidate writers', async () => {
			const f = await fixture(await database())
			f.lose(FABRIKA_PROXY_MANIFEST_JSON)
			const input = { namespaceId: 'namespace', wait: 'started' } satisfies Parameters<ReturnType<typeof f.classic>['syncNamespace']>[0]
			const compile = async (live: ProxyManifest) => live
			const original = await f.classic().syncNamespace(input, compile, new AbortController().signal)
			expect(original.state).toBe('unknown')
			const writes = [...f.writes]
			const replay = await f.classic().syncNamespace(input, compile, new AbortController().signal)
			expect(replay.operationId).toBe(original.operationId)
			expect(replay.state).toBe('unknown')
			await expect(f.classic().syncNamespace(input, async live => ({ apps: live.apps.slice(1) }), new AbortController().signal)).rejects.toThrow(
				'admission conflict',
			)
			await expect(f.selection().select(request, new AbortController().signal)).rejects.toThrow('admission conflict')
			expect(f.writes).toEqual(writes)
			expect(f.active()).toBe('proxy-previous')
		})

		test('classic lost trigger receipt is never inferred from latest ACTIVE or matching baked artifact', async () => {
			const f = await fixture(await database())
			f.lose('trigger')
			const input = { namespaceId: 'namespace', wait: 'active' } satisfies Parameters<ReturnType<typeof f.classic>['syncNamespace']>[0]
			const original = await f.classic().syncNamespace(input, async live => live, new AbortController().signal)
			expect(original.state).toBe('unknown')
			const writes = [...f.writes]
			expect((await f.classic().syncNamespace(input, async live => live, new AbortController().signal)).state).toBe('unknown')
			expect(f.writes).toEqual(writes)
			expect(f.artifactReads()).toBe(0)
		})

		test('classic known failed proxy version keeps custody and prior healthy version; replay does not dispatch replacement', async () => {
			const f = await fixture(await database())
			const started = await f.classic().syncNamespace({ namespaceId: 'namespace', wait: 'started' }, async live => live, new AbortController().signal)
			const current = f.versions.get('proxy-selected'), prior = f.versions.get('proxy-previous')
			if (!current || !prior) throw new Error('missing fixture version')
			current.status = 'DEPLOY_FAILED'
			prior.status = 'ACTIVE'
			const writes = [...f.writes]
			const observed = await f.classic().syncNamespace({ namespaceId: 'namespace', wait: 'active' }, async live => live, new AbortController().signal)
			expect(observed.operationId).toBe(started.operationId)
			expect(observed.state).toBe('unknown')
			expect(observed.failureStatus).toBe('DEPLOY_FAILED')
			expect(f.writes).toEqual(writes)
			expect(prior.status).toBe('ACTIVE')
			await expect(f.selection().admission.claim('namespace', namespaceProxy(), 'replacement')).rejects.toThrow('admission conflict')
		})

		test('approved head advances only through verified winning receipts and becomes the next authoritative predecessor', async () => {
			const f = await fixture(await database())
			const selection = f.selection()
			const enrolled = await selection.enrollNamespace(f.namespace, new AbortController().signal)
			expect(enrolled.proxyVersionId).toBe('proxy-previous')
			expect(enrolled.winningOperationId).toBeNull()
			const first = await selection.select(request, new AbortController().signal)
			expect(first.state).toBe('selected')
			const head = await f.selection().approvedHead('namespace', namespaceProxy(), new AbortController().signal)
			expect(head?.proxyVersionId).toBe(first.proxyVersionId)
			expect(head?.winningOperationId).toBe(request.operationId)
			expect(head?.manifestSha256).toBe(first.manifestSha256)
			expect(head?.generation).toBe(1)
			const prior = await selection.predecessor({ namespaceId: 'namespace', appId: 'demo', env: 'preview' }, new AbortController().signal)
			expect(prior.expectedProxyVersionId).toBe('proxy-selected')
			const writes = [...f.writes]
			await expect(selection.select({ ...request, operationId: 'stale-selection' }, new AbortController().signal)).rejects.toThrow(
				'predecessor retained',
			)
			expect(f.writes).toEqual(writes)
			const next = await f.selection().select({
				...request,
				operationId: 'selection2',
				expectedProxyVersionId: prior.expectedProxyVersionId,
				expectedManifestSha256: prior.expectedManifestSha256,
			}, new AbortController().signal)
			expect(next.state).toBe('selected')
			expect(next.proxyVersionId).toBe('proxy-selected-next')
			expect((await selection.approvedHead('namespace', namespaceProxy(), new AbortController().signal))?.generation).toBe(2)
			const beforeReplay = [...f.writes]
			expect(await f.selection().select(request, new AbortController().signal)).toEqual(first)
			expect(f.writes).toEqual(beforeReplay)
		})

		test('completed historical selection replays durable proof without requiring the retired candidate to remain ACTIVE in Source', async () => {
			const f = await fixture(await database()), signal = new AbortController().signal
			const completed = await f.selection().select(request, signal)
			expect(completed.state).toBe('selected')
			const writes = [...f.writes]
			let lookups = 0
			const restarted = createZeropsRuntimeSelection({
				...f.options,
				registry: {
					...f.options.registry,
					resolveCandidate: async () => {
						lookups++
						throw new Error('historical native versions no longer ACTIVE')
					},
				},
			})
			expect(await restarted.select(request, signal)).toEqual(completed)
			expect(await restarted.inspect(request, signal)).toEqual(completed)
			expect(lookups).toBe(0)
			expect(f.writes).toEqual(writes)
			await expect(restarted.select({ ...request, migrationSha256: '0'.repeat(64) }, signal)).rejects.toThrow('predecessor retained')
			expect(lookups).toBe(0)
		})

		test('unknown/failed native writes and unverified artifacts cannot advance the approved head', async () => {
			const f = await fixture(await database())
			f.lose('trigger')
			expect((await f.selection().select(request, new AbortController().signal)).state).toBe('unknown')
			const head = await f.selection().approvedHead('namespace', namespaceProxy(), new AbortController().signal)
			expect(head?.proxyVersionId).toBe('proxy-previous')
			expect(head?.winningOperationId).toBeNull()
			expect(head?.generation).toBe(0)
		})

		test('independent artifact verification refusal retains the approved predecessor and prevents a competing replacement', async () => {
			const f = await fixture(await database())
			f.setArtifactProof(false)
			expect((await f.selection().select(request, new AbortController().signal)).state).toBe('unknown')
			expect((await f.selection().approvedHead('namespace', namespaceProxy(), new AbortController().signal))?.proxyVersionId).toBe('proxy-previous')
			const writes = [...f.writes]
			expect((await f.selection().inspect(request, new AbortController().signal)).state).toBe('unknown')
			await expect(f.selection().admission.claim('namespace', namespaceProxy(), 'competing-unverified')).rejects.toThrow('admission conflict')
			expect(f.writes).toEqual(writes)
			f.setArtifactProof(true)
			expect((await f.selection().inspect(request, new AbortController().signal)).state).toBe('selected')
			expect(f.writes).toEqual(writes)
		})

		test('initial enrollment is immutable even after head advancement, and concrete namespace aliases cannot seize it', async () => {
			const f = await fixture(await database())
			await f.selection().enrollNamespace(f.namespace, new AbortController().signal)
			for (
				const changed of [
					{ namespaceId: 'alias' },
					{ projectId: 'other-project' },
					{ proxyBuildCommitSha: 'a'.repeat(40) },
					{ approvedProxyVersionId: 'other-version' },
					{ approvedManifestJson: encodeProxyManifestJson({ apps: [] }) },
				]
			) {
				await expect(f.selection().enrollNamespace({ ...f.namespace, ...changed }, new AbortController().signal)).rejects.toThrow(
					'approved head conflict',
				)
			}
			expect(f.writes).toEqual([])
		})

		test('raw namespace exclusion reads retained enrollment without config and rejects namespace, proxy and project aliases', async () => {
			const f = await fixture(await database()), signal = new AbortController().signal
			await createZeropsProxyHeadCustody(f.sql).enroll(f.namespace, signal)
			const before = await f.sql.prepare('SELECT * FROM zerops_proxy_approved_heads').all()
			const statements: string[] = []
			const readonlySql: SqlDatabase = {
				prepare(text) {
					statements.push(text)
					if (!text.startsWith('SELECT ')) throw new Error('ownership lookup must be read-only')
					return f.sql.prepare(text)
				},
				batch: async () => {
					throw new Error('ownership lookup must not batch writes')
				},
			}
			const custody = createZeropsProxyHeadCustody(readonlySql)
			const unmanaged = { namespaceId: 'unrelated', projectId: 'unrelated-project', proxyServiceId: 'unrelated-proxy' }
			await custody.assertUnmanagedNamespace(unmanaged, signal)
			await custody.assertUnmanagedNamespace({ namespaceId: 'unrelated' }, signal)
			for (
				const coordinates of [
					{ namespaceId: f.namespace.namespaceId },
					{ ...unmanaged, namespaceId: f.namespace.namespaceId },
					{ ...unmanaged, proxyServiceId: f.namespace.proxyServiceId },
					{ namespaceId: 'new-raw-provision', projectId: f.namespace.projectId },
					{ ...unmanaged, projectId: f.namespace.projectId },
				]
			) await expect(custody.assertUnmanagedNamespace(coordinates, signal)).rejects.toThrow('approved head conflict')
			expect(statements).toHaveLength(7)
			expect((await f.sql.prepare('SELECT * FROM zerops_proxy_approved_heads').all()).results).toEqual(before.results)
			expect((await f.sql.prepare('SELECT * FROM zerops_runtime_selections').all()).results).toEqual([])
			expect((await f.sql.prepare('SELECT * FROM zerops_proxy_write_admission').all()).results).toEqual([])
			expect(f.writes).toEqual([])
		})

		test('raw namespace exclusion retains ownership after verified head advancement and after an unknown native effect', async () => {
			for (const unknown of [false, true]) {
				const f = await fixture(await database()), signal = new AbortController().signal
				if (unknown) f.lose('trigger')
				expect((await f.selection().select(request, signal)).state).toBe(unknown ? 'unknown' : 'selected')
				const writes = [...f.writes], custody = createZeropsProxyHeadCustody(f.sql)
				await expect(custody.assertUnmanagedNamespace({ namespaceId: 'removed-config-alias', projectId: f.namespace.projectId }, signal))
					.rejects.toThrow('approved head conflict')
				expect(f.writes).toEqual(writes)
			}
		})

		test('raw namespace exclusion fails closed on malformed retained enrollment and row-coordinate mismatch', async () => {
			for (const corruption of ['json', 'registration', 'namespace', 'proxy']) {
				const f = await fixture(await database()), signal = new AbortController().signal
				await createZeropsProxyHeadCustody(f.sql).enroll(f.namespace, signal)
				const initial = corruption === 'json' ? 'invalid JSON' : corruption === 'registration' ? JSON.stringify({}) : JSON.stringify({
					...f.namespace,
					...(corruption === 'namespace' ? { namespaceId: 'foreign' } : { proxyServiceId: 'foreign' }),
				})
				await f.sql.prepare('UPDATE zerops_proxy_approved_heads SET initial_namespace_json = ?').bind(initial).run()
				await expect(createZeropsProxyHeadCustody(f.sql).assertUnmanagedNamespace({ namespaceId: 'unrelated' }, signal)).rejects.toThrow()
				expect(f.writes).toEqual([])
			}
		})

		test('raw namespace exclusion propagates unavailable custody and cancellation rather than permitting raw writes', async () => {
			const f = await fixture(await database()), controller = new AbortController()
			let reads = 0
			const unavailable: SqlDatabase = {
				prepare() {
					reads++
					throw new Error('custody unavailable')
				},
				batch: statements => f.sql.batch(statements),
			}
			const custody = createZeropsProxyHeadCustody(unavailable)
			await expect(custody.assertUnmanagedNamespace({ namespaceId: 'unrelated' }, controller.signal)).rejects.toThrow('custody unavailable')
			controller.abort(new Error('cancelled ownership lookup'))
			await expect(custody.assertUnmanagedNamespace({ namespaceId: 'unrelated' }, controller.signal)).rejects.toThrow('cancelled ownership lookup')
			expect(reads).toBe(1)
			expect(f.writes).toEqual([])
		})

		test('lost approved-head CAS results retain admission and restart adopts only verified local receipts without cloud replay', async () => {
			for (const committed of [false, true]) {
				const db = await database(), f = await fixture(db)
				const sql = loseSqlResult(db, text => text.startsWith('UPDATE zerops_proxy_approved_heads'), committed)
				const interrupted = createZeropsRuntimeSelection({ ...f.options, sql })
				expect((await interrupted.select(request, new AbortController().signal)).state).toBe('unknown')
				const retained = await f.selection().approvedHead('namespace', namespaceProxy(), new AbortController().signal)
				expect(retained?.proxyVersionId).toBe(committed ? 'proxy-selected' : 'proxy-previous')
				await expect(f.selection().admission.claim('namespace', namespaceProxy(), 'competing-head-writer')).rejects.toThrow('admission conflict')
				const writes = [...f.writes]
				expect((await f.selection().inspect(request, new AbortController().signal)).state).toBe('selected')
				expect(f.writes).toEqual(writes)
				expect((await f.selection().approvedHead('namespace', namespaceProxy(), new AbortController().signal))?.generation).toBe(1)
			}
		})

		test('lost adoption-marker results reconcile the winning head before releasing custody without another native write', async () => {
			for (const committed of [false, true]) {
				const db = await database(), f = await fixture(db)
				const sql = loseSqlResult(db, (text, values) => {
					if (!text.startsWith('UPDATE zerops_runtime_selections') || typeof values[0] !== 'string') return false
					const state: unknown = JSON.parse(values[0])
					return z.object({ headAdopted: z.literal(true) }).safeParse(state).success
				}, committed)
				const interrupted = createZeropsRuntimeSelection({ ...f.options, sql })
				expect((await interrupted.select(request, new AbortController().signal)).state).toBe('unknown')
				const selection = f.selection(), signal = new AbortController().signal
				expect((await selection.approvedHead('namespace', namespaceProxy(), signal))?.generation).toBe(1)
				await expect(selection.admission.claim('namespace', namespaceProxy(), 'competing-marker-writer')).rejects.toThrow('admission conflict')
				const writes = [...f.writes]
				expect((await selection.inspect(request, signal)).state).toBe('selected')
				expect(f.writes).toEqual(writes)
				expect((await selection.approvedHead('namespace', namespaceProxy(), signal))?.generation).toBe(1)
				expect(await selection.admission.current('namespace', namespaceProxy())).toBeNull()
			}
		})

		test('classic republish advances the same authoritative head after selection and preserves the selected runtime upstream', async () => {
			const f = await fixture(await database()), signal = new AbortController().signal
			expect((await f.selection().select(request, signal)).state).toBe('selected')
			const result = await f.classic().syncNamespace({ namespaceId: 'namespace', wait: 'active' }, async live => ({
				apps: live.apps.map(app => app.id === 'other' ? { ...app, hosts: ['updated.example.test'] } : app),
			}), signal)
			expect(result.state).toBe('selected')
			const head = await f.selection().approvedHead('namespace', namespaceProxy(), signal)
			expect(head?.winningOperationId).toBe(result.operationId)
			expect(head?.generation).toBe(2)
			expect(head?.proxyVersionId).toBe('proxy-selected-next')
			const manifest = parseProxyManifestJson(head?.manifestJson ?? '')
			expect(manifest?.apps.find(app => app.id === 'demo')?.upstream).toBe(`${binding.runtimeRoles.trusted}:8080`)
			expect(manifest?.apps.find(app => app.id === 'other')?.hosts).toEqual(['updated.example.test'])
		})

		test('classic and candidate simultaneous writers share one concrete SQL key, including namespace aliases', async () => {
			const f = await fixture(await database())
			const results = await Promise.allSettled([
				f.classic().syncNamespace({ namespaceId: 'namespace', wait: 'started' }, async live => live, new AbortController().signal),
				f.selection().select(request, new AbortController().signal),
			])
			expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
			expect(f.writes).toHaveLength(4)
			await expect(f.selection().admission.claim('namespace-alias', namespaceProxy(), 'alias-writer')).rejects.toThrow('admission conflict')
		})

		test('classic native read failure before dispatch releases only its own safe local admission and writes nothing', async () => {
			const f = await fixture(await database())
			const options = {
				sql: f.sql,
				api: {
					...f.options.api,
					listServiceEnv: async () => {
						throw new Error('native read unavailable')
					},
				},
				registry: f.options.registry,
				iam: f.options.iam,
				inspectProxy: f.options.probe.inspectProxy,
				probeSelected: async () => {},
				sleep: f.options.sleep,
			}
			await expect(
				createZeropsProxyWriter(options).syncNamespace({ namespaceId: 'namespace', wait: 'active' }, async live => live, new AbortController().signal),
			).rejects.toThrow('predecessor retained')
			expect(f.writes).toEqual([])
			await f.selection().admission.claim('namespace', namespaceProxy(), 'safe-next')
		})

		test('private HTTP handler enforces separate scoped keys, strict immutable DTO and durable response-loss replay', async () => {
			const f = await fixture(await database())
			const key = 'private-selection-binding-key-not-admin-123456789'
			const handler = createZeropsRuntimeSelectionHandler({
				selection: f.selection(),
				callers: [{ key, namespaceId: 'namespace', appId: 'demo', env: 'preview' }],
				forbiddenKeys: ['private-generic-admin-key-123456789'],
			})
			const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: handler.fetch })
			cleanup.push(() => server.stop(true))
			const send = (action: string, body: unknown, secret = key) =>
				fetch(new URL(`${ZEROPS_RUNTIME_SELECTION_PATH}${action}`, server.url), {
					method: 'POST',
					headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
					body: JSON.stringify(body),
				})
			expect((await send('select', request, 'private-generic-admin-key-123456789')).status).toBe(401)
			expect((await send('select', { ...request, appId: 'other' })).status).toBe(403)
			expect((await send('select', { ...request, upstream: 'evil:8080' })).status).toBe(400)
			expect(f.writes).toEqual([])
			const initial = await send('select', request)
			expect(initial.status).toBe(200)
			await initial.body?.cancel()
			const writes = [...f.writes]
			const observed: unknown = await (await send('inspect', request)).json()
			const receipt = z.object({
				result: z.object({ request: z.unknown(), state: z.literal('selected'), proxyVersionId: z.literal('proxy-selected') }).passthrough(),
			}).parse(observed)
			expect(receipt.result.request).toEqual(request)
			expect((await send('select', request)).status).toBe(200)
			expect(f.writes).toEqual(writes)
			expect(() =>
				createZeropsRuntimeSelectionHandler({
					selection: f.selection(),
					callers: [{ key, namespaceId: 'namespace', appId: 'demo', env: 'preview' }],
					forbiddenKeys: [key],
				})
			).toThrow('invalid private selection credentials')
		})

		test('private selection transport bounds bytes and cancels hanging input before SQL or native mutation', async () => {
			const f = await fixture(await database(), candidate, priorManifest, false)
			const key = 'private-selection-binding-key-not-admin-123456789'
			const handler = createZeropsRuntimeSelectionHandler({
				selection: f.selection(),
				callers: [{ key, namespaceId: 'namespace', appId: 'demo', env: 'preview' }],
				forbiddenKeys: [],
			})
			const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' }
			const url = `http://control.private${ZEROPS_RUNTIME_SELECTION_PATH}select`
			expect((await handler.fetch(new Request(url, { method: 'POST', headers, body: ' '.repeat(16385) }))).status).toBe(400)
			const controller = new AbortController()
			let cancelled = false
			const body = new ReadableStream<Uint8Array>({
				start(stream) {
					stream.enqueue(new TextEncoder().encode('{'))
				},
				cancel() {
					cancelled = true
				},
			})
			const response = handler.fetch(new Request(url, { method: 'POST', headers, body, signal: controller.signal }))
			controller.abort()
			expect((await response).status).toBe(503)
			expect(cancelled).toBe(true)
			expect(f.writes).toEqual([])
			expect(await f.selection().approvedHead('namespace', namespaceProxy(), new AbortController().signal)).toBeNull()
		})

		test('private predecessor lookup returns only exact approved scope/version/full manifest and canonical HTTPS origin with real native reads', async () => {
			const f = await fixture(await database(), candidate, priorManifest, false)
			const key = 'private-selection-binding-key-not-admin-123456789'
			const handler = createZeropsRuntimeSelectionHandler({
				selection: f.selection(),
				callers: [{ key, namespaceId: 'namespace', appId: 'demo', env: 'preview' }],
				forbiddenKeys: [],
			})
			const scope = { namespaceId: 'namespace', appId: 'demo', env: 'preview' }
			const post = (body: unknown) =>
				handler.fetch(
					new Request(`http://control.private${ZEROPS_RUNTIME_SELECTION_PATH}predecessor`, {
						method: 'POST',
						headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
						body: JSON.stringify(body),
					}),
				)
			expect((await post(scope)).status).toBe(503)
			expect(await f.selection().approvedHead('namespace', namespaceProxy(), new AbortController().signal)).toBeNull()
			await f.selection().enrollNamespace(f.namespace, new AbortController().signal)
			const response = await post(scope)
			expect(response.status).toBe(200)
			const observed: unknown = await response.json()
			expect(observed).toEqual({
				result: {
					...scope,
					expectedProxyVersionId: 'proxy-previous',
					expectedManifestSha256: zeropsSelectionDigest(priorJson),
					publicOrigin: 'https://demo.example.test',
				},
			})
			expect(f.writes).toEqual([])
			f.setArtifactProof(false)
			expect((await post(scope)).status).toBe(503)
			f.setArtifactProof(true)
			await f.selection().admission.claim('namespace', namespaceProxy(), 'held-unknown')
			expect((await post(scope)).status).toBe(503)
			expect(f.writes).toEqual([])
		})
	})
}
function namespaceProxy() {
	return binding.proxyServiceId
}

test('selection retains prepared preview source identity and refuses a different generation without fabricating a commit', () => {
	const placement = finalizeZeropsRuntimePreviewPlacement(binding.allocation, {
		sourceIdentity: {
			kind: 'preview',
			revisionId: binding.runtimeRoles.revisionId,
			compilationDigest: 'a'.repeat(64),
			preparedArtifactSha256: candidate.sourceGeneration,
		},
		sourceDescriptorSha256: binding.sourceDescriptorSha256,
	})
	const prepared = parseZeropsRuntimeSelectionCandidate({ ...candidate, placement })
	expect(prepared.placement).toEqual(placement)
	expect('commitSha' in prepared.placement).toBe(false)
	expect(() => parseZeropsRuntimeSelectionCandidate({ ...prepared, sourceGeneration: '0'.repeat(64) })).toThrow('prepared source generation')
})

test('legacy namespace writer cannot overwrite runtime upstreams without admission; coordinated compile preserves the selected route', async () => {
	const h = createHarness()
	cleanup.push(() => h.sqlite.close())
	await installSQLiteCustody(h.d1)
	const f = await fixture(h.d1)
	const envelope = <T>(codec: { version: number; encode(value: T): unknown }, value: T) =>
		JSON.stringify({ provider: 'zerops', version: codec.version, payload: codec.encode(value) })
	await h.db.registry.createApp({ id: 'demo', repoUrl: 'github.com/example/demo' })
	await h.db.registry.upsertAppEnv({
		appId: 'demo',
		env: 'preview',
		namespaceId: 'namespace',
		domain: 'demo.example.test',
		provider: 'zerops',
		providerTargetJson: envelope(zeropsStoredTargetCodec, { serviceId: binding.allocation.trustedServiceId, runtimeRoles: binding.runtimeRoles }),
		providerArtifactJson: envelope(zeropsArtifactCodec, manifest),
	})
	await expect(compileNamespaceProxyManifest(h.db.registry, 'namespace')).rejects.toThrow('selected runtime route is unavailable')
	expect(f.writes).toEqual([])
	const locks = new SqlDeployLocks(h.d1)
	await syncZeropsProxy({
		db: h.db.registry,
		namespaceId: 'namespace',
		writer: f.selection().proxyWriter,
		effects: new NamespaceEffectRepository(h.d1),
		lock: {
			acquire: (key, holder) => locks.acquire(key, holder, 30 * 60 * 1000),
			renew: (key, holder) => locks.renew(key, holder, 30 * 60 * 1000),
			release: (key, holder) => locks.release(key, holder),
		},
	})
	expect(parseProxyManifestJson(f.baked())?.apps[0]?.upstream).toBe('demotrustedprevious:8080')
	expect(f.writes.filter(write => write.key === FABRIKA_PROXY_MANIFEST_JSON)).toHaveLength(1)
})
