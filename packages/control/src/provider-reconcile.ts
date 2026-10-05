import type { DeliveryDecisionDto } from '@fabrika/control-contract'
import { parseProviderJson } from './db'
import { assertRunDeliveryRegistration } from './delivery-deploy-authorization'
import { projectedReturnOrigins } from './return-origins'
import {
	assertWorkspaceRunAuthority,
	observeRunTermination,
	projectTerminalRun,
	providerEnvironment,
	type RunDeps,
	settleRunCancellation,
} from './run-lifecycle'
import { RunOwnership } from './run-ownership'

export interface ProviderReconcileSummary {
	checked: number
	succeeded: number
	failed: number
	inProgress: number
	waiting: number
}

export type ProviderReconcileDeps =
	& Pick<RunDeps, 'repositories' | 'provider' | 'lock' | 'operations' | 'ownershipTiming' | 'authorizeWorkspace' | 'authorizeDelivery'>
	& {
		projectTerminal?: typeof projectTerminalRun
	}

async function project(deps: ProviderReconcileDeps, runId: string, state: 'failed' | 'succeeded'): Promise<void> {
	try {
		await (deps.projectTerminal ?? projectTerminalRun)(deps, runId, false, state)
	} catch {
		console.error(`provider reconcile terminal projection failed for run ${runId}`)
	}
}

export async function reconcileProviderRuns(deps: ProviderReconcileDeps): Promise<ProviderReconcileSummary> {
	const summary: ProviderReconcileSummary = { checked: 0, succeeded: 0, failed: 0, inProgress: 0, waiting: 0 }
	for (const candidate of await deps.repositories.runs.listInFlightRuns(deps.provider.id)) {
		const owner = await RunOwnership.acquire(deps.repositories.runs, deps.lock, candidate, deps.ownershipTiming)
		if (owner === null) {
			summary.inProgress++
			continue
		}
		try {
			const run = owner.row
			if (run.status === 'failed' || run.status === 'succeeded') {
				summary.checked++
				if (await observeRunTermination(deps, run) === 'terminal') {
					await deps.repositories.runs.finishObservedRun(run.id, run.status, run.exit_code, null, owner.guard())
					summary[run.status]++
				} else summary.inProgress++
				continue
			}
			if (run.cancel_requested_at !== null) {
				summary.checked++
				if (await settleRunCancellation(deps, owner)) {
					summary.failed++
					await project(deps, run.id, 'failed')
				} else summary.inProgress++
				continue
			}
			if (run.external_run_id === null) {
				if (await deps.repositories.runs.hasUnresolvedEffect(run.app_id, run.env)) {
					summary.inProgress++
					continue
				}
				if (run.status === 'pending') {
					summary.waiting++
					continue
				}
				summary.checked++
				await owner.mutate((guard) => deps.repositories.runs.markRunFinished(run.id, 'failed', null, guard))
				summary.failed++
				await project(deps, run.id, 'failed')
				continue
			}
			if (deps.provider.reconcile === undefined && await deps.repositories.gitWorkspaces.forRun(run.id) === null) {
				summary.inProgress++
				continue
			}

			summary.checked++

			const fence = await deps.repositories.delivery.workflow.captureRegistryFence(run.app_id, run.env)
			const appEnv = await deps.repositories.registry.getAppEnv(run.app_id, run.env)
			if (appEnv === null || appEnv.provider !== deps.provider.id) throw new Error('provider environment disappeared or changed owner')
			const returnOrigins = await projectedReturnOrigins(deps.repositories.registry, run.app_id)
			const environment = await providerEnvironment(deps.repositories.registry, appEnv)
			await owner.refreshCancellation()
			owner.work.signal.throwIfAborted()
			let decision: DeliveryDecisionDto | null
			try {
				decision = await assertRunDeliveryRegistration(deps.repositories, run, deps.authorizeDelivery)
				await assertWorkspaceRunAuthority(deps, run)
			} catch (error) {
				const operation = await deps.repositories.gitWorkspaces.forRun(run.id)
				if (operation?.kind !== 'preview' || await observeRunTermination(deps, run) !== 'terminal') throw error
				if (await deps.repositories.runs.finishObservedRun(run.id, 'failed', null, 'authority-expired', owner.guard())) {
					summary.failed++
					await project(deps, run.id, 'failed')
				} else summary.inProgress++
				continue
			}
			const reconcile = deps.provider.reconcile
			if (reconcile === undefined) {
				summary.inProgress++
				continue
			}
			if (!await deps.repositories.delivery.workflow.admitRun(run, fence, decision)) throw new Error('resumed deploy admission changed')
			const outcome = await reconcile({
				runId: run.id,
				externalId: run.external_run_id,
				environment,
				signal: owner.work.signal,
				...(run.provider_state_json === null ? {} : { providerState: parseProviderJson(run.provider_state_json, 'provider state') }),
				...(returnOrigins === undefined ? {} : { returnOrigins }),
				checkpoint: (state) => owner.mutate((guard) => deps.repositories.runs.checkpointRunProviderState(run.id, state, guard), state),
			})
			await owner.drain()
			await owner.refreshCancellation()
			if (owner.work.signal.aborted) {
				if (await settleRunCancellation(deps, owner).catch(() => false)) summary.failed++
				else summary.inProgress++
				continue
			}
			if (outcome.state === 'running') {
				summary.inProgress++
				continue
			}
			const state = outcome.state
			await owner.mutate((guard) => deps.repositories.runs.finishObservedRun(run.id, state, outcome.exitCode ?? null, null, guard))
			summary[state]++
			await project(deps, run.id, state)
		} catch {
			console.error(`provider reconcile failed for run ${candidate.id}`)
			if (!owner.lost && owner.work.signal.aborted && owner.row.cancel_requested_at === null) {
				await settleRunCancellation(deps, owner).catch(() => {})
			}
			summary.inProgress++
		} finally {
			await owner.close().catch(() => console.error(`provider reconcile lock release failed for run ${candidate.id}`))
		}
	}
	return summary
}

export async function sweepStaleRuns(
	deps: Pick<RunDeps, 'repositories' | 'lock' | 'ownershipTiming'>,
	maxAgeSeconds: number,
	now: () => number = () => Math.floor(Date.now() / 1000),
): Promise<number> {
	let swept = 0
	for (const candidate of await deps.repositories.runs.listStaleRuns(maxAgeSeconds)) {
		const owner = await RunOwnership.acquire(deps.repositories.runs, deps.lock, candidate, deps.ownershipTiming)
		if (owner === null) continue
		try {
			const run = owner.row
			if (
				(run.status !== 'pending' && run.status !== 'running') || run.external_run_id !== null || run.cancel_requested_at !== null
				|| (run.started_at ?? run.created_at) >= now() - maxAgeSeconds
			) continue
			await owner.mutate((guard) => deps.repositories.runs.markRunFinished(run.id, 'failed', null, guard))
			swept++
		} finally {
			await owner.close()
		}
	}
	return swept
}
