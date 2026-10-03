import {
	type DelegatedPermission,
	type DelegationTargetPermission,
	type DownstreamDelegationGrant,
	isNonemptyText,
	isOAuthResourceUri,
	parseDelegatedPermissions,
	parseDownstreamDelegationGrants,
	parseOAuthScopes,
} from '@fabrika/auth-core'
import { type OAuthManagedClient, parseOAuthManagedClient } from '@fabrika/iam-contract'
import { prop } from './json'

export interface ManagedOAuthClient extends OAuthManagedClient {
	metadataUrl: string
}

export interface OAuthScopeGrant {
	scope: string
	permissions: DelegatedPermission[]
	downstream: DownstreamDelegationGrant[]
}

export interface OAuthResource {
	app: string
	resource: string
	defaultScopes: string[]
	scopeGrants: OAuthScopeGrant[]
}

export interface NativeDelegationCeiling {
	sourceApp: string
	principalId: string
	authentication: { kind: 'session'; sessionId: string } | { kind: 'credential'; credentialId: string }
	downstream: DownstreamDelegationGrant[]
}

export interface OAuthConfig {
	admission?: OAuthAdmissionLimits
	clients: ManagedOAuthClient[]
	resources: OAuthResource[]
	delegationRoutes: { sourceApp: string; sourceResource: string; targetApp: string; resource: string }[]
	nativeCeilings: NativeDelegationCeiling[]
}

export interface OAuthAdmissionLimits {
	browserPendingLimit: number
	clientPendingLimit: number
	deploymentPendingLimit: number
}

export const DEFAULT_OAUTH_ADMISSION: Readonly<OAuthAdmissionLimits> = {
	browserPendingLimit: 4,
	clientPendingLimit: 16,
	deploymentPendingLimit: 512,
}

function parseAdmission(value: unknown): OAuthAdmissionLimits {
	if (value !== undefined && (typeof value !== 'object' || value === null || Array.isArray(value))) throw new Error('Invalid OAuth admission limits')
	const limit = (name: keyof OAuthAdmissionLimits) => prop(value, name) === undefined ? DEFAULT_OAUTH_ADMISSION[name] : prop(value, name)
	const browserPendingLimit = limit('browserPendingLimit')
	const clientPendingLimit = limit('clientPendingLimit')
	const deploymentPendingLimit = limit('deploymentPendingLimit')
	const valid = (limit: unknown): limit is number => typeof limit === 'number' && Number.isSafeInteger(limit) && limit >= 1 && limit <= 10_000
	if (!valid(browserPendingLimit) || !valid(clientPendingLimit) || !valid(deploymentPendingLimit)) throw new Error('Invalid OAuth admission limits')
	return { browserPendingLimit, clientPendingLimit, deploymentPendingLimit }
}

export function targetAppsCovered(permissions: DelegatedPermission[], targets: DelegationTargetPermission[]): boolean {
	const matches = (permission: DelegatedPermission, target: DelegationTargetPermission) =>
		permission.action === target.action
		&& permission.scope.type === 'app' && permission.scope.value === target.target.appId
	return permissions.every((permission) => targets.some((target) => matches(permission, target)))
		&& targets.every((target) => permissions.some((permission) => matches(permission, target)))
}

export function parseOAuthConfig(raw: string | undefined): OAuthConfig {
	if (raw === undefined || raw === '') {
		return { clients: [], resources: [], delegationRoutes: [], nativeCeilings: [], admission: parseAdmission(undefined) }
	}
	let value: unknown
	try {
		value = JSON.parse(raw)
	} catch {
		throw new Error('OAUTH_CONFIG must be valid JSON')
	}
	const rawClients = prop(value, 'clients')
	const rawResources = prop(value, 'resources')
	const rawRoutes = prop(value, 'delegationRoutes') ?? []
	const rawCeilings = prop(value, 'nativeCeilings') ?? []
	if (
		!Array.isArray(rawClients) || rawClients.length > 16 || !Array.isArray(rawResources) || rawResources.length > 32
		|| !Array.isArray(rawRoutes) || rawRoutes.length > 32 || !Array.isArray(rawCeilings) || rawCeilings.length > 64
	) throw new Error('Invalid OAUTH_CONFIG')
	const clients: ManagedOAuthClient[] = []
	for (const entry of rawClients) {
		const client = parseOAuthManagedClient(entry)
		const metadataUrl = prop(entry, 'metadataUrl') ?? client?.clientId
		if (
			client === null || typeof metadataUrl !== 'string' || !httpsMetadataUrl(metadataUrl)
			|| clients.some((item) => item.clientId === client.clientId)
		) throw new Error('Invalid managed OAuth client')
		clients.push({ ...client, metadataUrl })
	}
	const resources: OAuthResource[] = []
	for (const entry of rawResources) {
		const app = prop(entry, 'app')
		const resource = prop(entry, 'resource')
		const defaultScopes = prop(entry, 'defaultScopes') === undefined ? [] : parseOAuthScopes(prop(entry, 'defaultScopes'))
		const rawGrants = prop(entry, 'scopeGrants')
		if (
			!isNonemptyText(app) || !isOAuthResourceUri(resource) || defaultScopes === null || !Array.isArray(rawGrants)
			|| rawGrants.length === 0 || rawGrants.length > 64 || resources.some((item) => item.resource === resource)
		) throw new Error('Invalid OAuth resource')
		const scopeGrants: OAuthScopeGrant[] = []
		for (const grant of rawGrants) {
			const scope = prop(grant, 'scope')
			const permissions = parseDelegatedPermissions(prop(grant, 'permissions'))
			const downstream = parseDownstreamDelegationGrants(prop(grant, 'downstream') ?? [])
			if (
				parseOAuthScopes([scope]) === null || typeof scope !== 'string' || scope === 'offline_access'
				|| permissions === null || downstream === null || scopeGrants.some((item) => item.scope === scope)
				|| downstream.some((entry) => !targetAppsCovered(entry.permissions, entry.targets))
			) throw new Error('Invalid OAuth scope grant')
			scopeGrants.push({ scope, permissions, downstream })
		}
		if (!defaultScopes.every((scope) => scopeGrants.some((grant) => grant.scope === scope))) throw new Error('Unknown default OAuth scope')
		resources.push({ app, resource, defaultScopes, scopeGrants })
	}
	const delegationRoutes: OAuthConfig['delegationRoutes'] = []
	for (const route of rawRoutes) {
		const sourceApp = prop(route, 'sourceApp'), sourceResource = prop(route, 'sourceResource')
		const targetApp = prop(route, 'targetApp'), resource = prop(route, 'resource')
		if (
			!isNonemptyText(sourceApp) || !isOAuthResourceUri(sourceResource) || !isNonemptyText(targetApp) || sourceApp === targetApp
			|| !isOAuthResourceUri(resource)
		) throw new Error('Invalid delegation route')
		delegationRoutes.push({ sourceApp, sourceResource, targetApp, resource })
	}
	const nativeCeilings: NativeDelegationCeiling[] = []
	for (const entry of rawCeilings) {
		const sourceApp = prop(entry, 'sourceApp'), principalId = prop(entry, 'principalId')
		const authentication = prop(entry, 'authentication'), kind = prop(authentication, 'kind')
		const downstream = parseDownstreamDelegationGrants(prop(entry, 'downstream'))
		if (
			!isNonemptyText(sourceApp) || !isNonemptyText(principalId) || downstream === null
			|| downstream.some((grant) => !targetAppsCovered(grant.permissions, grant.targets))
		) throw new Error('Invalid native delegation ceiling')
		const sessionId = prop(authentication, 'sessionId'), credentialId = prop(authentication, 'credentialId')
		if (kind === 'session' && isNonemptyText(sessionId)) {
			nativeCeilings.push({ sourceApp, principalId, authentication: { kind, sessionId }, downstream })
		} else if (kind === 'credential' && isNonemptyText(credentialId)) {
			nativeCeilings.push({ sourceApp, principalId, authentication: { kind, credentialId }, downstream })
		} else throw new Error('Invalid native delegation provenance')
	}
	return { clients, resources, delegationRoutes, nativeCeilings, admission: parseAdmission(prop(value, 'admission')) }
}

function httpsMetadataUrl(value: string): boolean {
	try {
		const url = new URL(value)
		return isNonemptyText(value) && url.protocol === 'https:' && url.username === '' && url.password === '' && url.hash === ''
	} catch {
		return false
	}
}
