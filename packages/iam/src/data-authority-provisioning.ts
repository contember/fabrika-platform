import {
	type DataAuthorityTarget,
	type EnrollDataAuthorityInspectionTargetInput,
	type EnrollDataAuthorityInspectionTargetResult,
	type EnrollDataAuthorityTargetInput,
	type EnrollDataAuthorityTargetResult,
	type IamDataAuthorityInspectionRpc,
	type IamDataAuthorityProvisioningRpc,
	type InspectDataAuthorityEnrollmentInput,
	type InspectDataAuthorityEnrollmentResult,
	parseDataAuthorityEnrollmentMetadata,
	parseDataAuthorityProvisioningCaller,
	parseDataAuthorityTarget,
	parseEnrollDataAuthorityInspectionTargetInput,
	parseEnrollDataAuthorityTargetInput,
	parseEnrollmentPermissions,
	parseInspectDataAuthorityEnrollmentInput,
	permits,
	provisioningFields,
	type VerifiedDataAuthorityEnrollment,
} from '@fabrika/auth-core'
import type { DataAuthorityRegistration } from './data-authority-config'
import type { DataAuthorityInspectionRegistration } from './data-authority-inspection-config'
import type { DataAuthorityProvisioningPolicy } from './data-authority-provisioning-config'
import { authorityPermissionEntries, canonicalAuthorityPermissions, canonicalAuthorityValue } from './data-authority-values'
import type { Env } from './env'
import { parseJsonOrNull, prop } from './json'
import type { EnrolledAuthorityTarget } from './repositories/data-authority'
import { unixNow } from './repositories/sql'
import { hashToken, timingSafeEqualHex } from './secret'
import { buildServices, type Services } from './services'

export async function authenticateDataAuthorityInspector(
	services: Services,
	value: unknown,
): Promise<DataAuthorityInspectionRegistration | null> {
	const caller = parseDataAuthorityProvisioningCaller(value)
	if (caller === null) return null
	const registration = services.config.dataAuthorityInspection?.find(entry => entry.registrationId === caller.registrationId)
	if (
		registration === undefined
		|| !timingSafeEqualHex(await hashToken(caller.secret), await hashToken(registration.secret))
	) return null
	return registration
}

export function provisioningPolicyDigest(policy: DataAuthorityProvisioningPolicy): Promise<string> {
	return hashToken(
		canonicalAuthorityValue({
			...policy,
			permissions: canonicalAuthorityPermissions(policy.permissions),
			sources: policy.sources.map(canonicalAuthorityValue).sort(),
		}),
	)
}
function fits(policy: DataAuthorityProvisioningPolicy, registration: DataAuthorityRegistration): boolean {
	return policy.dataRegistrationId === registration.registrationId && policy.appId === registration.appId
		&& policy.environment === registration.environment
		&& policy.secret !== registration.secret
		&& policy.sources.every((source) => registration.sources.some((allowed) => source.app === allowed.app && source.audience === allowed.audience))
}
export async function authenticateDataAuthorityProvisioner(services: Services, value: unknown): Promise<DataAuthorityProvisioningPolicy | null> {
	const caller = parseDataAuthorityProvisioningCaller(value)
	if (caller === null) return null
	const policy = services.config.dataAuthorityProvisioning?.find((entry) => entry.registrationId === caller.registrationId)
	if (
		policy === undefined || services.config.dataAuthority?.some((registration) => registration.secret === policy.secret)
		|| services.config.dataAuthorityInspection?.some((registration) => registration.secret === policy.secret)
		|| !timingSafeEqualHex(await hashToken(caller.secret), await hashToken(policy.secret))
	) return null
	return policy
}
export async function resolveEnrolledAuthorityTarget(
	services: Services,
	registration: DataAuthorityRegistration,
	target: DataAuthorityTarget,
	source: { app: string; audience: string },
): Promise<(DataAuthorityRegistration['targets'][number] & { enrollmentPolicyDigest: string }) | null | undefined> {
	const row = await services.repositories.dataAuthority.enrolledTarget(
		registration.registrationId,
		target.datasetId,
		target.revisionId,
		target.actionId,
	)
	// Only absent enrollment permits static fallback; a disabled enrolled target must stay closed.
	if (row === null) return undefined
	return resolveEnrolledAuthorityRow(services, registration, target, source, row)
}

async function resolveEnrolledAuthorityRow(
	services: Services,
	registration: DataAuthorityRegistration,
	target: DataAuthorityTarget,
	source: { app: string; audience: string },
	row: EnrolledAuthorityTarget,
): Promise<(DataAuthorityRegistration['targets'][number] & { enrollmentPolicyDigest: string }) | null> {
	const policy = services.config.dataAuthorityProvisioning?.find((entry) => entry.registrationId === row.provisioning_id)
	const storedTarget = storedEnrollmentTarget(row.target_json)?.target ?? null,
		permissions = parseEnrollmentPermissions(parseJsonOrNull(row.permissions_json))
	if (
		policy === undefined || !fits(policy, registration) || services.config.dataAuthority?.some((entry) => entry.secret === policy.secret)
		|| await provisioningPolicyDigest(policy) !== row.policy_digest || storedTarget === null
		|| canonicalAuthorityValue(storedTarget) !== canonicalAuthorityValue(target) || permissions === null
		|| policy.appId !== target.appId || policy.environment !== target.environment || policy.constraintsDigest !== target.constraintsDigest
		|| !permissions.every((permission) => permits(authorityPermissionEntries(policy.permissions), permission.action, permission.scope ?? undefined))
		|| !policy.sources.some((allowed) => source.app === allowed.app && source.audience === allowed.audience)
	) return null
	return {
		datasetId: target.datasetId,
		revisionId: target.revisionId,
		actionId: target.actionId,
		constraintsDigest: target.constraintsDigest,
		permissions,
		enrollmentPolicyDigest: row.policy_digest,
	}
}

function storedEnrollmentTarget(raw: string) {
	const value = parseJsonOrNull(raw), legacy = parseDataAuthorityTarget(value)
	if (legacy !== null) return { target: legacy, metadata: null }
	const target = parseDataAuthorityTarget(prop(value, 'target')), metadata = parseDataAuthorityEnrollmentMetadata(prop(value, 'metadata'))
	return provisioningFields(value, ['target', 'metadata']) && target !== null && metadata !== null ? { target, metadata } : null
}

async function inspect(
	services: Services,
	caller: DataAuthorityInspectionRegistration,
	input: InspectDataAuthorityEnrollmentInput,
): Promise<InspectDataAuthorityEnrollmentResult> {
	const staticAllowed = caller.targets.some(allowed => canonicalAuthorityValue(allowed) === canonicalAuthorityValue(input))
	const policies = services.config.dataAuthorityProvisioning?.filter(policy => permitsInspectionEnrollment(services, caller, policy, input)) ?? []
	if (!staticAllowed && policies.length === 0) return { ok: false, code: 'forbidden' }
	const registration = services.config.dataAuthority?.find(entry => entry.registrationId === input.dataRegistrationId)
	if (
		registration === undefined || registration.appId !== input.target.appId || registration.environment !== input.target.environment
		|| !registration.sources.some(source => source.app === input.source.app && source.audience === input.source.audience)
	) return { ok: false, code: 'forbidden' }
	const permission = await services.repositories.dataAuthorityInspection.target(caller.registrationId, input)
	if (permission === null && !staticAllowed) return { ok: false, code: 'forbidden' }
	if (permission !== null) {
		const policy = policies.find(policy => policy.registrationId === permission.provisioning_id)
		if (
			policy === undefined || permission.exact_input_json !== canonicalAuthorityValue(input)
			|| permission.policy_digest !== await provisioningPolicyDigest(policy)
			|| permission.reader_digest !== await inspectionRegistrationDigest(caller)
			|| permission.input_digest
				!== await inspectionInputDigest(
					caller.registrationId,
					input,
					permission.enrollment_input_digest,
					permission.policy_digest,
					permission.reader_digest,
				)
		) return { ok: false, code: 'forbidden' }
	}
	const enrollment = await verifiedEnrollment(services, input)
	if (
		enrollment === null || permission !== null && (permission.enrollment_input_digest !== enrollment.enrollmentKey
				|| permission.policy_digest !== enrollment.iamGeneration)
	) return { ok: false, code: 'forbidden' }
	return { ok: true, enrollment }
}

function permitsInspectionEnrollment(
	services: Services,
	reader: DataAuthorityInspectionRegistration,
	policy: DataAuthorityProvisioningPolicy,
	input: InspectDataAuthorityEnrollmentInput,
): boolean {
	const registration = services.config.dataAuthority?.find(entry => entry.registrationId === input.dataRegistrationId)
	return registration !== undefined && fits(policy, registration)
		&& (reader.provisioningRegistrationIds?.includes(policy.registrationId) ?? false)
		&& (policy.inspectionRegistrationIds?.includes(reader.registrationId) ?? false)
		&& policy.appId === input.target.appId && policy.environment === input.target.environment
		&& policy.constraintsDigest === input.target.constraintsDigest
		&& canonicalAuthorityValue(policy.publishedSource) === canonicalAuthorityValue(input.publishedSource)
		&& policy.sources.some(source => source.app === input.source.app && source.audience === input.source.audience)
}

function inspectionRegistrationDigest(reader: DataAuthorityInspectionRegistration): Promise<string> {
	return hashToken(
		canonicalAuthorityValue({
			...reader,
			targets: reader.targets.map(canonicalAuthorityValue).sort(),
			...(reader.provisioningRegistrationIds === undefined ? {} : { provisioningRegistrationIds: [...reader.provisioningRegistrationIds].sort() }),
		}),
	)
}

function inspectionInputDigest(
	inspectionRegistrationId: string,
	exactInput: InspectDataAuthorityEnrollmentInput,
	enrollmentKey: string,
	policyDigest: string,
	readerDigest: string,
): Promise<string> {
	return hashToken(canonicalAuthorityValue({ inspectionRegistrationId, exactInput, enrollmentKey, policyDigest, readerDigest }))
}

async function verifiedEnrollment(services: Services, input: InspectDataAuthorityEnrollmentInput): Promise<VerifiedDataAuthorityEnrollment | null> {
	const registration = services.config.dataAuthority?.find(entry => entry.registrationId === input.dataRegistrationId)
	const source = registration?.sources.find(source => source.app === input.source.app && source.audience === input.source.audience)
	if (
		registration === undefined || registration.appId !== input.target.appId || registration.environment !== input.target.environment
		|| source === undefined
	) return null
	const row = await services.repositories.dataAuthority.enrolledTarget(
		registration.registrationId,
		input.target.datasetId,
		input.target.revisionId,
		input.target.actionId,
	)
	if (row === null) return null
	const stored = storedEnrollmentTarget(row.target_json)
	const policy = services.config.dataAuthorityProvisioning?.find(entry => entry.registrationId === row.provisioning_id)
	if (
		stored === null || stored.metadata === null || policy === undefined
		|| canonicalAuthorityValue(policy.publishedSource) !== canonicalAuthorityValue(input.publishedSource)
		|| canonicalAuthorityValue(stored.target) !== canonicalAuthorityValue(input.target)
	) return null
	const live = await resolveEnrolledAuthorityRow(services, registration, stored.target, source, row)
	if (live === null || !/^[0-9a-f]{64}$/.test(row.input_digest)) return null
	if (
		await enrollmentInputDigest({
			dataRegistrationId: registration.registrationId,
			publishedSource: policy.publishedSource,
			target: stored.target,
			permissions: live.permissions,
			metadata: stored.metadata,
		}, live.enrollmentPolicyDigest) !== row.input_digest
	) return null
	return {
		registrationId: registration.registrationId,
		appId: stored.target.appId,
		env: stored.target.environment,
		datasetId: live.datasetId,
		revisionId: live.revisionId,
		actionId: live.actionId,
		constraintsDigest: live.constraintsDigest,
		actionModelDigest: stored.metadata.actionModelDigest,
		iamGeneration: live.enrollmentPolicyDigest,
		enrollmentKey: row.input_digest,
		enabled: true,
		publishedSource: policy.publishedSource,
		source,
	}
}

async function enrollInspectionTarget(
	services: Services,
	policy: DataAuthorityProvisioningPolicy,
	input: EnrollDataAuthorityInspectionTargetInput,
): Promise<EnrollDataAuthorityInspectionTargetResult> {
	const reader = services.config.dataAuthorityInspection?.find(entry => entry.registrationId === input.inspectionRegistrationId)
	if (
		reader === undefined
		|| await authenticateDataAuthorityInspector(services, { registrationId: reader.registrationId, secret: reader.secret }) === null
		|| !permitsInspectionEnrollment(services, reader, policy, input.exactInput)
	) return { ok: false, code: 'forbidden' }
	const enrollment = await verifiedEnrollment(services, input.exactInput)
	if (enrollment === null) return { ok: false, code: 'forbidden' }
	const targetRow = await services.repositories.dataAuthority.enrolledTarget(
		input.exactInput.dataRegistrationId,
		enrollment.datasetId,
		enrollment.revisionId,
		enrollment.actionId,
	)
	if (targetRow === null || targetRow.provisioning_id !== policy.registrationId || targetRow.input_digest !== enrollment.enrollmentKey) {
		return { ok: false, code: 'forbidden' }
	}
	const policyDigest = await provisioningPolicyDigest(policy), readerDigest = await inspectionRegistrationDigest(reader)
	const digest = await inspectionInputDigest(reader.registrationId, input.exactInput, enrollment.enrollmentKey, policyDigest, readerDigest)
	await services.repositories.dataAuthorityInspection.enroll(input.requestId, {
		inspection_registration_id: reader.registrationId,
		data_registration_id: input.exactInput.dataRegistrationId,
		dataset_id: enrollment.datasetId,
		revision_id: enrollment.revisionId,
		action_id: enrollment.actionId,
		source_app: enrollment.source.app,
		source_audience: enrollment.source.audience,
		provisioning_id: policy.registrationId,
		policy_digest: policyDigest,
		reader_digest: readerDigest,
		exact_input_json: canonicalAuthorityValue(input.exactInput),
		enrollment_input_digest: enrollment.enrollmentKey,
		input_digest: digest,
		created_at: unixNow(),
	})
	const receipt = await services.repositories.dataAuthorityInspection.enrollment(policy.registrationId, input.requestId)
	const permission = await services.repositories.dataAuthorityInspection.target(reader.registrationId, input.exactInput)
	if (receipt !== null && receipt.input_digest !== digest || permission !== null && permission.input_digest !== digest) {
		return { ok: false, code: 'conflict' }
	}
	if (receipt === null || permission === null) return { ok: false, code: 'quota' }
	const result = await inspect(services, reader, input.exactInput)
	return result
}

function enrollmentInputDigest(input: Omit<EnrollDataAuthorityTargetInput, 'requestId'>, policyDigest: string): Promise<string> {
	return hashToken(canonicalAuthorityValue({
		dataRegistrationId: input.dataRegistrationId,
		publishedSource: input.publishedSource,
		target: input.target,
		permissions: canonicalAuthorityPermissions(input.permissions),
		policyDigest,
		...(input.metadata === undefined ? {} : { metadata: input.metadata }),
	}))
}
async function enroll(
	services: Services,
	policy: DataAuthorityProvisioningPolicy,
	input: EnrollDataAuthorityTargetInput,
): Promise<EnrollDataAuthorityTargetResult> {
	const registration = services.config.dataAuthority?.find((entry) => entry.registrationId === input.dataRegistrationId)
	if (
		registration === undefined || !fits(policy, registration) || policy.constraintsDigest !== input.target.constraintsDigest
		|| policy.appId !== input.target.appId || policy.environment !== input.target.environment
		|| canonicalAuthorityValue(policy.publishedSource) !== canonicalAuthorityValue(input.publishedSource)
		|| !input.permissions.every((permission) =>
			permits(authorityPermissionEntries(policy.permissions), permission.action, permission.scope ?? undefined)
		)
	) {
		return { ok: false, code: 'forbidden' }
	}
	if (
		registration.targets.some((target) =>
			target.datasetId === input.target.datasetId && target.revisionId === input.target.revisionId && target.actionId === input.target.actionId
		)
	) {
		return { ok: false, code: 'conflict' }
	}
	const permissions = canonicalAuthorityPermissions(input.permissions), policyDigest = await provisioningPolicyDigest(policy)
	const inputDigest = await enrollmentInputDigest(input, policyDigest)
	await services.repositories.dataAuthority.enroll({
		registrationId: registration.registrationId,
		datasetId: input.target.datasetId,
		revisionId: input.target.revisionId,
		actionId: input.target.actionId,
		requestId: input.requestId,
		row: {
			provisioning_id: policy.registrationId,
			policy_digest: policyDigest,
			target_json: canonicalAuthorityValue(input.metadata === undefined ? input.target : { target: input.target, metadata: input.metadata }),
			permissions_json: canonicalAuthorityValue(permissions),
			input_digest: inputDigest,
			created_at: unixNow(),
		},
	})
	const receipt = await services.repositories.dataAuthority.enrollment(policy.registrationId, input.requestId)
	const row = await services.repositories.dataAuthority.enrolledTarget(
		registration.registrationId,
		input.target.datasetId,
		input.target.revisionId,
		input.target.actionId,
	)
	if (receipt !== null && receipt.input_digest !== inputDigest || row !== null && row.input_digest !== inputDigest) {
		return { ok: false, code: 'conflict' }
	}
	if (receipt === null || row === null) return { ok: false, code: 'quota' }
	return { ok: true, target: input.target, permissions, ...(input.metadata === undefined ? {} : { metadata: input.metadata }) }
}
export function createIamDataAuthorityInspectionRpc(env: Env): IamDataAuthorityInspectionRpc {
	return {
		async inspectEnrollment(caller, input) {
			try {
				const services = buildServices(env), registration = await authenticateDataAuthorityInspector(services, caller)
				if (registration === null) return { ok: false, code: 'unauthenticated' }
				if (new TextEncoder().encode(JSON.stringify(input)).byteLength > 65536) return { ok: false, code: 'too_large' }
				const parsed = parseInspectDataAuthorityEnrollmentInput(input)
				return parsed === null ? { ok: false, code: 'invalid_input' } : await inspect(services, registration, parsed)
			} catch {
				return { ok: false, code: 'unavailable' }
			}
		},
	}
}

export function createIamDataAuthorityProvisioningRpc(env: Env): IamDataAuthorityProvisioningRpc {
	return {
		inspectEnrollment: (caller, input) => createIamDataAuthorityInspectionRpc(env).inspectEnrollment(caller, input),
		async enrollInspectionTarget(caller, input) {
			try {
				const services = buildServices(env), policy = await authenticateDataAuthorityProvisioner(services, caller)
				if (policy === null) return { ok: false, code: 'unauthenticated' }
				if (new TextEncoder().encode(JSON.stringify(input)).byteLength > 65536) return { ok: false, code: 'too_large' }
				const parsed = parseEnrollDataAuthorityInspectionTargetInput(input)
				return parsed === null ? { ok: false, code: 'invalid_input' } : await enrollInspectionTarget(services, policy, parsed)
			} catch {
				return { ok: false, code: 'unavailable' }
			}
		},
		async enrollTarget(caller, input) {
			try {
				const services = buildServices(env), policy = await authenticateDataAuthorityProvisioner(services, caller)
				if (policy === null) return { ok: false, code: 'unauthenticated' }
				const parsed = parseEnrollDataAuthorityTargetInput(input)
				return parsed === null ? { ok: false, code: 'invalid_input' } : await enroll(services, policy, parsed)
			} catch {
				return { ok: false, code: 'unavailable' }
			}
		},
	}
}
