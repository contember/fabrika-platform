import {
	isNonemptyText,
	isOAuthResourceUri,
	type KeyGrant,
	parseDataAuthorityPermissions,
	parsePublishedAuthoritySource,
	provisioningFields,
	type PublishedAuthoritySource,
} from '@fabrika/auth-core'
import { prop } from './json'

export interface DataAuthorityProvisioningPolicy {
	registrationId: string
	secret: string
	dataRegistrationId: string
	publishedSource: PublishedAuthoritySource
	appId: string
	environment: string
	constraintsDigest: string
	sources: { app: string; audience: string }[]
	permissions: KeyGrant[]
	inspectionRegistrationIds?: string[]
}
function identifier(value: unknown): value is string {
	return isNonemptyText(value) && !value.includes('*')
}
export function parseDataAuthorityProvisioningConfig(raw: string | undefined): DataAuthorityProvisioningPolicy[] {
	if (raw === undefined || raw === '') return []
	let value: unknown
	try {
		value = JSON.parse(raw)
	} catch {
		throw new Error('Invalid DATA_AUTHORITY_PROVISIONING_CONFIG')
	}
	if (!Array.isArray(value) || value.length > 64) throw new Error('Invalid DATA_AUTHORITY_PROVISIONING_CONFIG')
	const policies: DataAuthorityProvisioningPolicy[] = []
	for (const entry of value) {
		const registrationId = prop(entry, 'registrationId'), secret = prop(entry, 'secret'), dataRegistrationId = prop(entry, 'dataRegistrationId')
		const publishedSource = parsePublishedAuthoritySource(prop(entry, 'publishedSource')),
			permissions = parseDataAuthorityPermissions(prop(entry, 'permissions'))
		const appId = prop(entry, 'appId'),
			environment = prop(entry, 'environment'),
			constraintsDigest = prop(entry, 'constraintsDigest'),
			rawSources = prop(entry, 'sources')
		const inspectionRegistrationIds = prop(entry, 'inspectionRegistrationIds')
		if (
			!provisioningFields(entry, [
				'registrationId',
				'secret',
				'dataRegistrationId',
				'publishedSource',
				'appId',
				'environment',
				'constraintsDigest',
				'sources',
				'permissions',
				'inspectionRegistrationIds',
			])
			|| !identifier(registrationId) || !isNonemptyText(secret) || secret.length < 32 || !identifier(dataRegistrationId)
			|| !identifier(appId) || !identifier(environment) || typeof constraintsDigest !== 'string' || !/^[0-9a-f]{64}$/.test(constraintsDigest)
			|| publishedSource === null || permissions === null || !Array.isArray(rawSources) || rawSources.length === 0 || rawSources.length > 32
			|| policies.some((policy) => policy.registrationId === registrationId || policy.secret === secret)
			|| inspectionRegistrationIds !== undefined && (!Array.isArray(inspectionRegistrationIds) || inspectionRegistrationIds.length === 0
					|| inspectionRegistrationIds.length > 64 || !inspectionRegistrationIds.every(identifier)
					|| new Set(inspectionRegistrationIds).size !== inspectionRegistrationIds.length)
		) throw new Error('Invalid DATA_AUTHORITY_PROVISIONING_CONFIG')
		const sources: DataAuthorityProvisioningPolicy['sources'] = []
		for (const source of rawSources) {
			const app = prop(source, 'app'), audience = prop(source, 'audience')
			if (
				!provisioningFields(source, ['app', 'audience']) || !identifier(app) || !(identifier(audience) || isOAuthResourceUri(audience))
				|| sources.some((existing) => existing.app === app && existing.audience === audience)
			) throw new Error('Invalid DATA_AUTHORITY_PROVISIONING_CONFIG')
			sources.push({ app, audience })
		}
		policies.push({
			registrationId,
			secret,
			dataRegistrationId,
			publishedSource,
			appId,
			environment,
			constraintsDigest,
			sources,
			permissions,
			...(inspectionRegistrationIds === undefined ? {} : { inspectionRegistrationIds }),
		})
	}
	return policies
}
