import { type GitHubAppIdentity, type GitHubAppInstallation, type GitHubAppWebhookConfig, GitHubRateLimitError } from '@fabrika/github-app'
import { describe, expect, test } from 'bun:test'
import { createHarness } from '../../../__tests__/helpers/harness'
import { Vault } from '../../../vault'
import { SourceRateLimited } from '../../source/failure'
import { encodeGitHubAppCredential, type GitHubAppCredential, type SourceGitHubClient } from '../credentials'
import { checkRunsState, createSourceConnections, type SourceConnectionPort, verifiedInstallationState } from '../port'
import { githubAppCredentialSecretLabel } from '../secrets'

const PEM = '-----BEGIN PRIVATE KEY-----\nMAMCAQE=\n-----END PRIVATE KEY-----\n'
const WEBHOOK_URL = 'https://control.example.test/webhooks/github/connection-1'

function testKey(): string {
	let binary = ''
	for (let index = 0; index < 32; index++) binary += String.fromCharCode(index + 1)
	return btoa(binary)
}

const identity = (overrides: Partial<GitHubAppIdentity> = {}): GitHubAppIdentity => ({
	id: 123,
	slug: 'fabrika-test',
	htmlUrl: 'https://github.com/apps/fabrika-test',
	public: false,
	owner: { login: 'contember', type: 'Organization' },
	permissions: { contents: 'read' },
	events: ['push'],
	clientId: 'Iv23liTestClientId',
	...overrides,
})

const installation = (id: number, accountLogin = 'contember'): GitHubAppInstallation => ({
	id,
	accountLogin,
	accountType: 'Organization',
	repositorySelection: 'selected',
	suspended: false,
	checksWrite: false,
	events: ['push'],
})

function client(overrides: Partial<SourceGitHubClient> = {}): SourceGitHubClient {
	let configured = 'https://control.example.test/webhooks/github'
	return {
		getAuthenticatedApp: async () => identity(),
		getWebhookConfig: async () => ({ url: configured, contentType: 'json', insecureSsl: '0' }),
		updateWebhookConfig: async (input) => {
			configured = input.url
			return { url: input.url, contentType: 'json', insecureSsl: '0' }
		},
		resolveOrganizationInstallation: async () => installation(41),
		resolveUserInstallation: async () => ({ ...installation(44, 'octocat'), accountType: 'User' }),
		resolveRepositoryInstallation: async () => installation(42),
		getInstallation: async (id) => installation(id),
		mintRepositoryToken: async () => ({ token: 'ghs_unused', expiresAt: Date.now() + 60_000 }),
		listInstallationRepositories: async () => ({ repositories: [], truncated: false }),
		...overrides,
	}
}

/** One vault-held credential per connection, and a port whose client factory records what it was handed. */
async function fixture(github: SourceGitHubClient = client()) {
	const harness = createHarness()
	const vault = await Vault.create(harness.d1, testKey())
	const credentials: GitHubAppCredential[] = []
	const port = createSourceConnections({
		provider: 'zerops',
		vault: () => Promise.resolve(vault),
		createClient: async (credential) => {
			credentials.push(credential)
			return github
		},
	})
	const store = async (connectionId: string, appId = '123'): Promise<string> =>
		await vault.putSecret('platform', githubAppCredentialSecretLabel(connectionId), encodeGitHubAppCredential({ appId, privateKeyPem: PEM }))
	return { port, vault, credentials, store, credentialRef: await store('connection-1') }
}

function signal(): AbortSignal {
	return new AbortController().signal
}

describe('GitHub App administration over vault-held keys', () => {
	test('verifies the App the stored key authenticates as', async () => {
		const f = await fixture()
		expect(await f.port.verifyApp({ credentialRef: f.credentialRef, connectionId: 'connection-1', signal: signal() })).toEqual({
			id: 123,
			slug: 'fabrika-test',
			htmlUrl: 'https://github.com/apps/fabrika-test',
			public: false,
			owner: { login: 'contember', type: 'Organization' },
			permissions: { contents: 'read' },
			events: ['push'],
			clientId: 'Iv23liTestClientId',
		})
		expect(f.credentials).toEqual([{ appId: '123', privateKeyPem: PEM }])
	})

	test.each([
		{ events: ['push'], checks: undefined, expected: { permissions: { contents: 'read' }, events: ['push'] } },
		{
			events: ['check_run', 'push', 'pull_request', 'push'],
			checks: 'write' as const,
			expected: { permissions: { contents: 'read', checks: 'write' }, events: ['push', 'pull_request', 'check_run'] },
		},
		{ events: ['push', 'pull_request'], checks: 'read' as const, expected: { permissions: { contents: 'read' }, events: ['push', 'pull_request'] } },
	])('verifies an App subscribed to $events with Checks $checks', async ({ events, checks, expected }) => {
		const permissions = checks === undefined ? { contents: 'write' as const } : { contents: 'write' as const, checks }
		const f = await fixture(client({ getAuthenticatedApp: async () => identity({ events, permissions }) }))
		expect(await f.port.verifyApp({ credentialRef: f.credentialRef, connectionId: 'connection-1', signal: signal() })).toMatchObject(expected)
	})

	test.each([
		{ name: 'another App id', app: identity({ id: 456 }) },
		{ name: 'an event the check does not use', app: identity({ events: ['push', 'pull_request', 'issues'] }) },
		{ name: 'an App without push', app: identity({ events: ['pull_request', 'check_run'] }) },
	])('refuses $name', async ({ app }) => {
		const f = await fixture(client({ getAuthenticatedApp: async () => app }))
		await expect(f.port.verifyApp({ credentialRef: f.credentialRef, connectionId: 'connection-1', signal: signal() })).rejects.toMatchObject({
			code: 'credentials_invalid',
			stage: 'credentials',
		})
	})

	test("reports a personal account's App with its owner type, for the setup to compare with the owner it asked for", async () => {
		const f = await fixture(client({ getAuthenticatedApp: async () => identity({ owner: { login: 'octocat', type: 'User' } }) }))
		expect(await f.port.verifyApp({ credentialRef: f.credentialRef, connectionId: 'connection-1', signal: signal() })).toMatchObject({
			owner: { login: 'octocat', type: 'User' },
		})
	})

	test("reads GitHub's rate limit as no verdict on the credentials, and keeps when it resets", async () => {
		const resetAt = new Date(Date.UTC(2026, 9, 27, 12))
		const f = await fixture(client({ getAuthenticatedApp: () => Promise.reject(new GitHubRateLimitError(403, true, resetAt, undefined)) }))
		const failure = await f.port.verifyApp({ credentialRef: f.credentialRef, connectionId: 'connection-1', signal: signal() }).catch((error: unknown) =>
			error
		)
		expect(failure).toBeInstanceOf(SourceRateLimited)
		expect(failure).toMatchObject({ code: 'rate_limited', stage: 'credentials', anonymous: true, resetAt })
	})

	test('reads a key only under the purpose of the connection it was sealed for', async () => {
		const f = await fixture()
		const other = await f.store('connection-2', '456')
		await expect(f.port.verifyApp({ credentialRef: other, connectionId: 'connection-1', signal: signal() })).rejects.toMatchObject({
			code: 'credentials_invalid',
		})
		await expect(f.port.verifyApp({ credentialRef: 'vault:missing', connectionId: 'connection-1', signal: signal() })).rejects.toMatchObject({
			code: 'credentials_invalid',
		})
		expect(f.credentials).toEqual([])
	})

	test('applies the webhook and proves it by readback', async () => {
		const secrets: string[] = []
		const github = client()
		const f = await fixture({
			...github,
			updateWebhookConfig: async (input) => {
				secrets.push(input.secret)
				return await github.updateWebhookConfig(input)
			},
		})
		await f.port.configureWebhook({
			credentialRef: f.credentialRef,
			connectionId: 'connection-1',
			url: WEBHOOK_URL,
			secret: 'hook-secret',
			signal: signal(),
		})
		expect(secrets).toEqual(['hook-secret'])
	})

	test.each<{ name: string; config: GitHubAppWebhookConfig }>([
		{ name: 'a different URL', config: { url: 'https://evil.example/webhooks/github', contentType: 'json', insecureSsl: '0' } },
		{ name: 'form encoding', config: { url: WEBHOOK_URL, contentType: 'form', insecureSsl: '0' } },
		{ name: 'disabled TLS verification', config: { url: WEBHOOK_URL, contentType: 'json', insecureSsl: '1' } },
	])('refuses a webhook readback with $name', async ({ config }) => {
		const f = await fixture(client({ getWebhookConfig: async () => config }))
		await expect(
			f.port.configureWebhook({
				credentialRef: f.credentialRef,
				connectionId: 'connection-1',
				url: WEBHOOK_URL,
				secret: 'hook-secret',
				signal: signal(),
			}),
		).rejects.toMatchObject({ code: 'credentials_invalid' })
	})

	test('preserves cancellation during a webhook mutation that ignores its signal', async () => {
		const started = Promise.withResolvers<void>()
		const f = await fixture(client({
			updateWebhookConfig: () => {
				started.resolve()
				return new Promise(() => {})
			},
		}))
		const controller = new AbortController()
		const operation = f.port.configureWebhook({
			credentialRef: f.credentialRef,
			connectionId: 'connection-1',
			url: WEBHOOK_URL,
			secret: 'hook-secret',
			signal: controller.signal,
		})
		await started.promise
		controller.abort('private reason')
		await expect(operation).rejects.toMatchObject({ code: 'cancelled', stage: 'credentials' })
	})

	test('verifies an organization installation and every requested repository grant', async () => {
		const f = await fixture()
		const verify = (port: SourceConnectionPort, scope: Parameters<SourceConnectionPort['verifyInstallations']>[0]['scope']) =>
			port.verifyInstallations({ credentialRef: f.credentialRef, connectionId: 'connection-1', scope, signal: signal() })
		expect(await verify(f.port, { kind: 'account', owner: 'contember', ownerType: 'Organization' })).toEqual({
			status: 'installed',
			installationId: 41,
			accountLogin: 'contember',
			repositorySelection: 'selected',
			checksWrite: false,
			events: ['push'],
			suspended: false,
		})
		expect(await verify(f.port, { kind: 'repositories', repositories: [{ owner: 'contember', name: 'one' }, { owner: 'contember', name: 'two' }] }))
			.toMatchObject({ status: 'installed', installationId: 42 })

		let call = 0
		const split = await fixture(client({ resolveRepositoryInstallation: async () => call++ === 0 ? installation(42) : installation(43, 'attacker') }))
		await expect(split.port.verifyInstallations({
			credentialRef: split.credentialRef,
			connectionId: 'connection-1',
			scope: { kind: 'repositories', repositories: [{ owner: 'contember', name: 'one' }, { owner: 'contember', name: 'two' }] },
			signal: signal(),
		})).rejects.toMatchObject({ code: 'credentials_invalid' })

		const missing = await fixture(client({ resolveOrganizationInstallation: async () => null }))
		expect(
			await missing.port.verifyInstallations({
				credentialRef: missing.credentialRef,
				connectionId: 'connection-1',
				scope: { kind: 'account', owner: 'contember', ownerType: 'Organization' },
				signal: signal(),
			}),
		).toEqual({ status: 'missing' })
	})

	test("verifies a personal account's installation through the user endpoint", async () => {
		const users: string[] = []
		const f = await fixture(client({
			resolveOrganizationInstallation: async () => {
				throw new Error('an organization lookup for a personal account')
			},
			resolveUserInstallation: async (user) => {
				users.push(user)
				return { ...installation(44, 'octocat'), accountType: 'User' }
			},
		}))
		expect(
			await f.port.verifyInstallations({
				credentialRef: f.credentialRef,
				connectionId: 'connection-1',
				scope: { kind: 'account', owner: 'octocat', ownerType: 'User' },
				signal: signal(),
			}),
		).toEqual({
			status: 'installed',
			installationId: 44,
			accountLogin: 'octocat',
			repositorySelection: 'selected',
			checksWrite: false,
			events: ['push'],
			suspended: false,
		})
		expect(users).toEqual(['octocat'])
	})

	test('reads one installation by id, bound to its account', async () => {
		const asked: [number, string][] = []
		const f = await fixture(client({
			getInstallation: async (id, login) => {
				asked.push([id, login])
				return id === 41 ? { ...installation(41), checksWrite: true, events: ['push', 'pull_request', 'check_run'] } : null
			},
		}))
		const read = (installationId: number) =>
			f.port.readInstallation({
				credentialRef: f.credentialRef,
				connectionId: 'connection-1',
				installationId,
				accountLogin: 'contember',
				signal: signal(),
			})
		expect(await read(41)).toMatchObject({ status: 'installed', installationId: 41, checksWrite: true })
		expect(await read(99)).toEqual({ status: 'missing' })
		expect(asked).toEqual([[41, 'contember'], [99, 'contember']])
	})

	test('reads a suspended installation as suspended, and a missing one as uninstalled', async () => {
		const f = await fixture(client({
			getInstallation: async (id) => id === 41 ? { ...installation(41), suspended: true } : id === 42 ? installation(42) : null,
		}))
		const read = (installationId: number) =>
			f.port.readInstallation({
				credentialRef: f.credentialRef,
				connectionId: 'connection-1',
				installationId,
				accountLogin: 'contember',
				signal: signal(),
			})
		expect(verifiedInstallationState(await read(41))).toBe('suspended')
		expect(verifiedInstallationState(await read(42))).toBe('active')
		expect(verifiedInstallationState(await read(99))).toBe('deleted')
	})
})

describe('the check-run state of a connection', () => {
	const installed = (checksWrite: boolean, events: string[]) => ({
		status: 'installed' as const,
		installationId: 41,
		accountLogin: 'contember',
		repositorySelection: 'selected' as const,
		checksWrite,
		events,
	})
	const full = { appChecks: true, appEvents: ['push' as const, 'pull_request' as const, 'check_run' as const] }

	test.each([
		{ name: 'an App with push only', app: { appChecks: false, appEvents: ['push' as const] }, installation: installed(false, ['push']), state: 'off' },
		{
			name: 'an App with Checks but no pull_request',
			app: { appChecks: true, appEvents: ['push' as const] },
			installation: installed(true, ['push']),
			state: 'off',
		},
		{
			name: 'an App with pull_request but no Checks',
			app: { ...full, appChecks: false },
			installation: installed(true, ['push', 'pull_request']),
			state: 'off',
		},
		{ name: 'an installation that has not accepted', app: full, installation: installed(false, ['push']), state: 'awaiting_acceptance' },
		{ name: 'an installation that accepted', app: full, installation: installed(true, ['push', 'pull_request', 'check_run']), state: 'on' },
		{ name: 'a missing installation', app: full, installation: { status: 'missing' as const }, state: 'off' },
	])('is $state for $name', ({ app, installation, state }) => {
		expect(checkRunsState(app, installation)).toBe(state)
	})
})
