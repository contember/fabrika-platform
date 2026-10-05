import { uuidv7 } from '@fabrika/auth-core'
import {
	parseZeropsCandidateEnrollment,
	parseZeropsRuntimeAllocationReceipt,
	parseZeropsRuntimeVersionAssignment,
	planZeropsRuntimePlacement,
} from '@fabrika/provider-zerops'
import type {
	ZeropsRuntimeUploadInput,
	ZeropsRuntimeUploadReceipt,
	ZeropsRuntimeVersionAssignment,
	ZeropsTrustedRuntimeUploadReceipt,
} from '@fabrika/provider-zerops'
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { createHarness, TestSqlDatabase } from '../../../iam/src/__tests__/helpers/harness'
import { oauthFixture } from '../../../iam/src/__tests__/helpers/oauth'
import { createIamDataAuthorityInspectionRpc, createIamDataAuthorityProvisioningRpc } from '../../../iam/src/data-authority-provisioning'
import { createIamRpc } from '../../../iam/src/rpc'
import { createPostgres } from '../../../platform-node/src/__tests__/helpers/postgres'
import { SourceTestDatabase } from '../../../source-zerops/src/__tests__/mutation-database'
import { preparedFixture } from '../../../source-zerops/src/__tests__/prepared-artifact.test'
import { attachZeropsPreparedArtifacts, HttpZeropsPreparedArtifactClient } from '../../../source-zerops/src/prepared-transport'
import { validateUploadUrl } from '../../../source-zerops/src/service'
import { createZeropsTrustedInstallationPort, zeropsTrustedInstallationOperationId } from '../../../source-zerops/src/trusted-installation'
import { RuntimePlacementRepository } from '../db/runtime-placement'
import type { Env } from '../env'
import { fixture as proxyFixture } from '../node/__tests__/zerops-runtime-selection.test'
import { createRuntimeAllocationHttp } from '../node/runtime-allocation-http'
import { createControlRuntimePlacement, parseRuntimePlacementCredentials } from '../node/runtime-placement'
import { ZEROPS_RUNTIME_SELECTION_MIGRATIONS } from '../node/zerops-runtime-selection'
import { Vault } from '../vault'
import { hasPostgres } from './helpers/postgres'

function archivePaths(bytes: Uint8Array): string[] {
	const paths: string[] = []
	for (let offset = 0; bytes[offset] !== 0 && offset < bytes.byteLength;) {
		const text = (start: number, length: number) =>
			new TextDecoder().decode(bytes.subarray(offset + start, offset + start + length)).replace(/\0.*$/s, '')
		const path = text(0, 100), prefix = text(345, 155), size = Number.parseInt(text(124, 12), 8)
		if (!Number.isSafeInteger(size) || size < 0 || offset + 512 + size > bytes.byteLength) throw new Error('Invalid Source role archive')
		paths.push(prefix ? `${prefix}/${path}` : path)
		offset += 512 + Math.ceil(size / 512) * 512
	}
	return paths
}

test('runtime reference inventory admits only the two new v2 keys and rejects inspection ID and managed coordinates', () => {
	const entry = {
		bindingId: uuidv7(),
		appId: 'demo',
		env: 'preview',
		refs: {
			FABRIKA_DATA_INSPECTION_KEY: 'env:FABRIKA_DATA_INSPECTION_KEY',
			FABRIKA_PROBE_SOURCE_KEY: 'env:FABRIKA_PROBE_SOURCE_KEY',
		},
	}
	expect(parseRuntimePlacementCredentials(JSON.stringify([entry]))).toEqual([entry])
	for (const name of ['FABRIKA_DATA_INSPECTION_ID', 'FABRIKA_DATABASE_URL', 'FABRIKA_CANDIDATE_PROBE_KEY', 'FABRIKA_SOURCE_RPC_KEY']) {
		expect(() => parseRuntimePlacementCredentials(JSON.stringify([{ ...entry, refs: { ...entry.refs, [name]: 'env:FORBIDDEN' } }]))).toThrow()
	}
})

for (const backend of ['sqlite', 'postgres'] satisfies Array<'sqlite' | 'postgres'>) {
	test.skipIf(!hasPostgres)(`Control reserves assignment before trusted Source HTTP upload and retains unknown custody on ${backend}`, async () => {
		const prepared = await preparedFixture({ backend })
		const data = await createPostgres('control_assignment_data')
		const iamDatabase = createHarness()
		const selectionDatabase = new SourceTestDatabase()
		let controlServer: ReturnType<typeof Bun.serve> | undefined
		try {
			const signal = new AbortController().signal, operationId = uuidv7(), control = prepared.allocationCustody
			prepared.setOpenDatabase(async input => ({ ...input, database: data.db, close: async () => {} }))
			const receipt = await prepared.client.prepare({ ...prepared.request, operationId: `preview-${operationId}` }, signal)
			const binding = await prepared.client.resolveBinding(receipt.sourceIdentity, prepared.request.allocationSha256, signal)
			const manifest = await prepared.client.resolveManifest(receipt.sourceIdentity, prepared.request.allocationSha256, signal)
			const plan = planZeropsRuntimePlacement(manifest, binding)
			const action = prepared.h.definition.actions[0]
			if (action === undefined || action.mode !== 'read') throw new Error('Sealed read-health action unavailable')
			const f = await oauthFixture(iamDatabase.repositories)
			f.env.DB = new TestSqlDatabase(iamDatabase.sqlite)
			await f.repositories.grants.createGrant({
				principalId: f.principal.id,
				app: plan.appId,
				permissions: [action.permission],
				scopeType: 'project',
				scopeValue: 'alpha',
			})
			const coordinates = await prepared.client.resolveAuthorityInspection(receipt.sourceIdentity, prepared.request.allocationSha256, signal)
			const inspector = { registrationId: 'assignment-inspector', secret: 'dedicated-assignment-inspector-key-'.repeat(2) }
			const provisioner = { registrationId: 'assignment-provisioner', secret: 'operator-assignment-provisioning-key-'.repeat(2) }
			const permissions = [{ action: action.permission, scope: { type: 'project', value: 'alpha' } }]
			f.env.DATA_AUTHORITY_CONFIG = JSON.stringify([{
				registrationId: coordinates.dataRegistrationId,
				secret: 'assignment-data-authority-key-'.repeat(2),
				appId: plan.appId,
				environment: plan.env,
				sources: [coordinates.source],
				targets: [],
				integrations: [],
				maxDispatchSeconds: 600,
				maxDispatchAttempts: 1,
			}])
			f.env.DATA_AUTHORITY_PROVISIONING_CONFIG = JSON.stringify([{
				...provisioner,
				dataRegistrationId: coordinates.dataRegistrationId,
				publishedSource: coordinates.publishedSource,
				appId: plan.appId,
				environment: plan.env,
				constraintsDigest: coordinates.target.constraintsDigest,
				sources: [coordinates.source],
				permissions,
				inspectionRegistrationIds: [inspector.registrationId],
			}])
			f.env.DATA_AUTHORITY_INSPECTION_CONFIG = JSON.stringify([{ ...inspector, targets: [], provisioningRegistrationIds: [provisioner.registrationId] }])
			const provision = createIamDataAuthorityProvisioningRpc(f.env)
			const enrolled = await provision.enrollTarget(provisioner, {
				requestId: uuidv7(),
				dataRegistrationId: coordinates.dataRegistrationId,
				publishedSource: coordinates.publishedSource,
				target: coordinates.target,
				permissions,
				metadata: { actionModelDigest: prepared.evidence.data.definitionSha256 },
			})
			if (!enrolled.ok) throw new Error('Actual exact IAM enrollment refused')
			const inspection = await provision.enrollInspectionTarget(provisioner, {
				requestId: uuidv7(),
				inspectionRegistrationId: inspector.registrationId,
				exactInput: coordinates,
			})
			if (!inspection.ok) throw new Error('Actual exact inspection enrollment refused')
			const iam = createIamRpc(f.env, { waitUntil: () => {} })
			const actor = await iam.mintToken({ app: plan.appId, session: f.sessionToken, requestId: uuidv7() })
			if (!actor.ok) throw new Error('Actual operator app credential unavailable')
			const issued = await iam.issueKey({
				app: plan.appId,
				credential: actor.token,
				requestId: uuidv7(),
				service: { label: 'Control assignment transport companion', permissions: [action.permission], scope: { type: 'project', value: 'alpha' } },
				expiresAt: Math.floor(Date.now() / 1000) + 600,
			})
			if (!issued.ok) throw new Error('Actual scoped probe service issuance refused')
			const minted = await iam.mintFromKey({ app: plan.appId, key: issued.token, requestId: uuidv7() })
			expect(minted.ok).toBe(true)
			for (const migration of ZEROPS_RUNTIME_SELECTION_MIGRATIONS) {
				for (const statement of migration.statements) await selectionDatabase.prepare(statement).run()
			}
			const proxy = await proxyFixture(selectionDatabase, {
				placement: binding,
				trustedVersionId: binding.allocation.trustedEmptyVersionId,
				generatedVersionId: binding.allocation.bootstrapVersionId,
				datasetId: prepared.evidence.data.datasetId,
				generation: prepared.evidence.data.generation,
				sourceGeneration: receipt.sourceIdentity.preparedArtifactSha256,
				executionFence: prepared.evidence.data.executionFence,
				definitionSha256: prepared.evidence.data.definitionSha256,
				migrationSha256: prepared.evidence.data.migration.sha256,
			})
			const native = control.native
			const versionUploads = new Map<string, string>()
			const api = {
				...native.api,
				async createAppVersion(input: Parameters<typeof native.api.createAppVersion>[0]) {
					const version = await native.api.createAppVersion(input)
					versionUploads.set(version.id, version.uploadUrl)
					return version
				},
				async listServiceEnv(input: Parameters<typeof native.api.listServiceEnv>[0]) {
					const values = await native.api.listServiceEnv(input)
					return input.serviceId === binding.allocation.postgresServiceId
						? [...values, {
							id: 'postgres-connection',
							key: 'connectionString',
							type: 'SYSTEM',
							content: `postgresql://test:secret@${plan.runtimeRoles.postgres}:5432/test`,
						}]
						: values
				},
				async getAppVersion(input: Parameters<typeof native.api.getAppVersion>[0]): Promise<Awaited<ReturnType<typeof native.api.getAppVersion>>> {
					const version = await native.api.getAppVersion(input)
					return version.serviceStackId === binding.allocation.trustedServiceId ? { ...version, status: 'UPLOADING' } : version
				},
			}
			const vaultKey = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64')
			const env: Env = {
				DB: control.controlDatabase,
				REPOSITORIES: control.repositories,
				FABRIKA_CONTROL_HOSTED_BINDINGS: JSON.stringify([control.hosted]),
				FABRIKA_CONTROL_VAULT_KEY: vaultKey,
				ENVIRONMENT: 'local',
				ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
				RUN_LOGS: prepared.blobs,
				DEPLOY_QUEUE: { send: async () => {} },
				WAIT_UNTIL: () => {},
				REPO_EVENTS: { verifyWebhook: async () => null, resolveInstallationId: async () => null },
			}
			const vault = await Vault.create(control.controlDatabase, vaultKey)
			const refs = {
				FABRIKA_CURSOR_KEY: 'env:CURSOR',
				FABRIKA_IAM_RPC_KEY: 'env:IAM_RPC',
				FABRIKA_DATA_IAM_KEY: 'env:DATA_IAM',
				FABRIKA_DATA_INSPECTION_KEY: 'env:FABRIKA_DATA_INSPECTION_KEY',
				FABRIKA_PROBE_SOURCE_KEY: 'env:FABRIKA_PROBE_SOURCE_KEY',
			}
			let credentials = JSON.stringify([{ bindingId: control.hosted.bindingId, appId: plan.appId, env: plan.env, refs }])
			const secretSource: Record<string, string | undefined> = {
				CURSOR: 'private-cursor-key',
				IAM_RPC: 'private-iam-rpc-key',
				DATA_IAM: 'private-data-iam-key',
				FABRIKA_DATA_INSPECTION_KEY: inspector.secret,
				FABRIKA_PROBE_SOURCE_KEY: issued.token,
			}
			const sourceErrors: string[] = []
			const nativeUploadUrls: boolean[] = []
			async function observeUpload(input: ZeropsRuntimeUploadInput & { readonly role: 'trusted' }): Promise<ZeropsTrustedRuntimeUploadReceipt>
			async function observeUpload(input: ZeropsRuntimeUploadInput & { readonly role: 'generated' }): Promise<ZeropsRuntimeUploadReceipt>
			async function observeUpload(input: ZeropsRuntimeUploadInput): Promise<ZeropsRuntimeUploadReceipt | ZeropsTrustedRuntimeUploadReceipt>
			async function observeUpload(input: ZeropsRuntimeUploadInput): Promise<ZeropsRuntimeUploadReceipt | ZeropsTrustedRuntimeUploadReceipt> {
				validateUploadUrl(input.uploadUrl)
				nativeUploadUrls.push(versionUploads.get(input.appVersionId) === input.uploadUrl)
				return input.role === 'trusted' ? prepared.port.upload({ ...input, role: 'trusted' }) : prepared.port.upload({ ...input, role: 'generated' })
			}
			const observedSource = attachZeropsPreparedArtifacts({ fetch: async () => new Response(null, { status: 404 }) }, {
				port: { ...prepared.port, upload: observeUpload },
				provisioningKey: 'prepared-private-key-'.repeat(3),
				mutationRpcKey: 'mutation-private-key-'.repeat(3),
			})
			const source = new HttpZeropsPreparedArtifactClient({
				baseUrl: 'http://source',
				provisioningKey: 'prepared-private-key-'.repeat(3),
				fetch: async (input, init) => {
					const response = await observedSource.fetch(new Request(input, init))
					if (!response.ok) {
						const error = z.object({
							error: z.object({ code: z.enum(['forbidden', 'conflict', 'busy', 'outcome-unknown', 'refused', 'unavailable']) }).strict(),
						}).strict().parse(await response.clone().json())
						sourceErrors.push(error.error.code)
					}
					return response
				},
			})
			const root = () =>
				createControlRuntimePlacement({
					env,
					api,
					allocations: async () => control.allocations,
					source,
					selection: proxy.selection(),
					bridges: [{
						...prepared.registeredBinding,
						sourceUrl: 'http://source',
						sourceServiceId: 'recorded-source',
						relayKey: 'separate-control-assignment-relay-key-'.repeat(2),
						candidateProbeKey: 'dedicated-assignment-candidate-probe-key-'.repeat(2),
					}],
					credentials: () => credentials,
					secretSource,
					sleep: async () => {},
				})
			const input = {
				bindingId: control.hosted.bindingId,
				projectId: prepared.h.project.id,
				revisionId: prepared.request.revisionId,
				revisionDigest: prepared.request.revisionDigest,
				operationId,
				datasetId: prepared.evidence.data.datasetId,
				compilationDigest: prepared.request.compilationDigest,
			}
			const before = native.calls.filter(call => call.method !== 'GET').length
			secretSource.FABRIKA_CONTROL_OTHER_KEY = issued.token
			await expect(root().preview.prepare(input, signal)).rejects.toMatchObject({ httpStatus: 403 })
			delete secretSource.FABRIKA_CONTROL_OTHER_KEY
			secretSource.FABRIKA_SOURCE_RPC_KEY = issued.token
			await expect(root().preview.prepare(input, signal)).rejects.toMatchObject({ httpStatus: 403 })
			delete secretSource.FABRIKA_SOURCE_RPC_KEY
			credentials = JSON.stringify([{
				bindingId: control.hosted.bindingId,
				appId: plan.appId,
				env: plan.env,
				refs: { ...refs, FABRIKA_PROBE_SOURCE_KEY: 'env:IAM_RPC' },
			}])
			await expect(root().preview.prepare(input, signal)).rejects.toMatchObject({ httpStatus: 403 })
			const foreignRef = await vault.putSecret(
				'platform',
				`runtime-trusted:${uuidv7()}/${plan.appId}/${plan.env}/FABRIKA_PROBE_SOURCE_KEY`,
				issued.token,
			)
			credentials = JSON.stringify([{
				bindingId: input.bindingId,
				appId: plan.appId,
				env: plan.env,
				refs: { ...refs, FABRIKA_PROBE_SOURCE_KEY: foreignRef },
			}])
			await expect(root().preview.prepare(input, signal)).rejects.toThrow('vault secret purpose mismatch')
			expect(native.calls.filter(call => call.method !== 'GET').length).toBe(before)
			const storedRef = await vault.putSecret(
				'platform',
				`runtime-trusted:${input.bindingId}/${plan.appId}/${plan.env}/FABRIKA_PROBE_SOURCE_KEY`,
				issued.token,
			)
			credentials = JSON.stringify([{
				bindingId: input.bindingId,
				appId: plan.appId,
				env: plan.env,
				refs: { ...refs, FABRIKA_PROBE_SOURCE_KEY: storedRef },
			}])
			const caller = { key: 'separate-assignment-read-key-'.repeat(2), bindingId: input.bindingId, appId: plan.appId, env: plan.env }
			const handler = createRuntimeAllocationHttp({
				callers: [caller],
				forbiddenKeys: [],
				hostedBindings: () => env.FABRIKA_CONTROL_HOSTED_BINDINGS,
				allocations: async () => control.allocations,
				versionAssignments: { read: (lookup, signal) => root().versionAssignments.read(lookup, signal) },
			})
			controlServer = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => handler.fetch(request) })
			const lookup = {
				bindingId: input.bindingId,
				operationId: prepared.request.allocationId,
				revisionId: input.revisionId,
				revisionDigest: input.revisionDigest,
				placementAttemptId: operationId,
			}
			const read = (body: unknown, key = caller.key) =>
				fetch(`${controlServer?.url.origin}/private/runtime-preview/allocation`, {
					method: 'POST',
					headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
					body: JSON.stringify(body),
				})
			expect((await read(lookup)).status).toBe(404)
			const { placementAttemptId: _attempt, ...ordinary } = lookup
			const ordinaryResult: unknown = await (await read(ordinary)).json()
			expect(ordinaryResult).toEqual({ result: prepared.allocation })
			let trustedPuts = 0, assigned: ZeropsRuntimeVersionAssignment | undefined, trustedBytes: Uint8Array<ArrayBuffer> | undefined
			let trustedPutIntent: unknown, trustedPutState: string | undefined
			let preActiveStatus: string | undefined, sourceHadCandidate: boolean | undefined
			prepared.setTrustedInstallation(createZeropsTrustedInstallationPort({
				store: prepared.store,
				async resolveVersionAssignment(upload, signal) {
					const response = await read({ ...lookup, placementAttemptId: upload.state.attemptId })
					expect(response.status).toBe(200)
					const envelope = z.object({
						result: z.object({
							allocation: z.unknown().transform(parseZeropsRuntimeAllocationReceipt),
							versionAssignment: z.unknown().transform(parseZeropsRuntimeVersionAssignment),
						}).strict(),
					}).strict().parse(await response.json())
					expect(envelope.result.allocation).toEqual(prepared.allocation)
					assigned = envelope.result.versionAssignment
					expect(assigned.attemptId).toBe(operationId)
					expect(assigned.placement).toEqual(binding)
					preActiveStatus = (await api.getAppVersion({ appVersionId: assigned.trustedVersionId, signal })).status
					sourceHadCandidate =
						await prepared.db.prepare('SELECT 1 AS present FROM source_zerops_prepared_candidates LIMIT 1').first<{ present: number }>() !== null
					return assigned
				},
				resolveInspection: async () => {
					const result = await createIamDataAuthorityInspectionRpc(f.env).inspectEnrollment(inspector, coordinates)
					if (!result.ok) throw new Error('Actual narrow IAM inspection refused')
					const { publishedSource: _publishedSource, source: _source, enrollmentKey: _key, ...enrollment } = result.enrollment
					return { registrationId: inspector.registrationId, enrollment: parseZeropsCandidateEnrollment(enrollment) }
				},
				uploadFetch: async (_url, init) => {
					trustedPuts++
					if (assigned === undefined) throw new Error('Trusted upload bypassed independent assignment read')
					trustedBytes = new Uint8Array(await new Response(init.body).arrayBuffer())
					const intent = await prepared.store.read(zeropsTrustedInstallationOperationId(binding.allocation.trustedServiceId, assigned.trustedVersionId))
					if (intent === null) throw new Error('Trusted PUT has no durable Source intent')
					trustedPutIntent = JSON.parse(intent.intent)
					trustedPutState = intent.state
					throw new Error('lost actual trusted upload reply')
				},
			}))
			await expect(root().preview.prepare(input, signal)).rejects.toThrow()
			expect(trustedPuts).toBe(1)
			expect(nativeUploadUrls).toEqual([true, true])
			expect(preActiveStatus).toBe('UPLOADING')
			expect(sourceHadCandidate).toBe(false)
			if (trustedBytes === undefined) throw new Error('Trusted Source PUT bytes unavailable')
			expect(trustedPutState).toBe('unknown')
			expect(trustedPutIntent).toMatchObject({ input: { trustedUploadSha256: createHash('sha256').update(trustedBytes).digest('hex') } })
			expect(sourceErrors).toContain('outcome-unknown')
			const trustedArchive = Bun.gunzipSync(trustedBytes)
			expect(archivePaths(trustedArchive)).toContain('.fabrika/installed-candidate.json')
			expect(new TextDecoder().decode(trustedArchive).includes(issued.token)).toBe(false)
			expect(new TextDecoder().decode(trustedArchive).includes(inspector.secret)).toBe(false)
			const custody = new RuntimePlacementRepository(control.controlDatabase), original = await custody.get(operationId)
			if (original?.version_assignment_json === null || original === null || assigned === undefined) {
				throw new Error('Actual upload did not reserve assignment')
			}
			expect(original.state).toBe('claimed')
			expect(parseZeropsRuntimeVersionAssignment(JSON.parse(original.version_assignment_json))).toEqual(assigned)
			expect(original.version_assignment_sha256).toBe(createHash('sha256').update(original.version_assignment_json).digest('hex'))
			const delivered = (await native.api.listServiceEnv({ serviceId: binding.allocation.trustedServiceId, signal })).filter(entry =>
				entry.type === 'USER'
			)
			expect(delivered.find(entry => entry.key === 'FABRIKA_PROBE_SOURCE_KEY')?.content === issued.token).toBe(true)
			expect(delivered.find(entry => entry.key === 'FABRIKA_DATA_INSPECTION_KEY')?.content === inspector.secret).toBe(true)
			expect(delivered.some(entry => entry.key === 'FABRIKA_DATA_INSPECTION_ID')).toBe(false)
			expect((await native.api.listServiceEnv({ serviceId: binding.allocation.generatedServiceId, signal })).filter(entry => entry.type === 'USER'))
				.toEqual([])
			expect(prepared.archives).toHaveLength(1)
			const generatedArchive = new TextDecoder().decode(prepared.archives[0])
			expect(archivePaths(prepared.archives[0] ?? new Uint8Array())).not.toContain('.fabrika/installed-candidate.json')
			expect(generatedArchive.includes(issued.token)).toBe(false)
			const writes = native.calls.filter(call => call.method !== 'GET').length
			await expect(root().preview.prepare(input, signal)).rejects.toMatchObject({ httpStatus: 503 })
			expect(trustedPuts).toBe(1)
			expect(native.calls.filter(call => call.method !== 'GET').length).toBe(writes)
			expect((await read({ ...lookup, placementAttemptId: uuidv7() })).status).toBe(404)
			expect((await read({ ...lookup, revisionDigest: 'f'.repeat(64) })).status).toBe(404)
			expect((await read({ ...lookup, bindingId: uuidv7() })).status).toBe(403)
			expect((await read({}, 'foreign-read-key-'.repeat(3))).status).toBe(401)
			expect((await read({ ...lookup, arbitrary: true })).status).toBe(400)
			secretSource.CURSOR = 'rotated-runtime-cursor-key'
			expect((await read(lookup)).status).toBe(409)
			secretSource.CURSOR = 'private-cursor-key'
			expect((await read(lookup)).status).toBe(200)
			const repositoryScope = `repository:${plan.repository.owner}/${plan.repository.name}`
			await control.controlDatabase.prepare('UPDATE runtime_placement_exclusions SET scope_key = ? WHERE operation_id = ? AND scope_key = ?')
				.bind('repository:foreign/demo', operationId, repositoryScope).run()
			expect((await read(lookup)).status).toBe(409)
			await control.controlDatabase.prepare('UPDATE runtime_placement_exclusions SET scope_key = ? WHERE operation_id = ? AND scope_key = ?')
				.bind(repositoryScope, operationId, 'repository:foreign/demo').run()
			expect((await read(lookup)).status).toBe(200)
			await control.controlDatabase.prepare('UPDATE runtime_placement_admissions SET version_assignment_json = ? WHERE operation_id = ?').bind(
				'{}',
				operationId,
			).run()
			expect((await read(lookup)).status).toBe(409)
			expect(trustedPuts).toBe(1)
		} finally {
			controlServer?.stop(true)
			selectionDatabase.sqlite.close()
			iamDatabase.sqlite.close()
			await data.close()
			await prepared.close()
		}
	}, 120_000)
}
