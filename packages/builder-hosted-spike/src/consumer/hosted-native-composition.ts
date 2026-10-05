import type { FetchLike, IamRpc } from '@fabrika/auth'
import { parseInspectDataAuthorityEnrollmentResult } from '@fabrika/auth-core'
import type { BlobStore } from '@fabrika/platform'
import {
	createNativeProbeRoutingClient,
	createNativeProxySelectionReader,
	createNativeRuntimeRolloutWorkflow,
	type NativeRuntimeRolloutWorkflowPorts,
} from '@fabrika/provider-cloudflare/runtime-rollout-native/root'
import { withPrivateRpcDeadline } from '../../../auth/src/private-rpc-http'
import { createPrivateWorkerBuildClient } from '../../../provider-execution-cloudflare/src/artifact-protocol'
import type { BuilderBinding } from '../bindings'
import { createHostedCloudflareArtifactCompiler, parseHostedPublishedDeploymentEvidence } from '../cloudflare-artifact-compiler'
import { RECIPE_DIGEST } from '../persistence/contracts'
import { HostedLifecycleStore } from '../persistence/hosted-lifecycle'
import type { SqlBuilderStore } from '../persistence/repository'
import { cloudflareBuilderBlobStore } from './cloudflare-ports'
import { createHostedBuilderCompiler } from './hosted-composition'
import { type HostedBuilderConfiguration, hostedCompilerKeySchema } from './hosted-config'
import { configuredNativeHostedRuntime, type NativeHostedRuntimeBindings } from './hosted-native-config'
import { createNativeHostedPreview } from './hosted-native-preview'
import type { HostedRevisionProvisioner } from './hosted-provisioning'
import { createNativeArtifactsHttp } from './native-artifacts-http'

export function createNativeHostedRuntime(options: {
	store: SqlBuilderStore
	blobs: BlobStore
	config: HostedBuilderConfiguration
	bindings: Partial<NativeHostedRuntimeBindings>
	provisioner: HostedRevisionProvisioner
	iam: IamRpc
	issuer: string
	executionKey: string
	compilerKey: string
	provisioningKey: string
	transport?: NativeRuntimeRolloutWorkflowPorts['transport']
	forwardFetch?: FetchLike
}) {
	const native = configuredNativeHostedRuntime(options.bindings)
	const registrations = options.config.registrations
	if (
		registrations.some(value => value.deployment.provider !== 'cloudflare' || value.deployment.iamWorker !== native.iamService)
		|| native.probeRouters.length !== registrations.length || native.proxies.length !== registrations.length
		|| native.trustedSecrets.length !== registrations.length
		|| new Set(registrations.map(value => `${value.binding.application.appId}/${value.binding.application.environment}`)).size !== registrations.length
		|| new Set(native.probeRouters.map(value => value.scope)).size !== registrations.length
		|| new Set(native.probeRouters.map(value => value.proxyName)).size !== registrations.length
		|| new Set(native.probeRouters.map(value => value.binding)).size !== registrations.length
		|| new Set(native.proxies.map(value => value.scope)).size !== registrations.length
		|| new Set(native.proxies.map(value => value.proxyName)).size !== registrations.length
		|| new Set(native.probeRouters.map(value => value.routerName)).size !== registrations.length
		|| new Set(native.trustedSecrets.map(value => value.bindingId)).size !== registrations.length
	) throw new Error('Native runtime configuration does not match the hosted application bindings')
	function registered(binding: BuilderBinding) {
		const configured = registrations.find(value => value.binding.id === binding.id)
		if (!configured || JSON.stringify(configured.binding) !== JSON.stringify(binding)) throw new Error('Native runtime binding changed')
		const scope = `${native.accountId}/${binding.application.appId}/${binding.application.environment}`
		const router = native.probeRouters.find(value => value.scope === scope)
		const proxy = native.proxies.find(value => value.scope === scope)
		const secrets = native.trustedSecrets.find(value => value.bindingId === binding.id)?.secrets
		if (!router || !proxy || !secrets || router.proxyName !== `${binding.application.appId}-proxy` || proxy.proxyName !== router.proxyName) {
			throw new Error('Native runtime router ownership changed')
		}
		return { scope, router, proxy, secrets }
	}
	const callerKeys = [native.key, native.probeKey, native.publishedKey, options.executionKey, options.compilerKey, options.provisioningKey]
	for (const value of registrations) {
		const { secrets } = registered(value.binding)
		const {
			FABRIKA_DATA_INSPECTION_ID: inspectionId,
			FABRIKA_DATA_INSPECTION_KEY: inspectionKey,
			FABRIKA_PROBE_SOURCE_KEY: sourceKey,
			FABRIKA_DATA_IAM_KEY: dataKey,
			FABRIKA_CURSOR_KEY: cursorKey,
		} = secrets
		for (const name of ['FABRIKA_DATA_IAM_KEY', 'FABRIKA_CURSOR_KEY', 'FABRIKA_DATA_INSPECTION_KEY', 'FABRIKA_PROBE_SOURCE_KEY']) {
			hostedCompilerKeySchema.parse(secrets[name])
		}
		if (!inspectionId) throw new Error('Native runtime inspection caller is not configured')
		const keys = [...callerKeys, inspectionKey, sourceKey, dataKey, cursorKey]
		if (new Set(keys).size !== keys.length) throw new Error('Native runtime authorities require distinct scoped credentials')
	}
	const reader = createNativeProxySelectionReader({ accountId: native.accountId, key: native.key, namespace: native.proxySelections })
	const currentVersion = (binding: BuilderBinding, signal: AbortSignal) => {
		const { scope, proxy } = registered(binding)
		return reader.currentVersion({ scope, proxyName: proxy.proxyName }, signal)
	}
	const compiler = createHostedBuilderCompiler({ store: options.store, blobs: options.blobs, config: options.config })
	const journal = new HostedLifecycleStore(options.store)
	const artifactCompiler = createHostedCloudflareArtifactCompiler({
		store: options.store,
		compiler,
		database: native.database,
		artifacts: cloudflareBuilderBlobStore(native.artifacts),
		checkedArtifacts: options.blobs,
		build: createPrivateWorkerBuildClient(native.build, options.executionKey),
		pins: native.pins,
		expectedProxyVersion: currentVersion,
		async readPreviewAdmission(operationId, signal) {
			signal.throwIfAborted()
			const operation = await journal.get(operationId)
			signal.throwIfAborted()
			return operation
		},
		resolvePublishedDeployment: (runId, signal) =>
			withPrivateRpcDeadline(120_000, signal, async signal => {
				const value = await native.published.resolvePublishedDeployment({ secret: native.publishedKey }, { runId })
				signal.throwIfAborted()
				return parseHostedPublishedDeploymentEvidence(value)
			}),
		resolveProbeEnrollment: (input, signal) =>
			withPrivateRpcDeadline(30_000, signal, async signal => {
				const configured = registrations.find(value =>
					value.binding.application.appId === input.target.appId && value.binding.application.environment === input.target.environment
				)
				if (!configured) throw new Error('Native runtime enrollment scope changed')
				const { secrets } = registered(configured.binding)
				const { FABRIKA_DATA_INSPECTION_ID: registrationId, FABRIKA_DATA_INSPECTION_KEY: secret } = secrets
				if (!registrationId || !secret) throw new Error('Native runtime inspection caller is not configured')
				const result = parseInspectDataAuthorityEnrollmentResult(await native.inspection.inspectEnrollment({ registrationId, secret }, input))
				if (!result?.ok) throw new Error('Native runtime enrollment inspection refused')
				signal.throwIfAborted()
				return result.enrollment
			}),
	})
	const preview = createNativeHostedPreview({
		store: options.store,
		config: options.config,
		compiler: artifactCompiler,
		provisioner: options.provisioner,
		iam: options.iam,
		issuer: options.issuer,
		currentVersion,
		verifyRouting(binding, receipt, signal) {
			const { router } = registered(binding)
			return createNativeProbeRoutingClient({
				accountId: native.accountId,
				key: native.key,
				router: { name: router.routerName, initialVersion: router.initialVersion },
				namespace: native.probeRouting,
			}).verify(receipt, signal)
		},
		fetch: options.forwardFetch,
		workflow(binding) {
			const { router, secrets } = registered(binding)
			return createNativeRuntimeRolloutWorkflow({
				accountId: native.accountId,
				apiToken: native.apiToken,
				key: native.key,
				probeKey: native.probeKey,
				iamService: native.iamService,
				checkRecipeDigest: RECIPE_DIGEST,
				probeRouter: { name: router.routerName, initialVersion: router.initialVersion },
				trustedSecrets: secrets,
			}, {
				database: native.rolloutDatabase,
				artifacts: native.artifacts,
				proxySelections: native.proxySelections,
				probeRouting: native.probeRouting,
				approvals: artifactCompiler,
				transport: options.transport,
			})
		},
	})
	return { compiler, artifactCompiler, preview, privateArtifacts: createNativeArtifactsHttp({ compiler: artifactCompiler, key: native.key }) }
}
