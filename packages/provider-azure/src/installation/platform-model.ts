// The installation model (ADR-0092) as Azure renders it: the neutral model with Control's Azure entry points, and the
// Azure provider's own variables with the model's kinds. What stays Azure's own (sizes, probes, ingress, which variable
// goes through a vault) is in `platform-services.ts`. The operator's choices are another model, `model.ts`.

import {
	checkProviderVariables,
	type ModelVariable,
	type PlatformInstallationModel,
	platformInstallationModel,
	type PlatformService,
} from '@fabrika/installation-init'

/** The services of the one image (`platform-services.ts`). The proxy has an image and an ingress of its own (`platform-proxy.ts`). */
export const AZURE_RENDERED_SERVICES = ['iam', 'control', 'operations'] as const
export type AzureRenderedService = (typeof AZURE_RENDERED_SERVICES)[number]

/** The platform installation every Azure release renders, with Control's Azure composition root. */
export const azurePlatformModel: PlatformInstallationModel = platformInstallationModel({
	control: {
		migrate: 'packages/control/src/azure/migrate.ts',
		server: 'packages/control/src/azure/server.ts',
		job: 'packages/control/src/azure/cron.ts',
	},
})

const derived = (name: string): ModelVariable => ({ kind: 'derived', name, sensitive: false })

/**
 * Each service's Azure variables beside the model's. Control's are the installation's coordinates
 * (`azureControlVariables`) and the image an application's build starts from; the template writes every one itself. A
 * bucket's `_CREDENTIALS` and `_CLIENT_ID` are under the model's bucket prefixes (`data`), not here.
 */
export const AZURE_PROVIDER_VARIABLES: Readonly<Record<PlatformService, readonly ModelVariable[]>> = {
	iam: [],
	operations: [],
	proxy: [],
	control: checkProviderVariables(azurePlatformModel, 'control', [
		derived('FABRIKA_AZURE_CLIENT_ID'),
		derived('FABRIKA_AZURE_SUBSCRIPTION_ID'),
		derived('FABRIKA_AZURE_RESOURCE_GROUP'),
		derived('FABRIKA_AZURE_LOCATION'),
		derived('FABRIKA_AZURE_REGISTRY'),
		derived('FABRIKA_AZURE_VIRTUAL_NETWORK'),
		derived('FABRIKA_AZURE_BASE_IMAGE'),
		derived('FABRIKA_AZURE_PROXY_REPOSITORY'),
		derived('FABRIKA_AZURE_PROXY_COMMIT_SHA'),
	]),
}

/**
 * Whether a variable's value is a credential, so it reaches its service from the service's vault and never through the
 * template: every generated secret, a database's URL (it holds the password), and what the model marks sensitive.
 */
export function isAzureSecretVariable(variable: ModelVariable): boolean {
	if (variable.kind === 'generated') return true
	if (variable.kind === 'data') return 'database' in variable
	return 'sensitive' in variable && variable.sensitive
}
