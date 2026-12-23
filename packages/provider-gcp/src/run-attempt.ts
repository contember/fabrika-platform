// The Google Cloud candidate of a deploy run (ADR-0044, `@fabrika/provider-contract`'s `RunAttempt`): the checkpoint
// `gcpRunCheckpointCodec` stores, the build to stop when an unsubmitted run is given up, and the read that settles a
// submitted one. The shared deploy run owns the rule (`runDeploy`, `awaitSettlement`, `cancelRun`, `reconcileRun`); this
// module supplies the calls.
//
// - The external id is `buildToken`, recorded before the upload, so it exists before anything does.
// - The run is submitted once `rolloutRequested` is recorded, before the Deployment's apply: only that call activates
//   anything. (A migration does change the database before it, as on every provider: migrations are forward-only and run
//   before the new version serves.)
// - A run given up looks its build up by its tag when no id was recorded, and cancels it.
// - A migration is never stopped, by a cancel or by a run given up: it runs to its end under the application's migration
//   lock, which a later deploy's migration waits for (as on AWS and Azure).
// - The verdict of a submitted run is its own rollout's: the Deployment's, while its pod template carries the run's
//   token. A Deployment that carries another token is no verdict before the run's write is known to have landed (its
//   `generation` was recorded, or a kept ReplicaSet carries the token), and means the run's version was replaced after it.
// - Kubernetes never rolls back by itself, so whoever reads the run's rollout as failed writes the previous revision back
//   (`previousRevision`), the live run or a recovery alike, and then answers that the run failed. The Deployment is the
//   record of it: once reverted it no longer carries the run's token, so nobody reverts twice, and one that carries
//   another run's token is never taken back. A revert that fails keeps the run unsettled, and the next read tries again.
// - A rollout still moving at the run's deadline is given up and stays as it is: the run fails, nothing is put back, and
//   nobody reads it again. The earlier version keeps its pods while the new one is not ready, and the next deploy records
//   that one as the revision to go back to (`servingRevision`), never the version given up.
// - Cancellation never implies a rollback: a cancel during a rollout waits for the rollout's own verdict.
//
// UNVERIFIED: as `@fabrika/kubernetes`' `workloads.ts` says of the rollout's status and the revert; no cluster was used.

import { hasKeptVersion, type KubernetesClient, readDeployment, revertDeployment, rolloutState, templateAnnotation } from '@fabrika/kubernetes'
import type { JsonValue, RunAttempt, RunObservation } from '@fabrika/provider-contract'
import { GCP_BUILD_QUEUE_SECONDS, GCP_BUILD_TIMEOUT_SECONDS, gcpBuildTag } from './build'
import { type GcpRunCheckpoint, gcpRunCheckpointCodec } from './codecs'
import type { CloudBuildClient } from './google/cloud-build'
import { JOB_SCHEDULE_GENERATION, nextJobGeneration } from './job-schedule'
import { GCP_LABELS, type GcpEnvironmentResources } from './resources'
import { GCP_MIGRATION_TIMEOUT_SECONDS } from './workloads'

/** The time the rollout has after the migration: the apply, a node, the image pull, the probes, and a revert. */
export const GCP_ROLLOUT_MARGIN_SECONDS = 30 * 60
/** How long a deploy waits until its restore point is stored: the first backup of a new instance, or the log's last minutes. */
export const GCP_RESTORE_POINT_WAIT_SECONDS = 15 * 60
/** The time a private service has to come up before the migration: its progress deadline, and the last pods after it. */
export const GCP_PRIVATE_SERVICE_SECONDS = 15 * 60
/**
 * A run stops waiting for its candidate this long after it started: the queue, the build, the private service, the
 * restore point, the migration, the rollout.
 */
export const GCP_RUN_DEADLINE_MS = 1000 * (
	GCP_BUILD_QUEUE_SECONDS + GCP_BUILD_TIMEOUT_SECONDS + GCP_PRIVATE_SERVICE_SECONDS + GCP_RESTORE_POINT_WAIT_SECONDS
	+ GCP_MIGRATION_TIMEOUT_SECONDS + GCP_ROLLOUT_MARGIN_SECONDS
)
/** The run log's word for a submitted run whose write the Deployment does not show. */
const UNCONFIRMED = 'rollout_unconfirmed'

/** What the run attempt reads and stops: the installation's builds and the environment's Deployment. */
export interface GcpRunAttemptInput {
	readonly builds: Pick<CloudBuildClient, 'findBuilds' | 'cancelBuild'>
	readonly kubernetes: KubernetesClient
	/** The Kubernetes namespace of the environment's Fabrika namespace. */
	readonly namespace: string
	readonly resources: Pick<GcpEnvironmentResources, 'deployment'>
}

/** A checkpoint a run recorded: its token first, and each later field only behind the one it needs (the codec's rule). */
export type RecordedCheckpoint = GcpRunCheckpoint & { readonly buildToken: string }

/** The run checkpoint, or null for any other shape. */
export function parseGcpCheckpoint(state: JsonValue | undefined): RecordedCheckpoint | null {
	if (state === undefined) return null
	let checkpoint: GcpRunCheckpoint
	try {
		checkpoint = gcpRunCheckpointCodec.decode(state)
	} catch {
		return null
	}
	const { buildToken } = checkpoint
	return buildToken === undefined ? null : { ...checkpoint, buildToken }
}

/** The Google Cloud candidate of a deploy run over the installation's builds and the environment's Deployment. */
export function gcpRunAttempt(input: GcpRunAttemptInput): RunAttempt<RecordedCheckpoint> {
	const { builds, kubernetes, namespace, resources } = input
	const name = resources.deployment

	/** Cancels the run's build; one that ended, or was never made, needs nothing. */
	const stopBuild = async (checkpoint: RecordedCheckpoint, signal: AbortSignal): Promise<void> => {
		const ids = checkpoint.buildId === undefined
			? (await builds.findBuilds(gcpBuildTag(checkpoint.buildToken), signal)).map((build) => build.id)
			: [checkpoint.buildId]
		for (const id of ids) await builds.cancelBuild(id, signal)
	}

	/** Puts the previous revision back after the run's rollout failed, and answers why the run failed. */
	const revert = async (checkpoint: RecordedCheckpoint, signal: AbortSignal): Promise<string> => {
		const failed = `gcp: the rollout of ${name} made no progress within its deadline`
		const { previousRevision } = checkpoint
		if (previousRevision === undefined) return `${failed}; there is no earlier version to put back`
		const own = { annotation: GCP_LABELS.run, value: checkpoint.buildToken }
		// The version put back keeps the schedule of its jobs again (`job-schedule.ts`).
		const raised = { variable: JOB_SCHEDULE_GENERATION, next: nextJobGeneration }
		switch (await revertDeployment(kubernetes, namespace, name, previousRevision, signal, own, raised)) {
			case 'reverted':
				return `${failed}; revision ${previousRevision} is put back`
			case 'revision_gone':
				return `${failed}; revision ${previousRevision} is no longer kept, so nothing was put back`
			case 'superseded':
				return `${failed}; another version replaced it meanwhile`
			case 'absent':
				return `${failed}; the Deployment was deleted meanwhile`
		}
	}

	const observed = async (checkpoint: RecordedCheckpoint, signal: AbortSignal): Promise<RunObservation> => {
		const deployment = await readDeployment(kubernetes, namespace, name, signal)
		const landed = checkpoint.generation !== undefined
		// A write whose answer was lost may still land, so only a landed one is ever missed.
		if (deployment === null) return landed ? { state: 'absent' } : { state: 'pending', status: UNCONFIRMED }
		if (templateAnnotation(deployment, GCP_LABELS.run) !== checkpoint.buildToken) {
			// A kept version with the run's token shows a write that landed and was put back, though its answer was lost.
			const written = landed || await hasKeptVersion(kubernetes, namespace, deployment, GCP_LABELS.run, checkpoint.buildToken, signal)
			if (!written) return { state: 'pending', status: UNCONFIRMED }
			return { state: 'failed', reason: `gcp: the Deployment ${name} no longer runs this version: it was put back or replaced` }
		}
		switch (rolloutState(deployment)) {
			case 'complete':
				return { state: 'active' }
			case 'progressing':
				return { state: 'pending', status: 'progressing' }
			case 'failed':
				return { state: 'failed', reason: await revert(checkpoint, signal) }
		}
	}

	return {
		parse: parseGcpCheckpoint,
		encode: (checkpoint) => gcpRunCheckpointCodec.encode(checkpoint),
		externalId: (checkpoint) => checkpoint.buildToken,
		submitted: (checkpoint) => checkpoint.rolloutRequested === true,
		// Before the Deployment's apply nothing of the run can serve; cancelling its build ends the work that can be ended.
		discard: stopBuild,
		observe: async (checkpoint, signal) => {
			try {
				signal.throwIfAborted()
				return await observed(checkpoint, signal)
			} catch (error) {
				return { state: 'unobservable', cause: signal.aborted ? signal.reason : error }
			}
		},
		// A submitted run's build and migration have ended; its rollout is never stopped.
		stop: async (checkpoint, signal) => {
			if (checkpoint.rolloutRequested !== true) await stopBuild(checkpoint, signal)
		},
		deadlineMs: GCP_RUN_DEADLINE_MS,
		words: {
			provider: 'gcp',
			candidate: (checkpoint) =>
				checkpoint.rolloutRequested === true
					? `the rollout of ${name}`
					: checkpoint.buildId !== undefined
					? `build ${checkpoint.buildId}`
					: `the build of token ${checkpoint.buildToken}`,
			discarded: 'stopped the work of',
			notDiscarded: 'could not be stopped; nothing of it serves before the Deployment is written',
			submission: 'wrote the Deployment',
		},
	}
}
