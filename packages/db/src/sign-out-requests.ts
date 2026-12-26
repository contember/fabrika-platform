// The framework's side of `fabrika_sign_outs` (`@fabrika/db/migrations`, ADR-0104 §6): a person's request to end the
// sessions of one of the application's people in the whole installation, kept until IAM decided it. Only `@fabrika/app`
// reaches it, through `frameworkTablesOf`: a mutation records a request in its invocation's own transaction, and the job
// that finishes it reads whose sessions and who asked from here, never from the application's code.

import { runFixedStatement, type Session } from './database'
import { QueryRefusedError } from './errors'
import type { DialectTexts } from './job-leases'
import { SIGN_OUTS_TABLE } from './migrations'

export interface SignOutRequest {
	readonly id: string
	/** Whose sessions end. */
	readonly principal: string
	/** Who asked. */
	readonly requestedBy: string
	/** Unix seconds. */
	readonly requestedAt: number
}

/** What IAM decided: when the sessions ended, by its clock in unix seconds, or why none did. */
export type SignOutOutcome = { readonly confirmedAt: number } | { readonly refused: string }

export interface StoredSignOut extends SignOutRequest {
	/** `null` while IAM has not decided it. */
	readonly outcome: SignOutOutcome | null
}

export interface SignOutRequests {
	/**
	 * Records `request`, undecided, after pruning a batch of rows decided before `keptSince` (unix seconds). A refused row
	 * keeps no time of its own, so its request's counts. An undecided one stays until the job settles it.
	 */
	record(session: Session, request: SignOutRequest, keptSince: number): Promise<void>
	find(session: Session, id: string): Promise<StoredSignOut | null>
	/**
	 * Keeps the first outcome of the request, except that a confirmation replaces a refusal: of two calls at one moment IAM
	 * may refuse the later one while it still ends the sessions for the first, and then they did end.
	 */
	settle(session: Session, id: string, outcome: SignOutOutcome): Promise<void>
}

const S = SIGN_OUTS_TABLE

/** Rows one write prunes at most; every write prunes, so old rows never outgrow the live ones. */
const PRUNE_BATCH = 32

// A row is confirmed after it was asked, so the first condition holds for each of them and reads the index.
const PAST = (keptSince: string) => `requested_at < ${keptSince} and (refused is not null or confirmed_at < ${keptSince})`

const SQL_PRUNE: DialectTexts = {
	postgres: `delete from ${S} where id in (select id from ${S} where ${PAST('$1::bigint')} limit ${PRUNE_BATCH} for update skip locked)`,
	sqlite: `delete from ${S} where id in (select id from ${S} where ${PAST('?1')} limit ${PRUNE_BATCH})`,
}

const SQL_INSERT: DialectTexts = {
	postgres: `insert into ${S} (id, principal_id, requested_by, requested_at) values ($1, $2, $3, $4::bigint)`,
	sqlite: `insert into ${S} (id, principal_id, requested_by, requested_at) values (?1, ?2, ?3, ?4)`,
}

// As text: a driver reads a BIGINT as a number, a bigint or a string, and these are compared nowhere else.
const SQL_FIND: DialectTexts = {
	postgres:
		`select principal_id, requested_by, requested_at::text as requested_at, confirmed_at::text as confirmed_at, refused from ${S} where id = $1`,
	sqlite:
		`select principal_id, requested_by, cast(requested_at as text) as requested_at, cast(confirmed_at as text) as confirmed_at, refused from ${S} where id = ?1`,
}

const SQL_SETTLE: DialectTexts = {
	postgres:
		`update ${S} set confirmed_at = $2::bigint, refused = $3::text where id = $1 and confirmed_at is null and (refused is null or $2::bigint is not null)`,
	sqlite: `update ${S} set confirmed_at = ?2, refused = ?3 where id = ?1 and confirmed_at is null and (refused is null or ?2 is not null)`,
}

function isRow(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === 'object' && value !== null
}

function text(row: Readonly<Record<string, unknown>>, column: string): string {
	const value = row[column]
	if (typeof value !== 'string') {
		throw new QueryRefusedError('unexpected_row', `${S}.${column} came back as ${typeof value}`)
	}
	return value
}

function seconds(value: number, what: string): number {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new QueryRefusedError('invalid_argument', `${what} must be unix seconds`)
	}
	return value
}

function outcomeOf(row: Readonly<Record<string, unknown>>): SignOutOutcome | null {
	if (row['confirmed_at'] !== null) {
		return { confirmedAt: seconds(Number(text(row, 'confirmed_at')), `${S}.confirmed_at`) }
	}
	return row['refused'] === null ? null : { refused: text(row, 'refused') }
}

export function signOutRequests(): SignOutRequests {
	return Object.freeze({
		record(session: Session, request: SignOutRequest, keptSince: number): Promise<void> {
			const requestedAt = seconds(request.requestedAt, 'requestedAt')
			return session.transaction(async (transaction) => {
				await runFixedStatement(transaction, SQL_PRUNE[transaction.dialect], [seconds(keptSince, 'keptSince')])
				await runFixedStatement(transaction, SQL_INSERT[transaction.dialect], [request.id, request.principal, request.requestedBy, requestedAt])
			})
		},

		async find(session: Session, id: string): Promise<StoredSignOut | null> {
			const [row] = await runFixedStatement(session, SQL_FIND[session.dialect], [id])
			if (row === undefined) {
				return null
			}
			if (!isRow(row)) {
				throw new QueryRefusedError('unexpected_row', `${S} answered a row that is not an object`)
			}
			return {
				id,
				principal: text(row, 'principal_id'),
				requestedBy: text(row, 'requested_by'),
				requestedAt: seconds(Number(text(row, 'requested_at')), `${S}.requested_at`),
				outcome: outcomeOf(row),
			}
		},

		async settle(session: Session, id: string, outcome: SignOutOutcome): Promise<void> {
			const [confirmedAt, refused] = 'confirmedAt' in outcome ? [seconds(outcome.confirmedAt, 'confirmedAt'), null] : [null, outcome.refused]
			await runFixedStatement(session, SQL_SETTLE[session.dialect], [id, confirmedAt, refused])
		},
	})
}
