import { isNonemptyText, isOAuthResourceUri, type KeyGrant, parseDataAuthorityPermissions } from '@fabrika/auth-core'
import { prop } from './json'

export interface DataAuthorityRegistration {
	registrationId: string
	secret: string
	appId: string
	environment: string
	sources: { app: string; audience: string }[]
	targets: { datasetId: string; revisionId: string; actionId: string; constraintsDigest: string; permissions: KeyGrant[] }[]
	integrations: { integrationId: string; targetId: string }[]
	maxDispatchSeconds: number
	maxDispatchAttempts: number
}

function fields(value: unknown, names: string[]): boolean {
	return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).every((key) => names.includes(key))
}

function identifier(value: unknown): value is string {
	return isNonemptyText(value) && !value.includes('*')
}

function parseRegistration(value: unknown): DataAuthorityRegistration | null {
	const registrationId = prop(value, 'registrationId')
	const secret = prop(value, 'secret')
	const appId = prop(value, 'appId')
	const environment = prop(value, 'environment')
	const rawSources = prop(value, 'sources')
	const rawTargets = prop(value, 'targets')
	const rawIntegrations = prop(value, 'integrations')
	const maxDispatchSeconds = prop(value, 'maxDispatchSeconds')
	const maxDispatchAttempts = prop(value, 'maxDispatchAttempts')
	if (
		!identifier(registrationId) || !isNonemptyText(secret) || secret.length < 32 || !identifier(appId) || !identifier(environment)
		|| !Array.isArray(rawSources) || rawSources.length === 0 || rawSources.length > 32
		|| !Array.isArray(rawTargets) || rawTargets.length > 64
		|| !Array.isArray(rawIntegrations) || rawIntegrations.length > 64
		|| typeof maxDispatchSeconds !== 'number' || !Number.isInteger(maxDispatchSeconds) || maxDispatchSeconds < 1 || maxDispatchSeconds > 86400
		|| typeof maxDispatchAttempts !== 'number' || !Number.isInteger(maxDispatchAttempts) || maxDispatchAttempts < 1 || maxDispatchAttempts > 3
		|| !fields(value, [
			'registrationId',
			'secret',
			'appId',
			'environment',
			'sources',
			'targets',
			'integrations',
			'maxDispatchSeconds',
			'maxDispatchAttempts',
		])
	) return null
	const sources: DataAuthorityRegistration['sources'] = []
	for (const entry of rawSources) {
		const app = prop(entry, 'app'), audience = prop(entry, 'audience')
		if (
			!identifier(app) || !(identifier(audience) || isOAuthResourceUri(audience)) || !fields(entry, ['app', 'audience'])
			|| sources.some((source) => source.app === app && source.audience === audience)
		) return null
		sources.push({ app, audience })
	}
	const targets: DataAuthorityRegistration['targets'] = []
	for (const entry of rawTargets) {
		const datasetId = prop(entry, 'datasetId'), revisionId = prop(entry, 'revisionId'), actionId = prop(entry, 'actionId')
		const constraintsDigest = prop(entry, 'constraintsDigest'), permissions = parseDataAuthorityPermissions(prop(entry, 'permissions'))
		if (
			!identifier(datasetId) || !identifier(revisionId) || !identifier(actionId) || typeof constraintsDigest !== 'string'
			|| !/^[0-9a-f]{64}$/.test(constraintsDigest) || permissions === null
			|| permissions.some((permission) =>
				permission.action.includes('*') || permission.scope?.type.includes('*') || permission.scope?.value.includes('*')
			)
			|| !fields(entry, ['datasetId', 'revisionId', 'actionId', 'constraintsDigest', 'permissions'])
			|| targets.some((target) => target.datasetId === datasetId && target.revisionId === revisionId && target.actionId === actionId)
		) return null
		targets.push({ datasetId, revisionId, actionId, constraintsDigest, permissions })
	}
	const integrations: DataAuthorityRegistration['integrations'] = []
	for (const entry of rawIntegrations) {
		const integrationId = prop(entry, 'integrationId'), targetId = prop(entry, 'targetId')
		if (
			!identifier(integrationId) || !identifier(targetId) || !fields(entry, ['integrationId', 'targetId'])
			|| integrations.some((integration) => integration.integrationId === integrationId && integration.targetId === targetId)
		) return null
		integrations.push({ integrationId, targetId })
	}
	return { registrationId, secret, appId, environment, sources, targets, integrations, maxDispatchSeconds, maxDispatchAttempts }
}

export function parseDataAuthorityConfig(raw: string | undefined): DataAuthorityRegistration[] {
	if (raw === undefined || raw === '') return []
	let value: unknown
	try {
		value = JSON.parse(raw)
	} catch {
		throw new Error('Invalid DATA_AUTHORITY_CONFIG')
	}
	if (!Array.isArray(value) || value.length > 64) throw new Error('Invalid DATA_AUTHORITY_CONFIG')
	const registrations: DataAuthorityRegistration[] = []
	for (const entry of value) {
		const registration = parseRegistration(entry)
		if (
			registration === null || registrations.some((existing) =>
				existing.registrationId === registration.registrationId
				|| existing.appId === registration.appId && existing.environment === registration.environment
				|| existing.secret === registration.secret
			)
		) throw new Error('Invalid DATA_AUTHORITY_CONFIG')
		registrations.push(registration)
	}
	return registrations
}
