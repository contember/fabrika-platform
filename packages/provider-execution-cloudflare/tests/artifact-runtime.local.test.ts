import { uuidv7 } from '@fabrika/auth-core'
import { Database } from 'bun:sqlite'
import { describe, expect, mock, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { trustedCompilerFixture } from '../../builder-hosted-spike/src/trusted-compiler.test'
import { createHarness as createControlHarness } from '../../control/src/__tests__/helpers/harness'
import { deliveryRegistrationIdentity } from '../../control/src/delivery-registration'
import { createRevisionProvisioner } from '../../control/src/revision-provisioning'
import type { DataRequest, DataResult } from '../../data-contract/src/index'
import { canonicalJson } from '../../data-core/src/index'
import { custodyDdl } from '../../data-core/src/outbox-schema'
import { compileDefinitionInstall } from '../../data-core/src/sql-schema'
import { createHarness, TestSqlDatabase } from '../../iam/src/__tests__/helpers/harness'
import { oauthFixture } from '../../iam/src/__tests__/helpers/oauth'
import { createIamDataAuthorityRpc } from '../../iam/src/data-authority'
import { createIamDataAuthorityInspectionRpc, createIamDataAuthorityProvisioningRpc } from '../../iam/src/data-authority-provisioning'
import { createIamRpc } from '../../iam/src/rpc'
import { readNativeCandidateIdentity } from '../../provider-cloudflare/src/runtime-rollout-native'
import { workerBuildReceiptSchema, workerBuildRequestSchema } from '../src/artifact-protocol'
import { hash } from '../src/schemas'
import { artifactBuildFixture, dockerBuildFixture } from './artifact-broker.local.test'

const environment = z.object({ FABRIKA_TEST_CLOUDFLARE_BROKER_IMAGE: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional() }).parse(process.env)
const suite = environment.FABRIKA_TEST_CLOUDFLARE_BROKER_IMAGE ? describe : describe.skip
mock.module('cloudflare:workers', () => ({
	WorkerEntrypoint: class<E> {
		constructor(readonly ctx: unknown, readonly env: E) {}
	},
	DurableObject: class<E> {
		constructor(readonly ctx: unknown, readonly env: E) {}
	},
}))
interface WorkerModule {
	default: { fetch(request: Request, environment: object): Promise<Response> }
}
function workerModule(value: unknown): value is WorkerModule {
	return typeof value === 'object' && value !== null && 'default' in value && typeof value.default === 'object' && value.default !== null
		&& 'fetch' in value.default && typeof value.default.fetch === 'function'
}
interface DataEntry {
	execute(request: DataRequest): Promise<DataResult>
}
function dataEntry(value: unknown): value is DataEntry {
	return typeof value === 'object' && value !== null && 'execute' in value && typeof value.execute === 'function'
}

suite('actual offline emitted Worker modules with SQLite D1 port and native IAM kernels', () => {
	test('automatic installed probe uses real enrollment, JWT, generated Data RPC and live revocation', async () => {
		const fixture = await trustedCompilerFixture()
		const iam = createHarness()
		const control = createControlHarness()
		const data = new Database(':memory:')
		const directory = await mkdtemp('/tmp/opencode/native-emitted-workers-')
		try {
			const oauth = await oauthFixture(iam.repositories)
			oauth.env.DB = new TestSqlDatabase(iam.sqlite)
			const appId = fixture.registration.binding.application.appId
			await control.repositories.registry.createApp({
				id: appId,
				repoUrl: `github.com/${fixture.registration.source.owner}/${fixture.registration.source.repository}`,
				githubInstallationId: fixture.registration.source.installationId,
			})
			await control.repositories.registry.upsertAppEnv({
				appId,
				env: fixture.registration.binding.application.environment,
				provider: 'cloudflare',
				namespaceId: null,
				providerTargetJson: '{"provider":"cloudflare","version":1,"payload":{}}',
				providerArtifactJson: '{"provider":"cloudflare","version":1,"payload":{}}',
			})
			const deliveryRegistration = await deliveryRegistrationIdentity(control.repositories, appId, fixture.registration.binding.application.environment)
			const source = { app: appId, audience: appId }
			const binding = {
				projectId: fixture.project.id,
				appId,
				environment: 'preview',
				datasetId: uuidv7(),
				revisionId: fixture.revision.id,
				generation: fixture.revision.digest,
				executionFence: 1,
				constraintsDigest: fixture.registration.binding.dataConstraintsDigest,
			}
			const action = fixture.definition.actions[0]
			const access = action?.access[0]
			if (!action || !access) throw new Error('Missing read fixture')
			const query = {
				entityId: access.entityId,
				fields: [...access.readFields],
				where: { all: [] },
				orderBy: [],
				relations: [],
				count: false,
				page: { limit: 25, cursor: null },
			}
			const target = {
				appId,
				environment: binding.environment,
				datasetId: binding.datasetId,
				revisionId: binding.revisionId,
				actionId: action.id,
				constraintsDigest: binding.constraintsDigest,
			}
			const provisioner = { registrationId: 'provisioner', secret: 'private-provisioner-key-32-bytes-long' }
			const inspector = { registrationId: 'inspector', secret: 'private-inspector-key-32-bytes-long' }
			const registrationId = 'data-service'
			const dataKey = 'private-data-service-key-32-bytes-long'
			const publishedSource = {
				sourceBindingId: fixture.registration.binding.sourceBindingId,
				registrationSha256: deliveryRegistration.sha256,
			}
			const inspectionInput = { dataRegistrationId: registrationId, publishedSource, target, source }
			const permission = { action: action.permission, scope: null }
			oauth.env.DATA_AUTHORITY_CONFIG = JSON.stringify([{
				registrationId,
				secret: dataKey,
				appId,
				environment: binding.environment,
				sources: [source],
				targets: [],
				integrations: [],
				maxDispatchSeconds: 600,
				maxDispatchAttempts: 3,
			}])
			oauth.env.DATA_AUTHORITY_PROVISIONING_CONFIG = JSON.stringify([{
				...provisioner,
				dataRegistrationId: registrationId,
				appId,
				environment: binding.environment,
				publishedSource,
				constraintsDigest: binding.constraintsDigest,
				sources: [source],
				permissions: [permission],
				inspectionRegistrationIds: [inspector.registrationId],
			}])
			oauth.env.DATA_AUTHORITY_INSPECTION_CONFIG = JSON.stringify([{
				...inspector,
				targets: [],
				provisioningRegistrationIds: [provisioner.registrationId],
			}])
			const modelDigest = await hash(canonicalJson(fixture.definition))
			const authorityProvisioning = createIamDataAuthorityProvisioningRpc(oauth.env)
			expect(Object.keys(createIamDataAuthorityInspectionRpc(oauth.env))).toEqual(['inspectEnrollment'])
			const { IamDataAuthorityInspection } = await import('../../iam/src/index')
			const inspectorEntrypoint: unknown = Reflect.construct(IamDataAuthorityInspection, [{ waitUntil: () => {} }, oauth.env])
			if (!(inspectorEntrypoint instanceof IamDataAuthorityInspection)) throw new Error('Missing native inspector entrypoint')
			const authorityInspection = inspectorEntrypoint
			expect(Reflect.has(authorityInspection, 'enrollTarget')).toBe(false)
			expect(Reflect.has(authorityInspection, 'enrollInspectionTarget')).toBe(false)
			expect((await authorityInspection.inspectEnrollment(inspector, inspectionInput)).ok).toBe(false)
			const provisionerPort = createRevisionProvisioner({
				repositories: control.repositories,
				iam: authorityProvisioning,
				caller: provisioner,
				hostedBindings: () =>
					JSON.stringify([{ bindingId: fixture.registration.binding.id, registration: deliveryRegistration, source: fixture.registration.source }]),
				dataBindings: () =>
					JSON.stringify([{
						bindingId: fixture.registration.binding.id,
						sourceBindingId: publishedSource.sourceBindingId,
						dataRegistrationId: registrationId,
						constraintsDigest: binding.constraintsDigest,
						permissions: [permission],
						inspectionReaders: [{ inspectionRegistrationId: inspector.registrationId, source }],
					}]),
			})
			const provisioned = await provisionerPort.enrollRevision({
				bindingId: fixture.registration.binding.id,
				revisionId: fixture.revision.id,
				revisionDigest: fixture.revision.digest,
				datasetId: binding.datasetId,
				modelDigest,
				revision: {
					id: fixture.revision.id,
					digest: fixture.revision.digest,
					files: fixture.revision.files,
					plan: fixture.revision.plan,
					definition: fixture.definition,
				},
			})
			expect(provisioned.inspectionTargets?.map(entry => entry.exactInput)).toEqual([inspectionInput])
			const enrollment = await authorityInspection.inspectEnrollment(inspector, inspectionInput)
			if (!enrollment.ok) throw new Error('Missing actual enrolled identity')
			const credentialExpiresAt = Math.floor(Date.now() / 1000) + 3600
			await iam.repositories.grants.createGrant({
				principalId: oauth.principal.id,
				app: appId,
				permissions: [action.permission],
				scopeType: null,
				scopeValue: null,
				expiresAt: credentialExpiresAt,
			})
			const iamRpc = createIamRpc(oauth.env, { waitUntil: () => {} })
			const operator = await iamRpc.mintToken({ app: appId, session: oauth.sessionToken, requestId: uuidv7() })
			if (!operator.ok) throw new Error('Missing authenticated operator identity')
			const issued = await iamRpc.issueKey({
				app: appId,
				credential: operator.token,
				requestId: uuidv7(),
				service: { label: 'Native candidate read-only health', permissions: [action.permission], scope: null },
				expiresAt: credentialExpiresAt,
			})
			if (!issued.ok || !issued.principalId) throw new Error('Missing operator-issued service credential')
			expect((await iam.repositories.principals.getPrincipalById(issued.principalId))?.type).toBe('service')
			const grants = await iam.repositories.grants.getActiveGrantsForApp(issued.principalId, appId)
			expect(grants).toHaveLength(1)
			const serviceGrant = grants[0]
			if (!serviceGrant) throw new Error('Missing service read grant')
			expect(serviceGrant.permissions).toBe(JSON.stringify([action.permission]))
			expect(serviceGrant.scope_type).toBeNull()
			expect(serviceGrant.scope_value).toBeNull()
			expect(serviceGrant.expires_at).toBe(credentialExpiresAt)
			const sourceKey = issued.token
			const serviceJwt = await iamRpc.mintFromKey({ app: appId, key: sourceKey, requestId: uuidv7() })
			expect(serviceJwt.ok).toBe(true)
			if (!serviceJwt.ok) throw new Error('Missing genuine service JWT')
			const request = await artifactBuildFixture(
				`export default { async fetch(request, data) { return Response.json(await data.query(${JSON.stringify(query)})) } }`,
			)
			const build = workerBuildRequestSchema.parse({
				...request,
				projectId: binding.projectId,
				revisionId: binding.revisionId,
				revisionDigest: binding.generation,
				configuration: {
					...request.configuration,
					binding,
					definition: fixture.definition,
					operatorPolicy: fixture.registration.deployment.operatorPolicy,
					routes: [{ path: '/', method: 'GET', actionId: action.id }],
					issuer: oauth.env.ISSUER,
					audience: appId,
					dataIamRegistrationId: registrationId,
				},
				probe: { inspectionInput, enrollment: enrollment.enrollment, health: { path: '/', actionId: action.id, input: {}, query } },
			})
			const result = await dockerBuildFixture(build)
			expect(result.status).toBe(200)
			const receipt = workerBuildReceiptSchema.parse(JSON.parse(result.body))
			for (const module of receipt.modules) await writeFile(`${directory}/${module.role}.js`, module.source)
			const trustedModule: unknown = await import(pathToFileURL(`${directory}/trusted.js`).href)
			const generatedModule: unknown = await import(pathToFileURL(`${directory}/generated.js`).href)
			if (!workerModule(trustedModule) || !workerModule(generatedModule)) throw new Error('Missing emitted worker exports')
			const trustedDigest = receipt.modules.find(module => module.role === 'trusted')?.digest
			const generatedDigest = receipt.modules.find(module => module.role === 'generated')?.digest
			const bootstrapDigest = receipt.modules.find(module => module.role === 'bootstrap')?.digest
			if (!trustedDigest || !generatedDigest || !bootstrapDigest) throw new Error('Missing emitted digest')
			const install = await compileDefinitionInstall({
				definition: fixture.definition,
				dialect: 'sqlite',
				datasetId: binding.datasetId,
				revisionId: binding.revisionId,
				generation: binding.generation,
				executionFence: 1,
			})
			const database = new TestSqlDatabase(data)
			for (const statement of install.statements) await database.prepare(statement.text).bind(...statement.values).run()
			for (const text of custodyDdl) data.exec(text)
			const suffix = build.reference.replaceAll('-', '')
			const identity = {
				operation: build.reference,
				registration: {
					revision: binding.revisionId,
					logicalDatasetId: binding.datasetId,
					datasetName: `${appId}-d-${suffix}`,
					actionModelDigest: modelDigest,
					bootstrapDigest,
					trustedDigest,
					generatedDigest,
					iamGeneration: enrollment.enrollment.iamGeneration,
				},
				datasetId: uuidv7(),
				trusted: { name: `${appId}-t-${suffix}`, digest: trustedDigest, version: uuidv7() },
				generated: { name: `${appId}-g-${suffix}`, digest: generatedDigest, version: uuidv7() },
			}
			let inspections = 0
			const env = {
				DB: database,
				IAM: iamRpc,
				IAM_DATA_AUTHORITY: createIamDataAuthorityRpc(oauth.env),
				IAM_DATA_ENROLLMENT_INSPECTION: {
					inspectEnrollment: async (...args: Parameters<typeof authorityInspection.inspectEnrollment>) => {
						inspections++
						return authorityInspection.inspectEnrollment(...args)
					},
				},
				FABRIKA_DATA_IAM_KEY: dataKey,
				FABRIKA_CURSOR_KEY: 'private-cursor-key-32-bytes-long',
				FABRIKA_DATA_INSPECTION_ID: inspector.registrationId,
				FABRIKA_DATA_INSPECTION_KEY: inspector.secret,
				FABRIKA_PROBE_SOURCE_KEY: sourceKey,
				FABRIKA_CANDIDATE_PROBE_KEY: 'private-candidate-probe-key-at-least-32-bytes',
				FABRIKA_DATABASE_ID: identity.datasetId,
				FABRIKA_VERSION: { id: identity.trusted.version, tag: trustedDigest, timestamp: new Date().toISOString() },
				FABRIKA_CANDIDATE_IDENTITY_JSON: JSON.stringify({
					operation: identity.operation,
					registration: identity.registration,
					datasetId: identity.datasetId,
					generated: identity.generated,
					trusted: { name: identity.trusted.name, digest: trustedDigest },
				}),
				GENERATED: { fetch: async (request: Request) => generatedModule.default.fetch(request, generatedEnv) },
			}
			const Data = Reflect.get(trustedModule, 'Data')
			if (typeof Data !== 'function') throw new Error('Missing emitted native Data entrypoint')
			const entry: unknown = Reflect.construct(Data, [{}, env])
			if (!dataEntry(entry)) throw new Error('Missing Data RPC')
			const generatedEnv = {
				DATA: entry,
				FABRIKA_VERSION: { id: identity.generated.version, tag: generatedDigest, timestamp: new Date().toISOString() },
			}
			expect(readNativeCandidateIdentity(env)).toEqual(identity)
			expect(
				(await trustedModule.default.fetch(
					new Request('https://app.invalid/', {
						headers: { 'x-fabrika-token': serviceJwt.token },
					}),
					env,
				)).status,
			).toBe(403)
			expect(z.object({ count: z.number() }).parse(data.query('SELECT COUNT(*) AS count FROM data_invocations').get()).count).toBe(0)
			const probeRequest = (body: unknown, key = env.FABRIKA_CANDIDATE_PROBE_KEY) =>
				new Request('https://candidate.invalid/__fabrika/private/candidate-probe', {
					method: 'POST',
					headers: { 'content-type': 'application/json', 'x-fabrika-rollout-key': key },
					body: JSON.stringify(body),
				})
			expect((await trustedModule.default.fetch(probeRequest(identity, 'wrong-key'), env)).status).toBe(404)
			expect((await trustedModule.default.fetch(probeRequest({ ...identity, operation: uuidv7() }), env)).status).toBe(404)
			const wrongDatasetName = {
				...identity,
				registration: { ...identity.registration, datasetName: `${appId}-d-${binding.revisionId.replaceAll('-', '')}` },
			}
			expect(
				(await trustedModule.default.fetch(probeRequest(wrongDatasetName), {
					...env,
					FABRIKA_CANDIDATE_IDENTITY_JSON: JSON.stringify({
						...wrongDatasetName,
						trusted: { name: identity.trusted.name, digest: trustedDigest },
					}),
				})).status,
			).toBe(404)
			expect((await trustedModule.default.fetch(probeRequest({ ...identity, datasetId: uuidv7() }), env)).status).toBe(404)
			expect((await trustedModule.default.fetch(probeRequest({ ...identity, generated: { ...identity.generated, version: uuidv7() } }), env)).status)
				.toBe(404)
			expect(
				(await trustedModule.default.fetch(probeRequest({ ...identity, registration: { ...identity.registration, iamGeneration: '0'.repeat(64) } }), env))
					.status,
			)
				.toBe(404)
			const foreignOperation = uuidv7()
			const foreignSuffix = foreignOperation.replaceAll('-', '')
			const foreignIdentity = {
				...identity,
				operation: foreignOperation,
				registration: { ...identity.registration, datasetName: `${appId}-d-${foreignSuffix}` },
				trusted: { ...identity.trusted, name: `${appId}-t-${foreignSuffix}` },
				generated: { ...identity.generated, name: `${appId}-g-${foreignSuffix}` },
			}
			expect(
				(await trustedModule.default.fetch(probeRequest(foreignIdentity), {
					...env,
					FABRIKA_CANDIDATE_IDENTITY_JSON: JSON.stringify({
						...foreignIdentity,
						trusted: { name: foreignIdentity.trusted.name, digest: trustedDigest },
					}),
				})).status,
			).toBe(404)
			expect(inspections).toBe(0)
			const healthy = await trustedModule.default.fetch(probeRequest(identity), env)
			expect(healthy.status).toBe(200)
			expect(await healthy.json()).toMatchObject({
				operation: build.reference,
				datasetId: identity.datasetId,
				revision: binding.revisionId,
				kernelHealthy: true,
				generatedHealthy: true,
				iamGeneration: enrollment.enrollment.iamGeneration,
			})
			expect(z.object({ count: z.number() }).parse(data.query('SELECT COUNT(*) AS count FROM data_invocations').get()).count).toBeGreaterThan(0)
			generatedEnv.FABRIKA_VERSION.id = uuidv7()
			expect((await trustedModule.default.fetch(probeRequest(identity), env)).status).toBe(404)
			generatedEnv.FABRIKA_VERSION.id = identity.generated.version
			const readerPolicy = oauth.env.DATA_AUTHORITY_INSPECTION_CONFIG
			oauth.env.DATA_AUTHORITY_INSPECTION_CONFIG = '[]'
			expect((await trustedModule.default.fetch(probeRequest(identity), env)).status).toBe(404)
			oauth.env.DATA_AUTHORITY_INSPECTION_CONFIG = readerPolicy
			expect((await authorityInspection.inspectEnrollment(inspector, inspectionInput)).ok).toBe(true)
			expect(await iam.repositories.grants.deleteGrant(serviceGrant.id)).toBe(true)
			expect((await iamRpc.mintFromKey({ app: appId, key: sourceKey, requestId: uuidv7() })).ok).toBe(true)
			expect((await trustedModule.default.fetch(probeRequest(identity), env)).status).toBe(404)
		} finally {
			fixture.sqlite.close()
			iam.sqlite.close()
			control.sqlite.close()
			data.close()
			await rm(directory, { recursive: true, force: true })
		}
	}, 60_000)
})
