import { createTarRewrite } from '@fabrika/source-zerops'
import { describe, expect, test } from 'bun:test'
import { createHash, generateKeyPairSync, type KeyObject, sign } from 'node:crypto'
import { createGitHubDouble, type GitHubDouble } from '../github-double/double'
import { LOCAL_NOTES_REPOSITORY, readRepositoryFiles } from '../github-double/fixture'

const APP_ID = '1002'
const INSTALLATION_ID = 10_002
const OWNER = 'local-alpha'
const REPOSITORY = 'notes'
const COMMIT_SHA = 'c'.repeat(40)
const DESCRIPTOR = 'zerops:\n  - setup: notesapi\n'
const NOW = 1_800_000_000_000
const API = 'http://github-double.test'

const USER_AGENT = 'fabrika-test'
const OTHER_APP_ID = '1003'
const appKeys = generateKeyPairSync('rsa', { modulusLength: 2048 })
const otherAppKeys = generateKeyPairSync('rsa', { modulusLength: 2048 })
const strangerKeys = generateKeyPairSync('rsa', { modulusLength: 2048 })
const spki = (key: KeyObject): string => key.export({ type: 'spki', format: 'der' }).toString('base64')

function double(): Promise<GitHubDouble> {
	return createGitHubDouble({
		now: () => NOW,
		apps: [
			{ appId: APP_ID, publicKey: spki(appKeys.publicKey), installations: [{ id: INSTALLATION_ID, owner: OWNER }] },
			{ appId: OTHER_APP_ID, publicKey: spki(otherAppKeys.publicKey), installations: [{ id: 10_003, owner: 'local-beta' }] },
		],
		repositories: [
			{
				owner: OWNER,
				name: REPOSITORY,
				defaultBranch: 'main',
				commitSha: COMMIT_SHA,
				files: [
					{ path: 'zerops.yaml', contents: new TextEncoder().encode(DESCRIPTOR), executable: false },
					{ path: 'src/server.ts', contents: new TextEncoder().encode('export {}\n'), executable: false },
				],
			},
			{ owner: 'local-beta', name: 'other', defaultBranch: 'main', commitSha: 'd'.repeat(40), files: [] },
		],
	})
}

function appJwt(options: { key?: KeyObject; issuer?: string; issuedAt?: number; expiresAt?: number; alg?: string } = {}): string {
	const nowSeconds = Math.floor(NOW / 1000)
	const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
	const input = `${encode({ alg: options.alg ?? 'RS256', typ: 'JWT' })}.${
		encode({ iat: options.issuedAt ?? nowSeconds - 30, exp: options.expiresAt ?? nowSeconds + 540, iss: options.issuer ?? APP_ID })
	}`
	return `${input}.${sign('sha256', Buffer.from(input), options.key ?? appKeys.privateKey).toString('base64url')}`
}

function mint(github: GitHubDouble, jwt: string, body: unknown = { repositories: [REPOSITORY], permissions: { contents: 'read' } }) {
	return github.fetch(
		new Request(`${API}/app/installations/${INSTALLATION_ID}/access_tokens`, {
			method: 'POST',
			headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json', 'user-agent': USER_AGENT },
			body: JSON.stringify(body),
		}),
	)
}

async function installationToken(github: GitHubDouble): Promise<string> {
	const response = await mint(github, appJwt())
	expect(response.status).toBe(201)
	const body: unknown = await response.json()
	const token = typeof body === 'object' && body !== null ? Reflect.get(body, 'token') : undefined
	if (typeof token !== 'string') throw new Error('no installation token')
	return token
}

function get(github: GitHubDouble, path: string, headers: Record<string, string> = {}): Promise<Response> {
	return github.fetch(new Request(`${API}${path}`, { headers: { 'user-agent': USER_AGENT, ...headers } }))
}

describe('GitHub double: App JWT → installation token', () => {
	test('mints a repository-scoped token for a JWT signed by the App key', async () => {
		const github = await double()
		const response = await mint(github, appJwt())
		expect(response.status).toBe(201)
		const body: unknown = await response.json()
		expect(body).toMatchObject({ token: expect.stringMatching(/^ghs_/), expires_at: new Date(NOW + 60 * 60 * 1000).toISOString() })
	})

	test.each([
		['a key that is not the App key', { key: strangerKeys.privateKey }],
		['an unknown App', { issuer: '9999' }],
		['an expired JWT', { expiresAt: Math.floor(NOW / 1000) - 1 }],
		['a JWT from the future', { issuedAt: Math.floor(NOW / 1000) + 300 }],
		["a JWT outliving GitHub's ten minutes", { expiresAt: Math.floor(NOW / 1000) + 3600 }],
		['another algorithm', { alg: 'none' }],
	])('refuses %s with 401', async (_name, options) => {
		const response = await mint(await double(), appJwt(options))
		expect(response.status).toBe(401)
	})

	test("refuses a JWT signed with the other fixture App's key, in either direction", async () => {
		const github = await double()
		expect((await mint(github, appJwt({ key: otherAppKeys.privateKey }))).status).toBe(401)
		expect((await mint(github, appJwt({ issuer: OTHER_APP_ID, key: appKeys.privateKey }))).status).toBe(401)
	})

	test('refuses an API request without a User-Agent, as GitHub does', async () => {
		const github = await double()
		const response = await github.fetch(
			new Request(`${API}/app/installations/${INSTALLATION_ID}/access_tokens`, {
				method: 'POST',
				headers: { authorization: `Bearer ${appJwt()}` },
				body: JSON.stringify({ repositories: [REPOSITORY], permissions: { contents: 'read' } }),
			}),
		)
		expect(response.status).toBe(403)
	})

	test('refuses a bearer that is not a JWT', async () => {
		expect((await mint(await double(), 'not-a-jwt')).status).toBe(401)
	})

	test('answers 404 for an installation the App does not own', async () => {
		const github = await double()
		const response = await github.fetch(
			new Request(`${API}/app/installations/10003/access_tokens`, {
				method: 'POST',
				headers: { authorization: `Bearer ${appJwt()}`, 'user-agent': USER_AGENT },
				body: JSON.stringify({ repositories: [REPOSITORY], permissions: { contents: 'read' } }),
			}),
		)
		expect(response.status).toBe(404)
	})

	test.each([
		['a repository outside the installation owner', { repositories: ['other'], permissions: { contents: 'read' } }],
		['no repository', { repositories: [], permissions: { contents: 'read' } }],
		['write access', { repositories: [REPOSITORY], permissions: { contents: 'write' } }],
		['an extra permission', { repositories: [REPOSITORY], permissions: { contents: 'read', metadata: 'read' } }],
	])('refuses a token request for %s with 422', async (_name, body) => {
		expect((await mint(await double(), appJwt(), body)).status).toBe(422)
	})
})

describe('GitHub double: private repository reads', () => {
	test('resolves the default branch, its full ref and the sha itself to the one commit', async () => {
		const github = await double()
		const authorization = `Bearer ${await installationToken(github)}`
		for (const ref of ['main', encodeURIComponent('refs/heads/main'), COMMIT_SHA]) {
			const response = await get(github, `/repos/${OWNER}/${REPOSITORY}/commits/${ref}`, { authorization })
			expect(response.status).toBe(200)
			expect(await response.json()).toEqual({ sha: COMMIT_SHA })
		}
		expect((await get(github, `/repos/${OWNER}/${REPOSITORY}/commits/unknown`, { authorization })).status).toBe(404)
	})

	test('hides the repository without a token, and refuses an unknown or out-of-scope one', async () => {
		const github = await double()
		expect((await get(github, `/repos/${OWNER}/${REPOSITORY}/commits/main`)).status).toBe(404)
		expect((await get(github, `/repos/${OWNER}/${REPOSITORY}/commits/main`, { authorization: 'Bearer ghs_forged' })).status).toBe(401)
		const authorization = `Bearer ${await installationToken(github)}`
		expect((await get(github, '/repos/local-beta/other/commits/main', { authorization })).status).toBe(404)
	})

	test('serves the root descriptor raw at the commit', async () => {
		const github = await double()
		const authorization = `Bearer ${await installationToken(github)}`
		const response = await get(github, `/repos/${OWNER}/${REPOSITORY}/contents/zerops.yaml?ref=${COMMIT_SHA}`, {
			authorization,
			accept: 'application/vnd.github.raw+json',
		})
		expect(response.status).toBe(200)
		expect(await response.text()).toBe(DESCRIPTOR)
		const missing = await get(github, `/repos/${OWNER}/${REPOSITORY}/contents/absent.yaml?ref=${COMMIT_SHA}`, {
			authorization,
			accept: 'application/vnd.github.raw+json',
		})
		expect(missing.status).toBe(404)
	})

	test('redirects the tarball to codeload once, and codeload serves a git archive the source rewriter accepts', async () => {
		const github = await double()
		const authorization = `Bearer ${await installationToken(github)}`
		const redirect = await get(github, `/repos/${OWNER}/${REPOSITORY}/tarball/${COMMIT_SHA}`, { authorization })
		expect(redirect.status).toBe(302)
		const location = new URL(redirect.headers.get('location') ?? '')
		expect(location.origin).toBe('https://codeload.github.com')
		expect(location.pathname).toBe(`/${OWNER}/${REPOSITORY}/legacy.tar.gz/${COMMIT_SHA}`)
		const codeloadPath = `/codeload${location.pathname}${location.search}`

		expect((await get(github, codeloadPath, { authorization })).status).toBe(400)
		const second = await get(github, `/repos/${OWNER}/${REPOSITORY}/tarball/${COMMIT_SHA}`, { authorization })
		const secondLocation = new URL(second.headers.get('location') ?? '')
		const archive = await get(github, `/codeload${secondLocation.pathname}${secondLocation.search}`)
		expect(archive.status).toBe(200)
		expect((await get(github, `/codeload${secondLocation.pathname}${secondLocation.search}`)).status).toBe(404)

		const rewrite = createTarRewrite({ commitSha: COMMIT_SHA, descriptorSha256: createHash('sha256').update(DESCRIPTOR).digest('hex') })
		const body = archive.body
		if (body === null) throw new Error('no archive body')
		await body.pipeThrough(new DecompressionStream('gzip')).pipeThrough(rewrite.transform).pipeTo(new WritableStream())
		expect(await rewrite.completed).toMatchObject({ commitSha: COMMIT_SHA, entryCount: 2 })
	})
})

describe('GitHub double: notes fixture', () => {
	test('reads the notes tree without what its .gitignore keeps out of Git', async () => {
		const files = await readRepositoryFiles(LOCAL_NOTES_REPOSITORY.root)
		const paths = files.map((file) => file.path)
		expect(paths).toContain('zerops.yaml')
		expect(paths).toContain('src/server.ts')
		expect(paths.some((path) => path.startsWith('node_modules/') || path === '.env' || path === 'fabrika.manifest.json')).toBe(false)
	})
})
