// The platform's services on Azure, rendered from the installation model (ADR-0092) as two templates for the platform's
// group: the job that sets the database up, and IAM, Control and Operations with their scheduled jobs. The foundation
// (`platform-template.ts`) has made what they name: the managed environment, the identities, the vaults, the database
// and the storage. The proxy, the one public service, is `platform-proxy.ts`'s, over the parts exported here. `apply.ts`
// deploys them all.
//
// - **The setup before the services, on install and on every upgrade.** Its template is its own, so the operator's
//   command can deploy it, run the job to its end and only then deploy the services: their migrations need the users
//   and the databases the setup makes.
// - **No credential in a template.** The operator's command writes each one into the vault of the service that reads it
//   and hands this renderer the version Key Vault answered. The app names that version, so a value changed in the vault
//   reaches a service with a deploy and never on its own (a reference without a version is followed within half an
//   hour, and restarts the app). A credential given as a plain value is refused, and so is a variable the model does
//   not name, unless it goes through the vault: which of the mail's variables are credentials, only the mail's
//   provider knows.
// - **A changed secret makes a new revision.** Azure makes one only for a change of the app's template, which a secret
//   is not part of, so each server carries a digest of the versions it reads. The revision's name is Azure's: a suffix
//   derived from the content would name an old revision again when a value goes back to what it was.
// - **Plain TCP inside the environment**, on the service's own port, so `http://iam:3000` works as it does on every
//   cloud. The HTTP ingress would end a request after 240 seconds, redirect to HTTPS, and choose the app by the `Host`
//   header, which the proxy passes on from the browser.
// - **Any app of the environment can reach any of the three.** Azure has no rule between two apps of one environment,
//   as AWS's security groups are. The environment is the platform's alone, and each service checks its caller's key.
// - **Migrations as each service starts**, `migrate` then `server` in one container, as on the other clouds; the
//   migration runner's lock makes a second replica wait. Azure has no setting for an init process, as ECS has, so a
//   replica stopped during its migration or a job's pass does not hear the SIGTERM and is killed once Azure's grace
//   period ends. The server replaces the shell and handles the signal itself.
// - **A scheduled job for each service's maintenance**, on the model's own schedule in UTC, with the service's identity,
//   variables and secrets. A pass that starts before a new release's migration ends may fail; the next one follows. A
//   job's own claims and locks make two passes at once safe, which Azure does not rule out.
// - **An identity reaches the containers only where the code asks for a token**: Control's (Resource Manager, its run
//   logs) and Operations' (its objects). IAM's and the setup's pull the image and read the vault, both done by Azure.
//
// UNVERIFIED, from Microsoft's reference and none deployed: that an internal TCP ingress answers on the app's name and
// port, and how long it keeps an idle connection; that a new version of a secret is read before the revision that needs
// it starts; that a job's executions read the secrets the job names then; that a template may give a fraction of a CPU
// as a number.

import { type ModelVariable, type PlatformService, staticEnvironment, variableKey } from '@fabrika/installation-init'
import { PLATFORM_DATABASE_SERVICES } from '@fabrika/platform-node/database-setup'
import { createHash } from 'node:crypto'
import { armResourcePath } from '../azure/arm'
import { CONTAINER_APPS_API_VERSION } from '../azure/container-apps'
import { IDENTITY_API_VERSION } from '../azure/placement'
import { COMMIT_SHA } from '../codecs'
import { azureSecretName } from '../workloads'
import { azureControlVariables, type AzureCoordinates } from './coordinates'
import { AZURE_DATABASE_SETUP_VARIABLES, azureDatabaseSetupPasswordVariable } from './database-setup-main'
import { type AzureGroupTemplate, GROUP_SCHEMA, type Json, type TemplateResource } from './group-template'
import { AZURE_SERVICES_REPOSITORY } from './images'
import { azureDatabaseHost } from './platform-database'
import {
	AZURE_PROVIDER_VARIABLES,
	AZURE_RENDERED_SERVICES,
	azurePlatformModel,
	type AzureRenderedService,
	isAzureSecretVariable,
} from './platform-model'
import { OPERATIONS_CONTAINER, platformIdentities, type PlatformIdentity, RUN_LOGS_CONTAINER } from './platform-storage'
import { AZURE_PLATFORM_RESOURCE } from './platform-template'
import { platformVaultName } from './platform-vaults'

/** The job that sets the database up, in the platform's environment. */
export const AZURE_SETUP_JOB = 'setup'
/** A service's scheduled job. Its container app has the service's own name, which the others dial it by. */
export const azureServiceJob = (service: AzureRenderedService): string => `${service}-job`
/** The variable with the digest of the secret versions a server reads: nothing reads it, its change makes a revision. */
export const AZURE_SECRET_VERSIONS_DIGEST = 'FABRIKA_AZURE_SECRET_VERSIONS'
/** The public repository a namespace's proxy is built from: Control reads it without a credential. */
export const AZURE_PLATFORM_REPOSITORY_URL = 'https://github.com/contember/fabrika-platform'

/** vCPU; the memory is twice as many GiB. Control serves the console and drives the deploys. */
export const AZURE_SERVICE_CPU: Readonly<Record<AzureRenderedService | 'setup', number>> = { iam: 0.25, control: 0.5, operations: 0.25, setup: 0.25 }
/** How long one pass of a scheduled job, and the setup, may run. */
export const AZURE_JOB_TIMEOUT_SECONDS = 30 * 60
export const AZURE_SETUP_TIMEOUT_SECONDS = 10 * 60

const IMAGE_DIGEST = /^sha256:[0-9a-f]{64}$/
const IMAGE_BY_DIGEST = /^[a-z0-9][a-z0-9._:/-]{0,254}@sha256:[0-9a-f]{64}$/
/** A secret's version, as Key Vault answers it. */
const SECRET_VERSION = /^[0-9a-f]{32}$/

/** What one service reads beside what the template writes itself. */
export interface AzureServiceVariables {
	/** The variables that are no credential, with their values. */
	readonly values: ReadonlyMap<string, string>
	/** The variables whose value is in the service's vault (`azureSecretName`), each with its secret's version. */
	readonly secretVersions: ReadonlyMap<string, string>
}

export interface AzureServicesInput {
	readonly coordinates: AzureCoordinates
	/** The digest the services' image was pushed under (`images.ts`). */
	readonly servicesDigest: string
	/** The Bun image an application's build starts from, by digest. */
	readonly baseImage: string
	/** The release's commit, which the proxy of a namespace made from now on is pinned to (ADR-0045). */
	readonly commitSha: string
	readonly variables: Readonly<Record<AzureRenderedService, AzureServiceVariables>>
}

export interface AzureSetupInput {
	readonly coordinates: AzureCoordinates
	readonly servicesDigest: string
	/** The version of each password in the setup's vault, by its variable (`azureSetupSecretVariables`). */
	readonly secretVersions: ReadonlyMap<string, string>
}

/** The setup's variables that are passwords, each a secret of its vault. */
export const azureSetupSecretVariables: readonly string[] = [
	AZURE_DATABASE_SETUP_VARIABLES.adminPassword,
	...PLATFORM_DATABASE_SERVICES.map(azureDatabaseSetupPasswordVariable),
]

/** A value a template carries as it is: Resource Manager reads a string in brackets as an expression unless the first is doubled. */
export const templateLiteral = (value: string): string => (value.startsWith('[') && value.endsWith(']') ? `[${value}` : value)

const refuse = (what: string): never => {
	throw new Error(`azure services: ${what}`)
}

export type Variables = ReadonlyArray<readonly [name: string, value: string]>

/** What every workload of the platform is made of, for one identity and one image of the installation's registry. */
export function platformWorkload(coordinates: AzureCoordinates, identity: PlatformIdentity, pushed: { repository: string; digest: string }) {
	if (!IMAGE_DIGEST.test(pushed.digest)) refuse(`${pushed.repository}'s digest is not one`)
	const scope = { subscriptionId: coordinates.subscriptionId, resourceGroup: coordinates.platformResourceGroup }
	const controlIdentity = coordinates.control.identityId.split('/').at(-1) ?? ''
	const identityId = armResourcePath(scope, 'Microsoft.ManagedIdentity', ['userAssignedIdentities', platformIdentities({ controlIdentity })[identity]])
	const registry = `${coordinates.registry}.azurecr.io`
	const vault = platformVaultName(coordinates.keyVaultPrefix, identity)
	// The code of these two asks for tokens; the others' identity is Azure's to use, never the container's.
	const lifecycle = identity === 'control' || identity === 'operations' ? 'Main' : 'None'
	return {
		/** The identity's client id, which the identity's own resource answers when the template is deployed. */
		clientId: `[reference('${identityId}', '${IDENTITY_API_VERSION}').clientId]`,
		image: `${registry}/${pushed.repository}@${pushed.digest}`,
		resource: (
			type: 'containerApps' | 'jobs',
			name: string,
			secretVersions: ReadonlyMap<string, string>,
			configuration: Readonly<Record<string, Json>>,
			template: Readonly<Record<string, Json>>,
		): TemplateResource => ({
			type: `Microsoft.App/${type}`,
			apiVersion: CONTAINER_APPS_API_VERSION,
			name,
			location: coordinates.location,
			identity: { type: 'UserAssigned', userAssignedIdentities: { [identityId]: {} } },
			properties: {
				environmentId: armResourcePath(scope, 'Microsoft.App', ['managedEnvironments', AZURE_PLATFORM_RESOURCE]),
				workloadProfileName: 'Consumption',
				configuration: {
					...configuration,
					registries: [{ server: registry, identity: identityId }],
					identitySettings: [{ identity: identityId, lifecycle }],
					secrets: [...secretVersions].map(([variable, version]) => ({
						name: azureSecretName(variable),
						keyVaultUrl: `https://${vault}.vault.azure.net/secrets/${azureSecretName(variable)}/${version}`,
						identity: identityId,
					})),
				},
				template,
			},
		}),
	}
}

/** A container; `command` is `undefined` where the image starts itself. */
export const platformContainer = (
	name: string,
	image: string,
	cpu: number,
	command: readonly string[] | undefined,
	variables: Variables,
	secretVersions: ReadonlyMap<string, string>,
): Readonly<Record<string, Json>> => ({
	name,
	image,
	...(command === undefined ? {} : { command: [...command] }),
	env: [
		...variables.map(([variable, value]) => ({ name: variable, value })),
		...[...secretVersions.keys()].map((variable) => ({ name: variable, secretRef: azureSecretName(variable) })),
	],
	resources: { cpu, memory: `${cpu * 2}Gi` },
})

/** A template for the platform's group, without a parameter or an output. */
export const platformGroupTemplate = (resources: readonly TemplateResource[]): AzureGroupTemplate => ({
	$schema: GROUP_SCHEMA,
	contentVersion: '1.0.0.0',
	parameters: {},
	resources,
	outputs: {},
})

/** `versions` in the order of their variables' names, or an error naming the variable whose version is not one. */
function checkedVersions(whose: string, versions: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
	const sorted = [...versions].sort(([one], [other]) => (one < other ? -1 : 1))
	for (const [variable, version] of sorted) {
		if (!SECRET_VERSION.test(version)) refuse(`${whose} ${variable} has no version of a secret`)
	}
	return new Map(sorted)
}

/** The setup's job, started by the operator's command and by nothing else. */
export function azureSetupTemplate(input: AzureSetupInput): AzureGroupTemplate {
	const versions = checkedVersions("the setup's", input.secretVersions)
	const missing = azureSetupSecretVariables.find((variable) => !versions.has(variable))
	if (missing !== undefined) refuse(`the setup's ${missing} is not given`)
	const extra = [...versions.keys()].find((variable) => !azureSetupSecretVariables.includes(variable))
	if (extra !== undefined) refuse(`the setup reads no ${extra}`)
	const workload = platformWorkload(input.coordinates, 'setup', { repository: AZURE_SERVICES_REPOSITORY, digest: input.servicesDigest })
	const variables: Variables = [[AZURE_DATABASE_SETUP_VARIABLES.host, azureDatabaseHost(input.coordinates.databaseServer)]]
	const command = ['bun', 'packages/provider-azure/src/installation/database-setup-main.ts']
	return platformGroupTemplate([
		workload.resource('jobs', AZURE_SETUP_JOB, versions, {
			triggerType: 'Manual',
			replicaTimeout: AZURE_SETUP_TIMEOUT_SECONDS,
			// Once: a setup that failed is the install's failure, which the operator reads.
			replicaRetryLimit: 0,
			manualTriggerConfig: { parallelism: 1, replicaCompletionCount: 1 },
		}, { containers: [platformContainer('setup', workload.image, AZURE_SERVICE_CPU.setup, command, variables, versions)] }),
	])
}

/** A bucket's coordinates under its prefix, as `openBlobStore` reads them with the managed identity. */
function bucketVariables(coordinates: AzureCoordinates, variable: ModelVariable, clientId: string): Variables {
	if (!('bucket' in variable)) return []
	return [
		[`${variable.prefix}_CREDENTIALS`, 'managed-identity'],
		[`${variable.prefix}_ENDPOINT`, `https://${coordinates.storageAccount}.blob.core.windows.net`],
		[`${variable.prefix}_BUCKET`, variable.bucket === 'runLogs' ? RUN_LOGS_CONTAINER : OPERATIONS_CONTAINER],
		[`${variable.prefix}_CLIENT_ID`, clientId],
	]
}

/** The variables the template writes itself: the model's fixed ones and addresses, the buckets, and Azure's own. */
function ownVariables(input: AzureServicesInput, service: AzureRenderedService, clientId: string): Variables {
	const provider: Readonly<Record<string, string>> = service === 'control'
		? {
			...azureControlVariables(input.coordinates),
			FABRIKA_AZURE_BASE_IMAGE: input.baseImage,
			FABRIKA_AZURE_PROXY_REPOSITORY: AZURE_PLATFORM_REPOSITORY_URL,
			FABRIKA_AZURE_PROXY_COMMIT_SHA: input.commitSha,
		}
		: {}
	return [
		...staticEnvironment(azurePlatformModel, service),
		...azurePlatformModel.services[service].environment.flatMap((variable) => bucketVariables(input.coordinates, variable, clientId)),
		...Object.entries(provider),
	]
}

/**
 * A service's variables as given, or an error naming the one that is missing, is the template's own, is unknown, or
 * comes the wrong way: a credential as a value, or a plain variable from the vault. Never a value.
 */
export function checkedVariables(service: PlatformService, given: AzureServiceVariables, own: Variables): AzureServiceVariables {
	const model = azurePlatformModel.services[service].environment
	const declared = new Map([...model, ...AZURE_PROVIDER_VARIABLES[service]].map((variable) => [variableKey(variable), variable]))
	const written = new Set([...own.map(([name]) => name), AZURE_SECRET_VERSIONS_DIGEST])
	const mails = model.some((variable) => 'family' in variable)
	// `email` and a bucket's prefix are the model's names for several variables and are none themselves.
	const groups = new Set(model.filter((variable) => 'family' in variable || 'bucket' in variable).map(variableKey))
	for (const name of [...given.values.keys(), ...given.secretVersions.keys()]) {
		if (written.has(name)) refuse(`${service}'s ${name} is the template's own`)
		if (groups.has(name)) refuse(`${service} reads no ${name}`)
	}
	for (const name of given.values.keys()) {
		const variable = declared.get(name)
		if (variable === undefined && !mails) return refuse(`${service} reads no ${name}`)
		if (variable === undefined) return refuse(`${service}'s ${name} is not one the model names: it goes through the vault`)
		if (isAzureSecretVariable(variable)) refuse(`${service}'s ${name} is a credential: it goes through the vault`)
	}
	for (const name of given.secretVersions.keys()) {
		const variable = declared.get(name)
		if (variable === undefined && !mails) refuse(`${service} reads no ${name}`)
		if (variable !== undefined && !isAzureSecretVariable(variable)) refuse(`${service}'s ${name} is no credential: it is a plain value`)
	}
	for (const [name, variable] of declared) {
		const optional = 'when' in variable && variable.when !== undefined
		if (optional || 'bucket' in variable || written.has(name)) continue
		if (!given.values.has(name) && !given.secretVersions.has(name)) refuse(`${service}'s ${name} is not given`)
	}
	return { values: given.values, secretVersions: checkedVersions(`${service}'s`, given.secretVersions) }
}

/**
 * The server's probes. The startup's five minutes hold the migrations; it asks every half a minute, because Azure takes
 * at most ten failures, and a container that fails them all is started again.
 */
export function platformProbes(service: PlatformService): Json {
	const { port, path } = azurePlatformModel.services[service].health
	const httpGet = { path, port, scheme: 'HTTP' }
	return [
		{ type: 'Startup', httpGet, initialDelaySeconds: 10, periodSeconds: 30, failureThreshold: 10, timeoutSeconds: 5 },
		{ type: 'Readiness', httpGet, periodSeconds: 5, failureThreshold: 3, timeoutSeconds: 3 },
		{ type: 'Liveness', httpGet, periodSeconds: 10, failureThreshold: 3, timeoutSeconds: 5 },
	]
}

/** The digest a server carries of the secret versions it reads (`checkedVariables` put them in order). */
export const secretVersionsDigest = (secretVersions: ReadonlyMap<string, string>): readonly [string, string] => [
	AZURE_SECRET_VERSIONS_DIGEST,
	createHash('sha256').update([...secretVersions].map((pair) => pair.join('=')).join('\n')).digest('hex'),
]

/** A service's container app and its scheduled job. */
function serviceResources(input: AzureServicesInput, service: AzureRenderedService): readonly TemplateResource[] {
	const { entry, jobs, ports } = azurePlatformModel.services[service]
	const [job, ...moreJobs] = jobs
	const [port, ...morePorts] = ports
	if (entry?.migrate === undefined || job === undefined || moreJobs.length > 0 || port === undefined || morePorts.length > 0) {
		return refuse(`${service} is rendered with a migration, one port and one job, which the model does not give`)
	}
	const workload = platformWorkload(input.coordinates, service, { repository: AZURE_SERVICES_REPOSITORY, digest: input.servicesDigest })
	const own = ownVariables(input, service, workload.clientId)
	const { values, secretVersions } = checkedVariables(service, input.variables[service], own)
	const variables: Variables = [...own, ...[...values].map(([name, value]) => [name, templateLiteral(value)] as const)]
	const cpu = AZURE_SERVICE_CPU[service]
	const server = ['sh', '-c', `bun ${entry.migrate} && exec bun ${entry.server}`]
	return [
		workload.resource('containerApps', service, secretVersions, {
			// Single: the new revision takes over once its probes pass, and the old one serves until then.
			activeRevisionsMode: 'Single',
			ingress: { external: false, transport: 'tcp', targetPort: port.port, exposedPort: port.port },
		}, {
			containers: [{
				...platformContainer('server', workload.image, cpu, server, [...variables, secretVersionsDigest(secretVersions)], secretVersions),
				probes: platformProbes(service),
			}],
			// One replica, always: a service that scaled to none would answer its first caller late.
			scale: { minReplicas: 1, maxReplicas: 1 },
		}),
		{
			...workload.resource('jobs', azureServiceJob(service), secretVersions, {
				triggerType: 'Schedule',
				replicaTimeout: AZURE_JOB_TIMEOUT_SECONDS,
				// A failed pass is not repeated: the next one is on its schedule.
				replicaRetryLimit: 0,
				scheduleTriggerConfig: { cronExpression: job.schedule, parallelism: 1, replicaCompletionCount: 1 },
			}, { containers: [platformContainer('job', workload.image, cpu, ['bun', job.command], variables, secretVersions)] }),
			dependsOn: [`[resourceId('Microsoft.App/containerApps', '${service}')]`],
		},
	]
}

/** IAM, Control and Operations with their jobs, deployed after the setup's job has run to its end. */
export function azureServicesTemplate(input: AzureServicesInput): AzureGroupTemplate {
	if (!IMAGE_BY_DIGEST.test(input.baseImage)) refuse('the base image is not an image by digest')
	if (!COMMIT_SHA.test(input.commitSha)) refuse("the release's commit is not a full commit id")
	return platformGroupTemplate(AZURE_RENDERED_SERVICES.flatMap((service) => serviceResources(input, service)))
}
