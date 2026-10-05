import { describe, expect, test } from 'bun:test'
import { Buffer } from 'node:buffer'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { type GitHubAppCapability, GitHubAppClient, type GitHubReadRepositoryRequest, GitHubRepositoryError, type GitHubTreeEntry } from '..'

const NOW = Date.UTC(2026, 9, 5)
const KEY = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } }).privateKey
const COMMIT = 'a'.repeat(40)
const TREE = 'b'.repeat(40)
const TOKEN = 'ghs_private-read-token'
const INPUT: GitHubReadRepositoryRequest = { owner: 'owner', repository: 'app', repositoryId: 91, installationId: 17 }
const REPOSITORY = { id: 91, name: 'app', full_name: 'owner/app', owner: { login: 'owner' } }
const INSTALLATION = {
	id: 17,
	app_id: 7,
	account: { login: 'owner', type: 'Organization' },
	target_type: 'Organization',
	repository_selection: 'selected',
}
const TOKEN_BODY = {
	token: TOKEN,
	expires_at: new Date(NOW + 60 * 60 * 1000).toISOString(),
	permissions: { contents: 'read', metadata: 'read' },
	repositories: [REPOSITORY],
}

function file(path: string, content = 'hello\n', mode: '100644' | '100755' | '120000' = '100644') {
	const bytes = Buffer.from(content)
	const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
	return {
		entry: { path, type: 'blob', mode, sha, size: bytes.length } satisfies GitHubTreeEntry,
		body: { sha, size: bytes.length, encoding: 'base64', content: bytes.toString('base64') },
	}
}

function snapshot(entries: readonly unknown[], extra: object = {}): Response[] {
	return [
		Response.json({ sha: COMMIT, tree: { sha: TREE }, parents: [], message: 'Initial commit' }),
		Response.json({ sha: TREE, truncated: false, tree: entries, ...extra }),
	]
}

async function app(replies: (Response | (() => Promise<Response>))[], capability: GitHubAppCapability = 'source-read') {
	const calls: { path: string; method: string; body: unknown; authorization: string | null; redirect: RequestRedirect | undefined }[] = []
	const clock = { now: NOW }
	const github = await GitHubAppClient.create({
		appId: '7',
		privateKeyPem: KEY,
		capability,
		now: () => clock.now,
		fetch: async (input, init) => {
			calls.push({
				path: String(input).replace('https://api.github.com', ''),
				method: init?.method ?? 'GET',
				body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
				authorization: new Headers(init?.headers).get('authorization'),
				redirect: init?.redirect,
			})
			const reply = replies.shift()
			if (reply === undefined) throw new Error('Unexpected request')
			return typeof reply === 'function' ? reply() : reply
		},
	})
	return { github, calls, clock }
}

async function reader(replies: (Response | (() => Promise<Response>))[], capability?: GitHubAppCapability) {
	const transport = await app([Response.json(INSTALLATION), Response.json(TOKEN_BODY), ...replies], capability)
	const github = await transport.github.mintReadRepositoryClient(INPUT)
	transport.calls.length = 0
	return { ...transport, github }
}

describe('read-only repository token factory', () => {
	const capabilities: GitHubAppCapability[] = ['source-read', 'builder-write']
	for (const capability of capabilities) {
		test(`restricts ${capability} to numeric repository identity and contents read`, async () => {
			const { github, calls } = await app([Response.json(INSTALLATION), Response.json(TOKEN_BODY)], capability)
			const repository = await github.mintReadRepositoryClient(INPUT)
			expect(calls.map(({ path, method }) => ({ path, method }))).toEqual([
				{ path: '/repos/owner/app/installation', method: 'GET' },
				{ path: '/app/installations/17/access_tokens', method: 'POST' },
			])
			expect(calls[1]?.body).toEqual({ repository_ids: [91], permissions: { contents: 'read' } })
			expect(Object.keys(repository).sort()).toEqual(['readCommit', 'readFiles', 'readRef', 'readTree'])
			expect(JSON.stringify(repository)).toBe('{}')
		})
	}

	for (
		const token of [
			{ ...TOKEN_BODY, permissions: undefined },
			{ ...TOKEN_BODY, permissions: { contents: 'write' } },
			{ ...TOKEN_BODY, permissions: { contents: 'read', administration: 'read' } },
			{ ...TOKEN_BODY, repositories: [] },
			{ ...TOKEN_BODY, repositories: [REPOSITORY, REPOSITORY] },
			{ ...TOKEN_BODY, repositories: [{ ...REPOSITORY, id: 92 }] },
			{ ...TOKEN_BODY, repositories: [{ ...REPOSITORY, full_name: 'another/app' }] },
			{ ...TOKEN_BODY, expires_at: new Date(NOW + 66 * 60 * 1000).toISOString() },
		]
	) {
		test('refuses missing or excessive authority and mismatched identity', async () => {
			const { github } = await app([Response.json(INSTALLATION), Response.json(token)])
			await expect(github.mintReadRepositoryClient(INPUT)).rejects.toThrow('response is invalid')
		})
	}

	test('installation mismatch stops before token minting', async () => {
		const { github, calls } = await app([Response.json({ ...INSTALLATION, id: 18 })])
		await expect(github.mintReadRepositoryClient(INPUT)).rejects.toThrow('configuration is invalid')
		expect(calls).toHaveLength(1)
	})
})

describe('immutable repository reads', () => {
	test('reads route, Unicode and maximum-length paths without placing file names in request URLs', async () => {
		const names = ['[slug].tsx', '$route.ts', 'žluťoučký-😀.ts', 'a'.repeat(1020)]
		const directorySha = 'c'.repeat(40)
		const files = names.map(name => file(name))
		const { github, calls } = await reader([
			...snapshot([{ path: 'src', type: 'tree', mode: '040000', sha: directorySha }]),
			Response.json({ sha: directorySha, truncated: false, tree: files.map(file => file.entry) }),
			...files.map(file => Response.json(file.body)),
		])
		const paths = names.map(name => `src/${name}`)
		expect((await github.readFiles(COMMIT, paths)).files.map(file => file.path)).toEqual(paths)
		expect(calls.every(call => !call.path.includes('src') && !call.path.includes('%'))).toBe(true)
	})

	test('rejects unsafe read paths before repository transport', async () => {
		const { github, calls } = await reader([])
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
			await expect(github.readFiles(COMMIT, [path])).rejects.toThrow('configuration is invalid')
		}
		expect(calls).toHaveLength(0)
	})
	test('reads and lists an application in a large monorepo without fetching unrelated descendants', async () => {
		const examplesSha = 'c'.repeat(40)
		const applicationSha = 'd'.repeat(40)
		const unrelatedSha = 'e'.repeat(40)
		const main = file('main.ts')
		const readme = file('README.md')
		const directory = (path: string, sha: string): GitHubTreeEntry => ({ path, sha, type: 'tree', mode: '040000' })
		const trees = new Map<string, GitHubTreeEntry[]>([
			[TREE, [directory('examples', examplesSha), directory('unrelated', unrelatedSha)]],
			[examplesSha, [directory('git-first-app', applicationSha)]],
			[applicationSha, [main.entry, readme.entry]],
			[unrelatedSha, Array.from({ length: 2000 }, (_, i) => file(`irrelevant-${i}.txt`).entry)],
		])
		const calls: string[] = []
		const appClient = await GitHubAppClient.create({
			appId: '7',
			privateKeyPem: KEY,
			now: () => NOW,
			fetch: async (input, init) => {
				const path = new URL(String(input)).pathname
				if (path.endsWith('/installation')) return Response.json(INSTALLATION)
				if (path.endsWith('/access_tokens')) return Response.json(TOKEN_BODY)
				calls.push(path)
				expect(new URL(String(input)).search).toBe('')
				expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${TOKEN}`)
				expect(init?.redirect).toBe('error')
				if (path.endsWith(`/commits/${COMMIT}`)) return Response.json({ sha: COMMIT, tree: { sha: TREE }, parents: [], message: 'Monorepo' })
				const sha = path.split('/').at(-1) ?? ''
				if (path.includes('/trees/')) return Response.json({ sha, truncated: false, tree: trees.get(sha) })
				if (path.endsWith(`/blobs/${main.entry.sha}`)) return Response.json(main.body)
				return new Response(null, { status: 404 })
			},
		})
		const github = await appClient.mintReadRepositoryClient(INPUT)
		const result = await github.readFiles(COMMIT, ['examples/git-first-app/main.ts', 'examples/git-first-app/README.md'])
		expect(result.files.map((entry) => entry.path)).toEqual(['examples/git-first-app/main.ts', 'examples/git-first-app/README.md'])
		expect(calls.filter((path) => path.includes('/trees/'))).toEqual(
			[TREE, examplesSha, applicationSha].map((sha) => `/repos/owner/app/git/trees/${sha}`),
		)
		calls.length = 0
		const listing = await github.readTree(COMMIT, 'examples/git-first-app')
		expect(listing.entries.map((entry) => entry.path)).toEqual(['examples/git-first-app/README.md', 'examples/git-first-app/main.ts'])
		expect(calls.filter((path) => path.includes('/trees/'))).toEqual(
			[TREE, examplesSha, applicationSha].map((sha) => `/repos/owner/app/git/trees/${sha}`),
		)
		expect(calls.some((path) => path.includes('/blobs/'))).toBe(false)
		expect(JSON.stringify(github)).toBe('{}')
	})

	test('rejects paths deeper than 16 components before dispatch', async () => {
		const path = Array.from({ length: 17 }, () => 'a').join('/')
		const { github, calls } = await reader([])
		await expect(github.readFiles(COMMIT, [path])).rejects.toThrow('configuration is invalid')
		await expect(github.readTree(COMMIT, path)).rejects.toThrow('configuration is invalid')
		expect(calls).toHaveLength(0)
	})

	test('bounds combined directory and blob requests to 128 per call', async () => {
		const dirs = Array.from({ length: 64 }, (_, i) => ({ path: `dir${i}`, sha: (i + 1).toString(16).padStart(40, '0'), type: 'tree', mode: '040000' }))
		const selected = file('a')
		const { github, calls } = await reader([
			...snapshot(dirs),
			...dirs.map((entry) => Response.json({ sha: entry.sha, truncated: false, tree: [selected.entry] })),
			...dirs.map(() => Response.json(selected.body)),
		])
		await expect(github.readFiles(COMMIT, dirs.map((entry) => `${entry.path}/a`))).rejects.toMatchObject({ code: 'rejected' })
		expect(calls).toHaveLength(128)
		expect(calls.filter((entry) => entry.path.includes('/blobs/'))).toHaveLength(62)
	})

	test('bounds aggregate metadata bytes across individually valid directory responses', async () => {
		const dirs = Array.from({ length: 3 }, (_, i) => ({ path: `dir${i}`, sha: (i + 1).toString(16).padStart(40, '0'), type: 'tree', mode: '040000' }))
		const { github, calls } = await reader([
			...snapshot(dirs),
			...dirs.map((entry) => Response.json({ sha: entry.sha, truncated: false, tree: [], padding: 'x'.repeat(750 * 1024) })),
		])
		await expect(github.readFiles(COMMIT, dirs.map((entry) => `${entry.path}/missing`))).rejects.toMatchObject({ code: 'invalid_response' })
		expect(calls).toHaveLength(5)
		expect(calls.some((entry) => entry.path.includes('/blobs/'))).toBe(false)
	})

	test('refuses truncated ancestor trees instead of reporting missing paths', async () => {
		const sha = 'c'.repeat(40)
		const { github, calls } = await reader([
			...snapshot([{ path: 'src', sha, type: 'tree', mode: '040000' }]),
			Response.json({ sha, truncated: true, tree: [] }),
		])
		await expect(github.readFiles(COMMIT, ['src/a'])).rejects.toThrow('response is invalid')
		expect(calls).toHaveLength(3)
	})

	test('lists immediate children with identities and modes without fetching blobs', async () => {
		const sourceTree = 'c'.repeat(40)
		const entries: GitHubTreeEntry[] = [
			{ path: 'src', sha: sourceTree, mode: '040000', type: 'tree' },
			file('src/index.ts').entry,
			file('src/run.sh', 'echo ok', '100755').entry,
			file('README.md').entry,
		]
		const { github, calls } = await reader([
			...snapshot([entries[0], entries[3]]),
			Response.json({ sha: sourceTree, truncated: false, tree: [file('index.ts').entry, file('run.sh', 'echo ok', '100755').entry] }),
		])
		expect(await github.readTree(COMMIT, 'src')).toEqual({ commitSha: COMMIT, treeSha: TREE, directory: 'src', entries: entries.slice(1, 3) })
		expect(calls.map((call) => call.path)).toEqual([
			`/repos/owner/app/git/commits/${COMMIT}`,
			`/repos/owner/app/git/trees/${TREE}`,
			`/repos/owner/app/git/trees/${sourceTree}`,
		])
		expect(calls.every((call) => call.method === 'GET' && call.authorization === `Bearer ${TOKEN}` && call.redirect === 'error')).toBe(true)
	})

	test('reads only selected regular files and distinguishes missing paths from empty files', async () => {
		const hello = file('hello.txt', '\uFEFFhéllo\n')
		const empty = file('empty.txt', '')
		const { github, calls } = await reader([
			...snapshot([hello.entry, empty.entry, file('unrequested.bin', '\0').entry]),
			Response.json(hello.body),
			Response.json(empty.body),
		])
		expect(await github.readFiles(COMMIT, ['hello.txt', 'new/file.txt', 'empty.txt'])).toEqual({
			commitSha: COMMIT,
			treeSha: TREE,
			files: [
				{ path: 'hello.txt', blobSha: hello.entry.sha, size: hello.entry.size, content: '\uFEFFhéllo\n' },
				{ path: 'empty.txt', blobSha: empty.entry.sha, size: 0, content: '' },
			],
			missingPaths: ['new/file.txt'],
		})
		expect(calls.slice(2).map((call) => call.path)).toEqual([
			`/repos/owner/app/git/blobs/${hello.entry.sha}`,
			`/repos/owner/app/git/blobs/${empty.entry.sha}`,
		])
	})

	for (
		const paths of [
			[],
			['.git/config'],
			['src/.GiT/HEAD'],
			['../secret'],
			['/absolute'],
			['a\\b'],
			['x', 'x'],
			Array.from({ length: 101 }, (_, i) => `f${i}`),
		]
	) {
		test('rejects invalid paths and requests over 100 before any Git request', async () => {
			const { github, calls } = await reader([])
			await expect(github.readFiles(COMMIT, paths)).rejects.toThrow('configuration is invalid')
			expect(calls).toHaveLength(0)
		})
	}

	test('rejects mutable refs as snapshot identities', async () => {
		const { github, calls } = await reader([])
		await expect(github.readTree('main')).rejects.toThrow('configuration is invalid')
		expect(calls).toHaveLength(0)
	})

	test('accepts 100 selected paths and 100 listed children', async () => {
		const paths = Array.from({ length: 100 }, (_, i) => `file${i}`)
		const { github } = await reader([...snapshot([]), ...snapshot(paths.map((path) => file(path).entry))])
		expect((await github.readFiles(COMMIT, paths)).missingPaths).toEqual(paths)
		expect((await github.readTree(COMMIT)).entries).toHaveLength(100)
	})

	test('refuses a directory listing exceeding 100 rather than returning a partial tree', async () => {
		const { github } = await reader(snapshot(Array.from({ length: 101 }, (_, i) => file(`f${i}`).entry)))
		await expect(github.readTree(COMMIT)).rejects.toMatchObject({ code: 'rejected' })
	})

	const modes: GitHubTreeEntry['mode'][] = ['100755', '120000', '160000', '040000']
	for (const mode of modes) {
		test(`refuses content reads for mode ${mode}, including descendants`, async () => {
			const entry = mode === '160000' || mode === '040000'
				? { path: 'unsafe', sha: TREE, mode, type: mode === '160000' ? 'commit' : 'tree' }
				: file('unsafe', 'target', mode).entry
			const { github, calls } = await reader(snapshot([entry]))
			await expect(github.readFiles(COMMIT, ['unsafe'])).rejects.toMatchObject({ code: 'rejected' })
			expect(calls).toHaveLength(2)
			if (mode !== '040000') {
				const child = await reader(snapshot([entry]))
				await expect(child.github.readFiles(COMMIT, ['unsafe/child'])).rejects.toMatchObject({ code: 'rejected' })
				expect(child.calls).toHaveLength(2)
			}
		})
	}

	for (
		const entries of [
			[file('oversized', 'x'.repeat(65537)).entry],
			Array.from({ length: 5 }, (_, i) => file(`f${i}`, 'x'.repeat(65536)).entry),
		]
	) {
		test('checks file and aggregate size before downloading any content', async () => {
			const { github, calls } = await reader(snapshot(entries))
			await expect(github.readFiles(COMMIT, entries.map((entry) => entry.path))).rejects.toMatchObject({ code: 'rejected' })
			expect(calls).toHaveLength(2)
		})
	}

	test('accepts exactly 64 KiB per file and 256 KiB aggregate', async () => {
		const files = Array.from({ length: 4 }, (_, i) => file(`f${i}`, 'x'.repeat(65536)))
		const { github, calls } = await reader([...snapshot(files.map((item) => item.entry)), ...files.map((item) => Response.json(item.body))])
		expect((await github.readFiles(COMMIT, files.map((item) => item.entry.path))).files.reduce((sum, item) => sum + item.size, 0)).toBe(262144)
		expect(calls).toHaveLength(6)
	})

	for (
		const tree of [
			{ truncated: true },
			{ truncated: undefined },
			{ sha: COMMIT },
			{ tree: [file('.git/config').entry] },
			{ tree: [file('a').entry, file('a').entry] },
			{ tree: [file('missing-parent/child').entry] },
			{ tree: [file('a', 'target', '120000').entry, file('a/child').entry] },
			{ tree: Array.from({ length: 1001 }, (_, i) => file(`f${i}`).entry) },
		]
	) {
		test('rejects incomplete, mismatched, oversized, or structurally invalid tree evidence', async () => {
			const { github, calls } = await reader(snapshot([], tree))
			await expect(github.readFiles(COMMIT, ['new'])).rejects.toThrow('response is invalid')
			expect(calls).toHaveLength(2)
		})
	}

	for (
		const body of [
			{ ...file('a').body, content: Buffer.from('other\n').toString('base64') },
			{ ...file('a').body, sha: TREE },
			{ ...file('a').body, size: 5 },
			{ ...file('a').body, encoding: 'utf-8' },
			{ ...file('a').body, content: '!bad!' },
			{ ...file('a').body, content: Buffer.from([255, 255, 255, 255, 255, 255]).toString('base64') },
		]
	) {
		test('rejects malformed blobs, invalid UTF-8, and content that does not hash to the selected identity', async () => {
			const { github } = await reader([...snapshot([file('a').entry]), Response.json(body)])
			await expect(github.readFiles(COMMIT, ['a'])).rejects.toThrow('response is invalid')
		})
	}

	test('rejects binary contents even with a matching hash', async () => {
		const binary = file('a', '\0binary')
		const { github } = await reader([...snapshot([binary.entry]), Response.json(binary.body)])
		await expect(github.readFiles(COMMIT, ['a'])).rejects.toMatchObject({ code: 'rejected' })
	})

	test('enforces streamed metadata and blob response caps', async () => {
		for (const kind of ['tree', 'blob']) {
			let cancelled = false
			const response = new Response(
				new ReadableStream<Uint8Array>({
					pull(controller) {
						controller.enqueue(new Uint8Array(32 * 1024))
					},
					cancel() {
						cancelled = true
					},
				}),
			)
			const replies = snapshot([file('a').entry])
			if (kind === 'tree') replies[1] = response
			else replies.push(response)
			const { github } = await reader(replies)
			await expect(github.readFiles(COMMIT, ['a'])).rejects.toMatchObject({ code: 'invalid_response' })
			expect(cancelled).toBe(true)
		}
	})

	test('does not expose transport exceptions or response bodies with credentials', async () => {
		for (const reply of [() => Promise.reject(new Error(TOKEN)), new Response(TOKEN, { status: 403 })]) {
			const { github } = await reader([reply])
			try {
				await github.readTree(COMMIT)
				throw new Error('Expected read to fail')
			} catch (error) {
				expect(error).toBeInstanceOf(GitHubRepositoryError)
				expect(String(error)).not.toContain(TOKEN)
				expect(JSON.stringify(error)).not.toContain(TOKEN)
			}
		}
	})

	test('expiry and cancellation stop reads before dispatch', async () => {
		const expired = await reader([])
		expired.clock.now += 60 * 60 * 1000
		await expect(expired.github.readTree(COMMIT)).rejects.toMatchObject({ code: 'rejected' })
		expect(expired.calls).toHaveLength(0)
		const { github, calls } = await reader([])
		await expect(github.readFiles(COMMIT, ['a'], AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
		expect(calls).toHaveLength(0)
	})
})
