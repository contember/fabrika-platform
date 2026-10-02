import {
	type DelegationTargetPermission,
	delegationTargetsMatchPermissions,
	type DownstreamDelegationGrant,
	parseDelegatedPermissions,
	parseDelegationTargets,
} from './delegation-targets'
import { isNonemptyText, prop, stringField } from './json'

export { isNonemptyText } from './json'

export type DirectAuthentication =
	| { kind: 'session'; sessionId: string }
	| { kind: 'credential'; credentialId: string }
	| { kind: 'oauth'; clientId: string; grantId: string; scopes: string[]; downstream: DownstreamDelegationGrant[] }
	| { kind: 'capability'; tokenId: string }

export type DelegatableAuthentication = Exclude<DirectAuthentication, { kind: 'capability' }>

/** Identity type never establishes how a caller authenticated. Missing historical claims stay legacy. */
export type AuthenticationProvenance =
	| DirectAuthentication
	| { kind: 'delegation'; delegationId: string; sourceApp: string; source: DelegatableAuthentication; targets: DelegationTargetPermission[] }
	| { kind: 'legacy' }

export type AuthContextAuthentication = AuthenticationProvenance | { kind: 'anonymous' }

/** RFC 8707 resources are byte-exact; local HTTP is reserved for loopback development. */
export function isOAuthResourceUri(value: unknown): value is string {
	if (!isUriText(value)) return false
	try {
		const url = new URL(value)
		const local = url.hostname === 'localhost' || url.hostname.endsWith('.localhost') || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
		return (url.protocol === 'https:' || (url.protocol === 'http:' && local))
			&& !uriAuthority(value).includes('@') && !value.includes('#')
	} catch {
		return false
	}
}

function isUriText(value: unknown): value is string {
	return isNonemptyText(value) && !/[\s\\<>"{}|^`]/.test(value) && !/%(?![A-Fa-f0-9]{2})/.test(value) && /^https?:\/\/[^/?#]+(?:[/?#]|$)/i.test(value)
}

function uriAuthority(value: string): string {
	return value.split('://')[1]?.split(/[/?#]/)[0] ?? ''
}

/** CIMD §3: HTTPS, explicit path, no userinfo, fragment or dot segments. Queries are permitted but discouraged. */
export function isCimdClientId(value: unknown): value is string {
	if (!isUriText(value) || value.includes('#') || uriAuthority(value).includes('@')) return false
	try {
		const url = new URL(value)
		const authorityAndPath = value.slice(value.indexOf('://') + 3).split(/[?#]/)[0] ?? ''
		const pathStart = authorityAndPath.indexOf('/')
		if (url.protocol !== 'https:' || pathStart === -1) return false
		const segments = authorityAndPath.slice(pathStart).split('/').map((segment) => segment.replace(/%2e/gi, '.'))
		return !segments.some((segment) => segment === '.' || segment === '..')
	} catch {
		return false
	}
}

export function parseDownstreamDelegationGrants(value: unknown): DownstreamDelegationGrant[] | null {
	if (!Array.isArray(value) || value.length > 32) return null
	const grants: DownstreamDelegationGrant[] = []
	for (const entry of value) {
		const app = prop(entry, 'app')
		const resource = prop(entry, 'resource')
		const permissions = parseDelegatedPermissions(prop(entry, 'permissions'))
		const targets = parseDelegationTargets(prop(entry, 'targets'))
		if (
			!isNonemptyText(app) || app.includes('*') || !isOAuthResourceUri(resource) || permissions === null || targets === null
			|| !delegationTargetsMatchPermissions(permissions, targets) || !hasOnlyFields(entry, ['app', 'resource', 'permissions', 'targets'])
			|| grants.some((grant) => grant.app === app && grant.resource === resource)
		) return null
		grants.push({ app, resource, permissions, targets })
	}
	return grants
}

/** RFC 6749 scope-token syntax; duplicates and empty sets are refused. */
export function parseOAuthScopes(value: unknown): string[] | null {
	if (!Array.isArray(value) || value.length === 0 || value.length > 64) return null
	const scopes: string[] = []
	for (const item of value) {
		if (typeof item !== 'string' || item.length === 0 || item.length > 200 || !/^[\x21\x23-\x5b\x5d-\x7e]+$/.test(item) || scopes.includes(item)) {
			return null
		}
		scopes.push(item)
	}
	return scopes
}

function hasOnlyFields(value: unknown, fields: string[]): boolean {
	return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).every((key) => fields.includes(key))
}

export function parseDirectAuthentication(value: unknown): DirectAuthentication | null {
	const kind = stringField(value, 'kind')
	if (kind === 'session') {
		const sessionId = prop(value, 'sessionId')
		return isNonemptyText(sessionId) && hasOnlyFields(value, ['kind', 'sessionId']) ? { kind, sessionId } : null
	}
	if (kind === 'credential') {
		const credentialId = prop(value, 'credentialId')
		return isNonemptyText(credentialId) && hasOnlyFields(value, ['kind', 'credentialId']) ? { kind, credentialId } : null
	}
	if (kind === 'capability') {
		const tokenId = prop(value, 'tokenId')
		return isNonemptyText(tokenId) && hasOnlyFields(value, ['kind', 'tokenId']) ? { kind, tokenId } : null
	}
	if (kind === 'oauth') {
		const clientId = prop(value, 'clientId')
		const grantId = prop(value, 'grantId')
		const scopes = parseOAuthScopes(prop(value, 'scopes'))
		const downstream = parseDownstreamDelegationGrants(prop(value, 'downstream'))
		return isCimdClientId(clientId) && isNonemptyText(grantId) && scopes !== null && downstream !== null
				&& hasOnlyFields(value, ['kind', 'clientId', 'grantId', 'scopes', 'downstream'])
			? { kind, clientId, grantId, scopes, downstream }
			: null
	}
	return null
}

export function parseAuthenticationProvenance(value: unknown): AuthenticationProvenance | null {
	if (stringField(value, 'kind') === 'legacy') return hasOnlyFields(value, ['kind']) ? { kind: 'legacy' } : null
	if (stringField(value, 'kind') === 'delegation') {
		const delegationId = prop(value, 'delegationId')
		const sourceApp = prop(value, 'sourceApp')
		const source = parseDirectAuthentication(prop(value, 'source'))
		const targets = parseDelegationTargets(prop(value, 'targets'))
		return isNonemptyText(delegationId) && isNonemptyText(sourceApp) && !sourceApp.includes('*') && source !== null && source.kind !== 'capability'
				&& targets !== null
				&& hasOnlyFields(value, ['kind', 'delegationId', 'sourceApp', 'source', 'targets'])
			? { kind: 'delegation', delegationId, sourceApp, source, targets }
			: null
	}
	return parseDirectAuthentication(value)
}
