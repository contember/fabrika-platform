import { Link } from '@buzola/router'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { waitingDeploySummary } from '../../lib/access-changes'
import { ATTENTION_ROWS, attentionRoom, rememberAttentionRows } from '../../lib/attention-room'
import { type EnvironmentState, needsDataAttention, stateLabel, stateLamp } from '../../lib/environment-state'
import { fmtAgo, fmtDate, fmtStamp, shortSha } from '../../lib/format'
import { runtimeHealth, unhealthyTelemetry } from '../../lib/health'
import {
	answered,
	boundedCount,
	expiringKey,
	isProduction,
	missingSecrets,
	OVERVIEW_APP_LIMIT,
	OVERVIEW_ISSUE_LIMIT,
	OVERVIEW_KEY_LIMIT,
	type OverviewData,
	overviewEnvironments,
	overviewViewer,
} from '../../lib/overview'
import { mayDecideDeploy, mayDecideGrant, mayDecideItem } from '../../lib/waiting-decisions'
import { requestCategoryLabel, requestEnvLabel } from '../../routes/approvals/requests/detail'
import { environmentStateOf } from '../app/AppFrame'
import { FilterGroup } from '../FilterGroup'
import { grantRequestChange } from '../GrantRequests'
import { Icon } from '../Icon'
import { type Lamp, StatusLamp } from '../Status'
import { Blank } from './Blank'
import { Panel } from './Panel'

type Destination =
	| { to: 'operations/sources/detail'; params: { sourceId: string } }
	| { to: 'operations/errors/detail'; params: { issueId: string } }
	| { to: 'approvals/detail' | 'approvals/plans/detail' | 'approvals/requests/detail'; params: { id: string } }
	| { to: 'runs/detail' | 'namespaces/detail' | 'access/credentials/keys/detail'; params: { id: string } }
	| { to: 'approvals' }
	| { to: 'mail'; params: { state: string } }
	| { to: 'apps/data'; params: { id: string; env: string } }
	| { to: 'apps/secrets'; params: { id: string } }

type Kind = 'operations' | 'delivery' | 'mail' | 'access'
interface AttentionItem {
	id: string
	kind: Kind
	lamp: Lamp
	title: string
	context: string
	time: number | null
	action: string
	target: Destination
	priority: number
}

const FILTERS: { value: 'all' | Kind; label: string }[] = [
	{ value: 'all', label: 'All' },
	{ value: 'operations', label: 'Operations' },
	{ value: 'delivery', label: 'Delivery' },
	{ value: 'mail', label: 'Mail' },
	{ value: 'access', label: 'Access' },
]

function TargetLink({ target, children, className }: { target: Destination; children: ReactNode; className?: string }) {
	switch (target.to) {
		case 'operations/sources/detail':
			return <Link to={target.to} params={target.params} className={className}>{children}</Link>
		case 'operations/errors/detail':
			return <Link to={target.to} params={target.params} className={className}>{children}</Link>
		case 'approvals':
			return <Link to={target.to} className={className}>{children}</Link>
		case 'approvals/detail':
		case 'approvals/plans/detail':
		case 'approvals/requests/detail':
		case 'runs/detail':
		case 'namespaces/detail':
		case 'access/credentials/keys/detail':
			return <Link to={target.to} params={target.params} className={className}>{children}</Link>
		case 'mail':
			return <Link to={target.to} params={target.params} className={className}>{children}</Link>
		case 'apps/data':
			return <Link to={target.to} params={target.params} className={className}>{children}</Link>
		case 'apps/secrets':
			return <Link to={target.to} params={target.params} className={className}>{children}</Link>
	}
}

/** Why an environment's data needs a person, for the states `needsDataAttention` names. */
function dataAttentionContext(state: EnvironmentState): string {
	switch (state.kind) {
		case 'boot-failure':
			return 'The application failed to boot'
		case 'mode':
			return 'Maintenance is on'
		case 'operation':
			return state.operation.state === 'running' ? 'A data operation is running' : 'A data operation failed and waits for recovery'
		default:
			return stateLabel(state)
	}
}

/** When the state began, in epoch seconds, where it says. */
function dataAttentionTime(state: EnvironmentState): number | null {
	if (state.kind === 'boot-failure') return Date.parse(state.at) / 1000
	if (state.kind === 'operation') return state.operation.updatedAt
	return null
}

export function attentionItems(data: OverviewData, states: ReadonlyMap<string, EnvironmentState>): AttentionItem[] {
	const items: AttentionItem[] = []
	for (const env of overviewEnvironments(data)) {
		const state = environmentStateOf(states, env)
		if (!needsDataAttention(state)) continue
		const running = state.kind === 'operation' && state.operation.state === 'running'
		items.push({
			id: `data:${env.appId}:${env.env}`,
			kind: 'operations',
			lamp: stateLamp(state),
			title: `${env.appId} / ${env.env}: ${stateLabel(state)}`,
			context: dataAttentionContext(state),
			time: dataAttentionTime(state),
			action: 'Open data',
			target: { to: 'apps/data', params: { id: env.appId, env: env.env } },
			// A production boot failure is an outage, as a failed production check is; a running operation only asks to wait.
			priority: running ? 3 : !isProduction(env.env) ? 2 : state.kind === 'boot-failure' ? 0 : 1,
		})
	}
	for (const { env, names } of missingSecrets(data)) {
		const shown = names.slice(0, 3).join(', ')
		items.push({
			id: `secrets:${env.appId}:${env.env}`,
			kind: 'delivery',
			lamp: 'run',
			title: `${env.appId} / ${env.env}: ${names.length === 1 ? '1 secret' : `${names.length} secrets`} missing`,
			context: `${names.length > 3 ? `${shown} and ${names.length - 3} more` : shown} ${
				names.length === 1 ? 'is' : 'are'
			} set on another environment, not on ${env.env}`,
			time: null,
			action: 'Set secrets',
			target: { to: 'apps/secrets', params: { id: env.appId } },
			// A deploy that needs a missing secret fails before anything changes, so it waits for the next deploy, not an outage.
			priority: isProduction(env.env) ? 2 : 3,
		})
	}
	for (const source of data.health.data?.sources ?? []) {
		if (!source.source.enabled) continue
		const health = runtimeHealth([source], data.loadedAt)
		if (health.state === 'failed' || health.state === 'degraded') {
			items.push({
				id: `health:${source.source.id}`,
				kind: 'operations',
				lamp: health.lamp,
				title: `${source.source.displayName} is ${health.label.toLowerCase()}`,
				context: `${source.source.appId} / ${source.source.environment} · ${health.note}`,
				time: null,
				action: 'Investigate',
				target: { to: 'operations/sources/detail', params: { sourceId: source.source.id } },
				priority: isProduction(source.source.environment) ? 0 : 2,
			})
		}
		if (unhealthyTelemetry(source) || health.state === 'stale' || health.state === 'unavailable') {
			items.push({
				id: `telemetry:${source.source.id}`,
				kind: 'operations',
				lamp: 'idle',
				title: `${source.source.displayName}: monitoring needs attention`,
				context: `${source.source.environment} · ${unhealthyTelemetry(source) ? `Telemetry ${source.telemetryState}` : health.note}`,
				time: null,
				action: 'Check monitoring',
				target: { to: 'operations/sources/detail', params: { sourceId: source.source.id } },
				priority: 5,
			})
		}
	}
	for (const issue of data.issues.data?.items ?? []) {
		items.push({
			id: `issue:${issue.id}`,
			kind: 'operations',
			lamp: 'stop',
			title: issue.title,
			context: `${issue.source.appId} / ${issue.source.environment} · ${issue.regressedAt === null ? 'Open error' : 'Regression'}`,
			time: issue.lastSeen / 1000,
			action: 'View error',
			target: { to: 'operations/errors/detail', params: { issueId: issue.id } },
			priority: issue.regressedAt !== null ? 1 : 4,
		})
	}
	// A decision only this person can make leads the list, ahead of outages others may already be on; one that waits for
	// someone else is still listed, lower, so the person sees it has not moved.
	const viewer = overviewViewer(data)
	const decisionPriority = (mine: boolean) => (mine ? -1 : 4)
	for (const approval of data.approvals.data?.items ?? []) {
		// Control lists waiting runs; one that moved on between its reads is not someone else's to decide either.
		const mine = approval.run.status !== 'awaiting_approval' || mayDecideDeploy(approval, viewer)
		items.push({
			id: `approval:${approval.run.id}`,
			kind: 'delivery',
			lamp: 'run',
			title: mine ? 'A deploy needs your approval' : 'A deploy waits for another approver',
			context: `${approval.run.appId} / ${approval.run.env} · ${waitingDeploySummary(approval)}`,
			time: approval.run.startedAt ?? approval.run.createdAt,
			action: 'Review change',
			target: { to: 'approvals/detail', params: { id: approval.run.id } },
			priority: decisionPriority(mine),
		})
	}
	for (const plan of data.approvalPlans.data ?? []) {
		if (plan.state !== 'pending') continue
		const mine = mayDecideItem(plan, viewer)
		items.push({
			id: `plan:${plan.id}`,
			kind: 'delivery',
			lamp: 'run',
			title: mine ? 'A plan needs your approval' : 'A plan waits for another approver',
			context: `${plan.appId} / ${plan.env} · Commit ${shortSha(plan.commitSha)}, asked by ${plan.requester.principal.label}`,
			time: plan.createdAt,
			action: 'Review plan',
			target: { to: 'approvals/plans/detail', params: { id: plan.id } },
			priority: decisionPriority(mine),
		})
	}
	for (const request of data.approvalRequests.data ?? []) {
		if (request.state !== 'pending') continue
		const mine = mayDecideItem(request, viewer)
		items.push({
			id: `request:${request.id}`,
			kind: 'delivery',
			lamp: 'run',
			title: mine ? `A request needs your approval: ${requestCategoryLabel(request.category)}` : 'A request waits for another approver',
			context: `${request.appId} / ${requestEnvLabel(request.env)} · asked by ${request.requester.principal.label}`,
			time: request.createdAt,
			action: 'Review request',
			target: { to: 'approvals/requests/detail', params: { id: request.id } },
			priority: decisionPriority(mine),
		})
	}
	for (const request of data.access.grantRequests.data ?? []) {
		// The viewer's own request waits for another administrator; it is theirs to withdraw on the Approvals page, not news.
		if (!mayDecideGrant(request, viewer, data.loadedAt / 1000)) continue
		items.push({
			id: `grant:${request.id}`,
			kind: 'access',
			lamp: 'run',
			title: 'A grant needs your approval',
			context: `${request.app} · ${grantRequestChange(request)}, for ${request.principalLabel ?? request.principalId}`,
			time: request.requestedAt,
			action: 'Review grant',
			target: { to: 'approvals' },
			priority: decisionPriority(true),
		})
	}
	for (const run of data.failures.data?.items ?? []) {
		items.push({
			id: `run:${run.id}`,
			kind: 'delivery',
			lamp: 'stop',
			title: `${run.appId} failed to deploy`,
			context: `${run.env} · Latest finished deploy failed`,
			time: run.finishedAt ?? run.createdAt,
			action: 'View logs',
			target: { to: 'runs/detail', params: { id: run.id } },
			priority: 2,
		})
	}
	for (const namespace of data.namespaces.data?.items ?? []) {
		if (namespace.state !== 'failed') continue
		items.push({
			id: `namespace:${namespace.id}`,
			kind: 'delivery',
			lamp: 'stop',
			title: `${namespace.id} needs repair`,
			context: namespace.lastError ?? 'Namespace provisioning failed',
			time: null,
			action: 'View namespace',
			target: { to: 'namespaces/detail', params: { id: namespace.id } },
			priority: 1,
		})
	}
	for (const state of ['held', 'failed'] satisfies ('held' | 'failed')[]) {
		const page = state === 'held' ? data.mailHeld.data : data.mailFailed.data
		if (page === null || page.items.length === 0) continue
		items.push({
			id: `mail:${state}`,
			kind: 'mail',
			lamp: state === 'failed' ? 'stop' : 'run',
			title: `${boundedCount(page.items.length, page.nextCursor !== null)} ${page.items.length === 1 && page.nextCursor === null ? 'email' : 'emails'} ${
				state === 'held' ? 'held for review' : 'failed to send'
			}`,
			context: state === 'held' ? 'Held messages need a decision before sending' : 'Review delivery failures in the mail relay',
			time: null,
			action: 'Review mail',
			target: { to: 'mail', params: { state } },
			priority: 3,
		})
	}
	for (const key of data.access.keys.data?.items ?? []) {
		const expiry = expiringKey(key, data.loadedAt / 1000)
		if (expiry === null) continue
		items.push({
			id: `key:${key.principalId}`,
			kind: 'access',
			lamp: 'run',
			title: `${expiry.kind} ${expiry.expiresAt <= data.loadedAt / 1000 ? 'has expired' : 'expires within 7 days'}`,
			context: `${key.label} · ${fmtDate(expiry.expiresAt)}`,
			time: null,
			action: 'View key',
			target: { to: 'access/credentials/keys/detail', params: { id: key.principalId } },
			priority: 3,
		})
	}
	return items.sort((left, right) => left.priority - right.priority || (right.time ?? 0) - (left.time ?? 0))
}

/** A row without its content, in the room one takes; `blank` shows the bars of a row still being read. */
function EmptyRow({ blank }: { blank: boolean }) {
	return (
		<div className={`ov-attention-row${blank ? '' : ' ov-room'}`} aria-hidden="true">
			<div className="ov-row-lamp" />
			<div>
				<div className="ov-attention-title">
					<Blank width={32} />
				</div>
				<div className="ov-row-context">
					<Blank width={48} />
				</div>
			</div>
			<span className="ov-time" />
			<span className="ov-row-action">
				<Blank width={10} />
			</span>
		</div>
	)
}

/**
 * `states` holds each environment's data state, keyed by `environmentKey` (`useEnvironmentStatesAcross`). On the `opening`
 * load the list shows no more rows than it had at the last visit, and it keeps to their room while the page is open, its
 * refreshes included, so the sections under it stay where they are.
 */
export function Attention({ data, states, opening = false }: {
	data: OverviewData
	states: ReadonlyMap<string, EnvironmentState>
	opening?: boolean
}) {
	const [filter, setFilter] = useState<'all' | Kind>('all')
	const [expanded, setExpanded] = useState(false)
	const [room] = useState(() => opening ? attentionRoom() : 0)
	const decisions = [data.approvals, data.approvalRequests, data.approvalPlans, data.access.grantRequests]
	const reads = [data.health, data.issues, ...decisions, data.failures, data.namespaces]
	const all = [...reads, data.mailHeld, data.mailFailed, data.access.keys]
	// The list is ordered by impact across its reads, so it waits for all of them rather than reorder as each arrives.
	const reading = !answered(data.apps, data.fleet, ...all) || data.secrets === null
	const checking = [...states.values()].some((state) => state.kind === 'reading')
	const current = useMemo(() => ({ reading, items: attentionItems(data, states) }), [reading, data, states])
	// While the page opens, an environment's state that arrives with the pointer on the list waits for it to leave.
	const [pointed, setPointed] = useState(false)
	const [shown, setShown] = useState(current)
	if (shown !== current && !(opening && pointed && !shown.reading)) setShown(current)
	const items = shown.items
	useEffect(() => {
		if (!reading && !checking) rememberAttentionRows(Math.min(current.items.length, ATTENTION_ROWS))
	}, [reading, checking, current])
	const matching = reading ? [] : items.filter((item) => filter === 'all' || item.kind === filter)
	const visible = expanded ? matching : matching.slice(0, room > 0 ? room : ATTENTION_ROWS)
	const unavailable = [...all, ...(data.secrets?.values() ?? [])].some((read) => read.problem === 'unavailable')
		|| [...states.values()].some((state) => state.kind === 'unknown' && state.reason === 'unavailable')
	// The empty list's own line takes one row's room.
	const emptyRows = Math.max(0, room - Math.max(visible.length, reading ? 0 : 1))
	const none = checking
		? 'Checking environment states…'
		: unavailable
		? 'No items in the available data. Some checks could not be read.'
		: 'No attention items in the visible data.'
	return (
		<Panel
			title="Needs attention"
			meta={<span className="ov-section-note">Prioritized by impact</span>}
			aside={
				<FilterGroup
					label="Filter attention items"
					options={FILTERS.map((option) => ({
						...option,
						count: reading ? '–' : items.filter((item) => option.value === 'all' || item.kind === option.value).length,
					}))}
					value={filter}
					onChange={(value) => {
						setFilter(value)
						setExpanded(false)
					}}
				/>
			}
		>
			{(visible.length > 0 || emptyRows > 0) && (
				<div
					className="ov-attention-list sheet"
					aria-busy={reading}
					onPointerEnter={() => setPointed(true)}
					onPointerLeave={() => setPointed(false)}
				>
					{!reading && visible.length === 0 && (
						<div className="ov-attention-row">
							<div className="ov-row-lamp" />
							<div>
								<div className="ov-attention-title">
									<span className="ov-section-note">{none}</span>
								</div>
								<div className="ov-row-context">&nbsp;</div>
							</div>
						</div>
					)}
					{visible.map((item) => (
						<div className="ov-attention-row" key={item.id}>
							<div className="ov-row-lamp">
								<StatusLamp lamp={item.lamp} />
							</div>
							<div>
								<div className="ov-attention-title">
									<TargetLink target={item.target}>{item.title}</TargetLink>
								</div>
								<div className="ov-row-context">{item.context}</div>
							</div>
							<time className="ov-time" title={item.time === null ? undefined : fmtStamp(item.time)}>
								{item.time === null ? '' : fmtAgo(item.time, data.loadedAt)}
							</time>
							<TargetLink target={item.target} className="ov-row-action">
								{item.action}
								<Icon name="arrow-right" size={15} />
							</TargetLink>
						</div>
					))}
					{Array.from({ length: emptyRows }, (_, index) => <EmptyRow key={`empty-${index}`} blank={reading} />)}
					{reading && <span className="sr-only">Reading what needs attention…</span>}
				</div>
			)}
			{visible.length === 0 && emptyRows === 0 && !reading && <p className="ov-empty">{none}</p>}
			{/* Always there, one line high: what it holds is known only with the list, and the applications stand under it. */}
			<div className="ov-attention-foot">
				{!reading && matching.length > visible.length && (
					<button type="button" className="btn ghost" onClick={() => setExpanded(true)}>Show all {matching.length} items</button>
				)}
				{!reading && visible.length > 0 && unavailable && <span>Some checks could not be read.</span>}
				{!reading && data.issues.data?.nextCursor != null && (
					<span>
						<Link to="operations/errors" params={{ window: 'all' }}>Open errors</Link>: the latest {OVERVIEW_ISSUE_LIMIT}
					</span>
				)}
				{!reading && (data.apps.data?.items.length ?? 0) > OVERVIEW_APP_LIMIT && (
					<span>
						Data states and secrets: the first {OVERVIEW_APP_LIMIT} <Link to="apps">applications</Link>
					</span>
				)}
				{!reading && data.access.keys.data?.limited && (
					<span>
						Expiry: the latest {OVERVIEW_KEY_LIMIT} <Link to="access/credentials">API keys</Link>
					</span>
				)}
			</div>
		</Panel>
	)
}
