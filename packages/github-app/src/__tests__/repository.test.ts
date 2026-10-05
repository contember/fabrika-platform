import { describe, expect, test } from 'bun:test'
import { Buffer } from 'node:buffer'
import { createHash, generateKeyPairSync } from 'node:crypto'
import {
	buildGitHubAppManifest,
	GitHubAppClient,
	type GitHubAppFetch,
	type GitHubBuilderRepositoryClient,
	type GitHubBuilderRepositoryRequest,
	type GitHubCreateCommitInput,
	type GitHubMergePullRequestInput,
	type GitHubMergeReconciliation,
	type GitHubMutationBoundary,
	type GitHubPullRequest,
	GitHubRepositoryError,
} from '..'
import { objectField } from '../validation'

const NOW = Date.UTC(2026, 9, 2)
const TOKEN = 'ghs_secret-builder-token'
const KEY = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } }).privateKey
const BASE = 'a'.repeat(40)
const HEAD = 'b'.repeat(40)
const TREE = 'c'.repeat(40)
const MERGE = 'd'.repeat(40)
const BLOB_SHA = 'ce013625030ba8dba906f756967f9e9ca394464a'
const PERMISSIONS = { contents: 'write', pull_requests: 'write', checks: 'read', statuses: 'read' }
const REPOSITORY = { id: 91, name: 'app', full_name: 'owner/app', owner: { login: 'owner' } }
const APP = {
	id: 7,
	slug: 'builder',
	html_url: 'https://github.com/apps/builder',
	permissions: PERMISSIONS,
	events: ['push'],
	owner: { login: 'owner', type: 'Organization' },
}
const INSTALLATION = {
	id: 17,
	app_id: 7,
	account: { login: 'owner', type: 'Organization' },
	target_type: 'Organization',
	repository_selection: 'selected',
	permissions: PERMISSIONS,
}
const TOKEN_BODY = {
	token: TOKEN,
	expires_at: new Date(NOW + 60 * 60 * 1000).toISOString(),
	permissions: PERMISSIONS,
	repositories: [REPOSITORY],
}
const TOKEN_INPUT: GitHubBuilderRepositoryRequest = {
	installationId: 17,
	owner: 'owner',
	repository: 'app',
	repositoryId: 91,
	allowedPaths: ['src/app.ts', 'README.md'],
}
const AUTHOR = { name: 'Builder', email: 'builder@example.test', date: '2026-10-02T00:00:00Z' }
const COMMIT_INPUT: GitHubCreateCommitInput = {
	parentSha: BASE,
	message: 'Implement application',
	author: AUTHOR,
	files: [{ path: 'src/app.ts', content: 'hello\n' }],
}
const MERGE_INPUT: GitHubMergePullRequestInput = {
	number: 3,
	expectedHeadSha: HEAD,
	expectedBaseSha: BASE,
	requiredChecks: [{ kind: 'check-run', name: 'test', appId: 41 }, { kind: 'status', context: 'lint' }],
	method: 'squash',
}

describe('repository mutation dispatch boundaries', () => {
	test('every tree and commit fetch has its own guard; GET validation never invokes the boundary', async () => {
		let prepares = 0
		let guards = 0
		const boundary: GitHubMutationBoundary = {
			prepare: async () => {
				prepares++
				return {
					beforeDispatch: () => {
						guards++
						return undefined
					},
				}
			},
		}
		const { github } = await builder([
			async () => {
				expect(prepares).toBe(0)
				return Response.json(commit(BASE))
			},
			async () => {
				expect(guards).toBe(1)
				return Response.json({ sha: TREE, truncated: false })
			},
			...directoryReplies([{ path: 'src/app.ts', mode: '100644', type: 'blob', sha: BLOB_SHA, size: 6 }], ['src/app.ts']).map(response => async () => {
				expect(prepares).toBe(1)
				return response
			}),
			async () => {
				expect(guards).toBe(2)
				return Response.json(commit())
			},
		])
		await github.createCommit({ ...COMMIT_INPUT, mutationBoundary: boundary })
		expect(prepares).toBe(2)
		expect(guards).toBe(2)
	})

	for (const operation of ['create-branch', 'update-branch', 'pr', 'merge']) {
		test(`${operation} invokes the synchronous guard immediately before its sole mutating fetch`, async () => {
			let prepares = 0
			let guards = 0
			const boundary: GitHubMutationBoundary = {
				prepare: async () => {
					prepares++
					return {
						beforeDispatch: () => {
							guards++
							return undefined
						},
					}
				},
			}
			const mutationReply = async () => {
				expect(prepares).toBe(1)
				expect(guards).toBe(1)
				return Response.json(operation === 'pr' ? pr() : operation === 'merge' ? { merged: true, sha: MERGE } : ref('builder/task'))
			}
			const replies = operation === 'pr'
				? [Response.json([]), Response.json(ref('builder/task')), Response.json(ref('main', BASE)), mutationReply]
				: operation === 'merge'
				? [...mergeReads(), mutationReply, Response.json(mergedPr())]
				: [
					Response.json(commit()),
					...diffReads(),
					operation === 'create-branch' ? new Response(null, { status: 404 }) : Response.json(ref('builder/task', BASE)),
					...(operation === 'create-branch' ? [Response.json(ref('main', BASE))] : []),
					mutationReply,
				]
			const { github } = await builder(replies)
			if (operation === 'pr') {
				await github.createPullRequest({
					headBranch: 'builder/task',
					baseBranch: 'main',
					expectedHeadSha: HEAD,
					expectedBaseSha: BASE,
					title: 'Update',
					body: '',
					mutationBoundary: boundary,
				})
			} else if (operation === 'merge') await github.mergePullRequest({ ...MERGE_INPUT, mutationBoundary: boundary })
			else if (operation === 'create-branch') {
				await github.createBranch({ branch: 'builder/task', baseBranch: 'main', expectedBaseSha: BASE, commitSha: HEAD, mutationBoundary: boundary })
			} else await github.updateBranch({ branch: 'builder/task', expectedHeadSha: BASE, commitSha: HEAD, mutationBoundary: boundary })
			expect(prepares).toBe(1)
			expect(guards).toBe(1)
		})
	}

	for (const stage of ['prepare', 'guard']) {
		test(`${stage} callback fault is a bounded rejection without secret message or cause`, async () => {
			const secret = 'postgres://secret:password@host ghp_private-token'
			const boundary: GitHubMutationBoundary = {
				prepare: async () => {
					if (stage === 'prepare') throw new Error(secret)
					return {
						beforeDispatch: () => {
							throw new Error(secret)
						},
					}
				},
			}
			const { github, calls } = await builder([Response.json([]), Response.json(ref('builder/task')), Response.json(ref('main', BASE))])
			const error = await failure(
				github.createPullRequest({
					headBranch: 'builder/task',
					baseBranch: 'main',
					expectedHeadSha: HEAD,
					expectedBaseSha: BASE,
					title: 'Update',
					body: '',
					mutationBoundary: boundary,
				}),
			)
			expect(error).toBeInstanceOf(GitHubRepositoryError)
			expect(error.message).toBe('GitHub repository operation rejected')
			expect(error.cause).toBeUndefined()
			expect(calls.slice(4).every((call) => call.init?.method === 'GET')).toBe(true)
		})
	}
})

type Reply = Response | ((init?: RequestInit) => Promise<Response>)

function fixture(replies: Reply[]) {
	const calls: { url: string; init?: RequestInit }[] = []
	const fetchImplementation: GitHubAppFetch = async (input, init) => {
		calls.push({ url: String(input), ...(init === undefined ? {} : { init }) })
		const reply = replies.shift()
		if (reply === undefined) throw new Error('fixture has no response')
		return typeof reply === 'function' ? reply(init) : reply
	}
	return { calls, fetch: fetchImplementation }
}

async function app(fetchImplementation: GitHubAppFetch, capability: 'builder-write' | 'source-read' = 'builder-write', timeoutMs = 1000) {
	return GitHubAppClient.create({ appId: '7', privateKeyPem: KEY, capability, fetch: fetchImplementation, now: () => NOW, timeoutMs })
}

async function builder(replies: Reply[], timeoutMs = 1000, input: GitHubBuilderRepositoryRequest = TOKEN_INPUT) {
	const transport = fixture([
		Response.json(APP),
		new Response(null, { status: 404 }),
		Response.json(INSTALLATION),
		Response.json(TOKEN_BODY),
		...replies,
	])
	const github = await (await app(transport.fetch, 'builder-write', timeoutMs)).mintBuilderRepositoryClient(input)
	return { github, calls: transport.calls }
}

function commit(sha = HEAD, parent = BASE, overrides: Readonly<Record<string, unknown>> = {}) {
	return { sha, tree: { sha: TREE }, parents: [{ sha: parent }], message: COMMIT_INPUT.message, author: AUTHOR, committer: AUTHOR, ...overrides }
}

function ref(branch: string, sha = HEAD) {
	return { ref: `refs/heads/${branch}`, object: { type: 'commit', sha } }
}

function pr(overrides: Readonly<Record<string, unknown>> = {}) {
	return {
		number: 3,
		html_url: 'https://github.com/owner/app/pull/3',
		state: 'open',
		draft: false,
		merged: false,
		merged_at: null,
		merge_commit_sha: null,
		head: { ref: 'builder/task', sha: HEAD, repo: REPOSITORY },
		base: { ref: 'main', sha: BASE, repo: REPOSITORY },
		...overrides,
	}
}

function mergedPr() {
	return pr({ state: 'closed', merged: true, merged_at: AUTHOR.date, merge_commit_sha: MERGE })
}

function checks(overrides: Readonly<Record<string, unknown>> = {}) {
	return { total_count: 1, check_runs: [{ head_sha: HEAD, app: { id: 41 }, name: 'test', status: 'completed', conclusion: 'success', ...overrides }] }
}

function statuses(state = 'success') {
	return { sha: HEAD, total_count: 1, statuses: [{ context: 'lint', state }] }
}

function diffReads(): Response[] {
	return blobDiff([changedBlob('src/app.ts', 'hello\n')])
}

function mergeReads(checkBody: unknown = checks(), statusBody: unknown = statuses()): Response[] {
	return [
		Response.json(pr()),
		Response.json(checkBody),
		Response.json(statusBody),
		Response.json(commit()),
		...diffReads(),
		Response.json(ref('builder/task')),
		Response.json(ref('main', BASE)),
	]
}

async function failure(operation: Promise<unknown>): Promise<Error> {
	try {
		await operation
	} catch (error) {
		if (error instanceof Error) return error
		throw new Error('unexpected non-Error')
	}
	throw new Error('expected failure')
}

interface BlobFixture {
	readonly path: string
	readonly status: 'added' | 'modified' | 'removed'
	readonly sha: string
	readonly size: number
	readonly content: string
}

type Publication = 'create-branch' | 'update-branch' | 'merge'

function changedBlob(path: string, value: string | Uint8Array, status: BlobFixture['status'] = 'modified'): BlobFixture {
	const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value
	return {
		path,
		status,
		sha: createHash('sha1').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex'),
		size: bytes.byteLength,
		content: Buffer.from(bytes).toString('base64').replace(/(.{60})/g, '$1\n'),
	}
}

function blobDiff(blobs: readonly BlobFixture[], inherited: readonly Readonly<Record<string, unknown>>[] = []): Response[] {
	const present = blobs.filter(blob => blob.status !== 'removed')
	return [
		Response.json({
			base_commit: { sha: BASE },
			status: 'ahead',
			total_commits: 1,
			commits: [{ sha: HEAD, commit: { tree: { sha: TREE } } }],
			files: blobs.map((blob) => ({ filename: blob.path, status: blob.status, sha: blob.sha })),
		}),
		...directoryReplies([
			...present.map((blob) => ({
				path: blob.path,
				mode: '100644',
				type: 'blob',
				sha: blob.sha,
				size: blob.size,
			})),
			...inherited,
		], blobs.map(blob => blob.path)),
		...[...new Map(present.map(blob => [blob.sha, blob])).values()].map((blob) =>
			Response.json({ sha: blob.sha, size: blob.size, encoding: 'base64', content: blob.content })
		),
	]
}

function directoryReplies(entries: readonly Readonly<Record<string, unknown>>[], selectedPaths: readonly string[]): Response[] {
	const directories = new Map<string, Map<string, Readonly<Record<string, unknown>>>>([['', new Map()]])
	const sha = (path: string) => path === '' ? TREE : createHash('sha1').update(path).digest('hex')
	for (const entry of entries) {
		const path = objectField(entry, 'path')
		if (typeof path !== 'string') throw new Error('missing fixture path')
		const parts = path.split('/')
		for (let i = 0; i < parts.length; i++) {
			const parent = parts.slice(0, i).join('/')
			const name = parts[i]
			if (name === undefined) throw new Error('missing fixture component')
			let tree = directories.get(parent)
			if (tree === undefined) {
				tree = new Map()
				directories.set(parent, tree)
			}
			tree.set(
				name,
				i === parts.length - 1 ? { ...entry, path: name } : { path: name, sha: sha(parts.slice(0, i + 1).join('/')), type: 'tree', mode: '040000' },
			)
		}
	}
	const selectedDirectories = new Set([''])
	for (const path of selectedPaths) {
		const parts = path.split('/')
		for (let i = 1; i < parts.length; i++) {
			const directory = parts.slice(0, i).join('/')
			if (!directories.has(directory)) break
			selectedDirectories.add(directory)
		}
	}
	return [...selectedDirectories].map(path => Response.json({ sha: sha(path), truncated: false, tree: [...(directories.get(path)?.values() ?? [])] }))
}

function publicationReplies(operation: Publication, diff: Reply[]): Reply[] {
	if (operation === 'merge') {
		return [
			Response.json(pr()),
			Response.json(checks()),
			Response.json(statuses()),
			Response.json(commit()),
			...diff,
			Response.json(ref('builder/task')),
			Response.json(ref('main', BASE)),
			Response.json({ merged: true, sha: MERGE }),
			Response.json(mergedPr()),
		]
	}
	if (operation === 'create-branch') {
		return [Response.json(commit()), ...diff, new Response(null, { status: 404 }), Response.json(ref('main', BASE)), Response.json(ref('builder/task'))]
	}
	return [Response.json(commit()), ...diff, Response.json(ref('builder/task', BASE)), Response.json(ref('builder/task'))]
}

async function publish(github: GitHubBuilderRepositoryClient, operation: Publication): Promise<void> {
	if (operation === 'merge') await github.mergePullRequest(MERGE_INPUT)
	else if (operation === 'create-branch') {
		await github.createBranch({ branch: 'builder/task', baseBranch: 'main', expectedBaseSha: BASE, commitSha: HEAD })
	} else await github.updateBranch({ branch: 'builder/task', expectedHeadSha: BASE, commitSha: HEAD })
}

describe('existing commit changed-blob validation', () => {
	const operations: Publication[] = ['create-branch', 'update-branch', 'merge']
	const refAndMerge: Publication[] = ['update-branch', 'merge']

	test('creates a commit and updates a monorepo branch with changes, deletion and rename without recursive tree requests', async () => {
		const entries = [
			{ path: 'src/app.ts', mode: '100644', type: 'blob', sha: BLOB_SHA, size: 6 },
			{ path: 'src/new.ts', mode: '100644', type: 'blob', sha: BLOB_SHA, size: 6 },
			{ path: 'docs/keep.md', mode: '100644', type: 'blob', sha: BASE, size: 1 },
			...Array.from({ length: 2001 }, (_, index) => ({ path: `unrelated/file-${index}`, mode: '100644', type: 'blob', sha: BASE, size: 1 })),
		]
		const paths = ['src/app.ts', 'docs/deleted.md', 'docs/old.ts', 'src/new.ts']
		const { github, calls } = await builder(
			[
				Response.json(commit(BASE, MERGE, { tree: { sha: MERGE } })),
				Response.json({ sha: TREE, truncated: false }),
				...directoryReplies(entries, paths),
				Response.json(commit()),
				Response.json(commit()),
				Response.json({
					base_commit: { sha: BASE },
					status: 'ahead',
					total_commits: 1,
					commits: [{ sha: HEAD, commit: { tree: { sha: TREE } } }],
					files: [
						{ filename: paths[0], status: 'modified', sha: BLOB_SHA },
						{ filename: paths[1], status: 'removed', sha: BASE },
						{ filename: paths[3], previous_filename: paths[2], status: 'renamed', sha: BLOB_SHA },
					],
				}),
				...directoryReplies(entries, paths),
				Response.json({ sha: BLOB_SHA, size: 6, encoding: 'base64', content: 'aGVsbG8K' }),
				Response.json(ref('builder/task', BASE)),
				Response.json(ref('builder/task')),
			],
			1000,
			{ ...TOKEN_INPUT, allowedPaths: paths },
		)
		const files = [
			{ path: 'src/app.ts', content: 'hello\n' },
			{ path: 'docs/deleted.md', content: null },
			{ path: 'docs/old.ts', content: null },
			{ path: 'src/new.ts', content: 'hello\n' },
		]
		expect(await github.createCommit({ ...COMMIT_INPUT, files })).toEqual({ sha: HEAD, treeSha: TREE, parents: [BASE], message: COMMIT_INPUT.message })
		expect(calls[5]?.init?.body).toBe(JSON.stringify({
			base_tree: MERGE,
			tree: files.map(file =>
				file.content === null
					? { path: file.path, mode: '100644', type: 'blob', sha: null }
					: { path: file.path, content: file.content, mode: '100644', type: 'blob' }
			),
		}))
		expect(await github.updateBranch({ branch: 'builder/task', expectedHeadSha: BASE, commitSha: HEAD })).toEqual({ branch: 'builder/task', sha: HEAD })
		expect(calls.slice(4).filter(call => call.url.includes('/git/trees/')).map(call => new URL(call.url).pathname)).toEqual([
			TREE,
			createHash('sha1').update('src').digest('hex'),
			createHash('sha1').update('docs').digest('hex'),
			TREE,
			createHash('sha1').update('src').digest('hex'),
			createHash('sha1').update('docs').digest('hex'),
		].map(sha => `/repos/owner/app/git/trees/${sha}`))
		expect(calls.some(call => new URL(call.url).searchParams.has('recursive'))).toBe(false)
		expect(calls.filter(call => call.url.includes('/git/blobs/'))).toHaveLength(1)
		expect(calls.at(-1)?.init?.body).toBe(JSON.stringify({ sha: HEAD, force: false }))
	})

	test('rejects a compare tree that differs from the immutable head commit before traversing', async () => {
		const { github, calls } = await builder([
			Response.json(commit(HEAD, BASE, { tree: { sha: MERGE } })),
			...diffReads(),
		])
		await expect(github.updateBranch({ branch: 'builder/task', expectedHeadSha: BASE, commitSha: HEAD })).rejects.toThrow('response is invalid')
		expect(calls).toHaveLength(6)
	})

	test('refuses directories at deleted and renamed-away paths', async () => {
		for (const status of ['removed', 'renamed']) {
			const { github, calls } = await builder(
				[
					Response.json(commit()),
					Response.json({
						base_commit: { sha: BASE },
						status: 'ahead',
						total_commits: 1,
						commits: [{ sha: HEAD, commit: { tree: { sha: TREE } } }],
						files: [{ filename: status === 'removed' ? 'old' : 'new', previous_filename: 'old', status, sha: BLOB_SHA }],
					}),
					Response.json({
						sha: TREE,
						truncated: false,
						tree: [
							{ path: 'old', type: 'tree', mode: '040000', sha: MERGE },
							{ path: 'new', type: 'blob', mode: '100644', sha: BLOB_SHA, size: 6 },
						],
					}),
				],
				1000,
				{ ...TOKEN_INPUT, allowedPaths: ['old', 'new'] },
			)
			await expect(github.updateBranch({ branch: 'builder/task', expectedHeadSha: BASE, commitSha: HEAD })).rejects.toMatchObject({ code: 'rejected' })
			expect(calls).toHaveLength(7)
			expect(calls.slice(4).every(call => call.init?.method === 'GET')).toBe(true)
		}
	})

	test('diff admission accepts 256 distinct blobs plus 128 metadata requests at the write budget', async () => {
		const blobs = Array.from({ length: 256 }, (_, index) => changedBlob(`dir-${index % 125}/file-${index}.ts`, `value ${index}`))
		const { github, calls } = await builder(publicationReplies('update-branch', blobDiff(blobs)), 1000, {
			...TOKEN_INPUT,
			allowedPaths: blobs.map(blob => blob.path),
		})
		await publish(github, 'update-branch')
		expect(calls.slice(4, -2)).toHaveLength(384)
		expect(calls.filter(call => call.url.includes('/git/blobs/'))).toHaveLength(256)
		expect(calls.at(-1)?.init?.body).toBe(JSON.stringify({ sha: HEAD, force: false }))
	})

	test('diff admission refuses exhausted write metadata budget before blobs or ref mutation', async () => {
		const blobs = Array.from({ length: 126 }, (_, index) => changedBlob(`dir-${index}/file.ts`, `value ${index}`))
		const { github, calls } = await builder(publicationReplies('update-branch', blobDiff(blobs)), 1000, {
			...TOKEN_INPUT,
			allowedPaths: blobs.map(blob => blob.path),
		})
		await expect(publish(github, 'update-branch')).rejects.toMatchObject({ code: 'rejected' })
		expect(calls.slice(4)).toHaveLength(128)
		expect(calls.slice(4).every(call => call.init?.method === 'GET')).toBe(true)
		expect(calls.some(call => call.url.includes('/git/blobs/'))).toBe(false)
	})

	test('diff admission enforces depth and aggregate metadata budgets before publication', async () => {
		const deepPath = `${'dir/'.repeat(16)}file.ts`
		const deep = await builder(publicationReplies('update-branch', blobDiff([changedBlob(deepPath, 'hello\n')])), 1000, {
			...TOKEN_INPUT,
			allowedPaths: [deepPath],
		})
		await expect(publish(deep.github, 'update-branch')).rejects.toThrow('configuration is invalid')
		expect(deep.calls).toHaveLength(6)
		const diff = diffReads()
		const padded: Response[] = []
		for (let index = 0; index < diff.length; index++) {
			const response = diff[index]
			if (response === undefined) throw new Error('missing fixture response')
			if (index < 3) {
				const body: unknown = await response.json()
				if (typeof body !== 'object' || body === null) throw new Error('invalid fixture response')
				padded.push(Response.json({ ...body, padding: 'x'.repeat(900 * 1024) }))
			} else padded.push(response)
		}
		const limited = await builder(publicationReplies('update-branch', padded))
		await expect(publish(limited.github, 'update-branch')).rejects.toMatchObject({ code: 'invalid_response' })
		expect(limited.calls).toHaveLength(8)
		expect(limited.calls.slice(4).every(call => call.init?.method === 'GET')).toBe(true)
	})

	test('refuses oversized caller-selected commits before blob fetch or publication on every pathway', async () => {
		const blob = changedBlob('src/app.ts', 'x'.repeat(100_000))
		for (const operation of operations) {
			const { github, calls } = await builder(publicationReplies(operation, blobDiff([blob])))
			const error = await failure(publish(github, operation))
			expect(error instanceof GitHubRepositoryError && error.outcome).toBe('failed')
			expect(calls.slice(4).every((call) => call.init?.method === 'GET')).toBe(true)
			expect(calls.some((call) => call.url.includes('/git/blobs/'))).toBe(false)
		}
	})

	test('refuses binary caller-selected commits before branch publication or merge', async () => {
		for (const value of [new Uint8Array([0xff, 0xfe]), new Uint8Array([0xc0, 0xaf]), `file\0${TOKEN}`, `file\u0001${TOKEN}`]) {
			for (const operation of operations) {
				const { github, calls } = await builder(publicationReplies(operation, blobDiff([changedBlob('src/app.ts', value)])))
				const error = await failure(publish(github, operation))
				expect(error.message).not.toContain(TOKEN)
				expect(calls.slice(4).every((call) => call.init?.method === 'GET')).toBe(true)
				expect(calls.filter((call) => call.url.includes('/git/blobs/'))).toHaveLength(1)
			}
		}
	})

	test('refuses over-limit changed-file aggregates before any changed blob request on every pathway', async () => {
		const blobs = Array.from({ length: 5 }, (_, index) => changedBlob(`src/file-${index}.ts`, 'x'.repeat(53_000)))
		for (const operation of operations) {
			const { github, calls } = await builder(publicationReplies(operation, blobDiff(blobs)), 1000, {
				...TOKEN_INPUT,
				allowedPaths: blobs.map((blob) => blob.path),
			})
			await expect(publish(github, operation)).rejects.toThrow('rejected')
			expect(calls.some((call) => call.url.includes('/git/blobs/'))).toBe(false)
			expect(calls.slice(4).every((call) => call.init?.method === 'GET')).toBe(true)
		}
	})

	test('accepts authenticated UTF-8 changed blobs including BOM and empty files on every pathway', async () => {
		const blobs = [changedBlob('src/app.ts', '\ufeffPříliš žluťoučký kůň 🦊\r\n\treturn true\n'), changedBlob('README.md', '', 'added')]
		for (const operation of operations) {
			const { github, calls } = await builder(publicationReplies(operation, blobDiff(blobs)))
			await publish(github, operation)
			const reads = calls.filter((call) => call.url.includes('/git/blobs/'))
			expect(reads).toHaveLength(2)
			for (const read of reads) {
				expect(new Headers(read.init?.headers).get('authorization')).toBe(`Bearer ${TOKEN}`)
				expect(read.init?.redirect).toBe('error')
			}
			expect(calls.slice(4).filter((call) => call.init?.method !== 'GET')).toHaveLength(1)
		}
	})

	test('allows exactly 256 KiB of changed contents plus deletion without fetching deleted or inherited binaries', async () => {
		const added = Array.from({ length: 4 }, (_, index) => changedBlob(`src/file-${index}.ts`, 'x'.repeat(64 * 1024)))
		const removed = changedBlob('README.md', new Uint8Array(100_000), 'removed')
		const blobs = [...added, removed]
		const inherited = [{ path: 'assets/data.bin', mode: '100644', type: 'blob', sha: BASE, size: 1_000_000 }]
		for (const operation of refAndMerge) {
			const { github, calls } = await builder(publicationReplies(operation, blobDiff(blobs, inherited)), 1000, {
				...TOKEN_INPUT,
				allowedPaths: blobs.map((blob) => blob.path),
			})
			await publish(github, operation)
			expect(calls.filter((call) => call.url.includes('/git/blobs/'))).toHaveLength(1)
			expect(calls.some((call) => call.url.endsWith(`/git/blobs/${removed.sha}`) || call.url.endsWith(`/git/blobs/${BASE}`))).toBe(false)
		}
	})

	test('deletion must be authorized and absent from the head tree', async () => {
		const unauthorized = changedBlob('src/not-allowed.ts', 'old', 'removed')
		const denied = await builder(publicationReplies('update-branch', blobDiff([unauthorized])))
		await expect(publish(denied.github, 'update-branch')).rejects.toThrow('rejected')
		const removed = changedBlob('README.md', 'old', 'removed')
		const stillPresent = await builder(
			publicationReplies('merge', blobDiff([removed], [{ path: removed.path, mode: '100644', type: 'blob', sha: removed.sha, size: removed.size }])),
		)
		await expect(publish(stillPresent.github, 'merge')).rejects.toThrow('rejected')
		expect(stillPresent.calls.some((call) => call.init?.method === 'PUT')).toBe(false)
	})

	test('refuses malformed blob metadata, noncanonical base64 and forged native SHA evidence before mutation', async () => {
		const blob = changedBlob('src/app.ts', 'hello\n')
		const valid = { sha: blob.sha, size: blob.size, encoding: 'base64', content: blob.content }
		for (
			const body of [
				{ ...valid, sha: BASE },
				{ ...valid, size: 5 },
				{ ...valid, size: '6' },
				{ ...valid, encoding: 'utf-8' },
				{ ...valid, content: 'aGVsbG8K$' },
				{ ...valid, content: 'aGVs bG8K' },
				{ ...valid, content: Buffer.from('pwned\n').toString('base64') },
			]
		) {
			for (const operation of refAndMerge) {
				const diff = blobDiff([blob])
				diff.pop()
				const { github, calls } = await builder(publicationReplies(operation, [...diff, Response.json(body)]))
				await expect(publish(github, operation)).rejects.toThrow('response is invalid')
				expect(calls.slice(4).every((call) => call.init?.method === 'GET')).toBe(true)
			}
		}
		const padding = changedBlob('src/app.ts', 'a')
		const diff = blobDiff([padding])
		diff.pop()
		const { github } = await builder(
			publicationReplies('update-branch', [...diff, Response.json({ sha: padding.sha, size: 1, encoding: 'base64', content: 'YR==' })]),
		)
		await expect(publish(github, 'update-branch')).rejects.toThrow('response is invalid')
	})

	test('rejects a streamed oversized base64 JSON response before decoding and cancels its body', async () => {
		let cancelled = false
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(`{"sha":"${BLOB_SHA}","size":6,"encoding":"base64","content":"`))
				controller.enqueue(new Uint8Array(96 * 1024 + 1).fill(65))
			},
			cancel() {
				cancelled = true
			},
		})
		const diff = blobDiff([changedBlob('src/app.ts', 'hello\n')])
		diff.pop()
		const { github, calls } = await builder(publicationReplies('merge', [...diff, new Response(stream)]))
		await expect(publish(github, 'merge')).rejects.toThrow('invalid_response')
		expect(cancelled).toBe(true)
		expect(calls.some((call) => call.init?.method === 'PUT')).toBe(false)
	})
})

describe('explicit builder capability and credential scope', () => {
	test('source manifest stays read-only; builder manifest requests only constrained permissions', () => {
		const input = { organization: 'owner', appName: 'app', homepageUrl: 'https://example.test', webhookUrl: 'https://example.test/hook', public: false }
		expect(objectField(buildGitHubAppManifest(input), 'default_permissions')).toEqual({ contents: 'read' })
		expect(objectField(buildGitHubAppManifest({ ...input, capability: 'builder-write' }), 'default_permissions')).toEqual(PERMISSIONS)
	})

	test('source-only client cannot mint builder credentials and its read tokens never request write permission', async () => {
		const transport = fixture([Response.json({ ...TOKEN_BODY, permissions: { contents: 'read' } }), Response.json(TOKEN_BODY)])
		const source = await app(transport.fetch, 'source-read')
		await expect(source.mintBuilderRepositoryClient(TOKEN_INPUT)).rejects.toThrow('configuration is invalid')
		expect(transport.calls).toHaveLength(0)
		const token = await source.mintRepositoryToken(TOKEN_INPUT)
		expect(token.token).toBe(TOKEN)
		expect(transport.calls[0]?.init?.body).toBe(JSON.stringify({ repositories: ['app'], permissions: { contents: 'read' } }))
		expect('mergePullRequest' in token).toBe(false)
		await expect(source.mintRepositoryToken(TOKEN_INPUT)).rejects.toThrow('response is invalid')
	})

	test('validates builder identity, installation and one-repository token, then hides credentials', async () => {
		const { github, calls } = await builder([Response.json(ref('main', BASE))])
		expect(await github.readRef('main')).toEqual({ branch: 'main', sha: BASE })
		expect(calls[3]?.init?.body).toBe(JSON.stringify({ repository_ids: [91], permissions: PERMISSIONS }))
		expect(calls[4]?.url).toBe('https://api.github.com/repos/owner/app/git/ref/heads/main')
		expect(new Headers(calls[4]?.init?.headers).get('authorization')).toBe(`Bearer ${TOKEN}`)
		expect(JSON.stringify(github)).toBe('{}')
	})

	test('refuses mismatched installation or absent builder grant before minting', async () => {
		for (const changed of [{ ...INSTALLATION, id: 18 }, { ...INSTALLATION, app_id: 8 }, { ...INSTALLATION, permissions: { contents: 'read' } }]) {
			const transport = fixture([Response.json(APP), new Response(null, { status: 404 }), Response.json(changed)])
			await expect((await app(transport.fetch)).mintBuilderRepositoryClient(TOKEN_INPUT)).rejects.toThrow()
			expect(transport.calls).toHaveLength(3)
		}
	})

	test('rejects broadened permissions, wrong repository and malformed token responses', async () => {
		for (
			const changed of [
				{ ...TOKEN_BODY, repositories: [REPOSITORY, { ...REPOSITORY, id: 92 }] },
				{ ...TOKEN_BODY, repositories: [{ ...REPOSITORY, id: 92 }] },
				{ ...TOKEN_BODY, repositories: [{ ...REPOSITORY, name: 'other', full_name: 'owner/other' }] },
				{ ...TOKEN_BODY, repositories: [{ ...REPOSITORY, owner: { login: 'other' } }] },
				{ ...TOKEN_BODY, permissions: { ...PERMISSIONS, workflows: 'write' } },
				{ ...TOKEN_BODY, permissions: { ...PERMISSIONS, contents: 'read' } },
				{ ...TOKEN_BODY, token: 'secret\ninvalid' },
			]
		) {
			const transport = fixture([Response.json(APP), new Response(null, { status: 404 }), Response.json(INSTALLATION), Response.json(changed)])
			const error = await failure((await app(transport.fetch)).mintBuilderRepositoryClient(TOKEN_INPUT))
			expect(error.message).toBe('GitHub App response is invalid')
			expect(error.message).not.toContain(TOKEN)
		}
	})

	test('source Apps and broadened builder Apps fail explicit identity verification', async () => {
		for (const permissions of [{ contents: 'read' }, { ...PERMISSIONS, administration: 'write' }, { ...PERMISSIONS, workflows: 'write' }]) {
			const transport = fixture([Response.json({ ...APP, permissions })])
			await expect((await app(transport.fetch)).mintBuilderRepositoryClient(TOKEN_INPUT)).rejects.toThrow('response is invalid')
			expect(transport.calls).toHaveLength(1)
		}
	})
})

describe('immutable commits and fenced refs', () => {
	test('creates and publishes 256 distinct small file contents through real GitHub verification', async () => {
		const files = Array.from({ length: 256 }, (_, index) => ({ path: `src/file-${index}.ts`, content: `export const value = ${index}\n` }))
		const blobs = files.map(file => changedBlob(file.path, file.content, 'added'))
		const { github, calls } = await builder(
			[
				Response.json(commit(BASE)),
				Response.json({ sha: TREE, truncated: false }),
				...directoryReplies(
					blobs.map(blob => ({ path: blob.path, sha: blob.sha, size: blob.size, type: 'blob', mode: '100644' })),
					files.map(file => file.path),
				),
				Response.json(commit()),
				...publicationReplies('update-branch', blobDiff(blobs)),
			],
			1000,
			{ ...TOKEN_INPUT, allowedPaths: files.map(file => file.path) },
		)
		expect((await github.createCommit({ ...COMMIT_INPUT, files })).sha).toBe(HEAD)
		await publish(github, 'update-branch')
		const blobCalls = calls.filter(call => call.url.includes('/git/blobs/'))
		expect(blobCalls).toHaveLength(256)
		expect(new Set(blobCalls.map(call => call.url)).size).toBe(256)
		expect(calls.at(-1)?.init?.body).toBe(JSON.stringify({ sha: HEAD, force: false }))
	})
	test('creates and publishes ordinary route and Unicode file names', async () => {
		const paths = ['src/routes/[slug].tsx', 'src/$route.ts', 'src/žluťoučký-😀.ts', 'a'.repeat(1024)]
		const blobs = paths.map(path => changedBlob(path, 'hello\n'))
		const { github, calls } = await builder(
			[
				Response.json(commit(BASE)),
				Response.json({ sha: TREE, truncated: false }),
				...directoryReplies(blobs.map(blob => ({ path: blob.path, sha: blob.sha, mode: '100644', type: 'blob', size: blob.size })), paths),
				Response.json(commit()),
				Response.json(commit()),
				...blobDiff(blobs),
				Response.json(ref('builder/task', BASE)),
				Response.json(ref('builder/task')),
			],
			1000,
			{ ...TOKEN_INPUT, allowedPaths: paths },
		)
		expect((await github.createCommit({ ...COMMIT_INPUT, files: paths.map(path => ({ path, content: 'hello\n' })) })).sha).toBe(HEAD)
		expect(calls[5]?.init?.body).toBe(
			JSON.stringify({ base_tree: TREE, tree: paths.map(path => ({ path, content: 'hello\n', mode: '100644', type: 'blob' })) }),
		)
		expect((await github.updateBranch({ branch: 'builder/task', expectedHeadSha: BASE, commitSha: HEAD })).sha).toBe(HEAD)
	})

	test('refuses unsafe write paths before any repository request', async () => {
		const { github, calls } = await builder([])
		for (
			const path of [
				'a'.repeat(1025),
				'src/\uD800.ts',
				'src/\uDC00.ts',
				'src/\u0085.ts',
				'src/\0.ts',
				'src/\u001b.ts',
				'src/a\\b.ts',
				'/src/a.ts',
				'src/../a.ts',
				'src/.GiT/config',
				'src/a b.ts',
				'src/a:b.ts',
				'src/%2e.ts',
			]
		) {
			await expect(github.createCommit({ ...COMMIT_INPUT, files: [{ path, content: 'hello\n' }] })).rejects.toThrow('configuration is invalid')
		}
		expect(calls).toHaveLength(4)
	})

	test('publishes a GitHub-detected rename only when both paths are authorized', async () => {
		const oldPath = 'src/$old.ts'
		const newPath = 'src/[nový].tsx'
		const renamed = { filename: newPath, previous_filename: oldPath, status: 'renamed', sha: BLOB_SHA }
		const compare = (files: readonly unknown[]) =>
			Response.json({
				base_commit: { sha: BASE },
				status: 'ahead',
				total_commits: 1,
				commits: [{ sha: HEAD, commit: { tree: { sha: TREE } } }],
				files,
			})
		const { github, calls } = await builder(
			[
				Response.json(commit()),
				compare([renamed]),
				...directoryReplies([{ path: newPath, mode: '100644', type: 'blob', sha: BLOB_SHA, size: 6 }], [oldPath, newPath]),
				Response.json({ sha: BLOB_SHA, size: 6, encoding: 'base64', content: 'aGVsbG8K' }),
				Response.json(ref('builder/task', BASE)),
				Response.json(ref('builder/task')),
			],
			1000,
			{ ...TOKEN_INPUT, allowedPaths: [oldPath, newPath] },
		)
		expect(await github.updateBranch({ branch: 'builder/task', expectedHeadSha: BASE, commitSha: HEAD })).toEqual({ branch: 'builder/task', sha: HEAD })
		expect(calls.at(-1)?.init?.body).toBe(JSON.stringify({ sha: HEAD, force: false }))
		for (const allowedPaths of [[oldPath], [newPath]]) {
			const denied = await builder([Response.json(commit()), compare([renamed])], 1000, { ...TOKEN_INPUT, allowedPaths })
			await expect(denied.github.updateBranch({ branch: 'builder/task', expectedHeadSha: BASE, commitSha: HEAD })).rejects.toMatchObject({
				code: 'rejected',
			})
			expect(denied.calls).toHaveLength(6)
			expect(denied.calls.slice(4).every(call => call.init?.method === 'GET')).toBe(true)
		}
		for (
			const files of [
				[{ ...renamed, previous_filename: newPath }],
				[{ ...renamed, previous_filename: undefined }],
				[renamed, renamed],
				[renamed, { filename: oldPath, status: 'modified', sha: BLOB_SHA }],
				[{ filename: oldPath, status: 'removed', sha: BLOB_SHA }, renamed],
			]
		) {
			const denied = await builder([Response.json(commit()), compare(files)], 1000, { ...TOKEN_INPUT, allowedPaths: [oldPath, newPath] })
			await expect(denied.github.updateBranch({ branch: 'builder/task', expectedHeadSha: BASE, commitSha: HEAD })).rejects.toMatchObject({
				code: 'rejected',
			})
			expect(denied.calls).toHaveLength(6)
		}
		const retained = await builder(
			[
				Response.json(commit()),
				compare([renamed]),
				...directoryReplies([oldPath, newPath].map(path => ({ path, mode: '100644', type: 'blob', sha: BLOB_SHA, size: 6 })), [oldPath, newPath]),
			],
			1000,
			{ ...TOKEN_INPUT, allowedPaths: [oldPath, newPath] },
		)
		await expect(retained.github.updateBranch({ branch: 'builder/task', expectedHeadSha: BASE, commitSha: HEAD })).rejects.toMatchObject({
			code: 'rejected',
		})
		expect(retained.calls).toHaveLength(8)
	})
	test('writes null deletions as native tree entries and guards the exact parent and commit identity', async () => {
		let prepares = 0
		let guards = 0
		const boundary: GitHubMutationBoundary = {
			prepare: async () => {
				prepares++
				return {
					beforeDispatch: () => {
						guards++
						return undefined
					},
				}
			},
		}
		const { github, calls } = await builder([
			Response.json(commit(BASE)),
			async (init) => {
				expect(guards).toBe(1)
				expect(init?.body).toBe(JSON.stringify({
					base_tree: TREE,
					tree: [
						{ path: 'README.md', mode: '100644', type: 'blob', sha: null },
						{ path: 'src/app.ts', content: 'hello\n', mode: '100644', type: 'blob' },
					],
				}))
				return Response.json({ sha: TREE, truncated: false })
			},
			...directoryReplies([{ path: 'src/app.ts', mode: '100644', type: 'blob', sha: BLOB_SHA, size: 6 }], ['README.md', 'src/app.ts']),
			async (init) => {
				expect(guards).toBe(2)
				expect(init?.body).toBe(JSON.stringify({ message: COMMIT_INPUT.message, tree: TREE, parents: [BASE], author: AUTHOR, committer: AUTHOR }))
				return Response.json(commit())
			},
		])
		await github.createCommit({ ...COMMIT_INPUT, files: [{ path: 'README.md', content: null }, ...COMMIT_INPUT.files], mutationBoundary: boundary })
		expect(prepares).toBe(2)
		expect(guards).toBe(2)
		expect(calls.slice(4).filter((call) => call.init?.method !== 'GET').map((call) => new URL(call.url).pathname)).toEqual([
			'/repos/owner/app/git/trees',
			'/repos/owner/app/git/commits',
		])
	})

	test('requires deleted paths and descendants to be absent before committing', async () => {
		for (const path of ['README.md', 'README.md/nested']) {
			const { github, calls } = await builder([
				Response.json(commit(BASE)),
				Response.json({ sha: TREE, truncated: false }),
				...directoryReplies([{ path, mode: '100644', type: 'blob', sha: BLOB_SHA, size: 6 }], ['README.md']),
			])
			await expect(github.createCommit({ ...COMMIT_INPUT, files: [{ path: 'README.md', content: null }] })).rejects.toThrow('outcome_unknown')
			expect(calls.slice(4).filter((call) => call.init?.method === 'POST')).toHaveLength(1)
		}
	})

	test('tree metadata within the endpoint byte budget still refuses truncated create and directory responses', async () => {
		for (const stage of ['create', 'directory']) {
			const truncated = { sha: TREE, truncated: true, tree: [], padding: 'x'.repeat(64 * 1024) }
			const { github, calls } = await builder([
				Response.json(commit(BASE)),
				Response.json(stage === 'create' ? truncated : { sha: TREE, truncated: false }),
				...(stage === 'directory' ? [Response.json(truncated)] : []),
			])
			await expect(github.createCommit({ ...COMMIT_INPUT, files: [{ path: 'README.md', content: null }] })).rejects.toThrow('outcome_unknown')
			expect(calls.slice(4).filter((call) => call.init?.method === 'POST')).toHaveLength(1)
		}
	})

	test('new-tree verification refuses missing puts, wrong identities, sizes and non-plain modes before creating a commit', async () => {
		const valid = { path: 'src/app.ts', mode: '100644', type: 'blob', sha: BLOB_SHA, size: 6 }
		for (
			const entries of [
				[],
				[{ ...valid, sha: MERGE }],
				[{ ...valid, size: 5 }],
				[{ ...valid, mode: '100755' }],
				[{ ...valid, mode: '120000' }],
				[{ ...valid, mode: '160000', type: 'commit' }],
				[{ ...valid, mode: '040000', type: 'tree' }],
				[{ ...valid, path: 'src', mode: '120000' }],
				[{ ...valid, path: 'src', mode: '100755' }],
				[{ ...valid, path: 'src', mode: '160000', type: 'commit' }],
			]
		) {
			const { github, calls } = await builder([
				Response.json(commit(BASE)),
				Response.json({ sha: TREE, truncated: false }),
				...directoryReplies(entries, ['src/app.ts']),
			])
			await expect(github.createCommit(COMMIT_INPUT)).rejects.toMatchObject({ code: 'outcome_unknown' })
			expect(calls.slice(4).filter(call => call.init?.method === 'POST').map(call => new URL(call.url).pathname)).toEqual(['/repos/owner/app/git/trees'])
		}
	})

	test('new-tree verification bounds requests and cumulative metadata before commit dispatch', async () => {
		const paths = Array.from({ length: 125 }, (_, index) => `dir-${index}/file.ts`)
		const entries = paths.map(path => ({ path, mode: '100644', type: 'blob', sha: BLOB_SHA, size: 6 }))
		const limited = await builder(
			[
				Response.json(commit(BASE)),
				Response.json({ sha: TREE, truncated: false }),
				...directoryReplies(entries, paths),
			],
			1000,
			{ ...TOKEN_INPUT, allowedPaths: paths },
		)
		await expect(limited.github.createCommit({ ...COMMIT_INPUT, files: paths.map(path => ({ path, content: 'hello\n' })) })).rejects.toMatchObject({
			code: 'outcome_unknown',
		})
		expect(limited.calls.slice(4)).toHaveLength(127)
		expect(limited.calls.some(call => call.url.endsWith('/git/commits') && call.init?.method === 'POST')).toBe(false)

		const trees = directoryReplies([{ path: 'src/app.ts', mode: '100644', type: 'blob', sha: BLOB_SHA, size: 6 }], ['src/app.ts'])
		const padded: Response[] = []
		for (const response of trees) {
			const body: unknown = await response.json()
			if (typeof body !== 'object' || body === null) throw new Error('invalid fixture response')
			padded.push(Response.json({ ...body, padding: 'x'.repeat(500 * 1024) }))
		}
		const metadata = await builder([Response.json(commit(BASE)), Response.json({ sha: TREE, truncated: false }), ...padded])
		await expect(metadata.github.createCommit(COMMIT_INPUT)).rejects.toMatchObject({ code: 'outcome_unknown' })
		expect(metadata.calls.slice(4)).toHaveLength(4)
		expect(metadata.calls.some(call => call.url.endsWith('/git/commits') && call.init?.method === 'POST')).toBe(false)
	})

	test('a stale guard after a deletion tree prevents commit dispatch', async () => {
		let stale = false
		const boundary: GitHubMutationBoundary = {
			prepare: async () => ({
				beforeDispatch: () => {
					if (stale) throw new Error('stale source')
					return undefined
				},
			}),
		}
		const { github, calls } = await builder([
			Response.json(commit(BASE)),
			async () => {
				stale = true
				return Response.json({ sha: TREE, truncated: false })
			},
			Response.json({ sha: TREE, truncated: false, tree: [] }),
		])
		await expect(github.createCommit({ ...COMMIT_INPUT, files: [{ path: 'README.md', content: null }], mutationBoundary: boundary })).rejects.toThrow(
			'rejected',
		)
		expect(calls.slice(4).filter((call) => call.init?.method === 'POST')).toHaveLength(1)
	})

	test('accepts 101 and 256 actual changes including deletions and verifies their diff before branch publication', async () => {
		for (const count of [101, 256]) {
			const files = Array.from({ length: count }, (_, index) => ({ path: `src/file-${index}.ts`, content: index === 0 ? null : 'hello\n' }))
			const blobs = files.map((file) => changedBlob(file.path, file.content ?? 'old', file.content === null ? 'removed' : 'added'))
			const diff = blobDiff(blobs)
			const trees = directoryReplies(
				blobs.filter(blob => blob.status !== 'removed').map(blob => ({ path: blob.path, sha: blob.sha, mode: '100644', type: 'blob', size: blob.size })),
				files.map(file => file.path),
			)
			const { github, calls } = await builder(
				[
					Response.json(commit(BASE)),
					Response.json({ sha: TREE, truncated: false }),
					...trees,
					Response.json(commit()),
					...publicationReplies('create-branch', diff),
				],
				1000,
				{ ...TOKEN_INPUT, allowedPaths: files.map((file) => file.path) },
			)
			await github.createCommit({ ...COMMIT_INPUT, files })
			await publish(github, 'create-branch')
			expect(calls.slice(4).filter((call) => call.init?.method === 'POST')).toHaveLength(3)
			expect(calls.slice(4).some((call) => call.init?.method === 'POST' && call.url.includes('/git/blobs'))).toBe(false)
		}
	})

	test('rejects 257 changes, duplicate deletions and protected deletions before repository requests', async () => {
		const { github, calls } = await builder([])
		const invalid = [
			Array.from({ length: 257 }, (_, index) => ({ path: `src/file-${index}.ts`, content: null })),
			[{ path: 'README.md', content: null }, { path: 'README.md', content: '' }],
			...['.github', '.GitHub/workflows', '.github/workflows/ci.yml', '.git/config', 'src/.Git/config', 'src/other.ts'].map((
				path,
			) => [{ path, content: null }]),
		]
		for (const files of invalid) await expect(github.createCommit({ ...COMMIT_INPUT, files })).rejects.toThrow('configuration is invalid')
		expect(calls).toHaveLength(4)
		const transport = fixture([])
		await expect((await app(transport.fetch)).mintBuilderRepositoryClient({
			...TOKEN_INPUT,
			allowedPaths: Array.from({ length: 257 }, (_, index) => `src/file-${index}.ts`),
		})).rejects.toThrow('configuration is invalid')
		expect(transport.calls).toHaveLength(0)
	})

	test('deletion uses a file slot but no content budget at the exact aggregate limit', async () => {
		const files = [
			{ path: 'README.md', content: null },
			...Array.from({ length: 4 }, (_, index) => ({ path: `src/file-${index}.ts`, content: 'x'.repeat(64 * 1024) })),
		]
		const blobs = files.filter((file) => file.content !== null).map((file) => changedBlob(file.path, file.content ?? ''))
		const { github, calls } = await builder(
			[
				Response.json(commit(BASE)),
				Response.json({ sha: TREE, truncated: false }),
				...directoryReplies(
					blobs.map((blob) => ({ path: blob.path, mode: '100644', type: 'blob', sha: blob.sha, size: blob.size })),
					files.map(file => file.path),
				),
				Response.json(commit()),
			],
			1000,
			{ ...TOKEN_INPUT, allowedPaths: [...files.map((file) => file.path), 'extra.ts'] },
		)
		await expect(github.createCommit({ ...COMMIT_INPUT, files: [...files, { path: 'extra.ts', content: 'x' }] })).rejects.toThrow(
			'configuration is invalid',
		)
		expect(calls).toHaveLength(4)
		await github.createCommit({ ...COMMIT_INPUT, files })
		expect(calls.slice(4).filter((call) => call.init?.method === 'POST')).toHaveLength(2)
	})

	test('rejects the workflow parent itself and ancestor-colliding raw write/delete allowlists before token issuance', async () => {
		for (const allowedPaths of [['.github'], ['.GitHub'], ['.github/workflows'], ['.github/WORKFLOWS/ci.yaml'], ['src', 'src/app.ts']]) {
			const transport = fixture([])
			const github = await app(transport.fetch)
			await expect(github.mintBuilderRepositoryClient({ ...TOKEN_INPUT, allowedPaths })).rejects.toThrow('configuration is invalid')
			expect(transport.calls).toHaveLength(0)
		}
	})
	test('writes exact UTF-8 files into a tree and validates returned commit against immutable intent', async () => {
		const blob = 'ce013625030ba8dba906f756967f9e9ca394464a'
		const { github, calls } = await builder([
			Response.json(commit(BASE)),
			Response.json({ sha: TREE, truncated: false, tree: [{ path: 'src', mode: '040000', type: 'tree', sha: BASE }] }),
			...directoryReplies([{ path: 'src/app.ts', mode: '100644', type: 'blob', sha: blob, size: 6 }], ['src/app.ts']),
			Response.json(commit()),
		])
		expect(await github.createCommit(COMMIT_INPUT)).toEqual({ sha: HEAD, treeSha: TREE, parents: [BASE], message: COMMIT_INPUT.message })
		expect(calls[5]?.init?.body).toBe(
			JSON.stringify({ base_tree: TREE, tree: [{ path: 'src/app.ts', content: 'hello\n', mode: '100644', type: 'blob' }] }),
		)
		expect(calls[6]?.url).toBe(`https://api.github.com/repos/owner/app/git/trees/${TREE}`)
		expect(calls.at(-1)?.init?.body).toBe(
			JSON.stringify({ message: COMMIT_INPUT.message, tree: TREE, parents: [BASE], author: AUTHOR, committer: AUTHOR }),
		)
	})

	test('refuses unauthorized files, workflows, traversal, duplicates and excessive file contents before requests', async () => {
		const { github, calls } = await builder([])
		for (
			const path of [
				'.github/workflows/test.yml',
				'.github/WORKFLOWS/test.yml',
				'../src/app.ts',
				'/src/app.ts',
				'src//app.ts',
				'.git/config',
				'src/other.ts',
			]
		) {
			await expect(github.createCommit({ ...COMMIT_INPUT, files: [{ path, content: 'x' }] })).rejects.toThrow('configuration is invalid')
		}
		await expect(github.createCommit({ ...COMMIT_INPUT, files: [...COMMIT_INPUT.files, ...COMMIT_INPUT.files] })).rejects.toThrow(
			'configuration is invalid',
		)
		await expect(github.createCommit({ ...COMMIT_INPUT, files: [{ path: 'src/app.ts', content: 'x'.repeat(65537) }] })).rejects.toThrow(
			'configuration is invalid',
		)
		await expect(github.createCommit({ ...COMMIT_INPUT, files: [{ path: 'src/app.ts', content: '\ud800' }] })).rejects.toThrow(
			'configuration is invalid',
		)
		expect(calls).toHaveLength(4)
	})

	test('treats a mismatched successful commit response as unknown outcome', async () => {
		const { github } = await builder([
			Response.json(commit(BASE)),
			Response.json({ sha: TREE, truncated: false, tree: [] }),
			...directoryReplies([{ path: 'src/app.ts', mode: '100644', type: 'blob', sha: 'ce013625030ba8dba906f756967f9e9ca394464a', size: 6 }], [
				'src/app.ts',
			]),
			Response.json(commit(HEAD, MERGE)),
		])
		const error = await failure(github.createCommit(COMMIT_INPUT))
		expect(error instanceof GitHubRepositoryError && error.code).toBe('outcome_unknown')
	})

	test('validates refs and returned read evidence, with no arbitrary URL surface', async () => {
		const { github, calls } = await builder([])
		for (
			const branch of ['../main', 'main..x', 'main.lock', 'main/', '/main', 'refs//main', 'bad?query', 'https://evil.test', 'main@{0}', '-main', 'a\\b']
		) {
			await expect(github.readRef(branch)).rejects.toThrow('configuration is invalid')
		}
		await expect(github.readCommit('main')).rejects.toThrow('configuration is invalid')
		expect(calls).toHaveLength(4)
		const bad = await builder([Response.json(ref('other'))])
		await expect(bad.github.readRef('main')).rejects.toThrow('response is invalid')
		const invalidCommit = await builder([Response.json(commit('invalid'))])
		await expect(invalidCommit.github.readCommit(HEAD)).rejects.toThrow('response is invalid')
		const nullRef = await builder([Response.json(null)])
		await expect(nullRef.github.readRef('main')).rejects.toThrow('response is invalid')
	})

	test('creates a workspace at the exact approved base and replays without another mutation', async () => {
		let guards = 0
		const { github, calls } = await builder([
			new Response(null, { status: 404 }),
			Response.json(ref('main', BASE)),
			Response.json(ref('builder/task', BASE)),
			Response.json(ref('builder/task', BASE)),
		])
		const input = {
			branch: 'builder/task',
			baseBranch: 'main',
			expectedBaseSha: BASE,
			commitSha: BASE,
			mutationBoundary: {
				prepare: async () => ({
					beforeDispatch: () => {
						guards++
						return undefined
					},
				}),
			},
		}
		expect(await github.createBranch(input)).toEqual({ branch: 'builder/task', sha: BASE })
		expect(await github.createBranch(input)).toEqual({ branch: 'builder/task', sha: BASE })
		expect(calls.slice(4).map(call => ({ path: new URL(call.url).pathname, method: call.init?.method }))).toEqual([
			{ path: '/repos/owner/app/git/ref/heads/builder%2Ftask', method: 'GET' },
			{ path: '/repos/owner/app/git/ref/heads/main', method: 'GET' },
			{ path: '/repos/owner/app/git/refs', method: 'POST' },
			{ path: '/repos/owner/app/git/ref/heads/builder%2Ftask', method: 'GET' },
		])
		expect(calls[6]?.init?.body).toBe(JSON.stringify({ ref: 'refs/heads/builder/task', sha: BASE }))
		expect(guards).toBe(1)
	})

	test('exact-base creation refuses moved base and conflicting existing workspace without mutation', async () => {
		for (
			const replies of [
				[new Response(null, { status: 404 }), Response.json(ref('main', HEAD))],
				[Response.json(ref('builder/task', HEAD))],
			]
		) {
			const count = replies.length
			const { github, calls } = await builder(replies)
			await expect(github.createBranch({ branch: 'builder/task', baseBranch: 'main', expectedBaseSha: BASE, commitSha: BASE })).rejects.toMatchObject({
				code: 'stale',
			})
			expect(calls.slice(4)).toHaveLength(count)
			expect(calls.slice(4).every(call => call.init?.method === 'GET')).toBe(true)
		}
	})

	test('exact-base creation still validates both SHAs and refuses the base branch as workspace', async () => {
		const { github, calls } = await builder([])
		for (
			const input of [
				{ branch: 'main', baseBranch: 'main', expectedBaseSha: BASE, commitSha: BASE },
				{ branch: 'builder/task', baseBranch: 'main', expectedBaseSha: 'main', commitSha: 'main' },
				{ branch: 'builder/task', baseBranch: 'main', expectedBaseSha: BASE, commitSha: 'main' },
				{ branch: 'builder/task', baseBranch: 'main', expectedBaseSha: 'main', commitSha: BASE },
			]
		) await expect(github.createBranch(input)).rejects.toThrow('configuration is invalid')
		expect(calls).toHaveLength(4)
	})

	test('a differing branch commit must still be a direct child of the expected base', async () => {
		const { github, calls } = await builder([Response.json(commit(HEAD, MERGE))])
		await expect(github.createBranch({ branch: 'builder/task', baseBranch: 'main', expectedBaseSha: BASE, commitSha: HEAD })).rejects.toMatchObject({
			code: 'stale',
		})
		expect(calls.slice(4).map(call => ({ path: new URL(call.url).pathname, method: call.init?.method }))).toEqual([
			{ path: `/repos/owner/app/git/commits/${HEAD}`, method: 'GET' },
		])
	})

	test('creates only against the expected base; refuses stale head without updating', async () => {
		const stale = await builder([Response.json(commit()), ...diffReads(), Response.json(ref('builder/task', MERGE))])
		const error = await failure(stale.github.updateBranch({ branch: 'builder/task', expectedHeadSha: BASE, commitSha: HEAD }))
		expect(error instanceof GitHubRepositoryError && error.code).toBe('stale')
		expect(stale.calls.slice(4).every((call) => call.init?.method === 'GET')).toBe(true)
		const create = await builder([
			Response.json(commit()),
			...diffReads(),
			new Response(null, { status: 404 }),
			Response.json(ref('main', BASE)),
			Response.json(ref('builder/task')),
		])
		expect(await create.github.createBranch({ branch: 'builder/task', baseBranch: 'main', expectedBaseSha: BASE, commitSha: HEAD })).toEqual({
			branch: 'builder/task',
			sha: HEAD,
		})
		expect(create.calls.at(-1)?.init?.body).toBe(JSON.stringify({ ref: 'refs/heads/builder/task', sha: HEAD }))
	})

	test('updates non-force with a direct expected parent and reconciles an already-published commit', async () => {
		const { github, calls } = await builder([
			Response.json(commit()),
			...diffReads(),
			Response.json(ref('builder/task', BASE)),
			Response.json(ref('builder/task')),
			Response.json(commit()),
			...diffReads(),
			Response.json(ref('builder/task')),
		])
		const input = { branch: 'builder/task', expectedHeadSha: BASE, commitSha: HEAD }
		expect((await github.updateBranch(input)).sha).toBe(HEAD)
		expect(calls.find(call => call.init?.method === 'PATCH')?.init?.body).toBe(JSON.stringify({ sha: HEAD, force: false }))
		expect((await github.updateBranch(input)).sha).toBe(HEAD)
		expect(calls.filter((call) => call.init?.method === 'PATCH')).toHaveLength(1)
	})

	test('a GitHub non-fast-forward rejection is a clean failure', async () => {
		const { github } = await builder([
			Response.json(commit()),
			...diffReads(),
			Response.json(ref('builder/task', BASE)),
			new Response(TOKEN, { status: 422 }),
		])
		const error = await failure(github.updateBranch({ branch: 'builder/task', expectedHeadSha: BASE, commitSha: HEAD }))
		expect(error instanceof GitHubRepositoryError && error.outcome).toBe('failed')
		expect(error.message).not.toContain(TOKEN)
	})

	test('publication rejects existing commits with workflow changes or symlinks outside immutable-file intent', async () => {
		for (const path of ['.github/workflows/test.yml', 'src/not-allowed.ts']) {
			const { github, calls } = await builder([
				Response.json(commit()),
				Response.json({
					base_commit: { sha: BASE },
					status: 'ahead',
					total_commits: 1,
					commits: [{ sha: HEAD }],
					files: [{ filename: path, status: 'modified', sha: MERGE }],
				}),
			])
			await expect(github.updateBranch({ branch: 'builder/task', expectedHeadSha: BASE, commitSha: HEAD })).rejects.toThrow('rejected')
			expect(calls.some((call) => call.init?.method === 'PATCH')).toBe(false)
		}
		const diffs = diffReads()
		const compare = diffs[0]
		if (compare === undefined) throw new Error('missing compare fixture')
		const { github } = await builder([
			Response.json(commit()),
			compare,
			...directoryReplies([{ path: 'src/app.ts', mode: '120000', type: 'blob', sha: MERGE, size: 6 }], ['src/app.ts']),
		])
		await expect(github.updateBranch({ branch: 'builder/task', expectedHeadSha: BASE, commitSha: HEAD })).rejects.toThrow('rejected')
	})
})

describe('PR creation and reconciliation', () => {
	test('PR mergeability read schema accepts only typed booleans and maps absent or future states to unknown', async () => {
		const states: readonly (GitHubPullRequest['mergeableState'] | 'future-state')[] = [
			'clean',
			'dirty',
			'blocked',
			'behind',
			'unstable',
			'has_hooks',
			'draft',
			'unknown',
			'future-state',
		]
		for (const mergeableState of states) {
			const { github } = await builder([Response.json(pr({ mergeable: true, mergeable_state: mergeableState }))])
			const result = await github.readPullRequest(3)
			expect(result.mergeable).toBe(true)
			expect(result.mergeableState).toBe(mergeableState === 'future-state' ? 'unknown' : mergeableState)
		}
		const missing = await builder([Response.json(pr())])
		expect((await missing.github.readPullRequest(3)).mergeable).toBeNull()
		const nullValue = await builder([Response.json(pr({ mergeable: null }))])
		expect((await nullValue.github.readPullRequest(3)).mergeableState).toBe('unknown')
		for (const fields of [{ mergeable: 'true' }, { mergeable_state: 3 }, { mergeable_state: null }]) {
			const { github } = await builder([Response.json(pr(fields))])
			await expect(github.readPullRequest(3)).rejects.toThrow('response is invalid')
		}
	})
	const input = { headBranch: 'builder/task', baseBranch: 'main', expectedHeadSha: HEAD, expectedBaseSha: BASE, title: 'Implement', body: 'Change' }

	test('reconciles before creating and returns a verified PR on retry without another mutation', async () => {
		const { github, calls } = await builder([
			Response.json([]),
			Response.json(ref('builder/task')),
			Response.json(ref('main', BASE)),
			Response.json(pr()),
			Response.json([pr()]),
			Response.json(pr()),
		])
		expect((await github.createPullRequest(input)).number).toBe(3)
		expect((await github.createPullRequest(input)).number).toBe(3)
		expect(calls.filter((call) => call.init?.method === 'POST')).toHaveLength(2)
		expect(calls[7]?.init?.body).toBe(JSON.stringify({ title: 'Implement', body: 'Change', head: 'builder/task', base: 'main' }))
	})

	test('rejects another repository, stale reconciled head and invalid PR URLs', async () => {
		for (
			const body of [pr({ html_url: `https://evil.test/${TOKEN}` }), pr({ head: { ref: 'builder/task', sha: HEAD, repo: { ...REPOSITORY, id: 999 } } })]
		) {
			const { github } = await builder([Response.json(body)])
			await expect(github.readPullRequest(3)).rejects.toThrow('response is invalid')
		}
		const stale = await builder([Response.json([pr()]), Response.json(pr({ head: { ref: 'builder/task', sha: MERGE, repo: REPOSITORY } }))])
		const error = await failure(stale.github.reconcilePullRequest(input))
		expect(error instanceof GitHubRepositoryError && error.code).toBe('stale')
	})

	test('unknown create outcome is reconciled through a read before a caller retries', async () => {
		const { github, calls } = await builder([
			Response.json([]),
			Response.json(ref('builder/task')),
			Response.json(ref('main', BASE)),
			() => Promise.reject(new Error(TOKEN)),
			Response.json([pr()]),
			Response.json(pr()),
		])
		const error = await failure(github.createPullRequest(input))
		expect(error instanceof GitHubRepositoryError && error.outcome).toBe('unknown')
		expect((await github.reconcilePullRequest(input))?.number).toBe(3)
		expect(calls.filter((call) => call.init?.method === 'POST')).toHaveLength(2)
	})
})

describe('merge evidence and outcome reconciliation', () => {
	test('requires exact successful check names, app identities and status contexts', async () => {
		for (
			const [checkBody, statusBody] of [
				[{ total_count: 0, check_runs: [] }, statuses()],
				[checks({ status: 'in_progress', conclusion: null }), statuses()],
				[checks({ conclusion: 'failure' }), statuses()],
				[checks({ conclusion: 'neutral' }), statuses()],
				[checks({ app: { id: 42 } }), statuses()],
				[checks({ name: 'test-extra' }), statuses()],
				[checks(), statuses('pending')],
				[checks(), statuses('failure')],
				[checks(), { sha: HEAD, total_count: 0, statuses: [] }],
			]
		) {
			const { github, calls } = await builder([Response.json(pr()), Response.json(checkBody), Response.json(statusBody)])
			const error = await failure(github.mergePullRequest(MERGE_INPUT))
			expect(error instanceof GitHubRepositoryError && error.code).toBe('checks_not_passed')
			expect(calls.some((call) => call.init?.method === 'PUT')).toBe(false)
		}
	})

	test('rejects duplicate evidence and evidence bound to another SHA', async () => {
		const duplicate = checks()
		const bad = await builder([
			Response.json(pr()),
			Response.json({ total_count: 2, check_runs: [...duplicate.check_runs, ...duplicate.check_runs] }),
			Response.json(statuses()),
		])
		await expect(bad.github.mergePullRequest(MERGE_INPUT)).rejects.toThrow('checks_not_passed')
		const wrong = await builder([Response.json(checks({ head_sha: BASE }))])
		await expect(wrong.github.readCheckEvidence(HEAD)).rejects.toThrow('response is invalid')
	})

	test('merges with expected SHA and verifies the resulting PR', async () => {
		const { github, calls } = await builder([...mergeReads(), Response.json({ merged: true, sha: MERGE }), Response.json(mergedPr())])
		expect((await github.mergePullRequest(MERGE_INPUT)).merged).toBe(true)
		expect(calls.find(call => call.init?.method === 'PUT')?.init?.body).toBe(JSON.stringify({ sha: HEAD, merge_method: 'squash' }))
		expect(calls.find(call => call.init?.method === 'PUT')?.url).toBe('https://api.github.com/repos/owner/app/pulls/3/merge')
	})

	test('stale head/base and GitHub rule refusals never become successful merges', async () => {
		const stale = await builder([Response.json(pr({ head: { ref: 'builder/task', sha: MERGE, repo: REPOSITORY } }))])
		await expect(stale.github.mergePullRequest(MERGE_INPUT)).rejects.toThrow('stale')
		const staleBase = await builder([Response.json(pr({ base: { ref: 'main', sha: MERGE, repo: REPOSITORY } }))])
		await expect(staleBase.github.mergePullRequest(MERGE_INPUT)).rejects.toThrow('stale')
		for (const response of [new Response(TOKEN, { status: 405 }), Response.json({ merged: false, message: TOKEN })]) {
			const { github } = await builder([...mergeReads(), response])
			const error = await failure(github.mergePullRequest(MERGE_INPUT))
			expect(error instanceof GitHubRepositoryError && error.outcome).toBe('failed')
			expect(error.message).not.toContain(TOKEN)
		}
	})

	test('lost, malformed and 5xx merge responses are unknown and read reconciliation resolves them', async () => {
		for (
			const response of [
				() => Promise.reject(new Error(`https://secret.test/${TOKEN}`)),
				Response.json({ merged: true, sha: 'invalid', message: TOKEN }),
				new Response(TOKEN, { status: 502 }),
			]
		) {
			const { github, calls } = await builder([...mergeReads(), response, Response.json(mergedPr())])
			const error = await failure(github.mergePullRequest(MERGE_INPUT))
			expect(error instanceof GitHubRepositoryError && error.code).toBe('outcome_unknown')
			expect(error.message).not.toContain(TOKEN)
			expect((await github.reconcileMerge(3, HEAD)).outcome).toBe('merged')
			expect(calls.filter((call) => call.init?.method === 'PUT')).toHaveLength(1)
		}
	})

	test('read reconciliation distinguishes open, closed, stale and merged', async () => {
		const { github } = await builder([
			Response.json(pr()),
			Response.json(pr({ state: 'closed' })),
			Response.json(pr({ head: { ref: 'builder/task', sha: BASE, repo: REPOSITORY } })),
			Response.json(mergedPr()),
		])
		const outcomes: GitHubMergeReconciliation['outcome'][] = ['open', 'closed', 'stale', 'merged']
		for (const expected of outcomes) expect((await github.reconcileMerge(3, HEAD)).outcome).toBe(expected)
	})

	test('reads complete paginated evidence and rejects duplicate required status contexts', async () => {
		const entries = Array.from(
			{ length: 100 },
			(_, index) => ({ head_sha: HEAD, app: { id: 41 }, name: `check-${index}`, status: 'completed', conclusion: 'success' }),
		)
		const { github, calls } = await builder([
			Response.json({ total_count: 101, check_runs: entries }),
			Response.json({ total_count: 101, check_runs: checks().check_runs }),
			Response.json(statuses()),
		])
		expect((await github.readCheckEvidence(HEAD)).checks).toHaveLength(101)
		expect(calls[5]?.url).toContain('page=2')
		const duplicate = await builder([
			Response.json(pr()),
			Response.json(checks()),
			Response.json({ sha: HEAD, total_count: 2, statuses: [...statuses().statuses, ...statuses().statuses] }),
		])
		await expect(duplicate.github.mergePullRequest(MERGE_INPUT)).rejects.toThrow('checks_not_passed')
	})
})

describe('bounded and cancelled transport', () => {
	test('cancels oversized response streams and bounds evidence pagination', async () => {
		let cancelled = false
		const stream = new ReadableStream<Uint8Array>({
			cancel() {
				cancelled = true
			},
		})
		const { github } = await builder([new Response(stream, { headers: { 'content-length': '65537' } })])
		await expect(github.readRef('main')).rejects.toThrow('invalid_response')
		expect(cancelled).toBe(true)
		const partial = await builder([Response.json({ total_count: 101, check_runs: [] })])
		await expect(partial.github.readCheckEvidence(HEAD)).rejects.toThrow('response is invalid')
	})

	test('caller abort before dispatch makes no repository request', async () => {
		const { github, calls } = await builder([])
		const controller = new AbortController()
		controller.abort(TOKEN)
		const error = await failure(github.readRef('main', controller.signal))
		expect(error.name).toBe('AbortError')
		expect(error.message).not.toContain(TOKEN)
		expect(calls).toHaveLength(4)
	})

	test('body timeouts cancel the stream; post-dispatch mutation cancellation is unknown', async () => {
		let cancelled = false
		const stream = new ReadableStream<Uint8Array>({
			cancel() {
				cancelled = true
			},
		})
		const read = await builder([new Response(stream)], 100)
		expect((await failure(read.github.readRef('main'))).name).toBe('TimeoutError')
		expect(cancelled).toBe(true)
		const controller = new AbortController()
		const write = await builder([...mergeReads(), (init) =>
			new Promise((_resolve, reject) => {
				init?.signal?.addEventListener('abort', () => reject(new Error(TOKEN)), { once: true })
				controller.abort(TOKEN)
			})])
		const error = await failure(write.github.mergePullRequest({ ...MERGE_INPUT, signal: controller.signal }))
		expect(error instanceof GitHubRepositoryError && error.outcome).toBe('unknown')
		expect(error.message).not.toContain(TOKEN)
	})
})
