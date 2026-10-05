import type { HttpService } from '@fabrika/platform'
import type { NativeHTTPTransport } from '@fabrika/provider-cloudflare/runtime-rollout-contract'
import type { NativeRuntimeRolloutWorkflowPorts } from '@fabrika/provider-cloudflare/runtime-rollout-native/root'
import { z } from 'zod'
import type { CloudflareNativePublishedScope } from './cloudflare-native-provider'
import type { Env } from './env'
import { parseHostedDeliveryBindingsConfig } from './hosted-delivery-binding'
import { HttpNativePublishedArtifacts } from './native-published-artifacts'

export interface CloudflareNativeRuntimeBindings {
	readonly RUNTIME_ROLLOUT_DB?: NativeRuntimeRolloutWorkflowPorts['database']
	readonly EXECUTION_ARTIFACTS?: NativeRuntimeRolloutWorkflowPorts['artifacts']
	readonly RUNTIME_PROXY_SELECTIONS?: NativeRuntimeRolloutWorkflowPorts['proxySelections']
	readonly RUNTIME_PROBE_ROUTING?: NativeRuntimeRolloutWorkflowPorts['probeRouting']
	readonly RUNTIME_PUBLISHED_ARTIFACTS?: HttpService
	readonly FABRIKA_CONTROL_NATIVE_RUNTIME_BINDINGS?: string
	readonly FABRIKA_CONTROL_NATIVE_RUNTIME_SECRETS?: string
	readonly FABRIKA_ROLLOUT_KEY?: string
	readonly FABRIKA_PROBE_KEY?: string
	readonly CLOUDFLARE_ACCOUNT_ID?: string
	readonly CLOUDFLARE_API_TOKEN?: string
	FABRIKA_DELIVERY_COMPILER_KEY?: string
}

const nameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
const keySchema = z.string().min(32).max(1024).regex(/^\S+$/)
const scopesSchema = z.array(
	z.object({
		bindingId: z.string().uuid(),
		appId: z.string().min(1).max(200),
		env: z.string().min(1).max(200),
		iamService: nameSchema,
		checkRecipeDigest: z.string().regex(/^[a-f0-9]{64}$/),
		probeRouter: z.object({ name: nameSchema, initialVersion: z.string().uuid().nullable() }).strict(),
	}).strict(),
).min(1).max(100)
const secretsSchema = z.array(
	z.object({
		bindingId: z.string().uuid(),
		secrets: z.record(z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/), z.string().min(1).max(16_384)),
	}).strict(),
).min(1).max(100)

function parseJson<T>(schema: z.ZodType<T>, text: string): T {
	if (new TextEncoder().encode(text).byteLength > 1_048_576) throw new Error('native runtime configuration exceeds its byte budget')
	const raw: unknown = JSON.parse(text)
	return schema.parse(raw)
}

export function cloudflareNativePublishedScopes(
	bindings: CloudflareNativeRuntimeBindings,
	env: Env,
	transport?: NativeHTTPTransport,
): readonly CloudflareNativePublishedScope[] {
	const nativeNames = [
		'RUNTIME_ROLLOUT_DB',
		'EXECUTION_ARTIFACTS',
		'RUNTIME_PROXY_SELECTIONS',
		'RUNTIME_PROBE_ROUTING',
		'RUNTIME_PUBLISHED_ARTIFACTS',
		'FABRIKA_CONTROL_NATIVE_RUNTIME_BINDINGS',
		'FABRIKA_CONTROL_NATIVE_RUNTIME_SECRETS',
		'FABRIKA_ROLLOUT_KEY',
		'FABRIKA_PROBE_KEY',
	] satisfies Array<keyof CloudflareNativeRuntimeBindings>
	if (nativeNames.every(name => bindings[name] === undefined)) return []
	const {
		RUNTIME_ROLLOUT_DB: database,
		EXECUTION_ARTIFACTS: artifacts,
		RUNTIME_PROXY_SELECTIONS: proxySelections,
		RUNTIME_PROBE_ROUTING: probeRouting,
		RUNTIME_PUBLISHED_ARTIFACTS: service,
		FABRIKA_CONTROL_NATIVE_RUNTIME_BINDINGS: encodedScopes,
		FABRIKA_CONTROL_NATIVE_RUNTIME_SECRETS: encodedSecrets,
	} = bindings
	if (!database || !artifacts || !proxySelections || !probeRouting || !service || encodedScopes === undefined || encodedSecrets === undefined) {
		throw new Error('incomplete native published runtime bindings')
	}
	const accountId = z.string().regex(/^[a-f0-9]{32}$/).parse(bindings.CLOUDFLARE_ACCOUNT_ID)
	const apiToken = keySchema.parse(bindings.CLOUDFLARE_API_TOKEN),
		key = keySchema.parse(bindings.FABRIKA_ROLLOUT_KEY),
		probeKey = keySchema.parse(bindings.FABRIKA_PROBE_KEY)
	if (new Set([apiToken, key, probeKey, bindings.FABRIKA_DELIVERY_COMPILER_KEY]).size !== 4) {
		throw new Error('native runtime transport authorities must be distinct')
	}
	const scopes = parseJson(scopesSchema, encodedScopes), secrets = parseJson(secretsSchema, encodedSecrets)
	if (
		new Set(scopes.map(scope => scope.bindingId)).size !== scopes.length
		|| new Set(scopes.map(scope => `${scope.appId}/${scope.env}`)).size !== scopes.length
		|| new Set(scopes.map(scope => scope.probeRouter.name)).size !== scopes.length
		|| new Set(secrets.map(scope => scope.bindingId)).size !== secrets.length || secrets.length !== scopes.length
	) {
		throw new Error('native runtime scopes must have unique fixed custody')
	}
	const hosted = parseHostedDeliveryBindingsConfig(env.FABRIKA_CONTROL_HOSTED_BINDINGS)
	return scopes.map(scope => {
		const original = hosted.find(entry => entry.bindingId === scope.bindingId), credentials = secrets.find(entry => entry.bindingId === scope.bindingId)
		if (
			original?.registration.provider !== 'cloudflare' || original.registration.appId !== scope.appId
			|| original.registration.env !== scope.env || !credentials
		) throw new Error('native runtime hosted scope changed')
		for (const name of ['FABRIKA_CURSOR_KEY', 'FABRIKA_DATA_IAM_KEY', 'FABRIKA_DATA_INSPECTION_KEY', 'FABRIKA_PROBE_SOURCE_KEY']) {
			keySchema.parse(credentials.secrets[name])
		}
		const { FABRIKA_DATA_INSPECTION_ID: inspectionId } = credentials.secrets
		z.string().min(1).max(200).parse(inspectionId)
		if (
			new Set(['FABRIKA_CURSOR_KEY', 'FABRIKA_DATA_IAM_KEY', 'FABRIKA_DATA_INSPECTION_KEY', 'FABRIKA_PROBE_SOURCE_KEY']
				.map(name => credentials.secrets[name])).size !== 4
		) throw new Error('native runtime read authorities must be distinct')
		if (
			Object.entries(credentials.secrets).some(([name, value]) =>
				name.includes('PROVISIONING') || name.startsWith('CLOUDFLARE_') || name === 'FABRIKA_ROLLOUT_KEY' || name === 'FABRIKA_PROBE_KEY'
				|| name === 'FABRIKA_EXECUTION_KEY' || name === 'FABRIKA_CANDIDATE_PROBE_KEY'
				|| [
					apiToken,
					key,
					probeKey,
					bindings.FABRIKA_DELIVERY_COMPILER_KEY,
					env.FABRIKA_IAM_PROVISIONING_KEY,
					env.FABRIKA_CONTROL_REVISION_PROVISIONING_KEY,
					env.FABRIKA_RUNNER_KEY,
				].includes(value)
			)
		) {
			throw new Error('privileged credentials cannot enter a native trusted runtime')
		}
		return {
			bindingId: scope.bindingId,
			appId: scope.appId,
			env: scope.env,
			configuration: {
				accountId,
				apiToken,
				key,
				probeKey,
				iamService: scope.iamService,
				checkRecipeDigest: scope.checkRecipeDigest,
				probeRouter: scope.probeRouter,
				trustedSecrets: credentials.secrets,
			},
			ports: { database, artifacts, proxySelections, probeRouting, ...(transport === undefined ? {} : { transport }) },
			artifacts: new HttpNativePublishedArtifacts({ service, key }),
		}
	})
}
