import type { ControlProvider, ProviderDeployInput } from '@fabrika/provider-contract'
import { expect, test } from 'bun:test'
import type { RunsUseCaseContext } from '../api/runs'
import { triggerDeployUseCase } from '../api/runs'
import { deliveryRegistrationIdentity } from '../delivery-registration'
import { executeDeploy, type RunDeps } from '../run-lifecycle'
import { createHarness } from './helpers/harness'
import { allowAllAuth } from './helpers/iam'
import { rpcRequest, rpcResult } from './helpers/rpc'

async function setup() {
	const harness = createHarness()
	await harness.repositories.registry.createApp({ id: 'app', repoUrl: 'github.com/acme/app', defaultBranch: 'main' })
	await harness.repositories.registry.upsertAppEnv({
		appId: 'app',
		env: 'stage',
		namespaceId: null,
		provider: 'cloudflare',
		providerTargetJson: '{"provider":"cloudflare","version":1,"payload":{}}',
		providerArtifactJson: '{"provider":"cloudflare","version":1,"payload":{}}',
	})
	const deployments: ProviderDeployInput[] = []
	const provider: ControlProvider = {
		id: 'cloudflare',
		normalizeRegistration: (input) => input,
		deploy: (input) => {
			deployments.push(input)
			return Promise.resolve({ state: 'succeeded' })
		},
	}
	const c: RunsUseCaseContext = {
		repositories: harness.repositories,
		auth: allowAllAuth(),
		logs: { get: () => Promise.resolve(null) },
		queue: { send: () => Promise.resolve() },
		cancel: () => Promise.resolve(),
	}
	const deps: RunDeps = {
		repositories: harness.repositories,
		provider,
		secrets: { resolveSecret: () => Promise.reject(new Error('no fixture secrets')) },
		lock: { acquire: () => Promise.resolve(true), renew: () => Promise.resolve(true), release: () => Promise.resolve() },
		logs: { put: () => Promise.resolve() },
	}
	return { harness, c, deps, deployments }
}

test('native manual RPC retains expectedCommitSha and deploys that immutable commit without requiring automation approval', async () => {
	const { harness, c, deps, deployments } = await setup()
	try {
		const expectedCommitSha = 'a'.repeat(40)
		const response = await rpcResult(rpcRequest('deploy', { appId: 'app', env: 'stage', expectedCommitSha }), {
			repositories: c.repositories,
			auth: c.auth,
			queue: c.queue,
			logs: c.logs,
			repoSource: { verifyWebhook: () => Promise.resolve(null), resolveInstallationId: () => Promise.resolve(null) },
			provider: deps.provider,
			cancelRun: () => Promise.resolve(),
		})
		expect(response.status).toBe(200)
		const runs = await c.repositories.runs.listRuns({ limit: 10 })
		const run = runs.at(0)
		if (run === undefined) throw new Error('expected native manual run')
		expect(run.commit_sha).toBe(expectedCommitSha)
		expect((await c.repositories.runs.getDeliveryEvidence(run.id))?.registrationSha256).toBe(
			(await deliveryRegistrationIdentity(c.repositories, 'app', 'stage')).sha256,
		)
		expect((await executeDeploy(deps, { runId: run.id })).status).toBe('succeeded')
		expect(deployments.at(0)?.app.source.ref).toBe(expectedCommitSha)
		expect((await executeDeploy(deps, { runId: run.id })).status).toBe('skipped')
		expect(deployments).toHaveLength(1)
	} finally {
		harness.sqlite.close()
	}
})

test('a supplied decisionId is authorized rather than stripped by the real RPC parser', async () => {
	const { harness, c, deps } = await setup()
	try {
		const response = await rpcResult(rpcRequest('deploy', { appId: 'app', env: 'stage', expectedCommitSha: 'a'.repeat(40), decisionId: 'unknown' }), {
			repositories: c.repositories,
			auth: c.auth,
			queue: c.queue,
			logs: c.logs,
			repoSource: { verifyWebhook: () => Promise.resolve(null), resolveInstallationId: () => Promise.resolve(null) },
			provider: deps.provider,
			cancelRun: () => Promise.resolve(),
		})
		expect(response.status).toBe(403)
		expect(await c.repositories.runs.listRuns({ limit: 10 })).toEqual([])
	} finally {
		harness.sqlite.close()
	}
})

test('a changed queued registration fails before source resolution or provider effects', async () => {
	const { harness, c, deps, deployments } = await setup()
	try {
		const run = await triggerDeployUseCase(c, { appId: 'app', env: 'stage', expectedCommitSha: 'a'.repeat(40) })
		await harness.d1.prepare('UPDATE app_envs SET domain = ? WHERE app_id = ? AND env = ?').bind('moved.example', 'app', 'stage').run()
		let resolutions = 0
		deps.provider = {
			...deps.provider,
			resolveSource: () => {
				resolutions++
				return Promise.resolve({ commitSha: 'a'.repeat(40) })
			},
		}
		expect((await executeDeploy(deps, { runId: run.id })).status).toBe('failed')
		expect(resolutions).toBe(0)
		expect(deployments).toHaveLength(0)
	} finally {
		harness.sqlite.close()
	}
})

test('registration changes during source resolution are rechecked immediately before deployment', async () => {
	const { harness, c, deps, deployments } = await setup()
	try {
		const run = await triggerDeployUseCase(c, { appId: 'app', env: 'stage', expectedCommitSha: 'a'.repeat(40) })
		deps.provider = {
			...deps.provider,
			resolveSource: async () => {
				await harness.d1.prepare('UPDATE app_envs SET provider_target_json = ? WHERE app_id = ? AND env = ?')
					.bind('{"provider":"cloudflare","version":1,"payload":{"zone":"moved"}}', 'app', 'stage').run()
				return { commitSha: 'a'.repeat(40) }
			},
		}
		expect((await executeDeploy(deps, { runId: run.id })).status).toBe('failed')
		expect(deployments).toHaveLength(0)
	} finally {
		harness.sqlite.close()
	}
})

test('a lost deploy lease fails before provider effects', async () => {
	const { harness, c, deps, deployments } = await setup()
	try {
		const run = await triggerDeployUseCase(c, { appId: 'app', env: 'stage', expectedCommitSha: 'a'.repeat(40) })
		deps.lock = { ...deps.lock, renew: () => Promise.resolve(false) }
		expect((await executeDeploy(deps, { runId: run.id })).status).toBe('failed')
		expect(deployments).toHaveLength(0)
	} finally {
		harness.sqlite.close()
	}
})
