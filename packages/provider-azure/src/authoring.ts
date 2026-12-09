// An application's Azure config: `export default defineApp({ id })` in `fabrika.config.ts`. A contract application on
// Azure declares nothing about its infrastructure: the provider renders its image from `contractRecipe` and its container
// app from the contract, so the config carries the app id and the provider-neutral fields only.

import { CONTRACT_APP_ID_PATTERN } from '@fabrika/app/build'
import { APP_PROVIDER, type AppConfigBase, isProviderAuthoredApp, type ProviderAuthoredApp } from '@fabrika/provider-contract'
import { z } from 'zod'
import { AZURE_PROVIDER } from './codecs'

/** What an Azure application declares. */
export type AzureAppConfig = AppConfigBase

/** The config `defineApp` answers: what `authoredAppProvider` reads as `azure`. */
export type AzureAuthoredAppConfig = AzureAppConfig & ProviderAuthoredApp<typeof AZURE_PROVIDER>

/** The contract's application id rule: every Azure application is a contract application. */
export const defineApp = (config: AzureAppConfig): AzureAuthoredAppConfig => {
	if (typeof config.id !== 'string' || !CONTRACT_APP_ID_PATTERN.test(config.id)) {
		throw new Error('defineApp: `id` is lowercase letters, digits and hyphens, starting with a letter or a digit')
	}
	return { ...config, [APP_PROVIDER]: AZURE_PROVIDER }
}

const azureAppConfigSchema = z.object({ id: z.string().regex(CONTRACT_APP_ID_PATTERN) })

export const isAzureAppConfig = (value: unknown): value is AzureAuthoredAppConfig =>
	isProviderAuthoredApp(value, AZURE_PROVIDER) && azureAppConfigSchema.safeParse(value).success
