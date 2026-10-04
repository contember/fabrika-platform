import { describe, expect, test } from 'bun:test'
import { createDataHttp } from '../data-http.js'
import { createTrustedFrontdoor } from '../frontdoor.js'
import { createGeneratedDataHttpTransport, createGeneratedRuntimeEnvironment, createGeneratedRuntimeHttp } from '../generated-runtime-http.js'
import {
	createGeneratedDataClient,
	createGeneratedDataEntrypoint,
	createGeneratedRuntimeHandler,
	createGeneratedRuntimeService,
	type GeneratedRuntimeInput,
	INVOCATION_HEADER,
} from '../generated-runtime.js'
import { createCapability } from '../invocation-schema.js'
import { DataKernelError } from '../sql-seam.js'
import { frontdoorFixture, sourceRequest } from './frontdoor.test.js'
import { equipmentCreate, id, query } from './sql-harness.js'

function invocationInput(): GeneratedRuntimeInput {
	return {
		request: sourceRequest('/write?token=raw-secret'),
		action: { id: id(40), input: { text: 'žluťoučký' } },
		invocation: { id: id(200), capability: createCapability(), expiresAt: Math.floor(Date.now() / 1000) + 30 },
		signal: new AbortController().signal,
	}
}

describe('generated execution and data transport', () => {
	test('native service binding sends only a private invocation frame and reconstructs a stripped model request', async () => {
		let captured: Request | undefined
		let invoked = false
		const handler = createGeneratedRuntimeHandler({
			async invoke(input) {
				invoked = true
				expect(input.request.url).toBe('https://generated.invalid/write')
				expect(Array.from(input.request.headers.keys())).toEqual(['content-type'])
				expect(input.action.input).toEqual({ text: 'žluťoučký' })
				expect(await input.request.json()).toEqual(input.action.input)
				return new Response('ok')
			},
		})
		const runtime = createGeneratedRuntimeService({
			async fetch(request) {
				captured = request.clone()
				return handler.fetch(request)
			},
		})
		expect(await (await runtime.invoke(invocationInput())).text()).toBe('ok')
		expect(invoked).toBe(true)
		if (!captured) throw new Error('Missing request')
		expect(Array.from(captured.headers.keys())).toEqual(['content-type', INVOCATION_HEADER.toLowerCase()])
		expect(await captured.text()).not.toContain('raw-secret')
	})

	test('real Bun HTTP roundtrip executes scoped data commands and normalizes GET query input', async () => {
		const fixture = await frontdoorFixture()
		const dataHttp = createDataHttp(createGeneratedDataEntrypoint(fixture.service))
		const dataServer = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => dataHttp.fetch(request) })
		const handler = createGeneratedRuntimeHandler({
			async invoke(input) {
				expect(input.request.url).toBe('https://generated.invalid/read')
				expect(input.request.method).toBe('GET')
				expect(Array.from(input.request.headers)).toEqual([])
				const client = createGeneratedDataClient({
					invocationId: input.invocation.id,
					capability: input.invocation.capability,
					transport: createGeneratedDataHttpTransport({ endpoint: `${dataServer.url}data`, signal: input.signal }),
				})
				const result = await client.query(query())
				const command = equipmentCreate()
				if (command.type !== 'mutate') throw new Error('Missing mutation')
				await expect(client.mutate(command)).rejects.toEqual(new DataKernelError('forbidden'))
				return Response.json(result)
			},
		})
		const runtimeServer = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => handler.fetch(request) })
		try {
			fixture.options.runtime = createGeneratedRuntimeHttp({ origin: runtimeServer.url.origin })
			const response = await createTrustedFrontdoor(fixture.options).fetch(sourceRequest('/read?jwt=private&input=%7B%7D', '{}', 'GET'))
			expect(response.status).toBe(200)
			expect(await response.json()).toEqual({ type: 'query', page: { rows: [], count: 0, next: null } })
		} finally {
			await runtimeServer.stop(true)
			await dataServer.stop(true)
		}
	})

	test('both HTTP bridges reject redirects without reaching the redirect target', async () => {
		let targetCalls = 0
		const target = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch() {
				targetCalls++
				return new Response('secret')
			},
		})
		const redirect = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch() {
				return Response.redirect(target.url.href, 307)
			},
		})
		try {
			await expect(createGeneratedRuntimeHttp({ origin: redirect.url.origin }).invoke(invocationInput())).rejects.toEqual(
				new DataKernelError('unavailable'),
			)
			const transport = createGeneratedDataHttpTransport({ endpoint: `${redirect.url}data` })
			await expect(transport.execute({ version: 1, requestId: id(4), capability: createCapability(), command: { type: 'query', query: query() } }))
				.rejects.toEqual(new DataKernelError('unavailable'))
			expect(targetCalls).toBe(0)
		} finally {
			await redirect.stop(true)
			await target.stop(true)
		}
	})

	test('data-only native entrypoint exports only execute; client rejects forged command context and strict response extras', async () => {
		const entrypoint = createGeneratedDataEntrypoint({
			async execute() {
				return { type: 'query', page: { rows: [], count: 0, next: null } }
			},
		})
		expect(Object.keys(entrypoint)).toEqual(['execute'])
		const transport = {
			async execute() {
				return { type: 'query', page: { rows: [], count: 0, next: null }, sourceJwt: 'secret' }
			},
		}
		const client = createGeneratedDataClient({ invocationId: id(1), capability: createCapability(), transport })
		await expect(client.query(query())).rejects.toEqual(new DataKernelError('unavailable'))
		const forgedQuery = { ...query(), actorId: 'admin' }
		await expect(client.query(forgedQuery)).rejects.toEqual(new DataKernelError('invalid_input'))
		const large = createGeneratedDataClient({
			invocationId: id(1),
			capability: createCapability(),
			transport: {
				async execute() {
					return { type: 'query', secret: 'x'.repeat(262145) }
				},
			},
		})
		await expect(large.query(query())).rejects.toEqual(new DataKernelError('too_large'))
	})

	test('pins the capability in the client; caller objects cannot replace it or add authority fields', async () => {
		const capability = createCapability()
		let observed = ''
		const client = createGeneratedDataClient({
			invocationId: id(1),
			capability,
			transport: {
				async execute(request) {
					observed = request.capability
					return { type: 'query', page: { rows: [], count: null, next: null } }
				},
			},
		})
		await client.query(query())
		expect(observed).toBe(capability)
		const forgedMutation = { idempotencyKey: 'a', steps: [], capability: 'other' }
		await expect(client.mutate(forgedMutation)).rejects.toEqual(new DataKernelError('invalid_input'))
	})

	test('closed child environment contains only explicit data endpoint; refuses remote cleartext and credential URLs', () => {
		expect(createGeneratedRuntimeEnvironment({})).toEqual({})
		expect(createGeneratedRuntimeEnvironment({ dataEndpoint: 'https://data.example/data' })).toEqual({
			FABRIKA_DATA_ENDPOINT: 'https://data.example/data',
		})
		for (
			const origin of [
				'http://remote.example',
				'https://user:secret@runtime.example',
				'https://runtime.example/?jwt=secret',
				'https://runtime.example/path',
			]
		) {
			expect(() => createGeneratedRuntimeHttp({ origin })).toThrow()
		}
	})

	test('aborted and expired invocations never reach generated execution; unframed inbound requests fail closed', async () => {
		let calls = 0
		const runtime = createGeneratedRuntimeService({
			async fetch() {
				calls++
				return new Response('ok')
			},
		})
		const input = invocationInput()
		input.invocation.expiresAt = 1
		await expect(runtime.invoke(input)).rejects.toEqual(new DataKernelError('forbidden'))
		input.invocation.expiresAt = Math.floor(Date.now() / 1000) + 30
		input.signal = AbortSignal.abort()
		await expect(runtime.invoke(input)).rejects.toEqual(new DataKernelError('unavailable'))
		expect(calls).toBe(0)
		const handler = createGeneratedRuntimeHandler({
			async invoke() {
				throw new Error('private')
			},
		})
		expect((await handler.fetch(sourceRequest())).status).toBe(503)
	})
})
