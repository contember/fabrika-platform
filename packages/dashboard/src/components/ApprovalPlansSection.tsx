import { Link } from '@buzola/router'
import { effectCounts } from '../lib/access-changes'
import type { ApprovalPlanDto } from '../lib/api'
import { activeEntries, PLAN_STATE_TEXT, planLamp, planLines } from '../lib/approval-plans'
import { planTurn } from '../lib/approval-turn'
import { fmtDate, shortSha } from '../lib/format'
import { ReviewLink } from './ReviewLink'
import { Chip, Status } from './Status'
import { Table } from './Table'

/**
 * Plans beside the parked deploys (ADR-0050 §5): the ones that wait for a decision, and the approved ones that still
 * cover a deploy, so a person finds them to revoke. What each approves, where, who asked and until when; the whole row
 * opens the plan.
 */
export function ApprovalPlansSection({ plans, viewerId = null }: { plans: readonly ApprovalPlanDto[]; viewerId?: string | null }) {
	const waiting = plans.filter((plan) => plan.state === 'pending').length
	return (
		<section>
			<div className="section-head">
				<h2>Plans</h2>
				{waiting > 0 && <span className="section-count">{waiting}</span>}
			</div>
			<p className="section-note">
				The access change of a commit not deployed yet, approved ahead: a deploy whose lines an approved plan shows publishes without waiting.
			</p>
			<Table
				colSpan={5}
				layout="stack-narrow"
				isEmpty={false}
				head={
					<tr>
						<th>Status</th>
						<th className="grow">Plan</th>
						<th>Asked by</th>
						<th>Until</th>
						<th aria-label="Actions" />
					</tr>
				}
			>
				{plans.map((plan) => <PlanRow key={plan.id} plan={plan} viewerId={viewerId} />)}
			</Table>
		</section>
	)
}

function PlanRow({ plan, viewerId }: { plan: ApprovalPlanDto; viewerId: string | null }) {
	const { covered } = planLines(plan)
	const subjects = `${covered.length} ${covered.length === 1 ? 'subject' : 'subjects'}`
	const until = plan.state === 'approved' ? plan.expiresAt : plan.deadline
	const turn = plan.state === 'pending' ? planTurn(plan, viewerId) : { lamp: planLamp(plan.state), text: PLAN_STATE_TEXT[plan.state] }
	return (
		<tr className="row-link">
			<td>
				<Status lamp={turn.lamp}>{turn.text}</Status>
			</td>
			<td className="stack-full">
				<Link to="approvals/plans/detail" params={{ id: plan.id }} className="row-link-target">
					Plan <code>{shortSha(plan.commitSha)}</code> for {plan.appId}
				</Link>{' '}
				<Chip>{plan.env}</Chip>
				<div className="small muted">
					{plan.state === 'approved' ? `${activeEntries(plan)} of ${plan.entries.length} entries cover a deploy` : subjects} ·{' '}
					{effectCounts(plan.lines.map((line) => line.change))}
				</div>
			</td>
			<td className="small nowrap" data-label="Asked by">{plan.requester.principal.label}</td>
			<td className="muted small nowrap" data-label="Until">{until === undefined ? '—' : fmtDate(until)}</td>
			<td className="row-actions stack-full">
				<ReviewLink to="approvals/plans/detail" id={plan.id} yours={turn.lamp === 'wait'} />
			</td>
		</tr>
	)
}
