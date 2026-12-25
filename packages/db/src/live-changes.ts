// The framework's side of `fabrika_live_changes` (ADR-0106), what a transaction wrote down of its changes, on its way to
// the open pages: read in that transaction right before its commit, told after it, and deleted once it was told. What
// nobody told, because the process died between the two or the hub did not answer, somebody else finds here later.

import { runFixedStatement, type Session } from './database'
import { QueryRefusedError } from './errors'
import type { DialectTexts } from './job-leases'
import { type Told, toldOf } from './live-readers'
import type { LiveTables } from './live-tables'
import { LIVE_LOST } from './live-triggers'
import { LIVE_CHANGES_TABLE } from './migrations'

/** How long a change waits for the transaction that made it to tell it, before somebody else does. */
export const LIVE_LEFT_MS = 5_000
/**
 * Nobody waits for an older change: whoever holds a grant now read the rows since, as no grant lasts longer than half of
 * this. It also bounds what a hub that never answers leaves in the table. A transaction may take as long before it commits,
 * so its newest row says how old it is, and whose access ended is kept until it was told.
 */
export const LIVE_FORGOTTEN_MS = 10 * 60_000
/** How many transactions one look finds: each has a thousand topics and a statement's more at most. */
export const LIVE_LEFT_AT_ONCE = 20

/** What one transaction wrote down. */
export interface LiveBatch {
	/** What `forget` deletes it by. */
	readonly key: string
	/**
	 * Names it whoever reads it, and nothing else ever, also in a database set back to an earlier time. The same once whose
	 * access ended is deleted.
	 */
	readonly id: string
	readonly written: readonly string[]
}

export interface LiveChanges {
	/** Writes down that `people` lose access by the transaction of `session`, as the trigger of a row that gave it does. */
	take(session: Session, people: readonly string[]): Promise<void>
	/** What the transaction of `session` wrote down so far; `null` for nothing, and for a transaction that failed. */
	written(session: Session): Promise<LiveBatch | null>
	/** What `batch` says, and whom to ask for the rest of it. */
	told(tables: LiveTables, batch: LiveBatch): Told
	/** Deletes it instead, where nobody is there to be told. */
	drop(session: Session): Promise<void>
	/**
	 * What was committed and nobody told for `LIVE_LEFT_MS`, the oldest first: `LIVE_LEFT_AT_ONCE` transactions of it at
	 * most, the ones after the key `after`.
	 */
	left(session: Session, after: string | null): Promise<readonly LiveBatch[]>
	/** Whose access ended and nobody told, however lately: of `LIVE_LEFT_AT_ONCE` transactions at most, and nothing else of them. */
	ends(session: Session): Promise<readonly LiveBatch[]>
	/** Deletes whose access `batch` ended, once that was told. */
	ended(session: Session, batch: LiveBatch): Promise<void>
	/** Deletes `batch` once it was told, but for the topics in `kept`, which are to be told yet. */
	forget(session: Session, batch: LiveBatch, kept?: readonly string[]): Promise<void>
}

const T = LIVE_CHANGES_TABLE
const IS_END = `(topic like '${LIVE_LOST}%')`
const OWN = 'tx = pg_current_xact_id_if_assigned()'
const POSTGRES_ROWS =
	`select tx::text as key, coalesce((extract(epoch from min(at) filter (where not ${IS_END}) over (partition by tx)) * 1000000)::bigint::text, '') as at, topic from ${T}`
const POSTGRES_AGO = (ms: number): string => `clock_timestamp() - interval '${ms} milliseconds'`

/** One transaction writes at a time, so what waits is its own, or an earlier one's that nobody took. */
const SQLITE_TAKE = `update ${T} set batch = ?1 where batch is null`
/** Batches sort as they were written, as the numbers of transactions do. */
const sqliteBatch = (): string => `${Date.now()}.${crypto.randomUUID()}`

/**
 * What a deferred trigger does at the commit is part of the transaction, and would come after its last statement; so it does
 * it now. A deferred constraint that is broken refuses the transaction here as it would there.
 */
const SETTLED = 'set constraints all immediate'
const TAKE: DialectTexts = {
	postgres: `insert into ${T} (tx, topic) select pg_current_xact_id(), value from json_array_elements_text($1::text::json) on conflict do nothing`,
	sqlite: `insert into ${T} (topic, at) select value, ?2 from json_each(?1) where true on conflict do nothing`,
}
const DROP: DialectTexts = { postgres: `${SETTLED}; delete from ${T} where ${OWN}`, sqlite: `delete from ${T} where batch is null` }
const forgotten = (transaction: string, ago: string): string =>
	`delete from ${T} where not ${IS_END} and ${transaction} in (select ${transaction} from ${T} group by ${transaction} having max(at) < ${ago})`
const FORGET_OLD: DialectTexts = { postgres: forgotten('tx', POSTGRES_AGO(LIVE_FORGOTTEN_MS)), sqlite: forgotten('batch', '?1') }
const POSTGRES_LEFT = `${POSTGRES_ROWS} where tx in (select distinct tx from ${T}
where at < ${POSTGRES_AGO(LIVE_LEFT_MS)} and tx > $1::xid8 order by tx limit ${LIVE_LEFT_AT_ONCE}) order by tx`
const SQLITE_LEFT = `select batch as key, '' as at, topic from ${T}
where batch in (select distinct batch from ${T} where at < ?1 and batch > ?2 order by batch limit ${LIVE_LEFT_AT_ONCE}) order by batch`
const waitingEnds = (key: string, transaction: string): string =>
	`select ${key} as key, '' as at, topic from ${T} where ${IS_END} and ${transaction} in (select distinct ${transaction} from ${T}
where ${IS_END} order by ${transaction} limit ${LIVE_LEFT_AT_ONCE}) order by ${transaction}`
/** On SQLite one that is of no batch yet was written by hand, and gets one from the look for what was left. */
const ENDS: DialectTexts = { postgres: waitingEnds('tx::text', 'tx'), sqlite: waitingEnds('batch', 'batch') }
const ENDED: DialectTexts = {
	postgres: `delete from ${T} where ${IS_END} and tx = $1::xid8`,
	sqlite: `delete from ${T} where ${IS_END} and batch = ?1`,
}

export function liveChanges(): LiveChanges {
	/** Postgres takes the first `taken` of the parameters: it has a clock of its own. */
	const run = (session: Session, texts: DialectTexts, parameters: readonly (string | number)[], taken = 0) =>
		runFixedStatement(session, texts[session.dialect], session.dialect === 'postgres' ? parameters.slice(0, taken) : parameters)
	return Object.freeze({
		async take(session: Session, people: readonly string[]): Promise<void> {
			if (session.failed || people.length === 0) return
			await run(session, TAKE, [JSON.stringify(people.map((person) => `${LIVE_LOST}#${person}`)), Date.now()], 1)
		},
		async written(session: Session): Promise<LiveBatch | null> {
			if (session.failed) return null
			if (session.dialect === 'postgres') {
				// Two statements in one message, so there are the rows of each, and the transaction holds its locks no longer for it.
				const [, rows] = await runFixedStatement(session, `${SETTLED}; ${POSTGRES_ROWS} where ${OWN}`, [])
				if (!Array.isArray(rows)) throw new QueryRefusedError('unexpected_row', `${T} did not answer what the transaction wrote`)
				return batchesOf(rows)[0] ?? null
			}
			return batchesOf(await runFixedStatement(session, `${SQLITE_TAKE} returning batch as key, '' as at, topic`, [sqliteBatch()]))[0] ?? null
		},
		told: (tables: LiveTables, batch: LiveBatch): Told => toldOf(tables, batch.written),
		async drop(session: Session): Promise<void> {
			if (!session.failed) await run(session, DROP, [])
		},
		async left(session: Session, after: string | null): Promise<readonly LiveBatch[]> {
			const now = Date.now()
			if (after === null) {
				// Written outside every transaction that names a batch: by hand, or by a runtime that has no hub to tell.
				if (session.dialect === 'sqlite') await runFixedStatement(session, `${SQLITE_TAKE} and at < ?2`, [sqliteBatch(), now - LIVE_LEFT_MS])
				await run(session, FORGET_OLD, [now - LIVE_FORGOTTEN_MS])
			}
			return batchesOf(
				session.dialect === 'postgres'
					? await runFixedStatement(session, POSTGRES_LEFT, [after ?? '0'])
					: await runFixedStatement(session, SQLITE_LEFT, [now - LIVE_LEFT_MS, after ?? '']),
			)
		},
		ends: async (session: Session): Promise<readonly LiveBatch[]> => batchesOf(await run(session, ENDS, [])),
		async ended(session: Session, { key }: LiveBatch): Promise<void> {
			await run(session, ENDED, [key], 1)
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
