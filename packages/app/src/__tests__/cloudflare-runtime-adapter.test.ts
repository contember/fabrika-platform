// What the environment object boots with besides its database: the IAM binding (keys and membership), the SPA's
// assets and the crash reports of its isolate; and that two objects of one isolate each keep their own database. Each
// object is constructed directly, as workerd constructs it.

import { defineContract } from '@fabrika/app/contract'
import { PROXY_SECRET_HEADER } from '@fabrika/auth-core'
import { scoped } from '@fabrika/db'
import { Database as BunDatabase } from 'bun:sqlite'
import { describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { join } from 'node:path'
import { z } from 'zod/v4'
import { bunSqliteStorage } from '../../../db/src/sqlite-bun'
import { applicationMigrations } from '../build'
import { type ApplicationState, type ApplicationStorage, type ContractWorkerOptions, createContractWorker, FabrikaApplication } from '../cloudflare'
import { TICK_HEADER } from '../cloudflare/application'
import { bindingAssets, bindingKeySource, instanceKeySource, JWKS_PREFETCH_HOLD_MS } from '../cloudflare/bindings'
import { CLOUDFLARE_FILES_BINDING } from '../cloudflare/names'
import { FILE_SWEEP_JOB } from '../files/kinds'
import type { CrashEvents, ProcessCrashKind } from '../implement/crashes'
import type { ContractImplementation } from '../implement/implement'
import { implement } from '../implement/implement'
import { defineDeps, serve } from '../implement/serve'
import { contract as sqliteContract } from './cloudflare-fixture/fabrika.contract'
import { notesApp as sqliteNotesApp } from './cloudflare-fixture/src/app'
import { tables as sqliteTables } from './cloudflare-fixture/src/db/tables'
import type { NotesWorld } from './cloudflare-fixture/src/world'
import { notesApp } from './fixtures/implement/app'
import {
	endpointHeaderFor,
	frameworkEnvFor,
	grant,
	keepingProcessEnvironment,
	keySource,
	ORIGIN,
	PROXY_SECRET,
	token,
	workloadTokensFor,
} from './fixtures/implement/harness'
import { isMigrationRecordKey, RecordObjects } from './fixtures/migration-records'

const FIXTURE_ROOT = join(import.meta.dir, 'cloudflare-fixture')
const DSN = 'https://0123456789abcdef0123456789abcdef@operations.test/42'

/**
 * The environment's bucket holding no maintenance state, so every object reads `open`; only the migration record is
 * written, and no file call is expected but a deletion into `deleted`, when given.
 */
function filesBucket(deleted?: string[]) {
	const unused = () => Promise.reject(new Error('not called'))
	const records = new RecordObjects()
	return {
		head: unused,
		get: (key: string) => isMigrationRecordKey(key) ? records.get(key) : key.startsWith('__fabrika/ops/') ? Promise.resolve(null) : unused(),
		put: (key: string, body: unknown, options: { readonly onlyIf: { readonly etagMatches?: string; readonly etagDoesNotMatch?: string } }) =>
			isMigrationRecordKey(key) ? records.put(key, body, options) : unused(),
		delete: deleted === undefined ? unused : (key: string) => Promise.resolve(void deleted.push(key)),
	}
}

interface Started {
	readonly object: FabrikaApplication
	/** What the object handed to `waitUntil`. */
	readonly pending: Promise<unknown>[]
}

/** A fresh object of `implementation`, as the Worker's environment constructs one, with `env` added to its variables. */
function start(implementation: ContractImplementation, env: Readonly<Record<string, unknown>>, options: ContractWorkerOptions = {}): Started {
	createContractWorker(() => Promise.resolve({ default: implementation }), options)
	const pending: Promise<unknown>[] = []
	const state: ApplicationState = {
		storage: bunSqliteStorage(),
		blockConcurrencyWhile: (callback) => callback(),
		waitUntil: (promise) => void pending.push(promise),
	}
	return {
		object: new FabrikaApplication(state, {
			...frameworkEnvFor(implementation),
			FABRIKA_PROXY_SECRET: PROXY_SECRET,
			[CLOUDFLARE_FILES_BINDING]: filesBucket(),
			...env,
		}),
		pending,
	}
}

/** A request as the Worker forwards it: the proxy's headers and the proxy secret. */
function forwarded(
	path: string,
	init: { readonly method?: string; readonly headers?: Record<string, string>; readonly body?: string } = {},
): Request {
	return new Request(`${ORIGIN}${path}`, { ...init, headers: { ...init.headers, [PROXY_SECRET_HEADER]: PROXY_SECRET } })
}

/** An object of the SQLite fixture's `implementation` over `storage`, with every binding its boot needs. */
function sqliteObject(implementation: ContractImplementation, storage: ApplicationStorage, env: Readonly<Record<string, unknown>> = {}): Started {
	const tokens = workloadTokensFor(implementation)
	const pending: Promise<unknown>[] = []
	const state: ApplicationState = { storage, blockConcurrencyWhile: (callback) => callback(), waitUntil: (promise) => void pending.push(promise) }
	const object = new FabrikaApplication(state, {
		...frameworkEnvFor(implementation),
		FABRIKA_PROXY_SECRET: PROXY_SECRET,
		[CLOUDFLARE_FILES_BINDING]: filesBucket(),
		IAM: { getJwks: () => keySource.getJwks(), mintFromKey: (input: { app: string; key: string }) => tokens.exchange(input) },
		...env,
	})
	return { object, pending }
}

describe('the environment object', () => {
	const assets = { fetch: (request: Request) => Promise.resolve(new Response(`asset ${new URL(request.url).pathname}`)) }
	const app = notesApp(new Map())

	test('serves through the IAM binding and the assets', async () => {
		await keepingProcessEnvironment(async () => {
			const { object } = start(app, { IAM: keySource, ASSETS: assets })
			const response = await object.fetch(forwarded('/api/me', {
				method: 'POST',
				headers: {
					'X-Fabrika-Token': await token('user', [grant('notes.read')]),
					'X-Fabrika-Endpoint': endpointHeaderFor(app, 'POST', '/api/me') ?? '',
					'Content-Type': 'application/json',
					'Sec-Fetch-Site': 'same-origin',
				},
				body: '{}',
			}))
			expect(response.status).toBe(200)
			expect(await response.json()).toEqual({ result: { id: 'user-1', label: 'user@notes.test' } })
			const page = await object.fetch(forwarded('/', {
				headers: { 'X-Fabrika-Token': await token('user', [grant('notes.read')]), 'X-Fabrika-Endpoint': endpointHeaderFor(app, 'GET', '/') ?? '' },
			}))
			expect(await page.text()).toBe('asset /')
		})
	})

	test('without the IAM binding it does not boot, every request answers the failure, and the log names it once', async () => {
		await keepingProcessEnvironment(async () => {
			const log = spyOn(console, 'error').mockImplementation(() => {})
			try {
				const { object } = start(notesApp(new Map()), { ASSETS: assets })
				await expect(object.fetch(forwarded('/healthz'))).rejects.toThrow('the IAM binding is missing')
				await expect(object.fetch(forwarded('/healthz'))).rejects.toThrow('the IAM binding is missing')
				expect(log.mock.calls).toEqual([[expect.stringContaining('fabrika: the application does not boot:\n- the IAM binding is missing (env.IAM)')]])
			} finally {
				log.mockRestore()
			}
		})
	})

	test("an application's own throw at boot reaches the log as its code, never its message", async () => {
		await keepingProcessEnvironment(async () => {
			const failing = serve(sqliteContract, {
				database: scoped(sqliteTables),
				deps: defineDeps(() => {
					throw new Error('secret-bearing dependency message')
				}),
			})
			createContractWorker(() => Promise.resolve({ default: failing }), { migrations: await applicationMigrations(FIXTURE_ROOT) })
			const log = spyOn(console, 'error').mockImplementation(() => {})
			try {
				const { object } = sqliteObject(failing, bunSqliteStorage())
				await expect(object.fetch(forwarded('/healthz'))).rejects.toThrow('secret-bearing dependency message')
				expect(log.mock.calls).toEqual([['fabrika: the application did not boot: boot_failed']])
			} finally {
				log.mockRestore()
			}
		})
	})
})

const starting = defineContract({
	app: 'notes',
	dimensions: { workspace: { creator: 'owner' } },
	actions: { 'notes.read': 'Read', 'workspaces.create': 'Start' },
	roles: { owner: { grants: ['notes.read'], member: { scope: 'workspace', assignableBy: ['owner'] } } },
}, (c) => ({
	api: c.rpc('/api', { callers: ['human'] }, {
		start: c.mutation({ output: z.strictObject({ workspace: z.string() }), access: { action: 'workspaces.create', creates: 'workspace' } }),
	}),
}))
/** A contract that creates scopes, so it needs IAM's membership operations to boot. */
const startingApp = implement(starting, {
	database: null,
	deps: () => null,
	handlers: () => ({ api: { start: ({ ctx }) => ({ workspace: ctx.created.value }) } }),
})

describe('two environment objects in one isolate', () => {
	const WORKSPACE = { type: 'workspace', value: 'w1' }

	test('each reads and writes only its own database, its waitUntil work included', async () => {
		await keepingProcessEnvironment(async () => {
			const world: NotesWorld = { runs: [] }
			const served = sqliteNotesApp(world)
			createContractWorker(() => Promise.resolve({ default: served.implementation }), { migrations: await applicationMigrations(FIXTURE_ROOT) })
			const tokens = workloadTokensFor(served.implementation)
			// While held, a job waits for its workload token, so A's job finishes after B's request.
			let held: Promise<void> = Promise.resolve()
			const hold = () => {
				const gate = Promise.withResolvers<void>()
				held = gate.promise
				return gate.resolve
			}
			const env = {
				...frameworkEnvFor(served.implementation),
				...served.variables,
				FABRIKA_PROXY_SECRET: PROXY_SECRET,
				[CLOUDFLARE_FILES_BINDING]: filesBucket(),
				IAM: {
					getJwks: () => keySource.getJwks(),
					mintFromKey: async (input: { app: string; key: string }) => {
						await held
						return await tokens.exchange(input)
					},
				},
			}
			const objectOver = (storage: ApplicationStorage) => {
				const pending: Promise<unknown>[] = []
				const state: ApplicationState = { storage, blockConcurrencyWhile: (callback) => callback(), waitUntil: (promise) => void pending.push(promise) }
				return { object: new FabrikaApplication(state, env), pending }
			}
			const aDatabase = new BunDatabase(':memory:')
			const a = objectOver(bunSqliteStorage(aDatabase))
			const b = objectOver(bunSqliteStorage())
			const call = async (object: FabrikaApplication, procedure: string, input: unknown): Promise<unknown> => {
				const path = `/api/notes.${procedure}`
				const response = await object.fetch(forwarded(path, {
					method: 'POST',
					headers: {
						'X-Fabrika-Token': await token('user', [grant('notes.read', WORKSPACE), grant('notes.write', WORKSPACE)]),
						'X-Fabrika-Endpoint': endpointHeaderFor(served.implementation, 'POST', path) ?? '',
						'Content-Type': 'application/json',
						'Sec-Fetch-Site': 'same-origin',
					},
					body: JSON.stringify(input),
				}))
				expect(response.status).toBe(200)
				return await response.json()
			}

			await call(a.object, 'create', { workspaceId: 'w1', title: 'a-first' })
			await call(b.object, 'create', { workspaceId: 'w1', title: 'b-first' })
			expect(await call(a.object, 'titles', { workspaceId: 'w1' })).toEqual({ result: { titles: ['a-first'] } })
			await call(b.object, 'create', { workspaceId: 'w1', title: 'b-second' })
			expect(await call(b.object, 'titles', { workspaceId: 'w1' })).toEqual({ result: { titles: ['b-first', 'b-second'] } })

			// A's first event repaired its jobs' wakes; its nightly job's wake is now made due, and its alarm fires.
			await Promise.all(a.pending.splice(0))
			aDatabase.query("update fabrika_wakes set due_at = ? where job = 'nightly'").run(Date.now() - 1_000)
			const release = hold()
			await a.object.alarm()
			await call(b.object, 'create', { workspaceId: 'w1', title: 'b-third' })
			expect(await call(b.object, 'titles', { workspaceId: 'w1' })).toEqual({ result: { titles: ['b-first', 'b-second', 'b-third'] } })
			expect(world.runs).toEqual([])
			release()
			await Promise.all(a.pending)
			expect(world.runs).toEqual([{ job: 'nightly', notes: 1 }])
			expect(await call(a.object, 'titles', { workspaceId: 'w1' })).toEqual({ result: { titles: ['a-first'] } })
		})
	})
})

describe('IAM key set calls of two environment objects in one isolate', () => {
	test('a call that never settles for one object holds back no request of another: each asks through its own key source', async () => {
		await keepingProcessEnvironment(async () => {
			const world: NotesWorld = { runs: [] }
			const served = sqliteNotesApp(world)
			createContractWorker(() => Promise.resolve({ default: served.implementation }), { migrations: await applicationMigrations(FIXTURE_ROOT) })
			const tokens = workloadTokensFor(served.implementation)
			let calls = 0
			const env = {
				...frameworkEnvFor(served.implementation),
				...served.variables,
				FABRIKA_PROXY_SECRET: PROXY_SECRET,
				IAM: {
					// In workerd a call another object's event started may never settle in this one.
					getJwks: () => (++calls === 1 ? new Promise(() => {}) : keySource.getJwks()),
					mintFromKey: (input: { app: string; key: string }) => tokens.exchange(input),
				},
			}
			const objectOver = () => {
				const state: ApplicationState = { storage: bunSqliteStorage(), blockConcurrencyWhile: (callback) => callback(), waitUntil: () => {} }
				// Each with a bucket of its own: two instances of one object never run at once.
				return new FabrikaApplication(state, { ...env, [CLOUDFLARE_FILES_BINDING]: filesBucket() })
			}
			const titles = async (object: FabrikaApplication): Promise<Response> => {
				const path = '/api/notes.titles'
				return await object.fetch(forwarded(path, {
					method: 'POST',
					headers: {
						'X-Fabrika-Token': await token('user', [grant('notes.read', { type: 'workspace', value: 'w1' })]),
						'X-Fabrika-Endpoint': endpointHeaderFor(served.implementation, 'POST', path) ?? '',
						'Content-Type': 'application/json',
						'Sec-Fetch-Site': 'same-origin',
					},
					body: JSON.stringify({ workspaceId: 'w1' }),
				}))
			}
			const a = objectOver()
			let aAnswered = false
			void titles(a).then(() => (aAnswered = true))
			for (let turn = 0; turn < 100 && calls === 0; turn++) {
				await Bun.sleep(1)
			}
			expect(calls).toBe(1)
			const b = await titles(objectOver())
			expect(b.status).toBe(200)
			expect(aAnswered).toBe(false)
		})
	})
})

describe('the repair tick and the alarm of the environment object', () => {
	test('the tick keeps one cron wake for exactly the jobs boot bound, the file sweep included; the alarm runs the due ones', async () => {
		await keepingProcessEnvironment(async () => {
			const served = sqliteNotesApp({ runs: [] })
			createContractWorker(() => Promise.resolve({ default: served.implementation }), { migrations: await applicationMigrations(FIXTURE_ROOT) })
			const tokens = workloadTokensFor(served.implementation)
			const database = new BunDatabase(':memory:')
			const pending: Promise<unknown>[] = []
			const alarms: (number | null)[] = []
			const state: ApplicationState = {
				storage: {
					...bunSqliteStorage(database),
					setAlarm: (time) => Promise.resolve(void alarms.push(time)),
					deleteAlarm: () => Promise.resolve(void alarms.push(null)),
				},
				blockConcurrencyWhile: (callback) => callback(),
				waitUntil: (promise) => void pending.push(promise),
			}
			const object = new FabrikaApplication(state, {
				...frameworkEnvFor(served.implementation),
				...served.variables,
				FABRIKA_PROXY_SECRET: PROXY_SECRET,
				[CLOUDFLARE_FILES_BINDING]: filesBucket(),
				IAM: { getJwks: () => keySource.getJwks(), mintFromKey: (input: { app: string; key: string }) => tokens.exchange(input) },
			})
			const leases = () =>
				database.query<{ job: string; last_started_at: string | null }, []>('select job, last_started_at from fabrika_job_leases order by job').all()
			const wakes = () =>
				database.query<{ job: string; dedupe: string; due_at: number }, []>('select job, dedupe, due_at from fabrika_wakes order by job').all()

			const before = Date.now()
			const response = await object.fetch(forwarded('/', { method: 'POST', headers: { [TICK_HEADER]: String(before) } }))
			expect(response.status).toBe(204)
			expect(leases().map((row) => row.job)).toEqual(['fabrika-file-sweep', 'halfPast', 'nightly', 'putThenFail'].sort())
			expect(leases().filter((row) => row.last_started_at !== null)).toEqual([])
			expect(wakes().map(({ job, dedupe }) => ({ job, dedupe }))).toEqual([
				{ job: FILE_SWEEP_JOB, dedupe: `cron:${FILE_SWEEP_JOB}:41 * * * *` },
				{ job: 'halfPast', dedupe: 'cron:halfPast:30 * * * *' },
				{ job: 'nightly', dedupe: 'cron:nightly:0 3 * * *' },
				{ job: 'putThenFail', dedupe: 'cron:putThenFail:15 * * * *' },
			])
			// Each at its next fire, and the alarm at the earliest of them.
			for (const wake of wakes()) {
				expect(wake.due_at).toBeGreaterThan(before)
				expect(wake.due_at % 60_000).toBe(0)
			}
			expect(alarms.at(-1)).toBe(Math.min(...wakes().map((wake) => wake.due_at)))

			database.query('update fabrika_wakes set due_at = ? where job in (?, ?)').run(Date.now() - 1_000, FILE_SWEEP_JOB, 'halfPast')
			await object.alarm()
			await Promise.all(pending.splice(0))
			expect(leases().filter((row) => row.last_started_at !== null).map((row) => row.job).sort()).toEqual([FILE_SWEEP_JOB, 'halfPast'].sort())
			// Both completed: their next fires are scheduled, and the other two jobs' wakes did not move.
			expect(wakes().every((wake) => wake.due_at > before)).toBe(true)
		})
	})
})

describe('the file retention the environment object sweeps by', () => {
	/** The keys the file sweep of an object booted with `env` deletes, of keys queued `ages` days ago (`queued-<age>`). */
	async function sweptAfter(env: Readonly<Record<string, string>>, ages: readonly number[]): Promise<readonly string[]> {
		return await keepingProcessEnvironment(async () => {
			const served = sqliteNotesApp({ runs: [] })
			createContractWorker(() => Promise.resolve({ default: served.implementation }), { migrations: await applicationMigrations(FIXTURE_ROOT) })
			const tokens = workloadTokensFor(served.implementation)
			const database = new BunDatabase(':memory:')
			const pending: Promise<unknown>[] = []
			const state: ApplicationState = {
				storage: { ...bunSqliteStorage(database), setAlarm: () => Promise.resolve(), deleteAlarm: () => Promise.resolve() },
				blockConcurrencyWhile: (callback) => callback(),
				waitUntil: (promise) => void pending.push(promise),
			}
			const deleted: string[] = []
			const object = new FabrikaApplication(state, {
				...frameworkEnvFor(served.implementation),
				...served.variables,
				FABRIKA_PROXY_SECRET: PROXY_SECRET,
				[CLOUDFLARE_FILES_BINDING]: filesBucket(deleted),
				IAM: { getJwks: () => keySource.getJwks(), mintFromKey: (input: { app: string; key: string }) => tokens.exchange(input) },
				...env,
			})
			const tick = await object.fetch(forwarded('/', { method: 'POST', headers: { [TICK_HEADER]: String(Date.now()) } }))
			expect(tick.status).toBe(204)
			for (const age of ages) {
				database
					.query(`insert into fabrika_file_deletions (object_key, recorded_at) values (?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?))`)
					.run(`queued-${age}`, `-${age} days`)
			}
			database.query('update fabrika_wakes set due_at = ? where job = ?').run(Date.now() - 1_000, FILE_SWEEP_JOB)
			await object.alarm()
			await Promise.all(pending.splice(0))
			return deleted.sort()
		})
	}

	test('sweeps by FABRIKA_FILE_RETENTION_DAYS, and by the 60-day default without it', async () => {
		expect(await sweptAfter({ FABRIKA_FILE_RETENTION_DAYS: '45' }, [40, 50])).toEqual(['queued-50'])
		expect(await sweptAfter({}, [45, 59, 61])).toEqual(['queued-61'])
	})

	test('a retention above what the platform allows today still boots, so a later platform may widen it', async () => {
		expect(await sweptAfter({ FABRIKA_FILE_RETENTION_DAYS: '400' }, [390, 410])).toEqual(['queued-410'])
	})

	test('a retention below the 30-day floor or no number fails the boot, naming the variable', async () => {
		for (const value of ['29', 'abc']) {
			await keepingProcessEnvironment(async () => {
				const { implementation } = sqliteNotesApp({ runs: [] })
				createContractWorker(() => Promise.resolve({ default: implementation }), { migrations: await applicationMigrations(FIXTURE_ROOT) })
				const log = spyOn(console, 'error').mockImplementation(() => {})
				try {
					const { object } = sqliteObject(implementation, bunSqliteStorage(), { FABRIKA_FILE_RETENTION_DAYS: value })
					await expect(object.fetch(forwarded('/healthz'))).rejects.toThrow('FABRIKA_FILE_RETENTION_DAYS must be a whole number of days, at least 30')
				} finally {
					log.mockRestore()
				}
			})
		}
	})
})

describe('the environment object: IAM membership on the IAM binding', () => {
	const unused = () => Promise.reject(new Error('not called'))
	const binding = (createScope: (input: unknown) => Promise<unknown>) => ({
		...keySource,
		createScope,
		requestDelegation: unused,
		assignMember: unused,
		revokeMember: unused,
		listMembers: unused,
		issueLink: unused,
		revokeLink: unused,
	})
	const startRequest = async () =>
		forwarded('/api/start', {
			method: 'POST',
			headers: {
				'X-Fabrika-Token': await token('user', [grant('workspaces.create')]),
				'X-Fabrika-Endpoint': endpointHeaderFor(startingApp, 'POST', '/api/start') ?? '',
				'X-Fabrika-Delegation': 'grant-1',
				'Content-Type': 'application/json',
				'Sec-Fetch-Site': 'same-origin',
			},
			body: '{}',
		})

	test('asks IAM through the binding and decodes its answer', async () => {
		await keepingProcessEnvironment(async () => {
			const asked: unknown[] = []
			const createScope = (input: unknown) => {
				asked.push(input)
				return Promise.resolve({ ok: true, scope: { type: 'workspace', value: 'w9' }, role: 'owner' })
			}
			const { object } = start(startingApp, { IAM: binding(createScope) })
			expect(await (await object.fetch(await startRequest())).json()).toEqual({ result: { workspace: 'w9' } })
			expect(asked).toEqual([expect.objectContaining({ delegation: 'grant-1', dimension: 'workspace', app: 'notes@prod' })])
		})
	})

	test('an answer that breaks the contract is IAM unavailable, a 503', async () => {
		await keepingProcessEnvironment(async () => {
			const { object } = start(startingApp, { IAM: binding(() => Promise.resolve({ ok: true, scope: 'w9' })) })
			const log = spyOn(console, 'error').mockImplementation(() => {})
			try {
				expect((await object.fetch(await startRequest())).status).toBe(503)
			} finally {
				log.mockRestore()
			}
		})
	})

	test('a service binding stub that answers its methods without owning them (Lopata) boots and is asked', async () => {
		await keepingProcessEnvironment(async () => {
			const served = binding(() => Promise.resolve({ ok: true, scope: { type: 'workspace', value: 'w9' }, role: 'owner' }))
			// Lopata's stub: every method is read through `get`, and `in` answers false for each.
			const stub = new Proxy({}, { get: (_target, name) => Reflect.get(served, name) })
			expect('getJwks' in stub).toBe(false)
			const { object } = start(startingApp, { IAM: stub })
			expect(await (await object.fetch(await startRequest())).json()).toEqual({ result: { workspace: 'w9' } })
		})
	})

	test('a binding without the membership operations does not boot a contract that needs them', async () => {
		await keepingProcessEnvironment(async () => {
			const { object } = start(startingApp, { IAM: keySource })
			await expect(object.fetch(await startRequest())).rejects.toThrow('the runtime adapter supplies no IAM membership transport')
		})
	})
})

function fakeEvents() {
	let listener: ((kind: ProcessCrashKind, error: unknown) => void) | null = null
	let listens = 0
	const events: CrashEvents = {
		listen(next) {
			listens++
			listener = next
			return () => {
				listener = null
			}
		},
	}
	return { events, fire: (kind: ProcessCrashKind, error: unknown) => listener?.(kind, error), listens: () => listens }
}

function capturingFetch() {
	const envelopes: string[] = []
	const fetch = async (request: Request): Promise<Response> => {
		envelopes.push(await request.text())
		return new Response(null, { status: 202 })
	}
	return { envelopes, fetch }
}

function tagsOf(envelope: string | undefined): unknown {
	const event: unknown = JSON.parse(envelope?.split('\n')[2] ?? 'null')
	return typeof event === 'object' && event !== null ? Reflect.get(event, 'tags') : null
}

describe("IAM's key set on the IAM binding", () => {
	test("an instance's concurrent calls share the one under way, and the next call after it asks again", async () => {
		let calls = 0
		const source = instanceKeySource({
			getJwks: () => {
				calls++
				return keySource.getJwks()
			},
		})
		const jwks = await keySource.getJwks()
		expect(await Promise.all([source.getJwks(), source.getJwks(), source.getJwks()])).toEqual([jwks, jwks, jwks])
		expect(calls).toBe(1)
		expect(await source.getJwks()).toEqual(jwks)
		expect(calls).toBe(2)
	})

	test('a key set fetched ahead is taken once and only within the hold; one that failed is fetched again', async () => {
		let calls = 0
		let failing = false
		const source = instanceKeySource(bindingKeySource({
			getJwks: () => {
				calls++
				return failing ? Promise.reject(new Error('IAM is down')) : keySource.getJwks()
			},
		}))
		const jwks = await keySource.getJwks()
		let now = Date.parse('2026-12-01T12:00:00.000Z')
		const clock = spyOn(Date, 'now').mockImplementation(() => now)
		try {
			source.prefetch()
			source.prefetch()
			expect(calls).toBe(1)
			expect(await source.getJwks()).toEqual(jwks)
			expect(calls).toBe(1)
			// Taken once: a later call, a forced refetch included, asks IAM.
			expect(await source.getJwks()).toEqual(jwks)
			expect(calls).toBe(2)

			source.prefetch()
			now += JWKS_PREFETCH_HOLD_MS
			expect(await source.getJwks()).toEqual(jwks)
			expect(calls).toBe(4)

			failing = true
			source.prefetch()
			failing = false
			expect(await source.getJwks()).toEqual(jwks)
			expect(calls).toBe(6)
		} finally {
			clock.mockRestore()
		}
	})
})

describe('the crash reports of the environment object', () => {
	test("an isolate's first failed boot is reported once; once one booted, its rejections are reported", async () => {
		await keepingProcessEnvironment(async () => {
			const { envelopes, fetch } = capturingFetch()
			const source = fakeEvents()
			const options = { rejections: source.events, operationsFetch: fetch }
			const assets = { fetch: () => Promise.resolve(new Response('asset')) }
			const env = { FABRIKA_OPERATIONS_DSN: DSN, ASSETS: assets }
			createContractWorker(() => Promise.resolve({ default: notesApp(new Map()) }), options)
			const failing: Promise<unknown>[] = []
			for (let attempt = 0; attempt < 2; attempt++) {
				const state: ApplicationState = {
					storage: bunSqliteStorage(),
					blockConcurrencyWhile: (callback) => callback(),
					waitUntil: (promise) => void failing.push(promise),
				}
				const object = new FabrikaApplication(state, {
					...frameworkEnvFor(notesApp(new Map())),
					FABRIKA_PROXY_SECRET: PROXY_SECRET,
					[CLOUDFLARE_FILES_BINDING]: filesBucket(),
					...env,
				})
				await expect(object.fetch(forwarded('/healthz'))).rejects.toThrow('the IAM binding is missing')
			}
			await Promise.all(failing)
			expect(envelopes.map(tagsOf)).toEqual([{ crash: 'boot_failed' }])
			expect(source.listens()).toBe(0)

			const state: ApplicationState = { storage: bunSqliteStorage(), blockConcurrencyWhile: (callback) => callback(), waitUntil: () => {} }
			const object = new FabrikaApplication(state, {
				...frameworkEnvFor(notesApp(new Map())),
				FABRIKA_PROXY_SECRET: PROXY_SECRET,
				[CLOUDFLARE_FILES_BINDING]: filesBucket(),
				...env,
				IAM: keySource,
			})
			expect((await object.fetch(forwarded('/healthz'))).status).toBe(200)
			const log = spyOn(console, 'error').mockImplementation(() => {})
			try {
				source.fire('unhandled_rejection', new RangeError('late'))
				await Bun.sleep(0)
			} finally {
				log.mockRestore()
			}
			expect(envelopes).toHaveLength(2)
			expect(tagsOf(envelopes[1])).toEqual({ crash: 'unhandled_rejection' })
		})
	})

	test('a failed boot is tried again on a later event, after a backoff that doubles to its 60 s cap, and reported once', async () => {
		await keepingProcessEnvironment(async () => {
			const { envelopes, fetch } = capturingFetch()
			const app = notesApp(new Map())
			// The wait after each failure: doubling from 1 s, held at 60 s from the seventh.
			const delays = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]
			let loads = 0
			createContractWorker(() => {
				loads++
				return loads <= delays.length ? Promise.reject(new Error(`transient ${loads}`)) : Promise.resolve({ default: app })
			}, { rejections: fakeEvents().events, operationsFetch: fetch })
			const pending: Promise<unknown>[] = []
			const state: ApplicationState = {
				storage: bunSqliteStorage(),
				blockConcurrencyWhile: (callback) => callback(),
				waitUntil: (promise) => void pending.push(promise),
			}
			let at = Date.UTC(2026, 9, 22, 3, 0, 0)
			setSystemTime(new Date(at))
			try {
				const object = new FabrikaApplication(state, {
					...frameworkEnvFor(app),
					FABRIKA_PROXY_SECRET: PROXY_SECRET,
					[CLOUDFLARE_FILES_BINDING]: filesBucket(),
					FABRIKA_OPERATIONS_DSN: DSN,
					IAM: keySource,
					ASSETS: { fetch: () => Promise.resolve(new Response('asset')) },
				})
				await expect(object.fetch(forwarded('/healthz'))).rejects.toThrow('transient 1')
				for (const [index, delay] of delays.entries()) {
					setSystemTime(new Date(at + delay - 1))
					await expect(object.fetch(forwarded('/healthz'))).rejects.toThrow(`transient ${index + 1}`)
					expect(loads).toBe(index + 1)
					at += delay
					setSystemTime(new Date(at))
					if (index + 1 < delays.length) {
						await expect(object.fetch(forwarded('/healthz'))).rejects.toThrow(`transient ${index + 2}`)
					}
				}
				expect((await object.fetch(forwarded('/healthz'))).status).toBe(200)
				expect(loads).toBe(delays.length + 1)
			} finally {
				setSystemTime()
			}
			await Promise.all(pending)
			expect(envelopes.map(tagsOf)).toEqual([{ crash: 'boot_failed' }])
		})
	})

	test('a boot whose dependencies fail once boots on the retry: the failed boot released the data layer it bound', async () => {
		await keepingProcessEnvironment(async () => {
			let builds = 0
			const flaky = serve(sqliteContract, {
				database: scoped(sqliteTables),
				deps: defineDeps(() => {
					builds++
					if (builds === 1) {
						throw new Error('transient dependency')
					}
					return null
				}),
			})
			createContractWorker(() => Promise.resolve({ default: flaky }), { migrations: await applicationMigrations(FIXTURE_ROOT) })
			const { object } = sqliteObject(flaky, bunSqliteStorage())
			const at = Date.UTC(2026, 9, 22, 3, 0, 0)
			setSystemTime(new Date(at))
			try {
				await expect(object.fetch(forwarded('/healthz'))).rejects.toThrow('transient dependency')
				setSystemTime(new Date(at + 1_000))
				expect((await object.fetch(forwarded('/healthz'))).status).toBe(200)
				expect(builds).toBe(2)
			} finally {
				setSystemTime()
			}
		})
	})

	test('a failure after a recovery is a new streak, reported again; a streak is reported once however often it retries', async () => {
		await keepingProcessEnvironment(async () => {
			const { envelopes, fetch } = capturingFetch()
			const served = sqliteNotesApp({ runs: [] })
			let loads = 0
			createContractWorker(() => {
				loads++
				return loads === 1 ? Promise.reject(new Error('transient load')) : Promise.resolve({ default: served.implementation })
			}, { migrations: await applicationMigrations(FIXTURE_ROOT), rejections: fakeEvents().events, operationsFetch: fetch })
			let at = Date.UTC(2026, 9, 22, 3, 0, 0)
			setSystemTime(new Date(at))
			try {
				const first = sqliteObject(served.implementation, bunSqliteStorage(), { ...served.variables, FABRIKA_OPERATIONS_DSN: DSN })
				await expect(first.object.fetch(forwarded('/healthz'))).rejects.toThrow('transient load')
				at += 1_000
				setSystemTime(new Date(at))
				expect((await first.object.fetch(forwarded('/healthz'))).status).toBe(200)

				// A later instance of the isolate, whose storage fails the migration while `broken`.
				let broken = true
				const storage = bunSqliteStorage()
				const breaking: ApplicationStorage = {
					sql: {
						exec: (query, ...bindings) => {
							if (broken) {
								throw new Error('transient migration')
							}
							return storage.sql.exec(query, ...bindings)
						},
					},
					transaction: (closure) => storage.transaction(closure),
					transactionSync: (closure) => storage.transactionSync(closure),
				}
				const second = sqliteObject(served.implementation, breaking, { ...served.variables, FABRIKA_OPERATIONS_DSN: DSN })
				await expect(second.object.fetch(forwarded('/healthz'))).rejects.toThrow('transient migration')
				at += 1_000
				setSystemTime(new Date(at))
				await expect(second.object.fetch(forwarded('/healthz'))).rejects.toThrow('transient migration')
				broken = false
				at += 2_000
				setSystemTime(new Date(at))
				expect((await second.object.fetch(forwarded('/healthz'))).status).toBe(200)
				await Promise.all([...first.pending, ...second.pending])
			} finally {
				setSystemTime()
			}
			expect(envelopes.map(tagsOf)).toEqual([{ crash: 'boot_failed' }, { crash: 'boot_failed' }])
		})
	})
})

describe('the SPA files from the ASSETS binding', () => {
	/** Workers Assets over a directory that mirrors the request paths: a file by its path, a directory's index by `<dir>/`. */
	const files: Readonly<Record<string, string>> = {
		'/': 'root index',
		'/app.js': 'root script',
		'/admin/': 'admin index',
		'/admin/app.js': 'admin script',
	}
	const asked: string[] = []
	const binding = {
		fetch: (request: Request) => {
			const url = new URL(request.url)
			asked.push(`${request.method} ${url.pathname}${url.search}`)
			const body = files[url.pathname]
			return Promise.resolve(body === undefined ? new Response('Not found', { status: 404 }) : new Response(body))
		},
	}
	const assets = bindingAssets(binding)
	const serve = async (prefix: string, path: string, method = 'GET', accept?: string): Promise<string> => {
		if (assets === undefined) throw new Error('a binding with fetch is an asset server')
		const headers = new Headers(accept === undefined ? [] : [['Accept', accept]])
		const response = await assets.serve({ prefix, dir: 'ignored on Cloudflare' }, new Request(`https://notes.test${path}`, { method, headers }))
		return `${response.status} ${method === 'HEAD' ? '' : await response.text()}`
	}

	test("a file by its path, every other page route of a mount by the mount's index, and the prefix keeps each mount apart", async () => {
		asked.length = 0
		expect(await serve('/', '/app.js')).toBe('200 root script')
		expect(await serve('/admin', '/admin/app.js')).toBe('200 admin script')
		expect(await serve('/', '/deals/42?tab=notes')).toBe('200 root index')
		expect(await serve('/admin', '/admin/users/7')).toBe('200 admin index')
		expect(await serve('/admin', '/admin/users/7', 'HEAD')).toBe('200 ')
		// A navigation to a route with a dot in it is still a page.
		expect(await serve('/', '/releases/v1.2', 'GET', 'text/html,application/xhtml+xml')).toBe('200 root index')
		expect(asked).toEqual([
			'GET /app.js',
			'GET /admin/app.js',
			'GET /deals/42?tab=notes',
			'GET /',
			'GET /admin/users/7',
			'GET /admin/',
			'HEAD /admin/users/7',
			'HEAD /admin/',
			'GET /releases/v1.2',
			'GET /',
		])
	})

	test('a missing asset stays 404 and is never answered with the index; neither is a mount without its index, nor a POST', async () => {
		asked.length = 0
		expect(await serve('/admin', '/admin/missing.js')).toBe('404 Not found')
		expect(await serve('/', '/chunk-old.css', 'GET', 'text/css,*/*;q=0.1')).toBe('404 Not found')
		expect(await serve('/docs', '/docs/page')).toBe('404 Not found')
		expect(await serve('/docs', '/docs/')).toBe('404 Not found')
		expect(await serve('/', '/missing', 'POST')).toBe('404 Not found')
		expect(asked).toEqual(['GET /admin/missing.js', 'GET /chunk-old.css', 'GET /docs/page', 'GET /docs/', 'GET /docs/', 'POST /missing'])
	})

	test('a binding without fetch is no asset server', () => {
		expect(bindingAssets({})).toBeUndefined()
		expect(bindingAssets(undefined)).toBeUndefined()
	})
})
