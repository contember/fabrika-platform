import { Database, type SQLQueryBindings } from 'bun:sqlite'
import { z } from 'zod'
import { parse } from '../src/schemas'
import { FakeSdk, Gate } from './harness'

const startSchema = z.object({
	enableInternet: z.boolean(),
	env: z.record(z.string(), z.string()).optional(),
	entrypoint: z.array(z.string()).optional(),
}).strict()

export class NativeContainerPort {
	#running = false
	before: (operation: string) => void = () => {}
	get running(): boolean {
		this.before('running')
		return this.#running
	}
	set running(value: boolean) {
		this.#running = value
	}
	readonly starts: z.infer<typeof startSchema>[] = []
	readonly signals: number[] = []
	destroys = 0
	readonly started = new Gate()
	healthRelease: Gate | null = null
	readonly exited = new Gate()
	constructor(private readonly broker?: FakeSdk) {}
	start(options: unknown): void {
		this.before('start')
		this.starts.push(parse(startSchema, options))
		this.running = true
		this.started.release()
	}
	monitor(): Promise<void> {
		this.before('monitor')
		return this.exited.promise
	}
	signal(value: number): void {
		this.before('signal')
		this.signals.push(value)
	}
	async destroy(): Promise<void> {
		this.before('destroy')
		this.destroys++
		if (this.broker) await this.broker.destroy()
		this.running = false
		this.exited.release()
	}
	getTcpPort(port: number) {
		this.before('port')
		if (port !== 8080) throw new Error('Unexpected native port')
		return {
			fetch: async (value: string | Request, init?: RequestInit) => {
				const request = typeof value === 'string' ? new Request(value, init) : value
				this.before(new URL(request.url).hostname === 'broker' ? new URL(request.url).pathname : new URL(request.url).hostname)
				if (['containerstarthealthcheck', 'ping'].includes(new URL(request.url).hostname)) {
					if (this.healthRelease) await this.healthRelease.promise
					return new Response(null)
				}
				if (!this.broker) throw new Error('Unexpected broker traffic')
				return this.broker.containerFetch(request)
			},
		}
	}
}

export class NativeStoragePort {
	readonly sqlite = new Database(':memory:')
	readonly values = new Map<string, unknown>()
	readonly alarms: number[] = []
	readonly completing = new Gate()
	completionRelease: Gate | null = null
	readonly sql = {
		exec: (query: string, ...values: SQLQueryBindings[]) => this.sqlite.query<Record<string, unknown>, SQLQueryBindings[]>(query).all(...values),
	}
	async get<T>(key: string): Promise<T | undefined> {
		const value = this.values.get(key)
		return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
	}
	async put(key: string, value: unknown): Promise<void> {
		if (key === 'execution-owner' && z.object({ phase: z.literal('completed') }).safeParse(value).success) {
			this.completing.release()
			if (this.completionRelease) await this.completionRelease.promise
		}
		this.values.set(key, structuredClone(value))
	}
	async setAlarm(time: number): Promise<void> {
		this.alarms.push(time)
	}
	async deleteAlarm(): Promise<void> {}
	async sync(): Promise<void> {}
}

export class NativeContextPort {
	readonly storage = new NativeStoragePort()
	readonly callbacks: Promise<unknown>[] = []
	constructor(readonly container: NativeContainerPort) {}
	blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
		const result = callback()
		this.callbacks.push(result)
		return result
	}
	async ready(): Promise<void> {
		await Promise.all(this.callbacks)
	}
}
