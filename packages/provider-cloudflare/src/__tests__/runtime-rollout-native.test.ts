import type { AccessTokenClaims, DataAuthoritySnapshot } from '@fabrika/auth-core'
import { encodeProxyManifestJson, parseProxyManifestJson } from '@fabrika/proxy-contract'
import { afterAll, afterEach, beforeAll, expect, mock, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { D1Database as NativeD1, ServiceReference, Worker } from 'oblaka-iac'
import { getPlatformProxy } from 'wrangler'
import {
	compileDefinitionInstall,
	createGeneratedDataEntrypoint,
	createTrustedFrontdoor,
	DataService,
	type DataServiceOptions,
} from '../../../data-core/src/index'
import { defineApp } from '../authoring'
import { cloudflareArtifact } from '../codec'
import {
	createD1RuntimeRolloutCustody,
	createNativeRuntimeDeployment,
	type NativeWorkerArtifact,
	openRuntimeRollout,
	RUNTIME_ROLLOUT_CUSTODY_SQL,
	type RuntimeRolloutInput,
	type RuntimeRolloutRecipe,
} from '../runtime-rollout'
import {
	createNativeBootstrapPreparer,
	createNativeCandidateProbeHandler,
	createNativeCandidateVerifier,
	createNativeProxySelectionReader,
	NATIVE_CANDIDATE_PROBE_PATH,
	nativeCandidateProof,
	type NativeCandidateRuntimeProbe,
	nativeCanonical,
	nativeDigest,
	nativeObject,
	type NativeProbeInput,
	proofFor,
} from '../runtime-rollout-native'
import type { NativePrivateProbeRouterEnv } from '../runtime-rollout-native-probe-router'
import {
	createNativeProbeRoutingClient,
	createNativeRuntimeRolloutCollaborators,
	createNativeRuntimeRolloutWorkflow,
	NATIVE_PRIVATE_PROBE_ROUTER_SOURCE,
	type NativeCompiledWorkerReference,
	type NativeRuntimeRolloutApproval,
	type NativeRuntimeRolloutWorkflowConfiguration,
	parseNativeRuntimeRolloutApproval,
	readNativeCandidateIdentity,
	RUNTIME_PROBE_ROUTER_CUSTODY_SQL,
} from '../runtime-rollout-native-root'
import { nativeProbeRoutingInput } from '../runtime-rollout-probe'
import type { NativeProbeRoutingNamespace } from '../runtime-rollout-probe-contract'

mock.module('cloudflare:workers', () => ({
	DurableObject: class<E> {
		constructor(readonly ctx: unknown, readonly env: E) {}
	},
	WorkerEntrypoint: class<E> {
		constructor(readonly ctx: unknown, readonly env: E) {}
	},
}))
const { NativeRuntimeProxySelection, NativeRuntimeProbeRouting, createNativeProxyActivator } = await import('../runtime-rollout-native-worker')
const { Data: BootstrapData, default: bootstrapHandler } = await import('../runtime-rollout-native-bootstrap')

const key = 'operator-private-rollout-key-32-bytes-minimum'
const probeKey = 'dedicated-private-probe-key-32-bytes-minimum'
let local: Awaited<ReturnType<typeof getPlatformProxy<{ DB: D1Database }>>>
let directory: string
let bootstrapSource: string
const spies: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>[] = []
beforeAll(async () => {
	directory = await mkdtemp('/tmp/opencode/native-rollout-')
	const configPath = `${directory}/wrangler.json`
	await writeFile(
		configPath,
		JSON.stringify({
			name: 'native-rollout-unit',
			compatibility_date: '2026-10-01',
			d1_databases: [{ binding: 'DB', database_name: 'native-rollout-test', database_id: '00000000-0000-4000-8000-000000000001' }],
		}),
	)
	local = await getPlatformProxy({ configPath, persist: false, remoteBindings: false, envFiles: [] })
	await local.env.DB.exec(RUNTIME_ROLLOUT_CUSTODY_SQL.replaceAll('\n', ' '))
	await local.env.DB.exec(RUNTIME_PROBE_ROUTER_CUSTODY_SQL.replaceAll('\n', ' '))
	await local.env.DB.exec('CREATE TABLE test_native_compiler_approvals (reference TEXT PRIMARY KEY, receipt TEXT NOT NULL)')
	const bundle = await Bun.build({
		entrypoints: [`${import.meta.dir}/../runtime-rollout-native-bootstrap.ts`],
		target: 'browser',
		external: ['cloudflare:workers'],
	})
	if (!bundle.success || bundle.outputs.length !== 1) throw new Error('Bootstrap compilation failed')
	bootstrapSource = await bundle.outputs[0].text()
}, 30_000)
afterEach(() => {
	for (const spy of spies.splice(0).reverse()) spy.mockRestore()
})
afterAll(async () => {
	await local?.dispose()
	if (directory) await rm(directory, { recursive: true, force: true })
})

class Storage {
	values = new Map<string, unknown>()
	completionFailure = false
	async get<T>(name: string): Promise<T | undefined> {
		const value = this.values.get(name)
		return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
	}
	async put(name: string, value: unknown): Promise<void> {
		this.values.set(name, structuredClone(value))
	}
	async transaction<T>(operation: (storage: Storage) => Promise<T>): Promise<T> {
		const before = structuredClone(this.values)
		try {
			const result = await operation(this)
			if (this.completionFailure) throw new Error('secret-bearing storage failure')
			return result
		} catch (error) {
			this.values = before
			throw error
		}
	}
}

class TestId {
	constructor(readonly name: string) {}
	toString(): string {
		return this.name
	}
	equals(other: DurableObjectId): boolean {
		return this.name === other.toString()
	}
}

class R2Objects {
	readonly values = new Map<string, string>()
	async get(key: string): Promise<R2ObjectBody | null> {
		const value = this.values.get(key)
		if (value === undefined) return null
		const response = new Response(value)
		const body = response.body
		if (body === null) throw new Error('Missing R2 fixture body')
		return {
			key,
			version: 'immutable-test-version',
			size: new TextEncoder().encode(value).byteLength,
			etag: 'fixture',
			httpEtag: '"fixture"',
			checksums: { toJSON: () => ({}) },
			uploaded: new Date(0),
			storageClass: 'Standard',
			body,
			get bodyUsed() {
				return response.bodyUsed
			},
			writeHttpMetadata() {},
			arrayBuffer: () => response.arrayBuffer(),
			bytes: () => response.bytes(),
			text: () => response.text(),
			json: <T>() => response.json<T>(),
			blob: () => response.blob(),
		}
	}
}

async function fixture({ stageInstall = false } = {}) {
	const suffix = crypto.randomUUID().slice(0, 8)
	const scope = `account/demo-${suffix}/preview`
	const entityId = crypto.randomUUID()
	const fieldId = crypto.randomUUID()
	const actionId = crypto.randomUUID()
	const definition: DataServiceOptions['definition'] = {
		formatVersion: 1,
		kernelVersion: 1,
		schemaRevisionId: crypto.randomUUID(),
		entities: [{
			id: entityId,
			name: 'Item',
			fields: [{ id: fieldId, name: 'name', scalar: { type: 'text', maxLength: 100 }, nullable: false }],
			unique: [],
			indexes: [],
		}],
		relations: [],
		workflows: [],
		actions: [{
			id: actionId,
			name: 'Read',
			mode: 'read',
			permission: 'items.read',
			input: [],
			transitionIds: [],
			integrationIds: [],
			access: [{ entityId, operations: ['read'], readFields: [fieldId], writeFields: [], filterFields: [], orderFields: [], where: { all: [] } }],
		}],
	}
	const binding = {
		projectId: crypto.randomUUID(),
		appId: 'demo',
		environment: 'preview',
		datasetId: crypto.randomUUID(),
		revisionId: crypto.randomUUID(),
		generation: 'a'.repeat(64),
		executionFence: 1,
		constraintsDigest: 'c'.repeat(64),
	}
	const plan = await compileDefinitionInstall({ definition, dialect: 'sqlite', ...binding })
	const migrationSource = plan.statements.map(statement => {
		let index = 0
		return `${
			statement.text.replace(/\?/g, () => {
				const value = statement.values[index++]
				if (value === null) return 'NULL'
				if (typeof value === 'number' && Number.isFinite(value)) return String(value)
				if (typeof value === 'string') return `'${value.replaceAll("'", "''")}'`
				throw new Error('Unsupported fixture SQL value')
			})
		};`
	}).join('\n')
	if (!stageInstall) await local.env.DB.batch(plan.statements.map(statement => local.env.DB.prepare(statement.text).bind(...statement.values)))
	const authority: DataAuthoritySnapshot = {
		authorityRef: 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc',
		actorId: 'alice',
		principalType: 'user',
		provenance: { kind: 'session', sessionId: 'source-session' },
		grantIds: ['grant'],
		permissions: [{ action: 'items.read' }],
		authorityGeneration: 'b'.repeat(64),
		expiresAt: Math.floor(Date.now() / 1000) + 60,
	}
	const calls = { kernel: 0, generated: 0, registration: 0 }
	let enabled = true
	let healthHealthy = true
	const service = new DataService({
		database: local.env.DB,
		binding,
		definition,
		operatorPolicy: { owner: 'actor', scopes: null, entityAccess: definition.actions[0].access },
		cursorKey: await crypto.subtle.importKey('raw', new Uint8Array(32).fill(17), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']),
		authorizer: {
			async establish() {
				return { ok: true, authority }
			},
			async refresh() {
				return { ok: true, authority }
			},
			async prepareDispatch() {
				throw new Error('Read-only health must not dispatch')
			},
		},
		integrations: [],
	})
	if (!stageInstall) await service.initializeCustody()
	const claims: AccessTokenClaims = {
		iss: 'https://iam.example',
		aud: 'demo',
		app: 'demo',
		sub: 'alice',
		ptype: 'user',
		iat: Math.floor(Date.now() / 1000) - 1,
		exp: Math.floor(Date.now() / 1000) + 60,
		label: 'Alice',
		perms: [],
		authentication: { kind: 'session', sessionId: 'source-session' },
	}
	const data = createGeneratedDataEntrypoint(service)
	const frontdoor = createTrustedFrontdoor({
		definition,
		routes: [{ path: '/read', method: 'GET', actionId }],
		sourceApp: 'demo',
		sourceAudience: 'demo',
		verifier: {
			async verify() {
				return claims
			},
		},
		dataService: service,
		allowedOrigins: ['https://preview.example'],
		runtime: {
			async invoke(input) {
				calls.generated++
				expect(input.request.headers.has('x-fabrika-token')).toBe(false)
				expect(input.request.headers.has('x-fabrika-rollout-key')).toBe(false)
				const result = await data.execute({
					version: 1,
					requestId: crypto.randomUUID(),
					capability: input.invocation.capability,
					command: {
						type: 'query',
						query: { entityId, fields: [fieldId], where: { all: [] }, orderBy: [], page: { limit: 1, cursor: null }, count: true, relations: [] },
					},
				})
				calls.kernel++
				return healthHealthy ? Response.json(result) : new Response(null, { status: 503 })
			},
		},
	})
	const trustedSource = 'export default { fetch() { return new Response(null, {status:404}) } }'
	const generatedSource = 'export default { fetch() { return new Response("generated") } }'
	const proxySource = 'export default { fetch() { return new Response("proxy") } }'
	const trusted: NativeWorkerArtifact = {
		role: 'trusted',
		name: `preview-demo-${suffix}-trusted-r1`,
		module: 'index.js',
		source: trustedSource,
		digest: await nativeDigest(trustedSource),
		compatibilityDate: '2026-10-01',
		compatibilityFlags: [],
		services: [{ binding: 'IAM', service: 'iam-worker' }],
		variables: {},
		databaseName: `preview-demo-${suffix}-data-r1`,
		priorVersion: null,
	}
	const identity: NativeProbeInput = {
		operation: suffix,
		registration: {
			revision: 'r1',
			logicalDatasetId: binding.datasetId,
			datasetName: trusted.databaseName ?? '',
			actionModelDigest: await nativeDigest(nativeCanonical(definition.actions)),
			bootstrapDigest: await nativeDigest(bootstrapSource),
			trustedDigest: trusted.digest,
			generatedDigest: await nativeDigest(generatedSource),
			iamGeneration: 'iam-1',
		},
		datasetId: crypto.randomUUID(),
		trusted: { name: trusted.name, version: 'trusted-version', digest: trusted.digest },
		generated: { name: `preview-demo-${suffix}-generated-r1`, version: 'generated-version', digest: await nativeDigest(generatedSource) },
	}
	const kernel = {
		datasetId: binding.datasetId,
		revisionId: binding.revisionId,
		generation: binding.generation,
		executionFence: 1,
		definitionDigest: plan.definitionDigest,
	}
	const hooks: NativeCandidateRuntimeProbe = {
		async inspectRegistration() {
			calls.registration++
			return {
				revision: 'r1',
				datasetId: identity.registration.logicalDatasetId,
				actionModelDigest: identity.registration.actionModelDigest,
				iamGeneration: 'iam-1',
				enabled,
			}
		},
		async runReadOnlyHealth(challenge, signal) {
			const response = await frontdoor.fetch(
				new Request('https://preview.example/read', { signal, headers: { 'x-fabrika-token': 'private-synthetic-source-jwt' } }),
			)
			if (response.status !== 200) throw new Error('Synthetic health failed')
			return { challenge, proof: proofFor(identity), kernel }
		},
	}
	const handler = createNativeCandidateProbeHandler({ key: stageInstall ? probeKey : key, identity, kernel, database: local.env.DB, runtime: hooks })
	const verifier = createNativeCandidateVerifier({
		key,
		candidates: [{
			operation: identity.operation,
			registration: identity.registration,
			trustedName: identity.trusted.name,
			generatedName: identity.generated.name,
			binding: { fetch: request => handler.fetch(new Request(request)) },
		}],
	})
	const artifacts = new R2Objects()
	artifacts.values.set(`bootstrap/${suffix}`, bootstrapSource)
	const prepareBootstrap = createNativeBootstrapPreparer({
		artifacts,
		approvals: [{ trustedName: trusted.name, registration: identity.registration, key: `bootstrap/${suffix}` }],
	})
	const candidate = { name: `preview-demo-${suffix}-proxy`, version: 'proxy-version', digest: await nativeDigest(proxySource) }
	const custody = createD1RuntimeRolloutCustody(local.env.DB)
	const intent = {
		logicalDatasetId: identity.registration.logicalDatasetId,
		accountId: 'account',
		proxyName: candidate.name,
		scope,
		operation: suffix,
		revision: 'r1',
		fingerprint: 'f'.repeat(64),
		trustedName: trusted.name,
		generatedName: identity.generated.name,
		datasetName: identity.registration.datasetName,
		expectedProxyVersion: 'prior-version',
	}
	const input = {
		operation: suffix,
		accountId: 'account',
		scope,
		expectedPriorVersion: 'prior-version',
		candidate,
		proof: proofFor(identity),
		trusted: identity.trusted,
		generated: identity.generated,
	}
	async function admit() {
		const initial = await custody.claim(intent)
		expect(
			await custody.compareAndSet(initial, {
				...initial,
				completed: 7,
				pending: true,
				datasetId: identity.datasetId,
				bootstrap: { name: trusted.name, version: 'bootstrap-version', digest: identity.registration.bootstrapDigest },
				trusted: identity.trusted,
				generated: identity.generated,
				proxy: candidate,
				proof: proofFor(identity),
			}),
		).toBe(true)
	}
	const storage = new Storage()
	const idFromName = (name: string) => new TestId(name)
	const ctx = { storage, id: idFromName(nativeCanonical({ accountId: 'account', proxyName: candidate.name })) }
	const namespace = {
		idFromName,
		get: (id: DurableObjectId) => {
			expect(id.equals(ctx.id)).toBe(true)
			return selector
		},
	}
	const env = {
		FABRIKA_ROLLOUT_KEY: key,
		CLOUDFLARE_ACCOUNT_ID: 'account',
		CLOUDFLARE_API_TOKEN: 'private-account-token',
		RUNTIME_ROLLOUT_DB: local.env.DB,
		RUNTIME_CANDIDATE_PROBE: { fetch: (request: Request) => handler.fetch(request) },
		RUNTIME_PROXY_SELECTIONS: namespace,
		RUNTIME_PROXY_SELECTION_CONFIG: JSON.stringify([{ scope, proxyName: candidate.name, initialVersion: 'prior-version' }]),
	}
	function construct() {
		const instance: unknown = Reflect.construct(NativeRuntimeProxySelection, [ctx, env])
		if (!(instance instanceof NativeRuntimeProxySelection)) throw new Error('Invalid native facade')
		return instance
	}
	let selector = construct()
	const active = new Map([[trusted.name, 'trusted-version'], [identity.generated.name, 'generated-version'], [candidate.name, 'prior-version']])
	const posts: string[] = []
	let loseWriteResponse = false
	let readbackMismatch = false
	let postPause: Promise<void> | null = null
	const enteredPost = Promise.withResolvers<void>()
	const localFetch = globalThis.fetch
	let apiTransport: ((request: Request) => Promise<Response>) | null = null
	spies.push(
		spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
			const request = new Request(url, init)
			const parsed = new URL(request.url)
			if (parsed.hostname !== 'api.cloudflare.com') {
				if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) throw new Error('External test traffic refused')
				return localFetch(url, init)
			}
			expect(request.headers.get('authorization')).toBe('Bearer private-account-token')
			if (apiTransport !== null && !parsed.pathname.includes(`/workers/scripts/${candidate.name}/deployments`)) return apiTransport(request)
			if (!parsed.pathname.startsWith('/client/v4/accounts/account/workers/scripts/') || !parsed.pathname.endsWith('/deployments')) {
				throw new Error('Unexpected API')
			}
			const name = parsed.pathname.split('/')[7]
			if (request.method === 'POST') {
				posts.push(name)
				enteredPost.resolve()
				if (postPause) await postPause
				active.set(name, 'proxy-version')
				if (loseWriteResponse) throw new Error('upstream credential must not escape')
			}
			const version = readbackMismatch && posts.length > 0 ? 'wrong-version' : active.get(name)
			return Response.json({ success: true, result: { deployments: [{ versions: [{ version_id: version, percentage: 100 }] }] } })
		}, { preconnect: () => {} })),
	)
	return {
		trusted,
		migrationSource,
		initializeMigrations: async (sql: string) => {
			expect(sql).toBe(migrationSource)
			await local.env.DB.exec(sql)
			await service.initializeCustody()
		},
		generatedSource,
		proxySource,
		suffix,
		identity,
		kernel,
		hooks,
		handler,
		verifier,
		prepareBootstrap,
		input,
		storage,
		selector,
		selectionEnvironment: env,
		namespace,
		active,
		posts,
		setAPITransport: (transport: (request: Request) => Promise<Response>) => {
			apiTransport = transport
		},
		calls,
		admit,
		construct,
		restart: () => {
			selector = construct()
		},
		artifacts,
		bootstrapKey: `bootstrap/${suffix}`,
		disable: () => {
			enabled = false
		},
		unhealthy: () => {
			healthHealthy = false
		},
		loseResponse: () => {
			loseWriteResponse = true
		},
		mismatch: () => {
			readbackMismatch = true
		},
		pause: (promise: Promise<void>) => {
			postPause = promise
		},
		enteredPost: enteredPost.promise,
	}
}

function apiObject(value: unknown): Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid mock API object')
	return Object.fromEntries(Object.entries(value))
}

async function composedFixture({ native = false, identityReadbackMismatch = false } = {}) {
	const f = await fixture({ stageInstall: native })
	const appId = `demo-${f.suffix}`
	const proxyVariables: NativeWorkerArtifact['variables'] = native
		? {
			FABRIKA_IAM_ISSUER: 'https://iam.example',
			FABRIKA_PROXY_MANIFEST_JSON: encodeProxyManifestJson({
				apps: [{ id: appId, hosts: ['preview.example'], upstream: 'APP', scheme: 'https', gates: { rules: [{ path: '/*', kind: 'human' }] } }],
			}),
		}
		: {}
	const root = join(directory, appId)
	const options = {
		main: './entry.ts',
		compatibility_date: '2026-10-01',
		compatibility_flags: [],
		workers_dev: false,
		preview_urls: false,
		routes: [],
	}
	const generated = new Worker({
		...options,
		dir: 'generated',
		name: `${appId}-generated-r1`,
		bindings: { DATA: new ServiceReference(`${appId}-trusted-r1`, 'Data') },
	})
	const database = new NativeD1({ name: `${appId}-data-r1`, migrationsDir: './migrations' })
	const trusted = new Worker({
		...options,
		dir: 'trusted',
		name: `${appId}-trusted-r1`,
		bindings: {
			DB: database,
			GENERATED: generated,
			IAM: new ServiceReference('propustka-worker'),
			IAM_DATA_AUTHORITY: new ServiceReference('propustka-worker', 'IamDataAuthority'),
		},
	})
	const proxy = new Worker({
		...options,
		dir: 'proxy',
		name: `${appId}-proxy`,
		routes: ['preview.example/*'],
		bindings: { APP: trusted, IAM: new ServiceReference('propustka-worker') },
	})
	for (
		const [worker, source] of [[trusted, f.trusted.source], [generated, f.generatedSource], [proxy, f.proxySource]] satisfies Array<[Worker, string]>
	) {
		if (native) continue
		const { bindings, dir, ...workerOptions } = worker.options
		let config = worker.configureSelf({
			config: { ...workerOptions, main: './index.js' },
			state: { id: worker.options.name, name: `preview-${worker.options.name}` },
		})
		for (const [binding, resource] of Object.entries(bindings)) {
			if (resource instanceof NativeD1) {
				config = resource.configureBinding({
					config,
					binding,
					env: 'preview',
					state: { id: f.identity.registration.datasetName, name: f.identity.registration.datasetName },
				})
			} else if (resource instanceof Worker || resource instanceof ServiceReference) {
				config = resource.configureBinding({ config, binding, env: 'preview' })
			} else throw new Error('Unexpected composed resource')
		}
		await mkdir(join(root, dir), { recursive: true })
		await writeFile(join(root, dir, 'wrangler.jsonc'), JSON.stringify(config))
		await writeFile(join(root, dir, 'index.js'), source)
	}
	const recipe: RuntimeRolloutRecipe = {
		operation: f.suffix,
		revision: 'r1',
		sourceDigest: await nativeDigest('immutable-source'),
		expectedProxyVersion: 'prior-version',
		registration: f.identity.registration,
		bootstrap: { configPath: 'absent-bootstrap/wrangler.jsonc', modulePath: 'absent-bootstrap/index.js' },
		trusted: { configPath: 'trusted/wrangler.jsonc', modulePath: 'trusted/index.js' },
		generated: { configPath: 'generated/wrangler.jsonc', modulePath: 'generated/index.js' },
		proxy: { configPath: 'proxy/wrangler.jsonc', modulePath: 'proxy/index.js' },
		migrations: [],
	}
	const input: RuntimeRolloutInput = {
		config: defineApp({ id: appId, runtimeRoles: { trusted: trusted.options.name, generated: generated.options.name }, resources: () => proxy }),
		graph: { trusted, generated, proxy },
		directory: root,
		run: {
			appId,
			env: 'preview',
			cwd: root,
			domain: 'preview.example',
			target: { accountId: 'account', apiToken: 'private-account-token' },
			artifact: cloudflareArtifact(),
			managedEnvironment: {},
			vars: {},
			secrets: {},
			dryRun: false,
			signal: new AbortController().signal,
			events: { log: () => {}, checkpoint: async () => {}, externalId: async () => {} },
		},
	}
	const versions = new Map<string, { name: string; metadata: Record<string, unknown>; source: string }>()
	const existing = new Set([f.input.candidate.name])
	const privateWorkers = new Set<string>()
	const uploads: string[] = []
	const datasetCreates: string[] = []
	const routerName = `preview-demo-${f.suffix}-probe`
	const routerPosts: string[] = []
	let routerFault: 'upload-response' | 'activation-response' | 'bad-target' | 'predecessor' | 'public' | null = null
	let routerUploadCount = 0
	let routerUploadPause: Promise<void> | null = null
	const enteredRouterUpload = Promise.withResolvers<void>()
	let loseDatasetResponse = false
	const server = Bun.serve({
		port: 0,
		async fetch(request) {
			const url = new URL(request.url)
			expect(request.headers.get('authorization')).toBe('Bearer private-account-token')
			const ok = (result: unknown) => Response.json({ success: true, result })
			if (url.pathname.endsWith('/zones')) {
				return Response.json({ success: true, result: [{ id: 'zone', account: { id: 'account' } }], result_info: { page: 1, total_pages: 1 } })
			}
			if (url.pathname.endsWith('/d1/database')) {
				if (request.method === 'POST') {
					datasetCreates.push(f.identity.datasetId)
					if (loseDatasetResponse) return new Response(null, { status: 502 })
				}
				return request.method === 'GET'
					? ok([])
					: ok({ name: f.identity.registration.datasetName, uuid: f.identity.datasetId })
			}
			if (url.pathname.endsWith(`/d1/database/${f.identity.datasetId}`)) {
				return ok({ name: f.identity.registration.datasetName, uuid: f.identity.datasetId })
			}
			if (url.pathname.endsWith(`/d1/database/${f.identity.datasetId}/query`)) {
				const { sql, params } = apiObject(await request.json())
				if (typeof sql !== 'string') throw new Error('Missing native migration SQL')
				expect(params).toEqual([])
				await f.initializeMigrations(sql)
				return ok([{ success: true }])
			}
			if (url.pathname.endsWith('/workers/domains') || url.pathname.endsWith('/workers/routes')) {
				return ok([])
			}
			const match = /\/workers\/scripts\/([^/]+)(?:\/(.+))?$/.exec(url.pathname)
			const name = match?.[1]
			const route = match?.[2] ?? ''
			if (!name) throw new Error('Unsupported mocked HTTP path')
			if (route === 'settings') return existing.has(name) ? ok({}) : Response.json({ success: false, errors: [{ code: 10007 }] }, { status: 404 })
			if ((route === '' && request.method === 'PUT') || (route === 'versions' && request.method === 'POST')) {
				const form = await request.formData()
				const metadata = form.get('metadata')
				const source = form.get('index.js')
				if (typeof metadata !== 'string' || !(source instanceof Blob)) throw new Error('Invalid HTTP multipart upload')
				const bytes = await source.text()
				const parsed = apiObject(JSON.parse(metadata))
				const version = route === ''
					? `${name}-deny-version`
					: bytes === NATIVE_PRIVATE_PROBE_ROUTER_SOURCE
					? `router-version-${++routerUploadCount}`
					: bytes === bootstrapSource
					? 'bootstrap-version'
					: bytes === f.trusted.source
					? 'trusted-version'
					: bytes === f.generatedSource
					? 'generated-version'
					: 'proxy-version'
				if (route === '') expect(parsed.bindings).toEqual([])
				else if (name !== f.input.candidate.name) expect(privateWorkers.has(name)).toBe(true)
				versions.set(version, { name, metadata: parsed, source: bytes })
				if (name === routerName && route !== '') {
					enteredRouterUpload.resolve()
					if (routerUploadPause !== null) await routerUploadPause
					if (routerFault === 'bad-target') {
						parsed.bindings = [{ name: 'APP', type: 'service', service: 'unrelated-trusted' }, { name: 'FABRIKA_PROBE_KEY', type: 'secret_text' }]
					}
					if (routerFault === 'predecessor') f.active.set(routerName, 'unexpected-router-version')
					if (routerFault === 'upload-response') return new Response(null, { status: 502 })
				}
				existing.add(name)
				uploads.push(version)
				if (route === '') f.active.set(name, version)
				return ok({ id: version })
			}
			if (route === 'subdomain') {
				if (request.method === 'POST') privateWorkers.add(name)
				if (name === routerName && routerFault === 'public') return ok({ enabled: true, previews_enabled: false })
				return ok({ enabled: !privateWorkers.has(name), previews_enabled: !privateWorkers.has(name) })
			}
			if (route === 'deployments') {
				if (request.method === 'POST') {
					const body = apiObject(await request.json())
					if (!Array.isArray(body.versions)) throw new Error('Missing deployment versions')
					const version = apiObject(body.versions[0]).version_id
					if (typeof version !== 'string' || name === f.input.candidate.name) throw new Error('Proxy activation must belong to the DO')
					f.active.set(name, version)
					if (name === routerName) {
						routerPosts.push(version)
						if (routerFault === 'activation-response') return new Response(null, { status: 502 })
					}
				}
				return ok({ deployments: [{ versions: [{ version_id: f.active.get(name), percentage: 100 }] }] })
			}
			const version = route.startsWith('versions/') ? route.slice('versions/'.length) : url.searchParams.get('version') ?? ''
			const entry = versions.get(version)
			const source = entry?.source ?? f.proxySource
			if (route === 'content/v2') {
				const form = new FormData()
				form.set('index.js', new Blob([source], { type: 'application/javascript+module' }), 'index.js')
				return new Response(form, { headers: { 'cf-entrypoint': 'index.js' } })
			}
			if (route.startsWith('versions/')) {
				if (identityReadbackMismatch && version === 'trusted-version' && entry !== undefined && Array.isArray(entry.metadata.bindings)) {
					entry.metadata.bindings = entry.metadata.bindings.map(value => {
						const binding = apiObject(value)
						return binding.name === 'FABRIKA_CANDIDATE_IDENTITY_JSON' ? { ...binding, text: '{}' } : binding
					})
				}
				return ok({
					id: version,
					annotations: entry?.metadata.annotations ?? { 'workers/tag': f.input.candidate.digest },
					resources: {
						bindings: entry?.metadata.bindings ?? [
							{ name: 'APP', type: 'service', service: 'preview-previous-trusted' },
							{ name: 'IAM', type: 'service', service: 'preview-propustka-worker' },
							...Object.entries(proxyVariables).map(([name, value]) => ({ name, type: 'plain_text', text: value })),
						],
						script_runtime: { compatibility_date: '2026-10-01', compatibility_flags: [] },
					},
				})
			}
			throw new Error('Unsupported mocked HTTP operation')
		},
	})
	const configuration = {
		accountId: 'account',
		apiToken: 'private-account-token',
		key,
		bootstrapApprovals: [{ trustedName: f.trusted.name, registration: f.identity.registration, key: f.bootstrapKey }],
	}
	const nativePorts = {
		database: local.env.DB,
		artifacts: f.artifacts,
		proxySelections: f.namespace,
		candidateProbes: [{
			operation: f.identity.operation,
			registration: f.identity.registration,
			trustedName: f.identity.trusted.name,
			generatedName: f.identity.generated.name,
			binding: { fetch: (request: Request) => f.handler.fetch(request) },
		}],
		transport: (url: string, init: RequestInit) => fetch(new URL(new URL(url).pathname + new URL(url).search, server.url), init),
	}
	const ports = createNativeRuntimeRolloutCollaborators(configuration, { ...nativePorts, prepare: async () => recipe })
	async function stageWorker(
		name: string,
		source: string,
		services: NativeCompiledWorkerReference['services'],
		databaseName: string | null,
	): Promise<NativeCompiledWorkerReference> {
		const key = `worker/${f.suffix}/${name}`
		f.artifacts.values.set(key, source)
		return {
			key,
			digest: await nativeDigest(source),
			format: 'cloudflare-worker-esm-v1',
			name,
			module: 'index.js',
			compatibilityDate: '2026-10-01',
			compatibilityFlags: [],
			services,
			variables: name === f.input.candidate.name ? proxyVariables : {},
			databaseName,
			...(databaseName !== null || name === f.identity.generated.name ? { versionMetadataBinding: 'FABRIKA_VERSION' satisfies 'FABRIKA_VERSION' } : {}),
			...(databaseName !== null ? { databaseIdBinding: 'FABRIKA_DATABASE_ID' satisfies 'FABRIKA_DATABASE_ID' } : {}),
			...(databaseName !== null ? { candidateIdentityBinding: 'FABRIKA_CANDIDATE_IDENTITY_JSON' satisfies 'FABRIKA_CANDIDATE_IDENTITY_JSON' } : {}),
		}
	}
	const checkedArtifact = 'export default { fetch() { return new Response("CHECK broker fixture module") } }'
	f.artifacts.values.set(`check/${f.suffix}`, checkedArtifact)
	f.artifacts.values.set(`migration/${f.suffix}`, f.migrationSource)
	const workflowConfiguration: NativeRuntimeRolloutWorkflowConfiguration = {
		accountId: configuration.accountId,
		apiToken: configuration.apiToken,
		key,
		probeKey,
		probeRouter: { name: routerName, initialVersion: null },
		iamService: 'preview-propustka-worker',
		checkRecipeDigest: '8'.repeat(64),
		trustedSecrets: {
			FABRIKA_DATA_IAM_KEY: 'private-data-iam-key',
			FABRIKA_DATA_INSPECTION_ID: 'inspection-id',
			FABRIKA_DATA_INSPECTION_KEY: 'inspection-key',
			FABRIKA_PROBE_SOURCE_KEY: 'restricted-source-key',
		},
	}
	const approved: NativeRuntimeRolloutApproval = {
		reference: f.suffix,
		appId,
		environment: 'preview',
		operation: f.suffix,
		revision: 'r1',
		sourceDigest: recipe.sourceDigest,
		compilationDigest: '7'.repeat(64),
		expectedProxyVersion: 'prior-version',
		registration: f.identity.registration,
		bootstrap: { key: f.bootstrapKey, digest: f.identity.registration.bootstrapDigest },
		checkedArtifact: {
			key: `check/${f.suffix}`,
			digest: await nativeDigest(checkedArtifact),
			executionReference: crypto.randomUUID(),
			recipeDigest: '8'.repeat(64),
			format: 'bun-server-js-v1',
		},
		trusted: await stageWorker(f.identity.trusted.name, f.trusted.source, [
			{ binding: 'GENERATED', service: f.identity.generated.name },
			{ binding: 'IAM', service: 'preview-propustka-worker' },
			{ binding: 'IAM_DATA_AUTHORITY', service: 'preview-propustka-worker', entrypoint: 'IamDataAuthority' },
			{ binding: 'IAM_DATA_ENROLLMENT_INSPECTION', service: 'preview-propustka-worker', entrypoint: 'IamDataAuthorityInspection' },
		], f.identity.registration.datasetName),
		generated: await stageWorker(f.identity.generated.name, f.generatedSource, [{
			binding: 'DATA',
			service: f.identity.trusted.name,
			entrypoint: 'Data',
		}], null),
		proxy: await stageWorker(f.input.candidate.name, f.proxySource, [{ binding: 'APP', service: f.identity.trusted.name }, {
			binding: 'IAM',
			service: 'preview-propustka-worker',
		}], null),
		migrations: [{ key: `migration/${f.suffix}`, digest: await nativeDigest(f.migrationSource) }],
		secretNames: ['FABRIKA_DATA_IAM_KEY', 'FABRIKA_DATA_INSPECTION_ID', 'FABRIKA_DATA_INSPECTION_KEY', 'FABRIKA_PROBE_SOURCE_KEY'],
	}
	await local.env.DB.prepare('INSERT INTO test_native_compiler_approvals(reference, receipt) VALUES (?, ?)').bind(f.suffix, JSON.stringify(approved))
		.run()
	const approvals = {
		load: async (reference: string) => {
			const value = await local.env.DB.prepare('SELECT receipt FROM test_native_compiler_approvals WHERE reference = ?').bind(reference).first<
				{ receipt: string }
			>()
			if (value === null) throw new Error('No approved compiler receipt')
			const parsed: unknown = JSON.parse(value.receipt)
			return parsed
		},
	}
	const routerPath = `${directory}/router-${f.suffix}.mjs`
	await writeFile(routerPath, NATIVE_PRIVATE_PROBE_ROUTER_SOURCE)
	const routerModule: unknown = await import(routerPath)
	const { default: routerDefault } = apiObject(routerModule)
	function routerHandler(value: unknown): value is { fetch(request: Request, env: NativePrivateProbeRouterEnv): Promise<Response> } {
		return typeof value === 'object' && value !== null && 'fetch' in value && typeof value.fetch === 'function'
	}
	if (!routerHandler(routerDefault)) throw new Error('Invalid fixed router')
	const routerService = {
		fetch: async (request: Request): Promise<Response> => {
			const version = f.active.get(routerName)
			const installed = version === undefined ? undefined : versions.get(version)
			if (installed?.source !== NATIVE_PRIVATE_PROBE_ROUTER_SOURCE) return new Response(null, { status: 404 })
			const bindings = installed.metadata.bindings
			if (!Array.isArray(bindings)) throw new Error('Missing installed router bindings')
			const app = bindings.map(apiObject).find(binding => binding.name === 'APP')
			const authentication = bindings.map(apiObject).find(binding => binding.name === 'FABRIKA_PROBE_KEY')
			if (typeof authentication?.text !== 'string') throw new Error('Missing scoped router authentication')
			return routerDefault.fetch(request, {
				FABRIKA_PROBE_KEY: authentication.text,
				ROUTER_NAME: installed.name,
				ROUTER_VERSION: { id: version ?? '' },
				APP: {
					fetch: request => app?.service === f.identity.trusted.name ? f.handler.fetch(request) : Promise.resolve(new Response(null, { status: 404 })),
				},
			})
		},
	}
	const routingStorage = new Storage()
	let routerDO: InstanceType<typeof NativeRuntimeProbeRouting>
	const routingNamespace: NativeProbeRoutingNamespace = {
		idFromName: name => new TestId(name),
		get: id => {
			expect(id.equals(new TestId(nativeCanonical({ accountId: 'account', routerName })))).toBe(true)
			return routerDO
		},
	}
	const routingEnvironment = {
		FABRIKA_ROLLOUT_KEY: key,
		FABRIKA_PROBE_KEY: probeKey,
		CLOUDFLARE_ACCOUNT_ID: 'account',
		CLOUDFLARE_API_TOKEN: 'private-account-token',
		RUNTIME_ROLLOUT_DB: local.env.DB,
		RUNTIME_PROBE_ROUTING: routingNamespace,
		RUNTIME_PROBE_ROUTER_CONFIG: JSON.stringify([{
			scope: `account/${appId}/preview`,
			proxyName: f.input.candidate.name,
			routerName,
			binding: 'APP_ENV_PROBE',
			initialVersion: null,
		}]),
		APP_ENV_PROBE: routerService,
	}
	function reconstructRouter() {
		const value: unknown = Reflect.construct(NativeRuntimeProbeRouting, [{
			storage: routingStorage,
			id: new TestId(nativeCanonical({ accountId: 'account', routerName })),
		}, routingEnvironment])
		if (!(value instanceof NativeRuntimeProbeRouting)) throw new Error('Invalid native routing DO')
		routerDO = value
	}
	reconstructRouter()
	if (native) {
		Object.assign(f.selectionEnvironment, { RUNTIME_PROBE_ROUTING: routingNamespace })
		f.setAPITransport(async request =>
			nativePorts.transport(request.url, {
				method: request.method,
				headers: request.headers,
				body: request.method === 'GET' ? undefined : await request.arrayBuffer(),
				redirect: 'error',
				signal: request.signal,
			})
		)
	}
	const workflowPorts = {
		database: local.env.DB,
		artifacts: f.artifacts,
		proxySelections: f.namespace,
		probeRouting: routingNamespace,
		approvals,
		transport: nativePorts.transport,
	}
	const createWorkflow = () => createNativeRuntimeRolloutWorkflow(workflowConfiguration, workflowPorts)
	return {
		...f,
		activation: f.input,
		input,
		ports,
		nativePorts,
		workflowPorts,
		approved,
		routerName,
		routerPosts,
		routerService,
		enteredRouterUpload: enteredRouterUpload.promise,
		pauseRouterUpload: (pause: Promise<void>) => {
			routerUploadPause = pause
		},
		routingStorage,
		routingNamespace,
		routingEnvironment,
		reconstructRouter,
		faultRouter: (fault: typeof routerFault) => {
			routerFault = fault
		},
		uploads,
		datasetCreates,
		versions,
		createWorkflow,
		workflowConfiguration,
		loseDataset: () => {
			loseDatasetResponse = true
		},
		stop: () => server.stop(true),
	}
}

test('native ordered workflow drives API-managed private router, real Data/D1 probes and both durable selection lanes', async () => {
	const f = await composedFixture({ native: true })
	try {
		const workflow = f.createWorkflow()
		const signal = new AbortController().signal
		const handle = await workflow.handle(f.suffix)
		expect((await workflow.inspect(handle, signal)).state).toBe('not-found')
		expect(await workflow.prepare(f.suffix, signal)).toEqual(handle)
		expect((await workflow.inspect(handle, signal)).record).toMatchObject({ completed: 0, pending: false })
		await workflow.execute(handle, 'create-dataset', signal)
		const restarted = f.createWorkflow()
		expect((await restarted.inspect(handle, signal)).record).toMatchObject({ completed: 1, pending: false })
		const record = await restarted.run(handle, signal)
		expect(record).toMatchObject({ completed: 8, pending: false, selectedVersion: 'proxy-version', retainPredecessor: true })
		expect((await restarted.inspect(handle, signal)).state).toBe('selected')
		expect(f.datasetCreates).toHaveLength(1)
		expect(f.calls.kernel).toBe(2)
		expect(f.calls.generated).toBe(2)
		expect(f.posts).toEqual([f.activation.candidate.name])
		expect(f.routerPosts).toEqual(['router-version-1'])
		expect(record.probeRoute).toMatchObject({
			routerName: f.routerName,
			router: { version: 'router-version-1' },
			candidate: f.identity,
			proof: record.proof,
		})
		const router = f.versions.get('router-version-1')
		if (router === undefined) throw new Error('Missing concrete router version')
		expect(router.source).toBe(NATIVE_PRIVATE_PROBE_ROUTER_SOURCE)
		expect(router.metadata.bindings).toEqual([
			{ name: 'APP', type: 'service', service: f.identity.trusted.name },
			{ name: 'FABRIKA_PROBE_KEY', type: 'secret_text', text: probeKey },
			{ name: 'ROUTER_NAME', type: 'plain_text', text: f.routerName },
			{ name: 'ROUTER_VERSION', type: 'version_metadata' },
		])
		expect(JSON.stringify(router.metadata)).not.toContain('private-account-token')
		expect(JSON.stringify(router.metadata)).not.toContain('private-data-iam-key')
		expect(JSON.stringify(router.metadata)).not.toContain(key)
		for (const role of ['bootstrap', 'generated', 'trusted', 'proxy']) {
			const entry = f.versions.get(`${role}-version`)
			if (!entry) throw new Error('Missing exact uploaded artifact')
			expect(entry.source).toBe(
				role === 'bootstrap' ? bootstrapSource : role === 'generated' ? f.generatedSource : role === 'trusted' ? f.trusted.source : f.proxySource,
			)
			if (role === 'trusted') expect(JSON.stringify(entry.metadata)).toContain('private-data-iam-key')
			else expect(JSON.stringify(entry.metadata)).not.toContain('private-data-iam-key')
			if (role === 'trusted') {
				if (!Array.isArray(entry.metadata.bindings)) throw new Error('Missing trusted bindings')
				const bindings = entry.metadata.bindings.map(apiObject)
				const identity = readNativeCandidateIdentity({
					FABRIKA_CANDIDATE_IDENTITY_JSON: bindings.find(binding => binding.name === 'FABRIKA_CANDIDATE_IDENTITY_JSON')?.text,
					FABRIKA_DATABASE_ID: bindings.find(binding => binding.name === 'FABRIKA_DATABASE_ID')?.text,
					FABRIKA_VERSION: { id: 'trusted-version', tag: f.identity.trusted.digest, timestamp: '2026-10-05T00:00:00Z' },
				})
				expect(identity).toEqual(f.identity)
				expect(entry.metadata.bindings).toContainEqual({ name: 'FABRIKA_DATABASE_ID', type: 'plain_text', text: f.identity.datasetId })
				expect(entry.metadata.bindings).toContainEqual({ name: 'DB', type: 'd1', id: f.identity.datasetId })
				expect(entry.metadata.bindings).toContainEqual({
					name: 'IAM_DATA_ENROLLMENT_INSPECTION',
					type: 'service',
					service: 'preview-propustka-worker',
					entrypoint: 'IamDataAuthorityInspection',
				})
			} else {
				expect(JSON.stringify(entry.metadata)).not.toContain('FABRIKA_CANDIDATE_IDENTITY_JSON')
				expect(JSON.stringify(entry.metadata)).not.toContain('FABRIKA_DATABASE_ID')
				expect(JSON.stringify(entry.metadata)).not.toContain('IAM_DATA_ENROLLMENT_INSPECTION')
				for (const value of ['inspection-id', 'inspection-key', 'restricted-source-key']) expect(JSON.stringify(entry.metadata)).not.toContain(value)
			}
			if (role === 'trusted' || role === 'generated') {
				expect(entry.metadata.bindings).toContainEqual({ name: 'FABRIKA_VERSION', type: 'version_metadata' })
			} else expect(JSON.stringify(entry.metadata)).not.toContain('FABRIKA_VERSION')
			if (role === 'proxy') {
				for (const [name, text] of Object.entries(f.approved.proxy.variables)) {
					expect(entry.metadata.bindings).toContainEqual({ name, type: 'plain_text', text })
				}
			}
		}
		expect(JSON.stringify(record)).not.toContain('private-data-iam-key')
		expect(await restarted.run(handle, signal)).toEqual(record)
		expect(f.posts).toHaveLength(1)
	} finally {
		f.stop()
	}
}, 30_000)

for (const failure of ['dataset allocation', 'proxy selection']) {
	test(`native workflow ${failure} outcome stays inspectable and non-retryable across reconstructed roots`, async () => {
		const f = await composedFixture({ native: true })
		try {
			const workflow = f.createWorkflow()
			const signal = new AbortController().signal
			const handle = await workflow.prepare(f.suffix, signal)
			if (failure === 'dataset allocation') f.loseDataset()
			else f.loseResponse()
			await expect(workflow.run(handle, signal)).rejects.toThrow('refused or outcome unknown')
			f.restart()
			f.artifacts.values.clear()
			const restarted = f.createWorkflow()
			const inspection = await restarted.inspect(handle, signal)
			expect(inspection.state).toBe('unknown')
			expect(inspection.record).toMatchObject({ completed: failure === 'dataset allocation' ? 0 : 7, pending: true, selectedVersion: null })
			expect(await restarted.prepare(f.suffix, signal)).toEqual(handle)
			await expect(restarted.run(handle, signal)).rejects.toThrow('refused or outcome unknown')
			expect(f.datasetCreates).toHaveLength(1)
			expect(f.posts).toHaveLength(failure === 'dataset allocation' ? 0 : 1)
		} finally {
			f.stop()
		}
	}, 30_000)
}

test('native approval and CHECK/module/migration pins cannot be chosen or replaced by model input', async () => {
	const f = await composedFixture({ native: true })
	try {
		const signal = new AbortController().signal
		const workflow = f.createWorkflow()
		await expect(workflow.prepare('https://model.invalid/unapproved', signal)).rejects.toThrow()
		const handle = await workflow.handle(f.suffix)
		await expect(workflow.inspect({ ...handle, fingerprint: '0'.repeat(64) }, signal)).rejects.toThrow()
		for (
			const key of [
				`check/${f.suffix}`,
				`worker/${f.suffix}/${f.identity.trusted.name}`,
				`worker/${f.suffix}/${f.identity.generated.name}`,
				`migration/${f.suffix}`,
			]
		) {
			const source = f.artifacts.values.get(key)
			if (!source) throw new Error('Missing approved R2 fixture')
			f.artifacts.values.set(key, 'unapproved bytes')
			await expect(workflow.prepare(f.suffix, signal)).rejects.toThrow()
			f.artifacts.values.set(key, `\uFEFF${source}`)
			await expect(workflow.prepare(f.suffix, signal)).rejects.toThrow()
			f.artifacts.values.set(key, source)
		}
		expect((await workflow.inspect(handle, signal)).state).toBe('not-found')
		expect(f.datasetCreates).toEqual([])
		expect(f.uploads).toEqual([])
	} finally {
		f.stop()
	}
})

test('same actual revision has distinct preview and publication custody while the healthy predecessor stays selected', async () => {
	const f = await composedFixture({ native: true })
	try {
		const signal = new AbortController().signal
		const workflow = f.createWorkflow(), previewHandle = await workflow.prepare(f.suffix, signal)
		const preview = await workflow.run(previewHandle, signal)
		if (preview.selectedVersion === null) throw new Error('Missing healthy preview selection')
		const operation = crypto.randomUUID()
		const trustedName = `published-t-${operation.replaceAll('-', '')}`, generatedName = `published-g-${operation.replaceAll('-', '')}`
		const publication: NativeRuntimeRolloutApproval = {
			...f.approved,
			reference: operation,
			operation,
			expectedProxyVersion: preview.selectedVersion ?? '',
			registration: { ...f.approved.registration, datasetName: `published-d-${operation.replaceAll('-', '')}` },
			trusted: {
				...f.approved.trusted,
				name: trustedName,
				databaseName: `published-d-${operation.replaceAll('-', '')}`,
				services: f.approved.trusted.services.map(binding => binding.binding === 'GENERATED' ? { ...binding, service: generatedName } : binding),
			},
			generated: { ...f.approved.generated, name: generatedName, services: [{ binding: 'DATA', service: trustedName, entrypoint: 'Data' }] },
			proxy: {
				...f.approved.proxy,
				services: f.approved.proxy.services.map(binding => binding.binding === 'APP' ? { ...binding, service: trustedName } : binding),
			},
		}
		await local.env.DB.prepare('INSERT INTO test_native_compiler_approvals(reference, receipt) VALUES (?, ?)').bind(
			operation,
			JSON.stringify(publication),
		).run()
		const uploads = [...f.uploads], posts = [...f.posts], routerPosts = [...f.routerPosts]
		const publicationHandle = await workflow.prepare(operation, signal)
		expect(await f.createWorkflow().prepare(operation, signal)).toEqual(publicationHandle)
		const inspected = await f.createWorkflow().inspect(publicationHandle, signal)
		if (inspected.record === null) throw new Error('Missing publication custody')
		expect(inspected.record?.intent).toMatchObject({
			operation,
			revision: preview.intent.revision,
			scope: preview.intent.scope,
			trustedName,
			generatedName,
			expectedProxyVersion: preview.selectedVersion,
		})
		expect(inspected.record).toMatchObject({ completed: 0, pending: false, datasetId: null, selectedVersion: null })
		expect((await workflow.inspect(previewHandle, signal)).record).toEqual(preview)
		expect(f.active.get(f.activation.candidate.name)).toBe(preview.selectedVersion)
		expect(f.uploads).toEqual(uploads)
		expect(f.posts).toEqual(posts)
		expect(f.routerPosts).toEqual(routerPosts)
		const custody = createD1RuntimeRolloutCustody(local.env.DB)
		await expect(custody.inspect(preview.intent.scope, operation, 'invented-revision')).rejects.toThrow('identity mismatch')
		await expect(custody.claim({ ...inspected.record.intent, revision: 'invented-revision' })).rejects.toThrow('different immutable input')
		await expect(custody.claim({ ...inspected.record.intent, fingerprint: '0'.repeat(64) })).rejects.toThrow('different immutable input')
	} finally {
		f.stop()
	}
})

test('native ordered workflow rejects API read-back with another APP target before probing or cutover', async () => {
	const f = await composedFixture({ native: true })
	try {
		f.faultRouter('bad-target')
		const workflow = f.createWorkflow()
		const signal = new AbortController().signal
		const handle = await workflow.prepare(f.suffix, signal)
		await expect(workflow.run(handle, signal)).rejects.toThrow('refused or outcome unknown')
		const inspection = await workflow.inspect(handle, signal)
		expect(inspection.state).toBe('unknown')
		expect(inspection.record).toMatchObject({ completed: 5, pending: true, proof: null, proxy: null, selectedVersion: null })
		expect(f.calls.kernel).toBe(0)
		expect(f.posts).toEqual([])
		expect(f.uploads).not.toContain('proxy-version')
		await expect(workflow.run(handle, signal)).rejects.toThrow('refused or outcome unknown')
		expect(f.datasetCreates).toHaveLength(1)
	} finally {
		f.stop()
	}
}, 30_000)

test('native preparation needs a compiler-private bootstrap approval for the exact trusted name and registration', async () => {
	const f = await composedFixture({ native: true })
	try {
		await local.env.DB.prepare('UPDATE test_native_compiler_approvals SET receipt = ? WHERE reference = ?')
			.bind(JSON.stringify({ ...f.approved, bootstrap: { ...f.approved.bootstrap, key: 'not-compiler-approved-bootstrap' } }), f.suffix).run()
		const workflow = f.createWorkflow()
		const signal = new AbortController().signal
		const handle = await workflow.handle(f.suffix)
		await expect(workflow.prepare(f.suffix, signal)).rejects.toThrow('refused or outcome unknown')
		expect((await workflow.inspect(handle, signal)).state).toBe('not-found')
		expect(f.datasetCreates).toEqual([])
		expect(f.uploads).toEqual([])
	} finally {
		f.stop()
	}
})

test('compiler receipt must request only the pinned native version metadata on trusted and generated roles', async () => {
	const f = await composedFixture({ native: true })
	try {
		const signal = new AbortController().signal
		for (
			const receipt of [
				{ ...f.approved, generated: { ...f.approved.generated, versionMetadataBinding: 'CLOUDFLARE_API_TOKEN' } },
				{ ...f.approved, generated: { ...f.approved.generated, versionMetadataBinding: undefined } },
				{ ...f.approved, proxy: { ...f.approved.proxy, versionMetadataBinding: 'FABRIKA_VERSION' } },
				{ ...f.approved, registration: { ...f.approved.registration, logicalDatasetId: undefined } },
				{ ...f.approved, trusted: { ...f.approved.trusted, databaseIdBinding: 'DB' } },
				{ ...f.approved, trusted: { ...f.approved.trusted, candidateIdentityBinding: undefined } },
				{ ...f.approved, trusted: { ...f.approved.trusted, candidateIdentityBinding: 'MODEL_SELECTED_IDENTITY' } },
				{ ...f.approved, generated: { ...f.approved.generated, candidateIdentityBinding: 'FABRIKA_CANDIDATE_IDENTITY_JSON' } },
				{ ...f.approved, trusted: { ...f.approved.trusted, variables: { FABRIKA_CANDIDATE_IDENTITY_JSON: '{}' } } },
				{ ...f.approved, generated: { ...f.approved.generated, databaseIdBinding: 'FABRIKA_DATABASE_ID' } },
				{ ...f.approved, trusted: { ...f.approved.trusted, variables: { FABRIKA_DATABASE_ID: 'caller-selected-database' } } },
				{
					...f.approved,
					trusted: {
						...f.approved.trusted,
						services: f.approved.trusted.services.filter(service => service.binding !== 'IAM_DATA_ENROLLMENT_INSPECTION'),
					},
				},
				{
					...f.approved,
					trusted: {
						...f.approved.trusted,
						services: f.approved.trusted.services.map(service =>
							service.binding === 'IAM_DATA_ENROLLMENT_INSPECTION' ? { ...service, entrypoint: 'IamDataAuthorityProvisioning' } : service
						),
					},
				},
				{
					...f.approved,
					trusted: {
						...f.approved.trusted,
						services: f.approved.trusted.services.map(service =>
							service.binding === 'IAM_DATA_ENROLLMENT_INSPECTION' ? { ...service, binding: 'IAM_DATA_INSPECTION' } : service
						),
					},
				},
				{ ...f.approved, secretNames: f.approved.secretNames.filter(name => name !== 'FABRIKA_PROBE_SOURCE_KEY') },
			]
		) {
			await local.env.DB.prepare('UPDATE test_native_compiler_approvals SET receipt = ? WHERE reference = ?').bind(JSON.stringify(receipt), f.suffix)
				.run()
			await expect(f.createWorkflow().prepare(f.suffix, signal)).rejects.toThrow('refused or outcome unknown')
		}
		expect(f.datasetCreates).toEqual([])
		expect(f.uploads).toEqual([])
	} finally {
		f.stop()
	}
})

test('approved plaintext preserves canonical proxy wildcard manifests while bounding bytes and rejecting wildcard coordinates', async () => {
	const f = await composedFixture({ native: true })
	try {
		const { FABRIKA_PROXY_MANIFEST_JSON: manifest } = f.approved.proxy.variables
		expect(parseProxyManifestJson(manifest)).toMatchObject({
			apps: [{ hosts: ['preview.example'], upstream: 'APP', scheme: 'https', gates: { rules: [{ path: '/*', kind: 'human' }] } }],
		})
		expect(parseProxyManifestJson(JSON.stringify({ apps: [{ id: 'demo', host: 'preview.example', upstream: 'APP', gates: { rules: [] } }] })))
			.toBeNull()
		const value = `${manifest}\n${' '.repeat(1_500)}`
		const approval = parseNativeRuntimeRolloutApproval({
			...f.approved,
			proxy: { ...f.approved.proxy, variables: { FABRIKA_PROXY_MANIFEST_JSON: value } },
		})
		expect(approval.proxy.variables).toEqual({ FABRIKA_PROXY_MANIFEST_JSON: value })
		for (const invalid of [null, 42, {}, 'x'.repeat(16_385), '€'.repeat(5_462)]) {
			expect(() =>
				parseNativeRuntimeRolloutApproval({ ...f.approved, proxy: { ...f.approved.proxy, variables: { FABRIKA_PROXY_MANIFEST_JSON: invalid } } })
			).toThrow()
		}
		expect(() => parseNativeRuntimeRolloutApproval({ ...f.approved, proxy: { ...f.approved.proxy, name: 'proxy*' } })).toThrow()
	} finally {
		f.stop()
	}
})

for (
	const fault of ['upload-response', 'activation-response', 'predecessor', 'public'] satisfies Array<
		NonNullable<Parameters<Awaited<ReturnType<typeof composedFixture>>['faultRouter']>[0]>
	>
) {
	test(`private router ${fault} keeps exact target admission across restart without API resend`, async () => {
		const f = await composedFixture({ native: true })
		try {
			f.faultRouter(fault)
			const workflow = f.createWorkflow()
			const signal = new AbortController().signal
			const handle = await workflow.prepare(f.suffix, signal)
			await expect(workflow.run(handle, signal)).rejects.toThrow('refused or outcome unknown')
			const state = await f.routingNamespace.get(new TestId(nativeCanonical({ accountId: 'account', routerName: f.routerName })))
				.inspect(key, { accountId: 'account', routerName: f.routerName })
			if (state?.pending === null || state === null) throw new Error('Missing unresolved router admission')
			expect(state.pending.input.candidate).toEqual(f.identity)
			if (fault === 'activation-response' || fault === 'predecessor') {
				expect(state.pending.uploaded).toMatchObject({
					router: { name: f.routerName, version: 'router-version-1' },
					predecessorVersion: `${f.routerName}-deny-version`,
				})
			} else expect(state.pending.uploaded).toBeNull()
			expect(f.active.get(f.activation.candidate.name)).toBe('prior-version')
			expect(f.posts).toEqual([])
			const versions = f.versions.size
			const posts = f.routerPosts.length
			f.reconstructRouter()
			f.restart()
			f.artifacts.values.clear()
			const restarted = f.createWorkflow()
			expect((await restarted.inspect(handle, signal)).record).toMatchObject({ completed: 5, pending: true, proof: null, selectedVersion: null })
			await expect(restarted.run(handle, signal)).rejects.toThrow('refused or outcome unknown')
			await expect(
				f.routingNamespace.get(new TestId(nativeCanonical({ accountId: 'account', routerName: f.routerName }))).route(key, state.pending.input),
			)
				.rejects.toThrow('refused or outcome unknown')
			expect(f.versions.size).toBe(versions)
			expect(f.routerPosts).toHaveLength(posts)
			expect(JSON.stringify(f.routingStorage.values.get('routing'))).not.toContain(probeKey)
		} finally {
			f.stop()
		}
	}, 30_000)
}

test('concurrent router admissions share the concrete lane and return one positively persisted receipt', async () => {
	const f = await composedFixture({ native: true })
	const release = Promise.withResolvers<void>()
	try {
		f.pauseRouterUpload(release.promise)
		const signal = new AbortController().signal
		const workflow = f.createWorkflow()
		const handle = await workflow.prepare(f.suffix, signal)
		const rollout = workflow.run(handle, signal)
		await f.enteredRouterUpload
		const state = f.routingStorage.values.get('routing')
		const parsed = nativeObject(state, ['accountId', 'routerName', 'scope', 'proxyName', 'pending', 'routerVersion', 'receipt'])
		const pending = nativeObject(parsed.pending, ['admission', 'input', 'uploaded'])
		const input = nativeProbeRoutingInput(pending.input)
		const duplicate = f.routingNamespace.get(new TestId(nativeCanonical({ accountId: 'account', routerName: f.routerName }))).route(key, input)
		release.resolve()
		const [record, receipt] = await Promise.all([rollout, duplicate])
		const recordedRoute = record.probeRoute
		if (recordedRoute === undefined) throw new Error('Missing durable route receipt')
		expect(receipt).toEqual(recordedRoute)
		expect(f.routerPosts).toEqual(['router-version-1'])
		expect(f.uploads.filter(version => version.startsWith('router-version'))).toEqual(['router-version-1'])
		expect((await workflow.inspect(handle, signal)).routing).toMatchObject({ pending: null, receipt, routerVersion: receipt.router.version })
	} finally {
		release.resolve()
		f.stop()
	}
}, 30_000)

test('router receipt persistence failure retains the activated version admission without inferring completion', async () => {
	const f = await composedFixture({ native: true })
	try {
		f.routingStorage.completionFailure = true
		const signal = new AbortController().signal
		const workflow = f.createWorkflow()
		const handle = await workflow.prepare(f.suffix, signal)
		await expect(workflow.run(handle, signal)).rejects.toThrow('refused or outcome unknown')
		expect(f.active.get(f.routerName)).toBe('router-version-1')
		expect((await workflow.inspect(handle, signal)).routing).toMatchObject({
			receipt: null,
			pending: { uploaded: { router: { version: 'router-version-1' } }, input: { candidate: f.identity } },
		})
		f.routingStorage.completionFailure = false
		f.reconstructRouter()
		await expect(f.createWorkflow().run(handle, signal)).rejects.toThrow('refused or outcome unknown')
		expect(f.routerPosts).toHaveLength(1)
		expect(f.posts).toEqual([])
	} finally {
		f.stop()
	}
}, 30_000)

test('fixed router authenticates only the private probe path and has no caller-selected forwarding target', async () => {
	const f = await composedFixture({ native: true })
	try {
		const signal = new AbortController().signal
		const workflow = f.createWorkflow()
		const handle = await workflow.prepare(f.suffix, signal)
		for (const step of ['create-dataset', 'initialize-dataset', 'bootstrap-trusted', 'deploy-generated', 'deploy-trusted', 'verify-candidate']) {
			await workflow.execute(handle, step, signal)
		}
		const before = f.calls.kernel
		for (const path of ['/', '/read', '/__fabrika/private/candidate-probe?target=unrelated', '/__fabrika/private/selection']) {
			expect(
				(await f.routerService.fetch(new Request(`https://router.invalid${path}`, { method: 'POST', headers: { 'x-fabrika-rollout-key': probeKey } })))
					.status,
			).toBe(404)
		}
		for (const supplied of ['wrong-key', key]) {
			expect(
				(await f.routerService.fetch(
					new Request('https://router.invalid/__fabrika/private/candidate-probe', {
						method: 'POST',
						headers: { 'content-type': 'application/json', 'x-fabrika-rollout-key': supplied },
						body: JSON.stringify(f.identity),
					}),
				)).status,
			).toBe(403)
		}
		expect(
			(await f.routerService.fetch(
				new Request('https://router.invalid/__fabrika/private/candidate-probe', {
					method: 'POST',
					headers: { 'content-type': 'application/json', 'x-fabrika-rollout-key': probeKey },
					body: JSON.stringify({ ...f.identity, target: 'unrelated' }),
				}),
			)).status,
		).toBe(404)
		expect(f.calls.kernel).toBe(before)
		const namespace = f.routingNamespace.get(new TestId(nativeCanonical({ accountId: 'account', routerName: f.routerName })))
		const publicEntry: unknown = Reflect.construct(NativeRuntimeProbeRouting, [{}, f.routingEnvironment])
		if (!(publicEntry instanceof NativeRuntimeProbeRouting)) throw new Error('Invalid native routing DO')
		expect((await publicEntry.fetch()).status).toBe(404)
		await expect(namespace.inspect(probeKey, { accountId: 'account', routerName: f.routerName })).rejects.toThrow()
		await expect(
			namespace.route(key, {
				operation: f.identity.operation,
				accountId: 'account',
				routerName: f.routerName,
				scope: 'account/another-app/preview',
				proxyName: 'another-proxy',
				expectedPriorVersion: 'router-version-1',
				candidate: f.identity,
			}),
		).rejects.toThrow()
		expect(f.routerPosts).toHaveLength(1)
	} finally {
		f.stop()
	}
}, 30_000)

test('serialized selection rechecks enrollment through the concrete router and retains a failed probe admission', async () => {
	const f = await composedFixture({ native: true })
	try {
		const signal = new AbortController().signal
		const workflow = f.createWorkflow()
		const handle = await workflow.prepare(f.suffix, signal)
		for (
			const step of [
				'create-dataset',
				'initialize-dataset',
				'bootstrap-trusted',
				'deploy-generated',
				'deploy-trusted',
				'verify-candidate',
				'upload-proxy',
			]
		) await workflow.execute(handle, step, signal)
		f.disable()
		await expect(workflow.execute(handle, 'select-proxy', signal)).rejects.toThrow('refused or outcome unknown')
		expect((await workflow.inspect(handle, signal)).record).toMatchObject({ completed: 7, pending: true, selectedVersion: null })
		expect(f.posts).toEqual([])
		expect(f.active.get(f.activation.candidate.name)).toBe('prior-version')
		const prior = f.routingStorage.values.get('routing')
		expect(prior).toMatchObject({ pending: { uploaded: { router: { version: 'router-version-1' } } } })
		expect(f.storage.values.get('selection')).toMatchObject({ selectedVersion: null })
		const selection = nativeObject(f.storage.values.get('selection'), ['accountId', 'proxyName', 'scope', 'pending', 'selectedVersion'])
		expect(typeof selection.pending).toBe('string')
		f.reconstructRouter()
		f.restart()
		await expect(f.createWorkflow().run(handle, signal)).rejects.toThrow('refused or outcome unknown')
		expect(f.routingStorage.values.get('routing')).toEqual(prior)
	} finally {
		f.stop()
	}
}, 30_000)

async function selectedRoutingFixture() {
	const f = await composedFixture({ native: true })
	try {
		const signal = new AbortController().signal
		const workflow = f.createWorkflow()
		const handle = await workflow.prepare(f.suffix, signal)
		const record = await workflow.run(handle, signal)
		const receipt = record.probeRoute
		if (receipt === undefined) throw new Error('Missing selected route receipt')
		const client = createNativeProbeRoutingClient({
			accountId: 'account',
			key,
			router: { name: f.routerName, initialVersion: null },
			namespace: f.routingNamespace,
		})
		return { ...f, client, receipt, signal, workflow, handle, record }
	} catch (error) {
		f.stop()
		throw error
	}
}

test('default routing client freshly verifies selected custody before and after both DOs restart', async () => {
	const f = await selectedRoutingFixture()
	try {
		expect(f.record).toMatchObject({ completed: 8, pending: false, selectedVersion: 'proxy-version' })
		expect(await f.client.verify(f.receipt, f.signal)).toEqual(f.receipt.proof)
		expect(f.calls).toEqual({ kernel: 3, generated: 3, registration: 6 })
		f.reconstructRouter()
		f.restart()
		const recovered = await f.createWorkflow().inspect(f.handle, f.signal)
		expect(recovered.state).toBe('selected')
		expect(recovered.record?.probeRoute).toEqual(f.receipt)
		expect(await f.client.verify(f.receipt, f.signal)).toEqual(f.receipt.proof)
		expect(f.calls).toEqual({ kernel: 4, generated: 4, registration: 8 })
		expect(f.posts).toEqual([f.receipt.proxyName])
		expect(f.routerPosts).toEqual(['router-version-1'])
		expect((await f.client.inspect(f.signal))?.pending).toBeNull()
		await expect(
			f.routingNamespace.get(new TestId(nativeCanonical({ accountId: 'account', routerName: f.routerName }))).route(key, {
				operation: f.receipt.operation,
				accountId: 'account',
				routerName: f.routerName,
				scope: f.receipt.scope,
				proxyName: f.receipt.proxyName,
				expectedPriorVersion: null,
				candidate: f.receipt.candidate,
			}),
		).rejects.toThrow('refused or outcome unknown')
		expect(f.routerPosts).toHaveLength(1)
	} finally {
		f.stop()
	}
}, 30_000)

test('selected routing verification requires exact SQL custody, original proof and current resource owner', async () => {
	const f = await selectedRoutingFixture()
	try {
		for (
			const altered of [
				{ ...f.record, completed: 6 },
				{ ...f.record, pending: true },
				{ ...f.record, proof: { ...f.receipt.proof, iamGeneration: 'unrecorded-generation' } },
				{ ...f.record, intent: { ...f.record.intent, logicalDatasetId: crypto.randomUUID() } },
				{ ...f.record, bootstrap: { ...f.record.bootstrap, digest: 'e'.repeat(64) } },
				{ ...f.record, probeRoute: { ...f.receipt, admission: 'e'.repeat(64) } },
			]
		) {
			await local.env.DB.prepare('UPDATE runtime_rollouts SET record = ? WHERE scope = ? AND revision = ?').bind(
				JSON.stringify(altered),
				f.receipt.scope,
				f.receipt.candidate.registration.revision,
			).run()
			await expect(f.client.verify(f.receipt, f.signal)).rejects.toThrow('refused or outcome unknown')
			expect((await f.client.inspect(f.signal))?.pending).toBeNull()
		}
		await local.env.DB.prepare('UPDATE runtime_rollouts SET record = ? WHERE scope = ? AND revision = ?').bind(
			JSON.stringify(f.record),
			f.receipt.scope,
			f.receipt.candidate.registration.revision,
		).run()
		const stub = f.routingNamespace.get(new TestId(nativeCanonical({ accountId: 'account', routerName: f.routerName })))
		await expect(stub.verify(probeKey, f.receipt)).rejects.toThrow()
		await expect(f.client.verify({
			...f.receipt,
			operation: 'different-operation',
			candidate: { ...f.receipt.candidate, operation: 'different-operation' },
			proof: { ...f.receipt.proof, operation: 'different-operation' },
		}, f.signal)).rejects.toThrow()
		await expect(
			f.client.verify({
				...f.receipt,
				candidate: { ...f.receipt.candidate, generated: { ...f.receipt.candidate.generated, version: 'caller-selected' } },
			}, f.signal),
		).rejects.toThrow()
		f.routingEnvironment.RUNTIME_PROBE_ROUTER_CONFIG = JSON.stringify([{
			scope: 'account/foreign/preview',
			proxyName: f.receipt.proxyName,
			routerName: f.routerName,
			binding: 'APP_ENV_PROBE',
			initialVersion: null,
		}])
		await expect(f.client.verify(f.receipt, f.signal)).rejects.toThrow()
		expect(f.calls).toEqual({ kernel: 2, generated: 2, registration: 4 })
	} finally {
		f.stop()
	}
}, 30_000)

test('a newer operation on the same actual revision denies the retained historical selected candidate', async () => {
	const f = await selectedRoutingFixture()
	try {
		const state = await f.client.inspect(f.signal)
		if (state === null) throw new Error('Missing current routing state')
		const candidate = {
			...f.receipt.candidate,
			operation: 'new-operation',
			trusted: { ...f.receipt.candidate.trusted, version: 'new-trusted-version' },
			generated: { ...f.receipt.candidate.generated, version: 'new-generated-version' },
		}
		const newer = {
			...f.receipt,
			operation: candidate.operation,
			admission: 'e'.repeat(64),
			router: { ...f.receipt.router, version: 'router-version-2' },
			candidate,
			proof: proofFor(candidate),
		}
		f.routingStorage.values.set(`receipt:${newer.admission}`, newer)
		f.routingStorage.values.set('routing', { ...state, routerVersion: newer.router.version, receipt: newer })
		f.active.set(f.routerName, newer.router.version)
		f.reconstructRouter()
		await expect(f.client.verify(f.receipt, f.signal)).rejects.toThrow()
		expect(f.calls).toEqual({ kernel: 2, generated: 2, registration: 4 })
		expect(f.routingStorage.values.get(`receipt:${f.receipt.admission}`)).toEqual(f.receipt)
		expect((await f.client.inspect(f.signal))?.pending).toBeNull()
	} finally {
		f.stop()
	}
}, 30_000)

for (
	const fault of [
		'proxy-before',
		'trusted-before',
		'generated-before',
		'router-before',
		'binding-before',
		'enrollment',
		'proxy-after',
		'router-after',
		'sql-proof-after',
	]
) {
	test(`selected routing ${fault} drift retains its fresh verification admission across restart`, async () => {
		const f = await selectedRoutingFixture()
		try {
			if (fault === 'proxy-before') f.active.set(f.receipt.proxyName, 'drifted-proxy')
			if (fault === 'trusted-before') f.active.set(f.receipt.candidate.trusted.name, 'drifted-trusted')
			if (fault === 'generated-before') f.active.set(f.receipt.candidate.generated.name, 'drifted-generated')
			if (fault === 'router-before') f.active.set(f.routerName, 'drifted-router')
			if (fault === 'binding-before') {
				const entry = f.versions.get(f.receipt.router.version)
				if (entry === undefined || !Array.isArray(entry.metadata.bindings)) throw new Error('Missing active router bindings')
				entry.metadata.bindings = entry.metadata.bindings.map(value => {
					const binding = apiObject(value)
					return binding.name === 'APP' ? { ...binding, service: 'different-trusted-candidate' } : binding
				})
			}
			if (fault === 'enrollment') f.disable()
			const health = f.hooks.runReadOnlyHealth
			if (fault.endsWith('-after')) {
				f.hooks.runReadOnlyHealth = async (challenge, signal) => {
					const result = await health(challenge, signal)
					if (fault === 'proxy-after') f.active.set(f.receipt.proxyName, 'drifted-proxy')
					if (fault === 'router-after') f.active.set(f.routerName, 'drifted-router')
					if (fault === 'sql-proof-after') {
						await local.env.DB.prepare("UPDATE runtime_rollouts SET record = json_set(record, '$.proof.iamGeneration', ?) WHERE scope = ? AND revision = ?")
							.bind('drifted-generation', f.receipt.scope, f.receipt.candidate.registration.revision).run()
					}
					return result
				}
			}
			await expect(f.client.verify(f.receipt, f.signal)).rejects.toThrow('refused or outcome unknown')
			const pending = await f.client.inspect(f.signal)
			expect(pending).toMatchObject({
				receipt: f.receipt,
				pending: { input: { candidate: f.receipt.candidate }, uploaded: { router: f.receipt.router } },
			})
			const calls = { ...f.calls }
			if (fault.endsWith('-after')) expect(calls.kernel).toBe(3)
			else expect(calls.kernel).toBe(2)
			f.reconstructRouter()
			await expect(f.client.verify(f.receipt, f.signal)).rejects.toThrow()
			expect(await f.client.inspect(f.signal)).toEqual(pending)
			expect(f.calls).toEqual(calls)
			expect(f.posts).toHaveLength(1)
			expect(f.routerPosts).toHaveLength(1)
		} finally {
			f.stop()
		}
	}, 30_000)
}

test('composed native root drives the coordinator over supported HTTP, R2, real DataService and durable DO activation', async () => {
	const f = await composedFixture()
	try {
		const session = await openRuntimeRollout(f.input, f.ports)
		for (const step of session.plan.steps) await session.execute(step.id)
		expect(f.uploads.filter(version => !version.endsWith('-deny-version'))).toEqual([
			'bootstrap-version',
			'generated-version',
			'trusted-version',
			'proxy-version',
		])
		expect(f.posts).toEqual([f.activation.candidate.name])
		expect(f.calls.kernel).toBe(2)
		expect(f.calls.generated).toBe(2)
		const record = await local.env.DB.prepare('SELECT record FROM runtime_rollouts WHERE scope = ?').bind(`account/demo-${f.suffix}/preview`).first<
			{ record: string }
		>()
		if (!record) throw new Error('Missing coordinator custody')
		expect(JSON.parse(record.record)).toMatchObject({ completed: 8, pending: false, selectedVersion: 'proxy-version', retainPredecessor: true })
		expect(record.record).not.toContain('private-account-token')
	} finally {
		f.stop()
	}
}, 30_000)

test('composed selection with a lost response retains both coordinator and DO admissions across reconstruction', async () => {
	const f = await composedFixture()
	try {
		const session = await openRuntimeRollout(f.input, f.ports)
		for (const step of session.plan.steps.filter(step => step.id !== 'select-proxy')) await session.execute(step.id)
		f.loseResponse()
		await expect(session.execute('select-proxy')).rejects.toThrow('outcome unknown')
		f.restart()
		const restarted = await openRuntimeRollout(f.input, f.ports)
		await expect(restarted.execute('prepare-candidate')).rejects.toThrow('reconciliation')
		await expect(f.ports.deployment.selectProxy(f.activation, new AbortController().signal)).rejects.toThrow('refused or outcome unknown')
		expect(f.posts).toHaveLength(1)
		const record = await local.env.DB.prepare('SELECT record FROM runtime_rollouts WHERE scope = ?').bind(`account/demo-${f.suffix}/preview`).first<
			{ record: string }
		>()
		if (!record) throw new Error('Missing unresolved coordinator custody')
		expect(JSON.parse(record.record)).toMatchObject({ completed: 7, pending: true, selectedVersion: null })
		expect(f.storage.values.get('selection')).toMatchObject({ pending: await nativeDigest(nativeCanonical(f.activation)), selectedVersion: null })
	} finally {
		f.stop()
	}
}, 30_000)

test('native bootstrap R2 preparation → real frontdoor/DataService probe → native DO selection, with mocked Cloudflare API', async () => {
	const f = await fixture()
	const bootstrap = await f.prepareBootstrap(f.trusted, f.identity.registration)
	expect(bootstrap.digest).toBe(await nativeDigest(bootstrapSource))
	expect(bootstrap.services).toEqual([])
	expect(bootstrap.variables).toEqual({})
	expect(bootstrap.databaseName).toBe(f.identity.registration.datasetName)
	expect(bootstrapHandler.fetch().status).toBe(404)
	const entry: unknown = Reflect.construct(BootstrapData, [{}, {}])
	if (!(entry instanceof BootstrapData)) throw new Error('Invalid bootstrap')
	await expect(entry.execute({ capability: 'anything' })).rejects.toThrow('not active')
	const deployment = createNativeRuntimeDeployment({
		accountId: 'account',
		apiToken: 'private-account-token',
		verifier: f.verifier,
		activateSerialized: createNativeProxyActivator({ accountId: 'account', key, namespace: f.namespace }),
		proxyGuard: {
			async select() {
				throw new Error('Legacy callback guard is not the native selector seam')
			},
		},
	})
	const proof = await deployment.verifyCandidate(f.identity, new AbortController().signal)
	expect(proof).toEqual(proofFor(f.identity))
	expect(f.calls.kernel).toBe(1)
	expect(f.calls.generated).toBe(1)
	await f.admit()
	const activate = createNativeProxyActivator({ accountId: 'account', key, namespace: f.namespace })
	expect(await deployment.selectProxy(f.input, new AbortController().signal)).toBe('proxy-version')
	expect(f.posts).toEqual([f.input.candidate.name])
	expect(f.calls.kernel).toBe(2)
	expect(await activate(f.input, new AbortController().signal)).toBe('proxy-version')
	expect(f.posts).toHaveLength(1)
	expect(JSON.stringify([...f.storage.values])).not.toContain('private-account-token')
}, 30_000)

test('native root bundles for Workers without a Node filesystem or Bun runtime import', async () => {
	const result = await Bun.build({ entrypoints: [new URL('../runtime-rollout-native-root.ts', import.meta.url).pathname], target: 'browser' })
	expect(result.success).toBe(true)
	expect(result.logs).toEqual([])
})

test('serialized adapter requires a matching positive receipt and respects cancellation', async () => {
	const f = await fixture()
	const abort = new AbortController()
	let calls = 0
	const deployment = createNativeRuntimeDeployment({
		accountId: 'account',
		apiToken: 'private-account-token',
		verifier: f.verifier,
		activateSerialized: async input => {
			calls++
			expect(input).toEqual(f.input)
			return 'wrong-version'
		},
		proxyGuard: {
			async select() {
				throw new Error('Concrete path must not call the callback guard')
			},
		},
	})
	await expect(deployment.selectProxy(f.input, abort.signal)).rejects.toThrow('positive read-back proof')
	abort.abort()
	await expect(deployment.selectProxy(f.input, abort.signal)).rejects.toThrow()
	expect(calls).toBe(1)
	expect(f.posts).toEqual([])
})

test('R2 tampering or unapproved compilation cannot produce a bootstrap artifact', async () => {
	const f = await fixture()
	await expect(f.prepareBootstrap({ ...f.trusted, source: 'model-supplied-control' }, f.identity.registration)).rejects.toThrow()
	await expect(f.prepareBootstrap(f.trusted, { ...f.identity.registration, bootstrapDigest: '0'.repeat(64) })).rejects.toThrow()
	f.artifacts.values.set(f.bootstrapKey, 'tampered R2 bytes')
	await expect(f.prepareBootstrap(f.trusted, f.identity.registration)).rejects.toThrow()
})

test('kernel generation changing during the authorized read-only probe invalidates the final proof', async () => {
	const f = await fixture()
	const health = f.hooks.runReadOnlyHealth
	f.hooks.runReadOnlyHealth = async (challenge, signal) => {
		const result = await health(challenge, signal)
		await local.env.DB.prepare('UPDATE data_dataset_state SET execution_fence = 2 WHERE dataset_id = ?').bind(f.kernel.datasetId).run()
		return result
	}
	await expect(f.verifier.verifyCandidate({ ...f.identity, maxCalls: 32 }, new AbortController().signal)).rejects.toThrow()
	expect(f.calls.kernel).toBe(1)
	expect(f.posts).toEqual([])
})

test('physical D1 proof remains distinct from logical kernel and enrollment identity', async () => {
	const f = await fixture()
	expect(f.identity.datasetId).not.toBe(f.kernel.datasetId)
	expect(f.identity.registration.logicalDatasetId).toBe(f.kernel.datasetId)
	const signal = new AbortController().signal
	const proof = nativeCandidateProof(await f.verifier.verifyCandidate({ ...f.identity, maxCalls: 32 }, signal))
	expect(proof.datasetId).toBe(f.identity.datasetId)
	expect(() =>
		createNativeCandidateProbeHandler({
			key,
			identity: f.identity,
			kernel: { ...f.kernel, datasetId: f.identity.datasetId },
			database: local.env.DB,
			runtime: f.hooks,
		})
	).toThrow()
	const inspect = f.hooks.inspectRegistration
	f.hooks.inspectRegistration = async signal => ({ ...await inspect(signal), datasetId: f.identity.datasetId })
	await expect(f.verifier.verifyCandidate({ ...f.identity, maxCalls: 32 }, signal)).rejects.toThrow()
	expect(f.calls.kernel).toBe(1)
})

test('installed identity is read from upload pins and rejects body-selected receipts before enrollment or health', async () => {
	const f = await fixture()
	const pin = { ...f.identity, trusted: { name: f.identity.trusted.name, digest: f.identity.trusted.digest } }
	const env = {
		FABRIKA_CANDIDATE_IDENTITY_JSON: JSON.stringify(pin),
		FABRIKA_DATABASE_ID: f.identity.datasetId,
		FABRIKA_VERSION: { id: f.identity.trusted.version, tag: f.identity.trusted.digest, timestamp: '2026-10-05T00:00:00Z' },
	}
	const identity = readNativeCandidateIdentity(env)
	expect(identity).toEqual(f.identity)
	const handler = createNativeCandidateProbeHandler({ key, identity, kernel: f.kernel, database: local.env.DB, runtime: f.hooks })
	for (
		const input of [
			{ ...identity, operation: 'body-selected-operation' },
			{ ...identity, operation: undefined },
			{ ...identity, generated: { ...identity.generated, version: 'body-selected-version' } },
			{ ...identity, generated: { ...identity.generated, digest: 'a'.repeat(64) } },
			{ ...identity, registration: { ...identity.registration, bootstrapDigest: 'a'.repeat(64) } },
			{ ...identity, trusted: { ...identity.trusted, version: 'body-selected-trusted-version' } },
		]
	) {
		expect(
			(await handler.fetch(
				new Request(`https://candidate.invalid${NATIVE_CANDIDATE_PROBE_PATH}`, {
					method: 'POST',
					headers: { 'content-type': 'application/json', 'x-fabrika-rollout-key': key },
					body: JSON.stringify(input),
				}),
			)).status,
		).toBe(404)
	}
	for (
		const invalid of [
			{ ...env, FABRIKA_CANDIDATE_IDENTITY_JSON: JSON.stringify({ ...pin, operation: undefined }) },
			{ ...env, FABRIKA_CANDIDATE_IDENTITY_JSON: undefined },
			{ ...env, FABRIKA_CANDIDATE_IDENTITY_JSON: '{' },
			{ ...env, FABRIKA_CANDIDATE_IDENTITY_JSON: 'x'.repeat(16_385) },
			{ ...env, FABRIKA_CANDIDATE_IDENTITY_JSON: JSON.stringify({ ...pin, trusted: identity.trusted }) },
			{ ...env, FABRIKA_DATABASE_ID: crypto.randomUUID() },
			{ ...env, FABRIKA_VERSION: { ...env.FABRIKA_VERSION, tag: 'a'.repeat(64) } },
		]
	) expect(() => readNativeCandidateIdentity(invalid)).toThrow('refused or outcome unknown')
	expect(f.calls).toEqual({ kernel: 0, generated: 0, registration: 0 })
})

test('altered installed identity read-back retains trusted upload admission before activation or probing', async () => {
	const f = await composedFixture({ native: true, identityReadbackMismatch: true })
	try {
		const workflow = f.createWorkflow()
		const signal = new AbortController().signal
		const handle = await workflow.prepare(f.suffix, signal)
		await expect(workflow.run(handle, signal)).rejects.toThrow('outcome unknown')
		const observation = await workflow.inspect(handle, signal)
		expect(observation).toMatchObject({ state: 'unknown', record: { completed: 4, pending: true, trusted: null } })
		expect(f.active.get(f.identity.trusted.name)).toBe('bootstrap-version')
		expect(f.calls).toEqual({ kernel: 0, generated: 0, registration: 0 })
		expect(f.routerPosts).toEqual([])
		expect(f.posts).toEqual([])
	} finally {
		f.stop()
	}
})

test('selection cannot use a same-revision proof for another operation before any native activation', async () => {
	const f = await fixture()
	await f.admit()
	const other = { ...f.input, operation: 'other-operation', proof: { ...f.input.proof, operation: 'other-operation' } }
	await expect(f.selector.activate(key, other)).rejects.toThrow('refused or outcome unknown')
	expect(f.posts).toEqual([])
	expect(f.storage.values.size).toBe(0)
	expect(f.calls).toEqual({ kernel: 0, generated: 0, registration: 0 })
	expect(f.active.get(f.input.candidate.name)).toBe('prior-version')
})

test('readonly predecessor authenticates exact operator registry and live version before ownership without writes', async () => {
	const f = await fixture()
	const input = { accountId: 'account', scope: f.input.scope, proxyName: f.input.candidate.name }
	const reader = createNativeProxySelectionReader({ accountId: input.accountId, key, namespace: f.namespace })
	expect(await reader.currentVersion({ scope: input.scope, proxyName: input.proxyName }, new AbortController().signal)).toBe('prior-version')
	await expect(f.selector.currentVersion('wrong', input)).rejects.toThrow()
	await expect(f.selector.currentVersion(key, { ...input, scope: 'account/other/preview' })).rejects.toThrow()
	await expect(f.selector.currentVersion(key, { ...input, proxyName: 'other-proxy' })).rejects.toThrow()
	await expect(f.selector.currentVersion(key, { ...input, accountId: 'other' })).rejects.toThrow()
	f.active.set(input.proxyName, 'unapproved-version')
	await expect(f.selector.currentVersion(key, input)).rejects.toThrow()
	f.active.set(input.proxyName, 'prior-version')
	f.selectionEnvironment.RUNTIME_PROXY_SELECTION_CONFIG = '[]'
	await expect(f.selector.currentVersion(key, input)).rejects.toThrow()
	expect(f.posts).toEqual([])
	expect(f.storage.values.size).toBe(0)
	expect(
		await local.env.DB.prepare('SELECT scope FROM runtime_proxy_owners WHERE account_id = ? AND proxy_name = ?').bind(input.accountId, input.proxyName)
			.first(),
	).toBeNull()
})

test('readonly predecessor refuses D1 or durable pending writers and returns selected version after positive closure', async () => {
	const f = await fixture()
	const input = { accountId: 'account', scope: f.input.scope, proxyName: f.input.candidate.name }
	await f.admit()
	await expect(f.selector.currentVersion(key, input)).rejects.toThrow()
	const release = Promise.withResolvers<void>()
	f.pause(release.promise)
	const selecting = f.selector.activate(key, f.input)
	await f.enteredPost
	await expect(f.selector.currentVersion(key, input)).rejects.toThrow()
	release.resolve()
	expect(await selecting).toBe('proxy-version')
	await local.env.DB.prepare(
		"UPDATE runtime_rollouts SET record = json_set(record, '$.pending', json('false'), '$.completed', 8, '$.selectedVersion', ?) WHERE scope = ?",
	)
		.bind('proxy-version', input.scope).run()
	expect(await f.selector.currentVersion(key, input)).toBe('proxy-version')
	const restarted = f.construct()
	expect(await restarted.currentVersion(key, input)).toBe('proxy-version')
	await expect(restarted.currentVersion(key, { ...input, scope: 'account/other/preview' })).rejects.toThrow()
	f.storage.values.set('selection', {
		...nativeObject(f.storage.values.get('selection'), ['accountId', 'proxyName', 'scope', 'pending', 'selectedVersion']),
		pending: 'unknown',
	})
	await expect(f.construct().currentVersion(key, input)).rejects.toThrow()
	expect(f.posts).toHaveLength(1)
})

test('a stalled trusted health hook is bounded by caller cancellation and emits no positive proof', async () => {
	const f = await fixture()
	const entered = Promise.withResolvers<void>()
	f.hooks.runReadOnlyHealth = async () => {
		entered.resolve()
		return new Promise(() => {})
	}
	const abort = new AbortController()
	const probing = f.verifier.verifyCandidate({ ...f.identity, maxCalls: 32 }, abort.signal)
	await entered.promise
	abort.abort()
	await expect(probing).rejects.toThrow()
	expect(f.posts).toEqual([])
})

test('private probe denies wrong key, public path, injected fields and cross-revision input before runtime effects', async () => {
	const f = await fixture()
	for (
		const [path, supplied, value] of [
			[NATIVE_CANDIDATE_PROBE_PATH, 'wrong', f.identity],
			['/', key, f.identity],
			[NATIVE_CANDIDATE_PROBE_PATH, key, { ...f.identity, authority: 'model' }],
			[NATIVE_CANDIDATE_PROBE_PATH, key, { ...f.identity, registration: { ...f.identity.registration, revision: 'r2' } }],
		] satisfies Array<[string, string, unknown]>
	) {
		expect(
			(await f.handler.fetch(
				new Request(`https://candidate.invalid${path}`, {
					method: 'POST',
					headers: { 'content-type': 'application/json', 'x-fabrika-rollout-key': supplied },
					body: JSON.stringify(value),
				}),
			)).status,
		).toBe(404)
	}
	expect(f.calls).toEqual({ kernel: 0, generated: 0, registration: 0 })
})

test('unhealthy generated output, revoked IAM generation and changed D1 kernel cannot yield a candidate proof', async () => {
	const f = await fixture()
	f.unhealthy()
	await expect(f.verifier.verifyCandidate({ ...f.identity, maxCalls: 32 }, new AbortController().signal)).rejects.toThrow()
	f.disable()
	await expect(f.verifier.verifyCandidate({ ...f.identity, maxCalls: 32 }, new AbortController().signal)).rejects.toThrow()
	await local.env.DB.prepare('UPDATE data_dataset_state SET execution_fence = 2 WHERE dataset_id = ?').bind(f.kernel.datasetId).run()
	await expect(f.verifier.verifyCandidate({ ...f.identity, maxCalls: 32 }, new AbortController().signal)).rejects.toThrow()
})

test('DO denies unauthenticated and mismatched identity requests without selection effects', async () => {
	const f = await fixture()
	await f.admit()
	await expect(f.selector.activate('wrong', f.input)).rejects.toThrow()
	await expect(f.selector.activate(key, { ...f.input, accountId: 'other' })).rejects.toThrow()
	await expect(f.selector.activate(key, { ...f.input, candidate: { ...f.input.candidate, name: 'other-proxy' } })).rejects.toThrow()
	await expect(f.selector.activate(key, { ...f.input, scope: 'account/other/preview' })).rejects.toThrow()
	expect(f.posts).toEqual([])
	expect(f.storage.values.size).toBe(0)
})

test('changed predecessor or live IAM registration refuses selection before the write', async () => {
	const f = await fixture()
	await f.admit()
	f.active.set(f.input.candidate.name, 'different-predecessor')
	await expect(f.selector.activate(key, f.input)).rejects.toThrow()
	f.active.set(f.input.candidate.name, 'prior-version')
	f.disable()
	await expect(f.selector.activate(key, f.input)).rejects.toThrow()
	expect(f.posts).toEqual([])
})

test('concurrent selection at the concrete identity sends once; the second call receives the durable receipt', async () => {
	const f = await fixture()
	await f.admit()
	const release = Promise.withResolvers<void>()
	f.pause(release.promise)
	const first = f.selector.activate(key, f.input)
	await f.enteredPost
	const second = f.selector.activate(key, f.input)
	expect(f.posts).toHaveLength(1)
	release.resolve()
	expect(await first).toBe('proxy-version')
	expect(await second).toBe('proxy-version')
	expect(f.posts).toHaveLength(1)
})

for (const failure of ['lost response', 'wrong read-back', 'storage completion loss']) {
	test(`${failure} retains non-expiring DO admission across reconstruction and never returns success`, async () => {
		const f = await fixture()
		await f.admit()
		if (failure === 'lost response') f.loseResponse()
		if (failure === 'wrong read-back') f.mismatch()
		if (failure === 'storage completion loss') f.storage.completionFailure = true
		await expect(f.selector.activate(key, f.input)).rejects.toThrow('refused or outcome unknown')
		const restarted = f.construct()
		await expect(restarted.activate(key, f.input)).rejects.toThrow()
		await expect(
			restarted.activate(key, { ...f.input, expectedPriorVersion: 'proxy-version', candidate: { ...f.input.candidate, version: 'new-version' } }),
		).rejects.toThrow()
		expect(f.posts).toHaveLength(1)
		expect(JSON.stringify([...f.storage.values])).not.toContain('upstream credential')
	})
}
