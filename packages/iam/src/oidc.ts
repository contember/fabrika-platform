/**
 * Generic OIDC relying-party client. IAM federates login to ANY OpenID Connect provider —
 * Google, Auth0, Okta, Keycloak, Microsoft Entra, … — configured purely by env: an `issuer` URL plus
 * a client id/secret. Endpoints are not hardcoded; they come from the provider's discovery document
 * (`${issuer}/.well-known/openid-configuration`), so swapping IdP is a config change, not a code one.
 *
 *   1. `authorizationUrl()` — where the browser logs in (authorization-code + PKCE + state).
 *   2. `exchangeCode()`     — swap the returned code (+ PKCE verifier) for an id_token.
 *   3. `verifyIdToken()`    — verify it (signature via the discovered JWKS, issuer, audience, the
 *                             claims the installation requires) and read `sub` + `email`.
 *
 * The discovery document and the JWKS resolver are injectable (the same seam `JwtValidator` uses),
 * so tests run the real protocol logic against a local key with no network. The HTTP route wiring
 * (cookies, redirects) lives in the `auth` handlers; this module is the protocol.
 */

import type { OidcRequiredClaims } from '@fabrika/auth-core'
import { createRemoteJWKSet, errors, type JWTPayload, jwtVerify, type JWTVerifyGetKey } from 'jose'
import { z } from 'zod'
import { describeError } from './log'

const tokenResponseSchema = z.object({ id_token: z.string() })
const tokenErrorSchema = z.object({ error: z.string() })
const identitySchema = z.object({
	sub: z.string(),
	email: z.string(),
	email_verified: z.union([z.boolean(), z.enum(['true', 'false']).transform((value) => value === 'true')]).optional().catch(undefined),
})
const metadataSchema = z.object({
	issuer: z.string(),
	authorization_endpoint: z.string(),
	token_endpoint: z.string(),
	jwks_uri: z.string(),
	prompt_values_supported: z.array(z.string()).optional().catch(undefined),
}).transform((value) => ({
	issuer: value.issuer,
	authorizationEndpoint: value.authorization_endpoint,
	tokenEndpoint: value.token_endpoint,
	jwksUri: value.jwks_uri,
	...(value.prompt_values_supported === undefined ? {} : { promptValuesSupported: value.prompt_values_supported }),
}))

/** OIDC Core's `prompt` that asks the provider which account to sign in; IAM's sign-in takes it after a sign-out. */
export const SELECT_ACCOUNT_PROMPT = 'select_account'

/**
 * The `prompt` that lets the person choose the account at the provider: `select_account`, or `login` where the provider's
 * discovery lists it without `select_account` (Keycloak ignores `select_account`); none where the list names neither.
 */
export function accountChoicePrompt(supported: readonly string[] | undefined): string | null {
	if (supported === undefined || supported.includes(SELECT_ACCOUNT_PROMPT)) return SELECT_ACCOUNT_PROMPT
	return supported.includes('login') ? 'login' : null
}

export interface OidcConfig {
	/** The provider's issuer URL — the discovery base AND the `iss` an id_token must carry. */
	issuer: string
	clientId: string
	clientSecret: string
	/** Absolute callback URL — `${ISSUER}/auth/callback`. Must be registered with the provider. */
	redirectUri: string
	/** Space-separated scopes; defaults to `openid email profile` when empty. `openid` + `email` are required. */
	scopes: string
	/** Reject a login whose `email_verified` is not true. Default true; an IdP that omits the claim needs false. */
	requireVerifiedEmail: boolean
	/** Claims the verified id_token must carry, each equal to one of its values (`OIDC_REQUIRED_CLAIMS`); empty for none. */
	requiredClaims: OidcRequiredClaims
}

/** The verified upstream identity we resolve a principal from. */
export interface OidcIdentity {
	/** The IdP `sub` — the stable upstream subject, stored as the principal's `external_id`. */
	sub: string
	email: string
}

/**
 * What an id_token proved: an identity, or why it is refused. `claim_mismatch` is a valid token of another organization;
 * `unavailable` a token nobody could check, because the provider's keys did not come. `detail` is for the log only and
 * quotes nothing of the token.
 */
export type IdTokenVerification =
	| { readonly ok: true; readonly identity: OidcIdentity }
	| { readonly ok: false; readonly reason: 'claim_mismatch' }
	| { readonly ok: false; readonly reason: 'invalid' | 'unavailable'; readonly detail: string }

const invalid = (detail: string): IdTokenVerification => ({ ok: false, reason: 'invalid', detail })

/** How long the provider may take over one answer. Without a bound a person would watch a blank page until the runtime gave up. */
const PROVIDER_TIMEOUT_MS = 10_000

/**
 * The provider did not do its part. The message is safe to log: no code, token or secret is in it, and of the provider's
 * own answer only the issuer its discovery document names, which tells an operator what to configure.
 */
export class OidcProviderError extends Error {
	override readonly name = 'OidcProviderError'

	constructor(
		message: string,
		/** It did not answer, or answered that it cannot now: trying again may help. Otherwise it answered, and wrongly. */
		readonly unavailable: boolean,
	) {
		super(message)
	}
}

/** The error codes of OAuth 2.0 and OpenID Connect. Whoever writes the callback's URL writes its `error`, so only these reach a log. */
const PROVIDER_ERROR_CODES: ReadonlySet<string> = new Set([
	'access_denied',
	'account_selection_required',
	'consent_required',
	'interaction_required',
	'invalid_client',
	'invalid_grant',
	'invalid_request',
	'invalid_scope',
	'login_required',
	'server_error',
	'temporarily_unavailable',
	'unauthorized_client',
	'unsupported_grant_type',
	'unsupported_response_type',
])

/** `code` when it is one the standards define, else words that quote nothing. */
export function providerErrorCode(code: string): string {
	return PROVIDER_ERROR_CODES.has(code) ? code : 'a code no standard defines'
}

/** The subset of the OIDC discovery document IAM needs. */
export interface OidcMetadata {
	issuer: string
	authorizationEndpoint: string
	tokenEndpoint: string
	jwksUri: string
	/** `prompt_values_supported`, when the provider publishes it. */
	promptValuesSupported?: readonly string[]
}

/** Injectable seams for tests: a fixed discovery doc and/or a local JWKS resolver (no network). */
export interface OidcDeps {
	metadata?: OidcMetadata
	jwks?: JWTVerifyGetKey
	timeoutMs?: number
}

// ── PKCE ────────────────────────────────────────────────────────────────────────

/** URL-safe base64 of raw bytes (no padding) — the PKCE encoding. */
function base64url(bytes: Uint8Array): string {
	let binary = ''
	for (const b of bytes) {
		binary += String.fromCharCode(b)
	}
	return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

/** A random URL-safe token (default 32 bytes / 256 bits) — PKCE verifier, state nonce, session id. */
export function randomToken(bytes = 32): string {
	const buf = new Uint8Array(bytes)
	crypto.getRandomValues(buf)
	return base64url(buf)
}

/** Generate a PKCE pair: a high-entropy `verifier` and its S256 `challenge`. */
export async function generatePkce(): Promise<{ verifier: string; challenge: string }> {
	const verifier = randomToken(32)
	return { verifier, challenge: await pkceChallenge(verifier) }
}

/** Derive an S256 challenge from a browser-held verifier. */
export async function pkceChallenge(verifier: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
	return base64url(new Uint8Array(digest))
}

// ── The client ───────────────────────────────────────────────────────────────────

export class OidcClient {
	constructor(
		private readonly config: OidcConfig,
		private readonly deps: OidcDeps = {},
	) {}

	/** The claims every id_token must carry (`OIDC_REQUIRED_CLAIMS`); empty for none. */
	get requiredClaims(): OidcRequiredClaims {
		return this.config.requiredClaims
	}

	/**
	 * Where to send the browser to log in. `state` is the CSRF token; `codeChallenge` is the PKCE S256; `chooseAccount`
	 * asks the provider which account, not to sign its current session in again. Throws `OidcProviderError` when discovery fails.
	 */
	async authorizationUrl(params: { state: string; codeChallenge: string; chooseAccount?: boolean }): Promise<string> {
		const meta = await this.metadata()
		const url = new URL(meta.authorizationEndpoint)
		url.searchParams.set('client_id', this.config.clientId)
		url.searchParams.set('redirect_uri', this.config.redirectUri)
		url.searchParams.set('response_type', 'code')
		url.searchParams.set('scope', this.scopes())
		url.searchParams.set('state', params.state)
		url.searchParams.set('code_challenge', params.codeChallenge)
		url.searchParams.set('code_challenge_method', 'S256')
		const prompt = params.chooseAccount === true ? accountChoicePrompt(meta.promptValuesSupported) : null
		if (prompt !== null) url.searchParams.set('prompt', prompt)
		// Google's `hd` parameter offers the accounts of one organization. A hint for the person only: the check is
		// `verifyIdToken`'s, on the token.
		const [hostedDomain, ...others] = this.config.requiredClaims.get(HOSTED_DOMAIN_CLAIM) ?? []
		if (hostedDomain !== undefined && others.length === 0) url.searchParams.set(HOSTED_DOMAIN_CLAIM, hostedDomain)
		return url.toString()
	}

	/**
	 * Exchange an authorization `code` (+ the PKCE `verifier`) for an id_token at the provider's
	 * token endpoint. Returns the raw id_token; any failure throws `OidcProviderError`.
	 */
	async exchangeCode(code: string, codeVerifier: string): Promise<string> {
		const meta = await this.metadata()
		const { response, json } = await this.ask('token endpoint', meta.tokenEndpoint, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: this.tokenRequestBody(code, codeVerifier).toString(),
			// The body holds the client secret: a followed 307/308 would send it again to wherever it points.
			redirect: 'manual',
		})
		if (!response.ok) {
			const refusal = tokenErrorSchema.safeParse(json)
			throw new OidcProviderError(
				`the token endpoint answered ${response.status}${refusal.success ? `: ${providerErrorCode(refusal.data.error)}` : ''}`,
				answersLater(response.status),
			)
		}
		const parsed = tokenResponseSchema.safeParse(json)
		if (!parsed.success) throw new OidcProviderError('the token endpoint answered without an id_token', false)
		return parsed.data.id_token
	}

	/** One request to the provider, whole answer included, within the time limit. A body that is not JSON reads as null. */
	private async ask(what: string, url: string, init: RequestInit): Promise<{ response: Response; json: unknown }> {
		let response: Response
		let body: string
		try {
			response = await fetch(url, { ...init, signal: AbortSignal.timeout(this.timeoutMs) })
			body = await response.text()
		} catch (error) {
			throw new OidcProviderError(`the ${what} did not answer: ${describeError(error)}`, true)
		}
		return { response, json: parseJson(body) }
	}

	/** The x-www-form-urlencoded body for the code→token exchange (separated so it's unit-testable). */
	tokenRequestBody(code: string, codeVerifier: string): URLSearchParams {
		return new URLSearchParams({
			grant_type: 'authorization_code',
			code,
			client_id: this.config.clientId,
			client_secret: this.config.clientSecret,
			redirect_uri: this.config.redirectUri,
			code_verifier: codeVerifier,
		})
	}

	/**
	 * Verify an id_token (signature against the discovered JWKS, issuer, audience) and extract the
	 * identity. Honors `requireVerifiedEmail` and `requiredClaims`. Answers why it refuses — never throws.
	 */
	async verifyIdToken(idToken: string): Promise<IdTokenVerification> {
		let meta: OidcMetadata
		try {
			meta = await this.metadata()
		} catch (error) {
			return { ok: false, reason: 'unavailable', detail: describeError(error) }
		}
		let payload: JWTPayload
		try {
			const result = await jwtVerify(idToken, reachableKeys(this.jwksResolver(meta)), {
				issuer: meta.issuer,
				audience: this.config.clientId,
			})
			payload = result.payload
		} catch (error) {
			return error instanceof OidcProviderError
				? { ok: false, reason: 'unavailable', detail: error.message }
				: invalid(tokenProblem(error))
		}
		const identity = identitySchema.safeParse(payload)
		if (!identity.success) {
			return invalid('the id_token carries no "sub" or no "email"')
		}
		const { sub, email, email_verified: verified } = identity.data
		// require=true → must be explicitly verified; require=false → only an EXPLICIT false is refused.
		if (this.config.requireVerifiedEmail ? verified !== true : verified === false) {
			return invalid('the id_token does not say that the e-mail address is verified')
		}
		if (!carriesClaims(payload, this.config.requiredClaims)) {
			return { ok: false, reason: 'claim_mismatch' }
		}
		return { ok: true, identity: { sub, email } }
	}

	private get timeoutMs(): number {
		return this.deps.timeoutMs ?? PROVIDER_TIMEOUT_MS
	}

	private scopes(): string {
		return this.config.scopes.trim() === '' ? 'openid email profile' : this.config.scopes
	}

	/** The provider's discovery metadata — injected (tests), else fetched once per isolate and cached. */
	async metadata(): Promise<OidcMetadata> {
		if (this.deps.metadata) {
			return this.deps.metadata
		}
		const now = Date.now() / 1000
		const cached = metadataCache.get(this.config.issuer)
		if (cached && cached.expiresAt > now) {
			return cached.metadata
		}
		const url = `${this.config.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`
		// Never follow a redirect: the document picks the endpoint that receives the client secret and the
		// keys that vouch for identities, and the issuer check below cannot tell an echoed issuer apart.
		const { response, json } = await this.ask('discovery document', url, { redirect: 'manual' })
		if (!response.ok) {
			throw new OidcProviderError(discoveryFailure(this.config.issuer, url, response), answersLater(response.status))
		}
		const metadata = parseMetadata(json)
		if (!metadata) {
			throw new OidcProviderError(`OIDC discovery document at ${url} is missing required fields`, false)
		}
		// Per the OIDC spec the document's issuer MUST equal the issuer used to fetch it (anti-spoofing).
		if (metadata.issuer !== this.config.issuer) {
			throw new OidcProviderError(`OIDC issuer mismatch: configured ${this.config.issuer}, discovered ${metadata.issuer}`, false)
		}
		metadataCache.set(this.config.issuer, { metadata, expiresAt: now + METADATA_TTL_SECONDS })
		return metadata
	}

	private jwksResolver(meta: OidcMetadata): JWTVerifyGetKey {
		if (this.deps.jwks) {
			return this.deps.jwks
		}
		let resolver = jwksResolvers.get(meta.jwksUri)
		if (!resolver) {
			resolver = createRemoteJWKSet(new URL(meta.jwksUri), { timeoutDuration: this.timeoutMs })
			jwksResolvers.set(meta.jwksUri, resolver)
		}
		return resolver
	}
}

/** Whether a status says "not now" rather than "no". */
function answersLater(status: number): boolean {
	return status >= 500 || status === 429
}

function parseJson(body: string): unknown {
	try {
		return JSON.parse(body)
	} catch {
		return null
	}
}

/** Why a token did not verify: jose's fixed code and the claim it checked. Its message may quote a name out of the token's header. */
function tokenProblem(error: unknown): string {
	if (error instanceof errors.JWTClaimValidationFailed) return `${error.code} (${error.claim})`
	return error instanceof errors.JOSEError ? error.code : 'the id_token could not be verified'
}

/**
 * The same keys, telling a token that names none of them (the token is wrong) from a key set that could not be read (the
 * provider is out of reach), which `jwtVerify` alone reports alike.
 */
function reachableKeys(keys: JWTVerifyGetKey): JWTVerifyGetKey {
	return async (header, token) => {
		try {
			return await keys(header, token)
		} catch (error) {
			const wrongToken = error instanceof errors.JWKSNoMatchingKey || error instanceof errors.JWKSMultipleMatchingKeys
				|| error instanceof errors.JOSENotSupported
			if (wrongToken) throw error
			throw new OidcProviderError(`the provider's keys could not be read: ${describeError(error)}`, true)
		}
	}
}

/** Google's claim of the organization an account belongs to, and the parameter that offers only its accounts. */
const HOSTED_DOMAIN_CLAIM = 'hd'

/** Whether every required claim is a string equal to one of its values. Compared exactly: a list, a number or another case is none. */
function carriesClaims(payload: JWTPayload, required: OidcRequiredClaims): boolean {
	return [...required].every(([claim, allowed]) => {
		const value = payload[claim]
		return typeof value === 'string' && allowed.includes(value)
	})
}

/**
 * Why discovery failed. A redirect names only the origin it points to, never its path or query, and says what to change:
 * the issuer must be the URL whose own discovery document answers.
 */
function discoveryFailure(issuer: string, url: string, response: Response): string {
	if (response.type !== 'opaqueredirect' && (response.status < 300 || response.status >= 400)) {
		return `OIDC discovery failed for ${issuer}: ${response.status}`
	}
	const location = response.headers.get('location')
	const target = location !== null && URL.canParse(location, url) ? ` to ${new URL(location, url).origin}` : ''
	return `OIDC discovery failed for ${issuer}: ${response.status}, a redirect${target}, which is not followed; `
		+ 'configure the issuer exactly as the provider publishes it, so its /.well-known/openid-configuration answers directly'
}

// ── Discovery + JWKS caches (per isolate) ──────────────────────────────────────────

const METADATA_TTL_SECONDS = 3600
const metadataCache = new Map<string, { metadata: OidcMetadata; expiresAt: number }>()
/** One remote JWKS resolver per jwks_uri (jose caches the fetched keys on it). */
const jwksResolvers = new Map<string, JWTVerifyGetKey>()

function parseMetadata(doc: unknown): OidcMetadata | null {
	const parsed = metadataSchema.safeParse(doc)
	return parsed.success ? parsed.data : null
}
