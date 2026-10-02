export function configurationError(): Error {
	return new Error('GitHub App configuration is invalid')
}

export function requestStatusError(status: number): Error {
	return new Error(`GitHub App request failed with status ${status}`)
}

export function responseError(): Error {
	return new Error('GitHub App response is invalid')
}

export type GitHubRepositoryErrorCode = 'rejected' | 'stale' | 'checks_not_passed' | 'invalid_response' | 'outcome_unknown'

export class GitHubRepositoryError extends Error {
	readonly outcome: 'failed' | 'unknown'

	constructor(readonly code: GitHubRepositoryErrorCode, readonly status?: number) {
		super(`GitHub repository operation ${code}${status === undefined ? '' : ` (${status})`}`)
		this.name = 'GitHubRepositoryError'
		this.outcome = code === 'outcome_unknown' ? 'unknown' : 'failed'
	}
}
