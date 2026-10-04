import {
	DEFAULT_TOKEN_TTL_SECONDS,
	type DelegationTargetPermission,
	isNonemptyText,
	isOAuthResourceUri,
	parseDelegationTargets,
} from '@fabrika/auth-core'
import { prop } from './json'

export interface DelegationRefreshRegistration {
	registrationId: string
	secret: string
	sourceApps: string[]
	targetApp: string
	resource: string
	targets: DelegationTargetPermission[]
	maxTokenSeconds: number
}

function identifier(value: unknown): value is string {
	return isNonemptyText(value) && !value.includes('*')
}

function resourceUri(value: unknown): value is string {
	if (!isOAuthResourceUri(value)) return false
	const url = new URL(value)
	return url.protocol === 'https:' && url.href === value && url.pathname === '/api/automation/rpc'
		&& url.search === '' && !value.includes('?') && url.hash === '' && url.username === '' && url.password === ''
}

function registration(value: unknown): DelegationRefreshRegistration | null {
	const registrationId = prop(value, 'registrationId'), secret = prop(value, 'secret'), sourceApps = prop(value, 'sourceApps')
	const targetApp = prop(value, 'targetApp'), resource = prop(value, 'resource'), targets = parseDelegationTargets(prop(value, 'targets'))
	const maxTokenSeconds = prop(value, 'maxTokenSeconds')
	if (
		typeof value !== 'object' || value === null || Array.isArray(value)
		|| !Object.keys(value).every((key) =>
			['registrationId', 'secret', 'sourceApps', 'targetApp', 'resource', 'targets', 'maxTokenSeconds'].includes(key)
		)
		|| !identifier(registrationId) || !isNonemptyText(secret) || secret.length < 32
		|| !Array.isArray(sourceApps) || sourceApps.length === 0 || sourceApps.length > 32 || !sourceApps.every(identifier)
		|| new Set(sourceApps).size !== sourceApps.length || targetApp !== 'vozka' || sourceApps.includes(targetApp)
		|| !resourceUri(resource) || targets === null
		|| typeof maxTokenSeconds !== 'number' || !Number.isInteger(maxTokenSeconds) || maxTokenSeconds < 1 || maxTokenSeconds > DEFAULT_TOKEN_TTL_SECONDS
	) return null
	return { registrationId, secret, sourceApps, targetApp, resource, targets, maxTokenSeconds }
}

export function parseDelegationRefreshConfig(raw: string | undefined): DelegationRefreshRegistration[] {
	if (raw === undefined || raw === '') return []
	let value: unknown
	try {
		value = JSON.parse(raw)
	} catch {
		throw new Error('Invalid DELEGATION_REFRESH_CONFIG')
	}
	if (!Array.isArray(value) || value.length > 64) throw new Error('Invalid DELEGATION_REFRESH_CONFIG')
	const registrations: DelegationRefreshRegistration[] = []
	for (const entry of value) {
		const parsed = registration(entry)
		if (parsed === null || registrations.some((existing) => existing.registrationId === parsed.registrationId || existing.secret === parsed.secret)) {
			throw new Error('Invalid DELEGATION_REFRESH_CONFIG')
		}
		registrations.push(parsed)
	}
	return registrations
}
