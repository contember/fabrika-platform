import type { IamDataAuthorityInspectionRpc } from '@fabrika/auth-core'
import type { SqlDatabase } from '@fabrika/platform'
import type { NativeProxySelectionReadNamespace, NativeRuntimeRolloutWorkflowPorts } from '@fabrika/provider-cloudflare/runtime-rollout-native/root'
import { z } from 'zod'
import type { PrivateWorkerBuildBinding } from '../../../provider-execution-cloudflare/src/artifact-protocol'
import type { NativeBuilderR2Bucket } from './cloudflare-ports'
import { hostedCompilerKeySchema } from './hosted-config'

const nameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
const reservedBindings = new Set([
	'BUILDER_DB',
	'BUILDER_ARTIFACTS',
	'BUILDER_QUEUE',
	'ASSETS',
	'IAM',
	'IAM_DELEGATION',
	'IAM_DATA_ENROLLMENT_INSPECTION',
	'EXECUTION',
	'EXECUTION_DB',
	'EXECUTION_ARTIFACTS',
	'EXECUTION_BUILDS',
	'RUNTIME_ROLLOUT_DB',
	'RUNTIME_PROXY_SELECTIONS',
	'RUNTIME_PROBE_ROUTING',
	'CONTROL_REVISION_PROVISIONING',
	'CONTROL_PUBLISHED_DEPLOYMENT',
])
export const nativeProbeRouterBindingSchema = z.object({
	scope: z.string().min(1).max(200),
	proxyName: nameSchema,
	routerName: nameSchema,
	binding: z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/).refine(
		value => !reservedBindings.has(value),
		'Private probe binding collides with a native root binding',
	),
	initialVersion: z.uuid().nullable(),
}).strict()
export const nativeProxyInitialVersionSchema = z.object({ scope: z.string().min(1).max(200), proxyName: nameSchema, initialVersion: z.uuid() })
	.strict()
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/)
export const nativeArtifactPinsSchema = z.object({ brokerSourceDigest: digestSchema, catalogDigest: digestSchema }).strict()
const nativeTrustedSecretsSchema = z.array(
	z.object({
		bindingId: z.uuid(),
		secrets: z.record(z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/), z.string().min(1).max(16_384)),
	}).strict(),
).min(1).max(100)

function json<T>(schema: z.ZodType<T>, value: string): T {
	if (new TextEncoder().encode(value).byteLength > 1_048_576) throw new Error('Native runtime configuration exceeds its byte budget')
	const parsed: unknown = JSON.parse(value)
	return schema.parse(parsed)
}

export interface NativePublishedDeploymentRpc {
	resolvePublishedDeployment(caller: { secret: string }, input: { runId: string }): Promise<unknown>
}

export interface NativeHostedRuntimeBindings {
	EXECUTION_DB: SqlDatabase
	EXECUTION_ARTIFACTS: NativeBuilderR2Bucket & NativeRuntimeRolloutWorkflowPorts['artifacts']
	EXECUTION_BUILDS: PrivateWorkerBuildBinding
	RUNTIME_ROLLOUT_DB: NativeRuntimeRolloutWorkflowPorts['database']
	RUNTIME_PROXY_SELECTIONS: NativeProxySelectionReadNamespace & NativeRuntimeRolloutWorkflowPorts['proxySelections']
	RUNTIME_PROBE_ROUTING: NativeRuntimeRolloutWorkflowPorts['probeRouting']
	IAM_DATA_ENROLLMENT_INSPECTION: IamDataAuthorityInspectionRpc
	CONTROL_PUBLISHED_DEPLOYMENT: NativePublishedDeploymentRpc
	CLOUDFLARE_ACCOUNT_ID: string
	CLOUDFLARE_API_TOKEN: string
	FABRIKA_ROLLOUT_KEY: string
	FABRIKA_PROBE_KEY: string
	FABRIKA_BUILDER_PUBLISHED_DEPLOYMENT_KEY: string
	FABRIKA_BUILDER_NATIVE_IAM_SERVICE: string
	FABRIKA_BUILDER_NATIVE_ARTIFACT_PINS: string
	FABRIKA_BUILDER_TRUSTED_RUNTIME_SECRETS: string
	RUNTIME_PROBE_ROUTER_CONFIG: string
	RUNTIME_PROXY_SELECTION_CONFIG: string
}

export function configuredNativeHostedRuntime(bindings: Partial<NativeHostedRuntimeBindings>) {
	const {
		EXECUTION_DB: database,
		EXECUTION_ARTIFACTS: artifacts,
		EXECUTION_BUILDS: build,
		RUNTIME_ROLLOUT_DB: rolloutDatabase,
		RUNTIME_PROXY_SELECTIONS: proxySelections,
		RUNTIME_PROBE_ROUTING: probeRouting,
		IAM_DATA_ENROLLMENT_INSPECTION: inspection,
		CONTROL_PUBLISHED_DEPLOYMENT: published,
		FABRIKA_BUILDER_NATIVE_ARTIFACT_PINS: encodedPins,
		FABRIKA_BUILDER_TRUSTED_RUNTIME_SECRETS: encodedSecrets,
		RUNTIME_PROBE_ROUTER_CONFIG: encodedRouters,
		RUNTIME_PROXY_SELECTION_CONFIG: encodedProxies,
	} = bindings
	if (
		!database || !artifacts || !build || !rolloutDatabase || !proxySelections || !probeRouting || !inspection || !published
		|| !encodedPins || !encodedSecrets || !encodedRouters || !encodedProxies
	) throw new Error('Native hosted runtime bindings are not configured')
	return {
		database,
		artifacts,
		build,
		rolloutDatabase,
		proxySelections,
		probeRouting,
		inspection,
		published,
		accountId: z.string().regex(/^[a-f0-9]{32}$/).parse(bindings.CLOUDFLARE_ACCOUNT_ID),
		apiToken: hostedCompilerKeySchema.parse(bindings.CLOUDFLARE_API_TOKEN),
		key: hostedCompilerKeySchema.parse(bindings.FABRIKA_ROLLOUT_KEY),
		probeKey: hostedCompilerKeySchema.parse(bindings.FABRIKA_PROBE_KEY),
		publishedKey: hostedCompilerKeySchema.parse(bindings.FABRIKA_BUILDER_PUBLISHED_DEPLOYMENT_KEY),
		iamService: nameSchema.parse(bindings.FABRIKA_BUILDER_NATIVE_IAM_SERVICE),
		pins: json(nativeArtifactPinsSchema, encodedPins),
		trustedSecrets: json(nativeTrustedSecretsSchema, encodedSecrets),
		probeRouters: json(z.array(nativeProbeRouterBindingSchema).min(1).max(100), encodedRouters),
		proxies: json(z.array(nativeProxyInitialVersionSchema).min(1).max(100), encodedProxies),
	}
}
