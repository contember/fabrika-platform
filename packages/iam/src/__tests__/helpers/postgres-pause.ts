// A test-only trigger that pauses one Postgres transaction after one of its writes and before its commit, so a second
// connection runs into its locks: the trigger decides only the schedule, both sides run their shipped SQL.

import { SQL } from 'bun'
import { type PostgresFixture, postgresUrl } from './postgres'

export interface Pause {
	/** Resolves once a transaction is held at the pause. */
	reached(): Promise<void>
	/** Resolves once `writers` (one by default) transactions other than the paused one wait on a row lock. */
	blocked(writers?: number): Promise<void>
	release(): Promise<void>
}

/** Where a transaction pauses: a row written to `table` for which `when` holds. */
export interface PausePoint {
	readonly table: string
	readonly when: string
}

/** The audit row of `action`, the last write of a change before its commit. */
export const audited = (action: string): PausePoint => ({ table: 'audit_events', when: `NEW.action = '${action}'` })

/** Pause the transaction that writes at `point` before its commit: the trigger waits on an advisory lock this holds. */
export async function pauseAt(fixture: PostgresFixture, point: PausePoint, lock: number): Promise<Pause> {
	if (postgresUrl === null) throw new Error('Postgres is required')
	const gate = new SQL({ url: postgresUrl, adapter: 'postgres', max: 1 })
	await gate.unsafe('SELECT pg_advisory_lock($1)', [lock])
	await fixture.db.prepare(`CREATE OR REPLACE FUNCTION race_pause() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN IF ${point.when} THEN PERFORM pg_advisory_xact_lock(${lock}); END IF; RETURN NEW; END $$`).run()
	await fixture.db.prepare(`CREATE TRIGGER race_pause AFTER INSERT OR UPDATE ON ${point.table} FOR EACH ROW EXECUTE FUNCTION race_pause()`).run()
	const until = async (sql: string, args: unknown[], what: string) => {
		for (let attempt = 0; attempt < 500; attempt += 1) {
			const rows = await gate.unsafe<{ found: boolean }[]>(sql, args)
			if (rows[0]?.found === true) return
			await Bun.sleep(10)
		}
		throw new Error(`timed out waiting for ${what}`)
	}
	let released = false
	return {
		reached: () =>
			until(
				`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = $1 AND NOT granted) AS found`,
				[lock],
				'the pause',
			),
		blocked: (writers = 1) =>
			until(
				`SELECT count(DISTINCT pid) >= $1 AS found FROM pg_locks WHERE locktype IN ('transactionid', 'tuple') AND NOT granted`,
				[writers],
				'a blocked writer',
			),
		async release() {
			if (released) return
			released = true
			await gate.unsafe('SELECT pg_advisory_unlock($1)', [lock])
			await gate.close()
		},
	}
}
