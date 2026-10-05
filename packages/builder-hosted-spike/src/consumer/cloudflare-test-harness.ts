import type {
	D1Database,
	D1PreparedStatement,
	D1Result,
	ExecutionContext,
	Message,
	MessageBatch,
	Queue,
	QueueRetryOptions,
	QueueSendResponse,
	R2Object,
} from '@cloudflare/workers-types/experimental'
import {
	buildAccessClaims,
	buildResourceAccessClaims,
	type PermissionEntry,
	PROXY_TOKEN_HEADER,
	RESOURCE_ACCESS_TOKEN_TYP,
	uuidv7,
} from '@fabrika/auth-core'
import {
	approvedConfiguration,
	artifactKey,
	type CloudflareExecutionConfig,
	configSchema,
	createCloudflareExecutionProvider,
} from '@fabrika/provider-execution-cloudflare'
import { Database, type SQLQueryBindings } from 'bun:sqlite'
import { readFileSync } from 'node:fs'
import { IamRpcStub } from '../../../auth/src/__tests__/stub'
import { CloudflareCustody } from '../../../provider-execution-cloudflare/src/custody'
import { assertExecutionKey } from '../../../provider-execution-cloudflare/src/protocol'
import type { ExecuteRequest } from '../../../provider-execution-cloudflare/src/protocol'
import worker, { type CloudflareBuilderBindings, cloudflareBuilderBlobStore, type CloudflareExecutionRpc } from '../cloudflare'
import { CHECK_RECIPE, type QueueMessage, RECIPE_DIGEST, sha256 } from '../persistence/contracts'
import { BUILDER_APP_ID, RUNTIME_APP_ID } from '../schema'
import type { NativeBuilderR2Bucket } from './cloudflare-ports'
import { testBinding, testDefinition, testPlan } from './test-harness'

function sqlBinding(value: unknown): SQLQueryBindings {
	if (value === null || typeof value === 'string' || typeof value === 'number') return value
	throw new Error('Unsupported native SQL binding')
}

class NativeStatement implements D1PreparedStatement {
	constructor(private readonly sqlite: Database, private readonly sql: string, private readonly values: SQLQueryBindings[] = []) {}
	bind(...values: unknown[]): D1PreparedStatement {
		return new NativeStatement(this.sqlite, this.sql, values.map(sqlBinding))
	}
	async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
		if (column !== undefined) throw new Error('Column reads are not used by the builder')
		return this.sqlite.query<T, SQLQueryBindings[]>(this.sql).get(...this.values)
	}
	async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
		return this.result(this.sqlite.query<T, SQLQueryBindings[]>(this.sql).all(...this.values))
	}
	async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
		const result = this.sqlite.query(this.sql).run(...this.values)
		return this.result<T>([], result.changes)
	}
	raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>
	raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>
	async raw(): Promise<never> {
		throw new Error('Raw reads are not used by the builder')
	}
	private result<T>(results: T[], changes = 0): D1Result<T> {
		return {
			results,
			success: true,
			meta: { changes, duration: 0, last_row_id: 0, size_after: 0, rows_read: results.length, rows_written: changes, changed_db: changes !== 0 },
		}
	}
}

export class NativeSqlite implements Pick<D1Database, 'prepare' | 'batch'> {
	private tail: Promise<unknown> = Promise.resolve()
	constructor(readonly sqlite: Database) {}
	prepare(sql: string): D1PreparedStatement {
		return new NativeStatement(this.sqlite, sql)
	}
	batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
		const result = this.tail.then(async () => {
			this.sqlite.exec('BEGIN IMMEDIATE')
			try {
				const rows: D1Result<T>[] = []
				for (const statement of statements) rows.push(await statement.all<T>())
				this.sqlite.exec('COMMIT')
				return rows
			} catch (error) {
				this.sqlite.exec('ROLLBACK')
				throw error
			}
		})
		this.tail = result.catch(() => {})
		return result
	}
}

class NativeR2Object {
	readonly version = uuidv7()
	readonly uploaded = new Date()
	readonly checksums = { toJSON: () => ({}) }
	readonly storageClass = 'Standard'
	readonly size: number
	readonly etag: string
	readonly httpEtag: string
	private readonly response: Response
	constructor(readonly key: string, bytes: Uint8Array) {
		this.size = bytes.byteLength
		this.etag = sha256(bytes)
		this.httpEtag = `"${this.etag}"`
		this.response = new Response(new Uint8Array(bytes))
	}
	get body(): ReadableStream {
		if (!this.response.body) throw new Error('Missing object body')
		return this.response.body
	}
	get bodyUsed(): boolean {
		return this.response.bodyUsed
	}
	arrayBuffer(): Promise<ArrayBuffer> {
		return this.response.arrayBuffer()
	}
	async bytes(): Promise<Uint8Array> {
		return new Uint8Array(await this.arrayBuffer())
	}
	text(): Promise<string> {
		return this.response.text()
	}
	json<T>(): Promise<T> {
		return this.response.json()
	}
	blob(): Promise<Blob> {
		return this.response.blob()
	}
	writeHttpMetadata(): void {}
}

export class NativeR2 implements NativeBuilderR2Bucket {
	readonly objects = new Map<string, Uint8Array>()
	async put(key: string, value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob): Promise<R2Object> {
		const body = ArrayBuffer.isView(value) ? new Uint8Array(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)) : value
		const bytes = new Uint8Array(await new Response(body).arrayBuffer())
		this.objects.set(key, bytes)
		return new NativeR2Object(key, bytes)
	}
	async get(key: string): Promise<NativeR2Object | null> {
		const bytes = this.objects.get(key)
		return bytes ? new NativeR2Object(key, bytes) : null
	}
	async delete(keys: string | string[]): Promise<void> {
		for (const key of typeof keys === 'string' ? [keys] : keys) this.objects.delete(key)
	}
}

export class NativeQueue implements Pick<Queue<QueueMessage>, 'send'> {
	readonly messages: QueueMessage[] = []
	fail = false
	async send(body: QueueMessage): Promise<QueueSendResponse> {
		if (this.fail) throw new Error('Private queue failure')
		this.messages.push(structuredClone(body))
		return { metadata: { metrics: { backlogCount: this.messages.length, backlogBytes: 0 } } }
	}
}

export class NativeMessage implements Message<unknown> {
	readonly id = uuidv7()
	readonly timestamp = new Date()
	readonly attempts = 1
	acked = false
	retries: (QueueRetryOptions | undefined)[] = []
	constructor(readonly body: unknown) {}
	ack(): void {
		this.acked = true
	}
	retry(options?: QueueRetryOptions): void {
		this.retries.push(options)
	}
}

export function nativeBatch(messages: NativeMessage[]): MessageBatch<unknown> {
	return {
		messages,
		queue: 'offline-builder-checks',
		metadata: { metrics: { backlogCount: messages.length, backlogBytes: 0 } },
		ackAll: () => {
			for (const message of messages) message.ack()
		},
		retryAll: (options) => {
			for (const message of messages) message.retry(options)
		},
	}
}

export async function nativeBuilderHarness() {
	const builderSqlite = new Database(':memory:')
	const executionSqlite = new Database(':memory:')
	builderSqlite.exec('PRAGMA foreign_keys = ON')
	executionSqlite.exec('PRAGMA foreign_keys = ON')
	for (const file of ['0001_builder.sql', '0002_execution_handles.sql', '0003_project_bindings.sql']) {
		builderSqlite.exec(readFileSync(`${import.meta.dir}/../persistence/migrations/${file}`, 'utf8'))
	}
	for (const file of ['0001-custody.sql', '0002-worker-artifacts.sql']) {
		executionSqlite.exec(readFileSync(`${import.meta.dir}/../../../provider-execution-cloudflare/migrations/${file}`, 'utf8'))
	}
	const builderDb = new NativeSqlite(builderSqlite)
	const executionDb = new NativeSqlite(executionSqlite)
	const artifacts = new NativeR2()
	const executionArtifacts = new NativeR2()
	const queue = new NativeQueue()
	const installationId = uuidv7()
	const presetReference = uuidv7()
	const config: CloudflareExecutionConfig = {
		installationId,
		operatorPresetReference: presetReference,
		recipe: configSchema.shape.recipe.parse(CHECK_RECIPE),
		recipeDigest: RECIPE_DIGEST,
		brokerImage: `registry.example.test/offline-broker@sha256:${'b'.repeat(64)}`,
		brokerSourceDigest: 'c'.repeat(64),
		bunVersion: '1.3.14',
		resources: { vcpu: 1, memoryMiB: 256, diskMB: 512, maxInstances: 2 },
	}
	const { configurationDigest } = await approvedConfiguration(config)
	const custody = new CloudflareCustody(executionDb, installationId, configurationDigest)
	const executionKey = 'offline-execution-caller-secret-0123456789'
	const code = new TextEncoder().encode('export default { fetch: () => new Response("checked") }')
	const executions: ExecuteRequest[] = []
	let unknown = false
	let cleanupUnknown = false
	let loseResponse = false
	async function complete(request: ExecuteRequest) {
		await executionArtifacts.put(artifactKey(installationId, request.job.reference), code)
		await custody.complete(request.job.reference, request.owner, {
			state: 'succeeded',
			health: 'healthy',
			failure: null,
			artifact: {
				digest: sha256(code),
				revisionDigest: request.job.attempt.revisionDigest,
				recipeDigest: RECIPE_DIGEST,
				executionProvider: 'cloudflare-execution',
				format: 'bun-server-js-v1',
				bytes: code.byteLength,
			},
		}, 'completed')
	}
	const nativeProvider = async () =>
		(await createCloudflareExecutionProvider({
			database: executionDb,
			config,
			artifacts: cloudflareBuilderBlobStore(executionArtifacts),
			containers: {
				execute: async (request) => {
					executions.push(request)
					if (!unknown) await complete(request)
					if (loseResponse) throw new Error(executionKey)
				},
				terminate: async () => {
					if (cleanupUnknown) throw new Error(executionKey)
					return { terminated: true }
				},
			},
		})).runtime
	const access = () => ({ signal: new AbortController().signal, assertCurrent: async () => {} })
	async function authorized(key: string) {
		await assertExecutionKey(executionKey, key)
		return nativeProvider()
	}
	const rpc: CloudflareExecutionRpc = {
		prepare: async (key, input) => (await authorized(key)).prepare(input),
		dispatch: async (key, handle, input) => (await authorized(key)).dispatch(handle, input, access()),
		inspect: async (key, handle) => (await authorized(key)).inspect(handle, access().signal),
		readArtifact: async (key, handle) => (await authorized(key)).readArtifact(handle, access().signal),
		renew: async (key, handle) => (await authorized(key)).renew(handle, access()),
		stop: async (key, handle) => (await authorized(key)).stop(handle, access()),
		forward: async (key, handle, request) => (await authorized(key)).forward(handle, request, access().signal),
		inventory: async (key, scope) => (await authorized(key)).inventory(scope, access().signal),
	}
	const preset = testBinding('native-builder-fixture')
	preset.executionTarget = { provider: 'cloudflare-execution', version: 1, payload: { operatorPresetReference: presetReference } }
	const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
	const publicKey = await crypto.subtle.exportKey('jwk', pair.publicKey)
	const iam = new IamRpcStub({
		jwks: { keys: [{ kty: 'EC', crv: 'P-256', x: publicKey.x, y: publicKey.y, kid: 'native-fixture', alg: 'ES256', use: 'sig' }] },
	})
	const assetRequests: Request[] = []
	const env: CloudflareBuilderBindings = {
		BUILDER_DB: builderDb,
		BUILDER_ARTIFACTS: artifacts,
		BUILDER_QUEUE: queue,
		IAM: iam,
		EXECUTION: rpc,
		ASSETS: {
			fetch: async (request) => {
				const parsed = new Request(request)
				assetRequests.push(parsed)
				return new Response(new URL(parsed.url).pathname === '/style.css' ? 'body{color:black}' : 'document.documentElement.dataset.ready="true"')
			},
		},
		FABRIKA_EXECUTION_KEY: executionKey,
		FABRIKA_BUILDER_BINDINGS: JSON.stringify([preset]),
		FABRIKA_BUILDER_INSTALLATION_ID: installationId,
		FABRIKA_BUILDER_OPERATOR_PRESET_REFERENCE: presetReference,
		FABRIKA_BUILDER_ORIGIN: 'https://builder.example.test',
		FABRIKA_BUILDER_PREVIEW_ORIGIN: 'https://preview.example.test',
		FABRIKA_BUILDER_STAGING_ORIGIN: 'https://staging.example.test',
		FABRIKA_IAM_ISSUER: 'https://iam.example.test',
	}
	const pending: Promise<unknown>[] = []
	const context: Pick<ExecutionContext, 'waitUntil'> = {
		waitUntil: (promise) => {
			pending.push(promise)
		},
	}
	async function drain() {
		while (pending.length) await Promise.all(pending.splice(0))
	}
	async function token(
		kind: 'oauth' | 'session' | 'runtime' = 'oauth',
		overrides: { resource?: string; issuer?: string; expiresAt?: number; permissions?: PermissionEntry[] } = {},
	) {
		const now = Math.floor(Date.now() / 1000)
		const base = {
			iss: overrides.issuer ?? env.FABRIKA_IAM_ISSUER,
			app: kind === 'runtime' ? RUNTIME_APP_ID : BUILDER_APP_ID,
			subject: 'native-actor',
			type: 'user',
			label: 'Native fixture',
			permissions: overrides.permissions
				?? [{ action: 'project.*', scope: null, source: 'grant' }, { action: 'runtime.read', scope: null, source: 'grant' }],
			issuedAt: overrides.expiresAt === undefined ? now - 60 : Math.max(0, overrides.expiresAt - 1),
			expiresAt: overrides.expiresAt ?? now + 3_600,
		} satisfies Parameters<typeof buildAccessClaims>[0]
		const claims = kind === 'oauth'
			? buildResourceAccessClaims({
				...base,
				resource: overrides.resource ?? `${env.FABRIKA_BUILDER_ORIGIN}/mcp`,
				authentication: {
					kind: 'oauth',
					clientId: 'https://client.example.test/metadata.json',
					grantId: 'offline-grant',
					scopes: ['builder'],
					downstream: [],
				},
				clientId: 'https://client.example.test/metadata.json',
				scopes: ['builder'],
				tokenId: uuidv7(),
			})
			: buildAccessClaims({ ...base, authentication: { kind: 'session', sessionId: 'offline-session' } })
		const unsigned = `${
			Buffer.from(JSON.stringify({ alg: 'ES256', kid: 'native-fixture', ...(kind === 'oauth' ? { typ: RESOURCE_ACCESS_TOKEN_TYP } : {}) })).toString(
				'base64url',
			)
		}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`
		const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, new TextEncoder().encode(unsigned))
		return `${unsigned}.${Buffer.from(signature).toString('base64url')}`
	}
	async function fetch(path: string, init: RequestInit = {}, signed = '') {
		const headers = new Headers(init.headers)
		if (signed) headers.set(PROXY_TOKEN_HEADER, signed)
		const response = await worker.fetch(new Request(new URL(path, env.FABRIKA_BUILDER_ORIGIN), { ...init, headers }), env, context)
		await drain()
		return response
	}
	async function rpcRequest(method: string, params: object = {}, signed?: string, version = '2026-07-28') {
		return fetch('/mcp', {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				accept: 'application/json, text/event-stream',
				'MCP-Protocol-Version': version,
				'Mcp-Method': method,
				...(method === 'tools/call' && 'name' in params && typeof params.name === 'string' ? { 'Mcp-Name': params.name } : {}),
			},
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 1,
				method,
				params: {
					_meta: {
						'io.modelcontextprotocol/protocolVersion': version,
						'io.modelcontextprotocol/clientInfo': { name: 'native-offline-test', version: '1.0.0' },
						'io.modelcontextprotocol/clientCapabilities': {},
					},
					...params,
				},
			}),
		}, signed ?? await token())
	}
	const creation = {
		bindingId: preset.id,
		name: 'Native application',
		brief: 'Declare a bounded model.',
		plan: testPlan,
		definition: testDefinition(),
		idempotencyKey: 'native-create',
	}
	return {
		env,
		config,
		builderSqlite,
		executionSqlite,
		artifacts,
		executionArtifacts,
		queue,
		custody,
		executions,
		assetRequests,
		creation,
		fetch,
		rpcRequest,
		token,
		drain,
		context,
		unknown: () => {
			unknown = true
		},
		unknownCleanup: () => {
			cleanupUnknown = true
		},
		allowCleanup: () => {
			cleanupUnknown = false
		},
		loseResponse: () => {
			loseResponse = true
		},
		completeUnknown: async () => {
			for (const request of executions) await complete(request)
		},
		confirmOriginalCleanup: async () => {
			for (const request of executions) {
				const admission = await custody.active(request.job.reference)
				if (admission?.kind !== 'cleanup') throw new Error('Expected original cleanup admission')
				if (!await custody.terminate(request.job.reference, admission.owner_token)) throw new Error('Cleanup receipt rejected')
			}
		},
		expireBuilderLease: () => {
			builderSqlite.exec('UPDATE builder_operations SET lease_until = 0; UPDATE builder_deploy_locks SET expires_at = 0')
		},
		close: () => {
			builderSqlite.close()
			executionSqlite.close()
		},
	}
}
