import { ConflictError } from '@fabrika/app'
import type { AuthContext, DomainEvent } from '@fabrika/auth'
import { FABRIKA_IAM_APP_ID, FABRIKA_IAM_ISSUER, FRAMEWORK_VARIABLE_NAMES, isFrameworkVariableName } from '@fabrika/auth-core'
import { CONTROL_ACTIONS, type UpdateAppRequest } from '@fabrika/control-contract'
import { OPERATIONS_MANAGED_ENVIRONMENT_KEYS } from '@fabrika/operations-contract/ingest'
import { FABRIKA_RELEASE } from '@fabrika/operations-contract/releases'
import { uuidv7 } from '@fabrika/platform'
import type { ControlProvider, JsonValue, ProviderEnvelope, ProviderEnvironmentRemoval, ProviderRegistrationInput } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { createAppUseCase, deleteAppUseCase, updateAppUseCase } from '../api/registry/apps'
import { type RegistryUseCaseContext } from '../api/registry/context'
import { deleteAppEnvUseCase, putAppEnvUseCase } from '../api/registry/environments'
import { removeUnderLeases } from '../api/registry/provider-removal'
import { registerAppUseCase } from '../api/registry/registration'
import { normalizeRegistration } from '../api/registry/registration'
import { inspectOnboardingRepositoryUseCase, listOnboardingRepositoriesUseCase } from '../api/registry/repositories'
import { AppEnvTriggerRefConflictError } from '../db'
import type { SourceConnectionPort } from '../github/connections/port'
import type { AnonymousReadability, CommitSource } from '../github/source/commit-files'
import { SourceFailure } from '../github/source/failure'
import { ConnectionWebhookVerifier } from '../github/triggers/push-event'
import { handleWebhook } from '../github/triggers/webhook'
import { type ControlJobMessage, type DeployJobMessage, logsKey, type PullRequestAccessJobMessage } from '../run-lifecycle'
import type { ControlRpcDeps } from '../services'
import { parseVaultRef, Vault } from '../vault'
import { memoryCommits } from './helpers/commits'
import { createHarness, type Harness, pushWebhookRequest } from './helpers/harness'
import { allowAllAuth, authWithActions, authWithPermissions } from './helpers/iam'
import { fixtureRuns, makeFakeLock } from './helpers/lock'
import { rpcRequest, rpcResult } from './helpers/rpc'
import { unusedSourceConnection } from './helpers/source-connection'
import { testVaultKey } from './helpers/vault'

// Registry + onboarding row creation, and run-history reads, driven through the RPC
// router against the real schema (in-memory sqlite). An allow-all test authenticator lets us focus on
// the data path here; ACL is covered separately in acl.test.ts.

function makeDeps(
	opts: { provider?: ControlProvider; catalogChanged?: () => void } = {},
): { deps: ControlRpcDeps; queue: ControlJobMessage[]; logStore: Map<string, string>; sqlite: Harness['sqlite'] } {
	const { db, d1, sqlite } = createHarness()
	const queue: ControlJobMessage[] = []
	const logStore = new Map<string, string>()
	const vault = Vault.create(d1, testVaultKey())
	const deps: ControlRpcDeps = {
		repositories: db,
		vault: () => vault,
		auth: allowAllAuth(),
		queue: {
			send(m) {
				queue.push(m)
				return Promise.resolve()
			},
		},
		// An in-memory stand-in for the `BlobStore` port's read side (the R2 bucket the runner Worker streams
		// logs into). `body` is part of the port even though the log handlers only ever read `text()`.
		logs: {
			get: (key) => {
				const v = logStore.get(key)
				return Promise.resolve(v === undefined ? null : { body: new Blob([v]).stream(), text: () => Promise.resolve(v) })
			},
		},
		provider: opts.provider ?? fakeProvider,
		// Stand in for the runner: mark the run failed (the real seam destroys the container + frees the lock).
		cancelRun: (run) => fixtureRuns(db.runs, makeFakeLock(db)).finish(run.id, 'failed').then(() => {}),
		...(opts.catalogChanged === undefined ? {} : { catalogChanged: opts.catalogChanged }),
	}
	return { deps, queue, logStore, sqlite }
}

const payloadObject = (envelope: ProviderEnvelope): { readonly [key: string]: JsonValue } => {
	const payload = envelope.payload
	if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
		throw new Error('fake provider payload must be an object')
	}
	return payload
}

const payloadString = (envelope: ProviderEnvelope, name: string): string => {
	const value = payloadObject(envelope)[name]
	if (typeof value !== 'string') {
		throw new Error(`fake provider ${name} must be a string`)
	}
	return value
}

const fakeProvider: ControlProvider = {
	id: 'harbor',
	normalizeRegistration: (input: ProviderRegistrationInput) => {
		if (input.environment.target.provider !== 'harbor' || input.environment.artifact.provider !== 'harbor') {
			throw new Error('fake provider rejects foreign envelopes')
		}
		return {
			app: input.app,
			environment: {
				...input.environment,
				target: {
					provider: 'harbor',
					version: 1,
					payload: { region: payloadString(input.environment.target, 'region').trim().toLowerCase() },
				},
				artifact: {
					provider: 'harbor',
					version: 1,
					payload: { image: payloadString(input.environment.artifact, 'image').trim() },
				},
			},
		}
	},
	deploy: () => Promise.resolve({ state: 'succeeded' }),
	source: { binding: 'connection' },
}

/** A provider that CAN read its own artifact's declarations — the shape `declaredVariables` exists for. */
const declaringProvider: ControlProvider = {
	...fakeProvider,
	// Passthrough, unlike `fakeProvider`, which rewrites the artifact payload down to its image name.
	normalizeRegistration: (input) => input,
	declaredVariables: ({ artifact }) => {
		const declared = payloadObject(artifact)['declaredVars']
		return Array.isArray(declared) ? declared.filter((name): name is string => typeof name === 'string') : undefined
	},
}

const zeropsProvider: ControlProvider = {
	id: 'zerops',
	source: { binding: 'connection' },
	normalizeRegistration: (input) => {
		if (input.environment.target.provider !== 'zerops' || input.environment.artifact.provider !== 'zerops') {
			throw new Error('fake Zerops provider rejects foreign envelopes')
		}
		return input
	},
	deploy: () => Promise.resolve({ state: 'succeeded' }),
}

function insertSourceConnection(sqlite: Harness['sqlite'], connectionId: string, owner: string, installationId: number): void {
	sqlite.query(`INSERT INTO github_source_connections_keyed (
		connection_id, app_id, app_slug, app_html_url, app_owner, app_name, app_public,
		app_credential_ref, webhook_url, webhook_secret_ref, installation_id,
		installation_account_login, installation_selection, verified_repositories_json,
		requested_repositories_json, connected_by, connected_at, verified_at, version
	) VALUES (?, '123', ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 'selected', '[]', '[]', 'user-1', 1, 1, 1)`)
		.run(
			connectionId,
			`${connectionId}-app`,
			`https://github.com/apps/${connectionId}-app`,
			owner,
			`${connectionId}-app`,
			`vault:${connectionId}-credential`,
			`https://control.example/webhooks/github/${connectionId}`,
			`vault:${connectionId}`,
			installationId,
			owner.toLowerCase(),
		)
}

const zeropsRegistrationEnvelopes = (): { target: ProviderEnvelope; artifact: ProviderEnvelope } => ({
	target: { provider: 'zerops', version: 1, payload: {} },
	artifact: { provider: 'zerops', version: 1, payload: {} },
})

const registrationEnvelopes = (): { target: ProviderEnvelope; artifact: ProviderEnvelope } => ({
	target: { provider: 'harbor', version: 1, payload: { region: 'eu' } },
	artifact: { provider: 'harbor', version: 1, payload: { image: 'registry.example/app:v1' } },
})

const storedEnvironment = (
	appId: string,
	env: string,
	options: { domain?: string | null; publicOrigin?: string | null; triggerRef?: string | null } = {},
) => {
	const envelopes = registrationEnvelopes()
	return {
		appId,
		env,
		...options,
		namespaceId: null,
		provider: 'harbor',
		providerTargetJson: JSON.stringify(envelopes.target),
		providerArtifactJson: JSON.stringify(envelopes.artifact),
	}
}

describe('onboarding + registry CRUD', () => {
	test('schedules every catalog-affecting mutation without letting a scheduling failure change the response', async () => {
		let scheduled = 0
		const { deps } = makeDeps({
			catalogChanged: () => {
				scheduled++
				throw new Error('operations unavailable')
			},
		})

		expect((await rpcResult(rpcRequest('apps.create', { id: 'app-a', repoUrl: 'https://github.com/acme/app-a' }), deps)).status).toBe(200)
		expect((await rpcResult(rpcRequest('apps.update', { appId: 'app-a', app: { defaultBranch: 'next' } }), deps)).status).toBe(200)
		expect((await rpcResult(rpcRequest('apps.environments.put', { appId: 'app-a', env: 'stage', environment: registrationEnvelopes() }), deps)).status)
			.toBe(200)
		expect((await rpcResult(rpcRequest('apps.environments.delete', { appId: 'app-a', env: 'stage' }), deps)).status).toBe(200)
		expect((await rpcResult(rpcRequest('apps.delete', { appId: 'app-a' }), deps)).status).toBe(200)
		expect(
			(await rpcResult(
				rpcRequest('register', {
					...registrationEnvelopes(),
					id: 'app-b',
					repoUrl: 'https://github.com/acme/app-b',
					env: 'stage',
				}),
				deps,
			)).status,
		).toBe(200)
		expect(scheduled).toBe(6)
	})

	test('normalizes and round-trips a third provider without a registry branch', async () => {
		const { deps } = makeDeps()
		await rpcResult(rpcRequest('apps.create', { id: 'harbor-app', repoUrl: 'https://github.com/acme/harbor-app' }), deps)
		const response = await rpcResult(
			rpcRequest('apps.environments.put', {
				appId: 'harbor-app',
				env: 'prod',
				environment: {
					domain: 'app.example.com',
					target: { provider: 'harbor', version: 1, payload: { region: ' EU-WEST ' } },
					artifact: { provider: 'harbor', version: 1, payload: { image: ' registry.example/app:v4 ' } },
				},
			}),
			deps,
		)
		expect(response.status).toBe(200)
		const row = await deps.repositories.registry.getAppEnv('harbor-app', 'prod')
		expect(row?.provider).toBe('harbor')
		expect(row?.provider_target_json).toBe(
			JSON.stringify({ provider: 'harbor', version: 1, payload: { region: 'eu-west' } }),
		)
		expect(row?.provider_artifact_json).toBe(
			JSON.stringify({ provider: 'harbor', version: 1, payload: { image: 'registry.example/app:v4' } }),
		)

		const foreign = await rpcResult(
			rpcRequest('apps.environments.put', {
				appId: 'harbor-app',
				env: 'stage',
				environment: {
					target: { provider: 'other', version: 1, payload: { region: 'eu' } },
					artifact: { provider: 'harbor', version: 1, payload: { image: 'image' } },
				},
			}),
			deps,
		)
		expect(foreign.status).toBe(400)
		expect(await deps.repositories.registry.getAppEnv('harbor-app', 'stage')).toBeNull()
	})

	test('registerApp creates the app + its first app_env in one call', async () => {
		const { deps } = makeDeps()

		const response = await rpcResult(
			rpcRequest('register', {
				...registrationEnvelopes(),
				id: 'acme',
				repoUrl: 'https://github.com/acme/App.git',
				env: 'prod',
				domain: 'acme.example.com',
				publicOrigin: 'HTTPS://Public.Example.com:443',
				triggerRef: 'refs/heads/deploy/prod',
			}),
			deps,
		)
		expect(response.status).toBe(200)

		// App row exists with the NORMALIZED repo URL.
		const app = await deps.repositories.registry.getApp('acme')
		expect(app?.repo_url).toBe('github.com/acme/App')
		// And its prod env row, with the domain + trigger ref.
		const env = await deps.repositories.registry.getAppEnv('acme', 'prod')
		expect(env?.domain).toBe('acme.example.com')
		expect(env?.public_origin).toBe('https://public.example.com')
		expect(env?.trigger_ref).toBe('refs/heads/deploy/prod')
	})

	test('validates publicOrigin independently from domain and supports PUT preserve and clear semantics', async () => {
		const { deps } = makeDeps()
		await rpcResult(rpcRequest('apps.create', { id: 'origin-app', repoUrl: 'https://github.com/acme/origin-app' }), deps)

		const created = await rpcResult(
			rpcRequest('apps.environments.put', {
				appId: 'origin-app',
				env: 'prod',
				environment: {
					...registrationEnvelopes(),
					domain: 'provider.example.test',
					publicOrigin: 'http://localhost:18081',
				},
			}),
			deps,
		)
		expect(created.status).toBe(200)
		expect(await created.json()).toMatchObject({
			domain: 'provider.example.test',
			publicOrigin: 'http://localhost:18081',
		})

		const preserved = await rpcResult(
			rpcRequest('apps.environments.put', {
				appId: 'origin-app',
				env: 'prod',
				environment: { ...registrationEnvelopes(), domain: 'next.example.test' },
			}),
			deps,
		)
		expect(preserved.status).toBe(200)
		expect((await deps.repositories.registry.getAppEnv('origin-app', 'prod'))?.public_origin).toBe('http://localhost:18081')

		const cleared = await rpcResult(
			rpcRequest('apps.environments.put', { appId: 'origin-app', env: 'prod', environment: { ...registrationEnvelopes(), publicOrigin: null } }),
			deps,
		)
		expect(cleared.status).toBe(200)
		expect((await deps.repositories.registry.getAppEnv('origin-app', 'prod'))?.public_origin).toBeNull()
	})

	test('stores the cross-origin list on register, keeps it when a put omits it, replaces it, and clears it with []', async () => {
		const { deps } = makeDeps()
		const registered = await rpcResult(
			rpcRequest('register', {
				...registrationEnvelopes(),
				id: 'cors-app',
				repoUrl: 'https://github.com/acme/cors-app',
				env: 'prod',
				domain: 'cors.example.com',
				crossOrigins: ['https://partner.example.org', 'http://localhost:5173'],
			}),
			deps,
		)
		expect(registered.status).toBe(200)
		expect(await registered.json()).toMatchObject({ env: { crossOrigins: ['https://partner.example.org', 'http://localhost:5173'] } })
		const put = (crossOrigins?: string[]) =>
			rpcResult(
				rpcRequest('apps.environments.put', {
					appId: 'cors-app',
					env: 'prod',
					environment: { ...registrationEnvelopes(), domain: 'cors.example.com', ...(crossOrigins === undefined ? {} : { crossOrigins }) },
				}),
				deps,
			)
		const listed = async () => {
			const response = await rpcResult(rpcRequest('apps.environments.list', { appId: 'cors-app' }), deps)
			const body: { items: Array<{ crossOrigins: string[] }> } = await response.json()
			return body.items.map((item) => item.crossOrigins)
		}

		expect((await put()).status).toBe(200)
		expect(await listed()).toEqual([['https://partner.example.org', 'http://localhost:5173']])
		const replaced = await put(['https://other.example.org'])
		expect(await replaced.json()).toMatchObject({ crossOrigins: ['https://other.example.org'] })
		expect(await listed()).toEqual([['https://other.example.org']])
		expect((await put([])).status).toBe(200)
		expect(await listed()).toEqual([[]])
		expect((await deps.repositories.registry.getAppEnv('cors-app', 'prod'))?.cross_origins_json).toBe('[]')
	})

	test('refuses a cross-origin list the proxy manifest would refuse, naming the origin, and stores nothing', async () => {
		const { deps } = makeDeps()
		await rpcResult(rpcRequest('apps.create', { id: 'cors-bad', repoUrl: 'https://github.com/acme/cors-bad' }), deps)
		const refused: Array<{ crossOrigins: string[]; message: string }> = [
			{ crossOrigins: ['https://partner.example.org/'], message: 'cross origin "https://partner.example.org/" must be an exact http(s) origin' },
			{ crossOrigins: ['https://*.example.org'], message: 'cross origin "https://*.example.org" must be an exact' },
			{ crossOrigins: ['ftp://partner.example.org'], message: 'cross origin "ftp://partner.example.org" must be an exact' },
			{ crossOrigins: ['https://Partner.example.org'], message: 'cross origin "https://Partner.example.org" must be an exact' },
			{ crossOrigins: ['https://key@partner.example.org'], message: 'cross origin #1 must be an exact' },
			{ crossOrigins: ['https://a.example.org', 'https://a.example.org'], message: 'cross origin "https://a.example.org" is listed twice' },
			{ crossOrigins: ['https://cors.example.com'], message: 'cross origin "https://cors.example.com" is this environment\'s own domain' },
			{ crossOrigins: ['http://cors.example.com:8080'], message: "is this environment's own domain" },
			{ crossOrigins: Array.from({ length: 17 }, (_, index) => `https://p${index}.example.org`), message: 'at most 16 cross origins, not 17' },
		]
		for (const { crossOrigins, message } of refused) {
			const response = await rpcResult(
				rpcRequest('apps.environments.put', {
					appId: 'cors-bad',
					env: 'prod',
					environment: { ...registrationEnvelopes(), domain: 'CORS.example.com', crossOrigins },
				}),
				deps,
			)
			expect(response.status).toBe(400)
			const body: { error: string } = await response.json()
			expect(body.error).toContain(message)
			expect(body.error).not.toContain('key@')
			expect(await deps.repositories.registry.getAppEnv('cors-bad', 'prod')).toBeNull()
		}
		const registered = await rpcResult(
			rpcRequest('register', {
				...registrationEnvelopes(),
				id: 'cors-new',
				repoUrl: 'https://github.com/acme/cors-new',
				env: 'prod',
				domain: 'cors.example.com',
				crossOrigins: ['https://cors.example.com'],
			}),
			deps,
		)
		expect(registered.status).toBe(400)
		expect(await deps.repositories.registry.getApp('cors-new')).toBeNull()
	})

	test('a new domain is judged against the stored list a put keeps', async () => {
		const { deps } = makeDeps()
		await rpcResult(rpcRequest('apps.create', { id: 'cors-move', repoUrl: 'https://github.com/acme/cors-move' }), deps)
		const put = (environment: Record<string, unknown>) =>
			rpcResult(
				rpcRequest('apps.environments.put', { appId: 'cors-move', env: 'prod', environment: { ...registrationEnvelopes(), ...environment } }),
				deps,
			)
		expect((await put({ domain: 'cors.example.com', crossOrigins: ['https://partner.example.org'] })).status).toBe(200)
		const moved = await put({ domain: 'partner.example.org' })
		expect(moved.status).toBe(400)
		const body: { error: string } = await moved.json()
		expect(body.error).toContain('cross origin "https://partner.example.org" is this environment\'s own domain')
		expect((await deps.repositories.registry.getAppEnv('cors-move', 'prod'))?.domain).toBe('cors.example.com')
	})

	test('rejects malformed public origins without storing an environment', async () => {
		const { deps } = makeDeps()
		await rpcResult(rpcRequest('apps.create', { id: 'invalid-origin', repoUrl: 'https://github.com/acme/invalid-origin' }), deps)
		const invalid = [
			'https://user@example.com',
			'https://example.com/path',
			'https://example.com?query=1',
			'https://example.com#fragment',
			'ftp://example.com',
			'not-an-origin',
			' https://example.com',
		]

		for (const publicOrigin of invalid) {
			const response = await rpcResult(
				rpcRequest('apps.environments.put', { appId: 'invalid-origin', env: 'prod', environment: { ...registrationEnvelopes(), publicOrigin } }),
				deps,
			)
			expect(response.status).toBe(400)
			expect(await response.text()).not.toContain(publicOrigin)
			expect(await deps.repositories.registry.getAppEnv('invalid-origin', 'prod')).toBeNull()
		}
	})

	test('rejects a provider that changes the public origin during normalization', async () => {
		const provider: ControlProvider = {
			...fakeProvider,
			normalizeRegistration: (input) => ({
				app: input.app,
				environment: {
					...input.environment,
					publicOrigin: 'https://provider-overrode.example.test',
				},
			}),
		}
		const { deps } = makeDeps({ provider })
		await rpcResult(rpcRequest('apps.create', { id: 'origin-drift', repoUrl: 'https://github.com/acme/origin-drift' }), deps)

		const response = await rpcResult(
			rpcRequest('apps.environments.put', {
				appId: 'origin-drift',
				env: 'prod',
				environment: { ...registrationEnvelopes(), publicOrigin: 'https://public.example.test' },
			}),
			deps,
		)

		expect(response.status).toBe(400)
		expect(await deps.repositories.registry.getAppEnv('origin-drift', 'prod')).toBeNull()
	})

	test("registerApp binds the repository owner's connection when resolveInstallationId is set", async () => {
		const { deps, sqlite } = makeDeps()
		insertSourceConnection(sqlite, 'connection-acme', 'Acme', 424242)
		const response = await rpcResult(
			rpcRequest('register', {
				...registrationEnvelopes(),
				id: 'auto',
				repoUrl: 'https://github.com/acme/private',
				env: 'prod',
				resolveInstallationId: true,
			}),
			deps,
		)
		expect(response.status).toBe(200)
		expect(await deps.repositories.registry.getApp('auto')).toMatchObject({
			github_connection_id: 'connection-acme',
			github_installation_id: 424242,
		})
	})

	test('updateApp can back-fill the connection binding via Detect on an existing app', async () => {
		const { deps, sqlite } = makeDeps()
		insertSourceConnection(sqlite, 'connection-acme', 'Acme', 555)
		await rpcResult(rpcRequest('apps.create', { id: 'existing', repoUrl: 'https://github.com/acme/private' }), deps)
		expect((await deps.repositories.registry.getApp('existing'))?.github_installation_id).toBe(null)

		const patched = await rpcResult(rpcRequest('apps.update', { appId: 'existing', app: { resolveInstallationId: true } }), deps)
		expect(patched.status).toBe(200)
		expect(await deps.repositories.registry.getApp('existing')).toMatchObject({
			github_connection_id: 'connection-acme',
			github_installation_id: 555,
		})
	})

	test("only global app.manage changes an app's repository or source binding, and the audit records both", async () => {
		const { deps, sqlite } = makeDeps()
		insertSourceConnection(sqlite, 'connection-acme', 'Acme', 555)
		await rpcResult(rpcRequest('apps.create', { id: 'bound', repoUrl: 'https://github.com/acme/bound', resolveInstallationId: true }), deps)
		await rpcResult(rpcRequest('apps.create', { id: 'unbound', repoUrl: 'https://github.com/acme/unbound' }), deps)
		const audited: DomainEvent[] = []
		const recording = (auth: AuthContext): ControlRpcDeps => ({
			...deps,
			auth: {
				...auth,
				audit: (event) => {
					audited.push(event)
					return Promise.resolve()
				},
			},
		})
		const scoped = (appId: string) => recording(authWithPermissions([{ action: CONTROL_ACTIONS.APP_MANAGE, scope: { type: 'app', value: appId } }]))
		const update = (appId: string, app: UpdateAppRequest, as: ControlRpcDeps) => rpcResult(rpcRequest('apps.update', { appId, app }), as)
		const stored = async (appId: string) => {
			const row = await deps.repositories.registry.getApp(appId)
			return { repo: row?.repo_url, connection: row?.github_connection_id, branch: row?.default_branch }
		}

		expect((await update('bound', { repoUrl: 'https://github.com/acme/other' }, scoped('bound'))).status).toBe(403)
		expect(await stored('bound')).toEqual({ repo: 'github.com/acme/bound', connection: 'connection-acme', branch: 'main' })
		expect((await update('unbound', { resolveInstallationId: true }, scoped('unbound'))).status).toBe(403)
		expect((await update('unbound', { githubInstallationId: 555 }, scoped('unbound'))).status).toBe(403)
		expect((await update('unbound', { repoUrl: 'https://github.com/acme/other', resolveInstallationId: true }, scoped('unbound'))).status)
			.toBe(403)
		expect(await stored('unbound')).toEqual({ repo: 'github.com/acme/unbound', connection: null, branch: 'main' })
		expect(audited).toEqual([])

		// The rest of the app stays app-scoped, and naming the repository or the installation it already has is no change.
		expect(
			(await update('bound', { repoUrl: 'https://github.com/acme/bound.git', githubInstallationId: 555, defaultBranch: 'next' }, scoped('bound')))
				.status,
		).toBe(200)
		expect(await stored('bound')).toEqual({ repo: 'github.com/acme/bound', connection: 'connection-acme', branch: 'next' })
		expect((await update('unbound', { githubInstallationId: null, defaultBranch: 'next' }, scoped('unbound'))).status).toBe(200)
		expect(await stored('unbound')).toEqual({ repo: 'github.com/acme/unbound', connection: null, branch: 'next' })
		expect(audited).toEqual([
			expect.objectContaining({ action: 'app.update', resourceId: 'bound' }),
			expect.objectContaining({ action: 'app.update', resourceId: 'unbound' }),
		])
		expect(audited.map((event) => event.metadata)).toEqual([undefined, undefined])

		audited.length = 0
		const installationWide = recording(authWithActions([CONTROL_ACTIONS.APP_MANAGE]))
		expect((await update('unbound', { repoUrl: 'https://github.com/acme/other', resolveInstallationId: true }, installationWide)).status).toBe(200)
		expect(await stored('unbound')).toEqual({ repo: 'github.com/acme/other', connection: 'connection-acme', branch: 'main' })
		expect(audited).toEqual([
			expect.objectContaining({
				action: 'app.update',
				resourceId: 'unbound',
				metadata: {
					repoUrl: 'github.com/acme/other',
					previousRepoUrl: 'github.com/acme/unbound',
					githubConnectionId: 'connection-acme',
					previousGithubConnectionId: null,
					githubInstallationId: 555,
					previousGithubInstallationId: null,
				},
			}),
		])
	})

	test('a provider without private sources refuses a binding', async () => {
		const register = async (provider: ControlProvider, id: string) => {
			const { deps, sqlite } = makeDeps({ provider })
			insertSourceConnection(sqlite, 'connection-acme', 'Acme', 101)
			const response = await rpcResult(
				rpcRequest('register', { ...registrationEnvelopes(), id, repoUrl: 'https://github.com/acme/private', env: 'prod', resolveInstallationId: true }),
				deps,
			)
			return { status: response.status, app: await deps.repositories.registry.getApp(id) }
		}

		const connection = await register(fakeProvider, 'connection-app')
		expect(connection.app).toMatchObject({ github_connection_id: 'connection-acme', github_installation_id: 101 })
		const { source: _source, ...publicOnly } = fakeProvider
		const refused = await register(publicOnly, 'public-only-app')
		expect(refused.status).toBe(409)
		expect(refused.app).toBeNull()
	})

	test('Zerops onboarding persists the repository owner pair and rejects direct or two-step reassignment', async () => {
		const { deps, sqlite } = makeDeps({ provider: zeropsProvider })
		insertSourceConnection(sqlite, 'connection-acme', 'Acme', 101)
		insertSourceConnection(sqlite, 'connection-beta', 'Beta', 202)
		const context = {
			repositories: deps.repositories,
			provider: deps.provider,
			auth: deps.auth,
			signal: new AbortController().signal,
			reservedHosts: [],
		}
		const registered = await registerAppUseCase(context, {
			id: 'beta-app',
			repoUrl: 'https://github.com/BETA/private-app.git',
			env: 'prod',
			resolveInstallationId: true,
			...zeropsRegistrationEnvelopes(),
		})
		expect(registered.app).toMatchObject({
			githubConnectionId: 'connection-beta',
			githubInstallationId: 202,
		})
		expect(await deps.repositories.registry.getApp('beta-app')).toMatchObject({
			github_connection_id: 'connection-beta',
			github_installation_id: 202,
		})
		await expect(updateAppUseCase(context, 'beta-app', {
			repoUrl: 'https://github.com/acme/private-app',
			resolveInstallationId: true,
		})).rejects.toMatchObject({ httpStatus: 409 })
		expect(await deps.repositories.registry.getApp('beta-app')).toMatchObject({
			repo_url: 'github.com/BETA/private-app',
			github_connection_id: 'connection-beta',
			github_installation_id: 202,
		})

		await expect(registerAppUseCase(context, {
			id: 'mismatch',
			repoUrl: 'https://github.com/beta/mismatch',
			env: 'prod',
			githubInstallationId: 101,
			...zeropsRegistrationEnvelopes(),
		})).rejects.toMatchObject({ httpStatus: 409 })
		await expect(registerAppUseCase(context, {
			id: 'unknown-owner',
			repoUrl: 'https://github.com/gamma/private',
			env: 'prod',
			resolveInstallationId: true,
			...zeropsRegistrationEnvelopes(),
		})).rejects.toMatchObject({ httpStatus: 409 })

		await expect(updateAppUseCase(context, 'beta-app', {
			repoUrl: 'https://github.com/gamma/public-app',
		})).rejects.toMatchObject({ httpStatus: 409 })
		await expect(updateAppUseCase(context, 'beta-app', {
			githubInstallationId: null,
		})).rejects.toMatchObject({ httpStatus: 409 })
		expect(await deps.repositories.registry.getApp('beta-app')).toMatchObject({
			repo_url: 'github.com/BETA/private-app',
			github_connection_id: 'connection-beta',
			github_installation_id: 202,
		})

		const publicRegistration = await registerAppUseCase(context, {
			id: 'public-app',
			repoUrl: 'https://github.com/gamma/public-app',
			env: 'prod',
			...zeropsRegistrationEnvelopes(),
		})
		expect(publicRegistration.app).toMatchObject({
			githubConnectionId: null,
			githubInstallationId: null,
		})
	})

	test('an anonymous source GitHub hides is refused before anything is created; a connected one is not probed', async () => {
		const { deps, sqlite } = makeDeps({ provider: zeropsProvider })
		insertSourceConnection(sqlite, 'connection-acme', 'Acme', 101)
		const context = (commits: CommitSource): RegistryUseCaseContext => ({
			repositories: deps.repositories,
			reservedHosts: [],
			provider: deps.provider,
			auth: deps.auth,
			signal: new AbortController().signal,
			commits,
		})
		const anonymous = (id: string, readability: AnonymousReadability) =>
			registerAppUseCase(context(memoryCommits({}, readability)), {
				id,
				repoUrl: `https://github.com/gamma/${id}`,
				env: 'prod',
				githubInstallationId: null,
				...zeropsRegistrationEnvelopes(),
			})

		await expect(anonymous('hidden', 'unreadable')).rejects.toMatchObject({
			httpStatus: 409,
			message: expect.stringContaining('github.com/gamma/hidden is not publicly readable — connect the GitHub App in the console'),
		})
		expect(await deps.repositories.registry.getApp('hidden')).toBeNull()
		expect((await anonymous('visible', 'readable')).app.id).toBe('visible')
		// A probe that could not answer leaves the verdict to the deploy rather than refusing a working source.
		expect((await anonymous('unanswered', 'unknown')).app.id).toBe('unanswered')

		const unprobed: CommitSource = {
			...memoryCommits(),
			anonymousReadability: () => Promise.reject(new Error('a connected source must not be probed anonymously')),
		}
		const connected = await registerAppUseCase(context(unprobed), {
			id: 'connected',
			repoUrl: 'https://github.com/acme/private-app',
			env: 'prod',
			resolveInstallationId: true,
			...zeropsRegistrationEnvelopes(),
		})
		expect(connected.app.githubConnectionId).toBe('connection-acme')
	})

	test('a provider that refuses anonymous reads takes a repository only from an owner with a connection', async () => {
		const { deps, sqlite } = makeDeps({ provider: { ...fakeProvider, source: { binding: 'connection', anonymous: 'refused' } } })
		insertSourceConnection(sqlite, 'connection-acme', 'Acme', 101)
		const context: RegistryUseCaseContext = {
			repositories: deps.repositories,
			reservedHosts: [],
			provider: deps.provider,
			auth: deps.auth,
			signal: new AbortController().signal,
			commits: { ...memoryCommits(), anonymousReadability: () => Promise.reject(new Error('no anonymous probe on this provider')) },
		}
		const register = (id: string, owner: string) =>
			registerAppUseCase(context, { id, repoUrl: `https://github.com/${owner}/${id}`, env: 'prod', ...registrationEnvelopes() })
		const refusal = (owner: string, id: string) =>
			`this installation does not read a GitHub repository anonymously, and ${owner} has no GitHub source connection: `
			+ `connect the GitHub App for ${owner} in Settings → Source, so github.com/${owner}/${id} is read through it`

		await expect(register('notes', 'gamma')).rejects.toMatchObject({ httpStatus: 409, message: refusal('gamma', 'notes') })
		expect(await deps.repositories.registry.getApp('notes')).toBeNull()
		const created = await rpcResult(rpcRequest('apps.create', { id: 'board', repoUrl: 'https://github.com/gamma/board' }), deps)
		expect(created.status).toBe(409)
		expect(await created.json()).toMatchObject({ error: refusal('gamma', 'board') })

		// The owner's connection reads it, so the app registers without a binding of its own.
		const connected = await register('wiki', 'acme')
		expect(connected.app).toMatchObject({ githubConnectionId: null, githubInstallationId: null })
		await expect(updateAppUseCase(context, 'wiki', { repoUrl: 'https://github.com/gamma/wiki' })).rejects.toMatchObject({
			httpStatus: 409,
			message: refusal('gamma', 'wiki'),
		})
		expect((await deps.repositories.registry.getApp('wiki'))?.repo_url).toBe('github.com/acme/wiki')
		// An app registered before the refusal keeps its other fields editable (unprotected, so no person is needed).
		sqlite.query(`UPDATE apps SET repo_url = 'github.com/gamma/legacy' WHERE id = 'wiki'`).run()
		sqlite.query(`UPDATE app_envs SET protected = 0 WHERE app_id = 'wiki'`).run()
		expect((await updateAppUseCase(context, 'wiki', { buildCmd: 'bun run build' })).buildCmd).toBe('bun run build')
		await expect(registerAppUseCase(context, { id: 'mirror', repoUrl: 'https://gitlab.com/gamma/mirror', env: 'prod', ...registrationEnvelopes() }))
			.rejects.toMatchObject({ httpStatus: 400 })
	})

	test("an app takes its repository's default branch from GitHub unless the request names one", async () => {
		const { deps, sqlite } = makeDeps({ provider: zeropsProvider })
		insertSourceConnection(sqlite, 'connection-acme', 'Acme', 101)
		const asked: { repoUrl: string; binding: string | null }[] = []
		const commits = (answer: () => Promise<string>): CommitSource => ({
			...memoryCommits(),
			defaultBranch: (input) => {
				asked.push({ repoUrl: input.repoUrl, binding: input.sourceBinding?.connectionId ?? null })
				return answer()
			},
		})
		const context = (source: CommitSource): RegistryUseCaseContext => ({
			repositories: deps.repositories,
			reservedHosts: [],
			provider: deps.provider,
			auth: deps.auth,
			signal: new AbortController().signal,
			commits: source,
		})
		const master = context(commits(() => Promise.resolve('master')))
		const register = (c: RegistryUseCaseContext, id: string, extra: { defaultBranch?: string; resolveInstallationId?: true } = {}) =>
			registerAppUseCase(c, { id, repoUrl: `https://github.com/acme/${id}`, env: 'prod', ...extra, ...zeropsRegistrationEnvelopes() })

		expect((await register(master, 'legacy')).app.defaultBranch).toBe('master')
		expect((await register(master, 'private', { resolveInstallationId: true })).app.defaultBranch).toBe('master')
		expect(asked).toEqual([
			{ repoUrl: 'github.com/acme/legacy', binding: null },
			{ repoUrl: 'github.com/acme/private', binding: 'connection-acme' },
		])
		expect((await register(master, 'named', { defaultBranch: 'release' })).app.defaultBranch).toBe('release')
		expect(asked).toHaveLength(2)
		expect((await createAppUseCase(master, { id: 'created', repoUrl: 'https://github.com/acme/created' })).defaultBranch).toBe('master')

		// A branch Control cannot read is never guessed: nothing is created, and the caller may name it instead.
		const unread = context(commits(() => Promise.reject(new SourceFailure('internal', 'resolve'))))
		await expect(register(unread, 'unread')).rejects.toMatchObject({
			httpStatus: 502,
			message: expect.stringContaining('could not read the default branch of github.com/acme/unread'),
		})
		expect(await deps.repositories.registry.getApp('unread')).toBeNull()
		await expect(createAppUseCase(unread, { id: 'unread', repoUrl: 'https://github.com/acme/unread' })).rejects.toMatchObject({ httpStatus: 502 })
		expect(await deps.repositories.registry.getApp('unread')).toBeNull()
		// A refusal a retry cannot change is a 409 that names the remedy.
		const uncovered = context(commits(() => Promise.reject(new SourceFailure('installation_not_found', 'credentials'))))
		await expect(register(uncovered, 'uncovered', { resolveInstallationId: true })).rejects.toMatchObject({
			httpStatus: 409,
			message: expect.stringContaining('does not cover github.com/acme/uncovered: add the repository to it'),
		})
		expect(await deps.repositories.registry.getApp('uncovered')).toBeNull()
	})

	test("an app moved to another repository takes that repository's default branch unless the request names one", async () => {
		const { deps, sqlite } = makeDeps({ provider: zeropsProvider })
		insertSourceConnection(sqlite, 'connection-acme', 'Acme', 101)
		const asked: { repoUrl: string; binding: string | null }[] = []
		const context = (answer: () => Promise<string>): RegistryUseCaseContext => ({
			repositories: deps.repositories,
			reservedHosts: [],
			provider: deps.provider,
			auth: deps.auth,
			// A person in the console: with `prod` absent, which starts protected, nobody else changes the source.
			admission: { request: new Request('https://control.test/rpc') },
			signal: new AbortController().signal,
			commits: {
				...memoryCommits(),
				defaultBranch: (input) => {
					asked.push({ repoUrl: input.repoUrl, binding: input.sourceBinding?.connectionId ?? null })
					return answer()
				},
			},
		})
		const master = context(() => Promise.resolve('master'))
		const trunk = context(() => Promise.resolve('trunk'))
		await createAppUseCase(master, { id: 'moved', repoUrl: 'https://github.com/acme/old', resolveInstallationId: true })
		asked.length = 0
		const stored = async () => {
			const row = await deps.repositories.registry.getApp('moved')
			return { repo: row?.repo_url, branch: row?.default_branch }
		}

		// The same repository keeps its stored branch and reads nothing.
		expect((await updateAppUseCase(trunk, 'moved', { repoUrl: 'https://github.com/acme/old.git', buildCmd: 'bun run build' })).defaultBranch)
			.toBe('master')
		expect(asked).toEqual([])

		// A branch Control cannot read is never guessed: the move is refused and nothing changes.
		const unread = context(() => Promise.reject(new SourceFailure('internal', 'resolve')))
		await expect(updateAppUseCase(unread, 'moved', { repoUrl: 'https://github.com/acme/new' })).rejects.toMatchObject({
			httpStatus: 502,
			message: expect.stringContaining('could not read the default branch of github.com/acme/new'),
		})
		const uncovered = context(() => Promise.reject(new SourceFailure('installation_not_found', 'credentials')))
		await expect(updateAppUseCase(uncovered, 'moved', { repoUrl: 'https://github.com/acme/new' })).rejects.toMatchObject({
			httpStatus: 409,
			message: expect.stringContaining('does not cover github.com/acme/new: add the repository to it'),
		})
		expect(await stored()).toEqual({ repo: 'github.com/acme/old', branch: 'master' })

		// A new repository's branch is read through the app's binding.
		asked.length = 0
		expect((await updateAppUseCase(trunk, 'moved', { repoUrl: 'https://github.com/acme/new' })).defaultBranch).toBe('trunk')
		expect(asked).toEqual([{ repoUrl: 'github.com/acme/new', binding: 'connection-acme' }])
		expect(await stored()).toEqual({ repo: 'github.com/acme/new', branch: 'trunk' })

		// A branch the request names is taken as it is.
		asked.length = 0
		expect((await updateAppUseCase(trunk, 'moved', { repoUrl: 'https://github.com/acme/other', defaultBranch: 'release' })).defaultBranch)
			.toBe('release')
		expect(asked).toEqual([])
		expect(await stored()).toEqual({ repo: 'github.com/acme/other', branch: 'release' })
	})

	test('registerApp rejects a missing field (400) and a duplicate id (409)', async () => {
		const { deps } = makeDeps()
		const missing = await rpcResult(rpcRequest('register', { ...registrationEnvelopes(), id: 'x', repoUrl: 'r' }), deps)
		expect(missing.status).toBe(400) // env required

		await rpcResult(rpcRequest('register', { ...registrationEnvelopes(), id: 'dup', repoUrl: 'r', env: 'prod' }), deps)
		const dup = await rpcResult(rpcRequest('register', { ...registrationEnvelopes(), id: 'dup', repoUrl: 'r', env: 'stage' }), deps)
		expect(dup.status).toBe(409)
	})

	test('a trigger ref another environment of the app uses is a conflict that names that environment', async () => {
		const { deps } = makeDeps()
		await rpcResult(rpcRequest('apps.create', { id: 'app', repoUrl: 'https://github.com/acme/app' }), deps)
		const put = (env: string, triggerRef: string) =>
			rpcResult(rpcRequest('apps.environments.put', { appId: 'app', env, environment: { ...registrationEnvelopes(), triggerRef } }), deps)
		expect((await put('prod', 'refs/heads/main')).status).toBe(200)

		const refused = await put('stage', 'refs/heads/main')

		expect(refused.status).toBe(409)
		expect(await refused.json()).toMatchObject({
			error: 'trigger ref refs/heads/main is already used by environment prod of app app; each environment of an app needs its own trigger ref',
		})
		expect(await deps.repositories.registry.getAppEnv('app', 'stage')).toBeNull()
		expect((await put('prod', 'refs/heads/main')).status).toBe(200)
	})

	test('the unique trigger-ref index surfaces as a typed conflict when two puts race', async () => {
		const { deps } = makeDeps()
		await deps.repositories.registry.createApp({ id: 'app', repoUrl: 'github.com/acme/app' })
		await deps.repositories.registry.upsertAppEnv(storedEnvironment('app', 'prod', { triggerRef: 'refs/heads/main' }))

		const write = deps.repositories.registry.upsertAppEnv(storedEnvironment('app', 'stage', { triggerRef: 'refs/heads/main' }), { absent: true })

		await expect(write).rejects.toBeInstanceOf(AppEnvTriggerRefConflictError)
		await expect(write).rejects.toMatchObject({ appId: 'app', env: 'stage', triggerRef: 'refs/heads/main', otherEnv: 'prod' })
	})

	test('apps / app_envs / secrets CRUD round-trips', async () => {
		const { deps } = makeDeps()
		await rpcResult(rpcRequest('apps.create', { id: 'app', repoUrl: 'https://github.com/acme/app' }), deps)

		// app_env upsert
		const putEnv = await rpcResult(
			rpcRequest('apps.environments.put', {
				appId: 'app',
				env: 'stage',
				environment: { ...registrationEnvelopes(), triggerRef: 'refs/heads/deploy/stage' },
			}),
			deps,
		)
		expect(putEnv.status).toBe(200)

		// secret upsert: the value is sealed and only its vault ref comes back
		const putSecret = await rpcResult(rpcRequest('apps.secrets.put', { appId: 'app', secret: { name: 'API_KEY', value: 'the-api-key' } }), deps)
		expect(putSecret.status).toBe(200)
		const secret = (await putSecret.json()) as { valueRef: string }
		expect(parseVaultRef(secret.valueRef)).not.toBeNull()

		// list secrets
		const listSecrets = await rpcResult(rpcRequest('apps.secrets.list', { appId: 'app' }), deps)
		const secrets = (await listSecrets.json()) as { items: unknown[] }
		expect(secrets.items).toHaveLength(1)

		// delete secret (all-env layer)
		const delSecret = await rpcResult(rpcRequest('apps.secrets.delete', { appId: 'app', name: 'API_KEY' }), deps)
		expect(delSecret.status).toBe(200)
		expect(await deps.repositories.registry.listAppSecrets('app')).toHaveLength(0)

		// delete app cascades its env
		const delApp = await rpcResult(rpcRequest('apps.delete', { appId: 'app' }), deps)
		expect(delApp.status).toBe(200)
		expect(await deps.repositories.registry.getAppEnv('app', 'stage')).toBeNull()
	})

	test('app_vars CRUD round-trips (plaintext value, readable — unlike secrets)', async () => {
		const { deps } = makeDeps()
		await rpcResult(rpcRequest('apps.create', { id: 'app', repoUrl: 'https://github.com/acme/app' }), deps)

		// var upsert (plaintext config value — any name the app declares in `pipeline.vars`)
		const putVar = await rpcResult(
			rpcRequest('apps.variables.put', { appId: 'app', variable: { name: 'EXAMPLE_TEAM', value: 'https://contember.cloudflareaccess.com' } }),
			deps,
		)
		expect(putVar.status).toBe(200)
		// UNLIKE secrets, the VALUE is returned (vars are non-secret config).
		const v = (await putVar.json()) as { name: string; value: string }
		expect(v.value).toBe('https://contember.cloudflareaccess.com')

		// missing value → 400
		const bad = await rpcResult(rpcRequest('apps.variables.put', { appId: 'app', variable: { name: 'X' } }), deps)
		expect(bad.status).toBe(400)
		for (const name of [...OPERATIONS_MANAGED_ENVIRONMENT_KEYS, FABRIKA_RELEASE]) {
			const reserved = await rpcResult(rpcRequest('apps.variables.put', { appId: 'app', variable: { name, value: 'user-owned' } }), deps)
			expect(reserved.status).toBe(400)
		}

		// list vars
		const listVars = await rpcResult(rpcRequest('apps.variables.list', { appId: 'app' }), deps)
		const vars = (await listVars.json()) as { items: unknown[] }
		expect(vars.items).toHaveLength(1)

		// delete var (all-env layer)
		const delVar = await rpcResult(rpcRequest('apps.variables.delete', { appId: 'app', name: 'EXAMPLE_TEAM' }), deps)
		expect(delVar.status).toBe(200)
		expect(await deps.repositories.registry.listAppVars('app')).toHaveLength(0)
	})

	test('refuses a variable that looks like a credential, names `apps secrets put`, and stores it only with notSecret', async () => {
		const { deps } = makeDeps()
		await rpcResult(rpcRequest('apps.create', { id: 'app', repoUrl: 'https://github.com/acme/app' }), deps)

		for (
			const [variable, secret] of [
				[{ name: 'POSTMARK_SERVER_TOKEN', value: 'pm-4f2a9c' }, 'pm-4f2a9c'],
				[{ name: 'UPSTREAM', value: 'https://app:hunter2@example.com' }, 'hunter2'],
			] as const
		) {
			const refused = await rpcResult(rpcRequest('apps.variables.put', { appId: 'app', variable }), deps)
			expect(refused.status).toBe(400)
			const { error } = (await refused.json()) as { error: string }
			expect(error).toContain(`application variable "${variable.name}" looks like a credential`)
			expect(error).toContain(`fabrika control apps secrets put --app=app --name=${variable.name}`)
			expect(error).toContain('pipeline.secrets')
			expect(error).toContain('--not-secret')
			expect(error).toContain('"Not a secret" in the console')
			expect(error).not.toContain(secret)
		}
		expect(await deps.repositories.registry.listAppVars('app')).toEqual([])

		const kept = await rpcResult(
			rpcRequest('apps.variables.put', { appId: 'app', variable: { name: 'CSRF_TOKEN_HEADER_VALUE', value: 'x-csrf', notSecret: true } }),
			deps,
		)
		expect(kept.status).toBe(200)
		expect((await deps.repositories.registry.listAppVars('app')).map((row) => row.name)).toEqual(['CSRF_TOKEN_HEADER_VALUE'])
	})

	test('refuses a variable the artifact does not declare, and says where to declare it', async () => {
		// ADR-0035: a variable is an input to the app's own config, so a name the config never reads is
		// stored and then ignored. A provider that can read its artifact's declarations refuses it here.
		const { deps } = makeDeps({ provider: declaringProvider })
		await rpcResult(rpcRequest('apps.create', { id: 'app', repoUrl: 'https://github.com/acme/app' }), deps)

		// Before any environment exists there is nothing to check against, so the write stands.
		expect((await rpcResult(rpcRequest('apps.variables.put', { appId: 'app', variable: { name: 'ANYTHING', value: 'v' } }), deps)).status).toBe(200)

		const registered = await rpcResult(
			rpcRequest('apps.environments.put', {
				appId: 'app',
				env: 'prod',
				environment: {
					target: { provider: 'harbor', version: 1, payload: { region: 'eu' } },
					artifact: { provider: 'harbor', version: 1, payload: { image: 'registry.example/app:v1', declaredVars: ['TEAM'] } },
				},
			}),
			deps,
		)
		expect(registered.status).toBe(200)

		expect((await rpcResult(rpcRequest('apps.variables.put', { appId: 'app', variable: { name: 'TEAM', value: 'core' } }), deps)).status).toBe(200)
		const refused = await rpcResult(rpcRequest('apps.variables.put', { appId: 'app', variable: { name: 'UNDECLARED', value: 'v' } }), deps)
		expect(refused.status).toBe(400)
		expect(((await refused.json()) as { error: string }).error).toContain('pipeline.vars')

		// The reserved issuer is refused as managed, not as undeclared.
		const managed = await rpcResult(
			rpcRequest('apps.variables.put', { appId: 'app', variable: { name: FABRIKA_IAM_ISSUER, value: 'https://attacker.example' } }),
			deps,
		)
		expect(managed.status).toBe(400)
		expect(((await managed.json()) as { error: string }).error).toContain('managed by Fabrika')
	})

	test('a provider that cannot read its artifact constrains nothing', async () => {
		// `undefined` is the honest answer for an artifact that names a config path in the repository;
		// guessing an empty set there would refuse a variable that works.
		const { deps } = makeDeps()
		await rpcResult(rpcRequest('apps.create', { id: 'app', repoUrl: 'https://github.com/acme/app' }), deps)
		await rpcResult(
			rpcRequest('apps.environments.put', {
				appId: 'app',
				env: 'prod',
				environment: {
					target: { provider: 'harbor', version: 1, payload: { region: 'eu' } },
					artifact: { provider: 'harbor', version: 1, payload: { image: 'registry.example/app:v1' } },
				},
			}),
			deps,
		)
		expect((await rpcResult(rpcRequest('apps.variables.put', { appId: 'app', variable: { name: 'WHATEVER', value: 'v' } }), deps)).status).toBe(200)
	})
})

describe('run history API', () => {
	test('filters active runs before pagination and rejects invalid status filters', async () => {
		const { deps, sqlite } = makeDeps()
		await deps.repositories.registry.createApp({ id: 'active', repoUrl: 'r' })
		await deps.repositories.registry.upsertAppEnv(storedEnvironment('active', 'prod'))
		const ids: string[] = []
		for (const status of ['pending', 'running', 'awaiting_approval', 'succeeded', 'failed']) {
			const id = uuidv7()
			ids.push(id)
			await deps.repositories.runs.createRun({ id, appId: 'active', env: 'prod', ref: 'main', trigger: 'manual', actor: 'user:test' })
			sqlite.query('UPDATE runs SET status = ? WHERE id = ?').run(status, id)
		}
		const first = await rpcResult(rpcRequest('runs.list', { statuses: ['pending', 'running'], limit: 1 }), deps)
		expect(first.status).toBe(200)
		expect(await first.json()).toMatchObject({ items: [{ id: ids[1], status: 'running' }], nextCursor: ids[1] })
		const next = await rpcResult(rpcRequest('runs.list', { statuses: ['pending', 'running'], before: ids[1], limit: 10 }), deps)
		expect(await next.json()).toMatchObject({ items: [{ id: ids[0], status: 'pending' }], nextCursor: null })
		for (const statuses of [[], ['invented']]) {
			expect((await rpcResult(rpcRequest('runs.list', { statuses }), deps)).status).toBe(400)
		}
	})

	test('lists runs newest-first and filters by app/env', async () => {
		const { deps } = makeDeps()
		await deps.repositories.registry.createApp({ id: 'a', repoUrl: 'r1' })
		await deps.repositories.registry.createApp({ id: 'b', repoUrl: 'r2' })
		await deps.repositories.registry.upsertAppEnv(storedEnvironment('a', 'prod'))
		await deps.repositories.registry.upsertAppEnv(storedEnvironment('b', 'prod'))
		const r1 = uuidv7()
		await deps.repositories.runs.createRun({ id: r1, appId: 'a', env: 'prod', ref: 'main', trigger: 'manual', actor: 'user:test' })
		const r2 = uuidv7()
		await deps.repositories.runs.createRun({ id: r2, appId: 'b', env: 'prod', ref: 'main', trigger: 'webhook', actor: 'user:test' })

		const all = await rpcResult(rpcRequest('runs.list', {}), deps)
		const allBody = (await all.json()) as { items: { id: string }[] }
		expect(allBody.items).toHaveLength(2)
		// Returned in descending id order. UUIDv7 carries the RFC 9562 §6.2 monotonic counter, so r2 > r1
		// even though the two were minted inside one millisecond — the exact order is assertable.
		expect(allBody.items.map((i) => i.id)).toEqual([r2, r1])

		const filtered = await rpcResult(rpcRequest('runs.list', { appId: 'a' }), deps)
		const filteredBody = (await filtered.json()) as { items: { id: string }[] }
		expect(filteredBody.items).toHaveLength(1)
		expect(filteredBody.items[0]?.id).toBe(r1)
	})

	test('getRunLog reads + parses the NDJSON log from R2', async () => {
		const { deps, logStore } = makeDeps()
		await deps.repositories.registry.createApp({ id: 'a', repoUrl: 'r' })
		await deps.repositories.registry.upsertAppEnv(storedEnvironment('a', 'prod'))
		const runId = uuidv7()
		await deps.repositories.runs.createRun({ id: runId, appId: 'a', env: 'prod', ref: 'main', trigger: 'manual', actor: 'user:test' })
		await fixtureRuns(deps.repositories.runs, makeFakeLock(deps.repositories)).start(runId, logsKey(runId))
		// Stage two log lines in the fake R2 under the run's log key.
		logStore.set(
			logsKey(runId),
			[JSON.stringify({ ts: 1, stream: 'meta', text: 'Cloning' }), JSON.stringify({ ts: 2, stream: 'stdout', text: 'done' })].join('\n'),
		)

		const response = await rpcResult(rpcRequest('runs.log', { runId }), deps)
		expect(response.status).toBe(200)
		const body = (await response.json()) as { lines: { text: string }[] }
		expect(body.lines).toHaveLength(2)
		expect(body.lines[1]?.text).toBe('done')

		// tail with a cursor returns only the new lines + a done flag once terminal.
		const tail = await rpcResult(rpcRequest('runs.tail', { runId, after: 1 }), deps)
		const tailBody = (await tail.json()) as { lines: unknown[]; cursor: number; done: boolean }
		expect(tailBody.lines).toHaveLength(1)
		expect(tailBody.cursor).toBe(2)
	})

	test('getRun 404s an unknown id', async () => {
		const { deps } = makeDeps()
		const response = await rpcResult(rpcRequest('runs.get', { runId: 'nope' }), deps)
		expect(response.status).toBe(404)
	})

	test('cancel marks a running run failed; 409 once terminal, 404 unknown', async () => {
		const { deps } = makeDeps()
		await deps.repositories.registry.createApp({ id: 'a', repoUrl: 'r' })
		await deps.repositories.registry.upsertAppEnv(storedEnvironment('a', 'prod'))
		const runId = uuidv7()
		await deps.repositories.runs.createRun({ id: runId, appId: 'a', env: 'prod', ref: 'main', trigger: 'manual', actor: 'user:test' })
		await fixtureRuns(deps.repositories.runs, makeFakeLock(deps.repositories)).start(runId, logsKey(runId))

		const cancelled = await rpcResult(rpcRequest('runs.cancel', { runId }), deps)
		expect(cancelled.status).toBe(200)
		expect((await cancelled.json() as { status: string }).status).toBe('failed')
		expect((await deps.repositories.runs.getRun(runId))?.status).toBe('failed')

		// A second cancel on the now-terminal run is a 409.
		const again = await rpcResult(rpcRequest('runs.cancel', { runId }), deps)
		expect(again.status).toBe(409)

		// An unknown run is a 404.
		const unknown = await rpcResult(rpcRequest('runs.cancel', { runId: 'nope' }), deps)
		expect(unknown.status).toBe(404)
	})
})

describe('platform-owned names, bounded values, and literal hosts', () => {
	async function seededApp(): Promise<ReturnType<typeof makeDeps>> {
		const made = makeDeps()
		await rpcResult(rpcRequest('apps.create', { id: 'app', repoUrl: 'https://github.com/acme/app' }), made.deps)
		return made
	}

	test('a reserved name is refused on the SECRET surface, exactly as it is on the variable surface', async () => {
		const { deps } = await seededApp()
		for (const name of FRAMEWORK_VARIABLE_NAMES) {
			const refused = await rpcResult(rpcRequest('apps.secrets.put', { appId: 'app', secret: { name, value: 'x' } }), deps)
			expect(`${name}: ${refused.status}`).toBe(`${name}: 400`)
			expect(((await refused.json()) as { error: string }).error).toContain('managed by Fabrika')
		}
		expect(await deps.repositories.registry.listAppSecrets('app')).toEqual([])
	})

	test('a variable or secret value that references a framework-only variable is refused, naming only the reference', async () => {
		const { deps } = await seededApp()
		for (const value of ['${RUNTIME_FABRIKA_PROXY_SECRET}', 'x-${api_FABRIKA_APP_DATABASE_URL}', '${FABRIKA_PROXY_${SUFFIX}}']) {
			const variable = await rpcResult(rpcRequest('apps.variables.put', { appId: 'app', variable: { name: 'COPY', value } }), deps)
			expect(variable.status).toBe(400)
			expect(((await variable.json()) as { error: string }).error).toContain('references the Fabrika-managed variable')
			const secret = await rpcResult(rpcRequest('apps.secrets.put', { appId: 'app', secret: { name: 'COPY', value } }), deps)
			expect(secret.status).toBe(400)
		}
		expect(await deps.repositories.registry.listAppSecrets('app')).toEqual([])
		expect(await deps.repositories.registry.listAppVars('app')).toEqual([])
	})

	test('every name a deploy writes into the managed environment is in the one framework-only list', () => {
		for (const name of [FABRIKA_IAM_ISSUER, FABRIKA_IAM_APP_ID, FABRIKA_RELEASE, ...OPERATIONS_MANAGED_ENVIRONMENT_KEYS]) {
			expect(`${name}: ${isFrameworkVariableName(name)}`).toBe(`${name}: true`)
		}
	})

	test('a written value is sealed in the vault — the row holds only its ref, even when the value looks like a ref', async () => {
		const { deps, sqlite } = await seededApp()
		for (
			const [name, value] of [['API_KEY', 'sk-live-plaintext'], ['LOOKS_LIKE_REF', 'literal:sk-live-plaintext'], [
				'VAULT_LIKE',
				'vault:01a00000-0000-7000-8000-000000000000',
			]]
		) {
			const put = await rpcResult(rpcRequest('apps.secrets.put', { appId: 'app', secret: { name, value } }), deps)
			expect(`${name}: ${put.status}`).toBe(`${name}: 200`)
			expect(await put.text()).not.toContain('sk-live-plaintext')
		}

		const rows = await deps.repositories.registry.listAppSecrets('app')
		expect(rows).toHaveLength(3)
		for (const row of rows) expect(parseVaultRef(row.value_ref)).not.toBeNull()
		expect(rows.some((row) => row.value_ref === 'vault:01a00000-0000-7000-8000-000000000000')).toBe(false)
		expect(JSON.stringify(sqlite.query('SELECT * FROM app_secrets').all())).not.toContain('sk-live-plaintext')
		const vault = await deps.vault?.()
		const stored = rows.find((row) => row.name === 'LOOKS_LIKE_REF')
		expect(stored === undefined ? undefined : await vault?.getSecret(stored.value_ref)).toBe('literal:sk-live-plaintext')
	})

	test('a legacy non-vault row is listed as legacy with no ref, so plaintext it may hold is never echoed', async () => {
		const { deps } = await seededApp()
		await deps.repositories.registry.upsertAppSecret({ appId: 'app', env: null, name: 'OLD', valueRef: 'literal:sk-live-plaintext' })
		await rpcResult(rpcRequest('apps.secrets.put', { appId: 'app', secret: { name: 'NEW', value: 'fresh' } }), deps)

		const listed = await rpcResult(rpcRequest('apps.secrets.list', { appId: 'app' }), deps)
		const body = await listed.text()
		expect(body).not.toContain('sk-live-plaintext')
		const items = (JSON.parse(body) as { items: { name: string; storage: string; valueRef: string | null }[] }).items
		expect(items.find((item) => item.name === 'OLD')).toMatchObject({ storage: 'legacy', valueRef: null })
		const fresh = items.find((item) => item.name === 'NEW')
		expect(fresh?.storage).toBe('vault')
		expect(parseVaultRef(fresh?.valueRef ?? '')).not.toBeNull()
	})

	test('a raw valueRef input is no longer accepted', async () => {
		const { deps } = await seededApp()
		const refused = await rpcResult(rpcRequest('apps.secrets.put', { appId: 'app', secret: { name: 'API_KEY', valueRef: 'literal:x' } }), deps)
		expect(refused.status).toBe(400)
		expect(await deps.repositories.registry.listAppSecrets('app')).toEqual([])
	})

	test('a variable value must be one bounded line', async () => {
		const { deps } = await seededApp()
		const multiline = await rpcResult(
			rpcRequest('apps.variables.put', { appId: 'app', variable: { name: 'TAG', value: 'v1"\n  hostname: evil' } }),
			deps,
		)
		expect(multiline.status).toBe(400)
		expect(((await multiline.json()) as { error: string }).error).toContain('single line')

		expect((await rpcResult(rpcRequest('apps.variables.put', { appId: 'app', variable: { name: 'TAG', value: `v\r1` } }), deps)).status).toBe(400)
		expect((await rpcResult(rpcRequest('apps.variables.put', { appId: 'app', variable: { name: 'TAG', value: 'a'.repeat(4097) } }), deps)).status).toBe(
			400,
		)

		// A YAML 1.1 reader ends a line on NEL/LS/PS and refuses a raw C1 control, so "one line" covers them too.
		for (const character of ['\u0085', '\u2028', '\u2029', '\u0080', '\u009f', '\u007f']) {
			const label = `U+${(character.codePointAt(0) ?? 0).toString(16).padStart(4, '0')}`
			const refused = await rpcResult(
				rpcRequest('apps.variables.put', { appId: 'app', variable: { name: 'TAG', value: `v1${character}  - hostname: evil` } }),
				deps,
			)
			expect(`${label}: ${refused.status}`).toBe(`${label}: 400`)
			expect(`${label}: ${((await refused.json()) as { error: string }).error}`).toContain('single line')
		}

		// The bound itself, a tab, and an ordinary non-ASCII space are accepted.
		expect((await rpcResult(rpcRequest('apps.variables.put', { appId: 'app', variable: { name: 'TAG', value: 'a'.repeat(4096) } }), deps)).status).toBe(
			200,
		)
		expect((await rpcResult(rpcRequest('apps.variables.put', { appId: 'app', variable: { name: 'TAG', value: 'a\tb' } }), deps)).status).toBe(200)
		expect((await rpcResult(rpcRequest('apps.variables.put', { appId: 'app', variable: { name: 'TAG', value: 'a\u00a0b' } }), deps)).status).toBe(200)
	})

	test('@ is reserved in an app id and an environment name, because it joins them into the IAM application id', async () => {
		const { deps } = await seededApp()
		const app = await rpcResult(rpcRequest('apps.create', { id: 'no@tes', repoUrl: 'https://github.com/acme/notes' }), deps)
		expect(app.status).toBe(400)
		expect(((await app.json()) as { error: string }).error).toContain("must not contain '@'")
		const environment = await rpcResult(
			rpcRequest('apps.environments.put', { appId: 'app', env: 'pr@od', environment: registrationEnvelopes() }),
			deps,
		)
		expect(environment.status).toBe(400)
		expect(await deps.repositories.registry.listAppEnvs('app')).toEqual([])
	})

	test('`*` names the all-environments layer, so no new environment takes it; one stored before keeps working', async () => {
		const { deps } = await seededApp()
		const put = await rpcResult(rpcRequest('apps.environments.put', { appId: 'app', env: '*', environment: registrationEnvelopes() }), deps)
		expect(put.status).toBe(400)
		expect(((await put.json()) as { error: string }).error).toContain('all-environments layer')
		const registered = await rpcResult(
			rpcRequest('register', { ...registrationEnvelopes(), id: 'acme', repoUrl: 'https://github.com/acme/app', env: '*' }),
			deps,
		)
		expect(registered.status).toBe(400)
		expect(await deps.repositories.registry.getApp('acme')).toBeNull()
		expect(await deps.repositories.registry.listAppEnvs('app')).toEqual([])

		await deps.repositories.registry.upsertAppEnv({
			appId: 'app',
			env: '*',
			namespaceId: null,
			provider: 'harbor',
			providerTargetJson: JSON.stringify(registrationEnvelopes().target),
			providerArtifactJson: JSON.stringify(registrationEnvelopes().artifact),
		})
		const kept = await rpcResult(
			rpcRequest('apps.environments.put', { appId: 'app', env: '*', environment: { ...registrationEnvelopes(), domain: 'all.example.com' } }),
			deps,
		)
		expect(kept.status).toBe(200)
		expect((await deps.repositories.registry.getAppEnv('app', '*'))?.domain).toBe('all.example.com')
	})

	const BAD_DOMAINS = ['*', '*.apps.example.com', 'apps.example.com:8080', 'https://apps.example.com', 'apps.example.com/x']

	test('a domain must be a literal host the proxy can route on', async () => {
		const { deps } = await seededApp()
		for (const domain of BAD_DOMAINS) {
			const refused = await rpcResult(
				rpcRequest('apps.environments.put', { appId: 'app', env: 'prod', environment: { ...registrationEnvelopes(), domain } }),
				deps,
			)
			expect(`${domain}: ${refused.status}`).toBe(`${domain}: 400`)
			expect(((await refused.json()) as { error: string }).error).toContain('literal hostname')
		}
		expect(
			(await rpcResult(
				rpcRequest('apps.environments.put', { appId: 'app', env: 'prod', environment: { ...registrationEnvelopes(), domain: 'Apps.Example.com' } }),
				deps,
			)).status,
		).toBe(200)
	})

	test('the domain use case independently refuses non-literal hosts', async () => {
		const { deps } = await seededApp()
		const context: RegistryUseCaseContext = {
			repositories: deps.repositories,
			reservedHosts: [],
			provider: deps.provider,
			auth: deps.auth,
			signal: new AbortController().signal,
		}
		for (const domain of BAD_DOMAINS) {
			await expect(putAppEnvUseCase(context, 'app', 'prod', { ...registrationEnvelopes(), domain }))
				.rejects.toMatchObject({ httpStatus: 400 })
			await expect(registerAppUseCase(context, {
				id: `fresh-${BAD_DOMAINS.indexOf(domain)}`,
				repoUrl: 'https://github.com/acme/app',
				env: 'prod',
				domain,
				...registrationEnvelopes(),
			})).rejects.toMatchObject({ httpStatus: 400 })
		}
		expect(await deps.repositories.registry.getAppEnv('app', 'prod')).toBeNull()
		expect(await deps.repositories.registry.getApp('fresh-0')).toBeNull()
	})
})

const CONSOLE_ORIGIN = 'https://control.example.test'

function consoleRequest(headers: Record<string, string> = {}): Request {
	return new Request(`${CONSOLE_ORIGIN}/api/rpc`, { method: 'POST', headers: { Origin: CONSOLE_ORIGIN, 'Sec-Fetch-Site': 'same-origin', ...headers } })
}

describe('the namespace proxy follows the registry', () => {
	interface ProxyRecording {
		synced: string[]
		fail?: string
	}

	/** The default fake provider owns no namespaces; the proxy only exists where they do. */
	const namespacedProvider: ControlProvider = {
		...fakeProvider,
		namespaces: {
			normalize: (namespace) => namespace,
			namespaceResourceClaims: () => ['service:proxy'],
			registrationResourceClaims: (registration) => [`service:${registration.app.id}`],
			provision: (input) => Promise.resolve(input.namespace),
			reconcile: (input) => Promise.resolve(input.namespace),
		},
	}

	// A person in the console: deleting the protected `prod` environment takes one.
	function context(deps: ControlRpcDeps, recording: ProxyRecording): RegistryUseCaseContext {
		return {
			repositories: deps.repositories,
			reservedHosts: [],
			provider: deps.provider,
			auth: deps.auth,
			signal: new AbortController().signal,
			admission: { request: consoleRequest() },
			namespaceProxyChanged: (namespaceId) => {
				recording.synced.push(namespaceId)
				return recording.fail === namespaceId ? Promise.reject(new Error('platform said no')) : Promise.resolve()
			},
		}
	}

	/** One namespace per environment: the claim FK pins `(namespace, provider, env)` together. */
	async function seedNamespaces(deps: ControlRpcDeps): Promise<void> {
		for (const env of ['prod', 'stage']) {
			await deps.repositories.registry.createDeploymentNamespaceWithResourceClaims({
				id: `apps-${env}`,
				env,
				provider: 'harbor',
				exclusiveAppId: null,
				providerTargetJson: JSON.stringify(registrationEnvelopes().target),
				state: 'ready',
			}, ['service:proxy'])
		}
	}

	// Seeded WITHOUT resource claims: the environment a delete can actually remove. `seedClaimedApp` is
	// the other half — the claim's owner FK is `ON DELETE RESTRICT`, so a claimed one is refused.
	async function seedRoutedApp(deps: ControlRpcDeps, appId: string, envs: string[]): Promise<void> {
		await deps.repositories.registry.createApp({ id: appId, repoUrl: `github.com/acme/${appId}` })
		for (const env of envs) {
			await deps.repositories.registry.upsertAppEnv({
				...storedEnvironment(appId, env, { domain: `${appId}-${env}.example.com` }),
				namespaceId: `apps-${env}`,
			})
		}
	}

	/** What a Zerops app environment is: the row plus the resource claims its registration acquired. */
	async function seedClaimedApp(deps: ControlRpcDeps, appId: string, envs: string[]): Promise<void> {
		await deps.repositories.registry.createApp({ id: appId, repoUrl: `github.com/acme/${appId}` })
		for (const env of envs) {
			await deps.repositories.registry.upsertAppEnvWithNamespaceResourceClaims({
				...storedEnvironment(appId, env, { domain: `${appId}-${env}.example.com` }),
				namespaceId: `apps-${env}`,
			}, [`service:${appId}`, `service:${appId}-db`])
		}
	}

	/** A refused delete must audit nothing, so the audit calls are what proves the order. */
	function auditing(base: RegistryUseCaseContext, audited: string[]): RegistryUseCaseContext {
		return {
			...base,
			auth: {
				...base.auth,
				audit: (event) => {
					audited.push(event.action)
					return Promise.resolve()
				},
			},
		}
	}

	test('deleting an app republishes every namespace that routed one of its environments', async () => {
		const { deps } = makeDeps({ provider: namespacedProvider })
		await seedNamespaces(deps)
		await seedRoutedApp(deps, 'notes', ['prod', 'stage'])
		const recording: ProxyRecording = { synced: [] }

		expect(await deleteAppUseCase(context(deps, recording), 'notes')).toEqual({ ok: true })
		expect(recording.synced.sort()).toEqual(['apps-prod', 'apps-stage'])
	})

	test('deleting one environment republishes only the namespace it sat in', async () => {
		const { deps } = makeDeps({ provider: namespacedProvider })
		await seedNamespaces(deps)
		await seedRoutedApp(deps, 'notes', ['prod', 'stage'])
		const recording: ProxyRecording = { synced: [] }

		expect(await deleteAppEnvUseCase(context(deps, recording), 'notes', 'prod')).toEqual({ ok: true, released: [] })
		expect(recording.synced).toEqual(['apps-prod'])
	})

	/** A provider that deletes something of each environment it is asked about, and records the asks. */
	function removingProvider(asked: string[], answer: (env: string) => Promise<ProviderEnvironmentRemoval>): ControlProvider {
		return {
			...namespacedProvider,
			removeEnvironment: ({ environment, check }) => {
				asked.push(`${check === true ? 'check:' : ''}${environment.appId}/${environment.env}`)
				return answer(check === true ? `check:${environment.env}` : environment.env)
			},
		}
	}

	test('deleting an environment removes what the provider deletes of it first, and names what it deleted and what it left', async () => {
		const asked: string[] = []
		const { deps } = makeDeps({
			provider: removingProvider(asked, () => Promise.resolve({ state: 'removed', removed: ['the config `c`'], kept: ['the schema `s`'] })),
		})
		await seedNamespaces(deps)
		await seedRoutedApp(deps, 'notes', ['prod', 'stage'])
		const recording: ProxyRecording = { synced: [] }

		expect(await deleteAppEnvUseCase(context(deps, recording), 'notes', 'prod')).toEqual({
			ok: true,
			released: [],
			removed: ['app env notes/prod: the config `c`'],
			kept: ['app env notes/prod: the schema `s`'],
		})
		expect(asked).toEqual(['check:notes/prod', 'notes/prod'])
		expect(await deleteAppUseCase(context(deps, recording), 'notes')).toEqual({
			ok: true,
			removed: ['app env notes/stage: the config `c`'],
			kept: ['app env notes/stage: the schema `s`'],
		})
		expect(asked).toEqual(['check:notes/prod', 'notes/prod', 'check:notes/stage', 'notes/stage'])
	})

	test('a provider that removed nothing adds no lines', async () => {
		const { deps } = makeDeps({ provider: removingProvider([], () => Promise.resolve({ state: 'removed', removed: [], kept: [] })) })
		await seedNamespaces(deps)
		await seedRoutedApp(deps, 'notes', ['prod'])
		expect(await deleteAppEnvUseCase(context(deps, { synced: [] }), 'notes', 'prod')).toEqual({ ok: true, released: [] })
	})

	test('an environment the provider still runs, or a removal that fails, is refused and stays registered for a retry', async () => {
		const audited: string[] = []
		const running = makeDeps({
			provider: removingProvider(
				[],
				(env) => Promise.resolve({ state: 'running', running: `the Worker \`notes-${env.replace('check:', '')}\` still runs` }),
			),
		}).deps
		await seedNamespaces(running)
		await seedRoutedApp(running, 'notes', ['prod', 'stage'])
		const refusedEnv = deleteAppEnvUseCase(auditing(context(running, { synced: [] }), audited), 'notes', 'prod')
		await expect(refusedEnv).rejects.toMatchObject({ httpStatus: 409 })
		await expect(refusedEnv).rejects.toThrow('the Worker `notes-prod` still runs; nothing was deleted')
		await expect(deleteAppUseCase(auditing(context(running, { synced: [] }), audited), 'notes')).rejects.toMatchObject({ httpStatus: 409 })
		expect(await running.repositories.registry.listAppEnvs('notes')).toHaveLength(2)

		const failing = makeDeps({ provider: removingProvider([], () => Promise.reject(new Error('cloudflare: deleting answered 500 (codes 1000)'))) })
			.deps
		await seedNamespaces(failing)
		await seedRoutedApp(failing, 'notes', ['prod'])
		const failed = deleteAppEnvUseCase(auditing(context(failing, { synced: [] }), audited), 'notes', 'prod')
		await expect(failed).rejects.toMatchObject({ httpStatus: 502 })
		await expect(failed).rejects.toThrow('cloudflare: deleting answered 500 (codes 1000)')
		expect(await failing.repositories.registry.getAppEnv('notes', 'prod')).not.toBeNull()
		expect(audited).toEqual([])
	})

	test("an application's delete asks every environment whether it still runs before it removes any", async () => {
		const asked: string[] = []
		const { deps } = makeDeps({
			provider: removingProvider(asked, (env) =>
				Promise.resolve(
					env.endsWith('stage')
						? { state: 'running', running: 'the Worker `notes-stage` still runs' }
						: { state: 'removed', removed: env.startsWith('check:') ? [] : ['the config `c`'], kept: [] },
				)),
		})
		await seedNamespaces(deps)
		await seedRoutedApp(deps, 'notes', ['prod', 'stage'])
		const refused = deleteAppUseCase(context(deps, { synced: [] }), 'notes')
		await expect(refused).rejects.toMatchObject({ httpStatus: 409 })
		await expect(refused).rejects.toThrow('app env notes/stage: the Worker `notes-stage` still runs; nothing was deleted')
		// prod was only checked: nothing of it was removed before stage refused.
		expect(asked.filter((ask) => !ask.startsWith('check:'))).toEqual([])
		expect(await deps.repositories.registry.listAppEnvs('notes')).toHaveLength(2)
	})

	test('a refusal after another environment was removed (a Worker deployed in between) names what was removed', async () => {
		const asked: string[] = []
		const { deps } = makeDeps({
			provider: removingProvider(asked, (env) =>
				Promise.resolve(
					env === 'stage'
						? { state: 'running', running: 'the Worker `notes-stage` still runs' }
						: { state: 'removed', removed: env.startsWith('check:') ? [] : ['the config `c`'], kept: [] },
				)),
		})
		await seedNamespaces(deps)
		await seedRoutedApp(deps, 'notes', ['prod', 'stage'])
		const refused = deleteAppUseCase(context(deps, { synced: [] }), 'notes')
		await expect(refused).rejects.toMatchObject({ httpStatus: 409 })
		await expect(refused).rejects.toThrow(
			'app env notes/stage: the Worker `notes-stage` still runs; nothing was deleted in Control, while the provider already removed app env notes/prod: the config `c`, which a retry does not need again',
		)
		expect(asked).toEqual(['check:notes/prod', 'check:notes/stage', 'notes/prod', 'notes/stage'])
		expect(await deps.repositories.registry.listAppEnvs('notes')).toHaveLength(2)
	})

	test('a lease lost during the provider call is 409, not a failure of the provider', async () => {
		const lease = new AbortController()
		const { deps } = makeDeps({
			provider: removingProvider([], () => {
				lease.abort()
				return Promise.reject(new Error('This operation was aborted'))
			}),
		})
		await seedNamespaces(deps)
		await seedRoutedApp(deps, 'notes', ['prod'])
		const c = context(deps, { synced: [] })
		const remove = c.provider.removeEnvironment?.bind(c.provider)
		const row = await deps.repositories.registry.getAppEnv('notes', 'prod')
		if (remove === undefined || row === null) throw new Error('no provider removal')
		const lost = removeUnderLeases(c, remove, [row], [lease.signal])
		await expect(lost).rejects.toMatchObject({ httpStatus: 409 })
		await expect(lost).rejects.toThrow(
			'the lease on the environments was lost while the provider removed what it holds of app env notes/prod; nothing was deleted, retry',
		)
	})

	test('a removal is not asked while a run holds the environment', async () => {
		const asked: string[] = []
		const { deps, sqlite } = makeDeps({
			provider: removingProvider(asked, () => Promise.resolve({ state: 'removed', removed: ['the config `c`'], kept: [] })),
		})
		await seedNamespaces(deps)
		await seedRoutedApp(deps, 'notes', ['prod'])
		sqlite.query('INSERT INTO deploy_locks (lock_key, holder, expires_at) VALUES (?, ?, ?)').run('notes:prod', 'run-1', Date.now() + 60_000)

		await expect(deleteAppEnvUseCase(context(deps, { synced: [] }), 'notes', 'prod')).rejects.toMatchObject({ httpStatus: 409 })
		await expect(deleteAppUseCase(context(deps, { synced: [] }), 'notes')).rejects.toMatchObject({ httpStatus: 409 })
		expect(asked).toEqual([])
	})

	test("a removal holds the environments' run leases from the provider call until the registry delete commits", async () => {
		const held: boolean[] = []
		const { deps, sqlite } = makeDeps({
			provider: removingProvider([], (env) => {
				// A deploy that starts during the call cannot take the environment: the removal holds its lease.
				const row = sqlite.query('SELECT holder FROM deploy_locks WHERE lock_key = ? AND expires_at > ?').get(
					`notes:${env.replace('check:', '')}`,
					Date.now(),
				)
				held.push(row !== null)
				return Promise.resolve({ state: 'removed', removed: ['the config `c`'], kept: [] })
			}),
		})
		await seedNamespaces(deps)
		await seedRoutedApp(deps, 'notes', ['prod', 'stage'])
		// A run that tries to take an environment between the removal and the delete finds it held, so it cannot deploy
		// an environment whose registry row is about to go.
		const registry = deps.repositories.registry
		const locks = registry.namespaceLocks()
		const raced: boolean[] = []
		const race = async (envs: readonly string[]) => {
			for (const env of envs) raced.push(await locks.acquire(`notes:${env}`, `run-${env}`, 60_000))
		}
		const deleteEnv = registry.deleteAppEnvReleasingClaims.bind(registry)
		registry.deleteAppEnvReleasingClaims = async (...args) => {
			await race([args[1]])
			return deleteEnv(...args)
		}
		const deleteApp = registry.deleteAppReleasingClaims.bind(registry)
		registry.deleteAppReleasingClaims = async (...args) => {
			await race(['stage'])
			return deleteApp(...args)
		}
		expect(await deleteAppEnvUseCase(context(deps, { synced: [] }), 'notes', 'prod')).toMatchObject({
			ok: true,
			removed: ['app env notes/prod: the config `c`'],
		})
		expect(await deleteAppUseCase(context(deps, { synced: [] }), 'notes')).toMatchObject({ ok: true })
		expect({ held, raced }).toEqual({ held: [true, true, true, true], raced: [false, false] })
		expect(await registry.listAppEnvs('notes')).toEqual([])
		// The delete took the leases over and removed them: nothing is left held.
		expect(sqlite.query('SELECT lock_key FROM deploy_locks WHERE lock_key LIKE ?').all('notes:%')).toEqual([])
	})

	test('a removal on a provider with resource claims hands its run leases to the claim release, which deletes under them', async () => {
		const base = removingProvider([], () => Promise.resolve({ state: 'removed', removed: ['the config `c`'], kept: [] }))
		const namespaces = base.namespaces
		if (namespaces === undefined) throw new Error('no namespace capabilities')
		const { deps, sqlite } = makeDeps({
			provider: {
				...base,
				namespaces: {
					...namespaces,
					claimedResources: ({ resourceKeys }) => Promise.resolve(resourceKeys.map((resourceKey) => ({ resourceKey, exists: false }))),
				},
			},
		})
		await seedNamespaces(deps)
		await seedClaimedApp(deps, 'notes', ['prod', 'stage'])
		const registry = deps.repositories.registry
		const raced: boolean[] = []
		const deleteEnv = registry.deleteAppEnvReleasingClaims.bind(registry)
		registry.deleteAppEnvReleasingClaims = async (...args) => {
			raced.push(await registry.namespaceLocks().acquire('notes:prod', 'run-prod', 60_000))
			return deleteEnv(...args)
		}
		expect(await deleteAppEnvUseCase(context(deps, { synced: [] }), 'notes', 'prod')).toMatchObject({
			ok: true,
			released: [{ namespaceId: 'apps-prod', resourceKeys: ['service:notes', 'service:notes-db'] }],
			removed: ['app env notes/prod: the config `c`'],
		})
		expect(await deleteAppUseCase(context(deps, { synced: [] }), 'notes')).toMatchObject({ ok: true, removed: ['app env notes/stage: the config `c`'] })
		expect(raced).toEqual([false])
		expect(await registry.getApp('notes')).toBeNull()
		expect(sqlite.query('SELECT lock_key FROM deploy_locks WHERE lock_key LIKE ?').all('notes:%')).toEqual([])
	})

	test('a lease lost after the removal and before the delete is 409, and names what the provider removed', async () => {
		const { deps, sqlite } = makeDeps({
			provider: removingProvider([], () => Promise.resolve({ state: 'removed', removed: ['the config `c`'], kept: [] })),
		})
		await seedNamespaces(deps)
		await seedRoutedApp(deps, 'notes', ['prod'])
		const registry = deps.repositories.registry
		const deleteEnv = registry.deleteAppEnvReleasingClaims.bind(registry)
		registry.deleteAppEnvReleasingClaims = async (...args) => {
			// Another holder took the expired lease: the fence no longer matches, and the delete does not apply.
			sqlite.query('UPDATE deploy_locks SET holder = ? WHERE lock_key = ?').run('run-late', 'notes:prod')
			return deleteEnv(...args)
		}
		const refused = deleteAppEnvUseCase(context(deps, { synced: [] }), 'notes', 'prod')
		await expect(refused).rejects.toMatchObject({ httpStatus: 409 })
		await expect(refused).rejects.toThrow(
			'app env notes/prod changed while the request ran; nothing was released or deleted, retry (in Control; the provider already removed app env notes/prod: the config `c`, which a retry does not need again)',
		)
		expect(await registry.getAppEnv('notes', 'prod')).not.toBeNull()
	})

	test("a refusal of an application's registry delete after the removal names what the provider removed", async () => {
		const { deps, sqlite } = makeDeps({
			provider: removingProvider(
				[],
				(env) => Promise.resolve({ state: 'removed', removed: env.startsWith('check:') ? [] : ['the config `c`'], kept: [] }),
			),
		})
		await seedNamespaces(deps)
		await seedRoutedApp(deps, 'notes', ['prod'])
		const registry = deps.repositories.registry
		const deleteApp = registry.deleteAppReleasingClaims.bind(registry)
		registry.deleteAppReleasingClaims = async (...args) => {
			sqlite.query('UPDATE deploy_locks SET holder = ? WHERE lock_key = ?').run('run-late', 'notes:prod')
			return deleteApp(...args)
		}
		const refused = deleteAppUseCase(context(deps, { synced: [] }), 'notes')
		await expect(refused).rejects.toMatchObject({ httpStatus: 409 })
		await expect(refused).rejects.toThrow(
			'app notes changed while the request ran; nothing was released or deleted, retry (in Control; the provider already removed app env notes/prod: the config `c`, which a retry does not need again)',
		)
		expect(await registry.getApp('notes')).not.toBeNull()
	})

	test('a removal is not asked while a run its holder left is still running', async () => {
		const asked: string[] = []
		const { deps, sqlite } = makeDeps({
			provider: removingProvider(asked, () => Promise.resolve({ state: 'removed', removed: ['the config `c`'], kept: [] })),
		})
		await seedNamespaces(deps)
		await seedRoutedApp(deps, 'notes', ['prod'])
		const id = uuidv7()
		await deps.repositories.runs.createRun({ id, appId: 'notes', env: 'prod', ref: 'main', trigger: 'manual', actor: 'user:test' })
		sqlite.query('UPDATE runs SET status = ? WHERE id = ?').run('running', id)

		const refused = deleteAppEnvUseCase(context(deps, { synced: [] }), 'notes', 'prod')
		await expect(refused).rejects.toMatchObject({ httpStatus: 409 })
		await expect(refused).rejects.toThrow('a deployment of app env notes/prod is running; nothing was deleted, retry')
		// Only asked whether it still runs and whether the provider holds anything of it: nothing was removed.
		expect(asked).toEqual(['check:notes/prod'])
		// Refused, it holds nothing: the lease it took is released.
		expect(sqlite.query('SELECT holder FROM deploy_locks WHERE lock_key = ? AND expires_at > ?').get('notes:prod', Date.now())).toBeNull()
	})

	test('an environment the provider holds nothing of is deleted while a run its holder left is still running, as before', async () => {
		const asked: string[] = []
		const { deps, sqlite } = makeDeps({ provider: removingProvider(asked, () => Promise.resolve({ state: 'none' })) })
		await seedNamespaces(deps)
		await seedRoutedApp(deps, 'notes', ['prod', 'stage'])
		for (const env of ['prod', 'stage']) {
			const id = uuidv7()
			await deps.repositories.runs.createRun({ id, appId: 'notes', env, ref: 'main', trigger: 'manual', actor: 'user:test' })
			sqlite.query('UPDATE runs SET status = ? WHERE id = ?').run('running', id)
		}
		expect(await deleteAppEnvUseCase(context(deps, { synced: [] }), 'notes', 'prod')).toEqual({ ok: true, released: [] })
		expect(await deleteAppUseCase(context(deps, { synced: [] }), 'notes')).toEqual({ ok: true })
		expect(asked).toEqual(['check:notes/prod', 'check:notes/stage'])
		expect(await deps.repositories.registry.getApp('notes')).toBeNull()
	})

	test('a failed republish is reported, and the registry change stands', async () => {
		const { deps } = makeDeps({ provider: namespacedProvider })
		await seedNamespaces(deps)
		await seedRoutedApp(deps, 'notes', ['prod'])
		const recording: ProxyRecording = { synced: [], fail: 'apps-prod' }

		await expect(deleteAppUseCase(context(deps, recording), 'notes')).rejects.toMatchObject({ httpStatus: 502 })
		expect(await deps.repositories.registry.getApp('notes')).toBeNull()
	})

	test('moving an environment republishes the namespace that loses it AND the one that gains it', async () => {
		const { deps } = makeDeps({ provider: namespacedProvider })
		await seedNamespaces(deps)
		// A second `prod` namespace, so the move is between two proxies rather than across environments.
		await deps.repositories.registry.createDeploymentNamespaceWithResourceClaims({
			id: 'spare-prod',
			env: 'prod',
			provider: 'harbor',
			exclusiveAppId: null,
			providerTargetJson: JSON.stringify(registrationEnvelopes().target),
			state: 'ready',
		}, ['service:proxy'])
		await seedRoutedApp(deps, 'notes', ['prod'])
		const recording: ProxyRecording = { synced: [] }

		await putAppEnvUseCase(context(deps, recording), 'notes', 'prod', {
			...registrationEnvelopes(),
			domain: 'notes-prod.example.com',
			namespaceId: 'spare-prod',
		})

		expect(recording.synced.sort()).toEqual(['apps-prod', 'spare-prod'])
		expect((await deps.repositories.registry.getAppEnv('notes', 'prod'))?.namespace_id).toBe('spare-prod')
	})

	test('a rewritten artifact republishes too — the manifest carries its upstream and gates', async () => {
		const { deps } = makeDeps({ provider: namespacedProvider })
		await seedNamespaces(deps)
		await seedRoutedApp(deps, 'notes', ['prod'])
		const recording: ProxyRecording = { synced: [] }

		await putAppEnvUseCase(context(deps, recording), 'notes', 'prod', {
			target: registrationEnvelopes().target,
			artifact: { provider: 'harbor', version: 1, payload: { image: 'registry.example/app:v2' } },
			domain: 'notes-prod.example.com',
			namespaceId: 'apps-prod',
		})

		expect(recording.synced).toEqual(['apps-prod'])
	})

	test('every affected proxy is attempted, and the failures are reported together', async () => {
		const { deps } = makeDeps({ provider: namespacedProvider })
		await seedNamespaces(deps)
		await seedRoutedApp(deps, 'notes', ['prod', 'stage'])
		const recording: ProxyRecording = { synced: [], fail: 'apps-prod' }

		await expect(deleteAppUseCase(context(deps, recording), 'notes')).rejects.toMatchObject({ httpStatus: 502 })
		// The second namespace is still republished even though the first refused.
		expect(recording.synced.sort()).toEqual(['apps-prod', 'apps-stage'])
	})

	test('deleting an app its resource claims hold, on a provider that cannot read them back, is refused naming every namespace and key', async () => {
		const { deps } = makeDeps({ provider: namespacedProvider })
		await seedNamespaces(deps)
		await seedClaimedApp(deps, 'notes', ['prod', 'stage'])
		const recording: ProxyRecording = { synced: [] }
		const audited: string[] = []

		await expect(deleteAppUseCase(auditing(context(deps, recording), audited), 'notes')).rejects.toMatchObject({
			httpStatus: 409,
			message: 'app notes still holds deployment namespace resource claims: '
				+ 'apps-prod (service:notes, service:notes-db), apps-stage (service:notes, service:notes-db); '
				+ 'provider harbor cannot confirm that a claimed resource is gone, so it releases no claim',
		})
		expect(await deps.repositories.registry.getApp('notes')).not.toBeNull()
		expect(recording.synced).toEqual([])
		expect(audited).toEqual([])
	})

	test('deleting one environment its resource claims hold, on a provider that cannot read them back, is refused naming only that namespace', async () => {
		const { deps } = makeDeps({ provider: namespacedProvider })
		await seedNamespaces(deps)
		await seedClaimedApp(deps, 'notes', ['prod', 'stage'])
		const recording: ProxyRecording = { synced: [] }
		const audited: string[] = []

		await expect(deleteAppEnvUseCase(auditing(context(deps, recording), audited), 'notes', 'prod')).rejects.toMatchObject({
			httpStatus: 409,
			message: 'app env notes/prod still holds deployment namespace resource claims: apps-prod (service:notes, service:notes-db); '
				+ 'provider harbor cannot confirm that a claimed resource is gone, so it releases no claim',
		})
		expect(await deps.repositories.registry.getAppEnv('notes', 'prod')).not.toBeNull()
		expect(recording.synced).toEqual([])
		expect(audited).toEqual([])
	})

	test('the refusal leaves the unclaimed paths alone: an environment deletes, a missing app is 404', async () => {
		const { deps } = makeDeps({ provider: namespacedProvider })
		await seedNamespaces(deps)
		await seedRoutedApp(deps, 'notes', ['prod', 'stage'])
		const recording: ProxyRecording = { synced: [] }

		expect(await deleteAppEnvUseCase(context(deps, recording), 'notes', 'prod')).toEqual({ ok: true, released: [] })
		expect(await deleteAppUseCase(context(deps, recording), 'notes')).toEqual({ ok: true })
		await expect(deleteAppUseCase(context(deps, recording), 'ghost')).rejects.toMatchObject({ httpStatus: 404 })
	})

	test('a renamed host republishes; an edit the manifest does not read republishes nothing', async () => {
		const { deps } = makeDeps({ provider: namespacedProvider })
		await seedNamespaces(deps)
		await seedRoutedApp(deps, 'notes', ['prod'])
		const recording: ProxyRecording = { synced: [] }
		const environment = { ...registrationEnvelopes(), namespaceId: 'apps-prod' }

		await putAppEnvUseCase(context(deps, recording), 'notes', 'prod', { ...environment, domain: 'renamed.example.com' })
		expect(recording.synced).toEqual(['apps-prod'])

		recording.synced.length = 0
		await putAppEnvUseCase(context(deps, recording), 'notes', 'prod', {
			...environment,
			domain: 'renamed.example.com',
			triggerRef: 'refs/tags/v*',
		})
		expect(recording.synced).toEqual([])
	})

	test('a changed cross-origin list republishes; a put that keeps or repeats it republishes nothing', async () => {
		const { deps } = makeDeps({ provider: namespacedProvider })
		await seedNamespaces(deps)
		await seedRoutedApp(deps, 'notes', ['prod'])
		const recording: ProxyRecording = { synced: [] }
		const environment = { ...registrationEnvelopes(), namespaceId: 'apps-prod', domain: 'notes-prod.example.com' }

		await putAppEnvUseCase(context(deps, recording), 'notes', 'prod', { ...environment, crossOrigins: ['https://partner.example.org'] })
		expect(recording.synced).toEqual(['apps-prod'])

		recording.synced.length = 0
		await putAppEnvUseCase(context(deps, recording), 'notes', 'prod', environment)
		await putAppEnvUseCase(context(deps, recording), 'notes', 'prod', { ...environment, crossOrigins: ['https://partner.example.org'] })
		expect(recording.synced).toEqual([])

		await putAppEnvUseCase(context(deps, recording), 'notes', 'prod', { ...environment, crossOrigins: [] })
		expect(recording.synced).toEqual(['apps-prod'])
	})
})

describe('provider registration normalization errors', () => {
	const envelope: ProviderEnvelope = { provider: 'harbor', version: 1, payload: {} }
	const app = { id: 'app', source: { repoUrl: 'github.com/acme/app', ref: 'main' } }
	const environment = { appId: 'app', env: 'prod', target: envelope, artifact: envelope }
	const throwing = (cause: unknown): ControlProvider => ({
		id: 'harbor',
		normalizeRegistration: () => {
			throw cause
		},
		deploy: () => Promise.resolve({ state: 'succeeded' }),
	})

	test('a structural provider error keeps its own status', () => {
		expect(() => normalizeRegistration(throwing(new ConflictError('already claimed')), app, environment)).toThrow(
			expect.objectContaining({ httpStatus: 409, type: 'conflict', message: 'already claimed' }),
		)
	})

	test('any other provider error becomes a 400 with its message', () => {
		expect(() => normalizeRegistration(throwing(new Error('bad target')), app, environment)).toThrow(
			expect.objectContaining({ httpStatus: 400, type: 'bad_request', message: 'bad target' }),
		)
	})
})

describe('trigger refs are stored in their full form', () => {
	const put = (deps: ControlRpcDeps, env: string, triggerRef: string | null) =>
		rpcResult(rpcRequest('apps.environments.put', { appId: 'app', env, environment: { ...registrationEnvelopes(), triggerRef } }), deps)

	async function withApp(): Promise<ReturnType<typeof makeDeps>> {
		const made = makeDeps()
		await rpcResult(rpcRequest('apps.create', { id: 'app', repoUrl: 'https://github.com/acme/app' }), made.deps)
		return made
	}

	test('put stores a bare branch name as refs/heads/<name> and keeps a full ref or a tag glob as it is', async () => {
		const { deps } = await withApp()
		const cases: [string, string, string][] = [
			['prod', 'deploy/prod', 'refs/heads/deploy/prod'],
			['main', 'refs/heads/main', 'refs/heads/main'],
			['release', 'refs/tags/v*', 'refs/tags/v*'],
			['pinned', 'refs/tags/v1.2.0', 'refs/tags/v1.2.0'],
			['family', 'release/*', 'refs/heads/release/*'],
		]
		for (const [env, requested, stored] of cases) {
			const response = await put(deps, env, requested)
			expect(response.status).toBe(200)
			expect(await response.json()).toMatchObject({ env, triggerRef: stored })
			expect((await deps.repositories.registry.getAppEnv('app', env))?.trigger_ref).toBe(stored)
		}
		expect((await put(deps, 'manual', null)).status).toBe(200)
		expect((await deps.repositories.registry.getAppEnv('app', 'manual'))?.trigger_ref).toBeNull()
	})

	test('register stores a bare branch name as refs/heads/<name>', async () => {
		const { deps } = makeDeps()
		const response = await rpcResult(
			rpcRequest('register', { ...registrationEnvelopes(), id: 'acme', repoUrl: 'https://github.com/acme/app', env: 'prod', triggerRef: 'deploy/prod' }),
			deps,
		)
		expect(response.status).toBe(200)
		expect((await deps.repositories.registry.getAppEnv('acme', 'prod'))?.trigger_ref).toBe('refs/heads/deploy/prod')
	})

	test('a value that is no git ref is a 400 naming the accepted forms, and nothing is written', async () => {
		const { deps } = await withApp()
		for (const invalid of ['', ' ', 'refs/', 'refs/heads/', 'refs/heads', 'deploy prod', ' main', 'a//b', '/main', 'main/', 'main\n']) {
			const response = await put(deps, 'prod', invalid)
			expect(response.status).toBe(400)
			expect(await response.json()).toMatchObject({
				error: expect.stringContaining('refs/heads/<branch>, refs/tags/<tag>, or a * glob such as refs/tags/v*'),
			})
		}
		expect(await deps.repositories.registry.getAppEnv('app', 'prod')).toBeNull()
		const registered = await rpcResult(
			rpcRequest('register', { ...registrationEnvelopes(), id: 'acme', repoUrl: 'https://github.com/acme/app', env: 'prod', triggerRef: 'refs/' }),
			deps,
		)
		expect(registered.status).toBe(400)
		expect(await deps.repositories.registry.getApp('acme')).toBeNull()
	})

	test('a trigger ref under the workspace branches is a 400; one stored earlier still lists', async () => {
		const { deps } = await withApp()
		for (const workspace of ['fabrika/0190a1b2', 'refs/heads/fabrika/0190a1b2', 'refs/heads/fabrika/*', 'fabrika/*']) {
			const response = await put(deps, 'stage', workspace)
			expect(response.status).toBe(400)
			expect(await response.json()).toMatchObject({ error: expect.stringContaining('deploy only through deploy_stage') })
		}
		expect(await deps.repositories.registry.getAppEnv('app', 'stage')).toBeNull()
		// A glob that only reaches into the namespace is accepted: `refMatches` never lets it match a workspace branch.
		expect((await put(deps, 'preview', 'refs/heads/*')).status).toBe(200)

		// The webhook and the poller skip such a row (webhook.test.ts, poll.test.ts); reading it is unchanged.
		await deps.repositories.registry.upsertAppEnv(storedEnvironment('app', 'stage', { triggerRef: 'refs/heads/fabrika/*' }))
		const listed = await rpcResult(rpcRequest('apps.environments.list', { appId: 'app' }), deps)
		expect(listed.status).toBe(200)
		expect(await listed.json()).toMatchObject({
			items: expect.arrayContaining([expect.objectContaining({ env: 'stage', triggerRef: 'refs/heads/fabrika/*' })]),
		})
	})

	test('a bare name and its full ref are the same trigger ref, so a second environment cannot take either', async () => {
		const { deps } = await withApp()
		expect((await put(deps, 'prod', 'deploy/prod')).status).toBe(200)

		for (const spelling of ['deploy/prod', 'refs/heads/deploy/prod']) {
			const refused = await put(deps, 'stage', spelling)
			expect(refused.status).toBe(409)
			expect(await refused.json()).toMatchObject({
				error: 'trigger ref refs/heads/deploy/prod is already used by environment prod of app app; each environment of an app needs its own trigger ref',
			})
		}
		expect(await deps.repositories.registry.getAppEnv('app', 'stage')).toBeNull()
		expect((await put(deps, 'prod', 'refs/heads/deploy/prod')).status).toBe(200)
	})

	test('a manual deploy without a ref deploys the stored full ref of a bare registration', async () => {
		const { deps, queue } = await withApp()
		expect((await put(deps, 'prod', 'deploy/prod')).status).toBe(200)

		const response = await rpcResult(rpcRequest('deploy', { appId: 'app', env: 'prod' }), deps)

		expect(response.status).toBe(200)
		expect(await response.json()).toMatchObject({ appId: 'app', env: 'prod', ref: 'refs/heads/deploy/prod', trigger: 'manual' })
		expect(queue).toHaveLength(1)
	})

	test('a push to the branch of a bare registration triggers a run', async () => {
		const { deps, sqlite } = makeDeps()
		const secret = 'canonical-webhook-secret'
		insertSourceConnection(sqlite, 'connection-a', 'acme', 42)
		await deps.repositories.registry.createApp({
			id: 'app',
			repoUrl: 'github.com/acme/app',
			githubConnectionId: 'connection-a',
			githubInstallationId: 42,
		})
		expect((await put(deps, 'prod', 'deploy/prod')).status).toBe(200)
		const sent: (DeployJobMessage | PullRequestAccessJobMessage)[] = []

		const response = await handleWebhook(
			await pushWebhookRequest({
				ref: 'refs/heads/deploy/prod',
				cloneUrl: 'https://github.com/acme/app.git',
				after: 'sha-1',
				installationId: 42,
				secret,
			}),
			{
				repositories: deps.repositories,
				verifier: new ConnectionWebhookVerifier({ getSecret: () => Promise.resolve(secret) }),
				queue: {
					send(message) {
						sent.push(message)
						return Promise.resolve()
					},
				},
				connectionId: 'connection-a',
			},
		)

		expect(response.status).toBe(200)
		expect(sent).toHaveLength(1)
		const [message] = sent
		if (message === undefined || message.kind !== undefined) throw new Error('no deploy was enqueued')
		expect(await deps.repositories.runs.getRun(message.runId)).toMatchObject({ env: 'prod', ref: 'refs/heads/deploy/prod', trigger: 'webhook' })
	})
})

describe('onboarding from a repository', () => {
	const repository = (name: string, extra: { archived?: boolean; defaultBranch?: string } = {}) => ({
		owner: 'acme',
		name,
		private: true,
		archived: extra.archived ?? false,
		defaultBranch: extra.defaultBranch ?? 'main',
	})

	test("lists each connection's repositories, marks every app registered from one, and reports a failed installation on its own", async () => {
		const { deps, sqlite } = makeDeps({ provider: zeropsProvider })
		insertSourceConnection(sqlite, 'connection-acme', 'Acme', 101)
		insertSourceConnection(sqlite, 'connection-beta', 'Beta', 202)
		await rpcResult(rpcRequest('apps.create', { id: 'shop', repoUrl: 'https://github.com/acme/Storefront' }), deps)
		await rpcResult(rpcRequest('apps.create', { id: 'shop-api', repoUrl: 'https://github.com/acme/storefront' }), deps)
		const asked: Array<{ connectionId: string; installationId: number; accountLogin: string; credentialRef: string }> = []
		const source: SourceConnectionPort = {
			...unusedSourceConnection('zerops'),
			listRepositories: (input) => {
				asked.push({
					connectionId: input.connectionId,
					installationId: input.installationId,
					accountLogin: input.accountLogin,
					credentialRef: input.credentialRef,
				})
				return input.connectionId === 'connection-beta'
					? Promise.reject(new SourceFailure('credentials_invalid', 'credentials'))
					: Promise.resolve({
						repositories: [repository('wiki', { archived: true }), repository('storefront', { defaultBranch: 'master' }), repository('api')],
						truncated: true,
					})
			},
		}
		const context = {
			repositories: deps.repositories,
			reservedHosts: [],
			provider: deps.provider,
			auth: deps.auth,
			signal: new AbortController().signal,
			source,
		}

		const listed = await listOnboardingRepositoriesUseCase(context)

		expect(asked).toEqual([
			{ connectionId: 'connection-acme', installationId: 101, accountLogin: 'acme', credentialRef: 'vault:connection-acme-credential' },
			{ connectionId: 'connection-beta', installationId: 202, accountLogin: 'beta', credentialRef: 'vault:connection-beta-credential' },
		])
		const [acme, beta] = listed.connections
		expect(acme).toMatchObject({ connectionId: 'connection-acme', owner: 'acme', truncated: true, error: null })
		expect(acme?.repositories.map((r) => [r.name, r.appIds, r.defaultBranch])).toEqual([
			['api', [], 'main'],
			['storefront', ['shop', 'shop-api'], 'master'],
			['wiki', [], 'main'],
		])
		expect(acme?.repositories[0]?.repoUrl).toBe('https://github.com/acme/api')
		expect(beta).toEqual({
			connectionId: 'connection-beta',
			owner: 'beta',
			repositories: [],
			truncated: false,
			error: "GitHub refused this connection's App key or installation: reconcile the connection in Settings → Source",
		})
	})

	test('a connection whose stored state cannot be read is listed with its repair, never dropped', async () => {
		const { deps, sqlite } = makeDeps({ provider: zeropsProvider })
		insertSourceConnection(sqlite, 'connection-broken', 'Broken', 303)
		sqlite.query("UPDATE github_source_connections_keyed SET verified_repositories_json = 'not json' WHERE connection_id = 'connection-broken'").run()
		const listed = await listOnboardingRepositoriesUseCase({
			repositories: deps.repositories,
			reservedHosts: [],
			provider: deps.provider,
			auth: deps.auth,
			signal: new AbortController().signal,
			source: unusedSourceConnection('zerops'),
		})
		expect(listed.connections).toEqual([{
			connectionId: 'connection-broken',
			owner: 'connection connection-broken',
			repositories: [],
			truncated: false,
			error: 'Control cannot read this connection: repair it in Settings → Source',
		}])
	})

	test('a suspended or uninstalled installation is listed with its repair, without asking GitHub', async () => {
		const { deps, sqlite } = makeDeps({ provider: zeropsProvider })
		insertSourceConnection(sqlite, 'connection-gone', 'Gone', 404)
		insertSourceConnection(sqlite, 'connection-held', 'Held', 405)
		sqlite.query("UPDATE github_source_connections_keyed SET installation_state = 'deleted' WHERE connection_id = 'connection-gone'").run()
		sqlite.query("UPDATE github_source_connections_keyed SET installation_state = 'suspended' WHERE connection_id = 'connection-held'").run()
		const listed = await listOnboardingRepositoriesUseCase({
			repositories: deps.repositories,
			reservedHosts: [],
			provider: deps.provider,
			auth: deps.auth,
			signal: new AbortController().signal,
			source: unusedSourceConnection('zerops'),
		})
		expect(listed.connections).toEqual([
			{
				connectionId: 'connection-gone',
				owner: 'gone',
				repositories: [],
				truncated: false,
				error:
					'The App was uninstalled from this account: remove the connection in Settings → Source and connect the account again (refused while an application is bound to it)',
			},
			{
				connectionId: 'connection-held',
				owner: 'held',
				repositories: [],
				truncated: false,
				error: 'GitHub reports this installation suspended: unsuspend the App on GitHub, then reconcile the connection in Settings → Source',
			},
		])
	})

	test("inspects a repository through its owner's connection: default branch and config paths, root first", async () => {
		const { deps, sqlite } = makeDeps({ provider: zeropsProvider })
		insertSourceConnection(sqlite, 'connection-acme', 'Acme', 101)
		const read: Array<{ branch: string; binding: string | undefined }> = []
		const commits = (paths: readonly string[] | Error): CommitSource => ({
			...memoryCommits(),
			defaultBranch: () => Promise.resolve('trunk'),
			branchPaths: (input) => {
				read.push({ branch: input.branch, binding: input.sourceBinding?.connectionId })
				return paths instanceof Error ? Promise.reject(paths) : Promise.resolve(new Set(paths))
			},
		})
		const context = (source: CommitSource): RegistryUseCaseContext => ({
			repositories: deps.repositories,
			reservedHosts: [],
			provider: deps.provider,
			auth: deps.auth,
			signal: new AbortController().signal,
			commits: source,
		})
		const monorepo = commits([
			'apps/web/fabrika.config.ts',
			'README.md',
			'fabrika.config.ts',
			'node_modules/x/fabrika.config.ts',
			'apps/api/fabrika.config.ts',
		])

		expect(await inspectOnboardingRepositoryUseCase(context(monorepo), { owner: 'acme', name: 'shop' })).toEqual({
			owner: 'acme',
			name: 'shop',
			defaultBranch: 'trunk',
			configPaths: ['fabrika.config.ts', 'apps/api/fabrika.config.ts', 'apps/web/fabrika.config.ts'],
		})
		expect(read).toEqual([{ branch: 'trunk', binding: 'connection-acme' }])
		await expect(inspectOnboardingRepositoryUseCase(context(monorepo), { owner: 'gamma', name: 'shop' })).rejects.toMatchObject({
			httpStatus: 409,
			message: 'gamma has no GitHub source connection: connect its GitHub App in Settings → Source',
		})
		await expect(inspectOnboardingRepositoryUseCase(context(commits(new SourceFailure('ref_not_found', 'resolve'))), { owner: 'acme', name: 'empty' }))
			.rejects.toMatchObject({ httpStatus: 409, message: 'the default branch trunk of github.com/acme/empty has no commit to inspect' })
		await expect(
			inspectOnboardingRepositoryUseCase(context(commits(new SourceFailure('archive_rejected', 'resolve'))), { owner: 'acme', name: 'huge' }),
		)
			.rejects.toMatchObject({ httpStatus: 409, message: 'github.com/acme/huge is too large to inspect: name its config path instead' })
		await expect(inspectOnboardingRepositoryUseCase(context(commits(new SourceFailure('internal', 'resolve'))), { owner: 'acme', name: 'shop' }))
			.rejects.toMatchObject({ httpStatus: 502 })
	})

	test('both procedures take global app.manage', async () => {
		const { deps } = makeDeps()
		const scoped = { ...deps, auth: authWithPermissions([{ action: CONTROL_ACTIONS.APP_MANAGE, scope: { type: 'app', value: 'shop' } }]) }
		expect((await rpcResult(rpcRequest('apps.repositories.list', undefined), scoped)).status).toBe(403)
		expect((await rpcResult(rpcRequest('apps.repositories.inspect', { owner: 'acme', name: 'shop' }), scoped)).status).toBe(403)
		expect((await rpcResult(rpcRequest('apps.repositories.inspect', { owner: 'acme', name: '../x' }), deps)).status).toBe(400)
	})
})
