import { Link } from '@buzola/router'
import { CONTROL_ACTIONS } from '@fabrika/control-contract'
import { useState } from 'react'
import type { FleetEnvironmentDto } from '../../lib/api'
import { mayDo, mayOpen } from '../../lib/console-access'
import { type EnvironmentState, stateLabel, stateLamp, stateNote } from '../../lib/environment-state'
import { fmtAgo, shortSha } from '../../lib/format'
import { openErrors, runtimeHealth } from '../../lib/health'
import {
	answered,
	boundedCount,
	environmentSources,
	isProduction,
	OVERVIEW_APP_LIMIT,
	type OverviewData,
	overviewEnvironments,
} from '../../lib/overview'
import { tableFrame } from '../../lib/table-frame'
import { environmentStateOf } from '../app/AppFrame'
import { FilterGroup } from '../FilterGroup'
import { Chip, Status } from '../Status'
import { Blank } from './Blank'
import { Panel } from './Panel'

/** `states` holds each environment's data state, keyed by `environmentKey` (`useEnvironmentStatesAcross`). */
export function Applications({ data, states, initialFilter = 'all' }: {
	data: OverviewData
	states: ReadonlyMap<string, EnvironmentState>
	initialFilter?: 'all' | 'production'
}) {
	const reading = !answered(data.apps, data.fleet)
	const [productionOnly, setProductionOnly] = useState(initialFilter === 'production')
	const allApps = data.apps.data?.items ?? []
	const apps = allApps.slice(0, OVERVIEW_APP_LIMIT)
	const shownEnvs = overviewEnvironments(data)
	// Control answers every environment at once, so the counts are the installation's and only the rows stop at the cap.
	const allEnvs = data.fleet.data?.items ?? null
	const monitored = allEnvs?.filter((env) => runtimeHealth(environmentSources(data, env.appId, env.env), data.loadedAt).monitored).length ?? 0
	return (
		<Panel
			title="Applications & environments"
			meta={
				<span className="ov-section-note">
					{reading ? 'Reading…' : `${allApps.length} applications${allEnvs === null ? '' : ` · ${allEnvs.length} environments`}`}
				</span>
			}
			aside={
				<FilterGroup
					label="Environment filter"
					options={[{ value: 'all', label: 'All environments' }, { value: 'production', label: 'Production' }]}
					value={productionOnly ? 'production' : 'all'}
					onChange={(value) => setProductionOnly(value === 'production')}
				/>
			}
		>
			<div className="ov-table-scroll sheet" ref={tableFrame}>
				<table className="ov-app-table" aria-label="Applications and environments" aria-busy={reading}>
					<thead>
						<tr>
							<th className="grow">Application / environment</th>
							<th>State</th>
							<th>Runtime health</th>
							<th>Published release</th>
							<th>Errors</th>
						</tr>
					</thead>
					<tbody>
						{reading && Array.from({ length: BLANK_ROWS }, (_, index) => <BlankEnvironment key={index} />)}
						{!reading && apps.map((app) => {
							const envs = shownEnvs.filter((env) => env.appId === app.id)
							if (envs.length === 0) {
								// No environment to show is not a production one either; one that was not read may be.
								if (productionOnly && allEnvs !== null) return null
								return (
									<tr key={app.id} className="row-link">
										<td>
											<Link to="apps/detail" params={{ id: app.id }} className="row-link-target">{app.id}</Link>
										</td>
										<td colSpan={4} className="muted">
											{allEnvs === null ? 'Environments could not be read' : 'No environments configured'}
										</td>
									</tr>
								)
							}
							return envs.filter((env) => !productionOnly || isProduction(env.env)).map((env) => (
								<Environment key={`${app.id}:${env.env}`} env={env} data={data} state={environmentStateOf(states, env)} />
							))
						})}
					</tbody>
				</table>
			</div>
			{!reading && data.apps.problem !== null && (
				<p className="ov-empty">Applications {data.apps.problem === 'forbidden' ? 'are not available with your access' : 'could not be loaded'}.</p>
			)}
			{!reading && productionOnly && allEnvs !== null && shownEnvs.every((env) => !isProduction(env.env)) && (
				<p className="ov-empty">No visible environments named prod or production.</p>
			)}
			<div className={`ov-panel-foot${reading ? ' ov-room' : ''}`}>
				<span>
					{data.health.problem === 'reading'
						? 'Reading monitoring coverage…'
						: data.health.data === null || allEnvs === null
						? 'Monitoring coverage is unknown'
						: `HTTP checks cover ${monitored} of ${allEnvs.length} environments`}
				</span>
				{mayOpen(data.caller, 'fleet') && <Link to="fleet">Owners, sign-ins and backups →</Link>}
				{allApps.length > apps.length && <Link to="apps">All {allApps.length} applications →</Link>}
				{mayOpen(data.caller, 'operations/health') && <Link to="operations/health">View monitoring →</Link>}
			</div>
		</Panel>
	)
}

/** Rows shown while the applications are read; the sections under the table hold no link until then, so they may move. */
const BLANK_ROWS = 4

function BlankEnvironment() {
	return (
		<tr aria-hidden="true">
			<td>
				<div className="ov-app-name">
					<Blank width={18} />
				</div>
				<span className="ov-domain">
					<Blank width={28} />
				</span>
			</td>
			{[12, 12, 8, 7].map((width, index) => (
				<td key={index}>
					<Blank width={width} />
				</td>
			))}
		</tr>
	)
}

/** A cell whose plane has not answered: as tall as its answer, a value over a note. */
function ReadingCell() {
	return (
		<>
			<span className="muted">Reading…</span>
			<small className="ov-cell-note">&nbsp;</small>
		</>
	)
}

function Environment({ env, data, state }: { env: FleetEnvironmentDto; data: OverviewData; state: EnvironmentState }) {
	const sources = environmentSources(data, env.appId, env.env)
	const health = runtimeHealth(sources, data.loadedAt)
	const issues = data.issues.data?.items.filter((issue) => issue.source.appId === env.appId && issue.source.environment === env.env) ?? []
	const errors = openErrors(sources, data.issues.data === null ? null : issues.length)
	const limited = data.issues.data?.nextCursor != null
	const regressions = issues.filter((issue) => issue.regressedAt !== null).length
	const note = stateNote(state)
	// The Errors page narrows to one source; an environment with several has no page of its own errors, so its count is
	// no link (an unfiltered one would list every application's errors).
	const errorFilter = sources?.length === 1 && sources[0] !== undefined ? { window: 'all', source: sources[0].source.id } : null
	const published = env.published
	return (
		<tr className="row-link">
			<td>
				<div className="ov-app-name">
					<Link to="apps/detail" params={{ id: env.appId }} className="row-link-target">{env.appId}</Link>
					<Chip>{env.env}</Chip>
				</div>
				<span className="ov-domain">{env.publicOrigin?.replace(/^https?:\/\//, '') ?? env.domain ?? 'No public address'}</span>
			</td>
			<td>
				{mayDo(data.caller.access, CONTROL_ACTIONS.DATA_READ, { app: env.appId, env: env.env })
					? (
						<Link to="apps/data" params={{ id: env.appId, env: env.env }}>
							<span className="sr-only">{env.appId} / {env.env} data:</span>
							<Status lamp={stateLamp(state)}>{stateLabel(state)}</Status>
						</Link>
					)
					: <Status lamp={stateLamp(state)}>{stateLabel(state)}</Status>}
				{note !== null && <small className="ov-cell-note">{note}</small>}
			</td>
			<td>
				{data.health.problem === 'reading' ? <ReadingCell /> : (
					<>
						<Status lamp={health.lamp}>{health.label}</Status>
						<small className="ov-cell-note">{health.note}</small>
					</>
				)}
			</td>
			<td>
				{published === null ? <span className="muted">Not published</span> : (
					<>
						<Link to="runs/detail" params={{ id: published.runId }} className="ov-release-link">
							<code>{published.commitSha ? shortSha(published.commitSha) : 'Published run'}</code>
						</Link>
						<small className="ov-cell-note">{published.finishedAt ? fmtAgo(published.finishedAt, data.loadedAt) : 'Current publication'}</small>
					</>
				)}
			</td>
			<td>
				{!answered(data.health, data.issues)
					? <span className="muted">Reading…</span>
					: errors.kind === 'unknown'
					? <span className="muted">Unknown</span>
					: errorFilter === null
					? <span>{boundedCount(errors.open, limited)} open</span>
					: <Link to="operations/errors" params={errorFilter}>{boundedCount(errors.open, limited)} open</Link>}
				{answered(data.health, data.issues) && errors.kind === 'count' && regressions > 0 && (
					<small className="ov-cell-note">{regressions} {regressions === 1 ? 'regression' : 'regressions'}</small>
				)}
				{answered(data.health, data.issues) && errors.note !== null && <small className="ov-cell-note">{errors.note}</small>}
			</td>
		</tr>
	)
}
