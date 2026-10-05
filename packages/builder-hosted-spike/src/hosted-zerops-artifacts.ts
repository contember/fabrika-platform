import type { BlobStore } from '@fabrika/platform'
import { z } from 'zod'
import { deliveryModelRevisionSha256 } from '../../control-contract/src/index'
import {
	parseZeropsRuntimeAllocationReceipt,
	zeropsRuntimeAllocationSha256,
	zeropsRuntimeRolesFromAllocation,
} from '../../provider-zerops/src/runtime-placement'
import { parseZeropsCheckedCompilationReadRequest, parseZeropsPrepareArtifactRequest } from '../../source-zerops/src/prepared-artifact'
import type { ZeropsPreparedArtifactOptions } from '../../source-zerops/src/prepared-artifact'
import type { HostedTrustedCompiler } from './hosted-compiler'
import { hostedCandidateSchema } from './hosted-lifecycle-contracts'
import { BuilderError } from './model'
import { digestSchema, sha256, validateRevision } from './persistence/contracts'
import { HostedLifecycleStore } from './persistence/hosted-lifecycle'
import type { SqlBuilderStore } from './persistence/repository'
import { compileZeropsTrustedManifest } from './trusted-compiler'

export interface HostedZeropsArtifactResolverOptions {
	readonly store: SqlBuilderStore
	readonly compiler: HostedTrustedCompiler
	readonly blobs?: BlobStore
}
export type HostedZeropsArtifactResolvers = Pick<ZeropsPreparedArtifactOptions, 'resolveCheckedCompilation' | 'resolveAllocationReceipt'>

const runtimeSchema = z.object({
	phase: z.literal('runtime'),
	identity: hostedCandidateSchema.omit({ reference: true, url: true, runtime: true }),
	receipt: z.unknown().transform(parseZeropsRuntimeAllocationReceipt),
})

export function createHostedZeropsArtifactResolvers(options: HostedZeropsArtifactResolverOptions): HostedZeropsArtifactResolvers {
	const journal = new HostedLifecycleStore(options.store)
	const resolve = async (raw: Parameters<HostedZeropsArtifactResolvers['resolveAllocationReceipt']>[0], signal: AbortSignal) => {
		signal.throwIfAborted()
		const request = parseZeropsPrepareArtifactRequest(raw)
		const operation = await journal.get(request.operationId)
		if (
			operation.kind !== 'preview' || !['admitted', 'unknown', 'completed'].includes(operation.status)
			|| operation.revisionId !== request.revisionId || operation.revisionDigest !== request.revisionDigest || !operation.request
		) {
			throw new BuilderError('Prepared artifact admission not found.', 409)
		}
		const runtime = runtimeSchema.parse(JSON.parse(operation.request))
		const revision = await options.store.revision(operation.revisionId)
		validateRevision(revision)
		const registration = await options.compiler.registration(operation.projectId, revision.id)
		const allocation = runtime.receipt
		if (
			registration.deployment.provider !== 'zerops' || registration.deployment.mode !== 'full'
			|| !registration.allowedActors.includes(operation.actor) || revision.projectId !== operation.projectId
			|| revision.digest !== request.revisionDigest || runtime.identity.operationId !== operation.id
			|| runtime.identity.projectId !== revision.projectId || runtime.identity.revisionId !== revision.id
			|| runtime.identity.revisionDigest !== revision.digest || runtime.identity.compilationDigest !== request.compilationDigest
			|| registration.binding.application.appId !== request.appId || registration.binding.application.environment !== request.env
			|| allocation.request.allocationId !== request.allocationId || request.allocationId !== operation.id
			|| allocation.request.appId !== request.appId || allocation.request.env !== request.env
			|| allocation.request.roles.revisionId !== revision.id || zeropsRuntimeAllocationSha256(allocation) !== request.allocationSha256
			|| allocation.request.trustedProjectId !== registration.deployment.trustedProjectId
			|| allocation.request.executionProjectId !== registration.deployment.executionProjectId
			|| allocation.request.repository.owner !== registration.binding.repository.owner
			|| allocation.request.repository.name !== registration.binding.repository.name
		) {
			throw new BuilderError('Prepared artifact identity changed.', 409)
		}
		signal.throwIfAborted()
		return { request, runtime, revision, registration, allocation }
	}
	return {
		async resolveAllocationReceipt(request, signal) {
			return (await resolve(request, signal)).allocation
		},
		async resolveCheckedCompilation(request, signal) {
			const { checkId, ...identity } = parseZeropsCheckedCompilationReadRequest(request)
			const { runtime, revision, registration, allocation } = await resolve(identity, signal)
			const check = await options.store.checkedJob(revision.projectId, revision.id, checkId)
			const checked = await options.store.operation(check.id)
			if (
				checked.kind !== 'check' || checked.status !== 'passed' || !checked.artifactId
				|| checked.projectId !== revision.projectId || checked.revisionId !== revision.id
			) throw new BuilderError('Prepared CHECK provenance changed.', 409)
			const artifact = await options.store.artifact(checked.artifactId)
			if (artifact.operationId !== checked.id || artifact.revisionId !== revision.id || artifact.revisionDigest !== revision.digest) {
				throw new BuilderError('Prepared CHECK artifact changed.', 409)
			}
			if (!options.blobs) throw new BuilderError('Prepared CHECK artifact storage unavailable.', 503)
			await options.store.readArtifact(options.blobs, artifact.id)
			const evidence = await options.compiler.compileEvidence({
				sourceBindingId: registration.binding.sourceBindingId,
				source: registration.source,
				registration: registration.registration,
				revisionId: revision.id,
				revisionDigest: revision.digest,
				modelFiles: revision.files,
				signal,
			})
			const compilationDigest = sha256(JSON.stringify(evidence.compiledFiles))
			if (compilationDigest !== runtime.identity.compilationDigest) throw new BuilderError('Prepared compilation changed.', 409)
			const placementFile = evidence.compiledFiles.find(file => file.path === '.fabrika/placement.json')
			const migration = evidence.compiledFiles.find(file => file.path === 'migrations/0001_fresh_preview.sql')
			if (!placementFile || !migration) throw new BuilderError('Prepared data installation missing.', 409)
			const placement = z.object({ datasetId: z.string().uuid(), definitionDigest: digestSchema, allocation: z.unknown() }).parse(
				JSON.parse(placementFile.content),
			)
			if (
				placement.datasetId !== runtime.identity.datasetId
				|| JSON.stringify(placement.allocation) !== JSON.stringify(zeropsRuntimeRolesFromAllocation(allocation))
			) throw new BuilderError('Prepared data allocation changed.', 409)
			const modelDigest = await deliveryModelRevisionSha256(revision.files)
			signal.throwIfAborted()
			return {
				revision: { id: revision.id, digest: revision.digest, files: revision.files },
				modelPaths: evidence.modelPaths,
				compiledFiles: evidence.compiledFiles,
				check: { checkId: check.id, state: 'passed', revisionId: revision.id, revisionDigest: revision.digest, modelDigest, compilationDigest },
				manifest: compileZeropsTrustedManifest(registration, allocation, evidence.compiledFiles),
				data: {
					datasetId: placement.datasetId,
					generation: revision.digest,
					executionFence: 1,
					definitionSha256: placement.definitionDigest,
					migration: { path: migration.path, sha256: sha256(migration.content) },
				},
			}
		},
	}
}
