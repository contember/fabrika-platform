import { ZEROPS_PREPARED_ARTIFACT_RESPONSE_MAX_BYTES } from '@fabrika/source-zerops/prepared-transport'
import { expect, test } from 'bun:test'
import { z } from 'zod'
import { renderYaml } from '../../provider-zerops/src/compile'
import { compileFabrikaManifest, createZeropsArtifactSourceDescriptor } from '../../provider-zerops/src/manifest'
import { finalizeZeropsRuntimePlacement } from '../../provider-zerops/src/runtime-placement'
import { parseZeropsPublishedRuntimeRegistration } from '../../source-zerops/src/published-runtime'
import type { HostedZeropsPublishedArtifacts } from './hosted-zerops-published-artifacts'
import {
	createHostedPublishedDeploymentHttpResolver,
	createHostedZeropsPublishedArtifactsHttp,
	createHostedZeropsPublishedRegistrationClient,
	HOSTED_ZEROPS_PUBLISHED_ARTIFACTS_PATH,
} from './hosted-zerops-published-transport'

const readKey = 'private-builder-published-read-key-32-bytes'
const prepareKey = 'private-builder-published-prepare-key-32-bytes'
const runId = '019a042c-1122-7000-8000-000000000008'
async function fixture(largeRegistration = false) {
	const { allocation, config, setups } = await import('../../provider-zerops/src/__tests__/runtime-placement-fixture')
	const yaml = renderYaml({ zerops: setups })
	const descriptorContents = largeRegistration
		? `${yaml}\n#${'\t'.repeat(256 * 1024 - new TextEncoder().encode(yaml).byteLength - 2)}`
		: yaml
	const descriptor = await createZeropsArtifactSourceDescriptor(descriptorContents)
	const migrationContents = largeRegistration ? `/*${'\u0001'.repeat(256 * 1024 - 4)}*/` : 'SELECT 1;'
	const binding = finalizeZeropsRuntimePlacement(allocation, { commitSha: 'a'.repeat(40), sourceDescriptorSha256: descriptor.sha256 })
	const manifest = compileFabrikaManifest(config, 'preview', descriptor, binding)
	const sourceIdentity = { kind: 'published', commitSha: binding.commitSha } satisfies Parameters<
		HostedZeropsPublishedArtifacts['resolveRegistration']
	>[0]
	const allocationSha256 = binding.runtimeRoles.allocationSha256
	const registration = parseZeropsPublishedRuntimeRegistration({
		manifest,
		sourceGeneration: 'c'.repeat(64),
		preparedSourceIdentity: {
			kind: 'preview',
			revisionId: binding.runtimeRoles.revisionId,
			compilationDigest: 'd'.repeat(64),
			preparedArtifactSha256: 'a'.repeat(64),
		},
		registration: {
			placement: binding,
			schema: null,
			datasetId: 'dataset1',
			generation: 'e'.repeat(64),
			executionFence: 1,
			definitionSha256: 'f'.repeat(64),
			migration: {
				path: 'migrations/0001.sql',
				contents: migrationContents,
				sha256: new Bun.CryptoHasher('sha256').update(migrationContents).digest('hex'),
			},
			files: { trusted: [{ path: 'trusted.ts', sha256: 'a'.repeat(64) }], generated: [{ path: 'generated.ts', sha256: 'b'.repeat(64) }] },
			privateSourceBinding: { connectionId: 'connection1', installationId: 1 },
		},
	})

	let reads = 0, prepares = 0
	const artifacts: HostedZeropsPublishedArtifacts = {
		async prepare(input) {
			expect(input.runId).toBe(runId)
			input.signal.throwIfAborted()
			prepares++
			return registration
		},
		async resolveRegistration(identity, digest, signal) {
			expect(identity).toEqual(sourceIdentity)
			expect(digest).toBe(allocationSha256)
			signal.throwIfAborted()
			reads++
			return registration
		},
	}
	const handler = createHostedZeropsPublishedArtifactsHttp({ artifacts, readKey, prepareKey, forbiddenKeys: ['compiler-key-'.repeat(3)] })
	const request = (action: string, key: string, body: unknown) =>
		new Request(`http://builder${HOSTED_ZEROPS_PUBLISHED_ARTIFACTS_PATH}/${action}`, {
			method: 'POST',
			headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
			body: JSON.stringify(body),
		})
	return { handler, artifacts, request, binding, registration, sourceIdentity, allocationSha256, counts: () => ({ reads, prepares }) }
}

test('private published loader and run-only prepare use separate keys and explicit null schema on the wire', async () => {
	const h = await fixture()
	const { sourceIdentity, allocationSha256 } = h
	const client = createHostedZeropsPublishedRegistrationClient({
		origin: 'http://builder',
		key: readKey,
		fetch: (input, init) => h.handler.fetch(new Request(input, init)),
	})
	const result = await client.resolveRegistration(sourceIdentity, allocationSha256, new AbortController().signal)
	expect(result.registration.schema).toBeUndefined()
	const loaded = await h.handler.fetch(h.request('registration', readKey, { sourceIdentity, allocationSha256 }))
	expect(await loaded.json()).toMatchObject({ result: { registration: { schema: null } } })
	const response = await h.handler.fetch(h.request('prepare', prepareKey, { runId }))
	expect(response.status).toBe(200)
	expect(response.headers.get('cache-control')).toBe('no-store')
	expect(await response.json()).toMatchObject({ result: { registration: { schema: null } } })
	expect(h.counts()).toEqual({ reads: 2, prepares: 1 })
})

test('read credentials cannot prepare; compiler keys, extra fields and preview identities refuse before custody access', async () => {
	const h = await fixture()
	const { sourceIdentity, allocationSha256, binding } = h
	for (
		const request of [
			h.request('prepare', readKey, { runId }),
			h.request('registration', prepareKey, { sourceIdentity, allocationSha256 }),
			h.request('prepare', 'compiler-key-'.repeat(3), { runId }),
		]
	) {
		expect((await h.handler.fetch(request)).status).toBe(403)
	}
	for (
		const request of [
			h.request('prepare', prepareKey, { runId, commitSha: binding.commitSha }),
			h.request('registration', readKey, { sourceIdentity, allocationSha256, paths: ['private.ts'] }),
			h.request('registration', readKey, { sourceIdentity: { ...sourceIdentity, kind: 'preview' }, allocationSha256 }),
			h.request('registration', readKey, { sourceIdentity: { ...sourceIdentity, appId: 'foreign' }, allocationSha256 }),
		]
	) {
		expect((await h.handler.fetch(request)).status).toBe(400)
	}
	expect(h.counts()).toEqual({ reads: 0, prepares: 0 })
	expect(() => createHostedZeropsPublishedArtifactsHttp({ artifacts: h.artifacts, readKey, prepareKey: readKey, forbiddenKeys: [] })).toThrow(
		'separate',
	)
	expect(() => createHostedZeropsPublishedArtifactsHttp({ artifacts: h.artifacts, readKey, prepareKey, forbiddenKeys: [readKey] })).toThrow('separate')
})

test('published transport bounds streamed input and refuses invalid UTF-8 without reading custody', async () => {
	const h = await fixture()
	const response = await h.handler.fetch(h.request('prepare', prepareKey, { runId, padding: 'x'.repeat(16_384) }))
	expect(response.status).toBe(413)
	const invalid = new Request(`http://builder${HOSTED_ZEROPS_PUBLISHED_ARTIFACTS_PATH}/prepare`, {
		method: 'POST',
		headers: { authorization: `Bearer ${prepareKey}`, 'content-type': 'application/json' },
		body: new Uint8Array([0xff]),
	})
	expect((await h.handler.fetch(invalid)).status).toBe(400)
	expect(h.counts()).toEqual({ reads: 0, prepares: 0 })
})

test('published read client rejects retargeting, malformed envelopes and redirects with one send only', async () => {
	const { sourceIdentity, allocationSha256, binding, registration } = await fixture()
	for (
		const response of [
			Response.json({
				result: { ...registration, registration: { ...registration.registration, schema: null, placement: { ...binding, commitSha: 'b'.repeat(40) } } },
			}),
			Response.json({ result: { ...registration, registration: { ...registration.registration, schema: null } }, extra: true }),
			Response.json({ result: {} }),
			new Response(null, { status: 302, headers: { location: 'https://other.invalid' } }),
			Response.json({ result: registration }, { headers: { 'content-length': String(ZEROPS_PREPARED_ARTIFACT_RESPONSE_MAX_BYTES + 1) } }),
			new Response('x'.repeat(ZEROPS_PREPARED_ARTIFACT_RESPONSE_MAX_BYTES + 1), { headers: { 'content-type': 'application/json' } }),
		]
	) {
		let sends = 0
		const client = createHostedZeropsPublishedRegistrationClient({
			origin: 'http://builder',
			key: readKey,
			fetch: async (_input, init) => {
				sends++
				expect(init?.redirect).toBe('error')
				return response
			},
		})
		await expect(client.resolveRegistration(sourceIdentity, allocationSha256, new AbortController().signal)).rejects.toThrow()
		expect(sends).toBe(1)
	}
	const signal = AbortSignal.abort()
	let sends = 0
	const client = createHostedZeropsPublishedRegistrationClient({
		origin: 'http://builder',
		key: readKey,
		fetch: async () => {
			sends++
			return Response.json({ result: registration })
		},
	})
	await expect(client.resolveRegistration(sourceIdentity, allocationSha256, signal)).rejects.toThrow()
	expect(sends).toBe(0)
	expect(() => createHostedZeropsPublishedRegistrationClient({ origin: 'https://builder/private', key: readKey })).toThrow('origin')
})

test('registration and prepare round-trip legal escaped envelopes above the old response budget', async () => {
	const h = await fixture(true)
	const client = createHostedZeropsPublishedRegistrationClient({
		origin: 'http://builder',
		key: readKey,
		fetch: (input, init) => h.handler.fetch(new Request(input, init)),
	})
	const result = await client.resolveRegistration(h.sourceIdentity, h.allocationSha256, new AbortController().signal)
	expect(result).toEqual(h.registration)
	for (
		const request of [
			h.request('registration', readKey, { sourceIdentity: h.sourceIdentity, allocationSha256: h.allocationSha256 }),
			h.request('prepare', prepareKey, { runId }),
		]
	) {
		const response = await h.handler.fetch(request)
		expect(response.status).toBe(200)
		const body = await response.text()
		const length = new TextEncoder().encode(body).byteLength
		expect(length).toBeGreaterThan(2_000_000)
		expect(length).toBeLessThanOrEqual(ZEROPS_PREPARED_ARTIFACT_RESPONSE_MAX_BYTES)
		const envelope = z.object({ result: z.unknown() }).strict().parse(JSON.parse(body))
		expect(parseZeropsPublishedRuntimeRegistration(envelope.result)).toEqual(h.registration)
	}
	expect(h.counts()).toEqual({ reads: 2, prepares: 1 })
})

test('registration server refuses oversized envelopes and migrations above their domain limit', async () => {
	const h = await fixture()
	const oversized = {
		...h.registration,
		registration: {
			...h.registration.registration,
			files: {
				...h.registration.registration.files,
				trusted: [{ path: 'a'.repeat(ZEROPS_PREPARED_ARTIFACT_RESPONSE_MAX_BYTES), sha256: 'a'.repeat(64) }],
			},
		},
	}
	const invalidMigration = {
		...h.registration,
		registration: {
			...h.registration.registration,
			migration: { ...h.registration.registration.migration, contents: 'x'.repeat(256 * 1024 + 1) },
		},
	}
	for (
		const example of [{ registration: oversized, status: 413, error: 'too_large' }, {
			registration: invalidMigration,
			status: 503,
			error: 'unavailable',
		}]
	) {
		const handler = createHostedZeropsPublishedArtifactsHttp({
			artifacts: {
				...h.artifacts,
				prepare: async () => example.registration,
				resolveRegistration: async () => example.registration,
			},
			readKey,
			prepareKey,
			forbiddenKeys: [],
		})
		for (const action of ['registration', 'prepare']) {
			const response = await handler.fetch(h.request(
				action,
				action === 'prepare' ? prepareKey : readKey,
				action === 'prepare' ? { runId } : { sourceIdentity: h.sourceIdentity, allocationSha256: h.allocationSha256 },
			))
			expect(response.status).toBe(example.status)
			const error = z.object({ error: z.string() }).strict().parse(await response.json())
			expect(error).toEqual({ error: example.error })
		}
	}
})

test('registration and deployment readers cancel declared and streamed oversize responses at distinct budgets', async () => {
	const h = await fixture()
	for (const kind of ['registration', 'deployment']) {
		const maximum = kind === 'registration' ? ZEROPS_PREPARED_ARTIFACT_RESPONSE_MAX_BYTES : 2_000_000
		for (const declared of [true, false]) {
			let sends = 0, pulls = 0, cancellations = 0
			const body = new ReadableStream<Uint8Array>({
				pull(controller) {
					pulls++
					controller.enqueue(new Uint8Array(maximum + 1))
				},
				cancel() {
					cancellations++
				},
			}, { highWaterMark: 0 })
			const options = {
				origin: 'http://builder',
				key: readKey,
				fetch: async () => {
					sends++
					const headers = new Headers({ 'content-type': 'application/json' })
					if (declared) headers.set('content-length', String(maximum + 1))
					return new Response(body, { headers })
				},
			}
			const signal = new AbortController().signal
			if (kind === 'registration') {
				await expect(createHostedZeropsPublishedRegistrationClient(options).resolveRegistration(h.sourceIdentity, h.allocationSha256, signal)).rejects
					.toThrow()
			} else {
				await expect(createHostedPublishedDeploymentHttpResolver(options)(runId, signal)).rejects.toThrow()
			}
			expect(sends).toBe(1)
			expect(pulls).toBe(declared ? 0 : 1)
			expect(cancellations).toBe(1)
		}
	}
})
