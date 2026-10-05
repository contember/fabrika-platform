import type { GitHubAppFetch } from '@fabrika/github-app'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { githubTreeResponse } from './github-tree'

export function revisionSourceGitHub(
	input: { owner: string; repository: string; installationId: number; revisionId: string; existingBranch?: boolean },
) {
	const base = 'a'.repeat(40), head = 'b'.repeat(40), treeSha = 'c'.repeat(40)
	const branch = `fabrika/${input.revisionId}`
	const permissions = { contents: 'write', pull_requests: 'write', checks: 'read', statuses: 'read' }
	const repository = { id: 100, name: input.repository, full_name: `${input.owner}/${input.repository}`, owner: { login: input.owner } }
	const app = {
		id: 123,
		slug: 'source',
		html_url: 'https://github.com/apps/source',
		owner: { login: input.owner, type: 'Organization' },
		permissions,
		events: ['push'],
	}
	const installation = {
		id: input.installationId,
		app_id: 123,
		account: app.owner,
		target_type: 'Organization',
		repository_selection: 'selected',
		permissions,
	}
	let currentHead: string | null = input.existingBranch ? head : null
	let currentBase = base
	let prCreated = false
	let losePullRequestResponse = false
	let readBarrier: { entered: () => void; released: Promise<void> } | null = null
	let merged = false
	const mergeSha = 'd'.repeat(40)
	let commitBody: Record<string, unknown> = { message: 'Initial commit' }
	let tree: Array<{ path: string; sha: string; mode: string; type: string; size: number }> = []
	const blobs = new Map<string, string>()
	const mergedFiles = new Map<string, string | null>()
	const ref = (name: string, sha: string) => ({ ref: `refs/heads/${name}`, object: { type: 'commit', sha } })
	const commit = (sha: string) => ({ ...commitBody, sha, tree: { sha: treeSha }, parents: [{ sha: base }] })
	const pullRequest = () => ({
		number: 1,
		html_url: `https://github.com/${input.owner}/${input.repository}/pull/1`,
		state: merged ? 'closed' : 'open',
		draft: false,
		merged,
		merged_at: merged ? new Date().toISOString() : null,
		merge_commit_sha: merged ? mergeSha : null,
		mergeable: true,
		mergeable_state: 'clean',
		head: { ref: branch, sha: head, repo: repository },
		base: { ref: 'main', sha: base, repo: repository },
	})
	const calls: Array<{ method: string; path: string }> = []
	const transport: GitHubAppFetch = async (request, init) => {
		const url = new URL(String(request))
		if (url.origin !== 'https://api.github.com') throw new Error('Unexpected cloud API origin')
		const method = init?.method ?? 'GET'
		const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : null
		const path = url.pathname
		calls.push({ method, path })
		if (method === 'GET' && path.startsWith('/repos/') && readBarrier !== null) {
			const barrier = readBarrier
			readBarrier = null
			barrier.entered()
			await barrier.released
		}
		if (path === '/app' || path === '/apps/source') return Response.json(app)
		if (path.endsWith('/installation')) return Response.json(installation)
		if (path === `/app/installations/${input.installationId}/access_tokens`) {
			const tokenPermissions = z.object({ permissions: z.record(z.string()) }).parse(body).permissions
			return Response.json({
				token: 'private-github-repository-token',
				expires_at: new Date(Date.now() + 3600_000).toISOString(),
				permissions: tokenPermissions,
				repositories: [repository],
			})
		}
		if (new Headers(init?.headers).get('authorization') !== 'Bearer private-github-repository-token') throw new Error('Missing repository-scoped token')
		const route = path.replace(`/repos/${input.owner}/${input.repository}`, '')
		if (method === 'GET') {
			if (route.startsWith('/contents/')) {
				if (!merged || url.searchParams.get('ref') !== mergeSha) throw new Error('Merged files require the exact observed squash commit')
				const filePath = route.slice('/contents/'.length).split('/').map(decodeURIComponent).join('/')
				const entry = tree.find(entry => entry.path === filePath)
				const content = mergedFiles.has(filePath) ? mergedFiles.get(filePath) : entry === undefined ? undefined : blobs.get(entry.sha)
				return content === null || content === undefined ? new Response(null, { status: 404 }) : new Response(content)
			}
			if (route === '/git/ref/heads/main') return Response.json(ref('main', currentBase))
			if (route === `/git/ref/heads/${encodeURIComponent(branch)}`) {
				return currentHead === null
					? new Response(null, { status: 404 })
					: Response.json(ref(branch, currentHead))
			}
			if (route.startsWith('/git/commits/')) return Response.json(commit(route.slice('/git/commits/'.length)))
			if (route.startsWith('/git/trees/')) return githubTreeResponse(treeSha, tree, route.slice('/git/trees/'.length), url.searchParams.has('recursive'))
			if (route === '/pulls') return Response.json(prCreated ? [pullRequest()] : [])
			if (route === '/pulls/1') return Response.json(pullRequest())
			if (route.endsWith('/check-runs')) return Response.json({ total_count: 0, check_runs: [] })
			if (route.endsWith('/status')) return Response.json({ sha: head, total_count: 0, statuses: [] })
			if (route.startsWith('/compare/')) {
				return Response.json({
					base_commit: { sha: base },
					status: 'ahead',
					total_commits: 1,
					commits: [{ sha: head, commit: { tree: { sha: treeSha } } }],
					files: tree.map(entry => ({ filename: entry.path, sha: entry.sha, status: 'modified' })),
				})
			}
			if (route.startsWith('/git/blobs/')) {
				const sha = route.slice('/git/blobs/'.length), content = blobs.get(sha)
				if (content === undefined) throw new Error('Missing mock cloud blob')
				return Response.json({ sha, size: Buffer.byteLength(content), encoding: 'base64', content: Buffer.from(content).toString('base64') })
			}
		} else {
			if (route === '/git/trees') {
				const data = z.object({ tree: z.array(z.object({ path: z.string(), content: z.string(), mode: z.string(), type: z.string() })) }).parse(body)
				tree = data.tree.map(file => {
					const sha = createHash('sha1').update(`blob ${Buffer.byteLength(file.content)}\0${file.content}`).digest('hex')
					blobs.set(sha, file.content)
					return { path: file.path, sha, mode: file.mode, type: file.type, size: Buffer.byteLength(file.content) }
				})
				return Response.json({ sha: treeSha, truncated: false })
			}
			if (route === '/git/commits') {
				commitBody = z.record(z.unknown()).parse(body)
				return Response.json(commit(head))
			}
			if (route === '/git/refs') {
				if (z.object({ ref: z.string() }).parse(body).ref !== `refs/heads/${branch}`) throw new Error('Wrong revision ref')
				currentHead = head
				return Response.json(ref(branch, head))
			}
			if (route === '/pulls') {
				const data = z.object({ head: z.string(), base: z.string() }).parse(body)
				if (data.head !== branch || data.base !== 'main') throw new Error('Wrong mocked PR coordinates')
				prCreated = true
				if (losePullRequestResponse) {
					losePullRequestResponse = false
					throw new Error('Cloud PR response lost after effect')
				}
				return Response.json(pullRequest())
			}
			if (route === '/pulls/1/merge') {
				const data = z.object({ sha: z.string(), merge_method: z.literal('squash') }).parse(body)
				if (data.sha !== head) throw new Error('Wrong mocked merge head')
				merged = true
				currentBase = mergeSha
				return Response.json({ merged: true, sha: mergeSha })
			}
		}
		throw new Error(`Unexpected mocked cloud API ${method} ${path}`)
	}
	return {
		transport,
		calls,
		head,
		branch,
		mergeSha,
		setMergedFile: (path: string, content: string | null) => {
			mergedFiles.set(path, content)
		},
		loseNextPullRequestResponse: () => {
			losePullRequestResponse = true
		},
		pauseNextRepositoryRead: () => {
			const entered = Promise.withResolvers<void>()
			const released = Promise.withResolvers<void>()
			readBarrier = { entered: entered.resolve, released: released.promise }
			return { entered: entered.promise, release: released.resolve }
		},
	}
}
