import { CONTROL_ACTIONS, type EnvironmentMcpMode, type SetEnvironmentMcpRequest, type SetEnvironmentMcpResponse } from '@fabrika/control-contract'
import { ProviderNamespaceError } from '@fabrika/provider-contract'
import { isConsolePerson } from '../../approval/human'
import { appEnvMcp, type AppEnvRow } from '../../db'
import type { Lease } from '../../lease'
import { auditCommitted, committedAuditWarning } from '../committed-audit'
import { fail } from '../domain'
import { syncChangedNamespaceProxies, toProviderNamespace } from '../namespaces'
import type { RegistryUseCaseContext } from './context'
import { toAppEnvDto } from './registration'

/** The environment and the setting a person saw when they approved a request: anything else is not written over. */
export interface ApprovedMcp {
	readonly createdAt: number
	readonly generation: number
	readonly mcp: EnvironmentMcpMode
	/** The environment's run lease the execution holds: lost, nothing is written, since the request may be settled already. */
	readonly lease: Pick<Lease, 'fence'>
}

/**
 * Set which clients an environment serves its application's MCP tools to (ADR-0109). What a tool answers reaches a model
 * the installation does not run, so this is the installation's decision, not the application's: a person in the console
 * with `access.approve` for the whole installation, who may also confirm an agent's request for it. An application's own
 * approver decides which tools it has, not this.
 *
 * Behind a namespace proxy the change is live once the republished proxy is; on Cloudflare the environment's next deploy
 * publishes it, as with its cross-origin list. A repeated call is a retry and republishes again.
 */
export async function setAppEnvMcpUseCase(c: RegistryUseCaseContext, input: SetEnvironmentMcpRequest): Promise<SetEnvironmentMcpResponse> {
	const { updated, warning } = await storeAppEnvMcp(c, input)
	return { ...toAppEnvDto(updated), ...warning }
}

/**
 * The same change, answered without the environment's DTO: that one reads its published snapshot, and stopping works
 * where the snapshot cannot be read. `approved` when an approved request makes it.
 */
export async function storeAppEnvMcp(
	c: RegistryUseCaseContext,
	{ appId, env, mcp }: SetEnvironmentMcpRequest,
	approved?: ApprovedMcp,
): Promise<{ readonly updated: AppEnvRow; readonly warning: ReturnType<typeof committedAuditWarning> }> {
	if (!isConsolePerson(c.auth, c.admission)) fail(403, 'only a person signed in to the console sets who an environment serves its MCP tools to')
	if (!c.auth.can(CONTROL_ACTIONS.ACCESS_APPROVE)) {
		fail(403, `who an environment serves its MCP tools to is set with \`${CONTROL_ACTIONS.ACCESS_APPROVE}\` for the whole installation`)
	}
	const row = await c.repositories.registry.getAppEnv(appId, env)
	if (row === null) fail(404, 'app env not found')
	if (
		approved !== undefined && (row.created_at !== approved.createdAt || row.generation !== approved.generation || appEnvMcp(row) !== approved.mcp)
	) {
		fail(409, `app env ${appId}/${env} changed after the request was approved; ask again`)
	}
	if (mcp !== 'off') await requireToolsServed(c, row)
	const updated = await c.repositories.registry.setAppEnvMcp(row, mcp, approved?.lease.fence())
	if (updated === null) fail(409, `app env ${appId}/${env} changed while the request ran; load it again and repeat`)
	const auditFailure = await auditCommitted('app.env.mcp', () =>
		c.auth.audit({
			action: 'app.env.mcp',
			resourceType: 'app_env',
			resourceId: `${appId}/${env}`,
			metadata: { mcp, previous: appEnvMcp(row) },
		}))
	if (updated.namespace_id !== null) await syncChangedNamespaceProxies(c.namespaceProxyChanged, [updated.namespace_id])
	return { updated, warning: committedAuditWarning('The change', [auditFailure]) }
}

/** Refused before anything is written where the setting would say the tools are served and no proxy would serve them. */
export async function requireToolsServed(c: Pick<RegistryUseCaseContext, 'repositories' | 'provider'>, row: AppEnvRow): Promise<void> {
	const { namespaces } = c.provider
	if (namespaces?.republish === undefined) return
	if (row.namespace_id === null) fail(409, `app env ${row.app_id}/${row.env} has no deployment namespace, so no proxy routes it`)
	if (namespaces.assertServesTools === undefined) fail(409, `the ${c.provider.id} namespace proxy serves no MCP tools`)
	const namespace = await c.repositories.registry.getDeploymentNamespace(row.namespace_id)
	if (namespace === null) fail(409, `deployment namespace ${row.namespace_id} not found`)
	try {
		namespaces.assertServesTools(toProviderNamespace(namespace))
	} catch (cause) {
		if (cause instanceof ProviderNamespaceError) fail(409, cause.message)
		throw cause
	}
}
