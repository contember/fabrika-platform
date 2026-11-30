import { createPage, Link } from '@buzola/router'
import { CONTROL_ACTIONS } from '@fabrika/control-contract'
import { OPERATIONS_ACTIONS } from '@fabrika/operations-contract/access'
import type { OperationsSourceHealthDto } from '@fabrika/operations-contract/operator-api'
import { RecentRunsSection } from '../../components/app-detail/RecentRunsSection'
import { AppFrame, loadAppFrame, useEnvironmentStates } from '../../components/app/AppFrame'
import { DeployButton } from '../../components/app/DeployButton'
import { WaitingApprovals } from '../../components/app/WaitingApprovals'
import { RunStatus, Status } from '../../components/Status'
import { EmptyState, Table } from '../../components/Table'
import { api, type AppEnvDto, type RunDto } from '../../lib/api'
import { holdsAtApp, mayDo } from '../../lib/console-access'
import { type EnvironmentState, stateLabel, stateLamp, stateNote } from '../../lib/environment-state'
import { fmtAgo, fmtDate, shortSha } from '../../lib/format'
import { openErrors, runtimeHealth } from '../../lib/health'
import { type OverviewRead, overviewRead, secretGaps } from '../../lib/overview'
import { consoleSession } from '../../lib/session'
import { operationsClient } from '../../operations/client'

// An application's Overview: each environment's state, runtime health, what it runs, its last run and open errors, what
// waits for a decision, and the newest runs. The environment states load one by one after the page, so a slow one blocks
// no row.

const RECENT_RUNS = 5

/** An environment's Operations sources and open errors; `sources` null when the caller may not read them or none answered. */
export interface EnvironmentErrors {
	readonly sources: OperationsSourceHealthDto[] | null
	readonly open: number | null
}

export default createPage()
	.params({ id: 'string' })
	.loader(async ({ params }) => {
		const { access } = await consoleSession()
		const frame = await loadAppFrame(params.id)
		const at = (env: AppEnvDto) => ({ app: params.id, env: env.env })
		const readsRuns = access === null || holdsAtApp(access, CONTROL_ACTIONS.DEPLOY_READ, params.id)
		const decides = access === null || mayDo(access, CONTROL_ACTIONS.ACCESS_APPROVE)
		const readsErrors = access === null || mayDo(access, OPERATIONS_ACTIONS.READ)
		// Secrets need `secret.manage` at the application, as on the console overview, which flags the same gaps.
		const readsSecrets = access === null || holdsAtApp(access, CONTROL_ACTIONS.SECRET_MANAGE, params.id)
		const [runs, approvals, health, secrets, perEnv] = await Promise.all([
			overviewRead(readsRuns, () => api.runs.list({ appId: params.id, limit: RECENT_RUNS })),
			overviewRead(decides, () => api.approvals.list()),
			overviewRead(readsErrors, () => operationsClient.health()),
			overviewRead(readsSecrets, () => api.apps.secrets.list({ appId: params.id }).then((list) => list.items)),
			Promise.all(frame.envs.map(async (env) => {
				const [published, last] = await Promise.all([
					publishedRun(env),
					overviewRead(access === null || mayDo(access, CONTROL_ACTIONS.DEPLOY_READ, at(env)), async () => {
						const page = await api.runs.list({ appId: params.id, env: env.env, limit: 1 })
						return page.items[0] ?? null
					}),
				])
				return { env: env.env, published, last }
			})),
		])
		const errors = await Promise.all(frame.envs.map(async (env): Promise<readonly [string, EnvironmentErrors]> => {
			if (health.data === null || (access !== null && !mayDo(access, OPERATIONS_ACTIONS.READ, at(env)))) return [env.env, { sources: null, open: null }]
			// The enabled sources, as the console overview counts them.
			const sources = health.data.sources.filter((source) =>
				source.source.appId === params.id && source.source.environment === env.env && source.source.enabled
			)
			const counts = await Promise.all(
				sources.map((source) =>
					overviewRead(true, () => operationsClient.issues({ sourceId: source.source.id, status: 'open', window: 'all', limit: 1 }))
				),
			)
			const open = counts.every((read) => read.data !== null) ? counts.reduce((sum, read) => sum + (read.data?.summary.open ?? 0), 0) : null
			return [env.env, { sources, open }]
		}))
		return {
			...frame,
			runs,
			waiting: approvals.data?.items.filter((approval) => approval.run.appId === params.id) ?? [],
			perEnv: new Map(perEnv.map((entry) => [entry.env, entry])),
			errors: new Map(errors),
			secretGaps: secrets.data === null ? null : secretGaps(frame.envs, secrets.data),
			secretsUnavailable: secrets.problem === 'unavailable',
			loadedAt: Date.now(),
		}
	})
	.route('/apps/:id')
	.render(({ data }) => {
		const { app, envs, runs, waiting, perEnv, errors } = data
		const states = useEnvironmentStates(envs)
		return (
			<AppFrame app={app} envs={envs} tab="overview" states={states}>
				<section>
					<div className="section-head">
						<h2>Environments</h2>
					</div>
					<Table
						colSpan={7}
						isEmpty={envs.length === 0}
						empty={
							<EmptyState
								icon="bay"
								title="No environments yet"
								body={
									<>
										Add one in <Link to="apps/settings" params={{ id: app.id }}>Settings</Link> to give this application an address.
									</>
								}
							/>
						}
						head={
							<tr>
								<th>Environment</th>
								<th className="grow">State</th>
								<th>Runtime health</th>
								<th>Running</th>
								<th>Last run</th>
								<th>Errors</th>
								<th aria-label="Actions" />
							</tr>
						}
					>
						{envs.map((env) => (
							<EnvironmentRow
								key={env.env}
								env={env}
								state={states.get(env.env) ?? { kind: 'reading' }}
								published={perEnv.get(env.env)?.published ?? null}
								last={perEnv.get(env.env)?.last ?? { data: null, problem: 'unavailable' }}
								errors={errors.get(env.env) ?? { sources: null, open: null }}
								missingSecrets={data.secretGaps?.get(env.env) ?? []}
								secretsUnavailable={data.secretsUnavailable}
								loadedAt={data.loadedAt}
							/>
						))}
					</Table>
				</section>
				{waiting.length > 0 && <WaitingApprovals waiting={waiting} />}
				{runs.data !== null && <RecentRunsSection appId={app.id} runs={runs.data.items} />}
			</AppFrame>
		)
	})

/** The run an environment publishes, by its id: never a guess from the newest run. */
async function publishedRun(env: AppEnvDto): Promise<RunDto | null> {
	if (env.publishedRunId === null) return null
	return api.runs.get({ runId: env.publishedRunId }).catch(() => null)
}

/**
 * One environment's row. A deploy waiting for a decision is listed once, in "Waiting for a decision" below the table,
 * not here again; a missing secret has no other place on the page, so its row names it.
 */
export function EnvironmentRow({ env, state, published, last, errors, missingSecrets, secretsUnavailable, loadedAt }: {
	env: AppEnvDto
	state: EnvironmentState
	published: RunDto | null
	last: OverviewRead<RunDto | null>
	errors: EnvironmentErrors
	missingSecrets: readonly string[]
	secretsUnavailable: boolean
	loadedAt: number
}) {
	const health = runtimeHealth(errors.sources, loadedAt)
	const shown = openErrors(errors.sources, errors.open)
	const [only] = errors.sources ?? []
	// The Errors page narrows to one source; an environment with several has no page of its own errors.
	const errorFilter = errors.sources?.length === 1 && only !== undefined ? { window: 'all', source: only.source.id } : null
	return (
		<tr>
			<td>
				<div className="cell-stack">
					<strong>{env.env}</strong>
					<span className="muted small">{env.publicOrigin?.replace(/^https?:\/\//, '') ?? env.domain ?? 'No public address'}</span>
				</div>
			</td>
			<td>
				<div className="cell-stack">
					<Status lamp={stateLamp(state)}>{stateLabel(state)}</Status>
					<StateCause appId={env.appId} env={env.env} state={state} />
					{missingSecrets.length > 0 && (
						<span className="small">
							{missingSecrets.length === 1 ? 'Secret' : 'Secrets'} <code>{missingSecrets.join(', ')}</code> missing here, set on another environment.{' '}
							<Link to="apps/secrets" params={{ id: env.appId }}>Set secrets</Link>
						</span>
					)}
					{secretsUnavailable && <span className="small muted">Missing secrets could not be checked.</span>}
				</div>
			</td>
			<td>
				<div className="cell-stack">
					<Status lamp={health.lamp}>{health.label}</Status>
					<span className="muted small">{health.note}</span>
				</div>
			</td>
			<td>
				{env.publishedRunId === null ? <span className="muted">Not published</span> : (
					<div className="cell-stack">
						<Link to="runs/detail" params={{ id: env.publishedRunId }}>
							<code>{published === null ? 'Published run' : shortSha(published.commitSha)}</code>
						</Link>
						{published?.finishedAt != null && <span className="muted small">{fmtAgo(published.finishedAt)}</span>}
					</div>
				)}
			</td>
			<td>
				{last.data === null
					? <span className="muted">{last.problem === null ? 'None' : 'Unknown'}</span>
					: (
						<div className="cell-stack">
							<Link to="runs/detail" params={{ id: last.data.id }}>
								<RunStatus status={last.data.status} />
							</Link>
							<span className="muted small" title={fmtDate(last.data.createdAt)}>{fmtAgo(last.data.createdAt)}</span>
						</div>
					)}
			</td>
			<td>
				<div className="cell-stack">
					{shown.kind === 'unknown'
						? <span className="muted">Unknown</span>
						: shown.open === 0
						? <span className="muted">0 open</span>
						: errorFilter === null
						? <span>{shown.open} open</span>
						: <Link to="operations/errors" params={errorFilter}>{shown.open} open</Link>}
					{shown.note !== null && <span className="muted small">{shown.note}</span>}
				</div>
			</td>
			<td>
				<DeployButton appId={env.appId} env={env.env} />
			</td>
		</tr>
	)
}

/** One line under the lamp naming why it is not green, with the tab that acts on it. */
function StateCause({ appId, env, state }: { appId: string; env: string; state: EnvironmentState }) {
	switch (state.kind) {
		case 'operation':
			return (
				<span className="small">
					{state.operation.state === 'running' ? 'Started' : 'Failed'} {fmtAgo(state.operation.updatedAt)} at step {state.operation.step}.{' '}
					<Link to="apps/data" params={{ id: appId, env }}>Open Data to recover</Link>
				</span>
			)
		case 'boot-failure':
			return (
				<span className="small">
					The application failed to boot. <Link to="apps/data" params={{ id: appId, env }}>Open Data</Link>
				</span>
			)
		case 'mode':
			return (
				<span className="small">
					Maintenance is on. <Link to="apps/data" params={{ id: appId, env }}>Open Data</Link>
				</span>
			)
		case 'suspended':
			return <span className="small muted">Control took it offline {fmtAgo(state.at)}.</span>
		default: {
			const note = stateNote(state)
			return note === null ? null : (
				<span className="small muted">
					{note}. <Link to="apps/data" params={{ id: appId, env }}>Open Data</Link>
				</span>
			)
		}
	}
}
