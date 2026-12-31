// Approving the waiting secrets and variables of one environment together (ADR-0083 §5): which requests may be ticked,
// what one press sends, how each ended, and when the page leads on to the deploy. Each request is still decided on its
// own, by the call its own page makes. The console decides nothing: Control checks every rule here again.

import { RpcError } from '@fabrika/app'
import { type ApprovalRequestTarget, CONTROL_ACTIONS } from '@fabrika/control-contract'
import type { ApprovalRequestDto, ConsoleAccessDto } from './api'
import { holdsAtApp } from './console-access'
import { requesterBlocks } from './environment-protection'

/**
 * The kinds a person may tick, what each writes, and the action that shows its value and lets a person approve it. Chosen
 * by kind, never by category: a token key rotation is `secrets` too. A kind a later release adds is not ticked until it
 * is named here.
 */
const VALUE_KINDS: ReadonlyMap<string, { readonly type: ApprovalRequestTarget['type']; readonly action: string }> = new Map([
	['apps.secrets.put', { type: 'secret', action: CONTROL_ACTIONS.SECRET_MANAGE }],
	['vault.set', { type: 'secret', action: CONTROL_ACTIONS.SECRET_MANAGE }],
	['vault.rotate', { type: 'secret', action: CONTROL_ACTIONS.SECRET_MANAGE }],
	['apps.variables.put', { type: 'variable', action: CONTROL_ACTIONS.APP_MANAGE }],
])

/** Whether the request writes the value of a secret or a variable, which the environment's page can approve with others. */
export function writesValue(request: Pick<ApprovalRequestDto, 'kind'>): boolean {
	return VALUE_KINDS.has(request.kind)
}

/** What the page knows of its reader and of the other requests when it says what may be ticked. */
export interface TogetherView {
	/** The requests waiting at the page's coordinates. */
	readonly pending: readonly ApprovalRequestDto[]
	readonly results: ReadonlyMap<string, ItemResult>
	/** What the reader may use; null when Control did not say, and nothing may then be ticked. */
	readonly access: ConsoleAccessDto | null
	readonly me: string | null
	/** Unix seconds. */
	readonly now: number
}

/** Why the request may not be ticked, in the page's words; null when it may. */
export function whyNotTicked(request: ApprovalRequestDto, view: TogetherView): string | null {
	const kind = VALUE_KINDS.get(request.kind)
	if (kind === undefined) return 'It is decided on its own page.'
	if (!request.described) return 'This Control cannot show what it does, so it can only be refused.'
	if (request.target === undefined || request.target.type !== kind.type) return 'It is decided on its own page.'
	if (replaced(request, view)) return `A newer request for the same ${kind.type} takes its place. Approving this one would write the older value.`
	if (request.deadline <= view.now) return 'Nobody decided it before its deadline, so it expired.'
	if (view.access === null) return 'The console could not read what you may approve. Reload, or decide it on its own page.'
	if (!holdsAtApp(view.access, kind.action, request.appId)) {
		return `Its value is hidden from you: approving it takes \`${kind.action}\`. Another person decides it.`
	}
	if (view.me !== null && request.partialApproval?.principalId === view.me) return 'You approved it. A second, different person decides.'
	const blocked = requesterBlocks(request.requesterMayApprove, request.requester.personId, view.me)
	if (blocked === 'you') return 'It was asked for on your behalf, and here another person decides that.'
	if (blocked === 'nobody') return 'A service key asked for it, and here nobody can approve that. It can be refused.'
	if (request.stepUp !== 'none') return 'Approving it takes a passkey, one request at a time.'
	return null
}

/** Whether a newer request of the same target waits, a delete included, or was carried out from this page. */
export function replaced(request: ApprovalRequestDto, view: Pick<TogetherView, 'pending' | 'results' | 'now'>): boolean {
	const waits = view.pending.some((other) => other.deadline > view.now && replaces(other, request))
	return waits || [...view.results.values()].some((result) => result.request.state === 'executed' && replaces(result.request, request))
}

function replaces(newer: ApprovalRequestDto, older: ApprovalRequestDto): boolean {
	return newer.appId === older.appId && newer.env === older.env && newer.target !== undefined && older.target !== undefined
		&& newer.target.type === older.target.type && newer.target.name === older.target.name && byAge(older, newer) < 0
}

/** Oldest first; ids are UUIDv7, so they order the requests of one second. */
export function byAge(a: ApprovalRequestDto, b: ApprovalRequestDto): number {
	return a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

/** The ticks as the page holds them: by a request's id, the request as it stood on the page when it was ticked. */
export type Ticks = ReadonlyMap<string, ApprovalRequestDto>

/** The ticked requests that may still be ticked and are the ones shown when they were; what a press sends. */
export function tickedRequests(ticks: Ticks, view: TogetherView): ApprovalRequestDto[] {
	return view.pending
		.filter((request) => {
			const shown = ticks.get(request.id)
			return shown?.inputDigest === request.inputDigest && sameApproval(shown, request) && whyNotTicked(request, view) === null
		})
		.sort(byAge)
}

/**
 * The ticked requests another person approved since. An approval that would have been the first of two now carries the
 * change out, so the tick no longer counts until the person ticks it again.
 */
export function approvedSinceTicked(ticks: Ticks, view: TogetherView): ApprovalRequestDto[] {
	return view.pending.filter((request) => {
		const shown = ticks.get(request.id)
		return shown !== undefined && !sameApproval(shown, request) && whyNotTicked(request, view) === null
	})
}

function sameApproval(a: ApprovalRequestDto, b: ApprovalRequestDto): boolean {
	return a.partialApproval?.principalId === b.partialApproval?.principalId
}

/**
 * A listed request as Control last answered it: a press may have read a first approval that the list does not hold yet.
 * While a request waits, a first approval is only ever added, so the copy that has one is the newer.
 */
export function latest(listed: ApprovalRequestDto, result: ItemResult | undefined): ApprovalRequestDto {
	const read = result?.request
	return read?.state === 'pending' && read.partialApproval !== undefined && listed.partialApproval === undefined ? read : listed
}

/** How one request of a press ended, as Control last answered it. */
export interface ItemResult {
	readonly request: ApprovalRequestDto
	/** Why it still waits, when the press did not get it decided. */
	readonly problem?: string
	/** The person refused it on this page, so nothing waits for it. */
	readonly refusedHere?: true
}

/**
 * Where a request stands after a press, read from its state: a call that succeeds may still have changed nothing
 * (`stale`), or have recorded only the first of two approvals. `second` is the reader's own first approval; after another
 * person's it still `waits` for the reader, `me`.
 */
export type Standing = 'done' | 'waits' | 'second' | 'following' | 'closed'

export function standing({ request }: ItemResult, me: string | null): Standing {
	switch (request.state) {
		case 'executed':
			return 'done'
		case 'pending':
			return me !== null && request.partialApproval?.principalId === me ? 'second' : 'waits'
		case 'approved':
		case 'executing':
		case 'unknown':
			return 'following'
		case 'rejected':
		case 'expired':
		case 'failed':
		case 'stale':
			return 'closed'
	}
}

export interface DecisionPort {
	/** Approve the request with the digest shown. */
	approve(request: ApprovalRequestDto): Promise<ApprovalRequestDto>
	read(id: string): Promise<ApprovalRequestDto>
}

/**
 * Approve the requests one after another, each with the digest the page showed. They do not depend on each other, so one
 * Control refuses does not stop the rest; an answer that never came does, since the next may not arrive either.
 */
export async function approveInTurn(
	requests: readonly ApprovalRequestDto[],
	port: DecisionPort,
	report: (result: ItemResult) => void,
): Promise<void> {
	for (const [index, request] of requests.entries()) {
		try {
			report({ request: await port.approve(request) })
		} catch (cause) {
			const refused = cause instanceof RpcError && cause.httpStatus !== undefined && cause.httpStatus >= 400 && cause.httpStatus < 500
			report(await readBack(request, port, refused ? cause.message : 'No answer came, so it may not have been approved.'))
			if (refused && cause.httpStatus !== 401) continue
			for (const unsent of requests.slice(index + 1)) report({ request: unsent, problem: 'It was not sent, because the press stopped before it.' })
			return
		}
	}
}

/** What became of a request whose approval did not answer with one: somebody else, or the lost call itself, may have decided it. */
async function readBack(request: ApprovalRequestDto, port: DecisionPort, problem: string): Promise<ItemResult> {
	try {
		const now = await port.read(request.id)
		return now.state === 'pending' ? { request: now, problem } : { request: now }
	} catch {
		return { request, problem }
	}
}

/**
 * What keeps the page from leading on to the deploy, one sentence each; empty when nothing does. A deploy that publishes
 * puts every request still waiting out of date, so each one ticked has to be carried out first. One that is closed is
 * made up for by a newer request for the same thing. One in `approvedSince` lost its tick to another person's approval
 * (`approvedSinceTicked`), not to the reader's choice, so it holds the deploy back too.
 */
export function deployHolds(
	ticked: readonly ApprovalRequestDto[],
	approvedSince: readonly ApprovalRequestDto[],
	{ pending, results, me }: Pick<TogetherView, 'pending' | 'results' | 'me'>,
): string[] {
	const holds: string[] = []
	if (approvedSince.length > 0) {
		const [them, carries] = approvedSince.length === 1 ? ['it', 'carries it'] : ['them', 'carries them']
		holds.push(`Another person approved ${names(approvedSince)} since you ticked ${them}, so your approval now ${carries} out. Tick again, or refuse.`)
	}
	const isTicked = (request: ApprovalRequestDto) => ticked.some((other) => other.id === request.id)
	const tried = ticked.filter((request) => results.has(request.id))
	const fresh = ticked.length - tried.length
	if (fresh > 0) {
		holds.push(`${count(fresh, 'ticked request is', 'ticked requests are')} not approved yet. Approve or untick ${fresh === 1 ? 'it' : 'them'}.`)
	}
	if (tried.length > 0) holds.push(`${names(tried)} still ${tried.length === 1 ? 'waits' : 'wait'}. Approve again, or untick.`)
	const executed = [...results.values()].filter((result) => standing(result, me) === 'done')
	const open = [...results.values()].filter((result) =>
		result.refusedHere !== true && !executed.some((done) => done === result || replaces(done.request, result.request))
	)
	const at = (where: Standing) => open.filter((result) => standing(result, me) === where).map((result) => result.request)
	const second = at('second').filter((request) => !isTicked(request))
	if (second.length > 0) holds.push(`${names(second)} ${second.length === 1 ? 'waits' : 'wait'} for a second person's approval.`)
	// One no longer on Control's list was decided elsewhere, and the page has not read how.
	const gone = at('waits').filter((request) => !isTicked(request) && !pending.some((other) => other.id === request.id))
	const following = [...at('following'), ...gone]
	if (following.length > 0) holds.push(`How ${names(following)} ended is not known yet.`)
	const closed = at('closed')
	if (closed.length > 0) holds.push(`${names(closed)} ${closed.length === 1 ? 'was' : 'were'} not carried out. The agent has to ask again.`)
	return holds
}

function names(requests: readonly ApprovalRequestDto[]): string {
	return requests.map((request) => request.target?.name ?? request.kind).join(', ')
}

export function count(n: number, one: string, many: string): string {
	return `${n} ${n === 1 ? one : many}`
}

/** "2 secrets, 1 variable". */
export function valueCounts(requests: readonly ApprovalRequestDto[]): string {
	const of = (type: ApprovalRequestTarget['type']) => requests.filter((request) => VALUE_KINDS.get(request.kind)?.type === type).length
	return [of('secret') > 0 ? count(of('secret'), 'secret', 'secrets') : '', of('variable') > 0 ? count(of('variable'), 'variable', 'variables') : '']
		.filter((part) => part !== '')
		.join(', ')
}

/** Coordinates where a secret or a variable waits together with something else. */
export interface TogetherGroup {
	readonly appId: string
	readonly env: string
	readonly values: readonly ApprovalRequestDto[]
	readonly others: number
	readonly deploys: number
}

export function togetherGroups(
	requests: readonly ApprovalRequestDto[],
	deploys: readonly { readonly run: { readonly appId: string; readonly env: string; readonly status: string } }[],
): TogetherGroup[] {
	const groups = new Map<string, TogetherGroup>()
	for (const { appId, env } of requests.filter(writesValue)) {
		const key = JSON.stringify([appId, env])
		if (groups.has(key)) continue
		const here = requests.filter((request) => request.appId === appId && request.env === env)
		const values = here.filter(writesValue)
		const waiting = deploys.filter(({ run }) => run.appId === appId && run.env === env && run.status === 'awaiting_approval')
		groups.set(key, { appId, env, values, others: here.length - values.length, deploys: waiting.length })
	}
	return [...groups.values()].filter((group) => group.values.length + group.others + group.deploys > 1)
}
