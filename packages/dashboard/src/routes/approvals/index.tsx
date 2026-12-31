import { createPage, Link } from '@buzola/router'
import type { GrantRequestDto } from '@fabrika/iam-contract'
import { Fragment, type ReactNode, useCallback, useEffect, useState } from 'react'
import { ApprovalPlansSection } from '../../components/ApprovalPlansSection'
import { GrantRequests } from '../../components/GrantRequests'
import { reloadable } from '../../components/Reloadable'
import { ReviewLink } from '../../components/ReviewLink'
import { Chip, RunStatus, Status } from '../../components/Status'
import { EmptyState, Table } from '../../components/Table'
import { effectCounts } from '../../lib/access-changes'
import { api, type ApprovalDto, type ApprovalPlanDto, type ApprovalRequestDto, quietControl } from '../../lib/api'
import { deployTurn, planTurn, requestTurn } from '../../lib/approval-turn'
import { count, type TogetherGroup, togetherGroups, valueCounts } from '../../lib/approve-together'
import { fmtAgo, fmtDate, fmtStamp, shortSha } from '../../lib/format'
import { quietIamClient } from '../../lib/iam'
import { consoleSession } from '../../lib/session'
import { useRefreshWhenChanged } from '../../lib/waiting-refresh'
import { requestCategoryLabel, requestEnvLabel, RequestSummary } from './requests/detail'

// Approvals: deploy runs whose access change waits for a person on a protected environment (ADR-0050), plans approved
// ahead of a deploy (ADR-0050 §5), requests an agent or a key made for a change it cannot make itself, and console
// grants that wait for another administrator (ADR-0083). Only runs, plans and requests at coordinates where the viewer
// holds `access.approve` are listed, and only grant requests at applications the viewer administers in IAM, or the
// viewer's own; a viewer IAM does not answer sees no grant section.
//
// Every row says whose turn it is and opens with one verb, `Review`; the whole row is the link to its page, where the
// decision is made. A section with something in it comes before one without.

export default createPage()
	.loader(async () => {
		const [approvals, requests, plans, grantRequests, session] = await Promise.all([
			api.approvals.list().then((list) => list.items),
			api.approvals.requests.list(),
			api.approvals.plans.list().then((list) => list.items),
			quietIamClient(fetch).grantRequests.list({}).then((list) => list.items, () => null),
			consoleSession(),
		])
		return {
			approvals,
			requests: requests.items,
			plans,
			requestsIamUnreachable: requests.iamUnreachable === true,
			grantRequests,
			me: session.principal?.id ?? null,
		}
	})
	.route('/approvals')
	.render(reloadable(({ data, invalidate }) => <ApprovalsPage {...data} refresh={invalidate} />))

/**
 * The page holds the grant requests itself: one decided in place leaves the list, and the tally, the section count and
 * the section order follow it, so the line under the title and the rows never disagree.
 */
function ApprovalsPage({ approvals, requests, plans, requestsIamUnreachable, grantRequests: loaded, me, refresh }: {
	approvals: readonly ApprovalDto[]
	requests: readonly ApprovalRequestDto[]
	plans: readonly ApprovalPlanDto[]
	requestsIamUnreachable: boolean
	grantRequests: readonly GrantRequestDto[] | null
	me: string | null
	refresh: () => void
}) {
	const [grantRequests, setGrantRequests] = useState(loaded)
	useEffect(() => setGrantRequests(loaded), [loaded])
	// A deploy decided in another tab, or retired by a newer one's approval, leaves the open list.
	const deploysChanged = useCallback(async () => {
		const ids = (items: readonly ApprovalDto[]) => items.map((approval) => approval.run.id).join()
		return ids((await quietControl.approvals.list()).items) !== ids(approvals)
	}, [approvals])
	useRefreshWhenChanged(deploysChanged, refresh)
	const sections: { readonly key: string; readonly count: number; readonly node: ReactNode }[] = [
		{ key: 'deploys', count: approvals.length, node: <WaitingDeploys approvals={approvals} viewerId={me} /> },
		{
			key: 'plans',
			count: plans.filter((plan) => plan.state === 'pending').length,
			node: plans.length > 0 && <ApprovalPlansSection plans={plans} viewerId={me} />,
		},
		{
			key: 'requests',
			count: requests.length,
			node: (
				<>
					{requests.length > 0 && <PendingRequests requests={requests} viewerId={me} />}
					{requestsIamUnreachable && (
						<p className="hint">
							Control could not reach IAM, so a request that an IAM administrator decides, such as an agent's grant, may be missing here. Reload to try
							again.
						</p>
					)}
				</>
			),
		},
		{
			key: 'grants',
			count: grantRequests?.length ?? 0,
			node: grantRequests !== null && (
				<GrantRequests
					requests={grantRequests}
					viewerId={me}
					onDecided={(id) => setGrantRequests((current) => current?.filter((request) => request.id !== id) ?? null)}
				/>
			),
		},
	]
	// Sorting is stable: sections keep their order among those with items, and among those without.
	const ordered = [...sections].sort((a, b) => Number(b.count > 0) - Number(a.count > 0))
	return (
		<>
			<div className="page-head">
				<h1>Approvals</h1>
				<p className="hint">Changes that wait for a person to read them and decide.</p>
				<p className="page-tally">{waitingTally(approvals, plans, requests, grantRequests, me)}</p>
			</div>
			<WaitingTogether groups={togetherGroups(requests, approvals)} />
			{ordered.map((section) => <Fragment key={section.key}>{section.node}</Fragment>)}
		</>
	)
}

/** Where a secret or a variable waits with something else: one page approves the values together and leads on to the deploy. */
function WaitingTogether({ groups }: { groups: readonly TogetherGroup[] }) {
	if (groups.length === 0) return null
	return (
		<section>
			<div className="section-head">
				<h2>Waiting together</h2>
			</div>
			<p className="section-note">
				Approve secrets and variables before the deploy that needs them: a deploy that publishes puts the ones still waiting out of date.
			</p>
			<ul className="sheet together-list">
				{groups.map((group) => (
					<li key={`${group.appId} ${group.env}`}>
						<div>
							<Link to="approvals/environments/detail" params={{ app: group.appId, env: group.env }}>
								{group.appId} · {requestEnvLabel(group.env)}
							</Link>
							<div className="small muted">
								{[
									valueCounts(group.values),
									group.others > 0 ? count(group.others, 'other request', 'other requests') : '',
									group.deploys > 0 ? count(group.deploys, 'deploy', 'deploys') : '',
								].filter((part) => part !== '').join(' · ')}
							</div>
						</div>
					</li>
				))}
			</ul>
		</section>
	)
}

/**
 * One line under the title: how many items wait for the viewer's decision, by kind, and how many wait for somebody else.
 * The same rule as each row's status (`waitingTurn`), so the line and the rows never disagree.
 */
export function waitingTally(
	approvals: readonly ApprovalDto[],
	plans: readonly ApprovalPlanDto[],
	requests: readonly ApprovalRequestDto[],
	grants: readonly GrantRequestDto[] | null,
	viewerId: string | null,
): string {
	const pending = plans.filter((plan) => plan.state === 'pending')
	const kinds: readonly TallyKind[] = [
		{
			one: 'deploy',
			many: 'deploys',
			all: approvals.length,
			mine: approvals.filter((approval) => deployTurn(approval, viewerId).lamp === 'wait').length,
		},
		{ one: 'plan', many: 'plans', all: pending.length, mine: pending.filter((plan) => planTurn(plan, viewerId).lamp === 'wait').length },
		{
			one: 'request',
			many: 'requests',
			all: requests.length,
			mine: requests.filter((request) => requestTurn(request, viewerId).lamp === 'wait').length,
		},
		{
			one: 'grant',
			many: 'grants',
			all: grants?.length ?? 0,
			mine: (grants ?? []).filter((grant) => grant.requestedBy !== viewerId).length,
		},
	]
	return tallyLine(kinds)
}

/** One kind of waiting item in the tally: its noun, how many wait for the viewer, and how many there are. */
export interface TallyKind {
	readonly one: string
	readonly many: string
	readonly mine: number
	readonly all: number
}

/** The tally's words: the viewer's share by kind, then how many wait for somebody else. */
export function tallyLine(kinds: readonly TallyKind[]): string {
	const mine = kinds.reduce((sum, kind) => sum + kind.mine, 0)
	const others = kinds.reduce((sum, kind) => sum + kind.all - kind.mine, 0)
	if (mine === 0 && others === 0) return 'Nothing waits for a decision.'
	const parts = kinds.filter((kind) => kind.mine > 0).map((kind) => `${kind.mine} ${kind.mine === 1 ? kind.one : kind.many}`)
	const lead = mine === 0 ? 'Nothing waits for your decision' : `${mine} ${mine === 1 ? 'waits' : 'wait'} for your decision: ${parts.join(', ')}`
	return others === 0 ? `${lead}.` : `${lead}. ${others} ${others === 1 ? 'waits' : 'wait'} for somebody else.`
}

/** Deploys parked on a protected environment: whose turn, what deploys where, what the change does, and since when. */
function WaitingDeploys({ approvals, viewerId }: { approvals: readonly ApprovalDto[]; viewerId: string | null }) {
	return (
		<section>
			<div className="section-head">
				<h2>Deploys</h2>
				{approvals.length > 0 && <span className="section-count">{approvals.length}</span>}
			</div>
			<Table
				colSpan={4}
				layout="stack-narrow"
				isEmpty={approvals.length === 0}
				empty={
					<EmptyState
						icon="shield"
						title="No deploy waits for approval"
						body="A deploy waits here when its environment asks a person to approve a kind of change it makes: wider access, a migration that may delete data, a private service's image, and others. Which kinds wait is set per environment, on an application's Approvals tab."
						action={<Link to="apps" className="btn small">Choose an application</Link>}
					/>
				}
				head={
					<tr>
						<th>Status</th>
						<th className="grow">Deploy</th>
						<th>Waiting since</th>
						<th aria-label="Actions" />
					</tr>
				}
			>
				{approvals.map((approval) => {
					const started = approval.run.startedAt ?? approval.run.createdAt
					const turn = deployTurn(approval, viewerId)
					return (
						<tr key={approval.run.id} className="row-link">
							<td>
								{approval.run.status === 'awaiting_approval'
									? <Status lamp={turn.lamp}>{turn.text}</Status>
									: <RunStatus status={approval.run.status} />}
							</td>
							<td className="stack-full">
								<Link to="approvals/detail" params={{ id: approval.run.id }} className="row-link-target">
									Deploy <code>{shortSha(approval.run.commitSha)}</code> to {approval.run.appId}
								</Link>{' '}
								<Chip>{approval.run.env}</Chip>
								<div className="small muted">{effectCounts(approval.changes)}</div>
							</td>
							<td className="muted small" title={fmtStamp(started)} data-label="Waiting since">{fmtAgo(started)}</td>
							<td className="row-actions stack-full">
								<ReviewLink to="approvals/detail" id={approval.run.id} yours={turn.lamp === 'wait'} />
							</td>
						</tr>
					)
				})}
			</Table>
		</section>
	)
}

/** Requests waiting for a person, beside the parked deploys: what each asks, where, who asks and by when. */
function PendingRequests({ requests, viewerId }: { requests: readonly ApprovalRequestDto[]; viewerId: string | null }) {
	return (
		<section>
			<div className="section-head">
				<h2>Requests</h2>
				<span className="section-count">{requests.length}</span>
			</div>
			<Table
				colSpan={5}
				layout="stack-narrow"
				isEmpty={false}
				head={
					<tr>
						<th>Status</th>
						<th className="grow">Request</th>
						<th>Asked by</th>
						<th>Decide by</th>
						<th aria-label="Actions" />
					</tr>
				}
			>
				{requests.map((request) => {
					const turn = requestTurn(request, viewerId)
					return (
						<tr key={request.id} className="row-link">
							<td>
								<Status lamp={turn.lamp}>{turn.text}</Status>
							</td>
							<td className="stack-full">
								<Link to="approvals/requests/detail" params={{ id: request.id }} className="row-link-target">
									{requestCategoryLabel(request.category)} · {request.appId}
								</Link>{' '}
								<Chip>{requestEnvLabel(request.env)}</Chip>
								<div className="small">
									<RequestSummary request={request} />
								</div>
							</td>
							<td className="small nowrap" data-label="Asked by">{request.requester.principal.label}</td>
							<td className="muted small nowrap" data-label="Decide by">{fmtDate(request.deadline)}</td>
							<td className="row-actions stack-full">
								<ReviewLink to="approvals/requests/detail" id={request.id} yours={turn.lamp === 'wait'} />
							</td>
						</tr>
					)
				})}
			</Table>
		</section>
	)
}
