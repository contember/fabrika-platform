import { Link } from '@buzola/router'
import { type ReactNode } from 'react'
import { auditActorLabel } from '../../access/lib/audit-actors'
import { auditActionLabel, auditSubject, resourceTypeLabel } from '../../access/lib/audit-labels'
import { mayOpen } from '../../lib/console-access'
import { fmtAgo, fmtDuration, shortRef, shortSha } from '../../lib/format'
import { answered, boundedCount, OVERVIEW_CHANGE_LIMIT, type OverviewData } from '../../lib/overview'
import { Icon, type IconName } from '../Icon'
import { Chip, RunStatus } from '../Status'
import { Blank } from './Blank'
import { Panel } from './Panel'

const ACTIVE_RUN_LIMIT = 6

export function InFlight({ data }: { data: OverviewData }) {
	// A deploy that waits for approval is listed in "Needs attention" and counted on the In flight tile, not here again.
	// Nothing here is a link before the applications above are known: their table moves it.
	const reading = !answered(data.activeRuns, data.apps, data.fleet)
	const runs = reading ? [] : data.activeRuns.data?.items ?? []
	return (
		<Panel
			title="In flight"
			meta={
				<span className="ov-count">
					{reading ? '–' : data.activeRuns.data === null ? 'Unknown' : boundedCount(runs.length, data.activeRuns.data.nextCursor !== null)}
				</span>
			}
		>
			{runs.length > 0 && (
				<div className="sheet">
					{runs.slice(0, ACTIVE_RUN_LIMIT).map((run) => (
						<div className="ov-deploy" key={run.id}>
							<div className="ov-deploy-title">
								<strong>{run.appId}</strong>
								<Chip>{run.env}</Chip>
								<span className="spacer" />
								<RunStatus status={run.status} />
							</div>
							<div className="ov-deploy-ref">
								<Icon name="branch" size={14} />
								<span className="truncate">{shortRef(run.ref)}</span>
								{run.commitSha && <code>{shortSha(run.commitSha)}</code>}
								<span className="spacer" />
								{fmtDuration(run.startedAt ?? run.createdAt, Math.floor(data.loadedAt / 1000))}
							</div>
							<div className="ov-deploy-bottom">
								<span>{run.status === 'running' ? 'Deploy in progress' : 'Waiting to start'}</span>
								<Link to="runs/detail" params={{ id: run.id }}>View run →</Link>
							</div>
						</div>
					))}
				</div>
			)}
			{runs.length === 0 && (
				<p className="ov-empty">
					{reading ? 'Reading deploys…' : data.activeRuns.data === null ? 'Deploys could not be read.' : 'No deploys are running or queued.'}
				</p>
			)}
			{(runs.length > ACTIVE_RUN_LIMIT || data.activeRuns.data?.nextCursor != null) && (
				<p className="ov-section-note">
					Showing the latest {ACTIVE_RUN_LIMIT} active deploys. <Link to="runs">View all runs</Link>
				</p>
			)}
			{/* Under the list, as the panel beside it: in the heading it would run into that panel's title. */}
			<div className={`ov-changes-foot${reading ? ' ov-room' : ''}`}>
				<Link to="runs">All deploys →</Link>
			</div>
		</Panel>
	)
}

export function RecentChanges({ data }: { data: OverviewData }) {
	// The changes are one list by time, so it waits for each of its reads, and for what stands above it.
	const reading = !answered(data.runs, data.issues, data.access.audit, data.activeRuns, data.apps, data.fleet)
	const changes: { id: string; time: number; icon: IconName; title: ReactNode; note: string }[] = []
	for (const run of data.runs.data?.items ?? []) {
		if (run.status !== 'succeeded' && run.status !== 'failed') continue
		changes.push({
			id: `run:${run.id}`,
			time: run.finishedAt ?? run.createdAt,
			icon: 'commit',
			title: <Link to="runs/detail" params={{ id: run.id }}>{run.appId}: deploy {run.status}</Link>,
			note: `${run.env}${run.commitSha === null ? '' : ` · ${shortSha(run.commitSha)}`}`,
		})
	}
	for (const issue of data.issues.data?.items ?? []) {
		if (issue.regressedAt === null) continue
		changes.push({
			id: `issue:${issue.id}`,
			time: issue.regressedAt / 1000,
			icon: 'alert',
			title: <Link to="operations/errors/detail" params={{ issueId: issue.id }}>An error returned: {issue.title}</Link>,
			note: `${issue.source.appId} / ${issue.source.environment}`,
		})
	}
	for (const event of data.access.audit.data?.items ?? []) {
		changes.push({
			id: `audit:${event.id}`,
			time: event.createdAt,
			icon: 'shield',
			title: (
				<Link to="access/audit" params={{ requestId: event.requestId }} title={event.action}>{auditActionLabel(event.action, event.metadata)}</Link>
			),
			note: `${auditActorLabel(event, data.access.auditActors)} · ${
				auditSubject(event, data.access.auditActors, data.access.appNames) ?? event.resourceId ?? resourceTypeLabel(event.resourceType)
			}`,
		})
	}
	changes.sort((a, b) => b.time - a.time)
	return (
		<Panel title="Recent changes" aside={<span className="ov-section-note">Deploys, errors & access</span>}>
			{reading && (
				<div className="sheet" aria-busy="true">
					<span className="sr-only">Reading recent changes…</span>
					{Array.from({ length: OVERVIEW_CHANGE_LIMIT }, (_, index) => (
						<div className="ov-change" key={index} aria-hidden="true">
							<span className="ov-change-icon" />
							<div>
								<Blank width={28} />
								<small>
									<Blank width={20} />
								</small>
							</div>
						</div>
					))}
				</div>
			)}
			{!reading && changes.length > 0 && (
				<div className="sheet">
					{changes.slice(0, OVERVIEW_CHANGE_LIMIT).map((change) => (
						<div className="ov-change" key={change.id}>
							<span className="ov-change-icon">
								<Icon name={change.icon} size={16} />
							</span>
							<div>
								{change.title}
								<small>{change.note}</small>
							</div>
							<time>{fmtAgo(change.time, data.loadedAt)}</time>
						</div>
					))}
				</div>
			)}
			{!reading && changes.length === 0 && <p className="ov-empty">No changes in the available history.</p>}
			{!reading && data.access.audit.data?.limited && (
				<p className="ov-section-note">The audit scan reached its limit; older access changes may be missing.</p>
			)}
			{!reading && [data.runs, data.issues, data.access.audit].some((read) => read.problem === 'unavailable') && (
				<p className="ov-section-note">Some of the history could not be read.</p>
			)}
			<div className={`ov-changes-foot${reading ? ' ov-room' : ''}`}>
				<Link to="runs">Deploy history →</Link>
				{mayOpen(data.caller, 'access/audit') && <Link to="access/audit">Access audit →</Link>}
			</div>
		</Panel>
	)
}
