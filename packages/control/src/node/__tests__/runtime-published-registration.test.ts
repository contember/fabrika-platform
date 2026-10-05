import {
	compileFabrikaManifest,
	createZeropsArtifactSourceDescriptor,
	finalizeZeropsRuntimePlacement,
	zeropsRuntimeRolesFromAllocation,
} from '@fabrika/provider-zerops'
import { ZEROPS_PREPARED_ARTIFACT_RESPONSE_MAX_BYTES } from '@fabrika/source-zerops/prepared-transport'
import { parseZeropsPublishedRuntimeRegistration } from '@fabrika/source-zerops/published-runtime'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { HostedTrustedCompiler } from '../../../../builder-hosted-spike/src/hosted-compiler'
import { createHostedZeropsPublishedArtifacts } from '../../../../builder-hosted-spike/src/hosted-zerops-published-artifacts'
import { createHostedZeropsPublishedArtifactsHttp } from '../../../../builder-hosted-spike/src/hosted-zerops-published-transport'
import { sha256 } from '../../../../builder-hosted-spike/src/persistence/contracts'
import { HostedLifecycleStore } from '../../../../builder-hosted-spike/src/persistence/hosted-lifecycle'
import { SqlBuilderStore } from '../../../../builder-hosted-spike/src/persistence/repository'
import { allocation, config, descriptor } from '../../../../provider-zerops/src/__tests__/runtime-placement-fixture'
import { createHarness } from '../../__tests__/helpers/harness'
import { createPostgres, hasPostgres } from '../../__tests__/helpers/postgres'
import { fakeControlProvider } from '../../__tests__/helpers/provider'
import { createControlRepositories } from '../../db'
import { deliveryRegistrationIdentity } from '../../delivery-registration'
import type { Env } from '../../env'
import { enrollTrustedHostedDeliveryBinding } from '../../hosted-delivery-binding'
import { FakeRepoSource } from '../../repo-source'
import { unavailableSourceConnection } from '../../source-connection-port'
import {
	createBuilderPublishedRegistrationReader,
	RUNTIME_PUBLISHED_REGISTRATION_PATH,
	runtimePublishedRegistrationConfig,
} from '../runtime-published-registration'
import { createFetchHandler } from '../server'

const key = 'private-Source-Control-published-registration-key'
const readKey = 'private-Control-Builder-published-index-read-key'
const prepareKey = 'private-Builder-published-preparation-key'
const bindingId = '019a042c-1122-7000-8000-000000000001'
const commitSha = 'a'.repeat(40)

async function fixture(backend: 'sqlite' | 'postgres', largeRegistration = false) {
	const pg = backend === 'postgres' ? await createPostgres('published_registration') : null
	const sqlite = pg === null ? createHarness() : null
	const sql = pg?.db ?? sqlite?.d1
	if (sql === undefined) throw new Error('missing fixture database')
	for (
		const file of [
			'0001_builder.sql',
			'0002_execution_handles.sql',
			'0003_project_bindings.sql',
			'0004_hosted_lifecycle.sql',
			'0005_hosted_published_artifacts.sql',
		]
	) {
		const text = readFileSync(`${import.meta.dir}/../../../../builder-hosted-spike/src/persistence/migrations/${file}`, 'utf8')
		for (const statement of text.split(';').map(part => part.trim()).filter(Boolean)) await sql.prepare(statement).run()
	}
	const store = new SqlBuilderStore(sql)
	const project = await store.createProject('Requests', 'Track requests.', {
		summary: 'Requests',
		decisions: ['Isolated data'],
		acceptance: ['Requests persist'],
	}, 'employee')
	const revision = await store.revision(project.currentRevision)
	const journal = new HostedLifecycleStore(store)
	const preview = await journal.accept({
		projectId: project.id,
		revisionId: revision.id,
		revisionDigest: revision.digest,
		actor: 'employee',
		kind: 'preview',
		idempotencyKey: 'original-preview',
		payload: {},
	})
	await journal.transition(preview, 'completed')
	const published = await journal.accept({
		projectId: project.id,
		revisionId: revision.id,
		revisionDigest: revision.digest,
		actor: 'employee',
		kind: 'publish',
		idempotencyKey: 'published-source',
		payload: {},
	})
	await journal.transition(published, 'completed')
	const capturedAllocation = { ...allocation, request: { ...allocation.request, roles: { ...allocation.request.roles, revisionId: revision.id } } }
	const roles = zeropsRuntimeRolesFromAllocation(capturedAllocation)
	const sourceDescriptor = largeRegistration
		? await createZeropsArtifactSourceDescriptor(
			`${descriptor.contents}\n#${'\t'.repeat(256 * 1024 - new TextEncoder().encode(descriptor.contents).byteLength - 2)}`,
		)
		: descriptor
	const migrationContents = largeRegistration ? `/*${'\u0001'.repeat(256 * 1024 - 4)}*/` : 'SELECT 1;'
	const placement = finalizeZeropsRuntimePlacement(capturedAllocation, { commitSha, sourceDescriptorSha256: sourceDescriptor.sha256 })
	const manifest = compileFabrikaManifest({ ...config, target: { ...config.target, runtimeRoles: roles } }, 'preview', sourceDescriptor, placement)
	const registration = {
		manifest,
		sourceGeneration: 'b'.repeat(64),
		preparedSourceIdentity: { kind: 'preview', revisionId: revision.id, compilationDigest: 'c'.repeat(64), preparedArtifactSha256: 'd'.repeat(64) },
		registration: {
			placement,
			schema: null,
			datasetId: 'dataset',
			generation: revision.digest,
			executionFence: 1,
			definitionSha256: 'e'.repeat(64),
			migration: { path: 'migration.sql', contents: migrationContents, sha256: sha256(migrationContents) },
			files: { trusted: [{ path: 'trusted.ts', sha256: 'f'.repeat(64) }], generated: [{ path: 'generated.ts', sha256: '1'.repeat(64) }] },
			privateSourceBinding: { connectionId: 'connection', installationId: 42 },
		},
	}
	parseZeropsPublishedRuntimeRegistration(registration)
	const document = JSON.stringify({
		runId: crypto.randomUUID(),
		revisionId: revision.id,
		previewOperationId: preview.id,
		sourceOperationId: published.id,
		publicationId: crypto.randomUUID(),
		revisionDigest: revision.digest,
		compilationDigest: 'c'.repeat(64),
		checkId: crypto.randomUUID(),
		modelDigest: 'e'.repeat(64),
		trustedSourceBundleSha256: '2'.repeat(64),
		preparedSourceIdentity: registration.preparedSourceIdentity,
		registration,
	})
	await sql.prepare(`INSERT INTO builder_hosted_published_artifacts
		(commit_sha, allocation_sha256, revision_id, preview_operation_id, source_operation_id, run_id, document, document_sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
		.bind(commitSha, roles.allocationSha256, revision.id, preview.id, published.id, crypto.randomUUID(), document, sha256(document)).run()
	let effects = 0
	const artifacts = createHostedZeropsPublishedArtifacts({
		store,
		compiler: new HostedTrustedCompiler({ store, organizationId: 'test', registrations: [] }),
		prepared: {
			inspect: async () => {
				effects++
				throw new Error('read must not prepare Source')
			},
		},
		resolvePublishedDeployment: async () => {
			effects++
			throw new Error('read must not resolve or prepare run')
		},
	})
	const builder = createHostedZeropsPublishedArtifactsHttp({ artifacts, readKey, prepareKey, forbiddenKeys: [key] })
	let reads = 0, beforeRead: (() => Promise<void>) | undefined
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		async fetch(request) {
			reads++
			expect(new URL(request.url).pathname).toBe('/private/zerops-published-artifacts/registration')
			expect(request.headers.get('authorization')).toBe(`Bearer ${readKey}`)
			await beforeRead?.()
			return builder.fetch(request)
		},
	})
	const repositories = createControlRepositories(sql)
	await sql.prepare(`INSERT INTO github_source_connections_keyed (
		connection_id, transport_kind, app_id, app_slug, app_html_url, app_owner, app_name, app_public,
		credential_sha256, webhook_url, webhook_secret_ref, installation_id,
		installation_account_login, installation_selection, verified_repositories_json,
		requested_repositories_json, connected_by, connected_at, verified_at, version
	) VALUES ('connection', 'keyed-v2', '123', 'example-app', 'https://github.com/apps/example-app', 'example', 'Example', 0,
		?, 'https://control.test/webhooks/github/connection', 'vault:webhook', 42, 'example', 'selected', '[]', '[]', 'employee', 1, 1, 1)`)
		.bind('a'.repeat(64)).run()
	await repositories.registry.createApp({
		id: placement.appId,
		repoUrl: 'github.com/example/demo',
		githubConnectionId: 'connection',
		githubInstallationId: 42,
	})
	const envelope = JSON.stringify({ provider: 'zerops', version: 1, payload: {} })
	await repositories.registry.upsertAppEnv({
		appId: placement.appId,
		env: placement.env,
		namespaceId: null,
		provider: 'zerops',
		providerTargetJson: envelope,
		providerArtifactJson: envelope,
	})
	await enrollTrustedHostedDeliveryBinding(repositories, {
		bindingId,
		registration: await deliveryRegistrationIdentity(repositories, placement.appId, placement.env),
		source: {
			provider: 'zerops',
			owner: 'example',
			repository: 'demo',
			installationId: 42,
			connectionId: 'connection',
			baseRef: 'refs/heads/main',
			ref: 'refs/heads/fabrika/template',
		},
	})
	const env: Env = {
		DB: sql,
		REPOSITORIES: repositories,
		ENVIRONMENT: 'stage',
		ASSETS: { fetch: async () => new Response('assets') },
		RUN_LOGS: { put: async () => {}, get: async () => null, delete: async () => {} },
		DEPLOY_QUEUE: { send: async () => {} },
		WAIT_UNTIL: () => {},
		REPO_EVENTS: new FakeRepoSource(),
	}
	const source = {
		FABRIKA_CONTROL_BUILDER_PUBLISHED_ARTIFACT_ORIGIN: server.url.origin,
		FABRIKA_CONTROL_BUILDER_PUBLISHED_ARTIFACT_READ_KEY: readKey,
		FABRIKA_CONTROL_RUNTIME_PUBLISHED_REGISTRATION_CALLERS: JSON.stringify([{ key, bindingId, appId: placement.appId, env: placement.env }]),
		FABRIKA_BUILDER_ZEROPS_PUBLISHED_PREPARE_KEY: prepareKey,
	}
	Object.assign(env, runtimePublishedRegistrationConfig(env, source))
	const handler = createFetchHandler(env, fakeControlProvider, unavailableSourceConnection('zerops'))
	const input = { sourceIdentity: { kind: 'published', commitSha }, allocationSha256: roles.allocationSha256 }
	const request = (body: unknown = input, secret = key) =>
		new Request(`http://control${RUNTIME_PUBLISHED_REGISTRATION_PATH}`, {
			method: 'POST',
			headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
			body: JSON.stringify(body),
		})
	return {
		env,
		source,
		sql,
		handler,
		input,
		registration,
		request,
		counts: () => ({ reads, effects }),
		beforeRead: (callback: () => Promise<void>) => {
			beforeRead = callback
		},
		async close() {
			server.stop(true)
			await pg?.close()
			sqlite?.sqlite.close()
		},
	}
}

const backends: readonly ('sqlite' | 'postgres')[] = ['sqlite', 'postgres']
for (const backend of backends) {
	describe.skipIf(backend === 'postgres' && !hasPostgres)(`published registration relay on ${backend}`, () => {
		test('mounted Control and Builder registration readers round-trip domain-valid escaped envelopes above the old 2 MB limit', async () => {
			const h = await fixture(backend, true)
			try {
				const snapshot = (await h.sql.prepare('SELECT * FROM builder_hosted_published_artifacts').all()).results
				const result = await h.handler(h.request())
				expect(result.status).toBe(200)
				const body = await result.text(), length = new TextEncoder().encode(body).byteLength
				expect(length).toBeGreaterThan(2_000_000)
				expect(length).toBeLessThanOrEqual(ZEROPS_PREPARED_ARTIFACT_RESPONSE_MAX_BYTES)
				const envelope = z.object({ result: z.unknown() }).strict().parse(JSON.parse(body))
				expect(parseZeropsPublishedRuntimeRegistration(envelope.result)).toEqual(parseZeropsPublishedRuntimeRegistration(h.registration))
				expect((await h.sql.prepare('SELECT * FROM builder_hosted_published_artifacts').all()).results).toEqual(snapshot)
				expect(h.counts()).toEqual({ reads: 1, effects: 0 })
			} finally {
				await h.close()
			}
		})

		test('default configuration mounts the exact route through real HTTP to the immutable Builder SQL index without writes', async () => {
			const h = await fixture(backend)
			try {
				const snapshot = async () => (await h.sql.prepare('SELECT * FROM builder_hosted_published_artifacts').all()).results
				const before = await snapshot()
				const result = await h.handler(h.request())
				expect(result.status).toBe(200)
				expect(result.headers.get('cache-control')).toBe('no-store')
				expect(await result.text()).toBe(JSON.stringify({ result: h.registration }))
				expect(await snapshot()).toEqual(before)
				expect(h.counts()).toEqual({ reads: 1, effects: 0 })
				const changed = await h.handler(h.request({ ...h.input, sourceIdentity: { kind: 'published', commitSha: 'b'.repeat(40) } }))
				expect(changed.status).not.toBe(200)
				await h.sql.prepare('UPDATE builder_hosted_published_artifacts SET document = ?').bind('{}').run()
				expect((await h.handler(h.request())).status).not.toBe(200)
				expect(h.counts()).toEqual({ reads: 3, effects: 0 })
			} finally {
				await h.close()
			}
		})

		test('wrong and prepare keys, extra coordinates, oversized streams and missing caller binding refuse before Builder reads', async () => {
			const h = await fixture(backend)
			try {
				for (const secret of [prepareKey, readKey, 'wrong-private-published-registration-key']) {
					expect((await h.handler(h.request(h.input, secret))).status).toBe(401)
				}
				let pulls = 0
				expect(
					(await h.handler(
						new Request(`http://control${RUNTIME_PUBLISHED_REGISTRATION_PATH}`, {
							method: 'POST',
							body: new ReadableStream({
								pull(controller) {
									pulls++
									controller.close()
								},
							}, { highWaterMark: 0 }),
						}),
					)).status,
				).toBe(401)
				expect(pulls).toBe(0)
				for (const extra of [{ appId: 'foreign' }, { paths: [] }, { allocation: {} }]) {
					expect((await h.handler(h.request({ ...h.input, ...extra }))).status).toBe(400)
				}
				expect((await h.handler(h.request({ ...h.input, padding: 'x'.repeat(16_384) }))).status).toBe(413)
				await h.sql.prepare('DELETE FROM delivery_hosted_bindings').run()
				expect((await h.handler(h.request())).status).toBe(404)
				expect(h.counts()).toEqual({ reads: 0, effects: 0 })
			} finally {
				await h.close()
			}
		})

		test('live registration drift during indexed read refuses the final response', async () => {
			const h = await fixture(backend)
			try {
				h.beforeRead(async () => {
					await h.env.REPOSITORIES.registry.updateApp(h.registration.registration.placement.appId, { defaultBranch: 'changed' })
				})
				expect((await h.handler(h.request())).status).toBe(404)
				expect(h.counts()).toEqual({ reads: 1, effects: 0 })
			} finally {
				await h.close()
			}
		})

		test('a structurally valid indexed registration cannot replace the scoped private Source binding', async () => {
			const h = await fixture(backend)
			try {
				const row = await h.sql.prepare('SELECT document FROM builder_hosted_published_artifacts').first<{ document: string }>()
				if (row === null) throw new Error('missing index fixture')
				const pin = z.object({ registration: z.unknown() }).passthrough().parse(JSON.parse(row.document))
				const document = JSON.stringify({
					...pin,
					registration: {
						...h.registration,
						registration: { ...h.registration.registration, privateSourceBinding: { connectionId: 'foreign-connection', installationId: 42 } },
					},
				})
				await h.sql.prepare('UPDATE builder_hosted_published_artifacts SET document = ?, document_sha256 = ?').bind(document, sha256(document)).run()
				expect((await h.handler(h.request())).status).toBe(404)
				expect(h.counts()).toEqual({ reads: 1, effects: 0 })
			} finally {
				await h.close()
			}
		})
	})
}

test('Control registration reader cancels declared and streamed responses above the canonical budget without draining', async () => {
	for (const declared of [true, false]) {
		let pulls = 0, cancellations = 0
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulls++
				controller.enqueue(new Uint8Array(ZEROPS_PREPARED_ARTIFACT_RESPONSE_MAX_BYTES + 1))
			},
			cancel() {
				cancellations++
			},
		}, { highWaterMark: 0 })
		const reader = createBuilderPublishedRegistrationReader({
			origin: 'http://builder',
			key: readKey,
			fetch: async () =>
				new Response(body, {
					headers: {
						'content-type': 'application/json',
						...(declared ? { 'content-length': String(ZEROPS_PREPARED_ARTIFACT_RESPONSE_MAX_BYTES + 1) } : {}),
					},
				}),
		})
		await expect(
			reader.resolveRegistration({ sourceIdentity: { kind: 'published', commitSha }, allocationSha256: 'a'.repeat(64) }, new AbortController().signal),
		).rejects.toThrow()
		expect(pulls).toBe(declared ? 0 : 1)
		expect(cancellations).toBe(1)
	}
})

test('published registration startup requires a complete group and independent read credentials', async () => {
	const h = await fixture('sqlite')
	try {
		for (const name of Object.keys(h.source).filter(name => name !== 'FABRIKA_BUILDER_ZEROPS_PUBLISHED_PREPARE_KEY')) {
			const source: Record<string, string | undefined> = { ...h.source, [name]: undefined }
			expect(() => runtimePublishedRegistrationConfig(h.env, source)).toThrow('incomplete')
		}
		expect(() => runtimePublishedRegistrationConfig(h.env, { ...h.source, FABRIKA_CONTROL_BUILDER_PUBLISHED_ARTIFACT_READ_KEY: prepareKey })).toThrow(
			'separate',
		)
		expect(() =>
			runtimePublishedRegistrationConfig(h.env, {
				...h.source,
				FABRIKA_CONTROL_RUNTIME_PUBLISHED_REGISTRATION_CALLERS: JSON.stringify([{ key: readKey, bindingId, appId: 'demo', env: 'preview' }]),
			})
		).toThrow('separate')
		expect(runtimePublishedRegistrationConfig(h.env, {})).toEqual({})
	} finally {
		await h.close()
	}
})
