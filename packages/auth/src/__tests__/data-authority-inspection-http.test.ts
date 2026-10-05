import {
	type InspectDataAuthorityEnrollmentInput,
	type InspectDataAuthorityEnrollmentResult,
	parseEnrollDataAuthorityInspectionTargetInput,
	parseEnrollDataAuthorityInspectionTargetResult,
	parseEnrollDataAuthorityTargetInput,
	parseEnrollDataAuthorityTargetResult,
	parseInspectDataAuthorityEnrollmentResult,
} from '@fabrika/auth-core'
import { expect, test } from 'bun:test'
import { HttpIamDataAuthorityInspectionRpc } from '../data-authority-inspection-http'
import { HttpIamDataAuthorityProvisioningRpc } from '../data-authority-provisioning-http'
import { type FetchLike, IamTransportError } from '../rpc-http'

const caller = { registrationId: 'private-inspector', secret: 'private-read-credential-must-not-escape' }
const input: InspectDataAuthorityEnrollmentInput = {
	dataRegistrationId: 'trusted-data',
	publishedSource: { sourceBindingId: 'source', registrationSha256: 'a'.repeat(64) },
	target: {
		appId: 'app',
		environment: 'preview',
		datasetId: 'dataset',
		revisionId: 'revision',
		actionId: 'action',
		constraintsDigest: 'b'.repeat(64),
	},
	source: { app: 'app', audience: 'app' },
}
const success: InspectDataAuthorityEnrollmentResult = {
	ok: true,
	enrollment: {
		registrationId: input.dataRegistrationId,
		appId: 'app',
		env: 'preview',
		datasetId: 'dataset',
		revisionId: 'revision',
		actionId: 'action',
		constraintsDigest: 'b'.repeat(64),
		actionModelDigest: 'c'.repeat(64),
		iamGeneration: 'd'.repeat(64),
		enrollmentKey: 'e'.repeat(64),
		enabled: true,
		publishedSource: input.publishedSource,
		source: input.source,
	},
}
function client(fetch: FetchLike, timeoutMs = 5000) {
	return new HttpIamDataAuthorityProvisioningRpc({ origin: 'https://iam.test/', fetch, timeoutMs })
}
async function unavailable(promise: Promise<unknown>) {
	let failure: unknown
	try {
		await promise
	} catch (error) {
		failure = error
	}
	expect(failure).toBeInstanceOf(IamTransportError)
	if (!(failure instanceof IamTransportError)) throw new Error('Expected bounded transport failure')
	expect(failure.method).toBe('dataAuthorityProvisioning.inspectEnrollment')
	expect(failure.message).toBe('iam unavailable: dataAuthorityProvisioning.inspectEnrollment')
	expect(JSON.stringify(failure)).not.toContain(caller.secret)
}

test('inspection uses the fixed private path, per-call headers and exact bounded request without browser credentials', async () => {
	const calls: { url: string; init: RequestInit }[] = []
	const rpc = client(async (url, init) => {
		calls.push({ url, init })
		return Response.json(success)
	})
	expect(await rpc.inspectEnrollment(caller, input)).toEqual(success)
	expect(calls).toHaveLength(1)
	const call = calls[0]
	if (call === undefined) throw new Error('Missing inspection request')
	expect(call.url).toBe('https://iam.test/data-authority-provisioning/inspectEnrollment')
	expect(call.init.method).toBe('POST')
	expect(call.init.redirect).toBe('manual')
	expect(call.init.credentials).toBe('omit')
	const headers = new Headers(call.init.headers)
	expect(headers.get('cookie')).toBeNull()
	expect(headers.get('authorization')).toBe(`Bearer ${caller.secret}`)
	expect(headers.get('X-Fabrika-Data-Provisioning-Registration')).toBe(caller.registrationId)
	const body: unknown = await new Request(call.url, call.init).json()
	expect(body).toEqual(input)
})

test('inspection preserves typed refusals only at their matching HTTP status', async () => {
	for (const [code, status] of Object.entries({ invalid_input: 400, unauthenticated: 401, forbidden: 403, too_large: 413, unavailable: 503 })) {
		const body = { ok: false, code }
		const parsed = parseInspectDataAuthorityEnrollmentResult(body)
		if (parsed === null) throw new Error('Invalid test refusal')
		expect(await client(async () => Response.json(body, { status })).inspectEnrollment(caller, input)).toEqual(
			parsed,
		)
		await unavailable(client(async () => Response.json(body)).inspectEnrollment(caller, input))
	}
})

test('malformed proof DTOs, credential-bearing exceptions and request proof pins are rejected', async () => {
	if (!success.ok) throw new Error('Missing proof')
	for (
		const enrollment of [[], { ...success.enrollment, enabled: false }, { ...success.enrollment, actionModelDigest: 'not-a-digest' }, {
			...success.enrollment,
			secret: caller.secret,
		}, { ...success.enrollment, source: [] }]
	) {
		await unavailable(client(async () => Response.json({ ok: true, enrollment })).inspectEnrollment(caller, input))
	}
	await unavailable(
		client(async () => {
			throw new Error(caller.secret)
		}).inspectEnrollment(caller, input),
	)
	let fetches = 0
	const rpc = client(async () => {
		fetches++
		return Response.json(success)
	})
	const pinned = { ...input, actionModelDigest: 'c'.repeat(64) }
	await unavailable(rpc.inspectEnrollment(caller, pinned))
	await unavailable(rpc.inspectEnrollment({ ...caller, secret: 'line\nbreak' }, input))
	expect(fetches).toBe(0)
})

test('inspection cancels oversized/invalid UTF-8 bodies and rejects redirects and non-JSON/status mismatches', async () => {
	let canceled = false
	const stream = new ReadableStream<Uint8Array>({
		pull(controller) {
			controller.enqueue(new Uint8Array(65537))
		},
		cancel() {
			canceled = true
		},
	})
	await unavailable(client(async () => new Response(stream, { headers: { 'content-type': 'application/json' } })).inspectEnrollment(caller, input))
	expect(canceled).toBe(true)
	await unavailable(
		client(async () => new Response(new Uint8Array([0xff]), { headers: { 'content-type': 'application/json' } })).inspectEnrollment(caller, input),
	)
	await unavailable(client(async () => Response.json(success, { status: 403 })).inspectEnrollment(caller, input))
	await unavailable(
		client(async () => Response.json(success, { status: 302, headers: { location: 'https://foreign.test/' } })).inspectEnrollment(caller, input),
	)
	await unavailable(client(async () => new Response(JSON.stringify(success))).inspectEnrollment(caller, input))
})

test('inspection deadline bounds stalled fetch and body reads, including implementations that ignore abort', async () => {
	await unavailable(client(async () => new Promise<Response>(() => {}), 10).inspectEnrollment(caller, input))
	let canceled = false
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(JSON.stringify(success)))
		},
		cancel() {
			canceled = true
		},
	})
	await unavailable(client(async () => new Response(stream, { headers: { 'content-type': 'application/json' } }), 10).inspectEnrollment(caller, input))
	expect(canceled).toBe(true)
	const controller = new AbortController()
	controller.abort(new Error(caller.secret))
	let called = false
	const rpc = new HttpIamDataAuthorityProvisioningRpc({
		origin: 'https://iam.test',
		signal: controller.signal,
		fetch: async () => {
			called = true
			return Response.json(success)
		},
	})
	await unavailable(rpc.inspectEnrollment(caller, input))
	expect(called).toBe(false)
})

test('trusted enrollment metadata is parsed and carried intact across the shared private transport', async () => {
	const enrollment = {
		requestId: 'trusted-compiler',
		dataRegistrationId: input.dataRegistrationId,
		publishedSource: input.publishedSource,
		target: input.target,
		permissions: [{ action: 'read' }],
		metadata: { actionModelDigest: 'c'.repeat(64) },
	}
	const receipt = { ok: true, target: enrollment.target, permissions: enrollment.permissions, metadata: enrollment.metadata }
	const parsed = parseEnrollDataAuthorityTargetResult(receipt)
	if (parsed === null) throw new Error('Invalid test receipt')
	const bodies: unknown[] = []
	const rpc = client(async (url, init) => {
		bodies.push(await new Request(url, init).json())
		return Response.json(receipt)
	})
	expect(await rpc.enrollTarget(caller, enrollment)).toEqual(parsed)
	expect(bodies).toEqual([enrollment])
	for (const metadata of [null, [], {}, { actionModelDigest: 'invalid' }, { actionModelDigest: 'c'.repeat(64), extra: true }]) {
		expect(parseEnrollDataAuthorityTargetInput({ ...enrollment, metadata })).toBeNull()
		expect(parseEnrollDataAuthorityTargetResult({ ...receipt, metadata })).toBeNull()
	}
})

test('the inspection-only HTTP client has a separate path/header and no provisioning methods', async () => {
	const calls: { url: string; init: RequestInit }[] = []
	const rpc = new HttpIamDataAuthorityInspectionRpc({
		origin: 'https://iam.test',
		fetch: async (url, init) => {
			calls.push({ url, init })
			return Response.json(success)
		},
	})
	expect(Object.getOwnPropertyNames(HttpIamDataAuthorityInspectionRpc.prototype).sort()).toEqual(['constructor', 'inspectEnrollment'])
	expect(await rpc.inspectEnrollment(caller, input)).toEqual(success)
	const call = calls[0]
	if (call === undefined) throw new Error('Missing narrow request')
	expect(call.url).toBe('https://iam.test/data-authority-inspection/inspectEnrollment')
	expect(new Headers(call.init.headers).get('X-Fabrika-Data-Inspection-Registration')).toBe(caller.registrationId)
	expect(new Headers(call.init.headers).get('X-Fabrika-Data-Provisioning-Registration')).toBeNull()
	expect(new Headers(call.init.headers).get('authorization')).toBe(`Bearer ${caller.secret}`)
	const unavailable = new HttpIamDataAuthorityInspectionRpc({
		origin: 'https://iam.test',
		fetch: async () => Response.json({ ok: true, enrollment: [] }),
	})
	await expect(unavailable.inspectEnrollment(caller, input)).rejects.toMatchObject({
		method: 'dataAuthorityInspection.inspectEnrollment',
		message: 'iam unavailable: dataAuthorityInspection.inspectEnrollment',
	})
})

test('automatic admission transports only the immutable exact request and parses authoritative enrollment results', async () => {
	const request = { requestId: 'exact-admission', inspectionRegistrationId: caller.registrationId, exactInput: input }
	const parsed = parseEnrollDataAuthorityInspectionTargetResult(success)
	if (parsed === null) throw new Error('Missing admission response')
	const calls: { url: string; init: RequestInit }[] = []
	const rpc = client(async (url, init) => {
		calls.push({ url, init })
		return Response.json(success)
	})
	expect(await rpc.enrollInspectionTarget(caller, request)).toEqual(parsed)
	const call = calls[0]
	if (call === undefined) throw new Error('Missing admission request')
	expect(call.url).toBe('https://iam.test/data-authority-provisioning/enrollInspectionTarget')
	const body: unknown = await new Request(call.url, call.init).json()
	expect(body).toEqual(request)
	for (
		const value of [[], { ...request, metadata: { actionModelDigest: 'c'.repeat(64) } }, { ...request, exactInput: [] }, {
			...request,
			inspectionRegistrationId: '*',
		}]
	) {
		expect(parseEnrollDataAuthorityInspectionTargetInput(value)).toBeNull()
	}
	expect(parseEnrollDataAuthorityInspectionTargetResult({ ...success, extra: caller.secret })).toBeNull()
})
