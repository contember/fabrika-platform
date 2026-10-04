import { z } from 'zod'

const id = z.string().min(1).max(512)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const integer = z.number().int().safe()

export const attemptSchema = z.strictObject({
	installationId: id,
	operationId: id,
	attemptId: id,
	projectId: id,
	revisionId: id,
	revisionDigest: id,
	holder: id,
	fence: integer.min(0),
})
export const targetSchema = z.strictObject({ poolBindingId: id })
export const handleSchema = z.strictObject({ reference: z.uuid() })
const envelopeSchema = z.strictObject({ provider: id, version: integer.min(1), payload: z.json() })
const artifactSchema = z.strictObject({
	digest: id,
	revisionDigest: id,
	recipeDigest: id,
	executionProvider: id,
	format: id,
	bytes: integer.min(0),
})
const checkSchema = z.strictObject({
	kind: z.literal('check'),
	recipe: z.strictObject({
		format: integer.min(1),
		image: id,
		command: z.string().min(1),
		network: z.literal('none'),
		uidContract: z.literal('non-root'),
		memory: id,
		cpus: id,
		pids: integer.min(1),
	}),
	recipeDigest: id,
	files: z.array(z.strictObject({ path: z.string().min(1), content: z.string() })),
	timeoutMs: integer.min(1).max(600000),
})
const previewFields = {
	kind: z.literal('preview'),
	artifact: artifactSchema,
	placement: envelopeSchema,
	dataAllocationId: id,
}
export const executionInputSchema = z.discriminatedUnion('kind', [
	checkSchema,
	z.strictObject({ ...previewFields, content: z.instanceof(Uint8Array).transform((bytes) => new Uint8Array(bytes)) }),
])
export const storedInputSchema = z.discriminatedUnion('kind', [
	checkSchema,
	z.strictObject({ ...previewFields, contentBase64: z.string() }),
])
export const admissionSchema = z.strictObject({
	id: z.uuid(),
	custodyReference: z.uuid(),
	installationId: id,
	ownerToken: z.uuid(),
	projectId: id,
	kind: z.enum(['allocate', 'execute', 'renew', 'cleanup']),
	requestDigest: digest,
	state: z.enum(['active', 'closed']),
	outcome: z.enum(['completed', 'not-sent']).nullable(),
	createdAt: integer,
	closedAt: integer.nullable(),
})
export const admissionRowSchema = z.strictObject({
	id: z.uuid(),
	custody_reference: z.uuid(),
	installation_id: id,
	owner_token: z.uuid(),
	project_id: id,
	kind: admissionSchema.shape.kind,
	request_digest: digest,
	state: admissionSchema.shape.state,
	outcome: admissionSchema.shape.outcome,
	created_at: integer,
	closed_at: integer.nullable(),
})
export const custodyRowSchema = z.strictObject({
	reference: z.uuid(),
	installation_id: id,
	project_id: id,
	attempt_id: id,
	pool_binding_id: id,
	attempt_json: z.string(),
	target_json: z.string(),
	input_json: z.string().nullable(),
	input_hash: digest.nullable(),
	preparation_hash: digest,
	tombstoned: z.union([z.literal(0), z.literal(1)]),
	active_admission_id: z.uuid().nullable(),
	closed_admission_id: z.uuid().nullable(),
	container_id: id.nullable(),
	encrypted_lease: z.string().nullable(),
	owned: z.union([z.literal(0), z.literal(1)]),
	termination_record: z.enum(['never-allocated', 'deleted', 'released-reset', 'stopped']).nullable(),
	created_at: integer,
})
export const laneRowSchema = z.strictObject({
	installation_id: id,
	project_id: id,
	active_admission_id: z.uuid().nullable(),
	closed_admission_id: z.uuid().nullable(),
})
export type SwarmTarget = z.infer<typeof targetSchema>
export type CustodyHandle = z.infer<typeof handleSchema>
export type Admission = z.infer<typeof admissionSchema>
export type AdmissionKind = Admission['kind']
export type CustodyRow = z.infer<typeof custodyRowSchema>
export type StoredInput = z.infer<typeof storedInputSchema>
