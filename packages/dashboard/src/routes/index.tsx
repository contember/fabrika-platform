import { createPage, Link } from '@buzola/router'
import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { useEnvironmentStatesAcross } from '../components/app/AppFrame'
import { Icon } from '../components/Icon'
import { InFlight, RecentChanges } from '../components/overview/Activity'
import { Applications } from '../components/overview/Applications'
import { Attention, attentionItems } from '../components/overview/Attention'
import { Blank } from '../components/overview/Blank'
import { Trends } from '../components/overview/Trends'
import { Welcome } from '../components/overview/Welcome'
import { Reading } from '../components/Reading'
import { reloadable } from '../components/Reloadable'
import { Snapshot } from '../components/Snapshot'
import { Status } from '../components/Status'
import { mayOpen } from '../lib/console-access'
import type { EnvironmentState } from '../lib/environment-state'
import {
	answered,
	boundedCount,
	OVERVIEW_ACCESS_REFRESH_MS,
	type OverviewAccess,
	type OverviewData,
	overviewEnvironments,
	type OverviewLoad,
	type OverviewPart,
	overviewWaiting,
	productionHealth,
	READING,
	startOverview,
} from '../lib/overview'
import { consoleSession } from '../lib/session'
import { waitingBreakdown } from '../lib/waiting-decisions'

/**
 * Set by the minute timer just before it reloads, so that load keeps the Access half of the last one (`loadOverview`'s
 * `previous`); every other load, a navigation or the refresh button, reads IAM again.
 */
let timedRefresh = false
let lastAccess: OverviewAccess | null = null
/** Whether the page is on screen: its reload then keeps what it shows until every read answered, instead of emptying it. */
let onScreen = false

export default createPage()
	.loader(async () => {
		const previous = timedRefresh ? lastAccess : null
		timedRefresh = false
		const opening = !onScreen
		const load = startOverview(await consoleSession(), fetch, previous)
		// Kept as soon as IAM answered: another plane's read that hangs must not make the next timed refresh ask IAM again.
		load.subscribe(() => {
			const { access } = load.current()
			// A load that hung since an earlier visit may end after a newer one.
			const newest = lastAccess === null || access.readAt >= lastAccess.readAt
			if (newest && answered(access.keys, access.audit, access.grantRequests)) lastAccess = access
		})
		if (!opening) await load.done
		return { load, opening }
	})
	.route('/')
	.render(reloadable(({ data, invalidate }) => <OverviewPage {...data} refresh={invalidate} />))

/** The overview as its reads answer. */
export function OverviewPage({ load, opening, refresh }: { load: OverviewLoad; opening: boolean; refresh: () => void | Promise<unknown> }) {
	useEffect(() => {
		onScreen = true
		return () => {
			onScreen = false
		}
	}, [])
	return <Overview data={useSyncExternalStore(load.subscribe, load.current)} opening={opening} refresh={refresh} />
}

/** `opening` is the first load of this visit, whose parts arrive one by one. */
export function Overview({ data, opening = false, refresh }: { data: OverviewData; opening?: boolean; refresh: () => void | Promise<unknown> }) {
	useEffect(() => {
		const timer = window.setInterval(() => {
			if (document.visibilityState !== 'visible') return
			timedRefresh = true
			void refresh()
		}, 60_000)
		return () => window.clearInterval(timer)
	}, [data.loadedAt, refresh])
	const notices = readNotices(data)
	// Each environment's data state is read on its own as soon as the environments are known, and shared with the application's page.
	const { apps, fleet } = data
	const envs = useMemo(
		() => overviewEnvironments({ apps, fleet }).map((env) => ({ ...env, publishedRunId: env.published?.runId ?? null })),
		[apps, fleet],
	)
	const states = useEnvironmentStatesAcross(envs)
	// An installation with no application yet leads with its getting-started path; a refused or failed list does not.
	const fresh = apps.data?.items.length === 0
	// The foot is the last to hold a link: everything above it moves it.
	const settled = answered(apps, fleet, data.runs, data.activeRuns, data.issues, data.health, data.access.audit)
		// The welcome above it waits for the namespaces.
		&& (!fresh || answered(data.namespaces))
	return (
		<div className="overview">
			<header className="ov-page-head">
				<div>
					<h1>Overview</h1>
					{/* In the hint's place, so a read that fails moves nothing under it. */}
					{notices.length > 0
						? (
							<p className="ov-read-notices" role="status">
								{notices.slice(0, SHOWN_NOTICES).join(' · ')}
								{notices.length > SHOWN_NOTICES && ` and ${notices.length - SHOWN_NOTICES} more`}. Other sections show their available data.
							</p>
						)
						: (
							<p className="hint">
								{fresh ? 'Set up this installation and put your first application live.' : 'The state of your applications, and what needs you next.'}
							</p>
						)}
				</div>
				<div className="ov-head-actions">
					<Snapshot
						loadedAt={data.loadedAt}
						label="Refresh overview"
						onRefresh={() => {
							// A timer's flag still unspent (its reload merged into one in flight) must not make this one stale.
							timedRefresh = false
							void refresh()
						}}
					/>
					{/* An empty installation gets the welcome's own step; a refused or failed list shows none. */}
					{apps.problem === 'reading' && (
						<span className="btn primary ov-room" aria-hidden="true">
							<Icon name="plus" size={15} />New application
						</span>
					)}
					{(apps.data?.items.length ?? 0) > 0 && (
						<Link to="apps/new" className="btn primary">
							<Icon name="plus" size={15} />New application
						</Link>
					)}
				</div>
			</header>
			{fresh
				? <FreshInstallation data={data} states={states} opening={opening} />
				: (
					<>
						<Readings data={data} />
						<Attention data={data} states={states} opening={opening} />
						<Applications data={data} states={states} />
						<div className="ov-pair">
							<InFlight data={data} />
							<RecentChanges data={data} />
						</div>
						<Trends data={data} />
					</>
				)}
			<footer className={`ov-page-foot${settled ? '' : ' ov-room'}`}>
				<span className="ov-foot-links">
					<Link to="namespaces">
						{data.namespaces.data === null
							? data.namespaces.problem === 'reading' ? 'Reading namespaces…' : 'Namespaces not readable'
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
function FreshInstallation({ data, states, opening }: {
	data: OverviewData
	states: ReadonlyMap<string, EnvironmentState>
	opening: boolean
}) {
	return (
		<>
			{answered(data.namespaces) && <Welcome namespaces={data.namespaces.data} />}
			{attentionItems(data, states).length > 0 && <Attention data={data} states={states} opening={opening} />}
			{(data.activeRuns.data?.items.length ?? 0) > 0 && <InFlight data={data} />}
		</>
	)
}

function unavailableValue(read: OverviewPart<unknown>) {
	return <small>{read.problem === 'reading' ? 'Reading…' : read.problem === 'forbidden' ? 'No access' : 'Unknown'}</small>
}

/** What a tile says under a value it does not have: a blank line while it is being read, else `problem`. */
function unavailableNote(read: OverviewPart<unknown>, problem: string) {
	return read.problem === 'reading' ? <Blank width={20} /> : problem
}

/** Of reads a tile needs together, the one that says why it has no value: one still being read, then one that failed. */
function missingRead(reads: readonly [OverviewPart<unknown>, ...OverviewPart<unknown>[]]): OverviewPart<unknown> {
	return reads.find((read) => read.problem === 'reading') ?? reads.find((read) => read.data === null) ?? reads[0]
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
	// Without IAM's grant requests the count is a lower bound.
	const grantsFailed = data.access.grantRequests.problem === 'unavailable'
	const waitingRead = missingRead([
		data.approvals,
		data.approvalRequests,
		data.approvalPlans,
		...(answered(data.access.grantRequests) ? [] : [READING]),
	])
	const mailRead = missingRead([data.mailHeld, data.mailFailed])
	return (
		<section className={`instrument-cluster readings ov-readings${decides ? ' ov-readings-five' : ''}`} aria-label="Installation at a glance">
			{decides && (
				<Link to="approvals" className="instrument">
					<Reading
						label="Waiting for you"
						value={waiting === null
							? unavailableValue(waitingRead)
							: boundedCount(waiting.total, grantsFailed)}
						note={waiting === null
							? unavailableNote(waitingRead, 'Approvals not readable')
							: grantsFailed
							? 'Access requests not readable'
							: waiting.total === 0
							? 'Nothing waits for your decision'
							: waitingBreakdown(waiting)}
					/>
				</Link>
			)}
			{data.health.data === null
				? (
					<div className="instrument">
						<Reading label="Production incidents" value={unavailableValue(data.health)} note={unavailableNote(data.health, 'HTTP health not readable')} />
					</div>
				)
				: (
					<Link to="operations/health" className="instrument">
						<Reading
							label="Production incidents"
							value={production.monitored === 0 ? <small>Not monitored</small> : production.incidents}
							note={production.monitored === 0
								? 'No visible production environment has a health check'
								: <Status lamp={production.incidents > 0 ? 'stop' : 'ok'}>{production.monitored} visible environments monitored</Status>}
						/>
					</Link>
				)}
			{issues === null
				? (
					<div className="instrument">
						<Reading label="Open errors" value={unavailableValue(data.issues)} note={unavailableNote(data.issues, 'Error data not readable')} />
					</div>
				)
				: (
					<Link to="operations/errors" params={{ window: 'all' }} className="instrument">
						<Reading
							label="Open errors"
							value={issues.summary.open}
							note={
								<Status lamp={issueRegressions > 0 ? 'stop' : 'ok'}>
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
						? unavailableNote(data.activeRuns, 'Deploys not readable')
						: inFlight === 0
						? 'No deploy queued or running'
						: 'Deploys queued or running'}
				/>
			</Link>
			{!mailKnown
				? (
					<div className="instrument">
						<Reading
							label="Mail to review"
							value={data.mailHeld.problem === 'forbidden' && mayOpen(data.caller, 'mail')
								? <small>Scoped access</small>
								: unavailableValue(mailRead)}
							note={mailRead.problem === 'reading'
								? unavailableNote(mailRead, '')
								: data.mailHeld.problem === 'forbidden' || data.mailFailed.problem === 'forbidden'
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

/** Failed reads the header names, so that it stays one line; each section also says that something of its own is missing. */
const SHOWN_NOTICES = 3

function readNotices(data: OverviewData): string[] {
	const reads: [string, OverviewPart<unknown>][] = [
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
		['Credentials', data.access.keys],
		['Access audit', data.access.audit],
		['Access requests', data.access.grantRequests],
	]
	return reads.filter(([, read]) => read.problem === 'unavailable').map(([label]) => `${label} unavailable`)
}
