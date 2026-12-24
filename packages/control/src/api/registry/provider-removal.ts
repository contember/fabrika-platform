import type { ProviderRemovalLines } from '@fabrika/control-contract'
import { isLeaseLoss } from '@fabrika/provider-contract'
import type { AppEnvRow, ClaimReleaseFence } from '../../db'
import { acquireEachLease, type Lease, runLeaseKey } from '../../lease'
import { providerEnvironment } from '../../run-lifecycle'
import { fail } from '../domain'
import type { RegistryUseCaseContext } from './context'

/** How long the provider may take to remove what it deletes of one environment. */
const REMOVAL_TIMEOUT_MS = 60_000

/**
 * What the provider deletes of the environments a delete removes (`ControlProvider.removeEnvironment`: the Cloudflare
 * provider deletes a Postgres environment's Hyperdrive config), asked before the registry delete, so a refusal or a
 * failure leaves the environment registered and the delete can be retried. The provider is asked under every
 * environment's run lease, taken here, and with no run of them still running (one whose holder went may still be
 * deploying): a run may be writing what the removal deletes, and one that started during the call would bind a config
 * the call deleted. The leases are held until the registry delete (`deleteUnder`) has committed, which takes them over
 * (`runLeaseFence`), so no run starts between the removal and the delete and deploys an environment Control no longer
 * knows. A provider that removes nothing (no `removeEnvironment`) takes no lease: `deleteUnder` gets null and the
 * delete takes the leases itself, as before.
 *
 * A provider that answers `running` refuses the delete with 409, one that fails with 502, and a lease lost during the
 * call or before the delete with 409; each names the environment and deletes nothing in Control. With more than one
 * environment, each is asked first whether it still runs (`check`), so a refusal comes before any removal; a refusal or
 * failure after one (a Worker deployed by hand in between) names what the provider already removed. The answer's lines
 * go back to the caller, for the person who deletes.
 */
export async function removeFromProvider<T>(
	c: RegistryUseCaseContext,
	rows: readonly AppEnvRow[],
	deleteUnder: (leases: readonly Lease[] | null) => Promise<T>,
): Promise<{ readonly lines: ProviderRemovalLines; readonly result: T }> {
	const remove = c.provider.removeEnvironment?.bind(c.provider)
	if (remove === undefined || rows.length === 0) return { lines: {}, result: await deleteUnder(null) }
	const leases = await acquireEachLease(c.repositories.registry.namespaceLocks(), rows.map((row) => runLeaseKey(row.app_id, row.env)))
	if (leases === null) {
		fail(
			409,
			`a deployment or another operation holds ${rows.map((row) => `app env ${row.app_id}/${row.env}`).join(' or ')}; nothing was deleted, retry`,
		)
	}
	try {
		const lines = await removeUnderLeases(c, remove, rows, leases.map((lease) => lease.signal))
		try {
			return { lines, result: await deleteUnder(leases) }
		} catch (cause) {
			if (!isLeaseLoss(cause)) throw cause
			const removed = lines.removed ?? []
			fail(
				409,
				`the lease on the environments was lost before the delete; nothing was deleted in Control${
					removed.length === 0 ? '' : `, while the provider already removed ${removed.join('; ')}, which a retry does not need again`
				}, retry`,
			)
		}
	} finally {
		await Promise.all(leases.map((lease) => lease.release()))
	}
}

/**
 * The fence that hands the caller's run leases to a registry delete with no claim to release
 * (`deleteAppEnvReleasingClaims`, `deleteAppReleasingClaims`): it applies only while every lease is still held.
 */
export const runLeaseFence = (leases: readonly Lease[]): ClaimReleaseFence => ({
	runLeases: leases.map((lease) => ({ key: lease.key, holder: lease.fence().holder })),
	namespaceLeases: [],
	nowMs: Date.now(),
	claims: [],
})

/** The removal once every lease is held; `held` are their signals. Exported for its tests, which lose a lease mid-call. */
export async function removeUnderLeases(
	c: RegistryUseCaseContext,
	remove: NonNullable<RegistryUseCaseContext['provider']['removeEnvironment']>,
	rows: readonly AppEnvRow[],
	held: readonly AbortSignal[],
): Promise<ProviderRemovalLines> {
	for (const row of rows) {
		if ((await c.repositories.runs.listRuns({ appId: row.app_id, env: row.env, statuses: ['running'], limit: 1 })).length > 0) {
			fail(409, `a deployment of app env ${row.app_id}/${row.env} is running; nothing was deleted, retry`)
		}
	}
	const removed: string[] = []
	const kept: string[] = []
	/** What an error says was deleted already: an earlier environment's removal is not undone, and a retry converges. */
	const deleted = (): string =>
		removed.length === 0
			? 'nothing was deleted'
			: `nothing was deleted in Control, while the provider already removed ${removed.join('; ')}, which a retry does not need again`
	const ask = async (row: AppEnvRow, check: boolean) => {
		const label = `app env ${row.app_id}/${row.env}`
		// The stored coordinates, without the ready-namespace guard: a degraded namespace still names the environment.
		const environment = await providerEnvironment(c.repositories, row)
		// A lease lost during the call (its renewal failed) stops it: a run may then take the environment.
		const signal = AbortSignal.any([c.signal, AbortSignal.timeout(REMOVAL_TIMEOUT_MS), ...held])
		let answer
		try {
			answer = await remove({ environment, signal, ...(check ? { check } : {}) })
		} catch (error) {
			c.signal.throwIfAborted()
			if (held.some((lease) => lease.aborted)) {
				fail(409, `the lease on the environments was lost while the provider removed what it holds of ${label}; ${deleted()}, retry`)
			}
			// The provider's messages name a resource and a status, never a credential (the Cloudflare client keeps codes only).
			fail(
				502,
				`the provider could not remove what it holds of ${label} (${error instanceof Error ? error.message : 'no reason given'}); ${deleted()}, retry`,
			)
		}
		if (answer.state === 'running') fail(409, `${label}: ${answer.running}; ${deleted()}`)
		return { label, answer }
	}
	// Every environment is asked first whether it still runs, so one that does refuses the delete before any is removed.
	if (rows.length > 1) {
		for (const row of rows) await ask(row, true)
	}
	for (const row of rows) {
		const { label, answer } = await ask(row, false)
		removed.push(...answer.removed.map((line) => `${label}: ${line}`))
		kept.push(...answer.kept.map((line) => `${label}: ${line}`))
	}
	return { ...(removed.length === 0 ? {} : { removed }), ...(kept.length === 0 ? {} : { kept }) }
}
