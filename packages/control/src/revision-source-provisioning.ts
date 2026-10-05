import { canonicalJson } from '@fabrika/data-core'
import { SourceMutationError } from '@fabrika/source-zerops/mutation-store'
import {
	parseSourceRevisionEnrollmentInput,
	parseSourceRevisionEnrollmentReceipt,
	sourceRevisionCompilerArtifacts,
	type SourceRevisionEnrollmentPort,
} from '@fabrika/source-zerops/revision-binding'
import { fail } from './api/domain'
import { type ConnectedRevisionReceipt, RevisionSourceEnrollmentRepository } from './db/revision-source-enrollments'
import { deliveryEvidenceSha256 } from './delivery-revision-evidence'
import { createRevisionProvisioner, type RevisionProvisioningOptions } from './revision-provisioning'
import { compileRevisionSource, type RevisionSourceCompilationOptions, revisionSourceConfiguration } from './revision-source-compilation'

export interface ConnectedRevisionProvisioningOptions extends RevisionProvisioningOptions, RevisionSourceCompilationOptions {
	readonly source: SourceRevisionEnrollmentPort
	readonly storage: RevisionSourceEnrollmentRepository
}

/** A successful receipt requires both owners; partial IAM or Source success remains an immutable pending reservation. */
export function createConnectedRevisionProvisioner(options: ConnectedRevisionProvisioningOptions) {
	return {
		async enrollRevision(input: unknown, signal: AbortSignal): Promise<ConnectedRevisionReceipt> {
			const compiled = await compileRevisionSource(options, input, signal)
			const { fence } = compiled
			const fresh = compiled.compilation
			const requested = (() => {
				try {
					return parseSourceRevisionEnrollmentInput({
						sourceBindingId: fresh.sourceBindingId,
						revisionId: fresh.input.revisionId,
						revisionDigest: fresh.input.revisionDigest,
						modelDigest: fresh.modelFilesSha256,
						...sourceRevisionCompilerArtifacts(fresh.bundle),
						source: fresh.bundle.source,
						registration: fresh.bundle.registration,
					})
				} catch {
					fail(409, 'compiler revision evidence exceeds Source enrollment contract')
				}
			})()
			const compilation = await options.storage.reserve(fresh, fence)
			const iam = await createRevisionProvisioner(options).enrollRevision(compilation.input, compilation.configurationSha256)
			signal.throwIfAborted()
			const response = await options.source.enrollRevision(requested).catch(error => {
				if (error instanceof SourceMutationError) {
					if (error.code === 'forbidden') fail(403, 'Source revision enrollment refused')
					if (error.code === 'conflict') fail(409, 'Source revision enrollment conflicted')
				}
				fail(503, 'Source revision enrollment unavailable')
			})
			const source = (() => {
				try {
					return parseSourceRevisionEnrollmentReceipt(response)
				} catch {
					fail(503, 'invalid Source revision enrollment receipt')
				}
			})()
			const { version: _version, ceilingSha256: _ceiling, ...enrolled } = source
			if (JSON.stringify(enrolled) !== JSON.stringify(requested)) fail(409, 'Source revision enrollment output changed')
			if (
				await deliveryEvidenceSha256(canonicalJson(revisionSourceConfiguration(options, compilation.input.bindingId))) !== compilation.configurationSha256
			) {
				fail(409, 'connected revision operator configuration changed')
			}
			signal.throwIfAborted()
			return options.storage.accept({ compilation, iam, source }, fence)
		},
	}
}
