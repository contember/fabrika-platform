// The sender's side of the push tables (ADR-0088 §5, §8), which only `@fabrika/app`'s framework job reaches, through
// `frameworkTablesOf`. A subscription is due when its person has a notification within the retention that is newer
// than both its cursor (what the inbox answered) and `pushed` (what it was last pushed for), and its retry time, if
// any, has come. `sent` records a push once the push service took it; the per-person hourly count bounds the sender.

import { runFixedStatement, type Session } from './database'
import { QueryRefusedError } from './errors'
import type { DialectTexts } from './job-leases'
import { NOTIFICATIONS_TABLE, PUSH_SENDS_TABLE, PUSH_SUBSCRIPTIONS_TABLE } from './migrations'
import { NOTIFICATION_LIMITS } from './notifications'

/** A subscription the sender should push now, and the newest notification it would push for. */
export interface DuePush {
	readonly id: string
	readonly principal: string
	readonly endpoint: string
	/** The VAPID public key the subscription was made with: the sender signs with its pair. */
	readonly vapidKey: string
	readonly newest: string
}

export interface PushSender {
	/** Subscriptions due at `now`, oldest recorded first, at most `limit`. */
	due(session: Session, now: number, limit: number): Promise<readonly DuePush[]>
	/** The push service took a push for `newest`: the subscription is not due again for it, and its person's hour counts one more. */
	sent(session: Session, push: DuePush, now: number): Promise<void>
	/** How many pushes `principal` got in the hour of `now`. */
	sentThisHour(session: Session, principal: string, now: number): Promise<number>
	/** The push service asked to wait: the subscription is not due before `at`. */
	defer(session: Session, id: string, at: number): Promise<void>
	/** A subscription made with a key the environment no longer hands: deleted without sending (§9). */
	drop(session: Session, id: string): Promise<void>
}

const S = PUSH_SUBSCRIPTIONS_TABLE
const N = NOTIFICATIONS_TABLE
const C = PUSH_SENDS_TABLE
const HOUR_MS = 60 * 60 * 1_000

const SQL_DUE: DialectTexts = {
	postgres: `select * from (
	select s.id::text as id, s.principal, s.endpoint, s.vapid_key, s.recorded_at, (
		select n.id::text from ${N} n
		where n.principal = s.principal and n.created_at >= $2::bigint
			and (s.cursor is null or n.id > s.cursor::uuid) and (s.pushed is null or n.id > s.pushed::uuid)
		order by n.id desc limit 1
	) as newest
	from ${S} s where s.gone_at is null and (s.next_attempt_at is null or s.next_attempt_at <= $1::bigint)
) due where newest is not null order by recorded_at limit $3::int`,
	sqlite: `select * from (
	select s.id as id, s.principal, s.endpoint, s.vapid_key, s.recorded_at, (
		select n.id from ${N} n
		where n.principal = s.principal and n.created_at >= ?2
			and (s.cursor is null or n.id > s.cursor) and (s.pushed is null or n.id > s.pushed)
		order by n.id desc limit 1
	) as newest
	from ${S} s where s.gone_at is null and (s.next_attempt_at is null or s.next_attempt_at <= ?1)
) due where newest is not null order by recorded_at limit ?3`,
}

const SQL_SENT: DialectTexts = {
	postgres: `update ${S} set pushed = $2, next_attempt_at = null where id = $1::uuid and gone_at is null`,
	sqlite: `update ${S} set pushed = ?2, next_attempt_at = null where id = ?1 and gone_at is null`,
}

const SQL_COUNT: DialectTexts = {
	postgres: `insert into ${C} (principal, hour, sent) values ($1, $2::bigint, 1)
on conflict (principal, hour) do update set sent = ${C}.sent + 1`,
	sqlite: `insert into ${C} (principal, hour, sent) values (?1, ?2, 1)
on conflict (principal, hour) do update set sent = ${C}.sent + 1`,
}

const SQL_PRUNE_COUNTS: DialectTexts = {
	postgres: `delete from ${C} where hour < $1::bigint`,
	sqlite: `delete from ${C} where hour < ?1`,
}

const SQL_THIS_HOUR: DialectTexts = {
	postgres: `select sent from ${C} where principal = $1 and hour = $2::bigint`,
	sqlite: `select sent from ${C} where principal = ?1 and hour = ?2`,
}

const SQL_DEFER: DialectTexts = {
	postgres: `update ${S} set next_attempt_at = $2::bigint where id = $1::uuid and gone_at is null`,
	sqlite: `update ${S} set next_attempt_at = ?2 where id = ?1 and gone_at is null`,
}

const SQL_DROP: DialectTexts = {
	postgres: `delete from ${S} where id = $1::uuid`,
	sqlite: `delete from ${S} where id = ?1`,
}

function epochMs(value: number, what: string): number {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new QueryRefusedError('invalid_argument', `${what} must be epoch milliseconds`)
	}
	return value
}

function text(row: unknown, column: string): string {
	const value = typeof row === 'object' && row !== null ? Reflect.get(row, column) : undefined
	if (typeof value !== 'string') {
		throw new QueryRefusedError('unexpected_row', `${S}.${column} came back as ${typeof value}`)
	}
	return value
}

const hourOf = (now: number): number => Math.floor(epochMs(now, 'now') / HOUR_MS)

export function pushSender(): PushSender {
	return Object.freeze({
		async due(session: Session, now: number, limit: number): Promise<readonly DuePush[]> {
			if (!Number.isSafeInteger(limit) || limit < 1) {
				throw new QueryRefusedError('invalid_argument', 'a limit must be a whole number of at least 1')
			}
			const since = epochMs(now, 'now') - NOTIFICATION_LIMITS.retentionMs
			const rows = await runFixedStatement(session, SQL_DUE[session.dialect], [now, since, limit])
			return rows.map((row) => ({
				id: text(row, 'id'),
				principal: text(row, 'principal'),
				endpoint: text(row, 'endpoint'),
				vapidKey: text(row, 'vapid_key'),
				newest: text(row, 'newest'),
			}))
		},

		sent(session: Session, push: DuePush, now: number): Promise<void> {
			const hour = hourOf(now)
			return session.transaction(async (transaction) => {
				await runFixedStatement(transaction, SQL_SENT[transaction.dialect], [push.id, push.newest])
				await runFixedStatement(transaction, SQL_COUNT[transaction.dialect], [push.principal, hour])
				await runFixedStatement(transaction, SQL_PRUNE_COUNTS[transaction.dialect], [hour - 1])
			})
		},

		async sentThisHour(session: Session, principal: string, now: number): Promise<number> {
			const [row] = await runFixedStatement(session, SQL_THIS_HOUR[session.dialect], [principal, hourOf(now)])
			const sent = typeof row === 'object' && row !== null ? Reflect.get(row, 'sent') : 0
			return typeof sent === 'number' ? sent : Number(sent ?? 0)
		},

		async defer(session: Session, id: string, at: number): Promise<void> {
			await runFixedStatement(session, SQL_DEFER[session.dialect], [id, epochMs(at, 'at')])
		},

		async drop(session: Session, id: string): Promise<void> {
			await runFixedStatement(session, SQL_DROP[session.dialect], [id])
		},
	})
}
