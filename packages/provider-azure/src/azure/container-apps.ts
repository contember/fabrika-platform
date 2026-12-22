// The Container Apps calls a deploy makes (the Azure idea's checklist, steps 7 and 8), over the Resource Manager client
// (ADR-0096): a container app put to its template and read back, one revision read, and a manual job put, started and
// followed by its executions. Every name, image and variable is checked before anything is sent; an image is named by
// digest, never by a tag alone; a state Azure may add later is an `invalid_answer`, never a guess.
//
// A PUT of a container app or a job is a long-running operation. The client answers what the PUT answered and never
// follows its status URL: a deploy reads the app's revision, a job's execution, until each reaches an end.
//
// A job's `start` takes no idempotency token, and an execution names nothing that ties it to one start: a deploy's
// commands share their image, and so does a repeat deploy of the same digest. So an execution whose start's answer was
// lost is NOT looked for. A caller records a marker before it calls (the run checkpoint's `migrationRequested`,
// ADR-0044) and fails its deploy when the answer names no execution. `listJobExecutions` is a read of a job's recent
// executions, not that recovery.
//
// The identity of a workload is there to pull its image and for nothing else. It is sent with
// `identitySettings: lifecycle 'None'`, which keeps it from the containers: the application's code cannot ask the
// identity endpoint for its token, and so cannot pull another application's image from the shared registry. No
// identity is handed to an application's code at all. UNVERIFIED like the rest, and the first thing a live
// installation checks: from inside a container, the identity endpoint must answer no token.
//
// The API version is the newest one the REST reference's version list showed as stable when this file was written;
// every body field was read from that version's pages. Whether a subscription takes it is unverified, and an older
// stable version without `identitySettings` must not be swapped in without another answer for the pull identity.
//
// UNVERIFIED: the paths, the API version, the bodies' fields, the states and the naming rules follow the Container Apps
// REST reference and the resource naming rules; none was checked against a subscription. The reference lists no page
// for reading or stopping one execution: those two paths follow the form of an execution's `id`.

import { z } from 'zod'
import { armClient, type ArmClientOptions, armResourcePath, type ArmScope, isNotFound } from './arm'
import { DOMAIN } from './platform-edge'

/** The API version of `Microsoft.App` the bodies below are written for. */
export const CONTAINER_APPS_API_VERSION = '2026-07-01'
const NAMESPACE = 'Microsoft.App'
const IDENTITY_NAMESPACE = 'Microsoft.ManagedIdentity'

/** A container app's or a job's name: lowercase letters, digits and single hyphens, a letter first, 2 to 32. */
const APP_NAME = /^(?=.{2,32}$)[a-z](?:-?[a-z0-9])+$/
/**
 * A revision's name: its app's, `--`, and a suffix of lowercase letters, digits and single hyphens. One Azure chose
 * itself, as it does for the platform's own apps, may start with a digit.
 */
const REVISION_NAME = /^(?=.{2,32}--)[a-z](?:-?[a-z0-9])+--(?=.{1,64}$)[a-z0-9](?:-?[a-z0-9])*$/
/** A revision's suffix as a deploy derives one. */
const REVISION_SUFFIX = /^[a-z][a-z0-9]{0,23}$/
/** A job execution's name, which Container Apps chooses from the job's. */
const EXECUTION_NAME = /^(?=.{2,63}$)[a-z](?:-?[a-z0-9])+$/
/** A location. */
const LOCATION = /^[a-z][a-z0-9]{1,31}$/
/** A user-assigned identity's name. */
const IDENTITY_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$/
/** A container's name inside a template. */
const CONTAINER_NAME = /^(?=.{1,63}$)[a-z](?:-?[a-z0-9])*$/
/** A registry's login server in the public cloud. */
const REGISTRY_SERVER = /^[a-z0-9]{5,50}\.azurecr\.io$/
/** An image by digest: `<registry>.azurecr.io/<repository>@sha256:<64 hex>`. */
const IMAGE_BY_DIGEST = /^[a-z0-9]{5,50}\.azurecr\.io\/(?=[^@]{1,255}@)[a-z0-9]+(?:[._/-][a-z0-9]+)*@sha256:[0-9a-f]{64}$/
/** An environment variable's name. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,254}$/
/** A secret's name inside an app: lowercase letters, digits and single hyphens. */
const SECRET_NAME = /^(?=.{1,63}$)[a-z0-9](?:-?[a-z0-9])*$/
/** A certificate of a managed environment, one Azure manages or one an operator uploaded. Azure answers any case. */
const CERTIFICATE_ID =
	/^\/subscriptions\/[^/?#]{1,64}\/resourceGroups\/[^/?#]{1,90}\/providers\/Microsoft\.App\/managedEnvironments\/[^/?#]{1,64}\/(?:managedCertificates|certificates)\/[^/?#]{1,128}$/i
/** A probe's path: an absolute path without a query. */
const PROBE_PATH = /^\/[A-Za-z0-9._~/-]{0,255}$/
const MAX_VALUE_BYTES = 64 * 1024
const MAX_ARGUMENT_BYTES = 8 * 1024
/** The vCPU sizes the Consumption profile takes, each with twice as many GiB of memory. */
const CPU_SIZES: ReadonlySet<number> = new Set([0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 3.5, 4])

/** A variable of a container: a plain value, or the name of one of the resource's secrets. */
export type ContainerEnv =
	| { readonly name: string; readonly value: string }
	| { readonly name: string; readonly secret: string }

/** An HTTP probe of a container. */
export interface ContainerProbe {
	readonly type: 'startup' | 'readiness' | 'liveness'
	readonly path: string
	readonly port: number
	readonly periodSeconds: number
	readonly failureThreshold: number
	readonly timeoutSeconds: number
}

export interface ContainerSpec {
	readonly name: string
	/** `<registry>.azurecr.io/<repository>@sha256:<digest>`. */
	readonly image: string
	readonly command?: readonly string[]
	readonly args?: readonly string[]
	readonly env: readonly ContainerEnv[]
	/** vCPU; the memory is twice as many GiB. */
	readonly cpu: number
	readonly probes?: readonly ContainerProbe[]
}

/** What a container app and a job share: where they run, who they run as, and what their containers may read. */
interface WorkloadSpec {
	readonly location: string
	/** The Container Apps environment, by its name in the client's scope. */
	readonly managedEnvironment: string
	/**
	 * The user-assigned identity the platform pulls the workload's images with, by its name in the client's scope. It
	 * is kept from the containers (`identitySettings`, lifecycle `None`): the application's code can ask no token of it.
	 */
	readonly identity: string
	/** The registry the images are pulled from, with that identity. */
	readonly registryServer: string
	/** The secrets a container's variable may name. A value is sent in the body and never read back. */
	readonly secrets: readonly { readonly name: string; readonly value: string }[]
	readonly containers: readonly ContainerSpec[]
}

export interface ContainerAppSpec extends WorkloadSpec {
	/**
	 * An identity the app's containers may ask tokens of (lifecycle `Main`), by its name in the client's scope; absent, the
	 * code runs as none. A job has no such field: a migration never runs as an identity.
	 */
	readonly applicationIdentity?: string
	/** The suffix of the revision this PUT makes: `<app>--<suffix>`. */
	readonly revisionSuffix: string
	/** The port the ingress forwards to, and whether it is reachable from outside the environment. */
	readonly ingress: {
		readonly external: boolean
		readonly targetPort: number
		/** The custom hosts of an external app. A PUT sets them whole: one it leaves out is taken off the app. */
		readonly hosts?: readonly AppHost[]
	}
	readonly minReplicas: number
	readonly maxReplicas: number
}

export interface JobSpec extends WorkloadSpec {
	/** How long one execution may run, in seconds. */
	readonly timeoutSeconds: number
}

/** The containers one execution runs instead of its job's, and the names of the job's secrets they may refer to. */
export interface JobExecutionOverride {
	readonly containers: readonly ContainerSpec[]
	readonly secrets: readonly string[]
}

export type ProvisioningState = 'inProgress' | 'succeeded' | 'failed' | 'canceled' | 'deleting'

export interface ContainerApp {
	readonly provisioningState: ProvisioningState
	/** The newest revision, and the newest one whose probes passed; absent until there is one. */
	readonly latestRevisionName?: string
	readonly latestReadyRevisionName?: string
	/** The custom hosts served with a certificate now, and the certificate's name; absent when there are none. */
	readonly boundHosts?: readonly BoundHost[]
	/** Every custom host of the app, as a PUT that keeps them has to repeat it; absent when there are none. */
	readonly hosts?: readonly AppHost[]
}

export interface AppHost {
	/** Lowercase. */
	readonly host: string
	/** The resource id of the certificate the host is bound with; absent while it is served without one. */
	readonly certificateId?: string
	/** Bound with a certificate Azure chooses (`Auto`), which only a hand in Azure asks for: a PUT repeats it. */
	readonly auto?: true
}

export interface BoundHost {
	readonly host: string
	/** Empty when the answer named none. */
	readonly certificate: string
}

export interface Revision {
	readonly provisioningState: 'provisioning' | 'provisioned' | 'failed' | 'deprovisioning' | 'deprovisioned'
	/**
	 * Azure's word in lower case, whatever it is: the reference lists six and real answers are said to carry others, so
	 * a word nobody listed must not make a working revision unreadable. Its readers decide by the words they know.
	 * `unreported` when the answer has none.
	 */
	readonly runningState: string
	/** Azure's word in lower case too, `none` when the answer has none: only `unhealthy` holds a revision back. */
	readonly healthState: string
	readonly active: boolean
	readonly trafficWeight: number
}

export type JobExecutionState = 'running' | 'succeeded' | 'failed' | 'stopped' | 'degraded' | 'unknown'

export interface JobExecution {
	readonly name: string
	readonly state: JobExecutionState
	/** The images of the execution's containers, as its template names them. */
	readonly images: readonly string[]
}

export interface ContainerAppsClient {
	/** Puts the container app to `spec`: created when absent, otherwise a new revision under `spec.revisionSuffix`. */
	putContainerApp(name: string, spec: ContainerAppSpec, signal?: AbortSignal): Promise<ContainerApp>
	/** `null` when there is no such app. */
	getContainerApp(name: string, signal?: AbortSignal): Promise<ContainerApp | null>
	/** One revision by its suffix; `null` when the app has none of that name. */
	getRevision(app: string, revisionSuffix: string, signal?: AbortSignal): Promise<Revision | null>
	/** Puts the manual job to `spec`. */
	putJob(name: string, spec: JobSpec, signal?: AbortSignal): Promise<{ readonly provisioningState: ProvisioningState }>
	/** `null` when there is no such job. */
	getJob(name: string, signal?: AbortSignal): Promise<{ readonly provisioningState: ProvisioningState } | null>
	/**
	 * Starts one execution of the job: as it is defined, or with `override`'s containers in place of the job's own (the
	 * same image under another command, for a deploy that runs several commands in turn). An overriding container's
	 * variable may name only a secret the job holds, listed in `override.secrets`. `null` when the answer named no
	 * execution.
	 */
	startJob(name: string, override?: JobExecutionOverride, signal?: AbortSignal): Promise<string | null>
	/**
	 * The job's executions as Container Apps lists them: the first page only, in the service's own order, which the
	 * reference does not state, and without an entry the client cannot read. A job gains an execution with every deploy,
	 * so this is a look at recent ones, never a complete list, and nothing a deploy decides by.
	 */
	listJobExecutions(job: string, signal?: AbortSignal): Promise<readonly JobExecution[]>
	/** `null` when the job has no execution of that name. */
	getJobExecution(job: string, execution: string, signal?: AbortSignal): Promise<JobExecution | null>
	/** Asks an execution to stop. `false` when there is none of that name: it needs no stop. */
	stopJobExecution(job: string, execution: string, signal?: AbortSignal): Promise<boolean>
}

const PROVISIONING = z.enum(['InProgress', 'Succeeded', 'Failed', 'Canceled', 'Deleting'])
const PROVISIONING_STATES: Readonly<Record<z.infer<typeof PROVISIONING>, ProvisioningState>> = {
	InProgress: 'inProgress',
	Succeeded: 'succeeded',
	Failed: 'failed',
	Canceled: 'canceled',
	Deleting: 'deleting',
}
const REVISION_PROVISIONING = z.enum(['Provisioning', 'Provisioned', 'Failed', 'Deprovisioning', 'Deprovisioned'])
const REVISION_RUNNING = z.string().regex(/^[A-Za-z]{1,40}$/)
const REVISION_HEALTH = REVISION_RUNNING
const EXECUTION_STATUS = z.enum(['Running', 'Processing', 'Stopped', 'Degraded', 'Failed', 'Unknown', 'Succeeded'])
const EXECUTION_STATES: Readonly<Record<z.infer<typeof EXECUTION_STATUS>, JobExecutionState>> = {
	Running: 'running',
	Processing: 'running',
	Succeeded: 'succeeded',
	Failed: 'failed',
	Stopped: 'stopped',
	Degraded: 'degraded',
	Unknown: 'unknown',
}

const customDomainSchema = z.object({
	name: z.string().max(253),
	bindingType: z.string().max(64).nullish(),
	certificateId: z.string().max(2048).nullish(),
})
const appSchema = z.object({
	properties: z.object({
		provisioningState: PROVISIONING,
		latestRevisionName: z.string().regex(REVISION_NAME).nullish(),
		latestReadyRevisionName: z.string().regex(REVISION_NAME).nullish(),
		configuration: z.object({ ingress: z.object({ customDomains: z.array(customDomainSchema).nullish() }).nullish() }).nullish(),
	}),
})
const jobSchema = z.object({ properties: z.object({ provisioningState: PROVISIONING }) })
const revisionSchema = z.object({
	properties: z.object({
		provisioningState: REVISION_PROVISIONING,
		runningState: REVISION_RUNNING.nullish(),
		healthState: REVISION_HEALTH.nullish(),
		active: z.boolean(),
		trafficWeight: z.number().int().min(0).max(100).nullish(),
	}),
})
const executionSchema = z.object({
	name: z.string().regex(EXECUTION_NAME),
	properties: z.object({
		status: EXECUTION_STATUS,
		template: z.object({ containers: z.array(z.object({ image: z.string().max(1024).nullish() })).max(16).nullish() }).nullish(),
	}),
})
const executionListSchema = z.object({ value: z.array(z.unknown()).max(1000) })
const startedSchema = z.object({ name: z.string().regex(EXECUTION_NAME).optional() })
const anything = z.object({}).passthrough()

const REVISION_PROVISIONING_STATES: Readonly<Record<z.infer<typeof REVISION_PROVISIONING>, Revision['provisioningState']>> = {
	Provisioning: 'provisioning',
	Provisioned: 'provisioned',
	Failed: 'failed',
	Deprovisioning: 'deprovisioning',
	Deprovisioned: 'deprovisioned',
}
/** What a revision's answer left out of its running state: a word of ours, so it reads as no state of Azure's. */
const UNREPORTED = 'unreported'
const PROBE_TYPES: Readonly<Record<ContainerProbe['type'], string>> = { startup: 'Startup', readiness: 'Readiness', liveness: 'Liveness' }

function appOf(resource: z.infer<typeof appSchema>): ContainerApp {
	const { provisioningState, latestRevisionName, latestReadyRevisionName, configuration } = resource.properties
	// `Disabled` and no word at all are the two ways to have no binding; any other word is one.
	const customDomains = configuration?.ingress?.customDomains ?? []
	const isBound = ({ bindingType }: z.infer<typeof customDomainSchema>): boolean => (bindingType ?? 'Disabled') !== 'Disabled'
	const hosts = customDomains.map((domain): AppHost => ({
		host: domain.name.toLowerCase(),
		...(isBound(domain) && domain.certificateId != null && domain.certificateId !== '' ? { certificateId: domain.certificateId } : {}),
		...(domain.bindingType === 'Auto' ? { auto: true } : {}),
	}))
	const boundHosts = customDomains
		.filter(isBound)
		.map(({ name, certificateId }) => ({ host: name.toLowerCase(), certificate: (certificateId ?? '').split('/').at(-1)?.toLowerCase() ?? '' }))
	return {
		provisioningState: PROVISIONING_STATES[provisioningState],
		...(latestRevisionName == null ? {} : { latestRevisionName }),
		...(latestReadyRevisionName == null ? {} : { latestReadyRevisionName }),
		...(boundHosts.length === 0 ? {} : { boundHosts }),
		...(hosts.length === 0 ? {} : { hosts }),
	}
}

function executionOf(resource: z.infer<typeof executionSchema>): JobExecution {
	const images: string[] = []
	for (const container of resource.properties.template?.containers ?? []) {
		if (typeof container.image === 'string') images.push(container.image)
	}
	return { name: resource.name, state: EXECUTION_STATES[resource.properties.status], images }
}

function bytes(text: string): number {
	return new TextEncoder().encode(text).byteLength
}

/** The body's `containers`, each checked; `secrets` are the names a variable may refer to. */
function containersBody(containers: readonly ContainerSpec[], secrets: ReadonlySet<string>): readonly Readonly<Record<string, unknown>>[] {
	if (containers.length === 0 || containers.length > 4) throw new Error('Container Apps: a template has one to four containers')
	const names = new Set<string>()
	return containers.map((container) => {
		if (!CONTAINER_NAME.test(container.name) || names.has(container.name)) {
			throw new Error("Container Apps: a container's name is not one, or is there twice")
		}
		names.add(container.name)
		if (!IMAGE_BY_DIGEST.test(container.image)) throw new Error("Container Apps: a container's image is not a registry image by digest")
		if (!CPU_SIZES.has(container.cpu)) throw new Error("Container Apps: a container's size is not one the Consumption profile takes")
		for (const argument of [...(container.command ?? []), ...(container.args ?? [])]) {
			if (bytes(argument) > MAX_ARGUMENT_BYTES) throw new Error("Container Apps: one of a container's command words is too long")
		}
		const variables = new Set<string>()
		const env = container.env.map((variable) => {
			if (!ENV_NAME.test(variable.name) || variables.has(variable.name)) {
				throw new Error("Container Apps: a variable's name is not one, or is there twice")
			}
			variables.add(variable.name)
			if ('secret' in variable) {
				if (!secrets.has(variable.secret)) throw new Error('Container Apps: a variable names a secret the resource does not hold')
				return { name: variable.name, secretRef: variable.secret }
			}
			if (bytes(variable.value) > MAX_VALUE_BYTES) throw new Error("Container Apps: a variable's value is too long")
			return { name: variable.name, value: variable.value }
		})
		const probes = (container.probes ?? []).map((probe) => {
			const counts = [probe.periodSeconds, probe.failureThreshold, probe.timeoutSeconds]
			if (!PROBE_PATH.test(probe.path) || !Number.isInteger(probe.port) || probe.port < 1 || probe.port > 65_535) {
				throw new Error("Container Apps: a probe's path or port is not one")
			}
			// The template reference's bounds: 240 seconds for a time, ten for the failures.
			if (counts.some((count) => !Number.isInteger(count) || count < 1 || count > 240) || probe.failureThreshold > 10) {
				throw new Error("Container Apps: a probe's timing is out of range")
			}
			return {
				type: PROBE_TYPES[probe.type],
				httpGet: { path: probe.path, port: probe.port, scheme: 'HTTP' },
				periodSeconds: probe.periodSeconds,
				failureThreshold: probe.failureThreshold,
				timeoutSeconds: probe.timeoutSeconds,
			}
		})
		return {
			name: container.name,
			image: container.image,
			...(container.command === undefined ? {} : { command: [...container.command] }),
			...(container.args === undefined ? {} : { args: [...container.args] }),
			env,
			resources: { cpu: container.cpu, memory: `${container.cpu * 2}Gi` },
			...(probes.length === 0 ? {} : { probes }),
		}
	})
}

function named(kind: string, pattern: RegExp, name: string): string {
	if (!pattern.test(name)) throw new Error(`Container Apps: the ${kind} is not a name`)
	return name
}

/** What an app's and a job's body share, every field checked: the identity, the environment, the registry, the secrets. */
function workload(scope: ArmScope, spec: WorkloadSpec, applicationIdentity?: string): {
	readonly location: string
	readonly identity: Readonly<Record<string, unknown>>
	readonly environmentId: string
	readonly registries: readonly Readonly<Record<string, unknown>>[]
	readonly identitySettings: readonly Readonly<Record<string, unknown>>[]
	readonly secrets: readonly Readonly<Record<string, unknown>>[]
	readonly containers: readonly Readonly<Record<string, unknown>>[]
} {
	if (!LOCATION.test(spec.location)) throw new Error('Container Apps: the location is not a name')
	if (!REGISTRY_SERVER.test(spec.registryServer)) throw new Error('Container Apps: the registry is not a login server')
	const identityOf = (name: string): string =>
		armResourcePath(scope, IDENTITY_NAMESPACE, ['userAssignedIdentities', named('identity', IDENTITY_NAME, name)])
	const identityId = identityOf(spec.identity)
	if (applicationIdentity === spec.identity) throw new Error("Container Apps: the application's identity is the one its image is pulled with")
	const ownId = applicationIdentity === undefined ? null : identityOf(applicationIdentity)
	const environmentId = armResourcePath(scope, NAMESPACE, ['managedEnvironments', named('environment', APP_NAME, spec.managedEnvironment)])
	if (spec.secrets.length > 100) throw new Error('Container Apps: more secrets than a resource holds')
	const secretNames = new Set<string>()
	for (const secret of spec.secrets) {
		if (!SECRET_NAME.test(secret.name) || secretNames.has(secret.name)) {
			throw new Error("Container Apps: a secret's name is not one, or is there twice")
		}
		if (secret.value === '' || bytes(secret.value) > MAX_VALUE_BYTES) throw new Error("Container Apps: a secret's value is empty or too long")
		secretNames.add(secret.name)
	}
	return {
		location: spec.location,
		identity: { type: 'UserAssigned', userAssignedIdentities: { [identityId]: {}, ...(ownId === null ? {} : { [ownId]: {} }) } },
		environmentId,
		registries: [{ server: spec.registryServer, identity: identityId }],
		// The pull identity is the platform's: `None` keeps it from every container of the workload.
		identitySettings: [{ identity: identityId, lifecycle: 'None' }, ...(ownId === null ? [] : [{ identity: ownId, lifecycle: 'Main' }])],
		secrets: spec.secrets.map((secret) => ({ name: secret.name, value: secret.value })),
		containers: containersBody(spec.containers, secretNames),
	}
}

/** An app's custom hosts as its ingress takes them: each unbound, or bound with its certificate. */
function customDomainsBody(hosts: readonly AppHost[]): readonly Readonly<Record<string, unknown>>[] {
	const names = new Set<string>()
	return hosts.map(({ auto, certificateId, host }) => {
		if (!DOMAIN.test(host) || names.has(host)) throw new Error('Container Apps: a custom host is not one, or is there twice')
		names.add(host)
		if (certificateId === undefined) return { name: host, bindingType: auto === true ? 'Auto' : 'Disabled' }
		if (!CERTIFICATE_ID.test(certificateId)) throw new Error("Container Apps: a custom host's certificate is not one of an environment")
		return { name: host, bindingType: auto === true ? 'Auto' : 'SniEnabled', certificateId }
	})
}

/** The body of a container app's PUT, every field checked; it throws on the first one that is not what the client sends. */
function containerAppBody(scope: ArmScope, spec: ContainerAppSpec): Readonly<Record<string, unknown>> {
	if (!REVISION_SUFFIX.test(spec.revisionSuffix)) throw new Error('Container Apps: the revision suffix is not one a deploy derives')
	const { targetPort, external, hosts = [] } = spec.ingress
	if (!external && hosts.length > 0) throw new Error('Container Apps: an app inside its environment has no custom host')
	const customDomains = customDomainsBody(hosts)
	if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65_535) throw new Error('Container Apps: the target port is not a port')
	const { minReplicas, maxReplicas } = spec
	const counted = Number.isInteger(minReplicas) && Number.isInteger(maxReplicas)
	if (!counted || minReplicas < 0 || maxReplicas < 1 || minReplicas > maxReplicas || maxReplicas > 300) {
		throw new Error('Container Apps: the replica counts are out of range')
	}
	const { location, identity, environmentId, registries, identitySettings, secrets, containers } = workload(scope, spec, spec.applicationIdentity)
	return {
		location,
		identity,
		properties: {
			environmentId,
			workloadProfileName: 'Consumption',
			configuration: {
				// Single: traffic moves to the new revision only once its probes pass, and stays where it was otherwise.
				activeRevisionsMode: 'Single',
				// Inside the environment plain TCP on the app's own port, as the platform's services have it: the HTTP ingress
				// picks the app by the `Host` header, which the proxy passes on from the browser, redirects to HTTPS and ends a
				// request after 240 seconds.
				ingress: external
					? { external, targetPort, transport: 'http', allowInsecure: false, ...(customDomains.length === 0 ? {} : { customDomains }) }
					: { external, targetPort, exposedPort: targetPort, transport: 'tcp' },
				registries,
				identitySettings,
				secrets,
			},
			template: { revisionSuffix: spec.revisionSuffix, containers, scale: { minReplicas, maxReplicas } },
		},
	}
}

/** The body of a job's PUT, the same way. */
function jobBody(scope: ArmScope, spec: JobSpec): Readonly<Record<string, unknown>> {
	const timeout = spec.timeoutSeconds
	if (!Number.isInteger(timeout) || timeout < 60 || timeout > 86_400) throw new Error("Container Apps: the job's timeout is out of range")
	const { location, identity, environmentId, registries, identitySettings, secrets, containers } = workload(scope, spec)
	return {
		location,
		identity,
		properties: {
			environmentId,
			workloadProfileName: 'Consumption',
			configuration: {
				triggerType: 'Manual',
				replicaTimeout: timeout,
				// One replica, once: a failed migration is the deploy's failure, never a silent second attempt.
				replicaRetryLimit: 0,
				manualTriggerConfig: { parallelism: 1, replicaCompletionCount: 1 },
				registries,
				identitySettings,
				secrets,
			},
			template: { containers },
		},
	}
}

/** A scope of the right form that names nothing: the checks below read a spec, never a subscription. */
const NO_SCOPE: ArmScope = { subscriptionId: '00000000-0000-0000-0000-000000000000', resourceGroup: 'none' }

/**
 * Refuses what `putContainerApp` and `putJob` would refuse of these specs, with the same words and without a call, so a
 * deploy learns it before it builds anything. It reads no scope: a client's own scope is checked when it is made.
 */
export function checkWorkloadSpecs(app: ContainerAppSpec, job: JobSpec | null): void {
	containerAppBody(NO_SCOPE, app)
	if (job !== null) jobBody(NO_SCOPE, job)
}

/** A client of Container Apps in `scope`. It builds its own Resource Manager client, so it reaches no other provider. */
export function containerAppsClient(options: ArmClientOptions, scope: ArmScope): ContainerAppsClient {
	const arm = armClient(options)
	const version = CONTAINER_APPS_API_VERSION
	const appPath = (name: string, ...more: string[]): string =>
		armResourcePath(scope, NAMESPACE, ['containerApps', named('container app', APP_NAME, name), ...more])
	const jobPath = (name: string, ...more: string[]): string => armResourcePath(scope, NAMESPACE, ['jobs', named('job', APP_NAME, name), ...more])
	const executionPath = (job: string, execution: string, ...more: string[]): string =>
		jobPath(job, 'executions', named('execution', EXECUTION_NAME, execution), ...more)

	const missing = async <T>(call: Promise<T>): Promise<T | null> => {
		try {
			return await call
		} catch (error) {
			if (isNotFound(error)) return null
			throw error
		}
	}

	return {
		async putContainerApp(name, spec, signal) {
			const path = appPath(name)
			const body = containerAppBody(scope, spec)
			const { value } = await arm.call('ContainerApps.CreateOrUpdate', { method: 'PUT', path, apiVersion: version, body }, appSchema, signal)
			return appOf(value)
		},
		async getContainerApp(name, signal) {
			const request = { method: 'GET', path: appPath(name), apiVersion: version } as const
			const answer = await missing(arm.call('ContainerApps.Get', request, appSchema, signal))
			return answer === null ? null : appOf(answer.value)
		},
		async getRevision(app, revisionSuffix, signal) {
			if (!REVISION_SUFFIX.test(revisionSuffix)) throw new Error('Container Apps: the revision suffix is not one a deploy derives')
			const request = { method: 'GET', path: appPath(app, 'revisions', `${app}--${revisionSuffix}`), apiVersion: version } as const
			const answer = await missing(arm.call('ContainerAppsRevisions.GetRevision', request, revisionSchema, signal))
			if (answer === null) return null
			const { provisioningState, runningState, healthState, active, trafficWeight } = answer.value.properties
			return {
				provisioningState: REVISION_PROVISIONING_STATES[provisioningState],
				runningState: runningState?.toLowerCase() ?? UNREPORTED,
				healthState: healthState?.toLowerCase() ?? 'none',
				active,
				trafficWeight: trafficWeight ?? 0,
			}
		},
		async putJob(name, spec, signal) {
			const path = jobPath(name)
			const body = jobBody(scope, spec)
			const { value } = await arm.call('Jobs.CreateOrUpdate', { method: 'PUT', path, apiVersion: version, body }, jobSchema, signal)
			return { provisioningState: PROVISIONING_STATES[value.properties.provisioningState] }
		},
		async getJob(name, signal) {
			const request = { method: 'GET', path: jobPath(name), apiVersion: version } as const
			const answer = await missing(arm.call('Jobs.Get', request, jobSchema, signal))
			return answer === null ? null : { provisioningState: PROVISIONING_STATES[answer.value.properties.provisioningState] }
		},
		async startJob(name, override, signal) {
			const path = jobPath(name, 'start')
			// The override's secret names become `secretRef` values: held to the form the job's own are.
			if (override?.secrets.some((secret) => !SECRET_NAME.test(secret)) === true) {
				throw new Error("Container Apps: a secret's name in the override is not one")
			}
			const body = override === undefined ? undefined : { containers: containersBody(override.containers, new Set(override.secrets)) }
			const request = { method: 'POST', path, apiVersion: version, ...(body === undefined ? {} : { body }) } as const
			const { value } = await arm.call('Jobs.Start', request, startedSchema, signal)
			return value.name ?? null
		},
		async listJobExecutions(job, signal) {
			const request = { method: 'GET', path: jobPath(job, 'executions'), apiVersion: version } as const
			const { value } = await arm.call('JobsExecutions.List', request, executionListSchema, signal)
			// Each entry on its own: one the client cannot read is left out, never a failure of the whole listing.
			return value.value.flatMap((entry) => {
				const execution = executionSchema.safeParse(entry)
				return execution.success ? [executionOf(execution.data)] : []
			})
		},
		async getJobExecution(job, execution, signal) {
			const request = { method: 'GET', path: executionPath(job, execution), apiVersion: version } as const
			const answer = await missing(arm.call('JobExecution.Get', request, executionSchema, signal))
			return answer === null ? null : executionOf(answer.value)
		},
		async stopJobExecution(job, execution, signal) {
			const request = { method: 'POST', path: executionPath(job, execution, 'stop'), apiVersion: version } as const
			return (await missing(arm.call('Jobs.StopExecution', request, anything, signal))) !== null
		},
	}
}
