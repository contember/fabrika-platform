import {
	API_KEY_PREFIX,
	buildResourceAccessClaims,
	DEFAULT_TOKEN_TTL_SECONDS,
	type DelegatableAuthentication,
	type DelegateAccessResult,
	fitsDownstreamDelegationGrant,
	type IamDelegationRpc,
	nativeDelegationClientId,
	parseDelegateAccessInput,
	parseDelegateAccessResult,
	type PermissionEntry,
	permits,
	uuidv7,
} from '@fabrika/auth-core'
import { canonicalAuthorityPermissions } from './data-authority-values'
import type { Env } from './env'
import { interactiveSession } from './interactive'
import { concreteAuthority, oauthGrantAuthority, permissionEntries } from './oauth-authority'
import { managedClient } from './oauth-client'
import { targetAppsCovered } from './oauth-config'
import { unixNow } from './repositories/sql'
import { resolveUserPermissions } from './resolve'
import { hashToken } from './secret'
import { buildServices, type Services } from './services'
import { getSigner, verifyAccessToken } from './signing'
import { resolveCredential } from './tokens'

interface SourceAuthority {
	principalId: string
	authentication: DelegatableAuthentication
	permissions: PermissionEntry[]
	expiresAt: number
	resource: string
}

async function sourceAuthority(services: Services, env: Env, sourceApp: string, credential: string): Promise<SourceAuthority | null> {
	const nativeResources = services.config.oauth?.resources.filter((entry) => entry.app === sourceApp) ?? []
	const nativeResource = nativeResources.length === 1 ? nativeResources[0]?.resource : undefined
	if (credential.startsWith(API_KEY_PREFIX)) {
		if (nativeResource === undefined) return null
		const row = await services.repositories.credentials.getActiveCredentialByHash(await hashToken(credential))
		if (row === null || row.principal_id === null) return null
		const effective = await resolveCredential(services, row, sourceApp)
		if (!effective.ok || effective.type === undefined || effective.permissions.length === 0) return null
		return {
			principalId: row.principal_id,
			authentication: { kind: 'credential', credentialId: row.id },
			permissions: effective.permissions,
			expiresAt: row.expires_at ?? Number.POSITIVE_INFINITY,
			resource: nativeResource,
		}
	}
	const claims = await verifyAccessToken(await getSigner(env), credential, { issuer: services.config.issuer })
	if (claims === null || claims.app !== sourceApp || claims.ptype === undefined) return null
	const authentication = claims.authentication
	if (
		authentication === undefined || authentication.kind === 'legacy' || authentication.kind === 'delegation' || authentication.kind === 'capability'
	) return null
	if (authentication.kind === 'oauth') {
		const grant = await services.repositories.oauth.grant(authentication.grantId)
		const config = services.config.oauth
		if (
			grant === null || config === undefined || grant.principal_id !== claims.sub || grant.app !== sourceApp || grant.resource !== claims.aud
			|| grant.client_id !== authentication.clientId || await managedClient(config, authentication.clientId) === null
		) return null
		const authority = await oauthGrantAuthority(services, grant)
		if (authority === null || !authentication.scopes.every((scope) => authority.scopes.includes(scope))) return null
		return {
			principalId: claims.sub,
			authentication,
			permissions: permissionEntries(authority.permissions).filter((entry) => permits(claims.perms, entry.action, entry.scope ?? undefined)),
			expiresAt: Math.min(claims.exp, authority.expiresAt),
			resource: claims.aud,
		}
	}
	if (claims.aud !== sourceApp) return null
	if (nativeResource === undefined) return null
	if (authentication.kind === 'session') {
		const session = await interactiveSession(services, claims)
		if (session === null) return null
		const principal = await services.repositories.principals.getPrincipalById(claims.sub)
		if (principal?.type !== 'user' || principal.disabled_at !== null || principal.activated_at === null) return null
		const live = await resolveUserPermissions({
			repositories: services.repositories,
			principal,
			app: sourceApp,
			bootstrapAdmins: services.config.bootstrapAdmins,
		})
		return {
			principalId: claims.sub,
			authentication,
			permissions: claims.perms.filter((entry) => permits(live, entry.action, entry.scope ?? undefined)),
			expiresAt: Math.min(claims.exp, session.expires_at),
			resource: nativeResource,
		}
	}
	const row = await services.repositories.credentials.getCredentialById(authentication.credentialId)
	if (row === null || row.revoked_at !== null || row.principal_id !== claims.sub || (row.expires_at !== null && row.expires_at <= unixNow())) {
		return null
	}
	const effective = await resolveCredential(services, row, sourceApp)
	if (!effective.ok || effective.type === undefined) return null
	return {
		principalId: claims.sub,
		authentication,
		permissions: effective.permissions.filter((entry) => permits(claims.perms, entry.action, entry.scope ?? undefined)),
		expiresAt: Math.min(claims.exp, row.expires_at ?? Number.POSITIVE_INFINITY),
		resource: nativeResource,
	}
}

export async function delegateAccess(services: Services, env: Env, raw: unknown): Promise<DelegateAccessResult> {
	const input = parseDelegateAccessInput(raw)
	if (input === null) return { ok: false, reason: 'invalid_input' }
	if (!targetAppsCovered(input.permissions, input.targets)) return { ok: false, reason: 'not_allowed' }
	const source = await sourceAuthority(services, env, input.sourceApp, input.credential)
	if (source === null) return { ok: false, reason: 'invalid_token' }
	const config = services.config.oauth
	if (
		config === undefined || source.permissions.length === 0 || !config.delegationRoutes.some((route) =>
			route.sourceApp === input.sourceApp
			&& route.sourceResource === source.resource && route.targetApp === input.targetApp && route.resource === input.resource
		)
	) return { ok: false, reason: 'not_allowed' }
	const requested = { app: input.targetApp, resource: input.resource, permissions: input.permissions, targets: input.targets }
	if (source.authentication.kind === 'oauth') {
		if (!fitsDownstreamDelegationGrant(requested, source.authentication.downstream)) return { ok: false, reason: 'not_allowed' }
		const grant = await services.repositories.oauth.grant(source.authentication.grantId)
		const authority = grant === null ? null : await oauthGrantAuthority(services, grant)
		if (authority === null || !fitsDownstreamDelegationGrant(requested, authority.downstream)) return { ok: false, reason: 'authority_lost' }
	} else {
		const sourceAuthentication = source.authentication
		const ceiling = config.nativeCeilings.find((entry) =>
			entry.sourceApp === input.sourceApp && entry.principalId === source.principalId
			&& (entry.authentication.kind === 'session' && sourceAuthentication.kind === 'session'
					&& entry.authentication.sessionId === sourceAuthentication.sessionId
				|| entry.authentication.kind === 'credential' && sourceAuthentication.kind === 'credential'
					&& entry.authentication.credentialId === sourceAuthentication.credentialId)
		)
		if (ceiling === undefined || !fitsDownstreamDelegationGrant(requested, ceiling.downstream)) return { ok: false, reason: 'not_allowed' }
	}
	const targetAuthority = await concreteAuthority(services, source.principalId, input.targetApp, input.permissions)
	if (targetAuthority === null) return { ok: false, reason: 'authority_lost' }
	const principal = await services.repositories.principals.getPrincipalById(source.principalId)
	if (principal === null) return { ok: false, reason: 'authority_lost' }
	const sourceGrantAuthority = await concreteAuthority(services, principal.id, input.sourceApp, source.permissions)
	if (sourceGrantAuthority === null && (principal.email === null || !services.config.bootstrapAdmins.has(principal.email))) {
		return { ok: false, reason: 'authority_lost' }
	}
	const now = unixNow()
	const expiresAt = Math.min(
		now + DEFAULT_TOKEN_TTL_SECONDS,
		source.expiresAt,
		targetAuthority.expiresAt,
		sourceGrantAuthority?.expiresAt ?? Number.POSITIVE_INFINITY,
	)
	if (expiresAt <= now) return { ok: false, reason: 'authority_lost' }
	const sourceGrants = await services.repositories.grants.getActiveGrantsForApp(principal.id, input.sourceApp)
	const grantIds = [
		...new Set([
			...sourceGrants.map((entry) => entry.id),
			...targetAuthority.grantIds,
			...(source.authentication.kind === 'oauth' ? [source.authentication.grantId] : []),
		]),
	]
	const sourceId = source.authentication.kind === 'oauth'
		? source.authentication.grantId
		: source.authentication.kind === 'session'
		? source.authentication.sessionId
		: source.authentication.credentialId
	const coordinateDigest = await hashToken(JSON.stringify({
		principalId: principal.id,
		sourceApp: input.sourceApp,
		sourceResource: source.resource,
		targetApp: input.targetApp,
		resource: input.resource,
		permissions: input.permissions.map((entry) => JSON.stringify([entry.action, entry.scope.type, entry.scope.value])).sort(),
		targets: input.targets.map((entry) => JSON.stringify([entry.action, entry.target.appId, entry.target.env])).sort(),
	}))
	const delegationId = await services.repositories.oauth.claimDelegationOperation({
		id: uuidv7(),
		principalId: principal.id,
		sourceApp: input.sourceApp,
		targetApp: input.targetApp,
		resource: input.resource,
		provenance: JSON.stringify(source.authentication),
		permissions: JSON.stringify(input.permissions),
		sourcePermissions: JSON.stringify(canonicalAuthorityPermissions(source.permissions)),
		targets: JSON.stringify(input.targets),
		grantIds: JSON.stringify(grantIds),
		requestId: input.requestId,
		expiresAt,
		sourceKind: source.authentication.kind,
		sourceId,
		coordinateDigest,
	})
	if (delegationId === null) return { ok: false, reason: 'not_allowed' }
	const authentication = { kind: 'delegation', delegationId, sourceApp: input.sourceApp, source: source.authentication, targets: input.targets }
	const tokenId = uuidv7()
	const token = await (await getSigner(env)).sign(buildResourceAccessClaims({
		iss: services.config.issuer,
		app: input.targetApp,
		resource: input.resource,
		subject: principal.id,
		type: principal.type,
		label: principal.label,
		issuedAt: now,
		expiresAt,
		permissions: permissionEntries(input.permissions),
		authentication: { kind: 'delegation', delegationId, sourceApp: input.sourceApp, source: source.authentication, targets: input.targets },
		clientId: source.authentication.kind === 'oauth' ? source.authentication.clientId : nativeDelegationClientId(input.sourceApp),
		scopes: source.authentication.kind === 'oauth' ? source.authentication.scopes : [...new Set(input.targets.map((entry) => entry.action))],
		tokenId,
	}))
	await services.repositories.oauth.recordDelegationMint({
		jti: tokenId,
		delegationId,
		provenance: JSON.stringify(authentication),
		grantIds: JSON.stringify(grantIds),
		expiresAt,
	})
	return { ok: true, token, expiresAt, delegationId }
}

export function createIamDelegationRpc(env: Env): IamDelegationRpc {
	const services = buildServices(env)
	return {
		async delegateAccess(input) {
			const result = await delegateAccess(services, env, input)
			const parsed = parseDelegateAccessResult(result)
			if (parsed === null) throw new Error('Invalid IAM delegation result')
			return parsed
		},
	}
}
