// The framework's side of `fabrika_live_changes` (ADR-0106), what a transaction wrote down of its changes, on its way to
// the open pages: read in that transaction right before its commit, told after it, and deleted once it was told. What
// nobody told, because the process died between the two or the hub did not answer, somebody else finds here later.

import { LIVE_NONE_STAND } from '@fabrika/platform-node/sql'
import { runFixedStatement, type Session } from './database'
import { QueryRefusedError } from './errors'
import type { DialectTexts } from './job-leases'
import { type Told, toldOf } from './live-readers'
import type { LiveTables } from './live-tables'
import { LIVE_LOST, liveStanding, readsStanding } from './live-triggers'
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

/**
 * Why a release tells of no change: not those of its deploy stand in the database. `none`: no deploy ever put any there.
 * `unfinished`: a deploy began and did not end, or went back to a release that the tables no longer fit. `form`: a release
 * of the framework wrote them that this one does not read. `other`: they are of another deploy.
 */
export type LiveSilence = 'none' | 'unfinished' | 'form' | 'other'

export interface LiveChanges {
	/** Writes down that `people` lose access by the transaction of `session`, as the trigger of a row that gave it does. */
	take(session: Session, people: readonly string[]): Promise<void>
	/** What the transaction of `session` wrote down so far; `null` for nothing, and for a transaction that failed. */
	written(session: Session): Promise<LiveBatch | null>
	/** What `batch` says, and whom to ask for the rest of it. */
	told(tables: LiveTables, batch: LiveBatch): Told
	/** Deletes it instead, where nobody is there to be told. */
	drop(session: Session): Promise<void>
	/** Deletes what nobody waits for any more (`LIVE_FORGOTTEN_MS`), whether it was told or not. */
	forgetOld(session: Session): Promise<void>
	/**
	 * What was committed and nobody told for `LIVE_LEFT_MS`, the oldest first: `LIVE_LEFT_AT_ONCE` transactions of it at
	 * most, the ones after the key `after`.
	 */
	left(session: Session, after: string | null): Promise<readonly LiveBatch[]>
	/** Names the triggers of `tables`: a release tells of changes only while it finds its own named in the table. */
	standing(tables: LiveTables): string
	/** What waits before any change may be told, however lately it was written; `standing` names the triggers of this release. */
	waiting(session: Session, standing: string): Promise<{
		/** Whose access ended by the oldest transaction that ended any and was not told; `null` where all were. */
		readonly end: LiveBatch | null
		/** `null` where those triggers stand. Otherwise why no change may be told, and for how long that has been so. */
		readonly silent: { readonly why: LiveSilence; readonly ms: number } | null
	}>
	/** Whether the triggers that `standing` names have stood since before `startedAt`, which is a time of this process. */
	stoodSince(session: Session, standing: string, startedAt: number): Promise<boolean>
	/** Deletes whose access `batch` ended, once that was told. An end is deleted in no other way. */
	ended(session: Session, batch: LiveBatch): Promise<void>
	/** Deletes the rest of `batch` once it was told. */
	forget(session: Session, batch: LiveBatch): Promise<void>
}

const T = LIVE_CHANGES_TABLE
/** As the index on them says it. */
const IS_END = `substr(topic, 1, 1) = '${LIVE_LOST}'`
/** The transaction of the one row that is of none: `standing`. It comes before every other. */
const NO_TX = '0'
const NO_BATCH = ''
const OWN = 'tx = pg_current_xact_id_if_assigned()'
const POSTGRES_ROWS =
	`select tx::text as key, coalesce((extract(epoch from min(at) filter (where not (${IS_END})) over (partition by tx)) * 1000000)::bigint::text, '') as at, topic from ${T}`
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
const forgotten = (transaction: string, none: string, ago: string): string =>
	`delete from ${T} where not (${IS_END}) and ${transaction} in (select ${transaction} from ${T}
where ${transaction} > '${none}' group by ${transaction} having max(at) < ${ago})`
const FORGET_OLD: DialectTexts = { postgres: forgotten('tx', NO_TX, POSTGRES_AGO(LIVE_FORGOTTEN_MS)), sqlite: forgotten('batch', NO_BATCH, '?1') }
const POSTGRES_LEFT = `${POSTGRES_ROWS} where tx in (select distinct tx from ${T}
where at < ${POSTGRES_AGO(LIVE_LEFT_MS)} and tx > $1::xid8 order by tx limit ${LIVE_LEFT_AT_ONCE}) order by tx`
const SQLITE_LEFT = `select batch as key, '' as at, topic from ${T}
where batch in (select distinct batch from ${T} where at < ?1 and batch > ?2 order by batch limit ${LIVE_LEFT_AT_ONCE}) order by batch`
/** Of a row that names triggers, `at` is its age. It is of no transaction, so it is no end, whatever it says. */
const waiting = (key: string, transaction: string, none: string, age: string): string =>
	`select ${key} as key, '' as at, topic from ${T} where ${IS_END} and ${transaction} = (select ${transaction} from ${T}
where ${IS_END} and ${transaction} > '${none}' order by ${transaction} limit 1)
union all select ${key}, ${age}, topic from ${T} where ${transaction} = '${none}'`
const WAITING: DialectTexts = {
	postgres: waiting('tx::text', 'tx', NO_TX, '(extract(epoch from clock_timestamp() - at) * 1000)::bigint::text'),
	sqlite: waiting('batch', 'batch', NO_BATCH, 'cast(?1 - at as text)'),
}
/** For how long before `startedAt` on SQLite, where one process writes both times; on Postgres before now. */
const STOOD: DialectTexts = {
	postgres: `select floor(extract(epoch from clock_timestamp() - at) * 1000)::text as ms from ${T} where tx = '${NO_TX}' and topic = $1`,
	sqlite: `select cast(?2 - at as text) as ms from ${T} where batch = '${NO_BATCH}' and topic = ?1`,
}
const OF_BATCH: DialectTexts = { postgres: 'tx = $1::xid8', sqlite: 'batch = ?1' }

/**
 * What was written outside every transaction that names a batch is of one from here on: by hand, or by a runtime that has
 * no hub to tell. `read` runs in the same transaction, so that nothing is written in between; and that waits for one that
 * is running, since what that wrote is its own and not committed yet.
 */
function takingLoose<T>(session: Session, read: (own: Session) => Promise<T>): Promise<T> {
	if (session.dialect === 'postgres') return read(session)
	return session.transaction(async (own) => {
		await runFixedStatement(own, SQLITE_TAKE, [sqliteBatch()])
		return await read(own)
	})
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
		async forgetOld(session: Session): Promise<void> {
			await takingLoose(session, (own) => run(own, FORGET_OLD, [Date.now() - LIVE_FORGOTTEN_MS]))
		},
		async left(session: Session, after: string | null): Promise<readonly LiveBatch[]> {
			return batchesOf(
				session.dialect === 'postgres'
					? await runFixedStatement(session, POSTGRES_LEFT, [after ?? NO_TX])
					: await runFixedStatement(session, SQLITE_LEFT, [Date.now() - LIVE_LEFT_MS, after ?? NO_BATCH]),
			)
		},
		standing: liveStanding,
		async waiting(session: Session, standing: string) {
			const rows = await takingLoose(session, (own) => run(own, WAITING, [Date.now()]))
			const none = session.dialect === 'postgres' ? NO_TX : NO_BATCH
			// A deploy leaves one, which names its own triggers. Whatever stands beside it was written by nobody who knows of any.
			const marks = rows.filter((row) => column(row, 'key') === none)
			const mark = marks.find((row) => column(row, 'topic') === standing) ?? marks[0]
			return {
				end: batchesOf(rows.filter((row) => !marks.includes(row)))[0] ?? null,
				silent: silenceOf(standing, mark === undefined ? null : { found: column(mark, 'topic'), ms: Number(column(mark, 'at')) }),
			}
		},
		async stoodSince(session: Session, standing: string, startedAt: number): Promise<boolean> {
			if (!readsStanding(standing)) return false
			const [row] = await run(session, STOOD, [standing, startedAt], 1)
			// The database has a clock of its own, so two spans are compared, and the answer's way back counts as the query's.
			return row !== undefined && Number(column(row, 'ms')) >= (session.dialect === 'postgres' ? Date.now() - startedAt : 0)
		},
		async ended(session: Session, { key }: LiveBatch): Promise<void> {
			await runFixedStatement(session, `delete from ${T} where ${IS_END} and ${OF_BATCH[session.dialect]}`, [key])
		},
		async forget(session: Session, { key }: LiveBatch): Promise<void> {
			await runFixedStatement(session, `delete from ${T} where not (${IS_END}) and ${OF_BATCH[session.dialect]}`, [key])
		},
	})
}

function silenceOf(
	own: string,
	mark: { readonly found: string; readonly ms: number } | null,
): { readonly why: LiveSilence; readonly ms: number } | null {
	if (mark === null) return { why: 'none', ms: Number.POSITIVE_INFINITY }
	const { found, ms } = mark
	if (found === LIVE_NONE_STAND) return { why: 'unfinished', ms }
	if (!readsStanding(own) || !readsStanding(found)) return { why: 'form', ms }
	return found === own ? null : { why: 'other', ms }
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
