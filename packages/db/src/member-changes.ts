// The framework's side of `fabrika_member_states` and `fabrika_member_cursor` (`@fabrika/db/migrations`, ADR-0111): where
// each person's access to the application stands, as IAM last answered it, and which changes the job that declares
// `memberChanges` has still to handle. Only `@fabrika/app` reaches it, through `frameworkTablesOf`: its reading job writes
// the states in transactions fenced by that job's lease, and the contract job reads what waits and marks it handled in the
// transaction that handled it.
//
// Each writer locks the cursor's one row first, so on Postgres the reading and a job that handles several changes in one
// transaction wait for each other in one order, and never for a row the other holds.

import { runFixedStatement, type Session } from './database'
import { QueryRefusedError } from './errors'
import type { DialectTexts } from './job-leases'
import { MEMBER_CURSOR_TABLE, MEMBER_STATES_TABLE } from './migrations'

const MEMBER_STATES = ['active', 'no_access', 'disabled', 'erased'] as const

/** Where a person's access to the application stands: IAM's `MemberAccessState`. */
export type MemberState = (typeof MEMBER_STATES)[number]

/** One person of the application as IAM answered it; `changedAt` is IAM's time of the change (epoch seconds), or null. */
export interface ListedMember {
	readonly principalId: string
	readonly state: MemberState
	readonly changedAt: number | null
}

/** One change that waits for the job, or did. `changedAt` (epoch milliseconds) names it: the person's next change has a later one. */
export interface StoredMemberChange {
	readonly principalId: string
	readonly state: MemberState
	readonly changedAt: number
}

/** How far the reading got. */
export interface MemberReading {
	/** When the reading was first tried, on this database's clock (epoch milliseconds). */
	readonly startedAt: number
	/** IAM's clock (epoch seconds) at the start of the last reading that ended; null until everyone was listed once. */
	readonly since: number | null
	/** When everyone was last listed, or null. */
	readonly listedAt: number | null
	/** When such a listing was last believed, or when the reading was first tried. */
	readonly agreedAt: number
	/** This database's clock now. */
	readonly now: number
}

export interface MemberStates {
	/** Where the reading stands; the first call starts it. */
	reading(session: Session): Promise<MemberReading>
	/**
	 * Records one page of IAM's answer. A person whose state changed waits for the job, and so does one whose access ended
	 * again since it was recorded. A person seen for the first time waits only when its access ended at or after `from`
	 * (epoch milliseconds; `null` is any time): everyone else is recorded as first seen, and starts no work. Answers whether
	 * a change waits for the job now.
	 */
	record(session: Session, page: readonly ListedMember[], from: number | null): Promise<boolean>
	/**
	 * The recorded people after `after` by id, at most `limit`: what a listing of everyone is compared with. `erased` ones
	 * are expected to be missing from it.
	 */
	recorded(session: Session, after: string | null, limit: number): Promise<readonly { readonly principalId: string; readonly erased: boolean }[]>
	/**
	 * The recorded people a listing of everyone left out: IAM knows them no more, so each becomes `erased` and waits for
	 * the job; one whose erasure the job already handled is forgotten. Answers whether a change waits for the job now.
	 */
	unlisted(session: Session, principalIds: readonly string[]): Promise<boolean>
	/**
	 * A question was answered to its last page: the next one starts at `since` (IAM's clock), which only grows. `listing`
	 * when it asked for everyone: whether the answer was believed.
	 */
	ended(session: Session, since: number, listing: 'agreed' | 'doubted' | null): Promise<void>
	/** IAM answered every question that was due: its silence is over. */
	answered(session: Session): Promise<void>
	/**
	 * Whether the job is to be kicked now, recorded as kicked: a change waits, and either one arrived (`changed`) or the
	 * job handled some since the last kick. A job that handles nothing is left to its own schedule.
	 */
	kick(session: Session, changed: boolean): Promise<boolean>
	/**
	 * How long ago IAM last answered every question that was due, when that is at least `silentMs` and was not reported
	 * within `everyMs`: the one caller that gets a time reports it. `null` otherwise.
	 */
	claimSilence(session: Session, silentMs: number, everyMs: number): Promise<number | null>
	/** The changes that wait for the job, oldest first, at most `limit`; with `includeInitial`, also the people recorded as first seen. */
	pending(session: Session, limit: number, includeInitial: boolean): Promise<readonly StoredMemberChange[]>
	/** Marks `change` handled; `false` when it no longer waits, or the person changed again since: then nothing is marked. */
	done(session: Session, change: StoredMemberChange): Promise<boolean>
}

const S = MEMBER_STATES_TABLE
const C = MEMBER_CURSOR_TABLE

/** Epoch milliseconds on each database's clock. */
const PG_NOW = 'floor(extract(epoch from clock_timestamp()) * 1000)::bigint'
const SQLITE_NOW = "cast(round((julianday('now') - 2440587.5) * 86400000) as integer)"

const SQL_START: DialectTexts = {
	postgres: `insert into ${C} (id, started_at) values (1, ${PG_NOW}) on conflict (id) do nothing`,
	sqlite: `insert into ${C} (id, started_at) values (1, ${SQLITE_NOW}) on conflict (id) do nothing`,
}

// A BIGINT is read as float8, which every driver answers as a number and which holds each of these exactly.
const SQL_READING: DialectTexts = {
	postgres: `select started_at::float8 as started_at, since::float8 as since, listed_at::float8 as listed_at,
	coalesce(agreed_at, started_at)::float8 as agreed_at, ${PG_NOW}::float8 as now
from ${C} where id = 1`,
	sqlite: `select started_at, since, listed_at, coalesce(agreed_at, started_at) as agreed_at, ${SQLITE_NOW} as now from ${C} where id = 1`,
}

const SQL_HOLD: DialectTexts = {
	postgres: `select id from ${C} where id = 1 for update`,
	sqlite: `select id from ${C} where id = 1`,
}

const SQL_STATES: DialectTexts = {
	postgres: `select principal_id, state, source_at::float8 as source_at from ${S}
where principal_id in (select jsonb_array_elements_text($1::jsonb))`,
	sqlite: `select principal_id, state, source_at from ${S} where principal_id in (select value from json_each(?1))`,
}

const SQL_RECORD: DialectTexts = {
	postgres: `insert into ${S} (principal_id, state, changed_at, source_at, initial, handled_at)
select x.id, x.state, coalesce(x.at * 1000, ${PG_NOW}), x.at, x.initial, case when x.initial then ${PG_NOW} end
from jsonb_to_recordset($1::jsonb) as x(id text, state text, at bigint, initial boolean)
on conflict (principal_id) do update set state = excluded.state, changed_at = greatest(excluded.changed_at, ${S}.changed_at + 1),
	source_at = excluded.source_at, initial = excluded.initial, handled_at = excluded.handled_at`,
	// SQLite reads `on conflict` after a bare select as a join's: `where true` ends the select.
	sqlite: `insert into ${S} (principal_id, state, changed_at, source_at, initial, handled_at)
select value ->> '$.id', value ->> '$.state', coalesce((value ->> '$.at') * 1000, ${SQLITE_NOW}), value ->> '$.at', value ->> '$.initial',
	case when value ->> '$.initial' then ${SQLITE_NOW} end
from json_each(?1) where true
on conflict (principal_id) do update set state = excluded.state, changed_at = max(excluded.changed_at, ${S}.changed_at + 1),
	source_at = excluded.source_at, initial = excluded.initial, handled_at = excluded.handled_at`,
}

const SQL_RECORDED: DialectTexts = {
	postgres: `select principal_id, state from ${S} where $1::text is null or principal_id > $1 order by principal_id limit $2::int`,
	sqlite: `select principal_id, state from ${S} where ?1 is null or principal_id > ?1 order by principal_id limit ?2`,
}

const SQL_FORGET: DialectTexts = {
	postgres: `delete from ${S} where state = 'erased' and handled_at is not null and principal_id in (select jsonb_array_elements_text($1::jsonb))`,
	sqlite: `delete from ${S} where state = 'erased' and handled_at is not null and principal_id in (select value from json_each(?1))`,
}

const SQL_ERASED: DialectTexts = {
	postgres: `update ${S} set state = 'erased', changed_at = greatest(${PG_NOW}, changed_at + 1), source_at = null, initial = false, handled_at = null
where state <> 'erased' and principal_id in (select jsonb_array_elements_text($1::jsonb)) returning principal_id`,
	sqlite: `update ${S} set state = 'erased', changed_at = max(${SQLITE_NOW}, changed_at + 1), source_at = null, initial = 0, handled_at = null
where state <> 'erased' and principal_id in (select value from json_each(?1)) returning principal_id`,
}

const SQL_ENDED: DialectTexts = {
	postgres: `update ${C} set since = greatest(since, $1::bigint), listed_at = case when $2::int = 1 then ${PG_NOW} else listed_at end,
	agreed_at = case when $3::int = 1 then ${PG_NOW} else agreed_at end where id = 1`,
	sqlite: `update ${C} set since = max(coalesce(since, ?1), ?1), listed_at = case when ?2 = 1 then ${SQLITE_NOW} else listed_at end,
	agreed_at = case when ?3 = 1 then ${SQLITE_NOW} else agreed_at end where id = 1`,
}

const SQL_ANSWERED: DialectTexts = {
	postgres: `update ${C} set answered_at = ${PG_NOW}, reported_at = null where id = 1`,
	sqlite: `update ${C} set answered_at = ${SQLITE_NOW}, reported_at = null where id = 1`,
}

const SQL_KICK: DialectTexts = {
	postgres: `update ${C} set kicked_at = ${PG_NOW} where id = 1 and exists (select 1 from ${S} where handled_at is null)
	and ($1::int = 1 or kicked_at is null or exists (select 1 from ${S} where not initial and handled_at >= ${C}.kicked_at)) returning id`,
	sqlite: `update ${C} set kicked_at = ${SQLITE_NOW} where id = 1 and exists (select 1 from ${S} where handled_at is null)
	and (?1 = 1 or kicked_at is null or exists (select 1 from ${S} where initial = 0 and handled_at >= ${C}.kicked_at)) returning id`,
}

const SQL_SILENCE: DialectTexts = {
	postgres: `update ${C} set reported_at = ${PG_NOW} where id = 1 and ${PG_NOW} - coalesce(answered_at, started_at) >= $1::bigint
	and (reported_at is null or ${PG_NOW} - reported_at >= $2::bigint) returning (reported_at - coalesce(answered_at, started_at))::float8 as silent`,
	sqlite: `update ${C} set reported_at = ${SQLITE_NOW} where id = 1 and ${SQLITE_NOW} - coalesce(answered_at, started_at) >= ?1
	and (reported_at is null or ${SQLITE_NOW} - reported_at >= ?2) returning reported_at - coalesce(answered_at, started_at) as silent`,
}

const SQL_PENDING: DialectTexts = {
	postgres: `select principal_id, state, changed_at::float8 as changed_at from ${S}
where handled_at is null or ($2::int = 1 and initial) order by changed_at, principal_id limit $1::int`,
	sqlite: `select principal_id, state, changed_at from ${S}
where handled_at is null or (?2 = 1 and initial = 1) order by changed_at, principal_id limit ?1`,
}

const SQL_DONE: DialectTexts = {
	postgres: `update ${S} set handled_at = ${PG_NOW}, initial = false
where principal_id = $1 and state = $2 and changed_at = $3::bigint and (handled_at is null or initial) returning principal_id`,
	sqlite: `update ${S} set handled_at = ${SQLITE_NOW}, initial = 0
where principal_id = ?1 and state = ?2 and changed_at = ?3 and (handled_at is null or initial = 1) returning principal_id`,
}

function isRow(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === 'object' && value !== null
}

function unexpected(what: string): QueryRefusedError {
	return new QueryRefusedError('unexpected_row', `${S} or ${C} answered ${what}`)
}

function text(row: unknown, column: string): string {
	const value = isRow(row) ? row[column] : undefined
	if (typeof value !== 'string') throw unexpected(`a ${column} that is not text`)
	return value
}

function whole(row: unknown, column: string): number {
	const value = isRow(row) ? row[column] : undefined
	if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw unexpected(`a ${column} that is not a whole number`)
	return value
}

const wholeOrNull = (row: unknown, column: string): number | null => (isRow(row) && row[column] === null ? null : whole(row, column))

function stateOf(row: unknown): MemberState {
	const value = text(row, 'state')
	const state = MEMBER_STATES.find((known) => known === value)
	if (state === undefined) throw unexpected('a state no migration declares')
	return state
}

const pageSize = (limit: number): number => {
	if (!Number.isSafeInteger(limit) || limit < 1) throw new QueryRefusedError('invalid_argument', 'a limit must be a whole number of at least 1')
	return limit
}

export function memberStates(): MemberStates {
	const run = (session: Session, statement: DialectTexts, parameters: readonly (string | number | null)[] = []) =>
		runFixedStatement(session, statement[session.dialect], parameters)

	return Object.freeze({
		reading(session: Session): Promise<MemberReading> {
			return session.transaction(async (transaction) => {
				await run(transaction, SQL_START)
				const [row] = await run(transaction, SQL_READING)
				return {
					startedAt: whole(row, 'started_at'),
					since: wholeOrNull(row, 'since'),
					listedAt: wholeOrNull(row, 'listed_at'),
					agreedAt: whole(row, 'agreed_at'),
					now: whole(row, 'now'),
				}
			})
		},

		record(session: Session, page: readonly ListedMember[], from: number | null): Promise<boolean> {
			return session.transaction(async (transaction) => {
				await run(transaction, SQL_HOLD)
				const rows = await run(transaction, SQL_STATES, [JSON.stringify(page.map(({ principalId }) => principalId))])
				const known = new Map(rows.map((row) => [text(row, 'principal_id'), { state: stateOf(row), at: wholeOrNull(row, 'source_at') }]))
				const written: { readonly id: string; readonly state: MemberState; readonly at: number | null; readonly initial: boolean }[] = []
				for (const { principalId, state, changedAt } of page) {
					const before = known.get(principalId)
					const ended = state !== 'active' && changedAt !== null
					if (before === undefined) {
						written.push({ id: principalId, state, at: changedAt, initial: !(ended && (from === null || changedAt * 1_000 >= from)) })
					} else if (before.state !== state || (ended && (before.at === null || changedAt > before.at))) {
						written.push({ id: principalId, state, at: changedAt, initial: false })
					}
				}
				if (written.length > 0) await run(transaction, SQL_RECORD, [JSON.stringify(written)])
				return written.some(({ initial }) => !initial)
			})
		},

		async recorded(session: Session, after: string | null, limit: number) {
			const rows = await run(session, SQL_RECORDED, [after, pageSize(limit)])
			return rows.map((row) => ({ principalId: text(row, 'principal_id'), erased: stateOf(row) === 'erased' }))
		},

		unlisted(session: Session, principalIds: readonly string[]): Promise<boolean> {
			return session.transaction(async (transaction) => {
				await run(transaction, SQL_HOLD)
				const ids = JSON.stringify(principalIds)
				await run(transaction, SQL_FORGET, [ids])
				return (await run(transaction, SQL_ERASED, [ids])).length > 0
			})
		},

		async ended(session: Session, since: number, listing: 'agreed' | 'doubted' | null): Promise<void> {
			await run(session, SQL_ENDED, [since, listing === null ? 0 : 1, listing === 'agreed' ? 1 : 0])
		},

		async answered(session: Session): Promise<void> {
			await run(session, SQL_ANSWERED)
		},

		async kick(session: Session, changed: boolean): Promise<boolean> {
			return (await run(session, SQL_KICK, [changed ? 1 : 0])).length > 0
		},

		async claimSilence(session: Session, silentMs: number, everyMs: number): Promise<number | null> {
			const [row] = await run(session, SQL_SILENCE, [silentMs, everyMs])
			return row === undefined ? null : whole(row, 'silent')
		},

		async pending(session: Session, limit: number, includeInitial: boolean): Promise<readonly StoredMemberChange[]> {
			const rows = await run(session, SQL_PENDING, [pageSize(limit), includeInitial ? 1 : 0])
			return rows.map((row) => ({ principalId: text(row, 'principal_id'), state: stateOf(row), changedAt: whole(row, 'changed_at') }))
		},

		done(session: Session, change: StoredMemberChange): Promise<boolean> {
			return session.transaction(async (transaction) => {
				await run(transaction, SQL_HOLD)
				return (await run(transaction, SQL_DONE, [change.principalId, change.state, change.changedAt])).length > 0
			})
		},
	})
}
