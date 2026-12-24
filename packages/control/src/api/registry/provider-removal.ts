import type { ProviderRemovalLines } from '@fabrika/control-contract'
import type { AppEnvRow } from '../../db'
import { acquireEachLease, runLeaseKey } from '../../lease'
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
 * the call deleted. The leases are released before the registry delete, which checks them again.
 *
 * A provider that answers `running` refuses the delete with 409, one that fails with 502; both name the environment and
 * delete nothing in Control. The answer's lines go back to the caller, for the person who deletes.
 */
export async function removeFromProvider(c: RegistryUseCaseContext, rows: readonly AppEnvRow[]): Promise<ProviderRemovalLines> {
	const remove = c.provider.removeEnvironment?.bind(c.provider)
	if (remove === undefined || rows.length === 0) return {}
	const leases = await acquireEachLease(c.repositories.registry.namespaceLocks(), rows.map((row) => runLeaseKey(row.app_id, row.env)))
	if (leases === null) {
		fail(
			409,
			`a deployment or another operation holds ${rows.map((row) => `app env ${row.app_id}/${row.env}`).join(' or ')}; nothing was deleted, retry`,
		)
	}
	try {
		return await removeUnderLeases(c, remove, rows, leases.map((lease) => lease.signal))
	} finally {
		await Promise.all(leases.map((lease) => lease.release()))
	}
}

async function removeUnderLeases(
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
	for (const row of rows) {
		const label = `app env ${row.app_id}/${row.env}`
		// The stored coordinates, without the ready-namespace guard: a degraded namespace still names the environment.
		const environment = await providerEnvironment(c.repositories, row)
		// A lease lost during the call (its renewal failed) stops it: a run may then take the environment.
		const signal = AbortSignal.any([c.signal, AbortSignal.timeout(REMOVAL_TIMEOUT_MS), ...held])
		let answer
		try {
			answer = await remove({ environment, signal })
		} catch (error) {
			c.signal.throwIfAborted()
			// The provider's messages name a resource and a status, never a credential (the Cloudflare client keeps codes only).
			fail(
				502,
				`the provider could not remove what it holds of ${label} (${
					error instanceof Error ? error.message : 'no reason given'
				}); nothing was deleted, retry`,
			)
		}
		if (answer.state === 'running') fail(409, `${label}: ${answer.running}; nothing was deleted`)
		removed.push(...answer.removed.map((line) => `${label}: ${line}`))
		kept.push(...answer.kept.map((line) => `${label}: ${line}`))
	}
	return { ...(removed.length === 0 ? {} : { removed }), ...(kept.length === 0 ? {} : { kept }) }
}
