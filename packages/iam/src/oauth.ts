import {
	AGENT_CLIENT_ID,
	type AgentGrantScope,
	buildResourceAccessClaims,
	DEFAULT_TOKEN_TTL_SECONDS,
	type KeyGrant,
	narrowToClientGrant,
	OAUTH_CLI_CLIENT_ID,
	parseAgentGrantScope,
	parseJsonStringArray,
	parseOAuthScopes,
	type PermissionEntry,
} from '@fabrika/auth-core'
import {
	AGENT_GRANT_MAX_LIFETIME_SECONDS,
	IAM_ADMIN_GRANT_MAX_LIFETIME_SECONDS,
	IAM_ADMIN_RPC_PATH,
	OAUTH_CLI_GRANT_MAX_LIFETIME_SECONDS,
	OAUTH_DEVICE_CODE_GRANT_TYPE,
	OAUTH_IDENTITY_SCOPE,
	type OAuthAuthorizationRequest,
	type OAuthClientMetadataDocument,
	type OAuthIdentityRole,
	type OAuthResourceDto,
	type OAuthRevocationRequest,
	type OAuthTokenRequest,
	type OAuthTokenResponse,
	resolveOAuthScopeToken,
} from '@fabrika/iam-contract'
import { uuidv7 } from '@fabrika/platform'
import { agentScopeDeclared, applicationResource } from './agent-resource'
import { sessionAllowed, sessionEndsAt, sessionUsable } from './auth'
import { grantConsentRule } from './consent-boxes'
import { type AuditEventInput, type AuthorityRepositories, type OAuthGrantRow, type PrincipalRow, principalStatus, type SessionRow } from './db'
import type { Env } from './env'
import { parseJsonOrNull } from './json'
import { clientMetadata } from './oauth-client'
import { registeredClient } from './oauth-clients'
import type { ManagedOAuthClient, OAuthConfig } from './oauth-config'
import { pkceChallenge } from './oidc'
import type { StoredConsent } from './repositories/oauth'
import { unixNow } from './repositories/sql'
import { authorityDeadline, resolveAuthorityAt } from './resolve'
import { generateToken, hashToken, timingSafeEqualHex } from './secret'
import type { Services } from './services'
import { getSigner, verifyResourceAccessToken } from './signing'
import { boundedToken, mailboxClaim } from './tokens'

/** An authorization code is redeemed by the client's back end within seconds of the redirect. */
export const OAUTH_CODE_TTL_SECONDS = 60

type SigningEnv = Pick<Env, 'FABRIKA_IAM_SIGNING_KEYS' | 'ENVIRONMENT'>

/**
 * A client an authorization or token request comes from: an operator-registered CIMD client, the installation's own
 * command-line client, or the agent client (ADR-0090); IAM knows the last two, both public, without a document. Neither
 * has a redirect URI, so neither completes an authorization request; each redeems its device grants and refreshes them.
 */
export type EstablishedClient =
	| { kind: 'managed'; registration: ManagedOAuthClient; metadata: OAuthClientMetadataDocument }
	| { kind: 'cli'; clientId: string }
	| { kind: 'agent'; clientId: typeof AGENT_CLIENT_ID }

export type ManagedClient = Extract<EstablishedClient, { kind: 'managed' }>

/** The grant types a client may use at the token endpoint besides the device grant: its document's, or refresh alone. */
function clientGrantTypes(client: EstablishedClient): readonly string[] {
	return client.kind === 'managed' ? client.metadata.grant_types : ['refresh_token']
}

/**
 * Whether a configured `resource` is served to a client of `kind`: to the command-line client or to the managed
 * clients, never to both. The agent client is served none: it is served application resources alone (`applicationResource`).
 */
export function servesClient(resource: OAuthResourceDto, kind: EstablishedClient['kind']): boolean {
	return kind !== 'agent' && (resource.client === 'cli') === (kind === 'cli')
}

/** The resources a grant was given for: every token it mints names one of them. */
export function grantResources(grant: Pick<OAuthGrantRow, 'resource' | 'resources'>): string[] {
	const stored = grant.resources === null ? null : storedResourceList(grant.resources)
	return stored ?? [grant.resource]
}

/** A stored JSON list of resources, or null when it is not one. */
export function storedResourceList(text: string): string[] | null {
	const value = parseJsonOrNull(text)
	return Array.isArray(value) && value.length > 0 && value.every((entry): entry is string => typeof entry === 'string') ? value : null
}

/**
 * Resolve a client and its redirect URI. Until this succeeds nothing may be redirected to
 * `redirect_uri`. An unregistered client id is refused before any metadata fetch.
 */
export async function establishClient(services: Services, clientId: string, redirectUri: string): Promise<ManagedClient | null> {
	const registration = await registeredClient(services, clientId)
	if (registration === null || !registration.redirectUris.includes(redirectUri)) return null
	const metadata = await clientMetadata(registration)
	if (metadata === null || !metadata.redirect_uris.includes(redirectUri)) return null
	return { kind: 'managed', registration, metadata }
}

/** What a consent grants: a registered resource, or an identity-only client's own resource. */
export type AuthorizationTarget = Pick<OAuthResourceDto, 'app' | 'resource'>

/** Record the consent and return the plaintext authorization code — the only time it exists. */
export async function grantAuthorization(
	services: Services,
	input: {
		request: OAuthAuthorizationRequest
		resource: AuthorizationTarget
		scopes: string[]
		session: SessionRow
		consent: StoredConsent
		requestId: string
	},
): Promise<string> {
	const now = unixNow()
	const code = generateToken()
	const grant: OAuthGrantRow = {
		id: uuidv7(),
		principal_id: input.session.principal_id,
		session_id: input.session.id,
		client_id: input.request.client_id,
		app: input.resource.app,
		resource: input.resource.resource,
		resources: null,
		scopes: JSON.stringify(input.scopes),
		created_at: now,
		expires_at: input.session.expires_at,
		revoked_at: null,
		agent_label: null,
		passkey_confirmed_at: null,
		passkey_credential_id: null,
		...input.consent,
	}
	await services.repositories.oauth.createGrant(
		grant,
		{
			token_hash: await hashToken(code),
			redirect_uri: input.request.redirect_uri,
			challenge: input.request.code_challenge,
			expires_at: Math.min(now + OAUTH_CODE_TTL_SECONDS, input.session.expires_at),
		},
		{
			requestId: input.requestId,
			principalId: input.session.principal_id,
			principalLabel: input.session.principal_id,
			app: 'propustka',
			action: 'iam.oauth.grant.create',
			resourceType: 'oauth_grant',
			resourceId: grant.id,
			metadata: { ...grantRecord(grant), resource: input.resource.resource, scopes: input.scopes, ...namedRecord(grant) },
		},
	)
	return code
}

/** RFC 6749 §5.2 and RFC 8628 §3.5: what a refused token request answers. */
export type OAuthTokenError =
	| 'invalid_grant'
	| 'invalid_target'
	| 'unauthorized_client'
	| 'authorization_pending'
	| 'slow_down'
	| 'access_denied'
	| 'expired_token'

export type OAuthTokenOutcome = { ok: true; body: OAuthTokenResponse } | { ok: false; error: OAuthTokenError }

/** Redeem a code or rotate a refresh token for a client `authenticateOAuthClient` established. */
export async function exchangeOAuthToken(
	services: Services,
	env: SigningEnv,
	client: EstablishedClient,
	input: Exclude<OAuthTokenRequest, { grant_type: typeof OAUTH_DEVICE_CODE_GRANT_TYPE }>,
	requestId: string,
): Promise<OAuthTokenOutcome> {
	const grantTypes = clientGrantTypes(client)
	if (input.grant_type === 'authorization_code') {
		// RFC 6749 §5.2: the CLI client may not use this grant type; refused before the code is spent.
		return client.kind === 'managed' ? redeemCode(services, env, client.metadata, input, requestId) : { ok: false, error: 'unauthorized_client' }
	}
	return rotateRefreshToken(services, env, grantTypes, input, requestId)
}

async function redeemCode(
	services: Services,
	env: SigningEnv,
	metadata: OAuthClientMetadataDocument,
	input: Extract<OAuthTokenRequest, { grant_type: 'authorization_code' }>,
	requestId: string,
): Promise<OAuthTokenOutcome> {
	const repository = services.repositories.oauth
	const now = unixNow()
	const hash = await hashToken(input.code)
	// Spent before any comparison, so every presentation of a code is its last — a wrong verifier included.
	const code = await repository.consumeCode(hash, now)
	if (code === null) {
		const spent = await repository.code(hash)
		// A replayed code may mean it leaked; RFC 6749 §4.1.2 says revoke what it issued.
		if (spent !== null) await revokeReplayed(services, spent.grant_id, now, requestId, 'code_replay')
		return { ok: false, error: 'invalid_grant' }
	}
	const grant = await repository.grant(code.grant_id)
	const proof = timingSafeEqualHex(await hashToken(await pkceChallenge(input.code_verifier)), await hashToken(code.challenge))
	if (
		!proof || code.expires_at <= now || grant === null || grant.client_id !== input.client_id || !grantResources(grant).includes(input.resource)
		|| code.redirect_uri !== input.redirect_uri
	) {
		return { ok: false, error: 'invalid_grant' }
	}
	const access = await mintForGrant(services, env, grant, input.resource, now)
	if (access === null) return { ok: false, error: 'invalid_grant' }
	if (!metadata.grant_types.includes('refresh_token')) return { ok: true, body: access }
	const refreshToken = generateToken()
	await repository.insertRefreshToken({ token_hash: await hashToken(refreshToken), grant_id: grant.id, expires_at: grant.expires_at })
	return { ok: true, body: { ...access, refresh_token: refreshToken } }
}

async function rotateRefreshToken(
	services: Services,
	env: SigningEnv,
	grantTypes: readonly string[],
	input: Extract<OAuthTokenRequest, { grant_type: 'refresh_token' }>,
	requestId: string,
): Promise<OAuthTokenOutcome> {
	if (!grantTypes.includes('refresh_token')) return { ok: false, error: 'invalid_grant' }
	const repository = services.repositories.oauth
	const now = unixNow()
	const hash = await hashToken(input.refresh_token)
	const unspent = await repository.refreshToken(hash)
	if (unspent === null || unspent.used_at !== null) return refuseRefresh(services, hash, now, requestId)
	const grant = await repository.grant(unspent.grant_id)
	if (unspent.expires_at <= now || grant === null || grant.client_id !== input.client_id) return { ok: false, error: 'invalid_grant' }
	// RFC 8707: a live token asking for a resource its grant does not cover is refused unspent, so the client keeps it.
	if (!grantResources(grant).includes(input.resource)) return { ok: false, error: 'invalid_target' }
	// Minted before the token is spent, so a mint that fails or throws leaves the client its token to try again.
	const access = await mintForGrant(services, env, grant, input.resource, now)
	if (access === null) return { ok: false, error: 'invalid_grant' }
	// The consumption still decides: of two presentations racing past the read above, only one is answered.
	if ((await repository.consumeRefreshToken(hash, now)) === null) return refuseRefresh(services, hash, now, requestId)
	const next = generateToken()
	await repository.insertRefreshToken({ token_hash: await hashToken(next), grant_id: grant.id, expires_at: grant.expires_at })
	return { ok: true, body: { ...access, refresh_token: next } }
}

/** A refresh token that is unknown, or spent: a rotated token presented again means one of its holders is not the client. */
async function refuseRefresh(services: Services, hash: string, now: number, requestId: string): Promise<OAuthTokenOutcome> {
	const spent = await services.repositories.oauth.refreshToken(hash)
	// The grant is the family.
	if (spent !== null) await revokeReplayed(services, spent.grant_id, now, requestId, 'refresh_replay')
	return { ok: false, error: 'invalid_grant' }
}

/** RFC 7009: revoking either token kind revokes its grant. An unknown or foreign token is a silent no-op. */
export async function revokeOAuthToken(services: Services, env: SigningEnv, input: OAuthRevocationRequest, requestId: string): Promise<void> {
	const repository = services.repositories.oauth
	const now = unixNow()
	const refresh = await repository.refreshToken(await hashToken(input.token))
	if (refresh !== null) {
		const grant = await repository.grant(refresh.grant_id)
		if (grant !== null && grant.client_id === input.client_id) {
			await repository.revokeGrant(grant.id, now, grantRevocation(requestId, grant, 'client_revocation'))
		}
		return
	}
	const claims = await verifyResourceAccessToken(await getSigner(env), input.token, { issuer: services.config.issuer })
	if (claims?.oauth === undefined || claims.oauth.clientId !== input.client_id) return
	const grant = await repository.grant(claims.oauth.grantId)
	if (grant !== null && grant.client_id === input.client_id && grant.principal_id === claims.sub) {
		await repository.revokeGrant(grant.id, now, grantRevocation(requestId, grant, 'client_revocation'))
	}
}

/** Revoke the grant a replayed code, refresh token or device code gave, when it still exists. */
export async function revokeReplayed(
	services: Services,
	grantId: string,
	now: number,
	requestId: string,
	reason: 'code_replay' | 'refresh_replay' | 'device_code_replay',
): Promise<void> {
	const grant = await services.repositories.oauth.grant(grantId)
	if (grant !== null) await services.repositories.oauth.revokeGrant(grant.id, now, grantRevocation(requestId, grant, reason))
}

/** An access token for `resource`, one of the grant's resources, carrying the grant's live authority there. */
export async function mintForGrant(
	services: Services,
	env: SigningEnv,
	grant: OAuthGrantRow,
	resource: string,
	now: number,
): Promise<OAuthTokenResponse | null> {
	const authority = await grantAuthority(services, grant, now, resource)
	if (authority === null) return null
	// A replay or a revocation may have landed while authority was resolved; read the grant once more.
	const current = await services.repositories.oauth.grant(grant.id)
	if (current === null || current.revoked_at !== null) return null
	const expiresAt = Math.min(now + DEFAULT_TOKEN_TTL_SECONDS, grant.expires_at, authority.expiresAt ?? Number.POSITIVE_INFINITY)
	const claims = buildResourceAccessClaims({
		iss: services.config.issuer,
		app: grant.app,
		resource,
		subject: authority.principal.id,
		label: authority.principal.label,
		permissions: authority.permissions,
		issuedAt: now,
		expiresAt,
		clientId: grant.client_id,
		scopes: authority.scopes,
		grantId: grant.id,
		tokenId: uuidv7(),
		...(authority.identity === undefined ? {} : { ...mailboxClaim(authority.principal), ...authority.identity }),
	})
	const token = await boundedToken((await getSigner(env)).signResourceToken(claims), { app: grant.app, subject: authority.principal.id })
	if (token === null) return null
	return {
		access_token: token,
		token_type: 'Bearer',
		expires_in: expiresAt - now,
		scope: authority.scopes.join(' '),
	}
}

/**
 * What a grant's next token carries. `identity` is present on an identity resource's: its roles, when it declares them.
 * `agent` is present on an application resource's (ADR-0090): the grant's scope and actions, which the exchange applies to the
 * person's live permissions; the resource token itself carries none.
 */
export interface GrantAuthority {
	principal: PrincipalRow
	scopes: string[]
	permissions: PermissionEntry[]
	expiresAt: number | null
	identity?: { roles?: string[] }
	agent?: AgentGrantScope
}

/**
 * Everything a grant needs to still mean something, checked at every code exchange and refresh: the
 * grant live, its client and resource still configured, the IAM session it was given under live and
 * usable, the principal an active user. The permissions are resolved live, never from the consent. `reads` answers the
 * login, the person and a scoped grant's authority: the database, or one batch read for this decision.
 */
export async function grantAuthority(
	services: Services,
	grant: OAuthGrantRow,
	now: number,
	resourceUri: string = grant.resource,
	reads: AuthorityRepositories = services.repositories,
): Promise<GrantAuthority | null> {
	const config = services.config.oauth
	if (config === null || grant.revoked_at !== null || grant.expires_at <= now || !grantResources(grant).includes(resourceUri)) return null
	const scopes = parseOAuthScopes(parseJsonOrNull(grant.scopes))
	const ceiling = scopes === null ? null : await grantCeiling(services, config, grant, resourceUri, scopes)
	if (scopes === null || ceiling === null) return null
	const session = await reads.sessions.getActiveSessionById(grant.session_id)
	if (session === null || session.app !== null || session.principal_id !== grant.principal_id || !sessionUsable(session, services.config, now)) {
		return null
	}
	const principal = await reads.principals.getPrincipalById(grant.principal_id)
	if (principal === null || principal.type !== 'user' || principalStatus(principal) !== 'active') return null
	if (!sessionAllowed(session, principal, services.config)) return null
	if (ceiling.kind === 'application') {
		return { principal, scopes, permissions: [], expiresAt: sessionEndsAt(session, services.config), agent: ceiling.granted }
	}
	if (ceiling.kind === 'identity') {
		// An identity resource's token names the person and carries no permission. With declared roles it names those
		// the person holds, and a person holding none gets no token: the grant stops at the next refresh.
		const sessionEnd = sessionEndsAt(session, services.config)
		if (ceiling.roles === undefined) return { principal, scopes, permissions: [], expiresAt: sessionEnd, identity: {} }
		const held = await heldIdentityRoles(services, principal, grant.app, ceiling.roles)
		if (held === null) return null
		const expiresAt = Math.min(held.until ?? Number.POSITIVE_INFINITY, sessionEnd)
		return { principal, scopes, permissions: [], expiresAt, identity: { roles: held.keys } }
	}
	const live = await resolveAuthorityAt({ repositories: reads, config: services.config }, principal, grant.app)
	const permissions = narrowToClientGrant(live.permissions, ceiling.permissions, await grantConsentRule({ repositories: reads }, grant))
	// A refreshed token ends with its login too: an OIDC login issued before the cap stores a later expiry than its end.
	const expiresAt = Math.min(authorityDeadline(live, permissions, now) ?? Number.POSITIVE_INFINITY, sessionEndsAt(session, services.config))
	return { principal, scopes, permissions, expiresAt }
}

type GrantCeiling =
	| { kind: 'identity'; roles: readonly OAuthIdentityRole[] | undefined }
	| { kind: 'scoped'; permissions: KeyGrant[] }
	| { kind: 'application'; granted: AgentGrantScope }

/**
 * What a grant's token may carry at `resourceUri` under the current configuration, or null when its client or resource
 * is no longer configured for it. An identity-only client is served its own resource alone, so a grant it holds for
 * any other one (given before it was bound) mints nothing, and a grant for an identity resource carries no permission.
 * The agent client is served application environments alone: one that still admits `agent`, under one scope whose
 * narrowed dimension the environment still declares (ADR-0090).
 */
async function grantCeiling(
	services: Services,
	config: OAuthConfig,
	grant: OAuthGrantRow,
	resourceUri: string,
	scopes: readonly string[],
): Promise<GrantCeiling | null> {
	if (grant.client_id === AGENT_CLIENT_ID) {
		// The approval page offers an agent thirty days at most; a longer grant mints nothing, however it was written.
		if (grant.expires_at - grant.created_at > AGENT_GRANT_MAX_LIFETIME_SECONDS) return null
		const resource = await applicationResource(services, resourceUri)
		const granted = parseAgentGrantScope(scopes)
		if (resource === null || resource.app !== grant.app || granted === null || !await agentScopeDeclared(services, grant.app, granted.scope)) {
			return null
		}
		return { kind: 'application', granted }
	}
	const cli = grant.client_id === OAUTH_CLI_CLIENT_ID
	// The approval page offers the command-line client a week at most; a longer grant mints nothing, however it was written.
	if (cli && grant.expires_at - grant.created_at > OAUTH_CLI_GRANT_MAX_LIFETIME_SECONDS) return null
	const client = cli ? null : await registeredClient(services, grant.client_id)
	if (!cli && client === null) return null
	const identity = client?.identity
	if (identity !== undefined) {
		const matches = identity.resource === resourceUri && identity.app === grant.app && sameScopes(scopes, [OAUTH_IDENTITY_SCOPE])
		return matches ? { kind: 'identity', roles: identity.roles } : null
	}
	const resource = config.resources.find((entry) =>
		entry.resource === resourceUri && entry.app === grant.app && servesClient(entry, cli ? 'cli' : 'managed')
	)
	// The approval page offers an administration grant one hour at most; a longer one mints nothing, however it was written.
	if (
		resource !== undefined && isIamAdminResource(services, resource.resource)
		&& grant.expires_at - grant.created_at > IAM_ADMIN_GRANT_MAX_LIFETIME_SECONDS
	) {
		return null
	}
	const permissions = resource === undefined ? null : scopeCeiling(resource, scopes)
	return permissions === null ? null : { kind: 'scoped', permissions }
}

/**
 * The declared roles `principal` holds at an external application, in the registration's order (key order from the
 * registry), and when the earliest of them ends (null: none ends); null when it holds none. Only a global grant of a declared role counts, and only for an
 * internal principal: an external one holds nothing but roles its application declares external (ADR-0051).
 */
export async function heldIdentityRoles(
	services: Services,
	principal: PrincipalRow,
	app: string,
	declared: readonly OAuthIdentityRole[],
): Promise<{ keys: string[]; until: number | null } | null> {
	if (principal.affiliation !== 'internal') return null
	const grants = await services.repositories.grants.getActiveGrantsForApp(principal.id, app, { includeCrossApp: false })
	const held = new Map<string, number | null>()
	for (const grant of grants) {
		const key = grant.role_key
		if (key === null || grant.app !== app || grant.scope_type !== null || !declared.some((role) => role.key === key)) continue
		const known = held.get(key)
		// A role holds until the last of its grants ends.
		held.set(key, known === undefined ? grant.expires_at : known === null || grant.expires_at === null ? null : Math.max(known, grant.expires_at))
	}
	const keys = declared.map((role) => role.key).filter((key) => held.has(key))
	if (keys.length === 0) return null
	const ends = [...held.values()].filter((until): until is number => until !== null)
	return { keys, until: ends.length === 0 ? null : Math.min(...ends) }
}

/** Whether `resourceUri` is this IAM's own administration resource (ADR-0049 rule 2). */
export function isIamAdminResource(services: Services, resourceUri: string): boolean {
	return resourceUri === `${services.config.issuer}${IAM_ADMIN_RPC_PATH}`
}

function sameScopes(scopes: readonly string[], expected: readonly string[]): boolean {
	return scopes.length === expected.length && scopes.every((scope, index) => scope === expected[index])
}

/** The union of the scopes' grants, or null when a scope is no longer configured. */
export function scopeCeiling(resource: OAuthResourceDto, scopes: readonly string[]): KeyGrant[] | null {
	const ceiling: KeyGrant[] = []
	for (const scope of scopes) {
		const permissions = resolveOAuthScopeToken(scope, resource)
		if (permissions === null) return null
		ceiling.push(...permissions)
	}
	return ceiling
}

/** The record of a grant's revocation: by its client, or by IAM on a replayed code or refresh token. */
export function grantRevocation(
	requestId: string,
	grant: OAuthGrantRow,
	reason: 'code_replay' | 'refresh_replay' | 'device_code_replay' | 'client_revocation',
): AuditEventInput {
	return {
		requestId,
		principalId: null,
		principalLabel: 'oauth-client',
		app: 'propustka',
		action: 'iam.oauth.grant.revoke',
		resourceType: 'oauth_grant',
		resourceId: grant.id,
		metadata: { ...grantRecord(grant), reason },
	}
}

/** The actions the person allowed a client by name (ADR-0109), in the record of a grant whose scopes alone do not say it. */
export function namedRecord(grant: Pick<OAuthGrantRow, 'named_actions'>): { namedActions?: string[] } {
	return grant.named_actions === null ? {} : { namedActions: parseJsonStringArray(grant.named_actions) }
}

/** What every record of a grant names: its client and app, the agent's label, the approving login and the expiry. */
export function grantRecord(
	grant: Pick<OAuthGrantRow, 'client_id' | 'app' | 'agent_label' | 'session_id' | 'expires_at'>,
): { clientId: string; app: string; agentLabel: string | null; sessionId: string; expiresAt: number } {
	return { clientId: grant.client_id, app: grant.app, agentLabel: grant.agent_label, sessionId: grant.session_id, expiresAt: grant.expires_at }
}
