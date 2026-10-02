import { describe, expect, test } from 'bun:test'
import type { DelegateAccessInput, DelegateAccessResult, FetchLike, HttpIamDelegationRpcOptions, IamDelegationRpc } from '..'
import { HttpIamDelegationRpc, HttpIamRpc, IamTransportError } from '..'

const origin = 'http://iam:3000'
const delegationKey = 'delegation-transport-secret'
const input: DelegateAccessInput = {
	sourceApp: 'builder',
	credential: 'verified-proxy-injected-source-jwt',
	targetApp: 'control',
	resource: 'https://control.test/builder',
	permissions: [{ action: 'deploy.trigger', scope: { type: 'app', value: 'alpha' } }],
	targets: [{ action: 'deploy.trigger', target: { appId: 'alpha', env: 'stage' } }],
	requestId: 'request-1',
}
const success: DelegateAccessResult = { ok: true, token: 'target-resource-jwt', expiresAt: 400, delegationId: 'delegation-1' }

function client(fetchImpl: FetchLike, options: Partial<HttpIamDelegationRpcOptions> = {}): HttpIamDelegationRpc {
	return new HttpIamDelegationRpc({ origin, delegationKey, fetch: fetchImpl, ...options })
}

async function expectUnavailable(operation: Promise<DelegateAccessResult>): Promise<void> {
	const failure: unknown = await operation.then(() => null, (error: unknown) => error)
	expect(failure).toBeInstanceOf(IamTransportError)
	if (!(failure instanceof IamTransportError)) throw new Error('expected transport failure')
	expect(failure.message).toBe('iam unavailable: delegateAccess')
	expect(failure.method).toBe('delegateAccess')
	expect(failure.cause).toBeUndefined()
	expect(JSON.stringify(failure)).not.toContain(delegationKey)
	expect(JSON.stringify(failure)).not.toContain(input.credential)
	expect(failure.stack).not.toContain(origin)
}

describe('delegation HTTP wire', () => {
	test('uses the pinned private endpoint and separate key, sends source evidence only in JSON, returns target evidence', async () => {
		const calls: { url: string; init: RequestInit }[] = []
		const rpc: IamDelegationRpc = client(async (url, init) => {
			calls.push({ url, init })
			return Response.json(success)
		}, { origin: `${origin}/` })
		const assertedActor = { ...input, actorId: 'untrusted-actor' }
		expect(await rpc.delegateAccess(assertedActor)).toEqual(success)
		expect(calls).toHaveLength(1)
		const call = calls[0]
		if (call === undefined) throw new Error('request missing')
		expect(call.url).toBe(`${origin}/delegation/delegateAccess`)
		expect(new URL(call.url).search).toBe('')
		expect(call.init.method).toBe('POST')
		expect(call.init.redirect).toBe('manual')
		expect(call.init.credentials).toBe('omit')
		expect(call.init.signal).toBeInstanceOf(AbortSignal)
		expect(Object.fromEntries(new Headers(call.init.headers))).toEqual({
			accept: 'application/json',
			authorization: `Bearer ${delegationKey}`,
			'content-type': 'application/json',
		})
		expect(JSON.parse(String(call.init.body))).toEqual(input)
		expect(call.url).not.toContain(input.credential)
		expect(new Headers(call.init.headers).get('authorization')).not.toContain(input.credential)
	})

	test('all frozen decided denials remain ordinary results', async () => {
		const denials: DelegateAccessResult[] = [
			{ ok: false, reason: 'invalid_token' },
			{ ok: false, reason: 'not_allowed' },
			{ ok: false, reason: 'invalid_input' },
			{ ok: false, reason: 'authority_lost' },
		]
		for (const result of denials) {
			expect(await client(async () => Response.json(result)).delegateAccess(input)).toEqual(result)
		}
	})

	test('native and delegation clients use independent keys and paths at the same configured origin', async () => {
		const calls: { url: string; authorization: string | null }[] = []
		const fetchImpl: FetchLike = async (url, init) => {
			calls.push({ url, authorization: new Headers(init.headers).get('authorization') })
			return Response.json(url.endsWith('/rpc/mintToken') ? { ok: true, token: 'native-jwt', expiresAt: 400 } : success)
		}
		const native = new HttpIamRpc({ origin, key: 'native-rpc-secret', fetch: fetchImpl })
		expect(await native.mintToken({ app: 'builder', session: 'session', requestId: 'native-1' })).toEqual({
			ok: true,
			token: 'native-jwt',
			expiresAt: 400,
		})
		expect(await client(fetchImpl).delegateAccess(input)).toEqual(success)
		expect(calls).toEqual([
			{ url: `${origin}/rpc/mintToken`, authorization: 'Bearer native-rpc-secret' },
			{ url: `${origin}/delegation/delegateAccess`, authorization: `Bearer ${delegationKey}` },
		])
	})
})

describe('delegation configuration admission', () => {
	test('rejects userinfo, paths, queries, fragments and non-HTTP origins before dispatch', () => {
		let calls = 0
		const fetchImpl: FetchLike = async () => {
			calls++
			return Response.json(success)
		}
		for (
			const value of [
				'',
				'not a URL',
				'//iam:3000',
				'ftp://iam:3000',
				`http://user:${delegationKey}@iam:3000`,
				'http://@iam:3000',
				`${origin}/rpc`,
				`${origin}/a/..`,
				`${origin}?key=${delegationKey}`,
				`${origin}/?`,
				`${origin}/#`,
				`${origin}#fragment`,
				'http://iam:3000\\other',
				` ${origin}`,
			]
		) {
			expect(() => client(fetchImpl, { origin: value })).toThrow('Invalid IAM delegation origin')
		}
		expect(calls).toBe(0)
	})

	test('accepts HTTPS origins with ports and pins their endpoint', async () => {
		let endpoint = ''
		const rpc = client(async (url) => {
			endpoint = url
			return Response.json(success)
		}, { origin: 'https://iam.test:8443/' })
		expect(await rpc.delegateAccess(input)).toEqual(success)
		expect(endpoint).toBe('https://iam.test:8443/delegation/delegateAccess')
	})

	test('rejects invalid keys and deadlines without exposing their values', () => {
		for (const key of ['', ' secret', 'secret\r\nheader', 'secret token', 'é', 's'.repeat(8193)]) {
			expect(() => client(async () => Response.json(success), { delegationKey: key })).toThrow('Invalid IAM delegation key')
		}
		for (const timeoutMs of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
			expect(() => client(async () => Response.json(success), { timeoutMs })).toThrow('Invalid IAM delegation timeout')
		}
	})
})

describe('delegation unavailable failures', () => {
	test('malformed success, malformed ok and unknown reasons are unavailable, never policy decisions', async () => {
		for (
			const body of [
				null,
				[],
				{},
				{ ...success, ok: 'true' },
				{ ...success, ok: 1 },
				{ ...success, token: '' },
				{ ...success, delegationId: undefined },
				{ ...success, expiresAt: 0 },
				{ ...success, expiresAt: 1.5 },
				{ ...success, token: 't'.repeat(32769) },
				{ ok: false },
				{ ok: false, reason: 'new_unknown_reason' },
				{ ok: false, reason: 1 },
			]
		) await expectUnavailable(client(async () => Response.json(body)).delegateAccess(input))
	})

	test('invalid JSON, empty bodies and invalid UTF-8 are unavailable', async () => {
		const bytes = new TextEncoder().encode(JSON.stringify({ ...success, token: '~' }))
		bytes[bytes.indexOf(126)] = 0xff
		for (const body of [null, '', `{"ok":true,"token":"${input.credential}"`, bytes]) {
			await expectUnavailable(client(async () => new Response(body)).delegateAccess(input))
		}
	})

	test('HTTP errors and redirects discard sensitive response bodies', async () => {
		for (const status of [201, 204, 301, 302, 307, 308, 400, 401, 403, 404, 413, 500, 503]) {
			let calls = 0
			const rpc = client(async () => {
				calls++
				return new Response(status === 204 ? null : `${delegationKey} ${input.credential}`, { status, headers: { location: 'https://other.test/token' } })
			})
			await expectUnavailable(rpc.delegateAccess(input))
			expect(calls).toBe(1)
		}
	})

	test('network exceptions are sanitized', async () => {
		await expectUnavailable(
			client(async () => {
				throw new Error(`${origin} ${delegationKey} ${input.credential}`)
			}).delegateAccess(input),
		)
	})

	test('the global fetch refuses to forward either credential through a cross-origin redirect', async () => {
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
			const rpc = new HttpIamDelegationRpc({ origin: iam.url.origin, delegationKey })
			await expectUnavailable(rpc.delegateAccess(input))
			expect(received).toBe(0)
		} finally {
			await iam.stop(true)
			await target.stop(true)
		}
	})
})

describe('delegation body bounds and cancellation', () => {
	test('bounds actual streamed response bytes even with an absent or incorrect Content-Length', async () => {
		const json = JSON.stringify({ ...success, padding: 'é'.repeat(33_000) })
		const headerOptions: HeadersInit[] = [{}, { 'content-length': '10' }]
		for (const headers of headerOptions) {
			let canceled = false
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode(json))
				},
				cancel() {
					canceled = true
				},
			})
			await expectUnavailable(client(async () => new Response(body, { headers })).delegateAccess(input))
			expect(canceled).toBe(true)
		}
	})

	test('rejects an advertised oversized response before reading and accepts the exact 64 KiB boundary', async () => {
		await expectUnavailable(client(async () => Response.json(success, { headers: { 'content-length': '65537' } })).delegateAccess(input))
		const base = JSON.stringify({ ...success, padding: '' })
		const exact = JSON.stringify({ ...success, padding: 'x'.repeat(65_536 - new TextEncoder().encode(base).byteLength) })
		expect(new TextEncoder().encode(exact).byteLength).toBe(65_536)
		expect(await client(async () => new Response(exact)).delegateAccess(input)).toEqual(success)
	})

	test('rejects oversized UTF-8 request bodies and invalid input before sending credentials', async () => {
		let calls = 0
		const rpc = client(async () => {
			calls++
			return Response.json(success)
		})
		await expectUnavailable(rpc.delegateAccess({ ...input, credential: 'é'.repeat(32768) }))
		await expectUnavailable(rpc.delegateAccess({ ...input, targets: [] }))
		expect(calls).toBe(0)
	})

	test('deadline aborts a pending fetch and never exposes the underlying abort reason', async () => {
		const rpc = client((_url, init) =>
			new Promise((_resolve, reject) => {
				init.signal?.addEventListener('abort', () => reject(new Error(`${delegationKey} ${input.credential}`)), { once: true })
			}), { timeoutMs: 20 })
		await expectUnavailable(rpc.delegateAccess(input))
	})

	test('the deadline includes a stalled response body and cancels its reader', async () => {
		let canceled = false
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('{"ok":'))
			},
			cancel() {
				canceled = true
			},
		})
		await expectUnavailable(client(async () => new Response(body), { timeoutMs: 20 }).delegateAccess(input))
		expect(canceled).toBe(true)
	})

	test('pre-aborted caller signals prevent dispatch', async () => {
		let calls = 0
		await expectUnavailable(
			client(async () => {
				calls++
				return Response.json(success)
			}, {
				signal: AbortSignal.abort(new Error(input.credential)),
			}).delegateAccess(input),
		)
		expect(calls).toBe(0)
	})

	test('caller cancellation aborts an in-flight fetch', async () => {
		const controller = new AbortController()
		const rpc = client((_url, init) =>
			new Promise((_resolve, reject) => {
				init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
				controller.abort(new Error(delegationKey))
			}), { signal: controller.signal })
		await expectUnavailable(rpc.delegateAccess(input))
	})

	test('caller cancellation also releases a stalled response reader', async () => {
		const controller = new AbortController()
		let canceled = false
		const body = new ReadableStream<Uint8Array>({
			pull() {
				controller.abort(new Error(input.credential))
			},
			cancel() {
				canceled = true
			},
		}, { highWaterMark: 0 })
		await expectUnavailable(client(async () => new Response(body), { signal: controller.signal }).delegateAccess(input))
		expect(canceled).toBe(true)
	})
})
