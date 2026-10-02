/** IAM claim construction and post-verification parsing. Signing and key material stay outside this package. */

import { type AuthenticationProvenance, isNonemptyText, isOAuthResourceUri, parseAuthenticationProvenance, parseOAuthScopes } from './authentication'
import { delegationTargetsMatchPermissions, fitsDownstreamDelegationGrant, parseDelegatedPermissions } from './delegation-targets'
import { numberField, prop, stringField } from './json'
import type { ResolvedPrincipal } from './rpc'
import type { PermissionEntry, PermissionSource, PrincipalType, Scope } from './types'

// ── Names & knobs on the wire (both sides agree) ───────────────────────────────

/** Namespace reserved for browser credentials owned by IAM and the Fabrika proxy. */
export const FABRIKA_COOKIE_PREFIX = '__Host-px_'

/**
 * Long-lived opaque session id, HOST-ONLY on whichever host wrote it — IAM's own at login, an app's
 * own after the proxy redeems a handoff code
 * ([ADR-0023](../../../docs/decisions/0023-one-session-per-host.md)). Same name, different host,
 * different `sessions` row.
 *
 * `__Host-` is a browser-enforced restatement of that: the prefix makes the browser refuse the cookie
 * unless it carries `Secure`, omits `Domain` and uses `Path=/`, so a sibling host under a shared
 * registrable domain cannot plant a second cookie of this name that the real host would then send
 * alongside its own. Measured, not assumed: Chromium accepts it over plain HTTP on `*.localhost`,
 * because those origins are potentially trustworthy.
 */
export const SESSION_COOKIE = `${FABRIKA_COOKIE_PREFIX}session`
/** Prefix marking a propustka opaque credential (API key / share link), e.g. `Bearer px_<random>`. */
export const API_KEY_PREFIX = 'px_'

/** Signing algorithm propustka issues with and the SDK verifies (ECDSA P-256 — compact, ubiquitous). */
export const TOKEN_ALG = 'ES256'
export const RESOURCE_ACCESS_TOKEN_TYP = 'at+jwt'

/** Default per-app access-token lifetime. Revocation/role changes take effect within this. */
export const DEFAULT_TOKEN_TTL_SECONDS = 300
/**
 * Hard cap on a `issueJwt` passthrough token's lifetime. A passthrough JWT is NOT revocable (no
 * stored row), so its TTL is its whole security window — bounded here (24 h) regardless of request.
 */
export const MAX_PASSTHROUGH_TTL_SECONDS = 24 * 60 * 60
/**
 * The SDK refreshes an access token this many seconds BEFORE it expires, so a request never rides a
 * token that expires mid-flight. Must be < the token TTL.
 */
export const TOKEN_REFRESH_SKEW_SECONDS = 30

// ── Claim shape ───────────────────────────────────────────────────────────────

/**
 * The propustka access token. `perms` is always present (matched via `permits`); `ptype` is present
 * only when `sub` is a principal. `label` is the audit actor — the principal's label when bound, the
 * credential/jwt label otherwise (or null).
 */
export interface AccessTokenClaims {
	/** Issuer — propustka's own origin (e.g. `https://propustka.example.com`). */
	iss: string
	/** The app id this token is scoped to. The SDK REJECTS a token whose `aud` is not its app. */
	aud: string
	/** Subject id: a principal id when `ptype` is set, else the issuing credential/token id. */
	sub: string
	/** Issued-at (unix seconds). */
	iat: number
	/** Expiry (unix seconds). */
	exp: number
	/** Resolved/effective permissions; `can(action, scope?)` = `permits(perms, action, scope)`. */
	perms: PermissionEntry[]
	/** Present only when the token is bound to a principal (`sub` is that principal). */
	ptype?: PrincipalType
	/** Audit actor label — the principal's label, or the credential/jwt label, or null (anonymous). */
	label: string | null
	/** Signed app coordinate; required when aud is an OAuth resource URI. */
	app?: string
	/** Absent only on historical native tokens. Never derive this from ptype. */
	authentication?: AuthenticationProvenance
	client_id?: string
	scope?: string
	jti?: string
}

// ── Public JWKS (the SDK fetches this once, then verifies tokens locally) ───────
//
// Transport is the IAM service binding (`getJwks()` RPC), NOT a public HTTPS URL: app↔IAM is
// RPC over the binding, which never traverses the Access edge — so the SDK reaches the key set
// even while propustka's own hostname is still gated by Cloudflare Access. The Worker also
// serves the standard `/.well-known/jwks.json`, for when Access is gone. Both emit this shape.

/** A published public signing key (EC P-256 / ES256). A jose-compatible JWK subset. */
export interface PublicJwk {
	kty: string
	crv?: string
	x?: string
	y?: string
	kid?: string
	alg?: string
	use?: string
}

/** The public key set the SDK feeds to a local JWKS verifier. */
export interface Jwks {
	keys: PublicJwk[]
}

// ── Build (Worker side, pre-sign) ──────────────────────────────────────────────

export interface AccessTokenParams {
	/** Issuer (propustka origin). */
	iss: string
	/** App id this token is for (becomes `aud`). */
	app: string
	/** Subject id (becomes `sub`) — a principal id when `type` is given, else a credential/token id. */
	subject: string
	/** Principal type — omit for an anonymous credential (share link / standalone JWT). */
	type?: PrincipalType
	/** Audit actor label, or null for an unlabeled anonymous token. */
	label: string | null
	permissions: PermissionEntry[]
	issuedAt: number
	expiresAt: number
	/** Additive native issuer upgrade. Omit to preserve the historical wire shape. */
	authentication?: AuthenticationProvenance
}

/** Assemble the claim object for an access token. Pure — the caller signs the result. */
export function buildAccessClaims(params: AccessTokenParams): AccessTokenClaims {
	const claims: AccessTokenClaims = {
		iss: params.iss,
		aud: params.app,
		sub: params.subject,
		iat: params.issuedAt,
		exp: params.expiresAt,
		perms: params.permissions,
		label: params.label,
	}
	if (params.type !== undefined) {
		claims.ptype = params.type
	}
	if (params.authentication !== undefined) {
		claims.app = params.app
		claims.authentication = params.authentication
	}
	return claims
}

export type TokenAudienceProfile = { kind: 'app'; app: string } | { kind: 'resource'; app: string; resource: string }

export function parseTokenAudienceProfile(value: unknown): TokenAudienceProfile | null {
	const kind = stringField(value, 'kind')
	const app = prop(value, 'app')
	if (!isNonemptyText(app)) return null
	const fields = kind === 'app' ? ['kind', 'app'] : ['kind', 'app', 'resource']
	if (typeof value !== 'object' || value === null || Array.isArray(value) || !Object.keys(value).every((key) => fields.includes(key))) return null
	if (kind === 'app') return { kind, app }
	const resource = prop(value, 'resource')
	return kind === 'resource' && isOAuthResourceUri(resource) ? { kind, app, resource } : null
}

export interface ResourceAccessTokenParams extends AccessTokenParams {
	resource: string
	type: PrincipalType
	authentication: Extract<AuthenticationProvenance, { kind: 'oauth' | 'delegation' }>
	clientId: string
	scopes: string[]
	/** A fresh, issuer-generated unique ID for each access token, including refresh and delegation minting. */
	tokenId: string
}

export interface ResourceAccessTokenClaims extends AccessTokenClaims {
	app: string
	ptype: PrincipalType
	authentication: ResourceAccessTokenParams['authentication']
	client_id: string
	scope: string
	jti: string
}

/** Stable internal client identity for delegation originating from a native session or machine credential. */
export function nativeDelegationClientId(sourceApp: string): string {
	if (!isNonemptyText(sourceApp) || sourceApp.includes('*')) throw new Error('Invalid delegation source app')
	return `fabrika:${sourceApp}`
}

/** IAM signs this payload; a resource audience never replaces the signed app coordinate. */
export function buildResourceAccessClaims(params: ResourceAccessTokenParams): ResourceAccessTokenClaims {
	const claims = parseResourceAccessClaims({
		...buildAccessClaims(params),
		aud: params.resource,
		client_id: params.clientId,
		scope: params.scopes.join(' '),
		jti: params.tokenId,
	})
	if (claims === null) throw new Error('Invalid resource access token claims')
	return claims
}

export function parseResourceAccessClaims(value: unknown): ResourceAccessTokenClaims | null {
	const claims = parseAccessClaims(value)
	if (
		claims === null || claims.app === undefined || claims.ptype === undefined || claims.client_id === undefined || claims.scope === undefined
		|| claims.jti === undefined
		|| (claims.authentication?.kind !== 'oauth' && claims.authentication?.kind !== 'delegation')
	) return null
	return {
		...claims,
		app: claims.app,
		ptype: claims.ptype,
		authentication: claims.authentication,
		client_id: claims.client_id,
		scope: claims.scope,
		jti: claims.jti,
	}
}

export function accessClaimsAuthentication(claims: AccessTokenClaims): AuthenticationProvenance {
	return claims.authentication ?? { kind: 'legacy' }
}

export function matchesTokenAudience(claims: AccessTokenClaims, profile: TokenAudienceProfile): boolean {
	if (profile.kind === 'app') {
		return claims.aud === profile.app && (claims.app === undefined || claims.app === profile.app)
			&& claims.authentication?.kind !== 'oauth' && claims.authentication?.kind !== 'delegation'
	}
	return claims.aud === profile.resource && claims.app === profile.app
		&& (claims.authentication?.kind === 'oauth' || claims.authentication?.kind === 'delegation')
}

// ── Parse (SDK side, post-verify) ──────────────────────────────────────────────

/**
 * Narrow a verified JWT payload into typed access-token claims WITHOUT trusting its shape. jose has
 * already checked the signature, `exp`, and `aud`; this validates the custom claims structurally so
 * the SDK reads them without an `as` cast. Returns null on any malformed claim shape.
 */
export function parseAccessClaims(payload: unknown): AccessTokenClaims | null {
	const iss = stringField(payload, 'iss')
	const aud = stringField(payload, 'aud')
	const sub = stringField(payload, 'sub')
	const iat = numberField(payload, 'iat')
	const exp = numberField(payload, 'exp')
	const perms = parsePermissionEntries(prop(payload, 'perms'))
	const label = parseNullableString(prop(payload, 'label'))
	const ptype = parseOptionalPrincipalType(prop(payload, 'ptype'))
	const rawAuthentication = prop(payload, 'authentication')
	const authentication = rawAuthentication === undefined ? undefined : parseAuthenticationProvenance(rawAuthentication)
	const app = prop(payload, 'app')
	const clientId = prop(payload, 'client_id')
	const scope = prop(payload, 'scope')
	const jti = prop(payload, 'jti')
	const scopes = typeof scope === 'string' ? parseOAuthScopes(scope.split(' ')) : null
	if (iss === undefined || aud === undefined || sub === undefined || iat === undefined || exp === undefined) {
		return null
	}
	if (perms === null || label === undefined || ptype === undefined || authentication === null) {
		return null
	}
	if (
		!isNonemptyText(iss) || !isNonemptyText(aud) || !isNonemptyText(sub) || !Number.isSafeInteger(iat) || iat < 0
		|| !Number.isSafeInteger(exp) || exp <= iat || (app !== undefined && !isNonemptyText(app))
	) return null
	if (authentication !== undefined && authentication.kind !== 'legacy' && !isNonemptyText(app)) return null
	if (authentication?.kind === 'session' && ptype !== 'user') return null
	if (authentication?.kind === 'oauth' && ptype !== 'user') return null
	if (
		authentication?.kind === 'delegation' && (ptype === null || authentication.sourceApp === app
			|| ((authentication.source.kind === 'session' || authentication.source.kind === 'oauth') && ptype !== 'user'))
	) return null
	if ((authentication?.kind === 'oauth' || authentication?.kind === 'delegation') && !isOAuthResourceUri(aud)) return null
	if (
		(clientId !== undefined && !isNonemptyText(clientId)) || (scope !== undefined && scopes === null) || (jti !== undefined && !isNonemptyText(jti))
	) return null
	if (authentication?.kind === 'oauth' || authentication?.kind === 'delegation') {
		if (!isNonemptyText(clientId) || scopes === null || !isNonemptyText(jti)) return null
		const source = authentication.kind === 'oauth' ? authentication : authentication.source
		const expectedClientId = source.kind === 'oauth'
			? source.clientId
			: nativeDelegationClientId(authentication.kind === 'delegation' ? authentication.sourceApp : '')
		const expectedScopes = source.kind === 'oauth'
			? source.scopes
			: authentication.kind === 'delegation'
			? [...new Set(authentication.targets.map((entry) => entry.action))]
			: []
		if (clientId !== expectedClientId || scopes.length !== expectedScopes.length || !scopes.every((entry) => expectedScopes.includes(entry))) {
			return null
		}
	}
	if (authentication?.kind === 'delegation') {
		const permissions = parseDelegatedPermissions(perms.map((permission) => ({ action: permission.action, scope: permission.scope })))
		if (permissions === null || !delegationTargetsMatchPermissions(permissions, authentication.targets) || !isNonemptyText(app)) return null
		if (
			authentication.source.kind === 'oauth'
			&& !fitsDownstreamDelegationGrant({ app, resource: aud, permissions, targets: authentication.targets }, authentication.source.downstream)
		) return null
	}
	if (authentication !== undefined && authentication.kind !== 'oauth' && authentication.kind !== 'delegation' && app !== undefined && aud !== app) {
		return null
	}
	const claims: AccessTokenClaims = { iss, aud, sub, iat, exp, perms, label }
	if (ptype !== null) {
		claims.ptype = ptype
	}
	if (isNonemptyText(app)) claims.app = app
	if (authentication !== undefined) claims.authentication = authentication
	if (isNonemptyText(clientId)) claims.client_id = clientId
	if (typeof scope === 'string') claims.scope = scope
	if (isNonemptyText(jti)) claims.jti = jti
	return claims
}

/**
 * Map a verified PRINCIPAL-bound access token into the `ResolvedPrincipal` the existing
 * `AuthContext` consumes. Returns null for an anonymous token (no `ptype`) — the caller handles
 * the anonymous case separately.
 */
export function accessClaimsToResolved(claims: AccessTokenClaims, requestId: string): ResolvedPrincipal | null {
	if (claims.ptype === undefined) {
		return null
	}
	return {
		id: claims.sub,
		type: claims.ptype,
		label: claims.label ?? claims.sub,
		permissions: claims.perms,
		requestId,
	}
}

// ── Structural parsers (no `as`) ───────────────────────────────────────────────

/** Read `ptype`: a valid principal type, explicit-absent (→ null), or malformed (→ undefined). */
function parseOptionalPrincipalType(value: unknown): PrincipalType | null | undefined {
	if (value === undefined || value === null) {
		return null
	}
	return value === 'user' || value === 'service' ? value : undefined
}

/** Accept a string or explicit-null/absent (→ null); reject any other type (→ undefined). */
function parseNullableString(value: unknown): string | null | undefined {
	if (value === null || value === undefined) {
		return null
	}
	return typeof value === 'string' ? value : undefined
}

function parseScope(value: unknown): Scope | null | undefined {
	if (value === null) {
		return null
	}
	const type = stringField(value, 'type')
	const scopeValue = stringField(value, 'value')
	if (type === undefined || scopeValue === undefined) {
		return undefined
	}
	return { type, value: scopeValue }
}

/** Validate `source` against the union — our own token, but read without `as`. */
function parseSource(value: unknown): PermissionSource | null {
	if (value === 'grant' || value === 'bootstrap') {
		return value
	}
	if (typeof value === 'string' && value.startsWith('group:')) {
		return `group:${value.slice('group:'.length)}`
	}
	return null
}

function parsePermissionEntries(value: unknown): PermissionEntry[] | null {
	if (!Array.isArray(value)) {
		return null
	}
	const out: PermissionEntry[] = []
	for (const item of value) {
		const action = stringField(item, 'action')
		const scope = parseScope(prop(item, 'scope'))
		const source = parseSource(prop(item, 'source'))
		if (action === undefined || scope === undefined || source === null) {
			return null
		}
		out.push({ action, scope, source })
	}
	return out
}
