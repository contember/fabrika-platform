import {
	type DelegatedPermission,
	type DownstreamDelegationGrant,
	fitsDownstreamDelegationGrant,
	parseDelegatedPermissions,
	parseDownstreamDelegationGrants,
	parseOAuthScopes,
	type PermissionEntry,
	permits,
	type RoleDef,
} from '@fabrika/auth-core'
import { sessionUsable } from './auth'
import { principalStatus } from './db'
import { parseJsonOrNull } from './json'
import type { OAuthResource } from './oauth-config'
import type { OAuthGrantRow } from './repositories/oauth'
import { unixNow } from './repositories/sql'
import { computePermissions, resolveUserPermissions } from './resolve'
import { makeRoleSource } from './roles'
import type { Services } from './services'

export function selectedScopes(resource: OAuthResource, names: string[]) {
	const grants = resource.scopeGrants.filter((grant) => names.includes(grant.scope))
	if (grants.length !== names.length) return null
	const permissions: DelegatedPermission[] = []
	const downstream: DownstreamDelegationGrant[] = []
	for (const grant of grants) {
		for (const permission of grant.permissions) {
			if (!permissions.some((entry) => samePermission(entry, permission))) permissions.push(permission)
		}
		for (const candidate of grant.downstream) {
			const existing = downstream.find((entry) => entry.app === candidate.app && entry.resource === candidate.resource)
			if (existing === undefined) downstream.push({ ...candidate, permissions: [...candidate.permissions], targets: [...candidate.targets] })
			else {
				for (const permission of candidate.permissions) {
					if (!existing.permissions.some((entry) => samePermission(entry, permission))) existing.permissions.push(permission)
				}
				for (const target of candidate.targets) {
					if (
						!existing.targets.some((entry) =>
							entry.action === target.action && entry.target.appId === target.target.appId && entry.target.env === target.target.env
						)
					) existing.targets.push(target)
				}
			}
		}
	}
	if (parseDelegatedPermissions(permissions) === null || parseDownstreamDelegationGrants(downstream) === null) return null
	return { permissions, downstream }
}

function samePermission(left: DelegatedPermission, right: DelegatedPermission): boolean {
	return left.action === right.action && left.scope.type === right.scope.type && left.scope.value === right.scope.value
}

export function permissionEntries(permissions: DelegatedPermission[]): PermissionEntry[] {
	return permissions.map((permission) => ({ ...permission, source: 'grant' }))
}

/** Select live grant witnesses for each concrete permission, keeping expiry tied to its covering grant. */
export async function concreteAuthority(
	services: Services,
	principalId: string,
	app: string,
	permissions: Pick<PermissionEntry, 'action' | 'scope'>[],
) {
	const principal = await services.repositories.principals.getPrincipalById(principalId)
	if (principal === null || principalStatus(principal) !== 'active') return null
	const grants = await services.repositories.grants.getActiveGrantsForApp(principalId, app)
	const definitions: Record<string, RoleDef> = {}
	for (const role of await services.repositories.appSchema.listRoles(app)) {
		const parsed = parseJsonOrNull(role.permissions)
		if (Array.isArray(parsed) && parsed.every((entry): entry is string => typeof entry === 'string')) {
			definitions[role.role_key] = { name: role.name, permissions: parsed }
		}
	}
	const roles = makeRoleSource(definitions)
	let expiresAt = Number.POSITIVE_INFINITY
	const grantIds: string[] = []
	for (const permission of permissions) {
		const covering = grants.filter((grant) =>
			permits(computePermissions({ app, grants: [grant], isBootstrapAdmin: false }, roles), permission.action, permission.scope ?? undefined)
		)
			.sort((left, right) =>
				(right.expires_at ?? Number.POSITIVE_INFINITY) - (left.expires_at ?? Number.POSITIVE_INFINITY)
			)[0]
		if (covering === undefined) return null
		expiresAt = Math.min(expiresAt, covering.expires_at ?? Number.POSITIVE_INFINITY)
		if (!grantIds.includes(covering.id)) grantIds.push(covering.id)
	}
	return { expiresAt, grantIds }
}

export async function oauthGrantAuthority(services: Services, grant: OAuthGrantRow) {
	const now = unixNow()
	if (grant.revoked_at !== null || grant.expires_at <= now) return null
	const config = services.config.oauth
	const resource = config?.resources.find((entry) => entry.app === grant.app && entry.resource === grant.resource)
	if (resource === undefined || !config?.clients.some((client) => client.clientId === grant.client_id)) return null
	const scopes = parseOAuthScopes(parseJsonOrNull(grant.scopes))
	const permissions = parseDelegatedPermissions(parseJsonOrNull(grant.permissions))
	const downstream = parseDownstreamDelegationGrants(parseJsonOrNull(grant.delegation_targets))
	if (scopes === null || permissions === null || downstream === null) return null
	const selected = selectedScopes(resource, scopes)
	if (
		selected === null || !permissions.every((entry) => selected.permissions.some((allowed) => samePermission(entry, allowed)))
		|| !downstream.every((entry) => fitsDownstreamDelegationGrant(entry, selected.downstream))
	) return null
	const session = await services.repositories.sessions.getActiveSessionById(grant.session_id)
	if (session === null || session.app !== null || session.principal_id !== grant.principal_id || !sessionUsable(session, services.config)) return null
	const principal = await services.repositories.principals.getPrincipalById(grant.principal_id)
	if (principal === null || principal.type !== 'user' || principalStatus(principal) !== 'active') return null
	const live = await resolveUserPermissions({
		repositories: services.repositories,
		principal,
		app: grant.app,
		bootstrapAdmins: services.config.bootstrapAdmins,
	})
	if (!permissions.every((entry) => permits(live, entry.action, entry.scope))) return null
	const sourceAuthority = await concreteAuthority(services, principal.id, grant.app, permissions)
	const bootstrap = principal.email !== null && services.config.bootstrapAdmins.has(principal.email)
	if (sourceAuthority === null && !bootstrap) return null
	let expiresAt = Math.min(grant.expires_at, session.expires_at, sourceAuthority?.expiresAt ?? Number.POSITIVE_INFINITY)
	for (const target of downstream) {
		const authority = await concreteAuthority(services, principal.id, target.app, target.permissions)
		if (authority === null) return null
		expiresAt = Math.min(expiresAt, authority.expiresAt)
	}
	return expiresAt > now ? { principal, scopes, permissions, downstream, expiresAt } : null
}
