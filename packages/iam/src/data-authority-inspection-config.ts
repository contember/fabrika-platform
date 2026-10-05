import {
	type DataAuthorityProvisioningCaller,
	type InspectDataAuthorityEnrollmentInput,
	isNonemptyText,
	parseDataAuthorityProvisioningCaller,
	parseInspectDataAuthorityEnrollmentInput,
	provisioningFields,
} from '@fabrika/auth-core'
import { prop } from './json'

export interface DataAuthorityInspectionRegistration extends DataAuthorityProvisioningCaller {
	targets: InspectDataAuthorityEnrollmentInput[]
	provisioningRegistrationIds?: string[]
}

function identifier(value: unknown): value is string {
	return isNonemptyText(value) && !value.includes('*')
}

export function parseDataAuthorityInspectionConfig(raw: string | undefined): DataAuthorityInspectionRegistration[] {
	if (raw === undefined || raw === '') return []
	const invalid = () => new Error('Invalid DATA_AUTHORITY_INSPECTION_CONFIG')
	let value: unknown
	try {
		value = JSON.parse(raw)
	} catch {
		throw invalid()
	}
	if (!Array.isArray(value) || value.length > 64) throw invalid()
	const registrations: DataAuthorityInspectionRegistration[] = []
	for (const entry of value) {
		const caller = parseDataAuthorityProvisioningCaller({ registrationId: prop(entry, 'registrationId'), secret: prop(entry, 'secret') })
		const rawTargets = prop(entry, 'targets')
		const provisioningRegistrationIds = prop(entry, 'provisioningRegistrationIds')
		if (
			!provisioningFields(entry, ['registrationId', 'secret', 'targets', 'provisioningRegistrationIds']) || caller === null || caller.secret.length < 32
			|| !Array.isArray(rawTargets) || rawTargets.length > 64
			|| provisioningRegistrationIds !== undefined && (!Array.isArray(provisioningRegistrationIds) || provisioningRegistrationIds.length === 0
					|| provisioningRegistrationIds.length > 64 || !provisioningRegistrationIds.every(identifier)
					|| new Set(provisioningRegistrationIds).size !== provisioningRegistrationIds.length)
			|| rawTargets.length === 0 && provisioningRegistrationIds === undefined
			|| registrations.some(existing => existing.registrationId === caller.registrationId || existing.secret === caller.secret)
		) throw invalid()
		const targets: InspectDataAuthorityEnrollmentInput[] = []
		for (const rawTarget of rawTargets) {
			const target = parseInspectDataAuthorityEnrollmentInput(rawTarget)
			if (target === null) throw invalid()
			targets.push(target)
		}
		registrations.push({ ...caller, targets, ...(provisioningRegistrationIds === undefined ? {} : { provisioningRegistrationIds }) })
	}
	return registrations
}
