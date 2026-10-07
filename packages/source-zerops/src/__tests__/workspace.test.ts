import {
	GitHubBranchConflictError,
	GitHubNotFoundError,
	type GitHubRepositoryClient,
	type GitHubRepositoryOpenRequest,
	GitHubStaleHeadError,
	type GitHubTreeEntry,
} from '@fabrika/github-app'
import {
	buildZeropsSourceCredentialBundleV2,
	buildZeropsSourceWorkspaceRequest,
	decodeZeropsSourceErrorEnvelope,
	decodeZeropsSourceWorkspaceResponse,
	serializeZeropsSourceCredentialBundleV2,
	WORKSPACE_MAX_REQUEST_BYTES,
	workspaceResultOf,
	ZEROPS_SOURCE_PROTOCOL_VERSION_V2,
	ZEROPS_SOURCE_WORKSPACE_PATH_V2,
	zeropsSourceCredentialEnvV2,
	type ZeropsSourceErrorCode,
	type ZeropsSourceErrorStage,
	type ZeropsSourceWorkspaceOperation,
} from '@fabrika/provider-zerops'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { GitHubConnection } from '../github-connection'
import { ZeropsSourceService } from '../service'

const rpcKey = 'source-rpc-key-that-is-at-least-32-characters'
const connectionId = 'connection-1'
const target = {
	binding: { connectionId, installationId: 42 },
	repository: { owner: 'contember', name: 'fabrika-platform' },
}
const headSha = 'a'.repeat(40)
const nextSha = 'b'.repeat(40)
const secretText = 'ghs_installationTokenThatMustNeverLeak https://x-access-token:ghs_secret@github.com'
const credentialPem = `-----BEGIN PRIVATE KEY-----
MAMCAQE=
-----END PRIVATE KEY-----
`

interface RecordedCall {
	method: keyof GitHubRepositoryClient
	args: unknown[]
}

class FakeRepository implements GitHubRepositoryClient {
	readonly calls: RecordedCall[] = []
	failure: Error | undefined
	/** When set, `readRef` settles only when its signal aborts, like a GitHub call that never answers. */
	hangs = false
	treeEntries: readonly GitHubTreeEntry[] = []

	async readRef(branch: string, signal?: AbortSignal) {
		this.record('readRef', [branch, signal !== undefined])
		if (this.hangs) await abortedBy(signal)
		return branch === 'fabrika/missing' ? null : { branch, sha: headSha }
	}

	async readTree(commitSha: string, directory?: string, signal?: AbortSignal) {
		this.record('readTree', [commitSha, directory, signal !== undefined])
		return { commitSha, directory: directory ?? '', entries: this.treeEntries, truncated: false }
	}

	async readFiles(commitSha: string, paths: readonly string[], signal?: AbortSignal) {
		this.record('readFiles', [commitSha, paths, signal !== undefined])
		return {
			commitSha,
			files: [{ path: 'src/b.ts', content: 'b' }, { path: 'src/a.ts', content: '' }],
			missingPaths: ['src/gone.ts'],
		}
	}

	async createBranch(input: Parameters<GitHubRepositoryClient['createBranch']>[0]) {
		this.record('createBranch', [{ branch: input.branch, fromSha: input.fromSha, signal: input.signal !== undefined }])
		return { branch: input.branch, sha: input.fromSha }
	}

	async commitFiles(input: Parameters<GitHubRepositoryClient['commitFiles']>[0]) {
		const { signal, ...rest } = input
		this.record('commitFiles', [{ ...rest, signal: signal !== undefined }])
		return { sha: nextSha, treeSha: 'c'.repeat(40), parents: [input.expectedHeadSha] }
	}

	async openPullRequest(input: Parameters<GitHubRepositoryClient['openPullRequest']>[0]) {
		const { signal, ...rest } = input
		this.record('openPullRequest', [{ ...rest, signal: signal !== undefined }])
		return { number: 7, url: 'https://github.com/contember/fabrika-platform/pull/7', created: true }
	}

	private record(method: keyof GitHubRepositoryClient, args: unknown[]): void {
		this.calls.push({ method, args })
		if (this.failure !== undefined) throw this.failure
	}
}

interface Fixture {
	service: ZeropsSourceService
	repository: FakeRepository
	opened: GitHubRepositoryOpenRequest[]
	openFailure: { error: Error | undefined }
}

function abortedBy(signal: AbortSignal | undefined): Promise<never> {
	return new Promise((_, reject) => {
		signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
	})
}

async function fixture(workspaceTimeoutMs?: number): Promise<Fixture> {
	const repository = new FakeRepository()
	const opened: GitHubRepositoryOpenRequest[] = []
	const openFailure: Fixture['openFailure'] = { error: undefined }
	const credentialBundle = serializeZeropsSourceCredentialBundleV2(buildZeropsSourceCredentialBundleV2({
		connectionId,
		githubAppId: '123',
		privateKeyPem: credentialPem,
	}))
	const github = await GitHubConnection.create({
		credentialSlotsV2: [{ name: await zeropsSourceCredentialEnvV2(connectionId), credentialBundle }],
		createClient: async () => ({
			getAuthenticatedApp: async () => {
				throw new Error('not expected')
			},
			resolveInstallationId: async () => null,
			mintRepositoryToken: async () => {
				throw new Error('not expected')
			},
			openRepository: async (input) => {
				opened.push(input)
				if (openFailure.error !== undefined) throw openFailure.error
				return repository
			},
		}),
	})
	const service = new ZeropsSourceService({
		rpcKey,
		github,
		...(workspaceTimeoutMs === undefined ? {} : { operationTimeoutsMs: { workspace: workspaceTimeoutMs } }),
	})
	return { service, repository, opened, openFailure }
}

function workspaceRequest(body: unknown, key = rpcKey): Request {
	return new Request(`http://source.test${ZEROPS_SOURCE_WORKSPACE_PATH_V2}`, {
		method: 'POST',
		headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
		body: typeof body === 'string' ? body : JSON.stringify(body),
	})
}

async function run(service: ZeropsSourceService, operation: ZeropsSourceWorkspaceOperation) {
	const response = await service.fetch(workspaceRequest(buildZeropsSourceWorkspaceRequest(target, operation)))
	expect(response.status).toBe(200)
	return decodeZeropsSourceWorkspaceResponse(await response.json())
}

async function expectFailure(
	response: Response,
	status: number,
	code: ZeropsSourceErrorCode,
	stage: ZeropsSourceErrorStage,
	retryable: boolean,
): Promise<string> {
	expect(response.status).toBe(status)
	const text = await response.text()
	expect(decodeZeropsSourceErrorEnvelope(JSON.parse(text))).toEqual({ error: { code, stage, retryable } })
	return text
}

let errorLog: ReturnType<typeof spyOn<Console, 'error'>>

beforeEach(() => {
	errorLog = spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
	errorLog.mockRestore()
})

describe('workspace route', () => {
	test('requires the RPC key', async () => {
		const { service, opened } = await fixture()
		const response = await service.fetch(
			workspaceRequest(buildZeropsSourceWorkspaceRequest(target, { kind: 'read-branch', branch: 'main' }), 'wrong-key'),
		)
		await expectFailure(response, 401, 'unauthorized', 'authenticate', false)
		expect(opened).toEqual([])
	})

	test('opens the binding repository and reads a branch', async () => {
		const { service, repository, opened } = await fixture()
		const found = await run(service, { kind: 'read-branch', branch: 'main' })
		expect(workspaceResultOf('read-branch', found)).toEqual({ kind: 'read-branch', sha: headSha })
		const missing = await run(service, { kind: 'read-branch', branch: 'fabrika/missing' })
		expect(workspaceResultOf('read-branch', missing).sha).toBeNull()
		expect(opened.map(({ signal, ...rest }) => ({ ...rest, signal: signal !== undefined }))).toEqual([
			{ installationId: 42, owner: 'contember', repository: 'fabrika-platform', signal: true },
			{ installationId: 42, owner: 'contember', repository: 'fabrika-platform', signal: true },
		])
		expect(repository.calls).toEqual([
			{ method: 'readRef', args: ['main', true] },
			{ method: 'readRef', args: ['fabrika/missing', true] },
		])
	})

	test('creates a workspace branch', async () => {
		const { service, repository } = await fixture()
		const response = await run(service, { kind: 'create-branch', branch: 'fabrika/ws-1', fromSha: headSha })
		expect(workspaceResultOf('create-branch', response)).toEqual({ kind: 'create-branch', sha: headSha })
		expect(repository.calls).toEqual([{ method: 'createBranch', args: [{ branch: 'fabrika/ws-1', fromSha: headSha, signal: true }] }])
	})

	test('lists a tree, classifying entries by git mode', async () => {
		const { service, repository } = await fixture()
		repository.treeEntries = [
			{ path: 'src', sha: 'd'.repeat(40), type: 'tree', mode: '040000' },
			{ path: 'src/a.ts', sha: 'd'.repeat(40), type: 'blob', mode: '100644', size: 12 },
			{ path: 'bin/run', sha: 'd'.repeat(40), type: 'blob', mode: '100755', size: 3 },
			{ path: 'link', sha: 'd'.repeat(40), type: 'blob', mode: '120000', size: 5 },
			{ path: 'vendor/lib', sha: 'd'.repeat(40), type: 'commit', mode: '160000' },
		]
		const response = await run(service, { kind: 'list-tree', commitSha: headSha, directory: 'src' })
		expect(workspaceResultOf('list-tree', response)).toEqual({
			kind: 'list-tree',
			commitSha: headSha,
			entries: [
				{ path: 'src', kind: 'directory' },
				{ path: 'src/a.ts', kind: 'file', size: 12 },
				{ path: 'bin/run', kind: 'file', size: 3 },
				{ path: 'link', kind: 'other' },
				{ path: 'vendor/lib', kind: 'other' },
			],
			truncated: false,
		})
		expect(repository.calls).toEqual([{ method: 'readTree', args: [headSha, 'src', true] }])
	})

	test('leaves out tree entries the wire cannot carry and marks the listing truncated', async () => {
		const { service, repository } = await fixture()
		repository.treeEntries = [
			{ path: 'src/a.ts', sha: 'd'.repeat(40), type: 'blob', mode: '100644', size: 1 },
			{ path: `deep/${'x'.repeat(600)}`, sha: 'd'.repeat(40), type: 'blob', mode: '100644', size: 1 },
			{ path: 'bad\u0001name', sha: 'd'.repeat(40), type: 'blob', mode: '100644', size: 1 },
		]
		const response = await run(service, { kind: 'list-tree', commitSha: headSha })
		expect(workspaceResultOf('list-tree', response)).toEqual({
			kind: 'list-tree',
			commitSha: headSha,
			entries: [{ path: 'src/a.ts', kind: 'file', size: 1 }],
			truncated: true,
		})
	})

	test('reads files in request order with missing paths as null', async () => {
		const { service, repository } = await fixture()
		const paths = ['src/a.ts', 'src/gone.ts', 'src/b.ts']
		const response = await run(service, { kind: 'read-files', commitSha: headSha, paths })
		expect(workspaceResultOf('read-files', response)).toEqual({
			kind: 'read-files',
			commitSha: headSha,
			files: [
				{ path: 'src/a.ts', content: '' },
				{ path: 'src/gone.ts', content: null },
				{ path: 'src/b.ts', content: 'b' },
			],
		})
		expect(repository.calls).toEqual([{ method: 'readFiles', args: [headSha, paths, true] }])
	})

	test('commits changes to a workspace branch, accepting a body above the deploy RPC limit', async () => {
		const { service, repository } = await fixture()
		const large = 'x'.repeat(200 * 1024)
		const operation: ZeropsSourceWorkspaceOperation = {
			kind: 'commit',
			branch: 'fabrika/ws-1',
			expectedHeadSha: headSha,
			message: 'Edit through MCP',
			author: { name: 'Jane Doe', email: 'jane@example.com' },
			changes: [{ path: 'src/a.ts', content: large }, { path: 'src/old.ts', content: null }],
		}
		const response = await run(service, operation)
		expect(workspaceResultOf('commit', response)).toEqual({ kind: 'commit', sha: nextSha })
		expect(repository.calls).toEqual([{
			method: 'commitFiles',
			args: [{
				branch: 'fabrika/ws-1',
				expectedHeadSha: headSha,
				message: 'Edit through MCP',
				author: { name: 'Jane Doe', email: 'jane@example.com' },
				changes: [{ path: 'src/a.ts', content: large }, { path: 'src/old.ts', content: null }],
				signal: true,
			}],
		}])
	})

	test('opens a pull request from a workspace branch', async () => {
		const { service, repository } = await fixture()
		const response = await run(service, { kind: 'pull-request', head: 'fabrika/ws-1', base: 'main', title: 'Change', body: 'Details' })
		expect(workspaceResultOf('pull-request', response)).toEqual({
			kind: 'pull-request',
			number: 7,
			url: 'https://github.com/contember/fabrika-platform/pull/7',
			created: true,
		})
		expect(repository.calls).toEqual([{
			method: 'openPullRequest',
			args: [{ head: 'fabrika/ws-1', base: 'main', title: 'Change', body: 'Details', signal: true }],
		}])
	})

	test('maps a stale head to 409 stale_head', async () => {
		const { service, repository } = await fixture()
		repository.failure = new GitHubStaleHeadError()
		const response = await service.fetch(workspaceRequest(buildZeropsSourceWorkspaceRequest(target, {
			kind: 'commit',
			branch: 'fabrika/ws-1',
			expectedHeadSha: headSha,
			message: 'Edit',
			author: { name: 'Jane Doe', email: 'jane@example.com' },
			changes: [{ path: 'a.txt', content: 'a' }],
		})))
		await expectFailure(response, 409, 'stale_head', 'workspace', false)
	})

	test('maps a branch that exists elsewhere to 409 commit_mismatch', async () => {
		const { service, repository } = await fixture()
		repository.failure = new GitHubBranchConflictError()
		const response = await service.fetch(
			workspaceRequest(buildZeropsSourceWorkspaceRequest(target, { kind: 'create-branch', branch: 'fabrika/ws-1', fromSha: headSha })),
		)
		await expectFailure(response, 409, 'commit_mismatch', 'workspace', false)
	})

	test('maps an unknown commit to 404 ref_not_found', async () => {
		const { service, repository } = await fixture()
		repository.failure = new GitHubNotFoundError()
		const response = await service.fetch(
			workspaceRequest(buildZeropsSourceWorkspaceRequest(target, { kind: 'list-tree', commitSha: headSha })),
		)
		await expectFailure(response, 404, 'ref_not_found', 'workspace', false)
	})

	test('bounds an operation by the workspace deadline', async () => {
		const { service, repository } = await fixture(20)
		repository.hangs = true
		const response = await service.fetch(
			workspaceRequest(buildZeropsSourceWorkspaceRequest(target, { kind: 'read-branch', branch: 'main' })),
		)
		await expectFailure(response, 504, 'internal', 'workspace', true)
	})

	test('refuses a connection without a credential before touching GitHub', async () => {
		const { service, opened } = await fixture()
		const response = await service.fetch(workspaceRequest(buildZeropsSourceWorkspaceRequest(
			{ ...target, binding: { connectionId: 'connection-unknown', installationId: 42 } },
			{ kind: 'read-branch', branch: 'main' },
		)))
		await expectFailure(response, 404, 'installation_not_found', 'workspace', false)
		expect(opened).toEqual([])
	})

	test('refuses a body above the workspace limit', async () => {
		const { service, opened } = await fixture()
		const response = await service.fetch(workspaceRequest(`"${'x'.repeat(WORKSPACE_MAX_REQUEST_BYTES)}"`))
		await expectFailure(response, 413, 'invalid_request', 'validate', false)
		expect(opened).toEqual([])
	})

	test('refuses a write outside workspace branches at the wire boundary', async () => {
		const { service, opened } = await fixture()
		const response = await service.fetch(workspaceRequest({
			protocolVersion: ZEROPS_SOURCE_PROTOCOL_VERSION_V2,
			...target,
			operation: { kind: 'create-branch', branch: 'main', fromSha: headSha },
		}))
		await expectFailure(response, 400, 'invalid_request', 'validate', false)
		expect(opened).toEqual([])
	})

	test('never echoes GitHub error text when an operation fails', async () => {
		const { service, repository } = await fixture()
		repository.failure = new Error(secretText)
		const response = await service.fetch(
			workspaceRequest(buildZeropsSourceWorkspaceRequest(target, { kind: 'read-files', commitSha: headSha, paths: ['a.txt'] })),
		)
		const body = await expectFailure(response, 500, 'internal', 'workspace', false)
		expect(body).not.toContain('ghs_')
		expect(JSON.stringify(errorLog.mock.calls)).not.toContain('ghs_')
	})

	test('reports a repository that cannot be opened as retryable without its error text', async () => {
		const { service, openFailure } = await fixture()
		openFailure.error = new Error(secretText)
		const response = await service.fetch(
			workspaceRequest(buildZeropsSourceWorkspaceRequest(target, { kind: 'read-branch', branch: 'main' })),
		)
		const body = await expectFailure(response, 502, 'internal', 'workspace', true)
		expect(body).not.toContain('ghs_')
		expect(JSON.stringify(errorLog.mock.calls)).not.toContain('ghs_')
	})
})
