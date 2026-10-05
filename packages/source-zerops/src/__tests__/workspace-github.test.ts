import type { GitWorkspaceOperationDto, GitWorkspaceSourceAuthorityDto, GitWorkspaceSourceRequest } from '@fabrika/control-contract'
import { GitHubAppClient, type GitHubAppFetch } from '@fabrika/github-app'
import type { SqlDatabase } from '@fabrika/platform'
import { expect, test } from 'bun:test'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { createPostgres, hasPostgres } from '../../../platform-node/src/__tests__/helpers/postgres'
import { createSourceBindingResolver, type SourceBuilderBinding } from '../mutation-config'
import { SqlSourceMutationStore } from '../mutation-store'
import { ZeropsSourceService } from '../service'
import { HttpGitWorkspaceSourceClient } from '../workspace-client'
import { SourceGitWorkspaces } from '../workspace-kernel'
import { SourceTestDatabase } from './mutation-database'

const now = Date.UTC(2026, 9, 5)
const key = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } }).privateKey
const baseSha = 'a'.repeat(40)
const repository = { id: 100, name: 'app', full_name: 'example/app', owner: { login: 'example' } }
const permissions = { contents: 'write', pull_requests: 'write', checks: 'read', statuses: 'read' }
const binding: SourceBuilderBinding = {
	appId: 'app',
	env: 'preview',
	registrationSha256: 'd'.repeat(64),
	connectionId: 'connection',
	githubAppId: '123',
	credentialSha256: 'e'.repeat(64),
	installationId: 42,
	repositoryId: repository.id,
	owner: 'example',
	repository: 'app',
	ref: 'refs/heads/approved',
	baseRef: 'refs/heads/main',
	allowedPaths: ['zerops.yaml'],
	workspaceWritableDirectories: ['src', 'migrations'],
	requiredChecks: [],
}
const authority: GitWorkspaceSourceAuthorityDto = {
	workspaceId: 'connected',
	bindingId: 'binding',
	workingRef: 'refs/heads/workspaces/connected',
	actor: { principalId: 'person', actorId: 'assistant', delegationId: 'delegation' },
	registration: { appId: 'app', env: 'preview', provider: 'zerops', sha256: binding.registrationSha256 },
	source: {
		provider: 'zerops',
		connectionId: 'connection',
		installationId: 42,
		owner: 'example',
		repository: 'app',
		ref: 'refs/heads/workspaces/connected',
		baseRef: 'refs/heads/main',
	},
}
const create: GitWorkspaceSourceRequest<'create'> = {
	authority,
	operation: { kind: 'create', request: { bindingId: 'binding', operationId: 'create', expectedHeadSha: baseSha } },
}
function edit(operationId: string, expectedHeadSha: string, path: string, content: string): GitWorkspaceSourceRequest<'edit'> {
	return {
		authority,
		operation: {
			kind: 'edit',
			request: { workspaceId: authority.workspaceId, operationId, expectedHeadSha, message: operationId, files: [{ kind: 'put', path, content }] },
		},
	}
}
function operationStatus(operationId: string): GitWorkspaceSourceRequest<'status'> {
	return { authority, operation: { kind: 'status', request: { workspaceId: authority.workspaceId, operationId } } }
}
function head(receipt: GitWorkspaceOperationDto): string {
	expect(receipt.state).toBe('completed')
	if (receipt.state !== 'completed' || receipt.result.kind !== 'edit') throw new Error('missing edit receipt')
	return receipt.result.headSha
}
function object(value: unknown): object {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected object')
	return value
}
function field(value: unknown, name: string): unknown {
	return Reflect.get(object(value), name)
}
function text(value: unknown): string {
	if (typeof value !== 'string') throw new Error('expected string')
	return value
}
function array(value: unknown): readonly unknown[] {
	if (!Array.isArray(value)) throw new Error('expected array')
	return value
}
function sha(value: string): string {
	return createHash('sha1').update(value).digest('hex')
}
function blobSha(content: string): string {
	return sha(`blob ${Buffer.byteLength(content)}\0${content}`)
}

interface WireCommit {
	readonly sha: string
	readonly tree: { readonly sha: string }
	readonly parents: readonly { readonly sha: string }[]
	readonly message: string
	readonly author: unknown
	readonly committer: unknown
}
interface GitHubRequest {
	readonly method: string
	readonly path: string
	readonly body: unknown
}

/** Only the upstream HTTP boundary is simulated; production clients parse every wire response. */
function githubHttp(largeFiles = false) {
	const requests: GitHubRequest[] = []
	const refs = new Map([['main', baseSha]])
	const trees = new Map<string, Map<string, string>>()
	const directoriesBySha = new Map<string, { root: string; directory: string }>()
	const commits = new Map<string, WireCommit>()
	const blobs = new Map<string, string>()
	let pullRequest: { head: string; base: string } | undefined
	let loseNextUpdate = false
	let loseNextPr = false
	const initialFiles = new Map([
		['src/app.ts', 'export const app = 1\n'],
		['src/ui/view.ts', 'export const view = 1\n'],
		['migrations/001.sql', 'CREATE TABLE example (id TEXT);\n'],
		['zerops.yaml', 'trusted deployment recipe\n'],
		['src/.env', 'SECRET=hidden'],
		['src/credentials.json', '{"secret":"hidden"}'],
	])
	if (largeFiles) {
		for (let index = 0; index < 5; index++) initialFiles.set(`src/large-${index}.ts`, String(index).repeat(60 * 1024))
	}
	function storeTree(files: Map<string, string>): string {
		const id = sha(JSON.stringify([...files].sort()))
		trees.set(id, files)
		for (const path of files.keys()) {
			const parts = path.split('/')
			for (let length = 1; length < parts.length; length++) {
				const directory = parts.slice(0, length).join('/')
				directoriesBySha.set(sha(`${id}:${directory}`), { root: id, directory })
			}
		}
		for (const content of files.values()) blobs.set(blobSha(content), content)
		return id
	}
	const initialTree = storeTree(initialFiles)
	commits.set(baseSha, { sha: baseSha, tree: { sha: initialTree }, parents: [], message: 'Base', author: null, committer: null })
	function tree(id: string, recursive = true) {
		const nested = directoriesBySha.get(id)
		const root = nested?.root ?? id
		const prefix = nested === undefined ? '' : `${nested.directory}/`
		const files = trees.get(root)
		if (files === undefined) throw new Error('missing tree')
		const directories = new Set<string>()
		for (const path of files.keys()) {
			const parts = path.split('/')
			for (let length = 1; length < parts.length; length++) directories.add(parts.slice(0, length).join('/'))
		}
		const visible = (path: string) => path.startsWith(prefix) && path !== prefix.slice(0, -1) && (recursive || !path.slice(prefix.length).includes('/'))
		return {
			sha: id,
			truncated: false,
			tree: [
				...[...directories].sort().filter(visible).map(path => ({
					path: path.slice(prefix.length),
					type: 'tree',
					mode: '040000',
					sha: sha(`${root}:${path}`),
				})),
				...[...files].sort().filter(([path]) => visible(path)).map(([path, content]) => ({
					path: path.slice(prefix.length),
					type: 'blob',
					mode: '100644',
					sha: blobSha(content),
					size: Buffer.byteLength(content),
				})),
			],
		}
	}
	function commit(id: string): WireCommit {
		const value = commits.get(id)
		if (value === undefined) throw new Error('missing commit')
		return value
	}
	function files(id: string): Map<string, string> {
		const value = trees.get(commit(id).tree.sha)
		if (value === undefined) throw new Error('missing commit tree')
		return value
	}
	function ref(branch: string, id: string) {
		return { ref: `refs/heads/${branch}`, object: { type: 'commit', sha: id } }
	}
	function pr() {
		if (pullRequest === undefined) throw new Error('missing PR')
		return {
			number: 1,
			html_url: 'https://github.com/example/app/pull/1',
			state: 'open',
			draft: false,
			merged: false,
			merged_at: null,
			merge_commit_sha: null,
			head: { ref: pullRequest.head, sha: refs.get(pullRequest.head), repo: repository },
			base: { ref: pullRequest.base, sha: refs.get(pullRequest.base), repo: repository },
		}
	}
	const fetch: GitHubAppFetch = async (url, init) => {
		const parsed = new URL(String(url))
		expect(parsed.origin).toBe('https://api.github.com')
		const path = decodeURIComponent(parsed.pathname)
		const method = init?.method ?? 'GET'
		const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : null
		requests.push({ method, path, body })
		if (method === 'GET' && (path === '/app' || path === '/apps/workspace')) {
			return Response.json({
				id: 123,
				slug: 'workspace',
				html_url: 'https://github.com/apps/workspace',
				permissions,
				events: ['push'],
				owner: { login: 'example', type: 'Organization' },
			})
		}
		if (method === 'GET' && path === '/repos/example/app/installation') {
			return Response.json({
				id: 42,
				app_id: 123,
				account: { login: 'example', type: 'Organization' },
				target_type: 'Organization',
				repository_selection: 'selected',
				permissions,
			})
		}
		if (method === 'POST' && path === '/app/installations/42/access_tokens') {
			expect(field(body, 'repository_ids')).toEqual([repository.id])
			const readOnly = field(field(body, 'permissions'), 'contents') === 'read'
			expect(field(body, 'permissions')).toEqual(readOnly ? { contents: 'read' } : permissions)
			return Response.json({
				token: readOnly ? 'ghs_read' : 'ghs_write',
				expires_at: new Date(now + 3600_000).toISOString(),
				permissions: readOnly ? { contents: 'read' } : permissions,
				repositories: [repository],
			})
		}
		const token = new Headers(init?.headers).get('authorization')
		expect(['Bearer ghs_read', 'Bearer ghs_write']).toContain(text(token))
		if (method !== 'GET') expect(token).toBe('Bearer ghs_write')
		const route = path.replace('/repos/example/app', '')
		if (method === 'GET') {
			if (route.startsWith('/git/ref/heads/')) {
				const branch = route.slice('/git/ref/heads/'.length), id = refs.get(branch)
				return id === undefined ? new Response(null, { status: 404 }) : Response.json(ref(branch, id))
			}
			if (route.startsWith('/git/commits/')) return Response.json(commit(route.slice('/git/commits/'.length)))
			if (route.startsWith('/git/trees/')) return Response.json(tree(route.slice('/git/trees/'.length), parsed.searchParams.get('recursive') === '1'))
			if (route.startsWith('/git/blobs/')) {
				const id = route.slice('/git/blobs/'.length), content = blobs.get(id)
				if (content === undefined) throw new Error('missing blob')
				return Response.json({ sha: id, size: Buffer.byteLength(content), encoding: 'base64', content: Buffer.from(content).toString('base64') })
			}
			if (route.startsWith('/compare/')) {
				const [parent, child] = route.slice('/compare/'.length).split('...')
				if (parent === undefined || child === undefined) throw new Error('invalid compare')
				const before = files(parent), after = files(child)
				const removed = [...before.keys()].filter(path => !after.has(path))
				const added = [...after.keys()].filter(path => !before.has(path))
				const renames = new Map(added.flatMap(path => {
					const previous = removed.find(previous => before.get(previous) === after.get(path))
					return previous === undefined ? [] : [[path, previous]]
				}))
				return Response.json({
					base_commit: { sha: parent },
					status: 'ahead',
					total_commits: 1,
					commits: [{ sha: child, commit: { tree: commit(child).tree } }],
					files: [...new Set([...before.keys(), ...after.keys()])].filter(path =>
						before.get(path) !== after.get(path) && ![...renames.values()].includes(path)
					).map(path => ({
						filename: path,
						status: renames.has(path) ? 'renamed' : !after.has(path) ? 'removed' : before.has(path) ? 'modified' : 'added',
						...(renames.has(path) ? { previous_filename: renames.get(path) } : {}),
						sha: blobSha(after.get(path) ?? before.get(path) ?? ''),
					})),
				})
			}
			if (route === '/pulls') {
				expect(parsed.searchParams.get('head')).toBe('example:workspaces/connected')
				expect(parsed.searchParams.get('base')).toBe('main')
				return Response.json(pullRequest === undefined ? [] : [pr()])
			}
			if (route === '/pulls/1') return Response.json(pr())
		}
		if (method === 'POST' && route === '/git/refs') {
			const branch = text(field(body, 'ref')).slice('refs/heads/'.length), id = text(field(body, 'sha'))
			expect(refs.has(branch)).toBe(false)
			commit(id)
			refs.set(branch, id)
			return Response.json(ref(branch, id))
		}
		if (method === 'POST' && route === '/git/trees') {
			const parent = trees.get(text(field(body, 'base_tree')))
			if (parent === undefined) throw new Error('missing parent tree')
			const updated = new Map(parent)
			for (const change of array(field(body, 'tree'))) {
				expect(field(change, 'mode')).toBe('100644')
				expect(field(change, 'type')).toBe('blob')
				const path = text(field(change, 'path'))
				if (field(change, 'sha') === null) updated.delete(path)
				else updated.set(path, text(field(change, 'content')))
			}
			return Response.json(tree(storeTree(updated)))
		}
		if (method === 'POST' && route === '/git/commits') {
			const id = sha(JSON.stringify(body)), treeId = text(field(body, 'tree'))
			if (!trees.has(treeId)) throw new Error('missing new tree')
			const parents = array(field(body, 'parents')).map(value => ({ sha: commit(text(value)).sha }))
			commits.set(id, {
				sha: id,
				tree: { sha: treeId },
				parents,
				message: text(field(body, 'message')),
				author: field(body, 'author'),
				committer: field(body, 'committer'),
			})
			return Response.json(commit(id))
		}
		if (method === 'PATCH' && route.startsWith('/git/refs/heads/')) {
			const branch = route.slice('/git/refs/heads/'.length), id = text(field(body, 'sha'))
			expect(field(body, 'force')).toBe(false)
			expect(commit(id).parents).toEqual([{ sha: text(refs.get(branch)) }])
			refs.set(branch, id)
			if (loseNextUpdate) {
				loseNextUpdate = false
				throw new Error('lost ref response')
			}
			return Response.json(ref(branch, id))
		}
		if (method === 'POST' && route === '/pulls') {
			expect(pullRequest).toBeUndefined()
			pullRequest = { head: text(field(body, 'head')), base: text(field(body, 'base')) }
			if (loseNextPr) {
				loseNextPr = false
				throw new Error('lost PR response')
			}
			return Response.json(pr())
		}
		throw new Error(`unexpected GitHub HTTP request ${method} ${path}`)
	}
	return {
		fetch,
		requests,
		refs,
		mutations: () => requests.filter(request => request.method !== 'GET' && request.path.startsWith('/repos/')),
		loseUpdate: () => {
			loseNextUpdate = true
		},
		losePr: () => {
			loseNextPr = true
		},
		advanceBase: () => {
			const advanced = 'f'.repeat(40)
			commits.set(advanced, { ...commit(baseSha), sha: advanced, parents: [{ sha: baseSha }], message: 'Base advances' })
			refs.set('main', advanced)
		},
		externalFastForward: () => {
			const parent = text(refs.get('workspaces/connected'))
			const updated = new Map(files(parent))
			updated.set('src/external.ts', 'export const external = true\n')
			const advanced = sha(`external:${parent}`)
			commits.set(advanced, {
				...commit(parent),
				sha: advanced,
				tree: { sha: storeTree(updated) },
				parents: [{ sha: parent }],
				message: 'External authorized edit',
			})
			refs.set('workspaces/connected', advanced)
			return advanced
		},
		rewriteUnrelated: () => {
			const unrelated = 'b'.repeat(40)
			commits.set(unrelated, { ...commit(baseSha), sha: unrelated, parents: [], message: 'Unrelated root' })
			refs.set('workspaces/connected', unrelated)
		},
	}
}

async function connected(db: SqlDatabase, largeFiles = false) {
	const github = githubHttp(largeFiles)
	const app = await GitHubAppClient.create({ appId: '123', privateKeyPem: key, capability: 'builder-write', now: () => now, fetch: github.fetch })
	const store = new SqlSourceMutationStore(db)
	await store.initialize()
	const kernel = () =>
		new SourceGitWorkspaces({
			store: new SqlSourceMutationStore(db),
			bindingResolver: createSourceBindingResolver({ provider: 'zerops', bindings: [binding] }),
			now: () => now / 1000,
			repositoryClient: (configured, signal) =>
				app.mintBuilderRepositoryClient({
					installationId: configured.installationId,
					repositoryId: configured.repositoryId,
					owner: configured.owner,
					repository: configured.repository,
					allowedPaths: configured.allowedPaths,
					signal,
				}),
			readRepositoryClient: (configured, signal) =>
				app.mintReadRepositoryClient({
					installationId: configured.installationId,
					repositoryId: configured.repositoryId,
					owner: configured.owner,
					repository: configured.repository,
					signal,
				}),
		})
	let service = new ZeropsSourceService({ rpcKey: 'k'.repeat(32), gitWorkspaces: kernel() })
	const server = Bun.serve({ port: 0, fetch: request => service.fetch(request) })
	return {
		github,
		server,
		client: new HttpGitWorkspaceSourceClient({ baseUrl: server.url.origin, rpcKey: 'k'.repeat(32) }),
		restart: () => {
			service = new ZeropsSourceService({ rpcKey: 'k'.repeat(32), gitWorkspaces: kernel() })
		},
	}
}

for (const backend of ['sqlite', 'postgres']) {
	test.skipIf(backend === 'postgres' && !hasPostgres)(
		`${backend}: replacing and deleting five large existing files keeps preflight bounded`,
		async () => {
			const sqlite = backend === 'sqlite' ? new SourceTestDatabase() : undefined
			const postgres = backend === 'postgres' ? await createPostgres('workspace_large') : undefined
			const db = sqlite ?? postgres?.db
			if (db === undefined) throw new Error('missing database')
			const { client, github, server } = await connected(db, true)
			try {
				expect((await client.create(create)).state).toBe('completed')
				const input: GitWorkspaceSourceRequest<'edit'> = {
					authority,
					operation: {
						kind: 'edit',
						request: {
							workspaceId: authority.workspaceId,
							operationId: 'replace-large',
							expectedHeadSha: baseSha,
							message: 'Replace large existing files',
							files: [
								{ kind: 'put', path: 'src/large-0.ts', content: 'small zero' },
								{ kind: 'put', path: 'src/large-1.ts', content: 'small one' },
								{ kind: 'put', path: 'src/large-2.ts', content: '' },
								{ kind: 'delete', path: 'src/large-3.ts' },
								{ kind: 'delete', path: 'src/large-4.ts' },
							],
						},
					},
				}
				const updated = head(await client.edit(input))
				const files = await client.readFiles({
					authority,
					operation: {
						kind: 'read-files',
						request: {
							workspaceId: authority.workspaceId,
							commitSha: updated,
							paths: input.operation.request.files.map(file => file.path),
						},
					},
				})
				expect(files.files.map(file => file.content)).toEqual(['small zero', 'small one', '', null, null])
				for (let index = 0; index < 5; index++) {
					expect(
						github.requests.some(request =>
							request.method === 'GET' && request.path === `/repos/example/app/git/blobs/${blobSha(String(index).repeat(60 * 1024))}`
						),
					).toBe(true)
				}
				const beforeNoop = github.mutations()
				const noop: GitWorkspaceSourceRequest<'edit'> = {
					authority,
					operation: {
						kind: 'edit',
						request: {
							...input.operation.request,
							operationId: 'large-noop',
							expectedHeadSha: updated,
						},
					},
				}
				expect(head(await client.edit(noop))).toBe(updated)
				expect((await client.status(operationStatus('large-noop'))).state).toBe('completed')
				expect(github.mutations()).toEqual(beforeNoop)
				expect(head(await client.edit(edit('after-large-noop', updated, 'src/after.ts', 'next operation')))).not.toBe(updated)
			} finally {
				await server.stop(true)
				sqlite?.sqlite.close()
				await postgres?.close()
			}
		},
		30_000,
	)
	test.skipIf(backend === 'postgres' && !hasPostgres)(
		`${backend}: connected GitHub HTTP workspace authoring and lost-ref reconciliation`,
		async () => {
			const sqlite = backend === 'sqlite' ? new SourceTestDatabase() : undefined
			const postgres = backend === 'postgres' ? await createPostgres('workspace_github') : undefined
			const db = sqlite ?? postgres?.db
			if (db === undefined) throw new Error('missing database')
			const fixture = await connected(db)
			const { client, github, server } = fixture
			try {
				const inspection = {
					bindingId: 'binding',
					source: { ...authority.source, ref: authority.source.baseRef },
					registration: authority.registration,
					actor: authority.actor,
				}
				expect((await client.inspectBinding(inspection)).baseSha).toBe(baseSha)
				const inspectionRequests = github.requests.length
				await expect(client.inspectBinding({ ...inspection, source: { ...inspection.source, provider: 'zerops', connectionId: 'foreign' } })).rejects
					.toThrow('forbidden')
				await expect(client.inspectBinding({ ...inspection, source: { ...inspection.source, repository: 'foreign' } })).rejects.toThrow('forbidden')
				await expect(client.inspectBinding({ ...inspection, registration: { ...inspection.registration, sha256: '0'.repeat(64) } })).rejects.toThrow(
					'forbidden',
				)
				await expect(client.inspectBinding({ ...inspection, source: { ...inspection.source, ref: 'refs/heads/foreign' } })).rejects.toThrow('forbidden')
				await expect(client.inspectBinding({ ...inspection, source: { ...inspection.source, ref: 'refs/heads/foreign', baseRef: 'refs/heads/foreign' } }))
					.rejects.toThrow('forbidden')
				expect(github.requests.length).toBe(inspectionRequests)
				expect({ receipt: await client.create(create), requests: github.requests }).toMatchObject({ receipt: { state: 'completed' } })
				expect(github.mutations()).toEqual([{ method: 'POST', path: '/repos/example/app/git/refs', body: { ref: authority.workingRef, sha: baseSha } }])
				const getInput: GitWorkspaceSourceRequest<'get'> = { authority, operation: { kind: 'get', request: { workspaceId: authority.workspaceId } } }
				const originalMetadata = await client.get(getInput)
				expect(originalMetadata.headSha).toBe(baseSha)
				const list = (commitSha: string, directory?: string) =>
					client.listFiles({
						authority,
						operation: {
							kind: 'list-files',
							request: { workspaceId: authority.workspaceId, commitSha, ...(directory === undefined ? {} : { directory }) },
						},
					})
				expect((await list(baseSha)).entries).toEqual([{ path: 'migrations', kind: 'directory' }, { path: 'src', kind: 'directory' }, {
					path: 'zerops.yaml',
					kind: 'file',
				}])
				expect((await list(baseSha, 'src')).entries).toEqual([{ path: 'src/app.ts', kind: 'file' }, { path: 'src/ui', kind: 'directory' }])
				const read = (commitSha: string, paths: readonly string[]) =>
					client.readFiles({ authority, operation: { kind: 'read-files', request: { workspaceId: authority.workspaceId, commitSha, paths } } })
				expect((await read(baseSha, ['src/ui/view.ts', 'zerops.yaml', 'src/missing.ts'])).files).toEqual([
					{ path: 'src/ui/view.ts', content: 'export const view = 1\n' },
					{ path: 'zerops.yaml', content: 'trusted deployment recipe\n' },
					{ path: 'src/missing.ts', content: null },
				])
				const beforeNoop = github.mutations()
				expect(head(await client.edit(edit('identical', baseSha, 'src/app.ts', 'export const app = 1\n')))).toBe(baseSha)
				expect(
					head(
						await client.edit({
							authority,
							operation: {
								kind: 'edit',
								request: {
									workspaceId: authority.workspaceId,
									operationId: 'delete-missing',
									expectedHeadSha: baseSha,
									message: 'Delete absent file',
									files: [{ kind: 'delete', path: 'src/missing.ts' }],
								},
							},
						}),
					),
				).toBe(baseSha)
				expect((await client.status(operationStatus('identical'))).state).toBe('completed')
				expect((await client.status(operationStatus('delete-missing'))).state).toBe('completed')
				expect(github.mutations()).toEqual(beforeNoop)
				const first = edit('first', baseSha, 'src/new.ts', 'export const created = true\n')
				const mixed: GitWorkspaceSourceRequest<'edit'> = {
					authority,
					operation: {
						kind: 'edit',
						request: {
							...first.operation.request,
							files: [
								...first.operation.request.files,
								{ kind: 'delete', path: 'src/missing.ts' },
								{ kind: 'put', path: 'src/app.ts', content: 'export const app = 1\n' },
							],
						},
					},
				}
				const firstSha = head(await client.edit(mixed))
				const second = edit('second', firstSha, 'migrations/002.sql', 'ALTER TABLE example ADD COLUMN label TEXT;\n')
				const secondReceipt = await client.edit(second), secondSha = head(secondReceipt)
				expect((await list(secondSha, 'migrations')).entries).toEqual([{ path: 'migrations/001.sql', kind: 'file' }, {
					path: 'migrations/002.sql',
					kind: 'file',
				}])
				expect((await read(firstSha, ['migrations/002.sql'])).files).toEqual([{ path: 'migrations/002.sql', content: null }])
				expect((await read(secondSha, ['src/new.ts', 'migrations/002.sql'])).files.map(file => file.content)).toEqual([
					'export const created = true\n',
					'ALTER TABLE example ADD COLUMN label TEXT;\n',
				])
				const writes = github.mutations()
				expect(writes.map(({ method, path }) => `${method} ${path}`)).toEqual([
					'POST /repos/example/app/git/refs',
					'POST /repos/example/app/git/trees',
					'POST /repos/example/app/git/commits',
					'PATCH /repos/example/app/git/refs/heads/workspaces/connected',
					'POST /repos/example/app/git/trees',
					'POST /repos/example/app/git/commits',
					'PATCH /repos/example/app/git/refs/heads/workspaces/connected',
				])
				expect(writes.filter(request => request.path.endsWith('/git/commits')).map(request => field(request.body, 'parents'))).toEqual([[baseSha], [
					firstSha,
				]])
				expect(writes.filter(request => request.path.endsWith('/git/trees')).map(request => field(request.body, 'tree'))).toEqual([
					[{ path: 'src/new.ts', mode: '100644', type: 'blob', content: 'export const created = true\n' }],
					[{ path: 'migrations/002.sql', mode: '100644', type: 'blob', content: 'ALTER TABLE example ADD COLUMN label TEXT;\n' }],
				])
				expect(writes.filter(request => request.method === 'PATCH').map(request => request.body)).toEqual([{ sha: firstSha, force: false }, {
					sha: secondSha,
					force: false,
				}])
				expect((await client.edit(edit('stale', baseSha, 'src/new.ts', 'stale'))).state).toBe('failed')
				const denied = await fetch(`${server.url.origin}/v1/git-workspaces`, {
					method: 'POST',
					headers: { authorization: `Bearer ${'k'.repeat(32)}`, 'content-type': 'application/json' },
					body: JSON.stringify(edit('recipe', secondSha, 'zerops.yaml', 'untrusted')),
				})
				expect(denied.status).toBe(400)
				expect(await client.edit(second)).toEqual(secondReceipt)
				expect(await client.status(operationStatus('second'))).toEqual(secondReceipt)
				expect(github.mutations()).toEqual(writes)
				const renamedPath = 'src/routes/[slug]/$článek.ts'
				const rename: GitWorkspaceSourceRequest<'edit'> = {
					authority,
					operation: {
						kind: 'edit',
						request: {
							workspaceId: authority.workspaceId,
							operationId: 'rename',
							expectedHeadSha: secondSha,
							message: 'Rename unchanged source',
							files: [{ kind: 'delete', path: 'src/new.ts' }, { kind: 'put', path: renamedPath, content: 'export const created = true\n' }],
						},
					},
				}
				const renamedSha = head(await client.edit(rename))
				expect((await read(renamedSha, ['src/new.ts', renamedPath])).files).toEqual([{ path: 'src/new.ts', content: null }, {
					path: renamedPath,
					content: 'export const created = true\n',
				}])
				expect((await list(renamedSha, 'src/routes/[slug]')).entries).toEqual([{ path: renamedPath, kind: 'file' }])
				const prInput: GitWorkspaceSourceRequest<'pull-request'> = {
					authority,
					operation: {
						kind: 'pull-request',
						request: {
							workspaceId: authority.workspaceId,
							operationId: 'pr',
							expectedHeadSha: renamedSha,
							title: 'Update application',
							body: 'Explicit user request',
						},
					},
				}
				const beforeOversizedPr = github.mutations()
				const oversizedPr = await fetch(`${server.url.origin}/v1/git-workspaces`, {
					method: 'POST',
					headers: { authorization: `Bearer ${'k'.repeat(32)}`, 'content-type': 'application/json' },
					body: JSON.stringify({
						...prInput,
						operation: { kind: 'pull-request', request: { ...prInput.operation.request, body: 'x'.repeat(16 * 1024 + 1) } },
					}),
				})
				expect(oversizedPr.status).toBe(400)
				expect((await client.status(operationStatus('pr'))).state).toBe('not-found')
				expect(github.mutations()).toEqual(beforeOversizedPr)
				github.losePr()
				expect((await client.pullRequest(prInput)).state).toBe('indeterminate')
				github.advanceBase()
				fixture.restart()
				const prReceipt = await client.status(operationStatus('pr'))
				expect(prReceipt).toMatchObject({ state: 'completed', result: { kind: 'pull-request', number: 1, headSha: renamedSha } })
				expect(github.mutations().at(-1)).toEqual({
					method: 'POST',
					path: '/repos/example/app/pulls',
					body: { title: 'Update application', body: 'Explicit user request', head: 'workspaces/connected', base: 'main' },
				})
				const prWrites = github.mutations()
				expect(await client.pullRequest(prInput)).toEqual(prReceipt)
				expect(github.mutations()).toEqual(prWrites)
				github.loseUpdate()
				const lost = edit('lost-ref', renamedSha, renamedPath, 'export const created = false\n')
				expect((await client.edit(lost)).state).toBe('indeterminate')
				const lostWrites = github.mutations()
				fixture.restart()
				const recovered = await client.status(operationStatus('lost-ref'))
				expect(head(recovered)).toBe(text(github.refs.get('workspaces/connected')))
				expect(await client.edit(lost)).toEqual(recovered)
				expect(github.mutations()).toEqual(lostWrites)
				const ledgerBeforeGet = await db.prepare('SELECT operation_id, state, commit_sha, receipt FROM source_mutation_intents ORDER BY operation_id')
					.all<unknown>()
				const externalSha = github.externalFastForward()
				expect(await client.get(getInput)).toEqual({ ...originalMetadata, headSha: externalSha })
				expect((await read(externalSha, ['src/external.ts'])).files).toEqual([{ path: 'src/external.ts', content: 'export const external = true\n' }])
				expect((await read(firstSha, ['src/new.ts', 'src/external.ts'])).files).toEqual([
					{ path: 'src/new.ts', content: 'export const created = true\n' },
					{ path: 'src/external.ts', content: null },
				])
				await expect(client.get({ ...getInput, authority: { ...authority, actor: { ...authority.actor, principalId: 'foreign' } } })).rejects.toThrow(
					'forbidden',
				)
				await expect(client.get({ ...getInput, authority: { ...authority, bindingId: 'foreign' } })).rejects.toThrow('forbidden')
				github.rewriteUnrelated()
				await expect(client.get(getInput)).rejects.toThrow('forbidden')
				await expect(read(firstSha, ['src/new.ts'])).rejects.toThrow('forbidden')
				expect(await db.prepare('SELECT operation_id, state, commit_sha, receipt FROM source_mutation_intents ORDER BY operation_id').all<unknown>())
					.toEqual(ledgerBeforeGet)
				expect(github.mutations()).toEqual(lostWrites)
				expect(github.requests.some(request => request.path.endsWith('/merge'))).toBe(false)
			} finally {
				await server.stop(true)
				sqlite?.sqlite.close()
				await postgres?.close()
			}
		},
		30_000,
	)
}
