import type { SqlDatabase } from '@fabrika/platform'
import { fail } from '../api/domain'
import {
	assertRevisionEnrollmentIdentity,
	deriveRevisionEnrollmentReceipt,
	revisionEnrollmentIdentitySchema,
	type RevisionEnrollmentReceipt,
	revisionEnrollmentReceiptSchema,
} from '../revision-provisioning'
import type { DeliveryRegistryFence } from './delivery-admission'

export class RevisionEnrollmentRepository {
	constructor(private readonly db: SqlDatabase) {}

	async reserve(receipt: RevisionEnrollmentReceipt, identity: string, fence: DeliveryRegistryFence): Promise<RevisionEnrollmentReceipt> {
		await this.db.prepare(`INSERT INTO delivery_revision_enrollments
			(receipt_id, binding_id, revision_id, dataset_id, identity_json, receipt_json, accepted)
			SELECT ?, ?, ?, ?, ?, ?, 0 WHERE ${fence.predicate} ON CONFLICT DO NOTHING`)
			.bind(receipt.receiptId, receipt.bindingId, receipt.revisionId, receipt.datasetId, identity, JSON.stringify(receipt), ...fence.bindings).run()
		const row = await this.db.prepare(
			`SELECT receipt_id, binding_id, revision_id, dataset_id, identity_json, receipt_json FROM delivery_revision_enrollments
			WHERE binding_id = ? AND revision_id = ? AND dataset_id = ? AND identity_json = ? AND ${fence.predicate}`,
		)
			.bind(receipt.bindingId, receipt.revisionId, receipt.datasetId, identity, ...fence.bindings).first<EnrollmentRow>()
		if (row === null) fail(409, 'revision enrollment identity conflict or registry changed')
		const stored = await verifiedReceipt(row)
		const expected = deriveRevisionEnrollmentReceipt(revisionEnrollmentIdentitySchema.parse(JSON.parse(identity)), row.receipt_id)
		if (JSON.stringify(stored) !== JSON.stringify(expected)) {
			fail(409, 'stored revision enrollment identity changed')
		}
		return stored
	}

	async accept(receipt: RevisionEnrollmentReceipt, identity: string, fence: DeliveryRegistryFence): Promise<void> {
		const parsed = revisionEnrollmentReceiptSchema.parse(receipt)
		await verifiedReceipt({
			receipt_id: parsed.receiptId,
			binding_id: parsed.bindingId,
			revision_id: parsed.revisionId,
			dataset_id: parsed.datasetId,
			identity_json: identity,
			receipt_json: JSON.stringify(parsed),
		})
		const row = await this.db.prepare(`UPDATE delivery_revision_enrollments SET accepted = 1
			WHERE receipt_id = ? AND identity_json = ? AND receipt_json = ? AND ${fence.predicate} RETURNING receipt_id`)
			.bind(parsed.receiptId, identity, JSON.stringify(parsed), ...fence.bindings).first<{ receipt_id: string }>()
		if (row === null) fail(409, 'revision enrollment registry changed before acceptance')
	}

	/** Historical immutable compiler identity, not proof of current IAM authority. */
	async accepted(bindingId: string, revisionId: string): Promise<RevisionEnrollmentReceipt | null> {
		const row = await this.db.prepare(
			`SELECT receipt_id, binding_id, revision_id, dataset_id, identity_json, receipt_json FROM delivery_revision_enrollments
			WHERE binding_id = ? AND revision_id = ? AND accepted = 1`,
		).bind(bindingId, revisionId).first<EnrollmentRow>()
		if (row === null) return null
		const receipt = await verifiedReceipt(row)
		if (receipt.bindingId !== bindingId || receipt.revisionId !== revisionId) fail(409, 'stored revision enrollment identity changed')
		return receipt
	}
}

interface EnrollmentRow {
	receipt_id: string
	binding_id: string
	revision_id: string
	dataset_id: string
	identity_json: string
	receipt_json: string
}

async function verifiedReceipt(row: EnrollmentRow): Promise<RevisionEnrollmentReceipt> {
	try {
		const identity = revisionEnrollmentIdentitySchema.parse(JSON.parse(row.identity_json))
		await assertRevisionEnrollmentIdentity(identity)
		const receipt = revisionEnrollmentReceiptSchema.parse(JSON.parse(row.receipt_json))
		const expected = deriveRevisionEnrollmentReceipt(identity, row.receipt_id)
		if (
			receipt.bindingId !== row.binding_id || receipt.revisionId !== row.revision_id || receipt.datasetId !== row.dataset_id
			|| JSON.stringify(receipt) !== JSON.stringify(expected)
			|| row.receipt_json !== JSON.stringify(receipt)
		) fail(409, 'stored revision enrollment identity changed')
		return receipt
	} catch {
		fail(409, 'stored revision enrollment identity changed')
	}
}
