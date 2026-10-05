import type { D1Database } from '@cloudflare/workers-types'
import type { NativeHTTPTransport, NativeRuntimeDeployment, RuntimeRolloutCustody, RuntimeRolloutRecipe } from './runtime-rollout-contract'
import {
	createNativeBootstrapPreparer,
	createNativeCandidateVerifier,
	createNativeProxyActivator,
	type NativeBootstrapApproval,
	type NativeBootstrapArtifactStore,
	type NativeCandidateProbeBinding,
	type NativeProxySelectionNamespace,
	nativeRolloutRefused,
} from './runtime-rollout-native'
import { createD1RuntimeRolloutCustody, createNativeRuntimeDeployment } from './runtime-rollout-native-http'

export type { NativeInstalledCandidateIdentity, NativeTrustedCandidateDeployment } from './runtime-rollout-contract'
export { RUNTIME_ROLLOUT_STEPS } from './runtime-rollout-coordinator'
export { createNativeProxySelectionReader, nativeProxyResourceName, readNativeCandidateIdentity } from './runtime-rollout-native'
export type { NativeProxyCurrentVersionInput, NativeProxyInitialVersion, NativeProxySelectionReadNamespace } from './runtime-rollout-native'
export { RUNTIME_ROLLOUT_CUSTODY_SQL } from './runtime-rollout-native-http'
export { NATIVE_PRIVATE_PROBE_ROUTER_SOURCE } from './runtime-rollout-native-probe-router'
export { createNativeRuntimeRolloutWorkflow } from './runtime-rollout-native-session'
export { parseNativeRuntimeRolloutApproval } from './runtime-rollout-native-session'
export type {
	NativeCompiledWorkerReference,
	NativePinnedText,
	NativeRuntimeRolloutApproval,
	NativeRuntimeRolloutApprovalStore,
	NativeRuntimeRolloutHandle,
	NativeRuntimeRolloutInspection,
	NativeRuntimeRolloutWorkflow,
	NativeRuntimeRolloutWorkflowConfiguration,
	NativeRuntimeRolloutWorkflowPorts,
} from './runtime-rollout-native-session'
export { migrateD1RuntimeRolloutOperationCustody } from './runtime-rollout-operation-migration'
export { createNativeProbeRoutingClient, RUNTIME_PROBE_ROUTER_CUSTODY_SQL } from './runtime-rollout-probe'
export type * from './runtime-rollout-probe-contract'

export interface NativeRuntimeRolloutConfiguration {
	readonly accountId: string
	readonly apiToken: string
	readonly key: string
	readonly bootstrapApprovals: readonly NativeBootstrapApproval[]
}

export interface NativeRuntimeRolloutPreparationInput {
	readonly run: { readonly target: { readonly accountId: string } }
}

export interface NativeRuntimeRolloutPorts<Input extends NativeRuntimeRolloutPreparationInput = NativeRuntimeRolloutPreparationInput> {
	readonly database: D1Database
	readonly artifacts: NativeBootstrapArtifactStore
	readonly proxySelections: NativeProxySelectionNamespace
	readonly candidateProbes: readonly NativeCandidateProbeBinding[]
	prepare(input: Input): Promise<RuntimeRolloutRecipe>
	readonly transport?: NativeHTTPTransport
}

export interface NativeRuntimeRolloutCollaborators<Input extends NativeRuntimeRolloutPreparationInput = NativeRuntimeRolloutPreparationInput> {
	prepare(input: Input): Promise<RuntimeRolloutRecipe>
	readonly prepareBootstrap: ReturnType<typeof createNativeBootstrapPreparer>
	readonly custody: RuntimeRolloutCustody
	readonly deployment: NativeRuntimeDeployment
}

export function createNativeRuntimeRolloutCollaborators<Input extends NativeRuntimeRolloutPreparationInput>(
	configuration: NativeRuntimeRolloutConfiguration,
	ports: NativeRuntimeRolloutPorts<Input>,
): NativeRuntimeRolloutCollaborators<Input> {
	const config = structuredClone(configuration)
	const prepareBootstrap = createNativeBootstrapPreparer({ artifacts: ports.artifacts, approvals: config.bootstrapApprovals })
	const verifier = createNativeCandidateVerifier({ key: config.key, candidates: ports.candidateProbes })
	const activateSerialized = createNativeProxyActivator({ accountId: config.accountId, key: config.key, namespace: ports.proxySelections })
	return {
		prepare: async input => {
			if (input.run.target.accountId !== config.accountId) throw nativeRolloutRefused()
			return ports.prepare(input)
		},
		prepareBootstrap,
		custody: createD1RuntimeRolloutCustody(ports.database),
		deployment: createNativeRuntimeDeployment({
			accountId: config.accountId,
			apiToken: config.apiToken,
			verifier,
			activateSerialized,
			...(ports.transport === undefined ? {} : { transport: ports.transport }),
		}),
	}
}
