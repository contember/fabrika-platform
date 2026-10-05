import { jsonValueSchema } from '@fabrika/data-contract'
import { canonicalJson } from '@fabrika/data-core'
import {
	decodeZeropsTrustedStartupManifest,
	parseZeropsCompiledCandidateProbe,
	parseZeropsRuntimeVersionAssignment,
	parseZeropsTrustedStartupManifest,
	ZEROPS_TRUSTED_STARTUP_MANIFEST_MAX_BYTES,
	ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH,
} from '@fabrika/provider-zerops/trusted-startup'
import type { ZeropsRuntimeVersionAssignment, ZeropsTrustedStartupManifest } from '@fabrika/provider-zerops/trusted-startup'
import { expect, test } from 'bun:test'
import { finalizeZeropsRuntimePreviewPlacement } from '../runtime-placement'
import { allocation, binding, roles } from './runtime-placement-fixture'

const datasetId = '00000000-0000-4000-8000-000000000001'
const actionId = '00000000-0000-4000-8000-000000000002'
const assignment: ZeropsRuntimeVersionAssignment = {
	attemptId: 'placement-attempt',
	placement: binding,
	trustedVersionId: 'actual-trusted-code-version',
	generatedVersionId: 'actual-generated-code-version',
}
const manifest: ZeropsTrustedStartupManifest = {
	formatVersion: 1,
	attemptId: assignment.attemptId,
	candidate: {
		appId: binding.appId,
		env: binding.env,
		repository: binding.repository,
		sourceIdentity: { kind: 'published', commitSha: binding.commitSha },
		sourceDescriptorSha256: binding.sourceDescriptorSha256,
		allocationSha256: roles.allocationSha256,
		trustedProjectId: binding.trustedProjectId,
		executionProjectId: binding.executionProjectId,
		trustedServiceId: allocation.trustedServiceId,
		postgresServiceId: allocation.postgresServiceId,
		generatedServiceId: allocation.generatedServiceId,
		trustedHostname: roles.trusted,
		generatedHostname: roles.generated,
		trustedVersionId: assignment.trustedVersionId,
		generatedVersionId: assignment.generatedVersionId,
	},
	kernel: { datasetId, revisionId: roles.revisionId, generation: 'a'.repeat(64), executionFence: 1, definitionDigest: 'b'.repeat(64) },
	enrollment: {
		registrationId: 'data-registration',
		appId: binding.appId,
		env: binding.env,
		datasetId,
		revisionId: roles.revisionId,
		actionId,
		constraintsDigest: 'c'.repeat(64),
		actionModelDigest: 'b'.repeat(64),
		iamGeneration: 'd'.repeat(64),
		enabled: true,
	},
	inspection: {
		registrationId: 'operator-private-inspection-reader',
		input: {
			dataRegistrationId: 'data-registration',
			publishedSource: { sourceBindingId: 'original-source-binding', registrationSha256: 'e'.repeat(64) },
			target: { appId: binding.appId, environment: binding.env, datasetId, revisionId: roles.revisionId, actionId, constraintsDigest: 'c'.repeat(64) },
			source: { app: binding.appId, audience: binding.appId },
		},
	},
	health: {
		path: '/read',
		actionId,
		input: {},
		query: { entityId: datasetId, fields: [], where: { all: [] }, orderBy: [], page: { limit: 25, cursor: null }, count: false, relations: [] },
	},
}

test('canonical manifest and sealed probe metadata share exact identities without importing credential fields', () => {
	expect(ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH).toBe('.fabrika/installed-candidate.json')
	expect(parseZeropsTrustedStartupManifest(manifest)).toEqual(manifest)
	expect(decodeZeropsTrustedStartupManifest(canonicalJson(jsonValueSchema.parse(manifest)))).toEqual(manifest)
	const probe = { inspectionInput: manifest.inspection.input, health: manifest.health }
	expect(parseZeropsCompiledCandidateProbe(probe)).toEqual(probe)
	expect(() => parseZeropsCompiledCandidateProbe({ ...probe, health: { ...probe.health, actionId: 'different-action' } })).toThrow()
	expect(() => parseZeropsCompiledCandidateProbe({ ...probe, secret: 'key' })).toThrow()
})

test('manifest rejects absent, mixed-schema, secret-bearing and mismatched runtime authority coordinates', () => {
	for (
		const invalid of [
			{ ...manifest, formatVersion: 2 },
			{ ...manifest, attemptId: '' },
			{ ...manifest, probe: { inspectionInput: manifest.inspection.input, health: manifest.health } },
			{ ...manifest, FABRIKA_PROBE_SOURCE_KEY: 'credential' },
			{
				...manifest,
				candidate: {
					...manifest.candidate,
					sourceIdentity: { kind: 'preview', revisionId: 'foreign-revision', compilationDigest: 'a'.repeat(64), preparedArtifactSha256: 'b'.repeat(64) },
				},
			},
			{ ...manifest, candidate: { ...manifest.candidate, sourceDescriptorSha256: 'bad-digest' } },
			{ ...manifest, candidate: { ...manifest.candidate, trustedVersionId: manifest.candidate.generatedVersionId } },
			{ ...manifest, kernel: { ...manifest.kernel, datasetId: 'foreign-dataset' } },
			{ ...manifest, kernel: { ...manifest.kernel, definitionDigest: 'f'.repeat(64) } },
			{ ...manifest, enrollment: { ...manifest.enrollment, env: 'foreign-environment' } },
			{ ...manifest, enrollment: { ...manifest.enrollment, enabled: false } },
			{ ...manifest, inspection: { ...manifest.inspection, registrationId: '' } },
			{ ...manifest, inspection: { ...manifest.inspection, secret: 'credential' } },
			{ ...manifest, inspection: { ...manifest.inspection, input: { ...manifest.inspection.input, dataRegistrationId: 'other-registration' } } },
			{
				...manifest,
				inspection: {
					...manifest.inspection,
					input: { ...manifest.inspection.input, target: { ...manifest.inspection.input.target, constraintsDigest: 'f'.repeat(64) } },
				},
			},
			{
				...manifest,
				inspection: { ...manifest.inspection, input: { ...manifest.inspection.input, source: { app: binding.appId, audience: 'foreign-audience' } } },
			},
			{ ...manifest, health: { ...manifest.health, actionId: 'other-action' } },
			{ ...manifest, health: { ...manifest.health, path: 'https://foreign.example/read' } },
			{ ...manifest, health: { ...manifest.health, path: '//foreign.example/read' } },
			{ ...manifest, health: { ...manifest.health, path: '/read?token=credential' } },
			{ ...manifest, health: { ...manifest.health, query: { ...manifest.health.query, page: { limit: 0, cursor: null } } } },
		]
	) expect(() => parseZeropsTrustedStartupManifest(invalid)).toThrow()
	expect(() => decodeZeropsTrustedStartupManifest('{')).toThrow()
})

test('manifest enforces the exact UTF-8 and canonical JSON boundary before adoption', () => {
	const empty = { ...manifest, health: { ...manifest.health, input: { padding: '' } } }
	const overhead = new TextEncoder().encode(canonicalJson(jsonValueSchema.parse(empty))).byteLength
	const exact = { ...empty, health: { ...empty.health, input: { padding: 'x'.repeat(ZEROPS_TRUSTED_STARTUP_MANIFEST_MAX_BYTES - overhead) } } }
	const encoded = canonicalJson(jsonValueSchema.parse(exact))
	expect(new TextEncoder().encode(encoded).byteLength).toBe(ZEROPS_TRUSTED_STARTUP_MANIFEST_MAX_BYTES)
	expect(parseZeropsTrustedStartupManifest(exact)).toEqual(exact)
	expect(decodeZeropsTrustedStartupManifest(encoded)).toEqual(exact)
	expect(() => decodeZeropsTrustedStartupManifest(`${encoded} `)).toThrow()
	expect(() => parseZeropsTrustedStartupManifest({ ...empty, health: { ...empty.health, input: { padding: '€'.repeat(22_000) } } })).toThrow()
	const { limit: _limit, ...page } = exact.health.query.page
	const unnormalized = { ...exact, health: { ...exact.health, query: { ...exact.health.query, page } } }
	const unnormalizedBytes = new TextEncoder().encode(canonicalJson(jsonValueSchema.parse(unnormalized))).byteLength
	const exceedsAfterNormalization = {
		...unnormalized,
		health: {
			...unnormalized.health,
			input: { padding: `${exact.health.input.padding}${'x'.repeat(ZEROPS_TRUSTED_STARTUP_MANIFEST_MAX_BYTES - unnormalizedBytes)}` },
		},
	}
	expect(new TextEncoder().encode(canonicalJson(jsonValueSchema.parse(exceedsAfterNormalization))).byteLength)
		.toBe(ZEROPS_TRUSTED_STARTUP_MANIFEST_MAX_BYTES)
	expect(() => parseZeropsTrustedStartupManifest(exceedsAfterNormalization)).toThrow()
})

test('actual version assignment retains exact original allocation and source and rejects empty/bootstrap/foreign coordinates', () => {
	expect(parseZeropsRuntimeVersionAssignment(assignment)).toEqual(assignment)
	const placement = finalizeZeropsRuntimePreviewPlacement(allocation, {
		sourceIdentity: { kind: 'preview', revisionId: roles.revisionId, compilationDigest: 'a'.repeat(64), preparedArtifactSha256: 'b'.repeat(64) },
		sourceDescriptorSha256: binding.sourceDescriptorSha256,
	})
	expect(parseZeropsRuntimeVersionAssignment({ ...assignment, placement }).placement).toEqual(placement)
	for (
		const invalid of [
			{ ...assignment, attemptId: '' },
			{ ...assignment, role: 'trusted' },
			{ ...assignment, trustedVersionId: '' },
			{ ...assignment, generatedVersionId: assignment.trustedVersionId },
			{ ...assignment, trustedVersionId: allocation.trustedEmptyVersionId },
			{ ...assignment, generatedVersionId: allocation.bootstrapVersionId },
			{ ...assignment, placement: { ...binding, appId: 'foreign-app' } },
			{ ...assignment, placement: { ...binding, repository: { ...binding.repository, owner: 'foreign-owner' } } },
			{ ...assignment, placement: { ...binding, runtimeRoles: { ...roles, allocationSha256: 'f'.repeat(64) } } },
			{ ...assignment, placement: { ...binding, trustedProjectId: 'foreign-project' } },
			{ ...assignment, placement: { ...placement, sourceIdentity: { ...placement.sourceIdentity, revisionId: 'foreign-revision' } } },
		]
	) expect(() => parseZeropsRuntimeVersionAssignment(invalid)).toThrow()
})

test('the canonical startup module bundles for browser consumers through existing public contracts', async () => {
	const bundle = await Bun.build({ entrypoints: [`${import.meta.dir}/../trusted-startup.ts`], target: 'browser' })
	expect(bundle.success).toBe(true)
	expect(bundle.logs).toEqual([])
})
