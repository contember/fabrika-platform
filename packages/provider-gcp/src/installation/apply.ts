// Brings the platform up on Google Cloud, or to another release, in the order each step needs the one before: what
// `platform install` and `platform upgrade` both run (`run.ts`), with the operator's own credentials. The infrastructure is
// not in it: the operator applies the OpenTofu module themselves, and its coordinates name everything here. Every step may
// be run again, so a run that stopped part way is.
//
// 1. **What stops a run before it changes anything**: a platform database that does not serve, a cluster that does not let
//    the operator in, and services whose credentials are gone from Secret Manager, which an install would replace with new
//    ones that open nothing. Then the operator is asked, once.
// 2. **The hosts' certificates and the credentials** (`platform-hosts.ts`, `platform-credentials.ts`). An install's hosts
//    come first, so one that an application holds is refused before the choices are written.
// 3. **The images**, which the caller builds, and every object rendered, so an input one of them refuses stops the run
//    while the cluster is as it was.
// 4. **The cluster's own objects** (`cluster.ts`), and then the proof that they hold Control: the API server has to
//    refuse Control a namespace that is no application's. No Control of this run starts before that.
// 5. **The database**: the `postgres` user's password, then the setup's Job, waited for to its end. One an earlier run
//    left running is waited for first, so two never race on one user. The Secret with the passwords goes as soon as the
//    Job has ended, and with the Job if this run does not get that far.
// 6. **The services**, until each rollout completed: its migration ran and its probes pass. The old pod serves until then,
//    and goes on serving when the new one never gets ready. Nothing is reverted: the migration has run, and the next
//    release goes on from there.
// 7. **The proxy**, and once it serves its routes. A route of a host the installation no longer has is deleted.
// 8. **The Secrets of earlier versions** that no kept version of a service names.
//
// A certificate is not waited for, because Google issues it only after the operator has added its DNS record, which the
// run names. It answers where each host's is, and running it again, or looking again, tells when they are issued. So an
// installation that moves to other hosts answers at none until theirs are.
//
// UNVERIFIED: the whole run against a cluster and a project; that the operator may ask the API server as Control
// (`impersonate`) on Autopilot; and that a policy's refusal is a 422.

import { checkRequiredClaimsKept } from '@fabrika/installation-init'
import {
	applyObject,
	createObject,
	deleteObject,
	httpRouteAddress,
	jobAddress,
	jobState,
	type KubernetesClient,
	KubernetesError,
	listIdentities,
	listJobs,
	namespaceAddress,
	readDeployment,
	readIdentity,
	readJob,
	rolloutState,
	secretAddress,
	tryCreateAs,
	unmentionedNames,
} from '@fabrika/kubernetes'
import { abortableWait } from '@fabrika/provider-contract'
import type { CertificateManagerClient } from '../google/certificate-manager'
import type { CloudSqlClient } from '../google/cloud-sql'
import type { CloudSqlAdminClient } from '../google/cloud-sql-admin'
import { GoogleError } from '../google/rest'
import type { SecretManagerClient } from '../google/secret-manager'
import { GCP_PROXY_NAME } from '../proxy'
import { GCP_CONTROL_PROBE, type GcpClusterObject, gcpClusterObjects } from './cluster'
import type { GcpCoordinates } from './coordinates'
import {
	type GcpInstallationChoices,
	gcpPlatformVariables,
	type GcpVariablesInput,
	heldGcpChoices,
	readGcpCredentials,
	settleGcpCredentials,
} from './platform-credentials'
import {
	GCP_DATABASE_SETUP_LABELS,
	GCP_DATABASE_SETUP_PREFIX,
	GCP_DATABASE_SETUP_TIMEOUT_SECONDS,
	type GcpDatabaseSetup,
	gcpDatabaseSetup,
} from './platform-database'
import { ensureGcpPlatformHosts, type GcpPlatformHost } from './platform-hosts'
import { GCP_RENDERED_SERVICES } from './platform-model'
import { gcpPlatformProxyObjects, gcpPlatformRoutes } from './platform-proxy'
import { gcpServiceObjects, labelsOf } from './platform-services'

const MINUTE = 60_000
export const GCP_APPLY_POLL_MS = 10_000
/** How long one call is sent again while a repeat may mend its failure. */
export const GCP_APPLY_CALL_MS = 2 * MINUTE
/** How long the admission policy is waited for: the API server takes a new one up within seconds, as a rule. */
export const GCP_APPLY_POLICY_MS = 5 * MINUTE
export const GCP_APPLY_REFUSALS = 3
/** How long the password's operation is waited for, and one of the instance's own that runs before it. */
export const GCP_APPLY_PASSWORD_MS = 15 * MINUTE
/** How long the setup's Job is waited for: its own limit, and the start of its pod on a node Autopilot has yet to add. */
export const GCP_APPLY_SETUP_MS = GCP_DATABASE_SETUP_TIMEOUT_SECONDS * 1000 + 5 * MINUTE
/** How long a rollout is waited for. Kubernetes gives one up itself after ten minutes without progress. */
export const GCP_APPLY_ROLLOUT_MS = 20 * MINUTE
/** How long the delete of the setup's Secret may take, whatever became of the run. */
const CLEANUP_TIMEOUT_MS = 20_000

/** What the caller builds from the release and the installation's hosts. */
export interface GcpPlatformImages {
	readonly servicesDigest: string
	readonly proxyDigest: string
	/** What the services derive from the manifest in the proxy's image. */
	readonly deployed: GcpVariablesInput['deployed']
}

/** An install names every choice. An upgrade keeps those of the installation's document, but for MCP authoring if it names it. */
export type GcpPlatformOperation =
	| {
		readonly kind: 'install'
		readonly choices: GcpInstallationChoices
		/** The operator said that the run takes away the claims a sign-in must carry, where the installation requires any. */
		readonly removesRequiredClaims?: boolean
	}
	| { readonly kind: 'upgrade'; readonly mcp?: boolean }

/** What the operator is asked about. */
export interface GcpPlatformPlan {
	readonly choices: GcpInstallationChoices
	/** The installation has its credentials already, so an install changes the choices of one that is there. */
	readonly installed: boolean
}

export interface GcpPlatformApplyInput {
	readonly coordinates: GcpCoordinates
	readonly operation: GcpPlatformOperation
	/** Asked once, after every check and before the first change. */
	readonly approve: (plan: GcpPlatformPlan) => Promise<boolean>
	/** The Bun image an application's build starts from, by digest. */
	readonly baseImage: string
	/** The release's commit, which the images are built from. */
	readonly commitSha: string
	/** Clients with the operator's credentials. */
	readonly kubernetes: KubernetesClient
	readonly secrets: SecretManagerClient
	readonly databases: Pick<CloudSqlClient, 'getInstance'>
	readonly databaseAdmin: CloudSqlAdminClient
	readonly certificates: CertificateManagerClient
	readonly images: (choices: GcpInstallationChoices) => Promise<GcpPlatformImages>
	readonly log: (line: string) => void
	readonly signal?: AbortSignal
	readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
	readonly now?: () => number
	/** Names the run's setup Job; lowercase letters, digits and hyphens, new with every run. */
	readonly newRunId?: () => string
}

/** One run: its input, and how it waits. */
interface Run {
	readonly input: GcpPlatformApplyInput
	readonly signal: AbortSignal
	/** The platform's own namespace. */
	readonly namespace: string
	/** Reads until `read` answers something, a failure a repeat may mend read again. Past the deadline that failure, or `late`. */
	until<T>(timeoutMs: number, late: () => string, read: () => Promise<T | undefined>): Promise<T>
	/** The answer of a call that may be sent twice. */
	sent<T>(call: () => Promise<T>): Promise<T>
}

function startRun(input: GcpPlatformApplyInput): Run {
	const signal = input.signal ?? new AbortController().signal
	const sleep = input.sleep ?? abortableWait
	const now = input.now ?? Date.now
	const until = async <T>(timeoutMs: number, late: () => string, read: () => Promise<T | undefined>): Promise<T> => {
		const deadline = now() + timeoutMs
		for (;;) {
			signal.throwIfAborted()
			let failure: unknown
			try {
				const result = await read()
				if (result !== undefined) return result
			} catch (error) {
				if (!((error instanceof KubernetesError || error instanceof GoogleError) && error.retryable)) throw error
				failure = error
			}
			if (now() >= deadline) throw failure ?? new Error(late())
			await sleep(GCP_APPLY_POLL_MS, signal)
		}
	}
	return {
		input,
		signal,
		namespace: input.coordinates.control.namespace,
		until,
		sent: async (call) => (await until(GCP_APPLY_CALL_MS, () => 'gcp: a call got no answer', async () => ({ answer: await call() }))).answer,
	}
}

/** The host of the platform's database, once it is sure that a run may go on, and whether the installation has its credentials. */
async function checkedDatabase({ input, namespace, signal, sent }: Run): Promise<{ readonly host: string; readonly installed: boolean }> {
	const { coordinates: { databaseInstance, credentialsSecret }, databases, secrets, kubernetes } = input
	const instance = await sent(() => databases.getInstance(databaseInstance, signal))
	if (instance === null) throw new Error(`gcp: there is no Cloud SQL instance ${databaseInstance}: apply the OpenTofu module first`)
	if (instance.state !== 'ready' || instance.host === null) throw new Error(`gcp: the Cloud SQL instance ${databaseInstance} does not serve yet`)
	const held = await sent(() => secrets.readVersion(credentialsSecret, 1, signal))
	// IAM is the first service a run writes, and none is written before the credentials. Asked in any case, so an operator the
	// cluster does not let in learns it here and not after the images are built.
	const iam = await sent(() => readDeployment(kubernetes, namespace, 'iam', signal))
	if (held === null && iam !== null) {
		throw new Error(`gcp: the platform's services exist and the secret ${credentialsSecret} holds none of their credentials: restore it`)
	}
	return { host: instance.host, installed: held !== null }
}

/** The choices the run is for, read and not written. */
async function plannedChoices({ input: { operation, secrets, coordinates }, signal, sent }: Run): Promise<GcpInstallationChoices> {
	if (operation.kind === 'install') {
		const held = await sent(() => heldGcpChoices({ secrets, secret: coordinates.credentialsSecret, signal }))
		checkRequiredClaimsKept(held?.authentication.oidc?.requiredClaims, operation.choices.authentication, operation.removesRequiredClaims)
		return operation.choices
	}
	const { choices } = await sent(() => readGcpCredentials({ secrets, secret: coordinates.credentialsSecret, signal }))
	return operation.mcp === undefined ? choices : { ...choices, mcp: operation.mcp }
}

/** Where each host's certificate is, and what the operator has to add for those that wait. */
async function lookAtHosts({ input, signal, sent }: Run, hosts: GcpInstallationChoices['hosts']): Promise<readonly GcpPlatformHost[]> {
	const states = await sent(() => ensureGcpPlatformHosts(input.certificates, hosts, signal))
	for (const { host, state, record, issue } of states) {
		if (state === 'active') continue
		input.log(`gcp: the certificate of ${host} is ${state}${issue === null ? '' : ` (${issue})`}. Its DNS needs:`)
		input.log(`  ${host}. A ${input.coordinates.balancer.address}`)
		input.log(record === null ? '  a CNAME that Google has not named yet' : `  ${record.name} CNAME ${record.value}`)
	}
	return states
}

async function applyAll({ input, signal, sent }: Run, objects: readonly GcpClusterObject[]): Promise<void> {
	for (const { operation, address, object } of objects) await sent(() => applyObject(input.kubernetes, operation, address, object, signal))
}

/**
 * Waits until the API server holds Control to the namespaces of applications: `GCP_APPLY_REFUSALS` refusals in a row,
 * because each replica of the API server takes a policy up for itself. Which replica answers is not ours to say, so one
 * that lags behind all of them can still be missed.
 */
async function controlHeld({ input, signal, until }: Run): Promise<void> {
	const { namespace, serviceAccount } = input.coordinates.control
	let last = ''
	let refusals = 0
	const late = (): string =>
		last === 'taken'
			? `gcp: the cluster lets Control make any namespace ${
				GCP_APPLY_POLICY_MS / MINUTE
			} minutes after its admission policy was written: Control was not started`
			: 'gcp: the cluster does not let you ask it as Control (`impersonate` on its service account), or Control has not got its rights: Control was not started'
	await until(GCP_APPLY_POLICY_MS, late, async () => {
		last = await tryCreateAs(
			input.kubernetes,
			'Namespaces.Probe',
			{ namespace, name: serviceAccount },
			namespaceAddress(),
			GCP_CONTROL_PROBE,
			signal,
		)
		refusals = last === 'refused' ? refusals + 1 : 0
		return refusals === GCP_APPLY_REFUSALS ? true : undefined
	})
}

/** Gives the `postgres` user the installation's password. */
async function setAdminPassword({ input, signal, until }: Run, password: string): Promise<void> {
	const { coordinates: { databaseInstance }, databaseAdmin } = input
	const late = (): string =>
		`gcp: Cloud SQL did not set the postgres user's password on ${databaseInstance} in ${GCP_APPLY_PASSWORD_MS / MINUTE} minutes`
	const operation = await until(GCP_APPLY_PASSWORD_MS, late, async () => {
		try {
			return await databaseAdmin.setAdminPassword(databaseInstance, password, signal)
		} catch (error) {
			// Another operation runs on the instance, a backup say.
			if (error instanceof GoogleError && error.status === 409) return undefined
			throw error
		}
	})
	await until(GCP_APPLY_PASSWORD_MS, late, async () => {
		const read = await databaseAdmin.readOperation(operation, signal)
		if (read.state === 'failed') throw new Error(`gcp: Cloud SQL refused the postgres user's password on ${databaseInstance} (${read.code})`)
		return read.state === 'done' ? true : undefined
	})
}

/** Waits until the setup `name` has ended, and answers how; `gone` when it is not there. */
const setupEnd = ({ input, namespace, signal, until }: Run, name: string): Promise<'succeeded' | 'failed' | 'gone'> =>
	until(
		GCP_APPLY_SETUP_MS,
		() => `gcp: the database setup ${name} did not end in ${GCP_APPLY_SETUP_MS / MINUTE} minutes`,
		async () => {
			const job = await readJob(input.kubernetes, namespace, name, signal)
			if (job === null) return 'gone'
			const state = jobState(job)
			return state === 'running' ? undefined : state
		},
	)

/** Runs the setup's Job once and waits for it to succeed. */
async function runSetup(run: Run, { name, job, secret }: GcpDatabaseSetup): Promise<void> {
	const { input: { kubernetes, log }, namespace, signal, sent } = run
	for (const earlier of await sent(() => listJobs(kubernetes, namespace, GCP_DATABASE_SETUP_LABELS, signal))) {
		if (!earlier.metadata.name.startsWith(GCP_DATABASE_SETUP_PREFIX) || jobState(earlier) !== 'running') continue
		log(`gcp: waiting for ${earlier.metadata.name}, which an earlier run started`)
		await setupEnd(run, earlier.metadata.name)
	}
	log(`gcp: setting the database up (${name})`)
	// The name is this run's alone, so one that is there already is its own, whose answer was lost.
	await sent(() => createObject(kubernetes, job.operation, jobAddress(namespace), job.object, signal))
	const made = await sent(() => readIdentity(kubernetes, 'Jobs.Get', job.address, signal))
	if (made === null) throw new Error(`gcp: ${name} was deleted as soon as it was created: run again`)
	const credentials = secret(made.uid)
	await applyAll(run, [credentials])
	const end = await setupEnd(run, name)
	// The Job has ended, so nothing reads its Secret again. Under a deadline of its own, and no reason to stop: the Secret goes with the Job.
	await deleteObject(kubernetes, 'Secrets.Delete', credentials.address, AbortSignal.timeout(CLEANUP_TIMEOUT_MS)).catch(() => {
		log(`gcp: warning: the Secret ${name} could not be deleted; the cluster deletes it with its Job, a day from now`)
	})
	if (end !== 'succeeded') {
		throw new Error(`gcp: the database setup ${name} ${end === 'failed' ? 'failed: its pod in the cluster has its log' : 'is gone'}`)
	}
}

/** Waits until the rollout of each Deployment has completed. The first one Kubernetes gave up ends the run. */
async function rolledOut({ input, namespace, signal, until }: Run, deployments: readonly string[]): Promise<void> {
	const waiting = new Set(deployments)
	const late = (): string =>
		`gcp: ${[...waiting].join(', ')} did not start in ${GCP_APPLY_ROLLOUT_MS / MINUTE} minutes: see the log of its pods in ${namespace}`
	await until(GCP_APPLY_ROLLOUT_MS, late, async () => {
		for (const name of [...waiting]) {
			const deployment = await readDeployment(input.kubernetes, namespace, name, signal)
			if (deployment === null) throw new Error(`gcp: ${name} is gone from the cluster after it was written`)
			const state = rolloutState(deployment)
			if (state === 'failed') {
				throw new Error(`gcp: ${name} did not start: see the log of its pods in ${namespace}. The version before it, if there was one, serves on`)
			}
			if (state !== 'complete') continue
			waiting.delete(name)
			input.log(`gcp: ${name} is running`)
		}
		return waiting.size === 0 ? true : undefined
	})
}

/** The routes of the installation's hosts, and no other of its proxy. */
async function routeHosts(run: Run, hosts: GcpInstallationChoices['hosts']): Promise<void> {
	const { input: { kubernetes, coordinates }, namespace, signal, sent } = run
	const routes = gcpPlatformRoutes(coordinates, hosts)
	await applyAll(run, routes)
	const kept = new Set(routes.map(({ address }) => address.name))
	for (const { name } of await sent(() => listIdentities(kubernetes, 'HTTPRoutes.List', httpRouteAddress(namespace), labelsOf('proxy'), signal))) {
		if (!kept.has(name)) await sent(() => deleteObject(kubernetes, 'HTTPRoutes.Delete', httpRouteAddress(namespace, name), signal))
	}
}

/** Deletes the services' Secrets that no kept version names. */
async function pruneSecrets({ input: { kubernetes }, namespace, signal, sent }: Run): Promise<void> {
	for (const service of [...GCP_RENDERED_SERVICES, GCP_PROXY_NAME] as const) {
		const secrets = await sent(() => listIdentities(kubernetes, 'Secrets.List', secretAddress(namespace), labelsOf(service), signal))
		const unneeded = await sent(() => unmentionedNames(kubernetes, namespace, service, secrets.map(({ name }) => name), signal))
		for (const name of unneeded) await sent(() => deleteObject(kubernetes, 'Secrets.Delete', secretAddress(namespace, name), signal))
	}
}

/**
 * Installs the platform over its infrastructure, or upgrades it, and answers where the certificate of each host is; `null`
 * when the operator said no, and nothing was changed.
 */
export async function applyGcpPlatform(input: GcpPlatformApplyInput): Promise<readonly GcpPlatformHost[] | null> {
	const { coordinates, baseImage, commitSha, log } = input
	const run = startRun(input)
	const { signal } = run

	const { host: databaseHost, installed } = await checkedDatabase(run)
	const choices = await plannedChoices(run)
	const { hosts } = choices
	if (!await input.approve({ choices, installed })) return null

	await lookAtHosts(run, hosts)
	// The choices the operator approved, so a run that wrote others meanwhile is not taken for this one's.
	const { operation } = input
	const credentials = await settleGcpCredentials({
		secrets: input.secrets,
		secret: coordinates.credentialsSecret,
		log,
		signal,
		choices,
		removesRequiredClaims: operation.kind === 'install' && operation.removesRequiredClaims === true,
	})
	const { generated } = credentials

	const { servicesDigest, proxyDigest, deployed } = await input.images(choices)
	const variables = gcpPlatformVariables({ credentials, databaseHost, deployed })
	const setup = gcpDatabaseSetup({
		coordinates,
		runId: (input.newRunId ?? (() => crypto.randomUUID()))(),
		servicesDigest,
		host: databaseHost,
		adminPassword: generated.adminPassword,
		passwords: generated.databasePasswords,
	})
	const services = gcpServiceObjects({ coordinates, servicesDigest, baseImage, commitSha, variables })
	const proxy = gcpPlatformProxyObjects({ coordinates, proxyDigest, hosts, variables: variables.proxy })

	log("gcp: writing the platform's own objects into the cluster")
	await applyAll(run, gcpClusterObjects(coordinates))
	await controlHeld(run)

	await setAdminPassword(run, generated.adminPassword)
	await runSetup(run, setup)

	await applyAll(run, services)
	await rolledOut(run, GCP_RENDERED_SERVICES)
	await applyAll(run, proxy)
	await rolledOut(run, [GCP_PROXY_NAME])
	await routeHosts(run, hosts)
	await pruneSecrets(run).catch((error: unknown) => {
		if (signal.aborted) throw error
		log('gcp: warning: the Secrets of earlier versions could not all be deleted; the next run tries again')
	})

	const states = await lookAtHosts(run, hosts)
	log(
		states.every(({ state }) => state === 'active')
			? `gcp: the platform serves at https://${hosts.control}`
			: 'gcp: the platform runs, and serves each host once its certificate is active',
	)
	return states
}
