import {
	createZeropsCandidateVerifier,
	type ZeropsApi,
	type ZeropsCandidateRegistration,
	type ZeropsPrivateProbeHttp,
	zeropsRuntimeAllocationSha256,
	type ZeropsRuntimePlacementOptions,
	zeropsRuntimePlacementSourceIdentity,
} from '@fabrika/provider-zerops'
import {
	parseZeropsRuntimeSelectionCandidate,
	type ZeropsRuntimeSelectionCandidate,
	type ZeropsRuntimeSelectionProbe,
	zeropsSelectionDigest,
} from './zerops-runtime-selection'

export interface ZeropsSelectionCandidateLookup {
	readonly appId: string
	readonly env: string
	readonly revisionId: string
	readonly sourceGeneration: string
	readonly migrationSha256: string
}

export interface ZeropsSelectionProbeRegistry {
	resolveCandidate(lookup: ZeropsSelectionCandidateLookup, signal: AbortSignal): Promise<ZeropsRuntimeSelectionCandidate>
	resolveProbeInput(lookup: ZeropsSelectionCandidateLookup, signal: AbortSignal): Promise<Parameters<ZeropsRuntimePlacementOptions['probe']>[0]>
	resolveProbeRegistration(input: Parameters<ZeropsRuntimePlacementOptions['probe']>[0]): Promise<ZeropsCandidateRegistration>
}

/** The Source registry resolves immutable bytes/enrollment; the native verifier exercises the actual private runtime bridge. */
export function createZeropsSelectionCandidateProbe(options: {
	readonly api: Pick<ZeropsApi, 'getService' | 'getAppVersion'>
	readonly privateProbeHttp: ZeropsPrivateProbeHttp
	readonly registry: ZeropsSelectionProbeRegistry
}): ZeropsRuntimeSelectionProbe['probe'] {
	const verifier = createZeropsCandidateVerifier({
		api: options.api,
		privateProbeHttp: options.privateProbeHttp,
		resolveRegistration: input => options.registry.resolveProbeRegistration(input),
	})
	return async input => {
		const unknown = {
			state: 'unknown',
			candidateSha256: input.candidateSha256,
			kernelHealthy: false,
			generatedHealthy: false,
			registrationEnabled: false,
		} satisfies Awaited<ReturnType<ZeropsRuntimeSelectionProbe['probe']>>
		try {
			const candidate = parseZeropsRuntimeSelectionCandidate(input.candidate), placement = candidate.placement
			if (input.maxCalls !== 32 || zeropsSelectionDigest(JSON.stringify(candidate)) !== input.candidateSha256) return unknown
			const lookup: ZeropsSelectionCandidateLookup = {
				appId: placement.appId,
				env: placement.env,
				revisionId: placement.runtimeRoles.revisionId,
				sourceGeneration: candidate.sourceGeneration,
				migrationSha256: candidate.migrationSha256,
			}
			const recorded = parseZeropsRuntimeSelectionCandidate(await options.registry.resolveCandidate(lookup, input.signal))
			if (JSON.stringify(recorded) !== JSON.stringify(candidate)) return unknown
			const probeInput = await options.registry.resolveProbeInput(lookup, input.signal)
			const receipt = await verifier.verifyCandidate({ ...probeInput, signal: input.signal })
			if (
				receipt.candidate.appId !== placement.appId || receipt.candidate.env !== placement.env
				|| receipt.candidate.allocationSha256 !== zeropsRuntimeAllocationSha256(placement.allocation)
				|| JSON.stringify(receipt.candidate.sourceIdentity) !== JSON.stringify(zeropsRuntimePlacementSourceIdentity(placement))
				|| receipt.candidate.sourceDescriptorSha256 !== placement.sourceDescriptorSha256
				|| receipt.candidate.trustedVersionId !== candidate.trustedVersionId || receipt.candidate.generatedVersionId !== candidate.generatedVersionId
				|| receipt.kernel.datasetId !== candidate.datasetId || receipt.kernel.revisionId !== placement.runtimeRoles.revisionId
				|| receipt.kernel.generation !== candidate.generation || receipt.kernel.executionFence !== candidate.executionFence
				|| receipt.kernel.definitionDigest !== candidate.definitionSha256 || input.signal.aborted
			) return unknown
			return { state: 'healthy', candidateSha256: input.candidateSha256, kernelHealthy: true, generatedHealthy: true, registrationEnabled: true }
		} catch {
			return unknown
		}
	}
}
