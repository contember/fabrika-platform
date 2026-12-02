import { z } from 'zod'
import { GitHubUserAuthorizationError } from './errors'
import { base64, base64url, utf8 } from './signing'
import { createCancellation, GITHUB_ACCEPT, GITHUB_API_VERSION, GITHUB_USER_AGENT, readBoundedJson } from './transport'
import type { GitHubUser, GitHubUserAuthorizationOptions } from './types'
import { CLIENT_ID_PATTERN, hasAsciiControl, isClientSecret, isHttpsUrl } from './validation'

const AUTHORIZE_URL = 'https://github.com/login/oauth/authorize'
const ACCESS_TOKEN_URL = 'https://github.com/login/oauth/access_token'
const API_BASE_URL = 'https://api.github.com'
const DEFAULT_TIMEOUT_MS = 15_000
const MAX_TIMEOUT_MS = 30_000
const MAX_REDIRECT_URI_LENGTH = 2048
const PKCE_VERIFIER_BYTES = 32
const STATE_PATTERN = /^[A-Za-z0-9._~-]{1,256}$/
const CODE_PATTERN = /^[A-Za-z0-9_-]{1,256}$/
// RFC 7636 section 4.1 and 4.2: the verifier's alphabet and length; an S256 challenge is 32 bytes in base64url.
const CODE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/
const CODE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/
const LOGIN_PATTERN = /^[A-Za-z0-9-]{1,39}$/
/** The OAuth errors that say the App's own client credentials were refused; any other refusal is the code's. */
const CLIENT_ERRORS: ReadonlySet<string> = new Set(['incorrect_client_credentials', 'invalid_client', 'unauthorized_client'])

const tokenSchema = z.string().min(1).max(4096).refine((token) => !/\s/.test(token) && !hasAsciiControl(token))
const accessTokenResponseSchema = z.union([
	z.object({ error: z.string().min(1).max(200) }),
	z.object({ access_token: tokenSchema, token_type: z.string().regex(/^bearer$/i) }),
])
const userSchema = z.object({
	id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
	login: z.string().regex(LOGIN_PATTERN),
	type: z.string().min(1).max(50),
})

export interface GitHubUserAuthorizationUrlInput {
	readonly clientId: string
	readonly redirectUri: string
	readonly state: string
	readonly codeChallenge: string
}

export interface GitHubUserCodeExchange {
	readonly clientId: string
	readonly clientSecret: string
	readonly code: string
	readonly redirectUri: string
	readonly codeVerifier: string
}

export interface GitHubUserTokenRevocation {
	readonly clientId: string
	readonly clientSecret: string
	readonly token: string
}

export interface PkcePair {
	readonly verifier: string
	readonly challenge: string
}

/** The URL that sends a person to GitHub to authorize the App; GitHub returns them to `redirectUri` with `code` and `state`. */
export function gitHubUserAuthorizationUrl(input: GitHubUserAuthorizationUrlInput): string {
	validateClientId(input.clientId)
	validateRedirectUri(input.redirectUri)
	if (!STATE_PATTERN.test(input.state)) throw new Error('GitHub user authorization state is invalid')
	if (!CODE_CHALLENGE_PATTERN.test(input.codeChallenge)) throw new Error('GitHub user authorization code challenge is invalid')
	const query = new URLSearchParams({
		client_id: input.clientId,
		redirect_uri: input.redirectUri,
		state: input.state,
		code_challenge: input.codeChallenge,
		code_challenge_method: 'S256',
		allow_signup: 'false',
	})
	return `${AUTHORIZE_URL}?${query.toString()}`
}

/** A PKCE verifier of 32 random bytes and its S256 challenge (RFC 7636). */
export async function createPkcePair(
	randomBytes: (length: number) => Uint8Array = (length) => crypto.getRandomValues(new Uint8Array(length)),
): Promise<PkcePair> {
	const bytes = randomBytes(PKCE_VERIFIER_BYTES)
	if (bytes.byteLength !== PKCE_VERIFIER_BYTES) throw new Error('PKCE random source returned the wrong length')
	const verifier = base64url(bytes)
	return { verifier, challenge: await pkceChallenge(verifier) }
}

/** The S256 challenge of a PKCE verifier: base64url(SHA-256(verifier)). */
export async function pkceChallenge(verifier: string): Promise<string> {
	if (!CODE_VERIFIER_PATTERN.test(verifier)) throw new Error('PKCE code verifier is invalid')
	return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(verifier))))
}

/** Exchange a user authorization code for a user access token. */
export async function exchangeGitHubUserCode(input: GitHubUserCodeExchange, options: GitHubUserAuthorizationOptions = {}): Promise<string> {
	validateClientId(input.clientId)
	validateClientSecret(input.clientSecret)
	validateRedirectUri(input.redirectUri)
	if (!CODE_PATTERN.test(input.code)) throw new Error('GitHub user authorization code is invalid')
	if (!CODE_VERIFIER_PATTERN.test(input.codeVerifier)) throw new Error('PKCE code verifier is invalid')
	return request(
		ACCESS_TOKEN_URL,
		{
			method: 'POST',
			headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': GITHUB_USER_AGENT },
			body: JSON.stringify({
				client_id: input.clientId,
				client_secret: input.clientSecret,
				code: input.code,
				redirect_uri: input.redirectUri,
				code_verifier: input.codeVerifier,
			}),
		},
		options,
		async (response, cancellation) => {
			if (!response.ok) throw unavailable(response)
			// GitHub answers a refused exchange with a 200 that names an OAuth error.
			const result = accessTokenResponseSchema.safeParse(await readBoundedJson(response, cancellation))
			if (!result.success) throw new GitHubUserAuthorizationError('unavailable')
			if ('error' in result.data) {
				throw new GitHubUserAuthorizationError(CLIENT_ERRORS.has(result.data.error) ? 'client_rejected' : 'code_rejected')
			}
			return result.data.access_token
		},
	)
}

/** Read the person a user access token belongs to. */
export async function readGitHubUser(token: string, options: GitHubUserAuthorizationOptions = {}): Promise<GitHubUser> {
	validateToken(token)
	return request(
		`${API_BASE_URL}/user`,
		{
			method: 'GET',
			headers: { ...apiHeaders(), authorization: `Bearer ${token}` },
		},
		options,
		async (response, cancellation) => {
			if (!response.ok) throw unavailable(response)
			const result = userSchema.safeParse(await readBoundedJson(response, cancellation))
			if (!result.success) throw new GitHubUserAuthorizationError('unavailable')
			const { id, login, type } = result.data
			return { id, login, type }
		},
	)
}

/** Revoke a user access token; callers treat a failure as best effort. */
export async function revokeGitHubUserToken(input: GitHubUserTokenRevocation, options: GitHubUserAuthorizationOptions = {}): Promise<void> {
	validateClientId(input.clientId)
	validateClientSecret(input.clientSecret)
	validateToken(input.token)
	return request(
		`${API_BASE_URL}/applications/${input.clientId}/token`,
		{
			method: 'DELETE',
			headers: {
				...apiHeaders(),
				authorization: `Basic ${base64(utf8(`${input.clientId}:${input.clientSecret}`))}`,
				'content-type': 'application/json',
			},
			body: JSON.stringify({ access_token: input.token }),
		},
		options,
		(response) => {
			void response.body?.cancel().catch(() => {})
			if (response.status !== 204) throw new GitHubUserAuthorizationError('unavailable')
			return Promise.resolve()
		},
	)
}

type RequestCancellation = ReturnType<typeof createCancellation>

/** One credentialed request with its own deadline; every failure but the caller's abort is a `GitHubUserAuthorizationError`. */
async function request<T>(
	url: string,
	init: RequestInit,
	options: GitHubUserAuthorizationOptions,
	handle: (response: Response, cancellation: RequestCancellation) => Promise<T>,
): Promise<T> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
	if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
		throw new Error('GitHub user authorization timeout is invalid')
	}
	const fetchImplementation = options.fetch ?? fetch
	const cancellation = createCancellation(options.signal, timeoutMs)
	try {
		cancellation.throwIfCancelled()
		let response: Response
		try {
			// Workers refuse `redirect: 'error'`; a redirect is a response that is not `ok` and fails in `handle`.
			response = await fetchImplementation(url, { ...init, redirect: 'manual', signal: cancellation.signal })
		} catch {
			cancellation.throwIfCancelled()
			throw new GitHubUserAuthorizationError('unavailable')
		}
		cancellation.throwIfCancelled()
		return await handle(response, cancellation)
	} catch (error) {
		if (error instanceof GitHubUserAuthorizationError) throw error
		if (options.signal?.aborted === true) throw new DOMException('GitHub user authorization was aborted', 'AbortError')
		throw new GitHubUserAuthorizationError('unavailable')
	} finally {
		cancellation.dispose()
	}
}

function unavailable(response: Response): GitHubUserAuthorizationError {
	// An unread body holds its connection open on workerd.
	void response.body?.cancel().catch(() => {})
	return new GitHubUserAuthorizationError('unavailable')
}

function apiHeaders(): Record<string, string> {
	return { accept: GITHUB_ACCEPT, 'x-github-api-version': GITHUB_API_VERSION, 'user-agent': GITHUB_USER_AGENT }
}

function validateClientId(value: string): void {
	if (!CLIENT_ID_PATTERN.test(value)) throw new Error('GitHub App client id is invalid')
}

function validateClientSecret(value: string): void {
	if (!isClientSecret(value)) throw new Error('GitHub App client secret is invalid')
}

function validateRedirectUri(value: string): void {
	if (!isHttpsUrl(value, MAX_REDIRECT_URI_LENGTH)) throw new Error('GitHub user authorization redirect URI is invalid')
}

function validateToken(value: string): void {
	if (!tokenSchema.safeParse(value).success) throw new Error('GitHub user access token is invalid')
}
