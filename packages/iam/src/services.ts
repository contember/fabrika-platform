import { LOCAL_ENVIRONMENT, readEnvironmentName } from '@fabrika/auth-core'
import type { EmailSender } from '@fabrika/email'
import { ResendEmailSender } from '@fabrika/email/resend'
import { z } from 'zod'
import { type DataAuthorityRegistration, parseDataAuthorityConfig } from './data-authority-config'
import { type DataAuthorityInspectionRegistration, parseDataAuthorityInspectionConfig } from './data-authority-inspection-config'
import { type DataAuthorityProvisioningPolicy, parseDataAuthorityProvisioningConfig } from './data-authority-provisioning-config'
import type { IamRepositories } from './db'
import { type DelegationRefreshRegistration, parseDelegationRefreshConfig } from './delegation-refresh-config'
import { normalizeEmailIdentity } from './email-identity'
import type { Env } from './env'
import { type OAuthConfig, parseOAuthConfig } from './oauth-config'
import { OidcClient } from './oidc'
import { normalizeOrigin } from './origin'
import { type PasswordHasher, WebCryptoPasswordHasher } from './password-crypto'
import { normalizeProvisioningAdminKey } from './secret'

/**
 * Pre-wired services + parsed config for every request. Handlers take `Services`
 * (or pick what they need off it) instead of reaching into `env` directly —
 * keeps them decoupled from the CF binding shape and easier to test.
 */
export interface Services {
	readonly repositories: IamRepositories
	/** OIDC relying-party client. Null when the method is disabled. */
	readonly oidc: OidcClient | null
	readonly passwordHasher: PasswordHasher
	readonly email: EmailSender | null
	readonly config: Config
}

export interface Config {
	readonly dataAuthorityInspection?: readonly DataAuthorityInspectionRegistration[]
	readonly dataAuthorityProvisioning?: readonly DataAuthorityProvisioningPolicy[]
	readonly delegationRefresh?: readonly DelegationRefreshRegistration[]
	readonly dataAuthority?: readonly DataAuthorityRegistration[]
	readonly oauth?: OAuthConfig
	/**
	 * The central human-admission allowlist — who may self-provision as a HUMAN at login. A `*` entry
	 * in either list means admit-all; otherwise an exact email or matching domain. Owned by propustka
	 * (deploy vars `FABRIKA_IAM_HUMAN_EMAIL_DOMAINS` / `FABRIKA_IAM_HUMAN_EMAILS`).
	 */
	readonly human: {
		readonly emailDomains: readonly string[]
		readonly emails: readonly string[]
	}
	/** Bootstrap-admin emails (normally empty). Always admitted; resolve to the global `admin` role. */
	readonly bootstrapAdmins: ReadonlySet<string>
	/**
	 * Canonical browser origins allowed to drive `/admin/*` with an ambient cookie (`ADMIN_ORIGINS`).
	 * Empty = no browser may write; a machine caller presenting only a bearer is unaffected.
	 */
	readonly adminOrigins: readonly string[]
	/**
	 * App ids whose proxy-injected access token may administer `/admin/*` (`ADMIN_AUDIENCES`).
	 * EMPTY means no JWT may administer at all, which is the fail-closed end of the same registry.
	 */
	readonly adminAudiences: ReadonlySet<string>
	readonly environment: string
	/** Create a real local admin session without contacting an external OIDC provider. */
	readonly localDevLogin: boolean
	readonly authentication: {
		readonly oidc: { readonly enabled: boolean }
		readonly password: { readonly enabled: boolean }
	}
	// ── propustka-native auth ──
	/** propustka's own origin — the `iss` of minted tokens and the OIDC redirect base. */
	readonly issuer: string
}

/** Parse a JSON array of strings (the central human-domain/email lists); [] on anything malformed. */
const stringArraySchema = z.array(z.unknown()).transform((values) => values.filter((value): value is string => typeof value === 'string'))

function parseStringArray(raw: string): string[] {
	try {
		const parsed = stringArraySchema.safeParse(JSON.parse(raw))
		return parsed.success ? parsed.data : []
	} catch {
		return []
	}
}

/**
 * Parse `ADMIN_ORIGINS` into canonical origins. A malformed entry is REFUSED rather than skipped:
 * this list is the only thing standing between the console and a hostile page, and an operator who
 * typo'd one entry must learn that at boot, not by having it silently do nothing.
 */
function parseAdminOrigins(raw: string): string[] {
	const origins: string[] = []
	for (const value of parseStringArray(raw)) {
		const normalized = normalizeOrigin(value)
		if (normalized === null) {
			throw new Error(`ADMIN_ORIGINS holds a value that is not an absolute http(s) origin: ${value}`)
		}
		if (!origins.includes(normalized)) {
			origins.push(normalized)
		}
	}
	return origins
}

/**
 * The console gateway's app id — the only first-party holder of a JWT that administers IAM, and so
 * the audience an installation gets when it names none.
 */
export const DEFAULT_ADMIN_AUDIENCES: ReadonlySet<string> = new Set(['vozka'])

/** An app id as every fabrika config writes one — the shape an `aud` claim can actually carry. */
const APP_ID = /^[a-z0-9][a-z0-9-]*$/

/**
 * Parse `ADMIN_AUDIENCES` (comma-separated app ids). Unset = `DEFAULT_ADMIN_AUDIENCES`; explicitly
 * empty = no JWT may administer. A malformed entry is REFUSED rather than skipped, like
 * `ADMIN_ORIGINS`: an entry no `aud` can ever equal — a JSON array copied from `ADMIN_ORIGINS`, say —
 * would otherwise read as a registry while admitting nobody.
 */
function parseAdminAudiences(raw: string | undefined): ReadonlySet<string> {
	if (raw === undefined) {
		return DEFAULT_ADMIN_AUDIENCES
	}
	if (raw.trim() === '') {
		return new Set()
	}
	const audiences = new Set<string>()
	for (const entry of raw.split(',')) {
		const app = entry.trim()
		if (!APP_ID.test(app)) {
			throw new Error(`ADMIN_AUDIENCES holds a value that is not an app id: ${entry}`)
		}
		audiences.add(app)
	}
	return audiences
}

function parseBootstrapAdmins(raw: string): Set<string> {
	return new Set(parseStringArray(raw).map(normalizeEmailIdentity).filter((value) => value !== ''))
}

export function parseIamAuthorityConfig(
	env: Pick<
		Env,
		| 'DATA_AUTHORITY_INSPECTION_CONFIG'
		| 'DATA_AUTHORITY_PROVISIONING_CONFIG'
		| 'DELEGATION_REFRESH_CONFIG'
		| 'DATA_AUTHORITY_CONFIG'
		| 'FABRIKA_IAM_PROVISIONING_KEY'
	>,
) {
	const dataAuthorityInspection = parseDataAuthorityInspectionConfig(env.DATA_AUTHORITY_INSPECTION_CONFIG)
	const dataAuthorityProvisioning = parseDataAuthorityProvisioningConfig(env.DATA_AUTHORITY_PROVISIONING_CONFIG)
	const delegationRefresh = parseDelegationRefreshConfig(env.DELEGATION_REFRESH_CONFIG)
	const dataAuthority = parseDataAuthorityConfig(env.DATA_AUTHORITY_CONFIG)
	const privilegedKeys = [
		normalizeProvisioningAdminKey(env.FABRIKA_IAM_PROVISIONING_KEY),
		...dataAuthorityProvisioning.map(policy => policy.secret),
		...delegationRefresh.map(registration => registration.secret),
		...dataAuthority.map(registration => registration.secret),
	]
	if (dataAuthorityInspection.some(registration => privilegedKeys.includes(registration.secret))) {
		throw new Error('IAM inspection requires a separate credential')
	}
	return { dataAuthorityInspection, dataAuthorityProvisioning, delegationRefresh, dataAuthority }
}

export function buildServices(env: Env): Services {
	const authorityConfig = parseIamAuthorityConfig(env)
	// This root's public origin IS `ISSUER`, so `local` cannot survive an IAM that mints tokens for a
	// public name. Enforced here rather than per entrypoint because both engines pass through this
	// function — the same reason `buildOidc` lives here.
	const environment = readEnvironmentName(env.ENVIRONMENT, env.ISSUER)
	const oidcEnabled = parseBooleanSwitch('OIDC_ENABLED', env.OIDC_ENABLED, true)
	const passwordEnabled = parseBooleanSwitch('PASSWORD_ENABLED', env.PASSWORD_ENABLED, false)
	if (!oidcEnabled && !passwordEnabled) {
		throw new Error('At least one authentication method must be enabled')
	}
	const oidc = oidcEnabled ? buildOidc(env) : null
	return {
		repositories: env.REPOSITORIES,
		oidc,
		passwordHasher: new WebCryptoPasswordHasher(),
		email: buildEmailSender(env),
		config: {
			...authorityConfig,
			oauth: parseOAuthConfig(env.OAUTH_CONFIG),
			human: {
				emailDomains: parseStringArray(env.HUMAN_EMAIL_DOMAINS),
				emails: parseStringArray(env.HUMAN_EMAILS),
			},
			bootstrapAdmins: parseBootstrapAdmins(env.IAM_BOOTSTRAP_ADMINS),
			adminOrigins: parseAdminOrigins(env.ADMIN_ORIGINS),
			adminAudiences: parseAdminAudiences(env.ADMIN_AUDIENCES),
			environment,
			localDevLogin: environment === LOCAL_ENVIRONMENT && env.LOCAL_DEV_LOGIN === 'true',
			authentication: {
				oidc: { enabled: oidcEnabled },
				password: { enabled: passwordEnabled },
			},
			issuer: env.ISSUER,
		},
	}
}

function parseBooleanSwitch(name: string, raw: string | undefined, fallback: boolean): boolean {
	if (raw === undefined || raw === '') return fallback
	if (raw === 'true') return true
	if (raw === 'false') return false
	throw new Error(`${name} must be 'true' or 'false'`)
}

function required(name: string, value: string | undefined): string {
	if (value === undefined || value.trim() === '') throw new Error(`${name} is required`)
	return value
}

/**
 * Build the relying-party client, REFUSING an incomplete configuration.
 *
 * The Bun composition has always failed the boot on a missing `OIDC_*`; the Worker used to substitute
 * empty strings and serve an OIDC method that could only fail at the redirect. Two engines, two
 * answers to one misconfiguration — the surviving one is the loud one, on the same reasoning as the
 * proxy's key check and the signing-key refusal: refusing to boot beats booting misconfigured.
 */
function buildOidc(env: Env): OidcClient {
	return new OidcClient({
		issuer: required('OIDC_ISSUER', env.OIDC_ISSUER),
		clientId: required('OIDC_CLIENT_ID', env.OIDC_CLIENT_ID),
		clientSecret: required('OIDC_CLIENT_SECRET', env.OIDC_CLIENT_SECRET),
		redirectUri: `${env.ISSUER}/auth/callback`,
		scopes: env.OIDC_SCOPES ?? '',
		requireVerifiedEmail: env.OIDC_REQUIRE_VERIFIED_EMAIL !== 'false',
	})
}

function buildEmailSender(env: Env): EmailSender | null {
	const provider = env.EMAIL_PROVIDER ?? 'none'
	if (provider === 'none') return null
	if (provider === 'resend') {
		return new ResendEmailSender({
			from: required('EMAIL_FROM', env.EMAIL_FROM),
			apiKey: required('EMAIL_API_KEY', env.EMAIL_API_KEY),
		})
	}
	throw new Error(`Unsupported EMAIL_PROVIDER '${provider}'`)
}
