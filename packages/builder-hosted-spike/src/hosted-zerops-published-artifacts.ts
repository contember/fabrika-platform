import { z } from 'zod'
import {
	deliveryTrustedSourceBundleSha256,
	parseDeliveryAutomationSubject,
	parseDeliveryPublishedRevision,
	parseDeliverySourceObservation,
} from '../../control-contract/src/index'
import { connectedRevisionReceiptSchema } from '../../control/src/db/revision-source-enrollments'
import {
	finalizeZeropsRuntimePlacement,
	parseZeropsRuntimeAllocationReceipt,
	parseZeropsRuntimeRoleSourceIdentity,
	zeropsRuntimeAllocationSha256,
} from '../../provider-zerops/src/runtime-placement'
import type { ZeropsRuntimeRoleSourceIdentity } from '../../provider-zerops/src/runtime-placement'
import type { ZeropsPreparedArtifactPort } from '../../source-zerops/src/prepared-artifact'
import { parseZeropsPrepareArtifactRequest, parseZeropsPreparedArtifactReceipt } from '../../source-zerops/src/prepared-artifact'
import { validatePreparedRoleBuilds } from '../../source-zerops/src/prepared-build'
import { parseZeropsPublishedRuntimeRegistration } from '../../source-zerops/src/published-runtime'
import type { ZeropsPublishedRuntimeRegistration } from '../../source-zerops/src/published-runtime'
import type { HostedPublishedArtifactInput, HostedPublishedDeploymentResolver } from './hosted-cloudflare-artifacts'
import type { HostedTrustedCompiler } from './hosted-compiler'
import { hostedCandidateSchema, hostedDeliveryFlowSchema } from './hosted-lifecycle-contracts'
import { BuilderError } from './model'
import { digestSchema, sha256, validateRevision } from './persistence/contracts'
import { HostedLifecycleStore } from './persistence/hosted-lifecycle'
import type { SqlBuilderStore } from './persistence/repository'

export interface HostedZeropsPublishedArtifactsOptions {
	readonly store: SqlBuilderStore
	readonly compiler: HostedTrustedCompiler
	readonly prepared: Pick<ZeropsPreparedArtifactPort, 'inspect'>
	readonly resolvePublishedDeployment: HostedPublishedDeploymentResolver
}
export interface HostedZeropsPublishedArtifacts {
	prepare(input: HostedPublishedArtifactInput): Promise<ZeropsPublishedRuntimeRegistration>
	resolveRegistration(
		identity: Extract<ZeropsRuntimeRoleSourceIdentity, { kind: 'published' }>,
		allocationSha256: string,
		signal: AbortSignal,
	): Promise<ZeropsPublishedRuntimeRegistration>
}

const rowSchema = z.object({ document: z.string(), document_sha256: digestSchema })
const runtimeSchema = z.object({
	phase: z.literal('runtime'),
	identity: hostedCandidateSchema.omit({ reference: true, url: true, runtime: true }),
	receipt: z.unknown().transform(parseZeropsRuntimeAllocationReceipt),
})
const pinSchema = z.object({
	runId: z.string().uuid(),
	revisionId: z.string().uuid(),
	previewOperationId: z.string().uuid(),
	sourceOperationId: z.string().uuid(),
	publicationId: z.string().min(1),
	revisionDigest: digestSchema,
	compilationDigest: digestSchema,
	checkId: z.string().uuid(),
	modelDigest: digestSchema,
	trustedSourceBundleSha256: digestSchema,
	preparedSourceIdentity: z.unknown().transform(parseZeropsRuntimeRoleSourceIdentity),
	registration: z.unknown(),
}).strict()
function refused(): BuilderError {
	return new BuilderError('Published Zerops artifact custody identity unavailable or changed.', 409)
}
function same(left: unknown, right: unknown): boolean {
	return JSON.stringify(left) === JSON.stringify(right)
}

export function createHostedZeropsPublishedArtifacts(options: HostedZeropsPublishedArtifactsOptions): HostedZeropsPublishedArtifacts {
	const journal = new HostedLifecycleStore(options.store)
	const load = async (raw: Extract<ZeropsRuntimeRoleSourceIdentity, { kind: 'published' }>, rawDigest: string, signal: AbortSignal) => {
		signal.throwIfAborted()
		const identity = parseZeropsRuntimeRoleSourceIdentity(raw)
		if (identity.kind !== 'published') throw refused()
		const allocationSha256 = digestSchema.parse(rawDigest)
		const value = await options.store.db.prepare(
			'SELECT document, document_sha256 FROM builder_hosted_published_artifacts WHERE commit_sha = ? AND allocation_sha256 = ?',
		)
			.bind(identity.commitSha, allocationSha256).first<unknown>()
		if (!value) throw refused()
		const row = rowSchema.parse(value)
		if (sha256(row.document) !== row.document_sha256) throw refused()
		const pin = pinSchema.parse(JSON.parse(row.document))
		const registration = parseZeropsPublishedRuntimeRegistration(pin.registration)
		if (
			registration.registration.placement.commitSha !== identity.commitSha
			|| registration.registration.placement.runtimeRoles.allocationSha256 !== allocationSha256
			|| pin.preparedSourceIdentity.kind !== 'preview' || pin.preparedSourceIdentity.revisionId !== pin.revisionId
			|| pin.preparedSourceIdentity.compilationDigest !== pin.compilationDigest
		) throw refused()
		const preview = await journal.get(pin.previewOperationId)
		const revision = await options.store.revision(pin.revisionId)
		validateRevision(revision)
		if (
			preview.kind !== 'preview' || preview.status !== 'completed' || preview.revisionId !== pin.revisionId || preview.revisionDigest !== revision.digest
			|| revision.digest !== pin.revisionDigest || registration.registration.generation !== revision.digest
			|| !same(registration.preparedSourceIdentity, pin.preparedSourceIdentity)
		) throw refused()
		signal.throwIfAborted()
		return { ...registration, preparedSourceIdentity: pin.preparedSourceIdentity }
	}
	return {
		resolveRegistration: load,
		async prepare({ runId, signal }) {
			signal.throwIfAborted()
			const evidence = await options.resolvePublishedDeployment(z.string().uuid().parse(runId), signal)
			const publication = parseDeliveryPublishedRevision(evidence.publication)
			const subject = parseDeliveryAutomationSubject(evidence.subject)
			const observed = parseDeliverySourceObservation(evidence.observation)
			if (
				evidence.runId !== runId || subject.kind !== 'deploy' || publication.revision.source.provider !== 'zerops'
				|| subject.ref !== publication.revision.source.baseRef
				|| !same(subject.revision, publication.revision) || !same(observed.source, publication.revision.source)
				|| !same(observed.registration, publication.revision.registration) || !same(observed.pullRequest, subject.pullRequest)
				|| observed.currentBaseCommitSha !== subject.expectedCommitSha || subject.pullRequest.mergeCommitSha !== subject.expectedCommitSha
				|| observed.headCommitSha !== publication.revision.commitSha || observed.baseCommitSha !== publication.revision.baseCommitSha
			) throw refused()
			const published = await journal.get(publication.operationId)
			if (
				published.kind !== 'publish' || published.status !== 'completed' || published.revisionId !== publication.revision.revisionId
				|| !same(parseDeliveryPublishedRevision(JSON.parse(published.result ?? '{}')), publication) || published.actor !== publication.actor.principalId
			) throw refused()
			const { flow } = z.object({ flow: hostedDeliveryFlowSchema }).parse(JSON.parse(published.request ?? '{}'))
			const origin = await journal.get(flow.publicationOperationId)
			const { previewOperationId } = z.object({ previewOperationId: z.string().uuid() }).parse(JSON.parse(origin.request ?? '{}'))
			if (
				origin.kind !== 'publication' || origin.status !== 'completed' || origin.revisionId !== published.revisionId
				|| origin.projectId !== published.projectId || origin.actor !== published.actor || origin.revisionDigest !== published.revisionDigest
			) throw refused()
			const preview = await journal.get(previewOperationId)
			if (
				preview.kind !== 'preview' || preview.status !== 'completed' || preview.projectId !== published.projectId
				|| preview.revisionId !== published.revisionId || preview.revisionDigest !== published.revisionDigest
			) throw refused()
			const runtime = runtimeSchema.parse(JSON.parse(preview.request ?? '{}'))
			const allocation = runtime.receipt
			const request = parseZeropsPrepareArtifactRequest({
				operationId: preview.id,
				revisionId: preview.revisionId,
				revisionDigest: preview.revisionDigest,
				appId: publication.revision.registration.appId,
				env: publication.revision.registration.env,
				compilationDigest: runtime.identity.compilationDigest,
				allocationId: preview.id,
				allocationSha256: zeropsRuntimeAllocationSha256(allocation),
			})
			const prepared = await options.prepared.inspect(request, signal)
			if (prepared.state !== 'completed') throw refused()
			const preparedReceipt = parseZeropsPreparedArtifactReceipt(prepared.receipt)
			if (!same(preparedReceipt.request, request)) throw refused()
			const checked = await options.compiler.checkedZeropsCompilation({ ...request, checkId: preparedReceipt.checkId }, signal)
			const capturedAllocation = await options.compiler.completedZeropsAllocation(request, signal)
			if (!same(allocation, capturedAllocation)) throw refused()
			const configured = await options.compiler.registration(preview.projectId, preview.revisionId)
			const connected = connectedRevisionReceiptSchema.parse(evidence.connected)
			if (
				connected.compilation.input.revisionId !== checked.revision.id || connected.compilation.input.revisionDigest !== checked.revision.digest
				|| connected.compilation.input.bindingId !== configured.binding.id || connected.compilation.sourceBindingId !== configured.binding.sourceBindingId
				|| connected.iam.dataRegistrationId !== configured.deployment.iamRegistrationId
				|| connected.iam.constraintsDigest !== configured.binding.dataConstraintsDigest
				|| connected.compilation.input.modelDigest !== checked.data.definitionSha256
				|| connected.compilation.input.datasetId !== checked.data.datasetId || connected.compilation.modelFilesSha256 !== checked.check.modelDigest
				|| !same(connected.compilation.bundle.compiledFiles, checked.compiledFiles) || !same(connected.compilation.bundle.modelPaths, checked.modelPaths)
				|| connected.compilation.bundle.sha256 !== await deliveryTrustedSourceBundleSha256(connected.compilation.bundle)
				|| !same(connected.compilation.bundle.source, observed.source) || !same(connected.compilation.bundle.registration, observed.registration)
			) throw refused()
			const expectedFiles = [...checked.revision.files, ...checked.compiledFiles]
			if (
				new Set(evidence.mergedFiles.map(file => file.path)).size !== evidence.mergedFiles.length
				|| expectedFiles.some(file => !evidence.mergedFiles.some(merged => merged.path === file.path && merged.content === file.content))
			) throw refused()
			if (
				!same(preparedReceipt.request, request) || preparedReceipt.checkId !== checked.check.checkId
				|| preparedReceipt.modelDigest !== checked.check.modelDigest
				|| preparedReceipt.descriptorSha256 !== checked.manifest.target.sourceDescriptor.sha256
			) throw refused()
			const builds = validatePreparedRoleBuilds(checked, allocation)
			const placement = finalizeZeropsRuntimePlacement(allocation, {
				commitSha: subject.expectedCommitSha,
				sourceDescriptorSha256: preparedReceipt.descriptorSha256,
			})
			const migration = checked.compiledFiles.find(file => file.path === checked.data.migration.path)
			if (!migration || sha256(migration.content) !== checked.data.migration.sha256) throw refused()
			const sourceGeneration = sha256(
				JSON.stringify({
					sourceIdentity: { kind: 'published', commitSha: subject.expectedCommitSha },
					allocationSha256: request.allocationSha256,
					revisionDigest: checked.revision.digest,
					modelDigest: checked.check.modelDigest,
					compilationDigest: checked.check.compilationDigest,
					preparedSourceIdentity: preparedReceipt.sourceIdentity,
					trustedSourceBundleSha256: connected.compilation.bundle.sha256,
				}),
			)
			const registration = {
				manifest: checked.manifest,
				sourceGeneration,
				preparedSourceIdentity: preparedReceipt.sourceIdentity,
				registration: {
					placement,
					schema: checked.manifest.app.schema ?? null,
					datasetId: checked.data.datasetId,
					generation: checked.data.generation,
					executionFence: checked.data.executionFence,
					definitionSha256: checked.data.definitionSha256,
					migration: { path: migration.path, contents: migration.content, sha256: checked.data.migration.sha256 },
					files: { trusted: builds.trusted.files, generated: builds.generated.files },
					privateSourceBinding: { connectionId: publication.revision.source.connectionId, installationId: publication.revision.source.installationId },
				},
			}
			parseZeropsPublishedRuntimeRegistration(registration)
			const document = JSON.stringify(
				pinSchema.parse({
					runId,
					revisionId: checked.revision.id,
					previewOperationId,
					sourceOperationId: published.id,
					publicationId: publication.publicationId,
					revisionDigest: checked.revision.digest,
					compilationDigest: checked.check.compilationDigest,
					checkId: checked.check.checkId,
					modelDigest: checked.check.modelDigest,
					trustedSourceBundleSha256: connected.compilation.bundle.sha256,
					preparedSourceIdentity: preparedReceipt.sourceIdentity,
					registration,
				}),
			)
			signal.throwIfAborted()
			await options.store.db.prepare(`INSERT INTO builder_hosted_published_artifacts
				(commit_sha, allocation_sha256, revision_id, preview_operation_id, source_operation_id, run_id, document, document_sha256)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (commit_sha, allocation_sha256) DO NOTHING`)
				.bind(
					subject.expectedCommitSha,
					request.allocationSha256,
					checked.revision.id,
					previewOperationId,
					published.id,
					runId,
					document,
					sha256(document),
				).run()
			const stored = await options.store.db.prepare(
				'SELECT document, document_sha256 FROM builder_hosted_published_artifacts WHERE commit_sha = ? AND allocation_sha256 = ?',
			)
				.bind(subject.expectedCommitSha, request.allocationSha256).first<unknown>()
			if (!stored || rowSchema.parse(stored).document !== document) throw refused()
			return load({ kind: 'published', commitSha: subject.expectedCommitSha }, request.allocationSha256, signal)
		},
	}
}
