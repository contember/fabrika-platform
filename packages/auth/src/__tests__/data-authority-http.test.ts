import { describe, expect, spyOn, test } from 'bun:test'
import type {
	DataAuthorityCaller,
	DataAuthorityResult,
	EstablishDataAuthorityInput,
	FetchLike,
	HttpIamDataAuthorityRpcOptions,
	IamDataAuthorityRpc,
	PrepareDispatchAuthorityInput,
	RefreshDataAuthorityInput,
} from '..'
import { HttpIamDataAuthorityRpc, IamTransportError } from '..'

const origin = 'http://iam:3000'
const caller: DataAuthorityCaller = { registrationId: 'data-stage', secret: 'private-data-registration-secret-0123456789' }
const input: EstablishDataAuthorityInput = {
	requestId: 'request-1',
	sourceApp: 'source-app',
	sourceAudience: 'source-app',
	sourceJwt: 'private-source-proof-jwt',
	target: {
		appId: 'target-app',
		environment: 'stage',
		datasetId: 'dataset-1',
		revisionId: 'revision-1',
		actionId: 'project.write',
		constraintsDigest: 'a'.repeat(64),
	},
}
const authority = {
	authorityRef: 'A'.repeat(43),
	actorId: 'actor-1',
	principalType: 'user',
	provenance: { kind: 'session', sessionId: 'session-1' },
	grantIds: ['grant-1'],
	permissions: [{ action: 'project.write', scope: { type: 'project', value: 'dataset-1' } }],
	authorityGeneration: 'b'.repeat(64),
	expiresAt: 2_000_000_000,
} satisfies Extract<DataAuthorityResult, { ok: true }>['authority']
const success: DataAuthorityResult = { ok: true, authority }
const refresh: RefreshDataAuthorityInput = { requestId: 'refresh-1', authorityRef: authority.authorityRef, target: input.target }
const prepare: PrepareDispatchAuthorityInput = {
	...refresh,
	operationId: 'operation-1',
	eventId: 'event-1',
	integrationId: 'mail',
	targetId: 'notifications',
	payloadDigest: 'c'.repeat(64),
	expiresAt: 2_000_000_000,
	maxAttempts: 3,
}
const jsonHeaders = { 'content-type': 'application/json' }

function client(fetchImpl: FetchLike, options: Partial<HttpIamDataAuthorityRpcOptions> = {}): HttpIamDataAuthorityRpc {
	return new HttpIamDataAuthorityRpc({ origin, fetch: fetchImpl, ...options })
}

async function expectUnavailable(operation: Promise<DataAuthorityResult>, method = 'establish'): Promise<void> {
	const error: unknown = await operation.then(() => null, (failure: unknown) => failure)
	expect(error).toBeInstanceOf(IamTransportError)
	if (!(error instanceof IamTransportError)) throw new Error('Expected transport failure')
	expect(error.method).toBe(`dataAuthority.${method}`)
	expect(error.message).toBe(`iam unavailable: dataAuthority.${method}`)
	expect(error.cause).toBeUndefined()
	for (const sensitive of [caller.secret, caller.registrationId, input.sourceJwt, input.sourceApp, input.target.appId, origin]) {
		expect(JSON.stringify(error)).not.toContain(sensitive)
		expect(error.stack).not.toContain(sensitive)
	}
}

describe('data authority private HTTP wire', () => {
	test('implements all frozen methods with fresh headers, input-only JSON and explicit cookie/redirect isolation', async () => {
		const calls: { url: string; init: RequestInit }[] = []
		const rpc: IamDataAuthorityRpc = client(async (url, init) => {
			calls.push({ url, init })
			return Response.json(success)
		}, { origin: `${origin}/` })
		expect(await rpc.establish(caller, input)).toEqual(success)
		expect(await rpc.refresh(caller, refresh)).toEqual(success)
		expect(await rpc.prepareDispatch(caller, prepare)).toEqual(success)
		const expected = [{ method: 'establish', input }, { method: 'refresh', input: refresh }, { method: 'prepareDispatch', input: prepare }]
		for (const [index, call] of calls.entries()) {
			const entry = expected[index]
			if (entry === undefined) throw new Error('Unexpected request')
			expect(call.url).toBe(`${origin}/data-authority/${entry.method}`)
			expect(call.init.method).toBe('POST')
			expect(call.init.redirect).toBe('manual')
			expect(call.init.credentials).toBe('omit')
			expect(call.init.signal).toBeInstanceOf(AbortSignal)
			expect(Object.fromEntries(new Headers(call.init.headers))).toEqual({
				accept: 'application/json',
				authorization: `Bearer ${caller.secret}`,
				'content-type': 'application/json',
				'x-fabrika-data-registration': caller.registrationId,
			})
			expect(JSON.parse(String(call.init.body))).toEqual(entry.input)
			expect(String(call.init.body)).not.toContain(caller.secret)
			expect(String(call.init.body)).not.toContain(caller.registrationId)
			expect(JSON.stringify(call.init.headers)).not.toContain(input.sourceJwt)
			expect(call.url).not.toContain(input.sourceJwt)
		}
		expect(calls).toHaveLength(3)
		expect(calls[0]?.init.headers).not.toBe(calls[1]?.init.headers)
	})

	test('preserves every typed denial at its authoritative HTTP status', async () => {
		const denials: { code: Extract<DataAuthorityResult, { ok: false }>['code']; status: number }[] = [
			{ code: 'invalid_input', status: 400 },
			{ code: 'unauthenticated', status: 401 },
			{ code: 'forbidden', status: 403 },
			{ code: 'not_found', status: 404 },
			{ code: 'conflict', status: 409 },
			{ code: 'too_large', status: 413 },
			{ code: 'quota', status: 429 },
			{ code: 'unavailable', status: 503 },
		]
		for (const { code, status } of denials) {
			const result: DataAuthorityResult = { ok: false, code }
			const rpc = client(async () => Response.json(result, { status }))
			expect(await rpc.establish(caller, input)).toEqual(result)
			expect(await rpc.refresh(caller, refresh)).toEqual(result)
			expect(await rpc.prepareDispatch(caller, prepare)).toEqual(result)
		}
	})

	test('real IAM HTTP handler and shared use case agree over a real Bun socket, without global module mocks', async () => {
		// Isolate IAM use-case mocks so the SDK suite cannot alter other IAM tests in the same process.
		const handlerPath = new URL('../../../iam/src/data-authority-http.ts', import.meta.url).pathname
		const servicePath = new URL('../../../iam/src/services.ts', import.meta.url).pathname
		const useCasePath = new URL('../../../iam/src/data-authority.ts', import.meta.url).pathname
		const sdkPath = new URL('../data-authority-http.ts', import.meta.url).pathname
		const script = `
			import { mock } from 'bun:test'
			const caller = ${JSON.stringify(caller)}
			const input = ${JSON.stringify(input)}
			const refresh = ${JSON.stringify(refresh)}
			const prepare = ${JSON.stringify(prepare)}
			const success = ${JSON.stringify(success)}
			const calls = []
			const shared = {
				establish: async (identity, value) => { calls.push({ identity, value }); return success },
				refresh: async () => ({ ok: false, code: 'forbidden' }),
				prepareDispatch: async () => success,
			}
			mock.module(${JSON.stringify(servicePath)}, () => ({ buildServices: () => ({ config: { dataAuthority: [caller] } }) }))
			mock.module(${JSON.stringify(useCasePath)}, () => ({
				createIamDataAuthorityRpc: () => shared,
				authenticateDataAuthorityCaller: async (_services, value) => value.registrationId === caller.registrationId && value.secret === caller.secret ? caller : null,
			}))
			const { handleDataAuthorityHttp } = await import(${JSON.stringify(handlerPath)})
			const { HttpIamDataAuthorityRpc } = await import(${JSON.stringify(sdkPath)})
			const requests = []
			const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: async (request) => {
				requests.push({ cookie: request.headers.get('cookie'), body: await request.clone().json() })
				return handleDataAuthorityHttp(request, {})
			} })
			try {
				const rpc = new HttpIamDataAuthorityRpc({ origin: server.url.origin })
				const results = [await rpc.establish(caller, input), await rpc.refresh(caller, refresh), await rpc.prepareDispatch(caller, prepare)]
				const expected = [await shared.establish(caller, input), await shared.refresh(caller, refresh), await shared.prepareDispatch(caller, prepare)]
				const wrongHeader = await rpc.establish({ ...caller, secret: 'wrong-private-secret' }, input)
				const wrongRegistration = await rpc.establish({ ...caller, registrationId: 'other-registration' }, input)
				const bodyCredential = await fetch(server.url.origin + '/data-authority/establish', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...input, caller }) }).then(r => r.json())
				const extraCredential = await fetch(server.url.origin + '/data-authority/establish', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + caller.secret, 'X-Fabrika-Data-Registration': caller.registrationId }, body: JSON.stringify({ ...input, caller }) }).then(r => r.json())
				console.log(JSON.stringify({ results, expected, wrongHeader, wrongRegistration, bodyCredential, extraCredential, calls, requests }))
			} finally { await server.stop(true) }
		`
		const process = Bun.spawn([Bun.which('bun') ?? 'bun', '--eval', script], { stdout: 'pipe', stderr: 'pipe' })
		const [stdout, stderr, exitCode] = await Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited])
		expect(stderr).toBe('')
		expect(exitCode).toBe(0)
		const result: unknown = JSON.parse(stdout)
		expect(result).toMatchObject({
			results: [success, { ok: false, code: 'forbidden' }, success],
			expected: [success, { ok: false, code: 'forbidden' }, success],
			wrongHeader: { ok: false, code: 'unauthenticated' },
			wrongRegistration: { ok: false, code: 'unauthenticated' },
			bodyCredential: { ok: false, code: 'unauthenticated' },
			extraCredential: { ok: false, code: 'invalid_input' },
			calls: [{ identity: caller, value: input }, { identity: caller, value: input }],
			requests: [
				{ cookie: null, body: input },
				{ cookie: null, body: refresh },
				{ cookie: null, body: prepare },
				{ cookie: null, body: input },
				{ cookie: null, body: input },
				{ cookie: null, body: { ...input, caller } },
				{ cookie: null, body: { ...input, caller } },
			],
		})
	})
})

describe('data authority boundary admission', () => {
	test('refuses malformed origins and deadlines without leaking configuration', () => {
		for (
			const value of [
				'',
				'not a URL',
				'//iam:3000',
				'ftp://iam:3000',
				`http://user:${caller.secret}@iam:3000`,
				'http://@iam:3000',
				`${origin}/rpc`,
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
		) expect(() => client(async () => Response.json(success), { origin: value })).toThrow('Invalid IAM data authority origin')
		for (const timeoutMs of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
			expect(() => client(async () => Response.json(success), { timeoutMs })).toThrow('Invalid IAM data authority timeout')
		}
	})

	test('accepts HTTPS with a port and a 1 ms deadline', async () => {
		let endpoint = ''
		const rpc = client(async (url) => {
			endpoint = url
			return Response.json(success)
		}, { origin: 'https://iam.test:8443/', timeoutMs: 1 })
		expect(await rpc.establish(caller, input)).toEqual(success)
		expect(endpoint).toBe('https://iam.test:8443/data-authority/establish')
	})

	test('parses callers and inputs strictly before any request, including header injection and actual UTF-8 size', async () => {
		let calls = 0
		const rpc = client(async () => {
			calls++
			return Response.json(success)
		})
		for (const secret of ['', ' secret', 'secret token', 'secret\u0000', 'secret\r\nheader', 'é', 'x'.repeat(8193)]) {
			await expectUnavailable(rpc.establish({ ...caller, secret }, input))
		}
		for (const registrationId of ['', '*', 'id\u0000', 'id\r\nheader', 'id with spaces', 'é', 'x'.repeat(8193)]) {
			await expectUnavailable(rpc.establish({ ...caller, registrationId }, input))
		}
		const extraCaller = { ...caller, extra: caller.secret }
		const extraEstablish = { ...input, caller }
		const extraRefresh = { ...refresh, caller }
		const extraPrepare = { ...prepare, caller }
		await expectUnavailable(rpc.establish(extraCaller, input))
		await expectUnavailable(rpc.establish(caller, extraEstablish))
		await expectUnavailable(rpc.establish(caller, { ...input, sourceJwt: '' }))
		await expectUnavailable(rpc.establish(caller, { ...input, sourceJwt: 'é'.repeat(32768) }))
		await expectUnavailable(rpc.establish(caller, { ...input, target: { ...input.target, constraintsDigest: 'invalid' } }))
		await expectUnavailable(rpc.refresh(caller, { ...refresh, authorityRef: 'invalid' }), 'refresh')
		await expectUnavailable(rpc.refresh(caller, extraRefresh), 'refresh')
		await expectUnavailable(rpc.prepareDispatch(caller, { ...prepare, expiresAt: 0 }), 'prepareDispatch')
		await expectUnavailable(rpc.prepareDispatch(caller, { ...prepare, payloadDigest: 'invalid' }), 'prepareDispatch')
		await expectUnavailable(rpc.prepareDispatch(caller, { ...prepare, maxAttempts: 4 }), 'prepareDispatch')
		await expectUnavailable(rpc.prepareDispatch(caller, extraPrepare), 'prepareDispatch')
		expect(calls).toBe(0)
	})

	test('admits exactly 64 KiB of UTF-8 input and refuses the next byte', async () => {
		const base = { ...input, sourceJwt: '' }
		const overhead = new TextEncoder().encode(JSON.stringify(base)).byteLength
		const remaining = 65_536 - overhead
		const exact = { ...base, sourceJwt: 'é'.repeat(Math.floor(remaining / 2)) + 'x'.repeat(remaining % 2) }
		let calls = 0
		const rpc = client(async (_url, init) => {
			calls++
			expect(new TextEncoder().encode(String(init.body)).byteLength).toBe(65_536)
			return Response.json(success)
		})
		expect(await rpc.establish(caller, exact)).toEqual(success)
		await expectUnavailable(rpc.establish(caller, { ...exact, sourceJwt: `${exact.sourceJwt}x` }))
		expect(calls).toBe(1)
	})
})

describe('data authority response validation and sanitization', () => {
	test('rejects invalid authority fields, unknown properties and unknown denial codes', async () => {
		const malformed: unknown[] = [null, [], {}, { ok: 'true', authority }, { ok: false }, { ok: false, code: 'future_code' }, {
			ok: false,
			code: 'forbidden',
			debug: input.sourceJwt,
		}, { ...success, debug: caller.secret }]
		for (
			const changes of [
				{ authorityRef: 'invalid' },
				{ authorityRef: `${'A'.repeat(42)}B` },
				{ actorId: '' },
				{ principalType: 'anonymous' },
				{ provenance: { kind: 'session' } },
				{ provenance: { kind: 'session', sessionId: 'session-1', debug: input.sourceJwt } },
				{ provenance: { kind: 'anonymous' } },
				{ grantIds: ['duplicate', 'duplicate'] },
				{ grantIds: ['*'] },
				{ permissions: [] },
				{ permissions: [{ action: 'project.write', scope: { type: 'project', value: '' } }] },
				{ permissions: [{ action: 'project.write', debug: caller.secret }] },
				{ authorityGeneration: 'invalid' },
				{ authorityGeneration: 'B'.repeat(64) },
				{ expiresAt: 0 },
				{ expiresAt: 1.5 },
				{ expiresAt: 2_147_483_648 },
				{ debug: caller.secret },
			]
		) malformed.push({ ok: true, authority: { ...authority, ...changes } })
		for (const body of malformed) await expectUnavailable(client(async () => Response.json(body)).establish(caller, input))
	})

	test('refuses mismatched status/body pairs, redirects, missing responses and non-JSON content types', async () => {
		for (const status of [201, 301, 302, 307, 308, 400, 401, 403, 404, 413, 500, 503]) {
			await expectUnavailable(
				client(async () => Response.json(success, { status, headers: { location: 'https://other.test/capture' } })).establish(caller, input),
			)
		}
		for (const status of [200, 400, 500]) {
			await expectUnavailable(client(async () => Response.json({ ok: false, code: 'forbidden' }, { status })).establish(caller, input))
		}
		await expectUnavailable(client(async () => new Response(null, { status: 204 })).establish(caller, input))
		await expectUnavailable(client(async () => new Response(JSON.stringify(success))).establish(caller, input))
		const redirected = Response.json(success)
		Object.defineProperty(redirected, 'redirected', { value: true })
		await expectUnavailable(client(async () => redirected).establish(caller, input))
	})

	test('invalid JSON and UTF-8 never become a typed denial; streamed Unicode remains intact', async () => {
		const bytes = new TextEncoder().encode(JSON.stringify({ ok: true, authority: { ...authority, actorId: '~' } }))
		bytes[bytes.indexOf(126)] = 0xff
		for (const body of [null, '', '{', bytes, new Uint8Array([0xe2, 0x82])]) {
			await expectUnavailable(client(async () => new Response(body, { headers: jsonHeaders })).establish(caller, input))
		}
		const unicode: DataAuthorityResult = { ok: true, authority: { ...authority, actorId: 'člověk-😀' } }
		const encoded = new TextEncoder().encode(JSON.stringify(unicode))
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const byte of encoded) controller.enqueue(new Uint8Array([byte]))
				controller.close()
			},
		})
		expect(await client(async () => new Response(stream, { headers: jsonHeaders })).establish(caller, input)).toEqual(unicode)
	})

	test('normalizes network errors, contaminated transport errors and throwing input/response getters to fresh fixed-label errors', async () => {
		const contaminated = new IamTransportError(`${caller.secret} ${input.sourceJwt}`)
		Object.defineProperty(contaminated, 'message', {
			get() {
				throw new Error(caller.secret)
			},
		})
		const failures = [new Error(`${origin} ${caller.secret} ${input.sourceJwt}`), contaminated]
		for (const failure of failures) {
			const rpc = client(async () => {
				throw failure
			})
			await expectUnavailable(rpc.establish(caller, input))
			await expectUnavailable(rpc.refresh(caller, refresh), 'refresh')
			await expectUnavailable(rpc.prepareDispatch(caller, prepare), 'prepareDispatch')
		}
		const hostileInput = {
			...input,
			get sourceJwt(): string {
				throw contaminated
			},
		}
		await expectUnavailable(client(async () => Response.json(success)).establish(caller, hostileInput))
		const hostileCaller = {
			...caller,
			get secret(): string {
				throw contaminated
			},
		}
		await expectUnavailable(client(async () => Response.json(success)).establish(hostileCaller, input))
		const response = Response.json(success)
		Object.defineProperty(response, 'status', {
			get() {
				throw contaminated
			},
		})
		await expectUnavailable(client(async () => response).establish(caller, input))
	})

	test('global fetch never forwards service credentials or source evidence to a redirect target', async () => {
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
			await expectUnavailable(new HttpIamDataAuthorityRpc({ origin: iam.url.origin }).establish(caller, input))
			expect(received).toBe(0)
		} finally {
			await iam.stop(true)
			await target.stop(true)
		}
	})

	test('credential-bearing failures never reach console logging', async () => {
		const logs = [
			spyOn(console, 'log').mockImplementation(() => {}),
			spyOn(console, 'debug').mockImplementation(() => {}),
			spyOn(console, 'info').mockImplementation(() => {}),
			spyOn(console, 'warn').mockImplementation(() => {}),
			spyOn(console, 'error').mockImplementation(() => {}),
		]
		try {
			await expectUnavailable(
				client(async () => {
					throw new Error(`${caller.secret} ${input.sourceJwt}`)
				}).establish(caller, input),
			)
			await expectUnavailable(
				client(async () => Response.json({ ok: false, code: 'forbidden', debug: input.sourceJwt }, { status: 403 }))
					.establish(caller, input),
			)
			for (const log of logs) expect(log).not.toHaveBeenCalled()
		} finally {
			for (const log of logs) log.mockRestore()
		}
	})
})

describe('data authority byte bounds and whole-call cancellation', () => {
	test('limits actual chunks with absent or dishonest Content-Length and cancels oversized streams', async () => {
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
			await expectUnavailable(client(async () => new Response(stream, { headers })).establish(caller, input))
			expect(canceled).toBe(true)
		}
		await expectUnavailable(client(async () => Response.json(success, { headers: { 'content-length': '65537' } })).establish(caller, input))
	})

	test('accepts exactly 64 KiB of actual JSON and refuses the next byte', async () => {
		const json = JSON.stringify(success)
		const exact = json + ' '.repeat(65_536 - new TextEncoder().encode(json).byteLength)
		expect(await client(async () => new Response(exact, { headers: jsonHeaders })).establish(caller, input)).toEqual(success)
		await expectUnavailable(client(async () => new Response(`${exact} `, { headers: jsonHeaders })).establish(caller, input))
	})

	test('a 10 ms deadline aborts even a fetch double that ignores its signal', async () => {
		let signal: AbortSignal | null | undefined
		await expectUnavailable(
			client((_url, init) => {
				signal = init.signal
				return new Promise<Response>(() => {})
			}, { timeoutMs: 10 }).establish(caller, input),
		)
		expect(signal?.aborted).toBe(true)
	})

	test('the default 5000 ms deadline includes stalled body consumption', async () => {
		let canceled = false
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('{"ok":'))
			},
			cancel() {
				canceled = true
			},
		})
		const started = Date.now()
		await expectUnavailable(client(async () => new Response(stream, { headers: jsonHeaders })).establish(caller, input))
		expect(Date.now() - started).toBeGreaterThanOrEqual(4900)
		expect(canceled).toBe(true)
	}, 7000)

	test('configured deadlines cancel a paused reader, including after valid JSON before EOF', async () => {
		let canceled = false
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(JSON.stringify(success)))
			},
			cancel() {
				canceled = true
			},
		})
		await expectUnavailable(client(async () => new Response(stream, { headers: jsonHeaders }), { timeoutMs: 10 }).establish(caller, input))
		expect(canceled).toBe(true)
	})

	test('constructor cancellation prevents dispatch and aborts fetch/body without exposing its reason', async () => {
		let calls = 0
		await expectUnavailable(
			client(async () => {
				calls++
				return Response.json(success)
			}, { signal: AbortSignal.abort(new Error(input.sourceJwt)) }).establish(caller, input),
		)
		expect(calls).toBe(0)
		const fetching = new AbortController()
		await expectUnavailable(
			client(() => {
				fetching.abort(new Error(caller.secret))
				return new Promise<Response>(() => {})
			}, { signal: fetching.signal }).establish(caller, input),
		)
		const reading = new AbortController()
		let canceled = false
		const stream = new ReadableStream<Uint8Array>({
			pull() {
				reading.abort(new Error(input.sourceJwt))
			},
			cancel() {
				canceled = true
			},
		}, { highWaterMark: 0 })
		await expectUnavailable(client(async () => new Response(stream, { headers: jsonHeaders }), { signal: reading.signal }).establish(caller, input))
		expect(canceled).toBe(true)
	})
})
