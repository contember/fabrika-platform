import { mock } from 'bun:test'
import type { ContainerSdk } from '../../provider-execution-cloudflare/src/controller'
import { connectedDocker } from './connected-docker'

export { connectedDocker } from './connected-docker'

mock.module('cloudflare:workers', () => ({
	DurableObject: class<E> {
		constructor(readonly ctx: unknown, readonly env: E) {}
	},
	WorkerEntrypoint: class<E> {
		constructor(readonly ctx: unknown, readonly env: E) {}
	},
}))
mock.module('@cloudflare/containers', () => ({ Container: class {} }))

export class ConnectedNativeId {
	constructor(readonly name: string) {}
	toString() {
		return this.name
	}
	equals(other: { toString(): string }) {
		return this.name === other.toString()
	}
}

export class ConnectedNativeStorage {
	private values = new Map<string, string>()
	async get<T>(key: string): Promise<T | undefined> {
		const value = this.values.get(key)
		return value === undefined ? undefined : JSON.parse(value)
	}
	async put(key: string, value: unknown) {
		this.values.set(key, JSON.stringify(value))
	}
	async transaction<T>(work: (storage: ConnectedNativeStorage) => Promise<T>): Promise<T> {
		const before = new Map(this.values)
		try {
			return await work(this)
		} catch (error) {
			this.values = before
			throw error
		}
	}
}

export class ConnectedNativeContainer implements ContainerSdk {
	private started = false
	private destroyed = false
	constructor(private readonly image: string, private readonly name: string) {}
	async startAndWaitForPorts(options: Parameters<ContainerSdk['startAndWaitForPorts']>[0]) {
		if (options.startOptions.enableInternet !== false || Object.keys(options.startOptions.envVars).length !== 0) {
			throw new Error('Execution environment changed')
		}
		if (!this.started) {
			await connectedDocker([
				'run',
				'--detach',
				'--pull=never',
				'--network=none',
				'--memory=256m',
				'--cpus=1',
				'--pids-limit=64',
				'--cap-drop=ALL',
				'--cap-add=SETUID',
				'--cap-add=SETGID',
				'--cap-add=DAC_OVERRIDE',
				'--cap-add=KILL',
				'--name',
				this.name,
				this.image,
			])
			this.started = true
		}
		for (let attempt = 0; attempt < 100; attempt++) {
			options.cancellationOptions.abort.throwIfAborted()
			try {
				await connectedDocker(['exec', this.name, 'bun', '-e', "if ((await fetch('http://127.0.0.1:8080/')).status !== 404) process.exit(1)"])
				return
			} catch {
				if (attempt === 99) throw new Error('Offline broker did not become ready')
				await Bun.sleep(25)
			}
		}
	}
	async getState() {
		return { status: this.started && !this.destroyed ? 'healthy' : 'stopped' }
	}
	async containerFetch(request: Request, port: number) {
		if (!this.started || this.destroyed || port !== 8080) throw new Error('Offline container unavailable')
		const payload = JSON.stringify({
			path: new URL(request.url).pathname,
			method: request.method,
			body: request.method === 'GET' ? null : await request.text(),
		})
		const script = `const input = JSON.parse(await new Response(Bun.stdin.stream()).text());
const response = await fetch('http://127.0.0.1:8080' + input.path, {method: input.method, headers: {'content-type':'application/json'}, body: input.body});
console.log(JSON.stringify({status:response.status,body:Buffer.from(await response.arrayBuffer()).toString('base64')}))`
		const raw: unknown = JSON.parse(await connectedDocker(['exec', '-i', this.name, 'bun', '-e', script], payload))
		if (
			typeof raw !== 'object' || raw === null || !('status' in raw) || typeof raw.status !== 'number' || !('body' in raw) || typeof raw.body !== 'string'
		) {
			throw new Error('Invalid external broker response')
		}
		return new Response(Buffer.from(raw.body, 'base64'), { status: raw.status })
	}
	async destroy() {
		if (!this.started || this.destroyed) return
		await connectedDocker(['rm', '--force', this.name])
		this.destroyed = true
	}
}
