// Who an environment serves its MCP tools to, as a request (ADR-0109 §1, ADR-0083 §8): an agent prepares it, and the
// same person decides it who would set it in the console. It executes through the console's own use case as them.

import { CONTROL_ACTIONS, ENVIRONMENT_MCP_MODES } from '@fabrika/control-contract'
import { z } from 'zod'
import { ControlApiError, fail } from '../../../api/domain'
import { requireToolsServed, setAppEnvMcpUseCase } from '../../../api/registry/mcp'
import { appEnvMcp, type AppEnvRow } from '../../../db'
import { workspacePublication } from '../../../dev/sandbox-keys'
import { appScope } from '../../../iam'
import { type AccessSnapshot, approvedSnapshot } from '../../snapshot'
import { snapshotSurface } from '../../surface'
import { requestKind, type RequestKindContext } from '../kind'
import { appIdField, envField, outcomeOf, ownText, registryContext } from './shared'

const setToolsInput = z.object({ appId: appIdField, env: envField, mcp: z.enum(ENVIRONMENT_MCP_MODES) })

const toolsBefore = z.object({
	/** With the generation, which environment the person saw: one created anew under the name is another. */
	createdAt: z.number(),
	generation: z.number(),
	mcp: z.enum(ENVIRONMENT_MCP_MODES),
	/** The deployment namespace whose proxy serves them; null where a deploy carries the setting. */
	namespaceId: z.string().nullable(),
	protected: z.boolean(),
	/** The tools the contract now in force declares, each in the words of the access page. Of a dev environment: each workspace's own. */
	tools: z.array(z.string()),
	/** Served through its workspaces, each by the contract of its own version. */
	dev: z.boolean(),
})

const toolsIn = (snapshot: AccessSnapshot): string[] =>
	snapshotSurface(snapshot).flatMap(({ id, noteFacts = [] }) =>
		noteFacts.filter(({ topic }) => topic === 'tool').map(({ text }) => `\`${id}\`: ${text}`)
	)

async function toolsOf(c: RequestKindContext, row: AppEnvRow): Promise<string[]> {
	if (row.kind !== 'dev') return toolsIn(approvedSnapshot(row).snapshot)
	const tools: string[] = []
	for (const sandbox of await c.repositories.devSandboxes.listByEnvironment(row.app_id, row.env)) {
		try {
			const publication = await workspacePublication(c.repositories, sandbox)
			if (publication !== null) tools.push(...toolsIn(publication.snapshot).map((tool) => `workspace ${sandbox.workspace_id}, ${tool}`))
		} catch {
			// The proxy leaves such a workspace out too (`routedSandboxes`), and stopping must not wait for it.
			tools.push(`workspace ${sandbox.workspace_id}: what it declares cannot be read, so it is not served`)
		}
	}
	return tools
}

/** What the change does not reach yet, since the setting is stored apart from what is served. */
const publishedBy = (env: string): string =>
	`a deploy of ${env} publishes the setting: one started after the approval, or one that waits for its own approval now. `
	+ 'Until then the proxy serves what the last deploy published'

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
			protected: row.protected === 1,
			tools: await toolsOf(c, row),
			dev: row.kind === 'dev',
		}
	},
	execute: (c, input, execution, { createdAt, generation, mcp }) =>
		outcomeOf(async () => {
			const { warning } = await setAppEnvMcpUseCase(registryContext(c, execution), input, { createdAt, generation, mcp, lease: execution.lease })
			return { ...input, ...(warning === undefined ? {} : { warning }) }
		}),
	follow: async (c, input, _execution, before) => {
		const row = await c.repositories.registry.getAppEnv(input.appId, input.env)
		if (row === null || row.created_at !== before.createdAt || appEnvMcp(row) !== input.mcp) {
			return { state: 'failed', error: 'the setting is not stored: it was not written, or a later change replaced it; ask again if it is still needed' }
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
		const tools = before.tools.length === 0
			? [{
				label: 'Tool',
				value: ownText(
					before.dev ? 'none: no workspace of it declared one when this was asked' : 'none: no version deployed when this was asked declares one',
				),
			}]
			: before.tools.map((tool) => ({ label: 'Tool', value: ownText(tool) }))
		return {
			summary,
			facts: [
				{ label: 'Set when asked', value: ownText(before.mcp === 'cli' ? 'to serve them' : 'to serve none') },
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
						...tools,
						...((before.protected && !before.dev) || before.tools.length === 0 ? [] : [{
							label: 'Who checked them',
							value: ownText('nobody had to: a version deployed here, and how its tools are described, waits for no approval'),
						}]),
						{
							label: 'Later',
							value: ownText(
								before.dev
									? 'every workspace, also one made later, serves the tools of its own version, added and changed without asking'
									: before.protected
									? `a later version may add tools or change them. ${env} is protected, so a person approves each such change first, unless its approval modes let it through`
									: `a later version may add tools or change them without asking: ${env} is not protected`,
							),
						},
					]
					: [...tools, { label: 'What stays', value: ownText('an agent a person signed in still reaches the endpoints that admit agents') }]),
				{
					label: 'Takes effect',
					value: ownText(
						before.namespaceId === null
							? publishedBy(env)
							: `once the proxy of the deployment namespace ${before.namespaceId} takes it over, in minutes; until then it serves what it did`,
					),
				},
			],
			...(same
				? {
					warnings: [ownText(
						before.namespaceId === null
							? `It was set so already when this was asked, and approving changes nothing: only a deploy of ${env} brings what is served in line`
							: 'It was set so already when this was asked. Approved, the proxy is published again, which helps where it did not take the setting over',
					)],
				}
				: {}),
		}
	},
})
