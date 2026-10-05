import type { DeliveryRegistrationIdentityDto } from '@fabrika/control-contract'
import type { JsonValue } from '@fabrika/provider-contract'
import { parseStoredEnvelope } from './api/provider-envelope'
import type { ControlRepositories } from './db'

export function canonicalDeliveryJson(value: JsonValue): string {
	if (value === null || typeof value !== 'object') return JSON.stringify(value)
	if (Array.isArray(value)) return `[${value.map(canonicalDeliveryJson).join(',')}]`
	return `{${
		Object.keys(value).sort().map((key) => {
			const entry = value[key]
			if (entry === undefined) throw new Error('invalid canonical delivery value')
			return `${JSON.stringify(key)}:${canonicalDeliveryJson(entry)}`
		}).join(',')
	}}`
}

/** Secret values, vault identities, credentials and credential hashes never participate. */
export async function deliveryRegistrationIdentity(
	repositories: ControlRepositories,
	appId: string,
	env: string,
): Promise<DeliveryRegistrationIdentityDto> {
	const app = await repositories.registry.getApp(appId)
	const environment = await repositories.registry.getAppEnv(appId, env)
	if (app === null || environment === null) throw new Error('delivery registration is missing')
	const namespace = environment.namespace_id === null ? null : await repositories.registry.getDeploymentNamespace(environment.namespace_id)
	if (environment.namespace_id !== null && namespace === null) throw new Error('delivery namespace is missing')
	const variables = (await repositories.registry.getAppVarsForEnv(appId, env)).map((row) => ({ env: row.env, name: row.name, value: row.value }))
	variables.sort(compareCanonicalValues)
	const secrets = (await repositories.registry.getAppSecretsForEnv(appId, env)).map((row) => ({ env: row.env, name: row.name }))
	secrets.sort(compareCanonicalValues)
	const publicOrigins = (await repositories.registry.listAppEnvs(appId)).map((row) => ({ env: row.env, publicOrigin: row.public_origin }))
	publicOrigins.sort(compareCanonicalValues)
	const target = parseStoredEnvelope(environment.provider_target_json, 'delivery target')
	const artifact = parseStoredEnvelope(environment.provider_artifact_json, 'delivery artifact')
	const canonical = canonicalDeliveryJson({
		version: 1,
		app: {
			id: app.id,
			repoUrl: app.repo_url,
			defaultBranch: app.default_branch,
			workerDir: app.worker_dir,
			buildCommand: app.build_cmd,
			configPath: app.config_path,
			connectionId: app.github_connection_id,
			installationId: app.github_installation_id,
		},
		environment: {
			appId: environment.app_id,
			env: environment.env,
			provider: environment.provider,
			domain: environment.domain,
			publicOrigin: environment.public_origin,
			triggerRef: environment.trigger_ref,
			namespaceId: environment.namespace_id,
			target: { provider: target.provider, version: target.version, payload: target.payload },
			artifact: { provider: artifact.provider, version: artifact.version, payload: artifact.payload },
		},
		namespace: namespace === null ? null : {
			id: namespace.id,
			env: namespace.env,
			provider: namespace.provider,
			exclusiveAppId: namespace.exclusive_app_id,
			target: (() => {
				const envelope = parseStoredEnvelope(namespace.provider_target_json, 'delivery namespace target')
				return { provider: envelope.provider, version: envelope.version, payload: envelope.payload }
			})(),
		},
		variables,
		secrets,
		publicOrigins,
	})
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical))
	const sha256 = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
	return { appId, env, provider: environment.provider, sha256 }
}

function compareCanonicalValues(left: JsonValue, right: JsonValue): number {
	const leftJson = canonicalDeliveryJson(left)
	const rightJson = canonicalDeliveryJson(right)
	return leftJson < rightJson ? -1 : leftJson > rightJson ? 1 : 0
}
