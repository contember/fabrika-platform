import { Container } from '@cloudflare/containers'
import type { BlobStore } from '@fabrika/platform'
import type { ExecutionAttempt, ExecutionHandle, ExecutionInput, ExecutionInventoryScope, ProviderEnvelope } from '@fabrika/provider-contract'
import { ExecutionContractError } from '@fabrika/provider-contract'
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers'
import { z } from 'zod'
import { WorkerArtifactController, workerBuildDispatchSchema } from './artifact-controller'
import { WorkerArtifactCustody } from './artifact-custody'
import { type WorkerBuildRequest, workerBuildRequestSchema } from './artifact-protocol'
import { type ContainerSdk, ExecutionController } from './controller'
import { createCloudflareExecutionProvider, sanitized } from './index'
import { assertExecutionKey, executeRequestSchema, terminateRequestSchema } from './protocol'
import { type CloudflareExecutionConfig, configSchema, parse } from './schemas'

export interface CloudflareExecutionEnv {
	EXECUTION_DB: D1Database
	EXECUTION_ARTIFACTS: R2Bucket
	EXECUTION_CONTAINERS: DurableObjectNamespace<ExecutionContainer>
	EXECUTION_CONFIG: CloudflareExecutionConfig
	FABRIKA_EXECUTION_KEY: string
}

type ExecutionState = ConstructorParameters<typeof Container<CloudflareExecutionEnv>>[0]
type NativeContainer = NonNullable<ExecutionState['container']>
type NativeOperation = 'running' | 'start' | 'monitor' | 'destroy' | 'signal' | 'port' | 'port-fetch' | 'unsupported'

function nativeFault(operation: NativeOperation): ExecutionContractError {
	console.error('Cloudflare execution native failure', operation)
	return new ExecutionContractError('transport')
}

function nativeCall<T>(operation: NativeOperation, call: () => T): T {
	try {
		return call()
	} catch {
		throw nativeFault(operation)
	}
}

async function nativeAwait<T>(operation: NativeOperation, call: () => Promise<T>): Promise<T> {
	try {
		return await call()
	} catch {
		throw nativeFault(operation)
	}
}

function safeNativeContainer(native: NativeContainer): NativeContainer {
	return new Proxy(native, {
		get(target, property) {
			switch (property) {
				case 'running':
					return nativeCall('running', () => target.running)
				case 'start':
					return (options: Parameters<NativeContainer['start']>[0]) => nativeCall('start', () => target.start(options))
				case 'monitor':
					return () => nativeAwait('monitor', () => target.monitor())
				case 'destroy':
					return () => nativeAwait('destroy', () => target.destroy())
				case 'signal':
					return (signo: number) => nativeCall('signal', () => target.signal(signo))
				case 'getTcpPort':
					return (port: number) => {
						const fetcher = nativeCall('port', () => target.getTcpPort(port))
						return new Proxy(fetcher, {
							get(target, property) {
								if (property !== 'fetch') throw nativeFault('unsupported')
								return (...args: Parameters<Fetcher['fetch']>) => nativeAwait('port-fetch', () => target.fetch(...args))
							},
						})
					}
				default:
					throw nativeFault('unsupported')
			}
		},
	})
}

function safeExecutionState(ctx: ExecutionState): ExecutionState {
	const native = ctx.container
	if (native === undefined) throw nativeFault('unsupported')
	const container = safeNativeContainer(native)
	// SDK 0.0.30 reads/logs native errors before callers can catch them.
	return new Proxy(ctx, {
		get(target, property) {
			if (property === 'container') return container
			if (property === 'blockConcurrencyWhile') return target.blockConcurrencyWhile.bind(target)
			if (property === 'abort') return target.abort.bind(target)
			return Reflect.get(target, property, target)
		},
	})
}

function r2Artifacts(bucket: R2Bucket): BlobStore {
	return {
		put: async (key, value) => {
			await bucket.put(key, value)
		},
		get: async (key) => bucket.get(key),
		delete: async (key) => {
			await bucket.delete(key)
		},
	}
}

class ExecutionRuntime extends Container<CloudflareExecutionEnv> {
	override defaultPort = 8080
	override sleepAfter = '10m'
	override envVars = {}
	override enableInternet = false
	readonly #expire: () => Promise<void>

	constructor(ctx: ExecutionState, env: CloudflareExecutionEnv, expire: () => Promise<void>) {
		super(ctx, env)
		this.#expire = expire
	}

	startBroker(options: Parameters<ContainerSdk['startAndWaitForPorts']>[0]): Promise<void> {
		return super.startAndWaitForPorts(options)
	}

	override async startAndWaitForPorts(): Promise<void> {
		throw new ExecutionContractError('denied')
	}

	override async onActivityExpired(): Promise<void> {
		try {
			await this.#expire()
		} catch {
			console.error('Cloudflare execution lifecycle failure', 'expiry')
		}
	}

	override onError(): never {
		console.error('Cloudflare execution lifecycle failure', 'monitor')
		throw new ExecutionContractError('transport')
	}
}

const alarmSchema = z.object({ isRetry: z.boolean(), retryCount: z.number().int().min(0), scheduledTime: z.number().optional() }).strict()

export class ExecutionContainer extends DurableObject<CloudflareExecutionEnv> {
	readonly #runtime: ExecutionRuntime
	readonly #native: NativeContainer
	#tail: Promise<void> = Promise.resolve()

	constructor(ctx: ExecutionState, env: CloudflareExecutionEnv) {
		super(ctx, env)
		const safeState = safeExecutionState(ctx)
		const native = safeState.container
		if (native === undefined) throw nativeFault('unsupported')
		this.#native = native
		this.#runtime = new ExecutionRuntime(safeState, env, () => this.#serialized(() => this.#controller().expire()))
	}

	#serialized<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.#tail.then(operation)
		this.#tail = result.then(() => {}, () => {})
		return result
	}

	#controller() {
		return new ExecutionController(this.env.EXECUTION_DB, this.env.EXECUTION_CONFIG, r2Artifacts(this.env.EXECUTION_ARTIFACTS), this.ctx.storage, {
			startAndWaitForPorts: (options) => this.#runtime.startBroker(options),
			getState: () => this.#runtime.getState(),
			containerFetch: (request, port) => {
				if (port !== 8080) throw new ExecutionContractError('denied')
				return this.#native.getTcpPort(8080).fetch(request)
			},
			destroy: () => this.#runtime.destroy(),
		})
	}

	async execute(key: string, request: unknown): Promise<void> {
		return sanitized(async () => {
			await assertExecutionKey(this.env.FABRIKA_EXECUTION_KEY, key)
			const parsed = parse(executeRequestSchema, request)
			return this.#serialized(() => this.#controller().execute(parsed))
		})
	}

	async terminate(key: string, request: unknown): Promise<{ terminated: true }> {
		return sanitized(async () => {
			await assertExecutionKey(this.env.FABRIKA_EXECUTION_KEY, key)
			const parsed = parse(terminateRequestSchema, request)
			return this.#serialized(() => this.#controller().terminate(parsed))
		})
	}

	async buildWorkers(key: string, request: unknown): Promise<void> {
		return sanitized(async () => {
			await assertExecutionKey(this.env.FABRIKA_EXECUTION_KEY, key)
			const parsed = parse(workerBuildDispatchSchema, request)
			return this.#serialized(() =>
				new WorkerArtifactController(this.env.EXECUTION_DB, this.env.EXECUTION_CONFIG, r2Artifacts(this.env.EXECUTION_ARTIFACTS), this.ctx.storage, {
					startAndWaitForPorts: options => this.#runtime.startBroker(options),
					getState: () => this.#runtime.getState(),
					containerFetch: (request, port) => {
						if (port !== 8080) throw new ExecutionContractError('denied')
						return this.#native.getTcpPort(8080).fetch(request)
					},
					destroy: () => this.#runtime.destroy(),
				}).execute(parsed)
			)
		})
	}

	override async fetch(): Promise<Response> {
		return new Response(null, { status: 404 })
	}

	// Native alarm is reserved by Cloudflare and cannot be invoked over Worker/DO RPC.
	override async alarm(info?: AlarmInvocationInfo): Promise<void> {
		const parsed = parse(alarmSchema, info ?? { isRetry: false, retryCount: 0 })
		await this.#runtime.alarm(parsed)
	}
}

export class CloudflareExecutionWorker extends WorkerEntrypoint<CloudflareExecutionEnv> {
	override async fetch(): Promise<Response> {
		return new Response(null, { status: 404 })
	}

	async #provider(key: string) {
		await assertExecutionKey(this.env.FABRIKA_EXECUTION_KEY, key)
		const config = parse(configSchema, this.env.EXECUTION_CONFIG)
		const container = (reference: string) =>
			this.env.EXECUTION_CONTAINERS.get(
				this.env.EXECUTION_CONTAINERS.idFromName(`execution:${config.installationId}:${reference}`),
			)
		return (await createCloudflareExecutionProvider({
			database: this.env.EXECUTION_DB,
			config: this.env.EXECUTION_CONFIG,
			artifacts: r2Artifacts(this.env.EXECUTION_ARTIFACTS),
			containers: {
				execute: (request) => container(request.job.reference).execute(key, request),
				terminate: (request) => container(request.reference).terminate(key, request),
			},
		})).runtime
	}

	async prepare(key: string, input: { attempt: ExecutionAttempt; target: ProviderEnvelope }): Promise<ExecutionHandle> {
		return sanitized(async () => (await this.#provider(key)).prepare(input))
	}

	async prepareWorkerBuild(key: string, raw: WorkerBuildRequest) {
		return sanitized(async () => {
			await assertExecutionKey(this.env.FABRIKA_EXECUTION_KEY, key)
			const config = parse(configSchema, this.env.EXECUTION_CONFIG)
			const request = parse(workerBuildRequestSchema, raw)
			const custody = new WorkerArtifactCustody(this.env.EXECUTION_DB, config)
			const { row, admitted } = await custody.reserve(request)
			if (admitted && row.owner_token !== null) {
				try {
					await this.env.EXECUTION_CONTAINERS.get(this.env.EXECUTION_CONTAINERS.idFromName(`worker-build:${config.installationId}:${row.reference}`))
						.buildWorkers(key, { owner: row.owner_token, request })
				} catch {
					// The nonexpiring admission survives a lost response; only custody observation can resolve it.
				}
			}
			return custody.inspect(request.reference)
		})
	}

	async inspectWorkerBuild(key: string, reference: string) {
		return sanitized(async () => {
			await assertExecutionKey(this.env.FABRIKA_EXECUTION_KEY, key)
			return new WorkerArtifactCustody(this.env.EXECUTION_DB, parse(configSchema, this.env.EXECUTION_CONFIG)).inspect(reference)
		})
	}

	async readCheckedSource(key: string, reference: string) {
		return sanitized(async () => {
			await assertExecutionKey(this.env.FABRIKA_EXECUTION_KEY, key)
			return new WorkerArtifactCustody(this.env.EXECUTION_DB, parse(configSchema, this.env.EXECUTION_CONFIG)).checkedSource(reference)
		})
	}

	async dispatch(key: string, handle: ExecutionHandle, input: ExecutionInput): Promise<void> {
		return sanitized(async () =>
			(await this.#provider(key)).dispatch(handle, input, { signal: new AbortController().signal, assertCurrent: async () => {} })
		)
	}

	async inspect(key: string, handle: ExecutionHandle) {
		return sanitized(async () => (await this.#provider(key)).inspect(handle, new AbortController().signal))
	}

	async readArtifact(key: string, handle: ExecutionHandle) {
		return sanitized(async () => (await this.#provider(key)).readArtifact(handle, new AbortController().signal))
	}

	async renew(key: string, handle: ExecutionHandle) {
		return sanitized(async () => (await this.#provider(key)).renew(handle, { signal: new AbortController().signal, assertCurrent: async () => {} }))
	}

	async stop(key: string, handle: ExecutionHandle) {
		return sanitized(async () => (await this.#provider(key)).stop(handle, { signal: new AbortController().signal, assertCurrent: async () => {} }))
	}

	async forward(key: string, handle: ExecutionHandle, request: Request) {
		return sanitized(async () => (await this.#provider(key)).forward(handle, request, new AbortController().signal))
	}

	async inventory(key: string, scope: ExecutionInventoryScope) {
		return sanitized(async () => (await this.#provider(key)).inventory(scope, new AbortController().signal))
	}
}

export default CloudflareExecutionWorker
