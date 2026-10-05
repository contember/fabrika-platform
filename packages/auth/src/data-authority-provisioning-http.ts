import {
	type DataAuthorityProvisioningCaller,
	type EnrollDataAuthorityInspectionTargetInput,
	type EnrollDataAuthorityInspectionTargetResult,
	type EnrollDataAuthorityTargetInput,
	type EnrollDataAuthorityTargetResult,
	type IamDataAuthorityProvisioningRpc,
	type InspectDataAuthorityEnrollmentInput,
	type InspectDataAuthorityEnrollmentResult,
	parseEnrollDataAuthorityInspectionTargetInput,
	parseEnrollDataAuthorityInspectionTargetResult,
	parseEnrollDataAuthorityTargetInput,
	parseEnrollDataAuthorityTargetResult,
	parseInspectDataAuthorityEnrollmentInput,
	parseInspectDataAuthorityEnrollmentResult,
} from '@fabrika/auth-core'
import { DataAuthorityPrivateHttpTransport } from './data-authority-private-http'
import type { FetchLike } from './rpc-http'

export interface HttpIamDataAuthorityProvisioningRpcOptions {
	/** Operator-configured HTTP(S) IAM origin. A single trailing slash is accepted. */
	origin: string
	/** Per-call deadline, including the response body. Defaults to 5000 ms. */
	timeoutMs?: number
	/** Optional caller cancellation, including response body reads. */
	signal?: AbortSignal
	fetch?: FetchLike
}

/** A separately registered provisioner enrolls immutable targets without browser credentials. */
export class HttpIamDataAuthorityProvisioningRpc implements IamDataAuthorityProvisioningRpc {
	private readonly transport: DataAuthorityPrivateHttpTransport

	constructor(options: HttpIamDataAuthorityProvisioningRpcOptions) {
		this.transport = new DataAuthorityPrivateHttpTransport(options, 'provisioning')
	}

	enrollTarget(caller: DataAuthorityProvisioningCaller, input: EnrollDataAuthorityTargetInput): Promise<EnrollDataAuthorityTargetResult> {
		return this.transport.call(
			'/data-authority-provisioning/enrollTarget',
			'X-Fabrika-Data-Provisioning-Registration',
			'dataAuthorityProvisioning.enrollTarget',
			caller,
			input,
			parseEnrollDataAuthorityTargetInput,
			parseEnrollDataAuthorityTargetResult,
		)
	}

	inspectEnrollment(
		caller: DataAuthorityProvisioningCaller,
		input: InspectDataAuthorityEnrollmentInput,
	): Promise<InspectDataAuthorityEnrollmentResult> {
		return this.transport.call(
			'/data-authority-provisioning/inspectEnrollment',
			'X-Fabrika-Data-Provisioning-Registration',
			'dataAuthorityProvisioning.inspectEnrollment',
			caller,
			input,
			parseInspectDataAuthorityEnrollmentInput,
			parseInspectDataAuthorityEnrollmentResult,
		)
	}

	enrollInspectionTarget(
		caller: DataAuthorityProvisioningCaller,
		input: EnrollDataAuthorityInspectionTargetInput,
	): Promise<EnrollDataAuthorityInspectionTargetResult> {
		return this.transport.call(
			'/data-authority-provisioning/enrollInspectionTarget',
			'X-Fabrika-Data-Provisioning-Registration',
			'dataAuthorityProvisioning.enrollInspectionTarget',
			caller,
			input,
			parseEnrollDataAuthorityInspectionTargetInput,
			parseEnrollDataAuthorityInspectionTargetResult,
		)
	}
}
