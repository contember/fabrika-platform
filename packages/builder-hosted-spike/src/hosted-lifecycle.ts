import type { AuthContext } from '@fabrika/auth'
import { z } from 'zod'
import type {
	DeliveryAutomationSubjectDto,
	DeliveryDecisionDto,
	DeliveryDelegatedActorDto,
	DeliveryPublishedRevisionDto,
	DeliverySourceMutationResultDto,
	DeliverySourceOperationRequestDto,
} from '../../control-contract/src/index'
import {
	deliverySourceOperationRequestSha256,
	parseCreateDeliveryPublicationRequest,
	parseCreateDeliveryPullRequestRequest,
	parseDeliveryAutomationSubject,
	parseDeliveryDecision,
	parseDeliveryDelegatedActor,
	parseDeliveryPublication,
	parseDeliveryPublishedRevision,
	parseDeliverySourceMutationResult,
	parseDeliverySourceOperationStatus,
	parseMergeDeliveryPullRequestRequest,
	parsePublishDeliveryRevisionRequest,
	parseTriggerDeployRequest,
	sameDeliverySubject,
} from '../../control-contract/src/index'
import { parseZeropsRuntimeAllocationReceipt, zeropsRuntimeRolesFromAllocation } from '../../provider-zerops/src/runtime-placement'
import type { ZeropsRuntimeAllocationReceipt } from '../../provider-zerops/src/runtime-placement'
import { builderBindingSchema } from './bindings'
import { idempotencyKeySchema } from './consumer/inputs'
import { HostedTrustedCompiler } from './hosted-compiler'
import {
	type HostedCandidate,
	hostedCandidateSchema,
	type HostedDecisionInput,
	hostedDecisionInputSchema,
	type HostedDeliveryCapability,
	type HostedDeliveryConnector,
	type HostedDeliveryFlow,
	hostedDeliveryFlowSchema,
	type HostedDeliverySession,
	type HostedMergeInput,
	hostedMergeInputSchema,
	type HostedOperation,
	type HostedPreviewInput,
	type HostedPreviewPort,
	type HostedPublicationInput,
	hostedPublicationInputSchema,
	type HostedPublishInput,
	hostedPublishInputSchema,
	type HostedPullRequestInput,
	hostedPullRequestInputSchema,
	type HostedZeropsAllocationPort,
} from './hosted-lifecycle-contracts'
import { BuilderError, type Revision } from './model'
import { sha256, validateRevision } from './persistence/contracts'
import { HostedLifecycleStore } from './persistence/hosted-lifecycle'
import type { SqlBuilderStore } from './persistence/repository'
import type { TrustedCompilerRegistration } from './trusted-compiler'

const previewIdentitySchema = hostedCandidateSchema.omit({ reference: true, url: true, runtime: true })
const allocationInputSchema = z.object({
	identity: previewIdentitySchema.pick({ operationId: true, projectId: true, revisionId: true, revisionDigest: true }),
	binding: builderBindingSchema,
}).strict()
const allocationRequestSchema = z.object({ phase: z.literal('allocation'), input: allocationInputSchema, receipt: z.unknown() })
	.strict().transform(value => ({ ...value, receipt: value.receipt === null ? null : parseZeropsRuntimeAllocationReceipt(value.receipt) }))
const runtimeRequestSchema = z.object({
	phase: z.literal('runtime'),
	input: allocationInputSchema,
	receipt: z.unknown(),
	identity: previewIdentitySchema,
}).strict().transform(value => ({ ...value, receipt: parseZeropsRuntimeAllocationReceipt(value.receipt) }))
const previewObservationSchema = z.object({
	state: z.enum(['not-found', 'pending', 'healthy', 'unhealthy', 'unknown']),
	candidate: hostedCandidateSchema.nullable(),
}).strict()
const deployReceiptSchema = z.object({
	id: z.string().min(1),
	appId: z.string().min(1),
	env: z.string().min(1),
	commitSha: z.string(),
	status: z.string(),
})
function decode(value: string | null): unknown {
	if (value === null) throw new BuilderError('Lifecycle receipt is unavailable.', 409)
	return JSON.parse(value)
}
function same(left: unknown, right: unknown): boolean {
	return JSON.stringify(left) === JSON.stringify(right)
}

export function hostedOperationView(operation: HostedOperation) {
	return {
		id: operation.id,
		projectId: operation.projectId,
		revisionId: operation.revisionId,
		revisionDigest: operation.revisionDigest,
		kind: operation.kind,
		status: operation.status,
		createdAt: operation.createdAt,
		finishedAt: operation.finishedAt,
		cancelRequested: operation.status === 'cancelled',
		result: operation.result === null ? null : decode(operation.result),
	}
}

export interface HostedLifecycleOptions {
	store: SqlBuilderStore
	compiler: HostedTrustedCompiler
	preview: HostedPreviewPort
	delivery: HostedDeliveryConnector
	zeropsAllocation?: HostedZeropsAllocationPort
}

export class HostedBuilderLifecycle {
	readonly journal: HostedLifecycleStore
	constructor(readonly options: HostedLifecycleOptions) {
		this.journal = new HostedLifecycleStore(options.store)
	}

	private async revision(projectId: string, revisionId: string, current: boolean): Promise<Revision> {
		const [project, value] = await Promise.all([this.options.store.project(projectId), this.options.store.revision(revisionId)])
		const revision = validateRevision(value)
		if (revision.projectId !== project.id) throw new BuilderError('Revision not found.', 404)
		if (current && project.currentRevision !== revisionId) throw new BuilderError('Revision is no longer current.', 409)
		await this.options.compiler.registration(projectId)
		await this.options.store.checkedJob(projectId, revisionId)
		return revision
	}
	private async session(
		auth: AuthContext,
		projectId: string,
		capability: HostedDeliveryCapability,
		flow: HostedDeliveryFlow,
		sourceJwt?: string,
	): Promise<HostedDeliverySession> {
		const publication = await this.journal.get(flow.publicationOperationId)
		if (publication.kind !== 'publication' || publication.projectId !== projectId || publication.actor !== auth.principal?.id) {
			throw new BuilderError('Publication flow not found.', 404)
		}
		const registration = await this.options.compiler.registration(projectId)
		const session = await this.options.delivery.connect(auth, registration.binding, capability, flow, sourceJwt)
		const actor = parseDeliveryDelegatedActor(session.actor)
		if (!auth.principal || actor.principalId !== auth.principal.id) throw new BuilderError('Delivery actor mismatch.', 403)
		return session
	}
	private async reference(projectId: string, revisionId: string, id: string, kind: HostedOperation['kind']): Promise<HostedOperation> {
		const operation = await this.journal.get(id)
		if (operation.projectId !== projectId || operation.revisionId !== revisionId || operation.kind !== kind || operation.status !== 'completed') {
			throw new BuilderError('Exact lifecycle prerequisite not found.', 409)
		}
		const revision = await this.revision(projectId, revisionId, false)
		if (operation.revisionDigest !== revision.digest) throw new BuilderError('Lifecycle prerequisite revision changed.', 409)
		return operation
	}
	private async deliveryFlow(projectId: string, revisionId: string, upstreamId: string): Promise<HostedDeliveryFlow> {
		const upstream = await this.journal.get(upstreamId)
		if (upstream.projectId !== projectId || upstream.revisionId !== revisionId || upstream.kind === 'preview') {
			throw new BuilderError('Delivery flow not found.', 404)
		}
		const { flow } = z.object({ flow: hostedDeliveryFlowSchema }).parse(decode(upstream.request))
		const publication = await this.journal.get(flow.publicationOperationId)
		if (
			publication.projectId !== projectId || publication.revisionId !== revisionId || publication.actor !== upstream.actor
			|| publication.kind !== 'publication' || publication.revisionDigest !== upstream.revisionDigest
		) throw new BuilderError('Publication flow identity changed.', 409)
		const original = z.object({ flow: hostedDeliveryFlowSchema }).parse(decode(publication.request)).flow
		if (!same(original, flow) || original.publicationOperationId !== publication.id) throw new BuilderError('Publication flow identity changed.', 409)
		return original
	}
	async selection(projectId: string) {
		const { operation, candidate } = await this.journal.selection(projectId)
		return candidate && operation
			? { operationId: operation.id, revisionId: candidate.revisionId, revisionDigest: candidate.revisionDigest, url: candidate.url }
			: null
	}
	async forward(projectId: string, request: Request): Promise<Response> {
		const { candidate } = await this.journal.selection(projectId)
		if (!candidate) throw new BuilderError('Preview not selected.', 404)
		return this.options.preview.forward(candidate, request)
	}
	async preview(projectId: string, revisionId: string, actor: string, key: string): Promise<HostedOperation> {
		const revision = await this.revision(projectId, revisionId, true)
		const operation = await this.journal.accept({
			projectId,
			revisionId,
			revisionDigest: revision.digest,
			actor,
			kind: 'preview',
			idempotencyKey: idempotencyKeySchema.parse(key),
			payload: {},
		})
		if (operation.status !== 'accepted') return operation
		const claimed = await this.journal.transition(operation, 'preparing')
		if (!claimed) return this.journal.get(operation.id)
		let admitted: HostedOperation | null = null
		try {
			const registration = await this.options.compiler.registration(projectId, revisionId)
			if (registration.deployment.mode !== 'full') throw new BuilderError('Preview requires a full trusted runtime registration.', 503)
			if (registration.deployment.provider === 'zerops') {
				if (!this.options.zeropsAllocation) throw new BuilderError('Zerops allocation port unavailable.', 503)
				const input = allocationInputSchema.parse({
					binding: registration.binding,
					identity: { operationId: operation.id, projectId, revisionId, revisionDigest: revision.digest },
				})
				admitted = await this.journal.transition(claimed, 'admitted', { request: JSON.stringify({ phase: 'allocation', input, receipt: null }) })
				if (!admitted) return this.journal.get(operation.id)
				const receipt = parseZeropsRuntimeAllocationReceipt(
					await this.options.zeropsAllocation.allocate({ ...input, signal: new AbortController().signal }),
				)
				this.assertAllocation(admitted, registration, receipt)
				const captured = await this.journal.transition(admitted, 'admitted', { request: JSON.stringify({ phase: 'allocation', input, receipt }) })
				if (!captured) return this.journal.get(operation.id)
				return this.preparePreview(captured, registration, revision, { input, receipt })
			}
			return this.preparePreview(claimed, registration, revision)
		} catch {
			await this.journal.transition(admitted ?? claimed, admitted ? 'unknown' : 'failed')
			return this.journal.get(operation.id)
		}
	}
	private assertAllocation(operation: HostedOperation, registration: TrustedCompilerRegistration, receipt: ZeropsRuntimeAllocationReceipt): void {
		const request = receipt.request
		if (
			registration.deployment.provider !== 'zerops' || request.allocationId !== operation.id || request.roles.revisionId !== operation.revisionId
			|| request.appId !== registration.binding.application.appId || request.env !== registration.binding.application.environment
			|| !same(request.repository, { owner: registration.binding.repository.owner, name: registration.binding.repository.name })
			|| request.trustedProjectId !== registration.deployment.trustedProjectId
			|| request.executionProjectId !== registration.deployment.executionProjectId
		) {
			throw new BuilderError('Preview allocation receipt mismatch.', 409)
		}
	}
	private async preparePreview(
		operation: HostedOperation,
		registration: TrustedCompilerRegistration,
		revision: Revision,
		allocation?: Pick<z.infer<typeof runtimeRequestSchema>, 'input' | 'receipt'>,
	): Promise<HostedOperation> {
		let active = operation
		try {
			await this.revision(operation.projectId, operation.revisionId, true)
			const compilation = await this.options.compiler.compileEvidence({
				sourceBindingId: registration.binding.sourceBindingId,
				source: registration.source,
				registration: registration.registration,
				revisionId: revision.id,
				revisionDigest: revision.digest,
				modelFiles: revision.files,
				signal: new AbortController().signal,
			})
			const placement = compilation.compiledFiles.find(file => file.path === '.fabrika/placement.json')
			if (!placement) throw new BuilderError('Trusted placement missing.', 409)
			const raw: unknown = JSON.parse(placement.content)
			const target = z.object({
				datasetId: z.string().uuid(),
				revisionId: z.string().uuid(),
				projectId: z.string().uuid(),
				allocation: z.unknown().optional(),
			}).parse(raw)
			if (target.projectId !== operation.projectId || target.revisionId !== revision.id) throw new BuilderError('Trusted placement mismatch.', 409)
			if (allocation && !same(zeropsRuntimeRolesFromAllocation(allocation.receipt), target.allocation)) {
				throw new BuilderError('Compiled allocation changed.', 409)
			}
			const identity = previewIdentitySchema.parse({
				operationId: operation.id,
				projectId: operation.projectId,
				revisionId: revision.id,
				revisionDigest: revision.digest,
				datasetId: target.datasetId,
				compilationDigest: sha256(JSON.stringify(compilation.compiledFiles)),
			})
			const admitted = await this.journal.transition(active, 'admitted', {
				request: JSON.stringify(allocation ? { phase: 'runtime', ...allocation, identity } : identity),
			})
			if (!admitted) return this.journal.get(operation.id)
			active = admitted
			const candidate = hostedCandidateSchema.parse(
				await this.options.preview.prepare({ identity, binding: registration.binding, compilation, signal: new AbortController().signal }),
			)
			this.assertCandidate(identity, candidate)
			const captured = await this.journal.transition(admitted, 'admitted', { result: JSON.stringify(candidate) })
			if (!captured) return this.journal.get(operation.id)
			active = captured
			return this.inspectPreview(captured)
		} catch {
			await this.journal.transition(active, active.status === 'preparing' ? 'failed' : 'unknown')
			return this.journal.get(operation.id)
		}
	}
	private assertCandidate(identity: HostedPreviewInput['identity'], candidate: HostedCandidate): void {
		const { reference: _reference, url: _url, runtime: _runtime, ...received } = candidate
		if (!same(identity, received)) throw new BuilderError('Preview custody mismatch.', 409)
	}
	private async inspectPreview(operation: HostedOperation): Promise<HostedOperation> {
		const raw = decode(operation.request)
		const allocation = allocationRequestSchema.safeParse(raw)
		if (allocation.success) {
			if (!this.options.zeropsAllocation) return operation
			const registration = await this.options.compiler.registration(operation.projectId, operation.revisionId)
			const input = allocation.data.input
			if (
				!same(input.binding, registration.binding)
				|| !same(input.identity, {
					operationId: operation.id,
					projectId: operation.projectId,
					revisionId: operation.revisionId,
					revisionDigest: operation.revisionDigest,
				})
			) throw new BuilderError('Allocation recovery identity changed.', 409)
			const observed = await this.options.zeropsAllocation.inspect({ ...input, signal: new AbortController().signal })
			if (observed.state !== 'completed') return operation
			const receipt = parseZeropsRuntimeAllocationReceipt(observed.receipt)
			this.assertAllocation(operation, registration, receipt)
			if (allocation.data.receipt && !same(allocation.data.receipt, receipt)) throw new BuilderError('Allocation recovery receipt changed.', 409)
			const captured = await this.journal.transition(operation, 'admitted', { request: JSON.stringify({ phase: 'allocation', input, receipt }) })
			if (!captured) return this.journal.get(operation.id)
			const revision = await this.revision(operation.projectId, operation.revisionId, true)
			return this.preparePreview(captured, registration, revision, { input, receipt })
		}
		const admitted = z.union([previewIdentitySchema, runtimeRequestSchema]).parse(raw)
		const identity = 'phase' in admitted ? admitted.identity : admitted
		if (
			identity.operationId !== operation.id || identity.projectId !== operation.projectId || identity.revisionId !== operation.revisionId
			|| identity.revisionDigest !== operation.revisionDigest
		) throw new BuilderError('Preview recovery identity changed.', 409)
		if ('phase' in admitted) {
			const registration = await this.options.compiler.registration(operation.projectId, operation.revisionId)
			this.assertAllocation(operation, registration, admitted.receipt)
			if (
				!same(admitted.input.binding, registration.binding)
				|| !same(admitted.input.identity, {
					operationId: identity.operationId,
					projectId: identity.projectId,
					revisionId: identity.revisionId,
					revisionDigest: identity.revisionDigest,
				})
			) {
				throw new BuilderError('Allocated preview recovery identity changed.', 409)
			}
		}
		const observation = previewObservationSchema.parse(await this.options.preview.inspect(identity, new AbortController().signal))
		if (observation.candidate) {
			this.assertCandidate(identity, observation.candidate)
			if (operation.result && !same(hostedCandidateSchema.parse(decode(operation.result)), observation.candidate)) {
				throw new BuilderError('Preview reference mismatch.', 409)
			}
		}
		if (observation.state === 'healthy' && observation.candidate) {
			try {
				await this.revision(operation.projectId, operation.revisionId, true)
			} catch {
				await this.options.preview.stop(observation.candidate, new AbortController().signal)
				await this.journal.transition(operation, 'failed')
				return this.journal.get(operation.id)
			}
			if (!await this.journal.select(operation, observation.candidate)) {
				await this.options.preview.stop(observation.candidate, new AbortController().signal)
				await this.journal.transition(operation, 'failed')
			}
		} else if (observation.state === 'unhealthy' && observation.candidate) {
			await this.options.preview.stop(observation.candidate, new AbortController().signal)
			await this.journal.transition(operation, 'failed')
		} else if (observation.state === 'unknown' || observation.state === 'not-found') {
			await this.journal.transition(operation, 'unknown')
		}
		return this.journal.get(operation.id)
	}

	private async subject(
		projectId: string,
		revisionId: string,
		input: Pick<HostedDecisionInput, 'action' | 'upstreamOperationId' | 'method' | 'checks'>,
	): Promise<DeliveryAutomationSubjectDto> {
		if (input.action === 'publish') {
			const operation = await this.reference(projectId, revisionId, input.upstreamOperationId, 'publication')
			const receipt = parseDeliveryPublication(decode(operation.result))
			const registration = await this.options.compiler.registration(projectId, revisionId)
			if (
				receipt.operationId !== operation.id || receipt.revisionDigest !== operation.revisionDigest || receipt.publication.revisionId !== revisionId
				|| !same(receipt.publication.source, registration.source) || !same(receipt.publication.registration, registration.registration)
			) {
				throw new BuilderError('Publication prerequisite receipt changed.', 409)
			}
			return { kind: 'publish', publication: receipt.publication }
		}
		if (input.action === 'pull-request') {
			const operation = await this.reference(projectId, revisionId, input.upstreamOperationId, 'publish')
			const published = parseDeliveryPublishedRevision(decode(operation.result))
			return { kind: 'pull-request', revision: published.revision, expectedCommitSha: published.revision.commitSha }
		}
		const operation = await this.reference(projectId, revisionId, input.upstreamOperationId, input.action === 'merge' ? 'pull-request' : 'merge')
		const result = parseDeliverySourceMutationResult(decode(operation.result))
		const request = z.object({ subject: z.unknown().transform(parseDeliveryAutomationSubject) }).parse(decode(operation.request))
		if (request.subject.kind === 'publish') throw new BuilderError('Delivery revision unavailable.', 409)
		if (input.action === 'merge') {
			return {
				kind: 'merge',
				revision: request.subject.revision,
				expectedCommitSha: result.pullRequest.headCommitSha,
				pullRequest: result.pullRequest,
				checks: input.checks,
				method: input.method ?? 'merge',
			}
		}
		if (!result.pullRequest.mergeCommitSha) throw new BuilderError('Merge receipt unavailable.', 409)
		return {
			kind: 'deploy',
			revision: request.subject.revision,
			expectedCommitSha: result.pullRequest.mergeCommitSha,
			trigger: 'manual',
			ref: request.subject.revision.source.baseRef,
			pullRequest: { ...result.pullRequest, mergeCommitSha: result.pullRequest.mergeCommitSha },
		}
	}
	private assertDecision(value: unknown, subject: DeliveryAutomationSubjectDto, actor: DeliveryDelegatedActorDto): DeliveryDecisionDto {
		const decision = parseDeliveryDecision(value)
		if (!sameDeliverySubject(decision.subject, subject) || !same(decision.actor, actor)) {
			throw new BuilderError('Delivery decision binding mismatch.', 403)
		}
		return decision
	}
	private async effect(input: {
		projectId: string
		revisionId: string
		actor: string
		key: string
		kind: HostedOperation['kind']
		payload: unknown
		request: (id: string) => object
		execute: (id: string) => Promise<unknown>
		parse: (value: unknown, id: string) => object
	}): Promise<HostedOperation> {
		const revision = await this.revision(input.projectId, input.revisionId, input.kind === 'publication')
		const operation = await this.journal.accept({
			projectId: input.projectId,
			revisionId: input.revisionId,
			revisionDigest: revision.digest,
			actor: input.actor,
			kind: input.kind,
			idempotencyKey: input.key,
			payload: input.payload,
		})
		if (operation.status !== 'accepted') return operation
		const admitted = await this.journal.transition(operation, 'admitted', { request: JSON.stringify(input.request(operation.id)) })
		if (!admitted) return this.journal.get(operation.id)
		try {
			const value = input.parse(await input.execute(operation.id), operation.id)
			await this.journal.transition(admitted, 'completed', { result: JSON.stringify(value) })
		} catch {
			await this.journal.transition(admitted, 'unknown')
		}
		return this.journal.get(operation.id)
	}
	async publication(
		auth: AuthContext,
		projectId: string,
		revisionId: string,
		raw: HostedPublicationInput,
		sourceJwt?: string,
	): Promise<HostedOperation> {
		const input = hostedPublicationInputSchema.parse(raw)
		const revision = await this.revision(projectId, revisionId, true)
		const selected = await this.journal.selection(projectId)
		if (selected.candidate?.revisionId !== revisionId || selected.candidate.revisionDigest !== revision.digest) {
			throw new BuilderError('Select a healthy preview of this exact revision first.', 409)
		}
		if (!auth.principal) throw new BuilderError('Publication actor required.', 403)
		const operation = await this.journal.accept({
			projectId,
			revisionId,
			revisionDigest: revision.digest,
			actor: auth.principal.id,
			kind: 'publication',
			idempotencyKey: input.idempotencyKey,
			payload: input,
		})
		if (operation.status !== 'accepted') return operation
		const flow = hostedDeliveryFlowSchema.parse({ publicationOperationId: operation.id, capabilities: input.capabilities })
		if (operation.request === null) {
			await this.journal.transition(operation, 'accepted', { request: JSON.stringify({ flow, previewOperationId: selected.candidate.operationId }) })
		}
		const captured = await this.journal.get(operation.id)
		if (captured.status !== 'accepted') return captured
		const origin = z.object({ flow: hostedDeliveryFlowSchema, previewOperationId: z.string().uuid() }).strict().parse(decode(captured.request))
		if (!same(origin.flow, flow)) throw new BuilderError('Publication flow identity changed.', 409)
		const session = await this.session(auth, projectId, 'publication', flow, sourceJwt)
		const registration = await this.options.compiler.registration(projectId, revisionId)
		const request = (operationId: string) =>
			parseCreateDeliveryPublicationRequest({
				operationId,
				sourceBindingId: registration.binding.sourceBindingId,
				revisionId,
				revisionDigest: revision.digest,
				modelFiles: revision.files,
				commitMessage: input.commitMessage,
			})
		return this.effect({
			projectId,
			revisionId,
			actor: session.actor.principalId,
			key: input.idempotencyKey,
			kind: 'publication',
			payload: input,
			request: id => ({ ...request(id), actor: session.actor, flow, previewOperationId: origin.previewOperationId }),
			execute: id => session.createPublication(request(id)),
			parse: (value, id) => {
				const receipt = parseDeliveryPublication(value)
				if (
					receipt.operationId !== id || receipt.revisionDigest !== revision.digest || receipt.publication.revisionId !== revisionId
					|| !same(receipt.publication.source, registration.source) || !same(receipt.publication.registration, registration.registration)
				) throw new BuilderError('Publication receipt mismatch.', 409)
				return receipt
			},
		})
	}
	async decide(auth: AuthContext, projectId: string, revisionId: string, raw: HostedDecisionInput, sourceJwt?: string): Promise<HostedOperation> {
		const input = hostedDecisionInputSchema.parse(raw)
		const subject = await this.subject(projectId, revisionId, input)
		const flow = await this.deliveryFlow(projectId, revisionId, input.upstreamOperationId)
		const session = await this.session(auth, projectId, 'decision', flow, sourceJwt)
		return this.effect({
			projectId,
			revisionId,
			actor: session.actor.principalId,
			key: input.idempotencyKey,
			kind: 'decision',
			payload: input,
			request: () => ({ subject, actor: session.actor, flow }),
			execute: () => session.decide({ subject }),
			parse: value => this.assertDecision(value, subject, session.actor),
		})
	}
	async publish(auth: AuthContext, projectId: string, revisionId: string, raw: HostedPublishInput, sourceJwt?: string): Promise<HostedOperation> {
		const input = hostedPublishInputSchema.parse(raw)
		const subject = await this.subject(projectId, revisionId, { ...input, action: 'publish', checks: [] })
		if (subject.kind !== 'publish') throw new BuilderError('Publication unavailable.', 409)
		const flow = await this.deliveryFlow(projectId, revisionId, input.upstreamOperationId)
		const session = await this.authorizedSession(auth, projectId, 'publish', input.decisionId, subject, flow, sourceJwt)
		const request = (operationId: string) =>
			parsePublishDeliveryRevisionRequest({ operationId, decisionId: input.decisionId, publicationId: subject.publication.publicationId })
		return this.effect({
			projectId,
			revisionId,
			actor: session.actor.principalId,
			key: input.idempotencyKey,
			kind: 'publish',
			payload: input,
			request: id => ({ ...request(id), subject, actor: session.actor, flow }),
			execute: id => session.publish(request(id)),
			parse: (value, id) => this.published(value, id, input.decisionId, subject, session.actor),
		})
	}
	private published(
		value: unknown,
		id: string,
		decisionId: string,
		subject: DeliveryAutomationSubjectDto,
		actor: DeliveryDelegatedActorDto,
	): DeliveryPublishedRevisionDto {
		if (subject.kind !== 'publish') throw new BuilderError('Publication unavailable.', 409)
		const receipt = parseDeliveryPublishedRevision(value)
		const publication = subject.publication
		if (
			receipt.operationId !== id || receipt.decisionId !== decisionId || receipt.publicationId !== publication.publicationId
			|| receipt.revision.revisionId !== publication.revisionId || receipt.trustedConfigSha256 !== publication.trustedConfigSha256
			|| receipt.intentSha256 !== publication.intentSha256 || !same(receipt.actor, actor)
			|| !same(receipt.revision.source, publication.source) || !same(receipt.revision.registration, publication.registration)
			|| receipt.revision.baseCommitSha !== publication.expectedBaseCommitSha
			|| receipt.parentCommitSha !== (publication.expectedHeadCommitSha ?? publication.expectedBaseCommitSha)
		) throw new BuilderError('Published receipt mismatch.', 409)
		return receipt
	}
	private async authorizedSession(
		auth: AuthContext,
		projectId: string,
		capability: HostedDeliveryCapability,
		decisionId: string,
		subject: DeliveryAutomationSubjectDto,
		flow: HostedDeliveryFlow,
		sourceJwt?: string,
	): Promise<HostedDeliverySession> {
		const session = await this.session(auth, projectId, capability, flow, sourceJwt)
		const decision = this.assertDecision(await session.getDecision({ decisionId }), subject, session.actor)
		const now = Math.floor(this.options.store.now() / 1000)
		if (decision.decisionId !== decisionId || decision.outcome !== 'allowed' || decision.createdAt > now || decision.expiresAt <= now) {
			throw new BuilderError('A live allowed Control decision is required.', 403)
		}
		return session
	}
	async pullRequest(
		auth: AuthContext,
		projectId: string,
		revisionId: string,
		raw: HostedPullRequestInput,
		sourceJwt?: string,
	): Promise<HostedOperation> {
		const input = hostedPullRequestInputSchema.parse(raw)
		const subject = await this.subject(projectId, revisionId, { ...input, action: 'pull-request', checks: [] })
		if (subject.kind !== 'pull-request') throw new BuilderError('Published revision unavailable.', 409)
		const flow = await this.deliveryFlow(projectId, revisionId, input.upstreamOperationId)
		const session = await this.authorizedSession(auth, projectId, 'pull-request', input.decisionId, subject, flow, sourceJwt)
		const request = (operationId: string) =>
			parseCreateDeliveryPullRequestRequest({ operationId, decisionId: input.decisionId, subject, title: input.title, body: input.body })
		return this.effect({
			projectId,
			revisionId,
			actor: session.actor.principalId,
			key: input.idempotencyKey,
			kind: 'pull-request',
			payload: input,
			request: id => ({ ...request(id), actor: session.actor, flow }),
			execute: id => session.createPullRequest(request(id)),
			parse: (value, id) => this.mutation(value, id, revisionId, subject),
		})
	}
	async merge(auth: AuthContext, projectId: string, revisionId: string, raw: HostedMergeInput, sourceJwt?: string): Promise<HostedOperation> {
		const input = hostedMergeInputSchema.parse(raw)
		const subject = await this.subject(projectId, revisionId, { ...input, action: 'merge' })
		if (subject.kind !== 'merge') throw new BuilderError('Pull request unavailable.', 409)
		const flow = await this.deliveryFlow(projectId, revisionId, input.upstreamOperationId)
		const session = await this.authorizedSession(auth, projectId, 'merge', input.decisionId, subject, flow, sourceJwt)
		const request = (operationId: string) => parseMergeDeliveryPullRequestRequest({ operationId, decisionId: input.decisionId, subject })
		return this.effect({
			projectId,
			revisionId,
			actor: session.actor.principalId,
			key: input.idempotencyKey,
			kind: 'merge',
			payload: input,
			request: id => ({ ...request(id), actor: session.actor, flow }),
			execute: id => session.merge(request(id)),
			parse: (value, id) => this.mutation(value, id, revisionId, subject),
		})
	}
	private mutation(value: unknown, id: string, revisionId: string, subject: DeliveryAutomationSubjectDto): DeliverySourceMutationResultDto {
		const result = parseDeliverySourceMutationResult(value)
		if (
			subject.kind === 'publish' || result.operationId !== id || result.revisionId !== revisionId
			|| result.pullRequest.headCommitSha !== subject.revision.commitSha || result.pullRequest.baseCommitSha !== subject.revision.baseCommitSha
			|| (subject.kind === 'merge' && (result.pullRequest.number !== subject.pullRequest.number || !result.pullRequest.mergeCommitSha))
		) {
			throw new BuilderError('Source receipt mismatch.', 409)
		}
		return result
	}
	async deploy(auth: AuthContext, projectId: string, revisionId: string, raw: HostedPublishInput, sourceJwt?: string): Promise<HostedOperation> {
		const input = hostedPublishInputSchema.parse(raw)
		const subject = await this.subject(projectId, revisionId, { ...input, action: 'deploy', checks: [] })
		if (subject.kind !== 'deploy') throw new BuilderError('Merge unavailable.', 409)
		const flow = await this.deliveryFlow(projectId, revisionId, input.upstreamOperationId)
		const session = await this.authorizedSession(auth, projectId, 'deploy', input.decisionId, subject, flow, sourceJwt)
		const request = parseTriggerDeployRequest({
			appId: subject.revision.registration.appId,
			env: subject.revision.registration.env,
			ref: subject.ref,
			expectedCommitSha: subject.expectedCommitSha,
			decisionId: input.decisionId,
		})
		return this.effect({
			projectId,
			revisionId,
			actor: session.actor.principalId,
			key: input.idempotencyKey,
			kind: 'deploy',
			payload: input,
			request: () => ({ ...request, subject, actor: session.actor, flow }),
			execute: () => session.deploy(request),
			parse: value => {
				const receipt = deployReceiptSchema.parse(value)
				if (receipt.appId !== request.appId || receipt.env !== request.env || receipt.commitSha !== subject.expectedCommitSha) {
					throw new BuilderError('Deploy receipt mismatch.', 409)
				}
				return receipt
			},
		})
	}
	async reconcile(auth: AuthContext, projectId: string, id: string, sourceJwt?: string): Promise<HostedOperation> {
		const operation = await this.journal.get(id)
		if (operation.projectId !== projectId || operation.actor !== auth.principal?.id) throw new BuilderError('Lifecycle operation not found.', 404)
		if (operation.status === 'preparing') {
			await this.journal.transition(operation, 'failed')
			return this.journal.get(id)
		}
		if (!['admitted', 'unknown'].includes(operation.status)) return operation
		try {
			if (operation.kind === 'preview') return await this.inspectPreview(operation)
			if (!['publish', 'pull-request', 'merge'].includes(operation.kind)) return operation
			const flow = await this.deliveryFlow(projectId, operation.revisionId, operation.id)
			const session = await this.session(auth, projectId, 'status', { ...flow, observer: true }, sourceJwt)
			const request = z.object({
				operationId: z.string(),
				decisionId: z.string(),
				subject: z.unknown().transform(parseDeliveryAutomationSubject),
				actor: z.unknown().transform(parseDeliveryDelegatedActor),
				title: z.string().optional(),
				body: z.string().optional(),
			}).parse(decode(operation.request))
			if (
				request.operationId !== operation.id || request.actor.principalId !== session.actor.principalId || request.actor.actorId !== session.actor.actorId
			) throw new BuilderError('Delivery recovery actor mismatch.', 403)
			const status = parseDeliverySourceOperationStatus(await session.status({ operationId: id }))
			const source = request.subject.kind === 'publish' ? request.subject.publication.source : request.subject.revision.source
			if (status.operationId !== id || !same(status.actor, request.actor) || !same(status.source, source)) {
				throw new BuilderError('Delivery recovery mismatch.', 409)
			}
			if (operation.kind === 'pull-request' || operation.kind === 'merge') {
				const mutation: DeliverySourceOperationRequestDto = operation.kind === 'pull-request'
					? {
						kind: operation.kind,
						request: parseCreateDeliveryPullRequestRequest({
							operationId: id,
							decisionId: request.decisionId,
							subject: request.subject,
							title: request.title,
							body: request.body,
						}),
					}
					: {
						kind: operation.kind,
						request: parseMergeDeliveryPullRequestRequest({ operationId: id, decisionId: request.decisionId, subject: request.subject }),
					}
				if (status.requestSha256 !== await deliverySourceOperationRequestSha256(mutation, source, request.actor)) {
					throw new BuilderError('Source custody request digest changed.', 409)
				}
			}
			if (status.state === 'completed') {
				if (status.operation !== operation.kind) throw new BuilderError('Recovery operation mismatch.', 409)
				const receipt = status.operation === 'publish'
					? this.published(status.result, id, request.decisionId, request.subject, request.actor)
					: this.mutation(status.result, id, operation.revisionId, request.subject)
				await this.journal.transition(operation, 'completed', { result: JSON.stringify(receipt) })
			} else if (status.state === 'failed') await this.journal.transition(operation, 'failed')
		} catch {
			await this.journal.transition(operation, 'unknown')
		}
		return this.journal.get(id)
	}
	async recoverPreviews(limit: number): Promise<void> {
		for (const operation of await this.journal.pendingPreviews(limit)) {
			try {
				const registration = await this.options.compiler.registration(operation.projectId, operation.revisionId)
				if (!registration.allowedActors.includes(operation.actor)) throw new BuilderError('Preview author fence changed.', 403)
				await this.revision(operation.projectId, operation.revisionId, false)
				await this.inspectPreview(operation)
			} catch {
				await this.journal.transition(operation, 'unknown')
			}
		}
	}
	async cancel(projectId: string, id: string): Promise<HostedOperation> {
		const operation = await this.journal.get(id)
		if (operation.projectId !== projectId) throw new BuilderError('Lifecycle operation not found.', 404)
		if (operation.status === 'accepted') await this.journal.transition(operation, 'cancelled')
		return this.journal.get(id)
	}
}
