import type { ZeropsSourceWorkspaceTarget } from '@fabrika/provider-zerops'
import { WorkspaceSourceError, type WorkspaceSourceErrorKind, type WorkspaceSourcePort, type WorkspaceSourceTarget } from '../workspace-source-port'
import { type HttpZeropsSourceClient, ZeropsSourceClientError } from './source-client'

type WorkspaceClient = Pick<HttpZeropsSourceClient, 'workspace'>

/** The Zerops Source service as the shared layer's `WorkspaceSourcePort`. */
export function zeropsWorkspaceSource(client: WorkspaceClient): WorkspaceSourcePort {
	return {
		readBranch: async ({ target, branch, signal }) => (await call(() => client.workspace(wire(target), { kind: 'read-branch', branch }, signal))).sha,
		createBranch: async ({ target, branch, fromSha, signal }) =>
			(await call(() => client.workspace(wire(target), { kind: 'create-branch', branch, fromSha }, signal))).sha,
		listTree: async ({ target, commitSha, directory, signal }) => {
			const result = await call(() =>
				client.workspace(wire(target), { kind: 'list-tree', commitSha, ...(directory === undefined ? {} : { directory }) }, signal)
			)
			return { commitSha: result.commitSha, entries: result.entries, truncated: result.truncated }
		},
		readFiles: async ({ target, commitSha, paths, signal }) => {
			const result = await call(() => client.workspace(wire(target), { kind: 'read-files', commitSha, paths: [...paths] }, signal))
			return { commitSha: result.commitSha, files: result.files }
		},
		commit: async ({ target, branch, expectedHeadSha, message, author, changes, signal }) =>
			(await call(() =>
				client.workspace(wire(target), {
					kind: 'commit',
					branch,
					expectedHeadSha,
					message,
					author: { name: author.name, email: author.email },
					changes: changes.map((change) => ({ path: change.path, content: change.content })),
				}, signal)
			)).sha,
		openPullRequest: async ({ target, head, base, title, body, signal }) => {
			const result = await call(() => client.workspace(wire(target), { kind: 'pull-request', head, base, title, body }, signal))
			return { number: result.number, url: result.url, created: result.created }
		},
	}
}

function wire(target: WorkspaceSourceTarget): ZeropsSourceWorkspaceTarget {
	return {
		binding: { connectionId: target.connectionId, installationId: target.installationId },
		repository: { owner: target.owner, name: target.repository },
	}
}

async function call<T>(operation: () => Promise<T>): Promise<T> {
	try {
		return await operation()
	} catch (cause) {
		if (cause instanceof ZeropsSourceClientError) throw new WorkspaceSourceError(errorKind(cause))
		throw cause
	}
}

function errorKind(error: ZeropsSourceClientError): WorkspaceSourceErrorKind {
	if (error.code === 'stale_head') return 'stale_head'
	if (error.code === 'ref_not_found' || error.code === 'repository_not_found') return 'not_found'
	if (error.code === 'commit_mismatch') return 'conflict'
	if (error.code === 'invalid_request') return 'invalid_request'
	return 'unavailable'
}
