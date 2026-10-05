import type { AuthContext } from '@fabrika/auth'
import {
	assertDeliveryDecision,
	assertDeliveryPublicationDecision,
	assertDeliveryPublicationIntent,
	assertDeliveryPublishedRevision,
	assertDeliverySourceMergeObservation,
	assertDeliverySourceMutationDecision,
	assertDeliverySourceMutationResult,
	assertDeliverySourceObservation,
	assertDeliverySourceOperationStatus,
	type CreateDeliveryPublicationRequest,
	type CreateDeliveryPullRequestRequest,
	type DeliveryApprovalDto,
	type DeliveryAutomationSubjectDto,
	type DeliveryDecisionDto,
	type DeliveryDelegatedActorDto,
	deliveryModelRevisionSha256,
	type DeliveryPublicationDto,
	type DeliveryPublicationIntentDto,
	deliveryPublicationIntentSha256,
	type DeliveryRegistrationIdentityDto,
	type DeliverySourceBindingDto,
	type DeliverySourceObservationDto,
	type DeliverySourceOperationRequestDto,
	deliverySourceOperationRequestSha256,
	type DeliverySourceOperationStatusDto,
	type DeliveryTrustedSourceBundleDto,
	deliveryTrustedSourceBundleSha256,
	evaluateDeliveryAutomation,
	type MergeDeliveryPullRequestRequest,
	parseDeliverySourceBinding,
	parseDeliveryTrustedSourceBundle,
	type PublishDeliveryRevisionRequest,
	type RecordDeliveryApprovalRequest,
	resolveDeliveryPolicy,
	sameDeliverySubject,
} from '@fabrika/control-contract'
import { ACTIONS } from '../actions'
import type { ControlRepositories } from '../db'
import { DeliveryWorkflowConflict, type StoredDeliveryOperation, type StoredDeliveryPublication } from '../db/delivery-workflow'
import { readOnlyDeliveryCompiler } from '../delivery-compilation'
import { deliveryDelegatedActor } from '../delivery-deploy-authorization'
import { deliveryRegistrationIdentity } from '../delivery-registration'
import { canAtCoordinates } from '../iam'
import { parseGitHubRepo } from '../repo-source'
import { requireRevisionSourcePublication, requireStoredRevisionSourcePublication } from '../revision-source-publication'
import type { DeliverySourceCompilerPort, SourceConnectionPort } from '../source-connection-port'
import { uuidv7 } from '../uuid'
import { livePlatformPolicy, requireInteractivePrincipal } from './delivery-settings'
import { ControlApiError, fail } from './domain'

export interface DeliveryWorkflowContext {
	readonly repositories: ControlRepositories
	readonly auth: AuthContext
	readonly source: SourceConnectionPort
	readonly compiler?: DeliverySourceCompilerPort
	readonly resource?: string
	readonly signal: AbortSignal
	readonly now?: () => number
}

const EMPTY_DIGEST = '0'.repeat(64)
const DECISION_TTL_SECONDS = 300
const OBSERVATION_MAX_AGE_SECONDS = 30

export async function createDeliveryPublication(
	c: DeliveryWorkflowContext,
	input: CreateDeliveryPublicationRequest,
): Promise<DeliveryPublicationDto> {
	const actor = deliveryDelegatedActor(c.auth)
	const selected = await c.repositories.builderConnections.find(input.sourceBindingId)
	if (selected === null || selected.creatorId !== actor.principalId) fail(404, 'source binding not found')
	const { app, environment } = selected.receipt
	const liveApp = await c.repositories.registry.getApp(app.id)
	const liveEnvironment = await c.repositories.registry.getAppEnv(app.id, environment.env)
	if (
		liveApp === null || liveEnvironment === null || liveApp.repo_url !== app.repoUrl || liveApp.default_branch !== app.defaultBranch
		|| liveApp.github_installation_id !== app.githubInstallationId || (liveApp.github_connection_id ?? null) !== (app.githubConnectionId ?? null)
		|| liveEnvironment.namespace_id !== environment.namespaceId || liveEnvironment.domain !== environment.domain
		|| liveEnvironment.public_origin !== environment.publicOrigin || liveEnvironment.trigger_ref !== environment.triggerRef
	) {
		fail(409, 'approved source binding coordinates changed')
	}
	const registration = await deliveryRegistrationIdentity(c.repositories, app.id, environment.env)
	requireCoordinates(c, ACTIONS.SOURCE_PULL_REQUEST_CREATE, registration)
	const source = await resolveSource(c, registration, `refs/heads/fabrika/${input.revisionId}`)
	await requireRevisionSourcePublication(c.repositories, input, source, registration)
	const inputJson = JSON.stringify({ ...input, modelFiles: await deliveryModelRevisionSha256(input.modelFiles), registration, source, actor })
	const previous = await workflowCall(() => c.repositories.delivery.workflow.publicationRetry(input.operationId, inputJson, actor))
	if (previous === 'pending') return compileReservedPublication(c, input, inputJson, actor)
	if (previous !== null) return publicationDto(previous, input.revisionDigest)
	if (c.compiler === undefined) fail(503, 'trusted delivery compiler unavailable')
	const observation = await observe(c, source, registration)
	if (source.ref === source.baseRef) fail(409, 'publication branch must differ from the base')
	const publicationId = uuidv7()
	const compilerOwnerId = uuidv7()
	const timestamp = now(c)
	const reserved = await c.repositories.delivery.workflow.reservePublication({
		operationId: input.operationId,
		publicationId,
		inputJson,
		actor,
		revisionId: input.revisionId,
		appId: app.id,
		env: environment.env,
		reservationJson: JSON.stringify({ input, source, registration, observation, timestamp }),
		compilerOwnerId,
		readOnlyCompiler: readOnlyDeliveryCompiler(c.compiler),
	})
	if (!reserved) {
		const winner = await workflowCall(() => c.repositories.delivery.workflow.publicationRetry(input.operationId, inputJson, actor))
		if (winner === 'pending') return compileReservedPublication(c, input, inputJson, actor)
		if (winner === null) fail(503, 'publication compilation is pending')
		return publicationDto(winner, input.revisionDigest)
	}
	return compileReservedPublication(c, input, inputJson, actor, compilerOwnerId)
}

async function compileReservedPublication(
	c: DeliveryWorkflowContext,
	input: CreateDeliveryPublicationRequest,
	inputJson: string,
	actor: DeliveryDelegatedActorDto,
	initialOwnerId?: string,
): Promise<DeliveryPublicationDto> {
	if (c.compiler === undefined) fail(503, 'trusted delivery compiler unavailable')
	const workflow = c.repositories.delivery.workflow
	const pending = await workflowCall(() => workflow.pendingCompilation(input.operationId))
	if (pending === null) {
		const stored = await workflowCall(() => workflow.publicationRetry(input.operationId, inputJson, actor))
		if (stored === null || stored === 'pending') fail(503, 'publication compilation is pending')
		return publicationDto(stored, input.revisionDigest)
	}
	if (JSON.stringify(pending.reservation.input) !== JSON.stringify(input)) fail(409, 'publication compilation input changed')
	const ownerId = initialOwnerId ?? uuidv7()
	if (initialOwnerId === undefined) {
		if (
			!pending.readOnly || !readOnlyDeliveryCompiler(c.compiler)
			|| !await workflow.reclaimReadOnlyCompilation(input.operationId, pending.ownerId, ownerId)
		) fail(503, 'publication compilation is pending')
	} else if (pending.ownerId !== ownerId) fail(503, 'publication compilation is pending')
	const { source, registration, observation, timestamp } = pending.reservation
	const reservedInput = pending.reservation.input
	const publicationId = pending.publicationId
	const output = await c.compiler.compile({
		sourceBindingId: reservedInput.sourceBindingId,
		source,
		registration,
		revisionId: reservedInput.revisionId,
		revisionDigest: reservedInput.revisionDigest,
		modelFiles: reservedInput.modelFiles,
		signal: c.signal,
	}).catch(async (cause: unknown) => {
		if (cause instanceof ControlApiError) {
			if (cause.httpStatus === 409) await workflow.conflictCompilation(input.operationId)
			throw cause
		}
		fail(503, 'trusted delivery compiler unavailable')
	})
	let parsedBundle: DeliveryTrustedSourceBundleDto
	try {
		parsedBundle = parseDeliveryTrustedSourceBundle({
			version: 1,
			bundleId: reservedInput.revisionId,
			source,
			registration,
			modelPaths: output.modelPaths,
			compiledFiles: output.compiledFiles,
			sha256: EMPTY_DIGEST,
		})
	} catch {
		await workflow.conflictCompilation(input.operationId)
		fail(409, 'trusted delivery compiler output is invalid')
	}
	const bundle = { ...parsedBundle, sha256: await deliveryTrustedSourceBundleSha256(parsedBundle) }
	await requireRevisionSourcePublication(c.repositories, reservedInput, source, registration, bundle)
	const identity = { name: 'Fabrika Delivery', email: 'delivery@fabrika.invalid', timestamp }
	const draft: DeliveryPublicationIntentDto = {
		publication: {
			publicationId,
			revisionId: reservedInput.revisionId,
			source,
			registration,
			expectedBaseCommitSha: observation.baseCommitSha,
			expectedHeadCommitSha: observation.headCommitSha,
			trustedConfigSha256: bundle.sha256,
			intentSha256: EMPTY_DIGEST,
		},
		modelFiles: reservedInput.modelFiles,
		commit: { message: reservedInput.commitMessage, author: identity, committer: identity },
	}
	const intent = { ...draft, publication: { ...draft.publication, intentSha256: await deliveryPublicationIntentSha256(draft) } }
	try {
		await assertDeliveryPublicationIntent(intent, bundle)
	} catch {
		await workflow.conflictCompilation(input.operationId)
		fail(409, 'trusted delivery compiler output does not authorize the model changes')
	}
	if (JSON.stringify(await deliveryRegistrationIdentity(c.repositories, registration.appId, registration.env)) !== JSON.stringify(registration)) {
		fail(409, 'delivery registration changed during compilation')
	}
	await workflowCall(() => workflow.completePublication(input.operationId, intent, bundle, ownerId))
	const stored = await workflowCall(() => workflow.publicationRetry(input.operationId, inputJson, actor))
	if (stored === null || stored === 'pending') fail(503, 'publication compilation is pending')
	return publicationDto(stored, input.revisionDigest)
}

function publicationDto(stored: StoredDeliveryPublication, revisionDigest: string): DeliveryPublicationDto {
	return { operationId: stored.operationId, revisionDigest, publication: stored.intent.publication }
}

export async function decideDeliveryAutomation(c: DeliveryWorkflowContext, requested: DeliveryAutomationSubjectDto): Promise<DeliveryDecisionDto> {
	const actor = deliveryDelegatedActor(c.auth)
	const subject = await hydrateSubject(c, requested)
	const registration = subject.kind === 'publish' ? subject.publication.registration : subject.revision.registration
	requireCoordinates(c, ACTIONS.DELIVERY_DECIDE, registration)
	requireCoordinates(c, subjectAction(subject), registration)
	const policy = resolveDeliveryPolicy(await livePlatformPolicy(c), registration.appId, await c.repositories.delivery.getProject(registration.appId))
	const createdAt = now(c)
	const decision = evaluateDeliveryAutomation({
		decisionId: uuidv7(),
		policy,
		subject,
		actor,
		now: createdAt,
		expiresAt: createdAt + DECISION_TTL_SECONDS,
	})
	await c.repositories.delivery.storeDecision(decision)
	return decision
}

export async function getDeliveryDecision(c: DeliveryWorkflowContext, decisionId: string): Promise<DeliveryDecisionDto> {
	const decision = await c.repositories.delivery.getDecision(decisionId)
	if (decision === null) fail(404, 'delivery decision not found')
	const registration = decision.subject.kind === 'publish' ? decision.subject.publication.registration : decision.subject.revision.registration
	requireCoordinates(c, ACTIONS.DELIVERY_DECIDE, registration)
	if (JSON.stringify(decision.actor) !== JSON.stringify(deliveryDelegatedActor(c.auth))) fail(404, 'delivery decision not found')
	return decision
}

export async function recordDeliveryApproval(c: DeliveryWorkflowContext, input: RecordDeliveryApprovalRequest): Promise<DeliveryApprovalDto> {
	const reviewerPrincipalId = requireInteractivePrincipal(c.auth)
	const decision = await c.repositories.delivery.getDecision(input.decisionId)
	if (decision === null || decision.outcome !== 'approval-required') fail(404, 'pending delivery decision not found')
	const subject = await hydrateSubject(c, decision.subject, false)
	const registration = subject.kind === 'publish' ? subject.publication.registration : subject.revision.registration
	requireCoordinates(c, ACTIONS.DELIVERY_APPROVE, registration)
	const policy = resolveDeliveryPolicy(await livePlatformPolicy(c), registration.appId, await c.repositories.delivery.getProject(registration.appId))
	if (
		JSON.stringify(policy.revision) !== JSON.stringify(decision.policy) || !sameDeliverySubject(subject, decision.subject)
		|| decision.createdAt > now(c) || decision.expiresAt <= now(c)
	) fail(409, 'delivery review evidence changed or expired')
	const approval: DeliveryApprovalDto = {
		version: 1,
		approvalId: uuidv7(),
		decisionId: decision.decisionId,
		policy: decision.policy,
		subject: decision.subject,
		actor: decision.actor,
		reviewerPrincipalId,
		outcome: input.outcome,
		createdAt: now(c),
		expiresAt: decision.expiresAt,
	}
	const replacement = evaluateDeliveryAutomation({
		decisionId: decision.decisionId,
		policy,
		subject: decision.subject,
		actor: decision.actor,
		approval,
		now: now(c),
		expiresAt: decision.expiresAt,
	})
	try {
		await c.repositories.delivery.approveDecision(decision, approval, { ...replacement, createdAt: decision.createdAt })
	} catch {
		fail(409, 'delivery approval fence changed')
	}
	return approval
}

export async function publishDeliveryRevision(c: DeliveryWorkflowContext, request: PublishDeliveryRevisionRequest) {
	const stored = await c.repositories.delivery.workflow.getPublication(request.publicationId)
	if (stored === null) fail(404, 'publication not found')
	await requireStoredRevisionSourcePublication(c.repositories, stored)
	const decision = await getDeliveryDecision(c, request.decisionId)
	const source = stored.intent.publication.source
	if (decision.outcome !== 'allowed') fail(403, 'delivery automation is not allowed')
	try {
		assertDeliveryPublicationDecision(request, stored.intent, source, decision)
	} catch {
		fail(409, 'publication decision identity changed')
	}
	const operation: DeliverySourceOperationRequestDto = { kind: 'publish', request, intent: stored.intent }
	const result = await executeSourceOperation(c, decision, operation, async () => {
		const mutations = c.source.mutations
		if (mutations === undefined) fail(503, 'source mutation custody unavailable')
		return {
			state: 'completed',
			operation: 'publish',
			result: assertDeliveryPublishedRevision(
				request,
				stored.intent,
				decision.actor,
				await mutations.publishRevision({
					...request,
					sourceBinding: source,
					decision,
					intent: stored.intent,
					trustedSourceBundle: stored.bundle,
					signal: c.signal,
				}),
			),
		}
	})
	if (result.state !== 'completed' || result.operation !== 'publish') fail(503, 'source publication is not completed; recover using source.status')
	return result.result
}

export async function createDeliveryPullRequest(c: DeliveryWorkflowContext, request: CreateDeliveryPullRequestRequest) {
	return mutatePullRequest(c, { kind: 'pull-request', request })
}

export async function mergeDeliveryPullRequest(c: DeliveryWorkflowContext, request: MergeDeliveryPullRequestRequest) {
	return mutatePullRequest(c, { kind: 'merge', request })
}

async function mutatePullRequest(
	c: DeliveryWorkflowContext,
	operation: Extract<DeliverySourceOperationRequestDto, { kind: 'pull-request' | 'merge' }>,
) {
	const decision = await getDeliveryDecision(c, operation.request.decisionId)
	const source = operation.request.subject.revision.source
	if (decision.outcome !== 'allowed') fail(403, 'delivery automation is not allowed')
	try {
		assertDeliverySourceMutationDecision(operation.request, source, decision)
	} catch {
		fail(409, 'source decision identity changed')
	}
	const status = await executeSourceOperation(c, decision, operation, async () => {
		const mutations = c.source.mutations
		if (mutations === undefined) fail(503, 'source mutation custody unavailable')
		const value = operation.kind === 'pull-request'
			? await mutations.createPullRequest({ ...operation.request, sourceBinding: source, decision, signal: c.signal })
			: await mutations.mergePullRequest({ ...operation.request, sourceBinding: source, decision, signal: c.signal })
		return { state: 'completed', operation: operation.kind, result: assertDeliverySourceMutationResult(operation.request, value) }
	})
	if (status.state !== 'completed' || status.operation === 'publish') fail(503, 'source mutation is not completed; recover using source.status')
	return status.result
}

type EffectReceipt =
	| Pick<Extract<DeliverySourceOperationStatusDto, { state: 'completed'; operation: 'publish' }>, 'state' | 'operation' | 'result'>
	| Pick<Extract<DeliverySourceOperationStatusDto, { state: 'completed'; operation: 'pull-request' | 'merge' }>, 'state' | 'operation' | 'result'>

async function executeSourceOperation(
	c: DeliveryWorkflowContext,
	decision: DeliveryDecisionDto,
	request: DeliverySourceOperationRequestDto,
	effect: () => Promise<EffectReceipt>,
): Promise<DeliverySourceOperationStatusDto> {
	const subject = decision.subject
	const source = subject.kind === 'publish' ? subject.publication.source : subject.revision.source
	const identity = {
		operationId: request.request.operationId,
		source,
		actor: decision.actor,
		requestSha256: await deliverySourceOperationRequestSha256(request, source, decision.actor),
	}
	const existing = await c.repositories.delivery.workflow.getOperation(identity.operationId)
	if (existing !== null) {
		if (JSON.stringify(existing.identity) !== JSON.stringify(identity) || JSON.stringify(existing.request) !== JSON.stringify(request)) {
			fail(409, 'delivery operation identity changed')
		}
		if (existing.dispatched) return recoverOperation(c, existing)
	}
	if (c.source.mutations === undefined) fail(503, 'source mutation custody unavailable')
	const registration = subject.kind === 'publish' ? subject.publication.registration : subject.revision.registration
	const fence = await c.repositories.delivery.workflow.captureRegistryFence(registration.appId, registration.env)
	await revalidateDecision(c, decision)
	const stored = await workflowCall(() => c.repositories.delivery.workflow.reserveOperation(identity, request))
	if (stored.dispatched) return recoverOperation(c, stored)
	if (!await c.repositories.delivery.workflow.claimOperation(identity.operationId, decision, now(c), fence)) {
		const winner = await c.repositories.delivery.workflow.getOperation(identity.operationId)
		if (winner === null || !winner.dispatched) fail(409, 'delivery decision fence changed before dispatch')
		return recoverOperation(c, winner)
	}
	try {
		const receipt = await effect()
		const status: DeliverySourceOperationStatusDto = { ...identity, ...receipt }
		await c.repositories.delivery.workflow.storeOperationStatus(status)
		return status
	} catch {
		await c.repositories.delivery.workflow.storeOperationStatus({ ...identity, state: 'indeterminate' })
		fail(503, 'source operation outcome is unknown; recover using source.status')
	}
}

export async function getDeliverySourceOperation(c: DeliveryWorkflowContext, operationId: string): Promise<DeliverySourceOperationStatusDto> {
	const stored = await c.repositories.delivery.workflow.getOperation(operationId)
	if (stored === null) fail(404, 'source operation not found')
	const authentication = c.auth.authentication
	if (c.auth.principal?.id !== stored.identity.actor.principalId) fail(404, 'source operation not found')
	if (authentication?.kind === 'delegation') {
		if (authentication.sourceApp !== stored.identity.actor.actorId) fail(404, 'source operation not found')
	} else if (authentication?.kind === 'oauth') {
		if (JSON.stringify(deliveryDelegatedActor(c.auth)) !== JSON.stringify(stored.identity.actor)) fail(404, 'source operation not found')
	} else if (authentication?.kind !== 'session' && authentication?.kind !== 'credential') {
		fail(404, 'source operation not found')
	}
	const subject = stored.request.kind === 'publish'
		? { kind: 'publish', publication: stored.request.intent.publication }
		: stored.request.request.subject
	const registration = 'publication' in subject ? subject.publication.registration : subject.revision.registration
	const action = stored.request.kind === 'merge' ? ACTIONS.SOURCE_PULL_REQUEST_MERGE : ACTIONS.SOURCE_PULL_REQUEST_CREATE
	for (const required of [ACTIONS.DELIVERY_DECIDE, action]) {
		if (!canAtCoordinates(c.auth, required, registration.appId, registration.env, c.resource)) fail(404, 'source operation not found')
		if (
			(authentication.kind === 'session' || authentication.kind === 'credential')
			&& !c.auth.scopedTo(required, 'app')?.includes(registration.appId)
			&& !c.auth.scopedTo(required, 'environment')?.includes(registration.env)
		) fail(404, 'source operation not found')
	}
	if (
		await c.repositories.registry.getApp(registration.appId) === null
		|| await c.repositories.registry.getAppEnv(registration.appId, registration.env) === null
	) fail(404, 'source operation not found')
	try {
		if (
			JSON.stringify(await deliveryRegistrationIdentity(c.repositories, registration.appId, registration.env)) !== JSON.stringify(registration)
			|| JSON.stringify(await resolveSource(c, registration, stored.identity.source.ref)) !== JSON.stringify(stored.identity.source)
		) fail(404, 'source operation not found')
	} catch (cause) {
		if (cause instanceof ControlApiError && [403, 404, 409].includes(cause.httpStatus)) fail(404, 'source operation not found')
		throw cause
	}
	if (stored.status?.state === 'completed' || stored.status?.state === 'failed') return validateOperationStatus(stored, stored.status)
	if (c.source.mutations === undefined) fail(503, 'source mutation custody unavailable')
	// Observation uses fresh caller authority; Source reconciliation keeps the original immutable attribution.
	const status = assertDeliverySourceOperationStatus(
		stored.identity,
		await c.source.mutations.status({ operation: stored.identity, actor: stored.identity.actor, signal: c.signal }),
	)
	validateOperationStatus(stored, status)
	try {
		await c.repositories.delivery.workflow.storeOperationStatus(status)
	} catch (cause) {
		if (!(cause instanceof DeliveryWorkflowConflict)) throw cause
		const current = await c.repositories.delivery.workflow.getOperation(operationId)
		if (
			current?.status === null || current === null
			|| JSON.stringify(current.identity) !== JSON.stringify(stored.identity)
			|| (current.status.state !== 'completed' && current.status.state !== 'failed')
		) fail(409, 'source operation status changed')
		return validateOperationStatus(stored, current.status)
	}
	return status
}

async function recoverOperation(c: DeliveryWorkflowContext, stored: StoredDeliveryOperation): Promise<DeliverySourceOperationStatusDto> {
	if (JSON.stringify(deliveryDelegatedActor(c.auth)) !== JSON.stringify(stored.identity.actor)) fail(404, 'source operation not found')
	const subject = stored.request.kind === 'publish'
		? { kind: 'publish', publication: stored.request.intent.publication }
		: stored.request.request.subject
	const registration = 'publication' in subject ? subject.publication.registration : subject.revision.registration
	requireCoordinates(c, ACTIONS.DELIVERY_DECIDE, registration)
	if (JSON.stringify(await resolveSource(c, registration, stored.identity.source.ref)) !== JSON.stringify(stored.identity.source)) {
		fail(409, 'source recovery binding changed')
	}
	if (stored.status?.state === 'completed' || stored.status?.state === 'failed') return validateOperationStatus(stored, stored.status)
	if (c.source.mutations === undefined) fail(503, 'source mutation custody unavailable')
	const status = assertDeliverySourceOperationStatus(
		stored.identity,
		await c.source.mutations.status({ operation: stored.identity, actor: stored.identity.actor, signal: c.signal }),
	)
	validateOperationStatus(stored, status)
	await c.repositories.delivery.workflow.storeOperationStatus(status)
	return status
}

function validateOperationStatus(stored: StoredDeliveryOperation, status: DeliverySourceOperationStatusDto): DeliverySourceOperationStatusDto {
	assertDeliverySourceOperationStatus(stored.identity, status)
	if (status.state === 'completed') {
		if (stored.request.kind === 'publish' && status.operation === 'publish') {
			assertDeliveryPublishedRevision(stored.request.request, stored.request.intent, stored.identity.actor, status.result)
		} else if (stored.request.kind !== 'publish' && status.operation === stored.request.kind) {
			assertDeliverySourceMutationResult(stored.request.request, status.result)
		} else fail(409, 'source recovery operation kind changed')
	}
	return status
}

export async function revalidateDecision(c: DeliveryWorkflowContext, decision: DeliveryDecisionDto): Promise<void> {
	const subject = await hydrateSubject(c, decision.subject)
	const registration = subject.kind === 'publish' ? subject.publication.registration : subject.revision.registration
	requireCoordinates(c, subjectAction(subject), registration)
	const policy = resolveDeliveryPolicy(await livePlatformPolicy(c), registration.appId, await c.repositories.delivery.getProject(registration.appId))
	const approval = await c.repositories.delivery.getApproval(decision.decisionId)
	try {
		const current = evaluateDeliveryAutomation({
			decisionId: decision.decisionId,
			policy,
			subject,
			actor: deliveryDelegatedActor(c.auth),
			...(approval === null ? {} : { approval }),
			now: now(c),
			expiresAt: decision.expiresAt,
		})
		if (current.approvalId !== decision.approvalId || current.outcome !== decision.outcome) throw new Error('approval changed')
		assertDeliveryDecision({ decision, policy, subject, actor: deliveryDelegatedActor(c.auth), now: now(c) })
	} catch {
		fail(409, 'delivery decision changed or expired')
	}
}

async function hydrateSubject(
	c: DeliveryWorkflowContext,
	requested: DeliveryAutomationSubjectDto,
	checkCreator = true,
): Promise<DeliveryAutomationSubjectDto> {
	const identity = requested.kind === 'publish' ? requested.publication : requested.revision
	const { appId, env } = identity.registration
	const fence = await c.repositories.delivery.workflow.captureRegistryFence(appId, env)
	const stored = requested.kind === 'publish'
		? await c.repositories.delivery.workflow.getPublication(requested.publication.publicationId)
		: await workflowCall(() =>
			c.repositories.delivery.workflow.findPublishedPublication(requested.revision, checkCreator ? deliveryDelegatedActor(c.auth) : undefined)
		)
	if (stored === null) fail(404, 'publication evidence not found')
	await requireStoredRevisionSourcePublication(c.repositories, stored)
	if (checkCreator && JSON.stringify(stored.actor) !== JSON.stringify(deliveryDelegatedActor(c.auth))) fail(404, 'publication evidence not found')
	const registration = await deliveryRegistrationIdentity(c.repositories, appId, env)
	const source = await resolveSource(c, registration, stored.intent.publication.source.ref)
	if (JSON.stringify(source) !== JSON.stringify(identity.source) || JSON.stringify(registration) !== JSON.stringify(identity.registration)) {
		fail(409, 'delivery coordinates changed')
	}
	const observation = await observe(
		c,
		source,
		registration,
		requested.kind === 'merge' || requested.kind === 'deploy' ? requested.pullRequest.number : undefined,
	)
	const currentRegistration = await deliveryRegistrationIdentity(c.repositories, appId, env)
	const currentSource = await resolveSource(c, currentRegistration, source.ref)
	if (JSON.stringify(currentRegistration) !== JSON.stringify(registration) || JSON.stringify(currentSource) !== JSON.stringify(source)) {
		fail(409, 'delivery coordinates changed during source observation')
	}
	let subject: DeliveryAutomationSubjectDto
	if (requested.kind === 'publish') {
		subject = {
			kind: 'publish',
			publication: { ...stored.intent.publication, expectedBaseCommitSha: observation.baseCommitSha, expectedHeadCommitSha: observation.headCommitSha },
		}
	} else {
		const revision = await c.repositories.delivery.workflow.publishedRevision(stored.intent.publication.publicationId)
		if (revision === null || JSON.stringify(revision) !== JSON.stringify(requested.revision)) fail(409, 'published revision evidence changed')
		if (observation.headCommitSha !== revision.commitSha || observation.baseCommitSha !== revision.baseCommitSha) fail(409, 'source head or base moved')
		if (requested.kind === 'pull-request') subject = { kind: 'pull-request', revision, expectedCommitSha: observation.headCommitSha }
		else if (requested.kind === 'merge') {
			try {
				assertDeliverySourceMergeObservation(observation)
			} catch {
				fail(409, 'source protection or required checks not satisfied')
			}
			if (observation.pullRequest === null) fail(409, 'pull request evidence missing')
			subject = { ...requested, revision, pullRequest: observation.pullRequest, checks: observation.checks }
		} else {
			const pullRequest = observation.pullRequest
			if (pullRequest?.mergeCommitSha === null || pullRequest === null) fail(409, 'merged pull request evidence required')
			if (
				pullRequest.mergeCommitSha !== requested.expectedCommitSha || observation.currentBaseCommitSha !== requested.expectedCommitSha
				|| requested.ref !== source.baseRef
			) fail(409, 'deployment target does not match the observed merge commit')
			subject = {
				...requested,
				revision,
				expectedCommitSha: pullRequest.mergeCommitSha,
				pullRequest: { ...pullRequest, mergeCommitSha: pullRequest.mergeCommitSha },
			}
		}
	}
	if (!sameDeliverySubject(subject, requested)) fail(409, 'delivery source evidence changed')
	if (!await c.repositories.delivery.workflow.matchesRegistryFence(fence)) fail(409, 'delivery registry changed during hydration')
	return subject
}

async function resolveSource(
	c: DeliveryWorkflowContext,
	registration: DeliveryRegistrationIdentityDto,
	ref: string,
): Promise<DeliverySourceBindingDto> {
	const app = await c.repositories.registry.getApp(registration.appId)
	const repository = app === null ? null : parseGitHubRepo(app.repo_url)
	if (app === null || repository === null || app.github_installation_id === null) fail(409, 'registered GitHub installation required')
	const platform = await livePlatformPolicy(c)
	if (repository.owner.toLowerCase() !== platform.organization) fail(409, 'source organization changed')
	const base = {
		provider: registration.provider,
		installationId: app.github_installation_id,
		owner: repository.owner,
		repository: repository.repo,
		ref,
		baseRef: `refs/heads/${app.default_branch}`,
	}
	if (registration.provider === 'zerops') {
		if (app.github_connection_id === null) fail(409, 'registered source connection required')
		const connection = await c.repositories.githubConnections.getConnectionById(app.github_connection_id)
		if (
			connection === null || connection.installationId !== app.github_installation_id
			|| connection.appOwner.toLowerCase() !== repository.owner.toLowerCase()
			|| !connection.verifiedRepositories.includes(`${repository.owner.toLowerCase()}/${repository.repo.toLowerCase()}`)
		) fail(409, 'source repository is not verified')
		if (connection.capability !== 'builder-write') fail(403, 'source connection requires explicit builder-write consent')
		return parseDeliverySourceBinding({ ...base, connectionId: app.github_connection_id })
	}
	return parseDeliverySourceBinding(base)
}

async function observe(
	c: DeliveryWorkflowContext,
	source: DeliverySourceBindingDto,
	registration: DeliveryRegistrationIdentityDto,
	pullRequestNumber?: number,
) {
	if (c.source.observations === undefined) fail(503, 'trusted source observation unavailable')
	let observation: DeliverySourceObservationDto
	try {
		observation = assertDeliverySourceObservation(
			source,
			registration,
			await c.source.observations.observe({
				sourceBinding: source,
				registration,
				...(pullRequestNumber === undefined ? {} : { pullRequestNumber }),
				signal: c.signal,
			}),
			pullRequestNumber,
		)
	} catch {
		fail(503, 'trusted source observation unavailable')
	}
	if (observation.observedAt > now(c) || now(c) - observation.observedAt > OBSERVATION_MAX_AGE_SECONDS) fail(409, 'source observation expired')
	return observation
}

function requireCoordinates(c: DeliveryWorkflowContext, action: string, registration: DeliveryRegistrationIdentityDto): void {
	if (!canAtCoordinates(c.auth, action, registration.appId, registration.env, c.resource)) fail(404, 'app env not found')
}

function subjectAction(subject: DeliveryAutomationSubjectDto): string {
	return subject.kind === 'deploy'
		? ACTIONS.DEPLOY_TRIGGER
		: subject.kind === 'merge'
		? ACTIONS.SOURCE_PULL_REQUEST_MERGE
		: ACTIONS.SOURCE_PULL_REQUEST_CREATE
}

function now(c: DeliveryWorkflowContext): number {
	return (c.now ?? (() => Math.floor(Date.now() / 1000)))()
}

async function workflowCall<T>(run: () => Promise<T>): Promise<T> {
	try {
		return await run()
	} catch (cause) {
		if (cause instanceof DeliveryWorkflowConflict) fail(409, cause.message)
		throw cause
	}
}
