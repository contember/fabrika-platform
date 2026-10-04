import { type DataAuthorityTarget, parseDataAuthorityCaller, parseDataAuthorityPermissions, parseDataAuthorityTarget } from './data-authority'
import { isNonemptyText, prop } from './json'
import type { KeyGrant } from './rpc'

export interface DataAuthorityProvisioningCaller {
	registrationId: string
	secret: string
}
export interface PublishedAuthoritySource {
	sourceBindingId: string
	registrationSha256: string
}
export interface EnrollDataAuthorityTargetInput {
	requestId: string
	dataRegistrationId: string
	publishedSource: PublishedAuthoritySource
	target: DataAuthorityTarget
	permissions: KeyGrant[]
}
export type EnrollDataAuthorityTargetResult =
	| { ok: true; target: DataAuthorityTarget; permissions: KeyGrant[] }
	| { ok: false; code: 'invalid_input' | 'unauthenticated' | 'forbidden' | 'conflict' | 'too_large' | 'quota' | 'unavailable' }
export interface IamDataAuthorityProvisioningRpc {
	enrollTarget(caller: DataAuthorityProvisioningCaller, input: EnrollDataAuthorityTargetInput): Promise<EnrollDataAuthorityTargetResult>
}
export function provisioningFields(value: unknown, fields: string[]): boolean {
	return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).every((key) => fields.includes(key))
}
export function parsePublishedAuthoritySource(value: unknown): PublishedAuthoritySource | null {
	const sourceBindingId = prop(value, 'sourceBindingId'), registrationSha256 = prop(value, 'registrationSha256')
	return provisioningFields(value, ['sourceBindingId', 'registrationSha256']) && isNonemptyText(sourceBindingId) && !sourceBindingId.includes('*')
			&& typeof registrationSha256 === 'string' && /^[0-9a-f]{64}$/.test(registrationSha256)
		? { sourceBindingId, registrationSha256 }
		: null
}
export const parseDataAuthorityProvisioningCaller = parseDataAuthorityCaller
export function parseEnrollmentPermissions(value: unknown): KeyGrant[] | null {
	const permissions = parseDataAuthorityPermissions(value)
	return permissions !== null && permissions.length > 0
			&& permissions.every((entry) => !entry.action.includes('*') && !entry.scope?.type.includes('*') && !entry.scope?.value.includes('*'))
		? permissions
		: null
}
export function parseEnrollDataAuthorityTargetInput(value: unknown): EnrollDataAuthorityTargetInput | null {
	const requestId = prop(value, 'requestId'), dataRegistrationId = prop(value, 'dataRegistrationId')
	const publishedSource = parsePublishedAuthoritySource(prop(value, 'publishedSource')), target = parseDataAuthorityTarget(prop(value, 'target'))
	const permissions = parseEnrollmentPermissions(prop(value, 'permissions'))
	return provisioningFields(value, ['requestId', 'dataRegistrationId', 'publishedSource', 'target', 'permissions'])
			&& isNonemptyText(requestId) && !requestId.includes('*') && isNonemptyText(dataRegistrationId) && !dataRegistrationId.includes('*')
			&& publishedSource !== null && target !== null && permissions !== null
		? { requestId, dataRegistrationId, publishedSource, target, permissions }
		: null
}
export function parseEnrollDataAuthorityTargetResult(value: unknown): EnrollDataAuthorityTargetResult | null {
	if (prop(value, 'ok') === true) {
		const target = parseDataAuthorityTarget(prop(value, 'target')), permissions = parseEnrollmentPermissions(prop(value, 'permissions'))
		return provisioningFields(value, ['ok', 'target', 'permissions']) && target !== null && permissions !== null
			? { ok: true, target, permissions }
			: null
	}
	const code = prop(value, 'code')
	return prop(value, 'ok') === false && provisioningFields(value, ['ok', 'code'])
			&& (code === 'invalid_input' || code === 'unauthenticated' || code === 'forbidden' || code === 'conflict'
				|| code === 'too_large' || code === 'quota' || code === 'unavailable')
		? { ok: false, code }
		: null
}
