import type { BlobStore, SqlDatabase, SqlQueryResult, SqlStatement } from '@fabrika/platform'
import type { ExecutionAccess, ExecutionAttempt } from '@fabrika/provider-contract'
import { Database, type SQLQueryBindings } from 'bun:sqlite'
import { type ContainerSdk, type ControllerStorage, ExecutionController } from '../src/controller'
import { createCloudflareExecutionProvider } from '../src/index'
import type { BrokerJob, ExecuteRequest, PrivateContainerPort, TerminateRequest } from '../src/protocol'
import { jobSchema } from '../src/protocol'
import { type CloudflareExecutionConfig, hash, parse } from '../src/schemas'

function binding(value: unknown): SQLQueryBindings {
	if (value === null || typeof value === 'string' || typeof value === 'number') return value
	throw new Error('Unsupported binding')
}
class Statement implements SqlStatement {
	constructor(private readonly sqlite: Database, private readonly sql: string, private readonly values: SQLQueryBindings[] = []) {}
	bind(...values: unknown[]): SqlStatement {
		return new Statement(this.sqlite, this.sql, values.map(binding))
	}
	async first<T>(): Promise<T | null> {
		return this.sqlite.query<T, SQLQueryBindings[]>(this.sql).get(...this.values)
	}
	async all<T>(): Promise<SqlQueryResult<T>> {
		return { results: this.sqlite.query<T, SQLQueryBindings[]>(this.sql).all(...this.values) }
	}
	async run() {
		return { meta: { changes: this.sqlite.query(this.sql).run(...this.values).changes } }
	}
}
export class SqliteDatabase implements SqlDatabase {
	private tail: Promise<unknown> = Promise.resolve()
	constructor(readonly sqlite: Database) {}
	prepare(sql: string): SqlStatement {
		return new Statement(this.sqlite, sql)
	}
	batch<T>(statements: SqlStatement[]): Promise<SqlQueryResult<T>[]> {
		const result = this.tail.then(async () => {
			this.sqlite.exec('BEGIN IMMEDIATE')
			try {
				const results: SqlQueryResult<T>[] = []
				for (const statement of statements) results.push(await statement.all<T>())
				this.sqlite.exec('COMMIT')
				return results
			} catch (error) {
				this.sqlite.exec('ROLLBACK')
				throw error
			}
		})
		this.tail = result.catch(() => {})
		return result
	}
}

export class Gate {
	readonly promise: Promise<void>
	release: () => void = () => {}
	constructor() {
		this.promise = new Promise((resolve) => {
			this.release = resolve
		})
	}
}

export const recipe: CloudflareExecutionConfig['recipe'] = {
	image: 'oven/bun@sha256:5acc90a93e91ff07bf72aa90a7c9f0fa189765aec90b47bdbf2152d2196383c0',
	command: 'bun test src/app.test.ts && bun build src/server.ts --target=bun --outfile=/out/server.js',
	network: 'none',
	uidContract: 'non-root',
	memory: '256m',
	cpus: '1',
	pids: 64,
	format: 1,
}
export const attempt = (): ExecutionAttempt => ({
	installationId: '11111111-1111-4111-8111-111111111111',
	operationId: crypto.randomUUID(),
	attemptId: crypto.randomUUID(),
	projectId: crypto.randomUUID(),
	revisionId: crypto.randomUUID(),
	revisionDigest: 'a'.repeat(64),
	holder: 'worker',
	fence: 1,
})
export const access = (): ExecutionAccess => ({ signal: new AbortController().signal, assertCurrent: async () => {} })
export async function checkInput() {
	return {
		kind: 'check',
		recipe,
		recipeDigest: await hash(JSON.stringify(recipe)),
		timeoutMs: 30_000,
		files: [
			{ path: 'src/app.ts', content: 'export const answer = 42' },
			{ path: 'src/server.ts', content: 'console.log(42)' },
			{ path: 'src/app.test.ts', content: "import { test, expect } from 'bun:test'; test('works', () => expect(42).toBe(42))" },
			{ path: '.fabrika/intent/brief.md', content: '# Application' },
		],
	} satisfies Parameters<Awaited<ReturnType<typeof createCloudflareExecutionProvider>>['runtime']['dispatch']>[1]
}

class MemoryStorage implements ControllerStorage {
	private readonly values = new Map<string, unknown>()
	async get<T>(key: string): Promise<T | undefined> {
		// Test storage crosses the same serialization boundary as native DO storage.
		const value = this.values.get(key)
		if (value === undefined) return undefined
		return JSON.parse(JSON.stringify(value))
	}
	async put(key: string, value: unknown): Promise<void> {
		this.values.set(key, structuredClone(value))
	}
}

export class MemoryArtifacts implements BlobStore {
	readonly values = new Map<string, Uint8Array>()
	async put(key: string, value: string | ArrayBuffer | ReadableStream): Promise<void> {
		const bytes = await new Response(value).arrayBuffer()
		this.values.set(key, new Uint8Array(bytes))
	}
	async get(key: string) {
		const value = this.values.get(key)
		if (!value) return null
		const response = new Response(new Uint8Array(value))
		if (!response.body) throw new Error('Missing body')
		return { body: response.body, text: () => response.text() }
	}
	async delete(key: string): Promise<void> {
		this.values.delete(key)
	}
}

export class FakeSdk implements ContainerSdk {
	readonly starts: Parameters<ContainerSdk['startAndWaitForPorts']>[0][] = []
	readonly requests: { readonly url: string; readonly method: string }[] = []
	readonly started = new Gate()
	startRelease: Gate | null = null
	jobRelease: Gate | null = null
	readonly jobStarted = new Gate()
	destroys = 0
	state = 'healthy'
	exitCode = 0
	outcome: 'completed' | 'aborted' = 'completed'
	abortReason: 'timeout' | 'stdio-overflow' | null = null
	closed = true
	lostResponse = false
	destroyError = false
	destroyRelease: Gate | null = null
	readonly destroyStarted = new Gate()
	baseImage: string = recipe.image
	requestDigestOverride: string | null = null
	artifact = new TextEncoder().encode('export const generated = 42')
	job: BrokerJob | null = null
	constructor(private readonly config: CloudflareExecutionConfig) {}
	async startAndWaitForPorts(options: Parameters<ContainerSdk['startAndWaitForPorts']>[0]): Promise<void> {
		this.starts.push(options)
		this.started.release()
		if (this.startRelease) await this.startRelease.promise
	}
	async getState() {
		return { status: this.state }
	}
	async containerFetch(request: Request): Promise<Response> {
		this.requests.push({ url: request.url, method: request.method })
		if (new URL(request.url).pathname === '/artifact') return new Response(new Uint8Array(this.artifact))
		const body = await request.text()
		this.job = parse(jobSchema, JSON.parse(body))
		this.jobStarted.release()
		if (this.jobRelease) await this.jobRelease.promise
		if (this.lostResponse) throw new Error('upstream credential must not escape')
		return Response.json({
			reference: this.job.reference,
			operationId: this.job.attempt.operationId,
			attemptId: this.job.attempt.attemptId,
			inputDigest: this.job.inputDigest,
			requestDigest: this.requestDigestOverride ?? await hash(body),
			baseImage: this.baseImage,
			brokerSourceDigest: this.config.brokerSourceDigest,
			bunVersion: this.config.bunVersion,
			uid: 2023,
			workloadClosed: this.closed,
			exitCode: this.exitCode,
			outcome: this.outcome,
			abortReason: this.abortReason,
			artifact: this.exitCode === 0 && this.outcome === 'completed' ? { bytes: this.artifact.byteLength, digest: await hash(this.artifact) } : null,
		})
	}
	async destroy(): Promise<void> {
		this.destroys++
		this.destroyStarted.release()
		if (this.destroyRelease) await this.destroyRelease.promise
		if (this.destroyError) throw new Error('termination response lost')
	}
}

export async function fixture(
	database = new Database(':memory:'),
	buildPins?: Pick<CloudflareExecutionConfig, 'brokerImage' | 'brokerSourceDigest' | 'catalogDigest'>,
) {
	database.exec('PRAGMA foreign_keys = ON')
	database.exec(await Bun.file(new URL('../migrations/0001-custody.sql', import.meta.url)).text())
	database.exec(await Bun.file(new URL('../migrations/0002-worker-artifacts.sql', import.meta.url)).text())
	const db = new SqliteDatabase(database)
	const config: CloudflareExecutionConfig = {
		installationId: attempt().installationId,
		operatorPresetReference: '22222222-2222-4222-8222-222222222222',
		recipe,
		recipeDigest: await hash(JSON.stringify(recipe)),
		brokerImage: `example/check-broker@sha256:${'b'.repeat(64)}`,
		brokerSourceDigest: 'c'.repeat(64),
		catalogDigest: 'd'.repeat(64),
		bunVersion: '1.3.14',
		resources: { vcpu: 1, memoryMiB: 256, diskMB: 1_000, maxInstances: 10 },
		...buildPins,
	}
	const artifacts = new MemoryArtifacts()
	const sdk = new FakeSdk(config)
	const storage = new Map<string, MemoryStorage>()
	const controller = (reference: string) => {
		let stored = storage.get(reference)
		if (!stored) {
			stored = new MemoryStorage()
			storage.set(reference, stored)
		}
		return new ExecutionController(db, config, artifacts, stored, sdk)
	}
	let loseRpcResponse = false
	const calls: ExecuteRequest[] = []
	const terminations: TerminateRequest[] = []
	const containers: PrivateContainerPort = {
		execute: async (request) => {
			calls.push(request)
			await controller(request.job.reference).execute(request)
			if (loseRpcResponse) throw new Error('private service key')
		},
		terminate: async (request) => {
			terminations.push(request)
			return controller(request.reference).terminate(request)
		},
	}
	const create = () => createCloudflareExecutionProvider({ database: db, config, artifacts, containers })
	const first = await create()
	const second = await create()
	const currentAttempt = attempt()
	const handle = await first.runtime.prepare({
		attempt: currentAttempt,
		target: first.encodeTarget({ operatorPresetReference: config.operatorPresetReference }),
	})
	return {
		database,
		db,
		config,
		artifacts,
		sdk,
		first,
		second,
		currentAttempt,
		handle,
		create,
		calls,
		terminations,
		controller,
		loseRpcResponse: () => {
			loseRpcResponse = true
		},
	}
}
