import { createHash, generateKeyPairSync } from 'node:crypto'
import { z } from 'zod'
import type { GitHubAppFetch } from '../../github-app/src/index'
import { gitTar } from '../../source-zerops/src/__tests__/archive-fixture'
import type { SourceDownloadFetch } from '../../source-zerops/src/repository'

interface TreeFile {
	path: string
	sha: string
	mode: string
	type: string
	size: number
}

export class ConnectedGitHub {
	readonly privateKeyPem = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } }).privateKey
	readonly base = 'a'.repeat(40)
	readonly head = 'b'.repeat(40)
	readonly merged = 'c'.repeat(40)
	readonly treeSha = 'd'.repeat(40)
	readonly calls: { path: string; method: string; body: unknown }[] = []
	readonly blobs = new Map<string, string>()
	private readonly branches = new Map<string, string>()
	branchHead: string | null = null
	prCreated = false
	isMerged = false
	loseNextRefResponse = false
	loseNextPrResponse = false
	checksSucceed = true
	private advancedMain: string | null = null
	private commitBody: Record<string, unknown> = { message: 'Initial application source' }
	private tree: TreeFile[] = []
	private readonly directoryTrees = new Map<string, TreeFile[]>()
	constructor(readonly owner: string, readonly repositoryName: string, public proposalRef = 'proposal') {}
	advanceMain(commitSha: string) {
		if (!/^[a-f0-9]{40}$/.test(commitSha) || !this.isMerged) throw new Error('Invalid external main advancement')
		this.advancedMain = commitSha
	}
	private repository() {
		return { id: 100, name: this.repositoryName, full_name: `${this.owner}/${this.repositoryName}`, owner: { login: this.owner } }
	}
	private ref(branch: string, sha: string) {
		return { ref: `refs/heads/${branch}`, object: { type: 'commit', sha } }
	}
	private commit(sha: string) {
		return { ...this.commitBody, sha, tree: { sha: this.treeSha }, parents: [{ sha: this.base }] }
	}
	private readTree(sha: string, recursive: boolean) {
		const files = sha === this.treeSha ? this.tree : this.directoryTrees.get(sha)
		if (!files) return new Response(null, { status: 404 })
		const directories = new Set<string>()
		for (const file of files) {
			const parts = file.path.split('/')
			for (let depth = 1; depth < parts.length; depth++) directories.add(parts.slice(0, depth).join('/'))
		}
		const entries = [...directories].sort().filter(path => recursive || !path.includes('/')).map(path => {
			const children = files.filter(file => file.path.startsWith(`${path}/`)).map(file => ({ ...file, path: file.path.slice(path.length + 1) }))
			const directorySha = createHash('sha1').update(JSON.stringify(children)).digest('hex')
			this.directoryTrees.set(directorySha, children)
			return { path, sha: directorySha, mode: '040000', type: 'tree' }
		})
		return Response.json({ sha, tree: [...entries, ...files.filter(file => recursive || !file.path.includes('/'))], truncated: false })
	}
	private pr() {
		return {
			number: 1,
			html_url: `https://github.com/${this.owner}/${this.repositoryName}/pull/1`,
			state: this.isMerged ? 'closed' : 'open',
			draft: false,
			merged: this.isMerged,
			merged_at: this.isMerged ? new Date().toISOString() : null,
			merge_commit_sha: this.isMerged ? this.merged : null,
			mergeable: true,
			mergeable_state: 'clean',
			head: { ref: this.proposalRef, sha: this.head, repo: this.repository() },
			base: { ref: 'main', sha: this.base, repo: this.repository() },
		}
	}
	readonly transport: GitHubAppFetch = async (input, init) => {
		const url = new URL(String(input))
		if (url.origin !== 'https://api.github.com') throw new Error('Unexpected external GitHub origin')
		const method = init?.method ?? 'GET'
		const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : null
		const path = url.pathname
		this.calls.push({ path, method, body })
		const permissions = { contents: 'write', pull_requests: 'write', checks: 'read', statuses: 'read' }
		if (path === '/app' || path === '/apps/connected-source') {
			return Response.json({
				id: 123,
				slug: 'connected-source',
				html_url: 'https://github.com/apps/connected-source',
				owner: { login: this.owner, type: 'Organization' },
				permissions,
				events: ['push'],
			})
		}
		if (path.endsWith('/installation')) {
			return Response.json({
				id: 42,
				app_id: 123,
				account: { login: this.owner, type: 'Organization' },
				target_type: 'Organization',
				repository_selection: 'selected',
				permissions,
			})
		}
		if (path === '/app/installations/42/access_tokens') {
			const readOnly = z.object({ permissions: z.object({ contents: z.literal('read') }).strict() }).safeParse(body).success
			return Response.json({
				token: readOnly ? 'connected-private-github-read-token' : 'connected-private-github-token',
				expires_at: new Date(Date.now() + 3600000).toISOString(),
				permissions: readOnly ? { contents: 'read' } : permissions,
				repositories: [this.repository()],
			})
		}
		const authorization = new Headers(init?.headers).get('authorization')
		if (
			authorization !== 'Bearer connected-private-github-token'
			&& (method !== 'GET' || authorization !== 'Bearer connected-private-github-read-token')
		) {
			throw new Error('GitHub installation token missing')
		}
		const route = decodeURIComponent(path.replace(`/repos/${this.owner}/${this.repositoryName}`, ''))
		if (method === 'GET') {
			if (/^\/commits\/[^/]+$/.test(route)) {
				const ref = route.slice('/commits/'.length)
				const sha = ref === 'main' ? this.advancedMain ?? (this.isMerged ? this.merged : this.base) : ref
				if (![this.base, this.head, this.merged, this.advancedMain].includes(sha)) return new Response(null, { status: 404 })
				return Response.json({ sha })
			}
			if (route.startsWith('/contents/')) {
				const commit = url.searchParams.get('ref')
				if (commit !== this.head && (commit !== this.merged || !this.isMerged)) return new Response(null, { status: 404 })
				const entry = this.tree.find(entry => entry.path === route.slice('/contents/'.length))
				const content = entry ? this.blobs.get(entry.sha) : undefined
				return content === undefined ? new Response(null, { status: 404 }) : new Response(content)
			}
			if (route === '/git/ref/heads/main') return Response.json(this.ref('main', this.advancedMain ?? (this.isMerged ? this.merged : this.base)))
			if (route.startsWith('/git/ref/heads/')) {
				const branch = route.slice('/git/ref/heads/'.length), sha = this.branches.get(branch)
				return sha ? Response.json(this.ref(branch, sha)) : new Response(null, { status: 404 })
			}
			if (route.startsWith('/git/commits/')) return Response.json(this.commit(route.slice('/git/commits/'.length)))
			if (route.startsWith('/git/trees/')) return this.readTree(route.slice('/git/trees/'.length), url.searchParams.get('recursive') === '1')
			if (route === '/pulls') return Response.json(this.prCreated ? [this.pr()] : [])
			if (route === '/pulls/1') return Response.json(this.pr())
			if (route.endsWith('/check-runs')) {
				return Response.json({
					total_count: 1,
					check_runs: [{
						id: 11,
						name: 'test',
						app: { id: 11 },
						head_sha: this.head,
						status: 'completed',
						conclusion: this.checksSucceed ? 'success' : 'failure',
					}],
				})
			}
			if (route.endsWith('/status')) return Response.json({ sha: this.head, total_count: 0, statuses: [] })
			if (route.startsWith('/compare/')) {
				return Response.json({
					base_commit: { sha: this.base },
					status: 'ahead',
					total_commits: 1,
					commits: [{ sha: this.head, commit: { tree: { sha: this.treeSha } } }],
					files: this.tree.map(entry => ({ filename: entry.path, sha: entry.sha, status: 'modified' })),
				})
			}
			if (route.startsWith('/git/blobs/')) {
				const sha = route.slice('/git/blobs/'.length), content = this.blobs.get(sha)
				if (content === undefined) throw new Error('Unknown GitHub blob')
				return Response.json({ sha, size: Buffer.byteLength(content), encoding: 'base64', content: Buffer.from(content).toString('base64') })
			}
		} else {
			if (route === '/git/trees') {
				const data = z.object({ tree: z.array(z.object({ path: z.string(), content: z.string(), mode: z.string(), type: z.string() })) }).parse(body)
				this.tree = data.tree.map(file => {
					const sha = createHash('sha1').update(`blob ${Buffer.byteLength(file.content)}\0${file.content}`).digest('hex')
					this.blobs.set(sha, file.content)
					return { path: file.path, sha, mode: file.mode, type: file.type, size: Buffer.byteLength(file.content) }
				})
				return Response.json({ sha: this.treeSha, truncated: false })
			}
			if (route === '/git/commits') {
				this.commitBody = z.record(z.string(), z.unknown()).parse(body)
				return Response.json(this.commit(this.head))
			}
			if (route === '/git/refs' || route === `/git/refs/heads/${this.proposalRef}`) {
				const data = z.object({ ref: z.string().startsWith('refs/heads/'), sha: z.string() }).parse(body)
				this.proposalRef = data.ref.slice('refs/heads/'.length)
				this.branches.set(this.proposalRef, data.sha)
				this.branchHead = this.head
				if (this.loseNextRefResponse) {
					this.loseNextRefResponse = false
					throw new Error('GitHub response lost after ref write')
				}
				return Response.json(this.ref(this.proposalRef, this.head))
			}
			if (route === '/pulls') {
				this.prCreated = true
				if (this.loseNextPrResponse) {
					this.loseNextPrResponse = false
					throw new Error('GitHub response lost after PR write')
				}
				return Response.json(this.pr())
			}
			if (route === '/pulls/1/merge') {
				this.isMerged = true
				return Response.json({ merged: true, sha: this.merged })
			}
		}
		throw new Error(`Unexpected GitHub request ${method} ${path}`)
	}
	readonly downloadTransport: SourceDownloadFetch = async (input, init) => {
		const url = new URL(input), headers = new Headers(init.headers)
		if (url.origin === 'https://api.github.com') {
			if (headers.get('authorization') !== 'Bearer connected-private-github-read-token' || init.redirect !== 'manual') {
				throw new Error('GitHub archive credential boundary changed')
			}
			const prefix = `/repos/${this.owner}/${this.repositoryName}/tarball/`
			if (!url.pathname.startsWith(prefix)) throw new Error('Unexpected GitHub archive endpoint')
			const commitSha = url.pathname.slice(prefix.length)
			if (commitSha !== this.merged || !this.isMerged) return new Response(null, { status: 404 })
			return new Response(null, {
				status: 302,
				headers: { location: `https://codeload.github.com/${this.owner}/${this.repositoryName}/legacy.tar.gz/${commitSha}` },
			})
		}
		if (
			url.href !== `https://codeload.github.com/${this.owner}/${this.repositoryName}/legacy.tar.gz/${this.merged}`
			|| headers.has('authorization') || init.redirect !== 'error' || !this.isMerged
		) throw new Error('GitHub archive redirect escaped immutable source')
		const files = this.tree.map(entry => {
			const content = this.blobs.get(entry.sha)
			if (content === undefined) throw new Error('GitHub archive blob missing')
			return { path: entry.path, content }
		})
		return new Response(await gitTar(files, this.merged), { headers: { 'content-type': 'application/gzip' } })
	}
	count(suffix: string, method: string) {
		return this.calls.filter(call => call.path.endsWith(suffix) && call.method === method).length
	}
}
