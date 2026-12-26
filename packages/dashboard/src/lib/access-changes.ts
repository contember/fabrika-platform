// The three effects of an access change line (ADR-0050 §3), in the order the console shows them, and how the list and
// the approval page name each one; the approval page's group titles, its review reasons and where a decided run stands.

import {
	type AccessChangeDto,
	type ApprovalDto,
	callerGroupTitle,
	type ChangeSubjectKind,
	type SurfaceEndpointDto,
	type SurfaceNoteDto,
	type SurfaceNoteTopic,
	type SurfaceReach,
} from '@fabrika/control-contract'
import { type Lamp, runLamp } from '../components/Status'
import { changeWaits } from './environment-protection'
import { shortSha } from './format'

export type AccessEffect = AccessChangeDto['effect']

export interface EffectSection {
	readonly effect: AccessEffect
	/** The approval page's section heading. */
	readonly title: string
	/** How a summary says the effect to a person who has not opened the approval: `more access in 2 places`. */
	readonly words: string
	readonly icon: 'alert' | 'check' | 'arrow-right'
	readonly hint?: string
}

export const EFFECT_SECTIONS: readonly EffectSection[] = [
	{ effect: 'widens', title: 'Widens access', words: 'more access', icon: 'alert' },
	{ effect: 'narrows', title: 'Narrows access', words: 'less access', icon: 'check' },
	{
		effect: 'neutral',
		title: 'Access unchanged',
		words: 'access unchanged',
		icon: 'arrow-right',
		hint: 'These lines admit no one new and take nothing away, for example a path another endpoint now answers for the same callers.',
	},
]

export function changesWith(changes: readonly AccessChangeDto[], effect: AccessEffect): AccessChangeDto[] {
	return changes.filter((change) => change.effect === effect)
}

/**
 * `more access in 2 places, less access in 1 place`, leaving out an effect no line has, and the unchanged lines unless
 * they are all there is; the same on every page.
 */
export function effectCounts(changes: readonly AccessChangeDto[]): string {
	const counts = EFFECT_SECTIONS
		.map((section) => ({ effect: section.effect, count: changesWith(changes, section.effect).length, words: section.words }))
		.filter(({ count }) => count > 0)
	// Lines that leave access as it was are news only when nothing else changes: a summary leads with what a person weighs.
	const weighed = counts.some(({ effect }) => effect !== 'neutral') ? counts.filter(({ effect }) => effect !== 'neutral') : counts
	return weighed
		.map(({ count, words }) => `${words} in ${count} ${count === 1 ? 'place' : 'places'}`)
		.join(', ')
}

/** One waiting deploy in one line: `Deploy of 35d7f69: more access in 2 places, less access in 1 place`. */
export function waitingDeploySummary(approval: Pick<ApprovalDto, 'run' | 'changes'>): string {
	const counts = effectCounts(approval.changes)
	return `Deploy of ${shortSha(approval.run.commitSha)}: ${counts === '' ? 'no access change' : counts}`
}

/** A note of what stands in front of an endpoint; one from a Control that sent text alone has no topic. */
export type ShownNote = Pick<SurfaceNoteDto, 'text'> & Partial<Pick<SurfaceNoteDto, 'topic' | 'default'>>

/** An endpoint's notes with what each is about, or as text alone when Control sent no facts. */
export function surfaceNotes(endpoint: SurfaceEndpointDto): ShownNote[] {
	return endpoint.noteFacts ?? endpoint.notes.map((text) => ({ text }))
}

/**
 * The surface notes a line says already. The line of a new MCP tool holds the whole tool and lists no topic itself: a
 * Control released before the topic would refuse to read the stored line.
 */
export function statedTopics({ rule, effect, states = [] }: AccessChangeDto): readonly SurfaceNoteTopic[] {
	return rule === 'endpoint.tool' && effect === 'widens' ? [...states, 'tool'] : states
}

/** The same, inside a sentence: `reached by machines and signed-in people`. */
export function callerGroupPhrase(reach: SurfaceReach, mount?: string, people?: true): string {
	return reach === 'anyone' ? 'anyone without signing in' : callerGroupTitle(reach, mount, people).replace(/^\w/, (first) => first.toLowerCase())
}

export const SUBJECT_TITLES: Record<ChangeSubjectKind, string> = {
	application: 'The application',
	endpoint: 'Endpoints',
	mount: 'Mounts',
	dimension: 'Dimensions',
	action: 'Actions',
	role: 'Roles',
	table: 'Tables',
	'file-collection': 'File collections',
	'file-kind': 'File kinds',
	job: 'Jobs',
	export: 'Exports',
	import: 'Imports',
	token: 'Token purposes',
	csp: 'Content security policy',
	migration: 'Migrations',
	service: 'Private services',
}

/**
 * Why a line needs closer review, one fixed sentence per reason (ADR-0050 §7). A line that starts a job when anyone
 * calls says which job anyone sets off.
 */
export function reviewReason(change: AccessChangeDto): string | null {
	if (change.review !== 'closer') return null
	if (change.rule === 'endpoint.tool') {
		return "A model outside the installation reads these words and the tool's answers: read what the procedure answers."
	}
	switch (change.reason) {
		case 'off-road':
			return 'A step off the paved road: read the code behind it, not only this line.'
		case 'anyone-calls':
			return change.consequence === undefined
				? 'Anyone on the internet sets this off, without signing in.'
				: `Anyone on the internet decides when job \`${change.consequence.job}\` runs.`
		case 'get-mutation':
			return 'It changes state on a GET: a link scanner that opens the URL sets it off.'
		case 'people':
			return 'It shows who people are: who holds a role, or labels that spell their email addresses.'
		case 'adoption':
			return "It moves stored files under a table's policy, or deletes the ones no column took."
		case 'terminal':
			return "The application decides who is signed in on a shared computer, within the terminal's ceiling."
		case 'deletes-data':
			return 'It deletes, overwrites or may change stored data, and no later deploy brings it back. Unless the line says otherwise, an environment that holds data is backed up, or gets a restore point, before the migration runs; an empty one has nothing to keep.'
		case 'service':
			return 'It runs an image no check reads: a person approves which image, and how large, on a protected environment.'
		case undefined:
			return null
	}
}

/** Where a run stands: approval and publication are two steps, and a refused or cancelled run says so (ADR-0050 §2). */
export function approvalStage(approval: ApprovalDto): { readonly lamp: Lamp; readonly text: string } {
	const { run } = approval
	// Control records why a run failed without deploying; a run decided before it did falls through to the lines below.
	if (run.failureCause === 'rejected') return { lamp: 'stop', text: 'Refused by a person' }
	if (run.failureCause === 'expired') return { lamp: 'stop', text: 'Expired: nobody decided before the deadline' }
	const approved = approval.approval !== null
	if (run.cancelRequestedAt !== null) {
		if (run.status === 'failed') return { lamp: 'stop', text: approved ? 'Approved, then cancelled' : 'Cancelled' }
		// Cancellation never rolls back: a run whose publication won first succeeded (ADR-0044).
		if (run.status === 'succeeded') return { lamp: 'ok', text: 'Published before the cancellation took effect' }
		return { lamp: 'run', text: 'Cancelling' }
	}
	// An older run never deploys over a newer one: a newer run's approval or success fails this one (ADR-0050 §6).
	if (approval.supersededBy !== undefined) {
		return {
			lamp: 'stop',
			text: `${approved ? 'Approved, then superseded' : 'Superseded'}: a newer run was approved or published first, so this one did not deploy`,
		}
	}
	if (run.status === 'awaiting_approval') {
		return approval.approval?.holds === false
			? { lamp: 'stop', text: 'Approval lapsed: an older run published another change first, and this one still widens access against it' }
			: { lamp: 'wait', text: 'Waiting for a decision' }
	}
	if (!approved) return unapproved(approval)
	switch (run.status) {
		case 'pending':
			return { lamp: 'idle', text: 'Approved, waiting to run' }
		case 'running':
			return { lamp: 'run', text: 'Approved, running' }
		case 'succeeded':
			return { lamp: 'ok', text: 'Approved and published' }
		case 'failed':
			return { lamp: 'stop', text: 'Approved, then failed' }
	}
}

/**
 * A run without an approval: one that waited and was refused before Control recorded a failure cause (a refusal is the
 * only way out of waiting without an approval or a cancellation), or one that never waited, because its change narrows
 * or its environment is unprotected.
 */
function unapproved(approval: ApprovalDto): { readonly lamp: Lamp; readonly text: string } {
	const { run, protected: guarded } = approval
	if (changeWaits(approval) && guarded && run.status === 'failed') return { lamp: 'stop', text: 'Refused' }
	switch (run.status) {
		case 'pending':
		case 'running':
			return { lamp: runLamp(run.status), text: 'Publishing without waiting for approval' }
		case 'succeeded':
			return { lamp: 'ok', text: 'Published without waiting for approval' }
		case 'failed':
			return { lamp: 'stop', text: 'Failed without waiting for approval' }
		case 'awaiting_approval':
			return { lamp: 'wait', text: 'Waiting for a decision' }
	}
}
