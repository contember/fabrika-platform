import type { ProviderRemovalLines } from '@fabrika/control-contract'
import { isLeaseLoss } from '@fabrika/provider-contract'
import type { AppEnvRow, ClaimReleaseFence } from '../../db'
import { acquireEachLease, type Lease, runLeaseKey } from '../../lease'
import { providerEnvironment } from '../../run-lifecycle'
import { ControlApiError, fail } from '../domain'
import { assertNoRunInFlight, toProviderNamespace } from '../namespaces'
import type { RegistryUseCaseContext } from './context'

/** What an approved request's execution deletes under: the leases it holds, and the environments a person saw. */
export interface ApprovedDeletion {
	readonly lease: Lease
	readonly generations: Readonly<Record<string, number>>
}

/** The same for an application, which is the one a person saw only with its creation time and repository. */
export interface ApprovedAppDeletion extends ApprovedDeletion {
	readonly createdAt: number
	readonly repoUrl: string
}

/** The run lease of each of `rows` that the execution holds; refuses rows other than the ones the request bound. */
export function approvedLeases(approved: ApprovedDeletion, rows: readonly AppEnvRow[]): readonly Lease[] {
	const changed = (): never => fail(409, 'the environments changed since the request was approved; nothing was deleted, ask again')
	if (Object.keys(approved.generations).length !== rows.length) changed()
	return rows.map((row) => {
		if (approved.generations[row.env] !== row.generation) changed()
		return approved.lease.each.find((lease) => lease.key === runLeaseKey(row.app_id, row.env)) ?? changed()
	})
}

/** How long the provider may take to remove what it deletes of one environment. */
const REMOVAL_TIMEOUT_MS = 60_000

/**
 * Whether the provider would let `rows` be deleted now, asked before a person is asked to confirm it: refuses while one
 * still runs and binds what its removal deletes, or while one holds resource names and a run of any has not ended or a
 * resource of such a name still exists. Deletes nothing; the deletion asks again.
 */
export async function assertRemovable(c: Pick<RegistryUseCaseContext, 'repositories' | 'provider'>, rows: readonly AppEnvRow[]): Promise<void> {
	const signal = AbortSignal.timeout(REMOVAL_TIMEOUT_MS)
	const unanswered = (): never => fail(502, 'the provider could not say whether what is to be deleted still runs; nothing was asked, retry')
	const check = c.provider.namespaces?.claimedResources
	const { registry } = c.repositories
	const claims = await Promise.all(rows.map((row) => registry.listNamespaceResourceClaimsForApp(row.app_id, row.env)))
	// The release of one environment's claims asks it of every environment deleted with it.
	if (claims.flat().length > 0) { for (const row of rows) await assertNoRunInFlight(c, { appId: row.app_id, env: row.env }) }
	for (const [index, row] of rows.entries()) {
		const label = `app env ${row.app_id}/${row.env}`
		const answer = await c.provider.removeEnvironment?.({ environment: await providerEnvironment(c.repositories, row), signal, check: true })
			.catch(unanswered)
		if (answer?.state === 'running') fail(409, `${label}: ${answer.running}`)
		if (check === undefined) continue
		// By the namespace each claim records: one moved before its next deploy still holds those of the old one.
		const own = claims[index] ?? []
		for (const namespaceId of new Set(own.map((claim) => claim.namespace_id))) {
			const held = own.filter((claim) => claim.namespace_id === namespaceId)
			const namespace = await registry.getDeploymentNamespace(namespaceId)
			if (namespace === null) continue
			const live = (await check({
				namespace: toProviderNamespace(namespace),
				resourceKeys: held.map((claim) => claim.resource_key),
				signal,
			}).catch(unanswered))
				.filter((resource) => resource.exists).map((resource) => resource.resourceKey)
			if (live.length > 0) {
				fail(
					409,
					`${label} still has ${live.join(', ')} in ${namespaceId}; delete ${
						live.length === 1 ? 'it' : 'them'
					} at the provider first, fabrika deletes none`,
				)
			}
		}
	}
}

/**
 * What the provider deletes of the environments a delete removes (`ControlProvider.removeEnvironment`: the Cloudflare
 * provider deletes a Postgres environment's Hyperdrive config), asked before the registry delete, so a refusal or a
 * failure leaves the environment registered and the delete can be retried. The provider is asked under every
 * environment's run lease, taken here. Each environment is asked first whether it still runs (`check`); one the provider
 * holds nothing of (`none`) is asked nothing more. Every other one is removed only with no run of it still running
 * (one whose holder went may still be deploying): a run may be writing what the removal deletes, and one that started
 * during the call would bind a config the call deleted. The leases are held until the registry delete (`deleteUnder`)
 * has committed, which takes them over (`runLeaseFence`), so no run starts between the removal and the delete and
 * deploys an environment Control no longer knows. A provider that removes nothing (no `removeEnvironment`) takes no
 * lease: `deleteUnder` gets null and the delete takes the leases itself, as before. An approved request's execution holds
 * the leases already (`held`, those of `rows`): they are used instead, and stay its own to release.
 *
 * A provider that answers `running` refuses the delete with 409, one that fails with 502, and a lease lost during the
 * call or before the delete with 409; each names the environment and deletes nothing in Control. A refusal or failure
 * after a removal (a Worker deployed by hand in between), and a 409 of the registry delete after it (a lost lease, a
 * claim it cannot release, the environment changed meanwhile), names what the provider already removed. The answer's
 * lines go back to the caller, for the person who deletes.
 */
export async function removeFromProvider<T>(
	c: RegistryUseCaseContext,
	rows: readonly AppEnvRow[],
	deleteUnder: (leases: readonly Lease[] | null) => Promise<T>,
	held: readonly Lease[] | null = null,
): Promise<{ readonly lines: ProviderRemovalLines; readonly result: T }> {
	const remove = c.provider.removeEnvironment?.bind(c.provider)
	// Without an environment there is no run lease to delete under, whoever asks.
	if (rows.length === 0) return { lines: {}, result: await deleteUnder(null) }
	if (remove === undefined) return { lines: {}, result: await deleteUnder(held) }
	const leases = held ?? await acquireEachLease(c.repositories.registry.namespaceLocks(), rows.map((row) => runLeaseKey(row.app_id, row.env)))
	if (leases === null) {
		fail(
			409,
			`a deployment or another operation holds ${rows.map((row) => `app env ${row.app_id}/${row.env}`).join(' or ')}; nothing was deleted, retry`,
		)
	}
	try {
		const lines = await removeUnderLeases(c, remove, rows, leases.map((lease) => lease.signal))
		const removed = lines.removed ?? []
		const already = `the provider already removed ${removed.join('; ')}, which a retry does not need again`
		try {
			return { lines, result: await deleteUnder(leases) }
		} catch (cause) {
			if (isLeaseLoss(cause)) {
				fail(
					409,
					`the lease on the environments was lost before the delete; nothing was deleted in Control${
						removed.length === 0 ? '' : `, while ${already}`
					}, retry`,
				)
			}
			// A refusal of the registry delete ("nothing was released or deleted") is about Control: the provider's removal stands.
			if (cause instanceof ControlApiError && cause.httpStatus === 409 && removed.length > 0) {
				throw new ControlApiError(
					409,
					`${cause.message} (in Control; ${already})`,
					cause.data === undefined ? undefined : { type: cause.type, data: cause.data },
				)
			}
			throw cause
		}
	} finally {
		if (held === null) await Promise.all(leases.map((lease) => lease.release()))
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
	// Every environment is asked first whether it still runs, so one that does refuses the delete before any is removed,
	// and whether the provider holds anything of it: one it holds nothing of waits for no run and is asked nothing more.
	const acting: AppEnvRow[] = []
	for (const row of rows) {
		if ((await ask(row, true)).answer.state !== 'none') acting.push(row)
	}
	for (const row of acting) {
		if ((await c.repositories.runs.listRuns({ appId: row.app_id, env: row.env, statuses: ['running'], limit: 1 })).length > 0) {
			fail(409, `a deployment of app env ${row.app_id}/${row.env} is running; nothing was deleted, retry`)
		}
	}
	for (const row of acting) {
		const { label, answer } = await ask(row, false)
		if (answer.state !== 'removed') continue
		removed.push(...answer.removed.map((line) => `${label}: ${line}`))
		kept.push(...answer.kept.map((line) => `${label}: ${line}`))
	}
	return { ...(removed.length === 0 ? {} : { removed }), ...(kept.length === 0 ? {} : { kept }) }
}
