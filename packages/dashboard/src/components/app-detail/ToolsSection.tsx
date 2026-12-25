import { CONTROL_ACTIONS, type EnvironmentMcpMode } from '@fabrika/control-contract'
import { useState } from 'react'
import { surfaceNotes } from '../../lib/access-changes'
import { api, type AppEnvDto } from '../../lib/api'
import { holdsGlobally } from '../../lib/console-access'
import { useConsoleAccess } from '../../lib/console-caller'
import { ConfirmDialog } from '../ConfirmDialog'
import { Words } from '../Words'

/**
 * Whether an environment serves its application's MCP tools (ADR-0109), and to whom. The application declares them and
 * its approval admits them; this is the installation's own decision, because a tool's answer reaches a model it does not
 * run. Absent for an application without a tool whose environment serves none.
 */
export function ToolsSection({ env, onDone }: { env: AppEnvDto; onDone: () => void }) {
	const access = useConsoleAccess()
	const [confirming, setConfirming] = useState<EnvironmentMcpMode | null>(null)
	const [warning, setWarning] = useState<string | null>(null)
	const tools = env.surface.flatMap((endpoint) => surfaceNotes(endpoint).filter((note) => note.topic === 'tool').map((note) => ({ endpoint, note })))
	const mode = env.mcp ?? 'off'
	if (tools.length === 0 && mode === 'off' && warning === null) return null
	const decides = access === null || holdsGlobally(access, CONTROL_ACTIONS.ACCESS_APPROVE)
	// The address people sign in at, which an agent signs in at too. A `dev` environment has one for each workspace instead.
	const origin = env.kind === 'dev' ? null : env.publicOrigin
	const next: EnvironmentMcpMode = mode === 'off' ? 'cli' : 'off'

	async function set(mcp: EnvironmentMcpMode) {
		try {
			const changed = await api.apps.environments.setMcp({ appId: env.appId, env: env.env, mcp })
			setWarning(changed.warning ?? null)
		} finally {
			// Also after a failure: the setting may be stored and only the proxy's republish failed, which Control repeats.
			onDone()
		}
	}

	return (
		<section>
			<div className="section-head">
				<h2>Tools for AI agents</h2>
				<span className="spacer" />
				{decides && (
					<button type="button" className="small" onClick={() => setConfirming(next)}>
						{next === 'cli' ? 'Serve tools' : 'Stop serving tools'}
						<span className="sr-only">{` on ${env.env}`}</span>
					</button>
				)}
			</div>
			<p className="section-note">
				{mode === 'off'
					? `${env.env} is set to serve no tools. An agent a person signed in still reaches the endpoints that admit agents.`
					: (
						<>
							{env.env} is set to serve these to an agent a person signed in{origin === null ? '' : ', at '}
							{origin !== null && <code>{origin}/mcp</code>}. It calls them as that person and within what they allowed it.
							{env.kind === 'standard' && origin === null && ' An agent can sign in once the environment has a public origin.'}
							{env.kind === 'dev' && (
								<>
									{' '}Each workspace serves them at its own address, under <code>/mcp</code>.
								</>
							)}
						</>
					)}
				{/* Without a namespace proxy the setting is part of what a deploy publishes, and Control does not know what the last one had. */}
				{env.namespaceId === null && ` A change takes effect with the next deploy of ${env.env}; until then what the last deploy published applies.`}
				{!decides && ' A person with access.approve for the whole installation changes this.'}
			</p>
			{warning !== null && <p className="error-text" role="alert">{warning}</p>}
			{tools.length > 0 && (
				<ul className="tool-list">
					{tools.map(({ endpoint, note }) => (
						<li key={endpoint.id}>
							<code>{endpoint.id}</code>: <Words text={note.text} />
						</li>
					))}
				</ul>
			)}
			{confirming !== null && (
				<ConfirmDialog
					title={confirming === 'cli' ? `Serve tools on ${env.env}` : `Stop serving tools on ${env.env}`}
					confirmLabel={confirming === 'cli' ? 'Serve tools' : 'Stop serving tools'}
					tone={confirming === 'cli' ? 'primary' : 'danger'}
					body={<ToolsConsequences env={env} mcp={confirming} />}
					onConfirm={() => set(confirming)}
					onClose={() => setConfirming(null)}
				/>
			)}
		</section>
	)
}

/** What the change does and when, read before it happens. */
export function ToolsConsequences({ env, mcp }: { env: Pick<AppEnvDto, 'env' | 'namespaceId'>; mcp: EnvironmentMcpMode }) {
	return (
		<>
			{mcp === 'cli'
				? (
					<>
						<p>
							What a tool answers goes to the AI model the person's agent uses. This installation does not run that model and does not know which one it is.
						</p>
						<p>Each person still approves their own agent, and it gets no more than they may see.</p>
					</>
				)
				: (
					<p>
						Agents lose the tools. An agent keeps the access to the application's endpoints its person allowed; the person ends it on their account page.
					</p>
				)}
			<p>
				{env.namespaceId === null
					? `The change takes effect with the next deploy of ${env.env}.`
					: 'The change takes effect once the updated proxy runs, in a few minutes.'}
			</p>
		</>
	)
}
