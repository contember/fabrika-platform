import { type InspectDataAuthorityEnrollmentInput, uuidv7 } from '@fabrika/auth-core'
import type { SqlDatabase } from '@fabrika/platform'

export const DATA_AUTHORITY_INSPECTION_LIMITS = { deployment: 65536, reader: 4096, receipts: 65536, provisionerReceipts: 4096 }

export interface DataAuthorityInspectionTargetRow {
	inspection_registration_id: string
	data_registration_id: string
	dataset_id: string
	revision_id: string
	action_id: string
	source_app: string
	source_audience: string
	provisioning_id: string
	policy_digest: string
	reader_digest: string
	exact_input_json: string
	enrollment_input_digest: string
	input_digest: string
	created_at: number
}

export class DataAuthorityInspectionRepository {
	constructor(private readonly db: SqlDatabase) {}

	target(inspectionRegistrationId: string, input: InspectDataAuthorityEnrollmentInput): Promise<DataAuthorityInspectionTargetRow | null> {
		return this.db.prepare(`SELECT * FROM iam_data_authority_inspection_targets
			WHERE inspection_registration_id = ? AND data_registration_id = ? AND dataset_id = ? AND revision_id = ? AND action_id = ?
			AND source_app = ? AND source_audience = ?`)
			.bind(
				inspectionRegistrationId,
				input.dataRegistrationId,
				input.target.datasetId,
				input.target.revisionId,
				input.target.actionId,
				input.source.app,
				input.source.audience,
			)
			.first<DataAuthorityInspectionTargetRow>()
	}

	enrollment(provisioningId: string, requestId: string): Promise<{ input_digest: string } | null> {
		return this.db.prepare('SELECT input_digest FROM iam_data_authority_inspection_enrollments WHERE provisioning_id = ? AND request_id = ?')
			.bind(provisioningId, requestId).first<{ input_digest: string }>()
	}

	async enroll(requestId: string, row: DataAuthorityInspectionTargetRow): Promise<void> {
		await this.db.batch([
			this.db.prepare('UPDATE iam_data_authority_lock SET witness = ? WHERE id = 1').bind(uuidv7()),
			this.db.prepare(`INSERT INTO iam_data_authority_inspection_targets
				(inspection_registration_id, data_registration_id, dataset_id, revision_id, action_id, source_app, source_audience,
				 provisioning_id, policy_digest, reader_digest, exact_input_json, enrollment_input_digest, input_digest, created_at)
				SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM iam_data_authority_lock WHERE id = 1
				AND EXISTS (SELECT 1 FROM iam_data_authority_targets WHERE data_registration_id = ? AND dataset_id = ? AND revision_id = ?
					AND action_id = ? AND provisioning_id = ? AND policy_digest = ? AND input_digest = ?)
				AND (SELECT COUNT(*) FROM iam_data_authority_inspection_targets) < ?
				AND (SELECT COUNT(*) FROM iam_data_authority_inspection_targets WHERE inspection_registration_id = ?) < ?
				AND (SELECT COUNT(*) FROM iam_data_authority_inspection_enrollments) < ?
				AND (SELECT COUNT(*) FROM iam_data_authority_inspection_enrollments WHERE provisioning_id = ?) < ?
				AND NOT EXISTS (SELECT 1 FROM iam_data_authority_inspection_enrollments WHERE provisioning_id = ? AND request_id = ? AND input_digest <> ?)
				ON CONFLICT (inspection_registration_id, data_registration_id, dataset_id, revision_id, action_id, source_app, source_audience) DO NOTHING`)
				.bind(
					row.inspection_registration_id,
					row.data_registration_id,
					row.dataset_id,
					row.revision_id,
					row.action_id,
					row.source_app,
					row.source_audience,
					row.provisioning_id,
					row.policy_digest,
					row.reader_digest,
					row.exact_input_json,
					row.enrollment_input_digest,
					row.input_digest,
					row.created_at,
					row.data_registration_id,
					row.dataset_id,
					row.revision_id,
					row.action_id,
					row.provisioning_id,
					row.policy_digest,
					row.enrollment_input_digest,
					DATA_AUTHORITY_INSPECTION_LIMITS.deployment,
					row.inspection_registration_id,
					DATA_AUTHORITY_INSPECTION_LIMITS.reader,
					DATA_AUTHORITY_INSPECTION_LIMITS.receipts,
					row.provisioning_id,
					DATA_AUTHORITY_INSPECTION_LIMITS.provisionerReceipts,
					row.provisioning_id,
					requestId,
					row.input_digest,
				),
			this.db.prepare(`INSERT INTO iam_data_authority_inspection_enrollments (provisioning_id, request_id, input_digest, created_at)
				SELECT ?, ?, ?, ? FROM iam_data_authority_inspection_targets WHERE inspection_registration_id = ? AND data_registration_id = ?
				AND dataset_id = ? AND revision_id = ? AND action_id = ? AND source_app = ? AND source_audience = ? AND input_digest = ?
				AND (SELECT COUNT(*) FROM iam_data_authority_inspection_enrollments) < ?
				AND (SELECT COUNT(*) FROM iam_data_authority_inspection_enrollments WHERE provisioning_id = ?) < ?
				ON CONFLICT (provisioning_id, request_id) DO NOTHING`)
				.bind(
					row.provisioning_id,
					requestId,
					row.input_digest,
					row.created_at,
					row.inspection_registration_id,
					row.data_registration_id,
					row.dataset_id,
					row.revision_id,
					row.action_id,
					row.source_app,
					row.source_audience,
					row.input_digest,
					DATA_AUTHORITY_INSPECTION_LIMITS.receipts,
					row.provisioning_id,
					DATA_AUTHORITY_INSPECTION_LIMITS.provisionerReceipts,
				),
		])
	}
}
