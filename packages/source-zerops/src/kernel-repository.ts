import type { GitHubAppPermissions, GitHubBuilderRepositoryClient, GitHubBuilderRepositoryRequest } from '@fabrika/github-app'
import type { SourceBuilderBinding } from './mutation-config'
import { SourceMutationError } from './mutation-store'

/** The composition owner resolves its own connection and secret custody, not a Source/Zerops HTTP endpoint. */
export interface SourceRepositoryConnection {
	readonly state: 'active' | 'inactive'
	readonly connectionId: string
	readonly githubAppId: string
	readonly credentialSha256: string
	readonly capability?: 'source-read' | 'builder-write'
	readonly permissions: GitHubAppPermissions
	readonly mintBuilderRepositoryClient?: (input: GitHubBuilderRepositoryRequest) => Promise<GitHubBuilderRepositoryClient>
}

export type SourceRepositoryClientFactory = (binding: SourceBuilderBinding, signal: AbortSignal) => Promise<GitHubBuilderRepositoryClient>

export function createSourceRepositoryClientFactory(options: {
	readonly resolveConnection: (binding: SourceBuilderBinding, signal: AbortSignal) => Promise<SourceRepositoryConnection>
}): SourceRepositoryClientFactory {
	return async (binding, signal) => {
		if (signal.aborted) throw new SourceMutationError('unavailable')
		try {
			const connection = await sourceAbortable(options.resolveConnection(binding, signal), signal)
			if (
				connection.state !== 'active' || connection.connectionId !== binding.connectionId || connection.githubAppId !== binding.githubAppId
				|| connection.credentialSha256 !== binding.credentialSha256 || connection.capability !== 'builder-write'
				|| connection.permissions.contents !== 'write' || connection.permissions.pull_requests !== 'write'
				|| connection.permissions.checks !== 'read' || connection.permissions.statuses !== 'read'
				|| connection.mintBuilderRepositoryClient === undefined
			) throw new SourceMutationError('forbidden')
			return await sourceAbortable(
				connection.mintBuilderRepositoryClient({
					installationId: binding.installationId,
					repositoryId: binding.repositoryId,
					owner: binding.owner,
					repository: binding.repository,
					allowedPaths: binding.allowedPaths,
					signal,
				}),
				signal,
			)
		} catch (error) {
			throw new SourceMutationError(error instanceof SourceMutationError ? error.code : 'unavailable')
		}
	}
}

export function sourceAbortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(new SourceMutationError('unavailable'))
	return new Promise((resolve, reject) => {
		let settled = false
		const finish = (result: { readonly value: T } | { readonly error: unknown }): void => {
			if (settled) return
			settled = true
			signal.removeEventListener('abort', abort)
			if ('value' in result) resolve(result.value)
			else reject(result.error)
		}
		const abort = (): void => finish({ error: new SourceMutationError('unavailable') })
		signal.addEventListener('abort', abort, { once: true })
		if (signal.aborted) abort()
		operation.then((value) => finish({ value }), (error: unknown) => finish({ error }))
	})
}
