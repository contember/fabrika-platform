import {
	type DataAuthorityTarget,
	type EnrollDataAuthorityTargetInput,
	type EnrollDataAuthorityTargetResult,
	type IamDataAuthorityProvisioningRpc,
	parseDataAuthorityProvisioningCaller,
	parseDataAuthorityTarget,
	parseEnrollDataAuthorityTargetInput,
	parseEnrollmentPermissions,
	permits,
} from '@fabrika/auth-core'
import type { DataAuthorityRegistration } from './data-authority-config'
import type { DataAuthorityProvisioningPolicy } from './data-authority-provisioning-config'
import { authorityPermissionEntries, canonicalAuthorityPermissions, canonicalAuthorityValue } from './data-authority-values'
import type { Env } from './env'
import { parseJsonOrNull } from './json'
import { unixNow } from './repositories/sql'
import { hashToken, timingSafeEqualHex } from './secret'
import { buildServices, type Services } from './services'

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
	const policy = services.config.dataAuthorityProvisioning?.find((entry) => entry.registrationId === row.provisioning_id)
	const storedTarget = parseDataAuthorityTarget(parseJsonOrNull(row.target_json)),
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
	const inputDigest = await hashToken(
		canonicalAuthorityValue({
			dataRegistrationId: input.dataRegistrationId,
			publishedSource: input.publishedSource,
			target: input.target,
			permissions,
			policyDigest,
		}),
	)
	await services.repositories.dataAuthority.enroll({
		registrationId: registration.registrationId,
		datasetId: input.target.datasetId,
		revisionId: input.target.revisionId,
		actionId: input.target.actionId,
		requestId: input.requestId,
		row: {
			provisioning_id: policy.registrationId,
			policy_digest: policyDigest,
			target_json: canonicalAuthorityValue(input.target),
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
	return { ok: true, target: input.target, permissions }
}
export function createIamDataAuthorityProvisioningRpc(env: Env): IamDataAuthorityProvisioningRpc {
	return {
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
