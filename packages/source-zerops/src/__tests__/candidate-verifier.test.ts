import type { SqlDatabase } from '@fabrika/platform'
import {
	createZeropsApi,
	createZeropsCandidateProbeHandler,
	createZeropsCandidateVerifier,
	finalizeZeropsRuntimePlacement,
	zeropsCandidateProof,
	zeropsRuntimePlacementSourceIdentity,
	zeropsRuntimeRolesFromAllocation,
} from '@fabrika/provider-zerops'
import type {
	ZeropsCandidateEnrollment,
	ZeropsCandidateIdentity,
	ZeropsCandidateKernel,
	ZeropsCandidateRuntimeProbe,
	ZeropsRuntimePlacementState,
	ZeropsRuntimePreviewPlacementBinding,
	ZeropsRuntimePreviewPlacementPlan,
} from '@fabrika/provider-zerops'
import { afterEach, expect, test } from 'bun:test'
import { TokenVerifier } from '../../../auth/src'
import type { DataDefinition } from '../../../data-contract/src'
import {
	createDataHttp,
	createGeneratedDataClient,
	createGeneratedDataHttpTransport,
	createGeneratedRuntimeHandler,
	createGeneratedRuntimeHttp,
	createIamDataAuthorizer,
	createTrustedFrontdoor,
	DataService,
} from '../../../data-core/src'
import { equipmentDefinition, id, query, SqliteTestDatabase } from '../../../data-core/src/__tests__/sql-harness'
import { compileDefinitionInstall } from '../../../data-core/src/sql-schema'
import { createHarness, TestSqlDatabase } from '../../../iam/src/__tests__/helpers/harness'
import { oauthFixture } from '../../../iam/src/__tests__/helpers/oauth'
import { createIamDataAuthorityRpc } from '../../../iam/src/data-authority'
import type { DataAuthorityRegistration } from '../../../iam/src/data-authority-config'
import {
	createIamDataAuthorityInspectionRpc,
	createIamDataAuthorityProvisioningRpc,
	resolveEnrolledAuthorityTarget,
} from '../../../iam/src/data-authority-provisioning'
import { createIamRpc } from '../../../iam/src/rpc'
import { buildServices } from '../../../iam/src/services'
import { mintToken } from '../../../iam/src/tokens'
import { allocation, config, descriptor } from '../../../provider-zerops/src/__tests__/runtime-placement-fixture'
import { compileFabrikaManifest } from '../../../provider-zerops/src/manifest'
import { planZeropsRuntimePlacement } from '../../../provider-zerops/src/runtime-placement'
import type { ZeropsAuthorityInspectionInput } from '../authority-inspection'

const close: (() => void)[] = []
afterEach(() => {
	for (const dispose of close.splice(0)) dispose()
})

export async function fixture(
	prepared?: {
		placement: ZeropsRuntimePreviewPlacementBinding
		plan: ZeropsRuntimePreviewPlacementPlan
		definition: DataDefinition
		kernel: ZeropsCandidateKernel
		database: SqlDatabase
		authorityInspection?: ZeropsAuthorityInspectionInput
		state?: ZeropsRuntimePlacementState
	},
) {
	const iam = createHarness(), data = new SqliteTestDatabase()
	const appId = prepared?.placement.appId ?? 'demo'
	const definition = prepared ? structuredClone(prepared.definition) : equipmentDefinition(), action = definition.actions[0]
	if (!action) throw new Error('Missing action')
	if (!prepared) {
		action.mode = 'read'
		action.permission = 'project.write'
		action.transitionIds = []
		action.access = action.access.map(access => ({ ...access, operations: ['read'], writeFields: [], where: { all: [] } }))
		definition.workflows = []
	}
	const access = action.access[0]
	if (!access) throw new Error('Missing action access')
	const healthQuery = query(access.entityId, access.readFields.slice(0, 1))
	const database = prepared?.database ?? data
	close.push(() => iam.sqlite.close(), () => data.sqlite.close())
	const f = await oauthFixture(iam.repositories)
	await f.repositories.grants.createGrant({
		principalId: f.principal.id,
		app: appId,
		permissions: [action.permission],
		scopeType: 'project',
		scopeValue: 'alpha',
	})
	f.env.DB = new TestSqlDatabase(iam.sqlite)
	const revisionId = prepared?.kernel.revisionId ?? id(701),
		datasetId = prepared?.kernel.datasetId ?? id(702),
		generation = prepared?.kernel.generation ?? 'c'.repeat(64),
		constraintsDigest = prepared?.authorityInspection?.target.constraintsDigest ?? 'd'.repeat(64)
	const allocated = prepared?.placement.allocation
		?? { ...allocation, request: { ...allocation.request, roles: { ...allocation.request.roles, revisionId } } }
	const roles = zeropsRuntimeRolesFromAllocation(allocated)
	const placement = prepared?.placement
		?? finalizeZeropsRuntimePlacement(allocated, { commitSha: 'a'.repeat(40), sourceDescriptorSha256: descriptor.sha256 })
	const plan = prepared?.plan
		?? planZeropsRuntimePlacement(
			compileFabrikaManifest({ ...config, target: { ...config.target, runtimeRoles: roles } }, 'preview', descriptor, placement),
			placement,
		)
	const state = prepared?.state ?? {
		attemptId: 'probe-attempt',
		trustedProjectId: placement.trustedProjectId,
		executionProjectId: placement.executionProjectId,
		trustedServiceId: allocated.trustedServiceId,
		postgresServiceId: allocated.postgresServiceId,
		generatedServiceId: allocated.generatedServiceId,
		trustedVersionId: 'trusted-code-version',
		generatedVersionId: 'generated-code-version',
		processIds: [],
		userDataProcesses: [],
	}
	const candidate: ZeropsCandidateIdentity = {
		appId: placement.appId,
		env: placement.env,
		repository: placement.repository,
		sourceIdentity: zeropsRuntimePlacementSourceIdentity(placement),
		sourceDescriptorSha256: plan.sourceDescriptorSha256,
		allocationSha256: roles.allocationSha256,
		trustedProjectId: placement.trustedProjectId,
		executionProjectId: placement.executionProjectId,
		trustedServiceId: state.trustedServiceId,
		postgresServiceId: state.postgresServiceId,
		generatedServiceId: state.generatedServiceId,
		trustedHostname: roles.trusted,
		generatedHostname: roles.generated,
		trustedVersionId: state.trustedVersionId,
		generatedVersionId: state.generatedVersionId,
	}
	const install = await compileDefinitionInstall({ definition, dialect: 'sqlite', datasetId, revisionId, generation, executionFence: 1 })
	if (!prepared) await data.batch(install.statements.map(statement => data.prepare(statement.text).bind(...statement.values)))
	const registration: DataAuthorityRegistration = {
		registrationId: prepared?.authorityInspection?.dataRegistrationId ?? 'trusted-data',
		secret: 'private-data-registration-secret-not-probe',
		appId,
		environment: 'preview',
		sources: [{ app: appId, audience: appId }],
		targets: [],
		integrations: [],
		maxDispatchSeconds: 600,
		maxDispatchAttempts: 3,
	}
	const policy = {
		registrationId: 'provisioner',
		secret: 'private-provisioner-secret-not-data-probe',
		dataRegistrationId: registration.registrationId,
		publishedSource: prepared?.authorityInspection?.publishedSource ?? { sourceBindingId: 'source-binding', registrationSha256: 'a'.repeat(64) },
		appId,
		environment: 'preview',
		constraintsDigest,
		sources: registration.sources,
		permissions: [{ action: action.permission, scope: { type: 'project', value: 'alpha' } }],
		inspectionRegistrationIds: ['candidate-inspector'],
	}
	f.env.DATA_AUTHORITY_CONFIG = JSON.stringify([registration])
	f.env.DATA_AUTHORITY_PROVISIONING_CONFIG = JSON.stringify([policy])
	const target = { appId, environment: 'preview', datasetId, revisionId, actionId: action.id, constraintsDigest }
	const inspectionInput = {
		dataRegistrationId: registration.registrationId,
		publishedSource: policy.publishedSource,
		target,
		source: { app: appId, audience: appId },
	}
	f.env.DATA_AUTHORITY_INSPECTION_CONFIG = JSON.stringify([{
		registrationId: 'candidate-inspector',
		secret: 'candidate-inspection-secret-'.repeat(2),
		targets: [],
		provisioningRegistrationIds: [policy.registrationId],
	}])
	const enrollmentResult = await createIamDataAuthorityProvisioningRpc(f.env).enrollTarget({
		registrationId: policy.registrationId,
		secret: policy.secret,
	}, {
		requestId: 'enroll-candidate',
		dataRegistrationId: registration.registrationId,
		publishedSource: policy.publishedSource,
		target,
		permissions: policy.permissions,
		metadata: { actionModelDigest: install.definitionDigest },
	})
	if (!enrollmentResult.ok) throw new Error('Real IAM enrollment failed')
	const inspectionGrant = await createIamDataAuthorityProvisioningRpc(f.env).enrollInspectionTarget({
		registrationId: policy.registrationId,
		secret: policy.secret,
	}, { requestId: 'enroll-candidate-inspection', inspectionRegistrationId: 'candidate-inspector', exactInput: inspectionInput })
	if (!inspectionGrant.ok) throw new Error('Real IAM inspection enrollment failed')
	const enrolled = await resolveEnrolledAuthorityTarget(buildServices(f.env), registration, target, { app: appId, audience: appId })
	if (!enrolled) throw new Error('Missing live IAM enrollment')
	const kernel: ZeropsCandidateKernel = prepared?.kernel
		?? { datasetId, revisionId, generation, executionFence: 1, definitionDigest: install.definitionDigest }
	const enrollment: ZeropsCandidateEnrollment = {
		registrationId: registration.registrationId,
		appId,
		env: 'preview',
		datasetId,
		revisionId,
		actionId: action.id,
		constraintsDigest,
		actionModelDigest: kernel.definitionDigest,
		iamGeneration: enrolled.enrollmentPolicyDigest,
		enabled: true,
	}
	const minted = (await mintToken(buildServices(f.env), f.env, { app: appId, session: f.sessionToken, requestId: 'candidate-source-jwt' })).result
	if (!minted.ok) throw new Error('Missing actual source JWT')
	const sourceJwt = minted.token
	const cursorKey = await crypto.subtle.importKey('raw', new Uint8Array(32).fill(9), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
	const service = new DataService({
		database,
		binding: {
			projectId: id(703),
			appId,
			environment: 'preview',
			datasetId,
			revisionId,
			generation,
			executionFence: 1,
			constraintsDigest,
			scope: { type: 'project', value: 'alpha' },
		},
		definition,
		operatorPolicy: { entityAccess: action.access, owner: 'any', scopes: null },
		cursorKey,
		integrations: [],
		authorizer: createIamDataAuthorizer(createIamDataAuthorityRpc(f.env), { registrationId: registration.registrationId, secret: registration.secret }),
	})
	await service.initializeCustody()
	const verifier = new TokenVerifier(createIamRpc(f.env, { waitUntil: () => {} }), f.env.ISSUER, appId)
	const sourceVerifier = {
		async verify(token: string) {
			const result = await verifier.verify(token)
			return result.ok ? result.claims : null
		},
	}
	const dataHttp = createDataHttp(service)
	let generatedCalls = 0, bridgeCalls = 0, nativeReads = 0
	let responseFault: 'none' | 'identity' | 'kernel' | 'challenge' | 'extra' | 'redirect' | 'oversize' | 'lost' | 'cancel' = 'none'
	let nativeDrift = false, driftAfterHealth = false, foreignVersionProject = false
	const controller = new AbortController()
	const generated = createGeneratedRuntimeHandler({
		async invoke(input) {
			expect(input.action.id).toBe(action.id)
			expect(input.invocation.capability).toHaveLength(43)
			const result = await createGeneratedDataClient({
				invocationId: input.invocation.id,
				capability: input.invocation.capability,
				transport: createGeneratedDataHttpTransport({
					endpoint: plan.transport.dataUrl,
					fetcher: {
						async fetch(request) {
							expect(request.url).toBe(plan.transport.dataUrl)
							expect(request.method).toBe('POST')
							expect([...request.headers.keys()]).toEqual(['content-type'])
							return dataHttp.fetch(request)
						},
					},
				}),
			}).query(healthQuery)
			return Response.json(result)
		},
	})
	const runtime = createGeneratedRuntimeHttp({
		origin: plan.transport.generatedUrl,
		fetcher: {
			async fetch(request) {
				generatedCalls++
				expect(new URL(request.url).origin).toBe(roles.generatedOrigin)
				expect(new URL(request.url).pathname).toBe('/candidate-read')
				expect([...request.headers.keys()]).toEqual(['content-type', 'x-fabrika-invocation'])
				expect(request.headers.get('authorization')).toBeNull()
				expect(request.headers.get('cookie')).toBeNull()
				expect(request.headers.get('x-fabrika-token')).toBeNull()
				return generated.fetch(request)
			},
		},
	})
	const hooks: ZeropsCandidateRuntimeProbe = {
		async inspectEnrollment() {
			const current = await resolveEnrolledAuthorityTarget(buildServices(f.env), registration, target, { app: appId, audience: appId })
			if (!current) throw new Error('Enrollment disabled')
			return { ...enrollment, iamGeneration: current.enrollmentPolicyDigest }
		},
		async runReadOnlyHealth(challenge, signal) {
			let kernelHealthy = false, generatedHealthy = false
			const frontdoor = createTrustedFrontdoor({
				definition,
				routes: [{ path: '/candidate-read', method: 'GET', actionId: action.id }],
				sourceApp: appId,
				sourceAudience: appId,
				allowedOrigins: [],
				verifier: sourceVerifier,
				dataService: service,
				runtime: {
					async invoke(input) {
						const response = await runtime.invoke(input)
						if (!response.ok) throw new Error('Generated health failed')
						const result = await service.execute({
							version: 1,
							requestId: crypto.randomUUID(),
							capability: input.invocation.capability,
							command: { type: 'query', query: healthQuery },
						})
						if (result.type !== 'query') throw new Error('Kernel health failed')
						kernelHealthy = true
						generatedHealthy = true
						return response
					},
				},
			})
			const response = await frontdoor.fetch(
				new Request('https://candidate.invalid/candidate-read', {
					headers: { 'x-fabrika-token': sourceJwt, authorization: 'canary-user-authority', cookie: 'canary-user-cookie' },
					signal,
				}),
			)
			await response.arrayBuffer()
			if (!response.ok || !kernelHealthy || !generatedHealthy) throw new Error('Candidate runtime failed')
			if (driftAfterHealth) await database.prepare('UPDATE data_dataset_state SET execution_fence = 2').run()
			return { challenge, kernel, proof: zeropsCandidateProof(candidate, kernel, enrollment) }
		},
	}
	const handler = createZeropsCandidateProbeHandler({
		privateProbeHttp: { key: 'private-probe-http-key-not-IAM-not-Source-RPC' },
		candidate,
		kernel,
		enrollment,
		database,
		runtime: hooks,
	})
	const api = createZeropsApi({
		token: 'operator-private-pat',
		fetchImpl: async (url, init) => {
			expect(new Headers(init?.headers).get('authorization')).toBe('Bearer operator-private-pat')
			nativeReads++
			const path = new URL(String(url)).pathname
			const trusted = path.includes(candidate.trustedServiceId) || path.includes(candidate.trustedVersionId)
			const serviceId = trusted ? candidate.trustedServiceId : candidate.generatedServiceId
			const projectId = trusted ? candidate.trustedProjectId : candidate.executionProjectId
			const versionId = trusted ? candidate.trustedVersionId : candidate.generatedVersionId
			if (path.includes('/app-version/')) {
				return Response.json({
					id: versionId,
					serviceStackId: serviceId,
					projectId: foreignVersionProject ? 'foreign-project' : projectId,
					status: 'ACTIVE',
				})
			}
			return Response.json({
				id: serviceId,
				name: trusted ? candidate.trustedHostname : candidate.generatedHostname,
				projectId,
				status: 'ACTIVE',
				subdomainAccess: !trusted,
				activeAppVersion: { id: nativeDrift ? 'foreign-version' : versionId },
			})
		},
	})
	const bridge = {
		projectId: candidate.trustedProjectId,
		key: 'private-probe-http-key-not-IAM-not-Source-RPC',
		async fetch(request: Request) {
			bridgeCalls++
			expect(request.url).toBe(`http://${candidate.trustedHostname}:8080/__fabrika/private/candidate-probe`)
			expect(request.redirect).toBe('error')
			expect([...request.headers.keys()]).toEqual(['content-type', 'x-fabrika-rollout-key'])
			if (responseFault === 'lost') throw new Error('private-credential reply lost')
			if (responseFault === 'redirect') return new Response(null, { status: 302, headers: { location: roles.dataOrigin } })
			if (responseFault === 'oversize') return new Response('x'.repeat(20_000), { headers: { 'content-type': 'application/json' } })
			const response = await handler.fetch(request)
			if (responseFault === 'cancel') controller.abort()
			if (!response.ok || responseFault === 'none') return response
			const raw: unknown = await response.json()
			if (typeof raw !== 'object' || raw === null) throw new Error('Missing proof')
			if (responseFault === 'identity') Object.assign(raw, { candidate: { ...candidate, trustedVersionId: 'prior-healthy' } })
			if (responseFault === 'kernel') Object.assign(raw, { kernel: { ...kernel, executionFence: 2 } })
			if (responseFault === 'challenge') Object.assign(raw, { challenge: crypto.randomUUID() })
			if (responseFault === 'extra') Object.assign(raw, { permission: 'admin' })
			return Response.json(raw)
		},
	}
	const port = createZeropsCandidateVerifier({ api, privateProbeHttp: bridge, resolveRegistration: async () => ({ placement, kernel, enrollment }) })
	const input = { plan, state, signal: controller.signal }
	return {
		port,
		api,
		placement,
		input,
		candidate,
		kernel,
		enrollment,
		handler,
		data,
		iam,
		f,
		bridge,
		inspectionInput,
		async inspectEnrollment() {
			const result = await createIamDataAuthorityInspectionRpc(f.env).inspectEnrollment({
				registrationId: 'candidate-inspector',
				secret: 'candidate-inspection-secret-'.repeat(2),
			}, inspectionInput)
			if (!result.ok) throw new Error('Live IAM inspection refused')
			const { publishedSource: _publishedSource, source: _source, enrollmentKey: _enrollmentKey, ...enrollment } = result.enrollment
			return enrollment
		},
		controller,
		service,
		dataHttp,
		calls: () => ({ generatedCalls, bridgeCalls, nativeReads }),
		fault: (fault: typeof responseFault) => {
			responseFault = fault
		},
		driftNative: () => {
			nativeDrift = true
		},
		setForeignVersionProject: (foreign: boolean) => {
			foreignVersionProject = foreign
		},
		driftAfterHealth: () => {
			driftAfterHealth = true
		},
		disableEnrollment: () => {
			f.env.DATA_AUTHORITY_PROVISIONING_CONFIG = '[]'
		},
	}
}

test('private candidate probe runs real IAM enrollment, JWT verification, frontdoor, generated HTTP and DATA capability queries', async () => {
	const h = await fixture()
	const proof = await h.port.verifyCandidate(h.input)
	expect(proof.kernel).toEqual(h.kernel)
	expect(proof.candidate).toEqual(h.candidate)
	expect(h.calls()).toEqual({ generatedCalls: 1, bridgeCalls: 1, nativeReads: 8 })
	expect(h.data.sqlite.query('SELECT * FROM data_audit WHERE kind = ?').all('query')).toHaveLength(2)
	expect(h.iam.sqlite.query('SELECT * FROM iam_data_authority_targets').all()).toHaveLength(1)
	expect(h.iam.sqlite.query('SELECT * FROM iam_data_authorities').all()).toHaveLength(1)
	expect(h.data.sqlite.query<{ state: string }, []>('SELECT state FROM data_invocations').get()?.state).toBe('completed')
})

test('live kernel generation/fence and IAM enrollment drift deny before any generated call', async () => {
	for (const fault of ['generation', 'fence', 'enrollment']) {
		const h = await fixture()
		if (fault === 'generation') await h.data.prepare('UPDATE data_dataset_state SET generation = ?').bind('e'.repeat(64)).run()
		if (fault === 'fence') await h.data.prepare('UPDATE data_dataset_state SET execution_fence = 2').run()
		if (fault === 'enrollment') h.disableEnrollment()
		await expect(h.port.probe(h.input)).rejects.toThrow('candidate verification refused')
		expect(h.calls().generatedCalls).toBe(0)
	}
})

test('kernel drift after a successful real health execution cannot issue a receipt', async () => {
	const h = await fixture()
	h.driftAfterHealth()
	await expect(h.port.probe(h.input)).rejects.toThrow('candidate verification refused')
	expect(h.calls().generatedCalls).toBe(1)
})

test('recorded bootstrap/prior healthy versions, foreign IDs and bridge project mismatch cannot dispatch', async () => {
	const h = await fixture()
	await expect(h.port.probe({ ...h.input, state: { ...h.input.state, trustedVersionId: allocation.trustedEmptyVersionId } })).rejects.toThrow()
	await expect(h.port.probe({ ...h.input, state: { ...h.input.state, generatedVersionId: allocation.bootstrapVersionId } })).rejects.toThrow()
	await expect(h.port.probe({ ...h.input, state: { ...h.input.state, trustedServiceId: 'foreign' } })).rejects.toThrow()
	const foreignBridge = createZeropsCandidateVerifier({
		api: h.api,
		privateProbeHttp: { ...h.bridge, projectId: 'foreign' },
		resolveRegistration: async () => ({ placement: h.placement, kernel: h.kernel, enrollment: h.enrollment }),
	})
	await expect(foreignBridge.probe(h.input)).rejects.toThrow()
	h.driftNative()
	await expect(h.port.probe(h.input)).rejects.toThrow()
	expect(h.calls().bridgeCalls).toBe(0)
})

const responseFaults: ('identity' | 'kernel' | 'challenge' | 'extra' | 'redirect' | 'oversize' | 'lost' | 'cancel')[] = [
	'identity',
	'kernel',
	'challenge',
	'extra',
	'redirect',
	'oversize',
	'lost',
	'cancel',
]
for (const fault of responseFaults) {
	test(`private HTTP ${fault} cannot produce health or a reusable receipt`, async () => {
		const h = await fixture()
		h.fault(fault)
		await expect(h.port.probe(h.input)).rejects.toThrow('candidate verification refused')
		expect(h.calls().bridgeCalls).toBe(1)
	})
}

test('public URLs, wrong private credential, unknown fields, and missing capability are refused', async () => {
	const h = await fixture()
	const url = `http://${h.candidate.trustedHostname}:8080/__fabrika/private/candidate-probe`
	for (
		const request of [
			new Request(url, { method: 'POST', headers: { 'x-fabrika-rollout-key': 'wrong' } }),
			new Request('https://public.example.test/__fabrika/private/candidate-probe', {
				method: 'POST',
				headers: { 'x-fabrika-rollout-key': h.bridge.key },
			}),
			new Request(url, {
				method: 'POST',
				headers: { 'x-fabrika-rollout-key': h.bridge.key, 'content-type': 'application/json' },
				body: JSON.stringify({ admin: true }),
			}),
		]
	) {
		expect((await h.handler.fetch(request)).status).toBe(404)
	}
	const response = await h.dataHttp.fetch(
		new Request('https://data.invalid/data', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ version: 1, requestId: id(801), capability: 'A'.repeat(43), command: { type: 'query', query: query(id(10), [id(11)]) } }),
		}),
	)
	expect(response.status).toBe(403)
	expect(h.calls().generatedCalls).toBe(0)
})
