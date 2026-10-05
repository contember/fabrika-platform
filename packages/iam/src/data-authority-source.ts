import {
	type AuthenticationProvenance,
	type DelegatableAuthentication,
	type EstablishDataAuthorityInput,
	fitsDownstreamDelegationGrant,
	isNonemptyText,
	type KeyGrant,
	parseAuthenticationProvenance,
	parseDataAuthorityPermissions,
	parseDelegatedPermissions,
	parseDelegationTargets,
	type PermissionEntry,
	permits,
	type PrincipalType,
} from '@fabrika/auth-core'
import { sessionUsable } from './auth'
import { canonicalAuthorityPermissions, canonicalAuthorityValue, compareAuthorityValues } from './data-authority-values'
import { type GrantRow, type PrincipalRow, principalStatus } from './db'
import {
	delegationGrantRoles,
	type DelegationSourceAuthority,
	parseDelegationSourceAuthority,
	uniqueSourcePermissions,
} from './delegation-source-authority'
import type { Env } from './env'
import { parseJsonOrNull, prop } from './json'
import { concreteAuthority, oauthGrantAuthority, permissionEntries } from './oauth-authority'
import { managedClient } from './oauth-client'
import type { DelegationEvidence } from './repositories/data-authority'
import type { SessionRow } from './repositories/sessions'
import { unixNow } from './repositories/sql'
import { computePermissions, resolveServicePermissions, resolveUserPermissions } from './resolve'
import { hashToken } from './secret'
import type { Services } from './services'
import { getSigner, verifyAccessToken } from './signing'
import { resolveCredential } from './tokens'

export interface DataAuthoritySource {
	actorId: string
	principalType: PrincipalType
	app: string
	audience: string
	provenance: AuthenticationProvenance
	permissions: KeyGrant[] | null
	expiresAt: number
	jti: string | null
}

export interface DataAuthorityWitness {
	app: string
	grantId: string
}

interface LiveDataSource {
	permissions: PermissionEntry[]
	expiresAt: number
	evidence: string[]
	witnesses: DataAuthorityWitness[]
}

function sessionEvidence(session: SessionRow) {
	return {
		id: session.id,
		principalId: session.principal_id,
		method: session.authentication_method,
		app: session.app,
		expiresAt: session.expires_at,
		parentId: session.parent_session_id,
	}
}

async function liveDataSession(services: Services, actorId: string, sessionId: string) {
	const session = await services.repositories.sessions.getActiveSessionById(sessionId)
	if (session === null || session.principal_id !== actorId || !sessionUsable(session, services.config)) return null
	const parent = session.parent_session_id === null ? null : await services.repositories.sessions.getActiveSessionById(session.parent_session_id)
	if (session.parent_session_id !== null && (parent === null || parent.principal_id !== actorId || !sessionUsable(parent, services.config))) {
		return null
	}
	return {
		session,
		expiresAt: Math.min(session.expires_at, parent?.expires_at ?? Infinity),
		evidence: canonicalAuthorityValue({ session: sessionEvidence(session), parent: parent === null ? null : sessionEvidence(parent) }),
	}
}

export function dataSourceIdentity(provenance: AuthenticationProvenance): { kind: string; id: string } | null {
	if (provenance.kind === 'session') return { kind: provenance.kind, id: provenance.sessionId }
	if (provenance.kind === 'credential') return { kind: provenance.kind, id: provenance.credentialId }
	if (provenance.kind === 'oauth') return { kind: provenance.kind, id: provenance.grantId }
	if (provenance.kind === 'delegation') return { kind: provenance.kind, id: provenance.delegationId }
	return null
}

export function parseDataAuthoritySource(value: unknown): DataAuthoritySource | null {
	if (
		typeof value !== 'object' || value === null || Array.isArray(value)
		|| !Object.keys(value).every((key) =>
			['actorId', 'principalType', 'app', 'audience', 'provenance', 'permissions', 'expiresAt', 'jti'].includes(key)
		)
	) return null
	const actorId = prop(value, 'actorId'), principalType = prop(value, 'principalType'), app = prop(value, 'app'), audience = prop(value, 'audience')
	const provenance = parseAuthenticationProvenance(prop(value, 'provenance'))
	const rawPermissions = prop(value, 'permissions')
	const permissions = rawPermissions === null ? null : parseDataAuthorityPermissions(rawPermissions)
	const expiresAt = prop(value, 'expiresAt'), jti = prop(value, 'jti')
	if (
		!isNonemptyText(actorId) || (principalType !== 'user' && principalType !== 'service') || !isNonemptyText(app) || !isNonemptyText(audience)
		|| provenance === null || dataSourceIdentity(provenance) === null || typeof expiresAt !== 'number' || !Number.isInteger(expiresAt)
		|| expiresAt < 1 || expiresAt > 2147483647 || !(jti === null || isNonemptyText(jti))
		|| (provenance.kind === 'session' ? rawPermissions !== null : permissions === null)
	) return null
	return { actorId, principalType, app, audience, provenance, permissions, expiresAt, jti }
}

export async function verifyDataAuthoritySource(
	services: Services,
	env: Env,
	input: EstablishDataAuthorityInput,
): Promise<DataAuthoritySource | null> {
	const claims = await verifyAccessToken(await getSigner(env), input.sourceJwt, { issuer: services.config.issuer, audience: input.sourceAudience })
	if (claims === null || claims.app !== input.sourceApp || claims.ptype === undefined || claims.authentication === undefined) return null
	return parseDataAuthoritySource({
		actorId: claims.sub,
		principalType: claims.ptype,
		app: claims.app,
		audience: claims.aud,
		provenance: claims.authentication,
		permissions: claims.authentication.kind === 'session' ? null : canonicalAuthorityPermissions(claims.perms),
		expiresAt: claims.exp,
		jti: claims.jti ?? null,
	})
}

async function directSource(
	services: Services,
	actorId: string,
	principalType: PrincipalType,
	app: string,
	audience: string,
	provenance: DelegatableAuthentication,
): Promise<LiveDataSource | null> {
	const now = unixNow()
	const principal = await services.repositories.principals.getPrincipalById(actorId)
	if (principal === null || principal.type !== principalType || principalStatus(principal) !== 'active') return null
	const evidence = [
		canonicalAuthorityValue({
			principal: { id: principal.id, type: principal.type, activatedAt: principal.activated_at, disabledAt: principal.disabled_at },
		}),
	]
	if (provenance.kind === 'session') {
		if (principal.type !== 'user' || app !== audience) return null
		const liveSession = await liveDataSession(services, actorId, provenance.sessionId)
		if (liveSession === null || liveSession.session.app !== null && liveSession.session.app !== app) return null
		evidence.push(liveSession.evidence)
		const permissions = await resolveUserPermissions({
			repositories: services.repositories,
			principal,
			app,
			bootstrapAdmins: services.config.bootstrapAdmins,
		})
		return { permissions, expiresAt: liveSession.expiresAt, evidence, witnesses: [] }
	}
	if (provenance.kind === 'credential') {
		if (app !== audience) return null
		const credential = await services.repositories.credentials.getCredentialById(provenance.credentialId)
		if (
			credential === null || credential.principal_id !== actorId || credential.revoked_at !== null
			|| credential.expires_at !== null && credential.expires_at <= now
		) return null
		const effective = await resolveCredential(services, credential, app)
		if (!effective.ok || effective.type !== principalType) return null
		const restrictions = await services.repositories.credentials.getCredentialGrants(credential.id)
		evidence.push(canonicalAuthorityValue({
			credential: {
				id: credential.id,
				principalId: credential.principal_id,
				app: credential.app,
				expiresAt: credential.expires_at,
				restrictions: restrictions.map((entry) => canonicalAuthorityValue(entry)).sort(),
			},
		}))
		return { permissions: effective.permissions, expiresAt: credential.expires_at ?? Infinity, evidence, witnesses: [] }
	}
	if (principal.type !== 'user') return null
	const grant = await services.repositories.oauth.grant(provenance.grantId)
	const config = services.config.oauth
	if (
		grant === null || config === undefined || grant.principal_id !== actorId || grant.app !== app || grant.resource !== audience
		|| grant.client_id !== provenance.clientId
	) return null
	const registration = config.clients.find((entry) => entry.clientId === provenance.clientId)
	if (registration === undefined) return null
	if (await managedClient(config, provenance.clientId) === null) throw new Error('Source metadata unavailable')
	const authority = await oauthGrantAuthority(services, grant)
	if (authority === null || !provenance.scopes.every((scope) => authority.scopes.includes(scope))) return null
	const liveSession = await liveDataSession(services, actorId, grant.session_id)
	if (liveSession === null || liveSession.session.app !== null) return null
	evidence.push(liveSession.evidence)
	const selectedPermissions = config.resources.find((entry) => entry.app === app && entry.resource === audience)?.scopeGrants
		.filter((entry) => provenance.scopes.includes(entry.scope)).flatMap((entry) => entry.permissions) ?? []
	const permissions = permissionEntries(authority.permissions).filter((entry) =>
		selectedPermissions.some((allowed) =>
			allowed.action === entry.action && allowed.scope.type === entry.scope?.type && allowed.scope.value === entry.scope?.value
		)
	)
	const witnesses: DataAuthorityWitness[] = []
	const covering = await concreteAuthority(services, actorId, app, authority.permissions)
	if (covering === null) return null
	witnesses.push(...covering.grantIds.map((grantId) => ({ app, grantId })))
	for (const downstream of authority.downstream) {
		const target = await concreteAuthority(services, actorId, downstream.app, downstream.permissions)
		if (target === null) return null
		witnesses.push(...target.grantIds.map((grantId) => ({ app: downstream.app, grantId })))
	}
	const resource = config.resources.find((entry) => entry.app === app && entry.resource === audience)
	evidence.push(canonicalAuthorityValue({ oauthGrant: grant, registration: registration ?? null, resource: resource ?? null }))
	return { permissions, expiresAt: Math.min(authority.expiresAt, liveSession.expiresAt), evidence, witnesses }
}

async function delegationGrantWitnesses(
	services: Services,
	source: DataAuthoritySource,
	sourceApp: string,
	rawIds: string,
	sourcePermissions: KeyGrant[],
	targetPermissions: KeyGrant[],
	oauthGrantId: string | null,
	originalAuthority: DelegationSourceAuthority | null,
	principal: PrincipalRow,
) {
	const ids = parseJsonOrNull(rawIds)
	if (
		!Array.isArray(ids) || ids.length > 64 || !ids.every((id): id is string => isNonemptyText(id))
		|| new Set(ids).size !== ids.length || oauthGrantId !== null && !ids.includes(oauthGrantId)
	) return null
	const sourceGrants: GrantRow[] = []
	const targetGrants: GrantRow[] = []
	const witnesses: DataAuthorityWitness[] = []
	let expiresAt = Infinity
	for (const id of ids) {
		if (id === oauthGrantId) continue
		const grant = await services.repositories.grants.getGrantById(id)
		if (
			grant === null || grant.principal_id !== source.actorId || grant.expires_at !== null && grant.expires_at <= unixNow()
			|| grant.app !== null && grant.app !== sourceApp && grant.app !== source.app
		) return null
		expiresAt = Math.min(expiresAt, grant.expires_at ?? Infinity)
		if (grant.app === null || grant.app === sourceApp) {
			sourceGrants.push(grant)
			witnesses.push({ app: sourceApp, grantId: id })
		}
		if (grant.app === null || grant.app === source.app) {
			targetGrants.push(grant)
			witnesses.push({ app: source.app, grantId: id })
		}
	}
	const sourceRoles = await delegationGrantRoles(services, sourceApp)
	if (originalAuthority === null) {
		const explicit = computePermissions({ app: sourceApp, grants: sourceGrants, isBootstrapAdmin: false }, sourceRoles)
		if (!sourcePermissions.every((permission) => permits(explicit, permission.action, permission.scope ?? undefined))) return null
	} else {
		for (const original of originalAuthority.grants) {
			const grant = sourceGrants.find((entry) => entry.id === original.id && entry.app === original.app)
			if (grant === undefined) return null
			const explicit = computePermissions({ app: sourceApp, grants: [grant], isBootstrapAdmin: false }, sourceRoles)
			if (!original.permissions.every((permission) => permits(explicit, permission.action, permission.scope ?? undefined))) return null
		}
		const bootstrap = originalAuthority.bootstrap
		if (
			bootstrap !== null && (principal.type !== 'user' || principal.email !== bootstrap.email || !services.config.bootstrapAdmins.has(bootstrap.email))
		) {
			return null
		}
	}
	const target = computePermissions(
		{ app: source.app, grants: targetGrants, isBootstrapAdmin: false },
		await delegationGrantRoles(services, source.app),
	)
	if (!targetPermissions.every((permission) => permits(target, permission.action, permission.scope ?? undefined))) return null
	return { witnesses, expiresAt }
}

export async function liveDataAuthoritySource(services: Services, source: DataAuthoritySource): Promise<LiveDataSource | null> {
	if (source.expiresAt <= unixNow()) return null
	const provenance = source.provenance
	if (provenance.kind === 'legacy' || provenance.kind === 'capability') return null
	if (provenance.kind !== 'delegation') {
		const live = await directSource(services, source.actorId, source.principalType, source.app, source.audience, provenance)
		if (live === null) return null
		return { ...live, expiresAt: Math.min(source.expiresAt, live.expiresAt) }
	}
	if (source.jti === null || source.permissions === null) return null
	const record = await services.repositories.dataAuthority.delegation(provenance.delegationId, source.jti)
	return record === null ? null : liveDelegationAuthoritySource(services, source, record)
}

export async function liveDelegationAuthoritySource(
	services: Services,
	source: DataAuthoritySource,
	record: DelegationEvidence,
): Promise<LiveDataSource | null> {
	const provenance = source.provenance
	if (provenance.kind !== 'delegation' || source.permissions === null || source.expiresAt <= unixNow()) return null
	const mintProvenance = parseAuthenticationProvenance(parseJsonOrNull(record.mint_provenance))
	const originalSource = parseAuthenticationProvenance(parseJsonOrNull(record.provenance))
	if (
		mintProvenance === null || originalSource === null || originalSource.kind === 'delegation'
		|| originalSource.kind === 'legacy' || originalSource.kind === 'capability' || record.coordinate_digest === null
		|| record.principal_id !== source.actorId || record.target_app !== source.app || record.resource !== source.audience
		|| record.id !== provenance.delegationId || record.source_app !== provenance.sourceApp || record.mint_expires_at !== source.expiresAt
		|| source.expiresAt > record.expires_at
		|| record.expires_at <= unixNow() || record.source_permissions === null
		|| canonicalAuthorityValue(mintProvenance) !== canonicalAuthorityValue(provenance)
		|| canonicalAuthorityValue(dataSourceIdentity(originalSource)) !== canonicalAuthorityValue(dataSourceIdentity(provenance.source))
		|| record.source_kind !== provenance.source.kind || record.source_id !== dataSourceIdentity(provenance.source)?.id
	) return null
	const permissions = parseDelegatedPermissions(parseJsonOrNull(record.permissions)), targets = parseDelegationTargets(parseJsonOrNull(record.targets))
	const sourcePermissions = parseDataAuthorityPermissions(parseJsonOrNull(record.source_permissions))
	const originalAuthority = record.source_authority === null ? null : parseDelegationSourceAuthority(parseJsonOrNull(record.source_authority))
	if (
		permissions === null || targets === null || sourcePermissions === null || canonicalAuthorityValue(canonicalAuthorityPermissions(permissions))
			!== canonicalAuthorityValue(canonicalAuthorityPermissions(source.permissions))
		|| canonicalAuthorityValue([...targets].sort(compareAuthorityValues))
			!== canonicalAuthorityValue([...provenance.targets].sort(compareAuthorityValues))
		|| record.source_authority !== null && originalAuthority === null
	) return null
	if (originalAuthority !== null) {
		const backed = [...originalAuthority.grants.flatMap((grant) => grant.permissions), ...(originalAuthority.bootstrap?.permissions ?? [])]
		if (canonicalAuthorityValue(uniqueSourcePermissions(backed)) !== canonicalAuthorityValue(uniqueSourcePermissions(sourcePermissions))) return null
	}
	const config = services.config.oauth
	if (config === undefined) return null
	const originalGrant = provenance.source.kind === 'oauth' ? await services.repositories.oauth.grant(provenance.source.grantId) : null
	const nativeResources = config.resources.filter((entry) => entry.app === provenance.sourceApp)
	const sourceResource = provenance.source.kind === 'oauth'
		? originalGrant?.resource
		: nativeResources.length === 1
		? nativeResources[0]?.resource
		: undefined
	if (
		sourceResource === undefined || !config.delegationRoutes.some((route) =>
			route.sourceApp === provenance.sourceApp
			&& route.sourceResource === sourceResource && route.targetApp === source.app && route.resource === source.audience
		)
	) return null
	const coordinateDigest = await hashToken(JSON.stringify({
		principalId: source.actorId,
		sourceApp: provenance.sourceApp,
		sourceResource,
		targetApp: source.app,
		resource: source.audience,
		permissions: permissions.map((entry) => JSON.stringify([entry.action, entry.scope.type, entry.scope.value])).sort(),
		targets: targets.map((entry) => JSON.stringify([entry.action, entry.target.appId, entry.target.env])).sort(),
	}))
	if (coordinateDigest !== record.coordinate_digest) return null
	const directAudience = provenance.source.kind === 'oauth' ? sourceResource : provenance.sourceApp
	const live = await directSource(services, source.actorId, source.principalType, provenance.sourceApp, directAudience, provenance.source)
	const originalLive = await directSource(services, source.actorId, source.principalType, provenance.sourceApp, directAudience, originalSource)
	if (
		live === null || originalLive === null
		|| !sourcePermissions.every((permission) =>
			permits(live.permissions, permission.action, permission.scope ?? undefined)
			&& permits(originalLive.permissions, permission.action, permission.scope ?? undefined)
		)
	) return null
	const principal = await services.repositories.principals.getPrincipalById(source.actorId)
	if (principal === null) return null
	const oauthGrantId = provenance.source.kind === 'oauth' ? provenance.source.grantId : null
	const originalWitnesses = await delegationGrantWitnesses(
		services,
		source,
		provenance.sourceApp,
		record.grant_ids,
		sourcePermissions,
		permissions,
		oauthGrantId,
		originalAuthority,
		principal,
	)
	const mintWitnesses = await delegationGrantWitnesses(
		services,
		source,
		provenance.sourceApp,
		record.mint_grant_ids,
		sourcePermissions,
		permissions,
		oauthGrantId,
		originalAuthority,
		principal,
	)
	if (originalWitnesses === null || mintWitnesses === null) return null
	const requested = { app: source.app, resource: source.audience, permissions, targets }
	if (provenance.source.kind === 'oauth') {
		const grantAuthority = originalGrant === null ? null : await oauthGrantAuthority(services, originalGrant)
		if (
			originalSource.kind !== 'oauth' || grantAuthority === null || !fitsDownstreamDelegationGrant(requested, provenance.source.downstream)
			|| !fitsDownstreamDelegationGrant(requested, originalSource.downstream) || !fitsDownstreamDelegationGrant(requested, grantAuthority.downstream)
		) return null
	} else {
		const identity = dataSourceIdentity(provenance.source)
		const ceiling = config.nativeCeilings.find((entry) =>
			entry.sourceApp === provenance.sourceApp && entry.principalId === source.actorId
			&& canonicalAuthorityValue(dataSourceIdentity(entry.authentication)) === canonicalAuthorityValue(identity)
		)
		if (ceiling === undefined || !fitsDownstreamDelegationGrant(requested, ceiling.downstream)) return null
	}
	const targetPermissions = principal.type === 'service'
		? await resolveServicePermissions(services.repositories, principal, source.app)
		: await resolveUserPermissions({
			repositories: services.repositories,
			principal,
			app: source.app,
			bootstrapAdmins: services.config.bootstrapAdmins,
		})
	const witnesses = [...live.witnesses, ...originalLive.witnesses, ...originalWitnesses.witnesses, ...mintWitnesses.witnesses]
	live.evidence.push(...originalLive.evidence)
	live.evidence.push(
		canonicalAuthorityValue({
			delegation: record,
			routes: config.delegationRoutes,
			nativeCeilings: config.nativeCeilings.filter((entry) => entry.sourceApp === provenance.sourceApp && entry.principalId === source.actorId),
		}),
	)
	return {
		permissions: targetPermissions,
		expiresAt: Math.min(
			source.expiresAt,
			record.expires_at,
			record.mint_expires_at,
			live.expiresAt,
			originalLive.expiresAt,
			originalWitnesses.expiresAt,
			mintWitnesses.expiresAt,
		),
		evidence: live.evidence,
		witnesses,
	}
}
