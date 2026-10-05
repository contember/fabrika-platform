import type { AuthContext } from '@fabrika/auth'
import type { CreateDeliveryPullRequestRequest, DeliveryAutomationRulesDto, DeliveryPullRequestSubjectDto } from '@fabrika/control-contract'
import { defaultDeliveryAutomationRules, evaluateDeliveryAutomation, resolveDeliveryPolicy } from '@fabrika/control-contract'
import type { SqlDatabase } from '@fabrika/platform'
import { describe, expect, test } from 'bun:test'
import { ACTIONS } from '../actions'
import { getPlatformDeliveryPolicy, getProjectDeliveryPolicy, setPlatformDeliveryPolicy, setProjectDeliveryPolicy } from '../api/delivery-settings'
import { createControlRepositories, DeliveryOperationConflict, DeliveryPolicyConflict, NamespaceResourceClaimConflictError } from '../db'
import { deliveryRegistrationIdentity } from '../delivery-registration'
import { appScope, canAtCoordinates, envScope } from '../iam'
import { createHarness } from './helpers/harness'
import { allowAllAuth, authWithPermissions } from './helpers/iam'
import { createPostgres, hasPostgres, skipReason } from './helpers/postgres'
import { fakeControlProvider } from './helpers/provider'
import { rpcRequest, rpcResult } from './helpers/rpc'

function session(auth: AuthContext = allowAllAuth()): AuthContext {
	return { ...auth, authentication: { kind: 'session', sessionId: 'session-1' } }
}

const automaticRules: DeliveryAutomationRulesDto = {
	pullRequest: { enabled: true, approvalRequired: false },
	merge: { enabled: true, approvalRequired: false },
	deployments: { stage: { enabled: true, approvalRequired: false }, prod: { enabled: true, approvalRequired: true } },
}

async function seed(db: SqlDatabase) {
	const repositories = createControlRepositories(db, { now: () => 100 })
	await repositories.registry.createApp({ id: 'app', repoUrl: 'https://github.com/acme/app', ownerPrincipalId: 'mem-admin' })
	await repositories.registry.upsertAppEnv({
		appId: 'app',
		env: 'stage',
		namespaceId: null,
		provider: 'fake',
		providerTargetJson: JSON.stringify({ provider: 'fake', version: 1, payload: { service: 'app', zone: 'zone-1' } }),
		providerArtifactJson: JSON.stringify({ provider: 'fake', version: 1, payload: { path: 'dist' } }),
	})
	await db.prepare(`INSERT INTO github_source_connections_keyed (
		connection_id, transport_kind, app_id, app_slug, app_html_url, app_owner, app_name, app_public,
		credential_sha256, webhook_url, webhook_secret_ref, installation_id, installation_account_login,
		installation_selection, verified_repositories_json, requested_repositories_json, connected_by, connected_at, verified_at, version
	) VALUES ('connection', 'keyed-v2', '123', 'source', 'https://github.com/apps/source', 'acme', 'source', 0,
		?, 'https://control.test/webhooks/github/connection', 'vault:webhook', 123, 'acme', 'selected', '["acme/app"]', '["acme/app"]', 'mem-admin', 100, 100, 1)`)
		.bind('c'.repeat(64)).run()
	return repositories
}

async function policyPersistence(db: SqlDatabase) {
	const repositories = await seed(db)
	const c = { repositories, auth: session(), now: () => 100 }
	const initial = await getPlatformDeliveryPolicy(c)
	expect(initial.rules).toEqual(defaultDeliveryAutomationRules())
	expect(initial.revision).toBe(1)
	const automatic = await setPlatformDeliveryPolicy(c, { expectedRevision: 1, organization: 'acme', rules: automaticRules })
	expect(automatic.revision).toBe(2)
	await expect(setPlatformDeliveryPolicy(c, { expectedRevision: 1, organization: 'acme', rules: automaticRules })).rejects.toMatchObject({
		httpStatus: 409,
	})
	await expect(setPlatformDeliveryPolicy(c, { expectedRevision: 2, organization: 'other', rules: automaticRules })).rejects.toMatchObject({
		httpStatus: 409,
	})
	const restricted = await setProjectDeliveryPolicy(c, {
		appId: 'app',
		expectedRevision: null,
		expectedPlatformRevision: 2,
		restrictions: { merge: { enabled: false, approvalRequired: false }, deployments: { stage: { enabled: true, approvalRequired: true } } },
	})
	expect(restricted.updatedBy).toBe('mem-admin')
	const effective = (await getProjectDeliveryPolicy(c, 'app')).effective
	expect(effective.rules.merge.enabled).toBe(false)
	expect(effective.rules.deployments.stage?.approvalRequired).toBe(true)
	expect(effective.rules.deployments.prod?.approvalRequired).toBe(true)
	await expect(setProjectDeliveryPolicy(c, {
		appId: 'app',
		expectedRevision: 1,
		expectedPlatformRevision: 2,
		restrictions: { deployments: { prod: { enabled: true, approvalRequired: false } } },
	})).rejects.toMatchObject({ httpStatus: 400 })
	await setPlatformDeliveryPolicy(c, { expectedRevision: 2, organization: 'acme', rules: defaultDeliveryAutomationRules() })
	await expect(repositories.delivery.setProject({ ...restricted, revision: 2 }, 1, 2)).rejects.toBeInstanceOf(DeliveryPolicyConflict)
	expect((await getProjectDeliveryPolicy(c, 'app')).effective.rules.deployments.stage?.enabled).toBe(false)
	return c
}

async function sourceReceiptPersistence(db: SqlDatabase) {
	const repositories = await seed(db)
	const platform = await getPlatformDeliveryPolicy({ repositories, auth: session(), now: () => 100 })
	const subject: DeliveryPullRequestSubjectDto = {
		kind: 'pull-request',
		expectedCommitSha: 'a'.repeat(40),
		revision: {
			revisionId: 'revision',
			source: { provider: 'cloudflare', installationId: 123, owner: 'acme', repository: 'app', ref: 'refs/heads/proposal', baseRef: 'refs/heads/main' },
			registration: { appId: 'app', env: 'stage', provider: 'cloudflare', sha256: 'f'.repeat(64) },
			commitSha: 'a'.repeat(40),
			baseCommitSha: 'b'.repeat(40),
		},
	}
	const decision = evaluateDeliveryAutomation({
		decisionId: 'decision',
		policy: resolveDeliveryPolicy(platform, 'app'),
		subject,
		actor: { principalId: 'mem-admin', actorId: 'builder', delegationId: 'delegation' },
		now: 100,
		expiresAt: 1000,
	})
	await repositories.delivery.storeDecision(decision)
	const request: CreateDeliveryPullRequestRequest = {
		operationId: 'operation',
		decisionId: 'decision',
		subject,
		title: 'Proposal',
		body: 'Original request',
	}
	expect(await repositories.delivery.beginSourceOperation(request, decision)).toBeNull()
	const result = {
		operationId: 'operation',
		revisionId: 'revision',
		pullRequest: { number: 1, headCommitSha: 'a'.repeat(40), baseCommitSha: 'b'.repeat(40), mergeCommitSha: null },
	}
	await repositories.delivery.completeSourceOperation(request, result)
	const reopened = createControlRepositories(db, { now: () => 100 })
	expect(await reopened.delivery.beginSourceOperation(request, decision)).toEqual(result)
	await expect(reopened.delivery.beginSourceOperation({ ...request, title: 'Retargeted request' }, decision)).rejects.toBeInstanceOf(
		DeliveryOperationConflict,
	)
	await expect(reopened.delivery.beginSourceOperation(request, { ...decision, actor: { ...decision.actor, principalId: 'other' } })).rejects
		.toBeInstanceOf(DeliveryOperationConflict)
	await expect(reopened.delivery.completeSourceOperation(request, { ...result, pullRequest: { ...result.pullRequest, number: 2 } })).rejects
		.toBeInstanceOf(DeliveryOperationConflict)
	await reopened.delivery.revokeDecision('decision')
	expect(await reopened.delivery.getDecision('decision')).toBeNull()
}

async function ownerRegistrationPersistence(db: SqlDatabase) {
	const repositories = await seed(db)
	await repositories.registry.createDeploymentNamespace({
		id: 'native-stage',
		env: 'stage',
		provider: 'fake',
		exclusiveAppId: null,
		providerTargetJson: '{"provider":"fake","version":1,"payload":{}}',
	})
	const environment = {
		env: 'stage',
		namespaceId: 'native-stage',
		provider: 'fake',
		providerTargetJson: '{"provider":"fake","version":1,"payload":{}}',
		providerArtifactJson: '{"provider":"fake","version":1,"payload":{}}',
	}
	await repositories.registry.createAppWithEnvironmentAndNamespaceResourceClaims(
		{ id: 'registered', repoUrl: 'https://github.com/acme/registered', ownerPrincipalId: 'native-owner' },
		{ ...environment, appId: 'registered' },
		['service:app'],
	)
	expect(await repositories.delivery.getProjectOwner('registered')).toBe('native-owner')
	await expect(repositories.registry.createAppWithEnvironmentAndNamespaceResourceClaims(
		{ id: 'conflicting', repoUrl: 'https://github.com/acme/conflicting', ownerPrincipalId: 'other-owner' },
		{ ...environment, appId: 'conflicting' },
		['service:app'],
	)).rejects.toBeInstanceOf(NamespaceResourceClaimConflictError)
	expect(await repositories.registry.getApp('conflicting')).toBeNull()
	expect(await repositories.registry.getAppEnv('conflicting', 'stage')).toBeNull()
	expect(await repositories.delivery.getProjectOwner('conflicting')).toBeNull()
	expect((await repositories.registry.listNamespaceResourceClaims('native-stage')).map((claim) => claim.owner_app_id)).toEqual(['registered'])
}

describe('delivery settings on SQLite', () => {
	test('native registration ownership commits with its environment and claims, and rolls back on conflict', async () => {
		const harness = createHarness()
		try {
			await ownerRegistrationPersistence(harness.d1)
		} finally {
			harness.sqlite.close()
		}
	})
	test('durable source receipts retain the original request, actor and result across repository reconstruction', async () => {
		const harness = createHarness()
		try {
			await sourceReceiptPersistence(harness.d1)
		} finally {
			harness.sqlite.close()
		}
	})
	test('durable PR-only defaults, independent capabilities, project restrictions and optimistic edits', async () => {
		const harness = createHarness()
		try {
			await policyPersistence(harness.d1)
		} finally {
			harness.sqlite.close()
		}
	})

	test('only a verified native session may edit policy, even with global admin grants', async () => {
		const harness = createHarness()
		try {
			const repositories = await seed(harness.d1)
			const initial = await getPlatformDeliveryPolicy({ repositories, auth: session() })
			const nonInteractive: AuthContext[] = [
				{ ok: true, principal: allowAllAuth().principal, can: () => true, scopedTo: () => null, audit: () => Promise.resolve() },
				{ ...allowAllAuth(), authentication: { kind: 'legacy' } },
				{
					...allowAllAuth(),
					authentication: {
						kind: 'oauth',
						clientId: 'https://builder.test/client.json',
						grantId: 'grant',
						scopes: ['delivery.policy.manage'],
						downstream: [],
					},
				},
				{
					...allowAllAuth(),
					authentication: {
						kind: 'delegation',
						delegationId: 'delegation',
						sourceApp: 'builder',
						source: { kind: 'session', sessionId: 'source-session' },
						targets: [{ action: ACTIONS.DELIVERY_POLICY_MANAGE, target: { appId: 'app', env: 'stage' } }],
					},
				},
			]
			for (const auth of nonInteractive) {
				await expect(
					setPlatformDeliveryPolicy({ repositories, auth }, { expectedRevision: initial.revision, organization: 'acme', rules: automaticRules }),
				).rejects.toMatchObject({ httpStatus: 403 })
				await expect(setProjectDeliveryPolicy({ repositories, auth }, {
					appId: 'app',
					expectedRevision: null,
					expectedPlatformRevision: initial.revision,
					restrictions: { deployments: {} },
				})).rejects.toMatchObject({ httpStatus: 403 })
			}
			expect((await repositories.delivery.getPlatform())?.revision).toBe(1)
			expect(await repositories.delivery.getProject('app')).toBeNull()
		} finally {
			harness.sqlite.close()
		}
	})

	test('a native owner may tighten its own project with scoped authority but cannot change the platform ceiling', async () => {
		const harness = createHarness()
		try {
			const repositories = await seed(harness.d1)
			const platform = await getPlatformDeliveryPolicy({ repositories, auth: session() })
			const auth: AuthContext = {
				...authWithPermissions([{ action: ACTIONS.DELIVERY_PROJECT_POLICY_MANAGE, scope: appScope('app') }]),
				principal: allowAllAuth().principal,
			}
			const policy = await setProjectDeliveryPolicy({ repositories, auth }, {
				appId: 'app',
				expectedRevision: null,
				expectedPlatformRevision: platform.revision,
				restrictions: { pullRequest: { enabled: false, approvalRequired: false }, deployments: {} },
			})
			expect(policy.updatedBy).toBe('mem-admin')
			expect(policy.restrictions.pullRequest?.enabled).toBe(false)
			await expect(setPlatformDeliveryPolicy({ repositories, auth }, {
				expectedRevision: platform.revision,
				organization: 'acme',
				rules: automaticRules,
			})).rejects.toMatchObject({ httpStatus: 403 })
			expect((await repositories.delivery.getPlatform())?.revision).toBe(platform.revision)
		} finally {
			harness.sqlite.close()
		}
	})

	test('project management must resolve the stored owner and app coordinates', async () => {
		const harness = createHarness()
		try {
			const repositories = await seed(harness.d1)
			await getPlatformDeliveryPolicy({ repositories, auth: session() })
			const auth = session(authWithPermissions([{ action: ACTIONS.DELIVERY_PROJECT_POLICY_MANAGE, scope: appScope('app') }], 'other@test'))
			await expect(
				setProjectDeliveryPolicy({ repositories, auth }, {
					appId: 'app',
					expectedRevision: null,
					expectedPlatformRevision: 1,
					restrictions: { deployments: {} },
				}),
			).rejects.toMatchObject({ httpStatus: 404 })
		} finally {
			harness.sqlite.close()
		}
	})

	test('delegation pairs never form the cross product of app and environment grants', () => {
		const granted = authWithPermissions([
			{ action: ACTIONS.DEPLOY_TRIGGER, scope: appScope('app-a') },
			{ action: ACTIONS.DEPLOY_TRIGGER, scope: envScope('prod') },
		])
		const auth: AuthContext = {
			...granted,
			authentication: {
				kind: 'delegation',
				delegationId: 'delegation',
				sourceApp: 'builder',
				source: { kind: 'session', sessionId: 'source-session' },
				targets: [
					{ action: ACTIONS.DEPLOY_TRIGGER, target: { appId: 'app-a', env: 'stage' } },
					{ action: ACTIONS.DEPLOY_TRIGGER, target: { appId: 'app-b', env: 'prod' } },
				],
			},
		}
		expect(canAtCoordinates(auth, ACTIONS.DEPLOY_TRIGGER, 'app-a', 'stage')).toBe(true)
		expect(canAtCoordinates(auth, ACTIONS.DEPLOY_TRIGGER, 'app-b', 'prod')).toBe(true)
		expect(canAtCoordinates(auth, ACTIONS.DEPLOY_TRIGGER, 'app-a', 'prod')).toBe(false)
		expect(canAtCoordinates(granted, ACTIONS.DEPLOY_TRIGGER, 'app-a', 'prod')).toBe(true)
	})

	test('actual settings RPC parses and rejects untrusted fields before persistence', async () => {
		const harness = createHarness()
		try {
			const repositories = await seed(harness.d1)
			const deps = {
				repositories,
				auth: session(),
				queue: { send: () => Promise.resolve() },
				logs: { get: () => Promise.resolve(null) },
				repoSource: { resolveInstallationId: () => Promise.resolve(null), verifyWebhook: () => Promise.resolve(null) },
				provider: fakeControlProvider,
				cancelRun: () => Promise.resolve(),
			}
			const initial = await rpcResult(rpcRequest('deliveryPolicy.getPlatform'), deps)
			expect(initial.status).toBe(200)
			const invalid = await rpcResult(
				rpcRequest('deliveryPolicy.setPlatform', { expectedRevision: 1, organization: 'acme', rules: automaticRules, updatedBy: 'victim' }),
				deps,
			)
			expect(invalid.status).toBe(400)
			expect((await repositories.delivery.getPlatform())?.revision).toBe(1)
		} finally {
			harness.sqlite.close()
		}
	})

	test('registration hashes canonical configuration, proxy host and targets without hashing secrets', async () => {
		const harness = createHarness()
		try {
			const repositories = await seed(harness.d1)
			const initial = await deliveryRegistrationIdentity(repositories, 'app', 'stage')
			await harness.d1.prepare('UPDATE app_envs SET provider_target_json = ? WHERE app_id = ? AND env = ?')
				.bind('{"payload":{"zone":"zone-1","service":"app"},"version":1,"provider":"fake"}', 'app', 'stage').run()
			expect(await deliveryRegistrationIdentity(repositories, 'app', 'stage')).toEqual(initial)
			await harness.d1.prepare('UPDATE github_source_connections_keyed SET credential_sha256 = ?').bind('d'.repeat(64)).run()
			expect(await deliveryRegistrationIdentity(repositories, 'app', 'stage')).toEqual(initial)
			await harness.d1.prepare('UPDATE app_envs SET domain = ? WHERE app_id = ? AND env = ?').bind('app.example', 'app', 'stage').run()
			expect((await deliveryRegistrationIdentity(repositories, 'app', 'stage')).sha256).not.toBe(initial.sha256)
		} finally {
			harness.sqlite.close()
		}
	})
})

if (!hasPostgres) console.info(skipReason)
describe.skipIf(!hasPostgres)('delivery settings on PostgreSQL', () => {
	test('native ownership, environment and claim registration is atomic on a real backend', async () => {
		const fixture = await createPostgres('delivery_owner')
		try {
			await ownerRegistrationPersistence(fixture.db)
		} finally {
			await fixture.close()
		}
	})
	test('shipped migrations and the same portable policy CAS queries run on a real backend', async () => {
		const fixture = await createPostgres('delivery_policy')
		try {
			await policyPersistence(fixture.db)
		} finally {
			await fixture.close()
		}
	})
	test('decision, revocation and source receipt queries run on a real backend', async () => {
		const fixture = await createPostgres('delivery_receipt')
		try {
			await sourceReceiptPersistence(fixture.db)
		} finally {
			await fixture.close()
		}
	})
})
