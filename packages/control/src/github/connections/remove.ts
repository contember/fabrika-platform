import type { GitHubSourceConnectionRemoveDto } from '@fabrika/control-contract'
import { parseGitHubRepo } from '../triggers/push-event'
import { audit, requireHuman, type SourceConnectionWorkflowDeps } from './context'
import { SourceConnectionWorkflowError } from './errors'

const MAX_CONNECTION_ID_LENGTH = 128

/**
 * Remove a GitHub source connection, so an account whose App was uninstalled, or that is no longer wanted, can be
 * connected again. Refused (409) while an application builds from it: one bound to it, or one with no binding whose
 * repository its account owns, which a provider that refuses anonymous reads reads through it. The App and its
 * installation stay on GitHub; the account's owner deletes them there.
 */
export async function removeSourceConnection(deps: SourceConnectionWorkflowDeps, connectionId: string): Promise<GitHubSourceConnectionRemoveDto> {
	requireHuman(deps.auth)
	if (connectionId === '' || connectionId.length > MAX_CONNECTION_ID_LENGTH) throw new SourceConnectionWorkflowError(400)
	const connections = deps.env.REPOSITORIES.githubConnections
	// The owner alone, so a connection whose stored record no longer decodes (listed repair-required) can be removed too.
	const account = await connections.getConnectionOwner(connectionId)
	if (account === null) throw new SourceConnectionWorkflowError(404)
	const owner = account.toLowerCase()
	const readThrough = (await connections.unboundAppRepositories()).some((url) => parseGitHubRepo(url)?.owner.toLowerCase() === owner)
	if (readThrough) throw new SourceConnectionWorkflowError(409, 'an application still reads its repository through this connection')
	// The batch refuses a connection an application row already binds when it runs. It does not close the race with a
	// binding written after this removal commits (`apps.github_connection_id` has no foreign key): such an application
	// fails closed, because its source binding no longer resolves and no credential is left to read through.
	const removed = await connections.removeUnboundConnection(connectionId)
	if (removed === null) {
		// Gone meanwhile (a second removal won) is a 404; still present means an application is bound to it.
		if ((await connections.getConnectionOwner(connectionId)) === null) throw new SourceConnectionWorkflowError(404)
		throw new SourceConnectionWorkflowError(409, 'an application is still bound to this connection')
	}
	// The row is gone after this, so the record keeps the account it belonged to.
	await audit(deps.auth, 'source.connection.remove', removed.connectionId, { owner: removed.owner })
	return removed
}
