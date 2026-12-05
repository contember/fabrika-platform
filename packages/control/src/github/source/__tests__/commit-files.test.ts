import { describe, expect, test } from 'bun:test'
import { gitHubCommitSource } from '../commit-files'
import { GitHubMetadataClient } from '../metadata'

const credentials = {
	repositoryToken: () => Promise.reject(new Error('an anonymous probe must not mint a repository token')),
	ownerConnectionToken: () => Promise.reject(new Error('an anonymous probe must not mint a repository token')),
}

const probe = async (answer: () => Response): Promise<{ readability: string; calls: string[] }> => {
	const calls: string[] = []
	const metadata = new GitHubMetadataClient({
		fetch: async (input, init) => {
			calls.push(input.toString())
			expect(new Headers(init?.headers).get('authorization')).toBeNull()
			return answer()
		},
	})
	const readability = await gitHubCommitSource(metadata, credentials).anonymousReadability({
		repoUrl: 'github.com/acme/notes',
		signal: new AbortController().signal,
	})
	return { readability, calls }
}

describe('the anonymous readability probe', () => {
	test('resolves HEAD once, without a token', async () => {
		const result = await probe(() => Response.json({ sha: 'a'.repeat(40) }))

		expect(result).toEqual({ readability: 'readable', calls: ['https://api.github.com/repos/acme/notes/commits/HEAD'] })
	})

	test('reads a 404 as unreadable: GitHub hides a private repository from an anonymous caller', async () => {
		expect((await probe(() => new Response(null, { status: 404 }))).readability).toBe('unreadable')
	})

	test('gives no verdict on any other failure', async () => {
		expect((await probe(() => new Response(null, { status: 403 }))).readability).toBe('unknown')
		expect((await probe(() => new Response(null, { status: 502 }))).readability).toBe('unknown')
	})
})

describe("the repository's default branch", () => {
	const read = async (answer: () => Response, bound: boolean): Promise<{ branch: Promise<string>; calls: string[]; tokens: (string | null)[] }> => {
		const calls: string[] = []
		const tokens: (string | null)[] = []
		const metadata = new GitHubMetadataClient({
			fetch: async (input, init) => {
				calls.push(input.toString())
				tokens.push(new Headers(init?.headers).get('authorization'))
				expect(init?.redirect).toBe('manual')
				return answer()
			},
		})
		const minted = {
			repositoryToken: () => Promise.resolve('bound-token'),
			ownerConnectionToken: () => Promise.resolve('owner-token'),
		}
		const branch = gitHubCommitSource(metadata, minted).defaultBranch({
			repoUrl: 'github.com/acme/notes',
			...(bound ? { sourceBinding: { connectionId: 'connection-acme', installationId: 101 } } : {}),
			signal: new AbortController().signal,
		})
		await branch.catch(() => {})
		return { branch, calls, tokens }
	}

	test('reads the repository once, through the binding or else the owner connection', async () => {
		const bound = await read(() => Response.json({ default_branch: 'master' }), true)
		expect(await bound.branch).toBe('master')
		expect(bound).toMatchObject({ calls: ['https://api.github.com/repos/acme/notes'], tokens: ['Bearer bound-token'] })
		const unbound = await read(() => Response.json({ default_branch: 'trunk' }), false)
		expect(await unbound.branch).toBe('trunk')
		expect(unbound.tokens).toEqual(['Bearer owner-token'])
	})

	test('refuses an answer that is no branch name, and a failed read', async () => {
		await expect((await read(() => Response.json({ default_branch: 'a b' }), true)).branch).rejects.toMatchObject({ name: 'SourceFailure' })
		await expect((await read(() => Response.json({}), true)).branch).rejects.toMatchObject({ name: 'SourceFailure' })
		await expect((await read(() => new Response(null, { status: 404 }), true)).branch).rejects.toMatchObject({ code: 'ref_not_found' })
	})
})

describe("a branch's paths", () => {
	test('resolve the branch once, then read its tree, with the bound token', async () => {
		const sha = 'a'.repeat(40)
		const tree = 'b'.repeat(40)
		const calls: Array<[string, string | null]> = []
		const metadata = new GitHubMetadataClient({
			fetch: async (input, init) => {
				const url = input.toString()
				calls.push([url, new Headers(init?.headers).get('authorization')])
				if (url.endsWith('/commits/trunk')) return Response.json({ sha, commit: { tree: { sha: tree } } })
				if (url.endsWith(`/commits/${sha}`)) return Response.json({ sha, commit: { tree: { sha: tree } } })
				if (url.includes(`/git/trees/${tree}`)) {
					return Response.json({
						sha: tree,
						truncated: false,
						tree: [
							{ path: 'apps', type: 'tree', mode: '040000', sha: tree },
							{ path: 'apps/fabrika.config.ts', type: 'blob', mode: '100644', sha },
							{ path: 'link', type: 'blob', mode: '120000', sha },
						],
					})
				}
				return new Response(null, { status: 404 })
			},
		})
		const paths = await gitHubCommitSource(metadata, {
			repositoryToken: () => Promise.resolve('bound-token'),
			ownerConnectionToken: () => Promise.reject(new Error('a bound read names its connection')),
		}).branchPaths({
			repoUrl: 'github.com/acme/notes',
			branch: 'trunk',
			sourceBinding: { connectionId: 'connection-acme', installationId: 101 },
			signal: new AbortController().signal,
		})

		expect([...paths]).toEqual(['apps/fabrika.config.ts'])
		expect(calls[0]).toEqual(['https://api.github.com/repos/acme/notes/commits/trunk', 'Bearer bound-token'])
		expect(calls.every(([, authorization]) => authorization === 'Bearer bound-token')).toBe(true)
	})
})
