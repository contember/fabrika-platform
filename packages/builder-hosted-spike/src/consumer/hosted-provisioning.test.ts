import { HttpIamDataAuthorityProvisioningRpc } from '@fabrika/auth'
import { uuidv7 } from '@fabrika/auth-core'
import { expect, test } from 'bun:test'
import { z } from 'zod'
import {
	enrollPrivateControlRevision,
	handlePrivateRevisionProvisioning,
	type RevisionProvisioningEnv,
} from '../../../control/src/revision-provisioning-transport'
import { connectedProjectSchema } from '../../e2e/connected-builder'
import { connectedProduct } from '../../e2e/connected-product'
import type { HostedPreviewInput } from '../hosted-lifecycle-contracts'
import { sha256 } from '../persistence/contracts'
import { createHttpHostedRevisionProvisioner, createNativeHostedRevisionProvisioner } from './hosted-provisioning'
import { publicJobSchema, testPlan } from './test-harness'

test('private HTTP and native Control callers enroll the actual connected IAM/Source revision and reject mismatched receipts', async () => {
	const h = await connectedProduct('cloudflare')
	try {
		const b = h.builder
		const initial = connectedProjectSchema.parse(
			(await b.call('create_project', {
				bindingId: b.binding.id,
				name: 'Private provisioning',
				brief: 'Exercise the actual private enrollment endpoint.',
				plan: testPlan,
				definition: h.model.definition,
				idempotencyKey: 'private-provisioning-create',
			})).structuredContent,
		)
		const state = connectedProjectSchema.parse(
			(await b.call('apply_changes', {
				projectId: initial.project.id,
				baseRevision: initial.revision.id,
				plan: testPlan,
				definition: h.model.definition,
				changes: h.model.files,
			})).structuredContent,
		)
		const coordinates = { projectId: state.project.id, revisionId: state.revision.id }
		const job = publicJobSchema.parse(
			(await b.call('check_revision', { ...coordinates, idempotencyKey: 'private-provisioning-check' })).structuredContent,
		)
		await b.runtime.execute({ operationId: job.id })
		const registration = await h.compiler.registration(coordinates.projectId, coordinates.revisionId)
		const revision = await b.store.revision(coordinates.revisionId)
		const compilation = await h.compiler.compileEvidence({
			sourceBindingId: b.binding.sourceBindingId,
			source: registration.source,
			registration: registration.registration,
			revisionId: revision.id,
			revisionDigest: revision.digest,
			modelFiles: revision.files,
			signal: AbortSignal.timeout(5000),
		})
		const placement = compilation.compiledFiles.find(file => file.path === '.fabrika/placement.json')
		if (!placement) throw new Error('Trusted placement missing')
		const dataset = z.object({ datasetId: z.string().uuid() }).parse(JSON.parse(placement.content))
		const input: HostedPreviewInput = {
			binding: b.binding,
			compilation,
			signal: AbortSignal.timeout(5000),
			identity: {
				...coordinates,
				operationId: uuidv7(),
				revisionDigest: revision.digest,
				datasetId: dataset.datasetId,
				compilationDigest: sha256(JSON.stringify(compilation.compiledFiles)),
			},
		}
		const provisioners = z.array(z.object({ registrationId: z.string(), secret: z.string() }))
			.parse(JSON.parse(b.auth.fixture.env.DATA_AUTHORITY_PROVISIONING_CONFIG ?? '[]'))
		const provisioner = provisioners[0]
		if (!provisioner) throw new Error('Actual IAM provisioning registration missing')
		const key = 'offline-builder-private-control-provisioning-key-32-bytes'
		const env: RevisionProvisioningEnv = {
			REPOSITORIES: h.control.repositories,
			IAM_DATA_PROVISIONING: new HttpIamDataAuthorityProvisioningRpc({ origin: b.auth.iamServer.url.origin }),
			DELIVERY_SOURCE_COMPILER: h.compiler,
			DELIVERY_SOURCE_REVISION_ENROLLMENT: h.source.revisionBindings,
			FABRIKA_CONTROL_HOSTED_BINDINGS: JSON.stringify([{
				bindingId: b.binding.id,
				source: { ...registration.source, ref: 'refs/heads/fabrika/template' },
				registration: h.registration,
			}]),
			FABRIKA_CONTROL_REVISION_BINDINGS: JSON.stringify([{
				bindingId: b.binding.id,
				sourceBindingId: b.binding.sourceBindingId,
				dataRegistrationId: b.binding.dataRegistrationId,
				constraintsDigest: b.binding.dataConstraintsDigest,
				permissions: [{ action: 'booking.manage', scope: null }],
			}]),
			FABRIKA_CONTROL_REVISION_PROVISIONING_KEY: key,
			FABRIKA_IAM_DATA_PROVISIONING_REGISTRATION: provisioner.registrationId,
			FABRIKA_IAM_DATA_PROVISIONING_KEY: provisioner.secret,
		}
		const http = createHttpHostedRevisionProvisioner({
			origin: 'https://control-private.example.test',
			key,
			fetch: async (url, init) => {
				expect(url).toBe('https://control-private.example.test/private/revision-provisioning/enrollRevision')
				expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${key}`)
				expect(new Headers(init.headers).has('x-fabrika-token')).toBe(false)
				const response = await handlePrivateRevisionProvisioning(new Request(url, init), env)
				expect(response.status).toBe(200)
				return response
			},
		})
		const enrolled = await http.enroll(input)
		expect(enrolled.iam.revisionId).toBe(revision.id)
		expect(enrolled.source.source.ref).toBe(`refs/heads/fabrika/${revision.id}`)
		const native = createNativeHostedRevisionProvisioner(
			{ enrollRevision: (caller, request) => enrollPrivateControlRevision(env, caller, request) },
			key,
		)
		expect(await native.enroll(input)).toEqual(enrolled)
		const denied = createNativeHostedRevisionProvisioner(
			{ enrollRevision: (caller, request) => enrollPrivateControlRevision(env, caller, request) },
			`${key}-wrong`,
		)
		await expect(denied.enroll(input)).rejects.toMatchObject({ status: 503 })
		const mismatch = createHttpHostedRevisionProvisioner({
			origin: 'https://control-private.example.test',
			key,
			fetch: async () => Response.json({ result: { ...enrolled, iam: { ...enrolled.iam, datasetId: uuidv7() } } }),
		})
		await expect(mismatch.enroll(input)).rejects.toMatchObject({ status: 503 })
		expect(() => createHttpHostedRevisionProvisioner({ origin: 'https://control-private.example.test/selected-path', key })).toThrow()
		const redirect = createHttpHostedRevisionProvisioner({
			origin: 'https://control-private.example.test',
			key,
			fetch: async () => new Response(null, { status: 307, headers: { location: 'https://caller-selected.example.test' } }),
		})
		await expect(redirect.enroll(input)).rejects.toMatchObject({ status: 503 })
		let cancelled = false
		const oversized = createHttpHostedRevisionProvisioner({
			origin: 'https://control-private.example.test',
			key,
			fetch: async () =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(new Uint8Array(1_048_577))
						},
						cancel() {
							cancelled = true
						},
					}),
					{ headers: { 'content-type': 'application/json' } },
				),
		})
		await expect(oversized.enroll(input)).rejects.toMatchObject({ status: 503 })
		expect(cancelled).toBe(true)
		const controller = new AbortController()
		let exchanges = 0
		const hanging = createNativeHostedRevisionProvisioner({
			enrollRevision: () => {
				exchanges++
				return new Promise<unknown>(() => {})
			},
		}, key)
		const pending = hanging.enroll({ ...input, signal: controller.signal })
		controller.abort()
		await expect(pending).rejects.toMatchObject({ status: 503 })
		expect(exchanges).toBe(1)
		const snapshots = JSON.stringify(h.control.sqlite.query('SELECT receipt_json FROM delivery_revision_source_enrollments').all())
		for (const secret of [key, provisioner.secret, b.issued.access_token]) expect(snapshots).not.toContain(secret)
	} finally {
		await h.close()
	}
}, 30_000)
