import { GitHubAppClient, type GitHubAppFetch, type GitHubPullRequestReviewsClient } from '@fabrika/github-app'
import type { Env } from '../../env'
import type { SourcePrivateBinding, SourceRepository } from '../source/types'
import { type GitHubAppCredential, readBoundAppCredential } from './credentials'

export interface PullRequestReviewsOpenInput extends SourcePrivateBinding {
	readonly repository: SourceRepository
	readonly signal: AbortSignal
}

/** Opens a repository's pull request and review reads with the bound connection's own App, never another connection's. */
export type OpenPullRequestReviews = (input: PullRequestReviewsOpenInput) => Promise<GitHubPullRequestReviewsClient>

export type PullRequestReviewsClientFactory = (credential: GitHubAppCredential) => Promise<{
	openPullRequestReviews: GitHubAppClient['openPullRequestReviews']
}>

export function gitHubReviewsClientFactory(fetch?: GitHubAppFetch): PullRequestReviewsClientFactory {
	return (credential) =>
		GitHubAppClient.create({ appId: credential.appId, privateKeyPem: credential.privateKeyPem, ...(fetch === undefined ? {} : { fetch }) })
}

/** The vault-held App key of the bound connection, read per call; the token it mints reads contents and pull requests only. */
export function vaultPullRequestReviews(
	env: Env,
	createClient: PullRequestReviewsClientFactory = gitHubReviewsClientFactory(),
): OpenPullRequestReviews {
	return async (input) => {
		const { installationId, credential } = await readBoundAppCredential(env, input, input.repository)
		const client = await createClient(credential)
		return await client.openPullRequestReviews({
			installationId,
			owner: input.repository.owner,
			repository: input.repository.name,
			signal: input.signal,
		})
	}
}
