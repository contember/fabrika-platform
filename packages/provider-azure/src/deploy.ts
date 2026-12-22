// The deploy of one application environment (the Azure idea's checklist, step 9): its steps over the shared deploy run
// (`@fabrika/provider-contract`'s `runDeploy` and `awaitSettlement`, ADR-0044), with the Azure candidate
// `azureRunAttempt`. What it is handed is already decided: the rendered image, the workloads' variables and secrets,
// the clients, and Control's source upload. The control step assembles them.
//
// - `token`: the run's build token is recorded first, as the run's external id, before anything exists.
// - `upload`: the registry names an upload location, and Control streams the commit's archive into it in blocks
//   (`blobBlockWriter`). The location's URL is a credential: it stays in this step and is never logged.
// - `build`: the registry run is scheduled (`azureBuildRun`), its id recorded, and the run polled to its end. The
//   image's digest is read from the run's output images by the run's tag, never from its log.
// - `init`: the job is put with the run's image, and each init command runs once as one execution of it, in order,
//   and must succeed. `migrationRequested` is recorded before the first start, the execution's name after each. Before
//   migrations that may change stored data, the database server must be restorable to that moment (`restorePoint`).
// - `update`: `appUpdateRequested` is recorded before the one call that activates anything, the container app's PUT,
//   which creates the app on the environment's first run and makes a new revision on every later one.
// - `rollout`: the run's own revision is polled to its verdict (`azureRunAttempt`'s `observe`).
//
// Neither `scheduleRun` nor a job's `start` takes an idempotency token, so neither is ever repeated blindly. A refusal
// for rate (`isThrottled`) was not processed and is sent again. Any other failure that may hide a scheduled run fails
// the step: a run cannot be told from the registry's others while it builds, and the image it may push runs nowhere.
// A start whose answer named no execution fails the step the same way: an execution names nothing that ties it to
// one start, so it is never guessed from the job's list. A container app's PUT is repeated safely (it names its revision), and one whose answer
// is unknown is left to the rollout, which keeps the run pending until the deadline. A failed run whose app was never
// updated stops its work (`runDeploy` discards it); one whose update was sent is settled by polling, never by a
// rollback. A dry run calls nothing.
//
// The registry run's log is relayed into the run log while the build runs, and its rest once it ended, however it
// ended (`azure/run-log.ts`). A cancelled run keeps what was read until then. A log that cannot be read fails nothing.

import type { ContainerImage } from '@fabrika/app/build'
import {
	awaitSettlement,
	type DeployRunContext,
	type DeployStepResult,
	type ProviderRunEvents,
	type RunAttempt,
	runDeploy,
	type RunObservation,
} from '@fabrika/provider-contract'
import type { AcrClient, AcrRun } from './azure/acr'
import { AzureError, isThrottled } from './azure/arm'
import type { BlobBlockWriter } from './azure/blob-upload'
import { checkWorkloadSpecs, type ContainerAppsClient, type JobExecution, type ProvisioningState } from './azure/container-apps'
import type { RunLogPage, RunLogReader } from './azure/run-log'
import { azureBuildRun, azureImageTag } from './build'
import { type AzureEnvironmentResources, azureImageReference, azureRevisionSuffix } from './resources'
import { AZURE_RUN_DEADLINE_MS, azureRunAttempt, type RecordedCheckpoint } from './run-attempt'
import { type AzureWorkloadInput, azureWorkloads } from './workloads'

/** How often a build, an init execution and the rollout are read while the run waits. */
export const AZURE_POLL_INTERVAL_MS = 10_000
/** How often a call refused for rate is sent in all. */
export const AZURE_CALL_ATTEMPTS = 4
/** The backoff before the first repeat, doubled for each further one. */
const REPEAT_BACKOFF_MS = 1000
/** How many pages of a build's log are read after it ended, and for how long at most. */
const DRAIN_PAGES = 16
const DRAIN_TIMEOUT_MS = 15_000
/** The wait before a page that could not be read is asked for again. */
const DRAIN_REPEAT_MS = 1000

export type AzureDeployStepId = 'token' | 'upload' | 'build' | 'init' | 'update' | 'rollout'

export interface AzureDeployStep {
	readonly id: AzureDeployStepId
	readonly description: string
}

/** The steps of every deploy, in order. */
export const AZURE_DEPLOY_STEPS: readonly AzureDeployStep[] = [
	{ id: 'token', description: "record the run's build token" },
	{ id: 'upload', description: "upload the commit's archive to the registry" },
	{ id: 'build', description: 'build and push the image' },
	{ id: 'init', description: 'run the init commands once (the migrations)' },
	{ id: 'update', description: 'put the container app on the new revision' },
	{ id: 'rollout', description: 'wait for the revision' },
]

/** Control's source upload, as the composition root hands it: the run's commit as one archive, cut into parts. */
export interface AzureSourceUpload {
	upload(parts: BlobBlockWriter, signal: AbortSignal): Promise<void>
}

/** The Azure calls a deploy makes. */
export interface AzureDeployClients {
	readonly acr: Pick<AcrClient, 'sourceUploadUrl' | 'scheduleRun' | 'getRun' | 'cancelRun'>
	readonly apps: Pick<ContainerAppsClient, 'putContainerApp' | 'getRevision' | 'putJob' | 'getJob' | 'startJob' | 'getJobExecution'>
	/** The block writer of one upload location (`blobBlockWriter`). */
	readonly blobWriter: (uploadUrl: string) => BlobBlockWriter
	/** The log of one registry run (`runLogReader`). */
	readonly runLog: (runId: string) => RunLogReader
}

export interface AzureDeployInput {
	readonly appId: string
	readonly env: string
	/** The installation's registry, by name. */
	readonly registry: string
	/** The environment's own names (`azureEnvironmentResources`). */
	readonly resources: AzureEnvironmentResources
	/** What `containerImage` rendered from the contract's recipe. */
	readonly image: Pick<ContainerImage, 'dockerfile' | 'init' | 'start'>
	/** The source-map bearer, when the recipe uploads maps. A credential: it reaches the registry run as a secret value. */
	readonly sourceMapKey: string | null
	/** The workloads' inputs besides the image and the revision. */
	readonly workload: Omit<AzureWorkloadInput, 'resources' | 'registry' | 'image' | 'rendered' | 'revisionSuffix'>
	readonly clients: AzureDeployClients
	readonly source: AzureSourceUpload
	/**
	 * Present when the migrations may change stored data: polled right before the first init command, which starts once it
	 * is `active` (`azureRestorePoint`). Anything else fails the run with no migration run and the app untouched.
	 */
	readonly restorePoint?: (signal: AbortSignal) => Promise<RunObservation>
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
	/** The run's build token: a lowercase UUID. */
	readonly newToken?: () => string
}

export interface AzureDeployResult {
	readonly status: 'succeeded' | 'failed'
	readonly steps: readonly DeployStepResult[]
	readonly checkpoint: RecordedCheckpoint | undefined
}

/** A digest of the right form that names no image: what the specs are checked with before an image exists. */
const NO_IMAGE_DIGEST = `sha256:${'0'.repeat(64)}`

/** Waits `ms`, or rejects once `signal` aborts. */
export function pause(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(signal.reason)
			return
		}
		const timer = setTimeout(() => {
			signal.removeEventListener('abort', stop)
			resolve()
		}, ms)
		const stop = (): void => {
			clearTimeout(timer)
			reject(signal.reason)
		}
		signal.addEventListener('abort', stop, { once: true })
	})
}

/**
 * Whether a failed PUT certainly changed nothing: Resource Manager refused it (not for rate or time), or the client
 * refused before anything was sent. An answer the client could not read, one too large to read, and a call aborted
 * on the way may each follow a PUT that landed.
 */
function refusedUpdate(error: AzureError): boolean {
	return !error.retryable && !UNCERTAIN_UPDATE.has(error.code)
}

const UNCERTAIN_UPDATE: ReadonlySet<string> = new Set(['invalid_answer', 'answer_too_large', 'aborted'])

/** A registry run's state as the wait reads it. */
function runObservation(run: AcrRun): RunObservation {
	if (run.state === 'succeeded') return { state: 'active' }
	if (run.state === 'queued' || run.state === 'running') return { state: 'pending', status: run.state }
	return { state: 'failed', reason: `azure: registry run ${run.runId} is ${run.state}` }
}

/** A job's provisioning as the wait reads it. */
function jobObservation(state: ProvisioningState): RunObservation {
	if (state === 'succeeded') return { state: 'active' }
	if (state === 'inProgress') return { state: 'pending', status: state }
	return { state: 'failed', reason: `azure: the job's provisioning is ${state}` }
}

/** An init execution's state as the wait reads it. */
function executionObservation(index: number, execution: JobExecution): RunObservation {
	if (execution.state === 'succeeded') return { state: 'active' }
	if (execution.state === 'running' || execution.state === 'unknown') return { state: 'pending', status: execution.state }
	return { state: 'failed', reason: `azure: init command ${index + 1} ended ${execution.state} (execution ${execution.name})` }
}

/** Runs the deploy of one application environment. */
export async function azureDeploy(input: AzureDeployInput): Promise<AzureDeployResult> {
	const { clients, events, signal, resources } = input
	const sleep = input.sleep ?? pause
	const intervalMs = input.pollIntervalMs ?? AZURE_POLL_INTERVAL_MS
	const log = (line: string): void => events.log(line)
	const token = (input.newToken ?? (() => crypto.randomUUID()))()
	const giveUpAtMs = input.startedAtMs + AZURE_RUN_DEADLINE_MS
	const attempt = azureRunAttempt({ acr: clients.acr, apps: clients.apps, resources })
	// What a step hands the next one, beside the checkpoint.
	let sourcePath: string | null = null
	let image: string | null = null

	/** The checkpoint recorded so far; every step after the first has one. */
	const recorded = (context: DeployRunContext<RecordedCheckpoint>): RecordedCheckpoint => {
		const checkpoint = context.checkpoint
		if (checkpoint === undefined) throw new Error('azure: a step ran before the run recorded its build token')
		return checkpoint
	}

	/** The image the build pushed, by digest; every step after the build has one. */
	const built = (): string => {
		if (image === null) throw new Error('azure: a step ran before the run built its image')
		return image
	}

	/** `call`, sent again while Azure refuses it for rate, at most `AZURE_CALL_ATTEMPTS` times, within the signal and the deadline. */
	const repeated = async <T>(call: () => Promise<T>): Promise<T> => {
		for (let sent = 1;; sent += 1) {
			try {
				return await call()
			} catch (error) {
				if (!isThrottled(error) || sent >= AZURE_CALL_ATTEMPTS || signal.aborted || Date.now() > giveUpAtMs) throw error
				await sleep(REPEAT_BACKOFF_MS * 2 ** (sent - 1), signal)
			}
		}
	}

	/**
	 * A view of the run's candidate for a wait on something else than the build, named in its words, stopping nothing:
	 * a cancelled or abandoned run does not stop an init execution that is running.
	 */
	const waitingOn = (what: string): RunAttempt<RecordedCheckpoint> => ({
		...attempt,
		stop: async () => {},
		words: { ...attempt.words, candidate: () => what },
	})

	/** Polls `observe` to its verdict under the run's deadline, cancel and lease. */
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

	const workloadsOf = (reference: string) =>
		azureWorkloads({
			...input.workload,
			resources,
			registry: input.registry,
			image: reference,
			rendered: input.image,
			revisionSuffix: azureRevisionSuffix(token),
		})
	const workloads = () => workloadsOf(built())

	const steps: Record<AzureDeployStepId, (context: DeployRunContext<RecordedCheckpoint>) => Promise<void>> = {
		async token(context) {
			// Everything the app's and the job's requests would be refused for (a variable `PORT`, a name's form, an empty
			// or oversized value, too many secrets) is refused here, before anything is built or recorded: the specs are
			// rendered as the later steps render them, with a digest that names no image in the image's place.
			const planned = workloadsOf(azureImageReference(input.registry, resources.repository, NO_IMAGE_DIGEST))
			checkWorkloadSpecs(planned.app, planned.init?.job ?? null)
			await context.record({ buildToken: token })
		},

		async upload() {
			const location = await repeated(() => clients.acr.sourceUploadUrl(signal))
			await input.source.upload(clients.blobWriter(location.uploadUrl), signal)
			sourcePath = location.relativePath
			log(`  uploaded ${location.relativePath}`)
		},

		async build(context) {
			if (sourcePath === null) throw new Error('azure: the build ran before the source was uploaded')
			const request = azureBuildRun({
				buildToken: token,
				sourcePath,
				dockerfile: input.image.dockerfile,
				repository: resources.repository,
				sourceMapKey: input.sourceMapKey,
			})
			// A throttled schedule was not processed and is sent again. Any other failure may hide a run, which nothing
			// can find while it builds: the step fails, and that run's image runs nowhere.
			const scheduled = await repeated(() => clients.acr.scheduleRun(request, signal))
			if (scheduled === null) {
				throw new Error("azure: the registry accepted the build without naming its run; deploy again (that run's image is never used)")
			}
			const checkpoint: RecordedCheckpoint = { ...recorded(context), runId: scheduled.runId }
			await context.record(checkpoint)
			log(`  registry run ${scheduled.runId}`)
			// The run as last read: its output images are there once it succeeded.
			const last = { run: scheduled }
			const runLog = clients.runLog(scheduled.runId)
			const relay = async (ended: boolean, read: AbortSignal): Promise<RunLogPage['state']> => {
				const page = await runLog.next(ended, read)
				for (const line of page.lines) log(`  │ ${line}`)
				return page.state
			}
			try {
				await settle(attempt, checkpoint, async (read) => {
					const current = await clients.acr.getRun(scheduled.runId, read)
					if (current === null) return { state: 'absent' }
					last.run = current
					if (current.state === 'running') await relay(false, read)
					return runObservation(current)
				})
			} finally {
				// A cancelled run is over at once (`runSteps` waits for no step): it keeps the lines read until then.
				const drain = AbortSignal.any([signal, AbortSignal.timeout(DRAIN_TIMEOUT_MS)])
				let state: RunLogPage['state'] = 'more'
				for (let page = 0; page < DRAIN_PAGES && state !== 'end' && !drain.aborted; page += 1) {
					// A page that could not be read is asked for again: the last lines say why a build failed.
					if (state === 'unread') await sleep(DRAIN_REPEAT_MS, drain).catch(() => {})
					state = await relay(true, drain)
				}
				if (state !== 'end' && !signal.aborted) {
					const why = state === 'more' ? 'goes on' : 'could not be read to its end'
					log(`  [warn] the build's log ${why}; registry run ${scheduled.runId} has all of it`)
				}
			}
			const tag = azureImageTag(token)
			const pushed = last.run.images.find((candidate) => candidate.repository === resources.repository && candidate.tag === tag)
			if (pushed === undefined) throw new Error(`azure: registry run ${scheduled.runId} pushed no image tagged ${tag}`)
			image = azureImageReference(input.registry, resources.repository, pushed.digest)
			log(`  image ${pushed.digest}`)
		},

		async init(context) {
			const { init } = workloads()
			if (init === null) {
				log('  no init command')
				return
			}
			const provisioning = await repeated(() => clients.apps.putJob(resources.job, init.job, signal))
			if (provisioning.provisioningState !== 'succeeded') {
				await settle(waitingOn(`the job ${resources.job}`), recorded(context), async (read) => {
					const job = await clients.apps.getJob(resources.job, read)
					return job === null ? { state: 'pending', status: 'unconfirmed' } : jobObservation(job.provisioningState)
				})
			}
			// The last thing before the first start: what the old version writes until then is in the restore point.
			if (input.restorePoint !== undefined) {
				await settle(waitingOn("the database server's restore point"), recorded(context), input.restorePoint)
			}
			for (const [index, execution] of init.executions.entries()) {
				// The marker before the start, without the previous command's execution: that one has ended.
				const { buildToken, runId } = recorded(context)
				const requested: RecordedCheckpoint = { buildToken, ...(runId === undefined ? {} : { runId }), migrationRequested: true }
				await context.record(requested)
				const execute = await repeated(() => clients.apps.startJob(resources.job, execution, signal))
				// An execution names nothing that ties it to this start (a deploy's commands share their image, and so does a
				// repeat deploy of the same digest), so one whose name was lost is never guessed from the job's list.
				if (execute === null) {
					throw new Error(`azure: the start of init command ${index + 1} named no execution; deploy again`)
				}
				const checkpoint: RecordedCheckpoint = { ...requested, jobExecution: execute }
				await context.record(checkpoint)
				log(`  init ${index + 1}/${init.executions.length}: execution ${execute}`)
				await settle(waitingOn(`init execution ${execute}`), checkpoint, async (read) => {
					const ran = await clients.apps.getJobExecution(resources.job, execute, read)
					return ran === null ? { state: 'absent' } : executionObservation(index, ran)
				})
			}
		},

		async update(context) {
			const { app } = workloads()
			// Recorded before the call: from here the run is settled only by polling (ADR-0044).
			await context.record({ ...recorded(context), appUpdateRequested: true })
			try {
				// The PUT names its revision, so the same PUT sent again makes no second one.
				await repeated(() => clients.apps.putContainerApp(resources.containerApp, app, signal))
			} catch (error) {
				// Only a definite refusal fails the step. Anything else (a timeout, a 5xx, an answer the client could not
				// read) may hide a PUT that landed: the rollout settles it, pending until the deadline.
				if (!(error instanceof AzureError) || refusedUpdate(error)) throw error
				log(`  [warn] the update's answer is unknown (${error.code}); the rollout settles it`)
			}
		},

		async rollout(context) {
			const checkpoint = recorded(context)
			await awaitSettlement({
				attempt,
				checkpoint,
				events,
				signal,
				giveUpAtMs,
				intervalMs,
				sleep,
				observe: (read) => attempt.observe(checkpoint, read),
			})
		},
	}

	const result = await runDeploy({
		attempt,
		steps: AZURE_DEPLOY_STEPS,
		options: { appId: input.appId, env: input.env, dryRun: input.dryRun, signal, log },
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
