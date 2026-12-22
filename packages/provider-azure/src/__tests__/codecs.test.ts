// What the Azure provider persists through Control: each codec round-trips its value, refuses a field it does not know
// and a value of another form without quoting it, and stays under Control's 16 KiB.

import { authoredAppProvider, decodeEnvelope, type JsonValue, MAX_PROVIDER_STATE_BYTES, type ProviderCodec } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import {
	AZURE_APP_ARTIFACT_VERSION,
	AZURE_PROVIDER,
	type AzureAppArtifact,
	azureAppArtifactCodec,
	type AzureAppTarget,
	azureAppTargetCodec,
	type AzureNamespaceTarget,
	azureNamespaceTargetCodec,
	type AzureRunCheckpoint,
	azureRunCheckpointCodec,
	defineApp,
	isAzureAppConfig,
} from '..'

const subscriptionId = '0f1e2d3c-4b5a-4968-8776-655443322110'
const target: AzureAppTarget = {
	subscriptionId,
	resourceGroup: 'fabrika-prod',
	location: 'germanywestcentral',
	registry: 'fabrikaprod',
}
const artifact: AzureAppArtifact = { contractDigest: `sha256:${'a'.repeat(64)}`, healthPath: '/healthz' }
const namespace: AzureNamespaceTarget = {
	subscriptionId,
	resourceGroup: 'fabrika-prod',
	location: 'germanywestcentral',
	managedEnvironment: 'ns-acme-prod',
	sizing: 'cheap',
}
const token = '11111111-2222-4333-8444-555555555555'
const checkpoint: AzureRunCheckpoint = {
	buildToken: token,
	runId: 'cf1',
	migrationRequested: true,
	jobExecution: 'notes-prod-migrate-x7k2p9q',
	appUpdateRequested: true,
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
	return { decoded: decodeEnvelope('state', AZURE_PROVIDER, { provider: AZURE_PROVIDER, version: codec.version, payload }, codec), json }
}

describe('the Azure codecs', () => {
	test('each value round-trips through its envelope as it is', () => {
		expect(roundTrip(azureAppTargetCodec, target)).toEqual({ decoded: target, json: target })
		expect(roundTrip(azureAppArtifactCodec, artifact)).toEqual({ decoded: artifact, json: artifact })
		expect(roundTrip(azureNamespaceTargetCodec, namespace)).toEqual({ decoded: namespace, json: namespace })
		expect(roundTrip(azureRunCheckpointCodec, checkpoint)).toEqual({ decoded: checkpoint, json: checkpoint })
	})

	test("an envelope of another provider's is not read", () => {
		const payload = azureAppTargetCodec.encode(target)
		expect(() => decodeEnvelope('target', AZURE_PROVIDER, { provider: 'aws', version: 1, payload }, azureAppTargetCodec)).toThrow('aws')
	})

	test('a checkpoint grows field by field from the empty one, and an absent field is not written', () => {
		expect(azureRunCheckpointCodec.encode({})).toEqual({})
		expect(azureRunCheckpointCodec.decode({ buildToken: token })).toEqual({ buildToken: token })
		expect(azureRunCheckpointCodec.encode({ buildToken: token, runId: 'cf1' })).toEqual({ buildToken: token, runId: 'cf1' })
		// The reference's sample run id is a UUID; the CLI shows short ones. Both are read.
		expect(azureRunCheckpointCodec.decode({ buildToken: token, runId: '0accec26-d6de-4757-8e74-d080f38eaaab' })).toMatchObject({
			runId: '0accec26-d6de-4757-8e74-d080f38eaaab',
		})
	})

	test('an id Azure answered is never recorded without the marker written before its call', () => {
		expect(refused(azureRunCheckpointCodec, { runId: 'cf1' })).toContain('(buildToken)')
		expect(refused(azureRunCheckpointCodec, { jobExecution: 'notes-prod-migrate-x7k2p9q' })).toContain('(migrationRequested)')
		expect(refused(azureRunCheckpointCodec, { appUpdateRequested: true })).toContain('(buildToken)')
		// The revision's suffix is derived from the token, never stored.
		expect(refused(azureRunCheckpointCodec, { buildToken: token, revisionSuffix: 'r1' })).toContain('(revisionSuffix)')
		expect(refused(azureRunCheckpointCodec, { migrationRequested: false })).toContain('(migrationRequested)')
	})

	test('an unknown field is refused, not dropped, and its value is not quoted', () => {
		const message = refused(azureAppTargetCodec, { ...target, clientSecret: 'must-not-be-stored' })
		expect(message).toBe('the Azure target is not one this provider reads (clientSecret)')
		// An environment's own resources are derived, never registered: a target naming one is refused.
		// Nor is the Container Apps environment, which is the namespace's.
		for (const field of ['containerApp', 'job', 'repository', 'identity', 'managedEnvironment']) {
			expect(refused(azureAppTargetCodec, { ...target, [field]: 'other' })).toContain(`(${field})`)
		}
		expect(refused(azureRunCheckpointCodec, { buildToken: token, taskDefinitionArn: 'aws' })).toContain('(taskDefinitionArn)')
		expect(refused(azureNamespaceTargetCodec, { ...namespace, stackName: 'aws' })).toContain('(stackName)')
	})

	test("a namespace's proxy pin, build, image and revision are each recorded whole or not at all", () => {
		const parts = [
			{ proxyRepository: 'contember/fabrika-platform', proxyCommitSha: 'd'.repeat(40) },
			{ proxyBuildToken: token, proxyBuildManifestSha256: 'b'.repeat(64), proxyRunId: 'cf1' },
			{ proxyImageDigest: `sha256:${'a'.repeat(64)}`, proxyImageManifestSha256: 'b'.repeat(64) },
			{ proxyAppFingerprint: 'c'.repeat(64), proxyAppToken: token },
			{ proxyDomain: 'calmsea-12ab34cd.germanywestcentral.azurecontainerapps.io', proxyVerificationId: 'A1'.repeat(32) },
		]
		const whole: AzureNamespaceTarget = {
			...namespace,
			...parts[0],
			...parts[1],
			...parts[2],
			...parts[3],
			...parts[4],
			proxyHosts: [{ host: 'notes.example.com', state: 'served' }, { host: 'other.example.com', state: 'refused', reason: 'InvalidCustomHostName' }],
		}
		expect(roundTrip(azureNamespaceTargetCodec, whole)).toEqual({ decoded: whole, json: whole })
		// Its database server: a size and how far it is, never a password.
		const database: AzureNamespaceTarget = { ...namespace, databaseSku: 'Standard_B2s', databaseState: 'requested' }
		expect(roundTrip(azureNamespaceTargetCodec, database)).toEqual({ decoded: database, json: database })
		expect(refused(azureNamespaceTargetCodec, { ...database, databaseState: 'gone' })).toContain('(databaseState)')
		expect(refused(azureNamespaceTargetCodec, { ...database, databasePassword: 'x' })).toContain('(databasePassword)')
		// A host carries nothing but its name, its state and a code.
		for (
			const host of [{ host: 'notes.example.com', state: 'lost' }, { host: 'notes', state: 'served' }, {
				host: 'a.example.com',
				state: 'refused',
				reason: 'a b',
			}]
		) {
			expect(refused(azureNamespaceTargetCodec, { ...whole, proxyHosts: [host] })).toContain('(proxyHosts.0.')
		}
		for (const part of parts) {
			expect(roundTrip(azureNamespaceTargetCodec, { ...namespace, ...part }).decoded).toEqual({ ...namespace, ...part })
			for (const field of Object.keys(part)) {
				expect(refused(azureNamespaceTargetCodec, { ...namespace, ...part, [field]: undefined })).toContain('(proxy')
				expect(refused(azureNamespaceTargetCodec, { ...namespace, ...part, [field]: 'a b' })).toContain(`(${field})`)
			}
		}
	})

	test("an artifact as `fabrika app register` sends it, with its manifest's version, decodes without it", () => {
		expect(azureAppArtifactCodec.decode({ manifestVersion: AZURE_APP_ARTIFACT_VERSION, ...artifact })).toEqual(artifact)
		expect(azureAppArtifactCodec.encode({ ...artifact })).toEqual({ ...artifact })
		expect(azureAppArtifactCodec.version).toBe(AZURE_APP_ARTIFACT_VERSION)
		// Another version's manifest is not read as this one.
		expect(refused(azureAppArtifactCodec, { manifestVersion: 2, ...artifact })).toContain('(manifestVersion)')
	})

	test('a value of another form is refused, naming the field only', () => {
		const cases: readonly { readonly codec: ProviderCodec<unknown>; readonly payload: object; readonly field: string }[] = [
			{ codec: azureAppTargetCodec, payload: { ...target, subscriptionId: '123456789012' }, field: 'subscriptionId' },
			{ codec: azureAppTargetCodec, payload: { ...target, subscriptionId: subscriptionId.toUpperCase() }, field: 'subscriptionId' },
			// A name is a path segment of every request: nothing that would leave its segment.
			{ codec: azureAppTargetCodec, payload: { ...target, resourceGroup: 'a/providers/b' }, field: 'resourceGroup' },
			{ codec: azureAppTargetCodec, payload: { ...target, resourceGroup: 'fabrika-prod.' }, field: 'resourceGroup' },
			{ codec: azureAppTargetCodec, payload: { ...target, resourceGroup: 'a?b' }, field: 'resourceGroup' },
			{ codec: azureAppTargetCodec, payload: { ...target, location: 'Germany West Central' }, field: 'location' },
			{ codec: azureAppTargetCodec, payload: { ...target, registry: 'fabrika-prod' }, field: 'registry' },
			{ codec: azureAppTargetCodec, payload: { ...target, registry: 'abcd' }, field: 'registry' },
			{ codec: azureNamespaceTargetCodec, payload: { ...namespace, managedEnvironment: 'apps--prod' }, field: 'managedEnvironment' },
			{ codec: azureNamespaceTargetCodec, payload: { ...namespace, managedEnvironment: 'Apps' }, field: 'managedEnvironment' },
			{ codec: azureNamespaceTargetCodec, payload: { ...namespace, managedEnvironment: 'apps-' }, field: 'managedEnvironment' },
			{ codec: azureAppArtifactCodec, payload: { ...artifact, contractDigest: 'a'.repeat(64) }, field: 'contractDigest' },
			{ codec: azureAppArtifactCodec, payload: { ...artifact, healthPath: 'healthz' }, field: 'healthPath' },
			{ codec: azureAppArtifactCodec, payload: { ...artifact, healthPath: '/a/../b' }, field: 'healthPath' },
			{ codec: azureNamespaceTargetCodec, payload: { ...namespace, sizing: 'huge' }, field: 'sizing' },
			{ codec: azureNamespaceTargetCodec, payload: { ...namespace, managedEnvironment: '1ns' }, field: 'managedEnvironment' },
			{ codec: azureRunCheckpointCodec, payload: { buildToken: 'not-a-uuid' }, field: 'buildToken' },
			{ codec: azureRunCheckpointCodec, payload: { buildToken: token, runId: 'runs/cf1' }, field: 'runId' },
			{ codec: azureRunCheckpointCodec, payload: { migrationRequested: true, jobExecution: 'Job_1' }, field: 'jobExecution' },
		]
		for (const { codec, payload, field } of cases) {
			const message = refused(codec, { ...payload })
			expect(message).toContain(field)
			for (const value of Object.values(payload)) if (typeof value === 'string' && value !== '') expect(message).not.toContain(value)
		}
	})

	test('an identifier past its bound is refused by its pattern, so no payload nears the limit', () => {
		const long = 'a'.repeat(MAX_PROVIDER_STATE_BYTES)
		expect(refused(azureRunCheckpointCodec, { buildToken: token, runId: long })).toContain('(runId)')
		expect(refused(azureRunCheckpointCodec, { migrationRequested: true, jobExecution: long })).toContain('(jobExecution)')
		expect(refused(azureAppTargetCodec, { ...target, resourceGroup: 'g'.repeat(91) })).toContain('(resourceGroup)')
		expect(azureAppTargetCodec.decode({ ...target, resourceGroup: 'g'.repeat(90) })).toMatchObject({ resourceGroup: 'g'.repeat(90) })
		// A form with single hyphens counts characters, not groups: each is read at its bound and refused one past it.
		const hyphened = (length: number): string => `${`a${'-b'.repeat(Math.floor(length / 2))}`.slice(0, length - 1)}c`
		expect(hyphened(33)).toHaveLength(33)
		expect(roundTrip(azureNamespaceTargetCodec, { ...namespace, managedEnvironment: hyphened(32) }).decoded).toMatchObject({ sizing: 'cheap' })
		expect(refused(azureNamespaceTargetCodec, { ...namespace, managedEnvironment: hyphened(33) })).toContain('(managedEnvironment)')
		expect(azureRunCheckpointCodec.decode({ buildToken: token, runId: hyphened(64) })).toMatchObject({ runId: hyphened(64) })
		expect(refused(azureRunCheckpointCodec, { buildToken: token, runId: hyphened(65) })).toContain('(runId)')
		expect(azureRunCheckpointCodec.decode({ migrationRequested: true, jobExecution: hyphened(63) })).toMatchObject({ migrationRequested: true })
		expect(refused(azureRunCheckpointCodec, { migrationRequested: true, jobExecution: hyphened(64) })).toContain('(jobExecution)')
		// The largest checkpoint this release writes is far below Control's limit.
		const largest = { ...checkpoint, runId: hyphened(64), jobExecution: hyphened(63) }
		expect(JSON.stringify(azureRunCheckpointCodec.encode(largest)).length).toBeLessThan(1024)
	})
})

describe('defineApp', () => {
	test("marks the config as Azure's, keeping what it declares", () => {
		const config = defineApp({ id: 'notes', pipeline: { secrets: ['STRIPE_KEY'] } })
		expect(authoredAppProvider(config)).toBe('azure')
		expect(config).toMatchObject({ id: 'notes', pipeline: { secrets: ['STRIPE_KEY'] } })
		expect(isAzureAppConfig(config)).toBe(true)
	})

	test('refuses an id outside the contract rule, and a config of another provider is not Azure', () => {
		for (const id of ['', 'Notes', '-notes', 'notes app']) expect(() => defineApp({ id })).toThrow('`id`')
		// What the contract's rule takes and a container app's name does not.
		for (const id of ['a--b', 'notes-', 'n'.repeat(27)]) expect(() => defineApp({ id })).toThrow('on Azure')
		expect(defineApp({ id: 'n'.repeat(26) }).id).toHaveLength(26)
		expect(isAzureAppConfig({ id: 'notes' })).toBe(false)
	})
})
