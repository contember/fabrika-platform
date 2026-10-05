import { expect, test } from 'bun:test'
import {
	createZeropsCandidateProbeHandler,
	createZeropsCandidateVerifier,
	ZEROPS_CANDIDATE_PROBE_PATH,
	type ZeropsCandidateEnrollment,
	type ZeropsCandidateIdentity,
	type ZeropsCandidateKernel,
} from '../candidate-verifier'
import type { ZeropsRuntimePlacementState } from '../namespace/runtime-placement'
import { planZeropsRuntimePlacement, zeropsRuntimePlacementSourceIdentity } from '../runtime-placement'
import { allocation, binding, manifest } from './runtime-placement-fixture'

const kernel: ZeropsCandidateKernel = {
	datasetId: 'dataset1',
	revisionId: binding.runtimeRoles.revisionId,
	generation: 'b'.repeat(64),
	executionFence: 1,
	definitionDigest: 'c'.repeat(64),
}
const enrollment: ZeropsCandidateEnrollment = {
	registrationId: 'registration1',
	appId: binding.appId,
	env: binding.env,
	datasetId: kernel.datasetId,
	revisionId: kernel.revisionId,
	actionId: 'read1',
	constraintsDigest: 'd'.repeat(64),
	actionModelDigest: kernel.definitionDigest,
	iamGeneration: 'e'.repeat(64),
	enabled: true,
}
const state: ZeropsRuntimePlacementState = {
	attemptId: 'attempt1',
	trustedProjectId: binding.trustedProjectId,
	executionProjectId: binding.executionProjectId,
	trustedServiceId: allocation.trustedServiceId,
	postgresServiceId: allocation.postgresServiceId,
	generatedServiceId: allocation.generatedServiceId,
	trustedVersionId: 'trusted-version',
	generatedVersionId: 'generated-version',
	processIds: [],
	userDataProcesses: [],
}
const candidate: ZeropsCandidateIdentity = {
	appId: binding.appId,
	env: binding.env,
	repository: binding.repository,
	sourceIdentity: zeropsRuntimePlacementSourceIdentity(binding),
	sourceDescriptorSha256: binding.sourceDescriptorSha256,
	allocationSha256: binding.runtimeRoles.allocationSha256,
	trustedProjectId: state.trustedProjectId,
	executionProjectId: state.executionProjectId,
	trustedServiceId: state.trustedServiceId,
	postgresServiceId: state.postgresServiceId,
	generatedServiceId: state.generatedServiceId,
	trustedHostname: binding.runtimeRoles.trusted,
	generatedHostname: binding.runtimeRoles.generated,
	trustedVersionId: state.trustedVersionId,
	generatedVersionId: state.generatedVersionId,
}

const cases = [
	{ name: '4096 ASCII bytes', key: 'k'.repeat(4096), accepted: true },
	{ name: '4097 ASCII bytes', key: 'k'.repeat(4097), accepted: false },
	{ name: '4096 multibyte UTF-8 bytes', key: 'é'.repeat(2048), accepted: true },
	{ name: '4097 multibyte UTF-8 bytes', key: `${'é'.repeat(2048)}k`, accepted: false },
	{ name: '32 multibyte UTF-8 bytes', key: 'é'.repeat(16), accepted: true },
	{ name: '31 UTF-8 bytes', key: `${'é'.repeat(15)}k`, accepted: false },
	{ name: 'empty key', key: '', accepted: false },
]

for (const entry of cases) {
	test(`candidate verifier validates ${entry.name} before live verification`, async () => {
		let nativeReads = 0
		const verifier = createZeropsCandidateVerifier({
			api: {
				getService: async () => {
					nativeReads++
					throw new Error('stop after credential admission')
				},
				getAppVersion: async () => {
					throw new Error('unexpected version read')
				},
			},
			privateProbeHttp: {
				projectId: binding.trustedProjectId,
				key: entry.key,
				fetch: async () => {
					throw new Error('unexpected HTTP request')
				},
			},
			resolveRegistration: async () => ({ placement: binding, kernel, enrollment }),
		})
		await expect(verifier.verifyCandidate({ plan: planZeropsRuntimePlacement(manifest, binding), state, signal: new AbortController().signal }))
			.rejects.toThrow('candidate verification refused')
		expect(nativeReads).toBe(entry.accepted ? 1 : 0)
	})

	test(`candidate probe handler authenticates ${entry.name} before database access`, async () => {
		let databaseReads = 0
		const handler = createZeropsCandidateProbeHandler({
			privateProbeHttp: { key: entry.key },
			candidate,
			kernel,
			enrollment,
			database: {
				prepare: () => ({
					bind: () => ({
						first: async () => {
							databaseReads++
							return null
						},
					}),
				}),
			},
			runtime: {
				inspectEnrollment: async () => {
					throw new Error('unexpected enrollment read')
				},
				runReadOnlyHealth: async () => {
					throw new Error('unexpected health call')
				},
			},
		})
		const response = await handler.fetch(
			new Request(`http://${candidate.trustedHostname}:8080${ZEROPS_CANDIDATE_PROBE_PATH}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', 'x-fabrika-rollout-key': entry.key },
				body: JSON.stringify({ candidate, kernel, enrollment, challenge: crypto.randomUUID() }),
			}),
		)
		expect(response.status).toBe(404)
		expect(databaseReads).toBe(entry.accepted ? 1 : 0)
	})
}
