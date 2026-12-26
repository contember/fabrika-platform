// The Hyperdrive engine (`@fabrika/db/hyperdrive`) against a REAL Postgres, over postgres.js as a Cloudflare Worker
// runs it: connected as the application's runtime role with no startup parameter, so every name resolves through the
// role's own default search_path. Skips cleanly when FABRIKA_TEST_POSTGRES_URL is unset (see postgres.test.ts); the URL
// must be able to create roles. It is a credential and is never printed. With FABRIKA_TEST_POSTGRES_POOLER set
// (`bun run test:pooler`), the engine's clients go through a pooler in transaction mode, as Hyperdrive pools.

import { applicationRuntimeUrl, definePostgresApplicationMigrations, dropApplicationDatabase } from '@fabrika/platform-node'
import { SQL } from 'bun'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { AsyncLocalStorage } from 'node:async_hooks'
import postgres from 'postgres'
import {
	applicationSchema,
	type Database,
	InvocationTransaction,
	runApplicationStatement,
	runFixedStatement,
	type Session,
	sessionOf,
	type SqlParameter,
} from '../database'
import { DatabaseError, LeaseLostError } from '../errors'
import { frameworkTablesOf, type JobLeases } from '../framework'
import { HYPERDRIVE_CLIENT_OPTIONS, type HyperdriveClient, openHyperdrive } from '../hyperdrive'
import { type ConnectionHooks, connectionsOf } from '../hyperdrive-connections'
import { fencedTransaction } from '../job-leases'
import { FRAMEWORK_MIGRATION_BUNDLE, FRAMEWORK_MIGRATIONS } from '../migrations'
import { pooledTestUrl } from '../testing'
import { TestAuthority } from './fixtures/authority'
import { migration } from './fixtures/schema'
import { connected, defineStores } from './fixtures/stores'
import { tables } from './fixtures/tables'

const URL_VAR = 'FABRIKA_TEST_POSTGRES_URL'
const url = process.env[URL_VAR] ?? ''
const hasPostgres = url !== ''

if (!hasPostgres) {
	console.warn(`hyperdrive.test.ts skipped: set ${URL_VAR} to run the Postgres-backed tests`)
}

const HOUR = 3_600_000
const appId = `hd-${Bun.randomUUIDv7().replaceAll('-', '').slice(-12)}`
const schema = applicationSchema(appId)
const migrations = definePostgresApplicationMigrations({
	appId,
	directory: '/unused',
	framework: { bundle: FRAMEWORK_MIGRATION_BUNDLE, migrations: FRAMEWORK_MIGRATIONS },
})
const FIXTURE = [{
	name: '20261028120000_fixture.sql',
	sql: `${migration}
		insert into organizations (id, name) values ('o1', 'Org');
		insert into workspaces (id, organization_id, name, created_by) values ('w1', 'o1', 'W1', 'u');
		create type probe_mood as enum ('a', 'b c', 'NULL');`,
}]
const authority = new TestAuthority('job:purge')
const runtimeRole = `run_${schema.slice('app_'.length)}`

type Client = ReturnType<typeof postgres>
const clients: Client[] = []

/** A client as the Worker opens one: the runtime role's URL, `HYPERDRIVE_CLIENT_OPTIONS`, no startup parameter. */
function runtimeClient(max = 4, route: 'pooled' | 'direct' = 'pooled'): Client {
	const runtimeUrl = applicationRuntimeUrl(url, appId)
	const client = postgres(route === 'pooled' ? pooledTestUrl(runtimeUrl) : runtimeUrl, {
		...HYPERDRIVE_CLIENT_OPTIONS,
		max,
		onnotice: () => undefined,
	})
	clients.push(client)
	return client
}

let client: Client
let database: Database
let leases: JobLeases

async function superuser<T>(work: (sql: SQL) => Promise<T>): Promise<T> {
	const sql = new SQL({ url, adapter: 'postgres', max: 1, prepare: false })
	try {
		return await work(sql)
	} finally {
		await sql.close()
	}
}

/**
 * The runtime role's default search_path, which a deploy's provisioning sets: the schema, or `to` here. A session takes
 * the default when it logs in, and a pooler keeps its server connections, so the role's idle backends are ended: as a
 * pooler's (and Hyperdrive's) next connection would, the next statement logs in again and reads the new default.
 */
function setSearchPath(to = schema): Promise<unknown> {
	return superuser(async (sql) => {
		await sql.unsafe(`alter role ${runtimeRole} set search_path to ${to}`)
		await sql.unsafe(`select pg_terminate_backend(pid) from pg_stat_activity where usename = $1 and state = 'idle'`, [runtimeRole])
	})
}

/**
 * How many of the runtime role's backends wait on a lock, polled until that is `until` (for at most 2 s). Each read is a
 * transaction of its own: one transaction keeps a single snapshot of `pg_stat_activity`.
 */
async function lockWaiters(until = 1): Promise<number> {
	let waiting = -1
	for (let attempt = 0; attempt < 40 && waiting !== until; attempt++) {
		if (attempt > 0) await Bun.sleep(50)
		const [row] = await superuser((sql) =>
			sql.unsafe(`select count(*)::int as waiting from pg_stat_activity where usename = $1 and wait_event_type = 'Lock'`, [runtimeRole])
		)
		waiting = typeof row === 'object' && row !== null ? Number(Reflect.get(row, 'waiting')) : -1
	}
	return waiting
}

/** `work`'s rejection, which must come. */
async function refusal(work: Promise<unknown>): Promise<unknown> {
	return await work.then(() => {
		throw new Error('it did not refuse')
	}, (error: unknown) => error)
}

/** `work`, or `'unsettled'` after a second: what a lost connection leaves hanging fails its test instead. */
function promptly<T>(work: Promise<T>): Promise<T | 'unsettled'> {
	return Promise.race([work, Bun.sleep(1_000).then((): 'unsettled' => 'unsettled')])
}

beforeAll(async () => {
	if (!hasPostgres) return
	await migrations.migrate(url, FIXTURE)
	// An application migration creates no domain (ADR-0017); the probes read one over an array and an array of one.
	await superuser((sql) =>
		sql.unsafe(`create domain ${schema}.probe_moods as ${schema}.probe_mood[]; create domain ${schema}.probe_positive as int check (value > 0)`)
	)
	await setSearchPath()
	client = runtimeClient()
	database = openHyperdrive({ schema, client: () => client })
	leases = frameworkTablesOf(connected(tables, { database, capabilities: authority }).database).jobs
})

afterAll(async () => {
	if (!hasPostgres) return
	await database.close()
	for (const opened of clients) await opened.end({ timeout: 5 })
	await dropApplicationDatabase(url, appId)
})

describe.skipIf(!hasPostgres)('the Hyperdrive engine on Postgres', () => {
	test("names resolve through the runtime role's default search_path, with no startup parameter and no SET", async () => {
		const session = sessionOf({ database })
		expect(await runApplicationStatement(session, "select current_setting('search_path') as path, current_user as role", [], 'read')).toEqual([
			{ path: schema, role: runtimeRole },
		])
		await defineStores({ database, capabilities: authority }).organizations.create(
			authority.ref('organization', 'organizations.create', 'o-resolved'),
			'Resolved',
		)
		const stored = await superuser((sql) => sql.unsafe(`select name from ${schema}.organizations where id = 'o-resolved'`))
		expect([...stored]).toEqual([{ name: 'Resolved' }])
	})

	test('a statement outside an event, where the runtime has no client, is refused with its own message', async () => {
		const outside = openHyperdrive({
			schema,
			client: () => {
				throw new Error('no event')
			},
		})
		const refused = await refusal(runApplicationStatement(sessionOf({ database: outside }), 'select 1 as one', [], 'read'))
		expect(refused).toBeInstanceOf(DatabaseError)
		expect(refused).toMatchObject({ sqlState: null, message: expect.stringContaining('a statement runs only inside the event') })
	})

	test('a runtime role whose search_path names another schema is refused, and stays refused after it is fixed', async () => {
		await setSearchPath('public')
		// Directly: PgBouncer tracks search_path (`track_extra_parameters`, which the suites that open their own schema
		// need) and gave a new server connection of the role the schema it had tracked, not the role's default. Hyperdrive
		// tracks no startup parameter.
		const wrong = runtimeClient(1, 'direct')
		const engine = openHyperdrive({ schema, client: () => wrong })
		const select = () => runApplicationStatement(sessionOf({ database: engine }), 'select 1 as one', [], 'read')
		try {
			const refused = await refusal(select())
			expect(refused).toBeInstanceOf(DatabaseError)
			expect(refused).toMatchObject({
				sqlState: '3F000',
				message: `the runtime role's search_path resolves to public, not ${schema}; redeploy so provisioning sets the role's default search_path`,
			})
		} finally {
			await setSearchPath()
		}
		// The isolate's engine checked once; a fixed role needs a new isolate.
		expect(await refusal(select())).toMatchObject({ sqlState: '3F000' })
		const fresh = runtimeClient(1, 'direct')
		const next = openHyperdrive({ schema, client: () => fresh })
		expect(await runApplicationStatement(sessionOf({ database: next }), 'select 1 as one', [], 'read')).toEqual([{ one: 1 }])
	})

	test('a connection lost before the check is checked again on the next one', async () => {
		const real = runtimeClient(1)
		let failures = 1
		const flaky: HyperdriveClient = {
			reserve: async () => {
				if (failures-- > 0) throw new Error('connection lost')
				return real.reserve()
			},
			options: real.options,
		}
		const engine = openHyperdrive({ schema, client: () => flaky })
		const select = () => runApplicationStatement(sessionOf({ database: engine }), 'select 1 as one', [], 'read')
		expect(await refusal(select())).toMatchObject({ sqlState: null })
		expect(await select()).toEqual([{ one: 1 }])
	})

	test("an event whose check never settles holds up no other event's statement", async () => {
		// The Worker selects each event's client as the runtime does; the first event's check hangs, as it would if its
		// request were cancelled mid-read, and is then abandoned.
		const events = new AsyncLocalStorage<HyperdriveClient>()
		let hung: () => void = () => undefined
		const reached = new Promise<void>((resolve) => {
			hung = resolve
		})
		let abandon: () => void = () => undefined
		const stalledClient = runtimeClient(1)
		const stalled: HyperdriveClient = {
			options: stalledClient.options,
			reserve: async () => {
				const connection = await stalledClient.reserve()
				abandon = () => connection.release()
				return Object.assign(connection, {
					unsafe: () => {
						hung()
						return new Promise<never>(() => undefined)
					},
				})
			},
		}
		const healthy = runtimeClient(1)
		const engine = openHyperdrive({ schema, client: () => events.getStore() ?? healthy })
		const select = () => runApplicationStatement(sessionOf({ database: engine }), 'select 1 as one', [], 'read')
		void events.run(stalled, select)
		await reached
		const served = events.run(healthy, select)
		const timedOut = new Promise<'timed out'>((resolve) => setTimeout(() => resolve('timed out'), 2_000))
		try {
			expect(await Promise.race([served, timedOut])).toEqual([{ one: 1 }])
		} finally {
			abandon()
		}
	})

	test("an invocation's transaction commits, rolls back, and refuses a write when read-only", async () => {
		const insert = (session: Awaited<ReturnType<InvocationTransaction['session']>>, id: string) =>
			runApplicationStatement(session, 'insert into organizations (id, name) values ($1, $2)', [id, id], 'write')
		const committed = new InvocationTransaction(database, false)
		await insert(await committed.session(), 'o-committed')
		await committed.commit()
		const rolledBack = new InvocationTransaction(database, false)
		await insert(await rolledBack.session(), 'o-rolled-back')
		await rolledBack.rollback()
		const readOnly = new InvocationTransaction(database, true)
		expect(await refusal(insert(await readOnly.session(), 'o-read-only'))).toMatchObject({ sqlState: '25006' })
		await readOnly.rollback()
		const stored = await superuser((sql) => sql.unsafe(`select id from ${schema}.organizations where id like 'o-%' order by id`))
		expect([...stored].map((row) => row.id)).toContain('o-committed')
		expect([...stored].map((row) => row.id)).not.toContain('o-rolled-back')
		expect([...stored].map((row) => row.id)).not.toContain('o-read-only')
	})

	test('every statement runs unprepared, the ones Kysely asks to prepare too', async () => {
		const real = runtimeClient(2)
		const asked: unknown[] = []
		const spied: HyperdriveClient = {
			reserve: async () => {
				const reserved = await real.reserve()
				const unsafe = reserved.unsafe
				return Object.assign(reserved, {
					unsafe: (query: string, parameters?: Parameters<typeof unsafe>[1], options?: Parameters<typeof unsafe>[2]) => {
						asked.push(options)
						return unsafe(query, parameters, options)
					},
				})
			},
			options: real.options,
		}
		const engine = openHyperdrive({ schema, client: () => spied })
		const stores = defineStores({ database: engine, capabilities: authority })
		await stores.organizations.list(authority.within('organization', 'notes.read', ['o1']))
		expect(asked.length).toBeGreaterThan(1)
		for (const options of asked) expect(options).toMatchObject({ prepare: false })
		expect(asked).toContainEqual({ prepare: false, simple: false })
	})

	test('a job lease fences a write inside its transaction, and cancelling the attempt reaches its backend', async () => {
		const fence = await leases.acquire('fenced', 'holder', HOUR, HOUR)
		if (fence === null) throw new Error('no lease')
		authority.lease = fence
		const stores = () => defineStores({ database, capabilities: authority })
		await stores().organizations.create(authority.ref('organization', 'organizations.create', 'o-fenced'), 'Fenced')
		await leases.renew(fence, 'next-attempt', HOUR, HOUR)
		expect(await refusal(stores().organizations.create(authority.ref('organization', 'organizations.create', 'o-stale'), 'Stale'))).toBeInstanceOf(
			LeaseLostError,
		)
		const blocked = await leases.acquire('blocked', 'holder', HOUR, HOUR)
		if (blocked === null) throw new Error('no lease')
		authority.lease = blocked
		await superuser(async (sql) => {
			await sql.unsafe('begin')
			await sql.unsafe(`select id from ${schema}.workspaces where id = 'w1' for update`)
			const rename = stores().workspaces.rename(authority.ref('workspace', 'workspaces.admin', 'w1', { organization: 'o1' }), 'Renamed')
			expect(await lockWaiters()).toBe(1)
			await leases.cancelInFlight(blocked)
			expect(await refusal(rename)).toBeInstanceOf(LeaseLostError)
			// The fence's pid named the server connection that ran the blocked statement, so the cancel reached it while
			// the lock is still held: the abort alone would leave it waiting until the lock went.
			expect(await lockWaiters(0)).toBe(0)
			await sql.unsafe('rollback')
		})
		authority.lease = null
		const names = await superuser((sql) => sql.unsafe(`select id, name from ${schema}.organizations where id in ('o-fenced', 'o-stale') order by id`))
		expect([...names]).toEqual([{ id: 'o-fenced', name: 'Fenced' }])
		const workspace = await superuser((sql) => sql.unsafe(`select name from ${schema}.workspaces where id = 'w1'`))
		expect([...workspace]).toEqual([{ name: 'W1' }])
	})
})

describe.skipIf(!hasPostgres)('session state stays in its transaction', () => {
	test("a fenced transaction's timeouts end with it: every later statement on the role's connections has the defaults", async () => {
		const fence = await leases.acquire('timeouts', 'holder', HOUR, HOUR)
		if (fence === null) throw new Error('no lease')
		authority.lease = fence
		try {
			await defineStores({ database, capabilities: authority }).organizations.create(
				authority.ref('organization', 'organizations.create', 'o-timeouts'),
				'Timeouts',
			)
		} finally {
			authority.lease = null
		}
		// Concurrent, so the pool (and a pooler behind it) hands out several of its connections, the fenced one among them.
		const settings = await Promise.all(
			Array.from({ length: 8 }, () =>
				runApplicationStatement(
					sessionOf({ database }),
					"select current_setting('statement_timeout') as statement, current_setting('idle_in_transaction_session_timeout') as idle",
					[],
					'read',
				)),
		)
		for (const rows of settings) expect(rows).toEqual([{ statement: '0', idle: '0' }])
	})
})

describe.skipIf(!hasPostgres)('a client that lost a connection', () => {
	const LOST = { name: 'DatabaseError', sqlState: '08006' }
	const lost = async (work: Promise<unknown>) => expect(await promptly(refusal(work))).toMatchObject(LOST)
	const engineOver = (event: () => HyperdriveClient) => openHyperdrive({ schema, client: event })
	const one = (engine: Database) => runApplicationStatement(sessionOf({ database: engine }), 'select 1 as one', [], 'read')

	const backendOf = async (session: Session): Promise<number> => {
		const [row] = await runFixedStatement(session, 'select pg_backend_pid() as pid', [])
		return typeof row === 'object' && row !== null ? Number(Reflect.get(row, 'pid')) : 0
	}
	/** Ends the backend and gives the socket's close, a few milliseconds behind it, time to arrive. */
	const terminate = async (pid: number): Promise<void> => {
		await superuser((sql) => sql.unsafe('select pg_terminate_backend($1::int)', [pid]))
		await Bun.sleep(100)
	}
	const sleeping = async (session: Session): Promise<unknown> => {
		const pid = await backendOf(session)
		const statement = runFixedStatement(session, 'select pg_sleep($1::int)', [10])
		void Bun.sleep(100).then(() => terminate(pid))
		return await statement
	}

	/** What nothing awaited: in a Worker it would reach every request of the isolate. */
	const stray: unknown[] = []
	const record = (error: unknown): void => void stray.push(error)
	let opened = 0
	beforeAll(() => {
		opened = clients.length
		process.on('uncaughtException', record).on('unhandledRejection', record)
	})
	afterAll(async () => {
		// At once: a client whose connection closed under a statement waits its whole timeout for that statement.
		await Promise.all(clients.slice(opened).map((event) => event.end({ timeout: 0 })))
		process.off('uncaughtException', record).off('unhandledRejection', record)
		expect(stray).toEqual([])
	})

	const DROPS: Readonly<Record<string, (session: Session) => Promise<unknown>>> = {
		'its backend was terminated between two statements': async (session) => {
			await terminate(await backendOf(session))
			await lost(runFixedStatement(session, 'select 1 as one', []))
			return await runFixedStatement(session, 'select 2 as two', [])
		},
		'its backend was terminated under a statement': sleeping,
		'the server ended the idle transaction': async (session) => {
			await runFixedStatement(session, "select set_config('idle_in_transaction_session_timeout', '50', true)", [])
			await Bun.sleep(250)
			return await runFixedStatement(session, 'select 1 as one', [])
		},
	}
	for (const [label, drop] of Object.entries(DROPS)) {
		test(`${label}: the statement, the ROLLBACK and every later statement of the event reject, the next event runs`, async () => {
			let event = runtimeClient(2)
			const engine = engineOver(() => event)
			await lost(sessionOf({ database: engine }).transaction(drop))
			await lost(one(engine))
			event = runtimeClient(2)
			const invocation = new InvocationTransaction(engine, false)
			await lost(drop(await invocation.session()))
			expect(await promptly(invocation.rollback())).toBeUndefined()
			expect(invocation.released).toBe(true)
			event = runtimeClient(2)
			expect(await promptly(one(engine))).toEqual([{ one: 1 }])
		})
	}

	test('a ROLLBACK queued behind the statement an abort left running rejects with it', async () => {
		const event = runtimeClient(1)
		const engine = engineOver(() => event)
		const abort = new AbortController()
		const work = sessionOf({ database: engine }).transaction((session) => {
			void Bun.sleep(50).then(() => abort.abort(new Error('aborted')))
			return sleeping(session)
		}, abort.signal)
		await lost(work)
	})

	test("a job attempt's fenced transaction rejects, and the job's own client finishes the lease", async () => {
		const attempts = new AsyncLocalStorage<HyperdriveClient>()
		const control = runtimeClient(1)
		const engine = engineOver(() => attempts.getStore() ?? control)
		const jobs = frameworkTablesOf(connected(tables, { database: engine, capabilities: authority }).database).jobs
		for (const [label, drop] of Object.entries(DROPS)) {
			const fence = await jobs.acquire(`lost ${label}`, 'holder', HOUR, HOUR)
			if (fence === null) throw new Error('no lease')
			await attempts.run(runtimeClient(2), () => lost(fencedTransaction(sessionOf({ database: engine }), fence, drop)))
			expect(await promptly(jobs.finish(fence, 'failed'))).toBe(true)
		}
	})

	test('what waits for a connection rejects with it, and nothing asks the pool again', async () => {
		const real = runtimeClient(1)
		let asked = 0
		const event: HyperdriveClient = {
			options: real.options,
			reserve: () => {
				asked++
				return real.reserve()
			},
		}
		const engine = engineOver(() => event)
		const holder = refusal(sessionOf({ database: engine }).transaction(sleeping))
		await Bun.sleep(50)
		await Promise.all([lost(one(engine)), lost(one(engine)), promptly(holder)])
		expect(asked).toBe(3)
		await lost(one(engine))
		expect(asked).toBe(3)
	})

	test('a transaction on another of its connections commits, and so does one of another event', async () => {
		const event = runtimeClient(2)
		const engine = engineOver(() => event)
		const insert = (session: Session, id: string) =>
			runApplicationStatement(session, 'insert into organizations (id, name) values ($1, $1)', [id], 'write')
		const dropped = Promise.withResolvers<void>()
		const healthy = [engine, database].map((over, index) =>
			sessionOf({ database: over }).transaction(async (session) => {
				await insert(session, `o-lost-${index}-before`)
				await dropped.promise
				await insert(session, `o-lost-${index}-after`)
			})
		)
		await Bun.sleep(50)
		await lost(sessionOf({ database: engine }).transaction(sleeping))
		dropped.resolve()
		await promptly(Promise.all(healthy))
		const stored = await superuser((sql) => sql.unsafe(`select id from ${schema}.organizations where id like 'o-lost-%' order by id`))
		expect([...stored].map((row) => row.id)).toEqual(['o-lost-0-after', 'o-lost-0-before', 'o-lost-1-after', 'o-lost-1-before'])
		await lost(one(engine))
	})

	test('a close of an idle connection loses nothing: the next statement opens another', async () => {
		// Directly: a pooler keeps the client's connection when it loses the server's.
		const event = runtimeClient(1, 'direct')
		const engine = engineOver(() => event)
		for (let round = 0; round < 2; round++) {
			await terminate(await sessionOf({ database: engine }).transaction(backendOf))
			expect(await promptly(one(engine))).toEqual([{ one: 1 }])
		}
	})

	test('postgres.js names a connection, as it sends a statement and as it closes, through options set on an open client', async () => {
		const event = runtimeClient(1, 'direct')
		await event.unsafe('select 1')
		const sent: number[] = []
		const closed: number[] = []
		event.options.debug = (connection) => void sent.push(connection)
		event.options.onclose = (connection) => void closed.push(connection)
		const engine = engineOver(() => event)
		await terminate(await sessionOf({ database: engine }).transaction(backendOf))
		expect(sent.length).toBeGreaterThan(1)
		expect(closed).toEqual([...new Set(sent)])
	})
})

describe('a connection of the Hyperdrive engine, without a server', () => {
	test('one that closes as it is opened rejects the reservation that waits for it', async () => {
		const client: HyperdriveClient = { options: { parsers: {} }, reserve: () => new Promise(() => undefined) }
		const waiting = refusal(runApplicationStatement(sessionOf({ database: openHyperdrive({ schema, client: () => client }) }), 'select 1', [], 'read'))
		await Bun.sleep(0)
		client.options.onclose?.(1)
		expect(await promptly(waiting)).toMatchObject({ sqlState: '08006' })
	})

	test('the reason a connection did not open reaches every reservation that waits for one, and every later one', async () => {
		const options: ConnectionHooks = {}
		const connections = connectionsOf(options)
		let refuse: (error: Error) => void = () => undefined
		const opening = connections.reserve({ reserve: () => new Promise<never>((_, reject) => void (refuse = reject)) })
		const waiting = connections.reserve({ reserve: () => new Promise<never>(() => undefined) })
		const refused = Promise.all([opening, waiting].map((reservation) => promptly(refusal(reservation))))
		options.onclose?.(1)
		refuse(Object.assign(new Error('password authentication failed'), { errno: '28P01' }))
		expect(await refused).toMatchObject([{ sqlState: '28P01' }, { sqlState: '28P01' }])
		const later = connections.reserve({ reserve: () => new Promise<never>(() => undefined) })
		expect(await promptly(refusal(later))).toMatchObject({ sqlState: '28P01' })
	})

	test('a connection that comes to a waiting reservation as the client is lost is given back, and the reservation is refused', async () => {
		const options: ConnectionHooks = {}
		const connections = connectionsOf(options)
		const holder = await connections.reserve({ reserve: async () => ({ release: () => undefined }) })
		const statement: PromiseLike<never> = {
			then: (resolve, reject) => {
				if (typeof options.debug === 'function') options.debug(1, 'select 1', [], [])
				return new Promise<never>(() => undefined).then(resolve, reject)
			},
		}
		const running = refusal(holder.run(statement))
		let released = 0
		let serve: (connection: { release(): void }) => void = () => undefined
		const waiting = refusal(connections.reserve({ reserve: () => new Promise<{ release(): void }>((resolve) => void (serve = resolve)) }))
		// The held connection closes, and another one of the client comes free before the waiting ones are told.
		options.onclose?.(1)
		serve({ release: () => void released++ })
		expect(await promptly(waiting)).toMatchObject({ sqlState: '08006' })
		expect(await promptly(running)).toMatchObject({ sqlState: '08006' })
		expect(released).toBe(1)
	})

	test("the socket's own error, before its close, is the lost connection, which is not given back", async () => {
		let released = 0
		const options: ConnectionHooks = {}
		const reservation = await connectionsOf(options).reserve({ reserve: async () => ({ release: () => void released++ }) })
		const statement: PromiseLike<never> = {
			then: (resolve, reject) => {
				if (typeof options.debug === 'function') options.debug(1, 'select 1', [], [])
				setTimeout(() => options.onclose?.(1), 0)
				return Promise.reject(new Error('read ECONNRESET')).then(resolve, reject)
			},
		}
		expect(await refusal(reservation.run(statement))).toMatchObject({ sqlState: '08006' })
		reservation.release()
		expect(released).toBe(0)
	})
})

/** One statement for both engines; each row's every value must come back alike. */
const NUMBERS: readonly number[] = [
	0,
	-0,
	2 ** 31 - 1,
	2 ** 31,
	-(2 ** 31),
	-(2 ** 31) - 1,
	2 ** 51,
	-(2 ** 51) - 1,
	2 ** 53 - 1,
	2 ** 53,
	-(2 ** 53 - 1),
	-(2 ** 53),
	1.5,
	0.1 + 0.2,
	1e21,
	Number.NaN,
	Number.POSITIVE_INFINITY,
	Number.NEGATIVE_INFINITY,
]

interface Probe {
	readonly label: string
	readonly text: string
	readonly parameters?: readonly SqlParameter[]
}

const ARRAY_LITERALS: Readonly<Record<string, string>> = {
	int2: '1',
	int4: '1',
	int8: '9007199254740993',
	oid: '1',
	float4: '1.5',
	float8: '1.5',
	numeric: '1.50',
	bool: 'true',
	text: 'a "b",\\c {d} NULL',
	varchar: 'NULL',
	bpchar: 'a',
	name: 'a',
	uuid: '00000000-0000-0000-0000-000000000001',
	json: '{"a":[1,null]}',
	jsonb: '{"a":1}',
	date: '2026-01-01',
	timestamp: '2026-01-01 01:02:03.123456',
	timestamptz: '2026-01-01 01:02:03.123456+02',
	time: '01:02',
	timetz: '01:02+00',
	interval: '1 day',
	bytea: '\\x01ff',
	money: '1',
	inet: '1.2.3.4',
	cidr: '1.2.3.0/24',
	macaddr: '08:00:2b:01:02:03',
	xml: '<a/>',
	bit: '1',
	varbit: '101',
	point: '(1,2)',
	box: '(1,2),(3,4)',
	tsvector: 'a b',
	int4range: '[1,2)',
	regclass: 'pg_class',
}

const PROBES: readonly Probe[] = [
	{
		label: 'scalars',
		text: `select 1::int2 a, 1::int4 b, 9007199254740993::int8 c, 1.50::numeric d, 1.5::float4 e, 1.5::float8 f, true g, '2026-01-02'::date h,
			'2026-01-02 03:04:05.123456'::timestamp i, '2026-01-02 03:04:05.123456+00'::timestamptz j, '{"a":1}'::json k, '{"a":1}'::jsonb l,
			'\\x0102'::bytea m, 'x'::text n, '00000000-0000-0000-0000-000000000001'::uuid o, '12:00'::time p, '1 day'::interval q,
			null::text r, 'abc'::char(3) s, 1::oid t`,
	},
	...Object.entries(ARRAY_LITERALS).map(([type, literal]): Probe => ({
		label: `${type}[]`,
		text: `select array[$1::${type}, null] v, array[array[$1::${type}], array[$1::${type}]] nested, '{}'::${type}[] empty`,
		parameters: [literal],
	})),
	{
		label: "a user-defined array (an enum's, a domain over one, a domain's) with NULL elements is its text, as Bun.SQL answers it",
		text: `select array['a', null, 'b c', 'NULL']::probe_mood[] e, '{}'::probe_mood[] empty,
			array[array['a', 'b c'], array[null, 'a']]::probe_mood[] nested, array['a', null]::probe_moods dm, array[1, null, 2]::probe_positive[] d`,
	},
	{
		label: 'text parameters, as the server parses them by the type it infers',
		text:
			`select $1::timestamptz a, $2::timestamp b, $3::date c, $4::bool d, $5::bool e, $6::jsonb f, $7::json g, $8::bytea h, $9::int8 i, $10::numeric j,
			$11::text k, $12::int4 l`,
		parameters: [
			'2026-01-02 03:04:05.123456+02',
			'2026-01-02 03:04:05.123456',
			'2026-01-02',
			'true',
			false,
			'{"a":1}',
			'"s"',
			'\\x0102',
			9007199254740993n,
			'1.50',
			'x',
			'7',
		],
	},
	{
		label: 'a text parameter compared with a timestamp keeps its microseconds',
		text: `select ('2026-01-02 03:04:05.123456+00'::timestamptz = $1) as same, $1::timestamptz::text as printed`,
		parameters: ['2026-01-02 03:04:05.123456+00'],
	},
	// Bun.SQL declares a number's type by its value; each boundary of its int4, int8 and float8 ranges, both sides.
	...NUMBERS.map((value): Probe => ({
		label: `the number ${Object.is(value, -0) ? '-0' : String(value)} is declared as Bun.SQL declares it`,
		text: 'select pg_typeof($1)::text as type, $1::text as printed',
		parameters: [value],
	})),
	{
		label: 'a fraction compared with or cast to an integer is a float8, not an integer that fails to parse',
		text: 'select 1::int4 < $1 as less, $1::int4 as rounded, 2::int4 = $2 as same',
		parameters: [1.5, 2],
	},
	{
		label: 'a computed number cast to numeric has the digits of a float8',
		text: 'select $1::numeric as a, $2::numeric as b',
		parameters: [0.1 + 0.2, 1234567890.1234567],
	},
]

describe.skipIf(!hasPostgres)('postgres.js through the engine reads and binds as Bun.SQL does', () => {
	test("an enum array's NULL element stays apart from the label 'NULL', on a connection opened after the types were kept", async () => {
		const text = `select array['NULL', null]::probe_mood[] v`
		expect(await runApplicationStatement(sessionOf({ database }), text, [], 'read')).toEqual([{ v: '{"NULL",NULL}' }])
		// A second connection of the client fetches the types again; the text parser it finds stays.
		const engine = openHyperdrive({ schema, client: () => client })
		const session = sessionOf({ database: engine })
		const both = await Promise.all([1, 2].map(() => runApplicationStatement(session, `select pg_sleep(0.05), (${text}) v`, [], 'read')))
		expect(both).toMatchObject([[{ v: '{"NULL",NULL}' }], [{ v: '{"NULL",NULL}' }]])
	})
	test('a statement that failed after its first rows leaves the ones after it on the connection whole', async () => {
		const one = runtimeClient(1)
		const session = sessionOf({ database: openHyperdrive({ schema, client: () => one }) })
		const fails = 'select 1 / (3 - n) as v from generate_series(1, 5) n'
		const read = () => runApplicationStatement(session, `select n, array[n]::text[] as v from generate_series(1, 2) n`, [], 'read')
		const rows = [{ n: 1, v: ['1'] }, { n: 2, v: ['2'] }]
		expect(await refusal(runApplicationStatement(session, fails, [], 'read'))).toMatchObject({ sqlState: '22012' })
		expect(await read()).toEqual(rows)
		expect(await read()).toEqual(rows)
		expect(await refusal(runApplicationStatement(session, fails, [], 'read'))).toMatchObject({ sqlState: '22012' })
		const [first, second] = await runFixedStatement(session, 'select 1 as v; select 2 as v', [])
		expect([first, second].map((results) => (Array.isArray(results) ? [...results] : results))).toEqual([[{ v: 1 }], [{ v: 2 }]])
	})
	test('a number where its type has no operator is refused on both, with the same SQLSTATE', async () => {
		const bun = new SQL({ url: applicationRuntimeUrl(url, appId), adapter: 'postgres', max: 1, prepare: false })
		try {
			for (const [text, value] of [['select true = $1 as same', 1], ['select now() > $1 as later', 0]] as const) {
				const expected = await refusal(bun.unsafe(text, [value]))
				expect(expected).toMatchObject({ errno: '42883' })
				expect(await refusal(runApplicationStatement(sessionOf({ database }), text, [value], 'read'))).toMatchObject({ sqlState: '42883' })
			}
		} finally {
			await bun.close()
		}
	})
	for (const probe of PROBES) {
		test(probe.label, async () => {
			const bun = new SQL({ url: applicationRuntimeUrl(url, appId), adapter: 'postgres', max: 1, prepare: false })
			try {
				const expected = [...await bun.unsafe(probe.text, [...(probe.parameters ?? [])])]
				const actual = await runApplicationStatement(sessionOf({ database }), probe.text, probe.parameters ?? [], 'read')
				expect(Bun.deepEquals(actual, expected, true)).toBe(true)
				expect(actual).toEqual(expected)
			} finally {
				await bun.close()
			}
		})
	}
})
