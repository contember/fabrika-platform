import type {
	ApproveDeviceAuthorizationInput,
	ApproveDeviceAuthorizationResult,
	DenyDeviceAuthorizationResult,
	InspectDeviceAuthorizationInput,
	InspectDeviceAuthorizationResult,
	ListOwnDeviceAuthorizationsInput,
	ListOwnDeviceAuthorizationsResult,
} from './device'
import { DEFAULT_TOKEN_TTL_SECONDS, type Jwks } from './token'
import type { PermissionEntry, PrincipalType, Scope } from './types'

// ── IAM-native session auth (mint a per-app permission token from an SSO session) ──
//
// The SDK middleware presents the browser's opaque SSO session cookie; the Worker validates it,
// resolves the principal's permissions FOR THE CALLING APP, and signs a short-lived per-app
// permission token. The SDK then verifies that token LOCALLY (via `getJwks`) on every request —
// no per-request round-trip. `app` is self-asserted, but it is harmless: permissions are resolved
// server-side per app and the token's `aud` binds it to that app (a token minted for app X is
// rejected by any other app), so an app can only ever obtain its OWN permissions.

export interface MintTokenInput {
	/** The app requesting a permission token (the SDK bakes this into its constructor). */
	app: string
	/** The opaque session cookie value (`__Host-px_session`); null when the browser has no session. */
	session: string | null
	requestId: string
}

export type MintTokenResult =
	/**
	 * `expiresAt` (unix seconds) lets the SDK refresh ahead of expiry. `databaseMs` is how long the mint read IAM's
	 * database, in whole milliseconds, for the proxy's `Server-Timing`; an IAM from before it leaves it out.
	 */
	| { ok: true; token: string; expiresAt: number; databaseMs?: number }
	/** `token_too_large`: the principal holds more than fits in one header; a decided refusal, never a login bounce. */
	| { ok: false; reason: 'no_session' | 'invalid_session' | 'unknown_principal' | 'disabled' | 'token_too_large' }

// ── IAM-native key auth (mint an access token from an opaque `px_` credential) ──
//
// The other front over the same resolve→sign core as `mintToken`: the SDK presents an opaque
// credential (an API key as a bearer, or a share-link path token) and the Worker resolves its
// EFFECTIVE permissions (principal-bound → live; anonymous → frozen inline grants) and signs an
// access token the SDK then verifies locally. `app` is self-asserted but harmless — the token's
// `aud` binds it and permissions are resolved server-side per app.

export interface MintFromKeyInput {
	/** The app requesting the token (the SDK bakes this into its constructor). */
	app: string
	/** The opaque `px_` credential (bearer / path token). */
	key: string
	requestId: string
}

export type MintFromKeyResult =
	| { ok: true; token: string; expiresAt: number }
	| { ok: false; reason: 'invalid_key' | 'unknown_principal' | 'disabled' | 'token_too_large' }

// ── Session handoff (ADR-0022, ADR-0023) ──────────────────────────────────────
//
// The ONE way a browser that authenticated at IAM ends up authenticated at an app, whether or not the
// two share a domain: no cookie of IAM's is ever readable from an app's host. IAM issues a single-use
// code bound to (session, app, return URL); the proxy in front of the app redeems it and sets the
// returned APP SESSION as a host-only cookie on the app's own host. Everything after that is the
// ordinary `mintToken` path.
//
// The redemption yields a SESSION, not just an access token, and that is the point: an access token
// lives `DEFAULT_TOKEN_TTL_SECONDS`, so a browser holding only one would be redirected on every
// expiry — and a redirect turns an in-flight POST into a bodyless GET. The proxy re-mints from the
// app's own session, server-side.
//
// This lives on the PROXY surface (`/auth/mint/*`, gated by its own key), not on `IamRpc`. That is
// ADR-0022's least-privilege split: the proxy is the only publicly-routed component and holds a key
// scoped to the handful of calls it needs.

export interface ExchangeAuthCodeInput {
	/** The app redeeming the code. A code issued for another app is refused. */
	app: string
	/** The single-use code, as it arrived in the callback query. */
	code: string
	/** Browser-held proof for the S256 challenge integrity-bound into the code. */
	verifier: string
	requestId: string
}

export type ExchangeAuthCodeResult =
	/**
	 * `session` is the opaque APP session the proxy sets as a host-only cookie; `returnUrl` is where
	 * the browser goes next and is carried server-side so a caller cannot redirect it elsewhere.
	 * `expiresAt` is when the session has ended whatever happens, for the cookie's `Max-Age`; a session that moves while it is
	 * used may end sooner, which IAM decides at every token. `ephemeral` asks for a cookie that ends with the browser: a
	 * proxy that does not know it keeps the `Max-Age` of the same short session.
	 */
	| { ok: true; session: string; returnUrl: string; expiresAt: number; ephemeral?: true }
	/** Every failure is terminal — a code is single-use, so there is nothing to retry. */
	| { ok: false; reason: 'invalid_code' | 'expired_code' | 'wrong_app' | 'invalid_verifier' | 'unknown_principal' | 'disabled' }

/**
 * Redemption, as a contract of its own rather than a method on `IamRpc`. Only the proxy calls it, and
 * `IamRpc` is held by every SDK consumer — folding it in would hand the ability to convert a code
 * into a session to everything that holds the management key.
 */
export interface IamHandoffRpc {
	exchangeAuthCode(input: ExchangeAuthCodeInput): Promise<ExchangeAuthCodeResult>
}

// ── An agent's device grant at an application (ADR-0090) ──────────────────────
//
// The proxy verifies an agent's resource token for its own host first, then asks IAM for the approving person's
// application token: the person's live permissions, narrowed when the grant names one scope value, with `act`. Like the
// handoff it is on the proxy's surface only, never on `IamRpc`, which every application holds.

export interface MintFromGrantInput {
	/** The application environment `<app>@<env>` the proxy fronts. */
	app: string
	/** The resource the proxy serves the request on: the host's origin. */
	resource: string
	/** The agent's resource access token, as it arrived as the bearer. */
	token: string
	requestId: string
}

export type MintFromGrantResult =
	| { ok: true; token: string; expiresAt: number }
	/**
	 * `invalid_grant`: the token, its grant, the approving login or the person no longer holds. `write_refused`: the
	 * environment's `agent-write` gate serves no `write` grant. `token_too_large`: a decided refusal, as for a key.
	 */
	| { ok: false; reason: 'invalid_grant' | 'write_refused' | 'token_too_large' }

/** The exchange of an agent's grant, as a contract of its own: only the proxy calls it. */
export interface IamGrantRpc {
	mintFromGrant(input: MintFromGrantInput): Promise<MintFromGrantResult>
}

// ── The revocation feed (ADR-0022, "Revocation reaches a cached token") ─────────
//
// The proxy verifies a cached token locally until it expires. To end it sooner, it asks IAM which subjects lost
// something since its last read: a principal disabled, a session, key or OAuth grant revoked. A cached token of such a
// subject minted no later than the revocation is dropped and minted again, and IAM decides. Like the mint operations it
// is the proxy's alone, never a member of `IamRpc`.

/** How far back the feed reaches: no token outlives `DEFAULT_TOKEN_TTL_SECONDS`, so an older revocation ends nothing. */
export const REVOCATION_FEED_WINDOW_SECONDS = DEFAULT_TOKEN_TTL_SECONDS

/** The most subjects one answer lists; past it the answer is `complete: false` and the proxy drops every cached token. */
export const REVOCATION_FEED_MAX_SUBJECTS = 5000

export interface RevocationsInput {
	/** IAM's clock, unix seconds: the feed answers revocations at or after it, within the window. `null`: the whole window. */
	since: number | null
}

/** A subject (a token's `sub`: a principal, or an anonymous credential) and the latest revocation of it, IAM's clock. */
export interface RevokedSubject {
	subject: string
	at: number
}

export type RevocationsResult =
	/** `now` is IAM's clock at the read; `complete: false` when more subjects were revoked than one answer lists. */
	| { ok: true; now: number; complete: boolean; subjects: RevokedSubject[] }
	/** The caller is not the proxy (an application's binding on Cloudflare). */
	| { ok: false; reason: 'not_allowed' }

/** The revocation feed, as a contract of its own: only the proxy calls it. */
export interface IamRevocationRpc {
	revocations(input: RevocationsInput): Promise<RevocationsResult>
}

// ── Sign-in signals for Operations' security alerts ───────────────────────────
//
// Operations' maintenance pass asks IAM for a bounded summary of its `auth_log` over a time window. Only IAM's full
// entrypoint serves it (the Cloudflare default export and the management `/rpc/*`), never the entrypoint every
// application binds, so it is a contract of its own and not a member of `IamRpc`.

/** The longest window `signInSignals` answers: a reader that fell further behind reads the last day only. */
export const SIGN_IN_SIGNALS_MAX_WINDOW_SECONDS = 24 * 60 * 60

/** The most accounts and privileged sign-ins one answer lists; `accountsTruncated`/`privilegedTruncated` say a list was cut. */
export const SIGN_IN_SIGNALS_LIMIT = 500

export interface SignInSignalsInput {
	/**
	 * Unix seconds, inclusive, by `auth_log.created_at`: where privileged sign-ins are listed from. The reader overlaps
	 * windows, never resumes from an id.
	 */
	since: number
	/** Unix seconds, inclusive, by `auth_log.created_at`: where refusals are counted from, so a threshold has one window. */
	refusalsSince: number
	/** Unix seconds, inclusive. */
	until: number
}

export interface SignInAccountRefusals {
	principalId: string
	/** Refused password sign-ins of this known account from `refusalsSince`. */
	refusals: number
}

export interface SignInRefusalReason {
	reason: string
	refusals: number
}

export interface PrivilegedSignIn {
	/** The `auth_log` row id, as a string on both engines: the reader's deduplication key. */
	id: string
	principalId: string
	reason: string | null
	/** Unix seconds. */
	at: number
}

export type SignInSignalsResult =
	| {
		ok: true
		/** Per known account, the most first. */
		accounts: SignInAccountRefusals[]
		/** Every counted refusal from `refusalsSince`, unknown accounts and refused `px_` keys included. */
		refusals: number
		reasons: SignInRefusalReason[]
		/** Allowed sign-ins of a principal that administers at IAM from `since`, oldest first. */
		privileged: PrivilegedSignIn[]
		accountsTruncated: boolean
		/** The list stops at its oldest `SIGN_IN_SIGNALS_LIMIT`; a reader resumes after the last one it got. */
		privilegedTruncated: boolean
	}
	| { ok: false; reason: 'invalid_window' }

export interface IamSignInSignalsRpc {
	signInSignals(input: SignInSignalsInput): Promise<SignInSignalsResult>
}

/**
 * Where the proxy answers the handoff, on every app host it fronts. Reserved: an app route at this
 * path is shadowed by the proxy and never reaches the upstream, so it is deliberately namespaced.
 */
export const AUTH_CALLBACK_PATH = '/__fabrika/auth/callback'

/** Query parameter carrying the single-use code on the callback. */
export const AUTH_CODE_PARAM = 'code'

/** Public nonce that selects the app-host handoff cookie on the callback. */
export const AUTH_HANDOFF_STATE_PARAM = 'state'

/** S256 challenge sent to IAM when the proxy starts a handoff. */
export const AUTH_HANDOFF_CHALLENGE_PARAM = 'code_challenge'

/** Dynamic app-host cookie prefix; the public state suffix permits concurrent login tabs. */
export const HANDOFF_COOKIE_PREFIX = '__Host-px_handoff_'

/** A login attempt may wait at IAM or an upstream IdP before the code itself is issued. */
export const HANDOFF_COOKIE_TTL_SECONDS = 10 * 60

/**
 * How long a code may be held before redemption. Seconds, not minutes: it travels in one redirect
 * and is redeemed by the next request, so anything longer is only a larger replay window.
 */
export const AUTH_CODE_TTL_SECONDS = 120

// ── Issuing credentials (issueKey) ──────────────────────────────────────────────
//
// `issueKey` mints an opaque, stored, revocable `px_` credential. It is DELEGATED: the issuer is
// resolved server-side from the forwarded credentials and may only grant what it itself holds.

/** One grant on a `px_` credential — an action pattern + optional scope. */
export interface KeyGrant {
	action: string
	/** Omitted/null = global (the issuer must hold the action globally). */
	scope?: Scope | null
}

/**
 * Create a NEW service (machine) principal and bind the key to it — the folded `issueServiceToken`.
 * The issuer must hold every `permissions` action on `scope` (the same delegation rule as a grant).
 */
export interface IssueKeyServiceSpec {
	/** Display label for the new service principal + the credential. */
	label: string
	/** Inline action patterns granted to the new service principal; delegation-checked on `scope`. */
	permissions: string[]
	/** Scope the grant + the delegation check apply to; omitted/null → global. */
	scope?: Scope | null
}

export interface IssueKeyInput {
	app: string
	/**
	 * The IAM-native credential the ISSUER is resolved from server-side (never self-asserted):
	 * a `px_token` access JWT (verified against IAM's signing keys) or a `px_` key. Null = absent.
	 */
	credential: string | null
	requestId: string
	/**
	 * Create a NEW machine principal and bind the key to it (the folded `issueServiceToken`). When set,
	 * `principalId` / `permissions` (the bind / standalone modes) are ignored.
	 */
	service?: IssueKeyServiceSpec
	/**
	 * Bind to a principal (the credential then carries that principal's LIVE perms; inline
	 * `permissions` downscope it). v1: only the issuer's OWN id. Omit for a standalone credential.
	 */
	principalId?: string
	/** Inline grants — the frozen set (standalone) and/or a downscope restriction (bound). */
	permissions?: KeyGrant[]
	label?: string
	/** Absolute credential expiry (unix seconds), after now and at most `MAX_KEY_LIFETIME_SECONDS` ahead. */
	expiresAt: number
}

/**
 * The longest a `px_` credential `issueKey` writes may live, in every mode. A key is a standing copy
 * of authority that outlives any token it was issued from, so it must end; 30 days is also the
 * builder's device-authorized key lifetime.
 */
export const MAX_KEY_LIFETIME_SECONDS = 30 * 24 * 60 * 60

export type IssueKeyResult =
	/**
	 * Plaintext `px_` token returned ONCE; `id` is the credential's stable handle (revoke). `principalId`
	 * is present when the key is bound to a principal (a `service` create or a self-bind), absent for a
	 * standalone (anonymous) credential.
	 */
	| { ok: true; token: string; id: string; principalId?: string }
	| { ok: false; reason: 'missing_token' | 'invalid_token' | 'unknown_principal' | 'disabled' | 'not_allowed' }

/**
 * A resolved caller identity + its frozen permission snapshot. Produced by `accessClaimsToResolved`
 * from a verified access token (`token.ts`); consumed where a principal's resolved perms are needed
 * as a plain serializable value.
 */
export interface ResolvedPrincipal {
	id: string
	type: PrincipalType
	label: string
	permissions: PermissionEntry[]
	requestId: string
}

export interface AuditInput {
	/**
	 * The caller's verified access token — the one the proxy injected. IAM verifies it and records
	 * the app it was minted for; there is no `app` field, so a caller cannot name another app.
	 */
	credential: string
	requestId: string
	/** NULL for an anonymous-credential event (a share link has no principal). */
	principalId: string | null
	/** Snapshot — survives principal deletion (the credential/token label for anonymous events). */
	principalLabel: string
	/** Set for an anonymous-credential event — the issuing credential id. */
	credentialId?: string
	action: string
	resourceType: string
	resourceId?: string
	diff?: unknown
	metadata?: unknown
}

export interface RevokeKeyInput {
	app: string
	/** The IAM-native credential the CALLER (authorizer) is resolved from; null = absent. */
	credential: string | null
	requestId: string
	/** The credential id (the `id` returned by `issueKey`), NOT the plaintext `px_` token. */
	id: string
}

export type RevokeKeyResult =
	/** `revoked` is false when the credential was already revoked (idempotent). */
	| { ok: true; revoked: boolean }
	| { ok: false; reason: 'missing_token' | 'invalid_token' | 'unknown_principal' | 'disabled' | 'not_allowed' | 'not_found' }

// ── List principals (the app's people directory) ───────────────────────────────
//
// A read-only enumeration of the USER principals who can access an app — its people
// directory. Apps consume it for things IAM isn't the authority on but needs the
// roster for: an assignee picker, an actor/owner label list. The caller is resolved from
// the forwarded Access credentials and the listed app is the aud-VERIFIED app — an operator
// can only enumerate the roster of an app it itself authenticates to (never a self-asserted
// app), so there is no cross-app leak. Services are excluded (machines aren't assignable
// people); each item carries `disabled` so the consumer can grey-out/hide deactivated users.

export interface ListPrincipalsInput {
	/** Self-asserted caller app id; superseded by the credential's aud on a valid `px_token`. */
	app: string
	/** The IAM-native credential the CALLER is resolved from (px_token / px_ key); null = absent. */
	credential: string | null
	requestId: string
}

export interface PrincipalListItem {
	/** IAM principal id (UUIDv7) — stable, safe to store on domain rows (assignee/actor). */
	id: string
	type: PrincipalType
	/** Human-readable: the user's email. */
	label: string
	/** The user's email (users always have one; null only defensively). */
	email: string | null
	/** True when the principal is soft-disabled (kept listable so labels still resolve). */
	disabled: boolean
}

export type ListPrincipalsResult =
	| { ok: true; principals: PrincipalListItem[] }
	/** `not_allowed` when the caller has no verified app / no permission on it (a zero-grant user). */
	| { ok: false; reason: 'missing_token' | 'invalid_token' | 'unknown_principal' | 'disabled' | 'not_allowed' }

/**
 * The RPC contract. The Worker's `WorkerEntrypoint` `implements IamRpc`; the SDK types its
 * binding as `Service<IamRpc>` (so the SDK never imports the Worker). Methods return plain
 * serializable objects (RPC-friendly).
 */
export interface IamRpc {
	inspectDeviceAuthorization(input: InspectDeviceAuthorizationInput): Promise<InspectDeviceAuthorizationResult>
	approveDeviceAuthorization(input: ApproveDeviceAuthorizationInput): Promise<ApproveDeviceAuthorizationResult>
	denyDeviceAuthorization(input: InspectDeviceAuthorizationInput): Promise<DenyDeviceAuthorizationResult>
	listOwnDeviceAuthorizations(input: ListOwnDeviceAuthorizationsInput): Promise<ListOwnDeviceAuthorizationsResult>
	/**
	 * Mint a short-lived, per-app permission token from the browser's SSO session — the
	 * IAM-native auth path. The SDK middleware calls this only when its cached permission
	 * token is missing/near-expiry (≈ once per TTL), NOT per request: every other request verifies
	 * the cached token locally against `getJwks`.
	 */
	mintToken(input: MintTokenInput): Promise<MintTokenResult>
	/**
	 * Mint a per-app access token from an opaque `px_` credential (API key / share link) — the other
	 * front over the same resolve→sign core as `mintToken`. Called by the SDK middleware once per TTL
	 * when a request carries a `px_` bearer/path credential; every other request verifies the cached
	 * token locally. Fails closed (`invalid_key`/`unknown_principal`/`disabled`).
	 */
	mintFromKey(input: MintFromKeyInput): Promise<MintFromKeyResult>
	/**
	 * Mint an opaque, stored, revocable `px_` credential (API key / share link). Delegated: the issuer
	 * is resolved from the forwarded credentials and may only grant what it holds, only exact actions of the
	 * app's catalog, and only with an expiry inside `MAX_KEY_LIFETIME_SECONDS`. Returns the
	 * plaintext token ONCE; `id` is the durable handle for revoke.
	 */
	issueKey(input: IssueKeyInput): Promise<IssueKeyResult>
	/**
	 * The public signing key set. The SDK fetches it ONCE per isolate (cached) over the binding —
	 * which never traverses the Access edge — then verifies every permission token locally.
	 */
	getJwks(): Promise<Jwks>
	audit(event: AuditInput): Promise<void>
	/**
	 * List the USER principals who can access the caller's app (its people directory). The caller
	 * is resolved from the forwarded Access credentials and the app is the aud-VERIFIED app — so an
	 * operator only ever sees its own app's roster. Authorized for any member that holds at least
	 * one permission on the app; a zero-grant authenticated user gets `not_allowed`. Read-only.
	 */
	listPrincipals(input: ListPrincipalsInput): Promise<ListPrincipalsResult>
	/**
	 * Revoke a previously-issued opaque `px_` credential (an API key / share link) by id. The caller
	 * is resolved from the forwarded Access credentials and authorized: the credential must be bound to
	 * the caller's verified app (any other is `not_found`); then the original issuer may always revoke,
	 * and otherwise, for an anonymous credential, the caller must hold every granted action (an
	 * admin / app-wide operator). Idempotent — revoking an already-revoked credential returns
	 * `{ ok: true, revoked: false }`. An unknown id returns `{ ok: false, reason: 'not_found' }`.
	 */
	revokeKey(input: RevokeKeyInput): Promise<RevokeKeyResult>
}
