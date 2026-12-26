// The framework's side of `fabrika_push_subscriptions` (`@fabrika/db/migrations`, ADR-0088): a browser's Web Push
// subscription, bound to the principal who recorded it. Only `@fabrika/app`'s dispatcher reaches it, through
// `frameworkTablesOf`, in the invocation's own transaction. The principal always comes from the verified token, never
// from a request body; the caller hands it in.
//
// - A subscription is recorded only under its own principal: an endpoint whose row (or unexpired tombstone) names
//   another principal is `taken`, never rebound.
// - A replacement (a key rotation, a `pushsubscriptionchange`) names the old endpoint, and is accepted only when the
//   old endpoint's row or tombstone names the caller; the old row goes, its cursor and what it read move to the new one.
// - A push service's 404 or 410 turns the row into a tombstone (`retire`): the principal and the endpoint only, kept
//   `tombstoneRetentionMs`, which answers nothing but a replacement's question.
// - A principal holds at most `perPrincipal` live subscriptions: a record past it drops the oldest.
//
// On Postgres every write first takes the principal's transaction lock, so two records of one person never both see
// room under the bound; the endpoint's uniqueness decides between two people. Times are epoch milliseconds the caller
// passes, as the receipts take theirs.

import { runFixedStatement, type Session } from './database'
import { QueryRefusedError } from './errors'
import type { DialectTexts } from './job-leases'
import { NOTIFICATION_READS_TABLE, NOTIFICATIONS_TABLE, PUSH_SUBSCRIPTIONS_TABLE } from './migrations'
import type { NotificationReader } from './notifications'

export const PUSH_SUBSCRIPTION_LIMITS = Object.freeze({
	/** Live subscriptions one principal holds; the next record drops the oldest. */
	perPrincipal: 10,
	/** How long a tombstone answers a replacement: 30 days. */
	tombstoneRetentionMs: 30 * 24 * 60 * 60 * 1_000,
})

/** A subscription as the page hands it over, with the VAPID public key it was made with. */
export interface PushSubscriptionKeys {
	readonly endpoint: string
	/** The browser's P-256 key, base64url. */
	readonly p256dh: string
	/** The browser's authentication secret, base64url. */
	readonly auth: string
	/** The VAPID public key the browser subscribed with, base64url. */
	readonly vapidKey: string
}

/** Whose a browser's endpoint is, as the caller may learn it: its own live row, another principal's, or none (a tombstone included). */
export type PushBinding = 'mine' | 'other' | 'unknown'

/** The caller's live subscription as the inbox reads for it, or `null` when it is not theirs. */
export type PushInboxSubscription = NotificationReader | null

/** `recorded`, or why not: the endpoint is bound to another principal, or the replaced endpoint is not the caller's. */
export type PushRecordOutcome = 'recorded' | 'taken' | 'not_replaceable'

export interface PushSubscriptions {
	/** Whose `endpoint` is, for `principal`. */
	binding(session: Session, principal: string, endpoint: string): Promise<PushBinding>
	/**
	 * Records `subscription` for `principal` under `id` (a new row's key, a UUIDv7 made now, which is also a new row's
	 * cursor, so it reads only notifications written after it; an existing row of the caller keeps its key and cursor),
	 * replacing the endpoint `replace` when it names one, at `now`. Prunes a batch of expired tombstones first, and
	 * drops the principal's oldest live rows past the bound after. An outcome but `recorded` changes no subscription: the
	 * old row is removed only after the new one was written.
	 */
	record(
		session: Session,
		principal: string,
		id: string,
		subscription: PushSubscriptionKeys,
		replace: string | null,
		now: number,
	): Promise<PushRecordOutcome>
	/**
	 * What the inbox reads `endpoint` as for `principal`: the caller's live subscription, or none. A live row
	 * of another principal is deleted here (§7): the browser it wakes is someone else's now, and stops waking for them.
	 */
	inbox(session: Session, principal: string, endpoint: string): Promise<PushInboxSubscription>
	/** Removes `principal`'s own row (or tombstone) of `endpoint`; `false` when it has none. */
	remove(session: Session, principal: string, endpoint: string): Promise<boolean>
	/** The push service called `endpoint` gone: its live row becomes a tombstone at `now`. `false` when it had none. */
	retire(session: Session, endpoint: string, now: number): Promise<boolean>
}

const T = PUSH_SUBSCRIPTIONS_TABLE
const N = NOTIFICATIONS_TABLE
const R = NOTIFICATION_READS_TABLE

/** Tombstones one write prunes at most; every record prunes, so expired ones never outgrow the live ones. */
const PRUNE_BATCH = 32

// Held until the transaction ends; two principals whose hashes collide only wait for each other.
const SQL_LOCK = `select 1 as locked from pg_advisory_xact_lock(hashtextextended('fabrika_push' || chr(10) || $1, 0))`

const SQL_PRUNE: DialectTexts = {
	postgres: `delete from ${T} where id in (
	select id from ${T} where gone_at < $1::bigint limit ${PRUNE_BATCH} for update skip locked
)`,
	sqlite: `delete from ${T} where id in (select id from ${T} where gone_at < ?1 limit ${PRUNE_BATCH})`,
}

// The old row is replaceable only when it, or its tombstone within the retention, is the caller's; its cursor moves on.
// Locked until the transaction ends, so the sender cannot retire it between this read and its delete.
const SQL_REPLACED: DialectTexts = {
	postgres: `select id::text as id, cursor from ${T} where endpoint = $1 and principal = $2 and (gone_at is null or gone_at >= $3::bigint) for update`,
	sqlite: `select id, cursor from ${T} where endpoint = ?1 and principal = ?2 and (gone_at is null or gone_at >= ?3)`,
}

// Before the old row goes, which takes its reads with it. The new endpoint's row may be one the caller had already.
// Locked as `markRead` locks: a notification a prune holds is past its retention, and its read is not needed.
const SQL_KEEP_READS: DialectTexts = {
	postgres: `insert into ${R} (subscription_id, notification_id)
select $2::uuid, n.id from ${R} r join ${N} n on n.id = r.notification_id where r.subscription_id = $1::uuid
for key share of n skip locked
on conflict do nothing`,
	sqlite: `insert into ${R} (subscription_id, notification_id)
select ?2, notification_id from ${R} where subscription_id = ?1 on conflict do nothing`,
}

// After the new row is written: the old one, read and locked above, goes.
const SQL_DROP_REPLACED: DialectTexts = {
	postgres: `delete from ${T} where endpoint = $1 and principal = $2`,
	sqlite: `delete from ${T} where endpoint = ?1 and principal = ?2`,
}

// The prune takes a batch only, so the endpoint's own expired tombstone may be left: it goes with what it read.
const SQL_DROP_EXPIRED: DialectTexts = {
	postgres: `delete from ${T} where endpoint = $1 and principal <> $2 and gone_at < $3::bigint`,
	sqlite: `delete from ${T} where endpoint = ?1 and principal <> ?2 and gone_at < ?3`,
}

// One statement decides between two principals: a row of another principal is never overwritten. A row of the caller
// keeps its id and its cursor, and is live again with the new keys.
const SQL_UPSERT: DialectTexts = {
	postgres: `insert into ${T} (id, principal, endpoint, p256dh, auth, vapid_key, cursor, recorded_at)
values ($1, $2, $3, $4, $5, $6, $7, $8::bigint)
on conflict (endpoint) do update set
	p256dh = excluded.p256dh,
	auth = excluded.auth,
	vapid_key = excluded.vapid_key,
	cursor = coalesce(${T}.cursor, excluded.cursor),
	next_attempt_at = null,
	recorded_at = excluded.recorded_at,
	gone_at = null
where ${T}.principal = excluded.principal
returning id::text as id`,
	sqlite: `insert into ${T} (id, principal, endpoint, p256dh, auth, vapid_key, cursor, recorded_at)
values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
on conflict (endpoint) do update set
	p256dh = excluded.p256dh,
	auth = excluded.auth,
	vapid_key = excluded.vapid_key,
	cursor = coalesce(${T}.cursor, excluded.cursor),
	next_attempt_at = null,
	recorded_at = excluded.recorded_at,
	gone_at = null
where ${T}.principal = excluded.principal
returning id`,
}

const SQL_TRIM: DialectTexts = {
	postgres: `delete from ${T} where id in (
	select id from ${T} where principal = $1 and gone_at is null order by recorded_at desc, id desc offset ${PUSH_SUBSCRIPTION_LIMITS.perPrincipal}
)`,
	sqlite: `delete from ${T} where id in (
	select id from ${T} where principal = ?1 and gone_at is null order by recorded_at desc, id desc limit -1 offset ${PUSH_SUBSCRIPTION_LIMITS.perPrincipal}
)`,
}

const SQL_BINDING: DialectTexts = {
	postgres: `select principal from ${T} where endpoint = $1 and gone_at is null`,
	sqlite: `select principal from ${T} where endpoint = ?1 and gone_at is null`,
}

const SQL_INBOX: DialectTexts = {
	postgres: `select id::text as id, principal, cursor from ${T} where endpoint = $1 and gone_at is null for update`,
	sqlite: `select id, principal, cursor from ${T} where endpoint = ?1 and gone_at is null`,
}

const SQL_DROP_OTHER: DialectTexts = {
	postgres: `delete from ${T} where endpoint = $1 and principal <> $2 and gone_at is null`,
	sqlite: `delete from ${T} where endpoint = ?1 and principal <> ?2 and gone_at is null`,
}

const SQL_REMOVE: DialectTexts = {
	postgres: `delete from ${T} where endpoint = $1 and principal = $2 returning endpoint`,
	sqlite: `delete from ${T} where endpoint = ?1 and principal = ?2 returning endpoint`,
}

const SQL_RETIRE: DialectTexts = {
	postgres: `update ${T} set gone_at = $2::bigint, p256dh = null, auth = null, vapid_key = null, next_attempt_at = null
where endpoint = $1 and gone_at is null returning endpoint`,
	sqlite: `update ${T} set gone_at = ?2, p256dh = null, auth = null, vapid_key = null, next_attempt_at = null
where endpoint = ?1 and gone_at is null returning endpoint`,
}

function isRow(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === 'object' && value !== null
}

/** The text in `column` of the row, or `null`; any other value is a row this module did not write. */
function nullableText(row: unknown, column: string): string | null {
	if (!isRow(row)) {
		throw new QueryRefusedError('unexpected_row', `${T} answered a row that is not an object`)
	}
	const value = row[column]
	if (value === null || typeof value === 'string') {
		return value
	}
	throw new QueryRefusedError('unexpected_row', `${T}.${column} came back as ${typeof value}`)
}

function text(row: unknown, column: string): string {
	const value = nullableText(row, column)
	if (value === null) {
		throw new QueryRefusedError('unexpected_row', `${T}.${column} came back null`)
	}
	return value
}

function readerOf(row: unknown): NotificationReader {
	return { id: text(row, 'id'), since: nullableText(row, 'cursor') }
}

function epochMs(value: number, what: string): number {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new QueryRefusedError('invalid_argument', `${what} must be epoch milliseconds`)
	}
	return value
}

export function pushSubscriptions(): PushSubscriptions {
	return Object.freeze({
		async binding(session: Session, principal: string, endpoint: string): Promise<PushBinding> {
			const [row] = await runFixedStatement(session, SQL_BINDING[session.dialect], [endpoint])
			if (row === undefined) {
				return 'unknown'
			}
			return nullableText(row, 'principal') === principal ? 'mine' : 'other'
		},

		record(
			session: Session,
			principal: string,
			id: string,
			subscription: PushSubscriptionKeys,
			replace: string | null,
			now: number,
		): Promise<PushRecordOutcome> {
			const cutoff = epochMs(now, 'now') - PUSH_SUBSCRIPTION_LIMITS.tombstoneRetentionMs
			return session.transaction(async (transaction) => {
				const dialect = transaction.dialect
				if (dialect === 'postgres') {
					await runFixedStatement(transaction, SQL_LOCK, [principal])
				}
				await runFixedStatement(transaction, SQL_PRUNE[dialect], [cutoff])
				// Nothing but expired tombstones is deleted before both checks pass, so no outcome but `recorded` changes a row.
				let old: { readonly endpoint: string; readonly reader: NotificationReader } | null = null
				if (replace !== null && replace !== subscription.endpoint) {
					const [replaced] = await runFixedStatement(transaction, SQL_REPLACED[dialect], [replace, principal, cutoff])
					if (replaced === undefined) {
						return 'not_replaceable'
					}
					old = { endpoint: replace, reader: readerOf(replaced) }
				}
				await runFixedStatement(transaction, SQL_DROP_EXPIRED[dialect], [subscription.endpoint, principal, cutoff])
				const written = await runFixedStatement(transaction, SQL_UPSERT[dialect], [
					id,
					principal,
					subscription.endpoint,
					subscription.p256dh,
					subscription.auth,
					subscription.vapidKey,
					// A new subscription reads only what is written after it: its id is a UUIDv7 made now. A replacement
					// carries the old cursor and reads, so a key rotation or a changed subscription neither replays nor skips.
					old?.reader.since ?? id,
					now,
				])
				if (written.length === 0) {
					return 'taken'
				}
				if (old !== null) {
					await runFixedStatement(transaction, SQL_KEEP_READS[dialect], [old.reader.id, text(written[0], 'id')])
					await runFixedStatement(transaction, SQL_DROP_REPLACED[dialect], [old.endpoint, principal])
				}
				await runFixedStatement(transaction, SQL_TRIM[dialect], [principal])
				return 'recorded'
			})
		},

		async inbox(session: Session, principal: string, endpoint: string): Promise<PushInboxSubscription> {
			const [row] = await runFixedStatement(session, SQL_INBOX[session.dialect], [endpoint])
			if (row === undefined) {
				return null
			}
			if (nullableText(row, 'principal') !== principal) {
				await runFixedStatement(session, SQL_DROP_OTHER[session.dialect], [endpoint, principal])
				return null
			}
			return readerOf(row)
		},

		async remove(session: Session, principal: string, endpoint: string): Promise<boolean> {
			return (await runFixedStatement(session, SQL_REMOVE[session.dialect], [endpoint, principal])).length > 0
		},

		async retire(session: Session, endpoint: string, now: number): Promise<boolean> {
			return (await runFixedStatement(session, SQL_RETIRE[session.dialect], [endpoint, epochMs(now, 'now')])).length > 0
		},
	})
}
