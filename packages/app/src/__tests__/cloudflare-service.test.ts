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
import { afterAll, describe, expect, test } from 'bun:test'
import { z } from 'zod/v4'
import { bindingServices, gateEgress, serviceClasses, serviceConfig, type ServiceContainer } from '../cloudflare/service'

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

	start(options: { readonly enableInternet: boolean }): void {
		this.started.push(options)
		this.running = true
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
		return Promise.resolve()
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
		expect(service.fetch(new Request('http://solver/solve', { headers: { [PROXY_SECRET_HEADER]: SECRET } }))).rejects.toThrow(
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
