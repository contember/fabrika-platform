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

/** The IAM a namespace's proxy asks, and the key IAM knows a proxy by: Control hands both to every proxy it runs. */
export const AZURE_PROXY_IAM_URL = 'FABRIKA_AZURE_PROXY_IAM_URL'
export const AZURE_PROXY_IAM_KEY = 'FABRIKA_AZURE_PROXY_IAM_KEY'
/** What Control derives the passwords of the namespaces' database servers from (`namespace-database.ts`): Azure's alone. */
export const AZURE_DATABASE_KEY = 'FABRIKA_AZURE_DATABASE_KEY'

/**
 * Each service's Azure variables beside the model's. Control's are the installation's coordinates
 * (`azureControlVariables`), the image an application's build starts from and what a namespace's proxy is built from and
 * asks; the template writes every one itself but the last three, which `platform-secrets.ts` settles. A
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
		derived('FABRIKA_AZURE_FILES_ACCOUNT'),
		derived('FABRIKA_AZURE_BASE_IMAGE'),
		derived('FABRIKA_AZURE_PROXY_REPOSITORY'),
		derived('FABRIKA_AZURE_PROXY_COMMIT_SHA'),
		derived(AZURE_PROXY_IAM_URL),
		{ kind: 'generated', name: AZURE_PROXY_IAM_KEY, secret: 'proxyKey' },
		{ kind: 'derived', name: AZURE_DATABASE_KEY, sensitive: true },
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
