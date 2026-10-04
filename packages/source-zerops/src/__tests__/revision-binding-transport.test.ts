import { expect, test } from 'bun:test'
import {
	parseSourceRevisionEnrollmentInput,
	parseSourceRevisionEnrollmentReceipt,
	SOURCE_REVISION_BINDING_MIGRATIONS,
	SOURCE_REVISION_ENROLL_MAX_BYTES,
	SqlSourceRevisionBindings,
} from '../revision-binding'
import {
	attachSourceRevisionEnrollment,
	createSourceRevisionEnrollmentHandler,
	HttpSourceRevisionEnrollmentClient,
	SOURCE_REVISION_ENROLL_PATH,
} from '../revision-binding-transport'
import { SourceTestDatabase } from './mutation-database'
import { revisionCeiling, revisionInput } from './revision-binding-fixture'

const provisioningKey = 'private-provisioning-key'.repeat(3)
const mutationRpcKey = 'ordinary-mutation-key'.repeat(3)
const receipt = parseSourceRevisionEnrollmentReceipt({ version: 1, ...revisionInput, ceilingSha256: '0'.repeat(64) })
function request(body: BodyInit = JSON.stringify(revisionInput), key = provisioningKey) {
	return new Request(`http://source.test${SOURCE_REVISION_ENROLL_PATH}`, {
		method: 'POST',
		headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
		body,
	})
}

test('a real private Bun enrollment endpoint uses a separate broker credential and durable retry receipts', async () => {
	const db = new SourceTestDatabase()
	for (const migration of SOURCE_REVISION_BINDING_MIGRATIONS) for (const sql of migration.statements) await db.prepare(sql).run()
	const enrollment = new SqlSourceRevisionBindings({ db, provider: 'zerops', ceilings: () => [revisionCeiling] })
	const source = attachSourceRevisionEnrollment({ fetch: async () => new Response('existing Source route', { status: 404 }) }, {
		enrollment,
		provisioningKey,
		mutationRpcKey,
	})
	const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: req => source.fetch(req) })
	try {
		const baseUrl = `http://127.0.0.1:${server.port}`
		const client = new HttpSourceRevisionEnrollmentClient({ baseUrl, provisioningKey })
		const first = await client.enrollRevision(revisionInput)
		expect(await client.enrollRevision(revisionInput)).toEqual(first)
		let loseResponse = true
		let attempts = 0
		const lossy = new HttpSourceRevisionEnrollmentClient({
			baseUrl,
			provisioningKey,
			fetch: async (url, init) => {
				attempts++
				const result = await fetch(url, init)
				if (loseResponse) {
					loseResponse = false
					await result.body?.cancel()
					throw new Error(`lost response ${provisioningKey}`)
				}
				return result
			},
		})
		await expect(lossy.enrollRevision(revisionInput)).rejects.toThrow('unavailable')
		expect(attempts).toBe(1)
		expect(await lossy.enrollRevision(revisionInput)).toEqual(first)
		expect(attempts).toBe(2)
		expect(Object.isFrozen(first)).toBe(true)
		expect(Object.isFrozen(first.source)).toBe(true)
		expect(Object.isFrozen(first.modelPaths)).toBe(true)
		const ordinary = new HttpSourceRevisionEnrollmentClient({ baseUrl, provisioningKey: mutationRpcKey })
		await expect(ordinary.enrollRevision(revisionInput)).rejects.toThrow('forbidden')
		await expect(client.enrollRevision({ ...revisionInput, compiledFilesSha256: '1'.repeat(64) })).rejects.toThrow('conflict')
		expect((await fetch(`${baseUrl}/ordinary-route`)).status).toBe(404)
		expect(db.sqlite.query('SELECT enrollment_id FROM source_revision_bindings').all()).toHaveLength(1)
	} finally {
		await server.stop(true)
		db.sqlite.close()
	}
})

test('the enrollment handler rejects ordinary credentials, closed-schema violations, invalid UTF-8 and actual streamed byte overflow', async () => {
	let calls = 0
	const handler = createSourceRevisionEnrollmentHandler({
		provisioningKey,
		mutationRpcKey,
		enrollment: {
			enrollRevision: async () => {
				calls++
				return receipt
			},
		},
	})
	expect(() =>
		createSourceRevisionEnrollmentHandler({ provisioningKey, mutationRpcKey: provisioningKey, enrollment: { enrollRevision: async () => receipt } })
	).toThrow('separate')
	expect((await handler(request(undefined, mutationRpcKey))).status).toBe(401)
	expect((await handler(request(JSON.stringify({ ...revisionInput, extra: true })))).status).toBe(400)
	expect((await handler(request(new Uint8Array([0xff, 0xfe])))).status).toBe(400)
	const multibyte = JSON.stringify({ ...revisionInput, extra: '界'.repeat(25_000) })
	expect(multibyte.length).toBeLessThan(SOURCE_REVISION_ENROLL_MAX_BYTES)
	expect(new TextEncoder().encode(multibyte).byteLength).toBeGreaterThan(SOURCE_REVISION_ENROLL_MAX_BYTES)
	let cancelled = false
	const stream = new ReadableStream<Uint8Array>({
		pull: controller => controller.enqueue(new TextEncoder().encode(multibyte)),
		cancel: () => {
			cancelled = true
		},
	})
	expect((await handler(request(stream))).status).toBe(400)
	expect(cancelled).toBe(true)
	expect(calls).toBe(0)
	expect(() => parseSourceRevisionEnrollmentInput({ ...revisionInput, extra: true })).toThrow()
})

test('the five-second maximum covers request body, enrollment and the client response body, even when a collaborator ignores cancellation', async () => {
	const stalled = new Promise<never>(() => {})
	const handler = createSourceRevisionEnrollmentHandler({
		provisioningKey,
		mutationRpcKey,
		timeoutMs: 20,
		enrollment: { enrollRevision: () => stalled },
	})
	expect((await handler(request())).status).toBe(503)
	const bodyHandler = createSourceRevisionEnrollmentHandler({
		provisioningKey,
		mutationRpcKey,
		timeoutMs: 20,
		enrollment: { enrollRevision: async () => receipt },
	})
	const stalledBody = new ReadableStream<Uint8Array>({ pull: () => stalled })
	expect((await bodyHandler(request(stalledBody))).status).toBe(503)
	const fetchClient = new HttpSourceRevisionEnrollmentClient({ baseUrl: 'http://source.test', provisioningKey, timeoutMs: 20, fetch: () => stalled })
	await expect(fetchClient.enrollRevision(revisionInput)).rejects.toThrow('unavailable')
	const streamClient = new HttpSourceRevisionEnrollmentClient({
		baseUrl: 'http://source.test',
		provisioningKey,
		timeoutMs: 20,
		fetch: async () => new Response(new ReadableStream({ pull: () => stalled })),
	})
	await expect(streamClient.enrollRevision(revisionInput)).rejects.toThrow('unavailable')
	expect(() => new HttpSourceRevisionEnrollmentClient({ baseUrl: 'http://source.test', provisioningKey, timeoutMs: 5001 })).toThrow('deadline')
})

test('the client refuses redirects, fabricated receipts, invalid UTF-8, overflow and already-cancelled requests without a retry', async () => {
	for (
		const response of [
			new Response('', { status: 302, headers: { location: 'https://foreign.test' } }),
			Response.json({ ...receipt, modelDigest: '1'.repeat(64) }),
			Response.json({ ...receipt, extra: true }),
			new Response(new Uint8Array([0xff])),
			new Response(' '.repeat(SOURCE_REVISION_ENROLL_MAX_BYTES + 1)),
		]
	) {
		let calls = 0
		const client = new HttpSourceRevisionEnrollmentClient({
			baseUrl: 'http://source.test',
			provisioningKey,
			fetch: async (_url, init) => {
				calls++
				expect(init?.redirect).toBe('manual')
				return response
			},
		})
		await expect(client.enrollRevision(revisionInput)).rejects.toThrow()
		expect(calls).toBe(1)
	}
	let calls = 0
	const client = new HttpSourceRevisionEnrollmentClient({
		baseUrl: 'http://source.test',
		provisioningKey,
		fetch: async () => {
			calls++
			return Response.json(receipt)
		},
	})
	await expect(client.enrollRevision(revisionInput, AbortSignal.abort())).rejects.toThrow('unavailable')
	expect(calls).toBe(0)
})
