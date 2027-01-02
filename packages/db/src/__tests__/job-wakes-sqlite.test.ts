// The pending wakes of the jobs and their projection over the lease, on SQLite (a bun:sqlite stand-in for a Durable
// Object's storage): deduplication, the T1 < T2 rule, consumption only at a fenced successful finish, and the earliest
// due time across a reap and a lost lease.

import { beforeEach, describe, expect, test } from 'bun:test'
import type { LeaseFence } from '../capability'
import { runFixedStatement, type Session, sessionOf } from '../database'
import { QueryRefusedError } from '../errors'
import { frameworkTablesOf, type JobLeases, type JobWakes } from '../framework'
import { fencedTransaction } from '../job-leases'
import { SQLITE_FRAMEWORK_MIGRATIONS } from '../migrations-sqlite'
import { openSqlite, type SqliteStorage } from '../sqlite'
import { bunSqliteStorage } from '../sqlite-bun'
import { migrateSqlite } from '../sqlite-migrate'
import { TestAuthority } from './fixtures/authority'
import { type SqliteFramework, sqliteFramework } from './fixtures/sqlite-framework'
import { connected } from './fixtures/stores'
import { tables } from './fixtures/tables'

const HOUR = 3_600_000
const MINUTE = 60_000
const APP = `CREATE TABLE notes (id TEXT PRIMARY KEY, title TEXT NOT NULL) STRICT;`

let db: SqliteFramework
let leases: JobLeases
let wakes: JobWakes

/** The framework tables of a layer over `db`, with the runtime's projection when given. */
function layer(projectWakes?: (transaction: Session) => Promise<void>): { readonly leases: JobLeases; readonly wakes: JobWakes } {
	const runtime = { database: db.database, capabilities: new TestAuthority('job:purge'), ...(projectWakes === undefined ? {} : { projectWakes }) }
	const framework = frameworkTablesOf(connected(tables, runtime).database)
	return { leases: framework.jobs, wakes: framework.wakes }
}

beforeEach(async () => {
	db = await sqliteFramework(APP)
	;({ leases, wakes } = layer())
})

const at = (offsetMs: number): Date => new Date(Date.now() + offsetMs)

async function lease(job: string, holder = `holder-${job}`): Promise<LeaseFence> {
	await leases.register(job)
	const fence = await leases.tryAcquire(job, holder, HOUR, HOUR)
	if (fence === null) throw new Error('no lease')
	return fence
}

/** Moves the lease's expiry `seconds` into the past, as time passing would. */
function expire(job: string, seconds = 1): void {
	db.exec(`update fabrika_job_leases set expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?) where job = ?`, `-${seconds} seconds`, job)
}

const dues = async (job: string): Promise<number[]> => (await wakes.pending(job)).map((wake) => wake.dueAt.getTime())

describe('the wakes of a job on SQLite', () => {
	test('a dedupe key holds one wake, at the earliest due time: a later one never replaces it', async () => {
		const t1 = at(MINUTE)
		const t2 = at(2 * MINUTE)
		const first = await wakes.schedule({ job: 'digest', reason: 'cron', dueAt: t2, dedupe: 'cron:digest:0 * * * *' })
		const earlier = await wakes.schedule({ job: 'digest', reason: 'cron', dueAt: t1, dedupe: 'cron:digest:0 * * * *' })
		const later = await wakes.schedule({ job: 'digest', reason: 'cron', dueAt: t2, dedupe: 'cron:digest:0 * * * *' })
		expect(earlier.id).toBe(first.id)
		expect(later).toEqual(earlier)
		expect(later).toMatchObject({ job: 'digest', reason: 'cron', dueAt: t1, attempt: 0, dedupe: 'cron:digest:0 * * * *' })
		expect(await dues('digest')).toEqual([t1.getTime()])
	})

	test('wakes without a key, or under different keys, stay separate rows', async () => {
		const t1 = at(MINUTE)
		const t2 = at(2 * MINUTE)
		await wakes.schedule({ job: 'remind', reason: 'kick', dueAt: t2 })
		await wakes.schedule({ job: 'remind', reason: 'kick', dueAt: t1 })
		await wakes.schedule({ job: 'remind', reason: 'kick', dueAt: t1, dedupe: 'kick:remind:1' })
		await wakes.schedule({ job: 'remind', reason: 'kick', dueAt: t1, dedupe: 'kick:remind:2' })
		expect(await dues('remind')).toEqual([t1.getTime(), t1.getTime(), t1.getTime(), t2.getTime()])
	})

	test("a key another job holds is refused, and the other job's wake is untouched", async () => {
		const t1 = at(MINUTE)
		await wakes.schedule({ job: 'a', reason: 'claim', dueAt: t1, dedupe: 'claim:a' })
		await expect(wakes.schedule({ job: 'b', reason: 'claim', dueAt: at(-MINUTE), dedupe: 'claim:a' })).rejects.toThrow(QueryRefusedError)
		expect(await dues('a')).toEqual([t1.getTime()])
		expect(await wakes.pending('b')).toEqual([])
	})

	test('a malformed wake is refused before it reaches the table', async () => {
		await expect(wakes.schedule({ job: '', reason: 'kick', dueAt: at(0) })).rejects.toThrow(QueryRefusedError)
		await expect(wakes.schedule({ job: 'j', reason: 'kick', dueAt: new Date(Number.NaN) })).rejects.toThrow(QueryRefusedError)
		await expect(wakes.schedule({ job: 'j', reason: 'kick', dueAt: at(0), dedupe: '' })).rejects.toThrow(QueryRefusedError)
		expect(db.exec('select count(*) as n from fabrika_wakes')).toEqual([{ n: 0 }])
	})

	test('a wake written in a transaction that rolls back is not pending', async () => {
		const failed = sessionOf({ database: db.database }).transaction(async (transaction) => {
			await wakes.schedule({ job: 'kicked', reason: 'kick', dueAt: at(0) }, transaction)
			throw new Error('the mutation failed')
		})
		await expect(failed).rejects.toThrow('the mutation failed')
		expect(await wakes.pending('kicked')).toEqual([])
	})

	test('two delayed kicks at T1 < T2: the run that started after T1 consumes T1 and leaves T2', async () => {
		const t1 = at(-MINUTE)
		const t2 = at(HOUR)
		await wakes.schedule({ job: 'remind', reason: 'kick', dueAt: t2 })
		await wakes.schedule({ job: 'remind', reason: 'kick', dueAt: t1 })
		const run = await lease('remind')
		expect(await leases.finish(run, 'succeeded')).toBe(true)
		expect(await dues('remind')).toEqual([t2.getTime()])
		expect((await wakes.next())?.getTime()).toBe(t2.getTime())
	})

	test('nothing is consumed before the fenced, successful finish of the run that owns it', async () => {
		const due = at(-MINUTE)
		await wakes.schedule({ job: 'drain', reason: 'kick', dueAt: due })
		const run = await lease('drain')
		expect(await dues('drain')).toEqual([due.getTime()])
		await fencedTransaction(sessionOf({ database: db.database }), run, async (transaction) => {
			await runFixedStatement(transaction, `insert into notes (id, title) values ('n1', 'note')`, [])
		})
		expect(await dues('drain')).toEqual([due.getTime()])
		// A kick that arrives while the run is in flight is due after the run started: the next run owns it.
		const during = at(1000)
		await wakes.schedule({ job: 'drain', reason: 'kick', dueAt: during })
		expect(await leases.finish(run, 'failed')).toBe(true)
		expect(await dues('drain')).toEqual([due.getTime(), during.getTime()])
		const retry = await lease('drain', 'retry')
		expect(await leases.finish(retry, 'succeeded')).toBe(true)
		expect(await dues('drain')).toEqual([during.getTime()])
	})

	test('the finish and the consumption commit together: a consumption that fails leaves the lease held', async () => {
		await wakes.schedule({ job: 'drain', reason: 'kick', dueAt: at(-MINUTE) })
		const run = await lease('drain')
		db.exec('alter table fabrika_wakes rename to fabrika_wakes_gone')
		await expect(leases.finish(run, 'succeeded')).rejects.toThrow()
		db.exec('alter table fabrika_wakes_gone rename to fabrika_wakes')
		expect(await leases.state('drain')).toMatchObject({ holder: 'holder-drain', generation: run.generation })
		expect(await wakes.pending('drain')).toHaveLength(1)
		expect(await leases.finish(run, 'succeeded')).toBe(true)
		expect(await wakes.pending('drain')).toEqual([])
	})

	test('the next wake is null with nothing pending, and a held lease alone answers its expiry', async () => {
		expect(await wakes.next()).toBeNull()
		await lease('nightly')
		const expiry = (await leases.state('nightly'))?.expiresAt
		expect(expiry).toBeInstanceOf(Date)
		expect((await wakes.next())?.getTime()).toBe(expiry?.getTime() ?? Number.NaN)
	})

	test('the next wake is the earliest of free jobs and held expiries, across jobs', async () => {
		const soon = at(MINUTE)
		await wakes.schedule({ job: 'later', reason: 'kick', dueAt: at(2 * MINUTE) })
		await wakes.schedule({ job: 'sooner', reason: 'cron', dueAt: soon, dedupe: 'cron:sooner:* * * * *' })
		expect((await wakes.next())?.getTime()).toBe(soon.getTime())
	})

	test('the projection follows a reap: a held job answers its expiry, the reaped one its wake, and nothing is consumed', async () => {
		const due = at(10 * MINUTE)
		await wakes.schedule({ job: 'nightly', reason: 'kick', dueAt: due })
		await lease('nightly')
		const held = (await leases.state('nightly'))?.expiresAt.getTime()
		expect((await wakes.next())?.getTime()).toBe(held ?? Number.NaN)
		expire('nightly')
		const expired = (await leases.state('nightly'))?.expiresAt.getTime() ?? Number.NaN
		expect(expired).toBeLessThan(Date.now())
		expect((await wakes.next())?.getTime()).toBe(expired)
		expect(await leases.reapCrashed('nightly')).toBe(true)
		expect(await dues('nightly')).toEqual([due.getTime()])
		expect((await wakes.next())?.getTime()).toBe(due.getTime())
	})

	test('the expired holders are the jobs held past their expiry, whether or not anything declares them', async () => {
		await lease('nightly')
		await lease('removed')
		await lease('live')
		await leases.finish(await lease('free'), 'succeeded')
		expect(await wakes.expiredHolders()).toEqual([])
		expire('nightly')
		expire('removed')
		expect(await wakes.expiredHolders()).toEqual(['nightly', 'removed'])
		expect(await leases.reapCrashed('removed')).toBe(true)
		expect(await wakes.expiredHolders()).toEqual(['nightly'])
	})

	test('the projection follows a lost lease: the run that lost it consumes nothing, the run that took it over does', async () => {
		const due = at(-MINUTE)
		await wakes.schedule({ job: 'sync', reason: 'kick', dueAt: due })
		const lost = await lease('sync', 'run-a')
		expire('sync')
		expect(await leases.reapCrashed('sync')).toBe(true)
		const current = await lease('sync', 'run-b')
		expect(await leases.finish(lost, 'succeeded')).toBe(false)
		expect(await dues('sync')).toEqual([due.getTime()])
		expect((await wakes.next())?.getTime()).toBe((await leases.state('sync'))?.expiresAt.getTime() ?? Number.NaN)
		const renewed = await leases.renew(current, 'run-b2', HOUR, HOUR)
		expect(await leases.finish(current, 'succeeded')).toBe(false)
		expect(await dues('sync')).toEqual([due.getTime()])
		if (renewed === null) throw new Error('no renewal')
		expect(await leases.finish(renewed, 'succeeded')).toBe(true)
		expect(await wakes.pending('sync')).toEqual([])
		expect(await wakes.next()).toBeNull()
	})
})

describe('the wakes migration', () => {
	test('an existing database that holds 0001 applies 0002 alone, and keeps its rows', async () => {
		const storage = bunSqliteStorage()
		const port = { exec: storage.sql.exec, transactionSync: <T>(fn: () => T): T => storage.transactionSync(fn) }
		const first = SQLITE_FRAMEWORK_MIGRATIONS.filter((migration) => migration.name === '0001_framework.sql')
		expect(first).toHaveLength(1)
		expect((await migrateSqlite(port, [{ bundle: 'fabrika', migrations: first }])).applied).toEqual(['fabrika/0001_framework.sql'])
		storage.sql.exec(`insert into fabrika_job_kicks (job, pending) values ('kept', 1)`)
		const throughWakes = SQLITE_FRAMEWORK_MIGRATIONS.filter((migration) => migration.name <= '0002_job_wakes.sql')
		const result = await migrateSqlite(port, [{ bundle: 'fabrika', migrations: throughWakes }])
		expect(result.applied).toEqual(['fabrika/0002_job_wakes.sql'])
		expect(storage.sql.exec('select bundle, name from fabrika_migrations order by name').toArray()).toEqual([
			{ bundle: 'fabrika', name: '0001_framework.sql' },
			{ bundle: 'fabrika', name: '0002_job_wakes.sql' },
		])
		expect(storage.sql.exec('select job, pending from fabrika_job_kicks').toArray()).toEqual([{ job: 'kept', pending: 1 }])
		expect((await migrateSqlite(port, [{ bundle: 'fabrika', migrations: SQLITE_FRAMEWORK_MIGRATIONS }])).applied).toEqual([
			'fabrika/0003_file_deletions_recorded_at.sql',
			'fabrika/0004_job_wakes_owned.sql',
			'fabrika/0005_request_receipts.sql',
			'fabrika/0006_list_cursor_key.sql',
			'fabrika/0007_job_schedule.sql',
			'fabrika/0008_job_schedule_declared.sql',
			'fabrika/0009_push_subscriptions.sql',
			'fabrika/0010_notifications.sql',
			'fabrika/0011_notification_reads.sql',
			'fabrika/0012_sign_outs.sql',
			'fabrika/0013_live_changes.sql',
			'fabrika/0014_member_changes.sql',
		])
		const migrated = frameworkTablesOf(connected(tables, { database: openSqlite(storage), capabilities: new TestAuthority() }).database).wakes
		const due = at(MINUTE)
		await migrated.schedule({ job: 'kept', reason: 'kick', dueAt: due })
		expect((await migrated.next())?.getTime()).toBe(due.getTime())
	})
})

const shapes = async (job: string) =>
	(await wakes.pending(job)).map(({ reason, dueAt, attempt, dedupe }) => ({ reason, due: dueAt.getTime(), attempt, dedupe }))

describe('a finish tells the wakes what its run did with them', () => {
	test('completed: the owned wakes are consumed and the next cron run is scheduled under its key, later wakes stay', async () => {
		await wakes.schedule({ job: 'digest', reason: 'cron', dueAt: at(-MINUTE), dedupe: 'cron:digest:0 * * * *' })
		const run = await lease('digest')
		const later = at(10 * MINUTE)
		await wakes.schedule({ job: 'digest', reason: 'kick', dueAt: later })
		const nextFire = at(HOUR)
		expect(await leases.finish(run, 'succeeded', { kind: 'completed', nextCron: { expression: '0 * * * *', dueAt: nextFire } })).toBe(true)
		expect(await shapes('digest')).toEqual([
			{ reason: 'kick', due: later.getTime(), attempt: 0, dedupe: null },
			{ reason: 'cron', due: nextFire.getTime(), attempt: 0, dedupe: 'cron:digest:0 * * * *' },
		])
	})

	test("completed: the run's own cron wake moves to the next fire in place, with its attempts cleared, and the other owned wakes go", async () => {
		const key = 'cron:digest:0 * * * *'
		await wakes.schedule({ job: 'digest', reason: 'cron', dueAt: at(-2 * MINUTE), dedupe: key })
		await wakes.schedule({ job: 'digest', reason: 'kick', dueAt: at(-MINUTE) })
		const failed = await lease('digest')
		expect(await leases.finish(failed, 'failed', { kind: 'retry', at: at(-MINUTE) })).toBe(true)
		const [cron] = (await wakes.pending('digest')).filter((wake) => wake.dedupe === key)
		if (cron === undefined) throw new Error('no cron wake')
		expect(cron.attempt).toBe(1)
		const nextFire = at(HOUR)
		expect(
			await leases.finish(await lease('digest', 'second'), 'succeeded', { kind: 'completed', nextCron: { expression: '0 * * * *', dueAt: nextFire } }),
		)
			.toBe(true)
		expect(await wakes.pending('digest')).toEqual([
			{ id: cron.id, job: 'digest', reason: 'cron', dueAt: nextFire, attempt: 0, dedupe: key, owned: false },
		])
	})

	test('completed by a run that took no cron wake: the next fire merges into the pending one at the earlier time', async () => {
		const key = 'cron:digest:0 * * * *'
		const pending = at(10 * MINUTE)
		await wakes.schedule({ job: 'digest', reason: 'cron', dueAt: pending, dedupe: key })
		await wakes.schedule({ job: 'digest', reason: 'kick', dueAt: at(-MINUTE) })
		expect(await leases.finish(await lease('digest'), 'succeeded', { kind: 'completed', nextCron: { expression: '0 * * * *', dueAt: at(HOUR) } }))
			.toBe(true)
		expect(await dues('digest')).toEqual([pending.getTime()])
	})

	test('completed after the last retry failed: a failed outcome consumes them too', async () => {
		await wakes.schedule({ job: 'digest', reason: 'kick', dueAt: at(-MINUTE) })
		expect(await leases.finish(await lease('digest'), 'failed', { kind: 'completed' })).toBe(true)
		expect(await wakes.pending('digest')).toEqual([])
	})

	test('retry: the owned wakes move to its time and count an attempt; a wake due after the start does not move', async () => {
		await wakes.schedule({ job: 'sync', reason: 'cron', dueAt: at(-MINUTE), dedupe: 'cron:sync:* * * * *' })
		const first = await lease('sync')
		const later = at(10 * MINUTE)
		await wakes.schedule({ job: 'sync', reason: 'kick', dueAt: later })
		const retryAt = at(30_000)
		expect(await leases.finish(first, 'failed', { kind: 'retry', at: retryAt })).toBe(true)
		expect(await shapes('sync')).toEqual([
			{ reason: 'cron', due: retryAt.getTime(), attempt: 1, dedupe: 'cron:sync:* * * * *' },
			{ reason: 'kick', due: later.getTime(), attempt: 0, dedupe: null },
		])
		// A run that starts before the moved wake is due owns nothing, so its retry moves nothing.
		expect(await leases.finish(await lease('sync', 'early'), 'failed', { kind: 'retry', at: at(HOUR) })).toBe(true)
		expect((await shapes('sync')).map(({ attempt }) => attempt)).toEqual([1, 0])
		// Time passes: both are due before the next run starts, which owns both.
		db.exec(`update fabrika_wakes set due_at = due_at - 3600000 where job = 'sync'`)
		const again = at(60_000)
		expect(await leases.finish(await lease('sync', 'second'), 'failed', { kind: 'retry', at: again })).toBe(true)
		expect((await shapes('sync')).map(({ due, attempt }) => ({ due, attempt }))).toEqual([
			{ due: again.getTime(), attempt: 2 },
			{ due: again.getTime(), attempt: 1 },
		])
	})

	test("a lost lease's finish applies neither instruction", async () => {
		const due = at(-MINUTE)
		await wakes.schedule({ job: 'sync', reason: 'kick', dueAt: due })
		const lost = await lease('sync', 'run-a')
		expire('sync')
		expect(await leases.reapCrashed('sync')).toBe(true)
		await lease('sync', 'run-b')
		expect(await leases.finish(lost, 'failed', { kind: 'retry', at: at(HOUR) })).toBe(false)
		expect(await leases.finish(lost, 'succeeded', { kind: 'completed', nextCron: { expression: '* * * * *', dueAt: at(MINUTE) } })).toBe(false)
		expect(await shapes('sync')).toEqual([{ reason: 'kick', due: due.getTime(), attempt: 0, dedupe: null }])
	})

	test('a malformed instruction, or a cron key another job holds, refuses the finish and leaves the lease held', async () => {
		await wakes.schedule({ job: 'other', reason: 'cron', dueAt: at(MINUTE), dedupe: 'cron:digest:0 * * * *' })
		await wakes.schedule({ job: 'digest', reason: 'kick', dueAt: at(-MINUTE) })
		const run = await lease('digest')
		await expect(leases.finish(run, 'succeeded', { kind: 'retry', at: at(MINUTE) })).rejects.toThrow(QueryRefusedError)
		await expect(leases.finish(run, 'failed', { kind: 'retry', at: new Date(Number.NaN) })).rejects.toThrow(QueryRefusedError)
		const nextCron = { expression: '0 * * * *', dueAt: at(HOUR) }
		await expect(leases.finish(run, 'succeeded', { kind: 'completed', nextCron })).rejects.toThrow(QueryRefusedError)
		expect(await leases.state('digest')).toMatchObject({ holder: 'holder-digest', generation: run.generation })
		expect(await wakes.pending('digest')).toHaveLength(1)
	})

	test('a wake written after the run took its lease survives its finish, though due before its start', async () => {
		const before = at(-MINUTE)
		await wakes.schedule({ job: 'drain', reason: 'kick', dueAt: before })
		const run = await lease('drain')
		const start = (await leases.state('drain'))?.lastStartedAt
		if (start === null || start === undefined) throw new Error('no start')
		// A delayed kick whose time has passed, and a kick at the start, both committed after the run took its lease.
		await wakes.schedule({ job: 'drain', reason: 'kick', dueAt: new Date(start.getTime() - HOUR) })
		await wakes.schedule({ job: 'drain', reason: 'kick', dueAt: start })
		expect((await wakes.pending('drain')).map((wake) => wake.owned)).toEqual([false, true, false])
		expect(await leases.finish(run, 'succeeded')).toBe(true)
		expect(await dues('drain')).toEqual([start.getTime() - HOUR, start.getTime()])
	})

	test('a later kick merged into a wake the run owns takes it from the run: its finish leaves it to the next run', async () => {
		// A kick due in one second starts a run; a later kick in that second merges into its wake, and its process stops
		// before it starts anything.
		const first = at(-500)
		await wakes.schedule({ job: 'drain', reason: 'kick', dueAt: first, dedupe: 'kick:drain:s' })
		const run = await lease('drain')
		expect(await wakes.pending('drain')).toEqual([expect.objectContaining({ owned: true })])
		expect(await wakes.schedule({ job: 'drain', reason: 'kick', dueAt: at(0), dedupe: 'kick:drain:s' })).toMatchObject({ dueAt: first, owned: false })
		expect(await leases.finish(run, 'succeeded')).toBe(true)
		expect(await dues('drain')).toEqual([first.getTime()])
		expect(await leases.finish(await lease('drain', 'next'), 'succeeded')).toBe(true)
		expect(await wakes.pending('drain')).toEqual([])
	})

	test("a cron wake scheduled again under its run stays the run's: the finish consumes it and schedules the next fire", async () => {
		const fire = at(-MINUTE)
		await wakes.schedule({ job: 'digest', reason: 'cron', dueAt: fire, dedupe: 'cron:digest:0 * * * *' })
		const run = await lease('digest')
		// A repair tick while the run holds the lease schedules the job's next fire under the same key.
		expect(await wakes.schedule({ job: 'digest', reason: 'cron', dueAt: at(HOUR), dedupe: 'cron:digest:0 * * * *' })).toMatchObject({
			dueAt: fire,
			owned: true,
		})
		const nextFire = at(HOUR)
		expect(await leases.finish(run, 'succeeded', { kind: 'completed', nextCron: { expression: '0 * * * *', dueAt: nextFire } })).toBe(true)
		expect(await dues('digest')).toEqual([nextFire.getTime()])
	})

	test('a reap and a finish leave no wake owned', async () => {
		await wakes.schedule({ job: 'drain', reason: 'kick', dueAt: at(-MINUTE) })
		await lease('drain', 'crashed')
		expire('drain')
		expect(await leases.reapCrashed('drain')).toBe(true)
		expect((await wakes.pending('drain')).map((wake) => wake.owned)).toEqual([false])
		const lost = await lease('drain', 'failed')
		expect((await wakes.pending('drain')).map((wake) => wake.owned)).toEqual([true])
		expect(await leases.finish(lost, 'failed')).toBe(true)
		expect((await wakes.pending('drain')).map((wake) => wake.owned)).toEqual([false])
	})

	test('the database clock: now, and how far the next wake is from it', async () => {
		const now = (await wakes.now()).getTime()
		expect(Math.abs(now - Date.now())).toBeLessThan(1_000)
		expect(await wakes.untilNext()).toBeNull()
		await wakes.schedule({ job: 'drain', reason: 'kick', dueAt: new Date(now + MINUTE) })
		const until = await wakes.untilNext()
		expect(until).toBeGreaterThan(MINUTE - 1_000)
		expect(until).toBeLessThanOrEqual(MINUTE)
	})
})

describe('the next wake of some jobs', () => {
	test('only the named jobs count: a wake or a held lease of another job does not', async () => {
		const overdue = at(-MINUTE)
		const soon = at(MINUTE)
		const later = at(2 * MINUTE)
		await wakes.schedule({ job: 'removed', reason: 'cron', dueAt: overdue, dedupe: 'cron:removed:* * * * *' })
		await wakes.schedule({ job: 'digest', reason: 'cron', dueAt: later, dedupe: 'cron:digest:0 * * * *' })
		await lease('other')
		expect((await wakes.next())?.getTime()).toBe(overdue.getTime())
		expect((await wakes.next(undefined, ['digest']))?.getTime()).toBe(later.getTime())
		await wakes.schedule({ job: 'digest', reason: 'kick', dueAt: soon })
		expect((await wakes.next(undefined, ['digest', 'absent']))?.getTime()).toBe(soon.getTime())
		expect(await wakes.next(undefined, [])).toBeNull()
		expect(await wakes.next(undefined, ['absent'])).toBeNull()
		const until = await wakes.untilNext(undefined, ['digest'])
		expect(until).toBeGreaterThan(MINUTE - 1_000)
		expect(until).toBeLessThanOrEqual(MINUTE)
	})

	test("a held lease's expiry counts for its own job only", async () => {
		await lease('digest')
		const expiry = (await wakes.next(undefined, ['digest']))?.getTime()
		expect(expiry).toBeGreaterThan(Date.now() + HOUR - MINUTE)
		expect(await wakes.next(undefined, ['other'])).toBeNull()
	})

	test('a job name that is not a non-empty string is refused', async () => {
		await expect(wakes.next(undefined, [''])).rejects.toThrow(QueryRefusedError)
		await expect(wakes.untilNext(undefined, [''])).rejects.toThrow(QueryRefusedError)
	})
})

describe('the schedule generation', () => {
	const first = '019a0000-0000-7000-8000-000000000001'
	const second = '019a0000-0000-7000-8000-000000000002'

	test('the first generation holds it, a later one takes it over, and an earlier one never takes it back', async () => {
		expect(await wakes.keepSchedule(first, [])).toBe(true)
		expect(await wakes.keepSchedule(first, [])).toBe(true)
		expect(await wakes.keepSchedule(second, [])).toBe(true)
		expect(await wakes.keepSchedule(first, [])).toBe(false)
		expect(await wakes.keepSchedule(second, [])).toBe(true)
		expect(db.exec('select id, generation from fabrika_job_schedule')).toEqual([{ id: 1, generation: second }])
	})

	test('the holder reconciles and seeds; an older generation writes nothing', async () => {
		const overdue = at(-MINUTE)
		const next = at(MINUTE)
		await wakes.schedule({ job: 'digest', reason: 'cron', dueAt: overdue, dedupe: 'cron:digest:0 * * * *' })
		await wakes.schedule({ job: 'digest', reason: 'cron', dueAt: at(HOUR), dedupe: 'cron:digest:0 3 * * *' })
		await wakes.schedule({ job: 'removed', reason: 'cron', dueAt: overdue, dedupe: 'cron:removed:* * * * *' })
		const fires = [
			{ job: 'digest', expression: '0 * * * *', dueAt: next },
			{ job: 'sweep', expression: '*/5 * * * *', dueAt: next },
			{ job: 'never', expression: '0 0 31 2 *', dueAt: null },
		]
		expect(await wakes.keepSchedule(second, fires)).toBe(true)
		// The overdue fire keeps its earlier time; the old expression and the removed job are gone; a job with no fire gets none.
		expect(await shapes('digest')).toEqual([{ reason: 'cron', due: overdue.getTime(), attempt: 0, dedupe: 'cron:digest:0 * * * *' }])
		expect(await shapes('sweep')).toEqual([{ reason: 'cron', due: next.getTime(), attempt: 0, dedupe: 'cron:sweep:*/5 * * * *' }])
		expect(await wakes.pending('removed')).toEqual([])
		expect(await wakes.pending('never')).toEqual([])

		await wakes.schedule({ job: 'removed', reason: 'cron', dueAt: overdue, dedupe: 'cron:removed:* * * * *' })
		expect(await wakes.keepSchedule(first, [{ job: 'removed', expression: '* * * * *', dueAt: next }])).toBe(false)
		expect(await shapes('removed')).toEqual([{ reason: 'cron', due: overdue.getTime(), attempt: 0, dedupe: 'cron:removed:* * * * *' }])
		expect(await shapes('sweep')).toHaveLength(1)
		// The older generation's keys did not replace the stored ones.
		expect(db.exec('select declared from fabrika_job_schedule')).toEqual([
			{ declared: JSON.stringify(['cron:digest:0 * * * *', 'cron:sweep:*/5 * * * *', 'cron:never:0 0 31 2 *']) },
		])
	})

	test('a seed leaves a pending wake as it is: a retried fire keeps its later time', async () => {
		const retryAt = at(10 * MINUTE)
		await wakes.schedule({ job: 'digest', reason: 'cron', dueAt: at(-MINUTE), dedupe: 'cron:digest:* * * * *' })
		const run = await lease('digest')
		expect(await leases.finish(run, 'failed', { kind: 'retry', at: retryAt })).toBe(true)
		expect(await wakes.keepSchedule(first, [{ job: 'digest', expression: '* * * * *', dueAt: at(MINUTE) }])).toBe(true)
		expect(await shapes('digest')).toEqual([{ reason: 'cron', due: retryAt.getTime(), attempt: 1, dedupe: 'cron:digest:* * * * *' }])
	})

	test('a generation that is not a lowercase UUIDv7, or a fire of another shape, is refused and writes nothing', async () => {
		const v4 = '019a0000-0000-4000-8000-000000000001'
		const otherVariant = '019a0000-0000-7000-c000-000000000001'
		for (const refused of ['', 'later', first.toUpperCase(), `${first} `, `{${first}}`, v4, otherVariant]) {
			await expect(wakes.keepSchedule(refused, [])).rejects.toThrow(QueryRefusedError)
		}
		await expect(wakes.keepSchedule(first, [{ job: '', expression: '* * * * *', dueAt: null }])).rejects.toThrow(QueryRefusedError)
		await expect(wakes.keepSchedule(first, [{ job: 'digest', expression: '* * * * *', dueAt: new Date(Number.NaN) }])).rejects.toThrow(
			QueryRefusedError,
		)
		expect(db.exec('select generation from fabrika_job_schedule')).toEqual([])
	})
})

describe('a guarded next fire and a released lease', () => {
	const generation = '019a0000-0000-7000-8000-000000000003'

	test('a guarded next fire is written only under a key the stored schedule declares', async () => {
		const due = at(MINUTE)
		const finishWith = async (expression: string, scheduled: boolean): Promise<void> => {
			const run = await lease('digest')
			expect(await leases.finish(run, 'succeeded', { kind: 'completed', nextCron: { expression, dueAt: due, ...(scheduled ? { scheduled } : {}) } }))
				.toBe(true)
		}
		// No schedule row yet: a guarded fire is not written, an unguarded one is.
		await finishWith('0 * * * *', true)
		expect(await wakes.pending('digest')).toEqual([])
		await finishWith('0 * * * *', false)
		expect(await shapes('digest')).toEqual([{ reason: 'cron', due: due.getTime(), attempt: 0, dedupe: 'cron:digest:0 * * * *' }])
		db.exec('delete from fabrika_wakes')

		expect(await wakes.keepSchedule(generation, [{ job: 'digest', expression: '0 * * * *', dueAt: null }])).toBe(true)
		await finishWith('0 3 * * *', true)
		expect(await wakes.pending('digest')).toEqual([])
		await finishWith('0 * * * *', true)
		expect(await shapes('digest')).toEqual([{ reason: 'cron', due: due.getTime(), attempt: 0, dedupe: 'cron:digest:0 * * * *' }])
	})

	test('a released lease frees the job, disowns its wakes and records no run', async () => {
		await wakes.schedule({ job: 'digest', reason: 'cron', dueAt: at(-MINUTE), dedupe: 'cron:digest:* * * * *' })
		const run = await lease('digest')
		expect((await wakes.pending('digest')).map((wake) => wake.owned)).toEqual([true])
		expect(await leases.release(run)).toBe(true)
		expect(await leases.release(run)).toBe(false)
		const state = await leases.state('digest')
		expect(state?.holder).toBeNull()
		expect(state?.lastStatus).toBeNull()
		expect((await wakes.pending('digest')).map((wake) => ({ owned: wake.owned, attempt: wake.attempt }))).toEqual([{ owned: false, attempt: 0 }])
	})
})

describe('reconcile', () => {
	test('deletes the wakes of the jobs the contract no longer declares, and keeps the declared ones', async () => {
		await wakes.schedule({ job: 'kept', reason: 'cron', dueAt: at(MINUTE), dedupe: 'cron:kept:* * * * *' })
		await wakes.schedule({ job: 'gone', reason: 'cron', dueAt: at(MINUTE), dedupe: 'cron:gone:* * * * *' })
		await wakes.schedule({ job: 'gone', reason: 'kick', dueAt: at(MINUTE) })
		expect(await wakes.reconcile([{ job: 'kept', expression: '* * * * *' }, { job: 'absent', expression: '0 3 * * *' }])).toBe(2)
		expect(await wakes.pending('gone')).toEqual([])
		expect(await wakes.pending('kept')).toHaveLength(1)
		expect(await wakes.reconcile([{ job: 'kept', expression: '* * * * *' }])).toBe(0)
		await expect(wakes.reconcile([{ job: '', expression: '* * * * *' }])).rejects.toThrow(QueryRefusedError)
		await expect(wakes.reconcile([{ job: 'kept', expression: '' }])).rejects.toThrow(QueryRefusedError)
		expect(await wakes.reconcile([])).toBe(1)
	})

	test("deletes a declared job's cron wake of another expression, a retried one included, and keeps its other wakes", async () => {
		await wakes.schedule({ job: 'digest', reason: 'cron', dueAt: at(-MINUTE), dedupe: 'cron:digest:0 * * * *' })
		await wakes.schedule({ job: 'digest', reason: 'kick', dueAt: at(MINUTE) })
		await wakes.schedule({ job: 'digest', reason: 'claim', dueAt: at(MINUTE), dedupe: 'claim:digest' })
		await wakes.schedule({ job: 'other', reason: 'cron', dueAt: at(MINUTE), dedupe: 'cron:other:*/5 * * * *' })
		const run = await lease('digest')
		expect(await leases.finish(run, 'failed', { kind: 'retry', at: at(MINUTE) })).toBe(true)
		expect((await wakes.pending('digest')).find((wake) => wake.reason === 'cron')?.attempt).toBe(1)
		const declared = [{ job: 'digest', expression: '30 * * * *' }, { job: 'other', expression: '*/5 * * * *' }]
		expect(await wakes.reconcile(declared)).toBe(1)
		expect((await wakes.pending('digest')).map((wake) => wake.reason).sort()).toEqual(['claim', 'kick'])
		expect(await wakes.pending('other')).toHaveLength(1)
		expect(await wakes.reconcile(declared)).toBe(0)
	})
})

describe("hasten, the test kit's", () => {
	test("moves each named wake that is not yet due to the database's now; an overdue one and an unnamed one stay", async () => {
		const later = await wakes.schedule({ job: 'remind', reason: 'kick', dueAt: at(HOUR) })
		const overdue = await wakes.schedule({ job: 'remind', reason: 'cron', dueAt: at(-MINUTE), dedupe: 'cron:remind:0 3 * * *' })
		const unnamed = await wakes.schedule({ job: 'remind', reason: 'kick', dueAt: at(2 * HOUR) })
		const before = (await leases.now()).getTime()
		expect(await wakes.hasten([later.id, overdue.id])).toBe(1)
		const after = (await leases.now()).getTime()
		const pending = await wakes.pending('remind')
		expect(pending.map((wake) => wake.id)).toEqual([overdue.id, later.id, unnamed.id])
		expect(pending[0]?.dueAt).toEqual(overdue.dueAt)
		expect(pending[1]?.dueAt.getTime()).toBeGreaterThanOrEqual(before)
		expect(pending[1]?.dueAt.getTime()).toBeLessThanOrEqual(after)
		expect(pending[1]).toMatchObject({ reason: 'kick', attempt: 0, dedupe: null })
		expect(pending[2]?.dueAt).toEqual(unnamed.dueAt)
		expect(await wakes.hasten([later.id])).toBe(0)
	})

	test('a run that starts after it owns the hastened wake: its finish consumes it and leaves the later one', async () => {
		const hastened = await wakes.schedule({ job: 'remind', reason: 'kick', dueAt: at(HOUR) })
		const later = await wakes.schedule({ job: 'remind', reason: 'kick', dueAt: at(2 * HOUR) })
		await wakes.hasten([hastened.id])
		const run = await lease('remind')
		expect(await leases.finish(run, 'succeeded')).toBe(true)
		expect(await dues('remind')).toEqual([later.dueAt.getTime()])
	})

	test("runs the runtime's projection in its transaction, and refuses a list that is not of ids", async () => {
		const seen: (number | null)[] = []
		const projected = layer(async (transaction) => {
			seen.push((await projected.wakes.next(transaction))?.getTime() ?? null)
		})
		const wake = await projected.wakes.schedule({ job: 'remind', reason: 'kick', dueAt: at(HOUR) })
		expect(seen).toEqual([wake.dueAt.getTime()])
		expect(await projected.wakes.hasten([wake.id])).toBe(1)
		expect(seen).toHaveLength(2)
		expect(seen.at(-1)).toBe((await wakes.pending('remind'))[0]?.dueAt.getTime() ?? Number.NaN)
		await expect(wakes.hasten([''])).rejects.toThrow(QueryRefusedError)
	})
})

/** The holder of `job`'s lease as `transaction` sees it. */
async function holderIn(transaction: Session, job: string): Promise<unknown> {
	const [row] = await runFixedStatement(transaction, 'select holder from fabrika_job_leases where job = ?1', [job])
	return typeof row === 'object' && row !== null ? Object.values(row)[0] : null
}

describe("the runtime's projection", () => {
	test('runs inside the transaction of every wake and lease change, after the change, and not for a lost finish', async () => {
		const seen: { readonly next: number | null; readonly holder: unknown }[] = []
		const projected = layer(async (transaction) => {
			seen.push({ next: (await projected.wakes.next(transaction))?.getTime() ?? null, holder: await holderIn(transaction, 'nightly') })
		})
		const due = at(-MINUTE)
		await projected.wakes.schedule({ job: 'nightly', reason: 'kick', dueAt: due })
		expect(seen).toEqual([{ next: due.getTime(), holder: null }])
		await projected.leases.register('nightly')
		const run = await projected.leases.tryAcquire('nightly', 'run-a', HOUR, HOUR)
		if (run === null) throw new Error('no lease')
		expect(seen.at(-1)).toEqual({ next: (await leases.state('nightly'))?.expiresAt.getTime() ?? Number.NaN, holder: 'run-a' })
		const renewed = await projected.leases.renew(run, 'run-a2', HOUR, HOUR)
		if (renewed === null) throw new Error('no renewal')
		expect(seen.at(-1)?.holder).toBe('run-a2')
		expire('nightly')
		expect(await projected.leases.reapCrashed('nightly')).toBe(true)
		expect(seen.at(-1)).toEqual({ next: due.getTime(), holder: null })
		const taken = await projected.leases.acquire('nightly', 'run-b', HOUR, HOUR)
		if (taken === null) throw new Error('no lease')
		expect(seen.at(-1)?.holder).toBe('run-b')
		const before = seen.length
		expect(await projected.leases.finish(renewed, 'succeeded')).toBe(false)
		expect(seen).toHaveLength(before)
		expect(await projected.leases.finish(taken, 'succeeded')).toBe(true)
		expect(seen.at(-1)).toEqual({ next: null, holder: null })
		await projected.wakes.schedule({ job: 'gone', reason: 'kick', dueAt: due })
		expect(seen.at(-1)).toEqual({ next: due.getTime(), holder: null })
		expect(await projected.wakes.reconcile([{ job: 'nightly', expression: '0 3 * * *' }])).toBe(1)
		expect(seen.at(-1)).toEqual({ next: null, holder: null })
		expect(seen).toHaveLength(before + 3)
	})

	test('a projection that throws rolls back the change it followed', async () => {
		let failing = false
		const projected = layer(async () => {
			if (failing) throw new Error('the alarm could not be armed')
		})
		const due = at(-MINUTE)
		await projected.wakes.schedule({ job: 'drain', reason: 'kick', dueAt: due })
		await projected.leases.register('drain')
		failing = true
		await expect(projected.wakes.schedule({ job: 'drain', reason: 'kick', dueAt: at(MINUTE) })).rejects.toThrow('the alarm could not be armed')
		await expect(projected.leases.tryAcquire('drain', 'run', HOUR, HOUR)).rejects.toThrow('the alarm could not be armed')
		expect(await leases.state('drain')).toMatchObject({ holder: null, generation: 0 })
		failing = false
		const run = await projected.leases.tryAcquire('drain', 'run', HOUR, HOUR)
		if (run === null) throw new Error('no lease')
		failing = true
		await expect(projected.leases.finish(run, 'succeeded')).rejects.toThrow('the alarm could not be armed')
		await expect(projected.wakes.reconcile([])).rejects.toThrow('the alarm could not be armed')
		expect(await leases.state('drain')).toMatchObject({ holder: 'run', generation: run.generation })
		expect(await dues('drain')).toEqual([due.getTime()])
	})
})

describe('the next wake reads the due index', () => {
	test('the earliest eligible wake walks fabrika_wakes_due and probes each lease by its key', async () => {
		for (let index = 0; index < 200; index++) {
			await wakes.schedule({ job: `job-${index % 20}`, reason: 'kick', dueAt: at(index * 1000) })
		}
		const issued: string[] = []
		const recording: SqliteStorage = {
			sql: {
				exec: (query, ...bindings) => {
					issued.push(query)
					return db.storage.sql.exec(query, ...bindings)
				},
			},
			transaction: (closure) => db.storage.transaction(closure),
			transactionSync: (closure) => db.storage.transactionSync(closure),
		}
		const recorded = frameworkTablesOf(connected(tables, { database: openSqlite(recording), capabilities: new TestAuthority() }).database).wakes
		expect(await recorded.next()).toEqual(await wakes.next())
		expect(issued).toHaveLength(1)
		const plan = db.exec(`explain query plan ${issued[0]}`).map(({ detail }) => String(detail))
		expect(plan).toContain('SCAN w USING INDEX fabrika_wakes_due')
		expect(plan).toContainEqual(expect.stringMatching(/^SEARCH l USING INDEX sqlite_autoindex_fabrika_job_leases_1 \(job=\?\)( LEFT-JOIN)?$/))
		expect(plan.some((detail) => detail.includes('TEMP B-TREE'))).toBe(false)
	})
})
