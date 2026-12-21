export interface GitHubAppClientConfig {
	/** Numeric GitHub App id, kept as a string because it is the JWT issuer. */
	appId: string
	/** GitHub App RSA private key in PKCS1 or PKCS8 PEM form. */
	privateKeyPem: string
	/** GitHub API base URL. Defaults to the public GitHub API. */
	apiBaseUrl?: string
	/** HTTP implementation for the current runtime. */
	fetch?: GitHubAppFetch
	/** Millisecond Unix clock. */
	now?: () => number
	/** Upper bound for each GitHub API request, including its response body. */
	timeoutMs?: number
	/**
	 * Anonymous reads of the App's public page before a rate limit is the answer, 1–4; 1 by default. Raise it only where
	 * each read may leave from another address (a Worker on a cloud's shared egress): from one fixed address a spent limit
	 * stays spent until it resets.
	 */
	publicAppAttempts?: number
}

export interface GitHubInstallationToken {
	token: string
	expiresAt: number
}

export interface GitHubInstallationRepository {
	readonly owner: string
	readonly name: string
	readonly private: boolean
	readonly archived: boolean
	readonly defaultBranch: string
}

export interface GitHubInstallationRepositories {
	readonly repositories: readonly GitHubInstallationRepository[]
	/** The installation holds more repositories than one listing returns. */
	readonly truncated: boolean
}

export interface GitHubAppInstallation {
	readonly id: number
	readonly accountLogin: string
	readonly accountType: 'Organization' | 'User'
	readonly repositorySelection: 'all' | 'selected'
	/** The installation accepted Checks write: what lets a token minted for it create check runs. */
	readonly checksWrite: boolean
	/** The events the installation accepted, which lag the App's own until its owner accepts a change. */
	readonly events: readonly string[]
	/** The account's owner suspended the installation: GitHub mints no token for it until it is unsuspended. */
	readonly suspended: boolean
}

export interface GitHubAppIdentity {
	readonly id: number
	readonly slug: string
	readonly htmlUrl: string
	/** The App's OAuth client id, which starts a person's user authorization; `null` when GitHub's answer omits it. */
	readonly clientId: string | null
	readonly public: boolean
	readonly permissions: {
		readonly contents: 'read' | 'write'
		readonly pull_requests?: 'read' | 'write'
		readonly checks?: 'read' | 'write'
	}
	readonly events: readonly string[]
	readonly owner: {
		readonly login: string
		readonly type: 'Organization' | 'User'
	}
}

export interface GitHubAppWebhookConfig {
	readonly url: string
	readonly contentType: 'json' | 'form'
	readonly insecureSsl: '0' | '1'
}

export interface GitHubAppWebhookUpdate {
	readonly url: string
	readonly secret: string
	readonly signal?: AbortSignal
}

export interface GitHubRepositoryTokenRequest {
	installationId: number
	owner: string
	repository: string
	signal?: AbortSignal
}

export type GitHubAppFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface CreatedGitHubApp {
	readonly id: number
	readonly slug: string
	readonly htmlUrl: string
	readonly pem: string
	readonly webhookSecret: string
	/** Null when GitHub's answer lacks a well-formed one; only account linking needs them. */
	readonly clientId: string | null
	readonly clientSecret: string | null
}

export interface GitHubAppManifestInput {
	/** The App owner's login, an organization's or a personal account's; validated only, GitHub's creation URL names the owner. */
	readonly organization: string
	readonly appName: string
	readonly homepageUrl: string
	readonly webhookUrl: string
	readonly redirectUrl?: string
	/** Where GitHub sends the installer after an install or an installation update, with `installation_id` and `setup_action`. */
	readonly setupUrl?: string
	/** Where GitHub sends a person back after a user authorization, 1–10 https URLs. */
	readonly callbackUrls?: readonly string[]
	/** GitHub requires a public App when repositories outside its owner account need it. */
	readonly public: boolean
}

export interface GitHubAppManifestExchangeOptions {
	readonly fetch?: GitHubAppFetch
	readonly signal?: AbortSignal
	readonly timeoutMs?: number
}

export interface GitHubUserAuthorizationOptions {
	readonly fetch?: GitHubAppFetch
	readonly signal?: AbortSignal
	/** The request's own deadline, including its response body; 15 s by default, at most 30 s. */
	readonly timeoutMs?: number
}

export interface GitHubUser {
	readonly id: number
	readonly login: string
	/** GitHub's account type, `User` for a person. */
	readonly type: string
}
