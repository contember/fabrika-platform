import { uuidv7 } from '@fabrika/auth-core'
import type { SqlDatabase } from '@fabrika/platform'
import { unixNow } from './sql'

export const DATA_AUTHORITY_LIMITS = { deployment: 4096, registration: 256, aliases: 8, dispatches: 32, receipts: 65536, registrationReceipts: 4096 }
export const DATA_AUTHORITY_ENROLLMENT_LIMITS = { deployment: 65536, registration: 4096, receipts: 65536, provisionerReceipts: 4096 }

export interface DataAuthorityRow {
	id: string
	registration_id: string
	kind: 'invocation' | 'dispatch'
	parent_id: string | null
	target_json: string
	source_json: string
	permissions_json: string
	grant_ids_json: string
	witnesses_json: string
	generation: string
	effect_json: string | null
	created_at: number
	expires_at: number
	revoked_at: number | null
}

export interface DataAuthorityOperationRow {
	registration_id: string
	kind: 'invocation' | 'dispatch'
	operation_key: string
	authority_id: string
	input_digest: string
	expires_at: number
}

export interface EnrolledAuthorityTarget {
	provisioning_id: string
	policy_digest: string
	target_json: string
	permissions_json: string
	input_digest: string
	created_at: number
}

export interface DelegationEvidence {
	id: string
	principal_id: string
	source_app: string
	target_app: string
	resource: string
	provenance: string
	permissions: string
	targets: string
	grant_ids: string
	source_permissions: string | null
	source_kind: string | null
	source_id: string | null
	coordinate_digest: string | null
	created_at: number
	expires_at: number
	mint_provenance: string
	mint_grant_ids: string
	mint_created_at: number
	mint_expires_at: number
}

export class DataAuthorityRepository {
	constructor(private readonly db: SqlDatabase) {}

	enrolledTarget(registrationId: string, datasetId: string, revisionId: string, actionId: string): Promise<EnrolledAuthorityTarget | null> {
		return this.db.prepare(`SELECT * FROM iam_data_authority_targets
			WHERE data_registration_id = ? AND dataset_id = ? AND revision_id = ? AND action_id = ?`)
			.bind(registrationId, datasetId, revisionId, actionId).first<EnrolledAuthorityTarget>()
	}

	enrollment(provisioningId: string, requestId: string): Promise<{ input_digest: string } | null> {
		return this.db.prepare('SELECT input_digest FROM iam_data_authority_enrollments WHERE provisioning_id = ? AND request_id = ?')
			.bind(provisioningId, requestId).first<{ input_digest: string }>()
	}

	async enroll(
		input: { registrationId: string; datasetId: string; revisionId: string; actionId: string; requestId: string; row: EnrolledAuthorityTarget },
	): Promise<void> {
		const { row } = input
		await this.db.batch([
			this.db.prepare('UPDATE iam_data_authority_lock SET witness = ? WHERE id = 1').bind(uuidv7()),
			this.db.prepare(`INSERT INTO iam_data_authority_targets
				(data_registration_id, dataset_id, revision_id, action_id, provisioning_id, policy_digest, target_json, permissions_json, input_digest, created_at)
				SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM iam_data_authority_lock WHERE id = 1
				AND (SELECT COUNT(*) FROM iam_data_authority_targets) < ?
				AND (SELECT COUNT(*) FROM iam_data_authority_targets WHERE data_registration_id = ?) < ?
				AND (SELECT COUNT(*) FROM iam_data_authority_enrollments) < ?
				AND (SELECT COUNT(*) FROM iam_data_authority_enrollments WHERE provisioning_id = ?) < ?
				AND NOT EXISTS (SELECT 1 FROM iam_data_authority_enrollments WHERE provisioning_id = ? AND request_id = ? AND input_digest <> ?)
				ON CONFLICT (data_registration_id, dataset_id, revision_id, action_id) DO NOTHING`)
				.bind(
					input.registrationId,
					input.datasetId,
					input.revisionId,
					input.actionId,
					row.provisioning_id,
					row.policy_digest,
					row.target_json,
					row.permissions_json,
					row.input_digest,
					row.created_at,
					DATA_AUTHORITY_ENROLLMENT_LIMITS.deployment,
					input.registrationId,
					DATA_AUTHORITY_ENROLLMENT_LIMITS.registration,
					DATA_AUTHORITY_ENROLLMENT_LIMITS.receipts,
					row.provisioning_id,
					DATA_AUTHORITY_ENROLLMENT_LIMITS.provisionerReceipts,
					row.provisioning_id,
					input.requestId,
					row.input_digest,
				),
			this.db.prepare(`INSERT INTO iam_data_authority_enrollments (provisioning_id, request_id, input_digest, created_at)
				SELECT ?, ?, ?, ? FROM iam_data_authority_targets WHERE data_registration_id = ? AND dataset_id = ? AND revision_id = ? AND action_id = ?
				AND input_digest = ? AND (SELECT COUNT(*) FROM iam_data_authority_enrollments) < ?
				AND (SELECT COUNT(*) FROM iam_data_authority_enrollments WHERE provisioning_id = ?) < ?
				ON CONFLICT (provisioning_id, request_id) DO NOTHING`)
				.bind(
					row.provisioning_id,
					input.requestId,
					row.input_digest,
					row.created_at,
					input.registrationId,
					input.datasetId,
					input.revisionId,
					input.actionId,
					row.input_digest,
					DATA_AUTHORITY_ENROLLMENT_LIMITS.receipts,
					row.provisioning_id,
					DATA_AUTHORITY_ENROLLMENT_LIMITS.provisionerReceipts,
				),
		])
	}

	operation(registrationId: string, kind: DataAuthorityRow['kind'], key: string): Promise<DataAuthorityOperationRow | null> {
		return this.db.prepare('SELECT * FROM iam_data_authority_operations WHERE registration_id = ? AND kind = ? AND operation_key = ?')
			.bind(registrationId, kind, key).first<DataAuthorityOperationRow>()
	}

	row(id: string): Promise<DataAuthorityRow | null> {
		return this.db.prepare('SELECT * FROM iam_data_authorities WHERE id = ?').bind(id).first<DataAuthorityRow>()
	}

	byRef(registrationId: string, hash: string): Promise<DataAuthorityRow | null> {
		return this.db.prepare(`SELECT a.* FROM iam_data_authority_refs r JOIN iam_data_authorities a ON a.id = r.authority_id
			WHERE r.ref_hash = ? AND a.registration_id = ? AND r.expires_at > ?`).bind(hash, registrationId, unixNow()).first<DataAuthorityRow>()
	}

	async reserve(
		row: DataAuthorityRow,
		operationKey: string,
		inputDigest: string,
		parentGeneration: string | null = null,
		requestKey: string | null = null,
	): Promise<void> {
		const now = unixNow()
		const receiptCount = requestKey === null ? 1 : 2
		// The lock is a separate statement so Postgres refreshes its snapshot after a competing writer commits.
		await this.db.batch([
			this.db.prepare('UPDATE iam_data_authority_lock SET witness = ? WHERE id = 1').bind(uuidv7()),
			this.db.prepare('DELETE FROM iam_data_authority_refs WHERE expires_at <= ?').bind(now),
			this.db.prepare(`DELETE FROM iam_data_authorities WHERE expires_at <= ?
				AND NOT EXISTS (SELECT 1 FROM iam_data_authorities child WHERE child.parent_id = iam_data_authorities.id AND child.expires_at > ?)`)
				.bind(now, now),
			this.db.prepare(`INSERT INTO iam_data_authority_operations (registration_id, kind, operation_key, authority_id, input_digest, expires_at)
				SELECT ?, ?, ?, ?, ?, ? FROM iam_data_authority_lock WHERE id = 1
				AND (SELECT COUNT(*) FROM iam_data_authorities WHERE expires_at > ? AND revoked_at IS NULL) < ?
				AND (SELECT COUNT(*) FROM iam_data_authorities WHERE registration_id = ? AND expires_at > ? AND revoked_at IS NULL) < ?
				AND (SELECT COUNT(*) FROM iam_data_authority_operations) + ? <= ?
				AND (SELECT COUNT(*) FROM iam_data_authority_operations WHERE registration_id = ?) + ? <= ?
				AND NOT EXISTS (SELECT 1 FROM iam_data_authority_operations WHERE registration_id = ? AND kind = ?
					AND operation_key = ? AND input_digest <> ?)
				AND (? = 1 OR (SELECT COUNT(*) FROM iam_data_authorities WHERE parent_id = ?) < ?)
				AND (? = 1 OR EXISTS (SELECT 1 FROM iam_data_authorities WHERE id = ? AND registration_id = ? AND kind = 'invocation'
					AND revoked_at IS NULL AND expires_at > ? AND generation = ?))
				ON CONFLICT (registration_id, kind, operation_key) DO NOTHING`).bind(
				row.registration_id,
				row.kind,
				operationKey,
				row.id,
				inputDigest,
				row.expires_at,
				now,
				DATA_AUTHORITY_LIMITS.deployment,
				row.registration_id,
				now,
				DATA_AUTHORITY_LIMITS.registration,
				receiptCount,
				DATA_AUTHORITY_LIMITS.receipts,
				row.registration_id,
				receiptCount,
				DATA_AUTHORITY_LIMITS.registrationReceipts,
				row.registration_id,
				row.kind,
				requestKey,
				inputDigest,
				row.parent_id === null ? 1 : 0,
				row.parent_id,
				DATA_AUTHORITY_LIMITS.dispatches,
				row.parent_id === null ? 1 : 0,
				row.parent_id,
				row.registration_id,
				now,
				parentGeneration,
			),
			this.db.prepare(`INSERT INTO iam_data_authorities
				(id, registration_id, kind, parent_id, target_json, source_json, permissions_json, grant_ids_json, witnesses_json,
				 generation, effect_json, created_at, expires_at)
				SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM iam_data_authority_operations
				WHERE registration_id = ? AND kind = ? AND operation_key = ? AND authority_id = ? AND input_digest = ? ON CONFLICT (id) DO NOTHING`).bind(
				row.id,
				row.registration_id,
				row.kind,
				row.parent_id,
				row.target_json,
				row.source_json,
				row.permissions_json,
				row.grant_ids_json,
				row.witnesses_json,
				row.generation,
				row.effect_json,
				row.created_at,
				row.expires_at,
				row.registration_id,
				row.kind,
				operationKey,
				row.id,
				inputDigest,
			),
			this.db.prepare(`INSERT INTO iam_data_authority_operations (registration_id, kind, operation_key, authority_id, input_digest, expires_at)
				SELECT registration_id, kind, ?, authority_id, input_digest, expires_at FROM iam_data_authority_operations
				WHERE registration_id = ? AND kind = ? AND operation_key = ? AND input_digest = ? AND ? = 1
				AND (SELECT COUNT(*) FROM iam_data_authority_operations) < ?
				AND (SELECT COUNT(*) FROM iam_data_authority_operations WHERE registration_id = ?) < ?
				ON CONFLICT (registration_id, kind, operation_key) DO NOTHING`).bind(
				requestKey,
				row.registration_id,
				row.kind,
				operationKey,
				inputDigest,
				requestKey === null ? 0 : 1,
				DATA_AUTHORITY_LIMITS.receipts,
				row.registration_id,
				DATA_AUTHORITY_LIMITS.registrationReceipts,
			),
		])
	}

	async alias(row: DataAuthorityRow, refHash: string): Promise<boolean> {
		const now = unixNow()
		const results = await this.db.batch<{ ref_hash: string }>([
			this.db.prepare('UPDATE iam_data_authority_lock SET witness = ? WHERE id = 1').bind(uuidv7()),
			this.db.prepare(`INSERT INTO iam_data_authority_refs (ref_hash, authority_id, created_at, expires_at)
				SELECT ?, id, ?, expires_at FROM iam_data_authorities WHERE id = ? AND revoked_at IS NULL AND expires_at > ? AND generation = ?
				AND (SELECT COUNT(*) FROM iam_data_authority_refs WHERE authority_id = ?) < ?
				AND (? = 1 OR EXISTS (SELECT 1 FROM iam_data_authorities parent WHERE parent.id = ? AND parent.kind = 'invocation'
					AND parent.registration_id = ? AND parent.revoked_at IS NULL AND parent.expires_at > ?)) RETURNING ref_hash`)
				.bind(
					refHash,
					now,
					row.id,
					now,
					row.generation,
					row.id,
					DATA_AUTHORITY_LIMITS.aliases,
					row.kind === 'invocation' ? 1 : 0,
					row.parent_id,
					row.registration_id,
					now,
				),
		])
		return results.at(-1)?.results.length === 1
	}

	async revoke(id: string): Promise<void> {
		await this.db.batch([
			this.db.prepare('UPDATE iam_data_authority_lock SET witness = ? WHERE id = 1').bind(uuidv7()),
			this.db.prepare('UPDATE iam_data_authorities SET revoked_at = ? WHERE (id = ? OR parent_id = ?) AND revoked_at IS NULL')
				.bind(unixNow(), id, id),
		])
	}

	delegation(delegationId: string, jti: string): Promise<DelegationEvidence | null> {
		return this.db.prepare(`SELECT d.*, m.provenance AS mint_provenance, m.grant_ids AS mint_grant_ids,
			m.created_at AS mint_created_at, m.expires_at AS mint_expires_at
			FROM iam_delegations d JOIN iam_delegation_mints m ON m.delegation_id = d.id WHERE d.id = ? AND m.jti = ?`)
			.bind(delegationId, jti).first<DelegationEvidence>()
	}
}
