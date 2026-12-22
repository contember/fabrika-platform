// The platform's services in the installation's cluster, rendered from the installation model (ADR-0092): IAM, Control and
// Operations, each a Deployment behind a ClusterIP Service, with its maintenance as a CronJob. `cluster.ts` has made the
// namespace they run in, closed, and Control's service account. The proxy, the one public service, has an image and a
// route of its own. Pure: no call, no clock.
//
// - **A credential is a key of the service's own Secret**, never a value in a Deployment, which whoever may read the
//   Deployment would read. One given as a plain value is refused, and so is a variable the model does not name, unless it
//   comes as a secret: which of the mail's variables are credentials, only the mail's provider knows.
// - **A Secret never changes and is named after its content.** A changed credential makes another Secret, which the
//   Deployment names, so the change rolls the pods and nothing else restarts them; a revert finds the old one still
//   there. The digest in the name is over all of the service's credentials together, generated keys among them, so it
//   lets nobody guess a weak one. Whatever applies these removes the Secrets no kept version names.
// - **Who may reach whom is the model's** (`calls`): one NetworkPolicy for each caller of a service, on the service's
//   port. Nothing else in the cluster reaches the three, an application's pod least of all: a namespace's proxy asks IAM
//   at its public host.
// - **Each service runs as a service account of its own**, which Google's roles are granted to. Control's alone gets its
//   Kubernetes token into the pod: only Control calls the API server.
// - **Migrations as each service starts**, `migrate` then `server` in one container, as on the other clouds; the migration
//   runner's lock makes a second pod wait. The old pod serves until the new one is ready, so a migration that fails
//   changes nothing that serves. A pod stopped during its migration does not hear the SIGTERM and is killed at the end of
//   its grace period; the server replaces the shell and handles the signal itself.
// - **A pass of a service's maintenance** runs on the model's schedule with the service's account, variables and secrets.
//   One that starts before a new release's migration ends may fail; the next one follows.
// - **Control and Operations keep their objects in a bucket each**, which only that service's account may open; no key for
//   it exists.
//
// The values and secrets this module is given are settled in `platform-credentials.ts`.
//
// NOT HERE YET: what applies these objects.
//
// UNVERIFIED: that Autopilot takes the requested CPU and memory as they are, and starts a pod every minute for
// Operations' maintenance soon enough and cheaply enough; no cluster was used.

import { PLATFORM_SERVICES, type PlatformBucket, type PlatformService, staticEnvironment, variableKey } from '@fabrika/installation-init'
import {
	allowIngressPolicy,
	type ContainerInput,
	cronJobAddress,
	cronJobObject,
	deploymentAddress,
	deploymentObject,
	type EnvVar,
	type HttpProbe,
	networkPolicyAddress,
	type PodAccount,
	secretAddress,
	secretObject,
	serviceAccountAddress,
	serviceAccountObject,
	serviceAddress,
	serviceObject,
} from '@fabrika/kubernetes'
import { WORKLOAD_IDENTITY_CREDENTIALS } from '@fabrika/platform-node'
import { gcpImageRepository } from '../build'
import { COMMIT_SHA } from '../codecs'
import { GCP_LABELS, type GcpComponent } from '../resources'
import { GCP_PROGRESS_DEADLINE_SECONDS, GCP_RUNTIME_USER, GCP_SERVER_DRAIN_SECONDS } from '../workloads'
import type { GcpClusterObject } from './cluster'
import { gcpControlVariables, type GcpCoordinates } from './coordinates'
import { GCP_PROVIDER_VARIABLES, GCP_RENDERED_SERVICES, gcpPlatformModel, type GcpRenderedService, isGcpSecretVariable } from './platform-model'

/** The image of the three services, in the installation's Artifact Registry repository. */
export const GCP_SERVICES_IMAGE = 'platform/services'
/** The public repository a namespace's proxy is built from: Control reads it without a credential. */
export const GCP_PLATFORM_REPOSITORY_URL = 'https://github.com/contember/fabrika-platform'
/** How long one pass of a service's maintenance may run. */
export const GCP_SERVICE_JOB_TIMEOUT_SECONDS = 30 * 60

/** What each pod requests and at most uses. Control serves the console and drives the deploys. */
const SIZES: Readonly<Record<GcpRenderedService, { readonly cpu: string; readonly memory: string }>> = {
	iam: { cpu: '250m', memory: '512Mi' },
	control: { cpu: '500m', memory: '1024Mi' },
	operations: { cpu: '250m', memory: '512Mi' },
}

const IMAGE_DIGEST = /^sha256:[0-9a-f]{64}$/
const IMAGE_BY_DIGEST = /^[a-z0-9][a-z0-9._:/-]{0,254}@sha256:[0-9a-f]{64}$/

/** What one service reads beside what the renderer writes itself. */
export interface GcpServiceVariables {
	/** The variables that are no credential, with their values. */
	readonly values: ReadonlyMap<string, string>
	/** The credentials, with their values: they go into the service's Secret and into no error. */
	readonly secrets: ReadonlyMap<string, string>
	/** The outbound mail's, which the model does not name. They go into the Secret as well. */
	readonly mail: ReadonlyMap<string, string>
}

export interface GcpServicesInput {
	readonly coordinates: GcpCoordinates
	/** The digest the services' image was pushed under. */
	readonly servicesDigest: string
	/** The Bun image an application's build starts from, by digest. */
	readonly baseImage: string
	/** The release's commit, which the proxy of a namespace made from now on is pinned to (ADR-0045). */
	readonly commitSha: string
	readonly variables: Readonly<Record<GcpRenderedService, GcpServiceVariables>>
}

const refuse = (what: string): never => {
	throw new Error(`gcp services: ${what}`)
}

/** The labels a service's pods are told by: its server's alone with the component, its maintenance's too without. */
const podsOf = (service: PlatformService): Readonly<Record<string, string>> => ({ [GCP_LABELS.service]: service })
export const serverOf = (service: PlatformService): Readonly<Record<string, string>> => ({
	...podsOf(service),
	[GCP_LABELS.component]: 'server' satisfies GcpComponent,
})
/** The labels of a service's objects. */
export const labelsOf = (service: PlatformService): Readonly<Record<string, string>> => ({
	[GCP_LABELS.managedBy]: 'fabrika',
	...podsOf(service),
})

/** A service's own bucket, read as the account its pods run as: a name and no key. */
function bucketVariables({ runLogsBucket, operationsBucket }: GcpCoordinates, service: GcpRenderedService): readonly (readonly [string, string])[] {
	const names: Readonly<Record<PlatformBucket, string>> = { runLogs: runLogsBucket, operationsBlobs: operationsBucket }
	return gcpPlatformModel.services[service].environment.flatMap((variable) =>
		'bucket' in variable
			? [[`${variable.prefix}_BUCKET`, names[variable.bucket]] as const, [`${variable.prefix}_CREDENTIALS`, WORKLOAD_IDENTITY_CREDENTIALS] as const]
			: []
	)
}

/** The variables the renderer writes itself: the model's fixed ones, addresses and buckets, and Control's of the installation and the release. */
function ownVariables(input: GcpServicesInput, service: GcpRenderedService): ReadonlyMap<string, string> {
	const provider: Readonly<Record<string, string>> = service === 'control'
		? {
			...gcpControlVariables(input.coordinates),
			FABRIKA_GCP_BASE_IMAGE: input.baseImage,
			FABRIKA_GCP_PROXY_REPOSITORY: GCP_PLATFORM_REPOSITORY_URL,
			FABRIKA_GCP_PROXY_COMMIT_SHA: input.commitSha,
		}
		: {}
	return new Map([...staticEnvironment(gcpPlatformModel, service), ...bucketVariables(input.coordinates, service), ...Object.entries(provider)])
}

/**
 * Refuses a service's variables, naming the one that is missing, is the renderer's own (every one of a bucket is, a key
 * for it too), is unknown, or comes the wrong way: a credential as a value, or a plain variable as a secret. Never a value.
 */
function checkVariables(service: PlatformService, given: GcpServiceVariables, own: ReadonlyMap<string, string>): void {
	const model = gcpPlatformModel.services[service].environment
	const declared = new Map(
		[...model, ...GCP_PROVIDER_VARIABLES[service]].filter((variable) => 'name' in variable).map((variable) => [variableKey(variable), variable]),
	)
	const buckets = model.flatMap((variable) => ('bucket' in variable ? [variable.prefix] : []))
	const mails = model.some((variable) => 'family' in variable)
	for (const name of [...given.values.keys(), ...given.secrets.keys(), ...given.mail.keys()]) {
		if (own.has(name) || buckets.some((prefix) => name.startsWith(`${prefix}_`))) refuse(`${service}'s ${name} is the renderer's own`)
	}
	for (const name of [...given.values.keys(), ...given.secrets.keys()]) if (!declared.has(name)) refuse(`${service} reads no ${name}`)
	for (const name of given.mail.keys()) {
		if (!mails) refuse(`${service} sends no mail, so it reads no ${name}`)
		if (declared.has(name)) refuse(`${service}'s ${name} is not the mail's`)
	}
	for (const name of given.values.keys()) {
		const variable = declared.get(name)
		if (variable !== undefined && isGcpSecretVariable(variable)) refuse(`${service}'s ${name} is a credential: it goes into the Secret`)
	}
	for (const name of given.secrets.keys()) {
		const variable = declared.get(name)
		if (variable !== undefined && !isGcpSecretVariable(variable)) refuse(`${service}'s ${name} is no credential: it is a plain value`)
	}
	for (const [name, variable] of declared) {
		const optional = 'when' in variable && variable.when !== undefined
		if (!optional && !own.has(name) && !given.values.has(name) && !given.secrets.has(name)) refuse(`${service}'s ${name} is not given`)
	}
}

/** The name of a service's Secret with this content: the same for the same credentials, another for any change. */
function secretName(service: PlatformService, secrets: ReadonlyMap<string, string>): string {
	const content = JSON.stringify([...secrets].sort(([one], [other]) => (one < other ? -1 : 1)))
	return `${service}-${new Bun.CryptoHasher('sha256').update(content).digest('hex').slice(0, 16)}`
}

/**
 * A service's variables as its pods read them, and the Secret that holds the credentials among them. `own` are the ones
 * its renderer writes itself. Refuses a set that is not the model's.
 */
export function serviceEnvironment(
	namespace: string,
	service: PlatformService,
	given: GcpServiceVariables,
	own: ReadonlyMap<string, string>,
): { readonly env: readonly EnvVar[]; readonly secret: GcpClusterObject } {
	checkVariables(service, given, own)
	const secrets = new Map([...given.secrets, ...given.mail])
	const name = secretName(service, secrets)
	return {
		env: [
			...[...own, ...given.values].map(([variable, value]) => ({ name: variable, value })),
			...[...secrets.keys()].sort().map((key) => ({ name: key, secret: { name, key } })),
		],
		secret: {
			operation: 'Secrets.Apply',
			address: secretAddress(namespace, name),
			object: secretObject({ namespace, name, labels: labelsOf(service), data: Object.fromEntries(secrets) }),
		},
	}
}

/** The server's probes. The startup's five minutes hold the migrations. */
function probes({ port, path }: { readonly port: number; readonly path: string }): NonNullable<ContainerInput['probes']> {
	const probe = (periodSeconds: number, failureThreshold: number, timeoutSeconds: number): HttpProbe => ({
		path,
		port,
		periodSeconds,
		failureThreshold,
		timeoutSeconds,
	})
	return { startup: probe(10, 30, 5), readiness: probe(5, 3, 3), liveness: probe(10, 3, 5) }
}

/** One service's objects, in the order they are applied: what the pods need before the pods. */
function serviceObjects(input: GcpServicesInput, service: GcpRenderedService): readonly GcpClusterObject[] {
	const { entry, jobs: [job, ...moreJobs], ports: [port, ...morePorts], health } = gcpPlatformModel.services[service]
	if (entry?.migrate === undefined || job === undefined || moreJobs.length > 0 || port === undefined || morePorts.length > 0) {
		return refuse(`${service} is rendered with a migration, one port and one job, which the model does not give`)
	}
	const { control: { namespace, serviceAccount } } = input.coordinates
	const labels = labelsOf(service)
	const { env, secret } = serviceEnvironment(namespace, service, input.variables[service], ownVariables(input, service))
	const account: PodAccount = service === 'control' ? { name: serviceAccount, token: true } : { name: service }
	const container = (name: GcpComponent, command: readonly string[]): ContainerInput => ({
		name,
		image: `${gcpImageRepository(input.coordinates, GCP_SERVICES_IMAGE)}@${input.servicesDigest}`,
		command,
		env,
		...SIZES[service],
		runAs: GCP_RUNTIME_USER,
	})
	const jobName = `${service}-job`
	return [
		// Control's own is `cluster.ts`'s, with its rights.
		...(service === 'control' ? [] : [{
			operation: 'ServiceAccounts.Apply',
			address: serviceAccountAddress({ namespace, name: service }),
			object: serviceAccountObject({ namespace, name: service }, labels),
		}]),
		secret,
		...PLATFORM_SERVICES.filter((caller) => gcpPlatformModel.services[caller].calls.includes(service)).map((caller) => {
			const name = `${service}-from-${caller}`
			return {
				operation: 'NetworkPolicies.Apply',
				address: networkPolicyAddress(namespace, name),
				object: allowIngressPolicy({ namespace, name, labels, to: serverOf(service), from: podsOf(caller), port: port.port }),
			}
		}),
		{
			operation: 'Services.Apply',
			address: serviceAddress(namespace, service),
			object: serviceObject({ namespace, name: service, labels, selector: serverOf(service), port: port.port, targetPort: port.port }),
		},
		{
			operation: 'Deployments.Apply',
			address: deploymentAddress(namespace, service),
			object: deploymentObject({
				namespace,
				name: service,
				selector: serverOf(service),
				labels,
				podAnnotations: {},
				replicas: 1,
				progressDeadlineSeconds: GCP_PROGRESS_DEADLINE_SECONDS,
				drainSeconds: GCP_SERVER_DRAIN_SECONDS,
				account,
				container: {
					...container('server', ['sh', '-c', `bun ${entry.migrate} && exec bun ${entry.server}`]),
					port: port.port,
					probes: probes(health),
				},
			}),
		},
		{
			operation: 'CronJobs.Apply',
			address: cronJobAddress(namespace, jobName),
			object: cronJobObject({
				namespace,
				name: jobName,
				labels: { ...labels, [GCP_LABELS.component]: 'job' satisfies GcpComponent },
				schedule: job.schedule,
				activeDeadlineSeconds: GCP_SERVICE_JOB_TIMEOUT_SECONDS,
				account,
				container: container('job', ['bun', job.command]),
			}),
		},
	]
}

/** IAM, Control and Operations with all each needs beside the namespace and Control's account, IAM first: the others ask it. */
export function gcpServiceObjects(input: GcpServicesInput): readonly GcpClusterObject[] {
	if (!IMAGE_DIGEST.test(input.servicesDigest)) refuse("the services' digest is not one")
	if (!IMAGE_BY_DIGEST.test(input.baseImage)) refuse('the base image is not an image by digest')
	if (!COMMIT_SHA.test(input.commitSha)) refuse("the release's commit is not a full commit id")
	return GCP_RENDERED_SERVICES.flatMap((service) => serviceObjects(input, service))
}
