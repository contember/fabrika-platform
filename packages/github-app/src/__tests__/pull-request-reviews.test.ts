import { describe, expect, test } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import {
	GitHubAppClient,
	type GitHubAppFetch,
	GitHubNotFoundError,
	GitHubRequestError,
	MAX_BASE_CHANGES,
	MAX_RANGE_COMMITS,
	MAX_REVIEW_PAGES,
} from '..'

const NOW = Date.UTC(2026, 7, 11, 10, 20, 30)
const EXPIRES_AT = '2026-08-11T11:20:30.000Z'
const SECRET_TOKEN = 'ghs_private-review-read-token'
const API = 'https://github.example/api/v3'
const REPO = `${API}/repos/contember/fabrika`
/** GitHub Enterprise Server's GraphQL endpoint beside its `/api/v3`. */
const GRAPHQL = 'https://github.example/api/graphql'

const PRIVATE_KEY = generateKeyPairSync('rsa', {
	modulusLength: 2048,
	publicKeyEncoding: { type: 'spki', format: 'pem' },
	privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
}).privateKey

const sha = (seed: number): string => seed.toString(16).padStart(40, '0')
const BASE = sha(0xb)
const HEAD = sha(0xa)
const MERGE_BASE = sha(0xc)

interface Recorded {
	readonly url: string
	readonly method: string
	readonly redirect: RequestRedirect | undefined
	readonly authorization: string | null
	readonly body: unknown
}

/**
 * Answers the token mint itself and each other request from `routes`, keyed by the path and query under the repository,
 * or `graphql` for the GraphQL endpoint.
 */
function fakeGitHub(routes: Readonly<Record<string, () => Response>>): { fetch: GitHubAppFetch; requests: Recorded[] } {
	const requests: Recorded[] = []
	return {
		requests,
		fetch: (input, init) => {
			const rawBody = init?.body
			const request = {
				url: input.toString(),
				method: init?.method ?? 'GET',
				redirect: init?.redirect,
				authorization: new Headers(init?.headers).get('authorization'),
				body: typeof rawBody === 'string' ? JSON.parse(rawBody) : undefined,
			}
			requests.push(request)
			if (request.url === `${API}/app/installations/77/access_tokens`) {
				return Promise.resolve(Response.json({ token: SECRET_TOKEN, expires_at: EXPIRES_AT }, { status: 201 }))
			}
			const route = request.url === GRAPHQL ? routes['graphql'] : request.url.startsWith(REPO) ? routes[request.url.slice(REPO.length)] : undefined
			return Promise.resolve(route === undefined ? Response.json({ message: 'Not Found' }, { status: 404 }) : route())
		},
	}
}

async function open(fetchImplementation: GitHubAppFetch) {
	const github = await GitHubAppClient.create({
		appId: '123456',
		privateKeyPem: PRIVATE_KEY,
		apiBaseUrl: `${API}/`,
		fetch: fetchImplementation,
		now: () => NOW,
	})
	return github.openPullRequestReviews({ installationId: 77, owner: 'contember', repository: 'fabrika' })
}

async function errorOf(operation: Promise<unknown>): Promise<Error> {
	try {
		await operation
	} catch (error) {
		return error instanceof Error ? error : new Error(String(error))
	}
	throw new Error('expected operation to fail')
}

const json = (body: unknown, status = 200) => () => Response.json(body, { status })

const rangeCommit = (index: number) => ({
	sha: sha(0x1000 + index),
	parents: [{ sha: sha(0x1000 + index - 1) }],
	commit: { message: `Merge pull request #${index} from acme/feature\n\nnoise` },
})

const comparePage = (total: number, from: number, count: number, overrides: Readonly<Record<string, unknown>> = {}) => ({
	status: 'ahead',
	ahead_by: total,
	behind_by: 0,
	merge_base_commit: { sha: MERGE_BASE },
	total_commits: total,
	commits: Array.from({ length: count }, (_, offset) => rangeCommit(from + offset)),
	files: [],
	...overrides,
})

const comparePath = (page: number) => `/compare/${BASE}...${HEAD}?per_page=100&page=${page}`

const pull = (number: number, overrides: Readonly<Record<string, unknown>> = {}) => ({
	number,
	state: 'closed',
	user: { id: 500 + number, login: `author-${number}`, type: 'User' },
	base: { sha: sha(0x2000 + number), ref: 'main', repo: { id: 4242, full_name: 'Contember/fabrika' } },
	head: { sha: sha(0x3000 + number), ref: `feature-${number}`, repo: null },
	merge_commit_sha: sha(0x4000 + number),
	merged_at: '2026-08-10T08:00:05Z',
	...overrides,
})

const review = (id: number, overrides: Readonly<Record<string, unknown>> = {}) => ({
	id,
	user: { id: 900 + id, login: `reviewer-${id}`, type: 'User' },
	state: 'APPROVED',
	commit_id: HEAD,
	submitted_at: '2026-08-10T07:59:00Z',
	body: 'Looks right.',
	...overrides,
})

const reviewsPath = (number: number, page: number) => `/pulls/${number}/reviews?per_page=100&page=${page}`

describe('GitHubAppClient pull request reviews', () => {
	test('mints a read-only token for contents and pull requests, and sends it on every read without following a redirect', async () => {
		const github = fakeGitHub({
			[comparePath(1)]: json(comparePage(1, 0, 1)),
			[`/commits/${HEAD}/pulls?per_page=100`]: json([pull(7)]),
			[reviewsPath(7, 1)]: json([review(1)]),
		})
		const client = await open(github.fetch)
		await client.compareRange(BASE, HEAD)
		await client.mergedPullRequestsOf(HEAD)
		await client.reviews(7)

		const [mint, ...reads] = github.requests
		expect(mint?.body).toEqual({ repositories: ['fabrika'], permissions: { contents: 'read', pull_requests: 'read' } })
		expect(reads.map((request) => request.url)).toEqual([
			`${REPO}${comparePath(1)}`,
			`${REPO}/commits/${HEAD}/pulls?per_page=100`,
			`${REPO}${reviewsPath(7, 1)}`,
		])
		for (const request of github.requests) expect(request.redirect).toBe('manual')
		for (const request of reads) {
			expect(request.method).toBe('GET')
			expect(request.authorization).toBe(`Bearer ${SECRET_TOKEN}`)
		}
	})

	test("pages a comparison up to MAX_RANGE_COMMITS and reports GitHub's total beside the cut list", async () => {
		const total = 260
		const github = fakeGitHub({
			[comparePath(1)]: json(comparePage(total, 0, 100)),
			[comparePath(2)]: json(comparePage(total, 100, 100)),
			[comparePath(3)]: json(comparePage(total, 200, 60)),
		})
		const range = await (await open(github.fetch)).compareRange(BASE, HEAD)

		expect(MAX_RANGE_COMMITS).toBe(250)
		expect(range.status).toBe('ahead')
		expect(range.mergeBaseSha).toBe(MERGE_BASE)
		expect(range.totalCommits).toBe(total)
		expect(range.commits).toHaveLength(MAX_RANGE_COMMITS)
		expect(range.commits[0]).toEqual({ sha: sha(0x1000), parents: [sha(0x0fff)], subject: 'Merge pull request #0 from acme/feature' })
		expect(range.commits.at(-1)?.sha).toBe(sha(0x1000 + MAX_RANGE_COMMITS - 1))
		expect(github.requests).toHaveLength(4)
	})

	test('reads a short or empty comparison in one request', async () => {
		const short = fakeGitHub({ [comparePath(1)]: json(comparePage(3, 0, 3)) })
		const range = await (await open(short.fetch)).compareRange(BASE, HEAD)
		expect(range.commits.map((commit) => commit.sha)).toEqual([sha(0x1000), sha(0x1001), sha(0x1002)])
		expect(range.totalCommits).toBe(3)
		expect(short.requests).toHaveLength(2)

		const identical = fakeGitHub({ [comparePath(1)]: json(comparePage(0, 0, 0, { status: 'identical' })) })
		expect(await (await open(identical.fetch)).compareRange(BASE, HEAD)).toEqual({
			status: 'identical',
			mergeBaseSha: MERGE_BASE,
			commits: [],
			totalCommits: 0,
		})
	})

	test('an unknown commit in a comparison or a commit lookup is GitHubNotFoundError', async () => {
		const missing = fakeGitHub({ [`/commits/${HEAD}/pulls?per_page=100`]: json({ message: 'No commit found' }, 422) })
		const client = await open(missing.fetch)
		expect(await errorOf(client.compareRange(BASE, HEAD))).toBeInstanceOf(GitHubNotFoundError)
		expect(await errorOf(client.mergedPullRequestsOf(HEAD))).toBeInstanceOf(GitHubNotFoundError)
	})

	test('a comparison whose pages disagree is refused', async () => {
		const github = fakeGitHub({
			[comparePath(1)]: json(comparePage(150, 0, 100)),
			[comparePath(2)]: json(comparePage(150, 100, 50, { merge_base_commit: { sha: sha(0xd) } })),
		})
		await expect((await open(github.fetch)).compareRange(BASE, HEAD)).rejects.toThrow('GitHub App response is invalid')
	})

	test('keeps only merged pull requests of this repository with a known author', async () => {
		const github = fakeGitHub({
			[`/commits/${HEAD}/pulls?per_page=100`]: json([
				pull(1),
				pull(2, { state: 'open', merged_at: null }),
				pull(3, { merged_at: null, merge_commit_sha: null }),
				pull(4, { merge_commit_sha: null }),
				pull(5, { user: null }),
				pull(6, { base: { sha: sha(0x2006), ref: 'main', repo: { id: 4343, full_name: 'someone/fabrika' } } }),
			]),
		})
		expect(await (await open(github.fetch)).mergedPullRequestsOf(HEAD)).toEqual([{
			number: 1,
			repositoryId: 4242,
			authorId: 501,
			authorLogin: 'author-1',
			baseRef: 'main',
			baseSha: sha(0x2001),
			headSha: sha(0x3001),
			mergeCommitSha: sha(0x4001),
			mergedAt: Date.UTC(2026, 7, 10, 8, 0, 5) / 1000,
		}])
	})

	test('reads one merged pull request of this repository by number; an open, foreign or missing one is null', async () => {
		const github = fakeGitHub({
			'/pulls/1': json(pull(1)),
			'/pulls/2': json(pull(2, { merged_at: null })),
			'/pulls/6': json(pull(6, { base: { sha: sha(0x2006), ref: 'main', repo: { id: 4343, full_name: 'someone/fabrika' } } })),
			'/pulls/8': json({ number: 8 }),
		})
		const client = await open(github.fetch)
		expect(await client.mergedPullRequest(1)).toMatchObject({ number: 1, mergeCommitSha: sha(0x4001), baseRef: 'main' })
		expect(await client.mergedPullRequest(2)).toBeNull()
		expect(await client.mergedPullRequest(6)).toBeNull()
		expect(await client.mergedPullRequest(9)).toBeNull()
		expect((await errorOf(client.mergedPullRequest(8))).message).toBe('GitHub App response is invalid')
		expect((await errorOf(client.mergedPullRequest(0))).message).toBe('GitHub App configuration is invalid')
	})

	test("pages reviews in GitHub's order, drops a deleted reviewer, and stops at MAX_REVIEW_PAGES", async () => {
		const page = (from: number, count: number) => Array.from({ length: count }, (_, offset) => review(from + offset))
		const complete = fakeGitHub({
			[reviewsPath(7, 1)]: json([
				review(1, { state: 'COMMENTED', commit_id: null }),
				review(2, { user: null }),
				review(3, { state: 'PENDING', submitted_at: undefined }),
				review(4, { user: { id: 77, login: 'ci[bot]', type: 'Bot' } }),
				...page(5, 96),
			]),
			[reviewsPath(7, 2)]: json(page(101, 10)),
		})
		const read = await (await open(complete.fetch)).reviews(7)
		expect(read.truncated).toBe(false)
		expect(read.reviews).toHaveLength(109)
		expect(read.reviews.slice(0, 3)).toEqual([
			{
				id: 1,
				reviewer: { id: 901, login: 'reviewer-1', type: 'User' },
				state: 'COMMENTED',
				commitSha: null,
				submittedAt: Date.UTC(2026, 7, 10, 7, 59) / 1000,
			},
			{ id: 3, reviewer: { id: 903, login: 'reviewer-3', type: 'User' }, state: 'PENDING', commitSha: HEAD, submittedAt: null },
			{
				id: 4,
				reviewer: { id: 77, login: 'ci[bot]', type: 'Bot' },
				state: 'APPROVED',
				commitSha: HEAD,
				submittedAt: Date.UTC(2026, 7, 10, 7, 59) / 1000,
			},
		])
		expect(complete.requests).toHaveLength(3)

		const routes: Record<string, () => Response> = {}
		for (let index = 1; index <= MAX_REVIEW_PAGES + 1; index++) routes[reviewsPath(7, index)] = json(page(index * 1000, 100))
		const full = fakeGitHub(routes)
		const cut = await (await open(full.fetch)).reviews(7)
		expect(cut.truncated).toBe(true)
		expect(cut.reviews).toHaveLength(MAX_REVIEW_PAGES * 100)
		expect(full.requests).toHaveLength(1 + MAX_REVIEW_PAGES)
	})

	test('reads when the base moved with one GraphQL query of the two event types, and reports a cut list', async () => {
		// GitHub's `totalCount` counts the whole timeline; only `hasNextPage` says the filtered list was cut.
		const changes = (nodes: readonly unknown[], hasNextPage = false) =>
			json({ data: { repository: { pullRequest: { timelineItems: { totalCount: 40, pageInfo: { hasNextPage }, nodes } } } } })
		const github = fakeGitHub({
			graphql: changes([{ createdAt: '2026-08-10T08:00:00Z' }, { createdAt: '2026-08-10T09:00:00Z' }]),
		})
		expect(await (await open(github.fetch)).baseChanges(7)).toEqual({
			at: [Date.UTC(2026, 7, 10, 8) / 1000, Date.UTC(2026, 7, 10, 9) / 1000],
			truncated: false,
		})
		const query = github.requests.at(-1)
		expect(query).toMatchObject({
			url: GRAPHQL,
			method: 'POST',
			redirect: 'manual',
			authorization: `Bearer ${SECRET_TOKEN}`,
			body: { variables: { owner: 'contember', name: 'fabrika', number: 7 } },
		})
		const text = typeof query?.body === 'object' && query.body !== null && 'query' in query.body ? String(query.body.query) : ''
		expect(text).toContain(
			'itemTypes: [BASE_REF_CHANGED_EVENT, BASE_REF_FORCE_PUSHED_EVENT, AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT, BASE_REF_DELETED_EVENT]',
		)
		for (const type of ['BaseRefChangedEvent', 'BaseRefForcePushedEvent', 'AutomaticBaseChangeSucceededEvent', 'BaseRefDeletedEvent']) {
			expect(text).toContain(`... on ${type} { createdAt }`)
		}
		const nodes = Array.from({ length: MAX_BASE_CHANGES }, () => ({ createdAt: '2026-08-10T08:00:00Z' }))
		const cut = fakeGitHub({ graphql: changes(nodes, true) })
		expect((await (await open(cut.fetch)).baseChanges(7)).truncated).toBe(true)
	})

	test('refuses malformed bodies', async () => {
		const github = fakeGitHub({
			[comparePath(1)]: json({ ...comparePage(1, 0, 1), total_commits: undefined }),
			[`/commits/${HEAD}/pulls?per_page=100`]: json([pull(1, { merged_at: 'yesterday' })]),
			[`/commits/${BASE}/pulls?per_page=100`]: () => new Response(`not json ${SECRET_TOKEN}`),
			[reviewsPath(7, 1)]: json([review(1, { state: 'LGTM' })]),
			[reviewsPath(8, 1)]: json([review(1, { commit_id: 'main' })]),
			[reviewsPath(9, 1)]: json({ reviews: [] }),
			graphql: json({ errors: [{ message: 'Could not resolve to a PullRequest' }], data: { repository: { pullRequest: null } } }),
		})
		const client = await open(github.fetch)
		const errors = await Promise.all(
			[
				client.compareRange(BASE, HEAD),
				client.mergedPullRequestsOf(HEAD),
				client.mergedPullRequestsOf(BASE),
				client.reviews(7),
				client.reviews(8),
				client.reviews(9),
				client.baseChanges(7),
			].map(errorOf),
		)
		for (const error of errors) expect(error.message).toBe('GitHub App response is invalid')
	})

	test('refuses a redirect and any other non-ok status, without following it', async () => {
		const redirect = () => new Response(null, { status: 301, headers: { location: 'https://elsewhere.example/steal' } })
		const github = fakeGitHub({
			[comparePath(1)]: redirect,
			[`/commits/${HEAD}/pulls?per_page=100`]: () => new Response(null, { status: 307, headers: { location: 'https://elsewhere.example' } }),
			[reviewsPath(7, 1)]: redirect,
			[reviewsPath(8, 1)]: json({ message: 'Server Error' }, 500),
			graphql: redirect,
		})
		const client = await open(github.fetch)
		const errors = await Promise.all(
			[client.compareRange(BASE, HEAD), client.mergedPullRequestsOf(HEAD), client.reviews(7), client.reviews(8), client.baseChanges(7)].map(errorOf),
		)
		expect(errors.map((error) => error instanceof GitHubRequestError ? error.status : error.message)).toEqual([301, 307, 301, 500, 301])
		expect(github.requests.every((request) => request.url.startsWith(API) || request.url === GRAPHQL)).toBe(true)
		expect(github.requests).toHaveLength(6)
	})

	test('refuses an invalid sha or pull number before any request', async () => {
		const github = fakeGitHub({})
		const client = await open(github.fetch)
		const invalid: Promise<unknown>[] = [
			client.compareRange('main', HEAD),
			client.compareRange(BASE, HEAD.toUpperCase()),
			client.compareRange(BASE, `${HEAD}/../x`),
			client.mergedPullRequestsOf(HEAD.slice(1)),
			client.reviews(0),
			client.reviews(-1),
			client.reviews(1.5),
			client.reviews(Number.MAX_SAFE_INTEGER + 1),
			client.reviews(Number.NaN),
			client.baseChanges(0),
			client.baseChanges(2 ** 31),
		]
		for (const error of await Promise.all(invalid.map(errorOf))) expect(error.message).toBe('GitHub App configuration is invalid')
		expect(github.requests).toHaveLength(1)
	})

	test('keeps the token out of every thrown message', async () => {
		const messages: string[] = []
		const failing: GitHubAppFetch = (input, init) => {
			if (input.toString() === `${API}/app/installations/77/access_tokens`) {
				return Promise.resolve(Response.json({ token: SECRET_TOKEN, expires_at: EXPIRES_AT }, { status: 201 }))
			}
			return Promise.reject(new Error(`fetch ${input.toString()} with ${new Headers(init?.headers).get('authorization')}`))
		}
		const offline = await open(failing)
		const offlineErrors = await Promise.all(
			[offline.compareRange(BASE, HEAD), offline.mergedPullRequestsOf(HEAD), offline.reviews(7), offline.baseChanges(7)].map(errorOf),
		)
		messages.push(...offlineErrors.map((error) => error.message))
		expect(messages).toEqual(Array.from({ length: 4 }, () => 'GitHub pull request read failed'))

		const echoing = fakeGitHub({
			[comparePath(1)]: () => new Response(`token ${SECRET_TOKEN}`, { status: 403 }),
			[`/commits/${HEAD}/pulls?per_page=100`]: () => new Response(`{"token":"${SECRET_TOKEN}"`),
			[reviewsPath(7, 1)]: json([review(1, { user: { id: 1, login: SECRET_TOKEN, type: 1 } })]),
			graphql: json({ errors: [{ message: `bad credentials ${SECRET_TOKEN}` }] }),
		})
		const client = await open(echoing.fetch)
		const echoErrors = await Promise.all(
			[client.compareRange(BASE, HEAD), client.mergedPullRequestsOf(HEAD), client.reviews(7), client.reviews(8), client.baseChanges(7)].map(errorOf),
		)
		messages.push(...echoErrors.map((error) => error.message))
		expect(messages).toHaveLength(9)
		for (const message of messages) expect(message).not.toContain(SECRET_TOKEN)
	})
})
