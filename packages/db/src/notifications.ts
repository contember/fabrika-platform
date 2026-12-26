// The framework's side of `fabrika_notifications` (`@fabrika/db/migrations`, ADR-0088 §6): a notification written for
// one principal, with what the recipient must hold to read it. Only `@fabrika/app` reaches it, through
// `frameworkTablesOf`, in the invocation's own transaction. The inbox reads a principal's rows that a subscription
// has not read, oldest first, and records each one as read (`fabrika_notification_reads`); whether the caller may read each one is the framework's check, not this module's. A row lives
// `retentionMs`: a read never answers an older one, and every write prunes a batch of them.

import { runFixedStatement, type Session } from './database'
import { QueryRefusedError } from './errors'
import type { DialectTexts } from './job-leases'
import { NOTIFICATION_READS_TABLE, NOTIFICATIONS_TABLE } from './migrations'

export const NOTIFICATION_LIMITS = Object.freeze({
	/** How long a notification is kept and answered: seven days. */
	retentionMs: 7 * 24 * 60 * 60 * 1_000,
})

/** What the recipient must hold to read a notification: an action on one object, or the action as a global grant. */
export type NotificationAbout =
	| { readonly action: string; readonly dimension: string; readonly value: string }
	| { readonly action: string; readonly dimension: null; readonly value: null }

export interface StoredNotification {
	/** A UUIDv7 made when it is written: another transaction may commit an older one later. */
	readonly id: string
	readonly title: string
	readonly body: string
	readonly path: string
	readonly about: NotificationAbout
}

export interface NewNotification extends StoredNotification {
	readonly principal: string
	/** Epoch milliseconds. */
	readonly createdAt: number
}

/** Which rows a subscription reads: those written after `since` (all for `null`) that no read of it answered. */
export interface NotificationReader {
	/** The subscription's row id. */
	readonly id: string
	readonly since: string | null
}

export interface Notifications {
	/** Writes `notification`, after pruning a batch of rows past the retention. */
	record(session: Session, notification: NewNotification): Promise<void>
	/** `principal`'s rows that `reader` has not read, within the retention at `now`, oldest first, at most `limit`. */
	unread(session: Session, principal: string, reader: NotificationReader, now: number, limit: number): Promise<readonly StoredNotification[]>
	/** Records that `reader` read the notifications `ids`. One that is being pruned is left out. */
	markRead(session: Session, reader: NotificationReader, ids: readonly string[]): Promise<void>
	/** How many of `principal`'s rows within the retention at `now` `reader` has not read. */
	countUnread(session: Session, principal: string, reader: NotificationReader, now: number): Promise<number>
}

const N = NOTIFICATIONS_TABLE
const R = NOTIFICATION_READS_TABLE

/** Rows one write prunes at most. */
const PRUNE_BATCH = 32

const SQL_PRUNE: DialectTexts = {
	postgres: `delete from ${N} where id in (select id from ${N} where created_at < $1::bigint limit ${PRUNE_BATCH} for update skip locked)`,
	sqlite: `delete from ${N} where id in (select id from ${N} where created_at < ?1 limit ${PRUNE_BATCH})`,
}

const SQL_INSERT: DialectTexts = {
	postgres: `insert into ${N} (id, principal, title, body, path, action, dimension, scope_value, created_at)
values ($1, $2, $3, $4, $5, $6, $7, $8, $9::bigint)`,
	sqlite: `insert into ${N} (id, principal, title, body, path, action, dimension, scope_value, created_at)
values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
}

/** The unread rows of principal `$1` for the subscription `$2` that starts after `$3`, no older than `$4`. */
const UNREAD: DialectTexts = {
	postgres: `from ${N} n where n.principal = $1 and ($3::uuid is null or n.id > $3::uuid) and n.created_at >= $4::bigint
	and not exists (select 1 from ${R} r where r.subscription_id = $2::uuid and r.notification_id = n.id)`,
	sqlite: `from ${N} n where n.principal = ?1 and (?3 is null or n.id > ?3) and n.created_at >= ?4
	and not exists (select 1 from ${R} r where r.subscription_id = ?2 and r.notification_id = n.id)`,
}

const SQL_UNREAD: DialectTexts = {
	postgres: `select n.id::text as id, n.title, n.body, n.path, n.action, n.dimension, n.scope_value ${UNREAD.postgres} order by n.id limit $5::int`,
	sqlite: `select n.id, n.title, n.body, n.path, n.action, n.dimension, n.scope_value ${UNREAD.sqlite} order by n.id limit ?5`,
}

const SQL_COUNT_UNREAD: DialectTexts = {
	postgres: `select count(*)::int as unread ${UNREAD.postgres}`,
	sqlite: `select count(*) as unread ${UNREAD.sqlite}`,
}

// The lock keeps a row from being pruned before the reference to it commits; one already locked by a prune is skipped.
const SQL_MARK_READ: DialectTexts = {
	postgres: `insert into ${R} (subscription_id, notification_id)
select $1::uuid, n.id from ${N} n where n.id in (select value::uuid from json_array_elements_text($2::json)) for key share of n skip locked
on conflict do nothing`,
	sqlite: `insert into ${R} (subscription_id, notification_id)
select ?1, n.id from ${N} n where n.id in (select value from json_each(?2))
on conflict do nothing`,
}

function isRow(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === 'object' && value !== null
}

function text(row: Readonly<Record<string, unknown>>, column: string): string {
	const value = row[column]
	if (typeof value !== 'string') {
		throw new QueryRefusedError('unexpected_row', `${N}.${column} came back as ${typeof value}`)
	}
	return value
}

function storedOf(row: unknown): StoredNotification {
	if (!isRow(row)) {
		throw new QueryRefusedError('unexpected_row', `${N} answered a row that is not an object`)
	}
	const dimension = row['dimension']
	const value = row['scope_value']
	const action = text(row, 'action')
	const about: NotificationAbout | null = dimension === null && value === null
		? { action, dimension: null, value: null }
		: typeof dimension === 'string' && typeof value === 'string'
		? { action, dimension, value }
		: null
	if (about === null) {
		throw new QueryRefusedError('unexpected_row', `${N} answered a row whose object is half named`)
	}
	return { id: text(row, 'id'), title: text(row, 'title'), body: text(row, 'body'), path: text(row, 'path'), about }
}

function epochMs(value: number, what: string): number {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new QueryRefusedError('invalid_argument', `${what} must be epoch milliseconds`)
	}
	return value
}

export function notifications(): Notifications {
	return Object.freeze({
		record(session: Session, notification: NewNotification): Promise<void> {
			const createdAt = epochMs(notification.createdAt, 'createdAt')
			return session.transaction(async (transaction) => {
				await runFixedStatement(transaction, SQL_PRUNE[transaction.dialect], [createdAt - NOTIFICATION_LIMITS.retentionMs])
				const { about } = notification
				await runFixedStatement(transaction, SQL_INSERT[transaction.dialect], [
					notification.id,
					notification.principal,
					notification.title,
					notification.body,
					notification.path,
					about.action,
					about.dimension,
					about.value,
					createdAt,
				])
			})
		},

		async unread(
			session: Session,
			principal: string,
			reader: NotificationReader,
			now: number,
			limit: number,
		): Promise<readonly StoredNotification[]> {
			if (!Number.isSafeInteger(limit) || limit < 1) {
				throw new QueryRefusedError('invalid_argument', 'a limit must be a whole number of at least 1')
			}
			const oldest = epochMs(now, 'now') - NOTIFICATION_LIMITS.retentionMs
			const rows = await runFixedStatement(session, SQL_UNREAD[session.dialect], [principal, reader.id, reader.since, oldest, limit])
			return rows.map(storedOf)
		},

		async markRead(session: Session, reader: NotificationReader, ids: readonly string[]): Promise<void> {
			if (ids.length > 0) {
				await runFixedStatement(session, SQL_MARK_READ[session.dialect], [reader.id, JSON.stringify(ids)])
			}
		},

		async countUnread(session: Session, principal: string, reader: NotificationReader, now: number): Promise<number> {
			const oldest = epochMs(now, 'now') - NOTIFICATION_LIMITS.retentionMs
			const [row] = await runFixedStatement(session, SQL_COUNT_UNREAD[session.dialect], [principal, reader.id, reader.since, oldest])
			const counted = isRow(row) ? row['unread'] : undefined
			if (typeof counted !== 'number') {
				throw new QueryRefusedError('unexpected_row', `${N} answered a count that is no number`)
			}
			return counted
		},
	})
}
