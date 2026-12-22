import { createPage, Link } from '@buzola/router'
import { useEffect, useMemo, useState } from 'react'
import { useEnvironmentStatesAcross } from '../components/app/AppFrame'
import { Icon } from '../components/Icon'
import { InFlight, RecentChanges } from '../components/overview/Activity'
import { Applications } from '../components/overview/Applications'
import { Attention, attentionItems } from '../components/overview/Attention'
import { Trends } from '../components/overview/Trends'
import { Welcome } from '../components/overview/Welcome'
import { Reading } from '../components/Reading'
import { Status } from '../components/Status'
import { mayOpen } from '../lib/console-access'
import type { EnvironmentState } from '../lib/environment-state'
import {
	boundedCount,
	loadOverview,
	OVERVIEW_ACCESS_REFRESH_MS,
	type OverviewAccess,
	type OverviewData,
	overviewEnvironments,
	type OverviewRead,
	overviewWaiting,
	productionHealth,
} from '../lib/overview'
import { consoleSession } from '../lib/session'
import { waitingBreakdown } from '../lib/waiting-decisions'

/**
 * Set by the minute timer just before it reloads, so that load keeps the Access half of the last one (`loadOverview`'s
 * `previous`); every other load, a navigation or the refresh button, reads IAM again.
 */
let timedRefresh = false
let lastAccess: OverviewAccess | null = null

export default createPage()
	.loader(async () => {
		const previous = timedRefresh ? lastAccess : null
		timedRefresh = false
		const data = await loadOverview(await consoleSession(), fetch, previous)
		lastAccess = data.access
		return data
	})
	.route('/')
	.render(({ data, invalidate }) => <Overview data={data} refresh={invalidate} />)

export function Overview({ data, refresh }: { data: OverviewData; refresh: () => void | Promise<unknown> }) {
	const [refreshing, setRefreshing] = useState(false)
	useEffect(() => {
		setRefreshing(false)
		const timer = window.setInterval(() => {
			if (document.visibilityState !== 'visible') return
			timedRefresh = true
			void refresh()
		}, 60_000)
		return () => window.clearInterval(timer)
	}, [data.loadedAt, refresh])
	const notices = readNotices(data)
	// Each environment's data state is read after the page, on its own, and shared with the application's page.
	const envs = useMemo(() => overviewEnvironments(data).map((env) => ({ ...env, publishedRunId: env.published?.runId ?? null })), [data])
	const states = useEnvironmentStatesAcross(envs)
	// An installation with no application yet leads with its getting-started path; a refused or failed list does not.
	const fresh = data.apps.data?.items.length === 0
	return (
		<div className="overview">
			<header className="ov-page-head">
				<div>
					<h1>Overview</h1>
					<p className="hint">
						{fresh ? 'Set up this installation and put your first application live.' : 'The state of your applications, and what needs you next.'}
					</p>
				</div>
				<div className="ov-head-actions">
					<span className="ov-updated" role="status">
						{refreshing ? 'Refreshing…' : `Snapshot · ${new Date(data.loadedAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`}
					</span>
					<button
						type="button"
						className="btn ghost icon-btn"
						aria-label="Refresh overview"
						disabled={refreshing}
						onClick={() => {
							// A timer's flag still unspent (its reload merged into one in flight) must not make this one stale.
							timedRefresh = false
							setRefreshing(true)
							void refresh()
						}}
					>
						<Icon name="refresh" />
					</button>
					{/* An empty installation gets the welcome's own step; a refused or failed list shows none. */}
					{(data.apps.data?.items.length ?? 0) > 0 && (
						<Link to="apps/new" className="btn primary">
							<Icon name="plus" size={15} />New application
						</Link>
					)}
				</div>
			</header>
			{notices.length > 0 && <p className="ov-read-notices" role="status">{notices.join(' · ')}. Other sections show their available data.</p>}
			{fresh
				? <FreshInstallation data={data} states={states} />
				: (
					<>
						<Readings data={data} />
						<Attention data={data} states={states} />
						<Applications data={data} states={states} />
						<div className="ov-pair">
							<InFlight data={data} />
							<RecentChanges data={data} />
						</div>
						<Trends data={data} />
					</>
				)}
			<footer className="ov-page-foot">
				<span className="ov-foot-links">
					<Link to="namespaces">
						{data.namespaces.data === null
							? 'Namespaces not readable'
							: `${
								data.namespaces.data.items.filter((namespace) => namespace.state === 'ready').length
							} of ${data.namespaces.data.items.length} namespaces ready`}
					</Link>
					{/* The setup's own events (schema reconciled, origins set, a password set) are the audit's, not the first view's. */}
					{fresh && mayOpen(data.caller, 'access/audit') && <Link to="access/audit">Setup activity in the access audit →</Link>}
				</span>
				<span>
					Refreshes every minute while visible, access every {OVERVIEW_ACCESS_REFRESH_MS / 60_000} minutes · Times are local
				</span>
			</footer>
		</div>
	)
}

/**
 * An installation with no application: the getting-started path, and only the panels that hold something. Zero tiles,
 * an empty attention list and an empty in-flight list say nothing yet; a failed namespace or a running deploy still shows.
 */
function FreshInstallation({ data, states }: { data: OverviewData; states: ReadonlyMap<string, EnvironmentState> }) {
	return (
		<>
			<Welcome namespaces={data.namespaces.data} />
			{attentionItems(data, states).length > 0 && <Attention data={data} states={states} />}
			{(data.activeRuns.data?.items.length ?? 0) > 0 && <InFlight data={data} />}
		</>
	)
}

function unavailableValue(read: OverviewRead<unknown>) {
	return <small>{read.problem === 'forbidden' ? 'No access' : 'Unknown'}</small>
}

export function Readings({ data }: { data: OverviewData }) {
	const production = productionHealth(data)
	const issues = data.issues.data
	const inFlight = data.activeRuns.data?.items.length ?? 0
	const held = data.mailHeld.data
	const failed = data.mailFailed.data
	const mailKnown = held !== null && failed !== null
	const issueRegressions = issues?.items.filter((issue) => issue.regressedAt !== null).length ?? 0
	// Decisions lead: they are the one reading that only this person can move. A caller who may decide nothing has no tile.
	const decides = mayOpen(data.caller, 'approvals')
	const waiting = overviewWaiting(data)
	return (
		<section className={`instrument-cluster readings ov-readings${decides ? ' ov-readings-five' : ''}`} aria-label="Installation at a glance">
			{decides && (
				<Link to="approvals" className="instrument">
					<Reading
						label="Waiting for you"
						value={waiting === null
							? unavailableValue([data.approvals, data.approvalRequests, data.approvalPlans].find((read) => read.data === null) ?? data.approvals)
							: waiting.total}
						note={waiting === null
							? 'Approvals not readable'
							: waiting.total === 0
							? 'Nothing waits for your decision'
							: <Status lamp="run">{waitingBreakdown(waiting)}</Status>}
					/>
				</Link>
			)}
			{data.health.data === null
				? (
					<div className="instrument">
						<Reading label="Production incidents" value={unavailableValue(data.health)} note="HTTP health not readable" />
					</div>
				)
				: (
					<Link to="operations/health" className="instrument">
						<Reading
							label="Production incidents"
							value={production.monitored === 0 ? <small>Not monitored</small> : production.incidents}
							note={production.monitored === 0
								? 'No visible production environment has a health check'
								: <Status lamp={production.incidents > 0 ? 'stop' : 'idle'}>{production.monitored} visible environments monitored</Status>}
						/>
					</Link>
				)}
			{issues === null
				? (
					<div className="instrument">
						<Reading label="Open errors" value={unavailableValue(data.issues)} note="Error data not readable" />
					</div>
				)
				: (
					<Link to="operations/errors" params={{ window: 'all' }} className="instrument">
						<Reading
							label="Open errors"
							value={issues.summary.open}
							note={
								<Status lamp={issueRegressions > 0 ? 'stop' : 'idle'}>
									{boundedCount(issueRegressions, issues.nextCursor !== null)}{' '}
									{issueRegressions === 1 && issues.nextCursor === null ? 'regression' : 'regressions'} · visible sources
								</Status>
							}
						/>
					</Link>
				)}
			<Link to="runs" className="instrument">
				<Reading
					label="In flight"
					value={data.activeRuns.data === null ? unavailableValue(data.activeRuns) : boundedCount(inFlight, data.activeRuns.data.nextCursor !== null)}
					note={data.activeRuns.data === null
						? 'Deploys not readable'
						: inFlight === 0
						? 'No deploy queued or running'
						: <Status lamp="run">Deploys queued or running</Status>}
				/>
			</Link>
			{!mailKnown
				? (
					<div className="instrument">
						<Reading
							label="Mail to review"
							value={data.mailHeld.problem === 'forbidden' && mayOpen(data.caller, 'mail')
								? <small>Scoped access</small>
								: unavailableValue(data.mailHeld.data === null ? data.mailHeld : data.mailFailed)}
							note={data.mailHeld.problem === 'forbidden' || data.mailFailed.problem === 'forbidden'
								? mayOpen(data.caller, 'mail') ? <Link to="mail">Choose a sender in Mail</Link> : 'Needs mail access'
								: 'Mail data could not be loaded'}
						/>
					</div>
				)
				: (
					<Link to="mail" className="instrument">
						<Reading
							label="Mail to review"
							value={boundedCount(held.items.length + failed.items.length, held.nextCursor !== null || failed.nextCursor !== null)}
							note={`${boundedCount(held.items.length, held.nextCursor !== null)} held · ${
								boundedCount(failed.items.length, failed.nextCursor !== null)
							} failed to send`}
						/>
					</Link>
				)}
		</section>
	)
}

function readNotices(data: OverviewData): string[] {
	const reads: [string, OverviewRead<unknown>][] = [
		['Applications', data.apps],
		['Environments', data.fleet],
		['Namespaces', data.namespaces],
		['Deploys', data.runs],
		['Active deploys', data.activeRuns],
		['Failed deploys', data.failures],
		['Approvals', data.approvals],
		['Requests', data.approvalRequests],
		['Plans', data.approvalPlans],
		['Health', data.health],
		['Errors', data.issues],
		['Held mail', data.mailHeld],
		['Failed mail', data.mailFailed],
		['Credentials', data.keys],
		['Access audit', data.audit],
	]
	return reads.filter(([, read]) => read.problem === 'unavailable').map(([label]) => `${label} unavailable`)
}
