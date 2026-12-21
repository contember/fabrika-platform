import { createChecksClient, type GitHubChecksClient, type GitHubChecksOpenRequest } from './checks'
import { configurationError, GitHubRateLimitError, requestStatusError, responseError } from './errors'
import { createPullRequestReviewsClient, type GitHubPullRequestReviewsClient } from './pull-request-reviews'
import { createRepositoryClient } from './repository'
import type { GitHubRepositoryClient, GitHubRepositoryOpenRequest } from './repository-types'
import { pemToPkcs8, signAppJwt } from './signing'
import { createCancellation, GITHUB_ACCEPT, GITHUB_API_VERSION, GITHUB_USER_AGENT, pause, readBoundedJson } from './transport'
import type {
	GitHubAppClientConfig,
	GitHubAppFetch,
	GitHubAppIdentity,
	GitHubAppInstallation,
	GitHubAppWebhookConfig,
	GitHubAppWebhookUpdate,
	GitHubInstallationRepositories,
	GitHubInstallationRepository,
	GitHubInstallationToken,
	GitHubRepositoryTokenRequest,
} from './types'
import {
	decodeAppIdentity,
	decodeWebhookConfig,
	installationRepositoriesSchema,
	installationSchema,
	installationTokenSchema,
	isPositiveSafeInteger,
	normalizeApiBaseUrl,
	normalizeWebhookUrl,
	sameAppIdentity,
	validateRepositoryComponent,
	validateWebhookSecret,
} from './validation'

/** The most anonymous reads of the App's public page a client may make before a rate limit is the caller's answer. */
const MAX_PUBLIC_APP_ATTEMPTS = 4
/** The wait before the next anonymous read when GitHub names none; it doubles with each read. */
const PUBLIC_APP_BACKOFF_MS = 500
/** A `retry-after` longer than this is GitHub's answer: the read is not tried again. */
const MAX_PUBLIC_APP_WAIT_MS = 5_000
const DEFAULT_API_BASE_URL = 'https://api.github.com'
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000
const MAX_REQUEST_TIMEOUT_MS = 120_000
const APP_ID_PATTERN = /^[1-9][0-9]*$/
const NOT_FOUND = Symbol('not-found')
/** The most repositories one listing returns: ten of GitHub's largest pages. */
const MAX_LISTED_REPOSITORIES = 1000
const REPOSITORY_PAGE_SIZE = 100
/** A page of a hundred repository objects runs to several hundred KiB. */
const REPOSITORY_PAGE_MAX_BYTES = 4 * 1024 * 1024

/** How a request authenticates: the App's JWT, nothing (a public read), or an installation token. */
type RequestAuth = 'app' | 'anonymous' | { readonly token: string }

/** GitHub App machine identity. Webhook authentication belongs to the receiving service. */
export class GitHubAppClient {
	private constructor(
		private readonly appId: string,
		private readonly privateKey: CryptoKey,
		private readonly apiBaseUrl: string,
		private readonly fetchImplementation: GitHubAppFetch,
		private readonly clock: () => number,
		private readonly timeoutMs: number,
		private readonly publicAppAttempts: number,
	) {}

	/** Validate all configuration and import the RSA key before a credential-owning service boots. */
	static async create(config: GitHubAppClientConfig): Promise<GitHubAppClient> {
		if (!APP_ID_PATTERN.test(config.appId) || config.appId.length > 32) {
			throw configurationError()
		}
		const apiBaseUrl = normalizeApiBaseUrl(config.apiBaseUrl ?? DEFAULT_API_BASE_URL)
		const timeoutMs = config.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
		if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_REQUEST_TIMEOUT_MS) {
			throw configurationError()
		}
		const publicAppAttempts = config.publicAppAttempts ?? 1
		if (!Number.isSafeInteger(publicAppAttempts) || publicAppAttempts < 1 || publicAppAttempts > MAX_PUBLIC_APP_ATTEMPTS) {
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
		// The global `fetch` is wrapped: a Worker refuses it with any other `this` ("Illegal invocation"), and the client calls
		// it as its own property, and hands it to the repository client.
		const fetchImplementation = config.fetch ?? ((input, init) => fetch(input, init))
		return new GitHubAppClient(config.appId, privateKey, apiBaseUrl, fetchImplementation, config.now ?? Date.now, timeoutMs, publicAppAttempts)
	}

	/** Read and bind the public identity represented by this client's App credentials. */
	async getAuthenticatedApp(signal?: AbortSignal): Promise<GitHubAppIdentity> {
		const body = await this.requestJson('/app', {}, signal, false)
		if (body === NOT_FOUND) throw responseError()
		const identity = decodeAppIdentity(body)
		if (identity === null || String(identity.id) !== this.appId) throw responseError()
		const publicBody = await this.publicApp(identity.slug, signal)
		if (publicBody === NOT_FOUND) return { ...identity, public: false }
		const publicIdentity = decodeAppIdentity(publicBody)
		if (publicIdentity === null || !sameAppIdentity(identity, publicIdentity)) throw responseError()
		return { ...identity, public: true }
	}

	/**
	 * The App's public page, read without credentials: GitHub answers it only for a public App. The read is anonymous,
	 * so it spends the caller's address's limit. Where the next read may leave from another address (a Worker on a cloud's
	 * shared egress), the client is configured to try a rate-limited read again after a short wait.
	 */
	private async publicApp(slug: string, signal?: AbortSignal): Promise<unknown | typeof NOT_FOUND> {
		for (let attempt = 1;; attempt++) {
			try {
				return await this.requestJson(`/apps/${slug}`, {}, signal, true, 'anonymous')
			} catch (error) {
				if (!(error instanceof GitHubRateLimitError) || attempt >= this.publicAppAttempts) throw error
				const wait = error.retryAfterMs ?? PUBLIC_APP_BACKOFF_MS * 2 ** (attempt - 1)
				if (wait > MAX_PUBLIC_APP_WAIT_MS) throw error
				await pause(wait, signal)
			}
		}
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

	/** Resolve and strictly bind the installation authority owned by one personal account. A 404 is an expected miss. */
	async resolveUserInstallation(user: string, signal?: AbortSignal): Promise<GitHubAppInstallation | null> {
		validateRepositoryComponent(user)
		const body = await this.requestJson(`/users/${user}/installation`, {}, signal, true)
		if (body === NOT_FOUND) return null
		return this.decodeInstallation(body, user, 'User')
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

	/** Read one installation of this App by id, bound to the account that must own it. A 404 is an expected miss. */
	async getInstallation(installationId: number, accountLogin: string, signal?: AbortSignal): Promise<GitHubAppInstallation | null> {
		if (!isPositiveSafeInteger(installationId)) throw configurationError()
		validateRepositoryComponent(accountLogin)
		const body = await this.requestJson(`/app/installations/${installationId}`, {}, signal, true)
		if (body === NOT_FOUND) return null
		const installation = this.decodeInstallation(body, accountLogin)
		if (installation.id !== installationId) throw responseError()
		return installation
	}

	/**
	 * The repositories one installation of this App can read, bound to the account that must own them, at most
	 * `MAX_LISTED_REPOSITORIES`. Its token holds `metadata: read` only and never leaves the client.
	 */
	async listInstallationRepositories(installationId: number, accountLogin: string, signal?: AbortSignal): Promise<GitHubInstallationRepositories> {
		validateRepositoryComponent(accountLogin)
		const token = await this.mintInstallationToken(installationId, { permissions: { metadata: 'read' } }, signal)
		const repositories: GitHubInstallationRepository[] = []
		for (let page = 1;; page++) {
			const body = await this.requestJson(
				`/installation/repositories?per_page=${REPOSITORY_PAGE_SIZE}&page=${page}`,
				{},
				signal,
				false,
				{ token: token.token },
				REPOSITORY_PAGE_MAX_BYTES,
			)
			if (body === NOT_FOUND) throw responseError()
			const parsed = installationRepositoriesSchema.safeParse(body)
			if (!parsed.success) throw responseError()
			for (const repository of parsed.data.repositories) {
				if (repository.owner.login.toLowerCase() !== accountLogin.toLowerCase()) throw responseError()
				validateRepositoryComponent(repository.owner.login)
				validateRepositoryComponent(repository.name)
				repositories.push({
					owner: repository.owner.login,
					name: repository.name,
					private: repository.private,
					archived: repository.archived,
					defaultBranch: repository.default_branch,
				})
			}
			const done = parsed.data.repositories.length < REPOSITORY_PAGE_SIZE || repositories.length >= parsed.data.total_count
			if (done || repositories.length >= MAX_LISTED_REPOSITORIES) {
				return { repositories: repositories.slice(0, MAX_LISTED_REPOSITORIES), truncated: !done || repositories.length > MAX_LISTED_REPOSITORIES }
			}
		}
	}

	/** Mint a read-only token restricted to one repository in the selected installation. */
	async mintRepositoryToken(input: GitHubRepositoryTokenRequest): Promise<GitHubInstallationToken> {
		return this.mintToken(input, { contents: 'read' })
	}

	/**
	 * Mint a token restricted to one repository with `contents: write` and `pull_requests: write`,
	 * and return a client bound to it. The token never leaves the returned client.
	 */
	async openRepository(input: GitHubRepositoryOpenRequest): Promise<GitHubRepositoryClient> {
		const token = await this.mintToken(input, { contents: 'write', pull_requests: 'write' })
		return createRepositoryClient({
			owner: input.owner,
			repository: input.repository,
			token,
			now: () => this.now(),
			apiBaseUrl: this.apiBaseUrl,
			fetch: this.fetchImplementation,
			timeoutMs: this.timeoutMs,
		})
	}

	/**
	 * Mint a token restricted to one repository with `checks: write` only, and return a client bound to it that creates
	 * and updates check runs and nothing else. GitHub refuses the mint while the installation has not accepted Checks.
	 */
	async openChecks(input: GitHubChecksOpenRequest): Promise<GitHubChecksClient> {
		const token = await this.mintToken(input, { checks: 'write' })
		return createChecksClient({
			owner: input.owner,
			repository: input.repository,
			token,
			now: () => this.now(),
			apiBaseUrl: this.apiBaseUrl,
			fetch: this.fetchImplementation,
			timeoutMs: this.timeoutMs,
		})
	}

	/**
	 * Mint a token restricted to one repository with `contents: read` and `pull_requests: read` only, and return a client
	 * bound to it that reads a commit range, the merged pull requests of a commit and their reviews.
	 */
	async openPullRequestReviews(input: GitHubRepositoryOpenRequest): Promise<GitHubPullRequestReviewsClient> {
		const token = await this.mintToken(input, { contents: 'read', pull_requests: 'read' })
		return createPullRequestReviewsClient({
			owner: input.owner,
			repository: input.repository,
			token,
			now: () => this.now(),
			apiBaseUrl: this.apiBaseUrl,
			fetch: this.fetchImplementation,
			timeoutMs: this.timeoutMs,
		})
	}

	private async mintToken(
		input: GitHubRepositoryTokenRequest,
		permissions: Readonly<Record<string, 'read' | 'write'>>,
	): Promise<GitHubInstallationToken> {
		validateRepositoryComponent(input.owner)
		validateRepositoryComponent(input.repository)
		return await this.mintInstallationToken(input.installationId, { repositories: [input.repository], permissions }, input.signal)
	}

	/** `scope` names the repositories; without them the token reaches every repository of the installation. */
	private async mintInstallationToken(
		installationId: number,
		scope: { readonly repositories?: readonly string[]; readonly permissions: Readonly<Record<string, 'read' | 'write'>> },
		signal: AbortSignal | undefined,
	): Promise<GitHubInstallationToken> {
		if (!isPositiveSafeInteger(installationId)) {
			throw configurationError()
		}
		const body = await this.requestJson(
			`/app/installations/${installationId}/access_tokens`,
			{
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(scope),
			},
			signal,
			false,
		)
		if (body === NOT_FOUND) {
			throw responseError()
		}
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
		auth: RequestAuth = 'app',
		maxResponseBytes?: number,
	): Promise<unknown | typeof NOT_FOUND> {
		const cancellation = createCancellation(callerSignal, this.timeoutMs)
		try {
			cancellation.throwIfCancelled()
			const headers = new Headers(init.headers)
			if (typeof auth === 'object') headers.set('authorization', `Bearer ${auth.token}`)
			if (auth === 'app') {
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
					// Workers refuse `redirect: 'error'`; a redirect is a response that is not `ok` and fails below.
					redirect: 'manual',
					signal: cancellation.signal,
				})
			} catch {
				cancellation.throwIfCancelled()
				throw new Error('GitHub App request failed')
			}
			cancellation.throwIfCancelled()
			if (allowNotFound && response.status === 404) {
				return NOT_FOUND
			}
			if (!response.ok) {
				// An unread body holds its connection open on workerd, and a retried read would hold another.
				void response.body?.cancel().catch(() => {})
				throw requestStatusError(response.status, response.headers, auth === 'anonymous', () => this.now())
			}
			return await readBoundedJson(response, cancellation, maxResponseBytes)
		} finally {
			cancellation.dispose()
		}
	}

	private decodeInstallation(body: unknown, accountLogin: string, requiredType?: 'Organization' | 'User'): GitHubAppInstallation {
		const result = installationSchema.safeParse(body)
		if (!result.success) throw responseError()
		const {
			id,
			app_id: appId,
			target_type: targetType,
			account: { login, type: accountType },
			repository_selection: repositorySelection,
			permissions,
			events,
			suspended_at: suspendedAt,
		} = result.data
		if (
			String(appId) !== this.appId || accountType !== targetType
			|| (requiredType !== undefined && targetType !== requiredType)
			|| login.toLowerCase() !== accountLogin.toLowerCase()
		) {
			throw responseError()
		}
		return {
			id,
			accountLogin: login,
			accountType: targetType,
			repositorySelection,
			checksWrite: permissions?.checks === 'write',
			events: events ?? [],
			suspended: typeof suspendedAt === 'string',
		}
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
