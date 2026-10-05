import { configurationError, requestStatusError, responseError } from './errors'
import { createBuilderRepositoryClient, createReadRepositoryClient } from './repository'
import type { GitHubBuilderRepositoryClient, GitHubReadRepositoryClient } from './repository-types'
import { validateAllowedPaths } from './repository-validation'
import { pemToPkcs8, signAppJwt } from './signing'
import { createCancellation, GITHUB_ACCEPT, GITHUB_API_VERSION, readBoundedJson } from './transport'
import type {
	GitHubAppCapability,
	GitHubAppClientConfig,
	GitHubAppFetch,
	GitHubAppIdentity,
	GitHubAppInstallation,
	GitHubAppWebhookConfig,
	GitHubAppWebhookUpdate,
	GitHubBuilderRepositoryRequest,
	GitHubInstallationToken,
	GitHubReadRepositoryRequest,
	GitHubRepositoryTokenRequest,
} from './types'
import {
	decodeAppIdentity,
	decodeAppPermissions,
	decodeWebhookConfig,
	installationSchema,
	installationTokenSchema,
	isPositiveSafeInteger,
	normalizeApiBaseUrl,
	normalizeWebhookUrl,
	objectField,
	sameAppIdentity,
	validateRepositoryComponent,
	validateWebhookSecret,
} from './validation'

const DEFAULT_API_BASE_URL = 'https://api.github.com'
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000
const MAX_REQUEST_TIMEOUT_MS = 120_000
const GITHUB_USER_AGENT = 'vozka'
const APP_ID_PATTERN = /^[1-9][0-9]*$/
const NOT_FOUND = Symbol('not-found')

/** GitHub App machine identity. Webhook authentication belongs to the receiving service. */
export class GitHubAppClient {
	private constructor(
		private readonly appId: string,
		private readonly privateKey: CryptoKey,
		private readonly apiBaseUrl: string,
		private readonly fetchImplementation: GitHubAppFetch,
		private readonly clock: () => number,
		private readonly timeoutMs: number,
		private readonly capability: GitHubAppCapability,
	) {}

	/** Validate all configuration and import the RSA key before a credential-owning service boots. */
	static async create(config: GitHubAppClientConfig): Promise<GitHubAppClient> {
		if (config.capability !== undefined && config.capability !== 'source-read' && config.capability !== 'builder-write') throw configurationError()
		if (!APP_ID_PATTERN.test(config.appId) || config.appId.length > 32) {
			throw configurationError()
		}
		const apiBaseUrl = normalizeApiBaseUrl(config.apiBaseUrl ?? DEFAULT_API_BASE_URL)
		const timeoutMs = config.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
		if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_REQUEST_TIMEOUT_MS) {
			throw configurationError()
		}
		let privateKey: CryptoKey
		try {
			privateKey = await crypto.subtle.importKey(
				'pkcs8',
				pemToPkcs8(config.privateKeyPem),
				{ name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
				false,
				['sign'],
			)
		} catch {
			throw configurationError()
		}
		return new GitHubAppClient(
			config.appId,
			privateKey,
			apiBaseUrl,
			config.fetch ?? fetch,
			config.now ?? Date.now,
			timeoutMs,
			config.capability ?? 'source-read',
		)
	}

	/** Read and bind the public identity represented by this client's App credentials. */
	async getAuthenticatedApp(signal?: AbortSignal): Promise<GitHubAppIdentity> {
		const body = await this.requestJson('/app', {}, signal, false)
		if (body === NOT_FOUND) throw responseError()
		const identity = decodeAppIdentity(body, this.capability)
		if (identity === null || String(identity.id) !== this.appId) throw responseError()
		const publicBody = await this.requestJson(`/apps/${identity.slug}`, {}, signal, true, false)
		if (publicBody === NOT_FOUND) return { ...identity, public: false }
		const publicIdentity = decodeAppIdentity(publicBody, this.capability)
		if (publicIdentity === null || !sameAppIdentity(identity, publicIdentity)) throw responseError()
		return { ...identity, public: true }
	}

	/** Read the App webhook transport settings without exposing GitHub's masked secret field. */
	async getWebhookConfig(signal?: AbortSignal): Promise<GitHubAppWebhookConfig> {
		const body = await this.requestJson('/app/hook/config', {}, signal, false)
		if (body === NOT_FOUND) throw responseError()
		const config = decodeWebhookConfig(body)
		if (config === null) throw responseError()
		return config
	}

	/** Set the App webhook to JSON over verified TLS and bind GitHub's response to that request. */
	async updateWebhookConfig(input: GitHubAppWebhookUpdate): Promise<GitHubAppWebhookConfig> {
		const webhookUrl = normalizeWebhookUrl(input.url)
		validateWebhookSecret(input.secret)
		const body = await this.requestJson(
			'/app/hook/config',
			{
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ url: webhookUrl, content_type: 'json', insecure_ssl: '0', secret: input.secret }),
			},
			input.signal,
			false,
		)
		if (body === NOT_FOUND) throw responseError()
		const config = decodeWebhookConfig(body)
		if (config === null || config.url !== webhookUrl || config.contentType !== 'json' || config.insecureSsl !== '0') {
			throw responseError()
		}
		return config
	}

	/** Resolve the App installation owned by one organization. A 404 is an expected miss. */
	async resolveOrganizationInstallationId(organization: string, signal?: AbortSignal): Promise<number | null> {
		return (await this.resolveOrganizationInstallation(organization, signal))?.id ?? null
	}

	/** Resolve and strictly bind the installation authority owned by one organization. */
	async resolveOrganizationInstallation(organization: string, signal?: AbortSignal): Promise<GitHubAppInstallation | null> {
		validateRepositoryComponent(organization)
		const body = await this.requestJson(`/orgs/${organization}/installation`, {}, signal, true)
		if (body === NOT_FOUND) return null
		return this.decodeInstallation(body, organization, 'Organization')
	}

	/** Resolve the App installation for one GitHub repository. A 404 is an expected miss. */
	async resolveInstallationId(owner: string, repository: string, signal?: AbortSignal): Promise<number | null> {
		return (await this.resolveRepositoryInstallation(owner, repository, signal))?.id ?? null
	}

	/** Resolve and strictly bind the installation authority that grants one repository. */
	async resolveRepositoryInstallation(owner: string, repository: string, signal?: AbortSignal): Promise<GitHubAppInstallation | null> {
		validateRepositoryComponent(owner)
		validateRepositoryComponent(repository)
		const body = await this.requestJson(`/repos/${owner}/${repository}/installation`, {}, signal, true)
		if (body === NOT_FOUND) {
			return null
		}
		return this.decodeInstallation(body, owner)
	}

	/** Mint a read-only token restricted to one repository in the selected installation. */
	async mintRepositoryToken(input: GitHubRepositoryTokenRequest): Promise<GitHubInstallationToken> {
		if (!isPositiveSafeInteger(input.installationId)) {
			throw configurationError()
		}
		validateRepositoryComponent(input.owner)
		validateRepositoryComponent(input.repository)
		const body = await this.requestJson(
			`/app/installations/${input.installationId}/access_tokens`,
			{
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ repositories: [input.repository], permissions: { contents: 'read' } }),
			},
			input.signal,
			false,
		)
		if (body === NOT_FOUND) {
			throw responseError()
		}
		const permissions = objectField(body, 'permissions')
		if (permissions !== undefined && decodeAppPermissions(permissions, 'source-read') === null) throw responseError()
		return this.decodeToken(body)
	}

	/** Verify the installation and numeric repository identity; retain a strictly read-only token. */
	async mintReadRepositoryClient(input: GitHubReadRepositoryRequest): Promise<GitHubReadRepositoryClient> {
		input = { ...input }
		if (!isPositiveSafeInteger(input.installationId) || !isPositiveSafeInteger(input.repositoryId)) throw configurationError()
		validateRepositoryComponent(input.owner)
		validateRepositoryComponent(input.repository)
		const installation = await this.resolveRepositoryInstallation(input.owner, input.repository, input.signal)
		if (installation?.id !== input.installationId) throw configurationError()
		const body = await this.requestJson(
			`/app/installations/${input.installationId}/access_tokens`,
			{
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ repository_ids: [input.repositoryId], permissions: { contents: 'read' } }),
			},
			input.signal,
			false,
		)
		const token = this.decodeToken(body)
		const repositories = objectField(body, 'repositories')
		if (!Array.isArray(repositories) || repositories.length !== 1 || decodeAppPermissions(objectField(body, 'permissions'), 'source-read') === null) {
			throw responseError()
		}
		const repository = repositories[0]
		const owner = objectField(objectField(repository, 'owner'), 'login')
		const name = objectField(repository, 'name')
		if (
			objectField(repository, 'id') !== input.repositoryId || typeof owner !== 'string' || typeof name !== 'string'
			|| owner.toLowerCase() !== input.owner.toLowerCase() || name.toLowerCase() !== input.repository.toLowerCase()
			|| objectField(repository, 'full_name') !== `${owner}/${name}` || token.expiresAt > this.now() + 65 * 60 * 1000
		) throw responseError()
		validateRepositoryComponent(owner)
		validateRepositoryComponent(name)
		return createReadRepositoryClient({
			owner,
			repository: name,
			repositoryId: input.repositoryId,
			token: token.token,
			expiresAt: token.expiresAt,
			now: () => this.now(),
			apiBaseUrl: this.apiBaseUrl,
			fetch: this.fetchImplementation,
			timeoutMs: this.timeoutMs,
		})
	}

	/** Explicit write opt-in, installation verification, and one-repository scope; never exports the write token. */
	async mintBuilderRepositoryClient(input: GitHubBuilderRepositoryRequest): Promise<GitHubBuilderRepositoryClient> {
		input = { ...input, allowedPaths: [...input.allowedPaths] }
		if (this.capability !== 'builder-write' || !isPositiveSafeInteger(input.installationId) || !isPositiveSafeInteger(input.repositoryId)) {
			throw configurationError()
		}
		validateRepositoryComponent(input.owner)
		validateRepositoryComponent(input.repository)
		const allowedPaths = validateAllowedPaths(input.allowedPaths)
		await this.getAuthenticatedApp(input.signal)
		const installation = await this.resolveRepositoryInstallation(input.owner, input.repository, input.signal)
		if (installation?.id !== input.installationId || installation.builderWrite !== true) throw configurationError()
		const permissions = { contents: 'write', pull_requests: 'write', checks: 'read', statuses: 'read' }
		const body = await this.requestJson(
			`/app/installations/${input.installationId}/access_tokens`,
			{
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ repository_ids: [input.repositoryId], permissions }),
			},
			input.signal,
			false,
		)
		const token = this.decodeToken(body)
		const repositories = objectField(body, 'repositories')
		if (!Array.isArray(repositories) || repositories.length !== 1 || decodeAppPermissions(objectField(body, 'permissions'), 'builder-write') === null) {
			throw responseError()
		}
		const repository = repositories[0]
		const repositoryId = objectField(repository, 'id')
		const owner = objectField(objectField(repository, 'owner'), 'login')
		const name = objectField(repository, 'name')
		if (
			typeof repositoryId !== 'number' || repositoryId !== input.repositoryId || typeof owner !== 'string' || typeof name !== 'string'
			|| owner.toLowerCase() !== input.owner.toLowerCase() || name.toLowerCase() !== input.repository.toLowerCase()
			|| objectField(repository, 'full_name') !== `${owner}/${name}` || token.expiresAt > this.now() + 65 * 60 * 1000
		) throw responseError()
		validateRepositoryComponent(owner)
		validateRepositoryComponent(name)
		return createBuilderRepositoryClient({
			owner,
			repository: name,
			repositoryId,
			token: token.token,
			expiresAt: token.expiresAt,
			now: () => this.now(),
			apiBaseUrl: this.apiBaseUrl,
			fetch: this.fetchImplementation,
			timeoutMs: this.timeoutMs,
			allowedPaths,
		})
	}

	private decodeToken(body: unknown): GitHubInstallationToken {
		const result = installationTokenSchema.safeParse(body)
		if (!result.success) throw responseError()
		const { token, expires_at: expiresAt } = result.data
		if (!Number.isFinite(expiresAt) || expiresAt <= this.now()) {
			throw responseError()
		}
		return { token, expiresAt }
	}

	private async requestJson(
		path: string,
		init: RequestInit,
		callerSignal: AbortSignal | undefined,
		allowNotFound: boolean,
		authenticate = true,
	): Promise<unknown | typeof NOT_FOUND> {
		const cancellation = createCancellation(callerSignal, this.timeoutMs)
		try {
			cancellation.throwIfCancelled()
			const headers = new Headers(init.headers)
			if (authenticate) {
				let jwt: string
				try {
					jwt = await signAppJwt(this.appId, this.privateKey, () => this.now())
				} catch (error) {
					cancellation.throwIfCancelled()
					throw error
				}
				cancellation.throwIfCancelled()
				headers.set('authorization', `Bearer ${jwt}`)
			}
			headers.set('accept', GITHUB_ACCEPT)
			headers.set('x-github-api-version', GITHUB_API_VERSION)
			headers.set('user-agent', GITHUB_USER_AGENT)
			let response: Response
			try {
				response = await this.fetchImplementation(`${this.apiBaseUrl}${path}`, {
					...init,
					headers,
					redirect: 'error',
					signal: cancellation.signal,
				})
			} catch {
				cancellation.throwIfCancelled()
				throw new Error('GitHub App request failed')
			}
			cancellation.throwIfCancelled()
			if (allowNotFound && response.status === 404) {
				void response.body?.cancel().catch(() => {})
				return NOT_FOUND
			}
			if (!response.ok) {
				void response.body?.cancel().catch(() => {})
				throw requestStatusError(response.status)
			}
			return await readBoundedJson(response, cancellation)
		} finally {
			cancellation.dispose()
		}
	}

	private decodeInstallation(body: unknown, accountLogin: string, requiredType?: 'Organization' | 'User'): GitHubAppInstallation {
		const result = installationSchema.safeParse(body)
		if (!result.success) throw responseError()
		const { id, app_id: appId, target_type: targetType, account: { login, type: accountType }, repository_selection: repositorySelection } = result.data
		if (
			String(appId) !== this.appId || accountType !== targetType
			|| (requiredType !== undefined && targetType !== requiredType)
			|| login.toLowerCase() !== accountLogin.toLowerCase()
		) {
			throw responseError()
		}
		const builderWrite = decodeAppPermissions(objectField(body, 'permissions'), 'builder-write') !== null
		return { id, accountLogin: login, accountType: targetType, repositorySelection, ...(builderWrite ? { builderWrite: true } : {}) }
	}

	private now(): number {
		let value: number
		try {
			value = this.clock()
		} catch {
			throw configurationError()
		}
		if (!Number.isFinite(value)) {
			throw configurationError()
		}
		return value
	}
}
