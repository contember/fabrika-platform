import {
	type DeliveryDeploySubjectDto,
	deliveryModelRevisionSha256,
	type DeliveryPublishedRevisionDto,
	type DeliverySourceObservationDto,
} from '@fabrika/control-contract'
import type { SourcePublishedArtifactPort } from '@fabrika/source-zerops/published-artifact'
import { parseSourcePublishedArtifactReceipt } from '@fabrika/source-zerops/published-artifact-transport'
import { z } from 'zod'
import { fail } from './api/domain'
import type { ConnectedRevisionReceipt } from './db/revision-source-enrollments'
import { assertRunDeliveryRegistration } from './delivery-deploy-authorization'
import type { Env } from './env'
import { requireStoredRevisionSourcePublication } from './revision-source-publication'
import { deliveryRunAuthorizer } from './services'

export interface PublishedDeploymentEvidence {
	readonly runId: string
	readonly connected: ConnectedRevisionReceipt
	readonly publication: DeliveryPublishedRevisionDto
	readonly subject: DeliveryDeploySubjectDto
	readonly observation: DeliverySourceObservationDto
	readonly mergedFiles: readonly { readonly path: string; readonly content: string | null }[]
}

export interface PublishedDeploymentScope {
	readonly bindingId: string
	readonly appId: string
	readonly env: string
}

export const publishedDeploymentRequestSchema = z.object({ runId: z.string().uuid() }).strict()

export async function resolvePublishedDeployment(
	env: Env,
	source: SourcePublishedArtifactPort,
	input: unknown,
	scopes: readonly PublishedDeploymentScope[],
	signal: AbortSignal,
): Promise<PublishedDeploymentEvidence> {
	const { runId } = publishedDeploymentRequestSchema.parse(input)
	const repositories = env.REPOSITORIES
	const run = await repositories.runs.getRun(runId)
	const scope = scopes.find(entry => entry.appId === run?.app_id && entry.env === run?.env)
	if (run === null || scope === undefined) fail(404, 'published deployment not found')
	if (run.status !== 'running' || run.cancel_requested_at !== null) fail(409, 'published deployment is not admitted')
	const hosted = await repositories.delivery.getHostedBinding(run.app_id, run.env)
	if (hosted === null || hosted.bindingId !== scope.bindingId) fail(404, 'published deployment not found')
	const fence = await repositories.delivery.workflow.captureRegistryFence(run.app_id, run.env)
	const decision = await assertRunDeliveryRegistration(repositories, run, deliveryRunAuthorizer(env))
	if (decision === null || decision.subject.kind !== 'deploy') fail(409, 'published deployment decision required')
	const subject = decision.subject
	if (!await repositories.delivery.workflow.admitRun(run, fence, decision)) fail(409, 'published deployment admission changed')
	const stored = await repositories.delivery.workflow.findPublishedPublication(subject.revision)
	if (stored === null) fail(409, 'published deployment publication unavailable')
	await requireStoredRevisionSourcePublication(repositories, stored)
	const connected = await repositories.revisionSources.accepted(hosted.bindingId, subject.revision.revisionId)
	const publication = await repositories.delivery.workflow.publishedReceipt(stored.intent.publication.publicationId)
	if (
		connected === null || publication === null || JSON.stringify(publication.revision) !== JSON.stringify(subject.revision)
		|| connected.compilation.modelFilesSha256 !== await deliveryModelRevisionSha256(stored.intent.modelFiles)
		|| connected.source.trustedSourceBundleSha256 !== stored.bundle.sha256
	) fail(409, 'published deployment connected evidence changed')
	const request = {
		publicationOperationId: publication.operationId,
		sourceBindingId: connected.source.sourceBindingId,
		revisionId: subject.revision.revisionId,
		subject,
	}
	signal.throwIfAborted()
	const observed = parseSourcePublishedArtifactReceipt(await source.readPublishedArtifact(request, signal), request)
	if (
		observed.observation.headCommitSha !== subject.revision.commitSha || observed.observation.baseCommitSha !== subject.revision.baseCommitSha
		|| observed.observation.currentBaseCommitSha !== subject.expectedCommitSha
		|| observed.observation.pullRequest?.mergeCommitSha !== subject.expectedCommitSha
		|| JSON.stringify(observed.files) !== JSON.stringify([...stored.intent.modelFiles, ...stored.bundle.compiledFiles])
	) fail(409, 'published deployment merged evidence changed')
	const currentRun = await repositories.runs.getRun(runId)
	if (currentRun === null || currentRun.status !== 'running' || currentRun.cancel_requested_at !== null) {
		fail(409, 'published deployment admission changed')
	}
	const currentDecision = await assertRunDeliveryRegistration(repositories, currentRun, deliveryRunAuthorizer(env))
	if (
		JSON.stringify(currentDecision) !== JSON.stringify(decision)
		|| !await repositories.delivery.workflow.admitRun(currentRun, fence, decision)
		|| JSON.stringify(await repositories.revisionSources.accepted(hosted.bindingId, subject.revision.revisionId)) !== JSON.stringify(connected)
		|| JSON.stringify(await repositories.delivery.workflow.publishedReceipt(stored.intent.publication.publicationId)) !== JSON.stringify(publication)
	) fail(409, 'published deployment evidence changed during read')
	signal.throwIfAborted()
	return { runId, connected, publication, subject, observation: observed.observation, mergedFiles: observed.files }
}
