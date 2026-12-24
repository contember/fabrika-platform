// The Worker half of `hyperdrive.live.test.ts`: what the Postgres runtime relies on of Hyperdrive, probed from inside a
// deployed Worker over its `FABRIKA_DATABASE` binding with the runtime's own client (`connectHyperdrive`), so each
// connection is pooled by Hyperdrive in transaction mode exactly as the application's are. It returns measurements, never
// a value of the connection string; the test asserts on them.

import { connectHyperdrive, type PostgresEventClient } from '@fabrika/app/cloudflare-postgres'

export interface HyperdriveProbeReport {
	/** `current_schema()` on fresh clients, one after another and at once: the role's default `search_path` across pool resets. */
	readonly searchPath: { readonly schemas: readonly string[]; readonly expected: string }
	/** One transaction over several awaits: its backend and start stay the same, and its write commits. */
	readonly transaction: { readonly pids: readonly number[]; readonly began: readonly string[]; readonly committed: boolean }
	/** `set_config(…, true)` inside a transaction, and what later statements on other pooled connections see of it. */
	readonly setConfig: { readonly inside: string; readonly after: readonly string[] }
	/** The lease fence's `pg_backend_pid()` and `xact_start`, then the cancel by them from another connection. */
	readonly cancel: { readonly sqlstate: string; readonly waitedMs: number; readonly matched: boolean }
	/**
	 * Per fresh client, in ms: connecting plus the first statement (`first`), of which the reservation alone (`reserve`:
	 * the connection, and postgres.js's type query before it resolves); the next statement on the same client (`next`);
	 * and the type query postgres.js sends on every new connection (`fetch_types`), timed on its own on that open one
	 * (`types`).
	 */
	readonly latency: {
		readonly first: readonly number[]
		readonly reserve: readonly number[]
		readonly next: readonly number[]
		readonly types: readonly number[]
	}
}

/**
 * The query postgres.js 3.4.11 (`cf/src/connection.js`, `fetchArrayTypes`) sends on every new connection while
 * `fetch_types` is on, which the runtime keeps on (porsager/postgres#1219), copied so its own cost can be timed.
 */
const FETCH_TYPES_QUERY = `
      select b.oid, b.typarray
      from pg_catalog.pg_type a
      left join pg_catalog.pg_type b on b.oid = a.typelem
      where a.typcategory = 'A'
      group by b.oid, b.typarray
      order by b.oid
    `

type Row = Readonly<Record<string, unknown>>

const SAMPLES = 12

const text = (row: Row | undefined, column: string): string => {
	const value = row?.[column]
	return typeof value === 'string' ? value : String(value ?? '')
}

const rows = async (pending: Promise<unknown>): Promise<readonly Row[]> => {
	const result = await pending
	if (!Array.isArray(result)) return []
	return result.filter((row): row is Row => typeof row === 'object' && row !== null)
}

/** One statement on a connection reserved for it, as the engine runs a statement outside a transaction. */
const statement = async (client: PostgresEventClient, sql: string, parameters: unknown[] = []): Promise<readonly Row[]> => {
	const connection = await client.reserve()
	try {
		return await rows(connection.unsafe(sql, parameters))
	} finally {
		connection.release()
	}
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const sqlstateOf = (error: unknown): string => {
	const code: unknown = typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined
	return typeof code === 'string' ? code : 'none'
}

async function searchPathAndLatency(connectionString: string): Promise<Pick<HyperdriveProbeReport, 'latency'> & { schemas: string[] }> {
	const schemas: string[] = []
	const first: number[] = []
	const reserve: number[] = []
	const next: number[] = []
	const types: number[] = []
	for (let sample = 0; sample < SAMPLES; sample++) {
		const client = connectHyperdrive(connectionString)
		try {
			// Date.now() advances across I/O in a Worker, so it times the round trips and nothing else.
			const started = Date.now()
			const connection = await client.reserve()
			const reserved = Date.now()
			let row: Row | undefined
			try {
				;[row] = await rows(connection.unsafe('select current_schema() as schema'))
			} finally {
				connection.release()
			}
			const connected = Date.now()
			await statement(client, 'select 1 as one')
			const nextDone = Date.now()
			await statement(client, FETCH_TYPES_QUERY)
			types.push(Date.now() - nextDone)
			next.push(nextDone - connected)
			reserve.push(reserved - started)
			first.push(connected - started)
			schemas.push(text(row, 'schema'))
		} finally {
			await client.end({ timeout: 5 })
		}
	}
	const concurrent = await Promise.all(
		Array.from({ length: 6 }, async () => {
			const client = connectHyperdrive(connectionString)
			try {
				return text((await statement(client, 'select current_schema() as schema'))[0], 'schema')
			} finally {
				await client.end({ timeout: 5 })
			}
		}),
	)
	return { schemas: [...schemas, ...concurrent], latency: { first, reserve, next, types } }
}

async function transactionAndSetting(
	client: PostgresEventClient,
): Promise<Pick<HyperdriveProbeReport, 'transaction' | 'setConfig'>> {
	const connection = await client.reserve()
	const pids: number[] = []
	const began: string[] = []
	let inside = ''
	try {
		await connection.unsafe('begin')
		for (let round = 0; round < 3; round++) {
			const [row] = await rows(connection.unsafe('select pg_backend_pid() as pid, transaction_timestamp()::text as began'))
			pids.push(Number(row?.['pid']))
			began.push(text(row, 'began'))
			if (round === 0) {
				await connection.unsafe(`insert into pings (id, created_by) values (gen_random_uuid(), 'live-probe')`)
				inside = text((await rows(connection.unsafe(`select set_config('fabrika.live_probe', 'set', true) as value`)))[0], 'value')
			}
			await pause(100)
		}
		await connection.unsafe('commit')
	} finally {
		connection.release()
	}
	const after: string[] = []
	for (let sample = 0; sample < 6; sample++) {
		after.push(text((await statement(client, `select coalesce(current_setting('fabrika.live_probe', true), '') as value`))[0], 'value'))
	}
	const [count] = await statement(client, `select count(*)::int as n from pings where created_by = 'live-probe'`)
	return { transaction: { pids, began, committed: Number(count?.['n']) > 0 }, setConfig: { inside, after } }
}

/** The runtime's `cancelInFlight`: `pg_cancel_backend` from another connection, matched by pid and `xact_start`. */
async function cancel(client: PostgresEventClient): Promise<HyperdriveProbeReport['cancel']> {
	const held = await client.reserve()
	try {
		await held.unsafe('begin')
		const [fence] = await rows(
			held.unsafe('select pg_backend_pid() as pid, xact_start::text as began from pg_stat_activity where pid = pg_backend_pid()'),
		)
		const started = Date.now()
		const sleeping = rows(held.unsafe('select pg_sleep(20)')).then(() => 'none', sqlstateOf)
		await pause(500)
		const cancelled = await statement(
			client,
			'select pg_cancel_backend(pid) as cancelled from pg_stat_activity where pid = $1 and xact_start = $2::timestamptz',
			[Number(fence?.['pid']), text(fence, 'began')],
		)
		const sqlstate = await sleeping
		await held.unsafe('rollback').catch(() => undefined)
		return { sqlstate, waitedMs: Date.now() - started, matched: cancelled.length === 1 && cancelled[0]?.['cancelled'] === true }
	} finally {
		held.release()
	}
}

export async function hyperdriveProbe(connectionString: string, expected: string): Promise<HyperdriveProbeReport> {
	const { schemas, latency } = await searchPathAndLatency(connectionString)
	const client = connectHyperdrive(connectionString)
	try {
		const { transaction, setConfig } = await transactionAndSetting(client)
		return { searchPath: { schemas, expected }, transaction, setConfig, cancel: await cancel(client), latency }
	} finally {
		await client.end({ timeout: 5 })
	}
}

/** Which of the binding's credential fields carry the origin's password, compared by SHA-256: neither value leaves the Worker. */
export interface BindingExposure {
	/** The fields the binding had as strings, in this order: `connectionString` is compared by its password, raw and decoded. */
	readonly checked: readonly string[]
	readonly exposes: readonly string[]
}

const sha256 = async (value: string): Promise<string> =>
	Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))), (byte) => byte.toString(16).padStart(2, '0'))
		.join('')

export async function bindingExposure(binding: unknown, originSha256: string): Promise<BindingExposure> {
	const checked: string[] = []
	const exposes: string[] = []
	for (const name of ['connectionString', 'user', 'password', 'host', 'database']) {
		const value: unknown = typeof binding === 'object' && binding !== null ? Reflect.get(binding, name) : undefined
		if (typeof value !== 'string') continue
		checked.push(name)
		const candidates = [value]
		if (name === 'connectionString') {
			try {
				const password = new URL(value).password
				candidates.push(password, decodeURIComponent(password))
			} catch {
				// Not a URL: the whole string was compared.
			}
		}
		const hashes = await Promise.all(candidates.map(sha256))
		if (originSha256 === '' || hashes.includes(originSha256)) exposes.push(name)
	}
	return { checked, exposes }
}
