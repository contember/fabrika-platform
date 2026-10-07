import {
	GitHubBranchConflictError,
	GitHubNotFoundError,
	type GitHubRepositoryClient,
	GitHubStaleHeadError,
	type GitHubTreeEntry,
} from '@fabrika/github-app'
import {
	buildZeropsSourceWorkspaceResponse,
	WORKSPACE_MAX_TREE_ENTRIES,
	workspacePathSchema,
	type ZeropsSourceWorkspaceOperation,
	type ZeropsSourceWorkspaceRequest,
	type ZeropsSourceWorkspaceResponse,
	type ZeropsSourceWorkspaceResult,
	type ZeropsSourceWorkspaceResultOf,
} from '@fabrika/provider-zerops'
import { cancelled, SourceFailure } from './failure'
import { connectionClient, type SourceGitHubConnection } from './github-connection'

type TreeEntry = ZeropsSourceWorkspaceResultOf<'list-tree'>['entries'][number]

/**
 * Run one Git workspace operation through the binding's GitHub App. Control owns workspace identity and
 * policy; Source holds the credential and executes. The wire schema already limits writes to workspace branches.
 */
export async function runWorkspaceOperation(
	github: SourceGitHubConnection | undefined,
	request: ZeropsSourceWorkspaceRequest,
	signal: AbortSignal,
): Promise<ZeropsSourceWorkspaceResponse> {
	const client = connectionClient(github, request.binding.connectionId, 'workspace')
	let repository: GitHubRepositoryClient
	try {
		repository = await client.openRepository({
			installationId: request.binding.installationId,
			owner: request.repository.owner,
			repository: request.repository.name,
			signal,
		})
	} catch (error) {
		if (isAbort(error, signal)) throw cancelled('workspace')
		console.error('source workspace could not open the repository')
		throw new SourceFailure('internal', 'workspace', true, 502)
	}
	try {
		return buildZeropsSourceWorkspaceResponse(await dispatch(repository, request.operation, signal))
	} catch (error) {
		throw workspaceFailure(error, request.operation.kind, signal)
	}
}

async function dispatch(
	repository: GitHubRepositoryClient,
	operation: ZeropsSourceWorkspaceOperation,
	signal: AbortSignal,
): Promise<ZeropsSourceWorkspaceResult> {
	switch (operation.kind) {
		case 'read-branch': {
			const ref = await repository.readRef(operation.branch, signal)
			return { kind: 'read-branch', sha: ref?.sha ?? null }
		}
		case 'create-branch': {
			const ref = await repository.createBranch({ branch: operation.branch, fromSha: operation.fromSha, signal })
			return { kind: 'create-branch', sha: ref.sha }
		}
		case 'list-tree': {
			const listing = await repository.readTree(operation.commitSha, operation.directory, signal)
			// A path the wire cannot carry is left out rather than failing the whole listing.
			const representable = listing.entries.filter((entry) => workspacePathSchema.safeParse(entry.path).success)
			return {
				kind: 'list-tree',
				commitSha: listing.commitSha,
				entries: representable.slice(0, WORKSPACE_MAX_TREE_ENTRIES).map(treeEntry),
				truncated: listing.truncated || representable.length !== listing.entries.length
					|| representable.length > WORKSPACE_MAX_TREE_ENTRIES,
			}
		}
		case 'read-files': {
			const read = await repository.readFiles(operation.commitSha, operation.paths, signal)
			const contents = new Map(read.files.map((file) => [file.path, file.content]))
			return {
				kind: 'read-files',
				commitSha: read.commitSha,
				files: operation.paths.map((path) => ({ path, content: contents.get(path) ?? null })),
			}
		}
		case 'commit': {
			const commit = await repository.commitFiles({
				branch: operation.branch,
				expectedHeadSha: operation.expectedHeadSha,
				message: operation.message,
				author: operation.author,
				changes: operation.changes,
				signal,
			})
			return { kind: 'commit', sha: commit.sha }
		}
		case 'pull-request': {
			const pullRequest = await repository.openPullRequest({
				head: operation.head,
				base: operation.base,
				title: operation.title,
				body: operation.body,
				signal,
			})
			return { kind: 'pull-request', number: pullRequest.number, url: pullRequest.url, created: pullRequest.created }
		}
	}
}

function treeEntry(entry: GitHubTreeEntry): TreeEntry {
	if (entry.type === 'tree') return { path: entry.path, kind: 'directory' }
	if (entry.type === 'blob' && entry.mode !== '120000') return { path: entry.path, kind: 'file', size: entry.size }
	return { path: entry.path, kind: 'other' }
}

/** GitHub error bodies and messages never reach the response or the log; they may carry repository detail. */
function workspaceFailure(error: unknown, kind: ZeropsSourceWorkspaceOperation['kind'], signal: AbortSignal): SourceFailure {
	if (error instanceof SourceFailure) return error
	if (isAbort(error, signal)) return cancelled('workspace')
	if (error instanceof GitHubStaleHeadError) return new SourceFailure('stale_head', 'workspace', false, 409)
	if (error instanceof GitHubBranchConflictError) return new SourceFailure('commit_mismatch', 'workspace', false, 409)
	if (error instanceof GitHubNotFoundError) return new SourceFailure('ref_not_found', 'workspace', false, 404)
	if (error instanceof Error && error.name === 'TimeoutError') return new SourceFailure('internal', 'workspace', true, 504)
	console.error(`source workspace ${kind} failed`)
	return new SourceFailure('internal', 'workspace', false, 500)
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
	return signal.aborted || (error instanceof Error && error.name === 'AbortError')
}
