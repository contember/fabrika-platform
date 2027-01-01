import { createPage, Link } from '@buzola/router'
import { ALL_ENVIRONMENTS, APPROVAL_REQUEST_LIST_LIMIT } from '@fabrika/control-contract'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ConfirmDialog } from '../../../components/ConfirmDialog'
import { Icon } from '../../../components/Icon'
import { reloadable } from '../../../components/Reloadable'
import { Chip, Status } from '../../../components/Status'
import { Words } from '../../../components/Words'
import { api, type ApprovalDto, type ApprovalRequestDto, type ConsoleAccessDto, quietControl } from '../../../lib/api'
import {
	approvedSinceTicked,
	approveInTurn,
	byAge,
	count,
	deployHolds,
	type ItemResult,
	latest,
	replaced,
	standing,
	tickedRequests,
	type Ticks,
	type TogetherView,
	valueCounts,
	whyNotTicked,
} from '../../../lib/approve-together'
import { fmtAgo, shortSha } from '../../../lib/format'
import { consoleSession } from '../../../lib/session'
import { announceDecision } from '../../../lib/waiting-decisions'
import { useRefreshWhenChanged } from '../../../lib/waiting-refresh'
import { ApprovalRequestBody, REQUEST_STATE_TEXT, requestEnvLabel, requestLamp, RequestSummary } from '../requests/detail'

// The secrets and variables waiting at one environment (or at every environment of an application, `*`), approved
// together (ADR-0083 §5). Each one that can be ticked stands open, as on its own page; nothing starts ticked and nothing
// ticks them all. One press posts each ticked request's own decision with the digest shown here. The deploy that needs
// them is decided on its own page, linked at the end once every ticked request was carried out.

export default createPage()
	.params({ app: 'string', env: 'string' })
	.loader(async () => {
		const [requests, approvals, session] = await Promise.all([
			api.approvals.requests.list().then((list) => list.items),
			api.approvals.list().then((list) => list.items),
			consoleSession(),
		])
		return { requests, approvals, access: session.access, me: session.principal?.id ?? null }
	})
	.route('/approvals/environments/:app/:env')
	.render(reloadable(({ data, params, invalidate }) => {
		const { app, env } = params
		return <TogetherPage key={`${app} ${env}`} app={app} env={env} {...data} refresh={invalidate} />
	}))

/** What the page was read from, so a change elsewhere is told apart from the page as it stands. */
function snapshot(requests: readonly ApprovalRequestDto[], approvals: readonly ApprovalDto[], app: string): string {
	return JSON.stringify([
		requests.filter((request) => request.appId === app).map((request) => [request.id, request.partialApproval?.principalId ?? null]),
		approvals.filter(({ run }) => run.appId === app).map(({ run }) => [run.id, run.status]),
	])
}

function TogetherPage({ app, env, requests, approvals, access, me, refresh }: {
	app: string
	env: string
	requests: readonly ApprovalRequestDto[]
	approvals: readonly ApprovalDto[]
	access: ConsoleAccessDto | null
	me: string | null
	refresh: () => void
}) {
	const [ticks, setTicks] = useState<Ticks>(new Map())
	const [results, setResults] = useState<ReadonlyMap<string, ItemResult>>(new Map())
	const [busy, setBusy] = useState(false)
	const [refusing, setRefusing] = useState<ApprovalRequestDto | null>(null)
	const pressing = useRef(false)

	const now = Math.floor(Date.now() / 1000)
	const pending = requests.filter((request) => request.appId === app && request.env === env)
		.map((request) => latest(request, results.get(request.id)))
	const view: TogetherView = { pending, results, access, me, now }
	const ticked = tickedRequests(ticks, view)
	const approvedSince = approvedSinceTicked(ticks, view)
	/** Whether nothing was decided about the request here: it was not pressed, or the press left it as it was. */
	const undecided = ({ id }: ApprovalRequestDto) => {
		const result = results.get(id)
		return result === undefined || standing(result, me) === 'waits'
	}

	const report = useCallback((result: ItemResult) => {
		setResults((current) => new Map(current).set(result.request.id, result))
		// Only a request that still waits for this person keeps its tick: pressing again is the retry.
		if (standing(result, me) !== 'waits') setTicks((current) => without(current, result.request.id))
	}, [me])

	/** Read again what became of a request, and report it once its state moved. */
	const reread = useCallback(async (known: ApprovalRequestDto) => {
		const request = await quietControl.approvals.requests.get({ id: known.id }).catch(() => null)
		if (request !== null && request.state !== known.state) report({ request })
	}, [report])

	/** Read again every request of a press whose end the page does not know. */
	const follow = useCallback(async () => {
		const open = [...results.values()].filter((result) => result.refusedHere !== true && !['done', 'closed'].includes(standing(result, me)))
		await Promise.all(open.map((result) => reread(result.request)))
	}, [results, reread, me])

	// Runs when Control's lists were read again, on what the page held then. A tick is given up for good once its request
	// can no longer be ticked; one another person approved since stays known, unticked, until the reader decides. A ticked
	// or pressed one that left the list was decided elsewhere: the page reads how, since the deploy depends on it.
	useEffect(() => {
		if (pressing.current) return
		const waiting = new Set(pending.map((request) => request.id))
		const kept = new Set([...ticked, ...approvedSince].map((request) => request.id))
		const lost = [...ticks.values()].filter((request) => !kept.has(request.id))
		if (lost.length > 0) setTicks((current) => lost.reduce((next, request) => without(next, request.id), current))
		for (const request of lost) {
			if (waiting.has(request.id) || results.has(request.id)) continue
			report({ request })
			void reread(request)
		}
		for (const result of results.values()) {
			if (result.request.state === 'pending' && !waiting.has(result.request.id)) void reread(result.request)
		}
	}, [requests])

	const changed = useCallback(async () => {
		if (pressing.current) return false
		await follow()
		const [listed, deploys] = await Promise.all([quietControl.approvals.requests.list(), quietControl.approvals.list()])
		return !pressing.current && snapshot(listed.items, deploys.items, app) !== snapshot(requests, approvals, app)
	}, [follow, requests, approvals, app])
	useRefreshWhenChanged(changed, refresh)

	async function approve() {
		if (pressing.current) return
		pressing.current = true
		setBusy(true)
		await approveInTurn(ticked, {
			approve: (request) => api.approvals.requests.decide({ id: request.id, decision: 'approve', inputDigest: request.inputDigest }),
			read: (id) => api.approvals.requests.get({ id }),
		}, report)
		pressing.current = false
		setBusy(false)
		announceDecision('request')
		refresh()
	}

	async function refuse(request: ApprovalRequestDto) {
		const answer = await api.approvals.requests.decide({ id: request.id, decision: 'reject', inputDigest: request.inputDigest })
		report({ request: answer, refusedHere: true })
		announceDecision('request')
		refresh()
	}

	const answered = [...results.values()].map((result) => result.request).filter((request) => !pending.some((other) => other.id === request.id))
	const shown = [...pending, ...answered].sort(byAge)
	const open = shown.filter((request) => results.has(request.id) || whyNotTicked(request, view) === null)
	const elsewhere = shown.filter((request) => !open.includes(request))
	const layer = env === ALL_ENVIRONMENTS ? [] : requests.filter((request) => request.appId === app && request.env === ALL_ENVIRONMENTS)
	const label = requestEnvLabel(env)
	return (
		<>
			<div className="page-head">
				<Link to="approvals" className="back-link">
					<Icon name="chevron-left" size={14} />
					All approvals
				</Link>
				<h1>
					Secrets and variables · <Link to="apps/detail" params={{ id: app }}>{app}</Link>
				</h1>
				<div className="subtitle">
					<Chip>{label}</Chip>
					<span className="dot-sep">What waits here for your decision, approved together</span>
				</div>
			</div>
			{requests.length >= APPROVAL_REQUEST_LIST_LIMIT && (
				<p className="notice notice-bad">
					More requests wait than Control lists at once, so older ones may be missing from this page.
				</p>
			)}
			<section>
				<div className="section-head">
					<h2>To approve</h2>
					{open.length > 0 && <span className="section-count">{open.length}</span>}
				</div>
				{open.length === 0 && <p className="hint">No secret or variable waits in {label} that you can approve here.</p>}
				<div className="together-items">
					{open.map((request) => (
						<TogetherItem
							key={request.id}
							request={atHand(request, results.get(request.id))}
							result={results.get(request.id)}
							me={me}
							waits={pending.includes(request) && undecided(request)}
							why={whyNotTicked(request, view)}
							ticked={ticked.some((other) => other.id === request.id)}
							busy={busy}
							onTick={(on) => setTicks((current) => on ? new Map(current).set(request.id, request) : without(current, request.id))}
							onRefuse={() => setRefusing(request)}
						/>
					))}
				</div>
				{open.length > 0 && (
					<ApprovePlate
						ticked={ticked}
						left={pending.some((request) => undecided(request) && whyNotTicked(request, view) === null)}
						results={results}
						me={me}
						busy={busy}
						onApprove={() => void approve()}
					/>
				)}
			</section>
			{elsewhere.length > 0 && (
				<section>
					<div className="section-head">
						<h2>Not approved here</h2>
						<span className="section-count">{elsewhere.length}</span>
					</div>
					<RequestLines requests={elsewhere} why={(request) => whyNotTicked(request, view)} />
				</section>
			)}
			{layer.length > 0 && (
				<section>
					<div className="section-head">
						<h2>In every environment</h2>
						<span className="section-count">{layer.length}</span>
					</div>
					<p className="section-note">
						These reach {env} too. <Link to="approvals/environments/detail" params={{ app, env: ALL_ENVIRONMENTS }}>Review them on their own page</Link>.
					</p>
					<RequestLines requests={layer} />
				</section>
			)}
			{env === ALL_ENVIRONMENTS
				? <OtherEnvironments app={app} requests={requests} approvals={approvals} />
				: (
					<DeployNext
						env={env}
						deploys={approvals.filter(({ run }) => run.appId === app && run.env === env && run.status === 'awaiting_approval')}
						holds={deployHolds(ticked, approvedSince, view)}
						left={[...pending.filter((request) => !ticked.includes(request) && undecided(request)), ...layer]
							.filter((request) => request.deadline > now && !replaced(request, { pending: requests, results, now }))}
						busy={busy}
						onCheck={() => {
							void follow()
							refresh()
						}}
					/>
				)}
			{refusing !== null && (
				<ConfirmDialog
					title="Refuse the request"
					confirmLabel="Refuse"
					body={
						<p>
							Refuse “<RequestSummary request={refusing} />”? Nothing it asks for happens.
						</p>
					}
					onConfirm={() => refuse(refusing)}
					onClose={() => setRefusing(null)}
				/>
			)}
		</>
	)
}

/** The copy a card shows: the listed one while the request waits, since a result's may be older, then what it became. */
function atHand(listed: ApprovalRequestDto, result: ItemResult | undefined): ApprovalRequestDto {
	return result === undefined || result.request.state === 'pending' ? listed : result.request
}

function without<T>(map: ReadonlyMap<string, T>, id: string): ReadonlyMap<string, T> {
	if (!map.has(id)) return map
	const next = new Map(map)
	next.delete(id)
	return next
}

/** One request in full: its checkbox while it may be ticked, what became of it once a press sent it, and its refusal. */
function TogetherItem({ request, result, me, waits, why, ticked, busy, onTick, onRefuse }: {
	request: ApprovalRequestDto
	result: ItemResult | undefined
	me: string | null
	/** Whether it still waits for a decision this page can make. */
	waits: boolean
	why: string | null
	ticked: boolean
	busy: boolean
	onTick: (on: boolean) => void
	onRefuse: () => void
}) {
	const name = (
		<>
			{request.target?.type === 'variable' ? 'Variable' : 'Secret'} <span className="agent-text">{request.target?.name}</span>
		</>
	)
	const target = `${request.target?.type ?? 'request'} ${request.target?.name ?? ''}`
	return (
		<article className="card together-item" aria-label={target}>
			<div className="card-body">
				<div className="together-item-head">
					{waits && why === null
						? (
							<label className="checkbox">
								<input type="checkbox" checked={ticked} disabled={busy} onChange={(event) => onTick(event.target.checked)} />
								<strong>{name}</strong>
							</label>
						)
						: <strong>{name}</strong>}
					{result !== undefined && (
						<Status lamp={requestLamp(request.state)}>
							{standing({ request }, me) === 'second' ? 'First approval recorded, a second person decides' : REQUEST_STATE_TEXT[request.state]}
						</Status>
					)}
					<span className="spacer" />
					{waits && <button type="button" className="danger small" aria-label={`Refuse ${target}`} disabled={busy} onClick={onRefuse}>Refuse</button>}
				</div>
				{result?.problem !== undefined && <p className="error-text">{result.problem}</p>}
				{result !== undefined && request.error !== undefined && <p className="error-text">{request.error}</p>}
				{waits && why !== null && (
					<p className="small">
						<Words text={why} />
					</p>
				)}
				{request.approvers === 2 && waits && (
					<p className="small">
						{request.partialApproval === undefined
							? 'Two different people approve it: yours is the first.'
							: `1 of 2 approvals given, by ${request.partialApproval.label} ${fmtAgo(request.partialApproval.at)}.`}
						{request.partialApproval !== undefined && why === null && ' Yours carries it out.'}
					</p>
				)}
				<ApprovalRequestBody request={request} />
			</div>
		</article>
	)
}

/** The one press: what it approves, and what the last one did. */
function ApprovePlate({ ticked, left, results, me, busy, onApprove }: {
	ticked: readonly ApprovalRequestDto[]
	/** Whether a request may still be ticked. */
	left: boolean
	results: ReadonlyMap<string, ItemResult>
	me: string | null
	busy: boolean
	onApprove: () => void
}) {
	const pressed = [...results.values()].filter((result) => result.refusedHere !== true)
	const done = pressed.filter((result) => standing(result, me) === 'done').length
	const firsts = ticked.filter((request) => request.approvers === 2 && request.partialApproval === undefined).length
	const button = useRef<HTMLButtonElement>(null)
	const status = useRef<HTMLParagraphElement>(null)
	const wasBusy = useRef(false)
	// The press disables its own button, which drops the focus; it goes on to what the press did, unless it moved elsewhere.
	useEffect(() => {
		const ended = wasBusy.current && !busy
		wasBusy.current = busy
		const focused = document.activeElement
		if (ended && (focused === null || focused === document.body || focused === button.current)) status.current?.focus({ preventScroll: true })
	}, [busy])
	return (
		<section className="card decision-plate together-plate" aria-label="Approve">
			<div className="card-body">
				<p className="hint">
					Approving carries each one out now, as you, with the requester recorded beside you. One that fails does not stop the others.
					{firsts > 0 && ` ${count(firsts, 'ticked request takes', 'ticked requests take')} a second person after you, who carries it out.`}
				</p>
				<div className="decision-plate-actions">
					<button ref={button} type="button" className="primary" disabled={busy || ticked.length === 0} onClick={onApprove}>
						{busy ? 'Approving…' : ticked.length === 0 ? 'Approve' : `Approve ${ticked.length}: ${valueCounts(ticked)}`}
					</button>
					{ticked.length === 0 && !busy && (
						<span className="muted decision-note">{left ? 'Tick what you have read and agree with.' : 'Nothing is left to approve here.'}</span>
					)}
				</div>
				<p ref={status} tabIndex={-1} role="status" className="small together-status">
					{!busy && pressed.length > 0 && `${done} of ${pressed.length} done${done < pressed.length ? '; the others say above what happened' : ''}.`}
				</p>
			</div>
		</section>
	)
}

/** Requests decided on another page, a line each. */
function RequestLines({ requests, why }: { requests: readonly ApprovalRequestDto[]; why?: (request: ApprovalRequestDto) => string | null }) {
	return (
		<ul className="sheet together-list">
			{requests.map((request) => {
				const reason = why?.(request) ?? null
				return (
					<li key={request.id}>
						<div>
							<Link to="approvals/requests/detail" params={{ id: request.id }}>
								<RequestSummary request={request} />
							</Link>
							{reason !== null && (
								<div className="small muted">
									<Words text={reason} />
								</div>
							)}
						</div>
					</li>
				)
			})}
		</ul>
	)
}

/** The step after the values: the newest waiting deploy's own page, once nothing the person ticked is left undone. */
function DeployNext({ env, deploys, holds, left, busy, onCheck }: {
	env: string
	deploys: readonly ApprovalDto[]
	holds: readonly string[]
	left: readonly ApprovalRequestDto[]
	busy: boolean
	onCheck: () => void
}) {
	const newest = [...deploys].sort((a, b) => b.run.createdAt - a.run.createdAt || (a.run.id < b.run.id ? 1 : -1))[0]
	return (
		<section>
			<div className="section-head">
				<h2>Then the deploy</h2>
			</div>
			{newest === undefined ? <p className="hint">No deploy of {env} waits for approval.</p> : (
				<div className="card">
					<div className="card-body together-deploy">
						<p>
							Deploy <code>{shortSha(newest.run.commitSha)}</code> to <strong>{env}</strong> waits for approval, started {fmtAgo(newest.run.createdAt)}
							{deploys.length > 1 && `. It is the newest of ${deploys.length}: approving it drops the older ones`}.
						</p>
						{left.length > 0 && (
							<div className="notice notice-bad">
								<Icon name="alert" size={16} />
								<div>
									<strong>{count(left.length, 'request still waits and is not ticked.', 'requests still wait and are not ticked.')}</strong>{' '}
									A deploy that publishes puts waiting secrets and variables out of date, and the agent has to ask again.
									<ul>
										{left.map((request) => (
											<li key={request.id}>
												<RequestSummary request={request} />
											</li>
										))}
									</ul>
								</div>
							</div>
						)}
						{holds.length === 0 && !busy
							? (
								<p>
									<Link to="approvals/detail" params={{ id: newest.run.id }} className="btn">Review the deploy</Link>
								</p>
							)
							: (
								<>
									<p>
										<strong>Not yet.</strong> Everything you ticked has to be carried out first.
									</p>
									<ul>
										{holds.map((hold) => <li key={hold}>{hold}</li>)}
									</ul>
									<p>
										<button type="button" className="small" disabled={busy} onClick={onCheck}>Check again</button>
									</p>
								</>
							)}
					</div>
				</div>
			)}
		</section>
	)
}

/** From the all-environments page on to each environment where something still waits. */
function OtherEnvironments(
	{ app, requests, approvals }: { app: string; requests: readonly ApprovalRequestDto[]; approvals: readonly ApprovalDto[] },
) {
	const waiting = approvals.filter(({ run }) => run.appId === app && run.status === 'awaiting_approval').map(({ run }) => run.env)
	const asked = requests.filter((request) => request.appId === app && request.env !== ALL_ENVIRONMENTS).map((request) => request.env)
	const envs = [...new Set([...waiting, ...asked])].sort()
	if (envs.length === 0) return null
	return (
		<section>
			<div className="section-head">
				<h2>Then each environment</h2>
			</div>
			<p className="section-note">A deploy that publishes in any of them puts what still waits above out of date.</p>
			<ul className="sheet together-list">
				{envs.map((name) => (
					<li key={name}>
						<Link to="approvals/environments/detail" params={{ app, env: name }}>{name}</Link>
					</li>
				))}
			</ul>
		</section>
	)
}
