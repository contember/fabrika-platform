import { deploy } from '@fabrika/engine'
import { nativeCanonical, nativeDigest } from '@fabrika/provider-cloudflare/runtime-rollout-native'
import { createNativeRuntimeRolloutWorkflow, RUNTIME_ROLLOUT_STEPS } from '@fabrika/provider-cloudflare/runtime-rollout-native/root'
import type {
	NativeRuntimeRolloutHandle,
	NativeRuntimeRolloutWorkflowConfiguration,
	NativeRuntimeRolloutWorkflowPorts,
} from '@fabrika/provider-cloudflare/runtime-rollout-native/root'
import type { ControlProvider, ProviderDeployInput, ProviderDeploySession } from '@fabrika/provider-contract'
import { z } from 'zod'
import { fail } from './api/domain'
import { NativePublishedRuntimeRepository } from './db/native-published-runtime'
import type { Env } from './env'
import {
	assertNativePublishedArtifactEvidence,
	HttpNativePublishedArtifacts,
	nativePublishedArtifactReceiptSchema,
} from './native-published-artifacts'
import type { NativePublishedArtifactReceipt } from './native-published-artifacts'
import { resolvePublishedDeployment } from './published-deployment'

export interface CloudflareNativePublishedScope {
	readonly bindingId: string
	readonly appId: string
	readonly env: string
	readonly configuration: NativeRuntimeRolloutWorkflowConfiguration
	readonly ports: Omit<NativeRuntimeRolloutWorkflowPorts, 'approvals'>
	readonly artifacts: HttpNativePublishedArtifacts
}

const handleSchema = z.object({ version: z.literal(1), reference: z.string().uuid(), fingerprint: z.string().regex(/^[a-f0-9]{64}$/) }).strict()

export function attachCloudflareNativePublishedProvider(legacy: ControlProvider, options: {
	readonly env: Env
	readonly scopes: readonly CloudflareNativePublishedScope[]
}): ControlProvider {
	if (legacy.id !== 'cloudflare') throw new Error('native Cloudflare attachment requires the Cloudflare installation')
	const custody = new NativePublishedRuntimeRepository(options.env.DB)
	const scopes = options.scopes.map(scope => ({ ...scope, configuration: structuredClone(scope.configuration) }))
	if (new Set(scopes.map(scope => `${scope.appId}/${scope.env}`)).size !== scopes.length) throw new Error('duplicate native published scope')
	async function managed(appId: string, env: string) {
		const hosted = await options.env.REPOSITORIES.delivery.getHostedBinding(appId, env)
		if (hosted === null) return null
		const scope = scopes.find(entry => entry.appId === appId && entry.env === env && entry.bindingId === hosted.bindingId)
		if (scope === undefined || hosted.registration.provider !== 'cloudflare') fail(503, 'native published runtime composition unavailable')
		return scope
	}
	async function evidence(scope: CloudflareNativePublishedScope, runId: string, signal: AbortSignal) {
		if (options.env.DELIVERY_PUBLISHED_ARTIFACT_SOURCE === undefined) fail(503, 'native published Source observation unavailable')
		const result = await resolvePublishedDeployment(options.env, options.env.DELIVERY_PUBLISHED_ARTIFACT_SOURCE, { runId }, [scope], signal)
		if (result.connected.compilation.bundle.source.provider !== 'cloudflare') fail(409, 'native published source provider changed')
		return result
	}
	async function session(scope: CloudflareNativePublishedScope, input: ProviderDeployInput): Promise<ProviderDeploySession> {
		const admitted = await evidence(scope, input.runId, input.signal)
		const { apiToken, key, probeKey, trustedSecrets, ...coordinates } = scope.configuration
		const identity = nativeCanonical({
			runId: input.runId,
			bindingId: scope.bindingId,
			appId: scope.appId,
			env: scope.env,
			subject: admitted.subject,
			publication: admitted.publication,
			connected: admitted.connected,
			configuration: {
				...coordinates,
				apiToken: await nativeDigest(apiToken),
				key: await nativeDigest(key),
				probeKey: await nativeDigest(probeKey),
				trustedSecrets: Object.fromEntries(
					await Promise.all(Object.entries(trustedSecrets).map(async ([name, value]) => [name, await nativeDigest(value)])),
				),
			},
		})
		const authorize = async (signal: AbortSignal) => {
			const current = await evidence(scope, input.runId, signal)
			if (
				nativeCanonical(current.subject) !== nativeCanonical(admitted.subject)
				|| nativeCanonical(current.publication) !== nativeCanonical(admitted.publication)
				|| nativeCanonical(current.connected) !== nativeCanonical(admitted.connected)
			) fail(409, 'native published deployment authority changed')
			return current
		}
		let stored = await custody.get(input.runId)
		let artifact: NativePublishedArtifactReceipt
		if (stored === null) {
			await custody.claim(input.runId, identity)
			await authorize(input.signal)
			artifact = await scope.artifacts.prepare(input.runId, input.signal)
			await assertNativePublishedArtifactEvidence(artifact, await authorize(input.signal))
			const json = nativeCanonical(artifact)
			await custody.reserveArtifact(input.runId, identity, artifact.approval.reference, json)
			stored = await custody.get(input.runId)
		} else {
			if (stored.identity_json !== identity) fail(409, 'native published run identity changed')
			if (stored.approval_reference === null || stored.artifact_json === null) fail(503, 'native published artifact preparation outcome unknown')
			artifact = await scope.artifacts.load(stored.approval_reference, input.signal)
			if (nativeCanonical(artifact) !== stored.artifact_json) fail(409, 'native published artifact changed after reservation')
			await assertNativePublishedArtifactEvidence(artifact, await authorize(input.signal))
		}
		if (stored === null || stored.identity_json !== identity || stored.approval_reference !== artifact.approval.reference) {
			fail(409, 'native published run locator missing')
		}
		const workflow = createNativeRuntimeRolloutWorkflow(scope.configuration, {
			...scope.ports,
			approvals: {
				async load(reference, signal) {
					if (reference !== artifact.approval.reference) fail(409, 'native published approval locator changed')
					const original = await custody.get(input.runId)
					if (original === null || original.identity_json !== identity || original.artifact_json !== nativeCanonical(artifact)) {
						fail(409, 'native published approval custody changed')
					}
					const receipt = await scope.artifacts.load(reference, signal)
					if (nativeCanonical(receipt) !== original.artifact_json) fail(409, 'native published approval withdrawn or changed')
					await assertNativePublishedArtifactEvidence(receipt, await authorize(signal))
					return receipt.approval
				},
			},
		})
		const handle: NativeRuntimeRolloutHandle = stored.handle_json === null
			? await workflow.prepare(artifact.approval.reference, input.signal)
			: handleSchema.parse(JSON.parse(stored.handle_json))
		if (handle.reference !== artifact.approval.reference) fail(409, 'native published runtime handle changed')
		await custody.reserveHandle(input.runId, identity, nativeCanonical(handle))
		await input.events.externalId(artifact.approval.reference, {
			kind: 'native-published-runtime',
			reference: handle.reference,
			fingerprint: handle.fingerprint,
			version: handle.version,
		})
		const steps = RUNTIME_ROLLOUT_STEPS.slice(1)
		return {
			plan: { appId: scope.appId, env: scope.env, steps: steps.map(step => ({ id: step, kind: step, description: step })) },
			async execute(step) {
				if (!steps.includes(step)) fail(409, 'native runtime step unavailable')
				await authorize(input.signal)
				await workflow.execute(handle, step, input.signal)
				const observed = await workflow.inspect(handle, input.signal)
				if (observed.state === 'unknown') fail(503, 'native runtime outcome requires reconciliation')
				await input.events.checkpoint({
					kind: 'native-published-runtime',
					reference: handle.reference,
					fingerprint: handle.fingerprint,
					version: handle.version,
					state: observed.state,
				})
			},
		}
	}
	return {
		...legacy,
		async resolveSource(input) {
			const scope = await managed(input.app.id, input.environment.env)
			if (scope === null) {
				if (legacy.resolveSource === undefined) fail(503, 'classic source resolution unavailable')
				return legacy.resolveSource(input)
			}
			const resolved = await evidence(scope, input.runId, input.signal)
			if (input.expectedCommitSha !== undefined && input.expectedCommitSha !== resolved.subject.expectedCommitSha) {
				fail(409, 'native published source commit changed')
			}
			return { commitSha: resolved.subject.expectedCommitSha }
		},
		async deploy(input) {
			const scope = await managed(input.app.id, input.environment.env)
			if (scope === null) return legacy.deploy(input)
			if (input.dryRun) fail(409, 'published native rollout requires an admitted live run')
			if (Object.keys(input.secrets).length !== 0 || Object.keys(input.vars).length !== 0) {
				fail(409, 'native runtime credentials require trusted operator custody')
			}
			const opened = await session(scope, input)
			const envelope = { provider: 'cloudflare-native-published', version: 1, payload: {} }
			const result = await deploy({ id: 'cloudflare-native-published', open: async () => opened }, {
				appId: input.app.id,
				env: input.environment.env,
				cwd: '.',
				secrets: {},
				vars: {},
				managedEnvironment: input.managedEnvironment,
				dryRun: false,
				signal: input.signal,
				events: input.events,
				target: envelope,
				artifact: envelope,
			})
			return { state: result.status === 'succeeded' ? 'succeeded' : 'failed' }
		},
		async cancel(input) {
			if (await managed(input.environment.appId, input.environment.env) !== null) fail(503, 'native runtime retirement closure is unknown')
			if (legacy.cancel === undefined) fail(503, 'classic cancellation unavailable')
			return legacy.cancel(input)
		},
		async reconcile(input) {
			const scope = await managed(input.environment.appId, input.environment.env)
			if (scope === null) {
				if (legacy.reconcile === undefined) fail(503, 'classic reconciliation unavailable')
				return legacy.reconcile(input)
			}
			const signal = AbortSignal.timeout(120_000), original = await custody.get(input.runId)
			if (original === null || original.approval_reference !== input.externalId || original.artifact_json === null || original.handle_json === null) {
				return { state: 'running' }
			}
			const receipt = nativePublishedArtifactReceiptSchema.parse(JSON.parse(original.artifact_json))
			const workflow = createNativeRuntimeRolloutWorkflow(scope.configuration, {
				...scope.ports,
				approvals: {
					async load(reference, signal) {
						if (reference !== original.approval_reference) fail(409, 'native runtime reconciliation locator changed')
						const loaded = await scope.artifacts.load(reference, signal)
						if (nativeCanonical(loaded) !== nativeCanonical(receipt)) fail(409, 'native runtime reconciliation artifact changed')
						await assertNativePublishedArtifactEvidence(loaded, await evidence(scope, input.runId, signal))
						return loaded.approval
					},
				},
			})
			const handle = handleSchema.parse(JSON.parse(original.handle_json))
			const observation = await workflow.inspect(handle, signal)
			return { state: observation.state === 'selected' ? 'succeeded' : 'running' }
		},
	}
}
