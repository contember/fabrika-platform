import { createPage, Link, useNavigate } from '@buzola/router'
import { useState } from 'react'
import { BuildConfigSection } from '../../components/app-detail/BuildConfigSection'
import { EnvironmentsSection } from '../../components/app-detail/EnvironmentsSection'
import { OwnerSection } from '../../components/app-detail/OwnerSection'
import { hasRemovalReport, type RemovalOutcome, RemovalReport } from '../../components/app-detail/RemovalReport'
import { AppFrame, loadAppFrame, useEnvironmentStates } from '../../components/app/AppFrame'
import { ConfirmDialog } from '../../components/ConfirmDialog'
import { Icon } from '../../components/Icon'
import { reloadable } from '../../components/Reloadable'
import { api, ApiError, type AppEnvDto, type DeploymentNamespaceDto } from '../../lib/api'
import { fmtDate } from '../../lib/format'
import { consoleSession } from '../../lib/session'

// How an application is built and where its environments run. Only this tab reads the namespaces, which an
// application's own manager may not list: the environment form's placement picker needs them.

export default createPage()
	.params({ id: 'string' })
	.loader(async ({ params }) => {
		const [frame, namespaces, installation, session] = await Promise.all([
			loadAppFrame(params.id),
			api.namespaces.list().then((list) => list.items, refusedAsNone),
			api.installation(),
			consoleSession(),
		])
		const deployed = new Map(
			await Promise.all(frame.envs.map(async (env): Promise<[string, boolean | null]> => [env.env, await deployedOnce(params.id, env.env)])),
		)
		return { ...frame, namespaces, deployed, providerId: installation.provider, viewer: session.principal, readsPeople: session.iam !== false }
	})
	.route('/apps/:id/settings')
	.render(reloadable(({ data, invalidate }) => {
		const { app, envs, deployed, namespaces, providerId, viewer, readsPeople } = data
		const states = useEnvironmentStates(envs)
		const [confirming, setConfirming] = useState(false)
		const [deleted, setDeleted] = useState<RemovalOutcome | null>(null)
		const navigate = useNavigate()

		async function deleteApp() {
			const outcome = await api.apps.delete({ appId: app.id })
			// What the provider deleted and left is said here, where the person deleted it; otherwise on to the list.
			if (hasRemovalReport(outcome)) setDeleted(outcome)
			else navigate('apps')
		}

		if (deleted !== null) {
			return (
				<AppFrame app={app} envs={envs} tab="settings" states={states}>
					<AppDeleted appId={app.id} outcome={deleted} />
				</AppFrame>
			)
		}

		return (
			<AppFrame app={app} envs={envs} tab="settings" states={states}>
				<EnvironmentsSection appId={app.id} envs={envs} deployed={deployed} namespaces={namespaces} providerId={providerId} onDone={invalidate} />
				<OwnerSection app={app} viewer={viewer} readsPeople={readsPeople} onDone={invalidate} />
				<BuildConfigSection app={app} providerId={providerId} onDone={invalidate} />
				<section>
					<div className="section-head">
						<h2>Work locally with the builder</h2>
					</div>
					<p>
						Open your checkout of <code>{app.repoUrl}</code>. Run <code>fabrika builder init --url={location.origin}</code> for a new builder project, or
						{' '}
						<code>fabrika builder connect --url={location.origin}</code> to connect an existing one, and select <strong>{app.id}</strong> during approval.
						{' '}
						<Link to="builder/authorize">Connection instructions and your builder keys</Link>
					</p>
				</section>
				<p className="muted small">Registered {fmtDate(app.createdAt)}.</p>
				<div className="danger-zone">
					<div className="danger-zone-copy">
						<strong>Delete this app</strong>
						Removes its environments, secrets, variables and deploy history. What runs at the hosting keeps running until you remove it there.
					</div>
					<span className="spacer" />
					<button type="button" className="danger" onClick={() => setConfirming(true)}>
						<Icon name="trash" size={14} />
						Delete app
					</button>
				</div>
				{confirming && (
					<ConfirmDialog
						title="Delete app"
						confirmLabel="Delete app"
						body={<DeleteAppConsequences appId={app.id} envs={envs} />}
						onConfirm={deleteApp}
						onClose={() => setConfirming(false)}
					/>
				)}
			</AppFrame>
		)
	}))

/** A deleted application's page, once Control answered what the provider deleted and left for it. */
export function AppDeleted({ appId, outcome }: { appId: string; outcome: RemovalOutcome }) {
	return (
		<RemovalReport
			subject={
				<>
					app <strong>{appId}</strong>
				</>
			}
			outcome={outcome}
		>
			<p>
				<Link to="apps">Back to applications</Link>
			</p>
		</RemovalReport>
	)
}

/** Whether an environment has a succeeded deploy, which fixes its placement; null when its runs cannot be read. */
function deployedOnce(appId: string, env: string): Promise<boolean | null> {
	return api.runs.list({ appId, env, statuses: ['succeeded'], limit: 1 }).then((page) => page.items.length > 0, () => null)
}

/** What deleting an application removes and what it leaves, read before it happens (`DeleteEnvironmentConsequences`). */
export function DeleteAppConsequences({ appId, envs }: { appId: string; envs: readonly Pick<AppEnvDto, 'env' | 'namespaceId'>[] }) {
	const routed = envs.some((env) => env.namespaceId !== null)
	return (
		<>
			<p>
				Delete app <strong>{appId}</strong>?
			</p>
			<p>Goes:</p>
			<ul>
				{routed && <li>its routes: its domains no longer reach it through the platform;</li>}
				<li>
					{envs.length === 0
						? 'its registration'
						: `its environments (${
							envs.map((env) => env.env).join(', ')
						}), their settings, keys, credentials and lists of backups (the backup files stay in storage)`};
				</li>
				<li>its secrets and variables: the console can no longer reach them, and a value the hosting keeps stays there;</li>
				<li>its deploy history.</li>
			</ul>
			<p>Stays:</p>
			<ul>
				<li>what runs at the hosting, and its data: it keeps running{routed ? ', unreachable through the platform,' : ''} until you remove it there;</li>
				<li>each environment's approval rules: an app registered again as {appId} starts with them.</li>
			</ul>
		</>
	)
}

/** Listing namespaces needs `namespace.manage` globally; Control's refusal leaves the placement picker empty, an outage throws. */
function refusedAsNone(cause: unknown): DeploymentNamespaceDto[] {
	if (cause instanceof ApiError && (cause.httpStatus === 403 || cause.httpStatus === 404)) return []
	throw cause
}
