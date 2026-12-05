import type { ProviderSourceBinding } from '@fabrika/provider-contract'
import { parseGitHubRepo } from '../triggers/push-event'
import type { GitHubConnectionStore } from './store'

/**
 * The connection of the account that owns the repository, as a binding, or null when it has none. A provider that
 * refuses anonymous reads (`ProviderSourceCapabilities.anonymous`) reads an application without a binding through it,
 * so a read never falls back to anonymous there (ADR-0029).
 */
export async function ownerConnectionBinding(
	connections: Pick<GitHubConnectionStore, 'getConnectionByOwner'>,
	repoUrl: string,
): Promise<ProviderSourceBinding | null> {
	const repository = parseGitHubRepo(repoUrl)
	return repository === null ? null : await ownerConnection(connections, repository.owner)
}

/** The connection of `owner`, as a binding, or null when it has none. */
export async function ownerConnection(
	connections: Pick<GitHubConnectionStore, 'getConnectionByOwner'>,
	owner: string,
): Promise<ProviderSourceBinding | null> {
	const connection = await connections.getConnectionByOwner(owner)
	if (connection === null || connection.installationAccountLogin.toLowerCase() !== owner.toLowerCase()) return null
	return { connectionId: connection.connectionId, installationId: connection.installationId }
}

/** Why an installation that refuses anonymous reads refuses a repository whose owner has no connection, and the fix. */
export function anonymousSourceRefusal(repoUrl: string): string {
	const owner = parseGitHubRepo(repoUrl)?.owner ?? repoUrl
	return `this installation does not read a GitHub repository anonymously, and ${owner} has no GitHub source connection: `
		+ `connect the GitHub App for ${owner} in Settings → Source, so ${repoUrl} is read through it`
}
