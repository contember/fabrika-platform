// An approval plan in the console's words (ADR-0050 §5): its state, what binds it, how long it holds, and its lines
// split by what each waits for at the deploy. The page decides nothing; Control judges every decision again.

import {
	type AccessChangeDto,
	type ApprovalDto,
	type ApprovalPlanDto,
	type ApprovalPlanLineDto,
	type ApprovalPlanState,
	PLAN_TTL_DAYS,
	type PlanBinding,
	type PlanEvidence,
} from '@fabrika/control-contract'
import type { Lamp } from '../components/Status'

export const PLAN_STATE_TEXT: Readonly<Record<ApprovalPlanState, string>> = {
	pending: 'Waiting for a decision',
	approved: 'Approved',
	rejected: 'Refused',
	expired: 'Expired',
	revoked: 'Revoked',
}

export function planLamp(state: ApprovalPlanState): Lamp {
	switch (state) {
		case 'approved':
			return 'ok'
		case 'pending':
			return 'idle'
		case 'rejected':
		case 'expired':
		case 'revoked':
			return 'stop'
	}
}

/** What an approved plan binds to, in the console's words. */
export function planBindingLabel(binding: PlanBinding): string {
	return binding === 'transition' ? 'The change from what runs' : 'The result alone'
}

/** What approves a plan, in the console's words. */
export function planEvidenceLabel(evidence: PlanEvidence): string {
	return evidence === 'console' ? 'A person in the console' : 'A person in the console, or a linked GitHub review'
}

/** A number of days an approved plan covers deploys, or null for one outside `planTtlDays`'s bounds. */
export function planTtl(text: string): number | null {
	const days = Number(text)
	return Number.isInteger(days) && days >= PLAN_TTL_DAYS.min && days <= PLAN_TTL_DAYS.max ? days : null
}

/** One subject the plan holds: its entry, the lines the approver reads for it, and what they wait for now. */
export interface PlannedSubject {
	readonly subject: string
	readonly entry: ApprovalPlanDto['entries'][number] | undefined
	readonly changes: readonly AccessChangeDto[]
	/** The strictest mode among its lines now: `plan` as when the plan was made, or what the policy changed it to. */
	readonly mode: ApprovalPlanLineDto['mode']
}

/**
 * The plan's lines: held by an entry, held under a binding Control no longer reads, not held but waiting for a person at
 * the deploy, or waiting for nothing.
 */
export interface PlanLines {
	readonly covered: readonly PlannedSubject[]
	readonly superseded: readonly AccessChangeDto[]
	readonly person: readonly AccessChangeDto[]
	readonly off: readonly AccessChangeDto[]
}

/**
 * Split the lines as Control marks them: a held line goes under its entry's subject, whatever the policy says of it now;
 * a superseded line on its own; any other line waits for a person at the deploy, or for nothing.
 */
export function planLines(plan: Pick<ApprovalPlanDto, 'lines' | 'entries'>): PlanLines {
	const subjects = new Map<string, ApprovalPlanLineDto[]>()
	const superseded: AccessChangeDto[] = []
	const person: AccessChangeDto[] = []
	const off: AccessChangeDto[] = []
	for (const line of plan.lines) {
		if (line.entry !== undefined) subjects.set(line.entry, [...(subjects.get(line.entry) ?? []), line])
		else if (line.superseded === true && line.mode !== 'off') superseded.push(line.change)
		else if (line.mode === 'off') off.push(line.change)
		else person.push(line.change)
	}
	const rank: Record<ApprovalPlanLineDto['mode'], number> = { off: 0, plan: 1, person: 2 }
	const covered = [...subjects].map(([subject, lines]) => ({
		subject,
		entry: plan.entries.find((entry) => entry.subject === subject),
		changes: lines.map((line) => line.change),
		mode: lines.reduce<ApprovalPlanLineDto['mode']>((strictest, line) => (rank[line.mode] > rank[strictest] ? line.mode : strictest), 'off'),
	}))
	return { covered, superseded, person, off }
}

/** An entry's subject as the page shows it: a SQL statement's 64-hex digest cut to its first 12 digits. */
export function subjectLabel(subject: string): string {
	const statement = /^(sql-statement:.*@[0-9a-f]{12})[0-9a-f]{52}$/.exec(subject)
	return statement?.[1] === undefined ? subject : `${statement[1]}…`
}

/** How many of the plan's subjects an approved plan still lets a deploy through on: those whose entry is active. */
export function liveSubjects(covered: readonly PlannedSubject[]): number {
	return covered.filter((subject) => subject.entry?.state === 'active').length
}

/** How many entries of an approved plan still cover a deploy. */
export function activeEntries(plan: Pick<ApprovalPlanDto, 'entries'>): number {
	return plan.entries.filter((entry) => entry.state === 'active').length
}

/**
 * A parked run split by what the environment's approved plans cover of it now (`ApprovalDto.planCoverage`): the run as
 * the person reads it, with only the lines no plan lets through, and the covered lines on their own.
 */
export function planCoverageSplit(approval: ApprovalDto): { readonly uncovered: ApprovalDto; readonly covered: readonly AccessChangeDto[] } {
	const lines = new Set(approval.planCoverage?.lines ?? [])
	if (lines.size === 0) return { uncovered: approval, covered: [] }
	return {
		uncovered: { ...approval, changes: approval.changes.filter((_, index) => !lines.has(index)) },
		covered: approval.changes.filter((_, index) => lines.has(index)),
	}
}
