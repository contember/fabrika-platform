import { createIam } from '@fabrika/auth'
import {
	defaultDeliveryAutomationRules,
	type DeliveryPullRequestSubjectDto,
	type DeliverySourceBindingDto,
	type DeliverySourceOperationRequestDto,
	deliverySourceOperationRequestSha256,
	evaluateDeliveryAutomation,
	type PlatformDeliveryPolicyDto,
	resolveDeliveryPolicy,
} from '@fabrika/control-contract'
import type { SqlDatabase } from '@fabrika/platform'
import { describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { createHarness as createIamHarness, TestSqlDatabase } from '../../../iam/src/__tests__/helpers/harness'
import { oauthFixture } from '../../../iam/src/__tests__/helpers/oauth'
import { createPostgres as createIamPostgres } from '../../../iam/src/__tests__/helpers/postgres'
import { createIamRepositories } from '../../../iam/src/db'
import { delegateAccess } from '../../../iam/src/delegation'
import { createIamDelegationRefreshRpc } from '../../../iam/src/delegation-refresh'
import { createIamRpc } from '../../../iam/src/rpc'
import { hashToken } from '../../../iam/src/secret'
import { buildServices } from '../../../iam/src/services'
import { mintFromKey, mintToken } from '../../../iam/src/tokens'
import { createDeliveryPullRequest, getDeliverySourceOperation } from '../api/delivery-workflow'
import {
	CLOUDFLARE_SOURCE_MUTATION_MIGRATIONS,
	cloudflareSourceCredentialSha256,
	createCloudflareDeliverySource,
} from '../cloudflare-delivery-source'
import { createControlRepositories } from '../db'
import { deliveryDelegatedActor } from '../delivery-deploy-authorization'
import { deliveryRegistrationIdentity } from '../delivery-registration'
import { createHarness } from './helpers/harness'
import { createPostgres, hasPostgres } from './helpers/postgres'
import { revisionSourceGitHub } from './helpers/revision-source-github'

const resource = 'https://control.test/api/automation/rpc'
const actions = ['delivery.decide', 'source.pull-request.create', 'source.pull-request.merge']

async function database(backend: string, owner: 'control' | 'iam' | 'source'): Promise<{ db: SqlDatabase; close(): Promise<void> }> {
	if (backend === 'postgres') return owner === 'iam' ? createIamPostgres('source_observer') : createPostgres('source_observer')
	if (owner === 'iam') {
		const h = createIamHarness()
		return { db: new TestSqlDatabase(h.sqlite), close: async () => h.sqlite.close() }
	}
	const h = createHarness()
	return { db: h.d1, close: async () => h.sqlite.close() }
}

async function fixture(backend: string) {
	const controlDb = await database(backend, 'control')
	const iamDb = await database(backend, 'iam')
	const sourceDb = await database(backend, 'source')
	const repositories = createControlRepositories(controlDb.db)
	const f = await oauthFixture(createIamRepositories(iamDb.db))
	f.env.DB = iamDb.db
	const permissions = actions.map(action => ({ action, scope: { type: 'app', value: 'app' } }))
	const targets = actions.map(action => ({ action, target: { appId: 'app', env: 'preview' } }))
	const targetGrant = await f.repositories.grants.createGrant({
		principalId: f.principal.id,
		app: 'vozka',
		permissions: actions,
		scopeType: 'app',
		scopeValue: 'app',
	})
	f.config.resources.push({ app: 'vozka', resource, defaultScopes: ['delivery'], scopeGrants: [{ scope: 'delivery', permissions, downstream: [] }] })
	f.config.delegationRoutes.push({ sourceApp: 'builder', sourceResource: f.authorization.resource, targetApp: 'vozka', resource })
	f.config.nativeCeilings.push({
		sourceApp: 'builder',
		principalId: f.principal.id,
		authentication: { kind: 'session', sessionId: f.sessionId },
		downstream: [{ app: 'vozka', resource, permissions, targets }],
	})
	const configure = () => {
		f.env.OAUTH_CONFIG = JSON.stringify(f.config)
	}
	configure()
	const iam = createIamRpc(f.env, { waitUntil: () => {} })
	const verified = createIam({ IAM: iam, FABRIKA_IAM_ISSUER: f.env.ISSUER }, {
		appId: 'vozka',
		tokenAudience: { kind: 'resource', app: 'vozka', resource },
	})
	const nativeVerified = createIam({ IAM: iam, FABRIKA_IAM_ISSUER: f.env.ISSUER }, { appId: 'vozka' })
	async function delegated(
		requestId: string,
		requestedTargets = targets,
		requestedActions = actions,
		sourceApp = 'builder',
		requestedPermissions = permissions,
	) {
		const native = (await mintToken(buildServices(f.env), f.env, { app: sourceApp, session: f.sessionToken, requestId: `${requestId}:source` })).result
		if (!native.ok) throw new Error('Native source mint unavailable')
		const result = await delegateAccess(buildServices(f.env), f.env, {
			sourceApp,
			targetApp: 'vozka',
			resource,
			credential: native.token,
			requestId,
			permissions: requestedPermissions.filter(entry => requestedActions.includes(entry.action)),
			targets: requestedTargets.filter(entry => requestedActions.includes(entry.action)),
		})
		return result
	}
	async function authenticate(token: string) {
		const result = await verified.authenticate(new Request(resource, { headers: { 'X-Fabrika-Token': token } }))
		if (!result.ok) throw new Error('Actual IAM delegation verification failed')
		return result.context
	}
	async function nativeSession() {
		const result = (await mintToken(buildServices(f.env), f.env, { app: 'vozka', session: f.sessionToken, requestId: crypto.randomUUID() })).result
		if (!result.ok) throw new Error('Native Control session mint unavailable')
		const auth = await nativeVerified.authenticate(new Request('https://control.test/api/rpc', { headers: { 'X-Fabrika-Token': result.token } }))
		if (!auth.ok) throw new Error('Native Control session verification failed')
		return auth.context
	}
	await repositories.registry.createApp({ id: 'app', repoUrl: 'github.com/example/app', githubInstallationId: 42 })
	await repositories.registry.upsertAppEnv({
		appId: 'app',
		env: 'preview',
		provider: 'cloudflare',
		namespaceId: null,
		providerTargetJson: JSON.stringify({ provider: 'cloudflare', version: 1, payload: {} }),
		providerArtifactJson: JSON.stringify({ provider: 'cloudflare', version: 1, payload: {} }),
	})
	const registration = await deliveryRegistrationIdentity(repositories, 'app', 'preview')
	const sourceBinding: DeliverySourceBindingDto = {
		provider: 'cloudflare',
		installationId: 42,
		owner: 'example',
		repository: 'app',
		ref: 'refs/heads/fabrika/revision',
		baseRef: 'refs/heads/main',
	}
	for (const migration of CLOUDFLARE_SOURCE_MUTATION_MIGRATIONS) for (const sql of migration.statements) await sourceDb.db.prepare(sql).run()
	const privateKeyPem = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } }).privateKey
	const github = revisionSourceGitHub({ owner: 'example', repository: 'app', installationId: 42, revisionId: 'revision', existingBranch: true })
	const source = createCloudflareDeliverySource({
		GITHUB_APP_ID: '123',
		GITHUB_APP_PRIVATE_KEY: privateKeyPem,
		FABRIKA_SOURCE_CAPABILITY: 'builder-write',
		SOURCE_MUTATION_DB: sourceDb.db,
		FABRIKA_SOURCE_BUILDER_BINDINGS: JSON.stringify([{
			appId: 'app',
			env: 'preview',
			registrationSha256: registration.sha256,
			connectionId: 'cloudflare',
			githubAppId: '123',
			credentialSha256: await cloudflareSourceCredentialSha256('123', privateKeyPem),
			installationId: 42,
			repositoryId: 100,
			owner: 'example',
			repository: 'app',
			ref: sourceBinding.ref,
			baseRef: sourceBinding.baseRef,
			allowedPaths: ['src/app.ts'],
			requiredChecks: [],
		}]),
	}, github.transport)
	const original = await delegated('original-publication-flow')
	if (!original.ok) throw new Error(`Original IAM delegation refused: ${original.reason}`)
	const auth = await authenticate(original.token)
	const actor = deliveryDelegatedActor(auth)
	const policyInput: PlatformDeliveryPolicyDto = {
		version: 1,
		revision: 1,
		organization: 'example',
		rules: { ...defaultDeliveryAutomationRules(), pullRequest: { enabled: true, approvalRequired: false } },
		updatedAt: Math.floor(Date.now() / 1000),
		updatedBy: f.principal.id,
	}
	await repositories.delivery.setPlatform(policyInput, null)
	const subject: DeliveryPullRequestSubjectDto = {
		kind: 'pull-request',
		revision: { revisionId: 'revision', source: sourceBinding, registration, baseCommitSha: 'a'.repeat(40), commitSha: github.head },
		expectedCommitSha: github.head,
	}
	const decision = evaluateDeliveryAutomation({
		decisionId: crypto.randomUUID(),
		policy: resolveDeliveryPolicy(policyInput, 'app', null),
		subject,
		actor,
		now: Math.floor(Date.now() / 1000),
		expiresAt: original.expiresAt,
	})
	await repositories.delivery.storeDecision(decision)
	if (decision.subject.kind !== 'pull-request') throw new Error('Wrong Source decision')
	const request = {
		operationId: 'original-pr-effect',
		decisionId: decision.decisionId,
		subject: decision.subject,
		title: 'Immutable revision',
		body: '',
	}
	const operation: DeliverySourceOperationRequestDto = { kind: 'pull-request', request }
	const identity = {
		operationId: request.operationId,
		source: sourceBinding,
		actor,
		requestSha256: await deliverySourceOperationRequestSha256(operation, sourceBinding, actor),
	}
	await repositories.delivery.workflow.reserveOperation(identity, operation)
	if (!await repositories.delivery.workflow.claimOperation(request.operationId, decision, Math.floor(Date.now() / 1000))) {
		throw new Error('Missing dispatch claim')
	}
	if (source.mutations === undefined) throw new Error('Missing actual Source mutation port')
	github.loseNextPullRequestResponse()
	await expect(source.mutations.createPullRequest({ ...request, sourceBinding, decision, signal: AbortSignal.timeout(10000) })).rejects.toThrow()
	await repositories.delivery.workflow.storeOperationStatus({ ...identity, state: 'indeterminate' })
	const before = await controlDb.db.prepare('SELECT identity_json, request_json, state FROM delivery_operation_outbox').all()
	return {
		f,
		configure,
		delegated,
		authenticate,
		nativeSession,
		nativeVerified,
		verified,
		original,
		decision,
		policyInput,
		request,
		identity,
		before,
		repositories,
		github,
		iamDb,
		permissions,
		targets,
		targetGrant,
		context: { repositories, auth, resource, source, signal: AbortSignal.timeout(10000) },
		close: async () => {
			await controlDb.close()
			await iamDb.close()
			await sourceDb.close()
		},
		controlDb,
	}
}

for (const backend of ['sqlite', 'postgres']) {
	describe.skipIf(backend === 'postgres' && !hasPostgres)(`fresh historical Source observation on ${backend}`, () => {
		test('concurrent pending observation returns the winning terminal receipt when its SQL update loses', async () => {
			const h = await fixture(backend)
			const barrier = h.github.pauseNextRepositoryRead()
			const pendingWrite = Promise.withResolvers<void>()
			const releaseWrite = Promise.withResolvers<void>()
			const storage = h.repositories.delivery.workflow
			const store = storage.storeOperationStatus.bind(storage)
			const delayed = spyOn(storage, 'storeOperationStatus').mockImplementation(async status => {
				if (status.state === 'pending') {
					pendingWrite.resolve()
					await releaseWrite.promise
				}
				await store(status)
			})
			try {
				const winner = getDeliverySourceOperation(h.context, h.request.operationId)
				await barrier.entered
				const slower = getDeliverySourceOperation(h.context, h.request.operationId)
				await pendingWrite.promise
				barrier.release()
				const completed = await winner
				expect(completed.state).toBe('completed')
				releaseWrite.resolve()
				expect(await slower).toEqual(completed)
				expect((await storage.getOperation(h.request.operationId))?.status).toEqual(completed)
			} finally {
				barrier.release()
				releaseWrite.resolve()
				delayed.mockRestore()
				await h.close()
			}
		})

		test('expired original delegation reconciles only through GET with fresh same-principal same-source exact-target authority', async () => {
			const h = await fixture(backend)
			try {
				setSystemTime((h.original.expiresAt + 1) * 1000)
				expect(h.decision.expiresAt).toBeLessThan(Math.floor(Date.now() / 1000))
				expect(await h.verified.authenticate(new Request(resource, { headers: { 'X-Fabrika-Token': h.original.token } }))).toMatchObject({
					ok: false,
					status: 401,
				})
				const caller = { registrationId: 'read-recovery', secret: 'private-control-source-observation-refresh-key' }
				h.f.env.DELEGATION_REFRESH_CONFIG = JSON.stringify([{
					...caller,
					sourceApps: ['builder'],
					targetApp: 'vozka',
					resource,
					targets: h.targets,
					maxTokenSeconds: 60,
				}])
				expect(await createIamDelegationRefreshRpc(h.f.env).refreshDelegation(caller, { delegationId: h.original.delegationId })).toEqual({
					ok: false,
					code: 'forbidden',
				})
				const fresh = await h.delegated('new-publication-flow')
				if (!fresh.ok) throw new Error(`Fresh delegation refused: ${fresh.reason}`)
				expect(fresh.delegationId).not.toBe(h.original.delegationId)
				const context = { ...h.context, auth: await h.authenticate(fresh.token) }
				const offset = h.github.calls.length
				const recovered = await getDeliverySourceOperation(context, h.request.operationId)
				expect(recovered).toMatchObject({ ...h.identity, state: 'completed', operation: 'pull-request' })
				expect(h.github.calls.slice(offset).length).toBeGreaterThan(0)
				const repositoryCalls = () => h.github.calls.slice(offset).filter(call => call.path.startsWith('/repos/'))
				expect(repositoryCalls().every(call => call.method === 'GET')).toBe(true)
				const assertNoMutations = () =>
					expect(h.github.calls.slice(offset).filter(call => call.method !== 'GET')).toEqual([{
						method: 'POST',
						path: '/app/installations/42/access_tokens',
					}])
				assertNoMutations()
				expect(await h.controlDb.db.prepare('SELECT identity_json, request_json, state FROM delivery_operation_outbox').all()).toEqual(h.before)
				expect((await h.repositories.delivery.workflow.getOperation(h.request.operationId))?.status).toEqual(recovered)
				await expect(createDeliveryPullRequest(context, h.request)).rejects.toMatchObject({ httpStatus: 404 })
				assertNoMutations()
				const freshDecision = evaluateDeliveryAutomation({
					decisionId: crypto.randomUUID(),
					policy: resolveDeliveryPolicy(h.policyInput, 'app', null),
					subject: h.request.subject,
					actor: deliveryDelegatedActor(context.auth),
					now: Math.floor(Date.now() / 1000),
					expiresAt: fresh.expiresAt,
				})
				await h.repositories.delivery.storeDecision(freshDecision)
				await expect(createDeliveryPullRequest(context, { ...h.request, decisionId: freshDecision.decisionId })).rejects.toMatchObject({
					httpStatus: 409,
				})
				assertNoMutations()
				const retry = await h.delegated('original-publication-flow')
				expect(retry.ok).toBe(false)
				assertNoMutations()
				expect(await h.controlDb.db.prepare('SELECT identity_json, request_json, state FROM delivery_operation_outbox').all()).toEqual(h.before)
			} finally {
				setSystemTime()
				await h.close()
			}
		})

		test('wrong sourceApp, environment and missing operation retain one opaque 404 without Source reads', async () => {
			const h = await fixture(backend)
			try {
				const otherTargets = h.targets.map(entry => ({ ...entry, target: { ...entry.target, env: 'prod' } }))
				const otherAppTargets = h.targets.map(entry => ({ ...entry, target: { ...entry.target, appId: 'other-app' } }))
				const otherAppPermissions = h.permissions.map(entry => ({ ...entry, scope: { type: 'app', value: 'other-app' } }))
				await h.f.repositories.grants.createGrant({
					principalId: h.f.principal.id,
					app: 'vozka',
					permissions: actions,
					scopeType: 'app',
					scopeValue: 'other-app',
				})
				const ceiling = h.f.config.nativeCeilings[0]
				if (ceiling === undefined) throw new Error('Missing native ceiling')
				ceiling.downstream = [{
					app: 'vozka',
					resource,
					permissions: [...h.permissions, ...otherAppPermissions],
					targets: [...h.targets, ...otherTargets, ...otherAppTargets],
				}]
				h.f.config.resources.push({
					app: 'other-builder',
					resource: 'https://other-builder.test/mcp',
					defaultScopes: ['project.write'],
					scopeGrants: [{
						scope: 'project.write',
						permissions: [{ action: 'project.write', scope: { type: 'project', value: 'alpha' } }],
						downstream: [],
					}],
				})
				h.f.config.delegationRoutes.push({ sourceApp: 'other-builder', sourceResource: 'https://other-builder.test/mcp', targetApp: 'vozka', resource })
				h.f.config.nativeCeilings.push({
					sourceApp: 'other-builder',
					principalId: h.f.principal.id,
					authentication: { kind: 'session', sessionId: h.f.sessionId },
					downstream: [{ app: 'vozka', resource, permissions: h.permissions, targets: h.targets }],
				})
				await h.f.repositories.grants.createGrant({
					principalId: h.f.principal.id,
					app: 'other-builder',
					permissions: ['project.write'],
					scopeType: 'project',
					scopeValue: 'alpha',
				})
				h.configure()
				const offset = h.github.calls.length
				for (
					const result of [
						await h.delegated('wrong-environment', otherTargets),
						await h.delegated('wrong-app', otherAppTargets, actions, 'builder', otherAppPermissions),
						await h.delegated('wrong-source', h.targets, actions, 'other-builder'),
						await h.delegated('missing-action', h.targets, ['delivery.decide']),
					]
				) {
					if (!result.ok) throw new Error(`Negative-test delegation was not minted: ${result.reason}`)
					const context = { ...h.context, auth: await h.authenticate(result.token) }
					for (const id of [h.request.operationId, 'missing']) {
						await expect(getDeliverySourceOperation(context, id)).rejects.toMatchObject({ httpStatus: 404, message: 'source operation not found' })
					}
				}
				expect(h.github.calls.length).toBe(offset)
				const second = await oauthFixture(h.f.repositories)
				await h.f.repositories.grants.createGrant({
					principalId: second.principal.id,
					app: 'vozka',
					permissions: actions,
					scopeType: 'app',
					scopeValue: 'app',
				})
				h.f.config.nativeCeilings.push({
					sourceApp: 'builder',
					principalId: second.principal.id,
					authentication: { kind: 'session', sessionId: second.sessionId },
					downstream: [{ app: 'vozka', resource, permissions: h.permissions, targets: h.targets }],
				})
				h.configure()
				const native =
					(await mintToken(buildServices(h.f.env), h.f.env, { app: 'builder', session: second.sessionToken, requestId: 'other-principal-source' })).result
				if (!native.ok) throw new Error('Missing other principal source proof')
				const other = await delegateAccess(buildServices(h.f.env), h.f.env, {
					sourceApp: 'builder',
					targetApp: 'vozka',
					resource,
					credential: native.token,
					requestId: 'other-principal',
					permissions: h.permissions,
					targets: h.targets,
				})
				if (!other.ok) throw new Error(`Missing other principal delegation: ${other.reason}`)
				await expect(getDeliverySourceOperation({ ...h.context, auth: await h.authenticate(other.token) }, h.request.operationId))
					.rejects.toMatchObject({ httpStatus: 404, message: 'source operation not found' })
				expect(h.github.calls.length).toBe(offset)
			} finally {
				await h.close()
			}
		})

		test('native session and principal-bound credentials can observe with concrete scope but cannot mutate or use global-grant fallback', async () => {
			const h = await fixture(backend)
			try {
				const key = 'px_native_scoped_source_observer'
				await h.f.repositories.credentials.createCredential({
					principalId: h.f.principal.id,
					app: 'vozka',
					tokenHash: await hashToken(key),
					issuedBy: h.f.principal.id,
					grants: actions.map(action => ({ action, scopeType: 'app', scopeValue: 'app' })),
				})
				const minted = (await mintFromKey(buildServices(h.f.env), h.f.env, { app: 'vozka', key, requestId: 'native-read' })).result
				if (!minted.ok) throw new Error('Missing real native credential token')
				const verified = await h.nativeVerified.authenticate(
					new Request('https://control.test/api/rpc', { headers: { 'X-Fabrika-Token': minted.token } }),
				)
				if (!verified.ok) throw new Error('Missing native verification')
				for (const auth of [await h.nativeSession(), verified.context]) {
					const context = { ...h.context, auth }
					expect((await getDeliverySourceOperation(context, h.request.operationId)).actor).toEqual(h.identity.actor)
					await expect(createDeliveryPullRequest(context, h.request)).rejects.toMatchObject({ httpStatus: 403 })
				}
				await h.f.repositories.grants.createGrant({ principalId: h.f.principal.id, app: 'vozka', permissions: actions })
				const offset = h.github.calls.length
				await expect(getDeliverySourceOperation({ ...h.context, auth: await h.nativeSession() }, h.request.operationId)).rejects.toMatchObject({
					httpStatus: 404,
					message: 'source operation not found',
				})
				expect(h.github.calls.length).toBe(offset)
			} finally {
				await h.close()
			}
		})

		test('revoked live target grant cannot mint fresh observation authority and native read loses its actual scope', async () => {
			const h = await fixture(backend)
			try {
				await h.iamDb.db.prepare('DELETE FROM grants WHERE id = ?').bind(h.targetGrant.id).run()
				expect((await h.delegated('revoked-grant')).ok).toBe(false)
				const offset = h.github.calls.length
				await expect(getDeliverySourceOperation({ ...h.context, auth: await h.nativeSession() }, h.request.operationId)).rejects.toMatchObject({
					httpStatus: 404,
					message: 'source operation not found',
				})
				expect(h.github.calls.length).toBe(offset)
			} finally {
				await h.close()
			}
		})
	})
}
