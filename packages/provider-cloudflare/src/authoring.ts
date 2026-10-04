import { APP_PROVIDER, type AppConfigBase, isProviderAuthoredApp, type ProviderAuthoredApp } from '@fabrika/provider-contract'
import type { Worker } from 'oblaka-iac'

/** Inputs used to materialize one environment's Cloudflare resource graph. */
export interface ResourceContext {
	readonly env: string
	readonly domain?: string
}

/** A Cloudflare app config loaded from `fabrika.config.ts` inside the runner checkout. */
export interface CloudflareAppConfigInput extends AppConfigBase {
	readonly resources: (ctx: ResourceContext) => Worker
	readonly runtimeRoles?: {
		readonly trusted: string
		readonly generated: string
	}
}

export type CloudflareAppConfig = CloudflareAppConfigInput & ProviderAuthoredApp<'cloudflare'>

export const isCloudflareRuntimeRoles = (value: unknown): value is NonNullable<CloudflareAppConfigInput['runtimeRoles']> =>
	typeof value === 'object'
	&& value !== null
	&& !Array.isArray(value)
	&& Object.keys(value).length === 2
	&& Object.keys(value).every((key) => key === 'trusted' || key === 'generated')
	&& 'trusted' in value
	&& typeof value.trusted === 'string'
	&& /^[a-z0-9][a-z0-9-]{0,62}$/.test(value.trusted)
	&& 'generated' in value
	&& typeof value.generated === 'string'
	&& /^[a-z0-9][a-z0-9-]{0,62}$/.test(value.generated)
	&& value.trusted !== value.generated

/** Preserve literal inference while validating the provider's required app id. */
export function defineApp(config: CloudflareAppConfigInput): CloudflareAppConfig {
	if (typeof config.id !== 'string' || config.id.trim() === '') {
		throw new Error('defineApp: `id` is required and must be a non-empty string')
	}
	if (config.runtimeRoles !== undefined && !isCloudflareRuntimeRoles(config.runtimeRoles)) {
		throw new Error('cloudflare: invalid runtimeRoles')
	}
	return {
		...config,
		...(config.runtimeRoles === undefined ? {} : { runtimeRoles: Object.freeze({ ...config.runtimeRoles }) }),
		[APP_PROVIDER]: 'cloudflare',
	}
}

/** Narrow an imported module default without trusting code from the checkout. */
export const isCloudflareAppConfig = (value: unknown): value is CloudflareAppConfig =>
	isProviderAuthoredApp(value, 'cloudflare')
	&& typeof value === 'object'
	&& value !== null
	&& 'id' in value
	&& typeof value.id === 'string'
	&& value.id.trim() !== ''
	&& 'resources' in value
	&& typeof value.resources === 'function'
	&& (!('runtimeRoles' in value) || value.runtimeRoles === undefined || isCloudflareRuntimeRoles(value.runtimeRoles))
