import type { CloudflareWorkersModule, D1Database, DurableObjectNamespace, R2Bucket } from '@cloudflare/workers-types'
import { defineApp } from '@fabrika/provider-cloudflare'
import {
	createNativeBootstrapPreparer,
	createNativeCandidateProbeHandler,
	createNativeCandidateVerifier,
	type NativeCandidateProbeService,
	type NativeProbeInput,
	type NativeProxyActivation,
	type NativeProxySelectionNamespace,
} from '@fabrika/provider-cloudflare/runtime-rollout-native'
import {
	createNativeRuntimeRolloutCollaborators,
	type NativeRuntimeRolloutConfiguration,
	type NativeRuntimeRolloutPorts,
} from '@fabrika/provider-cloudflare/runtime-rollout-native/root'

type Selector = CloudflareWorkersModule.DurableObject & { activate(key: string, input: NativeProxyActivation): Promise<string> }

export function consumeNativeRollout(
	database: D1Database,
	artifacts: R2Bucket,
	proxySelections: DurableObjectNamespace<Selector>,
	configuration: NativeRuntimeRolloutConfiguration,
	prepare: NativeRuntimeRolloutPorts['prepare'],
	identity: NativeProbeInput,
	probe: ReturnType<typeof createNativeCandidateProbeHandler>,
) {
	const service: NativeCandidateProbeService = { fetch: request => probe.fetch(request.clone()) }
	const namespace: NativeProxySelectionNamespace = proxySelections
	const ports: NativeRuntimeRolloutPorts = {
		database,
		artifacts,
		proxySelections: namespace,
		prepare,
		candidateProbes: [{
			operation: identity.operation,
			registration: identity.registration,
			trustedName: identity.trusted.name,
			generatedName: identity.generated.name,
			binding: service,
		}],
	}
	return {
		defineApp,
		collaborators: createNativeRuntimeRolloutCollaborators(configuration, ports),
		bootstrap: createNativeBootstrapPreparer({ artifacts, approvals: configuration.bootstrapApprovals }),
		verifier: createNativeCandidateVerifier({ key: configuration.key, candidates: ports.candidateProbes }),
	}
}
