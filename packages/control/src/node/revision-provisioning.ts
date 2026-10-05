import { HttpIamDataAuthorityProvisioningRpc } from '@fabrika/auth'
import type { Env } from '../env'
import { parseRevisionProvisioningConfig } from '../revision-provisioning'

export function revisionProvisioningConfig(source: Record<string, string | undefined>): Partial<Env> {
	const {
		FABRIKA_CONTROL_REVISION_BINDINGS: bindings,
		FABRIKA_CONTROL_REVISION_PROVISIONING_KEY: controlKey,
		FABRIKA_IAM_DATA_PROVISIONING_REGISTRATION: registration,
		FABRIKA_IAM_DATA_PROVISIONING_KEY: iamKey,
		FABRIKA_IAM_RPC_URL: origin,
	} = source
	if ([bindings, controlKey, registration, iamKey].every(value => value === undefined)) return {}
	if (bindings === undefined || controlKey === undefined || registration === undefined || iamKey === undefined || origin === undefined) {
		throw new Error('incomplete private revision provisioning configuration')
	}
	parseRevisionProvisioningConfig(bindings)
	if (controlKey.length < 32 || iamKey.length < 32 || controlKey === iamKey || !registration || /\s/.test(controlKey) || /\s/.test(iamKey)) {
		throw new Error('invalid private revision provisioning credentials')
	}
	return {
		FABRIKA_CONTROL_REVISION_BINDINGS: bindings,
		FABRIKA_CONTROL_REVISION_PROVISIONING_KEY: controlKey,
		FABRIKA_IAM_DATA_PROVISIONING_REGISTRATION: registration,
		FABRIKA_IAM_DATA_PROVISIONING_KEY: iamKey,
		IAM_DATA_PROVISIONING: new HttpIamDataAuthorityProvisioningRpc({ origin }),
	}
}
