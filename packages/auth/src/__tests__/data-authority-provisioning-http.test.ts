import { describe, expect, spyOn, test } from 'bun:test'
import type {
	DataAuthorityProvisioningCaller,
	EnrollDataAuthorityTargetInput,
	EnrollDataAuthorityTargetResult,
	FetchLike,
	HttpIamDataAuthorityProvisioningRpcOptions,
	IamDataAuthorityProvisioningRpc,
} from '..'
import { HttpIamDataAuthorityProvisioningRpc, IamTransportError } from '..'

const origin = 'http://iam:3000'
const caller: DataAuthorityProvisioningCaller = { registrationId: 'private-provisioner', secret: 'independent-provisioner-secret-0123456789' }
const dataServiceSecret = 'independent-data-service-secret-0123456789'
const input: EnrollDataAuthorityTargetInput = {
	requestId: 'publish-revision-1',
	dataRegistrationId: 'trusted-data',
	publishedSource: { sourceBindingId: 'approved-source', registrationSha256: 'a'.repeat(64) },
	target: {
		appId: 'app-1',
		environment: 'preview',
		datasetId: 'dataset-1',
		revisionId: 'revision-1',
		actionId: 'model-action',
		constraintsDigest: 'b'.repeat(64),
	},
	permissions: [{ action: 'project.write', scope: { type: 'project', value: 'alpha' } }],
}
const success: EnrollDataAuthorityTargetResult = { ok: true, target: input.target, permissions: input.permissions }
const jsonHeaders = { 'content-type': 'application/json' }

function client(fetchImpl: FetchLike, options: Partial<HttpIamDataAuthorityProvisioningRpcOptions> = {}): HttpIamDataAuthorityProvisioningRpc {
	return new HttpIamDataAuthorityProvisioningRpc({ origin, fetch: fetchImpl, ...options })
}

async function expectUnavailable(operation: Promise<EnrollDataAuthorityTargetResult>, originalError?: unknown): Promise<void> {
	const error: unknown = await operation.then(() => null, (failure: unknown) => failure)
	expect(error).toBeInstanceOf(IamTransportError)
	if (!(error instanceof IamTransportError)) throw new Error('Expected provisioning transport failure')
	expect(error).not.toBe(originalError)
	expect(error.method).toBe('dataAuthorityProvisioning.enrollTarget')
	expect(error.message).toBe('iam unavailable: dataAuthorityProvisioning.enrollTarget')
	expect(error.cause).toBeUndefined()
	for (
		const sensitive of [
			caller.secret,
			caller.registrationId,
			dataServiceSecret,
			input.requestId,
			input.target.appId,
			input.publishedSource.sourceBindingId,
			origin,
		]
	) {
		expect(JSON.stringify(error)).not.toContain(sensitive)
		expect(error.stack).not.toContain(sensitive)
	}
}

describe('data authority provisioning private HTTP wire', () => {
	test('fixes the endpoint, sends only enrollment input and keeps the independent provisioner secret in fresh headers', async () => {
		const calls: { url: string; init: RequestInit }[] = []
		const rpc: IamDataAuthorityProvisioningRpc = client(async (url, init) => {
			calls.push({ url, init })
			return Response.json(success)
		}, { origin: `${origin}/` })
		expect(await rpc.enrollTarget(caller, input)).toEqual(success)
		const otherCaller = { registrationId: 'second-provisioner', secret: 'second-independent-provisioner-secret' }
		expect(await rpc.enrollTarget(otherCaller, input)).toEqual(success)
		const first = calls[0], second = calls[1]
		if (first === undefined || second === undefined) throw new Error('Missing provisioning requests')
		expect(first.url).toBe(`${origin}/data-authority-provisioning/enrollTarget`)
		expect(first.init.method).toBe('POST')
		expect(first.init.redirect).toBe('manual')
		expect(first.init.credentials).toBe('omit')
		expect(first.init.signal).toBeInstanceOf(AbortSignal)
		expect(Object.fromEntries(new Headers(first.init.headers))).toEqual({
			accept: 'application/json',
			authorization: `Bearer ${caller.secret}`,
			'content-type': 'application/json',
			'x-fabrika-data-provisioning-registration': caller.registrationId,
		})
		expect(JSON.parse(String(first.init.body))).toEqual(input)
		for (const field of ['caller', 'secret', 'sourceJwt', 'credential', 'session']) {
			expect(JSON.parse(String(first.init.body))).not.toHaveProperty(field)
		}
		expect(String(first.init.body)).not.toContain(caller.secret)
		expect(String(first.init.body)).not.toContain(dataServiceSecret)
		expect(first.init.headers).not.toBe(second.init.headers)
		expect(new Headers(second.init.headers).get('authorization')).toBe(`Bearer ${otherCaller.secret}`)
		expect(new Headers(second.init.headers).get('x-fabrika-data-provisioning-registration')).toBe(otherCaller.registrationId)
	})

	test('preserves every typed denial at the authoritative IAM HTTP status', async () => {
		const denials: { code: Extract<EnrollDataAuthorityTargetResult, { ok: false }>['code']; status: number }[] = [
			{ code: 'invalid_input', status: 400 },
			{ code: 'unauthenticated', status: 401 },
			{ code: 'forbidden', status: 403 },
			{ code: 'conflict', status: 409 },
			{ code: 'too_large', status: 413 },
			{ code: 'quota', status: 429 },
			{ code: 'unavailable', status: 503 },
		]
		for (const { code, status } of denials) {
			const result: EnrollDataAuthorityTargetResult = { ok: false, code }
			expect(await client(async () => Response.json(result, { status })).enrollTarget(caller, input)).toEqual(result)
		}
	})

	test('real IAM handler and SQL repositories enroll over a socket, preserve retries and refuse rebinding or foreign credentials', async () => {
		const harnessPath = new URL('../../../iam/src/__tests__/helpers/harness.ts', import.meta.url).pathname
		const handlerPath = new URL('../../../iam/src/data-authority-provisioning-http.ts', import.meta.url).pathname
		const useCasePath = new URL('../../../iam/src/data-authority-provisioning.ts', import.meta.url).pathname
		const sdkPath = new URL('../data-authority-provisioning-http.ts', import.meta.url).pathname
		const script = `
			import { deepStrictEqual, rejects } from 'node:assert'
			const { createHarness, TestSqlDatabase } = await import(${JSON.stringify(harnessPath)})
			const { handleDataAuthorityProvisioningHttp } = await import(${JSON.stringify(handlerPath)})
			const { createIamDataAuthorityProvisioningRpc } = await import(${JSON.stringify(useCasePath)})
			const { HttpIamDataAuthorityProvisioningRpc } = await import(${JSON.stringify(sdkPath)})
			const caller = ${JSON.stringify(caller)}
			const input = ${JSON.stringify(input)}
			const success = ${JSON.stringify(success)}
			const dataServiceSecret = ${JSON.stringify(dataServiceSecret)}
			const harness = createHarness()
			const db = new TestSqlDatabase(harness.sqlite)
			const registration = { registrationId: input.dataRegistrationId, secret: dataServiceSecret, appId: input.target.appId, environment: input.target.environment, sources: [{ app: input.target.appId, audience: input.target.appId }], targets: [], integrations: [], maxDispatchSeconds: 600, maxDispatchAttempts: 3 }
			const policy = { ...caller, dataRegistrationId: input.dataRegistrationId, publishedSource: input.publishedSource, appId: input.target.appId, environment: input.target.environment, constraintsDigest: input.target.constraintsDigest, sources: registration.sources, permissions: input.permissions }
			const env = { DB: db, REPOSITORIES: harness.repositories, HUMAN_EMAIL_DOMAINS: '[]', HUMAN_EMAILS: '[]', IAM_BOOTSTRAP_ADMINS: '[]', ADMIN_ORIGINS: '[]', ENVIRONMENT: 'local', ISSUER: 'http://localhost:18191', FABRIKA_IAM_SIGNING_KEYS: '', FABRIKA_IAM_PROVISIONING_KEY: '', OIDC_ENABLED: 'false', PASSWORD_ENABLED: 'true', DATA_AUTHORITY_CONFIG: JSON.stringify([registration]), DATA_AUTHORITY_PROVISIONING_CONFIG: JSON.stringify([policy]) }
			const requests = []
			const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: async request => {
				if (requests.length === 0) requests.push({ path: new URL(request.url).pathname, cookie: request.headers.get('cookie'), authorization: request.headers.get('authorization'), registration: request.headers.get('X-Fabrika-Data-Provisioning-Registration'), body: await request.clone().json() })
				return handleDataAuthorityProvisioningHttp(request, env)
			} })
			try {
				const rpc = new HttpIamDataAuthorityProvisioningRpc({ origin: server.url.origin })
				const shared = createIamDataAuthorityProvisioningRpc(env)
				deepStrictEqual(await rpc.enrollTarget(caller, input), success)
				deepStrictEqual(requests[0], { path: '/data-authority-provisioning/enrollTarget', cookie: null, authorization: 'Bearer ' + caller.secret, registration: caller.registrationId, body: input })
				const targets = () => db.prepare('SELECT * FROM iam_data_authority_targets').all().then(result => result.results)
				const receipts = () => db.prepare('SELECT * FROM iam_data_authority_enrollments').all().then(result => result.results)
				const rows = await targets()
				deepStrictEqual(rows.length, 1)
				deepStrictEqual(JSON.parse(rows[0].target_json), input.target)
				deepStrictEqual(JSON.parse(rows[0].permissions_json), input.permissions)
				deepStrictEqual(await shared.enrollTarget(caller, input), success)
				deepStrictEqual(await rpc.enrollTarget(caller, input), success)
				deepStrictEqual(await targets(), rows)
				deepStrictEqual((await receipts()).length, 1)
				deepStrictEqual(await rpc.enrollTarget(caller, { ...input, target: { ...input.target, revisionId: 'other-revision' } }), { ok: false, code: 'conflict' })
				deepStrictEqual(await rpc.enrollTarget(caller, { ...input, requestId: 'foreign-scope', permissions: [{ action: 'project.write', scope: { type: 'project', value: 'beta' } }] }), { ok: false, code: 'forbidden' })
				deepStrictEqual(await rpc.enrollTarget(caller, { ...input, publishedSource: { ...input.publishedSource, sourceBindingId: 'foreign-source' } }), { ok: false, code: 'forbidden' })
				for (const secret of [dataServiceSecret, 'generic-rpc-key', 'incorrect-provisioner-secret']) {
					deepStrictEqual(await rpc.enrollTarget({ ...caller, secret }, input), { ok: false, code: 'unauthenticated' })
				}
				deepStrictEqual(await rpc.enrollTarget({ ...caller, registrationId: 'foreign-provisioner' }, input), { ok: false, code: 'unauthenticated' })
				const endpoint = server.url.origin + '/data-authority-provisioning/enrollTarget'
				const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + caller.secret, 'X-Fabrika-Data-Provisioning-Registration': caller.registrationId }
				const unknownBody = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ ...input, caller }) })
				deepStrictEqual(unknownBody.status, 400)
				deepStrictEqual(await unknownBody.json(), { ok: false, code: 'invalid_input' })
				const bodyCredential = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...input, caller }) })
				deepStrictEqual(bodyCredential.status, 401)
				deepStrictEqual(await bodyCredential.json(), { ok: false, code: 'unauthenticated' })
				const oversized = await fetch(endpoint, { method: 'POST', headers, body: 'é'.repeat(33000) })
				deepStrictEqual(oversized.status, 413)
				deepStrictEqual(await oversized.json(), { ok: false, code: 'too_large' })
				env.DATA_AUTHORITY_PROVISIONING_CONFIG = '{'
				deepStrictEqual(await rpc.enrollTarget(caller, input), { ok: false, code: 'unavailable' })
				env.DATA_AUTHORITY_PROVISIONING_CONFIG = undefined
				await rejects(rpc.enrollTarget(caller, input), { name: 'IamTransportError', message: 'iam unavailable: dataAuthorityProvisioning.enrollTarget' })
				deepStrictEqual(await targets(), rows)
				deepStrictEqual((await receipts()).length, 1)
				console.log('ok')
			} finally { await server.stop(true); harness.sqlite.close() }
		`
		const process = Bun.spawn([Bun.which('bun') ?? 'bun', '--eval', script], { stdout: 'pipe', stderr: 'pipe' })
		const [stdout, stderr, exitCode] = await Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited])
		expect(stderr).toBe('')
		expect(exitCode).toBe(0)
		expect(stdout).toBe('ok\n')
	})
})

describe('data authority provisioning boundary admission', () => {
	test('refuses non-origin URLs and invalid deadlines without echoing operator credentials', () => {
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
		) expect(() => client(async () => Response.json(success), { origin: value })).toThrow('Invalid IAM data authority provisioning origin')
		for (const timeoutMs of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
			expect(() => client(async () => Response.json(success), { timeoutMs })).toThrow('Invalid IAM data authority provisioning timeout')
		}
	})

	test('accepts a canonical HTTPS origin with a port and 1 ms timeout', async () => {
		let endpoint = ''
		expect(
			await client(async (url) => {
				endpoint = url
				return Response.json(success)
			}, { origin: 'https://iam.test:8443/', timeoutMs: 1 }).enrollTarget(caller, input),
		).toEqual(success)
		expect(endpoint).toBe('https://iam.test:8443/data-authority-provisioning/enrollTarget')
	})

	test('parses callers, source coordinates, digests and concrete permissions before sending credentials', async () => {
		let calls = 0
		const rpc = client(async () => {
			calls++
			return Response.json(success)
		})
		for (const value of ['', '*', ' value', 'value\u0000', 'value\r\nheader', 'value with spaces', 'é', 'x'.repeat(2049)]) {
			await expectUnavailable(rpc.enrollTarget({ ...caller, registrationId: value }, input))
		}
		for (const secret of ['', ' secret', 'secret token', 'secret\u0000', 'secret\r\nheader', 'é', 'x'.repeat(2049)]) {
			await expectUnavailable(rpc.enrollTarget({ ...caller, secret }, input))
		}
		const extraCaller = { ...caller, debug: dataServiceSecret }
		await expectUnavailable(rpc.enrollTarget(extraCaller, input))
		for (const field of ['caller', 'secret', 'sourceJwt', 'credential', 'session', 'actorId', 'sources']) {
			const extraInput = { ...input, [field]: 'unexpected' }
			await expectUnavailable(rpc.enrollTarget(caller, extraInput))
		}
		await expectUnavailable(rpc.enrollTarget(caller, { ...input, publishedSource: { ...input.publishedSource, registrationSha256: 'invalid' } }))
		await expectUnavailable(rpc.enrollTarget(caller, { ...input, target: { ...input.target, constraintsDigest: 'invalid' } }))
		await expectUnavailable(rpc.enrollTarget(caller, { ...input, permissions: [] }))
		await expectUnavailable(rpc.enrollTarget(caller, { ...input, permissions: [{ action: 'project.*' }] }))
		await expectUnavailable(rpc.enrollTarget(caller, { ...input, permissions: [{ action: 'project.write', scope: { type: 'project', value: '*' } }] }))
		expect(calls).toBe(0)
	})

	test('caps actual UTF-8 request bytes at exactly 64 KiB and rejects oversized multibyte permissions before fetch', async () => {
		const base = { ...input, permissions: Array.from({ length: 64 }, () => ({ action: 'project.write', scope: { type: 'project', value: 'x' } })) }
		const remaining = 65_536 - new TextEncoder().encode(JSON.stringify(base)).byteLength
		const exact = {
			...base,
			permissions: base.permissions.map((permission, index) => ({
				...permission,
				scope: { ...permission.scope, value: permission.scope.value + 'x'.repeat(Math.floor(remaining / 64) + (index < remaining % 64 ? 1 : 0)) },
			})),
		}
		let calls = 0
		const rpc = client(async (_url, init) => {
			calls++
			expect(new TextEncoder().encode(String(init.body)).byteLength).toBe(65_536)
			return Response.json(success)
		})
		expect(await rpc.enrollTarget(caller, exact)).toEqual(success)
		const oversized = {
			...exact,
			permissions: exact.permissions.map((permission, index) => ({
				...permission,
				scope: { ...permission.scope, value: permission.scope.value + (index === 0 ? 'x' : '') },
			})),
		}
		await expectUnavailable(rpc.enrollTarget(caller, oversized))
		await expectUnavailable(rpc.enrollTarget(caller, {
			...base,
			permissions: base.permissions.map((permission) => ({ ...permission, scope: { ...permission.scope, value: 'é'.repeat(2048) } })),
		}))
		expect(calls).toBe(1)
	})
})

describe('data authority provisioning fail-closed responses', () => {
	test('rejects malformed results, unknown fields and non-concrete result permissions', async () => {
		for (
			const body of [
				null,
				[],
				{},
				{ ...success, ok: 'true' },
				{ ...success, target: undefined },
				{ ...success, permissions: [] },
				{ ...success, target: { ...input.target, constraintsDigest: 'invalid' } },
				{ ...success, target: { ...input.target, revisionId: '*', debug: caller.secret } },
				{ ...success, permissions: [{ action: 'project.*' }] },
				{ ...success, permissions: [{ action: 'project.write', scope: { type: 'project', value: '*' } }] },
				{ ...success, permissions: [{ action: 'project.write', extra: caller.secret }] },
				{ ...success, debug: caller.secret },
				{ ok: false },
				{ ok: false, code: 'not_configured' },
				{ ok: false, code: 'forbidden', debug: caller.secret },
			]
		) await expectUnavailable(client(async () => Response.json(body)).enrollTarget(caller, input))
	})

	test('refuses status/body mismatches, missing bodies and non-JSON content types', async () => {
		for (const status of [201, 400, 401, 403, 404, 409, 413, 429, 500, 503]) {
			await expectUnavailable(client(async () => Response.json(success, { status })).enrollTarget(caller, input))
		}
		for (const status of [200, 400, 500]) {
			await expectUnavailable(client(async () => Response.json({ ok: false, code: 'forbidden' }, { status })).enrollTarget(caller, input))
		}
		for (const body of [null, '', '{', `{"secret":"${caller.secret}"`]) {
			await expectUnavailable(client(async () => new Response(body, { headers: jsonHeaders })).enrollTarget(caller, input))
		}
		await expectUnavailable(client(async () => new Response(null, { status: 204 })).enrollTarget(caller, input))
		await expectUnavailable(client(async () => new Response(JSON.stringify(success))).enrollTarget(caller, input))
	})

	test('rejects invalid and truncated UTF-8 and preserves valid multibyte strings across chunks', async () => {
		const bytes = new TextEncoder().encode(JSON.stringify({ ...success, target: { ...input.target, datasetId: '~' } }))
		bytes[bytes.indexOf(126)] = 0xff
		for (const body of [bytes, new Uint8Array([0xe2, 0x82])]) {
			await expectUnavailable(client(async () => new Response(body, { headers: jsonHeaders })).enrollTarget(caller, input))
		}
		const unicode: EnrollDataAuthorityTargetResult = { ok: true, target: { ...input.target, datasetId: 'číslo-😀' }, permissions: input.permissions }
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const byte of new TextEncoder().encode(JSON.stringify(unicode))) controller.enqueue(new Uint8Array([byte]))
				controller.close()
			},
		})
		expect(await client(async () => new Response(stream, { headers: jsonHeaders })).enrollTarget(caller, input)).toEqual(unicode)
	})

	test('bounds actual response bytes regardless of Content-Length and cancels huge chunks', async () => {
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
			await expectUnavailable(client(async () => new Response(stream, { headers })).enrollTarget(caller, input))
			expect(canceled).toBe(true)
		}
		await expectUnavailable(client(async () => Response.json(success, { headers: { 'content-length': '65537' } })).enrollTarget(caller, input))
		const json = JSON.stringify(success)
		const exact = json + ' '.repeat(65_536 - new TextEncoder().encode(json).byteLength)
		expect(await client(async () => new Response(exact, { headers: jsonHeaders })).enrollTarget(caller, input)).toEqual(success)
		await expectUnavailable(client(async () => new Response(`${exact} `, { headers: jsonHeaders })).enrollTarget(caller, input))
	})

	test('returns only fresh fixed-label errors from contaminated exceptions and hostile getters', async () => {
		const contaminated = new IamTransportError(`${caller.secret} ${input.target.appId}`)
		Object.defineProperty(contaminated, 'message', {
			get() {
				throw new Error(caller.secret)
			},
		})
		for (const failure of [new Error(`${origin} ${caller.secret}`), contaminated]) {
			await expectUnavailable(
				client(async () => {
					throw failure
				}).enrollTarget(caller, input),
				failure,
			)
		}
		const badCaller = {
			...caller,
			get secret(): string {
				throw contaminated
			},
		}
		await expectUnavailable(client(async () => Response.json(success)).enrollTarget(badCaller, input), contaminated)
		const badInput = {
			...input,
			get requestId(): string {
				throw contaminated
			},
		}
		await expectUnavailable(client(async () => Response.json(success)).enrollTarget(caller, badInput), contaminated)
		const response = Response.json(success)
		Object.defineProperty(response, 'status', {
			get() {
				throw contaminated
			},
		})
		await expectUnavailable(client(async () => response).enrollTarget(caller, input), contaminated)
	})

	test('credential-bearing failures and response debug fields never reach logging', async () => {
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
					throw new Error(caller.secret)
				}).enrollTarget(caller, input),
			)
			await expectUnavailable(client(async () => Response.json({ ...success, debug: caller.secret })).enrollTarget(caller, input))
			for (const log of logs) expect(log).not.toHaveBeenCalled()
		} finally {
			for (const log of logs) log.mockRestore()
		}
	})

	test('rejects redirects even with valid result bodies and never forwards the provisioner secret to a redirect target', async () => {
		for (const status of [301, 302, 307, 308]) {
			await expectUnavailable(
				client(async () => Response.json(success, { status, headers: { location: 'https://other.test/capture' } })).enrollTarget(caller, input),
			)
		}
		const followed = Response.json(success)
		Object.defineProperty(followed, 'redirected', { value: true })
		await expectUnavailable(client(async () => followed).enrollTarget(caller, input))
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
			await expectUnavailable(new HttpIamDataAuthorityProvisioningRpc({ origin: iam.url.origin }).enrollTarget(caller, input))
			expect(received).toBe(0)
		} finally {
			await iam.stop(true)
			await target.stop(true)
		}
	})
})

describe('data authority provisioning whole-call cancellation', () => {
	test('default 5000 ms deadline includes a paused response body', async () => {
		let canceled = false
		const stream = new ReadableStream<Uint8Array>({
			cancel() {
				canceled = true
			},
		})
		const started = Date.now()
		await expectUnavailable(client(async () => new Response(stream, { headers: jsonHeaders })).enrollTarget(caller, input))
		expect(Date.now() - started).toBeGreaterThanOrEqual(4900)
		expect(canceled).toBe(true)
	}, 7000)

	test('10 ms deadline bounds fetch even when its implementation ignores abort', async () => {
		let signal: AbortSignal | null | undefined
		await expectUnavailable(
			client((_url, init) => {
				signal = init.signal
				return new Promise<Response>(() => {})
			}, { timeoutMs: 10 }).enrollTarget(caller, input),
		)
		expect(signal?.aborted).toBe(true)
	})

	test('10 ms deadline cancels the reader after a valid JSON value while EOF remains pending', async () => {
		let canceled = false
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(JSON.stringify(success)))
			},
			cancel() {
				canceled = true
			},
		})
		await expectUnavailable(client(async () => new Response(stream, { headers: jsonHeaders }), { timeoutMs: 10 }).enrollTarget(caller, input))
		expect(canceled).toBe(true)
	})

	test('constructor cancellation prevents dispatch and aborts pending fetch and body reads without exposing private reasons', async () => {
		let calls = 0
		await expectUnavailable(
			client(async () => {
				calls++
				return Response.json(success)
			}, {
				signal: AbortSignal.abort(new Error(caller.secret)),
			}).enrollTarget(caller, input),
		)
		expect(calls).toBe(0)
		const fetching = new AbortController()
		await expectUnavailable(
			client(() => {
				fetching.abort(new Error(caller.secret))
				return new Promise<Response>(() => {})
			}, { signal: fetching.signal }).enrollTarget(caller, input),
		)
		const reading = new AbortController()
		let canceled = false
		const stream = new ReadableStream<Uint8Array>({
			pull() {
				reading.abort(new Error(caller.secret))
			},
			cancel() {
				canceled = true
			},
		}, { highWaterMark: 0 })
		await expectUnavailable(client(async () => new Response(stream, { headers: jsonHeaders }), { signal: reading.signal }).enrollTarget(caller, input))
		expect(canceled).toBe(true)
	})
})
