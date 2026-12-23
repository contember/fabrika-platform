// What the Google Cloud provider persists through Control: each codec round-trips its value, refuses a field it does not
// know and a value of another form without quoting it, and stays under Control's 16 KiB.

import { authoredAppProvider, decodeEnvelope, type JsonValue, MAX_PROVIDER_STATE_BYTES, type ProviderCodec } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import {
	defineApp,
	GCP_APP_ARTIFACT_VERSION,
	GCP_APP_ID_MAX,
	GCP_PROVIDER,
	type GcpAppArtifact,
	gcpAppArtifactCodec,
	type GcpAppTarget,
	gcpAppTargetCodec,
	type GcpNamespaceTarget,
	gcpNamespaceTargetCodec,
	type GcpRunCheckpoint,
	gcpRunCheckpointCodec,
	isGcpAppConfig,
} from '..'

const target: GcpAppTarget = { projectId: 'fabrika-prod', region: 'europe-west3', cluster: 'fabrika', repository: 'fabrika-apps' }
const artifact: GcpAppArtifact = { contractDigest: `sha256:${'a'.repeat(64)}`, healthPath: '/healthz' }
const namespace: GcpNamespaceTarget = {
	projectId: 'fabrika-prod',
	region: 'europe-west3',
	cluster: 'fabrika',
	kubernetesNamespace: 'ns-acme-prod',
	sizing: 'cheap',
	proxyRepository: 'example/platform',
	proxyCommitSha: 'd'.repeat(40),
}
const token = '11111111-2222-4333-8444-555555555555'
const buildId = '0accec26-d6de-4757-8e74-d080f38eaaab'
const proxyBuild = { proxyBuildToken: token, proxyBuildInputs: '1'.repeat(64), proxyBuildId: buildId }
const proxyImage = { proxyImageDigest: `sha256:${'2'.repeat(64)}`, proxyImageInputs: '3'.repeat(64) }
const checkpoint: GcpRunCheckpoint = {
	buildToken: token,
	buildId,
	migrationRequested: true,
	rolloutRequested: true,
	previousRevision: '7',
	generation: 12,
}

/** The message a decode of `payload` fails with. */
function refused<T>(codec: ProviderCodec<T>, value: object): string {
	// As Control would hand it over: JSON text read back.
	const payload: JsonValue = JSON.parse(JSON.stringify(value))
	try {
		codec.decode(payload)
	} catch (error) {
		return error instanceof Error ? error.message : ''
	}
	throw new Error('the payload was not refused')
}

/** Encodes `value`, decodes it from a JSON round trip, and answers both. */
function roundTrip<T>(codec: ProviderCodec<T>, value: T): { readonly decoded: T; readonly json: unknown } {
	const payload = codec.encode(value)
	const json: unknown = JSON.parse(JSON.stringify(payload))
	return { decoded: decodeEnvelope('state', GCP_PROVIDER, { provider: GCP_PROVIDER, version: codec.version, payload }, codec), json }
}

describe('the Google Cloud codecs', () => {
	test('each value round-trips through its envelope as it is', () => {
		expect(roundTrip(gcpAppTargetCodec, target)).toEqual({ decoded: target, json: target })
		expect(roundTrip(gcpAppArtifactCodec, artifact)).toEqual({ decoded: artifact, json: artifact })
		expect(roundTrip(gcpNamespaceTargetCodec, namespace)).toEqual({ decoded: namespace, json: namespace })
		expect(roundTrip(gcpRunCheckpointCodec, checkpoint)).toEqual({ decoded: checkpoint, json: checkpoint })
	})

	test("an envelope of another provider's is not read", () => {
		const payload = gcpAppTargetCodec.encode(target)
		expect(() => decodeEnvelope('target', GCP_PROVIDER, { provider: 'azure', version: 1, payload }, gcpAppTargetCodec)).toThrow('azure')
	})

	test('a checkpoint grows field by field from the empty one, and an absent field is not written', () => {
		expect(gcpRunCheckpointCodec.encode({})).toEqual({})
		expect(gcpRunCheckpointCodec.decode({ buildToken: token })).toEqual({ buildToken: token })
		expect(gcpRunCheckpointCodec.encode({ buildToken: token, buildId })).toEqual({ buildToken: token, buildId })
		// An environment's first rollout has no revision to revert to.
		expect(gcpRunCheckpointCodec.decode({ buildToken: token, buildId, rolloutRequested: true, generation: 1 })).toEqual({
			buildToken: token,
			buildId,
			rolloutRequested: true,
			generation: 1,
		})
	})

	test('an id Google or Kubernetes answered is never recorded without the marker written before its call', () => {
		expect(refused(gcpRunCheckpointCodec, { buildId })).toContain('(buildToken)')
		// The Job and the Deployment run the image by its digest, known once the build is: neither is requested before.
		expect(refused(gcpRunCheckpointCodec, { migrationRequested: true })).toContain('(buildId)')
		expect(refused(gcpRunCheckpointCodec, { buildToken: token, migrationRequested: true })).toContain('(buildId)')
		expect(refused(gcpRunCheckpointCodec, { rolloutRequested: true })).toContain('(buildId)')
		expect(refused(gcpRunCheckpointCodec, { buildToken: token, rolloutRequested: true })).toContain('(buildId)')
		expect(refused(gcpRunCheckpointCodec, { buildToken: token, buildId, generation: 3 })).toContain('(rolloutRequested)')
		expect(refused(gcpRunCheckpointCodec, { buildToken: token, buildId, previousRevision: '2' })).toContain('(rolloutRequested)')
		expect(refused(gcpRunCheckpointCodec, { migrationRequested: false })).toContain('(migrationRequested)')
		// The migration Job's name is derived from the token, never stored.
		expect(refused(gcpRunCheckpointCodec, { buildToken: token, jobName: 'm5-notes-prod-11111111' })).toContain('(jobName)')
	})

	test("a namespace's proxy build is recorded token first, and its image with what it was built from", () => {
		const recorded: GcpNamespaceTarget = { ...namespace, ...proxyBuild, ...proxyImage }
		expect(roundTrip(gcpNamespaceTargetCodec, recorded)).toEqual({ decoded: recorded, json: recorded })
		const { proxyBuildToken, proxyBuildInputs, proxyBuildId } = proxyBuild
		expect(refused(gcpNamespaceTargetCodec, { ...namespace, proxyBuildId })).toContain('(proxyBuildToken)')
		expect(refused(gcpNamespaceTargetCodec, { ...namespace, proxyBuildToken })).toContain('(proxyBuildInputs)')
		expect(refused(gcpNamespaceTargetCodec, { ...namespace, proxyBuildInputs })).toContain('(proxyBuildInputs)')
		expect(refused(gcpNamespaceTargetCodec, { ...namespace, proxyImageDigest: proxyImage.proxyImageDigest })).toContain('(proxyImageInputs)')
	})

	test('an unknown field is refused, not dropped, and its value is not quoted', () => {
		const message = refused(gcpAppTargetCodec, { ...target, serviceAccountKey: 'must-not-be-stored' })
		expect(message).toBe('the Google Cloud target is not one this provider reads (serviceAccountKey)')
		// An environment's own resources are derived, never registered: a target naming one is refused. Nor is the
		// Kubernetes namespace, which is its Fabrika namespace's.
		for (const field of ['deployment', 'service', 'job', 'image', 'kubernetesNamespace']) {
			expect(refused(gcpAppTargetCodec, { ...target, [field]: 'other' })).toContain(`(${field})`)
		}
		expect(refused(gcpRunCheckpointCodec, { buildToken: token, runId: 'cf1' })).toContain('(runId)')
		expect(refused(gcpNamespaceTargetCodec, { ...namespace, managedEnvironment: 'azure' })).toContain('(managedEnvironment)')
	})

	test("an artifact as `fabrika app register` sends it, with its manifest's version, decodes without it", () => {
		expect(gcpAppArtifactCodec.decode({ manifestVersion: GCP_APP_ARTIFACT_VERSION, ...artifact })).toEqual(artifact)
		expect(gcpAppArtifactCodec.encode({ ...artifact })).toEqual({ ...artifact })
		expect(gcpAppArtifactCodec.version).toBe(GCP_APP_ARTIFACT_VERSION)
		// Another version's manifest is not read as this one.
		expect(refused(gcpAppArtifactCodec, { manifestVersion: 2, ...artifact })).toContain('(manifestVersion)')
	})

	test('a value of another form is refused, naming the field only', () => {
		const cases: readonly { readonly codec: ProviderCodec<unknown>; readonly payload: object; readonly field: string }[] = [
			{ codec: gcpAppTargetCodec, payload: { ...target, projectId: 'Fabrika-Prod' }, field: 'projectId' },
			{ codec: gcpAppTargetCodec, payload: { ...target, projectId: 'short' }, field: 'projectId' },
			{ codec: gcpAppTargetCodec, payload: { ...target, projectId: '1fabrika-prod' }, field: 'projectId' },
			{ codec: gcpAppTargetCodec, payload: { ...target, projectId: 'fabrika-prod-' }, field: 'projectId' },
			// A name is a path segment of every request: nothing that would leave its segment.
			{ codec: gcpAppTargetCodec, payload: { ...target, projectId: 'fabrika/prod' }, field: 'projectId' },
			{ codec: gcpAppTargetCodec, payload: { ...target, projectId: 'fabrika%2fprod' }, field: 'projectId' },
			{ codec: gcpAppTargetCodec, payload: { ...target, region: 'europe-west3-a' }, field: 'region' },
			{ codec: gcpAppTargetCodec, payload: { ...target, region: 'Europe-West3' }, field: 'region' },
			{ codec: gcpAppTargetCodec, payload: { ...target, cluster: 'fabrika.prod' }, field: 'cluster' },
			{ codec: gcpAppTargetCodec, payload: { ...target, cluster: 'c'.repeat(41) }, field: 'cluster' },
			{ codec: gcpAppTargetCodec, payload: { ...target, repository: 'fabrika_apps' }, field: 'repository' },
			{ codec: gcpAppTargetCodec, payload: { ...target, repository: 'apps?x' }, field: 'repository' },
			{ codec: gcpNamespaceTargetCodec, payload: { ...namespace, kubernetesNamespace: 'Apps' }, field: 'kubernetesNamespace' },
			{ codec: gcpNamespaceTargetCodec, payload: { ...namespace, kubernetesNamespace: 'apps-' }, field: 'kubernetesNamespace' },
			{ codec: gcpNamespaceTargetCodec, payload: { ...namespace, kubernetesNamespace: '1ns' }, field: 'kubernetesNamespace' },
			{ codec: gcpNamespaceTargetCodec, payload: { ...namespace, sizing: 'huge' }, field: 'sizing' },
			{ codec: gcpNamespaceTargetCodec, payload: { ...namespace, proxyRepository: 'example/platform/tree' }, field: 'proxyRepository' },
			{ codec: gcpNamespaceTargetCodec, payload: { ...namespace, proxyCommitSha: 'main-branch' }, field: 'proxyCommitSha' },
			{ codec: gcpNamespaceTargetCodec, payload: { ...namespace, ...proxyImage, proxyImageDigest: 'latest' }, field: 'proxyImageDigest' },
			{ codec: gcpAppArtifactCodec, payload: { ...artifact, contractDigest: 'a'.repeat(64) }, field: 'contractDigest' },
			{ codec: gcpAppArtifactCodec, payload: { ...artifact, healthPath: 'healthz' }, field: 'healthPath' },
			{ codec: gcpAppArtifactCodec, payload: { ...artifact, healthPath: '/a/../b' }, field: 'healthPath' },
			{ codec: gcpRunCheckpointCodec, payload: { buildToken: 'not-a-uuid' }, field: 'buildToken' },
			{ codec: gcpRunCheckpointCodec, payload: { buildToken: token, buildId: 'builds/1' }, field: 'buildId' },
			{
				codec: gcpRunCheckpointCodec,
				payload: { buildToken: token, buildId, rolloutRequested: true, previousRevision: '07' },
				field: 'previousRevision',
			},
		]
		for (const { codec, payload, field } of cases) {
			const message = refused(codec, { ...payload })
			expect(message).toContain(field)
			for (const value of Object.values(payload)) if (typeof value === 'string' && value !== '') expect(message).not.toContain(value)
		}
	})

	test('a generation is a positive integer JSON holds exactly', () => {
		const rollout = { buildToken: token, buildId, rolloutRequested: true }
		expect(gcpRunCheckpointCodec.decode({ ...rollout, generation: Number.MAX_SAFE_INTEGER })).toMatchObject({ generation: Number.MAX_SAFE_INTEGER })
		for (const generation of [0, -1, 1.5, '3', Number.MAX_SAFE_INTEGER + 2]) {
			expect(refused(gcpRunCheckpointCodec, { ...rollout, generation })).toContain('(generation)')
		}
	})

	test('an identifier past its bound is refused by its pattern, so no payload nears the limit', () => {
		const long = 'a'.repeat(MAX_PROVIDER_STATE_BYTES)
		expect(refused(gcpRunCheckpointCodec, { buildToken: token, buildId: long })).toContain('(buildId)')
		expect(refused(gcpAppTargetCodec, { ...target, projectId: `f${'a'.repeat(30)}` })).toContain('(projectId)')
		expect(gcpAppTargetCodec.decode({ ...target, projectId: `f${'a'.repeat(29)}` })).toMatchObject({ projectId: `f${'a'.repeat(29)}` })
		expect(roundTrip(gcpNamespaceTargetCodec, { ...namespace, kubernetesNamespace: 'n'.repeat(63) }).decoded).toMatchObject({ sizing: 'cheap' })
		expect(refused(gcpNamespaceTargetCodec, { ...namespace, kubernetesNamespace: 'n'.repeat(64) })).toContain('(kubernetesNamespace)')
		expect(refused(gcpRunCheckpointCodec, { buildToken: token, buildId, rolloutRequested: true, previousRevision: '1'.repeat(11) })).toContain(
			'(previousRevision)',
		)
		// The largest checkpoint this release writes is far below Control's limit.
		const largest = { ...checkpoint, previousRevision: '9'.repeat(10), generation: Number.MAX_SAFE_INTEGER }
		expect(JSON.stringify(gcpRunCheckpointCodec.encode(largest)).length).toBeLessThan(1024)
	})
})

describe('defineApp', () => {
	test("marks the config as Google Cloud's, keeping what it declares", () => {
		const config = defineApp({ id: 'notes', pipeline: { secrets: ['STRIPE_KEY'] } })
		expect(authoredAppProvider(config)).toBe('gcp')
		expect(config).toMatchObject({ id: 'notes', pipeline: { secrets: ['STRIPE_KEY'] } })
		expect(isGcpAppConfig(config)).toBe(true)
	})

	test('refuses an id outside the contract rule, and a config of another provider is not Google Cloud', () => {
		for (const id of ['', 'Notes', '-notes', 'notes app']) expect(() => defineApp({ id })).toThrow('`id`')
		// What the contract's rule takes and a Kubernetes name of its environments does not.
		expect(() => defineApp({ id: 'n'.repeat(GCP_APP_ID_MAX + 1) })).toThrow('on Google Cloud')
		expect(defineApp({ id: 'n'.repeat(GCP_APP_ID_MAX) }).id).toHaveLength(GCP_APP_ID_MAX)
		// A DNS label takes a double hyphen, so the contract's rule is not narrowed there.
		expect(defineApp({ id: 'a--b' }).id).toBe('a--b')
		// A label value ends with a letter or a digit, and the id is the value of its environments' labels.
		expect(() => defineApp({ id: 'notes-' })).toThrow('does not end with a hyphen')
		expect(isGcpAppConfig({ id: 'notes' })).toBe(false)
		// A config built without `defineApp` is held to the same rule.
		const marked = defineApp({ id: 'notes' })
		expect(isGcpAppConfig({ ...marked, id: 'notes-' })).toBe(false)
		expect(isGcpAppConfig({ ...marked, id: 'n'.repeat(GCP_APP_ID_MAX + 1) })).toBe(false)
	})
})
