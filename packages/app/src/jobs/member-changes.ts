// Who lost or regained access to the application (ADR-0111). The framework's job `MEMBER_CHANGES_JOB` asks IAM once a
// minute, with the token of the contract job that declares `memberChanges`, records where each person stands, and kicks
// that job when a change waits. It loses none: a page is recorded, and the job's kick written, in one transaction fenced by
// the reading job's lease; the cursor moves only after the last page; and once a day everyone is listed, which finds what a
// gap hid. Only IAM's own word makes a person erased: one a listing leaves out keeps its state, and Operations hears. The contract job reads what waits (`ctx.memberChanges.pending`) and marks each change handled
// in the transaction that handled it (`tx.memberChanges.done`), so a crash between the two delivers it again.

import type { IamMembership } from '@fabrika/auth'
import { ERASED_ACCESS_RETENTION_SECONDS, MEMBER_ACCESS_STATES, sha256Hex } from '@fabrika/auth-core'
import { QueryRefusedError } from '@fabrika/db'
import type { DataAccess, FrameworkTables, Session } from '@fabrika/db/framework'
import { uuidv7 } from '@fabrika/platform'
import { kickKey } from '../implement/invocation'
import type { WorkloadCredential } from '../implement/workload'
import type { OperationsReporter } from './report'
import type { HandledMemberChanges, MemberChange, PendingMemberChanges } from './types'

export { MEMBER_CHANGES_JOB, MEMBER_CHANGES_SCHEDULE } from './job-names'

export const MEMBER_CHANGES_LIMITS = Object.freeze({
	/** One reading's time; the next minute starts over from the cursor. */
	timeoutMs: 5 * 60_000,
	/** Everyone is listed this often: it finds what a gap hid. */
	listEveryMs: 24 * 60 * 60_000,
	/** Operations hears once a question went unanswered for this long, and then once per `reportEveryMs`. */
	silentMs: 15 * 60_000,
	reportEveryMs: 60 * 60_000,
	/** How far IAM's clock may lag this database's for a departure during the first reading to still count as one. */
	clockSkewMs: 2 * 60_000,
	/** What `pending` answers without a `limit`, and at most. */
	page: 50,
	maxPage: 500,
	/** How many people missing from a listing the log line names. */
	named: 20,
})

export interface MemberReadingParts {
	/** The contract job that declares `memberChanges`: whose token asks, and which is kicked. */
	readonly job: string
	readonly credential: Pick<WorkloadCredential, 'authority'>
	readonly iam: Pick<IamMembership, 'memberChanges'>
	/** Its transactions are fenced by the lease of the run that reads. */
	readonly data: Pick<DataAccess, 'transaction'>
	readonly tables: { readonly members: FrameworkTables['members']; readonly wakes: Pick<FrameworkTables['wakes'], 'now' | 'schedule'> }
}

/** IAM answered no page: it could not be reached, or refused. The reason is a fixed code. */
class Unanswered extends Error {
	override readonly name = 'Unanswered'
}

/**
 * One reading: the changes since the last one, and everyone when that is due. Answers the job to kick once the lease is
 * released, if any. A reading IAM did not answer succeeds with the cursor where it was, so the next minute asks again; a
 * long silence is reported.
 */
export async function readMemberChanges(parts: MemberReadingParts, reporter: OperationsReporter, signal: AbortSignal): Promise<readonly string[]> {
	const { data, iam, job, tables: { members, wakes } } = parts
	const { listEveryMs, clockSkewMs, silentMs, reportEveryMs } = MEMBER_CHANGES_LIMITS
	const requestId = uuidv7()
	let kicked = false

	const ask = async (since: number | null, after: string | null) => {
		signal.throwIfAborted()
		const authority = await parts.credential.authority()
		if (!authority.ok) throw new Unanswered(`key_${authority.reason}`)
		const answer = await iam.memberChanges({ credential: authority.token, requestId }, since, after ?? undefined).catch(() => {
			// The error may quote IAM's address; an IAM older than this operation throws too.
			throw new Unanswered('unavailable')
		})
		if (!answer.ok) throw new Unanswered(answer.reason)
		if (answer.next !== null && answer.next === after) throw new Unanswered('repeated_page')
		return answer
	}
	/** One transaction: what `work` records, and the job's kick when a change waits. */
	const store = (work: (session: Session) => Promise<boolean>): Promise<void> =>
		data.transaction(async (session) => {
			if (!(await members.kick(session, await work(session)))) return
			const dueAt = await wakes.now(session)
			// Durable, so a crash before the kick's run starts leaves it to the scheduler.
			await wakes.schedule({ job, reason: 'kick', dueAt, dedupe: kickKey(job, dueAt) }, session)
			kicked = true
		})
	/** Records every page of one reading; answers IAM's clock before the first page, where the next reading starts. */
	const read = async (since: number | null, from: number | null, seen?: (principalId: string) => void): Promise<number> => {
		let started: number | null = null
		let after: string | null = null
		do {
			const page = await ask(since, after)
			started ??= page.now
			await store((session) => members.record(session, page.changes, from))
			for (const { principalId } of page.changes) seen?.(principalId)
			after = page.next
		} while (after !== null)
		return started
	}

	try {
		const reading = await data.transaction((session) => members.reading(session))
		if (reading.since !== null) {
			const started = await read(reading.since, null)
			await reportGap(job, started - reading.since, reporter)
			await data.transaction((session) => members.ended(session, started, false))
		}
		if (reading.since === null || reading.listedAt === null || reading.now - reading.listedAt >= listEveryMs) {
			const listed = new Set<string>()
			const from = reading.since === null ? reading.startedAt - clockSkewMs : null
			const started = await read(null, from, (principalId) => listed.add(principalId))
			await compareListing(parts, listed, reporter)
			await data.transaction((session) => members.ended(session, started, true))
		}
		await store(async (session) => {
			await members.answered(session)
			// The job may have handled a part of what waited: it is kicked for the rest.
			return false
		})
	} catch (error) {
		if (!(error instanceof Unanswered)) throw error
		console.error(`fabrika: job '${job}' heard nothing about people's access: IAM did not answer (${error.message}); the next minute asks again`)
		const silent = await data.transaction((session) => members.claimSilence(session, silentMs, reportEveryMs))
		if (silent !== null) {
			await reporter.report({
				fingerprint: ['fabrika-member-changes-unanswered'],
				type: 'MemberChangesUnanswered',
				message: `IAM has not answered in full who lost access to the application for ${
					Math.floor(silent / 60_000)
				} min; job '${job}' hears of the rest once IAM does`,
				tags: { job, code: error.message },
			})
		}
	}
	return kicked ? [job] : []
}

/**
 * What a complete listing leaves out. IAM names a person of the application for as long as it knows it, and an erased one
 * for 30 days, by which time the reading of each minute recorded the erasure: once the job handled that, the id goes. Anyone
 * else who is missing contradicts what IAM said before. The application may have asked another IAM, or one restored from an
 * old backup, or nobody asked for longer than those 30 days, and no answer tells these apart. The job that hears `erased`
 * deletes, so absence never makes a person erased, however long it lasts: the person keeps its state, and Operations hears
 * with every listing until an administrator settled it.
 */
async function compareListing(
	{ data, job, tables: { members } }: MemberReadingParts,
	listed: ReadonlySet<string>,
	reporter: OperationsReporter,
): Promise<void> {
	const missing: string[] = []
	let after: string | null = null
	do {
		const from: string | null = after
		const page: Awaited<ReturnType<typeof members.recorded>> = await data.transaction((session) =>
			members.recorded(session, from, MEMBER_CHANGES_LIMITS.maxPage)
		)
		const unlisted = page.filter(({ principalId }) => !listed.has(principalId))
		const erased = unlisted.filter((person) => person.erased).map(({ principalId }) => principalId)
		if (erased.length > 0) await data.transaction((session) => members.forget(session, erased))
		missing.push(...unlisted.filter((person) => !person.erased).map(({ principalId }) => principalId))
		after = page.length < MEMBER_CHANGES_LIMITS.maxPage ? null : (page.at(-1)?.principalId ?? null)
	} while (after !== null)
	if (missing.length === 0) return
	const named = missing.slice(0, MEMBER_CHANGES_LIMITS.named).join(', ')
	console.error(
		`fabrika: IAM's list of the application's people names ${listed.size} and leaves out ${missing.length} the application knows; nobody is taken for erased: ${named}${
			missing.length > MEMBER_CHANGES_LIMITS.named ? ', ...' : ''
		}`,
	)
	await reporter.report({
		// One issue per set of missing people: ignoring it settles those, and the next one who goes missing is heard of.
		fingerprint: ['fabrika-member-listing-doubted', sha256Hex(JSON.stringify(missing))],
		type: 'MemberListingDoubted',
		message:
			`IAM's list of the application's people names ${listed.size} and leaves out ${missing.length} the application knows, whom it never called erased: job '${job}' does not hear of them, and the application's log names them by id. Check that the application asks its own IAM, and that IAM was not restored from an old backup; if they were erased while the application did not ask, remove their data by hand`,
		tags: { job },
	})
}

/**
 * Tells Operations that nothing was heard for longer than IAM names an erased person: whoever was given access in that gap
 * and erased in it is named by no answer any more, and only the application's own rows still know.
 */
async function reportGap(job: string, seconds: number, reporter: OperationsReporter): Promise<void> {
	if (seconds <= ERASED_ACCESS_RETENTION_SECONDS) return
	const days = Math.floor(seconds / 86_400)
	await reporter.report({
		fingerprint: ['fabrika-member-changes-gap'],
		type: 'MemberChangesGap',
		message:
			`The application asked IAM who lost access for the first time in ${days} days. Whoever was given access and erased in between is not among the changes of job '${job}': compare the people the application keeps data for with IAM's`,
		tags: { job },
	})
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === 'object' && value !== null
}

/** `ctx.memberChanges` of the job that declares it: what waits, read on its own. `check` refuses a call after the attempt. */
export function pendingMemberChanges(members: FrameworkTables['members'], session: () => Session, check: () => void): PendingMemberChanges {
	return Object.freeze({
		async pending(options: unknown = {}): Promise<readonly MemberChange[]> {
			check()
			const limit = isRecord(options) ? (options['limit'] ?? MEMBER_CHANGES_LIMITS.page) : undefined
			const includeInitial = isRecord(options) ? (options['includeInitial'] ?? false) : undefined
			if (
				typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MEMBER_CHANGES_LIMITS.maxPage || typeof includeInitial !== 'boolean'
			) {
				throw new QueryRefusedError(
					'invalid_argument',
					`ctx.memberChanges.pending takes { limit: 1 to ${MEMBER_CHANGES_LIMITS.maxPage}, includeInitial: true or false }`,
				)
			}
			return (await members.pending(session(), limit, includeInitial)).map(({ principalId, state, changedAt }) =>
				Object.freeze({ principalId, state, changedAt: new Date(changedAt).toISOString() })
			)
		},
	})
}

/** `tx.memberChanges` of the same job: marks a change handled in the job's own transaction, fenced by its lease. */
export function handledMemberChanges(members: FrameworkTables['members'], session: Session, check: () => void): HandledMemberChanges {
	return Object.freeze({
		async done(change: unknown): Promise<boolean> {
			check()
			const { principalId, state, changedAt } = isRecord(change) ? change : {}
			const known = MEMBER_ACCESS_STATES.find((candidate) => candidate === state)
			const time = typeof changedAt === 'string' ? Date.parse(changedAt) : Number.NaN
			if (typeof principalId !== 'string' || known === undefined || Number.isNaN(time)) {
				throw new QueryRefusedError('invalid_argument', 'tx.memberChanges.done takes a change ctx.memberChanges.pending answered')
			}
			return members.done(session, { principalId, state: known, changedAt: time })
		},
	})
}
