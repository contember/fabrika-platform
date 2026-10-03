import {
	buildResourceAccessClaims,
	DEFAULT_TOKEN_TTL_SECONDS,
	type DelegatedPermission,
	type DownstreamDelegationGrant,
	parseDownstreamDelegationGrants,
	parseOAuthScopes,
	uuidv7,
} from '@fabrika/auth-core'
import type {
	OAuthAuthorizationCoordinates,
	OAuthAuthorizationRequest,
	OAuthClientMetadataDocument,
	OAuthGrantDto,
	OAuthTokenRequest,
	OAuthTokenResponse,
} from '@fabrika/iam-contract'
import { sessionUsable } from './auth'
import type { SessionRow } from './db'
import type { Env } from './env'
import { parseJsonOrNull } from './json'
import { oauthGrantAuthority, permissionEntries, selectedScopes } from './oauth-authority'
import { managedClient } from './oauth-client'
import type { OAuthResource } from './oauth-config'
import { pkceChallenge } from './oidc'
import type { OAuthGrantRow } from './repositories/oauth'
import { unixNow } from './repositories/sql'
import { generateToken, hashToken, timingSafeEqualHex } from './secret'
import type { Services } from './services'
import { getSigner, verifyAccessToken } from './signing'

type AuthorizationDetailsResult =
	| {
		ok: true
		metadata: OAuthClientMetadataDocument
		resource: OAuthResource
		scopes: string[]
		permissions: DelegatedPermission[]
		downstream: DownstreamDelegationGrant[]
	}
	| { ok: false; error: 'invalid_request' | 'invalid_scope' }

type AuthorizationContextResult =
	| { ok: true; metadata: OAuthClientMetadataDocument; resource: OAuthResource }
	| { ok: false; error: 'invalid_request' }

export async function authorizationContext(services: Services, coordinates: OAuthAuthorizationCoordinates): Promise<AuthorizationContextResult> {
	const config = services.config.oauth
	const registration = config?.clients.find((client) => client.clientId === coordinates.client_id)
	if (registration === undefined || !registration.redirectUris.includes(coordinates.redirect_uri) || config === undefined) {
		return { ok: false, error: 'invalid_request' }
	}
	const resource = config.resources.find((entry) => entry.resource === coordinates.resource)
	if (resource === undefined) return { ok: false, error: 'invalid_request' }
	const metadata = await managedClient(config, coordinates.client_id)
	if (metadata === null || !metadata.redirect_uris.includes(coordinates.redirect_uri)) return { ok: false, error: 'invalid_request' }
	return { ok: true, metadata, resource }
}

export async function authorizationDetails(services: Services, request: OAuthAuthorizationRequest): Promise<AuthorizationDetailsResult> {
	const context = await authorizationContext(services, request)
	if (!context.ok) return context
	const { metadata, resource } = context
	const scopes = request.scope === undefined ? resource.defaultScopes : parseOAuthScopes(request.scope.split(' '))
	if (scopes === null || scopes.length === 0) return { ok: false, error: 'invalid_scope' }
	const selected = selectedScopes(resource, scopes)
	return selected === null ? { ok: false, error: 'invalid_scope' } : { ok: true, metadata, resource, scopes, ...selected }
}

export async function consentGrant(services: Services, request: OAuthAuthorizationRequest, session: SessionRow): Promise<OAuthGrantRow | null> {
	const details = await authorizationDetails(services, request)
	if (!details.ok || session.app !== null || !sessionUsable(session, services.config)) return null
	const now = unixNow()
	const grant: OAuthGrantRow = {
		id: uuidv7(),
		principal_id: session.principal_id,
		session_id: session.id,
		client_id: request.client_id,
		app: details.resource.app,
		resource: request.resource,
		scopes: JSON.stringify(details.scopes),
		permissions: JSON.stringify(details.permissions),
		delegation_targets: JSON.stringify(details.downstream),
		created_at: now,
		expires_at: session.expires_at,
		revoked_at: null,
	}
	const authority = await oauthGrantAuthority(services, grant)
	return authority === null ? null : { ...grant, expires_at: authority.expiresAt }
}

async function accessResponse(
	services: Services,
	env: Env,
	grant: OAuthGrantRow,
	refreshToken: string | null,
): Promise<{ body: OAuthTokenResponse; authorityExpiresAt: number } | null> {
	const authority = await oauthGrantAuthority(services, grant)
	if (authority === null) return null
	const now = unixNow()
	const expiresAt = Math.min(now + DEFAULT_TOKEN_TTL_SECONDS, authority.expiresAt)
	const token = await (await getSigner(env)).sign(buildResourceAccessClaims({
		iss: services.config.issuer,
		app: grant.app,
		resource: grant.resource,
		subject: authority.principal.id,
		type: 'user',
		label: authority.principal.label,
		permissions: permissionEntries(authority.permissions),
		issuedAt: now,
		expiresAt,
		authentication: { kind: 'oauth', clientId: grant.client_id, grantId: grant.id, scopes: authority.scopes, downstream: authority.downstream },
		clientId: grant.client_id,
		scopes: authority.scopes,
		tokenId: uuidv7(),
	}))
	return {
		authorityExpiresAt: authority.expiresAt,
		body: {
			access_token: token,
			token_type: 'Bearer',
			expires_in: expiresAt - now,
			scope: authority.scopes.join(' '),
			...(refreshToken === null ? {} : { refresh_token: refreshToken }),
		},
	}
}

export async function exchangeOAuthToken(services: Services, env: Env, input: OAuthTokenRequest): Promise<OAuthTokenResponse | null> {
	const config = services.config.oauth
	if (config === undefined) return null
	const metadata = await managedClient(config, input.client_id)
	if (metadata === null) {
		if (input.grant_type === 'authorization_code') await services.repositories.oauth.consumeInvalidCode(await hashToken(input.code))
		return null
	}
	if (input.grant_type === 'authorization_code') {
		const hash = await hashToken(input.code)
		const code = await services.repositories.oauth.code(hash)
		if (code === null || code.claim_id !== null || code.expires_at <= unixNow()) return null
		const grant = await services.repositories.oauth.grant(code.grant_id)
		const proof = timingSafeEqualHex(await hashToken(await pkceChallenge(input.code_verifier)), await hashToken(code.challenge))
		if (
			grant === null || grant.client_id !== input.client_id || grant.resource !== input.resource || code.redirect_uri !== input.redirect_uri
			|| !metadata.redirect_uris.includes(input.redirect_uri) || !proof
		) {
			await services.repositories.oauth.consumeInvalidCode(hash)
			return null
		}
		const refreshToken = metadata.grant_types.includes('refresh_token') ? generateToken() : null
		const response = await accessResponse(services, env, grant, refreshToken)
		if (response === null) {
			await services.repositories.oauth.consumeInvalidCode(hash)
			return null
		}
		const refreshHash = refreshToken === null ? null : await hashToken(refreshToken)
		return await services.repositories.oauth.redeem(hash, grant.id, refreshHash, response.authorityExpiresAt) ? response.body : null
	}
	if (!metadata.grant_types.includes('refresh_token')) return null
	const hash = await hashToken(input.refresh_token)
	const refresh = await services.repositories.oauth.refresh(hash)
	if (refresh === null) return null
	const grant = await services.repositories.oauth.grant(refresh.grant_id)
	if (grant === null || grant.client_id !== input.client_id || grant.resource !== input.resource) return null
	if (refresh.claim_id !== null) {
		await services.repositories.oauth.revokeFamily(refresh.family_id)
		return null
	}
	if (refresh.revoked_at !== null || refresh.expires_at <= unixNow()) return null
	const next = generateToken()
	const response = await accessResponse(services, env, grant, next)
	if (response === null) {
		await services.repositories.oauth.revokeFamily(refresh.family_id)
		return null
	}
	return await services.repositories.oauth.rotate(hash, await hashToken(next), Math.min(refresh.expires_at, response.authorityExpiresAt))
		? response.body
		: null
}

export async function revokeOAuthToken(services: Services, env: Env, clientId: string, token: string): Promise<void> {
	const refresh = await services.repositories.oauth.refresh(await hashToken(token))
	if (refresh !== null) {
		const grant = await services.repositories.oauth.grant(refresh.grant_id)
		if (grant?.client_id === clientId) await services.repositories.oauth.revokeFamily(refresh.family_id)
		return
	}
	const claims = await verifyAccessToken(await getSigner(env), token, { issuer: services.config.issuer })
	if (claims?.authentication?.kind !== 'oauth' || claims.authentication.clientId !== clientId) return
	const grant = await services.repositories.oauth.grant(claims.authentication.grantId)
	if (grant?.client_id === clientId && grant.principal_id === claims.sub) await services.repositories.oauth.revokeGrant(grant.id, claims.sub)
}

export function oauthGrantDto(row: OAuthGrantRow): OAuthGrantDto | null {
	const scopes = parseOAuthScopes(parseJsonOrNull(row.scopes))
	const downstream = parseDownstreamDelegationGrants(parseJsonOrNull(row.delegation_targets))
	if (scopes === null || downstream === null) return null
	return {
		id: row.id,
		principalId: row.principal_id,
		clientId: row.client_id,
		app: row.app,
		resource: row.resource,
		scopes,
		downstream,
		createdAt: row.created_at,
		expiresAt: row.expires_at,
		revokedAt: row.revoked_at,
	}
}
