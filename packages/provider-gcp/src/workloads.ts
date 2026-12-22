// The Kubernetes objects of one deploy (the Google Cloud idea's checklist, step 8): the environment's Deployment, Service
// and NetworkPolicy, and the run's migration Job and Secrets, rendered by `@fabrika/kubernetes` from the image the build
// pushed and the contract. Pure: no call, no clock.
//
// - The server runs the recipe's start command on port 3000, the Bun adapter's default, and its probes ask the
//   contract's health endpoint, the one path the application serves without the proxy's headers.
// - The recipe's init commands (the migrations, then the schema check) run in one Job per deploy, in order, the first
//   failure ending it, before the Deployment changes. Never in an init container: it would run at every pod's start, and
//   the schema check fails against a schema a newer version migrated.
// - A variable is a plain value, which whoever may read the Deployment reads, or a key of the run's Secret. A framework
//   variable that carries a credential (`isManagedCredential`, failing closed) is refused among the plain values.
// - The provisioning credential (`FABRIKA_APP_DATABASE_URL`, ADR-0017) is in the migration's Secret only. The server
//   reads `FABRIKA_APP_RUNTIME_DATABASE_URL`, so no application process holds the credential that creates roles.
//   Whoever sets an application's variables must not reach it either, so the migration gets none of them.
// - Every run writes Secrets of its own, and a Secret never changes. A pod that restarts reads the values its version was
//   deployed with, and a revert brings the old values back with the old template. The deploy removes the
//   server's ones no kept version names. No version names the migration's, which holds the credential that creates roles:
//   the deploy deletes it as soon as the Job has ended, whatever the outcome. It belongs to the Job, so the cluster
//   deletes the one a cut-off run left with its Job, a day after that ended, whether or not anything is deployed again.
// - The namespace's default-deny policy (`denyIngressPolicy`) is a condition of these objects, not one of them: it comes
//   with the namespace, and no deploy runs without it. Under it the server's pods admit their namespace's proxy only
//   (ADR-0022), on the server's port, and the migration's pods admit nothing, because this policy does not name them.
//
// UNVERIFIED: that the kubelet's probes pass a NetworkPolicy that does not name them (GKE's documentation says a node
// always reaches its own pods), that Autopilot takes the requested CPU and memory as they are, and that five seconds are
// enough for every node to stop sending a stopping pod requests; no cluster was used.

import type { ContainerImage } from '@fabrika/app/build'
import { isManagedCredential } from '@fabrika/auth-core'
import {
	allowIngressPolicy,
	type ContainerInput,
	deploymentObject,
	type EnvVar,
	type HttpProbe,
	jobObject,
	secretObject,
	serviceAccountObject,
	serviceObject,
} from '@fabrika/kubernetes'
import { isHealthPath } from './codecs'
import { GCP_LABELS, type GcpComponent, type GcpEnvironmentResources, type GcpRunResources, PROXY_SELECTOR } from './resources'

/** The port the Bun adapter serves on when `PORT` is not set; the Service listens on the same. */
export const GCP_APPLICATION_PORT = 3000
/** The user every application's image is rendered with (`containerImage`'s `runtimeUser`) and its pods run as. */
export const GCP_RUNTIME_USER = { uid: 1000, gid: 1000 } as const
/** The provisioning credential: the database's owner, which creates the application's roles (ADR-0017). */
export const PROVISIONING_DATABASE_URL = 'FABRIKA_APP_DATABASE_URL'
/** The runtime role's URL, which the server reads instead (`applicationRuntimeUrl`). */
export const RUNTIME_DATABASE_URL = 'FABRIKA_APP_RUNTIME_DATABASE_URL'
/** How long a run's migration may take, the wait for its pod included. */
export const GCP_MIGRATION_TIMEOUT_SECONDS = 30 * 60
/** How long a rollout may make no progress: Autopilot may first add a node, and the image is pulled there. */
export const GCP_PROGRESS_DEADLINE_SECONDS = 10 * 60
/**
 * How long a stopping server serves on before it is told: until every node stopped sending it the proxy's requests. The
 * adapter stops taking connections once it is told, so without this wait a deploy would refuse some of them.
 */
export const GCP_SERVER_DRAIN_SECONDS = 5

type Values = Readonly<Record<string, string>>
type KubernetesObject = Readonly<Record<string, unknown>>

export interface GcpWorkloadInput {
	/** The Kubernetes namespace of the environment's Fabrika namespace (`GcpNamespaceTarget.kubernetesNamespace`). */
	readonly namespace: string
	readonly resources: GcpEnvironmentResources
	readonly run: GcpRunResources
	/** The image the build pushed, by digest (`gcpBuiltImage`). */
	readonly image: string
	/** What `containerImage` rendered the image with: its init and start commands. */
	readonly rendered: Pick<ContainerImage, 'init' | 'start'>
	/** The contract's health endpoint (`GcpAppArtifact.healthPath`). */
	readonly healthPath: string
	/** The server's plain values: the managed variables that carry no credential, and the application's own. */
	readonly environment: Values
	/** The server's secrets, by variable name. Never the provisioning credential. */
	readonly secrets: Values
	/** The migration's secrets, the same way: with a database, the provisioning credential. */
	readonly migrationSecrets: Values
	/** What each pod requests, and at most uses: `250m` and `512Mi`. */
	readonly cpu: string
	readonly memory: string
	readonly replicas: number
	/** The server runs as a service account of its own, which its files are opened to (`application-files.ts`). */
	readonly ownAccount: boolean
}

/** The objects, in the order the deploy writes them. */
export interface GcpWorkloads {
	/**
	 * `null` when the recipe has no init command (an application without a database). The Job comes first: its Secret,
	 * `null` when it has none, is rendered for the `uid` the created Job got, and the Job's pod waits for it.
	 */
	readonly migration: { readonly job: KubernetesObject; readonly secret: ((jobUid: string) => KubernetesObject) | null } | null
	/** `null` when the server has no secret. */
	readonly serverSecret: KubernetesObject | null
	/** `null` when the server runs as the namespace's default account, like every migration. */
	readonly account: KubernetesObject | null
	readonly ingressPolicy: KubernetesObject
	readonly service: KubernetesObject
	readonly deployment: KubernetesObject
}

/** Refuses an input this module cannot render, naming the argument only. */
function refuse(what: string): never {
	throw new Error(`Google Cloud workloads: ${what} is not one this provider renders`)
}

/** A container's variables: the plain values, then the secrets by key, each list in the order of its names. */
function variables(environment: Values, secrets: Values, secret: string): readonly EnvVar[] {
	const plain = Object.keys(environment).sort().map((name): EnvVar => ({ name, value: environment[name] ?? '' }))
	const secretly = Object.keys(secrets).sort().map((name): EnvVar => ({ name, secret: { name: secret, key: name } }))
	return [...plain, ...secretly]
}

/** `commands` as one: each run in order, the first failure ending the whole with its status. */
export function commandInOrder(commands: readonly (readonly string[])[]): readonly string[] {
	const [only] = commands
	if (only !== undefined && commands.length === 1) return only
	// Every word in single quotes, where a shell reads nothing but the quote itself. Kubernetes' own rewriting of `$(NAME)`,
	// which would come before the shell, is the renderer's to escape.
	const quoted = commands.map((command) => command.map((word) => `'${word.replaceAll("'", `'\\''`)}'`).join(' '))
	return ['sh', '-c', quoted.join(' && ')]
}

/**
 * The server's probes, each one request to the health endpoint: a startup probe that gives the boot two minutes, then
 * readiness (traffic) and liveness (a restart).
 */
function probes(path: string): { readonly startup: HttpProbe; readonly readiness: HttpProbe; readonly liveness: HttpProbe } {
	return {
		startup: { path, periodSeconds: 5, failureThreshold: 24, timeoutSeconds: 3 },
		readiness: { path, periodSeconds: 5, failureThreshold: 3, timeoutSeconds: 3 },
		liveness: { path, periodSeconds: 10, failureThreshold: 3, timeoutSeconds: 5 },
	}
}

function checkVariables({ environment, secrets, migrationSecrets, rendered }: GcpWorkloadInput): void {
	// The port is the platform's: a `PORT` of the application's would move the server away from its probes and Service.
	if ([environment, secrets, migrationSecrets].some((group) => Object.hasOwn(group, 'PORT'))) refuse('the variable PORT')
	// The credential that creates roles never reaches the application's process (ADR-0017).
	if (Object.hasOwn(secrets, PROVISIONING_DATABASE_URL)) refuse(`the server's secret ${PROVISIONING_DATABASE_URL}`)
	if (rendered.init.length === 0 && Object.keys(migrationSecrets).length > 0) refuse('migration secrets without an init command')
	for (const name of Object.keys(environment)) {
		// A plain value is readable in the object: a framework credential goes as a secret only.
		if (name.startsWith('FABRIKA_') && isManagedCredential(name)) refuse(`the plain variable ${name} (a credential)`)
		// One name is one value: a variable is plain or a secret, never both.
		if (Object.hasOwn(secrets, name) || Object.hasOwn(migrationSecrets, name)) refuse(`the variable ${name} (plain and secret)`)
	}
}

/** The objects of one deploy of one application environment. */
export function gcpWorkloads(input: GcpWorkloadInput): GcpWorkloads {
	const { namespace, resources, run, rendered } = input
	if (!isHealthPath(input.healthPath)) refuse('the health path')
	if (rendered.start.length === 0 || rendered.init.some((command) => command.length === 0)) refuse('the image commands')
	checkVariables(input)

	const labels = { ...resources.labels, ...run.labels }
	const container = (name: GcpComponent, command: readonly string[], env: readonly EnvVar[]): ContainerInput => ({
		name,
		image: input.image,
		command,
		env,
		cpu: input.cpu,
		memory: input.memory,
		runAs: GCP_RUNTIME_USER,
	})
	const migrationSecret = (jobUid: string): KubernetesObject =>
		secretObject({ namespace, name: run.migrationSecret, labels, data: input.migrationSecrets, job: { name: run.migrationJob, uid: jobUid } })

	const migration = rendered.init.length === 0 ? null : {
		secret: Object.keys(input.migrationSecrets).length === 0 ? null : migrationSecret,
		job: jobObject({
			namespace,
			name: run.migrationJob,
			labels: { ...labels, [GCP_LABELS.component]: 'migration' satisfies GcpComponent },
			activeDeadlineSeconds: GCP_MIGRATION_TIMEOUT_SECONDS,
			// None of the application's variables: `BUN_OPTIONS` alone would run code beside the provisioning credential. The
			// recipe's init commands set the application's id themselves.
			container: container('migration', commandInOrder(rendered.init), variables({}, input.migrationSecrets, run.migrationSecret)),
		}),
	}
	return {
		migration,
		serverSecret: Object.keys(input.secrets).length === 0
			? null
			: secretObject({ namespace, name: run.serverSecret, labels, data: input.secrets }),
		account: input.ownAccount ? serviceAccountObject({ namespace, name: resources.account }, resources.labels) : null,
		ingressPolicy: allowIngressPolicy({
			namespace,
			name: resources.ingressPolicy,
			labels: resources.labels,
			to: resources.selector,
			from: PROXY_SELECTOR,
			port: GCP_APPLICATION_PORT,
		}),
		service: serviceObject({
			namespace,
			name: resources.service,
			labels: resources.labels,
			selector: resources.selector,
			port: GCP_APPLICATION_PORT,
			targetPort: GCP_APPLICATION_PORT,
		}),
		deployment: deploymentObject({
			namespace,
			name: resources.deployment,
			selector: resources.selector,
			labels: resources.labels,
			// The run's token rolls the pods even when nothing else changed, and tells a successor whose rollout this is.
			podAnnotations: run.labels,
			replicas: input.replicas,
			progressDeadlineSeconds: GCP_PROGRESS_DEADLINE_SECONDS,
			drainSeconds: GCP_SERVER_DRAIN_SECONDS,
			...(input.ownAccount ? { account: { name: resources.account } } : {}),
			container: {
				...container('server', rendered.start, variables(input.environment, input.secrets, run.serverSecret)),
				port: GCP_APPLICATION_PORT,
				probes: probes(input.healthPath),
			},
		}),
	}
}
