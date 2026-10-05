import { type DataDefinition, dataDefinitionSchema } from '@fabrika/data-contract'
import { canonicalJson, validateDataDefinition } from '@fabrika/data-core'
import { z } from 'zod'
import { fail } from './api/domain'

export const deliveryRevisionEvidenceSchema = z.object({
	id: z.string(),
	digest: z.string().regex(/^[a-f0-9]{64}$/),
	files: z.array(z.object({ path: z.string(), content: z.string() }).strict()),
	plan: z.object({
		summary: z.string().trim().min(1).max(2000),
		decisions: z.array(z.string().trim().min(1).max(500)).max(10),
		acceptance: z.array(z.string().trim().min(1).max(500)).min(1).max(10),
	}).strict(),
	definition: z.unknown().optional(),
}).strict().transform(evidence => ({
	...evidence,
	definition: evidence.definition === undefined ? undefined : parseRevisionDefinition(evidence.definition),
}))

export type DeliveryRevisionEvidence = z.infer<typeof deliveryRevisionEvidenceSchema>

function parseRevisionDefinition(value: unknown): DataDefinition {
	const definition = dataDefinitionSchema.parse(value)
	validateDataDefinition(definition)
	if (new TextEncoder().encode(JSON.stringify(definition)).byteLength > 64000) fail(409, 'data definition exceeds revision budget')
	return definition
}

export async function assertDeliveryRevisionReference(
	revision: DeliveryRevisionEvidence,
	reference: { revisionId: string; revisionDigest: string },
): Promise<void> {
	const files = [...revision.files].sort((left, right) => left.path.localeCompare(right.path))
	const input = revision.definition === undefined
		? JSON.stringify({ files, plan: revision.plan })
		: JSON.stringify({ files, plan: revision.plan, definition: canonicalJson(revision.definition) })
	const digest = await deliveryEvidenceSha256(input)
	if (
		revision.id !== reference.revisionId || revision.digest !== reference.revisionDigest || digest !== reference.revisionDigest
		|| new Set(files.map(file => file.path)).size !== files.length
	) fail(409, 'authoritative builder revision identity changed')
}

export async function deliveryEvidenceSha256(value: string): Promise<string> {
	const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
	return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}
