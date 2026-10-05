export const trustedBootstrapCatalog = `import application, { mountCandidateProbe } from './trusted-entry'
export { Data, candidateRuntime, mountCandidateProbe } from './trusted-entry'
import { NATIVE_CANDIDATE_PROBE_PATH, nativeBoundedText, nativeCanonical, nativeProbeInput, readNativeCandidateIdentity, requireNativeRolloutKey } from '@fabrika/provider-cloudflare/runtime-rollout-native'
import { parseInspectDataAuthorityEnrollmentInput, parseInspectDataAuthorityEnrollmentResult } from '@fabrika/auth-core'
import type { IamDataAuthorityInspectionRpc } from '@fabrika/auth-core'
import { binding, nativeProbeConfiguration } from './config'
type Env = Parameters<typeof application.fetch>[1] & {
	IAM_DATA_ENROLLMENT_INSPECTION: IamDataAuthorityInspectionRpc
	FABRIKA_DATA_INSPECTION_ID: string
	FABRIKA_DATA_INSPECTION_KEY: string
	FABRIKA_PROBE_SOURCE_KEY: string
	FABRIKA_CANDIDATE_IDENTITY_JSON: string
}
const probes = new WeakMap<Env, { identity: string; mounted: Promise<void> }>()
export default {
	async fetch(request: Request, env: Env) {
		if (new URL(request.url).pathname !== NATIVE_CANDIDATE_PROBE_PATH) return application.fetch(request, env)
		try {
			await requireNativeRolloutKey(env.FABRIKA_CANDIDATE_PROBE_KEY, request.headers.get('x-fabrika-rollout-key'))
			const identity = readNativeCandidateIdentity(env)
			const supplied = nativeProbeInput(JSON.parse(await nativeBoundedText(request.clone().body, 16_384)))
			if (nativeCanonical(identity) !== nativeCanonical(supplied)) throw new Error('Candidate body identity unavailable')
			const expected = nativeProbeConfiguration.enrollment
			const inspection = parseInspectDataAuthorityEnrollmentInput(nativeProbeConfiguration.inspectionInput)
			if (!inspection || identity.operation !== nativeProbeConfiguration.operationId || identity.registration.revision !== binding.revisionId
				|| identity.registration.logicalDatasetId !== binding.datasetId || identity.datasetId !== env.FABRIKA_DATABASE_ID
				|| identity.registration.actionModelDigest !== expected.actionModelDigest || identity.registration.iamGeneration !== expected.iamGeneration
				|| identity.registration.datasetName !== binding.appId + '-d-' + nativeProbeConfiguration.operationId.replaceAll('-', '')
				|| identity.trusted.name !== binding.appId + '-t-' + nativeProbeConfiguration.operationId.replaceAll('-', '')
				|| identity.generated.name !== binding.appId + '-g-' + nativeProbeConfiguration.operationId.replaceAll('-', '')) throw new Error('Candidate identity unavailable')
			const serialized = nativeCanonical(identity)
			let probe = probes.get(env)
			if (!probe) {
				probe = { identity: serialized, mounted: mountCandidateProbe(env, {
					identity, kernel: { datasetId: binding.datasetId, revisionId: binding.revisionId, generation: binding.generation,
						executionFence: binding.executionFence, definitionDigest: expected.actionModelDigest },
					health: nativeProbeConfiguration.health,
					async inspectRegistration(signal) {
						signal.throwIfAborted()
						const result = parseInspectDataAuthorityEnrollmentResult(await env.IAM_DATA_ENROLLMENT_INSPECTION.inspectEnrollment(
							{ registrationId: env.FABRIKA_DATA_INSPECTION_ID, secret: env.FABRIKA_DATA_INSPECTION_KEY }, inspection))
						if (!result?.ok || nativeCanonical(result.enrollment) !== nativeCanonical(expected)) throw new Error('Candidate enrollment unavailable')
						signal.throwIfAborted()
						return { revision: result.enrollment.revisionId, datasetId: result.enrollment.datasetId,
							actionModelDigest: result.enrollment.actionModelDigest, iamGeneration: result.enrollment.iamGeneration, enabled: true }
					},
					async sourceJwt(signal) {
						signal.throwIfAborted()
						const result = await env.IAM.mintFromKey({ app: inspection.source.app, key: env.FABRIKA_PROBE_SOURCE_KEY, requestId: crypto.randomUUID() })
						if (!result.ok) throw new Error('Candidate source identity unavailable')
						signal.throwIfAborted()
						return result.token
					},
				}) }
				probes.set(env, probe)
			}
			if (probe.identity !== serialized) throw new Error('Candidate identity changed')
			await probe.mounted
			return application.fetch(request, env)
		} catch { return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } }) }
	},
	scheduled: application.scheduled,
}
`
