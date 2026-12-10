import { PROXY_TOKEN_HEADER } from '@fabrika/auth'
import { CONTROL_ACTIONS, GITHUB_SOURCE_CONNECTION_MAX_PAGE_SIZE } from '@fabrika/control-contract'
import { createCloudflareControlProvider } from '@fabrika/provider-cloudflare/runner'
import type { ControlProvider } from '@fabrika/provider-contract'
import { createZeropsArtifactSourceDescriptor } from '@fabrika/provider-zerops'
import { describe, expect, test } from 'bun:test'
import { controlApp } from '../app'
import type { Env } from '../env'
import { githubWebhookSecretLabel } from '../github/connections/secrets'
import { Vault } from '../vault'
import { zeropsControlProvider, zeropsGitHubSources } from '../zerops/provider'
import { createHarness, type Harness, pushWebhookRequest } from './helpers/harness'
import { fakeControlProvider, TEST_PROVIDER_ID } from './helpers/provider'
import { proxiedRequest } from './helpers/proxy'
import { unusedSourceConnection } from './helpers/source-connection'
import { adminToken, operatorToken, testIamEnv, testToken, viewerToken } from './helpers/tokens'

function application(overrides: Partial<Env> = {}, harness: Harness = createHarness(), provider: ControlProvider = fakeControlProvider) {
	const env = controlEnv(overrides, harness)
	return (request: Request) =>
		controlApp.fetch(proxiedRequest(request), { env, provider, sourceConnection: unusedSourceConnection('harbor') }, {
			waitUntil() {},
		})
}

function controlEnv(overrides: Partial<Env>, harness: Harness): Env {
	return {
		DB: harness.d1,
		REPOSITORIES: harness.repositories,
		ASSETS: { fetch: () => Promise.resolve(new Response('dashboard')) },
		RUN_LOGS: {
			put: () => Promise.resolve(),
			get: () => Promise.resolve(null),
			delete: () => Promise.resolve(),
		},
		DEPLOY_QUEUE: { send: () => Promise.resolve() },
		WAIT_UNTIL: () => {},
		ENVIRONMENT: 'local',
		FABRIKA_CONTROL_DOMAIN: 'https://control.test',
		...testIamEnv,
		...overrides,
	}
}

describe('controlApp', () => {
	test('keeps liveness public and serves the SPA fallback', async () => {
		const fetch = application()

		expect((await fetch(new Request('https://control.test/healthz'))).status).toBe(200)
		expect((await fetch(new Request('https://control.test/healthz', { method: 'HEAD' }))).status).toBe(200)
		expect((await fetch(new Request('https://control.test/api/health', { method: 'POST' }))).status).toBe(200)
		expect(await (await fetch(new Request('https://control.test/apps/example'))).text()).toBe('dashboard')
	})

	test('authorizes RPC from the proxy-injected token, and refuses a request that carries none', async () => {
		const fetch = application()
		const viewer = await fetch(rpcRequest('apps.list', null, viewerToken))
		const admin = await fetch(rpcRequest('apps.list', null, adminToken))
		const anonymous = await fetch(new Request('https://control.test/api/rpc', { method: 'POST' }))

		expect(viewer.status).toBe(403)
		expect(admin.status).toBe(200)
		expect(anonymous.status).toBe(401)
	})

	test('reports the installation provider to any authenticated caller', async () => {
		const fetch = application()
		const viewer = await fetch(rpcRequest('installation', null, viewerToken))
		expect(viewer.status).toBe(200)
		const viewerBody: unknown = await viewer.json()
		expect(viewerBody).toEqual({ result: { provider: TEST_PROVIDER_ID, secretValuesKeptBy: 'vault' } })

		const anonymous = await fetch(
			new Request('https://control.test/api/rpc', {
				method: 'POST',
				headers: { 'content-type': 'application/json', origin: 'https://control.test' },
				body: JSON.stringify({ method: 'installation', input: null }),
			}),
		)
		expect(anonymous.status).toBe(401)
	})

	test('reports that Zerops keeps the secret values, so none is for all environments, and that Cloudflare does not', async () => {
		const harness = createHarness()
		const zerops = zeropsControlProvider({
			FABRIKA_ZEROPS_CLIENT_ID: 'client-1',
			FABRIKA_ZEROPS_PROXY_SOURCE_JSON: JSON.stringify({
				repository: { owner: 'example', name: 'platform' },
				commitSha: 'a'.repeat(40),
				descriptor: { ...await createZeropsArtifactSourceDescriptor('zerops:\n  - setup: proxy\n') },
			}),
			FABRIKA_ZEROPS_PROXY_IAM_URL: 'https://iam.example.test',
			FABRIKA_ZEROPS_PROXY_IAM_KEY: 'px_proxy_placeholder',
			FABRIKA_ZEROPS_ACCESS_TOKEN: 'zt-placeholder',
		}, zeropsGitHubSources(controlEnv({}, harness)).port)
		const cloudflare = createCloudflareControlProvider({
			accountId: 'account',
			apiToken: 'token',
			runnerKey: 'runner-key',
			resolveSource: () => Promise.reject(new Error('not deployed here')),
			prepareClone: () => Promise.reject(new Error('not deployed here')),
			startRun: () => Promise.reject(new Error('not deployed here')),
			cancelRun: () => Promise.resolve(),
			recoverRun: () => Promise.reject(new Error('not deployed here')),
		})

		const installation = async (provider: ControlProvider): Promise<unknown> =>
			(await application({}, harness, provider)(rpcRequest('installation', null, viewerToken))).json()
		expect(await installation(zerops)).toEqual({ result: { provider: 'zerops', secretValuesKeptBy: 'provider' } })
		expect(await installation(cloudflare)).toEqual({ result: { provider: 'cloudflare', secretValuesKeptBy: 'vault' } })
	})

	test('serves typed control RPC with authorization and structural errors', async () => {
		const fetch = application()
		const viewer = await fetch(rpcRequest('apps.list', null, viewerToken))
		expect(viewer.status).toBe(403)
		const viewerBody: unknown = await viewer.json()
		expect(viewerBody).toEqual({ error: { type: 'forbidden', message: 'Forbidden: app.manage' } })

		const created = await fetch(rpcRequest('apps.create', { id: 'rpc-app', repoUrl: 'https://github.com/acme/rpc-app' }))
		expect(created.status).toBe(200)
		expect(await created.json()).toMatchObject({ result: { id: 'rpc-app', repoUrl: 'github.com/acme/rpc-app' } })

		const listed = await fetch(rpcRequest('apps.list', null))
		expect(await listed.json()).toMatchObject({ result: { items: [{ id: 'rpc-app' }] } })

		const missing = await fetch(rpcRequest('apps.get', { appId: 'missing' }))
		expect(missing.status).toBe(404)
		const missingBody: unknown = await missing.json()
		expect(missingBody).toEqual({ error: { type: 'not_found', message: 'app not found' } })

		const unknown = await fetch(rpcRequest('apps.nope', null))
		expect(unknown.status).toBe(404)
		const unknownBody: unknown = await unknown.json()
		expect(unknownBody).toEqual({ error: { type: 'method_not_found', message: 'Unknown method: apps.nope' } })
	})

	test('serves registry, secret, provider, and run operations through RPC', async () => {
		const fetch = application({ FABRIKA_CONTROL_VAULT_KEY: testVaultKey() })
		const invalid = await fetch(rpcRequest('apps.create', { repoUrl: 'github.com/acme/missing-id' }))
		expect(invalid.status).toBe(400)

		await fetch(rpcRequest('apps.create', { id: 'flow', repoUrl: 'github.com/acme/flow' }))
		const target = { provider: 'harbor', version: 1, payload: { kind: 'target' } }
		const artifact = { provider: 'harbor', version: 1, payload: { kind: 'artifact' } }
		expect(
			(await fetch(rpcRequest('apps.environments.put', {
				appId: 'flow',
				env: 'prod',
				environment: { target, artifact },
			}))).status,
		).toBe(200)
		expect(
			(await fetch(rpcRequest('apps.variables.put', {
				appId: 'flow',
				variable: { name: 'PUBLIC_MODE', value: 'safe' },
			}))).status,
		).toBe(200)

		const secretValue = 'must-never-be-returned'
		const setSecret = await fetch(rpcRequest('vault.set', { appId: 'flow', name: 'TOKEN', value: secretValue }))
		expect(setSecret.status).toBe(200)
		expect(await setSecret.text()).not.toContain(secretValue)
		const listedSecrets = await fetch(rpcRequest('apps.secrets.list', { appId: 'flow' }))
		expect(await listedSecrets.text()).not.toContain(secretValue)

		const variables = await fetch(rpcRequest('apps.variables.list', { appId: 'flow' }))
		expect(await variables.text()).toContain('PUBLIC_MODE')

		const deployed = await fetch(rpcRequest('deploy', { appId: 'flow', env: 'prod' }))
		const runId = resultString(await deployed.json(), 'id')
		expect((await fetch(rpcRequest('runs.get', { runId }))).status).toBe(200)
		const tail = await fetch(rpcRequest('runs.tail', { runId, after: 0 }))
		expect(tail.status).toBe(200)
		expect(await tail.text()).toContain('"cursor":0')
		expect((await fetch(rpcRequest('runs.cancel', { runId }))).status).toBe(200)

		const unsupportedNamespace = await fetch(rpcRequest('namespaces.create', {
			id: 'unsupported',
			env: 'prod',
			target,
		}))
		expect(unsupportedNamespace.status).toBe(409)
	})

	test('elevates only listed authenticated users through the bootstrap-admin middleware', async () => {
		const fetch = application({ FABRIKA_CONTROL_BOOTSTRAP_ADMINS: '["viewer@fabrika.test"]' })
		const listed = await fetch(rpcRequest('apps.list', null, viewerToken))
		const notListed = await fetch(rpcRequest('apps.list', null, operatorToken))

		expect(listed.status).toBe(200)
		expect(notListed.status).toBe(403)
	})

	test('the IAM provisioning key is not a control-plane credential', async () => {
		// The hatch is DELETED, not disabled. It could never work behind the proxy: `/api/*` is gated
		// `service`, the proxy resolves a `px_` bearer by asking IAM to mint from it, and the provisioning
		// key has no `credentials` row — so the proxy answered `invalid_key` before control saw anything.
		// Machine access is an IAM-issued service key, which is a real credential the proxy can exchange.
		const key = 'px_provision_secret_key_value'
		const fetch = application({})
		const bearer = await fetch(
			new Request('https://control.test/api/rpc', { method: 'POST', headers: { Authorization: `Bearer ${key}` } }),
		)
		const absent = await fetch(new Request('https://control.test/api/rpc', { method: 'POST' }))

		expect(bearer.status).toBe(401)
		expect(absent.status).toBe(401)
	})

	test('removed administrative routes never reach assets or the Operations gateway', async () => {
		let forwarded = 0
		const fetch = application({
			OPERATIONS: {
				fetch: () => {
					forwarded++
					return Promise.resolve(new Response('unexpected'))
				},
			},
		})
		for (
			const path of [
				'/api',
				'/api/apps',
				'/api/apps/app/envs/prod',
				'/api/apps/app/secrets/KEY/value',
				'/api/apps/app/vars',
				'/api/register-app',
				'/api/deploy',
				'/api/runs',
				'/api/runs/run/tail',
				'/api/namespaces',
				'/api/namespaces/ns/reconcile',
				'/operations/api',
				'/operations/api/issues',
			]
		) {
			for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
				const response = await fetch(
					new Request(`https://control.test${path}`, {
						method,
						headers: { [PROXY_TOKEN_HEADER]: adminToken, origin: 'https://control.test' },
					}),
				)
				expect(`${method} ${path}: ${response.status}`).toBe(`${method} ${path}: 404`)
				expect(response.headers.get('content-type')).toContain('application/json')
				expect(await response.text()).not.toContain('dashboard')
			}
		}
		expect(forwarded).toBe(0)
	})

	test('keeps manifest and callback paths human-only and returns a browser-safe unavailable status', async () => {
		const fetch = application({ FABRIKA_CONTROL_DOMAIN: 'https://control.test' })
		const service = await testToken({ label: 'automation', type: 'service', actions: [CONTROL_ACTIONS.SOURCE_CONNECTION_MANAGE] })
		const list = await fetch(rpcRequest('sourceConnection.list', {}, adminToken))
		expect(list.status).toBe(200)
		const listBody: unknown = await list.json()
		expect(listBody).toEqual({
			result: {
				items: [],
				nextCursor: null,
				workflow: { provider: 'harbor', kind: 'github-app', state: 'unavailable' },
			},
		})
		expect((await fetch(rpcRequest('sourceConnection.list', { limit: GITHUB_SOURCE_CONNECTION_MAX_PAGE_SIZE + 1 }, adminToken))).status).toBe(400)
		expect((await fetch(rpcRequest('sourceConnection.list', { credential: 'must-not-be-accepted' }, adminToken))).status).toBe(400)

		const anonymous = await fetch(new Request('https://control.test/api/source/github/callback?code=a&state=b'))
		expect(anonymous.status).toBe(401)
		expect(anonymous.headers.get('cache-control')).toBe('no-store')
		expect(anonymous.headers.get('referrer-policy')).toBe('no-referrer')
		expect(anonymous.headers.get('x-content-type-options')).toBe('nosniff')
		expect(await anonymous.text()).not.toContain('code=a')
		const replay = await fetch(apiRequest('https://control.test/api/source/github/callback?code=secret-code&state=secret-state', adminToken))
		expect(replay.status).toBe(409)
		expect(replay.headers.get('cache-control')).toBe('no-store')
		expect(replay.headers.get('referrer-policy')).toBe('no-referrer')
		expect(replay.headers.get('x-content-type-options')).toBe('nosniff')
		const replayBody = await replay.text()
		expect(replayBody).not.toContain('secret-code')
		expect(replayBody).not.toContain('secret-state')
		const machine = await fetch(apiRequest('https://control.test/api/source/github/manifest/connection', service))
		expect(machine.status).toBe(403)
		expect(machine.headers.get('cache-control')).toBe('no-store')
		const anonymousSetup = await fetch(new Request('https://control.test/api/source/github/setup/connection?installation_id=1&setup_action=install'))
		expect(anonymousSetup.status).toBe(401)
		expect(anonymousSetup.headers.get('referrer-policy')).toBe('no-referrer')
		const machineSetup = await fetch(
			apiRequest('https://control.test/api/source/github/setup/connection?installation_id=1&setup_action=install', service),
		)
		expect(machineSetup.status).toBe(403)
		expect(machineSetup.headers.get('cache-control')).toBe('no-store')
	})

	test('mounts scoped webhooks with their exact vault secret and no unscoped route', async () => {
		const harness = createHarness()
		const vaultKey = testVaultKey()
		const vault = await Vault.create(harness.d1, vaultKey)
		const secretRefA = await vault.putSecret('platform', githubWebhookSecretLabel('connection-a'), 'secret-a')
		const secretRefB = await vault.putSecret('platform', githubWebhookSecretLabel('connection-b'), 'secret-b')
		insertConnection(harness, {
			connectionId: 'connection-a',
			owner: 'acme',
			installationId: 42,
			webhookSecretRef: secretRefA,
		})
		insertConnection(harness, {
			connectionId: 'connection-b',
			owner: 'beta',
			installationId: 43,
			webhookSecretRef: secretRefB,
		})
		for (
			const app of [
				{ id: 'scoped-app-a', repoUrl: 'github.com/acme/app', connectionId: 'connection-a', installationId: 42 },
				{ id: 'scoped-app-b', repoUrl: 'github.com/beta/app', connectionId: 'connection-b', installationId: 43 },
			]
		) {
			await harness.repositories.registry.createApp({
				id: app.id,
				repoUrl: app.repoUrl,
				githubConnectionId: app.connectionId,
				githubInstallationId: app.installationId,
			})
			await seedZeropsTrigger(harness, app.id)
		}
		const fetch = application({ FABRIKA_CONTROL_VAULT_KEY: vaultKey }, harness)
		const exactA = await webhookRequest('/webhooks/github/connection-a', 'secret-a', 'github.com/acme/app', 42)
		const exactB = await webhookRequest('/webhooks/github/connection-b', 'secret-b', 'github.com/beta/app', 43)
		const crossConnection = await webhookRequest('/webhooks/github/connection-b', 'secret-a', 'github.com/acme/app', 42)
		const swappedInstallation = await webhookRequest('/webhooks/github/connection-a', 'secret-a', 'github.com/acme/app', 43)
		// A real connection's secret on the wrong route: no route but its own may resolve it.
		const unknownConnection = await webhookRequest('/webhooks/github/unknown', 'secret-a', 'github.com/acme/app', 42)
		const unscoped = await webhookRequest('/webhooks/github', 'secret-a', 'github.com/acme/app', 42)

		expect((await fetch(exactA)).status).toBe(200)
		expect((await fetch(exactB)).status).toBe(200)
		expect((await fetch(crossConnection)).status).toBe(401)
		expect((await fetch(swappedInstallation)).status).toBe(204)
		expect((await fetch(unknownConnection)).status).toBe(401)
		const unscopedResponse = await fetch(unscoped)
		expect(unscopedResponse.status).toBe(404)
		expect(await unscopedResponse.text()).not.toBe('dashboard')
		// `/webhooks/*path` needs its slash, so the bare prefix has its own 404 rather than the dashboard.
		const bare = await fetch(await webhookRequest('/webhooks', 'secret-a', 'github.com/acme/app', 42))
		expect(bare.status).toBe(404)
		expect(await bare.text()).not.toBe('dashboard')
		expect(await harness.repositories.runs.listRuns({ limit: 10 })).toHaveLength(2)
	})
})

function insertConnection(harness: Harness, input: {
	connectionId: string
	owner: string
	installationId: number
	webhookSecretRef: string
}): void {
	harness.sqlite.query(`INSERT INTO github_source_connections_keyed (
		connection_id, app_id, app_slug, app_html_url, app_owner, app_name, app_public,
		app_credential_ref, webhook_url, webhook_secret_ref, installation_id,
		installation_account_login, installation_selection, verified_repositories_json,
		requested_repositories_json, connected_by, connected_at, verified_at, version
	) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 'all', '[]', '[]', 'test', 1, 1, 1)`)
		.run(
			input.connectionId,
			`${input.connectionId}-app-id`,
			`${input.connectionId}-app`,
			`https://github.com/apps/${input.connectionId}-app`,
			input.owner,
			`${input.connectionId}-app`,
			`vault:${input.connectionId}-credential`,
			`https://control.test/webhooks/github/${input.connectionId}`,
			input.webhookSecretRef,
			input.installationId,
			input.owner,
		)
}

async function seedZeropsTrigger(harness: Harness, appId: string): Promise<void> {
	await harness.repositories.registry.upsertAppEnv({
		appId,
		env: 'prod',
		namespaceId: null,
		provider: 'zerops',
		providerTargetJson: '{}',
		providerArtifactJson: '{}',
		triggerRef: 'refs/heads/deploy/prod',
	})
}

async function webhookRequest(path: string, secret: string, cloneUrl: string, installationId: number): Promise<Request> {
	const signed = await pushWebhookRequest({ ref: 'refs/heads/deploy/prod', cloneUrl, installationId, secret })
	return new Request(`https://control.test${path}`, { method: 'POST', headers: signed.headers, body: await signed.text() })
}

/** A control REST request carrying the token the proxy would have injected. */
function apiRequest(url: string, token: string): Request {
	return new Request(url, { headers: { [PROXY_TOKEN_HEADER]: token } })
}

function rpcRequest(method: string, input: unknown, token = adminToken): Request {
	return new Request('https://control.test/api/rpc', {
		method: 'POST',
		// The console's own origin: since the origin guard, a human's RPC POST without one is refused.
		headers: { 'content-type': 'application/json', origin: 'https://control.test', [PROXY_TOKEN_HEADER]: token },
		body: JSON.stringify({ method, input }),
	})
}

function testVaultKey(): string {
	let binary = ''
	for (const byte of new Uint8Array(32).fill(7)) binary += String.fromCharCode(byte)
	return btoa(binary)
}

function resultString(body: unknown, field: string): string {
	if (typeof body !== 'object' || body === null) throw new Error('RPC body must be an object')
	const result = Reflect.get(body, 'result')
	if (typeof result !== 'object' || result === null) throw new Error('RPC result must be an object')
	const value = Reflect.get(result, field)
	if (typeof value !== 'string') throw new Error(`RPC result ${field} must be a string`)
	return value
}
