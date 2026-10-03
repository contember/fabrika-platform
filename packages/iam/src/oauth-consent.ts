import { isNonemptyText, isOAuthResourceUri, parseDelegatedPermissions, parseDownstreamDelegationGrants, parseOAuthScopes } from '@fabrika/auth-core'
import { parseJsonOrNull, prop } from './json'
import type { OAuthGrantRow } from './repositories/oauth'

export function parseConsentSnapshot(raw: string | null) {
	if (raw === null) return null
	const value = parseJsonOrNull(raw)
	const app = prop(value, 'app'), resource = prop(value, 'resource')
	const scopes = parseOAuthScopes(prop(value, 'scopes'))
	const permissions = parseDelegatedPermissions(prop(value, 'permissions'))
	const downstream = parseDownstreamDelegationGrants(prop(value, 'downstream'))
	return isNonemptyText(app) && isOAuthResourceUri(resource) && scopes !== null && permissions !== null && downstream !== null
		? { app, resource, scopes, permissions, downstream }
		: null
}

export function serializeConsentSnapshot(grant: OAuthGrantRow): string {
	const snapshot = parseConsentSnapshot(
		JSON.stringify({
			app: grant.app,
			resource: grant.resource,
			scopes: parseJsonOrNull(grant.scopes),
			permissions: parseJsonOrNull(grant.permissions),
			downstream: parseJsonOrNull(grant.delegation_targets),
		}),
	)
	if (snapshot === null) throw new Error('Invalid OAuth consent snapshot')
	return JSON.stringify(snapshot)
}
