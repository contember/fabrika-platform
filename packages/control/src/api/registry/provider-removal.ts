import type { ProviderRemovalLines } from '@fabrika/control-contract'
import type { AppEnvRow } from '../../db'
import { providerEnvironment } from '../../run-lifecycle'
import { fail } from '../domain'
import type { RegistryUseCaseContext } from './context'

/** How long the provider may take to remove what it deletes of one environment. */
const REMOVAL_TIMEOUT_MS = 60_000

/**
 * What the provider deletes of the environments a delete removes (`ControlProvider.removeEnvironment`: the Cloudflare
 * provider deletes a Postgres environment's Hyperdrive config), asked before the registry delete, so a refusal or a
 * failure leaves the environment registered and the delete can be retried. Nothing of it is asked while a run holds an
 * environment's lease: the run may be writing what the removal deletes. The registry delete checks the leases again.
 *
 * A provider that answers `running` refuses the delete with 409, one that fails with 502; both name the environment and
 * delete nothing in Control. The answer's lines go back to the caller, for the person who deletes.
 */
export async function removeFromProvider(c: RegistryUseCaseContext, rows: readonly AppEnvRow[]): Promise<ProviderRemovalLines> {
	const remove = c.provider.removeEnvironment?.bind(c.provider)
	if (remove === undefined || rows.length === 0) return {}
	for (const row of rows) {
		if (await c.repositories.registry.anyLeaseHeld(row.app_id, row.env)) {
			fail(409, `a deployment of app env ${row.app_id}/${row.env} is running; nothing was deleted, retry`)
		}
	}
	const removed: string[] = []
	const kept: string[] = []
	for (const row of rows) {
		const label = `app env ${row.app_id}/${row.env}`
		// The stored coordinates, without the ready-namespace guard: a degraded namespace still names the environment.
		const environment = await providerEnvironment(c.repositories, row)
		const signal = AbortSignal.any([c.signal, AbortSignal.timeout(REMOVAL_TIMEOUT_MS)])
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
