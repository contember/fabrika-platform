import { isNonemptyText, type KeyGrant, parseDataAuthorityPermissions, type PermissionEntry, permits, type RoleDef } from '@fabrika/auth-core'
import { authorityPermissionEntries, canonicalAuthorityPermissions, canonicalAuthorityValue } from './data-authority-values'
import type { GrantRow, PrincipalRow } from './db'
import { parseJsonOrNull, prop } from './json'
import { computePermissions } from './resolve'
import { makeRoleSource } from './roles'
import type { Services } from './services'

export interface DelegationSourceAuthority {
	version: 1
	grants: { id: string; app: string | null; permissions: KeyGrant[] }[]
	bootstrap: { email: string; permissions: KeyGrant[] } | null
}

function onlyFields(value: unknown, keys: string[]): boolean {
	return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).every((key) => keys.includes(key))
}

function permissionList(value: unknown): KeyGrant[] | null {
	return Array.isArray(value) && value.length === 0 ? [] : parseDataAuthorityPermissions(value)
}

export function uniqueSourcePermissions(permissions: readonly KeyGrant[]): KeyGrant[] {
	return [...new Map(canonicalAuthorityPermissions(permissions).map((permission) => [canonicalAuthorityValue(permission), permission])).values()]
}

export function parseDelegationSourceAuthority(value: unknown): DelegationSourceAuthority | null {
	if (!onlyFields(value, ['version', 'grants', 'bootstrap']) || prop(value, 'version') !== 1) return null
	const rawGrants = prop(value, 'grants'), rawBootstrap = prop(value, 'bootstrap')
	if (!Array.isArray(rawGrants) || rawGrants.length > 64) return null
	const grants: DelegationSourceAuthority['grants'] = []
	for (const raw of rawGrants) {
		const id = prop(raw, 'id'), app = prop(raw, 'app'), permissions = permissionList(prop(raw, 'permissions'))
		if (
			!onlyFields(raw, ['id', 'app', 'permissions']) || !isNonemptyText(id) || !(app === null || isNonemptyText(app))
			|| permissions === null || grants.some((grant) => grant.id === id)
		) return null
		grants.push({ id, app, permissions })
	}
	let bootstrap: DelegationSourceAuthority['bootstrap'] = null
	if (rawBootstrap !== null) {
		const email = prop(rawBootstrap, 'email'), permissions = parseDataAuthorityPermissions(prop(rawBootstrap, 'permissions'))
		if (!onlyFields(rawBootstrap, ['email', 'permissions']) || !isNonemptyText(email) || permissions === null) return null
		bootstrap = { email, permissions }
	}
	return { version: 1, grants, bootstrap }
}

export async function delegationGrantRoles(services: Services, app: string) {
	const definitions: Record<string, RoleDef> = {}
	for (const role of await services.repositories.appSchema.listRoles(app)) {
		const permissions = parseJsonOrNull(role.permissions)
		if (Array.isArray(permissions) && permissions.every((permission): permission is string => typeof permission === 'string')) {
			definitions[role.role_key] = { name: role.name, permissions }
		}
	}
	return makeRoleSource(definitions)
}

export async function captureDelegationSourceAuthority(
	services: Services,
	principal: PrincipalRow,
	app: string,
	grants: GrantRow[],
	permissions: PermissionEntry[],
): Promise<DelegationSourceAuthority | null> {
	if (grants.length > 64) return null
	const roles = await delegationGrantRoles(services, app)
	const snapshots = grants.map((grant) => {
		const explicit = computePermissions({ app, grants: [grant], isBootstrapAdmin: false }, roles)
		return {
			id: grant.id,
			app: grant.app,
			permissions: uniqueSourcePermissions(permissions.filter((permission) => permits(explicit, permission.action, permission.scope ?? undefined))),
		}
	})
	const grantPermissions = authorityPermissionEntries(snapshots.flatMap((grant) => grant.permissions))
	const bootstrapPermissions = uniqueSourcePermissions(
		permissions.filter((permission) =>
			permission.source === 'bootstrap' || !permits(grantPermissions, permission.action, permission.scope ?? undefined)
		),
	)
	let bootstrap: DelegationSourceAuthority['bootstrap'] = null
	if (bootstrapPermissions.length > 0) {
		if (principal.type !== 'user' || principal.email === null || !services.config.bootstrapAdmins.has(principal.email)) return null
		const supported = computePermissions({ app, grants: [], isBootstrapAdmin: true }, roles)
		if (!bootstrapPermissions.every((permission) => permits(supported, permission.action, permission.scope ?? undefined))) return null
		bootstrap = { email: principal.email, permissions: bootstrapPermissions }
	}
	return { version: 1, grants: snapshots, bootstrap }
}
