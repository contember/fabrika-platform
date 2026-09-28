import { randomBytes } from 'node:crypto'
import type { GitHubDoubleAppRecord } from './fixture'
import { gitArchiveTarball, type RepositoryFile } from './tarball'

/** Codeload requests reach the double under this path prefix; the source's transport maps the origin onto it. */
export const GITHUB_DOUBLE_CODELOAD_PREFIX = '/codeload'
export const GITHUB_API_ORIGIN = 'https://api.github.com'
export const GITHUB_CODELOAD_ORIGIN = 'https://codeload.github.com'

const RAW_ACCEPT = 'application/vnd.github.raw+json'
const INSTALLATION_TOKEN_TTL_MS = 60 * 60 * 1000
const CODELOAD_TOKEN_TTL_MS = 5 * 60 * 1000
/** GitHub refuses an App JWT that expires more than ten minutes out; `iat` may lead by clock drift only. */
const MAX_JWT_LIFETIME_SECONDS = 10 * 60
const MAX_JWT_CLOCK_DRIFT_SECONDS = 60

export interface GitHubDoubleRepository {
	readonly owner: string
	readonly name: string
	readonly defaultBranch: string
	readonly commitSha: string
	readonly files: readonly RepositoryFile[]
}

export interface GitHubDoubleOptions {
	readonly apps: readonly GitHubDoubleAppRecord[]
	/** Every repository is private: nothing is readable without an installation token that names it. */
	readonly repositories: readonly GitHubDoubleRepository[]
	readonly now?: () => number
}

export interface GitHubDouble {
	fetch(request: Request): Promise<Response>
}

interface App {
	readonly appId: string
	readonly publicKey: CryptoKey
	readonly installations: ReadonlyMap<number, string>
}

interface Repository extends GitHubDoubleRepository {
	readonly tarball: Uint8Array<ArrayBuffer>
	readonly byPath: ReadonlyMap<string, Uint8Array<ArrayBuffer>>
}

interface InstallationToken {
	readonly owner: string
	readonly repositories: ReadonlySet<string>
	readonly expiresAt: number
}

interface CodeloadToken {
	readonly repository: Repository
	readonly expiresAt: number
}

/**
 * The slice of GitHub the source service uses on the keyed path: an App JWT exchanged for an installation
 * token, a ref resolved to a commit, the root descriptor read raw, and the tarball redirect to codeload.
 * It checks what GitHub checks — the JWT signature against the App's own public key, the installation's
 * owner, the token's repository scope — so a local deploy cannot pass on a credential GitHub would refuse.
 */
export async function createGitHubDouble(options: GitHubDoubleOptions): Promise<GitHubDouble> {
	const now = options.now ?? Date.now
	const apps = new Map<string, App>()
	for (const record of options.apps) {
		apps.set(record.appId, {
			appId: record.appId,
			publicKey: await crypto.subtle.importKey(
				'spki',
				Buffer.from(record.publicKey, 'base64'),
				{ name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
				false,
				['verify'],
			),
			installations: new Map(record.installations.map((installation) => [installation.id, installation.owner.toLowerCase()])),
		})
	}
	const repositories = new Map<string, Repository>()
	for (const repository of options.repositories) {
		repositories.set(repositoryKey(repository.owner, repository.name), {
			...repository,
			tarball: gitArchiveTarball({
				prefix: `${repository.owner}-${repository.name}-${repository.commitSha.slice(0, 7)}/`,
				commitSha: repository.commitSha,
				mtimeSeconds: 1_700_000_000,
				files: repository.files,
			}),
			byPath: new Map(repository.files.map((file) => [file.path, file.contents])),
		})
	}
	const installationTokens = new Map<string, InstallationToken>()
	const codeloadTokens = new Map<string, CodeloadToken>()

	const verifyAppJwt = async (authorization: string | null): Promise<App | undefined> => {
		const jwt = bearer(authorization)
		const parts = jwt?.split('.')
		if (parts === undefined || parts.length !== 3) return undefined
		const [encodedHeader = '', encodedPayload = '', encodedSignature = ''] = parts
		const header = decodeJson(encodedHeader)
		const payload = decodeJson(encodedPayload)
		const issuer = field(payload, 'iss')
		const issuedAt = field(payload, 'iat')
		const expiresAt = field(payload, 'exp')
		if (field(header, 'alg') !== 'RS256' || typeof issuer !== 'string' || typeof issuedAt !== 'number' || typeof expiresAt !== 'number') {
			return undefined
		}
		const app = apps.get(issuer)
		if (app === undefined) return undefined
		const valid = await crypto.subtle.verify(
			'RSASSA-PKCS1-v1_5',
			app.publicKey,
			Buffer.from(encodedSignature, 'base64url'),
			new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`),
		)
		const nowSeconds = Math.floor(now() / 1000)
		if (
			!valid || issuedAt > nowSeconds + MAX_JWT_CLOCK_DRIFT_SECONDS || expiresAt <= nowSeconds
			|| expiresAt > nowSeconds + MAX_JWT_LIFETIME_SECONDS + MAX_JWT_CLOCK_DRIFT_SECONDS
		) {
			return undefined
		}
		return app
	}

	const mintInstallationToken = async (request: Request, installationId: number): Promise<Response> => {
		const app = await verifyAppJwt(request.headers.get('authorization'))
		if (app === undefined) return githubError(401, 'A JSON web token could not be decoded')
		const owner = app.installations.get(installationId)
		if (owner === undefined) return githubError(404, 'Not Found')
		const body = await request.json().catch(() => undefined)
		const requested = field(body, 'repositories')
		const names = Array.isArray(requested) ? requested.filter((name) => typeof name === 'string') : []
		const permissions = field(body, 'permissions')
		if (
			names.length === 0 || !Array.isArray(requested) || names.length !== requested.length
			|| !names.every((name) => repositories.has(repositoryKey(owner, name)))
			|| typeof permissions !== 'object' || permissions === null || Object.keys(permissions).length !== 1
			|| field(permissions, 'contents') !== 'read'
		) {
			return githubError(422, 'The permissions or repositories requested are not granted to this installation.')
		}
		const token = `ghs_${randomBytes(24).toString('hex')}`
		const expiresAt = now() + INSTALLATION_TOKEN_TTL_MS
		installationTokens.set(token, { owner, repositories: new Set(names.map((name) => name.toLowerCase())), expiresAt })
		return Response.json({
			token,
			expires_at: new Date(expiresAt).toISOString(),
			permissions: { contents: 'read' },
			repository_selection: 'selected',
		}, { status: 201 })
	}

	/** A private repository is invisible — GitHub answers 404, not 403 — to a caller whose token does not name it. */
	const readableRepository = (request: Request, owner: string, name: string): Repository | Response => {
		const repository = repositories.get(repositoryKey(owner, name))
		const token = bearer(request.headers.get('authorization'))
		if (token === undefined) return githubError(404, 'Not Found')
		const grant = installationTokens.get(token)
		if (grant === undefined || grant.expiresAt <= now()) return githubError(401, 'Bad credentials')
		if (repository === undefined || grant.owner !== owner.toLowerCase() || !grant.repositories.has(name.toLowerCase())) {
			return githubError(404, 'Not Found')
		}
		return repository
	}

	const commitFor = (repository: Repository, ref: string): string | undefined =>
		[repository.commitSha, repository.defaultBranch, `heads/${repository.defaultBranch}`, `refs/heads/${repository.defaultBranch}`]
				.includes(ref)
			? repository.commitSha
			: undefined

	const serveApi = async (request: Request, segments: readonly string[], url: URL): Promise<Response> => {
		if (!request.headers.get('user-agent')) {
			return githubError(403, 'Request forbidden by administrative rules. Please make sure your request has a User-Agent header')
		}
		const [first, second, third, fourth, fifth, ...rest] = segments
		if (request.method === 'POST' && first === 'app' && second === 'installations' && fourth === 'access_tokens' && fifth === undefined) {
			const installationId = Number(third)
			if (!Number.isSafeInteger(installationId) || installationId <= 0) return githubError(404, 'Not Found')
			return await mintInstallationToken(request, installationId)
		}
		if (request.method !== 'GET' || first !== 'repos' || second === undefined || third === undefined) {
			return githubError(404, 'Not Found')
		}
		const repository = readableRepository(request, second, third)
		if (repository instanceof Response) return repository
		const remainder = [fifth, ...rest].filter((segment) => segment !== undefined).join('/')
		if (fourth === 'commits' && remainder !== '') {
			const sha = commitFor(repository, remainder)
			return sha === undefined ? githubError(404, 'Not Found') : Response.json({ sha })
		}
		if (fourth === 'contents' && remainder !== '') {
			if (request.headers.get('accept') !== RAW_ACCEPT) return githubError(415, 'The double serves repository contents raw only')
			const sha = commitFor(repository, url.searchParams.get('ref') ?? repository.defaultBranch)
			const contents = sha === undefined ? undefined : repository.byPath.get(remainder)
			if (contents === undefined) return githubError(404, 'Not Found')
			return new Response(contents, { headers: { 'content-type': 'application/vnd.github.raw' } })
		}
		if (fourth === 'tarball' && remainder !== '') {
			const sha = commitFor(repository, remainder)
			if (sha === undefined) return githubError(404, 'Not Found')
			const token = randomBytes(24).toString('base64url')
			codeloadTokens.set(token, { repository, expiresAt: now() + CODELOAD_TOKEN_TTL_MS })
			const location = `${GITHUB_CODELOAD_ORIGIN}/${repository.owner}/${repository.name}/legacy.tar.gz/${sha}?token=${token}`
			return new Response(null, { status: 302, headers: { location } })
		}
		return githubError(404, 'Not Found')
	}

	/** Codeload authorizes by the redirect's own query token and must never receive the installation token. */
	const serveCodeload = (request: Request, segments: readonly string[], url: URL): Response => {
		const [owner, name, kind, sha, extra] = segments
		const token = url.searchParams.get('token')
		const grant = token === null ? undefined : codeloadTokens.get(token)
		if (token !== null) codeloadTokens.delete(token)
		if (request.headers.has('authorization')) return githubError(400, 'codeload does not accept an Authorization header')
		if (
			request.method !== 'GET' || grant === undefined || grant.expiresAt <= now() || kind !== 'legacy.tar.gz' || extra !== undefined
			|| owner !== grant.repository.owner || name !== grant.repository.name || sha !== grant.repository.commitSha
		) {
			return githubError(404, 'Not Found')
		}
		return new Response(grant.repository.tarball, { headers: { 'content-type': 'application/x-gzip' } })
	}

	return {
		async fetch(request: Request): Promise<Response> {
			const url = new URL(request.url)
			if (url.pathname === '/healthz') return Response.json({ status: 'ok' })
			let segments: string[]
			try {
				segments = url.pathname.split('/').slice(1).map((segment) => decodeURIComponent(segment))
			} catch {
				return githubError(400, 'Bad Request')
			}
			if (`/${segments[0]}` === GITHUB_DOUBLE_CODELOAD_PREFIX) return serveCodeload(request, segments.slice(1), url)
			return await serveApi(request, segments, url)
		},
	}
}

function repositoryKey(owner: string, name: string): string {
	return `${owner.toLowerCase()}/${name.toLowerCase()}`
}

function bearer(authorization: string | null): string | undefined {
	return authorization?.startsWith('Bearer ') === true ? authorization.slice('Bearer '.length) : undefined
}

function decodeJson(segment: string): unknown {
	try {
		return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
	} catch {
		return undefined
	}
}

function field(value: unknown, key: string): unknown {
	return typeof value === 'object' && value !== null && key in value ? Reflect.get(value, key) : undefined
}

function githubError(status: number, message: string): Response {
	return Response.json({ message, documentation_url: 'https://docs.github.com/rest' }, { status })
}
