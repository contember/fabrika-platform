import type { GitWorkspaceSourceAuthorityDto, GitWorkspaceSourceRequest } from '@fabrika/control-contract'
import type {
	GitHubBuilderRepositoryClient,
	GitHubCommit,
	GitHubMutationBoundary,
	GitHubPullRequest,
	GitHubReadRepositoryClient,
} from '@fabrika/github-app'
import type { SqlDatabase } from '@fabrika/platform'
import { describe, expect, test } from 'bun:test'
import { createPostgres, hasPostgres } from '../../../platform-node/src/__tests__/helpers/postgres'
import { createSourceBindingResolver } from '../mutation-config'
import type { SourceBuilderBinding } from '../mutation-config'
import { SqlSourceMutationStore } from '../mutation-store'
import { ZeropsSourceService } from '../service'
import { HttpGitWorkspaceSourceClient } from '../workspace-client'
import { SourceGitWorkspaces } from '../workspace-kernel'
import { SourceTestDatabase } from './mutation-database'

const base = 'a'.repeat(40)
const actor = { principalId: 'person', actorId: 'assistant', delegationId: 'delegation' }
const registration = { appId: 'app', env: 'preview', provider: 'zerops', sha256: 'd'.repeat(64) }
const binding: SourceBuilderBinding = {
	appId: 'app',
	env: 'preview',
	registrationSha256: registration.sha256,
	connectionId: 'connection',
	githubAppId: '123',
	credentialSha256: 'e'.repeat(64),
	installationId: 42,
	repositoryId: 100,
	owner: 'example',
	repository: 'app',
	ref: 'refs/heads/approved',
	baseRef: 'refs/heads/main',
	allowedPaths: ['src/app.ts', 'zerops.yaml'],
	workspaceWritableDirectories: ['src', 'migrations'],
	requiredChecks: [],
}
function authority(id = 'workspace'): GitWorkspaceSourceAuthorityDto {
	return {
		workspaceId: id,
		bindingId: 'binding',
		workingRef: `refs/heads/workspaces/${id}`,
		actor,
		registration,
		source: {
			provider: 'zerops',
			connectionId: 'connection',
			installationId: 42,
			owner: 'example',
			repository: 'app',
			ref: `refs/heads/workspaces/${id}`,
			baseRef: 'refs/heads/main',
		},
	}
}
function create(id = 'workspace'): GitWorkspaceSourceRequest<'create'> {
	return {
		authority: authority(id),
		operation: { kind: 'create', request: { bindingId: 'binding', operationId: `create-${id}`, expectedHeadSha: base } },
	}
}
function edit(operationId: string, expectedHeadSha: string, id = 'workspace'): GitWorkspaceSourceRequest<'edit'> {
	return {
		authority: authority(id),
		operation: {
			kind: 'edit',
			request: {
				workspaceId: id,
				operationId,
				expectedHeadSha,
				message: operationId,
				files: [{ kind: 'put', path: 'src/new.ts', content: operationId }],
			},
		},
	}
}
function status(operationId: string, id = 'workspace'): GitWorkspaceSourceRequest<'status'> {
	return { authority: authority(id), operation: { kind: 'status', request: { workspaceId: id, operationId } } }
}

function repository() {
	const refs = new Map([['main', base]])
	const commits = new Map<string, GitHubCommit>([[base, { sha: base, treeSha: base, parents: [], message: 'base' }]])
	const contents = new Map<string, Map<string, string>>([[base, new Map([['src/app.ts', 'base app'], ['zerops.yaml', 'trusted recipe']])]])
	let calls = 0
	let lose: 'commit' | 'update' | 'branch' | 'pr' | undefined
	let pr: GitHubPullRequest | null = null
	const dispatch = async (boundary: GitHubMutationBoundary | undefined) => {
		if (boundary === undefined) throw new Error('missing durable boundary')
		;(await boundary.prepare()).beforeDispatch()
		calls++
	}
	const read: GitHubReadRepositoryClient = {
		async readRef(branch) {
			const sha = refs.get(branch)
			return sha === undefined ? null : { branch, sha }
		},
		async readCommit(sha) {
			const commit = commits.get(sha)
			if (commit === undefined) throw new Error('missing')
			return commit
		},
		async readFiles(commitSha, paths) {
			const files = contents.get(commitSha)
			if (files === undefined) throw new Error('missing')
			return {
				commitSha,
				treeSha: commitSha,
				files: paths.flatMap(path => {
					const content = files.get(path)
					return content === undefined ? [] : [{ path, content, blobSha: base, size: Buffer.byteLength(content) }]
				}),
				missingPaths: paths.filter(path => !files.has(path)),
			}
		},
		async readTree(commitSha, directory = '') {
			return {
				commitSha,
				treeSha: commitSha,
				directory,
				entries: directory === ''
					? [{ path: 'src', type: 'tree', mode: '040000', sha: base }, { path: 'zerops.yaml', type: 'blob', mode: '100644', sha: base, size: 14 }]
					: [{ path: `${directory}/app.ts`, type: 'blob', mode: '100644', sha: base, size: 8 }],
			}
		},
	}
	const write: GitHubBuilderRepositoryClient = {
		readRef: read.readRef,
		readCommit: read.readCommit,
		async createBranch(input) {
			if (refs.has(input.branch) || refs.get(input.baseBranch) !== input.expectedBaseSha) throw new Error('stale')
			await dispatch(input.mutationBoundary)
			refs.set(input.branch, input.commitSha)
			if (lose === 'branch') throw new Error('lost branch response')
			return { branch: input.branch, sha: input.commitSha }
		},
		async createCommit(input) {
			await dispatch(input.mutationBoundary)
			const sha = calls.toString(16).padStart(40, '0')
			const commit = { sha, treeSha: sha, parents: [input.parentSha], message: input.message }
			commits.set(sha, commit)
			const files = new Map(contents.get(input.parentSha))
			for (const file of input.files) {
				if (file.content === null) files.delete(file.path)
				else files.set(file.path, file.content)
			}
			contents.set(sha, files)
			if (lose === 'commit') throw new Error('lost commit response')
			return commit
		},
		async updateBranch(input) {
			if (refs.get(input.branch) !== input.expectedHeadSha || commits.get(input.commitSha)?.parents[0] !== input.expectedHeadSha) {
				throw new Error('stale')
			}
			await dispatch(input.mutationBoundary)
			refs.set(input.branch, input.commitSha)
			if (lose === 'update') throw new Error('lost update response')
			return { branch: input.branch, sha: input.commitSha }
		},
		async reconcilePullRequest() {
			return pr
		},
		async createPullRequest(input) {
			await dispatch(input.mutationBoundary)
			pr = {
				number: 1,
				url: 'https://github.com/example/app/pull/1',
				state: 'open',
				draft: false,
				merged: false,
				mergeable: true,
				mergeableState: 'clean',
				mergeCommitSha: null,
				head: { branch: input.headBranch, sha: input.expectedHeadSha },
				base: { branch: input.baseBranch, sha: input.expectedBaseSha },
			}
			if (lose === 'pr') throw new Error('lost PR response')
			return pr
		},
		async readPullRequest() {
			if (pr === null) throw new Error('missing')
			return pr
		},
		async readCheckEvidence(sha) {
			return { sha, checks: [], statuses: [] }
		},
		async mergePullRequest() {
			throw new Error('must not merge')
		},
		async reconcileMerge() {
			throw new Error('must not merge')
		},
	}
	return {
		read,
		write,
		refs,
		calls: () => calls,
		lose: (value: typeof lose) => {
			lose = value
		},
	}
}

async function harness(db: SqlDatabase) {
	const store = new SqlSourceMutationStore(db)
	await store.initialize()
	const repo = repository()
	const kernel = () =>
		new SourceGitWorkspaces({
			store: new SqlSourceMutationStore(db),
			bindingResolver: createSourceBindingResolver({ provider: 'zerops', bindings: [binding] }),
			repositoryClient: async () => repo.write,
			readRepositoryClient: async () => repo.read,
			now: () => 1790899200,
		})
	const service = new ZeropsSourceService({ rpcKey: 'k'.repeat(32), gitWorkspaces: kernel() })
	const server = Bun.serve({ port: 0, fetch: request => service.fetch(request) })
	const client = new HttpGitWorkspaceSourceClient({ baseUrl: server.url.origin, rpcKey: 'k'.repeat(32) })
	return { repo, kernel, client, server, close: () => server.stop(true) }
}

for (const backend of ['sqlite', 'postgres']) {
	describe(backend, () => {
		async function run(verify: (fixture: Awaited<ReturnType<typeof harness>>) => Promise<void>) {
			const sqlite = backend === 'sqlite' ? new SourceTestDatabase() : undefined
			const postgres = backend === 'postgres' ? await createPostgres('git_workspaces') : undefined
			const db = sqlite ?? postgres?.db
			if (db === undefined) throw new Error('missing database')
			const fixture = await harness(db)
			try {
				await verify(fixture)
			} finally {
				await fixture.close()
				sqlite?.sqlite.close()
				await postgres?.close()
			}
		}
		const check = test.skipIf(backend === 'postgres' && !hasPostgres)
		check('private HTTP bootstrap, two ordinary edits, immutable reads, tree and explicit PR', async () =>
			run(async ({ client, repo }) => {
				const inspection = await client.inspectBinding({
					bindingId: 'binding',
					source: { ...authority().source, ref: binding.baseRef },
					registration,
					actor,
				})
				expect(inspection.baseSha).toBe(base)
				expect((await client.create(create())).state).toBe('completed')
				const first = await client.edit(edit('first', base))
				if (first.state !== 'completed' || first.result.kind !== 'edit') throw new Error('edit failed')
				const second = await client.edit(edit('second', first.result.headSha))
				if (second.state !== 'completed' || second.result.kind !== 'edit') throw new Error('edit failed')
				expect(second.result.headSha).not.toBe(first.result.headSha)
				expect((await client.edit(edit('stale', base))).state).toBe('failed')
				expect(
					await client.readFiles({
						authority: authority(),
						operation: { kind: 'read-files', request: { workspaceId: 'workspace', commitSha: first.result.headSha, paths: ['src/new.ts', 'zerops.yaml'] } },
					}),
				).toMatchObject({ files: [{ content: 'first' }, { content: 'trusted recipe' }] })
				expect(
					(await client.listFiles({
						authority: authority(),
						operation: { kind: 'list-files', request: { workspaceId: 'workspace', commitSha: second.result.headSha } },
					})).entries,
				).toEqual([{ path: 'src', kind: 'directory' }, { path: 'zerops.yaml', kind: 'file' }])
				const input: GitWorkspaceSourceRequest<'pull-request'> = {
					authority: authority(),
					operation: {
						kind: 'pull-request',
						request: { workspaceId: 'workspace', operationId: 'pr', expectedHeadSha: second.result.headSha, title: 'App', body: '' },
					},
				}
				expect((await client.pullRequest(input)).state).toBe('completed')
				const calls = repo.calls()
				expect(await client.pullRequest(input)).toEqual(await client.status(status('pr')))
				expect(repo.calls()).toBe(calls)
			}))
		check('cross-workspace SHA, actor, input, registration and recipe-path denial', async () =>
			run(async ({ client }) => {
				await client.create(create())
				await client.create(create('other'))
				const changed = await client.edit(edit('first', base))
				if (changed.state !== 'completed' || changed.result.kind !== 'edit') throw new Error('edit failed')
				await expect(
					client.readFiles({
						authority: authority('other'),
						operation: { kind: 'read-files', request: { workspaceId: 'other', commitSha: changed.result.headSha, paths: ['src/new.ts'] } },
					}),
				).rejects.toThrow('forbidden')
				await expect(
					client.edit({
						...edit('first', base),
						operation: { kind: 'edit', request: { ...edit('first', base).operation.request, message: 'different' } },
					}),
				).rejects.toThrow('conflict')
				await expect(client.status({ ...status('first'), authority: { ...authority(), actor: { ...actor, actorId: 'other' } } })).rejects.toThrow(
					'conflict',
				)
				await expect(
					client.edit({ ...edit('wrong-owner', changed.result.headSha), authority: { ...authority(), actor: { ...actor, principalId: 'other' } } }),
				).rejects.toThrow('forbidden')
				await expect(
					client.create({
						...create('bad-registration'),
						authority: { ...authority('bad-registration'), registration: { ...registration, sha256: '0'.repeat(64) } },
					}),
				).rejects.toThrow('forbidden')
				await expect(
					client.edit({
						...edit('recipe', changed.result.headSha),
						operation: {
							kind: 'edit',
							request: { ...edit('recipe', changed.result.headSha).operation.request, files: [{ kind: 'put', path: 'zerops.yaml', content: 'bad' }] },
						},
					}),
				).rejects.toThrow()
				await expect(
					client.edit({
						...edit('outside', changed.result.headSha),
						operation: {
							kind: 'edit',
							request: { ...edit('outside', changed.result.headSha).operation.request, files: [{ kind: 'put', path: 'secret.txt', content: 'bad' }] },
						},
					}),
				).rejects.toThrow('forbidden')
			}))
		check('lost branch and update responses reconcile read-only across kernel restart', async () =>
			run(async ({ client, repo, kernel }) => {
				repo.lose('branch')
				expect((await client.create(create())).state).toBe('indeterminate')
				const branchCalls = repo.calls()
				expect((await kernel().status(status('create-workspace'))).state).toBe('completed')
				expect(repo.calls()).toBe(branchCalls)
				repo.lose('update')
				expect((await client.edit(edit('lost', base))).state).toBe('indeterminate')
				const calls = repo.calls()
				expect((await kernel().status(status('lost'))).state).toBe('completed')
				expect((await client.edit(edit('lost', base))).state).toBe('completed')
				expect(repo.calls()).toBe(calls)
			}))
		check('lost commit stays unknown and holds durable repository exclusion', async () =>
			run(async ({ client, repo, kernel }) => {
				await client.create(create())
				repo.lose('commit')
				expect((await client.edit(edit('lost', base))).state).toBe('indeterminate')
				const calls = repo.calls()
				repo.lose(undefined)
				expect((await kernel().status(status('lost'))).state).toBe('indeterminate')
				expect((await client.edit(edit('lost', base))).state).toBe('indeterminate')
				await expect(client.edit(edit('another', base))).rejects.toThrow('busy')
				expect(repo.calls()).toBe(calls)
			}))
		check('lost Source HTTP response replays the persisted receipt without another Git effect', async () =>
			run(async ({ client, repo, server }) => {
				await client.create(create())
				const lossy = new HttpGitWorkspaceSourceClient({
					baseUrl: server.url.origin,
					rpcKey: 'k'.repeat(32),
					fetch: async (url, init) => {
						const response = await fetch(url, init)
						await response.arrayBuffer()
						throw new Error('lost Source response')
					},
				})
				await expect(lossy.edit(edit('lost-http', base))).rejects.toThrow('outcome-unknown')
				const calls = repo.calls()
				const receipt = await client.status(status('lost-http'))
				expect(receipt.state).toBe('completed')
				expect(await client.edit(edit('lost-http', base))).toEqual(receipt)
				expect(repo.calls()).toBe(calls)
			}))
		check('explicit PR reconciles a lost response without reposting', async () =>
			run(async ({ client, repo, kernel }) => {
				await client.create(create())
				const changed = await client.edit(edit('first', base))
				if (changed.state !== 'completed' || changed.result.kind !== 'edit') throw new Error('edit failed')
				const input: GitWorkspaceSourceRequest<'pull-request'> = {
					authority: authority(),
					operation: {
						kind: 'pull-request',
						request: { workspaceId: 'workspace', operationId: 'lost-pr', expectedHeadSha: changed.result.headSha, title: 'App', body: '' },
					},
				}
				repo.lose('pr')
				expect((await client.pullRequest(input)).state).toBe('indeterminate')
				const calls = repo.calls()
				expect((await kernel().status(status('lost-pr'))).state).toBe('completed')
				expect((await client.pullRequest(input)).state).toBe('completed')
				expect(repo.calls()).toBe(calls)
			}))
		check('existing Source key gates malformed and unauthenticated workspace requests', async () =>
			run(async ({ server }) => {
				const url = `${server.url.origin}/v1/git-workspaces`
				expect((await fetch(url, { method: 'POST', body: JSON.stringify(create()) })).status).toBe(401)
				expect(
					(await fetch(url, {
						method: 'POST',
						headers: { authorization: `Bearer ${'k'.repeat(32)}` },
						body: JSON.stringify({ ...create(), credentials: 'untrusted' }),
					})).status,
				).toBe(400)
			}))
	})
}
