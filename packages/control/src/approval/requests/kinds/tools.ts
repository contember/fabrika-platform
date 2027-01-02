// Who an environment serves its MCP tools to, as a request (ADR-0109 §1, ADR-0083 §8): an agent prepares it, and the
// same person decides it who would set it in the console. It executes through the console's own use case as them.

import { CONTROL_ACTIONS, ENVIRONMENT_MCP_MODES } from '@fabrika/control-contract'
import { z } from 'zod'
import { ControlApiError, fail } from '../../../api/domain'
import { requireToolsServed, setAppEnvMcpUseCase } from '../../../api/registry/mcp'
import { appEnvMcp } from '../../../db'
import { appScope } from '../../../iam'
import { approvedSnapshot } from '../../snapshot'
import { snapshotSurface } from '../../surface'
import { requestKind } from '../kind'
import { appIdField, envField, outcomeOf, ownText, registryContext } from './shared'

const setToolsInput = z.object({ appId: appIdField, env: envField, mcp: z.enum(ENVIRONMENT_MCP_MODES) })

const toolsBefore = z.object({
	/** With the generation, which environment the person saw: one created anew under the name is another. */
	createdAt: z.number(),
	generation: z.number(),
	mcp: z.enum(ENVIRONMENT_MCP_MODES),
	/** The deployment namespace whose proxy serves them; null where a deploy carries the setting. */
	namespaceId: z.string().nullable(),
	/** The tools the contract now in force declares, each in the words of the access page. */
	tools: z.array(z.string()),
})

export const setToolsKind = requestKind<z.infer<typeof setToolsInput>, z.infer<typeof toolsBefore>>({
	kind: 'apps.environments.setMcp',
	category: 'registry',
	input: setToolsInput,
	before: toolsBefore,
	coordinates: ({ appId, env }) => ({ appId, env }),
	requesterAction: CONTROL_ACTIONS.ACCESS_REQUEST,
	requesterAt: 'app',
	carriedOutBy: [{ action: CONTROL_ACTIONS.ACCESS_APPROVE, at: 'global' }],
	resultToApprover: true,
	admit: async (c, { appId, env, mcp }, requester) => {
		const row = await c.repositories.registry.getAppEnv(appId, env) ?? fail(404, 'app env not found')
		if (mcp === 'off') return
		try {
			await requireToolsServed(c, row)
		} catch (cause) {
			// The reason names the namespace, which one who may only ask does not read.
			if (!(cause instanceof ControlApiError) || requester.can(CONTROL_ACTIONS.DEPLOY_READ, appScope(appId))) throw cause
			fail(cause.httpStatus, 'the environment cannot serve tools where it runs now; who operates the installation can see why')
		}
	},
	captureBefore: async (c, { appId, env }) => {
		const row = await c.repositories.registry.getAppEnv(appId, env) ?? fail(404, 'app env not found')
		return {
			createdAt: row.created_at,
			generation: row.generation,
			mcp: appEnvMcp(row),
			namespaceId: row.namespace_id,
			tools: snapshotSurface(approvedSnapshot(row).snapshot)
				.flatMap(({ id, noteFacts = [] }) => noteFacts.filter(({ topic }) => topic === 'tool').map(({ text }) => `\`${id}\`: ${text}`)),
		}
	},
	execute: (c, input, execution) =>
		outcomeOf(async () => {
			const { warning } = await setAppEnvMcpUseCase(registryContext(c, execution), input)
			return { ...input, ...(warning === undefined ? {} : { warning }) }
		}),
	follow: async (c, input, _execution, before) => {
		const row = await c.repositories.registry.getAppEnv(input.appId, input.env)
		if (row === null || row.created_at !== before.createdAt || appEnvMcp(row) !== input.mcp) {
			return { state: 'failed', error: 'the change is not in effect: it did not apply, or a later one replaced it; ask again if it is still needed' }
		}
		const warning = row.namespace_id === null
			? undefined
			: `It was set, but Control did not see the proxy take it over: reconcile the deployment namespace ${row.namespace_id}`
		return { state: 'executed', result: { ...input, ...(warning === undefined ? {} : { warning }) } }
	},
	describe: ({ appId, env, mcp }, before) => {
		const serves = mcp === 'cli'
		const summary = [ownText(`${serves ? 'Serve' : 'Stop serving'} the tools of ${appId}@${env} ${serves ? 'to' : 'for'} the agents people sign in`)]
		if (before === null) return { summary, facts: [] }
		const same = before.mcp === mcp
		return {
			summary,
			facts: [
				{ label: 'Now', value: ownText(before.mcp === 'cli' ? 'it serves them' : 'it serves none') },
				...(serves
					? [
						{
							label: 'Who gains what',
							value: ownText(
								'an agent a person signed in for the command line, a key never: it calls a tool as that person, within what they may do and what they '
									+ 'allowed it. It reaches the endpoints that admit agents already; no role or grant changes',
							),
						},
						{
							label: 'Where the data goes',
							value: ownText('what a tool answers is read by the model of that agent, which this installation does not run'),
						},
						...(before.tools.length === 0
							? [{ label: 'Tool', value: ownText('none: what it runs now declares no tool') }]
							: before.tools.map((tool) => ({ label: 'Tool', value: ownText(tool) }))),
						{ label: 'Later', value: ownText('a tool a later deploy adds is served too, without another request of this kind') },
					]
					: [{ label: 'What stays', value: ownText('an agent a person signed in still reaches the endpoints that admit agents') }]),
				{
					label: 'Takes effect',
					value: ownText(
						before.namespaceId === null
							? `with a deploy of ${env} started after it; until then what the last deploy published applies`
							: `once the proxy of the deployment namespace ${before.namespaceId} takes it over, in minutes`,
					),
				},
			],
			...(same ? { warnings: [ownText('It is set so already. Approved, it is only published again')] } : {}),
		}
	},
})
