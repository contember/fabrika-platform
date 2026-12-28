import { Link } from '@buzola/router'
import { CONTROL_ACTIONS, type EnvironmentMcpMode } from '@fabrika/control-contract'
import { useState } from 'react'
import { surfaceNotes } from '../../lib/access-changes'
import { api, type AppEnvDto, type DeploymentNamespaceDto } from '../../lib/api'
import { holdsGlobally } from '../../lib/console-access'
import { useConsoleAccess } from '../../lib/console-caller'
import { ConfirmDialog } from '../ConfirmDialog'
import { Words } from '../Words'

/**
 * Whether an environment serves its application's MCP tools (ADR-0109), and to whom. The application declares them and
 * its approval admits them; this is the installation's own decision, because a tool's answer reaches a model it does not
 * run. Absent for an application without a tool whose environment serves none. `namespace` is the one that routes the
 * environment, `null` where none does or the caller may not read it.
 */
export function ToolsSection({ env, namespace, onDone }: { env: AppEnvDto; namespace: DeploymentNamespaceDto | null; onDone: () => void }) {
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
	const proxyServesNone = namespace?.servesTools === false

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
				{decides && !(proxyServesNone && next === 'cli') && (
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
				{env.namespaceId === null
					&& ` A change takes effect with a deploy of ${env.env} started after it; until then what the last deploy published applies.`}
				{!decides && ' A person with access.approve for the whole installation changes this.'}
			</p>
			{namespace !== null && <ProxyNote env={env.env} mode={mode} namespace={namespace} />}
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

/** What keeps the namespace proxy from serving what the setting says: its release, or a change it has not taken. */
function ProxyNote({ env, mode, namespace }: { env: string; mode: EnvironmentMcpMode; namespace: DeploymentNamespaceDto }) {
	const link = <Link to="namespaces/detail" params={{ id: namespace.id }}>{namespace.id}</Link>
	if (namespace.servesTools === false) {
		return (
			<p className="section-note">
				The proxy of {link} is of a release that serves no tools{mode === 'off' ? '' : `, so ${env} serves none`}. Pin the namespace to a newer one first.
			</p>
		)
	}
	if (namespace.state === 'ready') return null
	return (
		<p className="section-note" role="status">
			The proxy of {link} has not taken the last change: the namespace is{' '}
			{namespace.state}. Until it is ready, the proxy may serve what it served before.
		</p>
	)
}

/** What the change does and when, read before it happens. */
export function ToolsConsequences({ env, mcp }: { env: Pick<AppEnvDto, 'env' | 'namespaceId' | 'protected'>; mcp: EnvironmentMcpMode }) {
	return (
		<>
			{mcp === 'cli'
				? (
					<>
						<p>
							What a tool answers goes to the AI model the person's agent uses. This installation does not run that model and does not know which one it is.
						</p>
						<p>Each person still approves their own agent, and it gets no more than they may see.</p>
						<p>
							{env.protected
								? `A later version may add tools or change them. ${env.env} is protected, so a person approves each such change first, unless its approval rules let it through.`
								: `A later version may add tools or change them without asking: ${env.env} is not protected.`}
						</p>
					</>
				)
				: (
					<p>
						Agents lose the tools. An agent keeps the access to the application's endpoints its person allowed; the person ends it on their account page.
					</p>
				)}
			<p>
				{env.namespaceId === null
					? `The change takes effect with a deploy of ${env.env} started after it. One that is under way may still publish the setting as it is now.`
					: 'The change takes effect once the updated proxy runs, in a few minutes.'}
			</p>
		</>
	)
}
