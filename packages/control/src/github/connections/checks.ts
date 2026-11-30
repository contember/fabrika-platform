import { GitHubAppClient, type GitHubAppFetch, type GitHubChecksClient, type GitHubChecksOpenRequest, GitHubRequestError } from '@fabrika/github-app'
import type { Env } from '../../env'
import type { SourcePrivateBinding, SourceRepository } from '../source/types'
import { type GitHubAppCredential, readBoundAppCredential } from './credentials'

/** A Checks client for one repository, or GitHub's refusal to mint its token: the installation has not accepted Checks. */
export type ChecksAccess =
	| { readonly kind: 'open'; readonly client: GitHubChecksClient }
	| { readonly kind: 'not_accepted' }

export interface ChecksOpenInput extends SourcePrivateBinding {
	readonly repository: SourceRepository
	readonly signal: AbortSignal
}

/** Opens a repository's Checks client with the bound connection's own App, never another connection's. */
export type OpenChecks = (input: ChecksOpenInput) => Promise<ChecksAccess>

export type ChecksClientFactory = (credential: GitHubAppCredential) => Promise<{
	openChecks(input: GitHubChecksOpenRequest): Promise<GitHubChecksClient>
}>

export function gitHubChecksClientFactory(fetch?: GitHubAppFetch): ChecksClientFactory {
	return (credential) =>
		GitHubAppClient.create({ appId: credential.appId, privateKeyPem: credential.privateKeyPem, ...(fetch === undefined ? {} : { fetch }) })
}

/**
 * The vault-held App key of the bound connection, read per call. GitHub answers 422 to a token request for a permission
 * the installation does not hold, which is what an owner who has not accepted Checks yet leaves.
 */
export function vaultChecks(env: Env, createClient: ChecksClientFactory = gitHubChecksClientFactory()): OpenChecks {
	return async (input) => {
		const { installationId, credential } = await readBoundAppCredential(env, input, input.repository)
		const client = await createClient(credential)
		try {
			return {
				kind: 'open',
				client: await client.openChecks({
					installationId,
					owner: input.repository.owner,
					repository: input.repository.name,
					signal: input.signal,
				}),
			}
		} catch (error) {
			if (error instanceof GitHubRequestError && error.status === 422) return { kind: 'not_accepted' }
			throw error
		}
	}
}
