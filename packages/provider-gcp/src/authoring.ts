// An application's Google Cloud config: `export default defineApp({ id })` in `fabrika.config.ts`. A contract application
// on Google Cloud declares nothing about its infrastructure: the provider renders its image from `contractRecipe` and
// its Deployment from the contract, so the config carries the app id and the provider-neutral fields only.

import { CONTRACT_APP_ID_PATTERN } from '@fabrika/app/build'
import { APP_PROVIDER, type AppConfigBase, isProviderAuthoredApp, type ProviderAuthoredApp } from '@fabrika/provider-contract'
import { z } from 'zod'
import { GCP_PROVIDER } from './codecs'

/**
 * The longest id whose environment's Kubernetes names fit a DNS label's 63 characters with an environment name of up to
 * 13: the longest of them, the migration Job's, adds `m<nn>-`, `-<env>` and an 8-character suffix to it.
 */
export const GCP_APP_ID_MAX = 36

/** What a Google Cloud application declares. */
export type GcpAppConfig = AppConfigBase

/** The config `defineApp` answers: what `authoredAppProvider` reads as `gcp`. */
export type GcpAuthoredAppConfig = GcpAppConfig & ProviderAuthoredApp<typeof GCP_PROVIDER>

/** The contract's application id rule: every Google Cloud application is a contract application. */
export const defineApp = (config: GcpAppConfig): GcpAuthoredAppConfig => {
	if (typeof config.id !== 'string' || !CONTRACT_APP_ID_PATTERN.test(config.id)) {
		throw new Error('defineApp: `id` is lowercase letters, digits and hyphens, starting with a letter or a digit')
	}
	// Narrower than the contract's rule, and said here so an author sees it before a registration does: the id is part
	// of every Kubernetes name of its environments.
	if (config.id.length > GCP_APP_ID_MAX) throw new Error(`defineApp: on Google Cloud \`id\` has at most ${GCP_APP_ID_MAX} characters`)
	return { ...config, [APP_PROVIDER]: GCP_PROVIDER }
}

const gcpAppConfigSchema = z.object({ id: z.string().regex(CONTRACT_APP_ID_PATTERN) })

export const isGcpAppConfig = (value: unknown): value is GcpAuthoredAppConfig =>
	isProviderAuthoredApp(value, GCP_PROVIDER) && gcpAppConfigSchema.safeParse(value).success
