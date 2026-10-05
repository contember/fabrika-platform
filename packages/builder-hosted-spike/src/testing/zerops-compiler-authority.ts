import { initializeControlRuntimeAllocationFixture } from '../../../control/src/__tests__/helpers/runtime-allocation'
import type { BuilderBinding } from '../bindings'
import type { HostedZeropsProxyArtifactBindingReader } from '../hosted-zerops-proxy-artifact-contract'
import type { Revision } from '../model'
import type { TrustedCompilerOptions } from '../trusted-compiler'

export async function createZeropsCompilerAuthority(binding: BuilderBinding, revision: Pick<Revision, 'id' | 'projectId' | 'digest'>) {
	const initial = await initializeControlRuntimeAllocationFixture({ binding, revision })
	const fixtures = new Map([[revision.id, initial]])
	const proxyArtifactBindings: HostedZeropsProxyArtifactBindingReader = {
		async resolveProxyArtifactBinding(input, signal) {
			const fixture = fixtures.get(input.revisionId)
			if (!fixture) throw new Error('Reserved compiler revision missing')
			return fixture.allocations.resolveProxyArtifactBinding(input, signal)
		},
	}
	const resolveZeropsAllocation: NonNullable<TrustedCompilerOptions['resolveZeropsAllocation']> = async (
		requestedBinding,
		requestedRevision,
		signal,
	) => {
		const fixture = fixtures.get(requestedRevision.id)
		if (!fixture) throw new Error('Completed compiler allocation missing')
		return fixture.allocations.read({
			bindingId: requestedBinding.id,
			projectId: requestedRevision.projectId,
			revisionId: requestedRevision.id,
			revisionDigest: requestedRevision.digest,
		}, signal)
	}
	return {
		proxyArtifactBinding: initial.proxyArtifactBinding,
		source: initial.hosted.source,
		registration: initial.hosted.registration,
		trustedProjectId: initial.template.trustedProjectId,
		executionProjectId: initial.template.executionProjectId,
		proxyArtifactBindings,
		resolveZeropsAllocation,
		async allocateRevision(next: Pick<Revision, 'id' | 'projectId' | 'digest'>) {
			if (fixtures.has(next.id)) throw new Error('Compiler revision already allocated')
			fixtures.set(
				next.id,
				await initializeControlRuntimeAllocationFixture({ binding, revision: next, proxyArtifactBinding: initial.proxyArtifactBinding }),
			)
		},
		async close() {
			await Promise.all([...fixtures.values()].map(fixture => fixture.close()))
		},
	}
}
