// The container app and the job of one application environment (the Azure idea's checklist, step 7): its image,
// rendered from the contract's recipe by `containerImage` (`@fabrika/app/build`) and pushed by the build, as Container
// Apps runs it. Pure: no Azure call, no clock. `containerAppsClient(…)` checks every value again before anything is
// sent.
//
// - The app carries the server alone: it runs the recipe's start command on port 3000, the Bun adapter's default, and
//   its probes ask the contract's health endpoint, the one path the application serves without the proxy's headers.
// - The recipe's init commands (the migrations, and the schema check an image build moves to container start) run once
//   per deploy, before the app is updated, as `ContainerImage.init` says: the deploy step starts the job once per
//   command, in order, each execution overriding the command, and updates the app only after every one succeeded.
//   Never in an init container of the app: it would run in every replica, on every restart and scale-out, and the
//   schema check fails against a schema a newer revision migrated.
// - A variable is a plain value, which anyone who may read the resource reads, or the name of one of the resource's
//   secrets, whose value Control writes with each deploy and Azure never answers back (ADR-0004). A framework variable
//   that carries a credential (`isManagedCredential`, the rule Control writes by, failing closed) is refused among the
//   plain values.
// - The provisioning credential (`FABRIKA_APP_DATABASE_URL`, ADR-0017) reaches the job only: each resource takes its
//   own secrets, and the app's may not hold it. The server reads `FABRIKA_APP_RUNTIME_DATABASE_URL`, so no application
//   process ever holds the credential that creates roles. The job is given nothing else, no variable of the application's
//   among it: that credential opens every application's data on the server, and who may set one application's variables
//   may not read the others'. The init scripts set `FABRIKA_APP_ID` themselves and read no other variable.
// - The recipe's jobs are not here: the image runs none of them, and their schedule is the provider's (ADR-0080).
//
// UNVERIFIED: that a probe of Container Apps reaches the health endpoint as the loopback request of the AWS health
// check does (it arrives from the replica's own network, without the proxy's headers), and how long a startup probe
// may hold a revision back, follow Microsoft's documentation; neither was checked against an account.

import type { ContainerImage } from '@fabrika/app/build'
import { isManagedCredential } from '@fabrika/auth-core'
import type { ContainerAppSpec, ContainerEnv, ContainerProbe, ContainerSpec, JobExecutionOverride, JobSpec } from './azure/container-apps'
import { isHealthPath } from './codecs'
import type { AzureEnvironmentResources } from './resources'

/** The port the Bun adapter serves on when `PORT` is not set. */
export const AZURE_APPLICATION_PORT = 3000
/** The app's one container. */
export const SERVER_CONTAINER = 'server'
/** The job's one container, whose command each execution overrides. */
export const INIT_CONTAINER = 'init'
/** The provisioning credential: the database's owner, which creates the application's roles (ADR-0017). */
export const PROVISIONING_DATABASE_URL = 'FABRIKA_APP_DATABASE_URL'
/** The runtime role's URL, which the server reads instead. */
export const RUNTIME_DATABASE_URL = 'FABRIKA_APP_RUNTIME_DATABASE_URL'
/** How long one init command may run: a long migration, bounded. */
export const INIT_TIMEOUT_SECONDS = 30 * 60
/** A variable's name as the conventional form writes it, which a secret's name can hold in lowercase. */
const UPPER_SNAKE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/
/** Any variable name. */
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/
/** A secret's name holds at most 63 characters here. */
const MAX_SECRET_NAME = 63

/** One application environment's workloads, besides its image. */
export interface AzureWorkloadInput {
	/** The environment's own names (`azureEnvironmentResources`): the identity both images are pulled with. */
	readonly resources: Pick<AzureEnvironmentResources, 'identity'>
	/** The identity that opens the application's files (`azureEnvironmentFiles`), `null` without any: its app is given it, never the job. */
	readonly filesIdentity: string | null
	readonly location: string
	/** The namespace's Container Apps environment and the installation's registry, by name. */
	readonly managedEnvironment: string
	readonly registry: string
	/** The image the build pushed, by digest (`azureImageReference`). */
	readonly image: string
	/** What `containerImage` rendered the image with: its init and start commands. */
	readonly rendered: Pick<ContainerImage, 'init' | 'start'>
	/** The contract's health endpoint (`AzureAppArtifact.healthPath`). */
	readonly healthPath: string
	/** The server's plain values: the managed variables that carry no credential, and the application's own. The job gets none. */
	readonly environment: Readonly<Record<string, string>>
	/**
	 * The server's secrets, by variable name. Never the provisioning credential: with a database,
	 * `FABRIKA_APP_RUNTIME_DATABASE_URL` instead.
	 */
	readonly secrets: Readonly<Record<string, string>>
	/** The job's secrets, the same way: with a database, the provisioning credential the migrations run with. */
	readonly initSecrets: Readonly<Record<string, string>>
	/** vCPU of each workload's container, from the application's size; the memory follows it. */
	readonly cpu: number
	/** The suffix of the revision this run makes (`azureRevisionSuffix`). */
	readonly revisionSuffix: string
	readonly minReplicas: number
	readonly maxReplicas: number
}

/** The app, and the job with the executions the deploy starts on it, in order. */
export interface AzureWorkloads {
	readonly app: ContainerAppSpec
	/** `null` when the recipe has no init command (an application without a database). */
	readonly init: { readonly job: JobSpec; readonly executions: readonly JobExecutionOverride[] } | null
}

/** Refuses an input this module cannot render, naming the argument only. */
function refuse(what: string): never {
	throw new Error(`Azure workloads: ${what} is not one this provider renders`)
}

/**
 * The name of the secret that holds one variable's value: the variable's name in lowercase with `-` for `_` when it is
 * upper snake case (`DATABASE_URL` is `database-url`), otherwise `0x` and the name's bytes in hexadecimal, which no
 * name of the first form starts with. Two variables never share a secret.
 */
export function azureSecretName(variable: string): string {
	if (!VARIABLE.test(variable)) refuse('a secret variable name')
	const name = UPPER_SNAKE.test(variable) ? variable.toLowerCase().replaceAll('_', '-') : `0x${Buffer.from(variable, 'utf8').toString('hex')}`
	if (name.length > MAX_SECRET_NAME) refuse('a secret variable name (too long for a secret)')
	return name
}

/** A container's variables: the plain values, then the secrets by name, each list in the order of its names. */
function variables(environment: Readonly<Record<string, string>>, secrets: Readonly<Record<string, string>>): readonly ContainerEnv[] {
	const plain = Object.keys(environment).sort().map((name): ContainerEnv => ({ name, value: environment[name] ?? '' }))
	const secret = Object.keys(secrets).sort().map((name): ContainerEnv => ({ name, secret: azureSecretName(name) }))
	return [...plain, ...secret]
}

/** A resource's secrets, in the order of their variables' names. */
function secretValues(secrets: Readonly<Record<string, string>>): readonly { readonly name: string; readonly value: string }[] {
	return Object.keys(secrets).sort().map((name) => ({ name: azureSecretName(name), value: secrets[name] ?? '' }))
}

/**
 * The server's probes, each one request to the health endpoint: a startup probe that gives the boot two minutes (in ten
 * attempts, the most Azure takes), then readiness (traffic) and liveness (a restart).
 */
function probes(healthPath: string): readonly ContainerProbe[] {
	const probe = { path: healthPath, port: AZURE_APPLICATION_PORT }
	return [
		{ ...probe, type: 'startup', periodSeconds: 12, failureThreshold: 10, timeoutSeconds: 3 },
		{ ...probe, type: 'readiness', periodSeconds: 5, failureThreshold: 3, timeoutSeconds: 3 },
		{ ...probe, type: 'liveness', periodSeconds: 10, failureThreshold: 3, timeoutSeconds: 5 },
	]
}

/** The app and the job of one application environment, as `containerAppsClient(…)` takes them. */
export function azureWorkloads(input: AzureWorkloadInput): AzureWorkloads {
	if (!isHealthPath(input.healthPath)) refuse('the health path')
	if (input.rendered.start.length === 0 || input.rendered.init.some((command) => command.length === 0)) refuse('the image commands')
	// The port is the platform's: a `PORT` of the application's would move the server away from its probes and ingress.
	if ([input.environment, input.secrets, input.initSecrets].some((group) => Object.hasOwn(group, 'PORT'))) refuse('the variable PORT')
	// The credential that creates roles never reaches the application's process (ADR-0017).
	if (Object.hasOwn(input.secrets, PROVISIONING_DATABASE_URL)) refuse(`the server's secret ${PROVISIONING_DATABASE_URL}`)
	if (input.rendered.init.length === 0 && Object.keys(input.initSecrets).length > 0) refuse('init secrets without an init command')
	for (const name of Object.keys(input.environment)) {
		// A plain value is readable in the resource: a framework credential goes as a secret only.
		if (name.startsWith('FABRIKA_') && isManagedCredential(name)) refuse(`the plain variable ${name} (a credential)`)
		// One name is one value: a variable is plain or a secret, never both.
		if (Object.hasOwn(input.secrets, name) || Object.hasOwn(input.initSecrets, name)) refuse(`the variable ${name} (plain and secret)`)
	}
	const workload = {
		location: input.location,
		managedEnvironment: input.managedEnvironment,
		identity: input.resources.identity,
		registryServer: `${input.registry}.azurecr.io`,
	}
	const app: ContainerAppSpec = {
		...workload,
		...(input.filesIdentity === null ? {} : { applicationIdentity: input.filesIdentity }),
		secrets: secretValues(input.secrets),
		containers: [
			{
				name: SERVER_CONTAINER,
				image: input.image,
				command: [...input.rendered.start],
				env: variables(input.environment, input.secrets),
				cpu: input.cpu,
				probes: probes(input.healthPath),
			},
		],
		revisionSuffix: input.revisionSuffix,
		// Internal: the proxy is the only public entry, and it reaches the app inside the managed environment (ADR-0022).
		ingress: { external: false, targetPort: AZURE_APPLICATION_PORT },
		minReplicas: input.minReplicas,
		maxReplicas: input.maxReplicas,
	}
	const [first] = input.rendered.init
	if (first === undefined) return { app, init: null }
	// No probe: an execution runs a command and exits, and its state is the verdict.
	const container = (command: readonly string[]): ContainerSpec => ({
		name: INIT_CONTAINER,
		image: input.image,
		command: [...command],
		// Never the server's variables: `BUN_OPTIONS=--eval=…` alone would run code beside the administrator's credential.
		env: variables({}, input.initSecrets),
		cpu: input.cpu,
	})
	const held = secretValues(input.initSecrets)
	const job: JobSpec = { ...workload, secrets: held, containers: [container(first)], timeoutSeconds: INIT_TIMEOUT_SECONDS }
	const names = held.map((secret) => secret.name)
	return { app, init: { job, executions: input.rendered.init.map((command) => ({ containers: [container(command)], secrets: names })) } }
}
