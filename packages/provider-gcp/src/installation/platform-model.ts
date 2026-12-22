// The installation model (ADR-0092) as Google Cloud renders it: the neutral model with Control's Google entry points,
// and the provider's own variables with the model's kinds. What stays Google's own (sizes, probes, which variable is a
// key of a Secret) is in `platform-services.ts`.

import {
	checkProviderVariables,
	type ModelVariable,
	type PlatformInstallationModel,
	platformInstallationModel,
	type PlatformService,
} from '@fabrika/installation-init'

/** The services of the one image (`platform-services.ts`). The proxy has an image and a public route of its own. */
export const GCP_RENDERED_SERVICES = ['iam', 'control', 'operations'] as const
export type GcpRenderedService = (typeof GCP_RENDERED_SERVICES)[number]

/** The platform installation every Google Cloud release renders, with Control's Google composition root. */
export const gcpPlatformModel: PlatformInstallationModel = platformInstallationModel({
	control: {
		migrate: 'packages/control/src/gcp/migrate.ts',
		server: 'packages/control/src/gcp/server.ts',
		job: 'packages/control/src/gcp/cron.ts',
	},
})

const derived = (name: string): ModelVariable => ({ kind: 'derived', name, sensitive: false })

/** The IAM a namespace's proxy asks, and the key IAM knows a proxy by: Control hands both to every proxy it runs. */
export const GCP_PROXY_IAM_URL = 'FABRIKA_GCP_PROXY_IAM_URL'
export const GCP_PROXY_IAM_KEY = 'FABRIKA_GCP_PROXY_IAM_KEY'
/** The installation's own hosts, which Control gives no application. */
export const GCP_INSTALLATION_HOSTS = 'FABRIKA_GCP_INSTALLATION_HOSTS'
/** What Control derives the passwords of the namespaces' databases from (`namespace-database.ts`). */
export const GCP_DATABASE_KEY = 'FABRIKA_GCP_DATABASE_KEY'

/**
 * Each service's variables beside the model's. Control's (`packages/control/src/gcp/provider.ts`) are the installation's
 * coordinates (`gcpControlVariables`) and the release's, which the renderer writes itself, and the last four, which it is
 * given.
 */
export const GCP_PROVIDER_VARIABLES: Readonly<Record<PlatformService, readonly ModelVariable[]>> = {
	iam: [],
	operations: [],
	proxy: [],
	control: checkProviderVariables(gcpPlatformModel, 'control', [
		derived('FABRIKA_GCP_PROJECT_ID'),
		derived('FABRIKA_GCP_REGION'),
		derived('FABRIKA_GCP_NETWORK'),
		derived('FABRIKA_GCP_DATABASE_RANGE'),
		derived('FABRIKA_GCP_CLUSTER'),
		derived('FABRIKA_GCP_REPOSITORY'),
		derived('FABRIKA_GCP_BUILD_SERVICE_ACCOUNT'),
		derived('FABRIKA_GCP_SOURCES_BUCKET'),
		derived('FABRIKA_GCP_BUILD_LOGS_BUCKET'),
		derived('FABRIKA_GCP_CERTIFICATE_MAP'),
		derived('FABRIKA_GCP_BALANCER_ADDRESS'),
		derived('FABRIKA_GCP_GATEWAY'),
		derived('FABRIKA_GCP_CONTROL_SERVICE_ACCOUNT'),
		derived('FABRIKA_GCP_BASE_IMAGE'),
		derived('FABRIKA_GCP_PROXY_REPOSITORY'),
		derived('FABRIKA_GCP_PROXY_COMMIT_SHA'),
		derived(GCP_PROXY_IAM_URL),
		derived(GCP_INSTALLATION_HOSTS),
		{ kind: 'generated', name: GCP_PROXY_IAM_KEY, secret: 'proxyKey' },
		{ kind: 'derived', name: GCP_DATABASE_KEY, sensitive: true },
	]),
}

/**
 * Whether a variable's value is a credential, so it reaches its service from a Secret and is never in a Deployment:
 * every generated secret, a database's URL (it holds the password), and what the model marks sensitive.
 */
export function isGcpSecretVariable(variable: ModelVariable): boolean {
	if (variable.kind === 'generated') return true
	if (variable.kind === 'data') return 'database' in variable
	return 'sensitive' in variable && variable.sensitive
}
