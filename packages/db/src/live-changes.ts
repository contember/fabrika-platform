// The framework's side of `fabrika_live_changes` (ADR-0106), what a transaction wrote down of its changes, on its way to
// the open pages: read in that transaction right before its commit, told after it, and deleted once it was told. What
// nobody told, because the process died between the two or the hub did not answer, somebody else finds here later.

import { runFixedStatement, type Session } from './database'
import { QueryRefusedError } from './errors'
import type { DialectTexts } from './job-leases'
import { type Told, toldOf } from './live-readers'
import type { LiveTables } from './live-tables'
import { LIVE_CHANGES_TABLE } from './migrations'

/** How long a change waits for the transaction that made it to tell it, before somebody else does. */
export const LIVE_LEFT_MS = 5_000
/**
 * Nobody waits for an older change: whoever holds a grant now read the rows since, as no grant lasts longer than half of
 * this. It also bounds what a hub that never answers leaves in the table.
 */
export const LIVE_FORGOTTEN_MS = 10 * 60_000
/** How many transactions one look finds: each has a thousand topics and a statement's more at most. */
export const LIVE_LEFT_AT_ONCE = 20

/** What one transaction wrote down. */
export interface LiveBatch {
	/** What `forget` deletes it by. */
	readonly key: string
	/** Names it whoever reads it, and nothing else ever, also in a database set back to an earlier time. */
	readonly id: string
	readonly written: readonly string[]
}

export interface LiveChanges {
	/** What the transaction of `session` wrote down so far; `null` for nothing, and for a transaction that failed. */
	written(session: Session): Promise<LiveBatch | null>
	/** What `batch` says, and whom to ask for the rest of it. */
	told(tables: LiveTables, batch: LiveBatch): Told
	/** Deletes it instead, where nobody is there to be told. */
	drop(session: Session): Promise<void>
	/** What was committed and nobody told for `LIVE_LEFT_MS`, `LIVE_LEFT_AT_ONCE` transactions of it at most. */
	left(session: Session): Promise<readonly LiveBatch[]>
	/** Deletes `batch` once it was told, but for the topics in `kept`, which are to be told yet. */
	forget(session: Session, batch: LiveBatch, kept?: readonly string[]): Promise<void>
}

const T = LIVE_CHANGES_TABLE
const OWN = 'tx = pg_current_xact_id_if_assigned()'
const POSTGRES_ROWS = `select tx::text as key, (extract(epoch from min(at) over (partition by tx)) * 1000000)::bigint::text as at, topic from ${T}`
const POSTGRES_AGO = (ms: number): string => `clock_timestamp() - interval '${ms} milliseconds'`

/** One transaction writes at a time, so what waits is its own, or an earlier one's that nobody took. */
const SQLITE_TAKE = `update ${T} set batch = ?1 where batch is null`

/**
 * What a deferred trigger does at the commit is part of the transaction, and would come after its last statement; so it does
 * it now. A deferred constraint that is broken refuses the transaction here as it would there.
 */
const SETTLED = 'set constraints all immediate'
const DROP: DialectTexts = { postgres: `${SETTLED}; delete from ${T} where ${OWN}`, sqlite: `delete from ${T} where batch is null` }
const FORGET_OLD: DialectTexts = {
	postgres: `delete from ${T} where at < ${POSTGRES_AGO(LIVE_FORGOTTEN_MS)}`,
	sqlite: `delete from ${T} where at < ?1`,
}
const LEFT: DialectTexts = {
	postgres: `${POSTGRES_ROWS} where tx in (select distinct tx from ${T} where at < ${POSTGRES_AGO(LIVE_LEFT_MS)} limit ${LIVE_LEFT_AT_ONCE})`,
	sqlite: `select batch as key, '' as at, topic from ${T}
where batch in (select distinct batch from ${T} where batch is not null and at < ?1 limit ${LIVE_LEFT_AT_ONCE})`,
}

export function liveChanges(): LiveChanges {
	const run = (session: Session, texts: DialectTexts, parameters: readonly (string | number)[]) =>
		runFixedStatement(session, texts[session.dialect], session.dialect === 'postgres' ? [] : parameters)
	return Object.freeze({
		async written(session: Session): Promise<LiveBatch | null> {
			if (session.failed) return null
			if (session.dialect === 'postgres') {
				// Two statements in one message, so there are the rows of each, and the transaction holds its locks no longer for it.
				const [, rows] = await runFixedStatement(session, `${SETTLED}; ${POSTGRES_ROWS} where ${OWN}`, [])
				if (!Array.isArray(rows)) throw new QueryRefusedError('unexpected_row', `${T} did not answer what the transaction wrote`)
				return batchesOf(rows)[0] ?? null
			}
			return batchesOf(await runFixedStatement(session, `${SQLITE_TAKE} returning batch as key, '' as at, topic`, [crypto.randomUUID()]))[0] ?? null
		},
		told: (tables: LiveTables, batch: LiveBatch): Told => toldOf(tables, batch.written),
		async drop(session: Session): Promise<void> {
			if (!session.failed) await run(session, DROP, [])
		},
		async left(session: Session): Promise<readonly LiveBatch[]> {
			const now = Date.now()
			await run(session, FORGET_OLD, [now - LIVE_FORGOTTEN_MS])
			// Written outside every transaction that names a batch: by hand, or by a runtime that has no hub to tell.
			if (session.dialect === 'sqlite') await runFixedStatement(session, `${SQLITE_TAKE} and at < ?2`, [crypto.randomUUID(), now - LIVE_LEFT_MS])
			return batchesOf(await run(session, LEFT, [now - LIVE_LEFT_MS]))
		},
		async forget(session: Session, { key }: LiveBatch, kept: readonly string[] = []): Promise<void> {
			const postgres = session.dialect === 'postgres'
			const own = postgres ? 'tx = $1::xid8' : 'batch = ?1'
			// As in `keysOf` of live-readers.ts: a Durable Object binds a hundred values at most.
			const listed = postgres ? kept.map((_, index) => `$${index + 2}`).join(', ') : 'select value from json_each(?2)'
			await runFixedStatement(
				session,
				`delete from ${T} where ${own}${kept.length === 0 ? '' : ` and topic not in (${listed})`}`,
				kept.length === 0 ? [key] : [key, ...(postgres ? kept : [JSON.stringify(kept)])],
			)
		},
	})
}

function batchesOf(rows: readonly unknown[]): readonly LiveBatch[] {
	const batches = new Map<string, { readonly key: string; readonly id: string; readonly written: string[] }>()
	for (const row of rows) {
		const key = column(row, 'key')
		const batch = batches.get(key) ?? { key, id: `${key}.${column(row, 'at')}`, written: [] }
		batches.set(key, batch)
		batch.written.push(column(row, 'topic'))
	}
	return [...batches.values()]
}

function column(row: unknown, name: string): string {
	const value: unknown = typeof row === 'object' && row !== null ? Reflect.get(row, name) : undefined
	if (typeof value !== 'string') throw new QueryRefusedError('unexpected_row', `${T}.${name} came back as ${typeof value}`)
	return value
}
