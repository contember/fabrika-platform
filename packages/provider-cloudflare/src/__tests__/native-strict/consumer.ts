import type { D1Database, R2Bucket } from '@cloudflare/workers-types'
import type { NativeWorkerArtifact, RuntimeRolloutRecipe } from '@fabrika/provider-cloudflare/runtime-rollout-contract'
import {
	createNativeBootstrapPreparer,
	createNativeCandidateProbeHandler,
	createNativeCandidateVerifier,
	type NativeCandidateProbeService,
	type NativeProbeInput,
	type NativeProxySelectionNamespace,
} from '@fabrika/provider-cloudflare/runtime-rollout-native'
import {
	createNativeProxySelectionReader,
	createNativeRuntimeRolloutCollaborators,
	createNativeRuntimeRolloutWorkflow,
	type NativeProxySelectionReadNamespace,
	type NativeRuntimeRolloutConfiguration,
	type NativeRuntimeRolloutPreparationInput,
	type NativeRuntimeRolloutWorkflowConfiguration,
	type NativeRuntimeRolloutWorkflowPorts,
	readNativeCandidateIdentity,
} from '@fabrika/provider-cloudflare/runtime-rollout-native/root'

interface OperatorPreparationInput extends NativeRuntimeRolloutPreparationInput {
	readonly revision: string
}

export function readProxy(
	namespace: NativeProxySelectionReadNamespace,
	accountId: string,
	key: string,
	scope: string,
	proxyName: string,
	signal: AbortSignal,
) {
	return createNativeProxySelectionReader({ namespace, accountId, key }).currentVersion({ scope, proxyName }, signal)
}

export function installedCandidate(env: {
	readonly FABRIKA_CANDIDATE_IDENTITY_JSON: string
	readonly FABRIKA_DATABASE_ID: string
	readonly FABRIKA_VERSION: { readonly id: string; readonly tag: string; readonly timestamp: string }
}): NativeProbeInput {
	return readNativeCandidateIdentity(env)
}

export function composeWorkflow(
	configuration: NativeRuntimeRolloutWorkflowConfiguration,
	ports: NativeRuntimeRolloutWorkflowPorts,
) {
	return createNativeRuntimeRolloutWorkflow(configuration, ports)
}

export function compose(
	configuration: NativeRuntimeRolloutConfiguration,
	database: D1Database,
	artifacts: R2Bucket,
	proxySelections: NativeProxySelectionNamespace,
	identity: NativeProbeInput,
	probe: ReturnType<typeof createNativeCandidateProbeHandler>,
	recipe: RuntimeRolloutRecipe,
	trusted: NativeWorkerArtifact,
) {
	const binding: NativeCandidateProbeService = { fetch: request => probe.fetch(request.clone()) }
	const candidates = [{
		operation: identity.operation,
		registration: identity.registration,
		trustedName: identity.trusted.name,
		generatedName: identity.generated.name,
		binding,
	}]
	const collaborators = createNativeRuntimeRolloutCollaborators(configuration, {
		database,
		artifacts,
		proxySelections,
		candidateProbes: candidates,
		prepare: async (input: OperatorPreparationInput) => ({ ...recipe, revision: input.revision }),
	})
	return {
		collaborators,
		recipe: collaborators.prepare({ run: { target: { accountId: configuration.accountId } }, revision: recipe.revision }),
		bootstrap: collaborators.prepareBootstrap(trusted, identity.registration),
		preparer: createNativeBootstrapPreparer({ artifacts, approvals: configuration.bootstrapApprovals }),
		verifier: createNativeCandidateVerifier({ key: configuration.key, candidates }),
	}
}
