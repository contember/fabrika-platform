/**
 * The IAM-issued token contract — the SECOND thing (after `IamRpc`) that must not drift
 * between the Worker and the SDK.
 *
 * Background: today a request is authorized by the Worker resolving a Cloudflare Access JWT on
 * every call over RPC (the CF token carries only identity, so authz needs a round-trip). When
 * IAM issues its OWN token it can embed the already-resolved permission set, and the SDK
 * authorizes LOCALLY — no per-request round-trip. This module is the wire shape of that token:
 *
 *   - the Worker BUILDS claims here and signs them (`buildAccessClaims`);
 *   - the SDK verifies the signature with jose, then PARSES the payload back into typed claims
 *     here (`parseAccessClaims`) — structurally, so it reads them without an `as` cast — and maps a
 *     principal-bound token into the `ResolvedPrincipal` the existing `AuthContext` consumes.
 *
 * ONE shape, no `kind` discriminator — the optional `ptype` carries the distinction. Every token carries
 * `perms: PermissionEntry[]` (authorized via `permits` — scopes + wildcards) and an OPTIONAL
 * principal (`ptype`): present means the token is bound to a user/service principal; absent means an
 * anonymous credential (a share link), whose `perms` are narrow scoped entries and
 * whose audit actor is `label`. `sub` is the subject id either way — a principal id when bound, else
 * the issuing credential id.
 *
 * Pure: no jose, no I/O. Signing/verifying (key material) stays in the packages that own it.
 */

import { AGENT_CLIENT_ID, type AgentScope, agentScopeToken, liesWithinValue, parseAgentScope } from './agent'
import { numberField, prop, stringField } from './json'
import { isNormalizedMailbox } from './membership'
import { isOAuthClientId, isOAuthResourceUri, parseOAuthScopes } from './oauth'
import type { ResolvedPrincipal } from './rpc'
import {
	isWorkloadKind,
	type PermissionEntry,
	type PermissionSource,
	type PrincipalAffiliation,
	type Scope,
	type TokenPrincipalType,
	type WorkloadKind,
} from './types'
import { isOwnWorkloadName } from './workloads'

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
/** Prefix marking an IAM opaque credential (API key / share link), e.g. `Bearer px_<random>`. */
export const API_KEY_PREFIX = 'px_'

/**
 * Where a job or a webhook exchanges its own `px_` key for an access token at IAM's public origin: `POST` with the key
 * as the bearer and `{ app }` as the body. IAM answers `MintFromKeyResult`, and only for a workload key of that app.
 */
export const WORKLOAD_TOKEN_PATH = '/auth/workload/token'

/**
 * `?beforePublish=1` of `PUT /admin/apps/:app/schema`: a deploy writes ahead of its version's publish, so IAM keeps the
 * workload and membership transport keys the written schema does not need.
 */
export const SCHEMA_BEFORE_PUBLISH_PARAMETER = 'beforePublish'

/** The signing algorithm of a key a fresh installation generates (ECDSA P-256 — compact, ubiquitous). */
export const TOKEN_ALG = 'ES256'
/** Every algorithm a token may be signed with. Which one applies follows from the key (`tokenKeyAlg`). */
export const TOKEN_ALGS = ['ES256', 'RS256'] as const
export type TokenAlg = (typeof TOKEN_ALGS)[number]
/** The shortest RSA modulus a token key may have. */
export const MIN_TOKEN_RSA_BITS = 3072
/** JWT `typ` of an OAuth resource access token (RFC 9068). Native app tokens carry no `typ`. */
export const RESOURCE_ACCESS_TOKEN_TYP = 'at+jwt'

/** Default per-app access-token lifetime. Revocation/role changes take effect within this. */
export const DEFAULT_TOKEN_TTL_SECONDS = 300
/**
 * The SDK refreshes an access token this many seconds BEFORE it expires, so a request never rides a
 * token that expires mid-flight. Must be < the token TTL.
 */
export const TOKEN_REFRESH_SKEW_SECONDS = 30

/**
 * The largest access token IAM signs, in bytes (a JWT is ASCII), except an application token below. A client sends
 * such a token itself (an OAuth access token, a console bearer), so it crosses Caddy's `forward_auth` into the proxy's
 * auth service and reaches installation services, which run on Bun with its default: a request's headers at most
 * 16 KiB in total. 8 KiB leaves the rest for the request's own headers and cookies.
 */
export const MAX_ACCESS_TOKEN_BYTES = 8192

/**
 * The largest token IAM mints for the proxy to inject toward a contract application, in bytes. No client sends it; on
 * that hop it travels twice (`X-Fabrika-Token`, and `Authorization` on a bearer request), so two copies and 16 KiB of
 * the request's own headers fit the header limit the platform starts the application's Bun with.
 */
export const MAX_APPLICATION_TOKEN_BYTES = 24576

/** The request-header limit the platform starts an application's Bun server with (`--max-http-header-size`). */
export const APPLICATION_SERVER_MAX_HEADER_BYTES = 65536

// ── Claim shape (one, no discriminator) ────────────────────────────────────────

/**
 * The IAM access token. `perms` is always present (matched via `permits`); `ptype` is present
 * only when `sub` is a principal. `label` is the audit actor — the principal's label when bound, the
 * credential label otherwise (or null).
 */
export interface AccessTokenClaims {
	/** Issuer — IAM's own origin (e.g. `https://iam.example.com`). */
	iss: string
	/** The app id this token is scoped to. The SDK REJECTS a token whose `aud` is not its app. */
	aud: string
	/** Subject id: a principal id when `ptype` is set, else the issuing credential id. */
	sub: string
	/** Issued-at (unix seconds). */
	iat: number
	/** Expiry (unix seconds). */
	exp: number
	/**
	 * Resolved/effective permissions; `can(action, scope?)` = `permits(perms, action, scope)`. On the wire a compact token
	 * carries its global grants in `gperms` (`AccessTokenPayload`); the parser reads them back into this list.
	 */
	perms: PermissionEntry[]
	/** Present only when the token is bound to a principal (`sub` is that principal). */
	ptype?: TokenPrincipalType
	/**
	 * Present exactly when `ptype` is a workload kind: the job's or the webhook's name, a public procedure's endpoint id,
	 * or for `app` the id of the consuming application, which the proxy admits as the caller `app:<id>`.
	 */
	workload?: string
	/** Audit actor label — the principal's label, or the credential label, or null (anonymous). */
	label: string | null
	/**
	 * Only on a user token: the mailbox IAM recorded for the principal (`principals.email`, `normalizeEmailIdentity`).
	 * The signature authenticates that IAM recorded it, not that the person controls it. A user's `label` is that
	 * address as it was spelled, never a substitute for it.
	 */
	email?: string
	/**
	 * Only on a user token: IAM's `affiliation` of the person (ADR-0051, ADR-0105). Absent on a token of an IAM that does
	 * not write it yet, so read it with `isExternalPerson`, which counts a missing claim as external.
	 */
	aff?: PrincipalAffiliation
	/**
	 * Present only on a principal token IAM minted from a signed-in session (`mintToken`). A token minted from a `px_`
	 * key carries what the key's own grants narrow, so a check that resolves the person's permissions requires this.
	 */
	session?: true
	/**
	 * The id of the application's session the token was minted from (`sessions.id`), on a person's session token only.
	 * The same across the session's tokens and its renewals, another on every device and after every sign-in. It is an
	 * identifier, not a credential: nothing accepts it as one, and the cookie's value cannot be derived from it. Absent
	 * on a token of an IAM that does not know the claim.
	 */
	sid?: string
	/**
	 * Present only on a session token of a person an application asserted at an enrolled terminal (ADR-0067), and
	 * always together with `terminal`.
	 */
	amr?: TerminalAuthenticationMethod
	/** The terminal the person is signed in on; present exactly when `amr` is. */
	terminal?: TerminalTokenClaims
	/**
	 * Present only on a person's application token the proxy exchanged an agent's device grant for (ADR-0090), never on a
	 * session's: the agent acts as the person, under the grant's scope.
	 */
	act?: AgentActClaims
	/** Present only on an OAuth resource token (`aud` is then a resource URI, not an app id). */
	oauth?: OAuthTokenClaims
	/** Present only on a share-link token, which has no `ptype`: `sub` is then the link key's id. */
	link?: LinkTokenClaims
}

/**
 * The agent a person's application token acts for: the device client, the grant the person approved, its parsed scope
 * (ADR-0090 §2) and the label the agent gave itself, when it gave one.
 */
export interface AgentActClaims {
	sub: typeof AGENT_CLIENT_ID
	grant: string
	scope: AgentScope
	label?: string
}

/** `AgentActClaims` as the token carries them: the scope as its scope token (`agentScopeToken`). */
export interface AgentActPayload {
	sub: typeof AGENT_CLIENT_ID
	grant: string
	scope: string
	label?: string
}

/** The longest grant id and agent label an `act` claim carries. */
export const MAX_AGENT_ACT_FIELD_LENGTH = 64

/** The longest session id a `sid` claim carries. */
export const MAX_SESSION_ID_LENGTH = 64

/** The `amr` value of a session an application asserted at a terminal. */
export const TERMINAL_AUTHENTICATION_METHOD = 'terminal_assertion'
export type TerminalAuthenticationMethod = typeof TERMINAL_AUTHENTICATION_METHOD

/** The terminal a person's session was asserted on: its principal id and the label an administrator gave it. */
export interface TerminalTokenClaims {
	id: string
	label: string
}

/** What a share-link token adds: the link mount that issued the key and the chain the key is bound to. */
export interface LinkTokenClaims {
	mount: string
	/** The bound object first, then each value containing it, outward. */
	chain: Scope[]
}

/**
 * The principal kind of a token (ADR-0022 rule 3): a user or a service principal, a workload, or a share link. Null
 * for an anonymous credential that is not a link, which no contract mount admits.
 */
export type PrincipalKind = TokenPrincipalType | 'link'

export function principalKind(claims: AccessTokenClaims): PrincipalKind | null {
	if (claims.ptype !== undefined) return claims.ptype
	return claims.link === undefined ? null : 'link'
}

/**
 * Whether a person outside the operator's organization calls: the one place that reads `aff`. The person decides, never
 * the address or the mount they came through, and a token without the claim counts as external, so a reader that
 * restricts external people fails closed on a token of an older IAM.
 */
export function isExternalPerson(claims: Pick<AccessTokenClaims, 'ptype' | 'aff'>): boolean {
	return claims.ptype === 'user' && claims.aff !== 'internal'
}

/** What an OAuth resource token adds: the signed app coordinate and the grant it was minted from. */
export interface OAuthTokenClaims {
	/** The app whose permissions `perms` are; `aud` names the resource URI instead. */
	app: string
	/** CIMD URL of the MCP client the user consented to. */
	clientId: string
	/** Consented scopes; `perms` is already narrowed by them. */
	scopes: string[]
	/** IAM's OAuth grant id — revoking it stops refresh. */
	grantId: string
	/** Unique token id, fresh on every mint. */
	tokenId: string
	/**
	 * The keys of the roles the person holds at an external application that declares roles; absent on every other
	 * token. The application decides what each role allows; IAM grants it and names it here.
	 */
	roles?: string[]
}

/** Which tokens a verifier accepts: native app tokens, or OAuth tokens minted for one resource of one app. */
export type TokenAudienceProfile = { kind: 'app'; app: string } | { kind: 'resource'; app: string; resource: string }

// ── Public JWKS (the SDK fetches this once, then verifies tokens locally) ───────
//
// Transport is the IAM service binding (`getJwks()` RPC), NOT a public HTTPS URL: app↔IAM is
// RPC over the binding, which never traverses the Access edge — so the SDK reaches the key set
// even while IAM's own hostname is still gated by Cloudflare Access. The Worker also
// serves the standard `/.well-known/jwks.json`, for when Access is gone. Both emit this shape.

/** A published public signing key: EC P-256 (`crv`, `x`, `y`) or RSA (`n`, `e`). A jose-compatible JWK subset. */
export interface PublicJwk {
	kty: string
	crv?: string
	x?: string
	y?: string
	n?: string
	e?: string
	kid?: string
	alg?: string
	use?: string
}

/** The public key set the SDK feeds to a local JWKS verifier. */
export interface Jwks {
	keys: PublicJwk[]
}

/**
 * The one algorithm a key signs and verifies tokens with, or null for a key tokens never use: another type or curve,
 * an RSA modulus under `MIN_TOKEN_RSA_BITS`, an exponent other than 65537, or a declared `alg` that is not this one.
 */
export function tokenKeyAlg(key: Partial<Pick<PublicJwk, 'kty' | 'crv' | 'n' | 'e' | 'alg'>>): TokenAlg | null {
	const alg = algOfKeyType(key)
	return key.alg === undefined || key.alg === alg ? alg : null
}

function algOfKeyType({ kty, crv, n, e }: Partial<Pick<PublicJwk, 'kty' | 'crv' | 'n' | 'e'>>): TokenAlg | null {
	if (kty === 'EC') return crv === 'P-256' ? 'ES256' : null
	if (kty === 'RSA') return e === 'AQAB' && n !== undefined && base64urlUIntBits(n) >= MIN_TOKEN_RSA_BITS ? 'RS256' : null
	return null
}

const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

/** The bit length of a Base64urlUInt (RFC 7518 section 2); 0 for a string that is none, a leading zero byte included. */
function base64urlUIntBits(value: string): number {
	if (!/^[A-Za-z0-9_-]{2,}$/.test(value) || value.length % 4 === 1) return 0
	const firstByte = (BASE64URL_ALPHABET.indexOf(value.charAt(0)) << 2) | (BASE64URL_ALPHABET.indexOf(value.charAt(1)) >> 4)
	return firstByte === 0 ? 0 : Math.floor((value.length * 3) / 4) * 8 - (Math.clz32(firstByte) - 24)
}

// ── Build (Worker side, pre-sign) ──────────────────────────────────────────────

export interface AccessTokenParams {
	/** Issuer (IAM origin). */
	iss: string
	/** App id this token is for (becomes `aud`). */
	app: string
	/** Subject id (becomes `sub`) — a principal id when `type` is given, else a credential id. */
	subject: string
	/** Principal type — omit for an anonymous credential (share link). */
	type?: TokenPrincipalType
	/** The workload's name; required with a workload `type`, refused with any other. */
	workload?: string
	/** Audit actor label, or null for an unlabeled anonymous token. */
	label: string | null
	/** A user principal's normalized mailbox; refused with any other `type`. */
	email?: string
	/** A user principal's affiliation; refused with any other `type`. */
	affiliation?: PrincipalAffiliation
	/** Minted from a signed-in session; refused on a token without `type` or of a workload. */
	session?: true
	/** The id of the session the token is minted from; requires a user `type` and `session`. */
	sessionId?: string
	/** The terminal of a person's session asserted on one; sets `amr` too, and requires a user `type` and `session`. */
	terminal?: TerminalTokenClaims
	/** The agent a person's exchanged token acts for; requires a user `type`, no `session` and no `terminal`. */
	act?: AgentActClaims
	permissions: PermissionEntry[]
	issuedAt: number
	expiresAt: number
	/** A share-link key's mount and chain; only on a token without `type`. */
	link?: LinkTokenClaims
}

export interface ResourceAccessTokenParams {
	iss: string
	app: string
	resource: string
	subject: string
	label: string | null
	permissions: PermissionEntry[]
	issuedAt: number
	expiresAt: number
	clientId: string
	scopes: string[]
	grantId: string
	tokenId: string
	/** The person's normalized mailbox; an identity resource's token carries it. */
	email?: string
	/** The roles the person holds at an external application that declares roles (`OAuthTokenClaims.roles`). */
	roles?: string[]
}

/**
 * Assemble an OAuth resource access token. Always a user principal. The wire carries the standard
 * `client_id`/`scope`/`jti` claims plus Fabrika's `app` and `grant`; the caller signs with
 * `typ: RESOURCE_ACCESS_TOKEN_TYP`.
 */
export function buildResourceAccessClaims(params: ResourceAccessTokenParams): Record<string, unknown> {
	const payload = {
		iss: params.iss,
		aud: params.resource,
		sub: params.subject,
		iat: params.issuedAt,
		exp: params.expiresAt,
		perms: params.permissions,
		ptype: 'user',
		label: params.label,
		app: params.app,
		client_id: params.clientId,
		scope: params.scopes.join(' '),
		grant: params.grantId,
		jti: params.tokenId,
		...(params.email === undefined ? {} : { email: params.email }),
		...(params.roles === undefined ? {} : { roles: params.roles }),
	}
	if (parseAccessClaims(payload)?.oauth === undefined) throw new Error('Invalid resource access token claims')
	return payload
}

/** A token is accepted only by the profile it was minted for: an app token never passes as a resource token, and vice versa. */
export function matchesTokenAudience(claims: AccessTokenClaims, profile: TokenAudienceProfile): boolean {
	if (profile.kind === 'app') return claims.oauth === undefined && claims.aud === profile.app
	return claims.oauth !== undefined && claims.aud === profile.resource && claims.oauth.app === profile.app
}

/**
 * How an access token's claims travel. `entries` writes every permission into `perms`. `compact` writes each global
 * grant (scope null, source `grant`) into `gperms` as its bare action name and the rest into `perms`; it is a third of
 * the size for a person holding a few hundred actions. `parseAccessClaims` reads both into the same `perms`.
 */
export type AccessTokenLayout = 'entries' | 'compact'

/** The signed payload: the claims, with the global grants of the compact layout in `gperms`. */
export interface AccessTokenPayload extends Omit<AccessTokenClaims, 'act'> {
	act?: AgentActPayload
	/** The compact layout's global grants, by action name; absent in the entries layout and when there are none. */
	gperms?: string[]
}

/** The payload that carries `claims` in `layout`. */
export function accessTokenPayload(claims: AccessTokenClaims, layout: AccessTokenLayout): AccessTokenPayload {
	const { act, ...rest } = claims
	const payload: AccessTokenPayload = act === undefined ? rest : { ...rest, act: agentActPayload(act) }
	const gperms = layout === 'compact' ? claims.perms.filter(isGlobalGrant).map((entry) => entry.action) : []
	return gperms.length === 0 ? payload : { ...payload, perms: claims.perms.filter((entry) => !isGlobalGrant(entry)), gperms }
}

function agentActPayload(act: AgentActClaims): AgentActPayload {
	const scope = agentScopeToken(act.scope)
	return act.label === undefined ? { sub: act.sub, grant: act.grant, scope } : { sub: act.sub, grant: act.grant, scope, label: act.label }
}

/**
 * Sign `claims` in the entries layout, or in the compact one when the entries layout is above `bound` bytes; the caller
 * refuses a result still above it. A reader older than `gperms` reads a compact token without its global grants, which
 * denies more and never allows more, and receives one only where the entries layout would have been refused anyway, so
 * a platform release never changes a token an older framework release or a pinned proxy reads (ADR-0062). For the same
 * reason `sid`, and then `aff` too, gives way where a layout has no room for it: a token that fitted before the claims
 * existed is signed as it was. Without `sid` only the endpoints that need it refuse the person (`liveSession`); without
 * `aff` the person counts as external (`isExternalPerson`).
 */
export async function signAccessClaims(
	claims: AccessTokenClaims,
	bound: number,
	sign: (payload: AccessTokenPayload) => Promise<string>,
): Promise<string> {
	const layouts = claims.perms.some(isGlobalGrant) ? ['entries', 'compact'] as const : ['entries'] as const
	const { sid, ...unnamed } = claims
	const { aff, ...plain } = unnamed
	const candidates = [claims, ...(sid === undefined ? [] : [unnamed]), ...(aff === undefined ? [] : [plain])]
	let signed = ''
	for (const layout of layouts) {
		for (const candidate of candidates) {
			signed = await sign(accessTokenPayload(candidate, layout))
			if (signed.length <= bound) return signed
		}
	}
	return signed
}

function isGlobalGrant(entry: PermissionEntry): boolean {
	return entry.scope === null && entry.source === 'grant'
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
	const kind = isWorkloadKind(params.type) ? params.type : null
	if (kind === null ? params.workload !== undefined : params.workload === undefined || !isWorkloadName(kind, params.workload)) {
		throw new Error('A workload token names its workload, and only a workload token does')
	}
	if (params.workload !== undefined) {
		claims.workload = params.workload
	}
	if (params.email !== undefined) {
		if (params.type !== 'user' || !isNormalizedMailbox(params.email)) {
			throw new Error('Only a user token carries a mailbox, and only a normalized one')
		}
		claims.email = params.email
	}
	if (params.affiliation !== undefined) {
		if (params.type !== 'user') {
			throw new Error('Only a user token carries an affiliation')
		}
		claims.aff = params.affiliation
	}
	if (params.session !== undefined) {
		if (params.type === undefined || isWorkloadKind(params.type)) throw new Error("Only a person's or a service's token is minted from a session")
		claims.session = params.session
	}
	if (params.sessionId !== undefined) {
		if (params.type !== 'user' || params.session !== true || !isSessionId(params.sessionId)) {
			throw new Error("Only a person's session token names its session, and only by an id of at most 64 characters")
		}
		claims.sid = params.sessionId
	}
	if (params.terminal !== undefined) {
		if (params.type !== 'user' || params.session !== true || !isTerminalClaims(params.terminal)) {
			throw new Error("Only a person's session token names a terminal, and only by a non-empty id and label")
		}
		claims.amr = TERMINAL_AUTHENTICATION_METHOD
		claims.terminal = { id: params.terminal.id, label: params.terminal.label }
	}
	if (params.act !== undefined) {
		const act = parseActClaims(agentActPayload(params.act), params.permissions)
		if (params.type !== 'user' || params.session !== undefined || params.terminal !== undefined || act === null || act === undefined) {
			throw new Error("Only a person's token outside a session acts for an agent, under a scope its permissions lie within")
		}
		claims.act = act
	}
	if (params.link !== undefined) {
		if (params.type !== undefined) throw new Error('A share-link token has no principal type')
		claims.link = { mount: params.link.mount, chain: params.link.chain.map((scope) => ({ type: scope.type, value: scope.value })) }
	}
	return claims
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
	const entries = parsePermissionEntries(prop(payload, 'perms'))
	const globalGrants = parseGlobalGrants(prop(payload, 'gperms'))
	const label = parseNullableString(prop(payload, 'label'))
	const ptype = parseOptionalPrincipalType(prop(payload, 'ptype'))
	if (iss === undefined || aud === undefined || sub === undefined || iat === undefined || exp === undefined) {
		return null
	}
	if (entries === null || globalGrants === null || label === undefined || ptype === undefined) {
		return null
	}
	const perms = [...entries, ...globalGrants]
	const oauth = parseOAuthClaims(payload)
	if (oauth === undefined || (oauth !== null && (ptype !== 'user' || !isOAuthResourceUri(aud)))) {
		return null
	}
	const link = parseLinkClaims(prop(payload, 'link'))
	if (link === undefined || (link !== null && (ptype !== null || oauth !== null))) {
		return null
	}
	const workload = parseWorkload(prop(payload, 'workload'), ptype)
	if (workload === undefined) {
		return null
	}
	const email = parseEmail(prop(payload, 'email'), ptype)
	if (email === undefined) {
		return null
	}
	const aff = parseAffiliation(prop(payload, 'aff'), ptype)
	if (aff === undefined) {
		return null
	}
	const session = prop(payload, 'session')
	if (session !== undefined && (session !== true || ptype === null || isWorkloadKind(ptype) || oauth !== null)) {
		return null
	}
	const sid = prop(payload, 'sid')
	if (sid !== undefined && (session !== true || ptype !== 'user' || typeof sid !== 'string' || !isSessionId(sid))) {
		return null
	}
	const terminal = parseTerminalClaims(prop(payload, 'amr'), prop(payload, 'terminal'))
	if (terminal === undefined || (terminal !== null && (ptype !== 'user' || session !== true || oauth !== null))) {
		return null
	}
	const act = parseActClaims(prop(payload, 'act'), perms)
	if (act === undefined || (act !== null && (ptype !== 'user' || session !== undefined || terminal !== null || oauth !== null))) {
		return null
	}
	const claims: AccessTokenClaims = { iss, aud, sub, iat, exp, perms, label }
	if (ptype !== null) {
		claims.ptype = ptype
	}
	if (workload !== null) {
		claims.workload = workload
	}
	if (email !== null) {
		claims.email = email
	}
	if (aff !== null) {
		claims.aff = aff
	}
	if (session === true) {
		claims.session = true
	}
	if (sid !== undefined) {
		claims.sid = sid
	}
	if (terminal !== null) {
		claims.amr = TERMINAL_AUTHENTICATION_METHOD
		claims.terminal = terminal
	}
	if (act !== null) {
		claims.act = act
	}
	if (oauth !== null) {
		claims.oauth = oauth
	}
	if (link !== null) {
		claims.link = link
	}
	return claims
}

/**
 * Absent → null; the agent client, a grant id, a scope token and an optional label, with every entry of a narrowed
 * scope inside its value → the claims; anything else → undefined. The narrowing is IAM's at the exchange; reading it
 * again here keeps a token that carries an entry outside its value from reaching any reader.
 */
function parseActClaims(value: unknown, perms: readonly PermissionEntry[]): AgentActClaims | null | undefined {
	if (value === undefined) {
		return null
	}
	const client = stringField(value, 'sub')
	const grant = stringField(value, 'grant')
	const token = stringField(value, 'scope')
	const label = prop(value, 'label')
	if (client !== AGENT_CLIENT_ID || grant === undefined || token === undefined || !isActField(grant)) {
		return undefined
	}
	if (label !== undefined && (typeof label !== 'string' || !isAgentLabel(label))) {
		return undefined
	}
	const scope = parseAgentScope(token)
	if (scope === null || (scope.within !== null && !liesWithinValue(perms, scope.within))) {
		return undefined
	}
	return label === undefined ? { sub: AGENT_CLIENT_ID, grant, scope } : { sub: AGENT_CLIENT_ID, grant, scope, label }
}

function isActField(value: string): boolean {
	return value !== '' && value.trim() === value && value.length <= MAX_AGENT_ACT_FIELD_LENGTH
}

function isSessionId(value: string): boolean {
	return value !== '' && value.trim() === value && value.length <= MAX_SESSION_ID_LENGTH
}

/** The name an agent gives itself (`agent_label`): not blank, at most 64 characters, no control character. */
export function isAgentLabel(value: string): boolean {
	return isActField(value) && [...value].every((char) => {
		const code = char.codePointAt(0) ?? 0
		return code > 0x1f && (code < 0x7f || code > 0x9f)
	})
}

/** A job, webhook or mount name, or an application id. */
const WORKLOAD_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

/** A public procedure is named by its endpoint id; every other workload by a name or an application id. */
function isWorkloadName(kind: WorkloadKind, value: string): boolean {
	return kind === 'public' ? isOwnWorkloadName('public', value) : WORKLOAD_NAME.test(value)
}

/** A workload kind requires its name and every other kind refuses one: the name → the name, none → null, else undefined. */
function parseWorkload(value: unknown, ptype: TokenPrincipalType | null): string | null | undefined {
	if (!isWorkloadKind(ptype)) {
		return value === undefined ? null : undefined
	}
	return typeof value === 'string' && isWorkloadName(ptype, value) ? value : undefined
}

/** Absent → null; a normalized mailbox on a user token → it; anything else → undefined. */
function parseEmail(value: unknown, ptype: TokenPrincipalType | null): string | null | undefined {
	if (value === undefined) {
		return null
	}
	return ptype === 'user' && typeof value === 'string' && isNormalizedMailbox(value) ? value : undefined
}

/** Absent → null; a known affiliation on a user token → it; anything else → undefined. */
function parseAffiliation(value: unknown, ptype: TokenPrincipalType | null): PrincipalAffiliation | null | undefined {
	if (value === undefined) {
		return null
	}
	return ptype === 'user' && (value === 'internal' || value === 'external') ? value : undefined
}

/** Both absent → null; `amr` naming the terminal method beside a well-formed `terminal` → it; anything else → undefined. */
function parseTerminalClaims(amr: unknown, value: unknown): TerminalTokenClaims | null | undefined {
	if (amr === undefined && value === undefined) {
		return null
	}
	if (amr !== TERMINAL_AUTHENTICATION_METHOD) {
		return undefined
	}
	const terminal = { id: stringField(value, 'id'), label: stringField(value, 'label') }
	return isTerminalClaims(terminal) ? { id: terminal.id, label: terminal.label } : undefined
}

function isTerminalClaims(value: { id: string | undefined; label: string | undefined }): value is TerminalTokenClaims {
	return value.id !== undefined && value.id !== '' && value.label !== undefined && value.label !== ''
}

/** Absent → null; a mount and a non-empty chain → the claims; anything else → undefined. */
function parseLinkClaims(value: unknown): LinkTokenClaims | null | undefined {
	if (value === undefined) {
		return null
	}
	const mount = stringField(value, 'mount')
	const rawChain = prop(value, 'chain')
	if (mount === undefined || mount === '' || !Array.isArray(rawChain) || rawChain.length === 0) {
		return undefined
	}
	const chain: Scope[] = []
	for (const item of rawChain) {
		const scope = parseScope(item)
		if (scope === null || scope === undefined) {
			return undefined
		}
		chain.push(scope)
	}
	return { mount, chain }
}

/** Absent OAuth claims → null; complete and valid → the claims; partial or malformed → undefined. */
function parseOAuthClaims(payload: unknown): OAuthTokenClaims | null | undefined {
	const app = prop(payload, 'app')
	const clientId = prop(payload, 'client_id')
	const scope = prop(payload, 'scope')
	const grantId = prop(payload, 'grant')
	const tokenId = prop(payload, 'jti')
	if (app === undefined && clientId === undefined && scope === undefined && grantId === undefined && tokenId === undefined) {
		return null
	}
	const scopes = typeof scope === 'string' ? parseOAuthScopes(scope.split(' ')) : null
	if (
		typeof app !== 'string' || app === '' || !isOAuthClientId(clientId) || scopes === null || typeof grantId !== 'string' || grantId === ''
		|| typeof tokenId !== 'string' || tokenId === ''
	) {
		return undefined
	}
	const roles = parseTokenRoles(prop(payload, 'roles'))
	if (roles === undefined) return undefined
	return roles === null ? { app, clientId, scopes, grantId, tokenId } : { app, clientId, scopes, grantId, tokenId, roles }
}

const TOKEN_ROLE = /^[a-z0-9][a-z0-9-]{0,62}$/

/** Absent → null; distinct role keys → them; anything else → undefined. */
function parseTokenRoles(value: unknown): string[] | null | undefined {
	if (value === undefined) return null
	if (!Array.isArray(value) || value.length > 32) return undefined
	const roles: string[] = []
	for (const role of value) {
		if (typeof role !== 'string' || !TOKEN_ROLE.test(role) || roles.includes(role)) return undefined
		roles.push(role)
	}
	return roles
}

/**
 * Map a verified PRINCIPAL-bound access token into the `ResolvedPrincipal` the existing
 * `AuthContext` consumes. Returns null for an anonymous token (no `ptype`) and for a workload token,
 * which no `AuthContext` represents — the caller handles both separately.
 */
export function accessClaimsToResolved(claims: AccessTokenClaims, requestId: string): ResolvedPrincipal | null {
	if (claims.ptype === undefined || isWorkloadKind(claims.ptype)) {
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

/** Read `ptype`: a valid principal kind, explicit-absent (→ null), or malformed or unknown (→ undefined). */
function parseOptionalPrincipalType(value: unknown): TokenPrincipalType | null | undefined {
	if (value === undefined || value === null) {
		return null
	}
	return value === 'user' || value === 'service' || isWorkloadKind(value) ? value : undefined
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
	if (value === 'grant' || value === 'bootstrap' || value === 'terminal') {
		return value
	}
	if (typeof value === 'string' && value.startsWith('group:')) {
		return `group:${value.slice('group:'.length)}`
	}
	return null
}

/** The compact layout's `gperms`: absent → none; a non-empty array of non-empty action names → their global grants. */
function parseGlobalGrants(value: unknown): PermissionEntry[] | null {
	if (value === undefined) {
		return []
	}
	if (!Array.isArray(value) || value.length === 0) {
		return null
	}
	const out: PermissionEntry[] = []
	for (const action of value) {
		if (typeof action !== 'string' || action === '') {
			return null
		}
		out.push({ action, scope: null, source: 'grant' })
	}
	return out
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
