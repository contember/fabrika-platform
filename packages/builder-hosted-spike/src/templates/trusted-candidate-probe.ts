import type { RepositoryFile } from './contracts'

export function trustedCandidateProbeFile(provider: 'cloudflare' | 'zerops'): RepositoryFile {
	const imports = provider === 'cloudflare'
		? `import type { NativeCandidateRegistrationSnapshot, NativeCandidateRuntimeProbe, NativeKernelBinding, NativeProbeInput } from '@fabrika/provider-cloudflare/runtime-rollout-native'
import { nativeProbeInput, proofFor } from '@fabrika/provider-cloudflare/runtime-rollout-native'`
		: `import type { ZeropsCandidateEnrollment, ZeropsCandidateRuntimeProbe, ZeropsCandidateKernel, ZeropsCandidateIdentity } from '@fabrika/provider-zerops/candidate-verifier'
import { parseZeropsCandidateIdentity, parseZeropsCandidateKernel, parseZeropsCandidateEnrollment, zeropsCandidateProof } from '@fabrika/provider-zerops/candidate-verifier'`
	const options = provider === 'cloudflare'
		? `identity: NativeProbeInput
	kernel: NativeKernelBinding
	inspectRegistration(signal: AbortSignal): Promise<NativeCandidateRegistrationSnapshot>`
		: `candidate: ZeropsCandidateIdentity
	kernel: ZeropsCandidateKernel
	enrollment: ZeropsCandidateEnrollment
	inspectEnrollment(signal: AbortSignal): Promise<ZeropsCandidateEnrollment>`
	const validate = provider === 'cloudflare'
		? `const identity = nativeProbeInput(options.identity)
	if (identity.registration.logicalDatasetId !== binding.datasetId || identity.registration.revision !== binding.revisionId
		|| identity.registration.actionModelDigest !== modelDigest) throw new Error('Candidate runtime unavailable')`
		: `const candidate = parseZeropsCandidateIdentity(options.candidate)
	const enrollment = parseZeropsCandidateEnrollment(options.enrollment)
	parseZeropsCandidateKernel(kernel)
	const { sourceIdentity: _source, sourceDescriptorSha256: _descriptor, trustedVersionId: _trustedVersion, generatedVersionId: _generatedVersion, ...placement } = candidate
	if (!candidatePlacement || canonicalJson(placement) !== canonicalJson(candidatePlacement)
		|| enrollment.registrationId !== dataIamRegistrationId || enrollment.appId !== binding.appId
		|| enrollment.env !== binding.environment || enrollment.datasetId !== binding.datasetId || enrollment.revisionId !== binding.revisionId
		|| enrollment.actionId !== health.actionId || enrollment.constraintsDigest !== binding.constraintsDigest
		|| enrollment.actionModelDigest !== modelDigest) throw new Error('Candidate runtime unavailable')`
	const inspection = provider === 'cloudflare'
		? `async inspectRegistration(signal) {
			signal.throwIfAborted()
			const current = await options.inspectRegistration(signal)
			if (canonicalJson({ ...current }) !== canonicalJson({ revision: binding.revisionId, datasetId: binding.datasetId,
				actionModelDigest: modelDigest, iamGeneration: identity.registration.iamGeneration, enabled: true })) throw new Error('Candidate registration unavailable')
			signal.throwIfAborted()
			return current
		}`
		: `async inspectEnrollment(signal) {
			signal.throwIfAborted()
			const current = parseZeropsCandidateEnrollment(await options.inspectEnrollment(signal))
			if (canonicalJson({ ...current }) !== canonicalJson({ ...enrollment })) throw new Error('Candidate enrollment unavailable')
			signal.throwIfAborted()
			return current
		}`
	return {
		path: '.fabrika/runtime/candidate-probe.ts',
		content: `${imports}
import { PROXY_TOKEN_HEADER } from '@fabrika/auth'
import { querySchema } from '@fabrika/data-contract'
import type { DataRequest, JsonObject, Query } from '@fabrika/data-contract'
import { canonicalJson, createTrustedCandidateHealthFrontdoor } from '@fabrika/data-core'
import type { DataService, GeneratedRuntime, SourceVerifier } from '@fabrika/data-core'
import { binding, definition, routes, audience, allowedOrigins${
			provider === 'zerops' ? ', candidatePlacement, dataIamRegistrationId' : ''
		} } from './config'

export interface CandidateProbeOptions {
	${options}
	sourceJwt(signal: AbortSignal): Promise<string>
	health: { path: string; actionId: string; input: JsonObject; query: Query }
}
export function createCandidateDataHealth(service: DataService) {
	const active = new Map<string, { query: string; completed: boolean }>()
	return {
		async execute(request: DataRequest) {
			const result = await service.execute(request)
			const observation = active.get(request.capability)
			if (observation && request.command.type === 'query' && result.type === 'query'
				&& canonicalJson(request.command.query) === observation.query) observation.completed = true
			return result
		},
		async observe(capability: string, query: Query, invoke: () => Promise<Response>) {
			const observation = { query: canonicalJson(querySchema.parse(query)), completed: false }
			if (active.has(capability)) throw new Error('Candidate invocation unavailable')
			active.set(capability, observation)
			try {
				const response = await invoke()
				if (!observation.completed) throw new Error('Generated data health unavailable')
				return response
			} finally { active.delete(capability) }
		},
	}
}
export async function createTrustedCandidateRuntimeProbe(service: DataService, runtime: GeneratedRuntime, verifier: SourceVerifier, options: CandidateProbeOptions, dataHealth: ReturnType<typeof createCandidateDataHealth>): Promise<${
			provider === 'cloudflare' ? 'NativeCandidateRuntimeProbe' : 'ZeropsCandidateRuntimeProbe'
		}> {
	const kernel = structuredClone(options.kernel)
	const health = structuredClone(options.health)
	const route = routes.find(route => route.path === health.path && route.method === 'GET' && route.actionId === health.actionId)
	const action = definition.actions.find(action => action.id === health.actionId)
	const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(definition)))
	const modelDigest = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
	${validate}
	if (!route || action?.mode !== 'read'
		|| canonicalJson({ ...kernel }) !== canonicalJson({ datasetId: binding.datasetId, revisionId: binding.revisionId,
			generation: binding.generation, executionFence: binding.executionFence, definitionDigest: modelDigest })) throw new Error('Candidate runtime unavailable')
	return {
		${inspection},
		async runReadOnlyHealth(challenge, signal) {
			if (!/^[a-f0-9-]{36}$/.test(challenge)) throw new Error('Candidate challenge unavailable')
			const sourceJwt = await options.sourceJwt(signal)
			let generatedHealthy = false
			let kernelHealthy = false
			const frontdoor = createTrustedCandidateHealthFrontdoor({ definition, routes: [route], sourceApp: binding.appId, sourceAudience: audience,
				allowedOrigins, verifier, dataService: service, runtime: { async invoke(input) {
					const response = await dataHealth.observe(input.invocation.capability, health.query, () => runtime.invoke(input))
					if (response.status < 200 || response.status >= 300) throw new Error('Generated health unavailable')
					generatedHealthy = true
					kernelHealthy = true
					return response
				} } })
			const url = new URL(health.path, 'https://candidate.invalid')
			url.searchParams.set('input', JSON.stringify(health.input))
			const response = await frontdoor.fetch(new Request(url, { headers: { [PROXY_TOKEN_HEADER]: sourceJwt }, signal }))
			await response.arrayBuffer()
			if (response.status < 200 || response.status >= 300 || !generatedHealthy || !kernelHealthy || signal.aborted) throw new Error('Candidate health unavailable')
			return { challenge, proof: ${provider === 'cloudflare' ? 'proofFor(identity)' : 'zeropsCandidateProof(candidate, kernel, enrollment)'}, kernel }
		},
	}
}
`,
	}
}
