import { deliveryModelRevisionSha256, deliveryTrustedSourceBundleSha256 } from '@fabrika/control-contract'
import { canonicalJson } from '@fabrika/data-core'
import type { SqlDatabase } from '@fabrika/platform'
import { parseSourceRevisionEnrollmentReceipt, sourceRevisionCompilerArtifacts } from '@fabrika/source-zerops/revision-binding'
import { z } from 'zod'
import { fail } from '../api/domain'
import { assertDeliveryRevisionReference, deliveryEvidenceSha256 } from '../delivery-revision-evidence'
import { revisionEnrollmentReceiptSchema } from '../revision-provisioning'
import { type RevisionSourceCompilation, revisionSourceCompilationSchema } from '../revision-source-compilation'
import { captureRevisionSourceRegistryFence, type DeliveryRegistryFence } from './delivery-admission'

export const connectedRevisionReceiptSchema = z.object({
	compilation: revisionSourceCompilationSchema,
	iam: revisionEnrollmentReceiptSchema,
	source: z.unknown().transform(parseSourceRevisionEnrollmentReceipt),
}).strict().superRefine((receipt, context) => {
	const { input, bundle, sourceBindingId } = receipt.compilation
	if (
		receipt.iam.bindingId !== input.bindingId || receipt.iam.revisionId !== input.revisionId || receipt.iam.revisionDigest !== input.revisionDigest
		|| receipt.iam.datasetId !== input.datasetId || receipt.iam.modelDigest !== input.modelDigest || receipt.iam.sourceBindingId !== sourceBindingId
		|| receipt.iam.configurationSha256 !== receipt.compilation.configurationSha256
		|| JSON.stringify(receipt.iam.registration) !== JSON.stringify(bundle.registration)
		|| JSON.stringify({ ...receipt.iam.source, ref: bundle.source.ref }) !== JSON.stringify(bundle.source)
		|| receipt.source.sourceBindingId !== sourceBindingId || receipt.source.revisionId !== input.revisionId
		|| receipt.source.revisionDigest !== input.revisionDigest || receipt.source.modelDigest !== receipt.compilation.modelFilesSha256
		|| JSON.stringify(receipt.source.source) !== JSON.stringify(bundle.source)
		|| JSON.stringify(receipt.source.registration) !== JSON.stringify(bundle.registration)
		|| JSON.stringify(receipt.source.modelPaths) !== JSON.stringify(bundle.modelPaths) || receipt.source.trustedSourceBundleSha256 !== bundle.sha256
	) context.addIssue({ code: 'custom', message: 'connected revision receipt identity changed' })
})
export type ConnectedRevisionReceipt = z.infer<typeof connectedRevisionReceiptSchema>

export class RevisionSourceEnrollmentRepository {
	constructor(private readonly db: SqlDatabase) {}

	captureRegistryFence(appId: string, env: string): Promise<DeliveryRegistryFence> {
		return captureRevisionSourceRegistryFence(this.db, appId, env)
	}

	async reserve(compilation: RevisionSourceCompilation, fence: DeliveryRegistryFence): Promise<RevisionSourceCompilation> {
		const identity = compilationIdentity(compilation)
		await this.db.prepare(`INSERT INTO delivery_revision_source_enrollments
			(binding_id, revision_id, identity_json, compilation_json, conflicted)
			SELECT ?, ?, ?, ?, 0 WHERE ${fence.predicate} ON CONFLICT DO NOTHING`)
			.bind(compilation.input.bindingId, compilation.input.revisionId, identity, JSON.stringify(compilation), ...fence.bindings).run()
		const row = await this.db.prepare(`SELECT compilation_json FROM delivery_revision_source_enrollments
			WHERE binding_id = ? AND revision_id = ? AND identity_json = ? AND conflicted = 0 AND ${fence.predicate}`)
			.bind(compilation.input.bindingId, compilation.input.revisionId, identity, ...fence.bindings).first<{ compilation_json: string }>()
		if (row === null) fail(409, 'revision source reservation conflicted or registry changed')
		const stored = revisionSourceCompilationSchema.parse(JSON.parse(row.compilation_json))
		if (compilationIdentity(stored) !== identity) fail(409, 'stored revision source identity changed')
		if (stored.bundle.sha256 !== await deliveryTrustedSourceBundleSha256(stored.bundle)) fail(409, 'stored revision source bundle changed')
		if (stored.modelFilesSha256 !== await deliveryModelRevisionSha256(stored.input.revision.files)) {
			fail(409, 'stored revision model file identity changed')
		}
		if (stored.bundle.sha256 !== compilation.bundle.sha256 || stored.modelFilesSha256 !== compilation.modelFilesSha256) {
			await this.db.prepare(`UPDATE delivery_revision_source_enrollments SET conflicted = 1
				WHERE binding_id = ? AND revision_id = ? AND identity_json = ? AND compilation_json = ? AND conflicted = 0`)
				.bind(compilation.input.bindingId, compilation.input.revisionId, identity, row.compilation_json).run()
			fail(409, 'revision source compiler output conflicted')
		}
		return stored
	}

	async accept(receipt: ConnectedRevisionReceipt, fence: DeliveryRegistryFence): Promise<ConnectedRevisionReceipt> {
		receipt = connectedRevisionReceiptSchema.parse(receipt)
		assertCompilerArtifacts(receipt)
		if (receipt.compilation.modelFilesSha256 !== await deliveryModelRevisionSha256(receipt.compilation.input.revision.files)) {
			fail(409, 'stored revision model file identity changed')
		}
		const { input } = receipt.compilation
		const json = JSON.stringify(receipt)
		const row = await this.db.prepare(`SELECT compilation_json, receipt_json FROM delivery_revision_source_enrollments
			WHERE binding_id = ? AND revision_id = ? AND identity_json = ? AND conflicted = 0`)
			.bind(input.bindingId, input.revisionId, compilationIdentity(receipt.compilation))
			.first<{ compilation_json: string; receipt_json: string | null }>()
		if (
			row === null || JSON.stringify(revisionSourceCompilationSchema.parse(JSON.parse(row.compilation_json))) !== JSON.stringify(receipt.compilation)
			|| (row.receipt_json !== null && JSON.stringify(connectedRevisionReceiptSchema.parse(JSON.parse(row.receipt_json))) !== json)
		) fail(409, 'connected revision stored identity changed before acceptance')
		const accepted = await this.db.prepare(`UPDATE delivery_revision_source_enrollments SET receipt_json = COALESCE(receipt_json, ?)
			WHERE binding_id = ? AND revision_id = ? AND identity_json = ? AND compilation_json = ? AND conflicted = 0
			AND (receipt_json IS NULL OR receipt_json = ?) AND ${fence.predicate} RETURNING receipt_json`)
			.bind(
				json,
				input.bindingId,
				input.revisionId,
				compilationIdentity(receipt.compilation),
				row.compilation_json,
				row.receipt_json ?? json,
				...fence.bindings,
			).first<{ receipt_json: string }>()
		if (accepted === null) fail(409, 'connected revision receipt or registry changed before acceptance')
		return connectedRevisionReceiptSchema.parse(JSON.parse(accepted.receipt_json))
	}

	async accepted(bindingId: string, revisionId: string): Promise<ConnectedRevisionReceipt | null> {
		const row = await this.db.prepare(`SELECT identity_json, compilation_json, receipt_json FROM delivery_revision_source_enrollments
			WHERE binding_id = ? AND revision_id = ? AND conflicted = 0 AND receipt_json IS NOT NULL`)
			.bind(bindingId, revisionId).first<{ identity_json: string; compilation_json: string; receipt_json: string }>()
		if (row === null) return null
		try {
			const receipt = connectedRevisionReceiptSchema.parse(JSON.parse(row.receipt_json))
			if (
				receipt.compilation.input.bindingId !== bindingId || receipt.compilation.input.revisionId !== revisionId
				|| JSON.stringify(receipt.compilation) !== JSON.stringify(revisionSourceCompilationSchema.parse(JSON.parse(row.compilation_json)))
				|| compilationIdentity(receipt.compilation) !== row.identity_json
			) fail(409, 'connected revision identity changed')
			assertCompilerArtifacts(receipt)
			const { input, modelFilesSha256 } = receipt.compilation
			await assertDeliveryRevisionReference(input.revision, input)
			if (
				input.revision.definition === undefined || modelFilesSha256 !== await deliveryModelRevisionSha256(input.revision.files)
				|| input.modelDigest !== await deliveryEvidenceSha256(canonicalJson(input.revision.definition))
			) fail(409, 'connected revision model identity changed')
			return receipt
		} catch {
			fail(409, 'stored connected revision identity changed')
		}
	}
}

function compilationIdentity(compilation: RevisionSourceCompilation): string {
	return canonicalJson({
		input: { ...compilation.input, revision: { ...compilation.input.revision, definition: compilation.input.revision.definition ?? null } },
		configurationSha256: compilation.configurationSha256,
		sourceBindingId: compilation.sourceBindingId,
		source: { ...compilation.bundle.source },
		registration: { ...compilation.bundle.registration },
	})
}

function assertCompilerArtifacts(receipt: ConnectedRevisionReceipt): void {
	const artifacts = sourceRevisionCompilerArtifacts(receipt.compilation.bundle)
	if (artifacts.compiledFilesSha256 !== receipt.source.compiledFilesSha256) fail(409, 'connected revision compiler artifacts changed')
}
