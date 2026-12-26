import { FABRIKA_SUSPENDED, type OpsMode } from '@fabrika/auth-core'
import type { AppEnvDto } from '@fabrika/control-contract'
import type { DeployLocks } from '@fabrika/platform'
import { ProviderInvocationAbort, ProviderNamespaceError, type ProviderSuspension } from '@fabrika/provider-contract'
import { requirePersonToResume } from '../../approval/human'
import { type DataOperationDeps, type HeldOperation, type OpsTransport, recordedMaintenance, startMaintenance } from '../../data-operations'
import type { AppEnvRow } from '../../db'
import { acquireLease, type Lease, runLeaseKey } from '../../lease'
import { providerEnvironment } from '../../run-lifecycle'
import { dataOperationResult, resumedSwitch, suspensionSwitch } from '../data-operation-result'
import { fail } from '../domain'
import { syncChangedNamespaceProxies, toProviderNamespace } from '../namespaces'
import { runActor } from '../runs'
import type { RegistryUseCaseContext } from './context'
import { toAppEnvDto } from './registration'

export interface SuspensionUseCaseContext extends RegistryUseCaseContext {
	/**
	 * The environment's object (ADR-0069), which a provider without a namespace proxy suspends through: its deploy lease
	 * and its ops channel. Absent, such a provider cannot suspend. A provider's switch (`ProviderSuspension`) is set under
	 * the same lease.
	 */
	readonly maintenance?: { readonly lock: DeployLocks; readonly ops: OpsTransport }
	/** An approved request's execution: the object's transition is its operation, under the lease it holds. */
	readonly held?: HeldOperation
}

/**
 * Take an environment offline in an incident. Behind a namespace proxy the registry records it and the proxy is
 * republished with the environment's entry answering 503; where the provider has a switch for the environment (on
 * Cloudflare, one on Postgres through Hyperdrive), Control records it and the provider sets and confirms the switch;
 * elsewhere its object goes into maintenance `closed`, after Control recorded the mode `resume` restores. A repeated
 * call is a retry: it republishes, sets the switch, or closes again.
 */
export async function suspendAppEnvUseCase(c: SuspensionUseCaseContext, appId: string, env: string, now: number): Promise<AppEnvDto> {
	const row = await requireAppEnv(c, appId, env)
	// Before anything is recorded: an environment on Postgres without a switch has no ops channel to close its object over.
	const suspension = suspensionSwitch(c.provider, row)
	if (suspension !== null) return toAppEnvDto(await suspendBySwitch(c, row, now))
	if (c.provider.namespaces?.republish !== undefined) return toAppEnvDto(await suspendBehindProxy(c, row, now))
	return toAppEnvDto(await suspendObject(c, row, now))
}

/**
 * Undo `suspendAppEnvUseCase`: the proxy routes the environment again, the provider clears its switch, or the object
 * returns to the mode it was in.
 */
export async function resumeAppEnvUseCase(c: SuspensionUseCaseContext, appId: string, env: string, now: number): Promise<AppEnvDto> {
	const row = await requireAppEnv(c, appId, env)
	requirePersonToResume(c.auth, c.admission, row)
	if (resumedSwitch(c.provider, row) !== null) return toAppEnvDto(await resumeBySwitch(c, row, now))
	if (c.provider.namespaces?.republish !== undefined) return toAppEnvDto(await resumeBehindProxy(c, row))
	return toAppEnvDto(await resumeObject(c, row))
}

async function requireAppEnv(c: SuspensionUseCaseContext, appId: string, env: string): Promise<AppEnvRow> {
	const row = await c.repositories.registry.getAppEnv(appId, env)
	if (row === null) fail(404, 'app env not found')
	return row
}

/**
 * The flag reaches the proxy only through a republish, which is refused before anything is written when the namespace's
 * pinned proxy cannot read it: its strict parser would fail the build and the previous manifest would keep serving.
 */
async function suspendBehindProxy(c: SuspensionUseCaseContext, row: AppEnvRow, now: number): Promise<AppEnvRow> {
	const namespaceId = await suspendableNamespace(c, row)
	const updated = row.suspended_at === null ? (await recordSuspension(c, row, { at: now, fromMode: null })).row : row
	await c.auth.audit({ action: 'app.env.suspend', resourceType: 'app_env', resourceId: `${row.app_id}/${row.env}`, metadata: { namespaceId } })
	// Waits until the rebuild starts, not until it is live: a proxy build takes minutes.
	await syncChangedNamespaceProxies(c.namespaceProxyChanged, [namespaceId])
	return updated
}

async function resumeBehindProxy(c: SuspensionUseCaseContext, row: AppEnvRow): Promise<AppEnvRow> {
	const namespaceId = row.namespace_id
	if (namespaceId === null) fail(409, `app env ${row.app_id}/${row.env} has no deployment namespace, so no proxy routes it`)
	if (c.namespaceProxyChanged === undefined) fail(503, 'namespace proxy republish unavailable')
	const updated = row.suspended_at === null ? row : await clearSuspension(c, row)
	await c.auth.audit({ action: 'app.env.resume', resourceType: 'app_env', resourceId: `${row.app_id}/${row.env}`, metadata: { namespaceId } })
	await syncChangedNamespaceProxies(c.namespaceProxyChanged, [namespaceId])
	return updated
}

async function suspendableNamespace(c: SuspensionUseCaseContext, row: AppEnvRow): Promise<string> {
	if (row.namespace_id === null) fail(409, `app env ${row.app_id}/${row.env} has no deployment namespace, so no proxy routes it`)
	const assertSuspendable = c.provider.namespaces?.assertSuspendable
	if (assertSuspendable === undefined || c.namespaceProxyChanged === undefined) {
		fail(409, `the ${c.provider.id} namespace proxy cannot take an environment offline`)
	}
	const namespace = await c.repositories.registry.getDeploymentNamespace(row.namespace_id)
	if (namespace === null) fail(409, `deployment namespace ${row.namespace_id} not found`)
	try {
		assertSuspendable(toProviderNamespace(namespace))
	} catch (cause) {
		if (cause instanceof ProviderNamespaceError) fail(409, cause.message)
		throw cause
	}
	return namespace.id
}

/**
 * Under the environment's deploy lease, so no deploy writes the Worker meanwhile: the record first, so every deploy from
 * here on writes the switch again, then the switch, which the provider confirms. A switch it could not confirm keeps the
 * record and answers 502: a retry sets it again, and `resume` clears it.
 *
 * Whether a record exists, and whether the switch still covers the environment, is read under the lease: a `resume` may
 * have finished between the caller's read and the lease, and a switch set beside the record it cleared would leave the
 * environment offline with Control showing it online.
 */
async function suspendBySwitch(c: SuspensionUseCaseContext, asked: AppEnvRow, now: number): Promise<AppEnvRow> {
	return await underDeployLease(c, asked, async (lease, row) => {
		const suspension = suspensionSwitch(c.provider, row) ?? switchGone(row)
		const recorded = row.suspended_at === null ? await writeUnderLease(c, row, { at: now, fromMode: null }, lease) : row
		const version = await setSwitch(c, recorded, suspension, true, lease)
		await c.auth.audit({
			action: 'app.env.suspend',
			resourceType: 'app_env',
			resourceId: `${row.app_id}/${row.env}`,
			metadata: { switch: FABRIKA_SUSPENDED, version },
		})
		if (version === null) fail(502, switchUnconfirmed(true))
		return recorded
	})
}

/**
 * The record stays until the provider confirms the switch is cleared, so a retry still knows to clear it. The record is
 * read under the lease, as `suspendBySwitch` reads it: clearing the switch beside a suspension recorded since the
 * caller's read would leave the environment serving with Control showing it offline.
 *
 * Without a record the provider's switch decides. A Control from before the switch clears only the record, so after a
 * rollback of the platform and the upgrade back the Worker may hold a switch Control knows nothing of: a switch that is
 * set is recorded and cleared, and only one that is not set reads as an environment that is not suspended.
 */
async function resumeBySwitch(c: SuspensionUseCaseContext, asked: AppEnvRow, now: number): Promise<AppEnvRow> {
	return await underDeployLease(c, asked, async (lease, found) => {
		requirePersonToResume(c.auth, c.admission, found)
		const suspension = resumedSwitch(c.provider, found) ?? switchGone(found)
		if (found.suspended_at === null && !(await readSwitch(c, found, suspension, lease))) {
			fail(409, `app env ${found.app_id}/${found.env} is not suspended`)
		}
		// A switch without a record gets one first, so a clearing the provider does not confirm is retried like any other.
		const row = found.suspended_at === null ? await writeUnderLease(c, found, { at: now, fromMode: null }, lease) : found
		const version = await setSwitch(c, row, suspension, false, lease)
		await c.auth.audit({
			action: 'app.env.resume',
			resourceType: 'app_env',
			resourceId: `${row.app_id}/${row.env}`,
			metadata: { switch: FABRIKA_SUSPENDED, version },
		})
		if (version === null) fail(502, switchUnconfirmed(false))
		return await writeUnderLease(c, row, null, lease)
	})
}

/**
 * Records or clears a suspension of the switch, only while this call holds the environment's lease. A caller that lost
 * it may stand on a record whose switch its successor has set again: a repeated suspension keeps the time it was first
 * suspended, so clearing that record would leave the environment offline with Control showing it online, and the next
 * deploy would write the Worker without the switch.
 */
async function writeUnderLease(
	c: SuspensionUseCaseContext,
	row: AppEnvRow,
	suspension: { readonly at: number; readonly fromMode: null } | null,
	lease: Lease,
): Promise<AppEnvRow> {
	const written = await c.repositories.registry.setAppEnvSuspension(row.app_id, row.env, suspension, row.suspended_at, lease.fence())
	if (written === null) {
		lease.abandon()
		throw new ProviderInvocationAbort('lease_lost')
	}
	return written
}

/** Whether the environment's Worker holds the switch, of an environment Control records no suspension of. */
async function readSwitch(c: SuspensionUseCaseContext, row: AppEnvRow, suspension: ProviderSuspension, lease: Lease): Promise<boolean> {
	const environment = await providerEnvironment(c.repositories, row)
	lease.assertHeld()
	try {
		return await suspension.read({ environment, signal: AbortSignal.any([c.signal, lease.signal]) })
	} catch (error) {
		lease.assertHeld()
		// The message only, as in `setSwitch`.
		console.error(
			`suspension: the provider did not read ${FABRIKA_SUSPENDED} of ${row.app_id}/${row.env}: ${
				error instanceof Error ? error.message : 'unknown error'
			}`,
		)
		fail(
			502,
			`Control records no suspension of app env ${row.app_id}/${row.env}, and the provider did not say whether its Worker holds ${FABRIKA_SUSPENDED}: nothing was changed; resume again`,
		)
	}
}

/** The version the provider confirmed serves with the switch as asked, or null when it could not confirm one. */
async function setSwitch(
	c: SuspensionUseCaseContext,
	row: AppEnvRow,
	suspension: ProviderSuspension,
	suspended: boolean,
	lease: Lease,
): Promise<string | null> {
	const environment = await providerEnvironment(c.repositories, row)
	lease.assertHeld()
	try {
		return (await suspension.set({ environment, suspended, signal: AbortSignal.any([c.signal, lease.signal]) })).version
	} catch (error) {
		lease.assertHeld()
		// The message only: an error object may carry a request, and so the account token.
		console.error(
			`suspension: the provider did not confirm ${suspended ? 'setting' : 'clearing'} ${FABRIKA_SUSPENDED} of ${row.app_id}/${row.env}: `
				+ (error instanceof Error ? error.message : 'unknown error'),
		)
		return null
	}
}

/** A deploy moved the environment off the storage the switch covers between the caller's read and the lease. */
function switchGone(row: AppEnvRow): never {
	fail(409, `app env ${row.app_id}/${row.env} changed since this was asked, and nothing was done: try again`)
}

function switchUnconfirmed(suspended: boolean): string {
	return suspended
		? `the provider did not confirm that the environment's Worker holds ${FABRIKA_SUSPENDED}: Control records the suspension, and the environment may still serve; suspend again, or resume`
		: `the provider did not confirm that the environment's Worker no longer holds ${FABRIKA_SUSPENDED}: the environment may still be offline; resume again`
}

/**
 * Runs `work` under the environment's deploy lease: an approved request's execution holds it already. Refused while
 * another holder has it, or while a run whose holder went (a Control restart) may still be deploying the Worker. `work`
 * gets the environment read again under the lease: `asked` is from before it, and whoever held it may have changed it.
 */
async function underDeployLease<T>(
	c: SuspensionUseCaseContext,
	asked: AppEnvRow,
	work: (lease: Lease, row: AppEnvRow) => Promise<T>,
): Promise<T> {
	const { app_id: appId, env } = asked
	const key = runLeaseKey(appId, env)
	const held = c.held?.lease
	if (held !== undefined && held.key !== key) throw new Error("the held lease is not the environment's")
	const lease = held ?? await acquireLease(maintenanceDeps(c).lock, key)
	if (lease === null) fail(409, 'a deploy or another data operation holds this environment')
	try {
		if ((await c.repositories.runs.listRuns({ appId, env, statuses: ['running'], limit: 1 })).length > 0) {
			fail(409, 'a deploy of this environment is still running: wait for it to settle, then try again')
		}
		return await work(lease, await requireAppEnv(c, appId, env))
	} finally {
		if (held === undefined) await lease.release()
	}
}

/** The object's mode before the suspension is recorded first, so a `resume` after an interrupted close still restores it. */
async function suspendObject(c: SuspensionUseCaseContext, row: AppEnvRow, now: number): Promise<AppEnvRow> {
	const deps = maintenanceDeps(c)
	const target = { appId: row.app_id, env: row.env }
	const mode = await recordedMaintenance(deps, target)
	let recorded = row
	let owned = false
	if (row.suspended_at === null) {
		const record = await recordSuspension(c, row, { at: now, fromMode: restorableMode(mode) })
		recorded = record.row
		owned = record.owned
	} else if (mode === 'closed') {
		return row
	}
	const outcome = await startMaintenance(deps, { ...target, mode: 'closed', actor: runActor(c.auth), ...heldOf(c) })
	if (outcome.kind === 'busy' || outcome.kind === 'refused') {
		// Nothing changed the object: the call that wrote the record removes it; a concurrent one's stays with its close.
		if (owned) await clearSuspension(c, recorded)
		dataOperationResult(outcome)
	}
	const operation = dataOperationResult(outcome)
	await c.auth.audit({
		action: 'app.env.suspend',
		resourceType: 'app_env',
		resourceId: `${row.app_id}/${row.env}`,
		metadata: { mode: 'closed', operationId: operation.id, state: operation.state },
	})
	if (operation.state !== 'succeeded') fail(502, objectUnsettled(operation.id, operation.state, 'closed'))
	return recorded
}

async function resumeObject(c: SuspensionUseCaseContext, row: AppEnvRow): Promise<AppEnvRow> {
	const deps = maintenanceDeps(c)
	if (row.suspended_at === null) fail(409, `app env ${row.app_id}/${row.env} is not suspended`)
	const target = { appId: row.app_id, env: row.env }
	const restored: OpsMode = row.suspended_from_mode ?? 'open'
	const operation = (await recordedMaintenance(deps, target)) === restored
		? null
		: dataOperationResult(await startMaintenance(deps, { ...target, mode: restored, actor: runActor(c.auth), ...heldOf(c) }))
	await c.auth.audit({
		action: 'app.env.resume',
		resourceType: 'app_env',
		resourceId: `${row.app_id}/${row.env}`,
		metadata: { mode: restored, operationId: operation?.id ?? null, ...(operation === null ? {} : { state: operation.state }) },
	})
	// The record stays until the object serves again, so a retry still knows the mode to restore.
	if (operation !== null && operation.state !== 'succeeded') fail(502, objectUnsettled(operation.id, operation.state, restored))
	return clearSuspension(c, row)
}

function maintenanceDeps(
	c: SuspensionUseCaseContext,
): Pick<DataOperationDeps, 'lock' | 'ops' | 'databaseExports'> & { repositories: SuspensionUseCaseContext['repositories'] } {
	if (c.maintenance === undefined) fail(409, `a ${c.provider.id} environment cannot be taken offline from Control here`)
	const { databaseExports } = c.provider
	return { repositories: c.repositories, ...c.maintenance, ...(databaseExports === undefined ? {} : { databaseExports }) }
}

function heldOf(c: SuspensionUseCaseContext): { readonly held?: HeldOperation } {
	return c.held === undefined ? {} : { held: c.held }
}

/** Only an object that serves can be suspended; `resume` returns it to exactly this mode. */
function restorableMode(mode: OpsMode | 'unsettled'): 'open' | 'read-only' {
	if (mode === 'open' || mode === 'read-only') return mode
	if (mode === 'unsettled') fail(409, 'an operation of this environment is still running or did not finish: recover it first')
	fail(409, `the environment is already in maintenance \`${mode}\`, so it serves no ordinary request`)
}

function objectUnsettled(operationId: string, state: string, mode: OpsMode): string {
	return `the environment's object did not acknowledge \`${mode}\`: operation ${operationId} is ${state}; recover it, then try again`
}

/**
 * Record a first suspension. `owned` is false when a concurrent call recorded one first; the answer is then the row it
 * wrote, and this call proceeds as a retry of it.
 */
async function recordSuspension(
	c: SuspensionUseCaseContext,
	row: AppEnvRow,
	suspension: { readonly at: number; readonly fromMode: 'open' | 'read-only' | null },
): Promise<{ readonly row: AppEnvRow; readonly owned: boolean }> {
	const updated = await c.repositories.registry.setAppEnvSuspension(row.app_id, row.env, suspension, null)
	if (updated !== null) return { row: updated, owned: true }
	return { row: await requireAppEnv(c, row.app_id, row.env), owned: false }
}

/** Clear the suspension `row` holds; one a concurrent call already cleared or replaced is left as that call wrote it. */
async function clearSuspension(c: SuspensionUseCaseContext, row: AppEnvRow): Promise<AppEnvRow> {
	const updated = await c.repositories.registry.setAppEnvSuspension(row.app_id, row.env, null, row.suspended_at)
	return updated ?? requireAppEnv(c, row.app_id, row.env)
}
