import {
	type DataAuthorityProvisioningCaller,
	type IamDataAuthorityInspectionRpc,
	type InspectDataAuthorityEnrollmentInput,
	type InspectDataAuthorityEnrollmentResult,
	parseInspectDataAuthorityEnrollmentInput,
	parseInspectDataAuthorityEnrollmentResult,
} from '@fabrika/auth-core'
import { DataAuthorityPrivateHttpTransport, type HttpIamDataAuthorityPrivateOptions } from './data-authority-private-http'

export type HttpIamDataAuthorityInspectionRpcOptions = HttpIamDataAuthorityPrivateOptions

export class HttpIamDataAuthorityInspectionRpc implements IamDataAuthorityInspectionRpc {
	private readonly transport: DataAuthorityPrivateHttpTransport
	constructor(options: HttpIamDataAuthorityInspectionRpcOptions) {
		this.transport = new DataAuthorityPrivateHttpTransport(options, 'inspection')
	}
	inspectEnrollment(
		caller: DataAuthorityProvisioningCaller,
		input: InspectDataAuthorityEnrollmentInput,
	): Promise<InspectDataAuthorityEnrollmentResult> {
		return this.transport.call(
			'/data-authority-inspection/inspectEnrollment',
			'X-Fabrika-Data-Inspection-Registration',
			'dataAuthorityInspection.inspectEnrollment',
			caller,
			input,
			parseInspectDataAuthorityEnrollmentInput,
			parseInspectDataAuthorityEnrollmentResult,
		)
	}
}
