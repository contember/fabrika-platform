import type { GrantRequestDto } from '@fabrika/iam-contract'
import { useState } from 'react'
import { fmtAgo, fmtDate, fmtStamp } from '../lib/format'
import { quietIamClient } from '../lib/iam'
import { announceDecision } from '../lib/waiting-decisions'
import { ConfirmDialog } from './ConfirmDialog'
import { Chip, Status } from './Status'
import { EmptyState, Table } from './Table'

const KIND_WORDS: Record<GrantRequestDto['kind'], string> = { create: 'Grant', update: 'Change grant to', revoke: 'Revoke' }

/** What the request changes, in one line: the role or the actions, where, and until when the grant it writes holds. */
export function grantRequestChange(request: GrantRequestDto): string {
	const what = request.roleKey !== null ? `role ${request.roleKey}` : `actions ${(request.permissions ?? []).join(', ')}`
	const values = request.scopeValues ?? (request.scopeValue === null ? [] : [request.scopeValue])
	const where = request.scopeType === null ? 'app-wide' : `in ${request.scopeType} ${values.join(', ')}`
	if (request.kind === 'revoke') return `${KIND_WORDS[request.kind]} ${what} ${where}`
	const until = request.grantExpiresAt === null ? 'no expiration' : `until ${fmtDate(request.grantExpiresAt)}`
	// One role for another is one request: what the person loses is said beside what they get.
	if (request.fromRoleKey !== undefined && request.roleKey !== null && request.fromRoleKey !== request.roleKey) {
		return `Change role ${request.fromRoleKey} to ${request.roleKey} ${where}, ${until}`
	}
	return `${KIND_WORDS[request.kind]} ${what} ${where}, ${until}`
}

type Decision = 'approve' | 'reject'

/** The words of each decision a row offers: its button, and the dialog that confirms it. */
const DECISION_WORDS: Record<Decision | 'withdraw', { button: string; title: string; confirm: string }> = {
	approve: { button: 'Approve', title: 'Approve the grant request', confirm: 'Approve' },
	reject: { button: 'Reject', title: 'Reject the grant request', confirm: 'Reject' },
	withdraw: { button: 'Withdraw', title: 'Withdraw your grant request', confirm: 'Withdraw' },
}

/**
 * The grant requests the viewer administers (ADR-0083 §4): each waits for an administrator other than its requester.
 * IAM decides who may approve and runs the change's checks again; the page only asks. A decision is confirmed in a
 * dialog that repeats the change, as every other decision on the Approvals page is read before it is made.
 */
export function GrantRequests({ requests, viewerId, onDecided }: {
	requests: readonly GrantRequestDto[]
	viewerId: string | null
	/** A request was decided or withdrawn: the page drops it, so its tally follows. */
	onDecided: (id: string) => void
}) {
	const [confirming, setConfirming] = useState<{ request: GrantRequestDto; decision: Decision } | null>(null)

	async function decide(request: GrantRequestDto, decision: Decision) {
		await quietIamClient(fetch).grantRequests.decide({ id: request.id, decision })
		onDecided(request.id)
		announceDecision('grant')
	}

	return (
		<section>
			<div className="section-head">
				<h2>Grant requests</h2>
				{requests.length > 0 && <span className="section-count">{requests.length}</span>}
			</div>
			<p className="section-note">Console grants and revocations that wait for another administrator of the application.</p>
			<Table
				colSpan={4}
				layout="stack-narrow"
				isEmpty={requests.length === 0}
				empty={<EmptyState icon="shield" title="No grant waits for approval" body="An environment that approves console grants lists them here." />}
				head={
					<tr>
						<th>Status</th>
						<th className="grow">Change</th>
						<th>Requested</th>
						<th aria-label="Actions" />
					</tr>
				}
			>
				{requests.map((request) => {
					const own = request.requestedBy === viewerId
					return (
						<tr key={request.id}>
							<td>
								<Status lamp={own ? 'idle' : 'wait'}>{own ? 'You asked, another administrator decides' : 'Needs your decision'}</Status>
							</td>
							<td className="stack-full">
								<div className="cell-stack">
									<span>
										{grantRequestChange(request)} <Chip>{request.app}</Chip>
									</span>
									<span className="muted small">for {request.principalLabel ?? request.principalId}</span>
								</div>
							</td>
							<td>
								<div className="cell-stack">
									<span className="small">{own ? 'by you' : `by ${request.requestedByLabel ?? request.requestedBy}`}</span>
									<span className="muted small" title={fmtStamp(request.requestedAt)}>{fmtAgo(request.requestedAt)}</span>
									<span className="muted small">lapses {fmtDate(request.expiresAt)}</span>
								</div>
							</td>
							<td className="row-actions stack-full">
								{own
									? (
										<button type="button" className="ghost small" onClick={() => setConfirming({ request, decision: 'reject' })}>
											{DECISION_WORDS.withdraw.button}
										</button>
									)
									: (
										<>
											<button type="button" className="accent small" onClick={() => setConfirming({ request, decision: 'approve' })}>
												{DECISION_WORDS.approve.button}
											</button>
											<button type="button" className="ghost small" onClick={() => setConfirming({ request, decision: 'reject' })}>
												{DECISION_WORDS.reject.button}
											</button>
										</>
									)}
							</td>
						</tr>
					)
				})}
			</Table>
			{confirming !== null && (
				<GrantDecisionDialog
					request={confirming.request}
					decision={confirming.decision}
					own={confirming.request.requestedBy === viewerId}
					onConfirm={() => decide(confirming.request, confirming.decision)}
					onClose={() => setConfirming(null)}
				/>
			)}
		</section>
	)
}

function GrantDecisionDialog(
	{ request, decision, own, onConfirm, onClose }: {
		request: GrantRequestDto
		decision: Decision
		own: boolean
		onConfirm: () => Promise<void>
		onClose: () => void
	},
) {
	const words = DECISION_WORDS[own ? 'withdraw' : decision]
	const principal = request.principalLabel ?? request.principalId
	const consequence = decision === 'approve'
		? 'IAM checks the change again and writes it at once.'
		: own
		? 'Nothing changes; you can ask again.'
		: 'Nothing changes; the requester can ask again.'
	return (
		<ConfirmDialog
			title={words.title}
			tone={decision === 'approve' ? 'primary' : 'danger'}
			confirmLabel={words.confirm}
			onConfirm={onConfirm}
			onClose={onClose}
			body={
				<>
					<p>
						<strong>{grantRequestChange(request)}</strong> for {principal} at <Chip>{request.app}</Chip>
					</p>
					<p className="muted small">
						{own ? 'You' : request.requestedByLabel ?? request.requestedBy} asked {fmtAgo(request.requestedAt)}. {consequence}
					</p>
				</>
			}
		/>
	)
}
