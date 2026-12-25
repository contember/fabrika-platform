// A Cloudflare application on Postgres (ADR-0065, Hyperdrive): the Worker boots the application once per isolate and
// serves each request on a postgres.js client of its own, which ends only once the request's tracked work settled; a
// request's kick writes its wake and runs nothing in the Worker, which tells the job object afterwards; the job object
// answers only its Worker, lowers its alarm and never raises it, runs a due job under its lease from the alarm, re-arms
// within its refresh, and survives an internal error. The Worker and the object are constructed directly, over a REAL
// Postgres reached as the runtime role through postgres.js, and Lopata's R2. Skips cleanly when FABRIKA_TEST_POSTGRES_URL
// is unset.

import { compileContract, defineApp, defineVocabulary } from '@fabrika/app/contract'
import { type ContractImplementation, serve } from '@fabrika/app/implement'
import {
	encodedArtifactJson,
	ENDPOINT_HEADER,
	FABRIKA_APPLICATION_OBJECT,
	FABRIKA_APPLICATION_OBJECTS,
	FABRIKA_LIVE_KEYS,
	FABRIKA_SUSPENDED,
	OPS_PREFIX,
	PROXY_SECRET_HEADER,
	RELAY_STEP_HEADER,
	SUSPENDED_VALUE,
} from '@fabrika/auth-core'
import { scoped } from '@fabrika/db'
import { FRAMEWORK_MIGRATION_BUNDLE, FRAMEWORK_MIGRATIONS } from '@fabrika/db/migrations'
import { defineTables } from '@fabrika/db/tables'
import { dropApplicationDatabase, environmentRuntimeUrl, provisionApplicationDatabase } from '@fabrika/platform-node'
import { SQL } from 'bun'
import { afterAll, beforeAll, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { createTestEnv, type TestEnv } from 'lopata/testing'
import { join } from 'node:path'
import { z } from 'zod/v4'
import { CLOUDFLARE_APPLICATION_BINDING, CLOUDFLARE_DATABASE_BINDING, CLOUDFLARE_FILES_BINDING, MIGRATIONS_DIRECTORY } from '../build'
import type { CloudflareExecutionContext } from '../cloudflare'
import {
	createPostgresContractWorker,
	FabrikaJobObject,
	type JobObjectState,
	POSTGRES_ALARM_REFRESH_MS,
	type PostgresEventClient,
	type PostgresWorkerOptions,
	WAKE_DELAY_HEADER,
	WAKE_PATH,
} from '../cloudflare-postgres'
import { HYPERDRIVE_CLIENT_MAX } from '../cloudflare-postgres'
import { ALARM_RETRY_MS, TICK_HEADER } from '../cloudflare/application'
import { connectHyperdrive, JOB_ATTEMPT_CONNECTIONS, JOB_ATTEMPTS_PER_ALARM, JOB_CONTROL_CONNECTIONS } from '../cloudflare/postgres-runtime'
import { JOB_LIMITS } from '../contract/defaults'
import { type JobClock, SEGMENT_FINISH_RESERVE_MS } from '../jobs/runner'
import { cfpgApp } from './cloudflare-postgres-fixture/src/app'
import { columns } from './cloudflare-postgres-fixture/src/db/schema.generated'
import { CFPG_APP } from './cloudflare-postgres-fixture/src/vocabulary'
import { cfpgDeps, type CfpgWorld, registerWorld, WORLD_VARIABLE } from './cloudflare-postgres-fixture/src/world'
import {
	endpointHeaderFor,
	frameworkEnvFor,
	grant,
	ISSUER,
	keepingProcessEnvironment,
	keySource,
	ORIGIN,
	PROXY_SECRET,
	token,
	workloadTokensFor,
} from './fixtures/implement/harness'
import { liveKey } from './fixtures/live-pages'

const URL_VAR = 'FABRIKA_TEST_POSTGRES_URL'
// Read at load: a boot scrubs every FABRIKA_* variable from the process.
const url = process.env[URL_VAR] ?? ''
const hasPostgres = url !== ''

if (!hasPostgres) {
	console.warn(`cloudflare-postgres-adapter.test.ts skipped: set ${URL_VAR} to run it (the Worker serves the application from Postgres)`)
}

const FIXTURE_ROOT = join(import.meta.dir, 'cloudflare-postgres-fixture')
/** The fixture vocabulary's application id, random per process. */
const APP = CFPG_APP
const APP_ENV = `${APP}@prod`
const SCHEMA = `app_${APP}`
const DSN = 'https://0123456789abcdef0123456789abcdef@operations.test/42'
const WORKSPACE = { type: 'workspace', value: 'w1' }

async function admin<T>(work: (sql: SQL) => Promise<T>): Promise<T> {
	const sql = new SQL({ url, adapter: 'postgres', max: 1 })
	try {
		return await work(sql)
	} finally {
		await sql.close()
	}
}

/** What the deploy's `provision-database` step does: roles, the marked schema, the migrations, the search_path. */
async function provision(): Promise<void> {
	await dropApplicationDatabase(url, APP, 'prod')
	await provisionApplicationDatabase({
		provisioningUrl: url,
		provisioningSecret: 'DATABASE_URL',
		appId: APP,
		environment: { app: APP, environment: 'prod' },
		roleScope: 'prod',
		firstProvisioning: true,
		migrationsDirectory: join(FIXTURE_ROOT, MIGRATIONS_DIRECTORY),
		framework: { bundle: FRAMEWORK_MIGRATION_BUNDLE, migrations: FRAMEWORK_MIGRATIONS },
		runtimePassword: 'reset',
	})
}

let runtimeUrl = ''
let r2: TestEnv | null = null

beforeAll(async () => {
	if (!hasPostgres) return
	await provision()
	runtimeUrl = environmentRuntimeUrl(url, APP, 'prod')
	r2 = await createTestEnv({ bindings: { FILES: 'r2' } })
})

afterAll(async () => {
	r2?.dispose()
	if (!hasPostgres) return
	await dropApplicationDatabase(url, APP, 'prod')
})

beforeEach(async () => {
	if (!hasPostgres) return
	await admin((sql) =>
		sql.unsafe(
			`truncate ${SCHEMA}.notes; truncate ${SCHEMA}.pings; delete from ${SCHEMA}.fabrika_job_leases; delete from ${SCHEMA}.fabrika_job_kicks; delete from ${SCHEMA}.fabrika_wakes`,
		)
	)
})

/** Every client the Worker and the object opened, in order: whether it ended, and while what was still tracked. */
interface OpenedClient {
	readonly connectionString: string
	/** The connections it may open. */
	readonly max: number
	ended: boolean
}

/** A gate a test holds work at. */
function gate() {
	const opened = Promise.withResolvers<void>()
	const reached = Promise.withResolvers<void>()
	return {
		reached: reached.promise,
		open: () => opened.resolve(),
		wait: async () => {
			reached.resolve()
			await opened.promise
		},
	}
}

/** The Durable Object state: its alarm in memory, its `waitUntil` collected. */
class ObjectState implements JobObjectState {
	alarm: number | null = null
	readonly pending: Promise<unknown>[] = []
	readonly storage = {
		setAlarm: async (at: number) => {
			this.alarm = at
		},
		getAlarm: async () => this.alarm,
		deleteAlarm: async () => {
			this.alarm = null
		},
	}

	waitUntil(promise: Promise<unknown>): void {
		this.pending.push(promise)
	}

	blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
		return callback()
	}

	async settled(): Promise<void> {
		while (this.pending.length > 0) {
			await Promise.all(this.pending.splice(0))
		}
	}
}

/** The application of a boot, and the variables that name its world. */
interface Served {
	readonly implementation: ContractImplementation
	readonly variables: Readonly<Record<string, string>>
}

/** The fixture's notes with `realtime` on: whoever leaves loses their live connections. */
function liveCfpgApp(world: CfpgWorld): Served {
	const vocabulary = defineVocabulary({
		app: APP,
		dimensions: { workspace: {}, note: { in: 'workspace' } },
		actions: { 'notes.read': 'Read notes', 'notes.write': 'Write notes' },
		roles: { editor: { grants: ['notes.read', 'notes.write'] } },
		realtime: true,
	})
	const tables = defineTables(vocabulary, columns)({
		notes: {
			scope: { dimension: 'note', key: 'id', in: { dimension: 'workspace', column: 'workspace_id' } },
			actions: { read: 'notes.read', insert: 'notes.write' },
			insert: ['title'],
			version: 'version',
			createdBy: 'created_by',
		},
		pings: { scope: { app: 'what the relay recorded' }, actions: { read: 'notes.read' } },
	})
	const app = defineApp(vocabulary, tables)
	const Left = z.strictObject({ person: z.string() })
	const notes = app.group({ callers: ['human'] }, (r) => ({
		leave: r.mutation({
			input: Left.extend({ workspaceId: z.string() }),
			output: Left,
			access: { action: 'notes.write', in: 'workspace', from: 'workspaceId' },
		})
			.handle(async ({ input, ctx }) => {
				await ctx.db.target.notes.insert({ title: `${input.person} left` })
				ctx.live.close(input.person)
				return input
			}),
	}))
	const contract = app.contract((c) => ({
		web: c.spa('/', { dir: 'dist/web', access: { member: true } }),
		api: c.rpc('/api', { notes }),
		health: c.health('/healthz'),
	}))
	return {
		implementation: serve(contract, { database: scoped(tables), deps: cfpgDeps }),
		variables: { [WORLD_VARIABLE]: registerWorld(world) },
	}
}

interface Deployed {
	readonly world: CfpgWorld
	readonly served: Served
	readonly worker: ReturnType<typeof createPostgresContractWorker>
	readonly env: Record<string, unknown>
	readonly state: ObjectState
	readonly object: FabrikaJobObject
	readonly clients: OpenedClient[]
	/** What the Worker sent its object, in order. */
	readonly sent: Request[]
	/** What the Worker handed to `waitUntil`. */
	readonly pending: Promise<unknown>[]
	readonly exec: CloudflareExecutionContext
	loads: number
	/** Holds the Worker's next request to its object until the test opens it. */
	holdObject: ReturnType<typeof gate> | null
	/** Every client opened from here on refuses its connection. */
	broken: boolean
	/** The object the Worker must address: `application` unless the deploy names one. */
	readonly objectName: string
	settled(): Promise<void>
}

/** The fixture as the provider deploys it: the Worker, its job object behind the namespace, the database, the bucket. */
function deploy(
	options: Omit<PostgresWorkerOptions, 'connect'> & {
		readonly vars?: Readonly<Record<string, unknown>>
		readonly app?: (world: CfpgWorld) => Served
	} = {},
): Deployed {
	const world: CfpgWorld = { runs: [] }
	const served = (options.app ?? cfpgApp)(world)
	const clients: OpenedClient[] = []
	const sent: Request[] = []
	const pending: Promise<unknown>[] = []
	const tokens = workloadTokensFor(served.implementation, undefined, ISSUER, APP_ENV)
	const connect = (connectionString: string, max: number): PostgresEventClient => {
		const opened: OpenedClient = { connectionString, max, ended: false }
		clients.push(opened)
		if (deployed.broken) {
			return {
				reserve: () => Promise.reject(new Error('connection refused')),
				options: { parsers: {} },
				end: async () => void (opened.ended = true),
			}
		}
		const sql = connectHyperdrive(connectionString, max)
		return {
			reserve: () => sql.reserve(),
			options: sql.options,
			end: async (endOptions) => {
				opened.ended = true
				await sql.end(endOptions)
			},
		}
	}
	// As the generated entrypoint hands it: the contract the build compiled, which boot reads instead of compiling.
	const approvedContract = encodedArtifactJson(compileContract(served.implementation.contract, served.implementation.database?.tables ?? {}))
	const worker = createPostgresContractWorker(() => {
		deployed.loads++
		return Promise.resolve({ default: served.implementation })
	}, { approvedContract, ...options, connect })
	const state = new ObjectState()
	const namespace = {
		idFromName: (name: string) => name,
		get: (id: string) => ({
			fetch: async (request: Request) => {
				expect(id).toBe(deployed.objectName)
				sent.push(request.clone())
				const hold = deployed.holdObject
				deployed.holdObject = null
				await hold?.wait()
				return await deployed.object.fetch(request)
			},
		}),
	}
	const env: Record<string, unknown> = {
		...frameworkEnvFor(served.implementation),
		FABRIKA_IAM_APP_ID: APP_ENV,
		...served.variables,
		FABRIKA_PROXY_SECRET: PROXY_SECRET,
		[CLOUDFLARE_DATABASE_BINDING]: { connectionString: runtimeUrl },
		[CLOUDFLARE_FILES_BINDING]: r2?.env['FILES'],
		[CLOUDFLARE_APPLICATION_BINDING]: namespace,
		IAM: { getJwks: () => keySource.getJwks(), mintFromKey: (input: { app: string; key: string }) => tokens.exchange(input) },
		...options.vars,
	}
	const exec: CloudflareExecutionContext = { waitUntil: (promise) => void pending.push(promise), passThroughOnException: () => {} }
	const deployed: Deployed = {
		world,
		served,
		worker,
		env,
		state,
		object: new FabrikaJobObject(state, env),
		clients,
		sent,
		pending,
		exec,
		loads: 0,
		holdObject: null,
		broken: false,
		objectName: typeof options.vars?.[FABRIKA_APPLICATION_OBJECT] === 'string' ? options.vars[FABRIKA_APPLICATION_OBJECT] : 'application',
		async settled() {
			while (pending.length > 0 || state.pending.length > 0) {
				await Promise.all(pending.splice(0))
				await state.settled()
			}
		},
	}
	return deployed
}

async function call(target: Deployed, procedure: string, input: unknown, headers: Record<string, string> = {}): Promise<Response> {
	const path = `/api/notes.${procedure}`
	return await target.worker.fetch(
		new Request(`${ORIGIN}${path}`, {
			method: 'POST',
			headers: {
				'X-Fabrika-Token': await token('user', [grant('notes.read', WORKSPACE), grant('notes.write', WORKSPACE)], APP_ENV),
				'X-Fabrika-Endpoint': endpointHeaderFor(target.served.implementation, 'POST', path) ?? '',
				'Content-Type': 'application/json',
				'Sec-Fetch-Site': 'same-origin',
				...headers,
			},
			body: JSON.stringify(input),
		}),
		target.env,
		target.exec,
	)
}

async function rows<T>(query: string): Promise<T[]> {
	return await admin(async (sql) => {
		const result: T[] = await sql.unsafe(query)
		return [...result]
	})
}

/** A request to the object as its Worker sends one, with the proxy secret. */
function fromWorker(path: string, headers: Record<string, string> = {}, method = 'POST'): Request {
	return new Request(`https://application.invalid${path}`, { method, headers: { [PROXY_SECRET_HEADER]: PROXY_SECRET, ...headers } })
}

/** A job clock whose time moves only when a test advances it: the attempts' deadlines pass when the test says. */
function virtualClock(): JobClock & { advance(ms: number): void } {
	const base = Date.now()
	let elapsed = 0
	const timers = new Set<{ readonly at: number; readonly resolve: () => void }>()
	return {
		now: () => base + elapsed,
		random: () => 0,
		wait: (ms, signal) =>
			new Promise<void>((resolve) => {
				if (signal.aborted) return resolve()
				const timer = { at: elapsed + ms, resolve }
				timers.add(timer)
				signal.addEventListener('abort', () => {
					timers.delete(timer)
					resolve()
				}, { once: true })
			}),
		advance(ms) {
			elapsed += ms
			for (const timer of [...timers]) {
				if (timer.at <= elapsed) {
					timers.delete(timer)
					timer.resolve()
				}
			}
		},
	}
}

/** The runtime role's backends that wait on a lock now. */
async function lockWaiters(): Promise<number> {
	const [row] = await rows<{ waiting: number }>(
		`select count(*)::int as waiting from pg_stat_activity where usename = '${new URL(runtimeUrl).username}' and wait_event_type = 'Lock'`,
	)
	return row?.waiting ?? 0
}

/** Polls `condition` until it holds; fails after `ms`. */
async function until(condition: () => Promise<boolean>, ms = 10_000): Promise<void> {
	const deadline = Date.now() + ms
	while (!(await condition())) {
		if (Date.now() > deadline) throw new Error('the condition did not hold in time')
		await Bun.sleep(25)
	}
}

/** Writes a wake due now for each of `jobs`, behind the framework's back. */
async function dueNow(jobs: readonly string[]): Promise<void> {
	const now = Date.now()
	await admin((sql) =>
		sql.unsafe(
			`insert into ${SCHEMA}.fabrika_wakes (id, job, due_at, reason) select gen_random_uuid(), job, ${now}, 'claim' from unnest($1::text[]) as job`,
			[jobs],
		)
	)
}

/**
 * Fires the job object's alarm once per job of `jobs`, each due now: an alarm starts `JOB_ATTEMPTS_PER_ALARM` runs and
 * leaves the rest due, so its arm sets the next alarm to now. Answers the clients each alarm opened.
 */
async function startRuns(target: Deployed, jobs: readonly string[]): Promise<OpenedClient[][]> {
	const opened: OpenedClient[][] = []
	for (let started = 0; started < jobs.length; started += JOB_ATTEMPTS_PER_ALARM) {
		const before = target.clients.length
		target.state.alarm = null
		await target.object.alarm()
		opened.push(target.clients.slice(before))
		if (started + JOB_ATTEMPTS_PER_ALARM < jobs.length) {
			// More due jobs than this alarm started: the next alarm is due at once.
			expect(target.state.alarm ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(Date.now())
		}
	}
	return opened
}

/** Runs `work` with the process environment restored afterwards: a boot scrubs every FABRIKA_* variable from it. */
const inProcess = (work: () => Promise<void>) => () => keepingProcessEnvironment(work)

describe.skipIf(!hasPostgres)('the Worker', () => {
	test(
		'boots once per isolate, shared with the job object, and serves through ctx.db on the runtime role',
		inProcess(async () => {
			const target = deploy()
			expect((await call(target, 'create', { workspaceId: 'w1', title: 'first' })).status).toBe(200)
			const titles = await call(target, 'titles', { workspaceId: 'w1' })
			expect(await titles.json()).toEqual({ result: { titles: ['first'] } })
			await target.object.alarm()
			await target.settled()
			expect(target.loads).toBe(1)
			expect(target.clients.every((client) => client.connectionString === runtimeUrl)).toBe(true)
		}),
	)

	test(
		'opens a client per request and ends it only after the work the request handed to waitUntil',
		inProcess(async () => {
			const report = gate()
			const target = deploy({
				vars: { FABRIKA_OPERATIONS_DSN: DSN },
				operationsFetch: async () => {
					await report.wait()
					return new Response(null, { status: 202 })
				},
			})
			const log = spyOn(console, 'error').mockImplementation(() => {})
			try {
				expect((await call(target, 'titles', { workspaceId: 'w1' })).status).toBe(200)
				await target.settled()
				expect(target.clients).toHaveLength(1)
				expect(target.clients[0]?.ended).toBe(true)

				// The failure's report is the request's tracked work: the client outlives the response until it is sent.
				expect((await call(target, 'createThenFail', { workspaceId: 'w1', title: 'gone' })).status).toBe(500)
				await report.reached
				expect(target.clients).toHaveLength(2)
				expect(target.clients[1]?.ended).toBe(false)
				report.open()
				await target.settled()
				expect(target.clients[1]?.ended).toBe(true)
			} finally {
				log.mockRestore()
			}
			expect(await rows(`select title from ${SCHEMA}.notes`)).toEqual([])
		}),
	)

	test(
		'sets the proxy secret itself, serves a request that carries the tick header as a request, and refuses ops',
		inProcess(async () => {
			const target = deploy()
			// The caller sent neither the secret nor a valid tick; `boot` requires the secret and gets it from the Worker.
			const response = await call(target, 'titles', { workspaceId: 'w1' }, { [TICK_HEADER]: '1', [PROXY_SECRET_HEADER]: 'forged' })
			expect(response.status).toBe(200)
			await target.settled()
			// The isolate's first request starts the scheduler with a wake notice due now; no tick reaches the object.
			expect(target.sent.map((request) => [new URL(request.url).pathname, request.headers.get(WAKE_DELAY_HEADER)])).toEqual([[WAKE_PATH, '0']])
			expect(target.sent.filter((request) => request.headers.get(TICK_HEADER) !== null)).toEqual([])

			// Its later requests send no start notice again.
			expect((await call(target, 'titles', { workspaceId: 'w1' })).status).toBe(200)
			await target.settled()
			expect(target.sent).toHaveLength(1)

			const ops = deploy()
			const refused = await ops.worker.fetch(new Request(`${ORIGIN}${OPS_PREFIX}state`, { method: 'POST', body: '{}' }), ops.env, ops.exec)
			expect(refused.status).toBe(404)
			expect(ops.loads).toBe(0)
			expect(ops.clients).toEqual([])
		}),
	)

	test(
		"a mutation's ctx.kick writes its wake and runs nothing in the Worker; the object hears of it once, after the commit",
		inProcess(async () => {
			const target = deploy()
			// The isolate's first request sends its start notice; the kick's notice is the one after it.
			expect((await call(target, 'titles', { workspaceId: 'w1' })).status).toBe(200)
			await target.settled()
			target.sent.splice(0)
			target.state.alarm = null
			const before = Date.now()
			expect((await call(target, 'create', { workspaceId: 'w1', title: 'first' })).status).toBe(200)
			await target.settled()
			expect(target.world.runs).toEqual([])
			expect(await rows<{ reason: string }>(`select reason from ${SCHEMA}.fabrika_wakes where job = 'tally'`)).toEqual([{ reason: 'kick' }])
			const notices = target.sent.filter((request) => new URL(request.url).pathname === WAKE_PATH)
			expect(notices).toHaveLength(1)
			expect(notices[0]?.method).toBe('POST')
			expect(notices[0]?.headers.get(WAKE_DELAY_HEADER)).toBe('0')
			// The object's alarm is lowered to the wake: due now.
			expect(target.state.alarm).not.toBeNull()
			expect(target.state.alarm ?? 0).toBeGreaterThanOrEqual(before)
			expect(target.state.alarm ?? 0).toBeLessThanOrEqual(Date.now())

			// A read changes no wake and tells the object nothing.
			expect((await call(target, 'titles', { workspaceId: 'w1' })).status).toBe(200)
			await target.settled()
			expect(target.sent.filter((request) => new URL(request.url).pathname === WAKE_PATH)).toHaveLength(1)
		}),
	)

	test(
		"the request's client stays open until its wake notice is answered",
		inProcess(async () => {
			const target = deploy()
			// The isolate's start notice goes first, so the held one is the kick's.
			expect((await call(target, 'titles', { workspaceId: 'w1' })).status).toBe(200)
			await target.settled()
			const notice = gate()
			target.holdObject = notice
			expect((await call(target, 'create', { workspaceId: 'w1', title: 'first' })).status).toBe(200)
			await notice.reached
			// The notice is under way and the request's client still open: it ends after the notice.
			expect(target.clients[1]?.ended).toBe(false)
			notice.open()
			await target.settled()
			expect(target.clients[1]?.ended).toBe(true)
		}),
	)

	test(
		'and until the hub of the live connections was told, after the answer that no longer waited for it',
		inProcess(async () => {
			const hub = gate()
			const asked: unknown[] = []
			const waiting = () => rows<{ topic: string }>(`select topic from ${SCHEMA}.fabrika_live_changes`)
			const live = {
				idFromName: (name: string) => name,
				get: () => ({
					fetch: async (request: Request) => {
						asked.push(await request.json())
						await hub.wait()
						return new Response('{"ok":true}')
					},
				}),
			}
			const target = deploy({
				app: liveCfpgApp,
				vars: {
					ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
					FABRIKA_LIVE: live,
					[FABRIKA_LIVE_KEYS]: liveKey(7).toString('base64url'),
				},
			})
			expect((await call(target, 'leave', { workspaceId: 'w1', person: 'eva' })).status).toBe(200)
			expect(asked).toMatchObject([{ kind: 'remove', ends: [{ principal: 'eva' }] }])
			expect([target.clients.map((client) => client.ended), await waiting()]).toEqual([[false], [{ topic: '-#eva' }]])
			hub.open()
			await target.settled()
			expect([target.clients.map((client) => client.ended), await waiting()]).toEqual([[true], []])
		}),
	)
})

describe.skipIf(!hasPostgres)('relays and the object name', () => {
	test(
		"the Worker runs a relay's step itself, on its own client, and sends the object nothing for it (ADR-0100)",
		inProcess(async () => {
			const target = deploy()
			const relay = async (headers: Record<string, string> = {}) =>
				await target.worker.fetch(
					new Request(`${ORIGIN}/hook/ping`, {
						method: 'POST',
						headers: { [ENDPOINT_HEADER]: endpointHeaderFor(target.served.implementation, 'POST', '/hook/ping') ?? '', ...headers },
						body: '{}',
					}),
					target.env,
					target.exec,
				)
			const first = await relay()
			expect(first.status).toBe(200)
			expect(await first.json()).toEqual({ pings: 1 })
			// A caller's step header crosses no wire here: the Worker drops it, and the relay runs as any other.
			const second = await relay({ [RELAY_STEP_HEADER]: 'hook.ping' })
			expect(await second.json()).toEqual({ pings: 2 })
			await target.settled()
			expect(await rows(`select created_by from ${SCHEMA}.pings`)).toHaveLength(2)
			// Only the isolate's start notice reached the job object; no step call did.
			expect(target.sent.map((request) => new URL(request.url).pathname)).toEqual([WAKE_PATH])
			expect(target.clients.every((client) => client.ended)).toBe(true)
		}),
	)

	test(
		"a relay's steps, more at once than a request's client has connections, each in its own transaction, all complete",
		inProcess(async () => {
			const target = deploy()
			const answer = await target.worker.fetch(
				new Request(`${ORIGIN}/fanout/ping`, {
					method: 'POST',
					headers: { [ENDPOINT_HEADER]: endpointHeaderFor(target.served.implementation, 'POST', '/fanout/ping') ?? '' },
					body: '{}',
				}),
				target.env,
				target.exec,
			)
			expect(answer.status).toBe(200)
			expect(await answer.json()).toEqual({ steps: 6 })
			await target.settled()
			expect(await rows(`select id from ${SCHEMA}.pings`)).toHaveLength(6)
			const requestClients = target.clients.filter((client) => client.max === HYPERDRIVE_CLIENT_MAX)
			expect(requestClients).toHaveLength(1)
			expect(target.clients.every((client) => client.ended)).toBe(true)
		}),
	)

	test(
		'the Worker reaches the job object the environment names, as the SQLite Worker reaches its object',
		inProcess(async () => {
			const target = deploy({ vars: { [FABRIKA_APPLICATION_OBJECT]: 'eu-1', [FABRIKA_APPLICATION_OBJECTS]: 'application,eu-1' } })
			expect((await call(target, 'create', { workspaceId: 'w1', title: 'named' })).status).toBe(200)
			await target.worker.scheduled({ scheduledTime: Date.now(), cron: '* * * * *', noRetry: () => {} }, target.env, target.exec)
			await target.settled()
			// The namespace asserts the id of every call: the start notice, the kick's notice and the tick all went to `eu-1`.
			expect(target.sent.length).toBeGreaterThanOrEqual(3)
		}),
	)
})

describe.skipIf(!hasPostgres)('public procedures on the Worker', () => {
	test(
		'an isolate serves two anonymous calls at once; the share of the third is full',
		inProcess(async () => {
			const target = deploy()
			const held = gate()
			target.world.hold = held.wait
			const path = '/api/notes.ping'
			const ping = () =>
				target.worker.fetch(
					new Request(`${ORIGIN}${path}`, {
						method: 'POST',
						headers: {
							'X-Fabrika-Endpoint': endpointHeaderFor(target.served.implementation, 'POST', path) ?? '',
							'Content-Type': 'application/json',
							'Sec-Fetch-Site': 'same-origin',
						},
						body: '{}',
					}),
					target.env,
					target.exec,
				)
			const log = spyOn(console, 'error').mockImplementation(() => {})
			try {
				const first = ping()
				await held.reached
				const second = ping()
				// The share is two per isolate, as on the SQLite object: each event opens its own client, so no pool of the
				// isolate is shared with staff.
				expect((await ping()).status).toBe(503)
				held.open()
				expect(await (await first).json()).toEqual({ result: { pong: true } })
				expect(await (await second).json()).toEqual({ result: { pong: true } })
				await target.settled()
			} finally {
				log.mockRestore()
			}
		}),
	)
})

describe.skipIf(!hasPostgres)('the boot of an isolate', () => {
	test(
		'without the Hyperdrive binding fails before it loads the application, and is reported once without the URL',
		inProcess(async () => {
			const envelopes: string[] = []
			const target = deploy({
				vars: { [CLOUDFLARE_DATABASE_BINDING]: undefined, FABRIKA_OPERATIONS_DSN: DSN },
				operationsFetch: async (request) => {
					envelopes.push(await request.text())
					return new Response(null, { status: 202 })
				},
			})
			await expect(call(target, 'titles', { workspaceId: 'w1' })).rejects.toThrow('the FABRIKA_DATABASE Hyperdrive binding is missing')
			await target.settled()
			expect(target.loads).toBe(0)
			expect(target.clients).toEqual([])
			expect(envelopes).toHaveLength(1)
			expect(envelopes[0]).toContain('boot_failed')
			expect(envelopes[0]).not.toContain(runtimeUrl)
		}),
	)

	test(
		'that failed boots again only once its backoff passed, which doubles, and is reported once per streak',
		inProcess(async () => {
			const envelopes: string[] = []
			const target = deploy({
				// Refused after the application loaded: the schema is read from the application environment id.
				vars: { FABRIKA_IAM_APP_ID: 'no-environment', FABRIKA_OPERATIONS_DSN: DSN },
				operationsFetch: async (request) => {
					envelopes.push(await request.text())
					return new Response(null, { status: 202 })
				},
			})
			const refused = () => expect(call(target, 'titles', { workspaceId: 'w1' })).rejects.toThrow('is not an application environment id')
			const start = Date.now()
			try {
				setSystemTime(start)
				await refused()
				expect(target.loads).toBe(1)
				// Within the first backoff (1 s) no event boots again.
				setSystemTime(start + 999)
				await refused()
				expect(target.loads).toBe(1)
				setSystemTime(start + 1_000)
				await refused()
				expect(target.loads).toBe(2)
				// The second failure doubled it to 2 s.
				setSystemTime(start + 2_999)
				await refused()
				expect(target.loads).toBe(2)
				setSystemTime(start + 3_000)
				await refused()
				expect(target.loads).toBe(3)
			} finally {
				setSystemTime()
			}
			await target.settled()
			expect(envelopes).toHaveLength(1)
			expect(envelopes[0]).toContain('boot_failed')
		}),
	)
})

describe.skipIf(!hasPostgres)('the job object', () => {
	test(
		'answers nothing without the proxy secret, refuses ops, and knows no other path',
		inProcess(async () => {
			const target = deploy()
			for (
				const request of [
					new Request(`https://application.invalid${WAKE_PATH}`, { method: 'POST', headers: { [WAKE_DELAY_HEADER]: '0' } }),
					new Request(`https://application.invalid${WAKE_PATH}`, {
						method: 'POST',
						headers: { [PROXY_SECRET_HEADER]: 'wrong', [WAKE_DELAY_HEADER]: '0' },
					}),
					new Request('https://application.invalid/', { method: 'POST', headers: { [TICK_HEADER]: '1' } }),
				]
			) {
				const response = await target.object.fetch(request)
				expect(response.status).toBe(404)
				expect(await response.text()).toBe('')
			}
			expect(target.state.alarm).toBeNull()
			expect((await target.object.fetch(fromWorker(`${OPS_PREFIX}state`))).status).toBe(404)
			expect((await target.object.fetch(fromWorker('/api/notes.titles'))).status).toBe(404)
			expect(target.loads).toBe(0)
			expect(target.clients).toEqual([])
		}),
	)

	test(
		'a wake notice lowers the alarm and never raises it',
		inProcess(async () => {
			const target = deploy()
			const now = Date.now()
			expect((await target.object.fetch(fromWorker(WAKE_PATH, { [WAKE_DELAY_HEADER]: '20000' }))).status).toBe(204)
			expect(target.state.alarm ?? 0).toBeGreaterThanOrEqual(now + 20_000)
			const armed = target.state.alarm
			expect((await target.object.fetch(fromWorker(WAKE_PATH, { [WAKE_DELAY_HEADER]: '50000' }))).status).toBe(204)
			expect(target.state.alarm).toBe(armed)
			expect((await target.object.fetch(fromWorker(WAKE_PATH, { [WAKE_DELAY_HEADER]: '1000' }))).status).toBe(204)
			expect(target.state.alarm ?? Number.POSITIVE_INFINITY).toBeLessThan(armed ?? 0)
			for (const delay of ['', '-1', '1.5', 'soon', '12345678901234567']) {
				expect((await target.object.fetch(fromWorker(WAKE_PATH, { [WAKE_DELAY_HEADER]: delay }))).status).toBe(400)
			}
			// Many notices at once: the alarm ends at the earliest of them.
			const base = Date.now()
			await Promise.all([900, 300, 700, 500].map((delay) => target.object.fetch(fromWorker(WAKE_PATH, { [WAKE_DELAY_HEADER]: String(delay) }))))
			expect(target.state.alarm ?? 0).toBeGreaterThanOrEqual(base + 300)
			expect(target.state.alarm ?? 0).toBeLessThan(base + 500)
			expect(target.loads).toBe(0)
		}),
	)

	test(
		'one alarm runs the kicked job and arms the next alarm ahead, not at the wake it just took',
		inProcess(async () => {
			const target = deploy()
			expect((await call(target, 'create', { workspaceId: 'w1', title: 'first' })).status).toBe(200)
			await target.settled()
			// As workerd does, the alarm that fires is gone while its handler runs.
			target.state.alarm = null
			await target.object.alarm()
			await target.settled()
			expect(target.world.runs).toEqual([{ job: 'tally', notes: 1 }])
			expect(target.state.alarm ?? 0).toBeGreaterThan(Date.now())
			expect(target.state.alarm ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(Date.now() + POSTGRES_ALARM_REFRESH_MS)
		}),
	)

	test(
		'its alarm runs a due job under its lease, starts no second run while the lease is held, and re-arms within the refresh',
		inProcess(async () => {
			const target = deploy()
			expect((await call(target, 'create', { workspaceId: 'w1', title: 'first' })).status).toBe(200)
			await target.settled()
			const held = gate()
			target.world.hold = () => {
				target.world.hold = undefined
				return held.wait()
			}
			const log = spyOn(console, 'error')
			await target.object.alarm()
			await held.reached
			const [lease] = await rows<{ holder: string | null }>(`select holder from ${SCHEMA}.fabrika_job_leases where job = 'tally'`)
			expect(lease?.holder).not.toBeNull()
			// A second alarm while the run holds the lease starts nothing.
			await target.object.alarm()
			held.open()
			await target.settled()
			// The startup repair and the run went through without a failure.
			const failures = log.mock.calls.length
			log.mockRestore()
			expect(failures).toBe(0)
			expect(target.world.runs).toEqual([{ job: 'tally', notes: 1 }])
			expect(await rows(`select reason from ${SCHEMA}.fabrika_wakes where job = 'tally' and reason = 'kick'`)).toEqual([])
			const [free] = await rows<{ holder: string | null }>(`select holder from ${SCHEMA}.fabrika_job_leases where job = 'tally'`)
			expect(free?.holder).toBeNull()
			// The startup repair scheduled the cron wake at 03:00; the alarm is the refresh, at most a minute ahead.
			expect(await rows(`select reason from ${SCHEMA}.fabrika_wakes where job = 'tally'`)).toEqual([{ reason: 'cron' }])
			expect(target.state.alarm ?? 0).toBeGreaterThan(Date.now())
			expect(target.state.alarm ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(Date.now() + POSTGRES_ALARM_REFRESH_MS)
			expect(target.clients.every((client) => client.ended)).toBe(true)
		}),
	)

	test(
		'more due jobs than an alarm runs, each held on a lock past its deadline: the timeout still cancels every one',
		inProcess(async () => {
			const clock = virtualClock()
			const target = deploy({ clock })
			// The startup repair registers the jobs; their cron wakes are at 03:00.
			await target.object.alarm()
			await target.settled()
			const stalls = ['stall1', 'stall2', 'stall3', 'stall4']
			await dueNow(stalls)
			// The lock every run's insert waits on, held by the test until the end.
			const holder = new SQL({ url, adapter: 'postgres', max: 1 })
			const locked = await holder.reserve()
			try {
				await locked.unsafe('begin')
				await locked.unsafe(`lock table ${SCHEMA}.pings in access exclusive mode`)
				const opened = await startRuns(target, stalls)
				// Each alarm opened its control client and one run's client, no more than an event's share of connections.
				for (const alarm of opened) {
					expect(alarm.map((client) => client.max).sort()).toEqual([JOB_ATTEMPT_CONNECTIONS, JOB_CONTROL_CONNECTIONS].sort())
				}
				expect(JOB_CONTROL_CONNECTIONS + JOB_ATTEMPTS_PER_ALARM * JOB_ATTEMPT_CONNECTIONS).toBe(HYPERDRIVE_CLIENT_MAX)
				// Every run waits on the lock, each on its own client.
				await until(async () => (await lockWaiters()) === stalls.length)
				// Each attempt's deadline passes, not yet its segment's: the runner cancels what it holds, then finishes.
				clock.advance(JOB_LIMITS.timeoutMs - SEGMENT_FINISH_RESERVE_MS)
				await until(async () => (await lockWaiters()) === 0)
				await target.settled()
				const leases = await rows<{ job: string; holder: string | null }>(
					`select job, holder from ${SCHEMA}.fabrika_job_leases where job like 'stall%' order by job`,
				)
				expect(leases.filter((lease) => lease.holder !== null)).toEqual([])
				expect(target.clients.every((client) => client.ended)).toBe(true)
			} finally {
				await locked.unsafe('rollback')
				locked.release()
				await holder.close()
			}
			// Nothing an attempt wrote committed: each was cancelled in its lock wait or refused at its fence.
			expect(await rows(`select id from ${SCHEMA}.pings`)).toEqual([])
		}),
		30_000,
	)

	for (const count of [2, 3]) {
		test(
			`${count} co-scheduled jobs, each reading ctx.db inside its ctx.transaction while all are in theirs, complete`,
			inProcess(async () => {
				const target = deploy()
				await target.object.alarm()
				await target.settled()
				const jobs = ['nested1', 'nested2', 'nested3'].slice(0, count)
				// Every attempt waits inside its transaction until all of them are in theirs; only then does each read.
				let arrived = 0
				const all = Promise.withResolvers<void>()
				target.world.inside = async () => {
					if (++arrived === count) all.resolve()
					await all.promise
				}
				await dueNow(jobs)
				await startRuns(target, jobs)
				const inTime = await Promise.race([target.settled().then(() => true), Bun.sleep(10_000).then(() => false)])
				expect(inTime).toBe(true)
				expect(arrived).toBe(count)
				expect(target.world.runs.filter((run) => run.job === 'nested')).toHaveLength(count)
				const leases = await rows<{ holder: string | null; last_status: string | null }>(
					`select holder, last_status from ${SCHEMA}.fabrika_job_leases where job in (${jobs.map((job) => `'${job}'`).join(', ')})`,
				)
				expect(leases).toEqual(Array.from({ length: count }, () => ({ holder: null, last_status: 'succeeded' })))
				expect(await rows(`select id from ${SCHEMA}.pings`)).toHaveLength(count)
				expect(target.clients.every((client) => client.ended)).toBe(true)
			}),
			30_000,
		)
	}

	test(
		'an attempt held past its deadline after it kicked another job holds no kick row: the control statements never wait on it',
		inProcess(async () => {
			const clock = virtualClock()
			const target = deploy({ clock })
			await target.object.alarm()
			await target.settled()
			// Two, each in its transaction, past `stall1`'s kick, when they wait.
			await dueNow(['stall1', 'stall2'])
			const holder = new SQL({ url, adapter: 'postgres', max: 1 })
			const locked = await holder.reserve()
			// The runtime role, as the alarm's control connection: it gives up rather than wait on a lock.
			const control = new SQL({ url: runtimeUrl, adapter: 'postgres', max: 1 })
			const kickRowLocks = async () =>
				(await rows<{ held: number }>(
					`select count(*)::int as held from pg_locks l join pg_class c on c.oid = l.relation where c.relname = 'fabrika_job_kicks'`,
				))[0]?.held
			try {
				await locked.unsafe('begin')
				await locked.unsafe(`lock table ${SCHEMA}.pings in access exclusive mode`)
				await startRuns(target, ['stall1', 'stall2'])
				await until(async () => (await lockWaiters()) === 2)
				// `stall1` kicked `tally` and waits on the lock: its kick is only recorded, so no transaction holds a kick row.
				expect(await kickRowLocks()).toBe(0)
				await control.begin(async (sql) => {
					await sql.unsafe(`set local lock_timeout = '1s'`)
					await sql.unsafe(
						`insert into ${SCHEMA}.fabrika_job_kicks (job, pending) values ('tally', true) on conflict (job) do update set pending = true`,
					)
					await sql.unsafe(`update ${SCHEMA}.fabrika_job_kicks set pending = false where job = 'tally' and pending returning job`)
				})
				// Past the deadline: the control connection cancels both attempts and finishes their leases while the lock holds.
				clock.advance(JOB_LIMITS.timeoutMs - SEGMENT_FINISH_RESERVE_MS)
				await until(async () => (await lockWaiters()) === 0)
				await target.settled()
				const leases = await rows<{ holder: string | null }>(`select holder from ${SCHEMA}.fabrika_job_leases where job in ('stall1', 'stall2')`)
				expect(leases).toHaveLength(2)
				expect(leases.filter((lease) => lease.holder !== null)).toEqual([])
				expect(target.clients.every((client) => client.ended)).toBe(true)
			} finally {
				await locked.unsafe('rollback')
				locked.release()
				await holder.close()
				await control.close()
			}
			// The failed attempt's kick went with its writes: `tally` neither ran nor got a wake for it.
			expect(target.world.runs).toEqual([])
			expect(await rows(`select reason from ${SCHEMA}.fabrika_wakes where job = 'tally' and reason = 'kick'`)).toEqual([])
		}),
		30_000,
	)

	test(
		'a wake nothing projected is found by the next alarm, which arms at it',
		inProcess(async () => {
			const target = deploy()
			await target.object.alarm()
			await target.settled()
			const due = Date.now() + 5_000
			// Written behind the framework's back, so nothing projected it: the alarm's refresh is what finds it.
			await admin((sql) =>
				sql.unsafe(`insert into ${SCHEMA}.fabrika_wakes (id, job, due_at, reason) values (gen_random_uuid(), 'tally', ${due}, 'claim')`)
			)
			expect(target.state.alarm ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(Date.now() + POSTGRES_ALARM_REFRESH_MS)
			target.state.alarm = null
			await target.object.alarm()
			await target.settled()
			expect(target.state.alarm ?? 0).toBeGreaterThanOrEqual(due - 1_000)
			expect(target.state.alarm ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(due + 1_000)
		}),
	)

	test(
		'an internal error re-arms the alarm ALARM_RETRY_MS ahead, is reported, and does not throw',
		inProcess(async () => {
			const envelopes: string[] = []
			const target = deploy({
				vars: { FABRIKA_OPERATIONS_DSN: DSN },
				operationsFetch: async (request) => {
					envelopes.push(await request.text())
					return new Response(null, { status: 202 })
				},
			})
			target.broken = true
			const log = spyOn(console, 'error').mockImplementation(() => {})
			const before = Date.now()
			try {
				await target.object.alarm()
				await target.settled()
			} finally {
				log.mockRestore()
			}
			expect(target.state.alarm ?? 0).toBeGreaterThanOrEqual(before + ALARM_RETRY_MS)
			expect(target.state.alarm ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(Date.now() + ALARM_RETRY_MS)
			expect(envelopes.some((envelope) => envelope.includes('AlarmFailed'))).toBe(true)
			expect(envelopes.join('\n')).not.toContain(runtimeUrl)
			expect(target.clients.every((client) => client.ended)).toBe(true)

			// The next alarm, with the database back, runs normally and arms the refresh.
			target.broken = false
			target.state.alarm = null
			await target.object.alarm()
			await target.settled()
			expect(target.state.alarm ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(Date.now() + POSTGRES_ALARM_REFRESH_MS)
		}),
	)

	test(
		"the Worker's repair tick reconciles the cron wakes and arms the alarm",
		inProcess(async () => {
			const target = deploy()
			await target.worker.scheduled({ scheduledTime: Date.now(), cron: '* * * * *', noRetry: () => {} }, target.env, target.exec)
			await target.settled()
			const ticks = target.sent.filter((request) => request.headers.get(TICK_HEADER) !== null)
			expect(ticks).toHaveLength(1)
			expect(await rows(`select reason from ${SCHEMA}.fabrika_wakes where job = 'tally'`)).toEqual([{ reason: 'cron' }])
			expect(target.state.alarm ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(Date.now() + POSTGRES_ALARM_REFRESH_MS)
			// A malformed tick time is refused.
			expect((await target.object.fetch(fromWorker('/', { [TICK_HEADER]: 'noon' }))).status).toBe(400)
		}),
	)
})

describe.skipIf(!hasPostgres)('a suspended environment (FABRIKA_SUSPENDED)', () => {
	test(
		'the Worker answers 503 without booting or connecting; the job object runs nothing and arms nothing; resumed, both serve',
		inProcess(async () => {
			// Served before the suspension: the request's kick left a wake for the job.
			const before = deploy()
			expect((await call(before, 'create', { workspaceId: 'w1', title: 'first' })).status).toBe(200)
			await before.settled()

			// The version Control wrote with the variable: every invocation of the application is refused.
			const suspended = deploy({ vars: { [FABRIKA_SUSPENDED]: SUSPENDED_VALUE } })
			const refused = await call(suspended, 'create', { workspaceId: 'w1', title: 'refused' })
			expect(refused.status).toBe(503)
			expect(refused.headers.get('Retry-After')).not.toBeNull()
			await suspended.worker.scheduled({ scheduledTime: Date.now(), cron: '* * * * *', noRetry: () => {} }, suspended.env, suspended.exec)
			await suspended.settled()
			expect(suspended.sent).toEqual([])
			// A due wake, a fired alarm, a wake notice and a repair tick reach the object: none boots or connects, none arms.
			await dueNow(['tally'])
			await suspended.object.alarm()
			expect((await suspended.object.fetch(fromWorker(WAKE_PATH, { [WAKE_DELAY_HEADER]: '0' }))).status).toBe(204)
			expect((await suspended.object.fetch(fromWorker('/', { [TICK_HEADER]: String(Date.now()) }))).status).toBe(204)
			// Still only the proxy's Worker reaches it, and its ops prefix stays refused.
			expect((await suspended.object.fetch(new Request(`https://application.invalid${WAKE_PATH}`, { method: 'POST' }))).status).toBe(404)
			await suspended.settled()
			expect(suspended.state.alarm).toBeNull()
			expect(suspended.loads).toBe(0)
			expect(suspended.clients).toEqual([])
			expect(suspended.world.runs).toEqual([])
			expect(await rows(`select title from ${SCHEMA}.notes`)).toEqual([{ title: 'first' }])
			expect(await rows(`select job from ${SCHEMA}.fabrika_job_leases where last_status is not null`)).toEqual([])

			// Any value but an empty one keeps it offline: a value this release does not know never serves.
			const unknown = deploy({ vars: { [FABRIKA_SUSPENDED]: 'yes' } })
			expect((await call(unknown, 'titles', { workspaceId: 'w1' })).status).toBe(503)
			expect(unknown.loads).toBe(0)

			// The version Control wrote without it: the Worker serves, and the alarm runs the wake left before.
			const resumed = deploy({ vars: { [FABRIKA_SUSPENDED]: '' } })
			expect(await (await call(resumed, 'titles', { workspaceId: 'w1' })).json()).toEqual({ result: { titles: ['first'] } })
			await resumed.settled()
			resumed.state.alarm = null
			await resumed.object.alarm()
			await resumed.settled()
			expect(resumed.world.runs).toEqual([{ job: 'tally', notes: 1 }])
			expect(resumed.state.alarm ?? 0).toBeGreaterThan(Date.now())
		}),
	)
})
