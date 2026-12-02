// A person's GitHub account, proved through a source connection's GitHub App user authorization and kept by IAM
// (ADR-0083): a GitHub review of a linked person who holds `access.approve` may count as plan evidence.

/** The console page GitHub returns the person to; each App that links accounts names it as a callback URL. */
export const GITHUB_ACCOUNT_CALLBACK_PATH = '/account/github/callback'

/** The callback URL an App's settings name, for the console at `consoleOrigin`. */
export function gitHubAccountCallbackUrl(consoleOrigin: string): string {
	return `${consoleOrigin.replace(/\/+$/, '')}${GITHUB_ACCOUNT_CALLBACK_PATH}`
}

export interface GitHubAccountDto {
	/** GitHub's numeric user id: a login can be renamed, the id cannot. */
	readonly githubUserId: number
	/** The login when the account was linked. */
	readonly login: string
	readonly linkedAt: number
}

/** The signed-in person's GitHub account, and whether this installation can link one. */
export interface GitHubAccountLinkDto {
	readonly account: GitHubAccountDto | null
	/** A source connection's App can prove an account (its client secret is set) and Control reaches IAM. */
	readonly available: boolean
}

export interface StartGitHubAccountLinkResponse {
	/** GitHub's authorization page; the person returns to the console's callback page. */
	readonly url: string
}

/** What GitHub hands the callback page, posted back to Control from the session that started the link. */
export interface CompleteGitHubAccountLinkInput {
	readonly code: string
	readonly state: string
}

/** The App's client secret, which its owner generates in the App's settings; Control reads the client id from GitHub. */
export interface SetGitHubUserAuthorizationInput {
	readonly connectionId: string
	readonly clientSecret: string
}

/** Whether a connection's App links GitHub accounts, and the callback URL its settings must name. */
export interface GitHubAccountLinkingDto {
	readonly enabled: boolean
	readonly callbackUrl: string | null
}
