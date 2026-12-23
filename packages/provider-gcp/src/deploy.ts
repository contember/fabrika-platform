// The deploy of one application environment (the Google Cloud idea's checklist, step 8): its steps over the shared deploy
// run (`@fabrika/provider-contract`'s `runDeploy` and `awaitSettlement`, ADR-0044), with the candidate `gcpRunAttempt`.
// What it is handed is already decided: the rendered image, the workloads' variables and secrets, the clients, and
// Control's source upload. The control step assembles them.
//
// - `token`: every object and the build are rendered once, so an input one of them refuses fails here; the namespace's
//   default-deny policy is checked, since a pod no other policy selects is isolated by it alone; then the run's build token is recorded as
//   the run's external id, before anything exists.
// - `upload`: Control streams the commit's archive into the sources bucket, under a name of this run's own.
// - `build`: the build is created once and found by its tag when the answer was lost (`startGcpBuild`), its id recorded,
//   and polled to its end, its log relayed into the run log. The image's digest comes from the build's results.
// - `migrate`: before migrations that may change stored data, the database must be restorable to that moment
//   (`restorePoint`). Then `migrationRequested` is recorded, then the run's Job and its Secret are created, never applied, and the Job
//   must succeed. The Secret holds the credential that creates roles, so it goes as soon as the Job has ended, whatever
//   the outcome. The Job comes first and owns the Secret: a run cut off at any point leaves no credential behind its Job,
//   which the cluster deletes a day after it ended. The Job's pod starts once the Secret is there.
// - `update`: the service account of a server with files, the policy, the Service and the server's Secret first, which activate nothing; then `rolloutRequested` with
//   the revision that serves now, before the one call that activates anything, the Deployment's apply.
// - `rollout`: the run's own rollout is polled to its verdict, and reverted when it failed (`gcpRunAttempt`'s `observe`).
//   After a success the servers' Secrets of earlier runs that no kept version names are deleted.
//
// Every call to Kubernetes may be sent again after a failure that a repeat can mend: an apply converges, and a create
// that finds its object there takes it only when the object's run label is this run's. A Deployment whose apply's answer
// stays unknown is left to the rollout, which waits for it until the deadline. A failed run whose Deployment was never
// written stops its build (`runDeploy` discards it), never its migration. A dry run calls nothing.
//
// NO application may be deployed through this before the live check of "Before the first deploy" in
// `docs/ideas/gcp-provider.md` has passed: an image build runs the application's code, and that it cannot reach the build
// account's token is not shown yet. `control.ts`, its one caller, refuses every deploy but a dry run until then.
//
// The migration's own output is not relayed: a pod's log is read through another API than the client's JSON calls.
//
// UNVERIFIED: that a pod whose Secret is not there yet waits for it and starts once it is (the kubelet's documented
// `CreateContainerConfigError`), and that the garbage collector deletes a Secret whose owning Job is gone.

import type { ContainerImage } from '@fabrika/app/build'
import {
	allowAddressPolicy,
	applyObject,
	createObject,
	deleteObject,
	deniesAllIngress,
	type Deployment,
	deploymentAddress,
	highestPlainValue,
	jobAddress,
	jobState,
	type KubernetesAddress,
	type KubernetesClient,
	KubernetesError,
	listIdentities,
	networkPolicyAddress,
	readDeployment,
	readIdentity,
	readJob,
	rolloutState,
	secretAddress,
	serviceAccountAddress,
	serviceAddress,
	servingRevision,
	unmentionedNames,
} from '@fabrika/kubernetes'
import {
	abortableWait,
	awaitSettlement,
	type DeployRunContext,
	type DeployStepResult,
	type ProviderRunEvents,
	type RunAttempt,
	runDeploy,
	type RunObservation,
} from '@fabrika/provider-contract'
import { type GcpBuildInput, gcpBuildRequest, gcpBuiltImage, startGcpBuild } from './build'
import type { CloudBuild, CloudBuildClient } from './google/cloud-build'
import { MAX_RETRY_WAIT_MS } from './google/rest'
import { gcpSourceObject, type StoragePartWriter, type StoredObject } from './google/storage'
import { deployGeneration, JOB_SCHEDULE_GENERATION } from './job-schedule'
import { EXCEPT_PRIVATE_SERVICES, type GcpPrivateService } from './private-service'
import { GCP_DATABASE_POLICY, GCP_LABELS, gcpEnvironmentResources, gcpRunResources, isGcpRunToken } from './resources'
import { GCP_RUN_DEADLINE_MS, gcpRunAttempt, type RecordedCheckpoint } from './run-attempt'
import { type GcpWorkloadInput, gcpWorkloads } from './workloads'

/** How often the build, the migration and the rollout are read while the run waits. */
export const GCP_POLL_INTERVAL_MS = 10_000
/** How often a call to Kubernetes is sent in all. */
export const GCP_CALL_ATTEMPTS = 4
/** The backoff before the first repeat, doubled for each further one. */
const REPEAT_BACKOFF_MS = 1000
/** How many pages of the build's log one poll relays, and how many are read once it ended. */
const LOG_PAGES = 4
const DRAIN_PAGES = 20
/** A build's last lines reach its log after it ended: how long to wait for them, and how long the last read may take. */
const DRAIN_WAIT_MS = 2000
const DRAIN_TIMEOUT_MS = 20_000
/** How long the delete of the migration's Secret may take, whatever became of the run. */
const CLEANUP_TIMEOUT_MS = 20_000

export type GcpDeployStepId = 'token' | 'upload' | 'build' | 'migrate' | 'update' | 'rollout'

export interface GcpDeployStep {
	readonly id: GcpDeployStepId
	readonly description: string
}

/** The steps of every deploy, in order. */
export const GCP_DEPLOY_STEPS: readonly GcpDeployStep[] = [
	{ id: 'token', description: "check the deploy's inputs and record the run's build token" },
	{ id: 'upload', description: "upload the commit's archive to the sources bucket" },
	{ id: 'build', description: 'build and push the image' },
	{ id: 'migrate', description: 'bring the private service up, then run the init commands once (the migrations)' },
	{ id: 'update', description: 'write the Deployment with the new version' },
	{ id: 'rollout', description: 'wait for the rollout, and put the previous version back if it fails' },
]

/** Control's source upload, as the composition root hands it: the run's commit as one archive, cut into parts. */
export interface GcpSourceUpload {
	upload(parts: StoragePartWriter, signal: AbortSignal): Promise<void>
}

/** The clients a deploy calls through. */
export interface GcpDeployClients {
	readonly builds: Pick<CloudBuildClient, 'createBuild' | 'findBuilds' | 'getBuild' | 'cancelBuild' | 'readLog'>
	readonly kubernetes: KubernetesClient
	/** The part writer of an object in the sources bucket (`storagePartWriter`). */
	readonly sourceWriter: (name: string) => StoragePartWriter
}

export interface GcpDeployInput {
	readonly appId: string
	readonly env: string
	/** What `containerImage` rendered from the contract's recipe. */
	readonly image: Pick<ContainerImage, 'dockerfile' | 'init' | 'start'>
	/** The build's inputs besides the run's own and the image. */
	readonly build: Pick<GcpBuildInput, 'target' | 'serviceAccount' | 'logsBucket' | 'sourceMapKeyVersion'>
	/** The workloads' inputs besides the names and the image; `namespace` is the environment's Kubernetes namespace. */
	readonly workload: Omit<GcpWorkloadInput, 'resources' | 'run' | 'image' | 'rendered'>
	/** The name of the namespace's default-deny policy (`denyIngressPolicy`): without it the deploy is refused. */
	readonly denyPolicy: string
	/** Where the namespace's database answers, for an application that has one: its pods are let through to it alone. */
	readonly databaseAddress?: string
	/**
	 * Present when the migrations may change stored data: polled right before their Job is made, which happens once it is
	 * `active` (`gcpRestorePoint`). Anything else fails the run with no migration run and the server untouched.
	 */
	readonly restorePoint?: (signal: AbortSignal) => Promise<RunObservation>
	/** The contract's private service (`gcpPrivateService`), up before the version that calls it; absent, an earlier one goes. */
	readonly privateService?: GcpPrivateService
	readonly clients: GcpDeployClients
	readonly source: GcpSourceUpload
	readonly events: ProviderRunEvents
	readonly signal: AbortSignal
	readonly dryRun: boolean
	/**
	 * When the run started, in epoch milliseconds (Control's `startedAtMs`): its deadline counts from here, as
	 * `cancelRun` and `reconcileRun` count it, on the clock `awaitSettlement` reads (`Date.now()`).
	 */
	readonly startedAtMs: number
	readonly pollIntervalMs?: number
	readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
	/** The run's build token: a lowercase UUID of version 4 or 7. */
	readonly newToken?: () => string
}

export interface GcpDeployResult {
	readonly status: 'succeeded' | 'failed'
	readonly steps: readonly DeployStepResult[]
	readonly checkpoint: RecordedCheckpoint | undefined
}

/** A digest of the right form that names no image, and a source that is none: what the inputs are checked with. */
const NO_IMAGE_DIGEST = `sha256:${'0'.repeat(64)}`
const NO_SOURCE: StoredObject = { bucket: 'not-uploaded', name: 'not-uploaded', generation: '1' }

const UNCERTAIN: ReadonlySet<string> = new Set(['invalid_answer', 'answer_too_large', 'aborted'])

/** Whether a failed write may have landed all the same: a repeat could mend it, or its answer was not read. */
function mayHaveLanded(error: unknown): error is KubernetesError {
	return error instanceof KubernetesError && (error.retryable || UNCERTAIN.has(error.reason))
}

/** A build's state as the wait reads it. */
function buildObservation(build: CloudBuild): RunObservation {
	if (build.state === 'succeeded') return { state: 'active' }
	if (build.state === 'queued' || build.state === 'running') return { state: 'pending', status: build.state }
	return { state: 'failed', reason: `gcp: build ${build.id} is ${build.state}${build.failure === null ? '' : ` (${build.failure})`}` }
}

/** Runs the deploy of one application environment. */
export async function gcpDeploy(input: GcpDeployInput): Promise<GcpDeployResult> {
	const { clients, events, signal, appId, env } = input
	const { kubernetes, builds } = clients
	const { namespace } = input.workload
	const sleep = input.sleep ?? abortableWait
	const intervalMs = input.pollIntervalMs ?? GCP_POLL_INTERVAL_MS
	const log = (line: string): void => events.log(line)
	const token = (input.newToken ?? (() => crypto.randomUUID()))()
	const giveUpAtMs = input.startedAtMs + GCP_RUN_DEADLINE_MS
	const resources = gcpEnvironmentResources(appId, env)
	const run = gcpRunResources(appId, env, token)
	const attempt = gcpRunAttempt({ builds, kubernetes, namespace, resources })
	// What a step hands the next one, beside the checkpoint.
	let source: StoredObject | null = null
	let image: string | null = null

	/** The checkpoint recorded so far; every step after the first has one. */
	const recorded = (context: DeployRunContext<RecordedCheckpoint>): RecordedCheckpoint => {
		const checkpoint = context.checkpoint
		if (checkpoint === undefined) throw new Error('gcp: a step ran before the run recorded its build token')
		return checkpoint
	}

	const buildRequestOf = (archive: StoredObject) =>
		gcpBuildRequest({ ...input.build, buildToken: token, source: archive, dockerfile: input.image.dockerfile, imageName: resources.image })
	const workloadsOf = (reference: string, environment = input.workload.environment) =>
		gcpWorkloads({ ...input.workload, environment, resources, run, image: reference, rendered: input.image })
	/** The objects with the image the build pushed; every step after the build has one. */
	const workloads = (environment = input.workload.environment) => {
		if (image === null) throw new Error('gcp: a step ran before the run built its image')
		return workloadsOf(image, environment)
	}
	/** The server's variables, with the generation of its jobs' schedule above that of every version `current` keeps. */
	const outranking = async (current: Deployment | null): Promise<Readonly<Record<string, string>>> => {
		const { environment } = input.workload
		const own = environment[JOB_SCHEDULE_GENERATION]
		if (own === undefined || current === null) return environment
		const highest = await repeated(() => highestPlainValue(kubernetes, namespace, current, JOB_SCHEDULE_GENERATION, signal))
		return { ...environment, [JOB_SCHEDULE_GENERATION]: deployGeneration(own, highest) }
	}

	/**
	 * `call`, sent again while a repeat may mend its failure, at most `GCP_CALL_ATTEMPTS` times, within the deadline and a
	 * signal: the run's, or a cleanup's own.
	 */
	const repeated = async <T>(call: () => Promise<T>, within: AbortSignal = signal): Promise<T> => {
		for (let sent = 1;; sent += 1) {
			try {
				return await call()
			} catch (error) {
				if (!(error instanceof KubernetesError) || !error.retryable || sent >= GCP_CALL_ATTEMPTS) throw error
				if (within.aborted || Date.now() > giveUpAtMs) throw error
				const asked = Math.min(error.retryAfterMs ?? 0, MAX_RETRY_WAIT_MS)
				await sleep(Math.max(asked, REPEAT_BACKOFF_MS * 2 ** (sent - 1)), within)
			}
		}
	}

	const apply = (operation: string, address: KubernetesAddress, object: Readonly<Record<string, unknown>>) =>
		repeated(() => applyObject(kubernetes, operation, address, object, signal))

	/**
	 * Creates `object` of this run under `name` and answers its `uid`. One that is there already is this run's when it says
	 * so (an earlier create's answer was lost); two runs' names may be the same by chance, and another run's object is
	 * never taken.
	 */
	const create = async (
		kind: 'Secrets' | 'Jobs',
		address: (namespace: string, name?: string) => KubernetesAddress,
		name: string,
		object: Readonly<Record<string, unknown>>,
	): Promise<string> => {
		await repeated(() => createObject(kubernetes, `${kind}.Create`, address(namespace), object, signal))
		const found = await repeated(() => readIdentity(kubernetes, `${kind}.Get`, address(namespace, name), signal))
		if (found === null) throw new Error(`gcp: ${name} was deleted as soon as it was created; deploy again`)
		if (found.labels[GCP_LABELS.run] !== token) throw new Error(`gcp: ${name} exists already and is another run's; deploy again`)
		return found.uid
	}

	/** A view of the run's candidate for a wait on something else than the build, named in its words, stopping nothing. */
	const waitingOn = (what: string): RunAttempt<RecordedCheckpoint> => ({
		...attempt,
		stop: async () => {},
		words: { ...attempt.words, candidate: () => what },
	})

	/** Polls `observe` to its verdict under the run's deadline, cancel and lease; a read that throws is asked again. */
	const settle = (
		candidate: RunAttempt<RecordedCheckpoint>,
		checkpoint: RecordedCheckpoint,
		observe: (read: AbortSignal) => Promise<RunObservation>,
	): Promise<void> =>
		awaitSettlement({
			attempt: candidate,
			checkpoint,
			events,
			signal,
			giveUpAtMs,
			intervalMs,
			sleep,
			observe: async (read) => {
				try {
					return await observe(read)
				} catch (error) {
					return { state: 'unobservable', cause: error }
				}
			},
		})

	/** Relays up to `pages` pages of the build's log from `cursor`, and answers where the next read starts. */
	const relay = async (id: string, cursor: number, pages: number, ended: boolean, read: AbortSignal): Promise<number> => {
		let next = cursor
		try {
			for (let page = 0; page < pages; page += 1) {
				const part = await builds.readLog(input.build.logsBucket, id, next, ended, read)
				if (part === null) break
				for (const line of part.lines) if (line.trim() !== '') log(`  │ ${line.trimEnd()}`)
				next = part.cursor
				if (part.atEnd) break
			}
		} catch {
			// A failed read decides nothing about the build; the next one starts where this one stopped.
		}
		return next
	}

	/**
	 * Deletes the servers' Secrets of earlier runs that no kept version names. Control runs one deploy of an environment at
	 * a time, so none belongs to a run under way.
	 */
	const prune = async (): Promise<void> => {
		const secrets = await repeated(() => listIdentities(kubernetes, 'Secrets.List', secretAddress(namespace), resources.labels, signal))
		const earlier = secrets.filter(({ name, labels }) => {
			const owner = labels[GCP_LABELS.run]
			// Only a name the run's own token derives is one a deploy wrote; a label of another form is nobody's run.
			return owner !== undefined && isGcpRunToken(owner) && owner !== token && name === gcpRunResources(appId, env, owner).serverSecret
		}).map((secret) => secret.name)
		if (earlier.length === 0) return
		const unneeded = await repeated(() => unmentionedNames(kubernetes, namespace, resources.deployment, earlier, signal))
		for (const name of unneeded) await repeated(() => deleteObject(kubernetes, 'Secrets.Delete', secretAddress(namespace, name), signal))
	}

	/** Writes the private service, closed before its first pod, and waits until it serves: only then the data and the server change. */
	const bringUp = async (wanted: GcpPrivateService, checkpoint: RecordedCheckpoint): Promise<void> => {
		const { privateService } = resources
		await apply('NetworkPolicies.Apply', networkPolicyAddress(namespace, privateService), wanted.policy)
		await apply('Services.Apply', serviceAddress(namespace, privateService), wanted.service)
		await apply('Deployments.Apply', deploymentAddress(namespace, privateService), wanted.deployment)
		await settle(waitingOn(`the private service '${wanted.name}'`), checkpoint, async (read) => {
			const found = await readDeployment(kubernetes, namespace, privateService, read)
			if (found === null) return { state: 'absent' }
			const state = rolloutState(found)
			if (state === 'progressing') return { state: 'pending', status: state }
			if (state === 'complete') return { state: 'active' }
			const reason =
				`gcp: the private service '${wanted.name}' did not come up: its image must be readable by the cluster, run as a user other than root and listen on its port`
			return { state: 'failed', reason }
		})
	}

	/** Deletes the private service of an earlier version, once no pod of this one calls it. Its policy stays: it selects nothing. */
	const retireService = async (): Promise<void> => {
		const { privateService } = resources
		if (await repeated(() => readDeployment(kubernetes, namespace, privateService, signal)) === null) return
		// The Deployment last: while it is there, the next deploy finds what is left.
		await repeated(() => deleteObject(kubernetes, 'Services.Delete', serviceAddress(namespace, privateService), signal))
		await repeated(() => deleteObject(kubernetes, 'Deployments.Delete', deploymentAddress(namespace, privateService), signal))
	}

	const steps: Record<GcpDeployStepId, (context: DeployRunContext<RecordedCheckpoint>) => Promise<void>> = {
		async token(context) {
			// Everything the build or an object would be refused for (a variable `PORT`, an oversized `Dockerfile`, a name's
			// form) is refused here, before anything is built or recorded, with a source and an image that name nothing.
			const planned = buildRequestOf(NO_SOURCE)
			const nothing: CloudBuild = { id: '', state: 'succeeded', failure: null, images: [{ name: planned.image, digest: NO_IMAGE_DIGEST }] }
			workloadsOf(gcpBuiltImage(planned, nothing)).migration?.secret?.('unborn')
			if (!await repeated(() => deniesAllIngress(kubernetes, namespace, input.denyPolicy, signal))) {
				throw new Error(
					`gcp: the namespace ${namespace} has no policy ${input.denyPolicy} that denies all ingress, so a pod no other policy selects admits anyone`,
				)
			}
			await context.record({ buildToken: token })
		},

		async upload() {
			const name = gcpSourceObject(appId, env, token)
			const writer = clients.sourceWriter(name)
			await input.source.upload(writer, signal)
			source = writer.stored()
			log(`  uploaded ${name}`)
		},

		async build(context) {
			if (source === null) throw new Error('gcp: the upload left no source object to build from')
			const request = buildRequestOf(source)
			const started = await startGcpBuild(builds, request, sleep, signal)
			const checkpoint: RecordedCheckpoint = { ...recorded(context), buildId: started.id }
			await context.record(checkpoint)
			log(`  build ${started.id}`)
			// The build as last read: its images are there once it succeeded.
			const last = { build: started }
			let cursor = 0
			try {
				await settle(attempt, checkpoint, async (read) => {
					const current = await builds.getBuild(started.id, read)
					if (current === null) return { state: 'absent' }
					last.build = current
					cursor = await relay(started.id, cursor, LOG_PAGES, false, read)
					return buildObservation(current)
				})
			} finally {
				if (!signal.aborted) {
					const drain = AbortSignal.timeout(DRAIN_TIMEOUT_MS)
					await sleep(DRAIN_WAIT_MS, drain).catch(() => {})
					await relay(started.id, cursor, DRAIN_PAGES, true, drain)
				}
			}
			image = gcpBuiltImage(request, last.build)
			log(`  image ${image.slice(image.indexOf('@') + 1)}`)
		},

		async migrate(context) {
			const { migration } = workloads()
			// An image the nodes cannot read, or one that needs root, fails the run here, with the data untouched.
			if (input.privateService !== undefined) await bringUp(input.privateService, recorded(context))
			// First: the migration is what connects first. Every deploy writes it, so it follows an instance whose address changed.
			if (input.databaseAddress !== undefined) {
				const policy = allowAddressPolicy({
					namespace,
					name: GCP_DATABASE_POLICY,
					address: input.databaseAddress,
					port: 5432,
					exceptPods: EXCEPT_PRIVATE_SERVICES,
				})
				await apply('NetworkPolicies.Apply', networkPolicyAddress(namespace, GCP_DATABASE_POLICY), policy)
			}
			if (migration === null) {
				log('  no init command')
				return
			}
			// The last thing before the migrations: what the old version writes until then is in the restore point.
			if (input.restorePoint !== undefined) await settle(waitingOn("the database's restore point"), recorded(context), input.restorePoint)
			// Before the Job: a run cut off here never creates it again (its Job may have run and gone).
			const checkpoint: RecordedCheckpoint = { ...recorded(context), migrationRequested: true }
			await context.record(checkpoint)
			const uid = await create('Jobs', jobAddress, run.migrationJob, migration.job)
			if (migration.secret !== null) await create('Secrets', secretAddress, run.migrationSecret, migration.secret(uid))
			log(`  migration ${run.migrationJob}`)
			let ended = false
			try {
				await settle(waitingOn(`the migration ${run.migrationJob}`), checkpoint, async (read) => {
					const job = await readJob(kubernetes, namespace, run.migrationJob, read)
					if (job === null) return { state: 'absent' }
					const state = jobState(job)
					if (state === 'running') return { state: 'pending', status: state }
					ended = true
					return state === 'succeeded' ? { state: 'active' } : { state: 'failed', reason: `gcp: the migration ${run.migrationJob} failed` }
				})
			} finally {
				// A Job that still runs may have a pod that has yet to read the Secret; that one goes with its Job.
				// Under a deadline of its own, so a cancel does not leave the credential behind.
				if (ended && migration.secret !== null) {
					const cleanup = AbortSignal.timeout(CLEANUP_TIMEOUT_MS)
					const address = secretAddress(namespace, run.migrationSecret)
					await repeated(() => deleteObject(kubernetes, 'Secrets.Delete', address, cleanup), cleanup).catch(() => {
						log("  [warn] the migration's Secret could not be deleted; the cluster deletes it with the Job, a day from now")
					})
				}
			}
		},

		async update(context) {
			const { account, ingressPolicy, service, serverSecret } = workloads()
			if (account !== null) await apply('ServiceAccounts.Apply', serviceAccountAddress({ namespace, name: resources.account }), account)
			await apply('NetworkPolicies.Apply', networkPolicyAddress(namespace, resources.ingressPolicy), ingressPolicy)
			await apply('Services.Apply', serviceAddress(namespace, resources.service), service)
			if (serverSecret !== null) await create('Secrets', secretAddress, run.serverSecret, serverSecret)
			const current = await repeated(() => readDeployment(kubernetes, namespace, resources.deployment, signal))
			// The version that serves, which is not the Deployment's own when that one's rollout failed or was given up.
			const previousRevision = current === null ? undefined : await repeated(() => servingRevision(kubernetes, namespace, current, signal))
			// Rendered once, before the first write: a repeat of the write below sends the same generation again.
			const { deployment } = workloads(await outranking(current))
			// Recorded before the call: from here the run is settled only by reading its rollout (ADR-0044).
			const submitted: RecordedCheckpoint = {
				...recorded(context),
				rolloutRequested: true,
				...(previousRevision === undefined ? {} : { previousRevision }),
			}
			await context.record(submitted)
			let generation: number | undefined
			// Why an attempt's outcome is unknown; a later attempt's refusal says nothing about that one.
			const unknown = new Set<string>()
			try {
				generation = (await repeated(async () => {
					try {
						return await applyObject(kubernetes, 'Deployments.Apply', deploymentAddress(namespace, resources.deployment), deployment, signal)
					} catch (error) {
						if (mayHaveLanded(error)) unknown.add(error.reason)
						throw error
					}
				})).generation
			} catch (error) {
				// Only a write every attempt of which was refused fails the step. Any other may have landed: the rollout settles it.
				if (unknown.size === 0) throw error
				log(`  [warn] the answer to the Deployment's write is unknown (${[...unknown].join(', ')}); the rollout settles it`)
			}
			if (generation === undefined) return
			await context.record({ ...submitted, generation }).catch(() => {
				log("  [warn] the Deployment's generation could not be recorded; the rollout reads the run's token instead")
			})
		},

		async rollout(context) {
			const checkpoint = recorded(context)
			await settle(attempt, checkpoint, (read) => attempt.observe(checkpoint, read))
			await prune().catch(() => {
				log('  [warn] the Secrets of earlier versions could not all be deleted; the next deploy tries again')
			})
			if (input.privateService !== undefined) return
			await retireService().catch(() => {
				log('  [warn] the private service of an earlier version could not be deleted; the next deploy tries again')
			})
		},
	}

	const result = await runDeploy({
		attempt,
		steps: GCP_DEPLOY_STEPS,
		options: { appId, env, dryRun: input.dryRun, signal, log },
		events,
		runOne: async (step, context) => {
			if (input.dryRun) {
				log(`  dry run: would ${step.description}`)
				return
			}
			await steps[step.id](context)
		},
	})
	return { status: result.status, steps: result.steps, checkpoint: result.checkpoint }
}
