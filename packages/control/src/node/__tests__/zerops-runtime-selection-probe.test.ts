import {
	createZeropsApi,
	parseZeropsCandidateIdentity,
	type ZeropsCandidateEnrollment,
	type ZeropsCandidateKernel,
	zeropsCandidateProof,
} from '@fabrika/provider-zerops'
import { HttpZeropsPreparedArtifactClient } from '@fabrika/source-zerops/prepared-transport'
import { createHttpZeropsSourceProbeBridge, ZEROPS_SOURCE_PROBE_RELAY_PATH } from '@fabrika/source-zerops/probe-relay'
import { afterEach, expect, test } from 'bun:test'
import { z } from 'zod'
import { binding, manifest } from '../../../../provider-zerops/src/__tests__/runtime-placement-fixture'
import { type ZeropsRuntimeSelectionCandidate, zeropsSelectionDigest } from '../zerops-runtime-selection'
import { createZeropsSelectionCandidateProbe } from '../zerops-runtime-selection-probe'

const candidate: ZeropsRuntimeSelectionCandidate = {
	placement: binding,
	trustedVersionId: 'trusted-code',
	generatedVersionId: 'generated-code',
	datasetId: 'dataset1',
	generation: 'a'.repeat(64),
	sourceGeneration: 'b'.repeat(64),
	executionFence: 1,
	definitionSha256: 'c'.repeat(64),
	migrationSha256: 'd'.repeat(64),
}
const kernel: ZeropsCandidateKernel = {
	datasetId: candidate.datasetId,
	revisionId: binding.runtimeRoles.revisionId,
	generation: candidate.generation,
	executionFence: candidate.executionFence,
	definitionDigest: candidate.definitionSha256,
}
const enrollment: ZeropsCandidateEnrollment = {
	registrationId: 'registration1',
	appId: binding.appId,
	env: binding.env,
	datasetId: candidate.datasetId,
	revisionId: kernel.revisionId,
	actionId: 'read-preview',
	constraintsDigest: 'e'.repeat(64),
	actionModelDigest: kernel.definitionDigest,
	iamGeneration: 'f'.repeat(64),
	enabled: true,
}
const disposers: (() => void)[] = []
afterEach(() => {
	for (const dispose of disposers.splice(0)) dispose()
})

function fixture() {
	let nativeReads = 0, privateCalls = 0, drift = false, recordedDrift = false, responseDrift = false
	let foreignSource = false, sourceVersionDrift = false, envelopeDrift = false, sourceDriftAfterHealth = false
	const sourceServiceId = 'private-source-service', sourceVersionId = 'private-source-version'
	const relayKey = 'private-relay-key-not-native-not-source-not-probe-123456789'
	const candidateProbeKey = 'private-probe-key-not-native-not-source-123456789'
	const challenges: string[] = []
	const native = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch(request) {
			nativeReads++
			expect(request.headers.get('authorization')).toBe('Bearer private-native-token')
			const path = new URL(request.url).pathname
			if (path.endsWith(sourceServiceId) || path.endsWith(sourceVersionId)) {
				return Response.json(
					path.startsWith('/app-version/')
						? {
							id: sourceVersionId,
							serviceStackId: sourceServiceId,
							projectId: binding.trustedProjectId,
							status: sourceVersionDrift ? 'BACKUP' : 'ACTIVE',
						}
						: {
							id: sourceServiceId,
							name: 'privatesource',
							projectId: foreignSource ? 'foreign-project' : binding.trustedProjectId,
							status: 'ACTIVE',
							activeAppVersion: { id: sourceVersionId },
							subdomainAccess: false,
						},
				)
			}
			const trusted = path.includes(binding.allocation.trustedServiceId) || path.includes(candidate.trustedVersionId)
			const serviceId = trusted ? binding.allocation.trustedServiceId : binding.allocation.generatedServiceId
			const projectId = trusted ? binding.trustedProjectId : binding.executionProjectId
			const versionId = trusted ? candidate.trustedVersionId : candidate.generatedVersionId
			return Response.json(
				path.startsWith('/app-version/')
					? { id: versionId, serviceStackId: serviceId, projectId, status: drift ? 'BACKUP' : 'ACTIVE' }
					: {
						id: serviceId,
						name: trusted ? binding.runtimeRoles.trusted : binding.runtimeRoles.generated,
						projectId,
						status: 'ACTIVE',
						activeAppVersion: { id: versionId },
						subdomainAccess: !trusted,
					},
			)
		},
	})
	disposers.push(() => native.stop(true))
	const api = createZeropsApi({ token: 'private-native-token', baseUrl: native.url.origin })
	const state = {
		attemptId: 'attempt1',
		trustedProjectId: binding.trustedProjectId,
		executionProjectId: binding.executionProjectId,
		trustedServiceId: binding.allocation.trustedServiceId,
		generatedServiceId: binding.allocation.generatedServiceId,
		postgresServiceId: binding.allocation.postgresServiceId,
		trustedVersionId: candidate.trustedVersionId,
		generatedVersionId: candidate.generatedVersionId,
		processIds: [],
		userDataProcesses: [],
	}
	const source = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		async fetch(request) {
			const path = new URL(request.url).pathname
			if (path === ZEROPS_SOURCE_PROBE_RELAY_PATH) {
				privateCalls++
				expect(request.headers.get('authorization')).toBe(`Bearer ${relayKey}`)
				expect(request.headers.get('x-fabrika-rollout-key')).toBeNull()
				const body = z.object({ candidate: z.unknown(), kernel: z.unknown(), enrollment: z.unknown(), challenge: z.string().uuid() }).strict().parse(
					await request.json(),
				)
				challenges.push(body.challenge)
				const identity = parseZeropsCandidateIdentity(body.candidate)
				if (responseDrift) drift = true
				if (sourceDriftAfterHealth) sourceVersionDrift = true
				return Response.json({
					sourceServiceId: envelopeDrift ? 'foreign-source' : sourceServiceId,
					projectId: binding.trustedProjectId,
					receipt: { ...body, proof: zeropsCandidateProof(identity, kernel, enrollment) },
				})
			}
			expect(request.headers.get('authorization')).toBe('Bearer private-prepared-source-key-not-native-not-probe-123456789')
			const body: unknown = await request.json()
			if (path.endsWith('/candidate') || path.endsWith('/probe-input')) {
				expect(body).toEqual({
					appId: binding.appId,
					env: binding.env,
					revisionId: kernel.revisionId,
					sourceGeneration: candidate.sourceGeneration,
					migrationSha256: candidate.migrationSha256,
				})
				return Response.json(
					path.endsWith('/candidate')
						? recordedDrift ? { ...candidate, datasetId: 'different-dataset' } : candidate
						: { placement: binding, manifest, state },
				)
			}
			if (path.endsWith('/probe-registration')) {
				expect(body).toEqual({
					sourceIdentity: { kind: 'published', commitSha: binding.commitSha },
					allocationSha256: binding.runtimeRoles.allocationSha256,
					state,
				})
				return Response.json({ placement: binding, kernel, enrollment })
			}
			return Response.json({ error: { code: 'refused' } }, { status: 400 })
		},
	})
	disposers.push(() => source.stop(true))
	const probe = createZeropsSelectionCandidateProbe({
		api,
		privateProbeHttp: createHttpZeropsSourceProbeBridge({
			api,
			baseUrl: source.url.origin,
			projectId: binding.trustedProjectId,
			sourceServiceId,
			relayKey,
			candidateProbeKey,
		}),
		registry: new HttpZeropsPreparedArtifactClient({
			baseUrl: source.url.origin,
			provisioningKey: 'private-prepared-source-key-not-native-not-probe-123456789',
		}),
	})
	return {
		probe,
		nativeReads: () => nativeReads,
		privateCalls: () => privateCalls,
		challenges,
		driftNative: () => {
			drift = true
		},
		driftCustody: () => {
			recordedDrift = true
		},
		driftAfterHealth: () => {
			responseDrift = true
		},
		foreignSource: () => {
			foreignSource = true
		},
		driftSourceVersion: () => {
			sourceVersionDrift = true
		},
		driftSourceEnvelope: () => {
			envelopeDrift = true
		},
		driftSourceAfterHealth: () => {
			sourceDriftAfterHealth = true
		},
	}
}

const input = () =>
	({
		candidate,
		candidateSha256: zeropsSelectionDigest(JSON.stringify(candidate)),
		maxCalls: 32,
		signal: new AbortController().signal,
	}) satisfies Parameters<ReturnType<typeof createZeropsSelectionCandidateProbe>>[0]

test('selection probe adapter composes actual native verifier, Source client and relay bridge over native/Source HTTP mocks', async () => {
	const f = fixture()
	expect((await f.probe(input())).state).toBe('healthy')
	expect((await f.probe(input())).state).toBe('healthy')
	expect(f.nativeReads()).toBe(24)
	expect(f.privateCalls()).toBe(2)
	expect(new Set(f.challenges).size).toBe(2)
})

test('selection probe refuses foreign Source deployment or non-ACTIVE Source version before dispatching to the relay', async () => {
	const foreign = fixture()
	foreign.foreignSource()
	expect((await foreign.probe(input())).state).toBe('unknown')
	expect(foreign.privateCalls()).toBe(0)
	const inactive = fixture()
	inactive.driftSourceVersion()
	expect((await inactive.probe(input())).state).toBe('unknown')
	expect(inactive.privateCalls()).toBe(0)
})

test('selection probe refuses a relay envelope from a different Source service', async () => {
	const f = fixture()
	f.driftSourceEnvelope()
	expect((await f.probe(input())).state).toBe('unknown')
	expect(f.privateCalls()).toBe(1)
})

test('selection probe refuses Source version drift after the relay returns a valid candidate receipt', async () => {
	const f = fixture()
	f.driftSourceAfterHealth()
	expect((await f.probe(input())).state).toBe('unknown')
	expect(f.privateCalls()).toBe(1)
})

test('selection probe refuses Source-custody drift before native/private health calls', async () => {
	const f = fixture()
	f.driftCustody()
	expect((await f.probe(input())).state).toBe('unknown')
	expect(f.nativeReads()).toBe(0)
	expect(f.privateCalls()).toBe(0)
})

test('selection probe refuses exact-version drift before and after private health', async () => {
	const before = fixture()
	before.driftNative()
	expect((await before.probe(input())).state).toBe('unknown')
	expect(before.privateCalls()).toBe(0)
	const after = fixture()
	after.driftAfterHealth()
	expect((await after.probe(input())).state).toBe('unknown')
	expect(after.privateCalls()).toBe(1)
})
