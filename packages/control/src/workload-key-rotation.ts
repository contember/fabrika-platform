// The maintenance pass that keeps an environment's workload keys valid without a deploy. A key with no more than
// `WORKLOAD_KEY_ROTATE_BELOW_SECONDS` left is re-issued and recorded as pending, IAM keeping the replaced one valid until
// its own expiry; the provider then writes every pending key to the version the environment runs. Only a write that
// landed, or a run that handed the key and whose provider deploy succeeded, clears the pending mark, so a failed write is retried by the next pass
// while the replaced key still works. Logs coordinates and counts only, never a key.

import type { DeployLocks } from '@fabrika/platform'
import type { ControlProvider, ProviderManagedCredentials } from '@fabrika/provider-contract'
import { readableSnapshot } from './approval/publish'
import { approvedProviderAccess } from './approval/snapshot'
import { recordedMaintenance } from './data-operations'
import { type AppEnvRow, type ControlRepositories, type HandedWorkloadSlot, parseHandedWorkloadVariables, type RunRow } from './db'
import { acquireLease, type Lease, runLeaseKey } from './lease'
import { providerEnvironment } from './run-lifecycle'
import { handedWorkloadSlots, type PendingWorkloadKey, WORKLOAD_KEY_ROTATE_BELOW_SECONDS, type WorkloadCredentialsPort } from './workload-credentials'

/** What one pass did, by environment and key counts. */
export interface WorkloadKeyRotationSummary {
	/** Keys written to the running version. */
	written: number
	/** Pending keys a succeeded run had handed already. */
	confirmed: number
	/** Environments left to the next pass: a run or another holder had the environment. */
	busy: number
	/** Environments whose renewal or write failed; their keys stay pending and the next pass tries again. */
	failed: number
}

export interface WorkloadKeyRotationDeps {
	readonly repositories: Pick<ControlRepositories, 'registry' | 'runs' | 'workloadCredentials' | 'dataOperations'>
	readonly credentials: WorkloadCredentialsPort
	readonly provider: ControlProvider & { readonly managedCredentials: ProviderManagedCredentials }
	readonly locks: DeployLocks
	/** Unix seconds. */
	readonly now: () => number
}

export const NO_WORKLOAD_KEY_ROTATION: WorkloadKeyRotationSummary = { written: 0, confirmed: 0, busy: 0, failed: 0 }

/** The provider, when it writes managed credentials without a deploy. */
export function rotatingProvider(provider: ControlProvider | undefined): WorkloadKeyRotationDeps['provider'] | null {
	const managedCredentials = provider?.managedCredentials
	return provider === undefined || managedCredentials === undefined ? null : { ...provider, managedCredentials }
}

/**
 * Renew and hand the workload keys of every environment that has one near expiry or one its running version may not
 * hold. Each environment is worked under its `<app>:<env>` deploy lease, so no deploy reconciles its keys meanwhile.
 */
export async function rotateWorkloadKeys(deps: WorkloadKeyRotationDeps): Promise<WorkloadKeyRotationSummary> {
	const summary = { ...NO_WORKLOAD_KEY_ROTATION }
	const due = await deps.repositories.workloadCredentials.listDue(deps.now() + WORKLOAD_KEY_ROTATE_BELOW_SECONDS)
	for (const { app_id: appId, env } of due) {
		const lease = await acquireLease(deps.locks, runLeaseKey(appId, env))
		if (lease === null) {
			summary.busy++
			continue
		}
		try {
			const outcome = await rotateEnvironment(deps, appId, env, lease)
			if (outcome === 'busy') summary.busy++
			else {
				summary.written += outcome.written
				summary.confirmed += outcome.confirmed
			}
		} catch (error) {
			summary.failed++
			// The message only: an error object may carry a request, and so a key.
			console.error(
				`workload keys: ${appId}/${env} could not be renewed or handed to the running version, retried next pass: `
					+ (error instanceof Error ? error.message : 'unknown error'),
			)
		} finally {
			await lease.release()
		}
	}
	return summary
}

async function rotateEnvironment(
	deps: WorkloadKeyRotationDeps,
	appId: string,
	env: string,
	lease: Lease,
): Promise<'busy' | { readonly written: number; readonly confirmed: number }> {
	const assertHeld = () => lease.assertHeld()
	const row = await deps.repositories.registry.getAppEnv(appId, env)
	if (row === null || row.kind === 'dev' || row.provider !== deps.provider.id) return { written: 0, confirmed: 0 }
	// A run still running after its holder's lease went (a Control restart) may be writing the Worker itself.
	if ((await deps.repositories.runs.listRuns({ appId, env, statuses: ['running'], limit: 1 })).length > 0) return 'busy'
	// A write is a new version of the application, which a deploy may not make either while a data operation keeps the
	// environment from `open` (ADR-0069 "Leases"): a backup leaves the lease free between passes.
	if ((await recordedMaintenance(deps, { appId, env })) !== 'open') return 'busy'
	const slots = unionOfSlots(appId, env, await runningSlots(deps, row, lease))
	const pending = await deps.credentials.renew(appId, env, slots, () => lease.fence(), lease.signal)
	const handed: PendingWorkloadKey[] = []
	const unhanded: PendingWorkloadKey[] = []
	for (const key of pending) {
		const run = key.handedBy === null ? null : await deps.repositories.runs.getRun(key.handedBy)
		if (run !== null && run.deployed_at !== null) handed.push(key)
		else if (run === null || run.status !== 'pending' && run.status !== 'running') unhanded.push(key)
		// Otherwise the run that handed it has not settled: its outcome decides, at a later pass.
	}
	await deps.credentials.confirm(appId, env, handed)
	if (unhanded.length === 0) return { written: 0, confirmed: handed.length }
	const values: Record<string, string> = {}
	for (const key of unhanded) {
		for (const variable of key.variables) values[variable] = key.key
	}
	assertHeld()
	await deps.provider.managedCredentials.write({ environment: await providerEnvironment(deps.repositories, row), values, signal: lease.signal })
	assertHeld()
	await deps.credentials.confirm(appId, env, unhanded)
	console.info(`workload keys: wrote ${unhanded.length} key(s) to the running version of ${appId}/${env}`)
	return { written: unhanded.length, confirmed: handed.length }
}

/**
 * The slots each version the environment may run reads its keys from: the recorded running run's and each candidate's
 * (a failed run that reached its provider). The record is rebuilt from the runs when there is none (an installation
 * upgraded to it), when a run it names recorded no slots, or when a run an older Control instance started or settled
 * finished since it was written. A rebuild that had to guess a run's slots (its snapshot unreadable) is used for this
 * pass only and not stored, so the next pass reads the runs again.
 */
async function runningSlots(
	deps: WorkloadKeyRotationDeps,
	row: AppEnvRow,
	lease: Lease,
): Promise<readonly (readonly HandedWorkloadSlot[])[]> {
	const runs = deps.repositories.runs
	const recorded = await runs.getRunningVersion(row.app_id, row.env)
	if (recorded !== null && !(await runs.hasUnrecordedRunAfter(row.app_id, row.env, recorded.recordedAt))) {
		const sets: (readonly HandedWorkloadSlot[])[] = []
		for (const runId of [recorded.runId, ...recorded.candidates]) {
			const slots = parseHandedWorkloadVariables((await runs.getRun(runId))?.handed_workload_variables ?? null)
			if (slots === null) break
			sets.push(slots)
		}
		if (sets.length === 1 + recorded.candidates.length) return sets
	}
	const history = await runs.listRunningVersionHistory(row.app_id, row.env)
	const candidates = await Promise.all(history.candidates.map(async (run) => ({ runId: run.id, ...(await slotsOfRun(deps, row, run)) })))
	if (history.running === null) {
		// Nothing deployed that Control knows of: the approved contract names what a deploy would hand.
		return [handedWorkloadSlots(row.app_id, row.env, approvedProviderAccess(row).access?.contract ?? null), ...candidates.map((run) => run.slots)]
	}
	const running = { runId: history.running.id, ...(await slotsOfRun(deps, row, history.running)) }
	const sets = [running.slots, ...candidates.map((run) => run.slots)]
	if (running.guessed || candidates.some((run) => run.guessed)) return sets
	if (!(await runs.storeRunningVersion(row.app_id, row.env, running, candidates, lease.fence()))) {
		lease.assertWritten(false)
	}
	console.info(`workload keys: rebuilt the running version of ${row.app_id}/${row.env} from its runs (${candidates.length} candidate(s))`)
	return sets
}

/**
 * The slots a run handed: as it recorded them, else as its stored snapshot's contract names them, else (guessed) as the
 * approved contract does.
 */
async function slotsOfRun(
	deps: WorkloadKeyRotationDeps,
	row: AppEnvRow,
	run: RunRow,
): Promise<{ readonly slots: readonly HandedWorkloadSlot[]; readonly guessed: boolean }> {
	const recorded = parseHandedWorkloadVariables(run.handed_workload_variables)
	if (recorded !== null) return { slots: recorded, guessed: false }
	const snapshot = run.snapshot_json === null ? null : readableSnapshot(await deps.repositories.runs.document(run.snapshot_json))
	if (snapshot !== null) return { slots: handedWorkloadSlots(row.app_id, row.env, snapshot.contract), guessed: false }
	console.warn(`workload keys: run ${run.id} of ${row.app_id}/${row.env} has no readable snapshot; its keys are read from the approved contract`)
	return { slots: handedWorkloadSlots(row.app_id, row.env, approvedProviderAccess(row).access?.contract ?? null), guessed: true }
}

/**
 * One slot per record, with the variables every version reads it under. A record whose variable another record also
 * claims is left out: the versions disagree about which key that variable holds, so the pass neither renews nor confirms
 * it, its held key keeps its expiry warning, and the deploy that settles which version runs hands the right one.
 */
function unionOfSlots(appId: string, env: string, sets: readonly (readonly HandedWorkloadSlot[])[]): HandedWorkloadSlot[] {
	const records = new Map<string, { readonly kind: HandedWorkloadSlot['kind']; readonly name: string; readonly variables: Set<string> }>()
	const owners = new Map<string, Set<string>>()
	for (const slot of sets.flat()) {
		const record = `${slot.kind}:${slot.name}`
		const entry = records.get(record) ?? { kind: slot.kind, name: slot.name, variables: new Set<string>() }
		records.set(record, entry)
		for (const variable of slot.variables) {
			entry.variables.add(variable)
			owners.set(variable, (owners.get(variable) ?? new Set<string>()).add(record))
		}
	}
	const contested = new Set([...owners.values()].filter((claimed) => claimed.size > 1).flatMap((claimed) => [...claimed]))
	if (contested.size > 0) {
		console.warn(
			`workload keys: ${appId}/${env}: ${contested.size} key(s) share a variable with another key in the versions that may run; left to the next deploy`,
		)
	}
	return [...records].filter(([record]) => !contested.has(record)).map(([, entry]) => ({
		kind: entry.kind,
		name: entry.name,
		variables: [...entry.variables],
	}))
}
