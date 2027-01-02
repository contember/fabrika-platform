import { createPage, Link } from '@buzola/router'
import { ACTION_CATEGORIES, ALL_ENVIRONMENTS, type ApprovalRequestState, isFinalApprovalRequestState } from '@fabrika/control-contract'
import { useEffect, useRef, useState } from 'react'
import { roleSummary } from '../../../components/AccessMap'
import { ConfirmDialog } from '../../../components/ConfirmDialog'
import { DecisionFailureNotice, StepUpHint } from '../../../components/DecisionFailureNotice'
import { Icon } from '../../../components/Icon'
import { PasskeyCheckPrompt } from '../../../components/PasskeyCheckPrompt'
import { reloadable } from '../../../components/Reloadable'
import { Chip, type Lamp, Status } from '../../../components/Status'
import { Words } from '../../../components/Words'
import { type AccessChangeDto, type AccessMapRoleDto, api, ApiError, type ApprovalRequestDto, type ApprovalRequestText } from '../../../lib/api'
import { type DecidedOutcome, decidedOutcome, DECISION_PLATE_ID, requestPageTurn } from '../../../lib/approval-turn'
import { writesValue } from '../../../lib/approve-together'
import { type DecisionFailure, decisionFailure, type PasskeyCheck, startDecision } from '../../../lib/decision-step-up'
import { categoryLabel, requesterBlocks, requesterBlockText } from '../../../lib/environment-protection'
import { fmtAgo, fmtBytes, fmtDate } from '../../../lib/format'
import { consoleSession } from '../../../lib/session'
import { announceDecision } from '../../../lib/waiting-decisions'
import { ChangeLines } from '../detail'

// One approval request (ADR-0083 §8), mobile-first: who asks, through which client or key, exactly what its kind says
// it does, where and by when, and the decision. Text the agent wrote is escaped (React renders it as text) and marked
// as the agent's. Approving posts the input digest shown here; a request that is not the one shown refuses it.

export default createPage()
	.params({ id: 'string' })
	.loader(async ({ params }) => {
		const [request, session] = await Promise.all([api.approvals.requests.get({ id: params.id }), consoleSession()])
		return { request, me: session.principal?.id ?? null }
	})
	.route('/approvals/requests/:id')
	.render(reloadable(({ data, invalidate }) => <RequestPage request={data.request} me={data.me} onDecided={invalidate} />))

/**
 * The title says what is asked and where, the decision plate stands under the head while the request waits, and the
 * request's own words follow. A decision made here is confirmed at the top of the page.
 */
function RequestPage({ request, me, onDecided }: { request: ApprovalRequestDto; me: string | null; onDecided: () => void }) {
	const [decided, setDecided] = useState<'approve' | 'reject' | null>(null)
	const notice = useRef<HTMLDivElement>(null)
	useEffect(() => {
		if (decided === null) return
		notice.current?.scrollIntoView({ block: 'center' })
		notice.current?.focus({ preventScroll: true })
	}, [decided])
	const waiting = request.state === 'pending' && decided === null
	const now = Math.floor(Date.now() / 1000)
	// The folded head's Decide points at the plate only when the plate holds this reader's move.
	const yourMove = waiting && request.deadline > now && requestPageTurn(request, me).lamp === 'wait'
	return (
		<>
			<div className="page-head">
				<Link to="approvals" className="back-link">
					<Icon name="chevron-left" size={14} />
					All approvals
				</Link>
				<div className="page-head-row">
					<div>
						<h1>
							{requestTitle(request)} · <Link to="apps/detail" params={{ id: request.appId }}>{request.appId}</Link>
						</h1>
						<div className="subtitle">
							<Chip>{requestEnvLabel(request.env)}</Chip>
							<span className="dot-sep">
								<RequestSummary request={request} />
							</span>
						</div>
					</div>
					<div className="row-actions">
						<Status lamp={requestLamp(request.state)}>{REQUEST_STATE_TEXT[request.state]}</Status>
						{yourMove && (
							<button
								type="button"
								className="accent small decide-jump"
								onClick={() => document.getElementById(DECISION_PLATE_ID)?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
							>
								Decide
							</button>
						)}
					</div>
				</div>
			</div>
			{decided !== null && (
				<div ref={notice} tabIndex={-1} className="notice decided-notice" role="status">
					<Icon name="check" size={16} />
					<p>
						<strong>
							{decidedRequestText(
								decidedOutcome(decided, { stillWaiting: request.state === 'pending', firstApproverId: request.partialApproval?.principalId ?? null }, me),
								request.state,
							)}
						</strong>{' '}
						<Link to="approvals">Back to Approvals</Link>
					</p>
				</div>
			)}
			{waiting && (
				<RequestDecision
					request={request}
					me={me}
					now={now}
					onDone={(decision) => {
						setDecided(decision)
						announceDecision('request')
						onDecided()
					}}
				/>
			)}
			{waiting && writesValue(request) && (
				<p className="hint">
					<Link to="approvals/environments/detail" params={{ app: request.appId, env: request.env }}>
						Everything that waits in {requestEnvLabel(request.env)} of {request.appId}
					</Link>{' '}
					is on one page, where several secrets and variables can be approved together.
				</p>
			)}
			<ApprovalRequestView request={request} />
			{request.raw !== undefined && <RequestRaw id={request.id} raw={request.raw} />}
			<RequestOutcome request={request} />
		</>
	)
}

const DECIDED_TEXT: Record<DecidedOutcome, string> = {
	refused: 'Refused. Nothing it asks for happens.',
	approved: 'Approved. It is being carried out now.',
	first: 'Your approval is recorded. A second, different person carries it out.',
	recorded: 'Your approval is recorded.',
}

/** After an approval that completed it, what became of the request, as refetched: it may already have failed. */
const APPROVED_TEXT: Readonly<Partial<Record<ApprovalRequestState, string>>> = {
	executed: 'Approved. It is done.',
	failed: 'Approved, but carrying it out failed. The outcome below says why.',
	stale: 'Approved, but it went out of date before it ran, so it changed nothing.',
	unknown: 'Approved. Whether it was carried out is not known yet; the outcome below says more.',
}

export function decidedRequestText(outcome: DecidedOutcome, state: ApprovalRequestState): string {
	return (outcome === 'approved' ? APPROVED_TEXT[state] : undefined) ?? DECIDED_TEXT[outcome]
}

export const REQUEST_STATE_TEXT: Readonly<Record<ApprovalRequestState, string>> = {
	pending: 'Waiting for a decision',
	approved: 'Approved',
	rejected: 'Refused',
	expired: 'Expired',
	executing: 'Executing',
	executed: 'Done',
	failed: 'Failed',
	unknown: 'Outcome unknown',
	stale: 'Out of date',
}

export function requestLamp(state: ApprovalRequestState): Lamp {
	switch (state) {
		case 'executed':
			return 'ok'
		case 'approved':
		case 'executing':
		case 'unknown':
			return 'run'
		case 'rejected':
		case 'expired':
		case 'failed':
		case 'stale':
			return 'stop'
		case 'pending':
			return 'wait'
	}
}

/** Where a request acts: its environment, or every environment of the application (`ALL_ENVIRONMENTS`). */
export function requestEnvLabel(env: string): string {
	return env === ALL_ENVIRONMENTS ? 'every environment' : env
}

/** What a request is about: a new application by its kind, else its category; one a later release added reads as its name. */
export function requestTitle({ kind, category }: Pick<ApprovalRequestDto, 'kind' | 'category'>): string {
	if (kind === 'register' || kind === 'setup') return 'A new application'
	if (kind === 'people') return 'People and their roles'
	if (kind === 'policy') return 'A named policy'
	if (kind === 'policy.delete') return 'Deletion of a named policy'
	if (kind === 'apps.environments.delete') return 'Deletion of an environment'
	if (kind === 'apps.delete') return 'Deletion of an application'
	if (kind === 'apps.environments.setMcp') return 'Tools for AI agents'
	if (kind === 'namespaces.create') return 'A new deployment namespace'
	if (kind === 'namespaces.adopt') return 'Takeover of a deployment namespace'
	if (kind === 'namespaces.update') return 'Change of a deployment namespace'
	if (kind === 'mail.rules.set') return 'Rule for outgoing mail'
	if (kind === 'mail.rules.remove') return 'Removal of a rule for outgoing mail'
	if (kind === 'mail.messages.release') return 'Held message to send'
	if (kind === 'mail.messages.requeue') return 'Message to send again'
	if (kind === 'operations.alerts.set') return 'What Operations reports'
	if (kind === 'operations.channels.set') return 'Where alerts are sent'
	if (kind === 'operations.channels.remove') return 'Removal of an alert webhook'
	if (kind === 'operations.healthChecks.set') return 'Health check'
	if (kind === 'operations.healthChecks.remove') return 'Removal of a health check'
	const known = ACTION_CATEGORIES.find((action) => action === category)
	return known === undefined ? category : categoryLabel(known)
}

/** One piece of the request's text: the agent's own is set apart and says so; a time is formatted as the page's other dates. */
function Text({ part }: { part: ApprovalRequestText }) {
	const text = part.at === undefined ? part.text : fmtDate(part.at)
	if (part.agent) return <span className="agent-text" title="Written by the agent, not by Fabrika">{text}</span>
	// Control's own words quote an identifier in backticks, as the access diff does.
	return part.at === undefined ? <Words text={text} /> : <>{text}</>
}

/** The kind's one-sentence summary of what approving does. */
export function RequestSummary({ request }: { request: ApprovalRequestDto }) {
	return <>{request.description.summary.map((part, index) => <Text key={index} part={part} />)}</>
}

/** Who asks, through what, for what, where and by when. */
export function ApprovalRequestView({ request }: { request: ApprovalRequestDto }) {
	return (
		<section className="card deploy-request">
			<div className="card-body">
				<ApprovalRequestBody request={request} />
			</div>
		</section>
	)
}

/** The whole of a request as a person reads it before deciding: on its own page, and in a list that is ticked. */
export function ApprovalRequestBody({ request }: { request: ApprovalRequestDto }) {
	const { requester, description } = request
	const via = requester.credential === 'oauth' ? 'through an agent' : requester.principal.type === 'service' ? 'with a service key' : 'with a key'
	return (
		<>
			<p className="deploy-request-lead">
				<strong>{requester.principal.label}</strong> asks {via}: <RequestSummary request={request} />
			</p>
			{requester.clientId !== undefined && (
				<p className="small">
					Agent <span className="agent-text" title="Written by the agent, not by Fabrika">{requester.clientId}</span>
				</p>
			)}
			{description.warnings?.map((warning, index) => (
				<p key={index} className="notice notice-bad">
					<Text part={warning} />
				</p>
			))}
			{description.role !== undefined && <RequestedRole role={description.role} />}
			<RequestFacts facts={description.facts} />
			{description.steps !== undefined && <RequestSteps steps={description.steps} />}
			<p className="small">
				<strong>{request.appId}</strong> · <strong>{requestEnvLabel(request.env)}</strong> · asked {fmtDate(request.createdAt)}
			</p>
			{request.state === 'pending' && (
				<p className="muted small">Decide by {fmtDate(request.deadline)}; after that the request expires and changes nothing.</p>
			)}
			{request.decision !== undefined && (
				<p className="small">
					{request.state === 'rejected' ? 'Refused' : 'Approved'} by {request.decision.label} · {fmtDate(request.decision.at)}
				</p>
			)}
		</>
	)
}

function RequestFacts({ facts }: { facts: ApprovalRequestDto['description']['facts'] }) {
	if (facts.length === 0) return null
	return (
		<dl className="request-facts">
			{facts.map((fact, index) => (
				<div key={index}>
					<dt className="muted small">{fact.label}</dt>
					<dd>
						<Text part={fact.value} />
					</dd>
				</div>
			))}
		</dl>
	)
}

type RequestStep = NonNullable<ApprovalRequestDto['description']['steps']>[number]

const STEP_OUTCOME: Readonly<Record<NonNullable<RequestStep['outcome']>, { lamp: Lamp; text: string }>> = {
	done: { lamp: 'ok', text: 'Done' },
	failed: { lamp: 'stop', text: 'Failed' },
	'not-started': { lamp: 'idle', text: 'Not started' },
}

/** The steps one approval carries out, in order. Nothing of them is folded: the person approves all of it at once. */
function RequestSteps({ steps }: { steps: readonly RequestStep[] }) {
	return (
		<ol className="request-steps">
			{steps.map((step, index) => (
				<li key={index}>
					<h2>
						{step.summary.map((part, at) => <Text key={at} part={part} />)}
						{step.outcome !== undefined && (
							<Status lamp={STEP_OUTCOME[step.outcome].lamp}>{step.runId === undefined ? STEP_OUTCOME[step.outcome].text : 'Started'}</Status>
						)}
					</h2>
					{step.runId !== undefined && (
						<p className="small">
							<Link to="runs/detail" params={{ id: step.runId }}>Follow the deploy</Link>
						</p>
					)}
					{step.warnings?.map((warning, at) => (
						<p key={at} className="notice notice-bad">
							<Text part={warning} />
						</p>
					))}
					{step.role !== undefined && <RequestedRole role={step.role} />}
					<RequestFacts facts={step.facts} />
					{step.access !== undefined && step.access.length > 0 && (
						<>
							<h3>Access this version publishes</h3>
							<ChangeLines changes={closerFirst(step.access)} crossOrigins={undefined} inRow={false} />
						</>
					)}
				</li>
			))}
		</ol>
	)
}

/** The lines that need closer review lead; the rest keep their order. */
function closerFirst(changes: readonly AccessChangeDto[]): AccessChangeDto[] {
	return [...changes.filter((change) => change.review === 'closer'), ...changes.filter((change) => change.review !== 'closer')]
}

/**
 * The part of the input the request shows as it was sent (an environment's manifest), read only when asked for: the
 * summary above is what a person decides on, and this is the whole of it, written by the agent.
 */
function RequestRaw({ id, raw }: { id: string; raw: NonNullable<ApprovalRequestDto['raw']> }) {
	const [text, setText] = useState<string | null>(null)
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string | null>(null)

	async function show() {
		setBusy(true)
		setError(null)
		try {
			setText((await api.approvals.requests.raw({ id })).text)
		} catch (cause) {
			setError(cause instanceof ApiError ? cause.message : `The ${raw.label.toLowerCase()} could not be read.`)
		}
		setBusy(false)
	}

	return (
		<section className="request-raw">
			{text === null
				? (
					<button type="button" className="ghost" disabled={busy} onClick={() => void show()}>
						{busy ? 'Reading…' : `Show the ${raw.label.toLowerCase()} (${fmtBytes(raw.bytes)})`}
					</button>
				)
				: (
					<>
						<p className="muted small">{raw.label}, as the agent sent it</p>
						<pre className="agent-text" title="Written by the agent, not by Fabrika">{text}</pre>
					</>
				)}
			{error !== null && <p className="error-text">{error}</p>}
		</section>
	)
}

/** The role a grant gives, summarized as the access map summarizes it, with every action it holds. */
function RequestedRole({ role }: { role: AccessMapRoleDto }) {
	const held = [...role.actions, ...role.via.flatMap((via) => via.actions.map((action) => `${action} through ${via.relation}`))]
	return (
		<div className="request-role">
			<p>
				<Chip>{role.role}</Chip> <span className="small">{roleSummary(role)}</span>
			</p>
			{held.length > 0 && <p className="muted small">{held.join(', ')}</p>}
			{(role.mayGive ?? []).map((given) => (
				<p key={given.role} className="small">
					May give others {given.role}, {given.scope === null ? 'application-wide' : `in a ${given.scope}${given.created === true ? ' they create' : ''}`}:
					{' '}
					{given.may.join(', ')}
				</p>
			))}
			{(role.mayCreate ?? []).map((given) => (
				<p key={given.role} className="small">
					Who creates a {given.scope ?? 'place'} holds {given.role} there: {given.may.join(', ')}
				</p>
			))}
		</div>
	)
}

/** IAM's own grant request an agent's approved grant became, where the application's grants wait (ADR-0083 §4). */
function grantRequestOf(result: ApprovalRequestDto['result']): string | null {
	const linked = typeof result === 'object' && result !== null && !Array.isArray(result) ? result['grantRequest'] : undefined
	const id = typeof linked === 'object' && linked !== null && !Array.isArray(linked) ? linked['id'] : undefined
	return typeof id === 'string' ? id : null
}

/** Where the key an approved request issued is now; the page never sees the key itself. */
function deliveryText(delivery: NonNullable<ApprovalRequestDto['delivery']>): string {
	switch (delivery.state) {
		case 'waiting':
			return `IAM issued the key, encrypted to the agent's public key. It waits for the agent to fetch it once, until ${
				fmtDate(delivery.deadline)
			}; a key nobody fetched by then is revoked.`
		case 'fetched':
			return 'IAM issued the key, and the agent fetched it; Control no longer holds it.'
		case 'expired':
			return `Nobody fetched the key by ${fmtDate(delivery.deadline)}, so Control dropped it and is revoking it in IAM.`
		case 'revoked':
			return `Nobody fetched the key by ${fmtDate(delivery.deadline)}, so Control dropped it and revoked it in IAM.`
	}
}

/** What happened once a person decided: the result, or why it did not run. */
export function RequestOutcome({ request }: { request: ApprovalRequestDto }) {
	if (request.state === 'pending' || request.state === 'rejected') return null
	if (request.state === 'expired') {
		return <p className="hint">Nobody decided this request before {fmtDate(request.deadline)}, so it expired and changed nothing.</p>
	}
	const heldByIam = request.state === 'executed' && grantRequestOf(request.result) !== null
	const delivery = request.delivery
	return (
		<section>
			{request.state === 'executed' && !heldByIam && delivery === undefined && <p className="hint">It was done.</p>}
			{delivery !== undefined && <p className="hint">{deliveryText(delivery)}</p>}
			{heldByIam && (
				<p className="hint">
					The application's grants wait for approval, so IAM holds this grant until another administrator of the application approves it under{' '}
					<Link to="approvals">Approvals</Link>; nothing is granted until then.
				</p>
			)}
			{(request.state === 'approved' || request.state === 'executing') && <p className="hint">It is being carried out.</p>}
			{request.state === 'unknown' && <p className="hint">Control did not see how it ended and follows it; this page shows the outcome once known.</p>}
			{request.state === 'stale' && <p className="hint">It was not carried out; the agent asks again.</p>}
			{request.error !== undefined && <p className={request.state === 'unknown' ? 'muted' : 'error-text'}>{request.error}</p>}
			{request.result !== undefined && <pre className="request-result">{JSON.stringify(request.result, null, 2)}</pre>}
			{isFinalApprovalRequestState(request.state) && request.operationId !== undefined && (
				<p className="muted small">
					Operation <code>{request.operationId}</code>
				</p>
			)}
		</section>
	)
}

/**
 * Approve or refuse a pending request. `me` is the signed-in principal and `now` the time in unix seconds: past the
 * deadline Control refuses both; the first of two approvers waits for a second person; the requester's own person may
 * only refuse where the environment says so; a request this Control cannot describe may only be refused. A decision that
 * takes a passkey waits for its check on IAM's page.
 */
export function RequestDecision({ request, me, now, onDone }: {
	request: ApprovalRequestDto
	me: string | null
	now: number
	onDone: (decision: 'approve' | 'reject') => void
}) {
	const [busy, setBusy] = useState(false)
	const [failure, setFailure] = useState<DecisionFailure | null>(null)
	const [rejecting, setRejecting] = useState(false)
	const [check, setCheck] = useState<PasskeyCheck<void> | null>(null)
	const [pending, setPending] = useState<'approve' | 'reject'>('approve')

	if (request.deadline <= now) {
		return (
			<section id={DECISION_PLATE_ID} className="card decision-plate" aria-label="Decision">
				<div className="card-body">
					<p className="hint">Nobody decided this request before {fmtDate(request.deadline)}, so it expired and changes nothing.</p>
				</div>
			</section>
		)
	}
	const approvedByMe = request.partialApproval !== undefined && request.partialApproval.principalId === me
	const blocked = requesterBlocks(request.requesterMayApprove, request.requester.personId, me)
	const turn = requestPageTurn(request, me)
	const steps = request.description.steps?.length ?? 1

	async function decide(decision: 'approve' | 'reject') {
		setBusy(true)
		setFailure(null)
		setPending(decision)
		const item = { id: request.id, decision, inputDigest: request.inputDigest }
		try {
			const started = await startDecision(
				request.stepUp,
				() => api.approvals.requests.challenge(item),
				async (stepUp) => {
					await api.approvals.requests.decide(stepUp === undefined ? item : { ...item, stepUp })
				},
				'decision',
			)
			if (started.kind === 'posted') {
				onDone(decision)
				return
			}
			setCheck(started.check)
		} catch (cause) {
			setFailure(decisionFailure(cause))
		}
		setBusy(false)
	}

	const given = request.approvers === 2
		? request.partialApproval === undefined
			? 'Two different people approve it: none has yet'
			: `1 of 2 approvals given, by ${request.partialApproval.label} ${fmtAgo(request.partialApproval.at)}`
		: null
	return (
		<section id={DECISION_PLATE_ID} className="card decision-plate" aria-label="Decision">
			<div className="card-body">
				<div className="decision-plate-head">
					<Status lamp={turn.lamp}>{turn.text}</Status>
					{request.described && given !== null && <span className="muted small">{given}</span>}
					<span className="muted small">Decide by {fmtDate(request.deadline)}</span>
				</div>
				<p className="hint">
					{request.described ? 'Approving carries it out now, as you, with the requester recorded beside you. ' : ''}
					Refusing changes nothing; the agent may ask again.
				</p>
				<StepUpHint stepUp={request.stepUp} item="request" />
				{check !== null
					? (
						<PasskeyCheckPrompt
							check={check}
							onDone={() => {
								// As after a decision without a passkey: nothing to decide again while the page refetches.
								setBusy(true)
								setCheck(null)
								onDone(pending)
							}}
							onCancel={() => setCheck(null)}
						/>
					)
					: request.decideRefusal !== undefined
					? (
						<div className="decision-plate-actions">
							<span className="muted decision-note">You may not decide this request: {request.decideRefusal}</span>
						</div>
					)
					: (
						<div className="decision-plate-actions">
							{!request.described
								? <span className="muted decision-note">This Control cannot show what the request does, so it cannot be approved here.</span>
								: request.approveRefusal !== undefined
								? <span className="muted decision-note">You may refuse it, not approve it: {request.approveRefusal}</span>
								: approvedByMe
								? <span className="muted decision-note">Waiting for a second person</span>
								: blocked !== null
								? <span className="muted decision-note">{requesterBlockText(blocked, 'request')}</span>
								: (
									<button type="button" className="primary" disabled={busy} onClick={() => void decide('approve')}>
										{busy && pending === 'approve' ? 'Recording…' : steps > 1 ? `Approve all ${steps} steps` : 'Approve'}
									</button>
								)}
							<button type="button" className="danger" disabled={busy} onClick={() => setRejecting(true)}>
								Refuse
							</button>
						</div>
					)}
				{failure !== null && <DecisionFailureNotice failure={failure} />}
			</div>
			{rejecting && (
				<ConfirmDialog
					title="Refuse the request"
					confirmLabel="Refuse"
					body={<p>Refuse this request? Nothing it asks for happens.</p>}
					onConfirm={() => decide('reject')}
					onClose={() => setRejecting(false)}
				/>
			)}
		</section>
	)
}
