import type { AuthContext } from '@fabrika/auth'
import { z } from 'zod'
import type {
	CreateDeliveryPublicationRequest,
	CreateDeliveryPullRequestRequest,
	DecideDeliveryAutomationRequest,
	DeliveryDecisionDto,
	DeliveryDelegatedActorDto,
	DeliveryPublicationDto,
	DeliveryPublishedRevisionDto,
	DeliverySourceMutationResultDto,
	DeliverySourceOperationStatusDto,
	GetDeliveryDecisionRequest,
	GetDeliverySourceOperationRequest,
	MergeDeliveryPullRequestRequest,
	PublishDeliveryRevisionRequest,
	RunDto,
	TriggerDeployRequest,
} from '../../control-contract/src/index'
import type { ZeropsRuntimeAllocationReceipt } from '../../provider-zerops/src/runtime-placement'
import type { BuilderBinding } from './bindings'
import { idempotencyKeySchema } from './consumer/inputs'
import { idSchema } from './model'
import { digestSchema } from './persistence/contracts'
import type { TrustedCompilationEvidence } from './trusted-compiler'

export const hostedCandidateSchema = z.object({
	operationId: idSchema,
	projectId: idSchema,
	revisionId: idSchema,
	revisionDigest: digestSchema,
	datasetId: idSchema,
	compilationDigest: digestSchema,
	reference: idSchema,
	url: z.url().refine(value => {
		const url = new URL(value)
		return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash
	}),
	runtime: z.literal('trusted-generated-data-v1'),
}).strict()
export type HostedCandidate = z.infer<typeof hostedCandidateSchema>
export interface HostedPreviewInput {
	identity: Omit<HostedCandidate, 'reference' | 'url' | 'runtime'>
	binding: BuilderBinding
	compilation: TrustedCompilationEvidence
	signal: AbortSignal
}
export interface HostedPreviewPort {
	prepare(input: HostedPreviewInput): Promise<HostedCandidate>
	inspect(identity: HostedPreviewInput['identity'], signal: AbortSignal): Promise<{
		state: 'not-found' | 'pending' | 'healthy' | 'unhealthy' | 'unknown'
		candidate: HostedCandidate | null
	}>
	stop(candidate: HostedCandidate, signal: AbortSignal): Promise<void>
	forward(candidate: HostedCandidate, request: Request): Promise<Response>
}

export interface HostedZeropsAllocationInput {
	identity: Pick<HostedCandidate, 'operationId' | 'projectId' | 'revisionId' | 'revisionDigest'>
	binding: BuilderBinding
	signal: AbortSignal
}
export interface HostedZeropsAllocationPort {
	/** The provider owns durable admission and reconciliation of import/bootstrap effects. */
	allocate(input: HostedZeropsAllocationInput): Promise<ZeropsRuntimeAllocationReceipt>
	inspect(input: HostedZeropsAllocationInput): Promise<
		| { state: 'completed'; receipt: ZeropsRuntimeAllocationReceipt }
		| { state: 'not-found' | 'pending' | 'unknown' }
	>
}

export type HostedDeliveryCapability = 'publication' | 'decision' | 'publish' | 'pull-request' | 'merge' | 'deploy' | 'status'
export interface HostedDeliverySession {
	actor: DeliveryDelegatedActorDto
	createPublication(input: CreateDeliveryPublicationRequest): Promise<DeliveryPublicationDto>
	decide(input: DecideDeliveryAutomationRequest): Promise<DeliveryDecisionDto>
	getDecision(input: GetDeliveryDecisionRequest): Promise<DeliveryDecisionDto>
	publish(input: PublishDeliveryRevisionRequest): Promise<DeliveryPublishedRevisionDto>
	createPullRequest(input: CreateDeliveryPullRequestRequest): Promise<DeliverySourceMutationResultDto>
	merge(input: MergeDeliveryPullRequestRequest): Promise<DeliverySourceMutationResultDto>
	deploy(input: TriggerDeployRequest): Promise<RunDto>
	status(input: GetDeliverySourceOperationRequest): Promise<DeliverySourceOperationStatusDto>
}
export interface HostedDeliveryConnector {
	connect(
		auth: AuthContext,
		binding: BuilderBinding,
		capability: HostedDeliveryCapability,
		flow: HostedDeliveryFlow,
		sourceJwt?: string,
	): Promise<HostedDeliverySession>
}

export const hostedDeliveryFlowSchema = z.object({
	publicationOperationId: idSchema,
	capabilities: z.array(z.enum(['pull-request', 'merge', 'deploy'])).max(3).refine(values => new Set(values).size === values.length).optional(),
}).strict()
export type HostedDeliveryFlow = z.infer<typeof hostedDeliveryFlowSchema> & { observer?: boolean }

export const hostedReferenceInputSchema = z.object({
	idempotencyKey: idempotencyKeySchema,
	upstreamOperationId: idSchema,
}).strict()
export const hostedPublicationInputSchema = z.object({
	idempotencyKey: idempotencyKeySchema,
	commitMessage: z.string().min(1).max(2000),
	capabilities: hostedDeliveryFlowSchema.shape.capabilities,
}).strict()
export const hostedPublishInputSchema = hostedReferenceInputSchema.extend({ decisionId: z.string().min(1).max(200) }).strict()
export const hostedPullRequestInputSchema = hostedPublishInputSchema.extend({ title: z.string().min(1).max(256), body: z.string().max(65536) })
	.strict()
const hostedCheckSchema = z.object({
	checkId: z.string().min(1),
	name: z.string().min(1),
	identity: z.discriminatedUnion('kind', [
		z.object({ kind: z.literal('check-run'), name: z.string().min(1), appId: z.number().int().positive() }).strict(),
		z.object({ kind: z.literal('status'), context: z.string().min(1) }).strict(),
	]),
	commitSha: z.string().regex(/^[a-f0-9]{40}$/),
	conclusion: z.enum(['pending', 'success', 'failure', 'cancelled', 'skipped', 'neutral', 'timed-out', 'action-required']),
}).strict()
export const hostedMergeInputSchema = hostedPublishInputSchema.extend({
	method: z.enum(['merge', 'squash', 'rebase']),
	checks: z.array(hostedCheckSchema).max(100),
}).strict()
export const hostedDecisionInputSchema = hostedReferenceInputSchema.extend({
	action: z.enum(['publish', 'pull-request', 'merge', 'deploy']),
	method: z.enum(['merge', 'squash', 'rebase']).optional(),
	checks: z.array(hostedCheckSchema).max(100).default([]),
}).strict()
export type HostedPublicationInput = z.infer<typeof hostedPublicationInputSchema>
export type HostedPublishInput = z.infer<typeof hostedPublishInputSchema>
export type HostedPullRequestInput = z.infer<typeof hostedPullRequestInputSchema>
export type HostedMergeInput = z.infer<typeof hostedMergeInputSchema>
export type HostedDecisionInput = z.infer<typeof hostedDecisionInputSchema>

export const hostedOperationSchema = z.object({
	id: idSchema,
	projectId: idSchema,
	revisionId: idSchema,
	revisionDigest: digestSchema,
	actor: z.string().min(1).max(200),
	kind: z.enum(['preview', 'publication', 'decision', 'publish', 'pull-request', 'merge', 'deploy']),
	status: z.enum(['accepted', 'preparing', 'admitted', 'unknown', 'completed', 'failed', 'cancelled']),
	inputHash: digestSchema,
	expectedVersion: z.number().int().nonnegative(),
	request: z.string().max(400_000).nullable(),
	result: z.string().max(524_288).nullable(),
	createdAt: z.string().datetime(),
	finishedAt: z.string().datetime().nullable(),
}).strict()
export type HostedOperation = z.infer<typeof hostedOperationSchema>
