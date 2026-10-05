import { expect } from 'bun:test'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { GitHubAppFetch } from '../../../github-app/src/index'
import { gitTar } from '../../../source-zerops/src/__tests__/archive-fixture'

export const baseSha = 'a'.repeat(40)
const repository = { id: 100, name: 'app', full_name: 'example/app', owner: { login: 'example' } }
const permissions = { contents: 'write', pull_requests: 'write', checks: 'read', statuses: 'read' }
const sha = (value: string) => createHash('sha1').update(value).digest('hex')
const blobSha = (value: string) => sha(`blob ${Buffer.byteLength(value)}\0${value}`)
interface Commit {
	sha: string
	tree: { sha: string }
	parents: { sha: string }[]
	message: string
	author: unknown
	committer: unknown
}

/** GitHub's wire boundary only: production clients own token minting and repository operations. */
export function gitFirstGitHub(recipe: string) {
	const requests: { method: string; path: string; body: unknown }[] = []
	const refs = new Map([['main', baseSha]])
	const trees = new Map<string, Map<string, string>>()
	const commits = new Map<string, Commit>()
	const blobs = new Map<string, string>()
	let pullRequest: { head: string; base: string } | undefined
	let loseUpdate = false
	function store(files: Map<string, string>) {
		const id = sha(JSON.stringify([...files].sort()))
		trees.set(id, files)
		for (const content of files.values()) blobs.set(blobSha(content), content)
		return id
	}
	commits.set(baseSha, {
		sha: baseSha,
		tree: { sha: store(new Map([['src/app.ts', 'export const app = 1\n'], ['zerops.yaml', recipe]])) },
		parents: [],
		message: 'Base',
		author: null,
		committer: null,
	})
	function commit(id: string) {
		const value = commits.get(id)
		if (!value) throw new Error('Unknown Git commit')
		return value
	}
	function files(id: string) {
		const value = trees.get(commit(id).tree.sha)
		if (!value) throw new Error('Unknown Git tree')
		return value
	}
	function tree(id: string, recursive = true) {
		const value = trees.get(id)
		if (!value) throw new Error('Unknown Git tree')
		const directories = new Set<string>()
		for (const path of value.keys()) {
			const parts = path.split('/')
			for (let i = 1; i < parts.length; i++) directories.add(parts.slice(0, i).join('/'))
		}
		return {
			sha: id,
			truncated: false,
			tree: [
				...[...directories].sort().filter(path => recursive || !path.includes('/')).map(path => ({
					path,
					type: 'tree',
					mode: '040000',
					sha: store(new Map([...value].filter(([file]) => file.startsWith(`${path}/`)).map(([file, content]) => [file.slice(path.length + 1), content]))),
				})),
				...[...value].sort().filter(([path]) => recursive || !path.includes('/')).map(([path, content]) => ({
					path,
					type: 'blob',
					mode: '100644',
					sha: blobSha(content),
					size: Buffer.byteLength(content),
				})),
			],
		}
	}
	const ref = (branch: string, id: string) => ({ ref: `refs/heads/${branch}`, object: { type: 'commit', sha: id } })
	function pr() {
		if (!pullRequest) throw new Error('PR not created')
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
	const transport: GitHubAppFetch = async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input)), path = decodeURIComponent(url.pathname), method = init?.method ?? 'GET'
		expect(['https://api.github.com', 'https://codeload.github.com']).toContain(url.origin)
		const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : null
		requests.push({ method, path, body })
		if (path === '/app' || path === '/apps/workspace') {
			return Response.json({
				id: 123,
				slug: 'workspace',
				html_url: 'https://github.com/apps/workspace',
				permissions,
				events: ['push'],
				owner: { login: 'example', type: 'Organization' },
			})
		}
		if (path === '/repos/example/app/installation') {
			return Response.json({
				id: 42,
				app_id: 123,
				account: { login: 'example', type: 'Organization' },
				target_type: 'Organization',
				repository_selection: 'selected',
				permissions,
			})
		}
		if (path === '/app/installations/42/access_tokens') {
			const request = z.object({
				permissions: z.object({ contents: z.string() }).catchall(z.string()),
				repository_ids: z.array(z.number()).optional(),
				repositories: z.array(z.string()).optional(),
			}).parse(body)
			if (request.repository_ids !== undefined) expect(request.repository_ids).toEqual([repository.id])
			else expect(request.repositories).toEqual([repository.name])
			const requested = request.permissions
			return Response.json({
				token: requested.contents === 'read' ? 'ghs_read' : 'ghs_write',
				expires_at: new Date(Date.now() + 3600000).toISOString(),
				permissions: requested,
				repositories: [repository],
			})
		}
		const route = path.replace('/repos/example/app', '')
		if (method === 'GET') {
			if (url.hostname === 'codeload.github.com') {
				const id = path.split('/').at(-1) ?? ''
				return new Response(await gitTar([...files(id)].map(([path, content]) => ({ path, content })), id))
			}
			if (route.startsWith('/tarball/')) {
				return Response.redirect(`https://codeload.github.com/example/app/legacy.tar.gz/${route.slice('/tarball/'.length)}`)
			}
			if (route.startsWith('/contents/')) return new Response(files(url.searchParams.get('ref') ?? '').get(route.slice('/contents/'.length)))
			if (route.startsWith('/commits/')) {
				const id = route.slice('/commits/'.length)
				return Response.json(commit(refs.get(id.replace('refs/heads/', '')) ?? id))
			}
			if (route.startsWith('/git/ref/heads/')) {
				const branch = route.slice('/git/ref/heads/'.length), id = refs.get(branch)
				return id ? Response.json(ref(branch, id)) : new Response(null, { status: 404 })
			}
			if (route.startsWith('/git/commits/')) return Response.json(commit(route.slice('/git/commits/'.length)))
			if (route.startsWith('/git/trees/')) return Response.json(tree(route.slice('/git/trees/'.length), url.searchParams.get('recursive') === '1'))
			if (route.startsWith('/git/blobs/')) {
				const id = route.slice('/git/blobs/'.length), content = blobs.get(id)
				if (content === undefined) throw new Error('Missing blob')
				return Response.json({ sha: id, size: Buffer.byteLength(content), encoding: 'base64', content: Buffer.from(content).toString('base64') })
			}
			if (route.startsWith('/compare/')) {
				const [parent = '', child = ''] = route.slice('/compare/'.length).split('...'), before = files(parent), after = files(child)
				const history: Commit[] = []
				let cursor = commit(child)
				while (cursor.sha !== parent) {
					history.unshift(cursor)
					const previous = cursor.parents[0]
					if (!previous) throw new Error('Fixture comparison requires an ancestor')
					cursor = commit(previous.sha)
				}
				return Response.json({
					base_commit: { sha: parent },
					status: history.length === 0 ? 'identical' : 'ahead',
					total_commits: history.length,
					commits: history.map(commit => ({ sha: commit.sha, commit: { tree: commit.tree } })),
					files: [...new Set([...before.keys(), ...after.keys()])].filter(path => before.get(path) !== after.get(path)).map(path => ({
						filename: path,
						status: !after.has(path) ? 'removed' : before.has(path) ? 'modified' : 'added',
						sha: blobSha(after.get(path) ?? before.get(path) ?? ''),
					})),
				})
			}
			if (route === '/pulls') return Response.json(pullRequest ? [pr()] : [])
			if (route === '/pulls/1') return Response.json(pr())
		}
		expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ghs_write')
		if (method === 'POST' && route === '/git/refs') {
			const value = z.object({ ref: z.string(), sha: z.string() }).parse(body), branch = value.ref.slice('refs/heads/'.length)
			expect(refs.has(branch)).toBe(false)
			commit(value.sha)
			refs.set(branch, value.sha)
			return Response.json(ref(branch, value.sha))
		}
		if (method === 'POST' && route === '/git/trees') {
			const value = z.object({
				base_tree: z.string(),
				tree: z.array(z.object({ path: z.string(), content: z.string().optional(), sha: z.string().nullable().optional() })),
			}).parse(body)
			const updated = new Map(trees.get(value.base_tree))
			for (const change of value.tree) {
				if (change.sha === null) updated.delete(change.path)
				else updated.set(change.path, z.string().parse(change.content))
			}
			return Response.json(tree(store(updated)))
		}
		if (method === 'POST' && route === '/git/commits') {
			const value = z.object({ tree: z.string(), parents: z.array(z.string()), message: z.string(), author: z.unknown(), committer: z.unknown() }).parse(
					body,
				),
				id = sha(JSON.stringify(body))
			commits.set(id, { ...value, sha: id, tree: { sha: value.tree }, parents: value.parents.map(sha => ({ sha: commit(sha).sha })) })
			return Response.json(commit(id))
		}
		if (method === 'PATCH' && route.startsWith('/git/refs/heads/')) {
			const value = z.object({ sha: z.string(), force: z.literal(false) }).parse(body), branch = route.slice('/git/refs/heads/'.length)
			expect(commit(value.sha).parents).toEqual([{ sha: z.string().parse(refs.get(branch)) }])
			refs.set(branch, value.sha)
			if (loseUpdate) {
				loseUpdate = false
				throw new Error('Lost external GitHub ref response')
			}
			return Response.json(ref(branch, value.sha))
		}
		if (method === 'POST' && route === '/pulls') {
			expect(pullRequest).toBeUndefined()
			pullRequest = z.object({ head: z.string(), base: z.string() }).parse(body)
			return Response.json(pr())
		}
		throw new Error(`Unexpected GitHub transport ${method} ${path}`)
	}
	return {
		transport,
		refs,
		files,
		requests,
		loseUpdate: () => {
			loseUpdate = true
		},
		mutations: () => requests.filter(r => r.method !== 'GET' && r.path.startsWith('/repos/')),
	}
}
