import type { SourcePublishedArtifactPort } from '@fabrika/source-zerops/published-artifact'
import { describe, expect, mock, test } from 'bun:test'
import { createControlRepositories } from '../db'
import type { Env } from '../env'
import { publishedDeploymentConfig } from '../node/published-deployment'
import { createFetchHandler } from '../node/server'
import { resolvePublishedDeployment } from '../published-deployment'
import { authenticatePublishedDeploymentCaller, parsePublishedDeploymentCallers, PUBLISHED_DEPLOYMENT_PATH } from '../published-deployment-transport'
import { FakeRepoSource } from '../repo-source'
import type { SourceConnectionPort } from '../source-connection-port'
import { createHarness } from './helpers/harness'
import { createPostgres, hasPostgres } from './helpers/postgres'
import { fakeControlProvider } from './helpers/provider'

const key = 'private-published-deployment-reader-caller-key'
const scope = { bindingId: '00000000-0000-7000-8000-000000000001', appId: 'demo', env: 'preview' }
const runId = '00000000-0000-7000-8000-000000000002'
const connection: SourceConnectionPort = {
	provider: 'cloudflare',
	inspect: async () => ({ state: 'anonymous' }),
	prepareCredential: async () => {
		throw new Error('unused')
	},
	activate: async () => {
		throw new Error('unused')
	},
	status: async () => ({ state: 'anonymous' }),
	configureWebhook: async () => {
		throw new Error('unused')
	},
	verifyInstallations: async () => ({ status: 'missing' }),
}

async function fixture(backend: 'sqlite' | 'postgres') {
	const h = backend === 'postgres' ? await createPostgres('published_read') : null
	const sqlite = h === null ? createHarness() : null
	const sql = h?.db ?? sqlite?.d1
	if (sql === undefined) throw new Error('missing fixture')
	const repositories = createControlRepositories(sql)
	let sourceCalls = 0
	const source: SourcePublishedArtifactPort = {
		async readPublishedArtifact() {
			sourceCalls++
			throw new Error('unexpected Source read')
		},
	}
	const env: Env = {
		DB: sql,
		REPOSITORIES: repositories,
		ENVIRONMENT: 'stage',
		ASSETS: { fetch: async () => new Response('assets') },
		RUN_LOGS: { put: async () => {}, get: async () => null, delete: async () => {} },
		DEPLOY_QUEUE: { send: async () => {} },
		WAIT_UNTIL: () => {},
		REPO_EVENTS: new FakeRepoSource(),
		FABRIKA_CONTROL_PUBLISHED_DEPLOYMENT_CALLERS: JSON.stringify([{ key, ...scope }]),
		DELIVERY_PUBLISHED_ARTIFACT_SOURCE: source,
	}
	await repositories.registry.createApp({ id: scope.appId, repoUrl: 'github.com/example/demo' })
	await repositories.registry.upsertAppEnv({
		appId: scope.appId,
		env: scope.env,
		namespaceId: null,
		provider: 'cloudflare',
		providerTargetJson: '{}',
		providerArtifactJson: '{}',
	})
	return {
		env,
		source,
		repositories,
		sourceCalls: () => sourceCalls,
		async close() {
			if (h !== null) await h.close()
			sqlite?.sqlite.close()
		},
	}
}

const backends: readonly ('sqlite' | 'postgres')[] = ['sqlite', 'postgres']
for (const backend of backends) {
	describe.skipIf(backend === 'postgres' && !hasPostgres)(`private published run reads on ${backend}`, () => {
		test('HTTP authenticates before consuming streams and rejects extra source coordinates without Source effects', async () => {
			const h = await fixture(backend)
			try {
				const handler = createFetchHandler(h.env, fakeControlProvider, connection)
				let reads = 0
				const unauthenticated = new Request(`https://control.test${PUBLISHED_DEPLOYMENT_PATH}`, {
					method: 'POST',
					body: new ReadableStream({
						pull(controller) {
							reads++
							controller.close()
						},
					}, { highWaterMark: 0 }),
				})
				const response = await handler(unauthenticated)
				expect(response.status).toBe(401)
				expect(reads).toBe(0)
				for (const extra of [{ commitSha: 'a'.repeat(40) }, { files: [] }, { bindingId: scope.bindingId }]) {
					const invalid = await handler(
						new Request(`https://control.test${PUBLISHED_DEPLOYMENT_PATH}`, {
							method: 'POST',
							headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
							body: JSON.stringify({ runId, ...extra }),
						}),
					)
					expect(invalid.status).toBe(400)
				}
				const oversized = await handler(
					new Request(`https://control.test${PUBLISHED_DEPLOYMENT_PATH}`, {
						method: 'POST',
						headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
						body: ' '.repeat(16 * 1024 + 1),
					}),
				)
				expect(oversized.status).toBe(413)
				expect(h.sourceCalls()).toBe(0)
			} finally {
				await h.close()
			}
		})

		test('missing or wrong-scope runs share 404; pending and classic running runs cannot become published evidence', async () => {
			const h = await fixture(backend)
			try {
				await expect(resolvePublishedDeployment(h.env, h.source, { runId }, [scope], AbortSignal.timeout(5000))).rejects.toMatchObject({
					httpStatus: 404,
					message: 'published deployment not found',
				})
				await h.repositories.runs.createRun({
					id: runId,
					appId: scope.appId,
					env: scope.env,
					ref: 'refs/heads/main',
					trigger: 'manual',
					commitSha: 'a'.repeat(40),
				})
				await expect(resolvePublishedDeployment(h.env, h.source, { runId }, [{ ...scope, env: 'other' }], AbortSignal.timeout(5000))).rejects
					.toMatchObject({ httpStatus: 404, message: 'published deployment not found' })
				await expect(resolvePublishedDeployment(h.env, h.source, { runId }, [scope], AbortSignal.timeout(5000))).rejects.toMatchObject({
					httpStatus: 409,
				})
				await h.repositories.runs.markRunStarted(runId, `runs/${runId}/logs.ndjson`)
				await expect(resolvePublishedDeployment(h.env, h.source, { runId }, [scope], AbortSignal.timeout(5000))).rejects.toMatchObject({
					httpStatus: 404,
				})
				expect(h.sourceCalls()).toBe(0)
			} finally {
				await h.close()
			}
		})
	})
}

test('private reader scopes require independent credentials and retain all exact authorized bindings', async () => {
	const text = JSON.stringify([{ key, ...scope }, { key, ...scope, appId: 'other' }])
	expect(() => parsePublishedDeploymentCallers(text, [key])).toThrow()
	expect(await authenticatePublishedDeploymentCaller(parsePublishedDeploymentCallers(text, []), { secret: key })).toEqual([scope, {
		...scope,
		appId: 'other',
	}])
	await expect(
		authenticatePublishedDeploymentCaller(parsePublishedDeploymentCallers(text, []), { secret: 'different-private-reader-caller-key-value' }),
	).rejects.toMatchObject({ httpStatus: 401 })
	const config = {
		FABRIKA_CONTROL_PUBLISHED_DEPLOYMENT_CALLERS: text,
		FABRIKA_ZEROPS_SOURCE_URL: 'http://source:3000',
		FABRIKA_ZEROPS_SOURCE_PUBLISHED_ARTIFACT_KEY: 'separate-private-published-Source-read-key',
	}
	expect(publishedDeploymentConfig(config).DELIVERY_PUBLISHED_ARTIFACT_SOURCE).toBeDefined()
	for (
		const collision of [
			{ FABRIKA_ZEROPS_SOURCE_RPC_KEY: key },
			{ FABRIKA_ZEROPS_PROXY_IAM_KEY: key },
			{ FABRIKA_ZEROPS_SOURCE_PUBLISHED_ARTIFACT_KEY: key },
		]
	) expect(() => publishedDeploymentConfig({ ...config, ...collision })).toThrow()
})

test('native reader refuses an invalid credential before composing Source or malformed registry configuration', async () => {
	mock.module('cloudflare:workers', () => ({
		WorkerEntrypoint: class {
			constructor(readonly ctx: unknown, readonly env: unknown) {}
		},
	}))
	const { ControlPublishedDeployment } = await import('../published-deployment-worker')
	const control: unknown = Reflect.construct(ControlPublishedDeployment, [{ waitUntil: () => {} }, {
		FABRIKA_CONTROL_PUBLISHED_DEPLOYMENT_CALLERS: JSON.stringify([{ key, ...scope }]),
		FABRIKA_SOURCE_BUILDER_BINDINGS: 'malformed',
	}])
	if (!(control instanceof ControlPublishedDeployment)) throw new Error('missing native reader')
	await expect(control.resolvePublishedDeployment({ secret: 'invalid-private-reader-caller-key-value' }, { runId })).rejects.toMatchObject({
		httpStatus: 401,
	})
	expect(Object.hasOwn(ControlPublishedDeployment.prototype, 'fetch')).toBe(false)
})
