import { createIam, HttpIamDataAuthorityInspectionRpc, HttpIamDataAuthorityProvisioningRpc } from '@fabrika/auth'
import { defaultDeliveryAutomationRules } from '@fabrika/control-contract'
import { deliveryModelRevisionSha256 } from '@fabrika/control-contract'
import { compileDefinitionInstall } from '@fabrika/data-core'
import type { SqlDatabase, SqlStatement } from '@fabrika/platform'
import { SourceMutationError } from '@fabrika/source-zerops/mutation-store'
import { SOURCE_REVISION_BINDING_MIGRATIONS } from '@fabrika/source-zerops/revision-binding'
import { createSourceRevisionEnrollmentHandler, HttpSourceRevisionEnrollmentClient } from '@fabrika/source-zerops/revision-binding-transport'
import { describe, expect, mock, spyOn, test } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { z } from 'zod'
import { createTrustedCompilerHttp, TRUSTED_COMPILER_PATH } from '../../../builder-hosted-spike/src/trusted-compiler-http'
import { createHarness as createIamHarness, TestSqlDatabase } from '../../../iam/src/__tests__/helpers/harness'
import { oauthFixture } from '../../../iam/src/__tests__/helpers/oauth'
import { createPostgres as createIamPostgres } from '../../../iam/src/__tests__/helpers/postgres'
import { createIamDataAuthorityRpc } from '../../../iam/src/data-authority'
import { createIamDataAuthorityProvisioningRpc } from '../../../iam/src/data-authority-provisioning'
import { handleDataAuthorityProvisioningHttp } from '../../../iam/src/data-authority-provisioning-http'
import { createIamRepositories } from '../../../iam/src/db'
import { delegateAccess } from '../../../iam/src/delegation'
import { createIamDelegationRefreshRpc } from '../../../iam/src/delegation-refresh'
import { buildServices } from '../../../iam/src/services'
import { mintToken } from '../../../iam/src/tokens'
import {
	createDeliveryPublication,
	createDeliveryPullRequest,
	decideDeliveryAutomation,
	mergeDeliveryPullRequest,
	publishDeliveryRevision,
	revalidateDecision,
} from '../api/delivery-workflow'
import { toAppDto } from '../api/registry/apps'
import { triggerDeployUseCase } from '../api/runs'
import {
	CLOUDFLARE_SOURCE_MUTATION_MIGRATIONS,
	cloudflareSourceCredentialSha256,
	createCloudflareDeliverySource,
} from '../cloudflare-delivery-source'
import { connectedRevisionReceiptSchema } from '../db/revision-source-enrollments'
import { RefreshingDeliveryActorAuthorizer } from '../delivery-actor-authorizer'
import { READ_ONLY_DELIVERY_COMPILATION } from '../delivery-compilation'
import { deliveryRegistrationIdentity } from '../delivery-registration'
import type { Env } from '../env'
import { enrollTrustedHostedDeliveryBinding } from '../hosted-delivery-binding'
import { HttpDeliverySourceCompiler } from '../node/delivery-compiler'
import { revisionSourceProvisioningConfig } from '../node/revision-source'
import { createFetchHandler } from '../node/server'
import { resolvePublishedDeployment } from '../published-deployment'
import { REVISION_PROVISIONING_PATH } from '../revision-provisioning-transport'
import { createConnectedRevisionProvisioner } from '../revision-source-provisioning'
import { requireRevisionSourcePublication } from '../revision-source-publication'
import type { ControlJobMessage } from '../run-lifecycle'
import { createHarness } from './helpers/harness'
import { verifyNativePublishedOperationBinding } from './helpers/native-published-evidence'
import { createPostgres, hasPostgres } from './helpers/postgres'
import { fakeControlProvider } from './helpers/provider'
import { revisionSourceGitHub } from './helpers/revision-source-github'
import { testIamEnv } from './helpers/tokens'
import { revisionSourceFixture } from './revision-source-compilation.test'

const privateKeyPem = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } }).privateKey
const controlKey = 'trusted-preview-control-private-enrollment-key'
const sourceKey = 'trusted-control-source-private-enrollment-key'
const mutationKey = 'source-mutation-key-must-not-enroll-revisions'
const caller = { registrationId: 'private-control', secret: 'control-private-iam-provisioning-key' }
const compilerKey = 'trusted-control-private-compiler-enrollment-key'

test('Node Source provisioning composition requires a distinct private key and the configured Source origin', () => {
	expect(revisionSourceProvisioningConfig({})).toEqual({})
	for (const shared of ['FABRIKA_ZEROPS_SOURCE_RPC_KEY', 'FABRIKA_CONTROL_REVISION_PROVISIONING_KEY', 'FABRIKA_IAM_DATA_PROVISIONING_KEY']) {
		expect(() =>
			revisionSourceProvisioningConfig({
				FABRIKA_ZEROPS_SOURCE_URL: 'http://source:3000',
				FABRIKA_ZEROPS_SOURCE_PROVISIONING_KEY: sourceKey,
				[shared]: sourceKey,
			})
		)
			.toThrow('separate key')
	}
	expect(() => revisionSourceProvisioningConfig({ FABRIKA_ZEROPS_SOURCE_PROVISIONING_KEY: sourceKey })).toThrow('private origin')
	expect(
		revisionSourceProvisioningConfig({ FABRIKA_ZEROPS_SOURCE_URL: 'http://source:3000', FABRIKA_ZEROPS_SOURCE_PROVISIONING_KEY: sourceKey })
			.DELIVERY_SOURCE_REVISION_ENROLLMENT,
	).toBeInstanceOf(HttpSourceRevisionEnrollmentClient)
})

async function fixture(backend: string) {
	const h = await revisionSourceFixture(backend)
	const iam = backend === 'postgres' ? await createIamPostgres('connected_iam') : (() => {
		const x = createIamHarness()
		return { db: new TestSqlDatabase(x.sqlite), close: async () => x.sqlite.close() }
	})()
	const sourceDb: { db: SqlDatabase; close(): Promise<void> } = backend === 'postgres' ? await createPostgres('connected_source') : (() => {
		const x = createHarness()
		return { db: x.d1, close: async () => x.sqlite.close() }
	})()
	for (const migration of SOURCE_REVISION_BINDING_MIGRATIONS) for (const statement of migration.statements) await sourceDb.db.prepare(statement).run()
	for (const migration of CLOUDFLARE_SOURCE_MUTATION_MIGRATIONS) {
		for (const statement of migration.statements) await sourceDb.db.prepare(statement).run()
	}
	const f = await oauthFixture(createIamRepositories(iam.db))
	f.env.DB = iam.db
	const { appId, env: environment } = h.registration
	const dataCaller = { registrationId: h.data.dataRegistrationId, secret: 'trusted-data-invocation-key-not-provisioning' }
	f.env.DATA_AUTHORITY_CONFIG = JSON.stringify([{
		...dataCaller,
		appId,
		environment,
		sources: [{ app: appId, audience: appId }],
		targets: [],
		integrations: [],
		maxDispatchSeconds: 600,
		maxDispatchAttempts: 3,
	}])
	f.env.DATA_AUTHORITY_PROVISIONING_CONFIG = JSON.stringify([{
		...caller,
		dataRegistrationId: dataCaller.registrationId,
		appId,
		environment,
		publishedSource: { sourceBindingId: h.data.sourceBindingId, registrationSha256: h.registration.sha256 },
		constraintsDigest: h.data.constraintsDigest,
		sources: [{ app: appId, audience: appId }],
		permissions: h.data.permissions,
	}])
	const sourceBindings = {
		GITHUB_APP_ID: '123',
		GITHUB_APP_PRIVATE_KEY: privateKeyPem,
		FABRIKA_SOURCE_CONNECTION_ID: 'cloudflare',
		FABRIKA_SOURCE_CAPABILITY: 'builder-write',
		SOURCE_MUTATION_DB: sourceDb.db,
		FABRIKA_SOURCE_REVISION_BINDINGS: JSON.stringify([{ sourceBindingId: h.data.sourceBindingId, appId, env: environment }]),
		FABRIKA_SOURCE_BUILDER_BINDINGS: JSON.stringify([{
			appId,
			env: environment,
			registrationSha256: h.registration.sha256,
			connectionId: 'cloudflare',
			githubAppId: '123',
			credentialSha256: await cloudflareSourceCredentialSha256('123', privateKeyPem),
			installationId: h.hosted.source.installationId,
			repositoryId: 100,
			owner: h.hosted.source.owner,
			repository: h.hosted.source.repository,
			ref: 'refs/heads/fabrika/template',
			baseRef: h.hosted.source.baseRef,
			allowedPaths: [...h.evidence.modelPaths, ...h.evidence.compiledFiles.map(file => file.path)],
			requiredChecks: [],
		}]),
	}
	const github = revisionSourceGitHub({ ...h.hosted.source, revisionId: h.input.revisionId })
	const source = createCloudflareDeliverySource(sourceBindings, github.transport)
	if (source.revisionBindings === undefined) throw new Error('Missing actual native Source enrollment port')
	const compilerHandler = createTrustedCompilerHttp({ compiler: h.actual, key: compilerKey })
	const compilerServer = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: compilerHandler.fetch })
	const env: Env = {
		DB: h.database.db,
		REPOSITORIES: h.repositories,
		...testIamEnv,
		ENVIRONMENT: 'stage',
		FABRIKA_CONTROL_DOMAIN: 'https://control.test',
		FABRIKA_CONTROL_REVISION_PROVISIONING_KEY: controlKey,
		FABRIKA_CONTROL_HOSTED_BINDINGS: h.options.hostedBindings(),
		FABRIKA_CONTROL_REVISION_BINDINGS: h.options.dataBindings(),
		FABRIKA_IAM_DATA_PROVISIONING_REGISTRATION: caller.registrationId,
		FABRIKA_IAM_DATA_PROVISIONING_KEY: caller.secret,
		IAM_DATA_PROVISIONING: createIamDataAuthorityProvisioningRpc(f.env),
		DELIVERY_SOURCE_COMPILER: new HttpDeliverySourceCompiler({
			endpoint: `${compilerServer.url.origin}${TRUSTED_COMPILER_PATH}`,
			key: compilerKey,
			compilationSemantics: READ_ONLY_DELIVERY_COMPILATION,
		}),
		DELIVERY_SOURCE_REVISION_ENROLLMENT: source.revisionBindings,
		ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
		DEPLOY_QUEUE: { send: async () => {} },
		RUN_LOGS: { get: async () => null, put: async () => {}, delete: async () => {} },
		WAIT_UNTIL: () => {},
		REPO_EVENTS: { verifyWebhook: async () => null, resolveInstallationId: async () => null },
	}
	const enroller = () => {
		if (
			env.IAM_DATA_PROVISIONING === undefined || env.DELIVERY_SOURCE_REVISION_ENROLLMENT === undefined || env.DELIVERY_SOURCE_COMPILER === undefined
		) throw new Error('Missing connected ports')
		return createConnectedRevisionProvisioner({
			...h.options,
			repositories: h.repositories,
			storage: h.repositories.revisionSources,
			compiler: env.DELIVERY_SOURCE_COMPILER,
			iam: env.IAM_DATA_PROVISIONING,
			caller,
			source: env.DELIVERY_SOURCE_REVISION_ENROLLMENT,
			hostedBindings: () => env.FABRIKA_CONTROL_HOSTED_BINDINGS,
			dataBindings: () => env.FABRIKA_CONTROL_REVISION_BINDINGS,
		})
	}
	return {
		...h,
		iam,
		f,
		sourceDb,
		sourceBindings,
		source,
		env,
		dataCaller,
		enroller,
		github,
		compilerHandler,
		close: async () => {
			await compilerServer.stop(true)
			await h.close()
			await iam.close()
			await sourceDb.close()
		},
	}
}

for (const backend of ['sqlite', 'postgres']) {
	describe.skipIf(backend === 'postgres' && !hasPostgres)(`connected compiler, Control, IAM and native Source enrollment on ${backend}`, () => {
		test('real native provisioning precedes an IAM-delegated publication through the native Source adapter with cloud APIs mocked', async () => {
			const h = await fixture(backend)
			try {
				mock.module('cloudflare:workers', () => ({
					WorkerEntrypoint: class<E> {
						constructor(public ctx: { waitUntil: (promise: Promise<unknown>) => void }, public env: E) {}
					},
				}))
				const { ControlRevisionProvisioning } = await import('../revision-provisioning-worker')
				const { Propustka, IamDataAuthorityProvisioning } = await import('../../../iam/src/index')
				const ctx = { waitUntil: () => {} }
				const iamProvisioning: unknown = Reflect.construct(IamDataAuthorityProvisioning, [ctx, h.f.env])
				const iam: unknown = Reflect.construct(Propustka, [ctx, h.f.env])
				if (!(iam instanceof Propustka) || !(iamProvisioning instanceof IamDataAuthorityProvisioning)) throw new Error('Missing actual native IAM')
				const { DELIVERY_SOURCE_COMPILER: compiler, DELIVERY_SOURCE_REVISION_ENROLLMENT: _enrollment, ...nativeEnv } = h.env
				if (compiler === undefined) throw new Error('Missing actual compiler HTTP client')
				const control: unknown = Reflect.construct(ControlRevisionProvisioning, [ctx, {
					...nativeEnv,
					...h.sourceBindings,
					IAM_DATA_PROVISIONING: iamProvisioning,
					DELIVERY_COMPILER: h.compilerHandler,
					FABRIKA_DELIVERY_COMPILER_KEY: compilerKey,
					FABRIKA_DELIVERY_COMPILER_SEMANTICS: READ_ONLY_DELIVERY_COMPILATION,
				}])
				if (!(control instanceof ControlRevisionProvisioning)) throw new Error('Missing actual native Control enroller')
				const unauthenticated: unknown = Reflect.construct(ControlRevisionProvisioning, [ctx, {
					FABRIKA_CONTROL_REVISION_PROVISIONING_KEY: nativeEnv.FABRIKA_CONTROL_REVISION_PROVISIONING_KEY,
					FABRIKA_SOURCE_CAPABILITY: 'builder-write',
					FABRIKA_SOURCE_BUILDER_BINDINGS: 'malformed operator configuration',
				}])
				if (!(unauthenticated instanceof ControlRevisionProvisioning)) throw new Error('Missing native authentication fixture')
				await expect(unauthenticated.enrollRevision({ secret: 'different-private-caller-key-value' }, {})).rejects.toMatchObject({ httpStatus: 401 })
				const resource = 'https://control.test/api/automation/rpc'
				const actions = ['delivery.decide', 'source.pull-request.create', 'source.pull-request.merge', 'deploy.trigger']
				const permissions = actions.map(action => ({ action, scope: { type: 'app', value: h.registration.appId } }))
				const targets = actions.map(action => ({ action, target: { appId: h.registration.appId, env: h.registration.env } }))
				await h.f.repositories.grants.createGrant({
					principalId: h.f.principal.id,
					app: 'vozka',
					permissions: actions,
					scopeType: 'app',
					scopeValue: h.registration.appId,
				})
				h.f.env.OAUTH_CONFIG = JSON.stringify({
					...h.f.config,
					resources: [...h.f.config.resources, {
						app: 'vozka',
						resource,
						defaultScopes: ['delivery'],
						scopeGrants: [{ scope: 'delivery', permissions, downstream: [] }],
					}],
					delegationRoutes: [...h.f.config.delegationRoutes, {
						sourceApp: 'builder',
						sourceResource: h.f.authorization.resource,
						targetApp: 'vozka',
						resource,
					}],
					nativeCeilings: [{
						sourceApp: 'builder',
						principalId: h.f.principal.id,
						authentication: { kind: 'session', sessionId: h.f.sessionId },
						downstream: [{ app: 'vozka', resource, permissions, targets }],
					}],
				})
				const native =
					(await mintToken(buildServices(h.f.env), h.f.env, { app: 'builder', session: h.f.sessionToken, requestId: 'native-preview-source' })).result
				if (!native.ok) throw new Error('Missing real native source JWT')
				const delegation = await delegateAccess(buildServices(h.f.env), h.f.env, {
					sourceApp: 'builder',
					targetApp: 'vozka',
					resource,
					permissions,
					targets,
					credential: native.token,
					requestId: 'connected-publication-delegation',
				})
				if (!delegation.ok) throw new Error(`Actual IAM delegation refused: ${delegation.reason}`)
				const auth = await createIam({ IAM: iam, FABRIKA_IAM_ISSUER: h.f.env.ISSUER }, {
					appId: 'vozka',
					tokenAudience: { kind: 'resource', app: 'vozka', resource },
				})
					.authenticate(new Request(resource, { headers: { 'X-Fabrika-Token': delegation.token } }))
				if (!auth.ok) throw new Error('Actual signed delegation did not verify')
				const app = await h.repositories.registry.getApp(h.registration.appId)
				if (app === null) throw new Error('Missing bound app')
				await h.repositories.builderConnections.create(
					{
						version: 1,
						attemptId: h.data.sourceBindingId,
						provider: 'cloudflare',
						app: toAppDto(app),
						environment: { env: h.registration.env, namespaceId: null, domain: null, publicOrigin: null, triggerRef: null },
					},
					'trusted-preview-selection',
					h.f.principal.id,
				)
				const rules = defaultDeliveryAutomationRules()
				await h.repositories.delivery.setPlatform({
					version: 1,
					revision: 1,
					organization: h.hosted.source.owner,
					rules: {
						...rules,
						pullRequest: { enabled: true, approvalRequired: false },
						merge: { enabled: true, approvalRequired: false },
						deployments: { [h.registration.env]: { enabled: true, approvalRequired: false } },
					},
					updatedAt: Math.floor(Date.now() / 1000),
					updatedBy: h.f.principal.id,
				}, null)
				await h.reserve()
				const workflow = { repositories: h.repositories, source: h.source, compiler, auth: auth.context, resource, signal: AbortSignal.timeout(10000) }
				const publicationInput = {
					operationId: 'connected-publication',
					sourceBindingId: h.data.sourceBindingId,
					revisionId: h.input.revisionId,
					revisionDigest: h.input.revisionDigest,
					modelFiles: h.input.revision.files,
					commitMessage: 'Publish the enrolled immutable preview',
				}
				await expect(createDeliveryPublication(workflow, publicationInput)).rejects.toMatchObject({ httpStatus: 409 })
				expect(h.github.calls).toHaveLength(0)
				const receipt = await control.enrollRevision({ secret: controlKey }, h.input)
				expect((await h.actual.registration(h.builder.registration.projectId)).source.ref).toBe('refs/heads/fabrika/template')
				expect((await h.actual.registration(h.builder.registration.projectId, h.input.revisionId)).source.ref).toBe(receipt.source.source.ref)
				const publication = await createDeliveryPublication(workflow, publicationInput)
				const decision = await decideDeliveryAutomation(workflow, { kind: 'publish', publication: publication.publication })
				expect(decision.outcome).toBe('allowed')
				const published = await publishDeliveryRevision(workflow, {
					operationId: 'connected-source-publish',
					decisionId: decision.decisionId,
					publicationId: publication.publication.publicationId,
				})
				expect(published.revision.source.ref).toBe(receipt.source.source.ref)
				expect(published.trustedConfigSha256).toBe(receipt.source.trustedSourceBundleSha256)
				expect(published.revision.commitSha).toBe(h.github.head)
				expect(h.github.calls.filter(call => call.method === 'POST' && call.path.endsWith('/git/refs'))).toHaveLength(1)
				expect(h.sourceBindings.FABRIKA_SOURCE_BUILDER_BINDINGS).toContain('refs/heads/fabrika/template')
				const prDecision = await decideDeliveryAutomation(workflow, {
					kind: 'pull-request',
					revision: published.revision,
					expectedCommitSha: h.github.head,
				})
				if (prDecision.subject.kind !== 'pull-request') throw new Error('Wrong PR decision subject')
				await createDeliveryPullRequest(workflow, {
					operationId: 'connected-pr',
					decisionId: prDecision.decisionId,
					subject: prDecision.subject,
					title: 'Enrolled revision',
					body: '',
				})
				const observations = h.source.observations
				if (observations === undefined) throw new Error('Missing real Source observations')
				const observed = await observations.observe({
					sourceBinding: published.revision.source,
					registration: h.registration,
					pullRequestNumber: 1,
					signal: workflow.signal,
				})
				if (observed.pullRequest === null) throw new Error('Missing actual observed PR')
				const mergeDecision = await decideDeliveryAutomation(workflow, {
					kind: 'merge',
					revision: published.revision,
					expectedCommitSha: h.github.head,
					pullRequest: observed.pullRequest,
					checks: observed.checks,
					method: 'squash',
				})
				if (mergeDecision.subject.kind !== 'merge') throw new Error('Wrong merge decision subject')
				const merged = await mergeDeliveryPullRequest(workflow, {
					operationId: 'connected-merge',
					decisionId: mergeDecision.decisionId,
					subject: mergeDecision.subject,
				})
				expect(merged.pullRequest.mergeCommitSha).toBe(h.github.mergeSha)
				const queued: ControlJobMessage[] = []
				const runs = {
					repositories: h.repositories,
					auth: auth.context,
					resource,
					queue: {
						send: async (message: ControlJobMessage) => {
							queued.push(message)
						},
					},
					logs: { get: async () => null },
					cancel: async () => {},
					authorizeDelivery: (value: Parameters<typeof revalidateDecision>[1]) => revalidateDecision(workflow, value),
				}
				const deployment = { appId: h.registration.appId, env: h.registration.env, expectedCommitSha: h.github.mergeSha }
				await expect(triggerDeployUseCase(runs, { ...deployment, decisionId: mergeDecision.decisionId })).rejects.toMatchObject({ httpStatus: 404 })
				expect(queued).toHaveLength(0)
				const deployDecision = await decideDeliveryAutomation(workflow, {
					kind: 'deploy',
					revision: published.revision,
					expectedCommitSha: h.github.mergeSha,
					ref: published.revision.source.baseRef,
					trigger: 'manual',
					pullRequest: { ...merged.pullRequest, mergeCommitSha: h.github.mergeSha },
				})
				expect(deployDecision.outcome).toBe('allowed')
				if (deployDecision.subject.kind !== 'deploy') throw new Error('Wrong deployment decision subject')
				const run = await triggerDeployUseCase(runs, { ...deployment, decisionId: deployDecision.decisionId })
				expect(run.commitSha).toBe(h.github.mergeSha)
				expect(queued).toEqual([{ runId: run.id }])
				const observer = { registrationId: 'published-reader-refresh', secret: 'private-published-reader-delegation-refresh-key' }
				h.f.env.DELEGATION_REFRESH_CONFIG = JSON.stringify([{
					...observer,
					sourceApps: ['builder'],
					targetApp: 'vozka',
					resource,
					targets,
					maxTokenSeconds: 60,
				}])
				h.env.IAM = iam
				h.env.FABRIKA_IAM_ISSUER = h.f.env.ISSUER
				h.env.FABRIKA_CONTROL_RESOURCE = resource
				h.env.DELIVERY_SOURCE = h.source
				h.env.DELIVERY_ACTOR_AUTHORIZER = new RefreshingDeliveryActorAuthorizer({
					env: h.env,
					rpc: createIamDelegationRefreshRpc(h.f.env),
					caller: observer,
				})
				if (h.source.publishedArtifacts === undefined) throw new Error('Missing actual native Source merged reader')
				const readScope = [{ bindingId: h.input.bindingId, appId: h.registration.appId, env: h.registration.env }]
				await expect(resolvePublishedDeployment(h.env, h.source.publishedArtifacts, { runId: run.id }, readScope, workflow.signal)).rejects.toMatchObject(
					{ httpStatus: 409 },
				)
				await h.repositories.runs.markRunStarted(run.id, `runs/${run.id}/logs.ndjson`)
				const storedPublication = await h.repositories.delivery.workflow.getPublication(publication.publication.publicationId)
				if (storedPublication === null) throw new Error('Missing original publication custody')
				const originalOutbox = (await h.env.DB.prepare('SELECT * FROM delivery_operation_outbox ORDER BY operation_id').all()).results
				const offset = h.github.calls.length
				const evidence = await resolvePublishedDeployment(h.env, h.source.publishedArtifacts, { runId: run.id }, readScope, AbortSignal.timeout(10000))
				await verifyNativePublishedOperationBinding(evidence)
				expect(evidence).toEqual({
					runId: run.id,
					connected: receipt,
					publication: published,
					subject: deployDecision.subject,
					observation: evidence.observation,
					mergedFiles: [...storedPublication.intent.modelFiles, ...storedPublication.bundle.compiledFiles],
				})
				expect(evidence.observation.currentBaseCommitSha).toBe(h.github.mergeSha)
				const reads = h.github.calls.slice(offset).filter(call => call.path.startsWith('/repos/'))
				expect(reads.some(call => call.path.includes('/contents/'))).toBe(true)
				expect(reads.every(call => call.method === 'GET')).toBe(true)
				expect((await h.env.DB.prepare('SELECT * FROM delivery_operation_outbox ORDER BY operation_id').all()).results).toEqual(originalOutbox)
				const altered = storedPublication.intent.modelFiles.find(file => file.content !== null)
				if (altered === undefined) throw new Error('Missing model file for Git integrity witness')
				h.github.setMergedFile(altered.path, 'changed model at merged commit')
				await expect(resolvePublishedDeployment(h.env, h.source.publishedArtifacts, { runId: run.id }, readScope, AbortSignal.timeout(10000))).rejects
					.toThrow()
				h.github.setMergedFile(altered.path, altered.content)
				const { ControlPublishedDeployment } = await import('../published-deployment-worker')
				const { IamDelegationRefresh } = await import('../../../iam/src/index')
				const nativeRefresh: unknown = Reflect.construct(IamDelegationRefresh, [ctx, h.f.env])
				if (!(nativeRefresh instanceof IamDelegationRefresh)) throw new Error('Missing actual native refresh entrypoint')
				const publishedKey = 'private-native-admitted-published-reader-key'
				const nativeReader: unknown = Reflect.construct(ControlPublishedDeployment, [ctx, {
					...nativeEnv,
					...h.sourceBindings,
					IAM: iam,
					FABRIKA_IAM_ISSUER: h.f.env.ISSUER,
					FABRIKA_CONTROL_RESOURCE: resource,
					FABRIKA_CONTROL_PUBLISHED_DEPLOYMENT_CALLERS: JSON.stringify([{ key: publishedKey, ...readScope[0] }]),
					IAM_DELEGATION_REFRESH: nativeRefresh,
					FABRIKA_CONTROL_DELEGATION_REGISTRATION_ID: observer.registrationId,
					FABRIKA_CONTROL_DELEGATION_REFRESH_SECRET: observer.secret,
				}])
				if (!(nativeReader instanceof ControlPublishedDeployment)) throw new Error('Missing actual native admitted reader')
				const originalFetch = globalThis.fetch
				const cloudFetch = (request: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
					const url = request instanceof Request ? request.url : String(request)
					return new URL(url).origin === 'https://api.github.com' ? h.github.transport(url, init) : originalFetch(request, init)
				}
				const cloud = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(cloudFetch, { preconnect: originalFetch.preconnect }))
				try {
					const nativeEvidence = await nativeReader.resolvePublishedDeployment({ secret: publishedKey }, { runId: run.id })
					expect(nativeEvidence).toMatchObject({
						runId: run.id,
						connected: receipt,
						publication: published,
						subject: deployDecision.subject,
						mergedFiles: evidence.mergedFiles,
					})
					expect(nativeEvidence.observation.currentBaseCommitSha).toBe(h.github.mergeSha)
				} finally {
					cloud.mockRestore()
				}
				expect((await h.env.DB.prepare('SELECT * FROM delivery_operation_outbox ORDER BY operation_id').all()).results).toEqual(originalOutbox)
			} finally {
				await h.close()
			}
		})

		test('private Bun transports return a complete receipt with one compiled dataset/model identity and unchanged template ceiling', async () => {
			const h = await fixture(backend)
			const iamServer = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => handleDataAuthorityProvisioningHttp(request, h.f.env) })
			if (h.source.revisionBindings === undefined) throw new Error('Missing Source port')
			const sourceServer = Bun.serve({
				hostname: '127.0.0.1',
				port: 0,
				fetch: createSourceRevisionEnrollmentHandler({
					enrollment: h.source.revisionBindings,
					provisioningKey: sourceKey,
					mutationRpcKey: mutationKey,
				}),
			})
			try {
				const inspector = { registrationId: 'private-runtime-observer', secret: 'private-runtime-live-enrollment-observer-key' }
				h.env.FABRIKA_CONTROL_REVISION_BINDINGS = JSON.stringify([{
					...h.data,
					inspectionReaders: [{
						inspectionRegistrationId: inspector.registrationId,
						source: { app: h.registration.appId, audience: h.registration.appId },
					}],
				}])
				const policies = z.array(z.object({ registrationId: z.string() }).passthrough()).parse(
					JSON.parse(h.f.env.DATA_AUTHORITY_PROVISIONING_CONFIG ?? '[]'),
				)
				h.f.env.DATA_AUTHORITY_PROVISIONING_CONFIG = JSON.stringify(
					policies.map(policy => ({ ...policy, inspectionRegistrationIds: [inspector.registrationId] })),
				)
				h.f.env.DATA_AUTHORITY_INSPECTION_CONFIG = JSON.stringify([{ ...inspector, targets: [], provisioningRegistrationIds: [caller.registrationId] }])
				expect(buildServices(h.f.env).config.dataAuthorityProvisioning?.map(policy => policy.inspectionRegistrationIds)).toEqual([[
					inspector.registrationId,
				]])
				expect(buildServices(h.f.env).config.dataAuthorityInspection?.map(reader => reader.provisioningRegistrationIds)).toEqual([[
					caller.registrationId,
				]])
				h.env.IAM_DATA_PROVISIONING = new HttpIamDataAuthorityProvisioningRpc({ origin: iamServer.url.origin })
				h.env.DELIVERY_SOURCE_REVISION_ENROLLMENT = new HttpSourceRevisionEnrollmentClient({
					baseUrl: sourceServer.url.origin,
					provisioningKey: sourceKey,
				})
				const handler = createFetchHandler(h.env, fakeControlProvider, h.source)
				const call = () =>
					handler(
						new Request(`https://control.test${REVISION_PROVISIONING_PATH}`, {
							method: 'POST',
							headers: { authorization: `Bearer ${controlKey}`, 'content-type': 'application/json' },
							body: JSON.stringify(h.input),
						}),
					)
				await enrollTrustedHostedDeliveryBinding(h.repositories, h.hosted)
				const source = { ...h.hosted.source, ref: `refs/heads/fabrika/${h.input.revisionId}` }
				await expect(requireRevisionSourcePublication(h.repositories, h.input, source, h.registration)).rejects.toMatchObject({ httpStatus: 409 })
				const response = await call()
				expect(response.status).toBe(200)
				const receipt = z.object({ result: connectedRevisionReceiptSchema }).parse(await response.json()).result
				expect(receipt.source.source.ref).toBe(source.ref)
				expect(receipt.source.trustedSourceBundleSha256).toBe(receipt.compilation.bundle.sha256)
				expect(receipt.source.modelDigest).toBe(await deliveryModelRevisionSha256(h.input.revision.files))
				expect(receipt.iam.modelDigest).toBe(h.input.modelDigest)
				const inspectionTargets = receipt.iam.targets.map(entry => ({
					dataRegistrationId: entry.dataRegistrationId,
					publishedSource: entry.publishedSource,
					target: entry.target,
					source: { app: h.registration.appId, audience: h.registration.appId },
				}))
				expect(receipt.iam.inspectionTargets?.map(entry => entry.exactInput)).toEqual(inspectionTargets)
				expect(JSON.parse(h.f.env.DATA_AUTHORITY_INSPECTION_CONFIG ?? '[]')).toMatchObject([{ targets: [] }])
				const inspection = new HttpIamDataAuthorityInspectionRpc({ origin: iamServer.url.origin })
				for (const target of inspectionTargets) {
					const observed = await inspection.inspectEnrollment(inspector, target)
					expect(observed.ok).toBe(true)
					if (!observed.ok) throw new Error(`Real IAM live enrollment refused: ${observed.code}`)
					expect(observed.enrollment).toMatchObject({
						registrationId: receipt.iam.dataRegistrationId,
						appId: h.registration.appId,
						env: h.registration.env,
						datasetId: receipt.iam.datasetId,
						revisionId: receipt.iam.revisionId,
						actionId: target.target.actionId,
						constraintsDigest: receipt.iam.constraintsDigest,
						actionModelDigest: h.input.modelDigest,
						publishedSource: target.publishedSource,
						source: target.source,
						enabled: true,
					})
					expect(observed.enrollment.enrollmentKey).toMatch(/^[a-f0-9]{64}$/)
					expect(observed.enrollment.iamGeneration).toMatch(/^[a-f0-9]{64}$/)
					expect(await inspection.inspectEnrollment(caller, target)).toMatchObject({ ok: false })
					const policy: string | undefined = h.f.env.DATA_AUTHORITY_PROVISIONING_CONFIG
					h.f.env.DATA_AUTHORITY_PROVISIONING_CONFIG = '[]'
					expect(await inspection.inspectEnrollment(inspector, target)).toMatchObject({ ok: false })
					h.f.env.DATA_AUTHORITY_PROVISIONING_CONFIG = policy
				}
				expect(receipt.iam.revisionDigest).toBe(receipt.source.revisionDigest)
				expect(h.sourceBindings.FABRIKA_SOURCE_BUILDER_BINDINGS).toContain('refs/heads/fabrika/template')
				expect(await deliveryRegistrationIdentity(h.repositories, h.registration.appId, h.registration.env)).toEqual(h.registration)
				await requireRevisionSourcePublication(h.repositories, h.input, source, h.registration, receipt.compilation.bundle)
				expect((await call()).status).toBe(200)
				expect(await h.repositories.revisionSources.accepted(h.input.bindingId, h.input.revisionId)).toEqual(receipt)
				const install = await compileDefinitionInstall({
					definition: h.builder.definition,
					dialect: backend === 'postgres' ? 'postgres' : 'sqlite',
					datasetId: receipt.iam.datasetId,
					revisionId: receipt.iam.revisionId,
					generation: receipt.iam.revisionDigest,
					executionFence: 1,
				})
				await h.database.db.batch(install.statements.map(statement => h.database.db.prepare(statement.text).bind(...statement.values)))
				expect(install.definitionDigest).toBe(receipt.iam.modelDigest)
				await h.f.repositories.grants.createGrant({ principalId: h.f.principal.id, app: h.registration.appId, permissions: ['records.read'] })
				const minted =
					(await mintToken(buildServices(h.f.env), h.f.env, { app: h.registration.appId, session: h.f.sessionToken, requestId: 'connected-data' })).result
				if (!minted.ok) throw new Error('Missing real IAM source identity')
				const target = receipt.iam.targets[0]?.target
				if (target === undefined) throw new Error('Missing exact target')
				expect(
					(await createIamDataAuthorityRpc(h.f.env).establish(h.dataCaller, {
						requestId: 'connected-invocation',
						sourceApp: h.registration.appId,
						sourceAudience: h.registration.appId,
						sourceJwt: minted.token,
						target,
					})).ok,
				).toBe(true)
				for (const secret of [minted.token, controlKey, sourceKey, caller.secret]) expect(JSON.stringify(receipt)).not.toContain(secret)
			} finally {
				await iamServer.stop(true)
				await sourceServer.stop(true)
				await h.close()
			}
		})

		test('lost Source response leaves a pending final receipt and retry uses the original IAM and Source identities', async () => {
			const h = await fixture(backend)
			try {
				const actual = h.source.revisionBindings
				if (actual === undefined) throw new Error('Missing actual Source port')
				let lost = true
				const inputs: string[] = []
				h.env.DELIVERY_SOURCE_REVISION_ENROLLMENT = {
					enrollRevision: async input => {
						inputs.push(JSON.stringify(input))
						const receipt = await actual.enrollRevision(input)
						if (lost) {
							lost = false
							throw new Error('response lost after durable Source enrollment')
						}
						return receipt
					},
				}
				await expect(h.enroller().enrollRevision(h.input, AbortSignal.timeout(5000))).rejects.toMatchObject({ httpStatus: 503 })
				expect(await h.repositories.revisionSources.accepted(h.input.bindingId, h.input.revisionId)).toBeNull()
				expect(await h.repositories.delivery.revisions.accepted(h.input.bindingId, h.input.revisionId)).not.toBeNull()
				await expect(
					requireRevisionSourcePublication(
						h.repositories,
						h.input,
						{ ...h.hosted.source, ref: `refs/heads/fabrika/${h.input.revisionId}` },
						h.registration,
					),
				)
					.rejects.toMatchObject({ httpStatus: 409 })
				const iamBefore = await h.iam.db.prepare('SELECT * FROM iam_data_authority_targets').all()
				const receipt = await h.enroller().enrollRevision(h.input, AbortSignal.timeout(5000))
				expect(inputs[1]).toBe(inputs[0])
				expect(await h.iam.db.prepare('SELECT * FROM iam_data_authority_targets').all()).toEqual(iamBefore)
				expect(await h.repositories.revisionSources.accepted(h.input.bindingId, h.input.revisionId)).toEqual(receipt)
			} finally {
				await h.close()
			}
		})

		test('Source ceiling drift and wrong receipts cannot produce final acceptance or publication admission', async () => {
			const h = await fixture(backend)
			try {
				const actual = h.source.revisionBindings
				if (actual === undefined) throw new Error('Missing actual Source port')
				h.env.DELIVERY_SOURCE_REVISION_ENROLLMENT = {
					enrollRevision: async input => ({ ...await actual.enrollRevision(input), modelDigest: 'b'.repeat(64) }),
				}
				await expect(h.enroller().enrollRevision(h.input, AbortSignal.timeout(5000))).rejects.toMatchObject({ httpStatus: 409 })
				expect(await h.repositories.revisionSources.accepted(h.input.bindingId, h.input.revisionId)).toBeNull()
				h.env.DELIVERY_SOURCE_REVISION_ENROLLMENT = actual
				h.sourceBindings.FABRIKA_SOURCE_REVISION_BINDINGS = '[]'
				await expect(h.enroller().enrollRevision(h.input, AbortSignal.timeout(5000))).rejects.toMatchObject({ httpStatus: 403 })
				expect(await h.repositories.revisionSources.accepted(h.input.bindingId, h.input.revisionId)).toBeNull()
				await expect(
					requireRevisionSourcePublication(
						h.repositories,
						h.input,
						{ ...h.hosted.source, ref: `refs/heads/fabrika/${h.input.revisionId}` },
						h.registration,
					),
				)
					.rejects.toMatchObject({ httpStatus: 409 })
			} finally {
				await h.close()
			}
		})

		test('connected historical receipts reject stored model bytes, compiler artifacts and IAM receipt contradictions', async () => {
			const h = await fixture(backend)
			try {
				const receipt = await h.enroller().enrollRevision(h.input, AbortSignal.timeout(5000))
				const row = await h.database.db.prepare('SELECT receipt_json FROM delivery_revision_source_enrollments').first<{ receipt_json: string }>()
				if (row === null) throw new Error('Missing accepted connected receipt')
				for (
					const changed of [
						{ ...receipt, source: { ...receipt.source, compiledFilesSha256: 'b'.repeat(64) } },
						{
							...receipt,
							compilation: {
								...receipt.compilation,
								input: {
									...receipt.compilation.input,
									revision: {
										...receipt.compilation.input.revision,
										files: receipt.compilation.input.revision.files.map(file => ({ ...file, content: `${file.content}\n` })),
									},
								},
							},
						},
						{ ...receipt, iam: { ...receipt.iam, provisioningRegistrationId: 'foreign' } },
					]
				) {
					await h.database.db.prepare('UPDATE delivery_revision_source_enrollments SET receipt_json = ?').bind(JSON.stringify(changed)).run()
					await expect(requireRevisionSourcePublication(h.repositories, h.input, receipt.source.source, h.registration)).rejects.toMatchObject({
						httpStatus: 409,
					})
				}
				await h.database.db.prepare('UPDATE delivery_revision_source_enrollments SET receipt_json = ?').bind(row.receipt_json).run()
				expect(await h.repositories.revisionSources.accepted(h.input.bindingId, h.input.revisionId)).toEqual(receipt)
			} finally {
				await h.close()
			}
		})

		test('registry drift at final connected acceptance preserves partial enrollments without a publishable receipt', async () => {
			const h = await fixture(backend)
			try {
				const accept = h.repositories.revisionSources.accept.bind(h.repositories.revisionSources)
				h.repositories.revisionSources.accept = async (...args) => {
					await h.repositories.registry.updateApp(h.registration.appId, { buildCmd: 'changed-before-connected-acceptance' })
					return accept(...args)
				}
				await expect(h.enroller().enrollRevision(h.input, AbortSignal.timeout(5000))).rejects.toMatchObject({ httpStatus: 409 })
				expect(await h.repositories.delivery.revisions.accepted(h.input.bindingId, h.input.revisionId)).not.toBeNull()
				expect(await h.repositories.revisionSources.accepted(h.input.bindingId, h.input.revisionId)).toBeNull()
				expect((await h.sourceDb.db.prepare('SELECT receipt_json FROM source_revision_bindings').all()).results).toHaveLength(1)
				await expect(
					requireRevisionSourcePublication(
						h.repositories,
						h.input,
						{ ...h.hosted.source, ref: `refs/heads/fabrika/${h.input.revisionId}` },
						h.registration,
					),
				)
					.rejects.toMatchObject({ httpStatus: 409 })
			} finally {
				await h.close()
			}
		})

		test('locally invalid Source evidence is refused before any IAM enrollment', async () => {
			const h = await fixture(backend)
			try {
				const compiler = h.env.DELIVERY_SOURCE_COMPILER
				if (compiler === undefined) throw new Error('Missing real compiler port')
				const oversizedCompiler = {
					...h.options.compiler,
					compile: async (input: Parameters<typeof compiler.compile>[0]) => {
						const result = await compiler.compile(input)
						return { ...result, modelPaths: [...result.modelPaths, ...Array.from({ length: 180 }, (_, index) => `src/${'x'.repeat(400)}-${index}.ts`)] }
					},
				}
				h.env.DELIVERY_SOURCE_COMPILER = oversizedCompiler
				await expect(h.enroller().enrollRevision(h.input, AbortSignal.timeout(5000))).rejects.toMatchObject({ httpStatus: 409 })
				expect((await h.database.db.prepare('SELECT compilation_json FROM delivery_revision_source_enrollments').all()).results).toHaveLength(0)
				expect((await h.iam.db.prepare('SELECT * FROM iam_data_authority_targets').all()).results).toHaveLength(0)
				expect((await h.database.db.prepare('SELECT * FROM delivery_revision_enrollments').all()).results).toHaveLength(0)
				h.env.DELIVERY_SOURCE_COMPILER = compiler
				expect((await h.enroller().enrollRevision(h.input, AbortSignal.timeout(5000))).source.revisionId).toBe(h.input.revisionId)
			} finally {
				await h.close()
			}
		})

		test('a registry change after compilation cannot become a new reservation baseline', async () => {
			const h = await fixture(backend)
			try {
				const app = await h.repositories.registry.getApp(h.registration.appId)
				if (app === null) throw new Error('Missing registered app')
				const reserve = h.repositories.revisionSources.reserve.bind(h.repositories.revisionSources)
				h.repositories.revisionSources.reserve = async (...args) => {
					await h.repositories.builderConnections.create(
						{
							version: 1,
							attemptId: h.input.revisionId,
							provider: 'cloudflare',
							app: toAppDto(app),
							environment: { env: h.registration.env, namespaceId: null, domain: null, publicOrigin: null, triggerRef: null },
						},
						'new-selection',
						'operator',
					)
					expect(await deliveryRegistrationIdentity(h.repositories, h.registration.appId, h.registration.env)).toEqual(h.registration)
					return reserve(...args)
				}
				await expect(h.enroller().enrollRevision(h.input, AbortSignal.timeout(5000))).rejects.toMatchObject({ httpStatus: 409 })
				expect((await h.iam.db.prepare('SELECT * FROM iam_data_authority_targets').all()).results).toHaveLength(0)
				expect((await h.database.db.prepare('SELECT * FROM delivery_revision_source_enrollments').all()).results).toHaveLength(0)
			} finally {
				await h.close()
			}
		})

		test('changed compiler output after acceptance preserves accepted bytes and permanently blocks later admission', async () => {
			const h = await fixture(backend)
			try {
				const receipt = await h.enroller().enrollRevision(h.input, AbortSignal.timeout(5000))
				const before = await h.database.db.prepare('SELECT compilation_json, receipt_json FROM delivery_revision_source_enrollments').first<
					{ compilation_json: string; receipt_json: string }
				>()
				const compiler = h.env.DELIVERY_SOURCE_COMPILER
				if (compiler === undefined) throw new Error('Missing real compiler port')
				const changedCompiler = {
					...h.options.compiler,
					compile: async (input: Parameters<typeof compiler.compile>[0]) => {
						const result = await compiler.compile(input)
						return { ...result, compiledFiles: result.compiledFiles.map(file => ({ ...file, content: `${file.content}\n` })) }
					},
				}
				h.env.DELIVERY_SOURCE_COMPILER = changedCompiler
				await expect(h.enroller().enrollRevision(h.input, AbortSignal.timeout(5000))).rejects.toMatchObject({ httpStatus: 409 })
				expect(
					await h.database.db.prepare('SELECT compilation_json, receipt_json FROM delivery_revision_source_enrollments').first<
						{ compilation_json: string; receipt_json: string }
					>(),
				).toEqual(before)
				expect(await h.database.db.prepare('SELECT conflicted FROM delivery_revision_source_enrollments').first<{ conflicted: number }>()).toEqual({
					conflicted: 1,
				})
				h.env.DELIVERY_SOURCE_COMPILER = compiler
				await expect(h.enroller().enrollRevision(h.input, AbortSignal.timeout(5000))).rejects.toMatchObject({ httpStatus: 409 })
				await expect(requireRevisionSourcePublication(h.repositories, h.input, receipt.source.source, h.registration)).rejects.toMatchObject({
					httpStatus: 409,
				})
			} finally {
				await h.close()
			}
		})

		for (const state of ['pending', 'accepted']) {
			test(`${state} compiler reservations preserve immutable bytes across equivalent JSON serialization`, async () => {
				const h = await fixture(backend)
				try {
					const compilation = state === 'pending' ? await h.reserve() : (await h.enroller().enrollRevision(h.input, AbortSignal.timeout(5000))).compilation
					const reordered = JSON.stringify(
						{
							bundle: compilation.bundle,
							modelFilesSha256: compilation.modelFilesSha256,
							configurationSha256: compilation.configurationSha256,
							sourceBindingId: compilation.sourceBindingId,
							input: compilation.input,
						},
						null,
						2,
					)
					await h.database.db.prepare('UPDATE delivery_revision_source_enrollments SET compilation_json = ?').bind(reordered).run()
					const receipt = await h.enroller().enrollRevision(h.input, AbortSignal.timeout(5000))
					expect(await h.repositories.revisionSources.accepted(h.input.bindingId, h.input.revisionId)).toEqual(receipt)
					expect(
						await h.database.db.prepare('SELECT compilation_json, conflicted FROM delivery_revision_source_enrollments').first<
							{ compilation_json: string; conflicted: number }
						>(),
					)
						.toEqual({ compilation_json: reordered, conflicted: 0 })
				} finally {
					await h.close()
				}
			})
		}

		test('IAM refuses a changed operator configuration before reserving targets for a compiler-pinned revision', async () => {
			const h = await fixture(backend)
			try {
				const dataBindings = h.env.FABRIKA_CONTROL_REVISION_BINDINGS
				const reserve = h.repositories.revisionSources.reserve.bind(h.repositories.revisionSources)
				h.repositories.revisionSources.reserve = async (...args) => {
					const result = await reserve(...args)
					h.env.FABRIKA_CONTROL_REVISION_BINDINGS = JSON.stringify([{ ...h.data, constraintsDigest: 'b'.repeat(64) }])
					return result
				}
				await expect(h.enroller().enrollRevision(h.input, AbortSignal.timeout(5000))).rejects.toMatchObject({ httpStatus: 409 })
				expect((await h.iam.db.prepare('SELECT * FROM iam_data_authority_targets').all()).results).toHaveLength(0)
				expect((await h.database.db.prepare('SELECT * FROM delivery_revision_enrollments').all()).results).toHaveLength(0)
				h.repositories.revisionSources.reserve = reserve
				h.env.FABRIKA_CONTROL_REVISION_BINDINGS = dataBindings
				const receipt = await h.enroller().enrollRevision(h.input, AbortSignal.timeout(5000))
				const stored = await h.repositories.revisionSources.accepted(h.input.bindingId, h.input.revisionId)
				if (stored === null) throw new Error('Missing complete connected receipt')
				expect(receipt.iam.configurationSha256).toBe(stored.compilation.configurationSha256)
			} finally {
				await h.close()
			}
		})

		test('concurrent identical connected acceptance elects one immutable receipt', async () => {
			const h = await fixture(backend)
			try {
				const receipt = await h.enroller().enrollRevision(h.input, AbortSignal.timeout(5000))
				await h.database.db.prepare('UPDATE delivery_revision_source_enrollments SET receipt_json = NULL').run()
				const fence = await h.repositories.revisionSources.captureRegistryFence(h.registration.appId, h.registration.env)
				const prepare = h.database.db.prepare.bind(h.database.db)
				const pendingReads = Promise.withResolvers<void>()
				let arrivals = 0
				const intercept = (statement: SqlStatement): SqlStatement => ({
					bind: (...values) => intercept(statement.bind(...values)),
					first: async <T>() => {
						const row = await statement.first<T>()
						expect(z.object({ receipt_json: z.null() }).parse(row).receipt_json).toBeNull()
						if (++arrivals === 4) pendingReads.resolve()
						await pendingReads.promise
						return row
					},
					all: <T>() => statement.all<T>(),
					run: () => statement.run(),
				})
				h.database.db.prepare = sql =>
					sql.startsWith('SELECT compilation_json, receipt_json FROM delivery_revision_source_enrollments')
						? intercept(prepare(sql))
						: prepare(sql)
				const receipts = await Promise.all(Array.from({ length: 4 }, () => h.repositories.revisionSources.accept(receipt, fence)))
				h.database.db.prepare = prepare
				expect(arrivals).toBe(4)
				for (const result of receipts) expect(result).toEqual(receipt)
				expect(await h.repositories.revisionSources.accepted(h.input.bindingId, h.input.revisionId)).toEqual(receipt)
			} finally {
				await h.close()
			}
		})

		test('compiler conflicts remain permanent when unrelated registry state changes before the refusal is persisted', async () => {
			const h = await fixture(backend)
			try {
				await h.reserve()
				const app = await h.repositories.registry.getApp(h.registration.appId)
				if (app === null) throw new Error('Missing app')
				const prepare = h.database.db.prepare.bind(h.database.db)
				const intercept = (statement: SqlStatement): SqlStatement => ({
					bind: (...values) => intercept(statement.bind(...values)),
					first: <T>() => statement.first<T>(),
					all: <T>() => statement.all<T>(),
					run: async () => {
						await h.repositories.builderConnections.create(
							{
								version: 1,
								attemptId: h.input.revisionId,
								provider: 'cloudflare',
								app: toAppDto(app),
								environment: { env: h.registration.env, namespaceId: null, domain: null, publicOrigin: null, triggerRef: null },
							},
							'raced-selection',
							'operator',
						)
						return statement.run()
					},
				})
				h.database.db.prepare = sql => sql.includes('SET conflicted = 1') ? intercept(prepare(sql)) : prepare(sql)
				const compiler = h.env.DELIVERY_SOURCE_COMPILER
				if (compiler === undefined) throw new Error('Missing compiler')
				const changedCompiler = {
					...h.options.compiler,
					compile: async (input: Parameters<typeof compiler.compile>[0]) => {
						const result = await compiler.compile(input)
						return { ...result, compiledFiles: result.compiledFiles.map(file => ({ ...file, content: `${file.content}\n` })) }
					},
				}
				h.env.DELIVERY_SOURCE_COMPILER = changedCompiler
				await expect(h.enroller().enrollRevision(h.input, AbortSignal.timeout(5000))).rejects.toMatchObject({ httpStatus: 409 })
				h.database.db.prepare = prepare
				h.env.DELIVERY_SOURCE_COMPILER = compiler
				expect(await deliveryRegistrationIdentity(h.repositories, h.registration.appId, h.registration.env)).toEqual(h.registration)
				expect(await h.database.db.prepare('SELECT conflicted FROM delivery_revision_source_enrollments').first<{ conflicted: number }>()).toEqual({
					conflicted: 1,
				})
				await expect(h.enroller().enrollRevision(h.input, AbortSignal.timeout(5000))).rejects.toMatchObject({ httpStatus: 409 })
			} finally {
				await h.close()
			}
		})

		test('Source refusals, conflicts and malformed success receipts retain distinct boundary errors', async () => {
			const h = await fixture(backend)
			try {
				const source = h.env.DELIVERY_SOURCE_REVISION_ENROLLMENT
				if (source === undefined) throw new Error('Missing Source port')
				for (const code of ['forbidden', 'conflict']) {
					h.env.DELIVERY_SOURCE_REVISION_ENROLLMENT = {
						enrollRevision: async () => {
							throw new SourceMutationError(code === 'forbidden' ? 'forbidden' : 'conflict')
						},
					}
					await expect(h.enroller().enrollRevision(h.input, AbortSignal.timeout(5000))).rejects.toMatchObject({
						httpStatus: code === 'forbidden' ? 403 : 409,
					})
				}
				h.env.DELIVERY_SOURCE_REVISION_ENROLLMENT = {
					enrollRevision: async input => ({ ...await source.enrollRevision(input), ceilingSha256: 'B'.repeat(64) }),
				}
				await expect(h.enroller().enrollRevision(h.input, AbortSignal.timeout(5000))).rejects.toMatchObject({ httpStatus: 503 })
				expect(await h.repositories.revisionSources.accepted(h.input.bindingId, h.input.revisionId)).toBeNull()
			} finally {
				await h.close()
			}
		})
	})
}
