// A contract application on Cloudflare runs in its environment's one Durable Object (ADR-0065): the Worker forwards
// every request and the repair tick with the proxy secret, the object migrates its SQLite once, boots the application,
// serves it and runs its jobs from the alarm. Lopata runs the Worker, the object, its alarm and the R2 bucket in process.

import { compileContract } from '@fabrika/app/contract'
import { boot, BootError, serve } from '@fabrika/app/implement'
import {
	encodedArtifactJson,
	ENDPOINT_HEADER,
	FABRIKA_APPLICATION_OBJECT,
	FABRIKA_APPLICATION_OBJECTS,
	FABRIKA_OPS_KEY_DIGESTS,
	formatOpsKeyDigests,
	opsKeyDigest,
	parseOpsView,
	PROXY_SECRET_HEADER,
	RELAY_STEP_HEADER,
} from '@fabrika/auth-core'
import { scoped } from '@fabrika/db'
import { openSqlite } from '@fabrika/db/sqlite'
import { ObjectExistsError, ObjectTooLargeError } from '@fabrika/platform'
import { Database as BunDatabase } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { createTestEnv, TestClock, type TestEnv } from 'lopata/testing'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bunSqliteStorage } from '../../../db/src/sqlite-bun'
import {
	applicationMigrations,
	CLOUDFLARE_APPLICATION_BINDING,
	CLOUDFLARE_APPLICATION_CLASS,
	CLOUDFLARE_FILES_BINDING,
	CLOUDFLARE_VERSION_BINDING,
	GENERATED_MIGRATIONS_FILE,
	writeGeneratedMigrations,
} from '../build'
import { type ApplicationState, createContractWorker, FabrikaApplication } from '../cloudflare'
import { r2MaintenanceStore } from '../cloudflare/maintenance'
import { r2MigrationRecordStore } from '../cloudflare/migration-record'
import { OPS_ENDPOINT } from '../cloudflare/ops'
import { R2_PART_BYTES, r2FileObjectStore } from '../cloudflare/r2-files'
import { RELAY_STEP_PATH } from '../cloudflare/relay'
import { encodeStepCall } from '../implement/relay'
import { type NotesApp, notesApp } from './cloudflare-fixture/src/app'
import { app as notesKit } from './cloudflare-fixture/src/app-kit'
import { tables } from './cloudflare-fixture/src/db/tables'
import type { NotesWorld } from './cloudflare-fixture/src/world'
import { relayApp, seen as relaySeen, stepsSeen, tables as relayTables } from './cloudflare-relay-fixture/app'
import {
	endpointHeaderFor,
	environment,
	frameworkEnvFor,
	grant,
	keepingProcessEnvironment,
	keySource,
	ORIGIN,
	PROXY_SECRET,
	token,
	workloadTokensFor,
} from './fixtures/implement/harness'
import { behindWorkerProxy } from './fixtures/media-proxies'
import { describeMediaRanges } from './fixtures/media-ranges'
import { describeObjectRanges, writingBucket } from './fixtures/object-ranges'
import { describeRangeAnswers } from './fixtures/range-answers'
import { MEDIA_ROOT, mediaApp } from './media-fixture/src/app'

const FIXTURE_ROOT = join(import.meta.dir, 'cloudflare-fixture')
const WORKSPACE = { type: 'workspace', value: 'w1' }

/** IAM's application entrypoint as the object reads it: the key set and the workload token exchange. */
function iamBinding(served: NotesApp) {
	const tokens = workloadTokensFor(served.implementation)
	return { getJwks: () => keySource.getJwks(), mintFromKey: (input: { app: string; key: string }) => tokens.exchange(input) }
}

function variablesOf(served: NotesApp, secret: string | null = PROXY_SECRET): Record<string, string> {
	return { ...frameworkEnvFor(served.implementation), ...served.variables, ...(secret === null ? {} : { FABRIKA_PROXY_SECRET: secret }) }
}

interface Deployed {
	readonly testEnv: TestEnv
	readonly served: NotesApp
	readonly world: NotesWorld
}

const deployed: TestEnv[] = []
afterEach(() => {
	for (const testEnv of deployed.splice(0)) {
		testEnv.dispose()
	}
})

/** The fixture as the provider deploys it: the Worker, its object class and binding, and the files bucket. */
async function deploy(options: { readonly secret?: string | null; readonly vars?: Readonly<Record<string, string>> } = {}): Promise<Deployed> {
	const world: NotesWorld = { runs: [] }
	const served = notesApp(world)
	const migrations = await applicationMigrations(FIXTURE_ROOT)
	// As the generated entrypoint hands it: the contract the build compiled, which boot reads instead of compiling.
	const approvedContract = encodedArtifactJson(compileContract(served.implementation.contract, served.implementation.database?.tables ?? {}))
	const worker = createContractWorker(() => Promise.resolve({ default: served.implementation }), { migrations, approvedContract })
	const testEnv = await createTestEnv({
		// Lopata's own clock, which only its alarm timers read, an hour behind: no alarm fires by itself while a test runs,
		// whatever the hour, so a cron wake that falls due mid-test runs nothing; a test fires one with `triggerAlarm`.
		clock: new TestClock(Date.now() - 60 * 60_000),
		worker: { default: worker, [CLOUDFLARE_APPLICATION_CLASS]: FabrikaApplication },
		bindings: {
			[CLOUDFLARE_APPLICATION_BINDING]: { type: 'durable-object', className: CLOUDFLARE_APPLICATION_CLASS },
			[CLOUDFLARE_FILES_BINDING]: 'r2',
		},
		vars: { ...variablesOf(served, options.secret === undefined ? PROXY_SECRET : options.secret), ...options.vars },
	})
	deployed.push(testEnv)
	testEnv.env['IAM'] = iamBinding(served)
	return { testEnv, served, world }
}

async function call(target: Deployed, procedure: string, input: unknown, perms = [grant('notes.read', WORKSPACE), grant('notes.write', WORKSPACE)]) {
	const path = `/api/notes.${procedure}`
	return await target.testEnv.fetch(
		new Request(`${ORIGIN}${path}`, {
			method: 'POST',
			headers: {
				'X-Fabrika-Token': await token('user', perms),
				'X-Fabrika-Endpoint': endpointHeaderFor(target.served.implementation, 'POST', path) ?? '',
				'Content-Type': 'application/json',
				'Sec-Fetch-Site': 'same-origin',
			},
			body: JSON.stringify(input),
		}),
	)
}

async function titles(target: Deployed): Promise<unknown> {
	return await (await call(target, 'titles', { workspaceId: 'w1' })).json()
}

/** The object as another Worker that binds the exported class reaches it: past the application's Worker. */
async function fetchObject(testEnv: TestEnv, request: Request): Promise<Response> {
	const namespace = testEnv.env[CLOUDFLARE_APPLICATION_BINDING]
	const idFromName: unknown = typeof namespace === 'object' && namespace !== null ? Reflect.get(namespace, 'idFromName') : undefined
	const get: unknown = typeof namespace === 'object' && namespace !== null ? Reflect.get(namespace, 'get') : undefined
	if (typeof idFromName !== 'function' || typeof get !== 'function') {
		throw new Error('no object namespace')
	}
	const stub: unknown = Reflect.apply(get, namespace, [Reflect.apply(idFromName, namespace, ['application'])])
	const fetchStub: unknown = typeof stub === 'object' && stub !== null ? Reflect.get(stub, 'fetch') : undefined
	if (typeof fetchStub !== 'function') {
		throw new Error('no object stub')
	}
	const response: unknown = await Reflect.apply(fetchStub, stub, [request])
	if (!(response instanceof Response)) {
		throw new Error('the object answered no Response')
	}
	return response
}

/**
 * Lopata 0.30 keeps a test env's R2 records in the database its objects' transactions roll back, which R2 on Cloudflare
 * is not: the object reaches a bucket of an env of its own. Answers the keys the bucket holds.
 */
async function outsideBucket(target: Deployed): Promise<() => Promise<unknown>> {
	const outside = await createTestEnv({ bindings: { FILES: 'r2' } })
	deployed.push(outside)
	const bucket: unknown = outside.env['FILES']
	target.testEnv.env[CLOUDFLARE_FILES_BINDING] = bucket
	const list: unknown = typeof bucket === 'object' && bucket !== null ? Reflect.get(bucket, 'list') : undefined
	if (typeof list !== 'function') {
		throw new Error('no R2 bucket')
	}
	// The object's migration record lives beside the files; a test asks only about the files' objects.
	return async () => {
		const listed: unknown = await Reflect.apply(list, bucket, [])
		const objects: unknown = typeof listed === 'object' && listed !== null ? Reflect.get(listed, 'objects') : undefined
		return Array.isArray(objects)
			? objects.filter((object: unknown) => !String(Reflect.get(Object(object), 'key')).startsWith('__fabrika/ops/'))
			: objects
	}
}

/** Waits for the runs the object handed to `waitUntil`. */
async function runsAfter(world: NotesWorld, count: number): Promise<NotesWorld['runs']> {
	for (let waited = 0; world.runs.length < count && waited < 3000; waited += 10) {
		await Bun.sleep(10)
	}
	await Bun.sleep(50)
	return world.runs
}

describe('the Worker forwards to the environment object', () => {
	test('a write and a read round-trip through the object and its SQLite', async () => {
		await keepingProcessEnvironment(async () => {
			const target = await deploy()
			const created = await call(target, 'create', { workspaceId: 'w1', title: 'first' })
			expect(created.status).toBe(200)
			expect(await call(target, 'create', { workspaceId: 'w1', title: 'second' }).then((response) => response.status)).toBe(200)
			expect(await titles(target)).toEqual({ result: { titles: ['first', 'second'] } })
		})
	})

	test('a handler that throws after its write commits nothing', async () => {
		await keepingProcessEnvironment(async () => {
			const target = await deploy()
			await call(target, 'create', { workspaceId: 'w1', title: 'kept' })
			const failed = await call(target, 'createThenFail', { workspaceId: 'w1', title: 'rolled back' })
			expect(failed.status).toBe(500)
			expect(await titles(target)).toEqual({ result: { titles: ['kept'] } })
		})
	})

	test('a handler that throws after its put leaves no object in the bucket: its pending row rolled back with it', async () => {
		const target = await deploy()
		const objects = await outsideBucket(target)
		expect((await call(target, 'attachThenFail', { workspaceId: 'w1', title: 'gone' })).status).toBe(500)
		expect(await objects()).toEqual([])
	})

	test("a caller's tick header is removed, so a forwarded request is never the minute tick", async () => {
		await keepingProcessEnvironment(async () => {
			const target = await deploy()
			const response = await target.testEnv.fetch(
				new Request(`${ORIGIN}/healthz`, { headers: { 'X-Fabrika-Tick': String(Date.UTC(2026, 9, 22, 3, 0)) } }),
			)
			expect(response.status).toBe(200)
			expect(await runsAfter(target.world, 1)).toEqual([])
		})
	})

	test('the object refuses a request without the proxy secret, or with another, with an empty 404', async () => {
		await keepingProcessEnvironment(async () => {
			const target = await deploy()
			for (const headers of [new Headers(), new Headers({ [PROXY_SECRET_HEADER]: `${PROXY_SECRET}-not` })]) {
				const refused = await fetchObject(target.testEnv, new Request(`${ORIGIN}/healthz`, { headers }))
				expect(refused.status).toBe(404)
				expect(await refused.text()).toBe('')
			}
			const tick = await fetchObject(target.testEnv, new Request(`${ORIGIN}/`, { method: 'POST', headers: { 'X-Fabrika-Tick': '0' } }))
			expect(tick.status).toBe(404)
			const admitted = await fetchObject(target.testEnv, new Request(`${ORIGIN}/healthz`, { headers: { [PROXY_SECRET_HEADER]: PROXY_SECRET } }))
			expect(admitted.status).toBe(200)
		})
	})

	test('without FABRIKA_PROXY_SECRET the Worker forwards nothing and the object admits nothing', async () => {
		await keepingProcessEnvironment(async () => {
			const target = await deploy({ secret: null })
			await expect(target.testEnv.fetch(new Request(`${ORIGIN}/healthz`))).rejects.toThrow('FABRIKA_PROXY_SECRET is not set')
			await expect(target.testEnv.scheduled({ scheduledTime: Date.UTC(2026, 9, 22, 3, 0) })).rejects.toThrow('FABRIKA_PROXY_SECRET is not set')
			const refused = await fetchObject(target.testEnv, new Request(`${ORIGIN}/healthz`, { headers: { [PROXY_SECRET_HEADER]: PROXY_SECRET } }))
			expect(refused.status).toBe(404)
		})
	})
})

describe("Control's ops channel", () => {
	const OPS_KEY = 'ops-key-of-the-environment-0123456789abcdef'
	const OBJECTS = {
		[FABRIKA_APPLICATION_OBJECT]: 'primary',
		[FABRIKA_APPLICATION_OBJECTS]: 'primary,clone',
		[FABRIKA_OPS_KEY_DIGESTS]: formatOpsKeyDigests([opsKeyDigest(OPS_KEY)]),
	}

	/** An ops request as the proxy forwards it on the composed row. */
	function ops(target: Deployed, operation: string, body: string): Promise<Response> {
		return target.testEnv.fetch(
			new Request(`${ORIGIN}/__fabrika/ops/${operation}`, {
				method: 'POST',
				headers: { Authorization: `Bearer ${OPS_KEY}`, [ENDPOINT_HEADER]: OPS_ENDPOINT, 'Content-Type': 'application/json' },
				body,
			}),
		)
	}

	async function notesRows(target: Deployed, object: string): Promise<number | undefined> {
		const response = await ops(target, 'inspect', JSON.stringify({ object, content: false }))
		expect(response.status).toBe(200)
		return parseOpsView(await response.json())?.database.tables.find((table) => table.name === 'notes')?.rows
	}

	test('an ops request reaches the object its body names; ordinary traffic reaches the default object', async () => {
		await keepingProcessEnvironment(async () => {
			const target = await deploy({ vars: OBJECTS })
			expect((await call(target, 'create', { workspaceId: 'w1', title: 'in primary' })).status).toBe(200)
			expect(await notesRows(target, 'primary')).toBe(1)
			// The clone serves no ordinary traffic, so it never booted and has no application table.
			expect(await notesRows(target, 'clone')).toBeUndefined()
		})
	})

	test('the Worker refuses an object the environment does not list, an unknown operation and a malformed body alike', async () => {
		await keepingProcessEnvironment(async () => {
			const target = await deploy({ vars: OBJECTS })
			const refused: readonly (readonly [string, string])[] = [
				['inspect', JSON.stringify({ object: 'application', content: false })],
				['backup', JSON.stringify({ object: 'primary', content: false })],
				['inspect', '{not json'],
			]
			for (const [operation, body] of refused) {
				const response = await ops(target, operation, body)
				expect({ status: response.status, headers: [...response.headers.entries()], body: await response.text() }).toEqual({
					status: 404,
					headers: [],
					body: '',
				})
			}
		})
	})

	test('without the object variables, ordinary traffic and the only ops target are the object named application', async () => {
		await keepingProcessEnvironment(async () => {
			const target = await deploy({ vars: { [FABRIKA_OPS_KEY_DIGESTS]: OBJECTS[FABRIKA_OPS_KEY_DIGESTS] } })
			expect((await call(target, 'create', { workspaceId: 'w1', title: 'in application' })).status).toBe(200)
			expect(await notesRows(target, 'application')).toBe(1)
			expect((await ops(target, 'inspect', JSON.stringify({ object: 'primary', content: false }))).status).toBe(404)
		})
	})
})

describe('the repair tick and the alarm', () => {
	/** The environment's object as Lopata holds it: its SQLite and its alarm. */
	const objectOf = (target: Deployed) => target.testEnv.durableObject(CLOUDFLARE_APPLICATION_BINDING).get('application')

	/** Moves every pending wake of `job` a second into the past, as time passing to its due time would. */
	function makeDue(target: Deployed, job: string): void {
		objectOf(target).sql.exec('update fabrika_wakes set due_at = ? where job = ?', Date.now() - 1_000, job)
	}

	test('the tick arms the first alarm of an environment nobody called, and the alarm runs the due job and no other', async () => {
		await keepingProcessEnvironment(async () => {
			const target = await deploy()
			const ticked = Date.now()
			await target.testEnv.scheduled({ scheduledTime: ticked })
			const object = objectOf(target)
			const [earliest] = object.sql.exec('select min(due_at) as due from fabrika_wakes').toArray()
			const due = Number(earliest?.['due'])
			expect(due).toBeGreaterThan(ticked)
			expect(await object.getAlarm()).toBe(due)
			// Every other job's cron (:15, :30, the file sweep's :41) moves an hour out, so only the nightly is due while it runs.
			object.sql.exec("update fabrika_wakes set due_at = ? where job <> 'nightly'", Date.now() + 3_600_000)
			makeDue(target, 'nightly')
			const triggered = Date.now()
			await object.triggerAlarm()
			expect(await runsAfter(target.world, 1)).toEqual([{ job: 'nightly', notes: 0 }])
			expect(await runsAfter(target.world, 2)).toHaveLength(1)
			// The run completed: its next fire is scheduled, and the alarm is armed again from the wakes. Neither is held
			// to the clock: the wait above can carry the test past another job's due minute.
			const [next] = object.sql.exec("select due_at as due from fabrika_wakes where job = 'nightly'").toArray()
			expect(Number(next?.['due'])).toBeGreaterThan(triggered)
			const [rearmed] = object.sql.exec('select min(due_at) as due from fabrika_wakes').toArray()
			expect(await object.getAlarm()).toBe(Number(rearmed?.['due']))
		})
	})

	test("a job's transaction that throws after its put leaves no object in the bucket", async () => {
		await keepingProcessEnvironment(async () => {
			const target = await deploy()
			const objects = await outsideBucket(target)
			await target.testEnv.scheduled({ scheduledTime: Date.now() })
			makeDue(target, 'putThenFail')
			await objectOf(target).triggerAlarm()
			// The job fails, so no run is recorded to wait for; the object hands it to waitUntil.
			await Bun.sleep(1000)
			expect(await objects()).toEqual([])
		})
	})
})

describe('the migrations', () => {
	test('apply when the object first boots; a second instance over the same database applies nothing', async () => {
		await keepingProcessEnvironment(async () => {
			const files = await createTestEnv({ bindings: { FILES: 'r2' } })
			deployed.push(files)
			const served = notesApp({ runs: [] })
			const migrations = await applicationMigrations(FIXTURE_ROOT)
			createContractWorker(() => Promise.resolve({ default: served.implementation }), { migrations })
			const version = { id: '5a1c3f0e-1111-4c2d-9e3a-0123456789ab', tag: '', timestamp: '2026-11-26T20:00:00.000Z' }
			const env = {
				...variablesOf(served),
				IAM: iamBinding(served),
				[CLOUDFLARE_FILES_BINDING]: files.env['FILES'],
				[CLOUDFLARE_VERSION_BINDING]: version,
			}
			const records = r2MigrationRecordStore(files.env['FILES'], 'application')
			const database = new BunDatabase(':memory:')
			const pending: Promise<unknown>[] = []
			const instance = (): ApplicationState => ({
				storage: bunSqliteStorage(database),
				blockConcurrencyWhile: (callback) => callback(),
				waitUntil: (promise) => void pending.push(promise),
			})
			const ledger = () =>
				database.query<{ bundle: string; name: string; applied_at: string }, []>(
					'select bundle, name, applied_at from fabrika_migrations order by bundle, name',
				).all()
			const health = () => new Request(`${ORIGIN}/healthz`, { headers: { [PROXY_SECRET_HEADER]: PROXY_SECRET } })

			expect((await new FabrikaApplication(instance(), env).fetch(health())).status).toBe(200)
			// The first instance's startup repair settles before the next instance, as an evicted one's would.
			await Promise.all(pending.splice(0))
			const applied = ledger()
			expect(applied.map((row) => `${row.bundle}/${row.name}`)).toContain('app/20261022120000_notes.sql')
			expect(applied.some((row) => row.bundle === 'fabrika')).toBe(true)
			// The migration record in the bucket, written by the version metadata's Worker, committed and booted.
			const record = await records.read()
			expect(record?.record).toMatchObject({ version: version.id, outcome: 'committed' })
			expect(record?.record.booted).toEqual(expect.any(String))
			expect(record?.record.files).toHaveLength(applied.length)

			expect((await new FabrikaApplication(instance(), env).fetch(health())).status).toBe(200)
			expect(ledger()).toEqual(applied)
			expect(await records.read()).toEqual(record)
		})
	})

	test('fabrika app build bundles every .sql file of db/migrations, by name, into the module the entry imports', async () => {
		expect((await applicationMigrations(FIXTURE_ROOT)).map((migration) => migration.name)).toEqual(['20261022120000_notes.sql'])
		expect(await applicationMigrations(join(FIXTURE_ROOT, 'src'))).toEqual([])
		const root = mkdtempSync(join(tmpdir(), 'fabrika-cf-build-'))
		try {
			mkdirSync(join(root, 'db', 'migrations'), { recursive: true })
			writeFileSync(join(root, 'db', 'migrations', '0002_b.sql'), "select 'b';\n")
			writeFileSync(join(root, 'db', 'migrations', '0001_a.sql'), 'select `a`;\n-- ${not interpolated}\n')
			writeFileSync(join(root, 'db', 'migrations', 'README.md'), 'not a migration')
			expect(await writeGeneratedMigrations(root)).toBe(join(root, GENERATED_MIGRATIONS_FILE))
			const module: unknown = await import(join(root, GENERATED_MIGRATIONS_FILE))
			expect(typeof module === 'object' && module !== null ? Reflect.get(module, 'migrations') : null).toEqual([
				{ name: '0001_a.sql', sql: 'select `a`;\n-- ${not interpolated}\n' },
				{ name: '0002_b.sql', sql: "select 'b';\n" },
			])
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})
})

describe('the R2 file store', () => {
	async function store() {
		const testEnv = await createTestEnv({ bindings: { FILES: 'r2' } })
		deployed.push(testEnv)
		const files = r2FileObjectStore(testEnv.env['FILES'])
		if (files === undefined) {
			throw new Error('the R2 binding is no file store')
		}
		return files
	}
	const streamOf = (...chunks: Uint8Array[]) =>
		new ReadableStream<Uint8Array>({
			start(controller) {
				for (const chunk of chunks) {
					controller.enqueue(chunk)
				}
				controller.close()
			},
		})
	const bytesOf = async (body: ReadableStream<Uint8Array>) => new Uint8Array(await new Response(body).arrayBuffer())

	test('writes once, reads with its version, and reads a version only while it holds', async () => {
		const files = await store()
		const text = new TextEncoder().encode('hello')
		expect(await files.write('a', streamOf(text), { contentType: 'text/plain', maxBytes: 16 })).toEqual({ size: 5, contentType: 'text/plain' })
		const read = await files.read('a')
		if (read === null) {
			throw new Error('nothing stored')
		}
		expect({ size: read.size, contentType: read.contentType }).toEqual({ size: 5, contentType: 'text/plain' })
		expect(await bytesOf(read.body)).toEqual(text)
		const version = await files.readVersion('a', read.version)
		expect(version === null ? null : await bytesOf(version.body)).toEqual(text)
		expect(await files.readVersion('a', `${read.version}0`)).toBeNull()
		expect(await files.read('missing')).toBeNull()

		const again = files.write('a', streamOf(new TextEncoder().encode('other')), { contentType: 'text/plain', maxBytes: 16 })
		await expect(again).rejects.toBeInstanceOf(ObjectExistsError)
		const kept = await files.read('a')
		expect(kept === null ? null : await bytesOf(kept.body)).toEqual(text)

		await files.delete('a')
		await files.delete('a')
		expect(await files.read('a')).toBeNull()
	})

	test('stops past maxBytes and keeps nothing', async () => {
		const files = await store()
		const written = files.write('big', streamOf(new Uint8Array(10), new Uint8Array(10)), { contentType: 'text/plain', maxBytes: 15 })
		await expect(written).rejects.toBeInstanceOf(ObjectTooLargeError)
		expect(await files.read('big')).toBeNull()
	})

	test('a body longer than a part goes up in parts and reads back whole', async () => {
		const files = await store()
		const chunk = new Uint8Array(1024 * 1024).map((_, index) => index % 251)
		const chunks = Array.from({ length: Math.ceil((2 * R2_PART_BYTES + 10) / chunk.byteLength) }, () => chunk)
		const size = chunks.length * chunk.byteLength
		expect(await files.write('parts', streamOf(...chunks), { contentType: 'text/plain', maxBytes: size })).toEqual({ size, contentType: 'text/plain' })
		const read = await files.read('parts')
		expect(read?.size).toBe(size)
		const bytes = read === null ? new Uint8Array() : await bytesOf(read.body)
		expect(bytes.byteLength).toBe(size)
		expect(bytes.subarray(R2_PART_BYTES, R2_PART_BYTES + 16)).toEqual(chunk.subarray(0, 16))
	})
})

describe('ctx.sql in the object, on its SQLite', () => {
	test("reads and writes under a capability's scope fragment, and another workspace's rows stay out", async () => {
		await keepingProcessEnvironment(async () => {
			const target = await deploy()
			await call(target, 'create', { workspaceId: 'w1', title: 'b' })
			await call(target, 'create', { workspaceId: 'w1', title: 'a' })
			const other = [grant('notes.read', { type: 'workspace', value: 'w2' }), grant('notes.write', { type: 'workspace', value: 'w2' })]
			expect((await call(target, 'create', { workspaceId: 'w2', title: 'elsewhere' }, other)).status).toBe(200)
			expect(await (await call(target, 'sqlTitles', { workspaceId: 'w1' })).json()).toEqual({ result: { titles: ['a', 'b'] } })
			expect(await (await call(target, 'sqlRename', { workspaceId: 'w1', from: 'a', title: 'renamed' })).json()).toEqual({ result: { count: 1 } })
			expect(await (await call(target, 'sqlRename', { workspaceId: 'w1', from: 'elsewhere', title: 'x' })).json()).toEqual({ result: { count: 0 } })
			expect(await titles(target)).toEqual({ result: { titles: ['b', 'renamed'] } })
		})
	})

	test("a 'read' site in a writing invocation reads on the read path, and sees the handler's own write", async () => {
		await keepingProcessEnvironment(async () => {
			const target = await deploy()
			await call(target, 'create', { workspaceId: 'w1', title: 'first' })
			expect(await (await call(target, 'createAndCount', { workspaceId: 'w1', title: 'second' })).json()).toEqual({ result: { count: 2 } })
			expect(await titles(target)).toEqual({ result: { titles: ['first', 'second'] } })
		})
	})
})

describe('boot on SQLite', () => {
	test('refuses a file kind that scans', () => {
		const contract = notesKit.contract((c) => ({
			health: c.health('/healthz'),
			files: { documents: c.files({ maxBytes: 4096, types: ['application/pdf'], scan: true }) },
		}))
		const implementation = serve(contract, { database: scoped(tables) })
		expect(compileContract(contract, tables).fileKinds?.['documents']?.scan).toBe(true)
		let refusal: unknown = null
		try {
			boot(implementation, { environment: environment(frameworkEnvFor(implementation)), iam: keySource, database: openSqlite(bunSqliteStorage()) })
		} catch (error) {
			refusal = error
		}
		expect(refusal).toBeInstanceOf(BootError)
		expect(refusal instanceof BootError ? refusal.problems : []).toContain(
			"files 'documents' declares scan: true; no malware scanner runs on Cloudflare, so a scanning file kind is not served there",
		)
	})
})

const rangedBucket = async () => {
	const testEnv = await createTestEnv({ bindings: { FILES: 'r2' } })
	const store = r2FileObjectStore(testEnv.env['FILES'])
	if (store === undefined) throw new Error('FILES is not a bucket')
	const bucket = writingBucket(store)
	return {
		...bucket,
		close: async () => {
			await bucket.close()
			await testEnv.dispose()
		},
	}
}
describeObjectRanges('R2', rangedBucket)
describeRangeAnswers('R2', rangedBucket)

describeMediaRanges('behind the proxy Worker, in the Durable Object, from R2', async () => {
	const implementation = mediaApp()
	const approvedContract = encodedArtifactJson(compileContract(implementation.contract, implementation.database?.tables ?? {}))
	const worker = createContractWorker(() => Promise.resolve({ default: implementation }), {
		migrations: await applicationMigrations(MEDIA_ROOT),
		approvedContract,
	})
	const testEnv = await createTestEnv({
		clock: new TestClock(Date.now() - 60 * 60_000),
		worker: { default: worker, [CLOUDFLARE_APPLICATION_CLASS]: FabrikaApplication },
		bindings: {
			[CLOUDFLARE_APPLICATION_BINDING]: { type: 'durable-object', className: CLOUDFLARE_APPLICATION_CLASS },
			[CLOUDFLARE_FILES_BINDING]: 'r2',
		},
		vars: { ...frameworkEnvFor(implementation), FABRIKA_PROXY_SECRET: PROXY_SECRET },
	})
	testEnv.env['IAM'] = { getJwks: () => keySource.getJwks() }
	const send = await behindWorkerProxy((request) => testEnv.fetch(request))
	return {
		proxied: true,
		fetch: (path, request) => keepingProcessEnvironment(() => send(path, request)),
		close: async () => testEnv.dispose(),
	}
})

describe("the maintenance state in the environment's bucket", () => {
	test('reads absent as none, and writes only over the version it names', async () => {
		const testEnv = await createTestEnv({ bindings: { FILES: 'r2' } })
		deployed.push(testEnv)
		const store = r2MaintenanceStore(testEnv.env['FILES'], 'application')
		expect(await store.read()).toBeNull()
		const first = await store.put({ generation: 1, mode: 'read-only' }, null)
		if (first === null) throw new Error('the first put was refused')
		expect(await store.read()).toEqual({ state: { generation: 1, mode: 'read-only' }, version: first })
		const second = await store.put({ generation: 2, mode: 'closed' }, first)
		if (second === null) throw new Error('the put over the version it read was refused')
		// The version this writer read is gone: its put is refused, and R2 keeps the newer state.
		expect(await store.put({ generation: 3, mode: 'open' }, first)).toBeNull()
		expect(await store.read()).toEqual({ state: { generation: 2, mode: 'closed' }, version: second })
	})
})

describe("the migration record in the environment's bucket", () => {
	test('reads absent as none, and writes only over the version it names', async () => {
		const testEnv = await createTestEnv({ bindings: { FILES: 'r2' } })
		deployed.push(testEnv)
		const store = r2MigrationRecordStore(testEnv.env['FILES'], 'application')
		const record = {
			id: '0192f0c4-7a1e-7c3b-9d2a-5e6f7a8b9c0d',
			version: null,
			bookmark: null,
			startDigest: '0'.repeat(64),
			files: [{ bundle: 'app', name: '20261022120000_notes.sql', checksum: 'a'.repeat(64) }],
			at: '2026-11-26T20:00:00.000Z',
			outcome: null,
			committedBookmark: null,
			booted: null,
		}
		expect(await store.read()).toBeNull()
		const first = await store.put(record, null)
		if (first === null) throw new Error('the first put was refused')
		// Create-only (`etagDoesNotMatch: '*'`) is left to the doubles: Lopata 0.30.1 reads '*' there as a literal etag.
		const second = await store.put({ ...record, outcome: 'committed' }, first)
		if (second === null) throw new Error('the put over the version it read was refused')
		expect(await store.put({ ...record, outcome: 'rolled_back' }, first)).toBeNull()
		expect(await store.read()).toEqual({ record: { ...record, outcome: 'committed' }, version: second })
	})

	test('a stored record that does not parse is a failure, never an absent record', async () => {
		const testEnv = await createTestEnv({ bindings: { FILES: 'r2' } })
		deployed.push(testEnv)
		const bucket = testEnv.env['FILES']
		const put: unknown = typeof bucket === 'object' && bucket !== null ? Reflect.get(bucket, 'put') : undefined
		if (typeof put !== 'function') throw new Error('no bucket')
		await Reflect.apply(put, bucket, ['__fabrika/ops/application.migration.json', '{"id":"r1"}'])
		await expect(r2MigrationRecordStore(bucket, 'application').read()).rejects.toThrow('does not parse')
	})
})

describe('a relay on Cloudflare (ADR-0100)', () => {
	const RELAY_MIGRATIONS = join(import.meta.dir, 'relay-fixture', 'db', 'sqlite')

	/** The relay fixture as the provider deploys it: the Worker runs the relay, the object its steps. */
	async function deployRelay(): Promise<{ readonly testEnv: TestEnv; readonly implementation: ReturnType<typeof relayApp> }> {
		const implementation = relayApp()
		const migrations = readdirSync(RELAY_MIGRATIONS).filter((name) => name.endsWith('.sql')).sort().map((name) => ({
			name,
			sql: readFileSync(join(RELAY_MIGRATIONS, name), 'utf8'),
		}))
		const approvedContract = encodedArtifactJson(compileContract(implementation.contract, relayTables))
		const worker = createContractWorker(() => Promise.resolve({ default: implementation }), { migrations, approvedContract })
		const testEnv = await createTestEnv({
			clock: new TestClock(Date.now() - 60 * 60_000),
			worker: { default: worker, [CLOUDFLARE_APPLICATION_CLASS]: FabrikaApplication },
			bindings: {
				[CLOUDFLARE_APPLICATION_BINDING]: { type: 'durable-object', className: CLOUDFLARE_APPLICATION_CLASS },
				[CLOUDFLARE_FILES_BINDING]: 'r2',
			},
			vars: { ...frameworkEnvFor(implementation), FABRIKA_PROXY_SECRET: PROXY_SECRET },
		})
		deployed.push(testEnv)
		const tokens = workloadTokensFor(implementation)
		testEnv.env['IAM'] = { getJwks: () => keySource.getJwks(), mintFromKey: (input: { app: string; key: string }) => tokens.exchange(input) }
		return { testEnv, implementation }
	}

	/** A relay request as the proxy forwards it: the row's endpoint decision, the client's own headers and body. */
	function relayRequest(implementation: ReturnType<typeof relayApp>, method: string, target: string, init: RequestInit = {}): Request {
		const headers = new Headers(init.headers)
		headers.set(ENDPOINT_HEADER, endpointHeaderFor(implementation, method, new URL(target, ORIGIN).pathname) ?? '')
		return new Request(new URL(target, ORIGIN), { ...init, method, headers })
	}

	function forwards(testEnv: TestEnv): unknown[] {
		return testEnv.durableObject(CLOUDFLARE_APPLICATION_BINDING).get('application').sql.exec('select path, status from forwards order by path')
			.toArray()
	}

	test('the Worker runs the handler; a step writes in the object, under the relay request id every step shares', async () => {
		await keepingProcessEnvironment(async () => {
			const { testEnv, implementation } = await deployRelay()
			const recorded = await testEnv.fetch(
				relayRequest(implementation, 'POST', '/upstream/record', { body: JSON.stringify({ path: '/a', status: 201, fail: false }) }),
			)
			expect(recorded.status).toBe(200)
			expect(await recorded.json()).toMatchObject({ result: { id: expect.any(String) } })
			expect(forwards(testEnv)).toEqual([{ path: '/a', status: 201 }])
			// A step that throws after its insert keeps nothing.
			const failed = await testEnv.fetch(
				relayRequest(implementation, 'POST', '/upstream/record', { body: JSON.stringify({ path: '/b', status: 201, fail: true }) }),
			)
			expect(await failed.json()).toEqual({ refused: { status: 500, type: 'internal', message: 'Internal error' } })
			expect(forwards(testEnv)).toEqual([{ path: '/a', status: 201 }])
			// A step's refusal keeps its status; `authorize` and `refuse` each record the relay request's id.
			stepsSeen.requestIds.clear()
			const refused = await testEnv.fetch(relayRequest(implementation, 'GET', '/upstream/authorized', { headers: { authorization: 'Bearer good' } }))
			expect(refused.status).toBe(409)
			expect(await refused.json()).toEqual({ error: { type: 'taken', message: 'The key is taken' } })
			expect(stepsSeen.requestIds.size).toBe(1)
			// The handler gets no deps; its step does, in the object.
			expect(await (await testEnv.fetch(relayRequest(implementation, 'GET', '/upstream/deps'))).json()).toEqual({
				relay: 'refused',
				step: 'hello from deps',
			})
		})
	})

	test('the handler streams the body: it gets it whole within the bound and never past it, without the hop headers', async () => {
		await keepingProcessEnvironment(async () => {
			const { testEnv, implementation } = await deployRelay()
			const streamed = (size: number) =>
				new ReadableStream<Uint8Array>({
					start(controller) {
						for (let sent = 0; sent < size; sent += 100) {
							controller.enqueue(new TextEncoder().encode('x'.repeat(Math.min(100, size - sent))))
						}
						controller.close()
					},
				})
			const echoed = await testEnv.fetch(
				relayRequest(implementation, 'PUT', '/upstream/echo?q=1', {
					headers: { authorization: 'Bearer the-callers-own', [RELAY_STEP_HEADER]: 'upstream.record' },
					body: streamed(1024),
				}),
			)
			expect(echoed.status).toBe(200)
			const answer: { readonly headers: readonly string[]; readonly body: string } = await echoed.json()
			expect(answer).toMatchObject({ method: 'PUT', target: '/upstream/echo?q=1', authorization: 'Bearer the-callers-own' })
			expect(answer.body).toBe('x'.repeat(1024))
			expect(answer.headers.filter((name) => name.startsWith('x-fabrika-'))).toEqual([])
			const over = await testEnv.fetch(relayRequest(implementation, 'PUT', '/upstream/echo', { body: streamed(1025) }))
			expect(over.status).toBe(413)
		})
	})

	test("the Worker's egress guard keeps the handler to its declared egress", async () => {
		await keepingProcessEnvironment(async () => {
			const { testEnv, implementation } = await deployRelay()
			const refused = await testEnv.fetch(relayRequest(implementation, 'GET', '/upstream/forward?host=elsewhere.example'))
			expect(refused.status).toBe(500)
			expect(await refused.json()).toEqual({ error: { type: 'internal', message: 'Internal error' } })
		})
	})

	test("a client's step header never runs a step: the Worker removes it from what it forwards", async () => {
		await keepingProcessEnvironment(async () => {
			const { testEnv } = await deployRelay()
			const sent = await testEnv.fetch(
				new Request(`${ORIGIN}${RELAY_STEP_PATH}`, {
					method: 'POST',
					headers: { [RELAY_STEP_HEADER]: 'upstream.record', 'Content-Type': 'application/json' },
					body: encodeStepCall({ path: '/client', status: 200, fail: false }, crypto.randomUUID()),
				}),
			)
			expect(sent.status).toBe(404)
			expect(forwards(testEnv)).toEqual([])
		})
	})

	test('a relay row sent straight to the object is the 503 relay_elsewhere; the object runs a step only for its Worker', async () => {
		await keepingProcessEnvironment(async () => {
			const { testEnv, implementation } = await deployRelay()
			const before = relaySeen.handled
			const direct = await fetchObject(
				testEnv,
				relayRequest(implementation, 'GET', '/upstream/echo', { headers: { [PROXY_SECRET_HEADER]: PROXY_SECRET } }),
			)
			expect(direct.status).toBe(503)
			expect(relaySeen.handled).toBe(before)
			const step = (headers: Record<string, string>, body: string, path = RELAY_STEP_PATH) =>
				fetchObject(testEnv, new Request(`${ORIGIN}${path}`, { method: 'POST', headers, body }))
			const call = encodeStepCall({ path: '/direct', status: 200, fail: false }, crypto.randomUUID())
			// Without the proxy secret the object answers nothing, the step header included.
			expect((await step({ [RELAY_STEP_HEADER]: 'upstream.record' }, call)).status).toBe(404)
			const own = { [PROXY_SECRET_HEADER]: PROXY_SECRET, [RELAY_STEP_HEADER]: 'upstream.record' }
			expect((await step(own, call, '/upstream/echo')).status).toBe(400)
			expect((await step(own, JSON.stringify({ input: { path: '/direct', status: 200, fail: false } }))).status).toBe(400)
			expect((await step(own, '{"input":{},"requestId":"not-a-uuid"}')).status).toBe(400)
			expect((await step({ ...own, [RELAY_STEP_HEADER]: 'upstream.missing' }, call)).status).toBe(404)
			expect((await step({ ...own, [RELAY_STEP_HEADER]: 'upstream' }, call)).status).toBe(400)
			expect(forwards(testEnv)).toEqual([])
			const ran = await step(own, call)
			expect(ran.status).toBe(200)
			expect(await ran.json()).toMatchObject({ result: { id: expect.any(String) } })
			expect(forwards(testEnv)).toEqual([{ path: '/direct', status: 200 }])
		})
	})
})
