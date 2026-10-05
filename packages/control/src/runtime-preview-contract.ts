import { z } from 'zod'

export const RUNTIME_PREVIEW_PATH = '/private/runtime-preview/'
export const RUNTIME_PROXY_ARTIFACT_BINDING_PATH = `${RUNTIME_PREVIEW_PATH}proxy-artifact-binding`

const id = z.string().uuid()
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const revision = {
	bindingId: id,
	projectId: id,
	revisionId: id,
	revisionDigest: digest,
}

export const runtimeAllocationLookupSchema = z.union([
	z.object(revision).strict(),
	z.object({ bindingId: id, operationId: id, revisionId: id, revisionDigest: digest }).strict(),
])
export type RuntimeAllocationLookup = z.infer<typeof runtimeAllocationLookupSchema>

export const runtimeVersionAssignmentLookupSchema = z.object({
	bindingId: id,
	operationId: id,
	revisionId: id,
	revisionDigest: digest,
	placementAttemptId: id,
}).strict()
export type RuntimeVersionAssignmentLookup = z.infer<typeof runtimeVersionAssignmentLookupSchema>

export const runtimeAllocationRequestSchema = z.object({ ...revision, operationId: id }).strict()
export type RuntimeAllocationRequest = z.infer<typeof runtimeAllocationRequestSchema>

export const runtimeProxyArtifactBindingSchema = z.object({
	namespaceId: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
	projectId: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
	proxyServiceId: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
	proxyHostname: z.string().regex(/^[a-z0-9]{1,25}$/),
}).strict()
export type RuntimeProxyArtifactBinding = z.infer<typeof runtimeProxyArtifactBindingSchema>

export const runtimeProxyArtifactBindingLookupSchema = z.object({
	bindingId: id,
	operationId: id,
	revisionId: id,
	revisionDigest: digest,
	appId: z.string().min(1).max(200),
	env: z.string().min(1).max(200),
	allocationSha256: digest,
	proxyArtifactBinding: runtimeProxyArtifactBindingSchema,
}).strict()
export type RuntimeProxyArtifactBindingLookup = z.infer<typeof runtimeProxyArtifactBindingLookupSchema>

export const runtimePreviewRequestSchema = z.object({
	...revision,
	operationId: id,
	datasetId: id,
	compilationDigest: digest,
}).strict()
export type RuntimePreviewRequest = z.infer<typeof runtimePreviewRequestSchema>

export const runtimePreviewCandidateSchema = z.object({
	operationId: id,
	projectId: id,
	revisionId: id,
	revisionDigest: digest,
	datasetId: id,
	compilationDigest: digest,
	reference: id,
	url: z.string().url().refine(value => {
		const url = new URL(value)
		return url.protocol === 'https:' && value === `${url.origin}/`
	}, 'canonical HTTPS application origin required'),
	runtime: z.literal('trusted-generated-data-v1'),
}).strict()
export type RuntimePreviewCandidate = z.infer<typeof runtimePreviewCandidateSchema>

export const runtimePreviewInspectionSchema = z.object({
	state: z.enum(['not-found', 'pending', 'healthy', 'unhealthy', 'unknown']),
	candidate: runtimePreviewCandidateSchema.nullable(),
}).strict()
export type RuntimePreviewInspection = z.infer<typeof runtimePreviewInspectionSchema>

export interface RuntimePreviewPort {
	prepare(input: RuntimePreviewRequest, signal: AbortSignal): Promise<RuntimePreviewCandidate>
	inspect(input: RuntimePreviewRequest, signal: AbortSignal): Promise<RuntimePreviewInspection>
}
