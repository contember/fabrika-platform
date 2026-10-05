import { expect, test } from 'bun:test'
import { WorkerArtifactController } from '../src/artifact-controller'
import { WorkerArtifactCustody } from '../src/artifact-custody'
import { workerBuildDigest, workerBuildRequestSchema } from '../src/artifact-protocol'
import type { ControllerStorage } from '../src/controller'
import { handleSchema, hash } from '../src/schemas'
import { access, checkInput, fixture } from './harness'

async function checked() {
	const h = await fixture()
	await h.first.runtime.dispatch(h.handle, await checkInput(), access())
	const custody = new WorkerArtifactCustody(h.db, h.config)
	const checkReference = handleSchema.parse(h.handle.payload).reference
	const id = h.currentAttempt.revisionId
	const request = workerBuildRequestSchema.parse({
		reference: crypto.randomUUID(),
		projectId: h.currentAttempt.projectId,
		revisionId: id,
		revisionDigest: h.currentAttempt.revisionDigest,
		compilationDigest: 'b'.repeat(64),
		compilerReceiptDigest: 'e'.repeat(64),
		checkReference,
		checkInput: await custody.checkedSource(checkReference),
		probe: { inspectionInput: {}, enrollment: {}, health: {} },
		configuration: {
			mode: 'full',
			binding: {},
			definition: {},
			operatorPolicy: {},
			routes: [],
			issuer: 'https://iam.invalid',
			audience: 'app',
			allowedOrigins: ['https://app.invalid'],
			dataEndpoint: 'https://app.invalid/data',
			generatedOrigin: 'https://generated.invalid',
			privateCandidateHost: null,
			candidatePlacement: null,
			dataIamRegistrationId: 'registration',
			integrationPlans: [],
		},
	})
	return { ...h, custody, request }
}

test('build is tied to successful persisted CHECK input and refuses a different source or revision', async () => {
	const h = await checked()
	try {
		await expect(
			h.custody.reserve({
				...h.request,
				checkInput: {
					...h.request.checkInput,
					files: h.request.checkInput.files.map(file => file.path === 'src/app.ts' ? { ...file, content: 'export const answer = 0' } : file),
				},
			}),
		).rejects.toThrow()
		await expect(h.custody.reserve({ ...h.request, revisionDigest: 'f'.repeat(64) })).rejects.toThrow()
		const { row, admitted } = await h.custody.reserve(h.request)
		expect(admitted).toBe(true)
		expect(row.output_refs_json).toContain('/trusted.js')
		expect((await h.custody.reserve(h.request)).admitted).toBe(false)
		expect((await h.custody.inspect(h.request.reference)).state).toBe('unknown')
	} finally {
		h.database.close()
	}
})

test('lost broker response holds exclusive nonexpiring admission and DO ownership forbids blind resend', async () => {
	const h = await checked()
	try {
		const { row } = await h.custody.reserve(h.request)
		if (!row.owner_token) throw new Error('Fixture admission missing')
		let sends = 0
		const values = new Map<string, unknown>()
		const storage: ControllerStorage = {
			get: async key => JSON.parse(JSON.stringify(values.get(key) ?? null)) ?? undefined,
			put: async (key, value) => {
				values.set(key, value)
			},
		}
		const controller = new WorkerArtifactController(h.db, h.config, h.artifacts, storage, {
			startAndWaitForPorts: async () => {},
			getState: async () => ({ status: 'healthy' }),
			destroy: async () => {},
			containerFetch: async () => {
				sends++
				throw new Error('Response lost')
			},
		})
		await expect(controller.execute({ owner: row.owner_token, request: h.request })).rejects.toThrow()
		await expect(controller.execute({ owner: row.owner_token, request: h.request })).rejects.toThrow()
		expect(sends).toBe(1)
		expect((await h.custody.inspect(h.request.reference)).state).toBe('unknown')
		const blocked = await h.custody.reserve({ ...h.request, reference: crypto.randomUUID() })
		expect(blocked.admitted).toBe(false)
		expect(blocked.row.owner_token).toBeNull()
	} finally {
		h.database.close()
	}
})

test('completed custody recovers a lost outer RPC result without another Container dispatch', async () => {
	const h = await checked()
	try {
		const { row } = await h.custody.reserve(h.request)
		if (!row.owner_token) throw new Error('Fixture admission missing')
		let sends = 0
		const receipt = {
			reference: h.request.reference,
			requestDigest: await workerBuildDigest(h.request),
			brokerSourceDigest: h.config.brokerSourceDigest,
			catalogDigest: h.config.catalogDigest,
			bunVersion: '1.3.14',
			modules: await Promise.all(['trusted', 'generated', 'proxy', 'bootstrap'].map(async role => {
				const source = `export default { fetch() { return new Response('${role}') } }`
				return { role, source, digest: await hash(source) }
			})),
		}
		const values = new Map<string, unknown>()
		const storage: ControllerStorage = {
			get: async key => JSON.parse(JSON.stringify(values.get(key) ?? null)) ?? undefined,
			put: async (key, value) => {
				values.set(key, value)
			},
		}
		const controller = new WorkerArtifactController(h.db, h.config, h.artifacts, storage, {
			startAndWaitForPorts: async () => {},
			getState: async () => ({ status: 'healthy' }),
			destroy: async () => {},
			containerFetch: async () => {
				sends++
				return Response.json(receipt)
			},
		})
		await controller.execute({ owner: row.owner_token, request: h.request })
		expect((await h.custody.inspect(h.request.reference)).state).toBe('ready')
		expect((await h.custody.reserve(h.request)).admitted).toBe(false)
		await controller.execute({ owner: row.owner_token, request: h.request })
		expect(sends).toBe(1)
	} finally {
		h.database.close()
	}
})
