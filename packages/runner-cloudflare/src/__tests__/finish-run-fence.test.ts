import type { SqlDatabase, SqlQueryResult, SqlStatement } from '@fabrika/platform'
import type { RunnerStatus } from '@fabrika/runner-contract'
import { Database, type SQLQueryBindings } from 'bun:sqlite'
import { afterEach, describe, expect, mock, test } from 'bun:test'
import { finishObservedRun, finishRun, isRunFinished } from '../finish-run'

let observed: RunnerStatus | null = null
const scheduled: unknown[] = []
mock.module('@cloudflare/containers', () => ({
	Container: class<E> {
		constructor(readonly ctx: unknown, readonly env: E) {}
		async containerFetch(url: string): Promise<Response> {
			if (url.endsWith('/logs')) return new Response('')
			if (observed === null) throw new Error('unreachable')
			return Response.json(observed)
		}
		async schedule(_delay: number, _method: string, payload: unknown): Promise<void> {
			scheduled.push(payload)
		}
	},
}))
const { RunnerContainer } = await import('../RunnerContainer')

const observation = (state: RunnerStatus['state'], runId = 'run-1'): RunnerStatus => ({ runId, state, startedAt: 1 })

function backstop(db: SqlDatabase) {
	const instance: unknown = Reflect.construct(RunnerContainer, [{ storage: { get: async () => undefined } }, {
		DB: db,
		RUN_LOGS: { put: async () => {} },
	}])
	if (!(instance instanceof RunnerContainer)) throw new Error('failed to construct runner container')
	return instance
}

function binding(value: unknown): SQLQueryBindings {
	if (value === null || typeof value === 'string' || typeof value === 'number') return value
	throw new Error('Unsupported binding')
}

class Statement implements SqlStatement {
	constructor(private readonly sqlite: Database, private readonly sql: string, private readonly values: SQLQueryBindings[] = []) {}
	bind(...values: unknown[]): SqlStatement {
		return new Statement(this.sqlite, this.sql, values.map(binding))
	}
	async first<T>(): Promise<T | null> {
		return this.sqlite.query<T, SQLQueryBindings[]>(this.sql).get(...this.values)
	}
	async all<T>(): Promise<SqlQueryResult<T>> {
		return { results: this.sqlite.query<T, SQLQueryBindings[]>(this.sql).all(...this.values) }
	}
	async run() {
		return { meta: { changes: this.sqlite.query(this.sql).run(...this.values).changes } }
	}
}

const databases: Database[] = []
afterEach(() => {
	for (const database of databases.splice(0)) database.close()
	observed = null
	scheduled.length = 0
})

async function fixture() {
	const sqlite = new Database(':memory:')
	databases.push(sqlite)
	sqlite.exec(`PRAGMA foreign_keys = ON;
		CREATE TABLE runs (id TEXT PRIMARY KEY, app_id TEXT, env TEXT, status TEXT,
			external_run_id TEXT, cancel_requested_at INTEGER, exit_code INTEGER, finished_at INTEGER);
		INSERT INTO runs (id, app_id, env, status) VALUES ('run-1', 'app-1', 'production', 'running');`)
	sqlite.exec(await Bun.file(new URL('../../../control/migrations/0029_run_effect_fences.sql', import.meta.url)).text())
	const db: SqlDatabase = {
		prepare: (sql) => new Statement(sqlite, sql),
		async batch<T>(statements: SqlStatement[]): Promise<SqlQueryResult<T>[]> {
			sqlite.exec('BEGIN IMMEDIATE')
			try {
				const results: SqlQueryResult<T>[] = []
				for (const statement of statements) results.push(await statement.all<T>())
				sqlite.exec('COMMIT')
				return results
			} catch (error) {
				sqlite.exec('ROLLBACK')
				throw error
			}
		},
	}
	const fence = () => sqlite.query<{ run_id: string }, []>('SELECT run_id FROM run_effect_fences').get()
	const run = () =>
		sqlite.query<{ status: string; exit_code: number | null; finished_at: number | null }, []>(
			"SELECT status, exit_code, finished_at FROM runs WHERE id = 'run-1'",
		).get()
	return { sqlite, db, fence, run }
}

describe('runner-owned effect fence completion', () => {
	test('read-only observation distinguishes matching terminal evidence from an unreachable or foreign run', async () => {
		const { db, run } = await fixture()
		const container = backstop(db)
		expect(await container.observeDeploy('run-1')).toBe('unknown')
		observed = observation('deploying')
		expect(await container.observeDeploy('run-1')).toBe('running')
		observed = observation('succeeded', 'foreign')
		expect(await container.observeDeploy('run-1')).toBe('unknown')
		observed = observation('succeeded')
		expect(await container.observeDeploy('run-1')).toBe('terminal')
		expect(run()?.status).toBe('running')
	})
	for (const status of ['succeeded', 'failed'] satisfies ('succeeded' | 'failed')[]) {
		test(`${status} completion records the result and releases the matching fence without Control`, async () => {
			const { db, fence, run } = await fixture()
			const exitCode = status === 'succeeded' ? 0 : 1
			expect(await finishRun(db, 'run-1', status, exitCode, () => 123)).toBe(true)
			expect(run()).toEqual({ status, exit_code: exitCode, finished_at: 123 })
			expect(fence()).toBeNull()
			expect(await finishRun(db, 'run-1', 'failed', null)).toBe(false)
		})
	}

	test('a failed terminal update rolls the fence deletion back', async () => {
		const { sqlite, db, fence, run } = await fixture()
		sqlite.exec("CREATE TRIGGER reject_finish BEFORE UPDATE ON runs BEGIN SELECT RAISE(ABORT, 'injected failure'); END;")
		await expect(finishObservedRun(db, 'run-1', observation('succeeded'))).rejects.toThrow('injected failure')
		expect(run()?.status).toBe('running')
		expect(fence()?.run_id).toBe('run-1')
	})

	test('a local Control failure while the remote run continues cannot release its fence', async () => {
		const { sqlite, db, fence } = await fixture()
		sqlite.exec("UPDATE runs SET status = 'failed' WHERE id = 'run-1'")
		expect(await finishRun(db, 'run-1', 'failed', null, undefined, false)).toBe(false)
		expect(fence()?.run_id).toBe('run-1')
		expect(await finishObservedRun(db, 'run-1', observation('deploying'))).toBe(false)
		expect(fence()?.run_id).toBe('run-1')
		expect(await isRunFinished(db, 'run-1')).toBe(false)
	})

	for (const state of ['succeeded', 'failed'] satisfies RunnerStatus['state'][]) {
		test(`late observed ${state} releases the fence without replacing the inferred failure`, async () => {
			const { db, fence, run } = await fixture()
			await finishRun(db, 'run-1', 'failed', null, () => 123, false)
			expect(await finishObservedRun(db, 'run-1', observation(state))).toBe(false)
			expect(fence()).toBeNull()
			expect(run()).toEqual({ status: 'failed', exit_code: null, finished_at: 123 })
			expect(await isRunFinished(db, 'run-1')).toBe(true)
		})
	}

	test('late fence resolution can retry after a failed transaction without altering the failed result', async () => {
		const { sqlite, db, fence, run } = await fixture()
		await finishRun(db, 'run-1', 'failed', null, () => 123, false)
		sqlite.exec("CREATE TRIGGER reject_resolution AFTER DELETE ON run_effect_fences BEGIN SELECT RAISE(ABORT, 'injected failure'); END;")
		await expect(finishObservedRun(db, 'run-1', observation('succeeded'))).rejects.toThrow('injected failure')
		expect(fence()?.run_id).toBe('run-1')
		expect(run()).toEqual({ status: 'failed', exit_code: null, finished_at: 123 })
		sqlite.exec('DROP TRIGGER reject_resolution')
		await finishObservedRun(db, 'run-1', observation('succeeded'))
		expect(fence()).toBeNull()
		expect(run()).toEqual({ status: 'failed', exit_code: null, finished_at: 123 })
	})

	test('matching run identity does not release a fence for a different app or environment', async () => {
		const { sqlite, db, fence } = await fixture()
		await finishRun(db, 'run-1', 'failed', null, undefined, false)
		sqlite.exec("UPDATE run_effect_fences SET app_id = 'other-app'")
		await finishObservedRun(db, 'run-1', observation('succeeded'))
		expect(fence()?.run_id).toBe('run-1')
		sqlite.exec("UPDATE run_effect_fences SET app_id = 'app-1', env = 'other-env'")
		await finishObservedRun(db, 'run-1', observation('succeeded'))
		expect(fence()?.run_id).toBe('run-1')
	})

	test('mismatched terminal evidence cannot finish an active run or resolve its inferred failure', async () => {
		const { db, fence, run } = await fixture()
		expect(await finishObservedRun(db, 'run-1', observation('succeeded', 'run-2'))).toBe(false)
		expect(run()?.status).toBe('running')
		await finishRun(db, 'run-1', 'failed', null, () => 123, false)
		expect(await finishObservedRun(db, 'run-1', observation('succeeded', 'run-2'))).toBe(false)
		expect(fence()?.run_id).toBe('run-1')
		expect(run()).toEqual({ status: 'failed', exit_code: null, finished_at: 123 })
	})

	test('a timeout or failed destruction preserves the fence while retaining the classic failed result', async () => {
		const { db, fence, run } = await fixture()
		expect(await finishRun(db, 'run-1', 'failed', null, () => 123, false)).toBe(true)
		expect(run()).toEqual({ status: 'failed', exit_code: null, finished_at: 123 })
		expect(fence()?.run_id).toBe('run-1')
	})

	test('a cancellation claim prevents both completion writes', async () => {
		const { sqlite, db, fence, run } = await fixture()
		sqlite.exec("UPDATE runs SET cancel_requested_at = 100 WHERE id = 'run-1'")
		expect(await finishRun(db, 'run-1', 'succeeded', 0)).toBe(false)
		expect(run()?.status).toBe('running')
		expect(fence()?.run_id).toBe('run-1')
		sqlite.exec("UPDATE runs SET status = 'failed' WHERE id = 'run-1'")
		expect(await finishObservedRun(db, 'run-1', observation('succeeded'))).toBe(false)
		expect(fence()?.run_id).toBe('run-1')
	})

	test('a stale runner cannot delete the replacement run fence', async () => {
		const { sqlite, db, fence } = await fixture()
		sqlite.exec(`INSERT INTO runs (id, app_id, env, status) VALUES ('run-2', 'app-1', 'production', 'running');
			UPDATE run_effect_fences SET run_id = 'run-2';`)
		await finishRun(db, 'run-1', 'failed', null, undefined, false)
		await finishObservedRun(db, 'run-1', observation('succeeded'))
		expect(fence()?.run_id).toBe('run-2')
		expect(await finishRun(db, 'missing', 'succeeded', 0)).toBe(false)
		expect(fence()?.run_id).toBe('run-2')
	})

	test('the backstop polls after an inferred failure and consumes later matching completion', async () => {
		const { db, fence, run } = await fixture()
		const container = backstop(db)
		const payload = { runId: 'run-1', deadline: 0 }
		observed = observation('deploying')
		await container.backstopCheck(payload)
		expect(run()?.status).toBe('failed')
		expect(fence()?.run_id).toBe('run-1')
		expect(scheduled).toEqual([payload])
		const inferredResult = run()
		observed = observation('succeeded')
		await container.backstopCheck(payload)
		expect(fence()).toBeNull()
		expect(run()).toEqual(inferredResult)
		expect(scheduled).toEqual([payload])
	})

	test('the backstop ignores mismatched completion and retains an unknown terminal run fence', async () => {
		const { db, fence, run } = await fixture()
		await finishRun(db, 'run-1', 'failed', null, () => 123, false)
		const container = backstop(db)
		const payload = { runId: 'run-1', deadline: 0 }
		observed = observation('succeeded', 'run-2')
		await container.backstopCheck(payload)
		expect(fence()?.run_id).toBe('run-1')
		expect(run()).toEqual({ status: 'failed', exit_code: null, finished_at: 123 })
		observed = null
		await container.backstopCheck(payload)
		expect(fence()?.run_id).toBe('run-1')
		expect(scheduled).toEqual([payload, payload])
	})

	test('classic runs without a fence still record their result', async () => {
		const { sqlite, db, run } = await fixture()
		sqlite.exec('DELETE FROM run_effect_fences')
		expect(await finishRun(db, 'run-1', 'succeeded', 0, () => 123)).toBe(true)
		expect(run()).toEqual({ status: 'succeeded', exit_code: 0, finished_at: 123 })
	})
})
