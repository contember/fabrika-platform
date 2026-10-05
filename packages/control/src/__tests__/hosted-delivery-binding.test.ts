import type { AuthContext } from '@fabrika/auth'
import { PROXY_TOKEN_HEADER } from '@fabrika/auth'
import type { SqlDatabase } from '@fabrika/platform'
import { describe, expect, test } from 'bun:test'
import { triggerDeployUseCase } from '../api/runs'
import { type ControlRepositories, createControlRepositories } from '../db'
import { deliveryRegistrationIdentity } from '../delivery-registration'
import { authorizeAutomaticDelivery } from '../delivery-trigger-authorization'
import type { Env } from '../env'
import {
	enrollConfiguredHostedDeliveryBindings,
	enrollTrustedHostedDeliveryBinding,
	type HostedDeliveryBinding,
	parseHostedDeliveryBindingsConfig,
} from '../hosted-delivery-binding'
import { createFetchHandler } from '../node/server'
import { executeDeploy, type RunDeps } from '../run-lifecycle'
import { unavailableSourceConnection } from '../source-connection-port'
import { createHarness } from './helpers/harness'
import { allowAllAuth, authWithPermissions } from './helpers/iam'
import { createPostgres, hasPostgres, skipReason } from './helpers/postgres'
import { testIamEnv, testResourceToken, testToken } from './helpers/tokens'

async function seed(db: SqlDatabase) {
	const repositories = createControlRepositories(db)
	await repositories.registry.createApp({ id: 'app', repoUrl: 'github.com/acme/app', githubInstallationId: 123 })
	for (const env of ['stage', 'local']) {
		await repositories.registry.upsertAppEnv({
			appId: 'app',
			env,
			namespaceId: null,
			provider: 'cloudflare',
			providerTargetJson: '{"provider":"cloudflare","version":1,"payload":{}}',
			providerArtifactJson: '{"provider":"cloudflare","version":1,"payload":{}}',
		})
	}
	const binding: HostedDeliveryBinding = {
		bindingId: 'hosted-app-stage',
		registration: await deliveryRegistrationIdentity(repositories, 'app', 'stage'),
		source: { provider: 'cloudflare', installationId: 123, owner: 'acme', repository: 'app', ref: 'refs/heads/proposal', baseRef: 'refs/heads/main' },
	}
	return { repositories, binding }
}

function nativeCredential(): AuthContext {
	return {
		...authWithPermissions([{ action: 'deploy.trigger', scope: { type: 'app', value: 'app' } }]),
		principal: { id: 'daemon', label: 'daemon', type: 'service' },
		authentication: { kind: 'credential', credentialId: 'issued-device-key' },
	}
}

function context(repositories: ControlRepositories, auth = nativeCredential()) {
	return { repositories, auth, queue: { send: async () => {} }, logs: { get: async () => null }, cancel: async () => {} }
}

async function persistenceWitness(db: SqlDatabase) {
	const { repositories, binding } = await seed(db)
	expect(await repositories.delivery.hasHostedBinding('app', 'stage')).toBe(false)
	await enrollConfiguredHostedDeliveryBindings({ REPOSITORIES: repositories, FABRIKA_CONTROL_HOSTED_BINDINGS: JSON.stringify([binding]) })
	await enrollTrustedHostedDeliveryBinding(repositories, binding)
	expect(await repositories.delivery.getHostedBinding('app', 'stage')).toEqual(binding)
	expect(await repositories.delivery.hasHostedBinding('app', 'local')).toBe(false)
	const reopened = createControlRepositories(db)
	for (const raw of [undefined, '[]']) {
		await enrollConfiguredHostedDeliveryBindings({ REPOSITORIES: reopened, FABRIKA_CONTROL_HOSTED_BINDINGS: raw })
		expect(await reopened.delivery.hasHostedBinding('app', 'stage')).toBe(true)
	}
	await expect(enrollTrustedHostedDeliveryBinding(reopened, { ...binding, bindingId: 'replacement' })).rejects.toThrow('enrollment conflict')
	await expect(enrollTrustedHostedDeliveryBinding(reopened, { ...binding, source: { ...binding.source, ref: 'refs/heads/changed' } }))
		.rejects.toThrow('enrollment conflict')
	await expect(enrollTrustedHostedDeliveryBinding(reopened, { ...binding, registration: { ...binding.registration, sha256: 'a'.repeat(64) } }))
		.rejects.toThrow('existing source registration')
	await repositories.registry.updateApp('app', { buildCmd: 'changed-config' })
	await expect(enrollTrustedHostedDeliveryBinding(reopened, binding)).rejects.toThrow('existing source registration')
	expect(await reopened.delivery.getHostedBinding('app', 'stage')).toEqual(binding)
	await expect(triggerDeployUseCase(context(reopened), { appId: 'app', env: 'stage' })).rejects.toMatchObject({ httpStatus: 403 })
	const local = await triggerDeployUseCase(context(reopened), { appId: 'app', env: 'local', ref: 'a'.repeat(40) })
	expect(local.status).toBe('pending')
	for (const trigger of ['webhook', 'poll']) {
		if (trigger !== 'webhook' && trigger !== 'poll') throw new Error('unexpected trigger')
		expect(await authorizeAutomaticDelivery({ repositories: reopened, appId: 'app', env: 'stage', trigger, ref: 'main', commitSha: 'a'.repeat(40) }))
			.toEqual({ kind: 'blocked' })
		expect(await authorizeAutomaticDelivery({ repositories: reopened, appId: 'app', env: 'local', trigger, ref: 'main', commitSha: 'a'.repeat(40) }))
			.toEqual({ kind: 'classic' })
	}
}

async function finalAdmissionWitness(db: SqlDatabase) {
	const { repositories, binding } = await seed(db)
	await enrollTrustedHostedDeliveryBinding(repositories, binding)
	for (const env of ['stage', 'local']) {
		const run = await repositories.runs.createRun({
			id: `queued-${env}`,
			appId: 'app',
			env,
			ref: 'a'.repeat(40),
			trigger: 'manual',
			commitSha: 'a'.repeat(40),
		})
		await repositories.runs.markRunStarted(run.id, 'log')
		const started = await repositories.runs.getRun(run.id)
		if (started === null) throw new Error('missing started run')
		const fence = await repositories.delivery.workflow.captureRegistryFence('app', env)
		expect(await repositories.delivery.workflow.admitRun(started, fence, null)).toBe(env === 'local')
	}
	const local = await repositories.runs.getRun('queued-local')
	if (local === null) throw new Error('missing local run')
	const fence = await repositories.delivery.workflow.captureRegistryFence('app', 'local')
	await enrollTrustedHostedDeliveryBinding(repositories, {
		...binding,
		bindingId: 'hosted-app-local',
		registration: await deliveryRegistrationIdentity(repositories, 'app', 'local'),
	})
	expect(await repositories.delivery.workflow.admitRun(local, fence, null)).toBe(false)
}

async function enrollmentFenceWitness(db: SqlDatabase) {
	const { repositories, binding } = await seed(db)
	const enroll = repositories.delivery.enrollHostedBinding.bind(repositories.delivery)
	repositories.delivery.enrollHostedBinding = async (value, fence) => {
		await repositories.registry.updateApp('app', { buildCmd: 'changed-at-enrollment' })
		return enroll(value, fence)
	}
	await expect(enrollTrustedHostedDeliveryBinding(repositories, binding)).rejects.toThrow('registration changed')
	expect(await repositories.delivery.hasHostedBinding('app', 'stage')).toBe(false)
}

for (const backend of ['SQLite', 'PostgreSQL']) {
	describe.skipIf(backend === 'PostgreSQL' && !hasPostgres)(
		`hosted binding ${backend}${backend === 'PostgreSQL' && !hasPostgres ? ` (${skipReason})` : ''}`,
		() => {
			for (
				const [name, witness] of [
					['immutable enrollment survives missing and changed configuration with exact environment classification', persistenceWitness],
					['final SQL admission uses the exact environment and fences late enrollment', finalAdmissionWitness],
					['enrollment refuses a registration changed at its SQL boundary', enrollmentFenceWitness],
				] satisfies readonly (readonly [string, (db: SqlDatabase) => Promise<void>])[]
			) {
				test(name, async () => {
					if (backend === 'PostgreSQL') {
						const fixture = await createPostgres('hosted_binding')
						try {
							await witness(fixture.db)
						} finally {
							await fixture.close()
						}
					} else {
						const fixture = createHarness()
						try {
							await witness(fixture.d1)
						} finally {
							fixture.sqlite.close()
						}
					}
				})
			}
		},
	)
}

test('operator configuration rejects unknown controls, malformed identities and duplicate coordinates', () => {
	const binding = {
		bindingId: 'opaque',
		registration: { appId: 'app', env: 'stage', provider: 'cloudflare', sha256: 'a'.repeat(64) },
		source: { provider: 'cloudflare', installationId: 123, owner: 'acme', repository: 'app', ref: 'refs/heads/proposal', baseRef: 'refs/heads/main' },
	}
	for (
		const input of [
			[{ ...binding, hosted: false }],
			[{ ...binding, registration: { ...binding.registration, sha256: 'wrong' } }],
			[binding, binding],
			[binding, { ...binding, bindingId: 'other' }],
			[{ ...binding, source: { ...binding.source, provider: 'zerops' } }],
		]
	) expect(() => parseHostedDeliveryBindingsConfig(JSON.stringify(input))).toThrow()
	expect(() => parseHostedDeliveryBindingsConfig(' '.repeat(65537))).toThrow('byte limit')
})

test('signed native machine credentials can deploy but raw authorization and asserted provenance cannot', async () => {
	const harness = createHarness()
	try {
		const { repositories } = await seed(harness.d1)
		const origin = 'https://control.test'
		const env: Env = {
			DB: harness.d1,
			REPOSITORIES: repositories,
			ENVIRONMENT: 'stage',
			FABRIKA_CONTROL_DOMAIN: origin,
			FABRIKA_CONTROL_RESOURCE: `${origin}/api/automation/rpc`,
			...testIamEnv,
			ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
			DEPLOY_QUEUE: { send: async () => {} },
			RUN_LOGS: { get: async () => null, put: async () => {}, delete: async () => {} },
			WAIT_UNTIL: () => {},
			REPO_EVENTS: { verifyWebhook: async () => null, resolveInstallationId: async () => null },
		}
		const fetch = createFetchHandler(
			env,
			{ id: 'cloudflare', normalizeRegistration: input => input, deploy: async () => ({ state: 'succeeded' }) },
			unavailableSourceConnection('cloudflare'),
		)
		const call = (headers: HeadersInit, path = '/api/rpc') =>
			fetch(
				new Request(`${origin}${path}`, {
					method: 'POST',
					headers,
					body: JSON.stringify({ method: 'deploy', input: { appId: 'app', env: 'local', ref: 'a'.repeat(40) } }),
				}),
			)
		const credential = await testToken({ label: 'daemon', type: 'service', actions: ['deploy.trigger'] })
		expect((await call({ [PROXY_TOKEN_HEADER]: credential })).status).toBe(200)
		expect((await call({ authorization: `Bearer ${credential}`, 'X-Fabrika-Authentication': 'credential' })).status).toBe(401)
		const legacy = await testToken({ label: 'legacy', type: 'service', actions: ['deploy.trigger'], authentication: { kind: 'legacy' } })
		expect((await call({ [PROXY_TOKEN_HEADER]: legacy, origin, 'X-Fabrika-Authentication': 'credential' })).status).toBe(403)
		const oauth = await testResourceToken({ resource: `${origin}/api/automation/rpc`, actions: ['deploy.trigger'] })
		expect((await call({ [PROXY_TOKEN_HEADER]: oauth }, '/api/automation/rpc')).status).toBe(404)
		expect(await repositories.runs.listRuns({ limit: 10 })).toHaveLength(1)
	} finally {
		harness.sqlite.close()
	}
})

test('enrollment immediately before final SQL admission blocks a previously classic native run', async () => {
	const harness = createHarness()
	try {
		const { repositories, binding } = await seed(harness.d1)
		const run = await triggerDeployUseCase(context(repositories), {
			appId: 'app',
			env: 'stage',
			ref: 'a'.repeat(40),
			expectedCommitSha: 'a'.repeat(40),
		})
		let effects = 0
		const deps: RunDeps = {
			repositories,
			secrets: { resolveSecret: async () => '' },
			logs: { put: async () => {} },
			lock: { acquire: async () => true, renew: async () => true, release: async () => {} },
			provider: {
				id: 'cloudflare',
				normalizeRegistration: input => input,
				deploy: async () => {
					effects++
					return { state: 'succeeded' }
				},
			},
		}
		const admit = repositories.delivery.workflow.admitRun.bind(repositories.delivery.workflow)
		repositories.delivery.workflow.admitRun = async (...args) => {
			await enrollTrustedHostedDeliveryBinding(repositories, binding)
			return admit(...args)
		}
		expect((await executeDeploy(deps, { runId: run.id })).status).toBe('failed')
		expect(effects).toBe(0)
	} finally {
		harness.sqlite.close()
	}
})
