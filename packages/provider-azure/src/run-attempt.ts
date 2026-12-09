// The Azure candidate of a deploy run (ADR-0044, `@fabrika/provider-contract`'s `RunAttempt`): the checkpoint
// `azureRunCheckpointCodec` stores, the work to stop when an unsubmitted run is given up, and the read that settles a
// submitted one. The shared deploy run owns the rule (`runDeploy`, `awaitSettlement`, `cancelRun`, `reconcileRun`);
// this module supplies the Azure calls.
//
// - The external id is `buildToken`, recorded before `scheduleRun`, so it exists before anything does.
// - The run is submitted once `appUpdateRequested` is recorded, before the container app's PUT: only that call
//   activates anything. A build's image runs nowhere until then. (An init command's execution does change the
//   database before it, as on every provider: migrations are forward-only and run before the new version serves.)
// - The verdict of a submitted run is its own revision's, `<app>--<suffix>` with the suffix derived from `buildToken`,
//   read by name, never the app's newest revision by position. A revision Azure does not show (yet) is waited for
//   until the run's deadline: the PUT's answer may have been lost, and a read may lag the PUT (ADR-0096).
// - Cancellation never implies rollback: `stop` cancels a registry run, never a revision. In single revision mode the
//   old revision serves until the new one is ready, so a revision that never becomes ready takes no traffic. It is not without
//   effect: the app's secrets were replaced by its PUT, and the old revision reads them at its next restart.
// - An init execution is never stopped, by a cancel or by a run given up: a migration runs to its end under the
//   application's migration lock, which a later deploy's migration waits for (as on AWS).
//
// UNVERIFIED: a revision's states and which of them mean "serving", and that a failed revision in single revision mode
// leaves the previous one serving, follow Microsoft's documentation of Container Apps; none was checked against a
// subscription.

import type { JsonValue, RunAttempt, RunObservation } from '@fabrika/provider-contract'
import type { AcrClient } from './azure/acr'
import type { ContainerAppsClient, Revision } from './azure/container-apps'
import { type AzureRunCheckpoint, azureRunCheckpointCodec } from './codecs'
import { type AzureEnvironmentResources, azureRevisionSuffix } from './resources'

/** How long a build may wait for an agent and run (`AZURE_BUILD_TIMEOUT_SECONDS` is the registry's own bound on it). */
export const AZURE_BUILD_MARGIN_MINUTES = 75
/** The time the init commands have together. */
export const AZURE_INIT_MARGIN_MINUTES = 60
/** The time the rollout has after them: the PUT, the image pull and the startup probe. */
export const AZURE_ROLLOUT_MARGIN_MINUTES = 30
/** A run stops waiting for its candidate this long after it started. */
export const AZURE_RUN_DEADLINE_MS = (AZURE_BUILD_MARGIN_MINUTES + AZURE_INIT_MARGIN_MINUTES + AZURE_ROLLOUT_MARGIN_MINUTES) * 60 * 1000
/** The run log's word for a submitted run whose revision Azure does not show yet. */
const UNCONFIRMED = 'update_unconfirmed'

/** What the run attempt reads and stops: the registry's runs and the environment's app. */
export interface AzureRunAttemptInput {
	readonly acr: Pick<AcrClient, 'cancelRun'>
	readonly apps: Pick<ContainerAppsClient, 'getRevision'>
	readonly resources: Pick<AzureEnvironmentResources, 'containerApp'>
}

/** A checkpoint the run has as it does: a token first, and each later field only behind the one it needs. */
export type RecordedCheckpoint = AzureRunCheckpoint & { readonly buildToken: string }

/** The run checkpoint, or null for any other shape (an older one, or one whose fields could not have been recorded so). */
export function parseAzureCheckpoint(state: JsonValue | undefined): RecordedCheckpoint | null {
	if (state === undefined) return null
	let checkpoint: AzureRunCheckpoint
	try {
		checkpoint = azureRunCheckpointCodec.decode(state)
	} catch {
		return null
	}
	const { buildToken } = checkpoint
	if (buildToken === undefined) return null
	// An init command runs only an image a run built, and the app is updated only to one.
	if (checkpoint.migrationRequested === true && checkpoint.runId === undefined) return null
	if (checkpoint.appUpdateRequested === true && checkpoint.runId === undefined) return null
	return { ...checkpoint, buildToken }
}

/** The run log's words for a revision's state, and whether it settled the run. */
export function revisionObservation(name: string, revision: Revision): RunObservation {
	const failed = (what: string): RunObservation => ({ state: 'failed', reason: `azure: revision ${name} ${what}` })
	if (revision.provisioningState === 'failed') return failed('failed to provision')
	if (revision.provisioningState === 'deprovisioning' || revision.provisioningState === 'deprovisioned') return failed('was deactivated')
	if (revision.provisioningState === 'provisioning') return { state: 'pending', status: 'provisioning' }
	if (revision.runningState.endsWith('failed')) return failed(`failed to start (${revision.runningState})`)
	// Provisioned and no longer active: something else replaced or deactivated it.
	if (!revision.active || revision.runningState === 'stopped') return failed('is not active')
	// The running state is Azure's own word and not a closed set: the words known to mean "not up yet" keep the run
	// waiting, and any other one (a scale state, a word no reference lists) leaves the verdict to what a serving
	// revision always has: provisioned, active, all the traffic and no failing health probe.
	const serving = !NOT_UP_YET.has(revision.runningState) && revision.healthState !== 'unhealthy' && revision.trafficWeight === 100
	// Degraded, still processing, unhealthy or without traffic yet: Azure may still bring it up; the deadline settles it.
	return serving ? { state: 'active' } : { state: 'pending', status: revision.runningState }
}

const NOT_UP_YET: ReadonlySet<string> = new Set(['processing', 'activating', 'degraded', 'unknown'])

/** The Azure candidate of a deploy run over the registry and the environment's app and job. */
export function azureRunAttempt(input: AzureRunAttemptInput): RunAttempt<RecordedCheckpoint> {
	const { acr, apps, resources } = input
	const revisionName = (checkpoint: RecordedCheckpoint): string => `${resources.containerApp}--${azureRevisionSuffix(checkpoint.buildToken)}`

	/**
	 * Cancels the run's registry run, once the registry named it; one that ended needs nothing. A run whose schedule's
	 * answer was lost cannot be told from the registry's other runs while it builds (only its pushed image carries the
	 * token), so it is left to finish: its image runs nowhere.
	 */
	const stopWork = async (checkpoint: RecordedCheckpoint, signal: AbortSignal): Promise<void> => {
		if (checkpoint.runId !== undefined) await acr.cancelRun(checkpoint.runId, signal)
	}

	return {
		parse: parseAzureCheckpoint,
		encode: (checkpoint) => azureRunCheckpointCodec.encode(checkpoint),
		externalId: (checkpoint) => checkpoint.buildToken,
		submitted: (checkpoint) => checkpoint.appUpdateRequested === true,
		// Before the app's PUT nothing of the run can serve; cancelling its build ends the work that can be ended.
		discard: stopWork,
		observe: async (checkpoint, signal) => {
			let revision: Revision | null
			try {
				signal.throwIfAborted()
				revision = await apps.getRevision(resources.containerApp, azureRevisionSuffix(checkpoint.buildToken), signal)
			} catch (error) {
				return { state: 'unobservable', cause: signal.aborted ? signal.reason : error }
			}
			// Never `absent`: a PUT whose answer was lost can still land, and a read may lag it. The deadline settles it.
			if (revision === null) return { state: 'pending', status: UNCONFIRMED }
			return revisionObservation(revisionName(checkpoint), revision)
		},
		// A submitted run's build and init commands have finished; its revision is never stopped (no rollback on cancel).
		stop: async (checkpoint, signal) => {
			if (checkpoint.appUpdateRequested !== true) await stopWork(checkpoint, signal)
		},
		deadlineMs: AZURE_RUN_DEADLINE_MS,
		words: {
			provider: 'azure',
			candidate: (checkpoint) =>
				checkpoint.appUpdateRequested === true
					? `revision ${revisionName(checkpoint)}`
					: checkpoint.runId !== undefined
					? `registry run ${checkpoint.runId}`
					: `the build of token ${checkpoint.buildToken}`,
			discarded: 'stopped the work of',
			notDiscarded: 'could not be stopped; nothing of it serves before the container app is updated',
			submission: 'updated the container app',
		},
	}
}
