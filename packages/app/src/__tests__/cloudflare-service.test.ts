// The private service's Cloudflare classes (ADR-0097), over doubles of the container and the namespace: the hop secret
// first, the container started only with the options the class fixes, the forwarded request without any hop header,
// the egress gate by scheme, host and port, and the object's binding within the approved cap.

import { compileContract, defineApp, defineVocabulary } from '@fabrika/app/contract'
import {
	canonicalArtifactDigest,
	encodeArtifact,
	FABRIKA_CONTRACT_DIGEST,
	FABRIKA_PROXY_SECRET,
	PROXY_SECRET_HEADER,
	PROXY_TOKEN_HEADER,
	type ServiceOrigin,
} from '@fabrika/auth-core'
import { afterAll, describe, expect, jest, test } from 'bun:test'
import { z } from 'zod/v4'
import {
	bindingServices,
	gateEgress,
	SERVICE_HOLD_MS,
	SERVICE_IDLE_MS,
	SERVICE_MAX_UNSIZED_ANSWER_BYTES,
	serviceClasses,
	serviceConfig,
	type ServiceContainer,
	sizedAnswer,
} from '../cloudflare/service'

const SECRET = 's'.repeat(40)
const vocabulary = defineVocabulary({ app: 'solver', dimensions: {}, actions: { 'plans.solve': 'Solve' }, roles: {} })
const app = defineApp(vocabulary)
const plans = app.group({ callers: ['human'] }, (r) => ({
	solve: r.mutation({ output: z.strictObject({}), access: { action: 'plans.solve', app: true }, services: ['solver'] }).handle(() => ({})),
}))
const contract = app.contract((c) => ({
	api: c.rpc('/api', { plans }),
	services: {
		solver: {
			image: `docker.io/library/python@sha256:${'a'.repeat(64)}`,
			port: 8080,
			maxInstances: 3,
			egress: ['https://api.example.com', 'http://data.example.com', 'https://files.example.com:8443'],
		},
	},
}))
const artifact = compileContract(contract, {})
const encoded = JSON.stringify(encodeArtifact(artifact))
const env = { [FABRIKA_PROXY_SECRET]: SECRET, [FABRIKA_CONTRACT_DIGEST]: canonicalArtifactDigest(artifact) }

class FakeContainer implements ServiceContainer {
	running = false
	readonly started: { readonly enableInternet: boolean }[] = []
	readonly intercepts: string[] = []
	readonly received: Request[] = []
	failures = 0
	/** Starts the pool refuses, as Cloudflare does while a stopped instance of a pool of one is still released. */
	refusals = 0
	#refused = false
	#stop: (() => void) | null = null

	start(options: { readonly enableInternet: boolean }): void {
		this.started.push(options)
		this.running = true
		this.#refused = this.refusals > 0
		if (this.#refused) this.refusals -= 1
	}
	monitor(): Promise<void> {
		if (this.#refused) {
			return Promise.resolve().then(() => {
				this.running = false
				throw new Error('There is no container instance that can be provided to this Durable Object, try again later')
			})
		}
		return new Promise((resolve) => {
			this.#stop = () => {
				this.running = false
				resolve()
			}
		})
	}
	/** The instance exits, as on an idle timeout or a platform stop. */
	stop(): void {
		this.#stop?.()
	}
	getTcpPort(port: number) {
		return {
			fetch: (request: Request): Promise<Response> => {
				if (this.failures > 0) {
					this.failures -= 1
					return Promise.reject(new Error('connection refused'))
				}
				this.received.push(request)
				return Promise.resolve(new Response(`port ${port}`))
			},
		}
	}
	interceptOutboundHttp(host: string): Promise<void> {
		this.intercepts.push(`http ${host}`)
		return Promise.resolve()
	}
	interceptOutboundHttps(host: string): Promise<void> {
		this.intercepts.push(`https ${host}`)
		return Promise.resolve()
	}
	setInactivityTimeout(): Promise<void> {
		return this.#refused ? Promise.reject(new Error('There is no container instance that can be provided to this Durable Object')) : Promise.resolve()
	}
}

describe('FabrikaService', () => {
	const { FabrikaService } = serviceClasses(encoded)

	test('refuses a call without the hop secret before anything starts', async () => {
		const container = new FakeContainer()
		const service = new FabrikaService({ container, exports: { FabrikaServiceEgress: {} } }, env)
		expect((await service.fetch(new Request('http://solver/solve'))).status).toBe(404)
		expect((await service.fetch(new Request('http://solver/solve', { headers: { [PROXY_SECRET_HEADER]: 'wrong' } }))).status).toBe(404)
		expect(container.started).toEqual([])
	})

	test('starts without internet, intercepts each declared origin by its scheme, and forwards no hop header', async () => {
		const container = new FakeContainer()
		container.failures = 2
		const service = new FabrikaService({ container, exports: { FabrikaServiceEgress: {} } }, env)
		const answer = await service.fetch(
			new Request('http://solver/solve?x=1', {
				method: 'POST',
				body: 'payload',
				headers: { [PROXY_SECRET_HEADER]: SECRET, [PROXY_TOKEN_HEADER]: 'token', 'Content-Type': 'text/plain' },
			}),
		)
		expect(await answer.text()).toBe('port 8080')
		expect(container.started).toEqual([{ enableInternet: false }])
		expect(container.intercepts.sort()).toEqual(['http data.example.com', 'https api.example.com', 'https files.example.com:8443'])
		const [forwarded] = container.received
		expect(forwarded?.url).toBe('http://service/solve?x=1')
		expect(forwarded?.headers.get(PROXY_SECRET_HEADER)).toBeNull()
		expect(forwarded?.headers.get(PROXY_TOKEN_HEADER)).toBeNull()
		expect(forwarded?.headers.get('Content-Type')).toBe('text/plain')
		expect(await forwarded?.text()).toBe('payload')
	})

	test('concurrent calls to a stopped instance start it once', async () => {
		const container = new FakeContainer()
		const service = new FabrikaService({ container, exports: { FabrikaServiceEgress: {} } }, env)
		const call = () => service.fetch(new Request('http://solver/solve', { headers: { [PROXY_SECRET_HEADER]: SECRET } }))
		const answers = await Promise.all([call(), call(), call()])
		expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200])
		expect(container.started).toEqual([{ enableInternet: false }])
		expect(container.intercepts).toHaveLength(3)
	})

	test('a start the pool refuses is retried within the deadline', async () => {
		const container = new FakeContainer()
		container.refusals = 2
		const service = new FabrikaService({ container, exports: { FabrikaServiceEgress: {} } }, env)
		const answer = await service.fetch(new Request('http://solver/solve', { headers: { [PROXY_SECRET_HEADER]: SECRET } }))
		expect(await answer.text()).toBe('port 8080')
		expect(container.started).toHaveLength(3)
	})

	test('an instance that stopped is started again by the next call', async () => {
		const container = new FakeContainer()
		const service = new FabrikaService({ container, exports: { FabrikaServiceEgress: {} } }, env)
		const call = () => service.fetch(new Request('http://solver/solve', { headers: { [PROXY_SECRET_HEADER]: SECRET } }))
		expect((await call()).status).toBe(200)
		container.stop()
		expect((await call()).status).toBe(200)
		expect(container.started).toHaveLength(2)
	})

	test('an instance that ran before the object existed and then stopped is started again', async () => {
		const container = new FakeContainer()
		container.running = true
		const service = new FabrikaService({ container, exports: { FabrikaServiceEgress: {} } }, env)
		const call = () => service.fetch(new Request('http://solver/solve', { headers: { [PROXY_SECRET_HEADER]: SECRET } }))
		expect((await call()).status).toBe(200)
		expect(container.started).toEqual([])
		container.stop()
		expect((await call()).status).toBe(200)
		expect(container.started).toHaveLength(1)
	})

	test('starts nothing on a runtime without the outbound intercepts, whose container would reach the network', async () => {
		const started: unknown[] = []
		const bare = {
			running: false,
			start: (options: { readonly enableInternet: boolean }) => {
				started.push(options)
			},
			getTcpPort: () => ({ fetch: () => Promise.resolve(new Response('reached')) }),
		}
		const service = new FabrikaService({ container: bare, exports: { FabrikaServiceEgress: {} } }, env)
		await expect(service.fetch(new Request('http://solver/solve', { headers: { [PROXY_SECRET_HEADER]: SECRET } }))).rejects.toThrow(
			'the runtime cannot start the service without network',
		)
		expect(started).toEqual([])
	})

	test('serves nothing when the bundled contract is not the deployed one', async () => {
		expect(serviceConfig(encoded, { ...env, [FABRIKA_CONTRACT_DIGEST]: 'other' })).toBeNull()
		const container = new FakeContainer()
		const { FabrikaService: Fresh } = serviceClasses(encoded)
		const service = new Fresh({ container }, { ...env, [FABRIKA_CONTRACT_DIGEST]: 'other' })
		expect((await service.fetch(new Request('http://solver/', { headers: { [PROXY_SECRET_HEADER]: SECRET } }))).status).toBe(404)
		expect(container.started).toEqual([])
	})
})

describe('the hold', () => {
	const { FabrikaService } = serviceClasses(encoded)
	class FakeStorage {
		readonly alarms: number[] = []
		readonly values = new Map<string, number>()
		setAlarm(scheduledTime: number): Promise<void> {
			this.alarms.push(scheduledTime)
			return Promise.resolve()
		}
		get(key: string): Promise<unknown> {
			return Promise.resolve(this.values.get(key))
		}
		put(key: string, value: number): Promise<void> {
			this.values.set(key, value)
			return Promise.resolve()
		}
	}
	const setUp = (container = new FakeContainer(), storage = new FakeStorage()) => {
		const service = new FabrikaService({ container, storage, exports: { FabrikaServiceEgress: {} } }, env)
		const call = () => service.fetch(new Request('http://solver/solve', { headers: { [PROXY_SECRET_HEADER]: SECRET } }))
		return { container, storage, service, call }
	}

	test('a call arms one alarm, and a call while the object is held arms none', async () => {
		const { storage, call } = setUp()
		await call()
		await call()
		expect(storage.alarms).toHaveLength(1)
	})

	test('the alarm holds the object until the idle time after the last call, then lets it go', async () => {
		jest.useFakeTimers()
		try {
			const { storage, service, call } = setUp()
			await call()
			const held = service.alarm()
			jest.advanceTimersByTime(SERVICE_HOLD_MS)
			await held
			expect(storage.alarms).toHaveLength(2)
			jest.setSystemTime(Date.now() + SERVICE_IDLE_MS)
			await service.alarm()
			expect(storage.alarms).toHaveLength(2)
			await call()
			expect(storage.alarms).toHaveLength(3)
		} finally {
			jest.useRealTimers()
		}
	})

	test('a call while the alarm waits keeps the object held for the idle time after it', async () => {
		jest.useFakeTimers()
		try {
			const { storage, service, call } = setUp()
			await call()
			const held = service.alarm()
			jest.advanceTimersByTime(SERVICE_HOLD_MS - 1000)
			jest.setSystemTime(Date.now() + SERVICE_IDLE_MS - SERVICE_HOLD_MS)
			await call()
			jest.advanceTimersByTime(1000)
			await held
			expect(storage.alarms).toHaveLength(2)
			jest.setSystemTime(Date.now() + SERVICE_HOLD_MS)
			const again = service.alarm()
			jest.advanceTimersByTime(SERVICE_HOLD_MS)
			await again
			expect(storage.alarms).toHaveLength(3)
		} finally {
			jest.useRealTimers()
		}
	})

	test('an object reconstructed while held keeps the hold of the call before it', async () => {
		jest.useFakeTimers()
		try {
			const first = setUp()
			await first.call()
			const reconstructed = setUp(first.container, first.storage)
			const held = reconstructed.service.alarm()
			await Promise.resolve()
			await Promise.resolve()
			jest.advanceTimersByTime(SERVICE_HOLD_MS)
			await held
			expect(first.storage.alarms).toHaveLength(2)
		} finally {
			jest.useRealTimers()
		}
	})

	test('an object that served no call, or whose instance stopped, is not held', async () => {
		const fresh = setUp()
		await fresh.service.alarm()
		expect(fresh.storage.alarms).toEqual([])
		const stopped = setUp()
		await stopped.call()
		stopped.container.stop()
		await stopped.service.alarm()
		expect(stopped.storage.alarms).toHaveLength(1)
	})
})

function streamOf(text: string): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(text))
			controller.close()
		},
	})
}

describe('the egress gate', () => {
	const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (request) => new Response(`reached ${new URL(request.url).pathname}`) })
	afterAll(() => server.stop(true))
	const origin: ServiceOrigin = { origin: `http://localhost:${server.port}`, protocol: 'http:', host: 'localhost', port: String(server.port) }

	test('forwards a declared origin and refuses another host, scheme or port', async () => {
		expect(await (await gateEgress([origin], new Request(`http://localhost:${server.port}/v1`))).text()).toBe('reached /v1')
		expect((await gateEgress([origin], new Request(`http://127.0.0.1:${server.port}/v1`))).status).toBe(403)
		expect((await gateEgress([origin], new Request(`https://localhost:${server.port}/v1`))).status).toBe(403)
		expect((await gateEgress([origin], new Request('http://localhost:1/v1'))).status).toBe(403)
	})

	test('hands a redirect back to the container instead of following it', async () => {
		const redirecting = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.redirect('http://127.0.0.1:1/elsewhere', 302) })
		try {
			const declared: ServiceOrigin = {
				origin: `http://localhost:${redirecting.port}`,
				protocol: 'http:',
				host: 'localhost',
				port: String(redirecting.port),
			}
			const answer = await gateEgress([declared], new Request(`http://localhost:${redirecting.port}/`))
			expect(answer.status).toBe(302)
			expect(answer.headers.get('location')).toBe('http://127.0.0.1:1/elsewhere')
		} finally {
			redirecting.stop(true)
		}
	})

	test('gives a chunked answer its length through the gate', async () => {
		const text = 'chunked answer '.repeat(100)
		const upstream = Bun.serve({
			port: 0,
			hostname: '127.0.0.1',
			fetch: () => new Response(streamOf(text), { status: 201, headers: { 'content-type': 'text/plain' } }),
		})
		try {
			const declared: ServiceOrigin = { origin: `http://localhost:${upstream.port}`, protocol: 'http:', host: 'localhost', port: String(upstream.port) }
			const answer = await gateEgress([declared], new Request(`http://localhost:${upstream.port}/`))
			expect(answer.status).toBe(201)
			expect(answer.headers.get('content-length')).toBe(String(text.length))
			expect(answer.headers.get('content-type')).toBe('text/plain')
			expect(await answer.text()).toBe(text)
		} finally {
			upstream.stop(true)
		}
	})

	// The answers below stand for what workerd hands a Worker: a `gzip` or `br` body read decoded, any other raw.
	test('an answer that declares its length goes back unread, encoded or not', async () => {
		const answer = new Response(streamOf('raw'), { headers: { 'content-length': '3', 'content-encoding': 'gzip' } })
		expect(await sizedAnswer(answer)).toBe(answer)
	})

	test('a decoded answer without a length loses its encoding header, any other keeps it', async () => {
		const decoded = await sizedAnswer(new Response(streamOf('decoded text'), { headers: { 'content-encoding': 'gzip' } }))
		expect(decoded.headers.get('content-encoding')).toBeNull()
		expect(decoded.headers.get('content-length')).toBe('12')
		expect(await decoded.text()).toBe('decoded text')
		const raw = await sizedAnswer(new Response(streamOf('deflated'), { headers: { 'content-encoding': 'deflate' } }))
		expect(raw.headers.get('content-encoding')).toBe('deflate')
		expect(raw.headers.get('content-length')).toBe('8')
		expect(await raw.text()).toBe('deflated')
	})

	test('a decoded partial answer goes back unread: its range counts encoded bytes', async () => {
		const answer = new Response(streamOf('part'), { status: 206, headers: { 'content-encoding': 'gzip', 'content-range': 'bytes 0-3/10' } })
		expect(await sizedAnswer(answer)).toBe(answer)
	})

	test('refuses an answer without a length over the bound', async () => {
		const upstream = Bun.serve({
			port: 0,
			hostname: '127.0.0.1',
			fetch: () => {
				const chunk = new Uint8Array(1024 * 1024)
				let sent = 0
				const stream = new ReadableStream<Uint8Array>({
					pull(controller) {
						if (sent > SERVICE_MAX_UNSIZED_ANSWER_BYTES) {
							controller.close()
							return
						}
						sent += chunk.byteLength
						controller.enqueue(chunk)
					},
				})
				return new Response(stream)
			},
		})
		try {
			const declared: ServiceOrigin = { origin: `http://localhost:${upstream.port}`, protocol: 'http:', host: 'localhost', port: String(upstream.port) }
			expect((await gateEgress([declared], new Request(`http://localhost:${upstream.port}/`))).status).toBe(502)
		} finally {
			upstream.stop(true)
		}
	})

	test('the class reads its origins from the bundled contract', async () => {
		const { FabrikaServiceEgress } = serviceClasses(encoded)
		expect((await FabrikaServiceEgress.fetch(new Request('https://evil.example.com/'), env)).status).toBe(403)
	})
})

describe("the object's binding", () => {
	test('calls one of the approved instances with the hop secret and no other hop header', async () => {
		const calls: { name: string; request: Request }[] = []
		const namespace = {
			idFromName: (name: string) => name,
			get: (name: string) => ({
				fetch: (request: Request) => {
					calls.push({ name, request })
					return Promise.resolve(new Response('ok'))
				},
			}),
		}
		const binding = bindingServices({ FABRIKA_SERVICE: namespace, [FABRIKA_PROXY_SECRET]: SECRET })
		if (binding === undefined) throw new Error('no binding')
		for (let i = 0; i < 20; i++) {
			await binding(
				'solver',
				3,
				new Request('http://solver/x', { headers: { [PROXY_SECRET_HEADER]: 'forged', [PROXY_TOKEN_HEADER]: 't' } }),
				new AbortController().signal,
			)
		}
		expect(new Set(calls.map((call) => call.name)).size).toBeLessThanOrEqual(3)
		expect(calls.every((call) => /^solver-[0-2]$/.test(call.name))).toBe(true)
		expect(calls.every((call) => call.request.headers.get(PROXY_SECRET_HEADER) === SECRET && call.request.headers.get(PROXY_TOKEN_HEADER) === null))
			.toBe(true)
		// The hop carries the secret: a redirect the service answers must never be followed with it.
		expect(calls.every((call) => call.request.redirect === 'manual')).toBe(true)
	})

	test('is absent without the namespace or the secret', () => {
		expect(bindingServices({ [FABRIKA_PROXY_SECRET]: SECRET })).toBeUndefined()
		expect(bindingServices({ FABRIKA_SERVICE: { idFromName: () => '', get: () => ({}) } })).toBeUndefined()
	})
})
