import type { BlobStore } from '@fabrika/platform'
import { z } from 'zod'
import type { DeliverySourceCompilerPort } from '../../control/src/source-connection-port'
import type { ZeropsCheckedCompilationReadRequest, ZeropsPrepareArtifactRequest } from '../../source-zerops/src/prepared-artifact'
import { createHostedZeropsArtifactResolvers } from './hosted-zerops-artifacts'
import type { HostedZeropsProxyArtifactBindingReader } from './hosted-zerops-proxy-artifact-contract'
import { BuilderError } from './model'
import type { SqlBuilderStore } from './persistence/repository'
import { TrustedCompiler, type TrustedCompilerOptions, type TrustedCompilerRegistration, trustedCompilerRegistrationSchema } from './trusted-compiler'

export type HostedCompilerRegistration = Omit<TrustedCompilerRegistration, 'projectId'>

export class HostedTrustedCompiler implements DeliverySourceCompilerPort {
	readonly compilationSemantics = 'readonly-deterministic'
	private readonly registrations: readonly HostedCompilerRegistration[]
	constructor(
		private readonly options: {
			store: SqlBuilderStore
			organizationId: string
			registrations: readonly HostedCompilerRegistration[]
			resolveZeropsAllocation?: TrustedCompilerOptions['resolveZeropsAllocation']
			proxyArtifactBindings?: HostedZeropsProxyArtifactBindingReader
			blobs?: BlobStore
		},
	) {
		this.registrations = z.array(trustedCompilerRegistrationSchema.omit({ projectId: true })).parse(options.registrations)
		for (const registration of this.registrations) {
			new TrustedCompiler({ ...options, registrations: [{ ...registration, projectId: '00000000-0000-4000-8000-000000000001' }] })
		}
		if (new Set(this.registrations.map(value => value.binding.id)).size !== this.registrations.length) {
			throw new Error('Duplicate hosted compiler binding')
		}
	}

	async registration(projectId: string, revisionId?: string): Promise<TrustedCompilerRegistration> {
		const [project, metadata] = await Promise.all([this.options.store.project(projectId), this.options.store.binding(projectId)])
		const configured = this.registrations.find(value => value.binding.id === project.bindingId)
		if (
			!configured || !metadata || project.organizationId !== this.options.organizationId
			|| JSON.stringify(metadata.binding) !== JSON.stringify(configured.binding)
			|| !configured.allowedActors.includes(project.createdBy) || !configured.allowedActors.includes(metadata.createdBy)
		) {
			throw new BuilderError('Hosted compiler binding not found.', 403)
		}
		const registration = { ...structuredClone(configured), projectId }
		if (revisionId !== undefined) {
			const revision = await this.options.store.revision(revisionId)
			if (revision.projectId !== projectId) throw new BuilderError('Revision not found.', 404)
			registration.source = { ...registration.source, ref: `refs/heads/fabrika/${revision.id}` }
		}
		return registration
	}

	async compile(input: Parameters<DeliverySourceCompilerPort['compile']>[0]) {
		const evidence = await this.compileEvidence(input)
		return { modelPaths: evidence.modelPaths, compiledFiles: evidence.compiledFiles }
	}

	async compileEvidence(input: Parameters<DeliverySourceCompilerPort['compile']>[0]) {
		const revision = await this.options.store.revision(input.revisionId)
		const registration = await this.registration(revision.projectId, revision.id)
		const compiler = new TrustedCompiler({ ...this.options, registrations: [registration] })
		return compiler.compileEvidence(input)
	}

	checkedZeropsCompilation(request: ZeropsCheckedCompilationReadRequest, signal: AbortSignal) {
		return createHostedZeropsArtifactResolvers({ store: this.options.store, compiler: this, blobs: this.options.blobs }).resolveCheckedCompilation(
			request,
			signal,
		)
	}

	completedZeropsAllocation(request: ZeropsPrepareArtifactRequest, signal: AbortSignal) {
		return createHostedZeropsArtifactResolvers({ store: this.options.store, compiler: this }).resolveAllocationReceipt(request, signal)
	}
}
