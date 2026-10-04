import { describe, expect, spyOn, test } from 'bun:test'
import type {
	DelegationRefreshCaller,
	DelegationRefreshCode,
	FetchLike,
	HttpIamDelegationRefreshRpcOptions,
	IamDelegationRefreshRpc,
	RefreshDelegationInput,
	RefreshDelegationResult,
} from '..'
import { HttpIamDelegationRefreshRpc, IamTransportError } from '..'

const origin = 'http://iam:3000'
const caller: DelegationRefreshCaller = { registrationId: 'delivery-stage', secret: 'private-delivery-refresh-secret-0123456789' }
const input: RefreshDelegationInput = { delegationId: 'original-delegation-1' }
const success: RefreshDelegationResult = { ok: true, token: 'fresh-target-resource-jwt', expiresAt: 2_000_000_000, delegationId: input.delegationId }
const jsonHeaders = { 'content-type': 'application/json' }

function client(fetchImpl: FetchLike, options: Partial<HttpIamDelegationRefreshRpcOptions> = {}): HttpIamDelegationRefreshRpc {
	return new HttpIamDelegationRefreshRpc({ origin, fetch: fetchImpl, ...options })
}

async function expectUnavailable(operation: Promise<RefreshDelegationResult>, originalError?: unknown): Promise<void> {
	const error: unknown = await operation.then(() => null, (failure: unknown) => failure)
	expect(error).toBeInstanceOf(IamTransportError)
	if (!(error instanceof IamTransportError)) throw new Error('Expected refresh transport failure')
	expect(error).not.toBe(originalError)
	expect(error.method).toBe('delegationRefresh.refreshDelegation')
	expect(error.message).toBe('iam unavailable: delegationRefresh.refreshDelegation')
	expect(error.cause).toBeUndefined()
	for (const sensitive of [caller.secret, caller.registrationId, input.delegationId, 'fresh-target-resource-jwt', 'source-proof-jwt', origin]) {
		expect(JSON.stringify(error)).not.toContain(sensitive)
		expect(error.stack).not.toContain(sensitive)
	}
}

describe('delegation refresh private HTTP wire', () => {
	test('fixes the private path and headers and sends only the original delegation ID as JSON', async () => {
		const calls: { url: string; init: RequestInit }[] = []
		const rpc: IamDelegationRefreshRpc = client(async (url, init) => {
			calls.push({ url, init })
			return Response.json(success)
		}, { origin: `${origin}/` })
		expect(await rpc.refreshDelegation(caller, input)).toEqual(success)
		const call = calls[0]
		if (call === undefined) throw new Error('Missing refresh request')
		expect(call.url).toBe(`${origin}/delegation-refresh`)
		expect(new URL(call.url).search).toBe('')
		expect(call.init.method).toBe('POST')
		expect(call.init.redirect).toBe('manual')
		expect(call.init.credentials).toBe('omit')
		expect(call.init.signal).toBeInstanceOf(AbortSignal)
		expect(Object.fromEntries(new Headers(call.init.headers))).toEqual({
			accept: 'application/json',
			authorization: `Bearer ${caller.secret}`,
			'content-type': 'application/json',
			'x-fabrika-delegation-registration': caller.registrationId,
		})
		expect(JSON.parse(String(call.init.body))).toEqual(input)
		expect(String(call.init.body)).not.toContain(caller.secret)
		expect(String(call.init.body)).not.toContain(caller.registrationId)
		expect(calls).toHaveLength(1)
	})

	test('allocates fresh headers and uses each invocation caller without retaining previous credentials', async () => {
		const headers: HeadersInit[] = []
		const rpc = client(async (_url, init) => {
			if (init.headers === undefined) throw new Error('Missing headers')
			headers.push(init.headers)
			return Response.json(success)
		})
		await rpc.refreshDelegation(caller, input)
		const otherCaller = { registrationId: 'other-registration', secret: 'other-private-registration-secret' }
		await rpc.refreshDelegation(otherCaller, input)
		expect(headers[0]).not.toBe(headers[1])
		expect(new Headers(headers[0]).get('authorization')).toBe(`Bearer ${caller.secret}`)
		expect(new Headers(headers[1]).get('authorization')).toBe(`Bearer ${otherCaller.secret}`)
		expect(new Headers(headers[1]).get('x-fabrika-delegation-registration')).toBe(otherCaller.registrationId)
	})

	test('preserves all frozen typed failures at the authoritative IAM status', async () => {
		const denials: { code: DelegationRefreshCode; status: number }[] = [
			{ code: 'invalid_input', status: 400 },
			{ code: 'unauthenticated', status: 401 },
			{ code: 'forbidden', status: 403 },
			{ code: 'not_configured', status: 404 },
			{ code: 'too_large', status: 413 },
			{ code: 'unavailable', status: 503 },
		]
		for (const { code, status } of denials) {
			const result: RefreshDelegationResult = { ok: false, code }
			expect(await client(async () => Response.json(result, { status })).refreshDelegation(caller, input)).toEqual(result)
		}
	})

	test('validates token structure through auth-core and leaves signature verification to the consuming verifier', async () => {
		const unsigned: RefreshDelegationResult = { ok: true, token: 'nonempty-but-not-a-signed-jwt', expiresAt: 1, delegationId: 'delegation-1' }
		expect(await client(async () => Response.json(unsigned)).refreshDelegation(caller, input)).toEqual(unsigned)
	})

	test('real IAM handler and shared RPC agree over a Bun socket, including registration config and body credential rejection', async () => {
		// Keep private IAM mocks out of other suites running in the same Bun process.
		const handlerPath = new URL('../../../iam/src/delegation-refresh-http.ts', import.meta.url).pathname
		const configPath = new URL('../../../iam/src/delegation-refresh-config.ts', import.meta.url).pathname
		const servicePath = new URL('../../../iam/src/services.ts', import.meta.url).pathname
		const useCasePath = new URL('../../../iam/src/delegation-refresh.ts', import.meta.url).pathname
		const sdkPath = new URL('../delegation-refresh-http.ts', import.meta.url).pathname
		const script = `
			import { mock } from 'bun:test'
			import { deepStrictEqual } from 'node:assert'
			const { parseDelegationRefreshConfig } = await import(${JSON.stringify(configPath)})
			const caller = ${JSON.stringify(caller)}
			const input = ${JSON.stringify(input)}
			const success = ${JSON.stringify(success)}
			const registration = { ...caller, sourceApps: ['source-app'], targetApp: 'vozka', resource: 'https://target.test/api/automation/rpc', targets: [{ action: 'deploy.trigger', target: { appId: 'app-1', env: 'stage' } }], maxTokenSeconds: 60 }
			const env = { DELEGATION_REFRESH_CONFIG: JSON.stringify([registration]) }
			const calls = []
			const shared = { refreshDelegation: async (identity, value) => {
				calls.push({ identity, value })
				return value.delegationId === input.delegationId ? success : { ok: false, code: 'forbidden' }
			} }
			mock.module(${
			JSON.stringify(servicePath)
		}, () => ({ buildServices: env => ({ config: { delegationRefresh: parseDelegationRefreshConfig(env.DELEGATION_REFRESH_CONFIG) } }) }))
			mock.module(${JSON.stringify(useCasePath)}, () => ({
				createIamDelegationRefreshRpc: () => shared,
				authenticateDelegationRefreshCaller: async (services, value) => services.config.delegationRefresh.find(entry => entry.registrationId === value.registrationId && entry.secret === value.secret) ?? null,
			}))
			const { handleDelegationRefreshHttp } = await import(${JSON.stringify(handlerPath)})
			const { HttpIamDelegationRefreshRpc } = await import(${JSON.stringify(sdkPath)})
			const requests = []
			const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: async request => {
				requests.push({ path: new URL(request.url).pathname, cookie: request.headers.get('cookie'), authorization: request.headers.get('authorization'), registration: request.headers.get('X-Fabrika-Delegation-Registration'), body: await request.clone().json() })
				return handleDelegationRefreshHttp(request, env)
			} })
			try {
				const rpc = new HttpIamDelegationRefreshRpc({ origin: server.url.origin })
				deepStrictEqual(await rpc.refreshDelegation(caller, input), await shared.refreshDelegation(caller, input))
				deepStrictEqual(await rpc.refreshDelegation(caller, { delegationId: 'revoked-delegation' }), await shared.refreshDelegation(caller, { delegationId: 'revoked-delegation' }))
				deepStrictEqual(requests[0], { path: '/delegation-refresh', cookie: null, authorization: 'Bearer ' + caller.secret, registration: caller.registrationId, body: input })
				deepStrictEqual(calls[0], { identity: caller, value: input })
				deepStrictEqual(await rpc.refreshDelegation({ ...caller, secret: 'generic-rpc-key' }, input), { ok: false, code: 'unauthenticated' })
				deepStrictEqual(await rpc.refreshDelegation({ ...caller, registrationId: 'unknown-registration' }, input), { ok: false, code: 'unauthenticated' })
				const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + caller.secret, 'X-Fabrika-Delegation-Registration': caller.registrationId }
				for (const field of ['caller', 'registrationId', 'secret', 'actorId', 'permissions', 'targets', 'sourceJwt', 'targetApp']) {
					const response = await fetch(server.url.origin + '/delegation-refresh', { method: 'POST', headers, body: JSON.stringify({ ...input, [field]: 'source-proof-jwt' }) })
					deepStrictEqual(response.status, 400)
					deepStrictEqual(await response.json(), { ok: false, code: 'invalid_input' })
				}
				const bodyCredential = await fetch(server.url.origin + '/delegation-refresh', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...input, caller }) })
				deepStrictEqual(bodyCredential.status, 401)
				deepStrictEqual(await bodyCredential.json(), { ok: false, code: 'unauthenticated' })
				deepStrictEqual(calls.length, 4)
				env.DELEGATION_REFRESH_CONFIG = undefined
				deepStrictEqual(await rpc.refreshDelegation(caller, input), { ok: false, code: 'not_configured' })
				console.log('ok')
			} finally { await server.stop(true) }
		`
		const process = Bun.spawn([Bun.which('bun') ?? 'bun', '--eval', script], { stdout: 'pipe', stderr: 'pipe' })
		const [stdout, stderr, exitCode] = await Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited])
		expect(stderr).toBe('')
		expect(exitCode).toBe(0)
		expect(stdout).toBe('ok\n')
	})
})

describe('delegation refresh configuration and request admission', () => {
	test('refuses non-origin URLs without echoing operator configuration', () => {
		for (
			const value of [
				'',
				'not a URL',
				'//iam:3000',
				'ftp://iam:3000',
				`http://user:${caller.secret}@iam:3000`,
				'http://@iam:3000',
				`${origin}/rpc`,
				`${origin}/delegation-refresh`,
				`${origin}/a/..`,
				`${origin}//`,
				`${origin}?key=${caller.secret}`,
				`${origin}/?`,
				`${origin}/#`,
				`${origin}#fragment`,
				'http://iam:3000\\other',
				` ${origin}`,
				`${origin}\n`,
			]
		) expect(() => client(async () => Response.json(success), { origin: value })).toThrow('Invalid IAM delegation refresh origin')
	})

	test('admits HTTPS ports and the timeout floor of 1 ms', async () => {
		let endpoint = ''
		const rpc = client(async (url) => {
			endpoint = url
			return Response.json(success)
		}, { origin: 'https://iam.test:8443/', timeoutMs: 1 })
		expect(await rpc.refreshDelegation(caller, input)).toEqual(success)
		expect(endpoint).toBe('https://iam.test:8443/delegation-refresh')
	})

	test('refuses invalid deadlines', () => {
		for (const timeoutMs of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
			expect(() => client(async () => Response.json(success), { timeoutMs })).toThrow('Invalid IAM delegation refresh timeout')
		}
	})

	test('rejects invalid callers and header injection before dispatch', async () => {
		let calls = 0
		const rpc = client(async () => {
			calls++
			return Response.json(success)
		})
		for (const secret of ['', ' secret', 'secret token', 'secret\u0000', 'secret\r\nheader', 'é', 'x'.repeat(2049)]) {
			await expectUnavailable(rpc.refreshDelegation({ ...caller, secret }, input))
		}
		for (const registrationId of ['', 'id\u0000', 'id\r\nheader', 'id with spaces', 'é', 'x'.repeat(2049)]) {
			await expectUnavailable(rpc.refreshDelegation({ ...caller, registrationId }, input))
		}
		const extraCaller = { ...caller, debug: 'source-proof-jwt' }
		await expectUnavailable(rpc.refreshDelegation(extraCaller, input))
		expect(calls).toBe(0)
	})

	test('rejects source proofs, credentials and arbitrary targets as unknown input fields before effects', async () => {
		let calls = 0
		const rpc = client(async () => {
			calls++
			return Response.json(success)
		})
		for (const field of ['caller', 'registrationId', 'secret', 'actorId', 'permissions', 'targets', 'sourceJwt', 'targetApp']) {
			const extraInput = { ...input, [field]: 'source-proof-jwt' }
			await expectUnavailable(rpc.refreshDelegation(caller, extraInput))
		}
		for (const delegationId of ['', ' id', 'id\u0000', 'x'.repeat(2049)]) {
			await expectUnavailable(rpc.refreshDelegation(caller, { delegationId }))
		}
		expect(calls).toBe(0)
	})
})

describe('delegation refresh fail-closed response boundary', () => {
	test('rejects malformed success payloads and unknown result properties', async () => {
		for (
			const value of [
				null,
				[],
				{},
				{ ...success, ok: 'true' },
				{ ...success, token: '' },
				{ ...success, token: 1 },
				{ ...success, token: 't'.repeat(32769) },
				{ ...success, expiresAt: 0 },
				{ ...success, expiresAt: 1.5 },
				{ ...success, expiresAt: 2_147_483_648 },
				{ ...success, expiresAt: '400' },
				{ ...success, delegationId: '' },
				{ ...success, delegationId: undefined },
				{ ...success, debug: 'source-proof-jwt' },
				{ ok: false },
				{ ok: false, code: 'future_code' },
				{ ok: false, code: 'forbidden', token: 'source-proof-jwt' },
			]
		) await expectUnavailable(client(async () => Response.json(value)).refreshDelegation(caller, input))
	})

	test('rejects non-authoritative status/result pairs instead of inventing denials', async () => {
		for (const status of [201, 400, 401, 403, 404, 413, 500, 503]) {
			await expectUnavailable(client(async () => Response.json(success, { status })).refreshDelegation(caller, input))
		}
		for (const status of [200, 400, 500]) {
			await expectUnavailable(client(async () => Response.json({ ok: false, code: 'forbidden' }, { status })).refreshDelegation(caller, input))
		}
	})

	test('rejects missing bodies, invalid JSON and non-JSON content types', async () => {
		for (const body of [null, '', '{', `{"token":"${caller.secret}"`]) {
			await expectUnavailable(client(async () => new Response(body, { headers: jsonHeaders })).refreshDelegation(caller, input))
		}
		await expectUnavailable(client(async () => new Response(null, { status: 204 })).refreshDelegation(caller, input))
		await expectUnavailable(client(async () => new Response(JSON.stringify(success))).refreshDelegation(caller, input))
		await expectUnavailable(
			client(async () => new Response(JSON.stringify(success), { headers: { 'content-type': 'text/plain' } })).refreshDelegation(caller, input),
		)
	})

	test('uses fatal UTF-8 decoding and preserves Unicode across stream boundaries', async () => {
		const bytes = new TextEncoder().encode(JSON.stringify({ ...success, token: '~' }))
		bytes[bytes.indexOf(126)] = 0xff
		for (const body of [bytes, new Uint8Array([0xe2, 0x82])]) {
			await expectUnavailable(client(async () => new Response(body, { headers: jsonHeaders })).refreshDelegation(caller, input))
		}
		const unicode: RefreshDelegationResult = { ok: true, token: 'čerstvý-😀', expiresAt: 400, delegationId: input.delegationId }
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const byte of new TextEncoder().encode(JSON.stringify(unicode))) controller.enqueue(new Uint8Array([byte]))
				controller.close()
			},
		})
		expect(await client(async () => new Response(stream, { headers: jsonHeaders })).refreshDelegation(caller, input)).toEqual(unicode)
	})

	test('normalizes contaminated exceptions and throwing getters into fresh fixed-label errors', async () => {
		const contaminated = new IamTransportError(`${caller.secret} source-proof-jwt`)
		Object.defineProperty(contaminated, 'message', {
			get() {
				throw new Error(caller.secret)
			},
		})
		for (const failure of [new Error(`${origin} ${caller.secret} fresh-target-resource-jwt`), contaminated]) {
			await expectUnavailable(
				client(async () => {
					throw failure
				}).refreshDelegation(caller, input),
				failure,
			)
		}
		const badInput = {
			...input,
			get delegationId(): string {
				throw contaminated
			},
		}
		await expectUnavailable(client(async () => Response.json(success)).refreshDelegation(caller, badInput), contaminated)
		const badCaller = {
			...caller,
			get secret(): string {
				throw contaminated
			},
		}
		await expectUnavailable(client(async () => Response.json(success)).refreshDelegation(badCaller, input), contaminated)
		const response = Response.json(success)
		Object.defineProperty(response, 'status', {
			get() {
				throw contaminated
			},
		})
		await expectUnavailable(client(async () => response).refreshDelegation(caller, input), contaminated)
	})

	test('never logs private credentials, debug fields or minted tokens', async () => {
		const logs = [
			spyOn(console, 'log').mockImplementation(() => {}),
			spyOn(console, 'debug').mockImplementation(() => {}),
			spyOn(console, 'info').mockImplementation(() => {}),
			spyOn(console, 'warn').mockImplementation(() => {}),
			spyOn(console, 'error').mockImplementation(() => {}),
		]
		try {
			await expectUnavailable(client(async () => Response.json({ ...success, debug: caller.secret })).refreshDelegation(caller, input))
			await expectUnavailable(
				client(async () => {
					throw new Error('source-proof-jwt')
				}).refreshDelegation(caller, input),
			)
			for (const log of logs) expect(log).not.toHaveBeenCalled()
		} finally {
			for (const log of logs) log.mockRestore()
		}
	})

	test('refuses redirects with valid payloads and an already-followed response', async () => {
		for (const status of [301, 302, 307, 308]) {
			await expectUnavailable(
				client(async () => Response.json(success, { status, headers: { location: 'https://other.test/capture' } })).refreshDelegation(caller, input),
			)
		}
		const response = Response.json(success)
		Object.defineProperty(response, 'redirected', { value: true })
		await expectUnavailable(client(async () => response).refreshDelegation(caller, input))
	})

	test('global fetch sends no refresh credential or body to a cross-origin redirect target', async () => {
		let received = 0
		const target = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch: () => {
				received++
				return Response.json(success)
			},
		})
		const iam = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.redirect(`${target.url}capture`, 307) })
		try {
			await expectUnavailable(new HttpIamDelegationRefreshRpc({ origin: iam.url.origin }).refreshDelegation(caller, input))
			expect(received).toBe(0)
		} finally {
			await iam.stop(true)
			await target.stop(true)
		}
	})
})

describe('delegation refresh body bounds and cancellation', () => {
	test('counts actual bytes in huge chunks despite absent or dishonest Content-Length and cancels oversized readers', async () => {
		for (const headers of [jsonHeaders, { ...jsonHeaders, 'content-length': '1' }]) {
			let canceled = false
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode('é'.repeat(33_000)))
				},
				cancel() {
					canceled = true
				},
			})
			await expectUnavailable(client(async () => new Response(stream, { headers })).refreshDelegation(caller, input))
			expect(canceled).toBe(true)
		}
		await expectUnavailable(client(async () => Response.json(success, { headers: { 'content-length': '65537' } })).refreshDelegation(caller, input))
	})

	test('accepts exactly 64 KiB of actual JSON and refuses the next byte', async () => {
		const json = JSON.stringify(success)
		const exact = json + ' '.repeat(65_536 - new TextEncoder().encode(json).byteLength)
		expect(await client(async () => new Response(exact, { headers: jsonHeaders })).refreshDelegation(caller, input)).toEqual(success)
		await expectUnavailable(client(async () => new Response(`${exact} `, { headers: jsonHeaders })).refreshDelegation(caller, input))
	})

	test('default 5000 ms deadline covers body consumption', async () => {
		let canceled = false
		const stream = new ReadableStream<Uint8Array>({
			cancel() {
				canceled = true
			},
		})
		const started = Date.now()
		await expectUnavailable(client(async () => new Response(stream, { headers: jsonHeaders })).refreshDelegation(caller, input))
		expect(Date.now() - started).toBeGreaterThanOrEqual(4900)
		expect(canceled).toBe(true)
	}, 7000)

	test('10 ms deadline cancels a paused stream even after a complete JSON value before EOF', async () => {
		let canceled = false
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(JSON.stringify(success)))
			},
			cancel() {
				canceled = true
			},
		})
		await expectUnavailable(client(async () => new Response(stream, { headers: jsonHeaders }), { timeoutMs: 10 }).refreshDelegation(caller, input))
		expect(canceled).toBe(true)
	})

	test('deadline bounds a fetch implementation that ignores abort', async () => {
		let signal: AbortSignal | null | undefined
		await expectUnavailable(
			client((_url, init) => {
				signal = init.signal
				return new Promise<Response>(() => {})
			}, { timeoutMs: 10 }).refreshDelegation(caller, input),
		)
		expect(signal?.aborted).toBe(true)
	})

	test('pre-aborted constructor signals prevent dispatch', async () => {
		let calls = 0
		await expectUnavailable(
			client(async () => {
				calls++
				return Response.json(success)
			}, {
				signal: AbortSignal.abort(new Error(caller.secret)),
			}).refreshDelegation(caller, input),
		)
		expect(calls).toBe(0)
	})

	test('constructor cancellation bounds pending fetch and discards private abort reasons', async () => {
		const controller = new AbortController()
		await expectUnavailable(
			client(() => {
				controller.abort(new Error('fresh-target-resource-jwt'))
				return new Promise<Response>(() => {})
			}, { signal: controller.signal }).refreshDelegation(caller, input),
		)
	})

	test('constructor cancellation releases a paused response reader', async () => {
		const controller = new AbortController()
		let canceled = false
		const stream = new ReadableStream<Uint8Array>({
			pull() {
				controller.abort(new Error(caller.secret))
			},
			cancel() {
				canceled = true
			},
		}, { highWaterMark: 0 })
		await expectUnavailable(
			client(async () => new Response(stream, { headers: jsonHeaders }), { signal: controller.signal }).refreshDelegation(caller, input),
		)
		expect(canceled).toBe(true)
	})
})
