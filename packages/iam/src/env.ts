import type { SqlDatabase, WaitUntil } from '@fabrika/platform'
import type { IamRepositories } from './db'

/**
 * The IAM service's runtime surface: its two capability handles plus vars/secrets. Single source of
 * truth — every other file imports from here, never re-declares the shape. JSON-typed vars
 * (`HUMAN_EMAIL_DOMAINS`, `HUMAN_EMAILS`, `IAM_BOOTSTRAP_ADMINS`) are parsed once in `buildServices`.
 *
 * `DB` is a runtime port, not a Cloudflare binding, which lets one `Env` serve both entrypoints:
 * on Workers a real `D1Database` satisfies it structurally, and the Bun entrypoint fills it with
 * `PostgresDatabase`. Everything else here is a plain string, so it comes equally from `wrangler`
 * vars or from `process.env`.
 */
export interface Env {
	/** Both policy tables and append-only audit tables (one database). D1 on Workers, Postgres on Bun. */
	DB: SqlDatabase
	/** Persistence capabilities selected by this runtime's composition root. */
	REPOSITORIES: IamRepositories
	/**
	 * JSON array of email domains admitted as a HUMAN at login (e.g. `["mangoweb.cz","contember.com"]`).
	 * A `*` entry means admit anyone. propustka owns this centrally — the login-admission allowlist for
	 * self-provisioning a new identity. Consumed by `/auth/callback`.
	 */
	HUMAN_EMAIL_DOMAINS: string
	/** JSON array of specific emails admitted as a HUMAN, in ADDITION to the domains (a `*` = admit-all). */
	HUMAN_EMAILS: string
	/** JSON array of bootstrap-admin emails (normally empty). Always admitted; resolution-time only. */
	IAM_BOOTSTRAP_ADMINS: string
	/**
	 * JSON array of browser origins allowed to drive `/admin/*` with an ambient session cookie — the
	 * unified console's public origin, and nothing else by default. Deploy var
	 * `FABRIKA_IAM_ADMIN_ORIGINS`.
	 *
	 * It is a REGISTRY, not an inference. The console is fronted by the control plane's own domain and
	 * IAM has no way to derive it; the previous code compared against IAM's issuer, which the browser
	 * never sends, and the gateway rewrote the header to match — which both broke every console write
	 * and hid the real requirement. Empty/unset means no browser may write, which is the fail-closed
	 * default a machine caller (bearer, no cookie) is deliberately exempt from.
	 */
	ADMIN_ORIGINS: string
	/**
	 * Comma-separated app ids whose proxy-injected access token may administer `/admin/*` — the
	 * console gateway, and nothing else. Deploy var `FABRIKA_IAM_ADMIN_AUDIENCES`. Unset means the
	 * console's own app id; an explicitly empty value means no JWT may administer at all.
	 *
	 * A REGISTRY for the same reason `ADMIN_ORIGINS` is one: every application in the installation
	 * receives the administrator's token in cleartext, so without a named audience any of them could
	 * replay it here.
	 */
	ADMIN_AUDIENCES?: string
	OAUTH_CONFIG?: string
	/** Secret JSON: each trusted data registration contains its own transport credential. */
	DATA_AUTHORITY_CONFIG?: string
	DATA_AUTHORITY_PROVISIONING_CONFIG?: string
	/** Secret JSON: read-only callers with exact enrolled-target/source allowlists and separate keys. */
	DATA_AUTHORITY_INSPECTION_CONFIG?: string
	DELEGATION_REFRESH_CONFIG?: string
	/** `local` / `stage` / `prod`. */
	ENVIRONMENT: string
	/** Explicit local-only human login bypass. Ignored unless `ENVIRONMENT=local`. */
	LOCAL_DEV_LOGIN?: string
	/** Independent authentication-method switches. Absent preserves the legacy OIDC-only mode. */
	OIDC_ENABLED?: string
	PASSWORD_ENABLED?: string
	/** Shared email transport. `none` or absent disables delivery; `resend` requires sender and API key. */
	EMAIL_PROVIDER?: string
	EMAIL_FROM?: string
	EMAIL_API_KEY?: string

	// ── propustka-native auth (propustka issues its own tokens; see token.ts / signing.ts) ──

	/**
	 * propustka's OWN origin, e.g. `https://propustka.example.com` — the `iss` of every minted
	 * token AND the base for the OIDC redirect URI. Derived from `FABRIKA_IAM_HOSTNAME` at
	 * deploy time; a localhost value locally.
	 */
	ISSUER: string
	/**
	 * **Secret.** JSON array of ES256 (EC P-256) PRIVATE JWKs. Index 0 is the active signer; all are
	 * published in the JWKS so a rotation key verifies before it signs. Empty locally → an ephemeral
	 * key is generated per isolate (dev only). Never placed in `vars` — provisioned as a Worker secret
	 * (`wrangler secret put` remote / `.dev.vars` local).
	 */
	FABRIKA_IAM_SIGNING_KEYS: string
	/**
	 * **Secret.** A single operator-generated provisioning `px_` key, or empty to disable (the default).
	 * Held ONLY here — never in the DB. A bearer whose hash matches it resolves a synthetic global-admin
	 * in `resolveCaller` (the machine analog of `IAM_BOOTSTRAP_ADMINS`): it lets a control plane bootstrap
	 * itself — reconcile app schemas / issue the first admin key — before any DB-backed admin credential
	 * exists. Provisioned as a Worker secret (`wrangler secret put` remote / `.dev.vars` local), never in
	 * `vars`. Rotate by changing the env value.
	 */
	FABRIKA_IAM_PROVISIONING_KEY: string
	/**
	 * OIDC provider issuer URL (e.g. `https://accounts.google.com`, an Auth0/Okta/Keycloak/Entra
	 * tenant). propustka discovers the endpoints from `${OIDC_ISSUER}/.well-known/openid-configuration`
	 * — so ANY OIDC provider works via config, no per-provider code.
	 */
	OIDC_ISSUER?: string
	/** OIDC client id (public). The SSO upstream — propustka federates here for human login. */
	OIDC_CLIENT_ID?: string
	/** **Secret.** OIDC client secret (the code-exchange credential). */
	OIDC_CLIENT_SECRET?: string
	/** Space-separated OIDC scopes; empty → `openid email profile`. */
	OIDC_SCOPES?: string
	/** `'false'` to accept logins whose `email_verified` claim is absent (an IdP that omits it); else verified is required. */
	OIDC_REQUIRE_VERIFIED_EMAIL?: string
}

/**
 * The slice of a request's runtime context the service actually uses: keeping work alive past the
 * response. Deliberately NOT `ExecutionContext` — that type only exists on Workers, and a handler
 * typed against it could not be called from a Bun process without inventing the rest of it. A real
 * `ExecutionContext` satisfies this structurally, so the Worker entrypoint passes `this.ctx`
 * unchanged; the Bun entrypoint passes `createBackgroundTasks()` from `@fabrika/platform-node`.
 */
export interface RequestContext {
	readonly waitUntil: WaitUntil
}
