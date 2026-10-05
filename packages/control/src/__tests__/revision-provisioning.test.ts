import { HttpIamDataAuthorityProvisioningRpc } from '@fabrika/auth'
import { uuidv7 } from '@fabrika/auth-core'
import type { DataDefinition } from '@fabrika/data-contract'
import { canonicalJson } from '@fabrika/data-core'
import { describe, expect, mock, test } from 'bun:test'
import { createHarness as createIamHarness, TestSqlDatabase } from '../../../iam/src/__tests__/helpers/harness'
import { oauthFixture } from '../../../iam/src/__tests__/helpers/oauth'
import { createPostgres as createIamPostgres } from '../../../iam/src/__tests__/helpers/postgres'
import { createIamDataAuthorityRpc } from '../../../iam/src/data-authority'
import { createIamDataAuthorityProvisioningRpc } from '../../../iam/src/data-authority-provisioning'
import { handleDataAuthorityProvisioningHttp } from '../../../iam/src/data-authority-provisioning-http'
import { createIamRepositories } from '../../../iam/src/db'
import { buildServices } from '../../../iam/src/services'
import { mintToken } from '../../../iam/src/tokens'
import { createControlRepositories } from '../db'
import { deliveryRegistrationIdentity } from '../delivery-registration'
import { deliveryEvidenceSha256 } from '../delivery-revision-evidence'
import type { Env } from '../env'
import type { HostedDeliveryBinding } from '../hosted-delivery-binding'
import { revisionProvisioningConfig } from '../node/revision-provisioning'
import { createFetchHandler } from '../node/server'
import {
	createRevisionProvisioner,
	revisionEnrollmentIdentitySchema,
	type RevisionEnrollmentReceipt,
	revisionEnrollmentReceiptSchema,
} from '../revision-provisioning'
import { enrollPrivateControlRevision, REVISION_PROVISIONING_PATH } from '../revision-provisioning-transport'
import { unavailableSourceConnection } from '../source-connection-port'
import { createHarness } from './helpers/harness'
import { createPostgres, hasPostgres } from './helpers/postgres'
import { fakeControlProvider } from './helpers/provider'
import { testIamEnv } from './helpers/tokens'

const controlKey = 'trusted-preview-provisioner-control-secret'
const iamCaller = { registrationId: 'control-private-provisioner', secret: 'trusted-control-to-iam-provisioner-secret' }

async function fixture(backend: string) {
	const control = backend === 'postgres' ? await createPostgres('control_revision') : (() => {
		const h = createHarness()
		return { db: h.d1, close: async () => h.sqlite.close() }
	})()
	const iam = backend === 'postgres' ? await createIamPostgres('iam_control_revision') : (() => {
		const h = createIamHarness()
		return { db: new TestSqlDatabase(h.sqlite), close: async () => h.sqlite.close() }
	})()
	const repositories = createControlRepositories(control.db)
	const f = await oauthFixture(createIamRepositories(iam.db))
	f.env.DB = iam.db
	await repositories.registry.createApp({ id: 'builder', repoUrl: 'github.com/example/app', githubInstallationId: 1 })
	await repositories.registry.upsertAppEnv({
		appId: 'builder',
		env: 'preview',
		provider: 'cloudflare',
		namespaceId: null,
		providerTargetJson: '{"provider":"cloudflare","version":1,"payload":{}}',
		providerArtifactJson: '{"provider":"cloudflare","version":1,"payload":{}}',
	})
	const hosted: HostedDeliveryBinding = {
		bindingId: 'operator-binding',
		registration: await deliveryRegistrationIdentity(repositories, 'builder', 'preview'),
		source: { provider: 'cloudflare', installationId: 1, owner: 'example', repository: 'app', ref: 'refs/heads/proposal', baseRef: 'refs/heads/main' },
	}
	const permissions = [{ action: 'project.write', scope: { type: 'project', value: 'alpha' } }]
	const dataBinding = {
		bindingId: hosted.bindingId,
		sourceBindingId: 'approved-source',
		dataRegistrationId: 'trusted-data',
		constraintsDigest: 'c'.repeat(64),
		permissions,
	}
	const registration = {
		registrationId: dataBinding.dataRegistrationId,
		secret: 'data-invocation-service-secret-not-provisioning',
		appId: 'builder',
		environment: 'preview',
		sources: [{ app: 'builder', audience: 'builder' }],
		targets: [],
		integrations: [],
		maxDispatchSeconds: 600,
		maxDispatchAttempts: 3,
	}
	const policy = {
		...iamCaller,
		dataRegistrationId: registration.registrationId,
		publishedSource: { sourceBindingId: dataBinding.sourceBindingId, registrationSha256: hosted.registration.sha256 },
		appId: registration.appId,
		environment: registration.environment,
		constraintsDigest: dataBinding.constraintsDigest,
		sources: registration.sources,
		permissions,
	}
	f.env.DATA_AUTHORITY_CONFIG = JSON.stringify([registration])
	f.env.DATA_AUTHORITY_PROVISIONING_CONFIG = JSON.stringify([policy])
	const definition: DataDefinition = {
		formatVersion: 1,
		schemaRevisionId: uuidv7(),
		kernelVersion: 1,
		entities: [],
		relations: [],
		workflows: [],
		actions: ['create', 'update'].map(name => ({
			id: uuidv7(),
			name,
			permission: 'project.write',
			mode: 'write',
			input: [],
			access: [],
			transitionIds: [],
			integrationIds: [],
		})),
	}
	const files = [{ path: 'src/app.ts', content: 'export default 1\n' }]
	const plan = { summary: 'Immutable preview', decisions: ['Fresh data'], acceptance: ['Current IAM authority'] }
	const revisionDigest = await deliveryEvidenceSha256(JSON.stringify({ files, plan, definition: canonicalJson(definition) }))
	const input = {
		bindingId: hosted.bindingId,
		revisionId: uuidv7(),
		revisionDigest,
		datasetId: uuidv7(),
		modelDigest: await deliveryEvidenceSha256(canonicalJson(definition)),
		revision: { id: '', digest: revisionDigest, files, plan, definition },
	}
	input.revision.id = input.revisionId
	const env: Env = {
		DB: control.db,
		REPOSITORIES: repositories,
		...testIamEnv,
		ENVIRONMENT: 'stage',
		FABRIKA_CONTROL_DOMAIN: 'https://control.test',
		FABRIKA_CONTROL_HOSTED_BINDINGS: JSON.stringify([hosted]),
		FABRIKA_CONTROL_REVISION_BINDINGS: JSON.stringify([dataBinding]),
		FABRIKA_CONTROL_REVISION_PROVISIONING_KEY: controlKey,
		FABRIKA_IAM_DATA_PROVISIONING_REGISTRATION: iamCaller.registrationId,
		FABRIKA_IAM_DATA_PROVISIONING_KEY: iamCaller.secret,
		IAM_DATA_PROVISIONING: createIamDataAuthorityProvisioningRpc(f.env),
		ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
		DEPLOY_QUEUE: { send: async () => {} },
		RUN_LOGS: { get: async () => null, put: async () => {}, delete: async () => {} },
		WAIT_UNTIL: () => {},
		REPO_EVENTS: { verifyWebhook: async () => null, resolveInstallationId: async () => null },
	}
	const minted = (await mintToken(buildServices(f.env), f.env, { app: 'builder', session: f.sessionToken, requestId: 'live-data' })).result
	if (!minted.ok) throw new Error('Missing actual IAM session token')
	const data = createIamDataAuthorityRpc(f.env)
	const establish = (receipt: RevisionEnrollmentReceipt) => {
		const target = receipt.targets[0]?.target
		if (target === undefined) throw new Error('Missing receipt target')
		return data.establish({ registrationId: registration.registrationId, secret: registration.secret }, {
			requestId: 'live-invocation',
			sourceApp: 'builder',
			sourceAudience: 'builder',
			sourceJwt: minted.token,
			target,
		})
	}
	const enroller = () =>
		createRevisionProvisioner({
			repositories,
			iam: env.IAM_DATA_PROVISIONING ?? createIamDataAuthorityProvisioningRpc(f.env),
			caller: iamCaller,
			hostedBindings: () => env.FABRIKA_CONTROL_HOSTED_BINDINGS,
			dataBindings: () => env.FABRIKA_CONTROL_REVISION_BINDINGS,
		})
	const controlRows = () => control.db.prepare('SELECT * FROM delivery_revision_enrollments').all()
	const iamRows = () => iam.db.prepare('SELECT * FROM iam_data_authority_targets').all()
	return {
		control,
		iam,
		f,
		env,
		input,
		policy,
		dataBinding,
		hosted,
		enroller,
		establish,
		controlRows,
		iamRows,
		close: async () => {
			await control.close()
			await iam.close()
		},
	}
}

for (const backend of ['sqlite', 'postgres']) {
	describe.skipIf(backend === 'postgres' && !hasPostgres)(`Control revision provisioning with actual IAM on ${backend}`, () => {
		test('private HTTP and SDK enroll exact targets, expose compiler identity, and preserve live revocation', async () => {
			const h = await fixture(backend)
			const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => handleDataAuthorityProvisioningHttp(request, h.f.env) })
			try {
				h.env.IAM_DATA_PROVISIONING = new HttpIamDataAuthorityProvisioningRpc({ origin: server.url.origin })
				const handler = createFetchHandler(h.env, fakeControlProvider, unavailableSourceConnection('cloudflare'))
				const call = () =>
					handler(
						new Request(`https://control.test${REVISION_PROVISIONING_PATH}`, {
							method: 'POST',
							headers: { authorization: `Bearer ${controlKey}`, 'content-type': 'application/json' },
							body: JSON.stringify(h.input),
						}),
					)
				expect(await h.env.REPOSITORIES.delivery.hasHostedBinding('builder', 'preview')).toBe(false)
				const first = await call()
				expect(first.status).toBe(503)
				await h.enroller().enrollRevision(h.input)
				const receipt = await h.env.REPOSITORIES.delivery.revisions.accepted(h.input.bindingId, h.input.revisionId)
				if (receipt === null) throw new Error('Missing accepted compiler receipt')
				expect(receipt.registration).toEqual(await deliveryRegistrationIdentity(h.env.REPOSITORIES, 'builder', 'preview'))
				expect(receipt.source).toEqual(h.hosted.source)
				expect(receipt.revisionDigest).toBe(h.input.revisionDigest)
				expect(receipt.modelDigest).toBe(h.input.modelDigest)
				expect(receipt.targets.map(entry => entry.target.actionId)).toEqual(h.input.revision.definition.actions.map(action => action.id).sort())
				expect(await h.env.REPOSITORIES.delivery.hasHostedBinding('builder', 'preview')).toBe(true)
				expect(await h.env.REPOSITORIES.delivery.workflow.hasPublicationForApp('builder')).toBe(false)
				const rows = await h.controlRows(), iamRows = await h.iamRows()
				await h.enroller().enrollRevision(h.input)
				expect(await h.controlRows()).toEqual(rows)
				expect(await h.iamRows()).toEqual(iamRows)
				expect((await h.establish(receipt)).ok).toBe(true)
				await h.f.repositories.sessions.revokeSessionById(h.f.sessionId)
				expect(await h.establish(receipt)).toEqual({ ok: false, code: 'forbidden' })
				const stored = JSON.stringify(rows)
				for (const secret of [controlKey, iamCaller.secret, h.f.sessionToken]) expect(stored).not.toContain(secret)
			} finally {
				await server.stop(true)
				await h.close()
			}
		})

		test('dedicated native Control entrypoint invokes the actual named IAM provisioning entrypoint', async () => {
			const h = await fixture(backend)
			try {
				mock.module('cloudflare:workers', () => ({
					WorkerEntrypoint: class<E> {
						constructor(public ctx: { waitUntil: (promise: Promise<unknown>) => void }, public env: E) {}
					},
				}))
				const { ControlRevisionProvisioning } = await import('../revision-provisioning-worker')
				const { IamDataAuthorityProvisioning } = await import('../../../iam/src/index')
				const ctx = { waitUntil: () => {} }
				const iam: unknown = Reflect.construct(IamDataAuthorityProvisioning, [ctx, h.f.env])
				if (!(iam instanceof IamDataAuthorityProvisioning)) throw new Error('Missing native IAM entrypoint')
				const control: unknown = Reflect.construct(ControlRevisionProvisioning, [ctx, { ...h.env, IAM_DATA_PROVISIONING: iam }])
				if (!(control instanceof ControlRevisionProvisioning)) throw new Error('Missing native Control entrypoint')
				await expect(control.enrollRevision({ secret: controlKey }, h.input)).rejects.toMatchObject({ httpStatus: 503 })
				h.env.IAM_DATA_PROVISIONING = iam
				const receipt = await h.enroller().enrollRevision(h.input)
				expect((await h.establish(receipt)).ok).toBe(true)
				await expect(control.enrollRevision({ secret: iamCaller.secret }, h.input)).rejects.toMatchObject({ httpStatus: 401 })
				expect(Object.hasOwn(ControlRevisionProvisioning.prototype, 'fetch')).toBe(false)
			} finally {
				await h.close()
			}
		})

		test('response loss after partial IAM effects retries original request IDs and accepts only the full set', async () => {
			const h = await fixture(backend)
			try {
				const actual = createIamDataAuthorityProvisioningRpc(h.f.env)
				const requests: string[] = []
				let failOnce = true
				h.env.IAM_DATA_PROVISIONING = {
					...actual,
					enrollTarget: async (caller, input) => {
						requests.push(input.requestId)
						expect(await h.env.REPOSITORIES.delivery.hasHostedBinding('builder', 'preview')).toBe(true)
						expect((await h.controlRows()).results).toHaveLength(1)
						const result = await actual.enrollTarget(caller, input)
						if (failOnce && requests.length === 2) {
							failOnce = false
							throw new Error('lost private response')
						}
						return result
					},
				}
				await expect(h.enroller().enrollRevision(h.input)).rejects.toMatchObject({ httpStatus: 503 })
				expect(await h.env.REPOSITORIES.delivery.revisions.accepted(h.input.bindingId, h.input.revisionId)).toBeNull()
				expect((await h.iamRows()).results).toHaveLength(2)
				const receipt = await h.enroller().enrollRevision(h.input)
				expect(requests.slice(2)).toEqual(requests.slice(0, 2))
				expect((await h.iamRows()).results).toHaveLength(2)
				expect(await h.env.REPOSITORIES.delivery.revisions.accepted(h.input.bindingId, h.input.revisionId)).toEqual(receipt)
			} finally {
				await h.close()
			}
		})

		test('concurrent retries elect one reservation; changed identities and reused datasets cannot overwrite it', async () => {
			const h = await fixture(backend)
			try {
				const receipts = await Promise.all(Array.from({ length: 4 }, () => h.enroller().enrollRevision(h.input)))
				expect(new Set(receipts.map(receipt => receipt.receiptId)).size).toBe(1)
				const rows = await h.controlRows()
				for (
					const input of [
						{ ...h.input, datasetId: uuidv7() },
						{ ...h.input, modelDigest: 'a'.repeat(64) },
						{ ...h.input, revisionDigest: 'a'.repeat(64) },
						{ ...h.input, revisionId: uuidv7() },
						{ ...h.input, bindingId: 'foreign-binding' },
					]
				) await expect(h.enroller().enrollRevision(input)).rejects.toBeDefined()
				const id = uuidv7()
				await expect(h.enroller().enrollRevision({ ...h.input, revisionId: id, revision: { ...h.input.revision, id } })).rejects.toMatchObject({
					httpStatus: 409,
				})
				expect(await h.controlRows()).toEqual(rows)
			} finally {
				await h.close()
			}
		})

		for (const state of ['pending', 'accepted']) {
			test(`${state} receipts reject model, source, configuration, permission, action and request-ID tampering before IAM calls`, async () => {
				const h = await fixture(backend)
				try {
					const actual = createIamDataAuthorityProvisioningRpc(h.f.env)
					let iamCalls = 0, unavailable = state === 'pending'
					h.env.IAM_DATA_PROVISIONING = {
						...actual,
						enrollTarget: async (caller, input) => {
							iamCalls++
							if (unavailable) throw new Error('IAM outage')
							return actual.enrollTarget(caller, input)
						},
					}
					if (state === 'pending') await expect(h.enroller().enrollRevision(h.input)).rejects.toMatchObject({ httpStatus: 503 })
					else await h.enroller().enrollRevision(h.input)
					unavailable = false
					const row = await h.control.db.prepare('SELECT identity_json, receipt_json FROM delivery_revision_enrollments')
						.first<{ identity_json: string; receipt_json: string }>()
					if (row === null) throw new Error('Missing reserved receipt')
					const receipt = revisionEnrollmentReceiptSchema.parse(JSON.parse(row.receipt_json))
					const mutations: Array<(value: RevisionEnrollmentReceipt) => RevisionEnrollmentReceipt> = [
						value => ({ ...value, modelDigest: 'b'.repeat(64) }),
						value => ({ ...value, source: { ...value.source, owner: 'foreign' } }),
						value => ({ ...value, configurationSha256: 'b'.repeat(64) }),
						value => ({ ...value, revisionDigest: 'b'.repeat(64) }),
						value => ({ ...value, provisioningRegistrationId: 'other-provisioner' }),
						value => ({
							...value,
							constraintsDigest: 'b'.repeat(64),
							targets: value.targets.map(entry => ({
								...entry,
								target: { ...entry.target, constraintsDigest: 'b'.repeat(64) },
							})),
						}),
						value => ({
							...value,
							targets: value.targets.map(entry => ({
								...entry,
								permissions: [{ action: 'project.write', scope: { type: 'project', value: 'beta' } }],
							})),
						}),
						value => ({ ...value, targets: value.targets.slice(1) }),
						value => ({ ...value, targets: value.targets.map(entry => ({ ...entry, requestId: 'changed-request-id' })) }),
						value => {
							const actionId = uuidv7()
							return {
								...value,
								targets: value.targets.map((entry, index) =>
									index === 0
										? {
											...entry,
											requestId: `control-revision:${value.receiptId}:${actionId}`,
											target: { ...entry.target, actionId },
										}
										: entry
								),
							}
						},
						value => ({ ...value, receiptId: uuidv7() }),
						value => {
							const receiptId = uuidv7()
							return {
								...value,
								receiptId,
								targets: value.targets.map(entry => ({ ...entry, requestId: `control-revision:${receiptId}:${entry.target.actionId}` })),
							}
						},
					]
					const iamBefore = await h.iamRows()
					for (const mutate of mutations) {
						iamCalls = 0
						await h.control.db.prepare('UPDATE delivery_revision_enrollments SET receipt_json = ?').bind(JSON.stringify(mutate(receipt))).run()
						await expect(h.enroller().enrollRevision(h.input)).rejects.toMatchObject({ httpStatus: 409 })
						expect(iamCalls).toBe(0)
						expect(await h.iamRows()).toEqual(iamBefore)
						if (state === 'accepted') {
							await expect(h.env.REPOSITORIES.delivery.revisions.accepted(h.input.bindingId, h.input.revisionId)).rejects.toMatchObject({ httpStatus: 409 })
						} else expect(await h.env.REPOSITORIES.delivery.revisions.accepted(h.input.bindingId, h.input.revisionId)).toBeNull()
					}
					for (const malformed of ['{bad json', '{}', JSON.stringify(receipt, null, 2)]) {
						iamCalls = 0
						await h.control.db.prepare('UPDATE delivery_revision_enrollments SET receipt_json = ?').bind(malformed).run()
						await expect(h.enroller().enrollRevision(h.input)).rejects.toMatchObject({ httpStatus: 409 })
						expect(iamCalls).toBe(0)
						if (state === 'accepted') {
							await expect(h.env.REPOSITORIES.delivery.revisions.accepted(h.input.bindingId, h.input.revisionId)).rejects.toMatchObject({ httpStatus: 409 })
						}
					}
					await h.control.db.prepare('UPDATE delivery_revision_enrollments SET receipt_json = ?').bind(row.receipt_json).run()
					const identity = revisionEnrollmentIdentitySchema.parse(JSON.parse(row.identity_json))
					for (const corrupted of [JSON.stringify({ ...identity, input: { ...identity.input, modelDigest: 'b'.repeat(64) } }), '{bad json']) {
						iamCalls = 0
						await h.control.db.prepare('UPDATE delivery_revision_enrollments SET identity_json = ?').bind(corrupted).run()
						await expect(h.enroller().enrollRevision(h.input)).rejects.toMatchObject({ httpStatus: 409 })
						expect(iamCalls).toBe(0)
					}
					await h.control.db.prepare('UPDATE delivery_revision_enrollments SET identity_json = ?').bind(row.identity_json).run()
					const retried = await h.enroller().enrollRevision(h.input)
					expect(retried).toEqual(receipt)
				} finally {
					await h.close()
				}
			})
		}

		test('historical receipts reject contradictory or malformed stored identity without returning a receipt', async () => {
			const h = await fixture(backend)
			try {
				await h.enroller().enrollRevision(h.input)
				const row = await h.control.db.prepare('SELECT identity_json FROM delivery_revision_enrollments').first<{ identity_json: string }>()
				if (row === null) throw new Error('Missing stored identity')
				const identity = revisionEnrollmentIdentitySchema.parse(JSON.parse(row.identity_json))
				const changes = [
					{ ...identity, input: { ...identity.input, modelDigest: 'b'.repeat(64) } },
					{
						...identity,
						configuration: {
							...identity.configuration,
							hosted: { ...identity.configuration.hosted, source: { ...identity.configuration.hosted.source, owner: 'foreign' } },
						},
					},
					{ ...identity, provisioningRegistrationId: 'another-provisioner' },
				]
				for (const changed of changes) {
					await h.control.db.prepare('UPDATE delivery_revision_enrollments SET identity_json = ?').bind(JSON.stringify(changed)).run()
					await expect(h.env.REPOSITORIES.delivery.revisions.accepted(h.input.bindingId, h.input.revisionId)).rejects.toMatchObject({ httpStatus: 409 })
				}
				await h.control.db.prepare('UPDATE delivery_revision_enrollments SET identity_json = ?').bind('{bad json').run()
				await expect(h.env.REPOSITORIES.delivery.revisions.accepted(h.input.bindingId, h.input.revisionId)).rejects.toMatchObject({ httpStatus: 409 })
				await h.control.db.prepare('UPDATE delivery_revision_enrollments SET identity_json = ?').bind(row.identity_json).run()
				expect(await h.env.REPOSITORIES.delivery.revisions.accepted(h.input.bindingId, h.input.revisionId)).not.toBeNull()
			} finally {
				await h.close()
			}
		})

		test('automatic exact reader admission retains original requests across altered and lost replies and reconstructs all reader pins', async () => {
			const h = await fixture(backend)
			try {
				const reader = { inspectionRegistrationId: 'runtime-reader', source: { app: 'builder', audience: 'builder' } }
				h.env.FABRIKA_CONTROL_REVISION_BINDINGS = JSON.stringify([{ ...h.dataBinding, inspectionReaders: [reader] }])
				h.f.env.DATA_AUTHORITY_PROVISIONING_CONFIG = JSON.stringify([{ ...h.policy, inspectionRegistrationIds: [reader.inspectionRegistrationId] }])
				h.f.env.DATA_AUTHORITY_INSPECTION_CONFIG = JSON.stringify([{
					registrationId: reader.inspectionRegistrationId,
					secret: 'separate-live-runtime-inspector-secret',
					targets: [],
					provisioningRegistrationIds: [iamCaller.registrationId],
				}])
				const actual = createIamDataAuthorityProvisioningRpc(h.f.env)
				let phase: 'changed' | 'lost' | 'valid' = 'changed', calls = 0
				const requests: string[] = []
				h.env.IAM_DATA_PROVISIONING = {
					...actual,
					async enrollInspectionTarget(caller, input) {
						calls++
						requests.push(JSON.stringify(input))
						const result = await actual.enrollInspectionTarget(caller, input)
						if (!result.ok) throw new Error(`Actual exact inspector admission refused: ${result.code}`)
						if (phase === 'lost') throw new Error('lost successful IAM inspection response')
						return phase === 'changed' ? { ...result, enrollment: { ...result.enrollment, actionModelDigest: 'f'.repeat(64) } } : result
					},
				}
				await expect(h.enroller().enrollRevision(h.input)).rejects.toMatchObject({ httpStatus: 409 })
				const original = (await h.controlRows()).results
				expect(await h.env.REPOSITORIES.delivery.revisions.accepted(h.input.bindingId, h.input.revisionId)).toBeNull()
				phase = 'lost'
				await expect(h.enroller().enrollRevision(h.input)).rejects.toMatchObject({ httpStatus: 503 })
				expect((await h.controlRows()).results).toEqual(original)
				expect(requests[1]).toBe(requests[0])
				phase = 'valid'
				const receipt = await h.enroller().enrollRevision(h.input)
				expect(requests[2]).toBe(requests[0])
				expect(receipt.inspectionTargets?.length).toBe(receipt.targets.length)
				const before = calls
				const changed = {
					...receipt,
					inspectionTargets: receipt.inspectionTargets?.map(entry => ({
						...entry,
						exactInput: { ...entry.exactInput, source: { ...entry.exactInput.source, audience: 'foreign' } },
					})),
				}
				await h.control.db.prepare('UPDATE delivery_revision_enrollments SET receipt_json = ?').bind(JSON.stringify(changed)).run()
				await expect(h.enroller().enrollRevision(h.input)).rejects.toMatchObject({ httpStatus: 409 })
				await expect(h.env.REPOSITORIES.delivery.revisions.accepted(h.input.bindingId, h.input.revisionId)).rejects.toMatchObject({ httpStatus: 409 })
				expect(calls).toBe(before)
			} finally {
				await h.close()
			}
		})

		test('operator action ceiling and malformed authoritative evidence fail before IAM effects', async () => {
			const h = await fixture(backend)
			try {
				for (
					const revision of [
						{ ...h.input.revision, plan: { ...h.input.revision.plan, summary: 'changed' } },
						{ ...h.input.revision, files: [{ path: 'src/app.ts', content: 'changed' }] },
						{ ...h.input.revision, definition: { ...h.input.revision.definition, kernelVersion: 99 } },
					]
				) await expect(h.enroller().enrollRevision({ ...h.input, revision })).rejects.toBeDefined()
				h.env.FABRIKA_CONTROL_REVISION_BINDINGS = JSON.stringify([{ ...h.dataBinding, permissions: [{ action: 'other', scope: null }] }])
				await expect(h.enroller().enrollRevision(h.input)).rejects.toMatchObject({ httpStatus: 403 })
				expect((await h.iamRows()).results).toHaveLength(0)
				expect((await h.controlRows()).results).toHaveLength(0)
			} finally {
				await h.close()
			}
		})

		test('every IAM output coordinate and exact permission set is verified before acceptance', async () => {
			const h = await fixture(backend)
			try {
				const actual = createIamDataAuthorityProvisioningRpc(h.f.env)
				for (
					const field of [
						'appId',
						'environment',
						'datasetId',
						'revisionId',
						'actionId',
						'constraintsDigest',
						'permissions',
						'duplicatePermissions',
						'metadata',
						'missingMetadata',
					]
				) {
					h.env.IAM_DATA_PROVISIONING = {
						...actual,
						enrollTarget: async (caller, input) => {
							const result = await actual.enrollTarget(caller, input)
							if (!result.ok) return result
							if (field === 'metadata') return { ...result, metadata: { actionModelDigest: 'b'.repeat(64) } }
							if (field === 'missingMetadata') {
								const { metadata: _metadata, ...missing } = result
								return missing
							}
							return field === 'duplicatePermissions'
								? { ...result, permissions: [...result.permissions, ...result.permissions] }
								: field === 'permissions'
								? { ...result, permissions: [{ action: 'project.write', scope: { type: 'project', value: 'beta' } }] }
								: { ...result, target: { ...result.target, [field]: field === 'constraintsDigest' ? 'b'.repeat(64) : 'other' } }
						},
					}
					await expect(h.enroller().enrollRevision(h.input)).rejects.toMatchObject({ httpStatus: 409 })
					expect(await h.env.REPOSITORIES.delivery.revisions.accepted(h.input.bindingId, h.input.revisionId)).toBeNull()
				}
				h.env.IAM_DATA_PROVISIONING = actual
				expect((await h.enroller().enrollRevision(h.input)).targets).toHaveLength(2)
			} finally {
				await h.close()
			}
		})

		test('registry change at final SQL and operator change during IAM calls block final acceptance', async () => {
			for (const change of ['registry', 'operator']) {
				const h = await fixture(backend)
				try {
					if (change === 'registry') {
						const accept = h.env.REPOSITORIES.delivery.revisions.accept.bind(h.env.REPOSITORIES.delivery.revisions)
						h.env.REPOSITORIES.delivery.revisions.accept = async (...args) => {
							await h.env.REPOSITORIES.registry.updateApp('builder', { buildCmd: 'changed-before-acceptance' })
							return accept(...args)
						}
					} else {
						const actual = createIamDataAuthorityProvisioningRpc(h.f.env)
						h.env.IAM_DATA_PROVISIONING = {
							...actual,
							enrollTarget: async (caller, input) => {
								const result = await actual.enrollTarget(caller, input)
								h.env.FABRIKA_CONTROL_REVISION_BINDINGS = JSON.stringify([{ ...h.dataBinding, constraintsDigest: 'a'.repeat(64) }])
								return result
							},
						}
					}
					await expect(h.enroller().enrollRevision(h.input)).rejects.toMatchObject({ httpStatus: 409 })
					expect(await h.env.REPOSITORIES.delivery.revisions.accepted(h.input.bindingId, h.input.revisionId)).toBeNull()
					expect(await h.env.REPOSITORIES.delivery.hasHostedBinding('builder', 'preview')).toBe(true)
				} finally {
					await h.close()
				}
			}
		})

		test('missing or changed Control/IAM configuration cannot rebind receipts or restore classic classification', async () => {
			const h = await fixture(backend)
			try {
				const receipt = await h.enroller().enrollRevision(h.input), rows = await h.controlRows()
				const original = h.env.FABRIKA_CONTROL_REVISION_BINDINGS
				for (const configuration of [undefined, '[]', JSON.stringify([{ ...h.dataBinding, constraintsDigest: 'b'.repeat(64) }])]) {
					h.env.FABRIKA_CONTROL_REVISION_BINDINGS = configuration
					await expect(h.enroller().enrollRevision(h.input)).rejects.toMatchObject({
						httpStatus: configuration === undefined || configuration === '[]' ? 403 : 409,
					})
				}
				h.env.FABRIKA_CONTROL_REVISION_BINDINGS = original
				for (
					const configuration of [
						undefined,
						JSON.stringify([{ ...h.policy, permissions: [...h.policy.permissions, { action: 'project.read', scope: null }] }]),
					]
				) {
					h.f.env.DATA_AUTHORITY_PROVISIONING_CONFIG = configuration
					await expect(h.enroller().enrollRevision(h.input)).rejects.toMatchObject({ httpStatus: 403 })
					expect(await h.establish(receipt)).toEqual({ ok: false, code: 'forbidden' })
				}
				expect(await h.controlRows()).toEqual(rows)
				expect(await h.env.REPOSITORIES.delivery.hasHostedBinding('builder', 'preview')).toBe(true)
			} finally {
				await h.close()
			}
		})

		test('private admission rejects browser/native public credentials and oversized streamed evidence', async () => {
			const h = await fixture(backend)
			try {
				for (const secret of ['wrong-secret-that-is-at-least-32-characters', iamCaller.secret]) {
					await expect(enrollPrivateControlRevision(h.env, { secret }, h.input)).rejects.toMatchObject({ httpStatus: 401 })
				}
				const handler = createFetchHandler(h.env, fakeControlProvider, unavailableSourceConnection('cloudflare'))
				let cancelled = false
				const body = new ReadableStream<Uint8Array>({
					pull(controller) {
						controller.enqueue(new Uint8Array(65536))
					},
					cancel() {
						cancelled = true
					},
				})
				const request = new Request(`https://control.test${REVISION_PROVISIONING_PATH}`, {
					method: 'POST',
					headers: { authorization: `Bearer ${controlKey}`, 'content-type': 'application/json' },
					body,
				})
				expect((await handler(request)).status).toBe(413)
				expect(cancelled).toBe(true)
				expect(
					(await handler(
						new Request('https://control.test/api/rpc', {
							method: 'POST',
							headers: { authorization: `Bearer ${controlKey}` },
							body: JSON.stringify({ method: 'enrollRevision', input: h.input }),
						}),
					)).status,
				).toBe(401)
				expect((await h.controlRows()).results).toHaveLength(0)
				expect((await h.iamRows()).results).toHaveLength(0)
			} finally {
				await h.close()
			}
		})
	})
}

test('Node provisioning composition uses the SDK and refuses partial or shared credentials', () => {
	expect(revisionProvisioningConfig({})).toEqual({})
	expect(() => revisionProvisioningConfig({ FABRIKA_CONTROL_REVISION_BINDINGS: '[]' })).toThrow('incomplete')
	const config = {
		FABRIKA_CONTROL_REVISION_BINDINGS: '[]',
		FABRIKA_CONTROL_REVISION_PROVISIONING_KEY: controlKey,
		FABRIKA_IAM_DATA_PROVISIONING_REGISTRATION: iamCaller.registrationId,
		FABRIKA_IAM_DATA_PROVISIONING_KEY: iamCaller.secret,
		FABRIKA_IAM_RPC_URL: 'http://127.0.0.1:18191',
	}
	expect(revisionProvisioningConfig(config).IAM_DATA_PROVISIONING).toBeInstanceOf(HttpIamDataAuthorityProvisioningRpc)
	expect(() => revisionProvisioningConfig({ ...config, FABRIKA_IAM_DATA_PROVISIONING_KEY: controlKey })).toThrow('invalid')
})
