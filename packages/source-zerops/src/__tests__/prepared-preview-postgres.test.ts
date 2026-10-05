import { uuidv7 } from '@fabrika/auth-core'
import { GitHubAppClient } from '@fabrika/github-app'
import {
	createZeropsApi,
	createZeropsCandidateVerifier,
	finalizeZeropsRuntimePlacement,
	planZeropsRuntimePlacement,
	serializeZeropsSourceCredentialBundleV2,
	zeropsSourceCredentialEnvV2,
} from '@fabrika/provider-zerops'
import { ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH } from '@fabrika/provider-zerops/trusted-startup'
import { expect, test } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import type { DataDefinition } from '../../../data-contract/src'
import { createPostgres, hasPostgres, skipReason } from '../../../platform-node/src/__tests__/helpers/postgres'
import { GitHubConnection } from '../github-connection'
import { createZeropsRuntimeCandidateRegistry, ZEROPS_PREPARED_CANDIDATE_MIGRATIONS } from '../prepared-candidate'
import { attachZeropsPreparedArtifacts, HttpZeropsPreparedArtifactClient } from '../prepared-transport'
import { attachZeropsSourceProbeRelay, createHttpZeropsSourceProbeBridge, createHttpZeropsSourceProxyHealthProbe } from '../probe-relay'
import { createZeropsPublishedRuntimeArtifactPort } from '../published-runtime'
import { TarballRepositorySource } from '../repository'
import { gitTar } from './archive-fixture'
import { preparedFixture } from './prepared-artifact.test'
import { trustedInstallationFixture } from './trusted-installation-fixture'

if (!hasPostgres) console.warn(`prepared-preview-postgres.test.ts ${skipReason}`)

test.skipIf(!hasPostgres)('large legal checked registrations cross mounted Source HTTP and install on real PostgreSQL', async () => {
	const h = await preparedFixture({
			backend: 'postgres',
			definition: original => ({
				...original,
				schemaRevisionId: uuidv7(),
				entities: [
					...original.entities,
					...Array.from({ length: 14 }, (_, index) => ({
						id: uuidv7(),
						name: `LargeEntity${index}`,
						fields: Array.from({ length: 22 }, (_, field) => ({
							id: uuidv7(),
							name: `value${field}`,
							scalar: { type: 'text', maxLength: 200 },
							nullable: true,
						} satisfies DataDefinition['entities'][number]['fields'][number])),
						unique: [],
						indexes: [],
					})),
				],
			}),
		}),
		pg = await createPostgres('large_prepared_migration')
	try {
		h.setOpenDatabase(async input => ({ ...input, database: pg.db, close: async () => {} }))
		const signal = new AbortController().signal, receipt = await h.client.prepare(h.request, signal)
		const registration = await h.client.resolveDataRegistration(receipt.sourceIdentity, h.request.allocationSha256, signal)
		expect(Buffer.byteLength(registration.migration.contents)).toBeLessThanOrEqual(65_536)
		expect(Buffer.byteLength(JSON.stringify(registration))).toBeGreaterThan(65_536)
		expect(registration.migration.sha256).toBe(h.evidence.data.migration.sha256)
		const binding = await h.client.resolveBinding(receipt.sourceIdentity, h.request.allocationSha256, signal)
		const manifest = await h.client.resolveManifest(receipt.sourceIdentity, h.request.allocationSha256, signal)
		const plan = planZeropsRuntimePlacement(manifest, binding)
		const installed = await h.client.installData({
			plan,
			state: {
				attemptId: 'large-legal-install',
				trustedProjectId: binding.trustedProjectId,
				executionProjectId: binding.executionProjectId,
				trustedServiceId: h.allocation.trustedServiceId,
				generatedServiceId: h.allocation.generatedServiceId,
				postgresServiceId: h.allocation.postgresServiceId,
				trustedVersionId: 'trusted-version',
				generatedVersionId: 'generated-version',
				processIds: [],
				userDataProcesses: [],
			},
			schema: manifest.app.schema,
			signal,
		})
		expect(installed.migrationSha256).toBe(registration.migration.sha256)
		expect(await pg.db.prepare('SELECT dataset_id, active_revision FROM data_dataset_state').first<unknown>())
			.toEqual({ dataset_id: registration.datasetId, active_revision: h.request.revisionId })
		const refused = await h.service.fetch(
			new Request('http://source/private/zerops/prepared-artifacts/registration', {
				method: 'POST',
				headers: { authorization: 'Bearer ' + 'prepared-private-key-'.repeat(3), 'content-type': 'application/json' },
				body: ' '.repeat(65_537),
			}),
		)
		expect(refused.status).toBe(400)
		expect(h.counts()).toEqual({ puts: 1, uploads: 0 })
	} finally {
		await pg.close()
		await h.close()
	}
}, 120_000)

test.skipIf(!hasPostgres)(
	'prepared preview real PostgreSQL install and recorded candidate run actual IAM/JWT/generated/DATA health before selection',
	async () => {
		const h = await preparedFixture({ backend: 'postgres' }), pg = await createPostgres('prepared_preview')
		try {
			h.setOpenDatabase(async input => ({ ...input, database: pg.db, close: async () => {} }))
			const receipt = await h.client.prepare(h.request, new AbortController().signal)
			const binding = await h.client.resolveBinding(receipt.sourceIdentity, h.request.allocationSha256, new AbortController().signal)
			const manifest = await h.client.resolveManifest(receipt.sourceIdentity, h.request.allocationSha256, new AbortController().signal)
			const plan = planZeropsRuntimePlacement(manifest, binding)
			const state = {
				attemptId: 'prepared-pg-install',
				trustedProjectId: binding.trustedProjectId,
				executionProjectId: binding.executionProjectId,
				trustedServiceId: h.allocation.trustedServiceId,
				generatedServiceId: h.allocation.generatedServiceId,
				postgresServiceId: h.allocation.postgresServiceId,
				trustedVersionId: 'trusted-version',
				generatedVersionId: 'generated-version',
				processIds: [],
				userDataProcesses: [],
			}
			const installed = await h.client.installData({ plan, state, schema: manifest.app.schema, signal: new AbortController().signal })
			expect(installed.sourceIdentity).toEqual(receipt.sourceIdentity)
			expect(installed.migrationSha256).toBe(h.evidence.data.migration.sha256)
			const kernel = {
				datasetId: h.evidence.data.datasetId,
				revisionId: h.request.revisionId,
				generation: h.evidence.data.generation,
				executionFence: h.evidence.data.executionFence,
				definitionDigest: h.evidence.data.definitionSha256,
			}
			const authorityInspection = await h.client.resolveAuthorityInspection(
				receipt.sourceIdentity,
				h.request.allocationSha256,
				new AbortController().signal,
			)
			const installation = await trustedInstallationFixture(h, { database: pg.db }), probe = installation.probe
			expect(probe.kernel).toEqual(kernel)
			expect(probe.inspectionInput).toEqual(authorityInspection)
			for (const migration of ZEROPS_PREPARED_CANDIDATE_MIGRATIONS) await h.db.batch(migration.statements.map(sql => h.db.prepare(sql)))
			const registry = createZeropsRuntimeCandidateRegistry({
				database: h.db,
				artifacts: h.port,
				api: probe.api,
				trustedInstallation: installation.port,
				resolveEnrollment: () => probe.inspectEnrollment(),
			})
			const key = 'prepared-candidate-private-key-'.repeat(2)
			const service = attachZeropsPreparedArtifacts({ fetch: async () => new Response(null, { status: 404 }) }, {
				port: h.port,
				candidates: registry,
				provisioningKey: key,
				mutationRpcKey: 'other-private-source-key-'.repeat(2),
			})
			const client = new HttpZeropsPreparedArtifactClient({
				baseUrl: 'http://source',
				provisioningKey: key,
				fetch: (input, init) => service.fetch(new Request(input, init)),
			})
			await expect(client.recordCandidate(probe.input)).rejects.toThrow('outcome-unknown')
			await h.client.upload(installation.input)
			await client.recordCandidate(probe.input)
			const lookup = {
				appId: plan.appId,
				env: plan.env,
				revisionId: h.request.revisionId,
				sourceGeneration: receipt.sourceIdentity.preparedArtifactSha256,
				migrationSha256: installed.migrationSha256,
			}
			const recorded = await client.resolveCandidate(lookup, probe.controller.signal)
			expect(recorded.placement).toEqual(binding)
			expect(recorded.datasetId).toBe(kernel.datasetId)
			const input = await client.resolveProbeInput(lookup, probe.controller.signal)
			let sourceProject = binding.trustedProjectId
			let sourceVersion = 'source-version', rollSourceDuringDispatch = false, rollSourceAfterRelay = false, lastRelayStatus = 0
			let proxyActiveVersion = 'proxy-version', proxyBody = 'ok', healthDispatches = 0, changeProxyAfterDispatch = false
			const relayApi = createZeropsApi({
				token: 'private-relay-native-token',
				fetchImpl: async url => {
					const path = new URL(String(url)).pathname.replace('/api/rest/public', '')
					if (path === '/service-stack/proxy-service') {
						return Response.json({
							id: 'proxy-service',
							name: 'proxy',
							projectId: binding.trustedProjectId,
							activeAppVersion: { id: proxyActiveVersion },
							status: 'ACTIVE',
							subdomainAccess: true,
						})
					}
					if (path === '/app-version/proxy-version') {
						return Response.json({ id: 'proxy-version', serviceStackId: 'proxy-service', projectId: binding.trustedProjectId, status: 'ACTIVE' })
					}
					if (path === '/service-stack/source-service') {
						return Response.json({
							id: 'source-service',
							name: 'source',
							projectId: sourceProject,
							activeAppVersion: { id: sourceVersion },
							status: 'ACTIVE',
							subdomainAccess: false,
						})
					}
					if (path === '/app-version/source-version' || path === '/app-version/source-version-2') {
						return Response.json({ id: path.split('/').at(-1), serviceStackId: 'source-service', projectId: sourceProject, status: 'ACTIVE' })
					}
					const serviceId = /^\/service-stack\/([^/]+)$/.exec(path)?.[1]
					if (serviceId) {
						const service = await probe.api.getService({ serviceId, signal: probe.controller.signal })
						return Response.json({ ...service, activeAppVersion: { id: service.activeAppVersionId } })
					}
					const appVersionId = /^\/app-version\/([^/]+)$/.exec(path)?.[1]
					if (appVersionId) {
						return Response.json(await probe.api.getAppVersion({ appVersionId, signal: probe.controller.signal }))
					}
					throw new Error('Unexpected relay native HTTP')
				},
			})
			const relayKey = 'separate-project-local-relay-key-'.repeat(2)
			const relayed = attachZeropsSourceProbeRelay(service, {
				api: relayApi,
				registry,
				sourceServiceId: 'source-service',
				projectId: binding.trustedProjectId,
				relayKey,
				candidateProbeKey: probe.bridge.key,
				otherPrivateKeys: [key],
				proxyBindings: [{ namespaceId: 'namespace', projectId: binding.trustedProjectId, proxyServiceId: 'proxy-service', proxyHostname: 'proxy' }],
				fetch: async request => {
					if (request.method === 'GET') {
						expect(request.url).toBe('http://proxy:8081/healthz')
						healthDispatches++
						if (changeProxyAfterDispatch) proxyActiveVersion = 'different-version'
						if (rollSourceDuringDispatch) sourceVersion = 'source-version-2'
						return new Response(proxyBody)
					}
					const response = await probe.bridge.fetch(request)
					if (rollSourceDuringDispatch) sourceVersion = 'source-version-2'
					return response
				},
			})
			const relayFetch = async (request: Request) => {
				const response = await relayed.fetch(request)
				lastRelayStatus = response.status
				if (rollSourceAfterRelay) sourceVersion = 'source-version-2'
				return response
			}
			const bridge = createHttpZeropsSourceProbeBridge({
				api: relayApi,
				baseUrl: 'http://source',
				sourceServiceId: 'source-service',
				projectId: binding.trustedProjectId,
				relayKey,
				candidateProbeKey: probe.bridge.key,
				fetch: (input, init) => relayFetch(new Request(input, init)),
			})
			const verifier = createZeropsCandidateVerifier({
				api: probe.api,
				privateProbeHttp: bridge,
				resolveRegistration: input => client.resolveProbeRegistration(input),
			})
			const proxyHealth = createHttpZeropsSourceProxyHealthProbe({
				api: relayApi,
				baseUrl: 'http://source',
				sourceServiceId: 'source-service',
				projectId: binding.trustedProjectId,
				relayKey,
				fetch: (input, init) => relayFetch(new Request(input, init)),
			})
			expect(
				await proxyHealth.probe({ namespaceId: 'namespace', proxyServiceId: 'proxy-service', proxyVersionId: 'proxy-version' }, probe.controller.signal),
			).toMatchObject({ healthy: true, proxyVersionId: 'proxy-version' })
			await expect(
				proxyHealth.probe(
					{ namespaceId: 'foreign-namespace', proxyServiceId: 'proxy-service', proxyVersionId: 'proxy-version' },
					probe.controller.signal,
				),
			).rejects.toThrow()
			expect(healthDispatches).toBe(1)
			proxyActiveVersion = 'different-version'
			await expect(
				proxyHealth.probe({ namespaceId: 'namespace', proxyServiceId: 'proxy-service', proxyVersionId: 'proxy-version' }, probe.controller.signal),
			).rejects.toThrow()
			expect(healthDispatches).toBe(1)
			proxyActiveVersion = 'proxy-version'
			proxyBody = 'wrong-health-body'
			await expect(
				proxyHealth.probe({ namespaceId: 'namespace', proxyServiceId: 'proxy-service', proxyVersionId: 'proxy-version' }, probe.controller.signal),
			).rejects.toThrow()
			proxyBody = 'ok'
			changeProxyAfterDispatch = true
			await expect(
				proxyHealth.probe({ namespaceId: 'namespace', proxyServiceId: 'proxy-service', proxyVersionId: 'proxy-version' }, probe.controller.signal),
			).rejects.toThrow()
			proxyActiveVersion = 'proxy-version'
			changeProxyAfterDispatch = false
			const health = await verifier.verifyCandidate(input)
			expect(health.kernel).toEqual(kernel)
			expect(health.candidate.sourceIdentity).toEqual(receipt.sourceIdentity)
			expect((await pg.db.prepare("SELECT COUNT(*)::integer AS count FROM data_audit WHERE kind = 'query'").first<{ count: number }>())?.count).toBe(2)
			expect((await pg.db.prepare('SELECT state FROM data_invocations').first<{ state: string }>())?.state).toBe('completed')
			expect(
				await client.resolveSelectedUpstream(
					{ appId: plan.appId, env: plan.env, upstream: `${binding.runtimeRoles.trusted}:8080` },
					probe.controller.signal,
				),
			).toEqual(recorded)
			probe.setForeignVersionProject(true)
			await expect(
				client.resolveSelectedUpstream({ appId: plan.appId, env: plan.env, upstream: `${binding.runtimeRoles.trusted}:8080` }, probe.controller.signal),
			).rejects.toThrow('forbidden')
			probe.setForeignVersionProject(false)
			const sourceRows = await h.db.prepare('SELECT COUNT(*) AS count FROM source_mutation_intents').first<unknown>()
			for (const stage of ['dispatch', 'response']) {
				rollSourceDuringDispatch = stage === 'dispatch'
				rollSourceAfterRelay = stage === 'response'
				sourceVersion = 'source-version'
				await expect(verifier.verifyCandidate(input)).rejects.toThrow('candidate verification refused')
				expect(lastRelayStatus).toBe(stage === 'dispatch' ? 409 : 200)
				sourceVersion = 'source-version'
				await expect(
					proxyHealth.probe({ namespaceId: 'namespace', proxyServiceId: 'proxy-service', proxyVersionId: 'proxy-version' }, probe.controller.signal),
				)
					.rejects.toThrow()
				expect(lastRelayStatus).toBe(stage === 'dispatch' ? 409 : 200)
			}
			expect(await h.db.prepare('SELECT COUNT(*) AS count FROM source_mutation_intents').first<unknown>()).toEqual(sourceRows)
			rollSourceDuringDispatch = false
			rollSourceAfterRelay = false
			sourceVersion = 'source-version'
			expect((await verifier.verifyCandidate(input)).candidate).toEqual(health.candidate)
			await expect(client.resolveCandidate({ ...lookup, migrationSha256: 'f'.repeat(64) }, probe.controller.signal)).rejects.toThrow('conflict')
			sourceProject = 'foreign-project'
			const calls = probe.calls().bridgeCalls
			await expect(verifier.verifyCandidate(input)).rejects.toThrow('candidate verification refused')
			expect(probe.calls().bridgeCalls).toBe(calls)
			sourceProject = binding.trustedProjectId
			await pg.db.prepare('UPDATE data_dataset_state SET execution_fence = execution_fence + 1').run()
			await expect(verifier.verifyCandidate(input)).rejects.toThrow('candidate verification refused')
		} finally {
			await pg.close()
			await h.close()
		}
	},
	120_000,
)

test.skipIf(!hasPostgres)(
	'prepared preview publication retains the same real PostgreSQL installation and uploads an actual commit archive',
	async () => {
		const h = await preparedFixture({ backend: 'postgres' }), pg = await createPostgres('prepared_publication')
		try {
			const openDatabase = async (input: { projectId: string; serviceId: string }) => ({ ...input, database: pg.db, close: async () => {} })
			h.setOpenDatabase(openDatabase)
			const signal = new AbortController().signal, receipt = await h.client.prepare(h.request, signal)
			const binding = await h.client.resolveBinding(receipt.sourceIdentity, h.request.allocationSha256, signal)
			const manifest = await h.client.resolveManifest(receipt.sourceIdentity, h.request.allocationSha256, signal)
			const plan = planZeropsRuntimePlacement(manifest, binding)
			const state = {
				attemptId: 'preview-before-publish',
				trustedProjectId: binding.trustedProjectId,
				executionProjectId: binding.executionProjectId,
				trustedServiceId: h.allocation.trustedServiceId,
				generatedServiceId: h.allocation.generatedServiceId,
				postgresServiceId: h.allocation.postgresServiceId,
				trustedVersionId: 'trusted-code',
				generatedVersionId: 'generated-code',
				processIds: [],
				userDataProcesses: [],
			}
			const installed = await h.client.installData({ plan, state, schema: manifest.app.schema, signal })
			const nextCheck = await h.h.store.accept({
				projectId: h.h.project.id,
				revisionId: h.request.revisionId,
				kind: 'check',
				actor: 'employee',
				idempotencyKey: 'newer-publication-check',
			})
			const nextClaim = await h.h.store.claim(nextCheck.id, crypto.randomUUID(), 30_000)
			if (!nextClaim) throw new Error('Second CHECK claim missing')
			const checkedBytes = new TextEncoder().encode('export default { fetch() { return new Response("newer checked") } }')
			const checkedArtifact = await h.h.store.reserveArtifact(nextClaim, checkedBytes)
			await h.checkedBlobs.put(checkedArtifact.key, checkedBytes.buffer)
			await h.h.store.finishCheck(nextClaim, h.checkedBlobs, checkedArtifact.id)
			expect((await h.h.store.checkedJob(h.h.project.id, h.request.revisionId)).id).toBe(nextCheck.id)
			expect(await h.client.prepare(h.request, signal)).toEqual(receipt)
			expect((await h.client.resolveDataRegistration(receipt.sourceIdentity, h.request.allocationSha256, signal)).placement).toEqual(binding)
			const prior = await pg.db.prepare('SELECT evidence_json FROM fabrika_preview_install').first<{ evidence_json: string }>()
			const actualCommit = 'c'.repeat(40),
				placement = finalizeZeropsRuntimePlacement(h.allocation, { commitSha: actualCommit, sourceDescriptorSha256: receipt.descriptorSha256 })
			const registration = await h.port.resolveDataRegistration(receipt.sourceIdentity, h.request.allocationSha256, signal)
			const archive = await gitTar([...h.evidence.compiledFiles, ...h.evidence.revision.files], actualCommit)
			let downloads = 0, puts = 0, tokenMints = 0
			const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
			const github = await GitHubConnection.create({
				credentialSlotsV2: [{
					name: await zeropsSourceCredentialEnvV2('published-source'),
					credentialBundle: serializeZeropsSourceCredentialBundleV2({
						version: 2,
						connectionId: 'published-source',
						githubAppId: '123',
						privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
					}),
				}],
				createClient: input =>
					GitHubAppClient.create({
						...input,
						fetch: async (url, init) => {
							expect(String(url)).toBe('https://api.github.com/app/installations/42/access_tokens')
							expect(new Headers(init?.headers).get('authorization')).toMatch(/^Bearer [^.]+\.[^.]+\.[^.]+$/)
							expect(init?.body).toBe(JSON.stringify({ repositories: [placement.repository.name], permissions: { contents: 'read' } }))
							tokenMints++
							return Response.json({
								token: 'published-private-read-token',
								expires_at: new Date(Date.now() + 3600_000).toISOString(),
								permissions: { contents: 'read' },
							})
						},
					}),
			})
			const publishedRegistration = { ...registration, placement, privateSourceBinding: { connectionId: 'published-source', installationId: 42 } }
			const installation = await trustedInstallationFixture(h, { placement, database: pg.db })
			const published = createZeropsPublishedRuntimeArtifactPort({
				store: h.store,
				preparedArtifacts: h.port,
				trustedInstallation: installation.port,
				openDatabase,
				resolveRegistration: async () => ({
					registration: publishedRegistration,
					manifest,
					sourceGeneration: h.request.compilationDigest,
					preparedSourceIdentity: receipt.sourceIdentity,
				}),
				repository: new TarballRepositorySource({
					github,
					downloadFetch: async (url, init) => {
						downloads++
						expect(new Headers(init.headers).get('authorization')).toBe(
							url.startsWith('https://api.github.com/') ? 'Bearer published-private-read-token' : null,
						)
						if (url.startsWith('https://api.github.com/')) {
							expect(url).toEndWith(`/tarball/${actualCommit}`)
							return new Response(null, { status: 302, headers: { location: 'https://codeload.github.com/example/demo/tar.gz/cccc' } })
						}
						return new Response(archive)
					},
				}),
				uploadFetch: async (_url, init) => {
					puts++
					expect(new Headers(init.headers).get('authorization')).toBeNull()
					await new Response(init.body).arrayBuffer()
					return new Response(null)
				},
			})
			const publishedPlan = planZeropsRuntimePlacement(manifest, placement)
			const publishedKey = 'private-source-published-delivery-key-'.repeat(2)
			const publishedService = attachZeropsPreparedArtifacts({ fetch: async () => new Response(null, { status: 404 }) }, {
				port: h.port,
				publishedRuntime: published,
				provisioningKey: publishedKey,
				mutationRpcKey: 'source-mutation-private-key-'.repeat(2),
			})
			const publishedClient = new HttpZeropsPreparedArtifactClient({
				baseUrl: 'http://source',
				provisioningKey: publishedKey,
				fetch: (input, init) => publishedService.fetch(new Request(input, init)),
			})
			expect(await publishedClient.resolvePublishedBinding({ kind: 'published', commitSha: actualCommit }, h.request.allocationSha256, signal)).toEqual(
				placement,
			)
			expect(await publishedClient.resolveDataRegistration(publishedPlan.sourceIdentity, h.request.allocationSha256, signal)).toEqual(
				publishedRegistration,
			)
			expect(await publishedClient.resolveAuthorityInspection(publishedPlan.sourceIdentity, h.request.allocationSha256, signal))
				.toEqual(await h.port.resolveAuthorityInspection(receipt.sourceIdentity, h.request.allocationSha256, signal))
			const input = {
				plan: publishedPlan,
				state: { ...state, attemptId: 'actual-publication', trustedVersionId: 'published-trusted', generatedVersionId: 'published-generated' },
				schema: manifest.app.schema,
				signal,
			}
			const confirmed = await publishedClient.installData(input)
			expect(confirmed.sourceIdentity).toEqual({ kind: 'published', commitSha: actualCommit })
			expect(confirmed.evidenceSha256).toBe(installed.evidenceSha256)
			expect(await pg.db.prepare('SELECT evidence_json FROM fabrika_preview_install').first<{ evidence_json: string }>()).toEqual(prior)
			expect(await published.installData(input)).toEqual(confirmed)
			expect(downloads).toBe(0)
			await publishedClient.upload({
				plan: publishedPlan,
				state: input.state,
				role: 'generated',
				source: { repository: publishedPlan.repository, runId: 'actual-publication', sourceIdentity: { kind: 'published', commitSha: actualCommit } },
				appVersionId: input.state.generatedVersionId,
				uploadUrl: 'https://proxy.app-prg1.zerops.io/api/rest/object-storage/upload?signature=published',
				descriptorSha256: receipt.descriptorSha256,
				signal,
			})
			expect(downloads).toBe(2)
			expect(puts).toBe(1)
			expect(tokenMints).toBe(1)
			expect(publishedPlan.allocation).toEqual(plan.allocation)
			const trustedReceipt = await publishedClient.upload(installation.input)
			expect(trustedReceipt.sourceIdentity).toEqual({ kind: 'published', commitSha: actualCommit })
			expect(trustedReceipt.descriptorSha256).toBe(receipt.descriptorSha256)
			expect(await published.upload(installation.input)).toEqual(trustedReceipt)
			expect(h.counts().uploads).toBe(1)
			expect(new TextDecoder().decode(h.archives[0])).toContain(ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH)
			expect(downloads).toBe(6)
		} finally {
			await pg.close()
			await h.close()
		}
	},
	30_000,
)

test.skipIf(!hasPostgres)(
	'prepared SQL lost completion remains unknown across broker restart and never replays a real committed migration',
	async () => {
		const h = await preparedFixture({ backend: 'postgres' }), pg = await createPostgres('prepared_unknown')
		try {
			let opened = 0, batches = 0
			h.setOpenDatabase(async input => {
				opened++
				return {
					...input,
					close: async () => {},
					database: {
						prepare: text => pg.db.prepare(text),
						async batch<T>(statements: Parameters<typeof pg.db.batch>[0]) {
							batches++
							await pg.db.batch<T>(statements)
							throw new Error('real SQL commit reply lost')
						},
					},
				}
			})
			const signal = new AbortController().signal, receipt = await h.port.prepare(h.request, signal)
			const binding = await h.port.resolveBinding(receipt.sourceIdentity, h.request.allocationSha256, signal)
			const manifest = await h.port.resolveManifest(receipt.sourceIdentity, h.request.allocationSha256, signal)
			const plan = planZeropsRuntimePlacement(manifest, binding)
			const state = {
				attemptId: 'lost-install',
				trustedProjectId: binding.trustedProjectId,
				executionProjectId: binding.executionProjectId,
				trustedServiceId: h.allocation.trustedServiceId,
				generatedServiceId: h.allocation.generatedServiceId,
				postgresServiceId: h.allocation.postgresServiceId,
				trustedVersionId: '',
				generatedVersionId: '',
				processIds: [],
				userDataProcesses: [],
			}
			const input = { plan, state, schema: manifest.app.schema, signal }
			await expect(h.port.installData(input)).rejects.toThrow('outcome-unknown')
			expect(await pg.db.prepare('SELECT evidence_json FROM fabrika_preview_install').first()).not.toBeNull()
			await expect(h.restartPort().installData(input)).rejects.toThrow('outcome-unknown')
			expect({ opened, batches }).toEqual({ opened: 1, batches: 1 })
		} finally {
			await pg.close()
			await h.close()
		}
	},
	30_000,
)
