import { createPage, Link } from '@buzola/router'
import { appEnvironmentId } from '@fabrika/auth-core'
import { AccessMapSection } from '../../components/app-detail/AccessMapSection'
import { AdminAccessSection } from '../../components/app-detail/AdminAccessSection'
import { DeviationsSection } from '../../components/app-detail/DeviationsSection'
import { SurfaceSection } from '../../components/app-detail/SurfaceSection'
import { ToolsSection } from '../../components/app-detail/ToolsSection'
import { AppFrame, loadAppFrame, useEnvironmentStates } from '../../components/app/AppFrame'
import { reloadable } from '../../components/Reloadable'
import { EmptyState } from '../../components/Table'
import { api } from '../../lib/api'
import { refusedAsNone } from '../../lib/namespaces'
import { readRoleHolders, roleHoldersTarget } from '../../lib/role-holders'
import { readSelfAdmin } from '../../lib/self-admin'
import { consoleSession } from '../../lib/session'

export default createPage()
	.params({ id: 'string', env: 'string' })
	.loader(async ({ params }) => {
		const [frame, session] = await Promise.all([loadAppFrame(params.id), consoleSession()])
		const peopleApps = session.peopleApps ?? []
		const envs = frame.envs.map((env) => env.env)
		// One IAM read per environment opened, which IAM records.
		const counted = roleHoldersTarget({ appId: params.id, env: params.env, envs, iam: session.iam, peopleApps })
		const opened = frame.envs.find((env) => env.env === params.env)
		const publishedRunId = opened?.publishedRunId ?? null
		const namespaceId = opened?.namespaceId ?? null
		const [selfAdmin, holders, published, namespaces] = await Promise.all([
			readSelfAdmin(params.id, envs, session),
			counted === null ? null : readRoleHolders(counted),
			// Names the deploy by its commit; a caller who may not read runs gets the link alone.
			publishedRunId === null ? null : api.runs.get({ runId: publishedRunId }).catch(() => null),
			// Whether the proxy that serves the environment's MCP tools has taken the setting.
			namespaceId === null ? [] : api.namespaces.list().then((response) => response.items, refusedAsNone),
		])
		return { ...frame, selfAdmin, peopleApps, holders, published, namespace: namespaces.find((namespace) => namespace.id === namespaceId) ?? null }
	})
	.route('/apps/:id/access/:env')
	.render(reloadable(({ data, params, invalidate }) => {
		const { app, envs, selfAdmin, peopleApps, holders, published, namespace } = data
		const states = useEnvironmentStates(envs)
		const env = envs.find((candidate) => candidate.env === params.env)
		return (
			<AppFrame app={app} envs={envs} tab="access" states={states}>
				<div className="toolbar">
					<div className="filter-group" role="group" aria-label="Environment">
						{envs.map((candidate) => (
							<Link
								key={candidate.env}
								to="apps/access"
								params={{ id: app.id, env: candidate.env }}
								className="filter-option"
								aria-current={candidate.env === params.env ? 'page' : undefined}
							>
								{candidate.env}
							</Link>
						))}
					</div>
				</div>
				{env === undefined
					? envs.length === 0
						? <EmptyState icon="shield" title="No environments" body="An environment's endpoints and roles appear here once it is added and deployed." />
						: <EmptyState icon="shield" title={`No environment ${params.env}`} body="Choose one of the application's environments above." />
					: (
						<>
							<SurfaceSection env={env} published={published?.id === env.publishedRunId ? published : null} />
							<ToolsSection key={env.env} env={env} namespace={namespace} onDone={invalidate} />
							<AccessMapSection env={env} people={peopleApps.includes(appEnvironmentId(env.appId, env.env))} holders={holders} />
							<DeviationsSection env={env} />
						</>
					)}
				<AdminAccessSection state={selfAdmin} onDone={invalidate} />
			</AppFrame>
		)
	}))
