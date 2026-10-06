import { uuidv7 } from '@fabrika/auth-core'
import type { NativeRuntimeRolloutWorkflowPorts } from '@fabrika/provider-cloudflare/runtime-rollout-native/root'
import { expect, test } from 'bun:test'
import { cloudflareNativePublishedScopes, type CloudflareNativeRuntimeBindings } from '../cloudflare-native-runtime'
import { deliveryRegistrationIdentity } from '../delivery-registration'
import type { Env } from '../env'
import { enrollTrustedHostedDeliveryBinding } from '../hosted-delivery-binding'
import { cloudflareControlProvider } from '../platform-cf'
import { createHarness } from './helpers/harness'

function fixture() {
	const h = createHarness(), bindingId = uuidv7()
	const hosted = {
		bindingId,
		source: {
			provider: 'cloudflare',
			installationId: 1,
			owner: 'example',
			repository: 'demo',
			ref: 'refs/heads/fabrika/template',
			baseRef: 'refs/heads/main',
		},
		registration: { appId: 'demo', env: 'preview', provider: 'cloudflare', sha256: 'a'.repeat(64) },
	}
	const env: Env = {
		DB: h.d1,
		REPOSITORIES: h.repositories,
		ENVIRONMENT: 'local',
		FABRIKA_CONTROL_HOSTED_BINDINGS: JSON.stringify([hosted]),
		ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
		RUN_LOGS: { put: async () => {}, get: async () => null, delete: async () => {} },
		DEPLOY_QUEUE: { send: async () => {} },
		WAIT_UNTIL: () => {},
		REPO_EVENTS: { verifyWebhook: async () => null, resolveInstallationId: async () => null },
	}
	const scopes = [{
		bindingId,
		appId: 'demo',
		env: 'preview',
		iamService: 'iam',
		checkRecipeDigest: 'd'.repeat(64),
		probeRouter: { name: 'demo-private-probe', initialVersion: null },
	}]
	const secrets = [{
		bindingId,
		secrets: {
			FABRIKA_CURSOR_KEY: 'cursor-credential-'.repeat(3),
			FABRIKA_DATA_IAM_KEY: 'data-credential-'.repeat(3),
			FABRIKA_DATA_INSPECTION_KEY: 'inspection-credential-'.repeat(3),
			FABRIKA_PROBE_SOURCE_KEY: 'source-credential-'.repeat(3),
			FABRIKA_DATA_INSPECTION_ID: 'read-only-inspector',
		},
	}]
	let effects = 0
	const unavailable = () => {
		effects++
		throw new Error('configuration must not dispatch native effects')
	}
	const proxySelections: NativeRuntimeRolloutWorkflowPorts['proxySelections'] = { idFromName: unavailable, get: unavailable }
	const probeRouting: NativeRuntimeRolloutWorkflowPorts['probeRouting'] = { idFromName: unavailable, get: unavailable }
	const calls: Request[] = []
	const bindings: CloudflareNativeRuntimeBindings = {
		RUNTIME_ROLLOUT_DB: h.d1,
		EXECUTION_ARTIFACTS: { get: unavailable },
		RUNTIME_PROXY_SELECTIONS: proxySelections,
		RUNTIME_PROBE_ROUTING: probeRouting,
		RUNTIME_PUBLISHED_ARTIFACTS: {
			async fetch(request) {
				calls.push(request)
				return Response.json({ result: { kind: 'preview' } })
			},
		},
		FABRIKA_CONTROL_NATIVE_RUNTIME_BINDINGS: JSON.stringify(scopes),
		FABRIKA_CONTROL_NATIVE_RUNTIME_SECRETS: JSON.stringify(secrets),
		FABRIKA_ROLLOUT_KEY: 'canonical-rollout-key-'.repeat(3),
		FABRIKA_PROBE_KEY: 'candidate-probe-key-'.repeat(3),
		CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32),
		CLOUDFLARE_API_TOKEN: 'operator-api-token-'.repeat(3),
		FABRIKA_DELIVERY_COMPILER_KEY: 'compiler-key-'.repeat(3),
	}
	return { h, env, bindings, scopes, secrets, calls, effects: () => effects }
}

test('native published composition pins shared backend ports and authenticates Builder using the canonical rollout key', async () => {
	const f = fixture()
	try {
		const scope = cloudflareNativePublishedScopes(f.bindings, f.env)[0]
		if (!scope) throw new Error('Native published scope missing')
		expect(f.bindings.RUNTIME_ROLLOUT_DB).toBe(scope.ports.database)
		expect(f.bindings.EXECUTION_ARTIFACTS).toBe(scope.ports.artifacts)
		expect(f.bindings.RUNTIME_PROXY_SELECTIONS).toBe(scope.ports.proxySelections)
		expect(f.bindings.RUNTIME_PROBE_ROUTING).toBe(scope.ports.probeRouting)
		for (const action of ['prepare', 'load'] satisfies Array<'prepare' | 'load'>) {
			await expect(scope.artifacts[action](uuidv7(), new AbortController().signal)).rejects.toThrow()
		}
		expect(f.calls.map(request => request.headers.get('authorization'))).toEqual([
			`Bearer ${f.bindings.FABRIKA_ROLLOUT_KEY}`,
			`Bearer ${f.bindings.FABRIKA_ROLLOUT_KEY}`,
		])
		expect(f.calls.map(request => new URL(request.url).pathname)).toEqual([
			'/private/cloudflare-artifacts/prepare-published',
			'/private/cloudflare-artifacts/load-published',
		])
		expect(f.effects()).toBe(0)
	} finally {
		f.h.sqlite.close()
	}
})

test('native runtime partial configuration, foreign scopes, duplicate custody and privileged credentials fail before effects', () => {
	const f = fixture()
	try {
		expect(cloudflareNativePublishedScopes({}, f.env)).toEqual([])
		expect(() => cloudflareNativePublishedScopes({ FABRIKA_ROLLOUT_KEY: f.bindings.FABRIKA_ROLLOUT_KEY }, f.env)).toThrow()
		for (
			const encoded of [
				JSON.stringify([...f.scopes, ...f.scopes]),
				JSON.stringify(f.scopes.map(scope => ({ ...scope, appId: 'foreign' }))),
				JSON.stringify(f.scopes.map(scope => ({ ...scope, selectableArtifactUrl: 'https://example.test' }))),
			]
		) {
			expect(() => cloudflareNativePublishedScopes({ ...f.bindings, FABRIKA_CONTROL_NATIVE_RUNTIME_BINDINGS: encoded }, f.env)).toThrow()
		}
		expect(() => cloudflareNativePublishedScopes(f.bindings, { ...f.env, FABRIKA_CONTROL_HOSTED_BINDINGS: '[]' })).toThrow()
		for (
			const altered of [
				{ ...f.bindings, FABRIKA_PROBE_KEY: f.bindings.FABRIKA_ROLLOUT_KEY },
				{
					...f.bindings,
					FABRIKA_CONTROL_NATIVE_RUNTIME_SECRETS: JSON.stringify(
						f.secrets.map(entry => ({ ...entry, secrets: { ...entry.secrets, FABRIKA_ROLLOUT_KEY: f.bindings.FABRIKA_ROLLOUT_KEY } })),
					),
				},
				{
					...f.bindings,
					FABRIKA_CONTROL_NATIVE_RUNTIME_SECRETS: JSON.stringify(
						f.secrets.map(entry => ({ ...entry, secrets: { ...entry.secrets, FABRIKA_DATA_INSPECTION_KEY: f.bindings.FABRIKA_DELIVERY_COMPILER_KEY } })),
					),
				},
			]
		) expect(() => cloudflareNativePublishedScopes(altered, f.env)).toThrow()
		expect(f.effects()).toBe(0)
		expect(f.calls).toEqual([])
	} finally {
		f.h.sqlite.close()
	}
})

test('the actual Cloudflare provider root refuses durable hosted scopes without composition and never invokes the classic runner', async () => {
	const f = fixture()
	try {
		await f.h.repositories.registry.createApp({ id: 'demo', repoUrl: 'github.com/example/demo', defaultBranch: 'main', githubInstallationId: 1 })
		const target = { provider: 'cloudflare', version: 1, payload: {} }
		await f.h.repositories.registry.upsertAppEnv({
			appId: 'demo',
			env: 'preview',
			provider: 'cloudflare',
			namespaceId: null,
			providerTargetJson: JSON.stringify(target),
			providerArtifactJson: JSON.stringify(target),
		})
		const bindingId = f.scopes[0]?.bindingId
		if (!bindingId) throw new Error('Scope missing')
		const hosted = await enrollTrustedHostedDeliveryBinding(f.h.repositories, {
			bindingId,
			registration: await deliveryRegistrationIdentity(f.h.repositories, 'demo', 'preview'),
			source: {
				provider: 'cloudflare',
				installationId: 1,
				owner: 'example',
				repository: 'demo',
				ref: 'refs/heads/fabrika/template',
				baseRef: 'refs/heads/main',
			},
		})
		f.env.FABRIKA_CONTROL_HOSTED_BINDINGS = JSON.stringify([hosted])
		let runnerEffects = 0
		const root = cloudflareControlProvider({
			RUNNER_SVC: {
				sourceProtocol: async () => {
					throw new Error('classic runner unavailable')
				},
				recoverRun: async () => {
					throw new Error('classic runner unavailable')
				},
				startRun: async () => {
					runnerEffects++
					throw new Error('classic runner unavailable')
				},
				cancelRun: async () => {
					runnerEffects++
					throw new Error('classic runner unavailable')
				},
			},
		}, f.env)
		if (!root.resolveSource) throw new Error('Native root source resolver missing')
		await expect(
			root.resolveSource({
				runId: uuidv7(),
				app: { id: 'demo', source: { repoUrl: 'github.com/example/demo', ref: 'refs/heads/main' } },
				environment: { appId: 'demo', env: 'preview', target, artifact: target },
				signal: new AbortController().signal,
			}),
		)
			.rejects.toMatchObject({ httpStatus: 503, message: 'native published runtime composition unavailable' })
		expect(runnerEffects).toBe(0)
		expect(f.effects()).toBe(0)
	} finally {
		f.h.sqlite.close()
	}
})
