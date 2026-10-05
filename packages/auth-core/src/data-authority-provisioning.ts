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
export interface DataAuthorityEnrollmentMetadata {
	/** SHA-256 of the canonical full parsed data definition, pinned by the trusted compiler. */
	actionModelDigest: string
}
export interface EnrollDataAuthorityTargetInput {
	requestId: string
	dataRegistrationId: string
	publishedSource: PublishedAuthoritySource
	target: DataAuthorityTarget
	permissions: KeyGrant[]
	metadata?: DataAuthorityEnrollmentMetadata
}
export type EnrollDataAuthorityTargetResult =
	| { ok: true; target: DataAuthorityTarget; permissions: KeyGrant[]; metadata?: DataAuthorityEnrollmentMetadata }
	| { ok: false; code: 'invalid_input' | 'unauthenticated' | 'forbidden' | 'conflict' | 'too_large' | 'quota' | 'unavailable' }
export interface InspectDataAuthorityEnrollmentInput {
	dataRegistrationId: string
	publishedSource: PublishedAuthoritySource
	target: DataAuthorityTarget
	source: { app: string; audience: string }
}
export interface VerifiedDataAuthorityEnrollment {
	registrationId: string
	appId: string
	env: string
	datasetId: string
	revisionId: string
	actionId: string
	constraintsDigest: string
	actionModelDigest: string
	iamGeneration: string
	/** Immutable enrollment input digest; this is evidence, never a bearer credential. */
	enrollmentKey: string
	enabled: true
	publishedSource: PublishedAuthoritySource
	source: { app: string; audience: string }
}
export type InspectDataAuthorityEnrollmentResult =
	| { ok: true; enrollment: VerifiedDataAuthorityEnrollment }
	| { ok: false; code: 'invalid_input' | 'unauthenticated' | 'forbidden' | 'too_large' | 'unavailable' }
export interface EnrollDataAuthorityInspectionTargetInput {
	requestId: string
	inspectionRegistrationId: string
	exactInput: InspectDataAuthorityEnrollmentInput
}
export type EnrollDataAuthorityInspectionTargetResult =
	| { ok: true; enrollment: VerifiedDataAuthorityEnrollment }
	| { ok: false; code: 'invalid_input' | 'unauthenticated' | 'forbidden' | 'conflict' | 'too_large' | 'quota' | 'unavailable' }
export interface IamDataAuthorityInspectionRpc {
	inspectEnrollment(caller: DataAuthorityProvisioningCaller, input: InspectDataAuthorityEnrollmentInput): Promise<InspectDataAuthorityEnrollmentResult>
}
export interface IamDataAuthorityProvisioningRpc extends IamDataAuthorityInspectionRpc {
	enrollTarget(caller: DataAuthorityProvisioningCaller, input: EnrollDataAuthorityTargetInput): Promise<EnrollDataAuthorityTargetResult>
	enrollInspectionTarget(
		caller: DataAuthorityProvisioningCaller,
		input: EnrollDataAuthorityInspectionTargetInput,
	): Promise<EnrollDataAuthorityInspectionTargetResult>
	/** Read-only callers use independent keys and exact target/source registrations. */
	inspectEnrollment(caller: DataAuthorityProvisioningCaller, input: InspectDataAuthorityEnrollmentInput): Promise<InspectDataAuthorityEnrollmentResult>
}

export function parseEnrollDataAuthorityInspectionTargetInput(value: unknown): EnrollDataAuthorityInspectionTargetInput | null {
	const requestId = prop(value, 'requestId'), inspectionRegistrationId = prop(value, 'inspectionRegistrationId')
	const exactInput = parseInspectDataAuthorityEnrollmentInput(prop(value, 'exactInput'))
	return provisioningFields(value, ['requestId', 'inspectionRegistrationId', 'exactInput'])
			&& isNonemptyText(requestId) && !requestId.includes('*') && isNonemptyText(inspectionRegistrationId) && !inspectionRegistrationId.includes('*')
			&& exactInput !== null
		? { requestId, inspectionRegistrationId, exactInput }
		: null
}

export function parseEnrollDataAuthorityInspectionTargetResult(value: unknown): EnrollDataAuthorityInspectionTargetResult | null {
	if (prop(value, 'ok') === true) return parseInspectDataAuthorityEnrollmentResult(value)
	const code = prop(value, 'code')
	return prop(value, 'ok') === false && provisioningFields(value, ['ok', 'code'])
			&& (code === 'invalid_input' || code === 'unauthenticated' || code === 'forbidden' || code === 'conflict'
				|| code === 'too_large' || code === 'quota' || code === 'unavailable')
		? { ok: false, code }
		: null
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
	const metadata = enrollmentMetadata(value)
	return provisioningFields(value, ['requestId', 'dataRegistrationId', 'publishedSource', 'target', 'permissions', 'metadata'])
			&& isNonemptyText(requestId) && !requestId.includes('*') && isNonemptyText(dataRegistrationId) && !dataRegistrationId.includes('*')
			&& publishedSource !== null && target !== null && permissions !== null && metadata !== null
		? { requestId, dataRegistrationId, publishedSource, target, permissions, ...metadata }
		: null
}
export function parseEnrollDataAuthorityTargetResult(value: unknown): EnrollDataAuthorityTargetResult | null {
	if (prop(value, 'ok') === true) {
		const target = parseDataAuthorityTarget(prop(value, 'target')), permissions = parseEnrollmentPermissions(prop(value, 'permissions'))
		const metadata = enrollmentMetadata(value)
		return provisioningFields(value, ['ok', 'target', 'permissions', 'metadata']) && target !== null && permissions !== null && metadata !== null
			? { ok: true, target, permissions, ...metadata }
			: null
	}
	const code = prop(value, 'code')
	return prop(value, 'ok') === false && provisioningFields(value, ['ok', 'code'])
			&& (code === 'invalid_input' || code === 'unauthenticated' || code === 'forbidden' || code === 'conflict'
				|| code === 'too_large' || code === 'quota' || code === 'unavailable')
		? { ok: false, code }
		: null
}

export function parseDataAuthorityEnrollmentMetadata(value: unknown): DataAuthorityEnrollmentMetadata | null {
	const actionModelDigest = prop(value, 'actionModelDigest')
	return provisioningFields(value, ['actionModelDigest']) && typeof actionModelDigest === 'string' && /^[0-9a-f]{64}$/.test(actionModelDigest)
		? { actionModelDigest }
		: null
}

function enrollmentMetadata(value: unknown): { metadata?: DataAuthorityEnrollmentMetadata } | null {
	if (typeof value !== 'object' || value === null || !Object.hasOwn(value, 'metadata')) return {}
	const metadata = parseDataAuthorityEnrollmentMetadata(prop(value, 'metadata'))
	return metadata === null ? null : { metadata }
}

export function parseInspectDataAuthorityEnrollmentInput(value: unknown): InspectDataAuthorityEnrollmentInput | null {
	const dataRegistrationId = prop(value, 'dataRegistrationId')
	const publishedSource = parsePublishedAuthoritySource(prop(value, 'publishedSource'))
	const target = parseDataAuthorityTarget(prop(value, 'target'))
	const source = prop(value, 'source'), app = prop(source, 'app'), audience = prop(source, 'audience')
	return provisioningFields(value, ['dataRegistrationId', 'publishedSource', 'target', 'source'])
			&& isNonemptyText(dataRegistrationId) && !dataRegistrationId.includes('*') && target !== null && publishedSource !== null
			&& provisioningFields(source, ['app', 'audience']) && isNonemptyText(app) && !app.includes('*')
			&& isNonemptyText(audience) && !audience.includes('*')
		? { dataRegistrationId, publishedSource, target, source: { app, audience } }
		: null
}

export function parseInspectDataAuthorityEnrollmentResult(value: unknown): InspectDataAuthorityEnrollmentResult | null {
	if (prop(value, 'ok') === true) {
		const enrollment = prop(value, 'enrollment')
		const registrationId = prop(enrollment, 'registrationId'), env = prop(enrollment, 'env')
		const target = parseDataAuthorityTarget({
			appId: prop(enrollment, 'appId'),
			environment: env,
			datasetId: prop(enrollment, 'datasetId'),
			revisionId: prop(enrollment, 'revisionId'),
			actionId: prop(enrollment, 'actionId'),
			constraintsDigest: prop(enrollment, 'constraintsDigest'),
		})
		const coordinates = parseInspectDataAuthorityEnrollmentInput({
			dataRegistrationId: registrationId,
			target,
			publishedSource: prop(enrollment, 'publishedSource'),
			source: prop(enrollment, 'source'),
		})
		const actionModelDigest = prop(enrollment, 'actionModelDigest'),
			iamGeneration = prop(enrollment, 'iamGeneration'),
			enrollmentKey = prop(enrollment, 'enrollmentKey')
		if (
			!provisioningFields(value, ['ok', 'enrollment']) || coordinates === null || !provisioningFields(enrollment, [
				'registrationId',
				'appId',
				'env',
				'datasetId',
				'revisionId',
				'actionId',
				'constraintsDigest',
				'actionModelDigest',
				'iamGeneration',
				'enrollmentKey',
				'enabled',
				'publishedSource',
				'source',
			]) || prop(enrollment, 'enabled') !== true || typeof actionModelDigest !== 'string' || !/^[0-9a-f]{64}$/.test(actionModelDigest)
			|| typeof iamGeneration !== 'string' || !/^[0-9a-f]{64}$/.test(iamGeneration)
			|| typeof enrollmentKey !== 'string' || !/^[0-9a-f]{64}$/.test(enrollmentKey)
		) return null
		return {
			ok: true,
			enrollment: {
				registrationId: coordinates.dataRegistrationId,
				appId: coordinates.target.appId,
				env: coordinates.target.environment,
				datasetId: coordinates.target.datasetId,
				revisionId: coordinates.target.revisionId,
				actionId: coordinates.target.actionId,
				constraintsDigest: coordinates.target.constraintsDigest,
				actionModelDigest,
				iamGeneration,
				enrollmentKey,
				enabled: true,
				publishedSource: coordinates.publishedSource,
				source: coordinates.source,
			},
		}
	}
	const code = prop(value, 'code')
	return prop(value, 'ok') === false && provisioningFields(value, ['ok', 'code'])
			&& (code === 'invalid_input' || code === 'unauthenticated' || code === 'forbidden' || code === 'too_large' || code === 'unavailable')
		? { ok: false, code }
		: null
}
